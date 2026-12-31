import { afterEach, describe, expect, jest, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { buildConsultInput, formatConsultCard, maskConsultSecrets } from "../wb-agent-lib.mjs"

// 阶段 1(流程)假时钟测试:
//   A. 超时分配:选专家单次最多 15 秒、不重试、不走流式兜底;专家单次上限 40 秒并给流式兜底留时间;
//      剩余不足 15 秒不再发起兜底;5 位专家总时长不超过 90 秒(当前并发 2,不提高并发)。
//   B. 选人解析:名字唯一对应转 id;非空数组全认不出返回 null 走关键词兜底;只有明确 [] 才是无需会诊。
// 做法:wb-studio.mjs 顶层直接 boot() 不能 import,这里按仓库既有做法把会诊相关的函数/常量原文抠出来,
// 用 new Function 装进测试进程(源码逐字来自仓库),只替换外部依赖(fetch/process.env/console/专家包)。
// 时间全部用 bun:test 的假时钟(jest.useFakeTimers + advanceTimersByTime),按默认值 15s / 40s / 90s 推进,
// 不真的等待;process.env 传空对象,保证不会读到 WB_EXPERT_* 缩短值。所有密钥/上游响应都是假的,不发外网。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const STUDIO_SRC = readFileSync(join(ROOT, "wb-studio.mjs"), "utf8")

function indexOfOrThrow(needle: string, from = 0): number {
  const i = STUDIO_SRC.indexOf(needle, from)
  if (i < 0) throw new Error("wb-studio.mjs 里找不到源码片段:" + needle)
  return i
}

function sliceRegion(from: string, to: string): string {
  const i = indexOfOrThrow(from)
  const j = indexOfOrThrow(to, i + from.length)
  return STUDIO_SRC.slice(i, j)
}

/** 会诊时间常量区:从时间参数注释/panelMsEnv/并发常量中最早出现的位置,到 activeExpertMembers 之前 */
function timingConstantsRegion(): string {
  const hits = ["// 时间参数可用环境变量覆盖", "const panelMsEnv", "const EXPERT_PANEL_CONCURRENCY"]
    .map((s) => STUDIO_SRC.indexOf(s))
    .filter((i) => i >= 0)
  if (!hits.length) throw new Error("wb-studio.mjs 里找不到会诊时间常量区")
  const start = Math.min(...hits)
  const end = indexOfOrThrow("function activeExpertMembers(")
  return STUDIO_SRC.slice(start, end)
}

const PLACEHOLDER_LINE = STUDIO_SRC.split(/\r?\n/).find((l) => l.startsWith("const PLACEHOLDER = "))
if (!PLACEHOLDER_LINE) throw new Error("wb-studio.mjs 里找不到 PLACEHOLDER 常量")

// 被抠出来的函数会引用这些外部东西:按真实实现的语义给最小桩(不碰网络、不读真实配置)
// protocol 可指定 openai / anthropic / google,供阶段1-C 验证不同协议的流式兜底预留判断
const preludeFor = (protocol: string) => `
const expertProgress = { taskId: "", phase: "idle", status: "idle", reason: "", startedAt: 0, finishedAt: 0, selected: 0, done: 0, failed: 0, members: [] }
let expertProgressOwner = 0
const config = { expertDisabled: [], expertModelMap: {}, expertMode: true }
const apis = {
  enabledId: "api_a",
  items: [{ id: "api_a", name: "假上游", baseURL: "http://127.0.0.1:9/v1", apiKey: "sk-fake-stage1", modelID: "fake-model", models: ["fake-model"], protocol: ${JSON.stringify(protocol)} }],
}
function enabledApi() { return apis.items.find((a) => a.id === apis.enabledId) || null }
function publishExpertProgress() { return true }
async function getExperts() { return packs }
function saveSessions() { return true }
`

const harnessSourceFor = (protocol: string) => [
  preludeFor(protocol),
  timingConstantsRegion(),
  sliceRegion("function activeExpertMembers(", "async function runExpertPanel("),
  sliceRegion("async function runExpertPanel(", "function panelBriefOf("),
  sliceRegion("function panelBriefOf(", "// ---------- 用户长期记忆"),
  sliceRegion("function pickExpertPack(", "function dropLeadExpertSettings("),
  sliceRegion("const PROTOCOLS = {", "function writeProvider("),
  PLACEHOLDER_LINE,
  sliceRegion("function friendlyApiError(", "async function requestAndJudge("),
  sliceRegion("function buildChatRequest(", "// ---------- 引擎全局 AGENTS.md"),
  "return { runExpertPanel, runPanelAgent, providerChat, panelErrText, createPanelBudget, parseRouterIds, panelDeadlineMs, activeExpertMembers, makeUsageBucket, recordCallUsage, snapshotUsage, panelBriefOf, recordStoppedExpertPanel }",
].join("\n")

type UsageCfg = { input: number; output: number; reasoning?: number }
type ProtocolName = "openai" | "anthropic" | "google"

type ExpertModule = {
  runExpertPanel: (text: string, signal: AbortSignal | null, taskId?: string, ownerToken?: number, recent?: unknown[]) => Promise<any>
  runPanelAgent: (prompt: string, budget: any, timeoutSec?: number, route?: any, parentBucket?: any, minChars?: number, opts?: any) => Promise<any>
  providerChat: (api: any, promptText: string, timeoutMs?: number, maxTokens?: number, outerSignal?: AbortSignal | null, budget?: any, opts?: any) => Promise<any>
  panelErrText: (r: any) => string
  createPanelBudget: (userSignal: AbortSignal | null, deadlineMs: number) => any
  parseRouterIds: (out: string | null | undefined, members: any[]) => string[] | null
  panelDeadlineMs: () => number
  activeExpertMembers: (pack: any) => any[]
  makeUsageBucket: () => any
  recordCallUsage: (bucket: any, usage: any, model: string) => void
  snapshotUsage: (bucket: any) => any
  panelBriefOf: (p: any) => any
  recordStoppedExpertPanel: (s: any, panel: any) => any
}

function loadExpertModule(fetchImpl: any, packs: any[], opts: { protocol?: ProtocolName; env?: Record<string, string> } = {}): ExpertModule {
  const factory = new Function("fetch", "process", "console", "buildConsultInput", "formatConsultCard", "maskConsultSecrets", "packs", harnessSourceFor(opts.protocol || "openai"))
  return factory(
    fetchImpl,
    { env: opts.env || {} }, // 默认值:15s / 40s / 90s,不受 WB_EXPERT_* 环境变量影响
    { warn() {}, log() {}, error() {} },
    buildConsultInput,
    formatConsultCard,
    maskConsultSecrets,
    packs,
  ) as ExpertModule
}

const PACK = {
  id: "neko-plugin-ops",
  problems: [],
  manifest: {
    agentName: "neko-plugin-ops-team-lead",
    teamInfo: { leadAgent: "neko-plugin-ops-team-lead" },
    members: [
      { id: "neko-plugin-ops-team-lead", role: "lead", displayName: { zh: "云朵(主理人)" }, profession: { zh: "交付总监" } },
      { id: "neko-plugin-dev", displayName: { zh: "云雨" }, profession: { zh: "插件开发工程师" } },
      { id: "neko-tdd", displayName: { zh: "云测" }, profession: { zh: "测试驱动工程师" } },
      { id: "neko-architect", displayName: { zh: "云远" }, profession: { zh: "架构设计师" } },
      { id: "neko-simplifier", displayName: { zh: "云简" }, profession: { zh: "极简工程师" } },
      { id: "neko-reviewer", displayName: { zh: "云严" }, profession: { zh: "代码审查师" } },
      { id: "neko-skill-ops", displayName: { zh: "云技" }, profession: { zh: "技能运营师" } },
      { id: "neko-planner", displayName: { zh: "云问" }, profession: { zh: "规划顾问" } },
      { id: "neko-reliability", displayName: { zh: "云稳" }, profession: { zh: "运维与可靠性工程师" } },
      { id: "neko-security", displayName: { zh: "云安" }, profession: { zh: "安全工程师" } },
    ],
  },
  cards: {},
}

const NAME_TO_ID: Record<string, string> = {
  "云雨": "neko-plugin-dev",
  "云测": "neko-tdd",
  "云远": "neko-architect",
  "云简": "neko-simplifier",
  "云严": "neko-reviewer",
  "云技": "neko-skill-ops",
  "云问": "neko-planner",
  "云稳": "neko-reliability",
  "云安": "neko-security",
}

type RouterCfg = { mode: "reply" | "hang" | "error"; reply?: string; status?: number; delayMs?: number; usage?: UsageCfg }
type PanelMode = "ok" | "hang" | "streamOnly" | "streamHang" | "empty" | "emptyNonStream" | "emptyStreamHttp" | "http"
type PanelCfg = {
  mode: PanelMode
  delayMs?: number
  status?: number
  message?: string
  usage?: UsageCfg
  streamUsage?: UsageCfg
  /** 模拟网关不认 stream_options:流式 body 带 stream_options 时回 400(可改状态/文案),去掉后正常应答 */
  rejectStreamOptions?: boolean
  rejectStatus?: number
  rejectMessage?: string
  /** 拒绝应答的延迟(毫秒,模拟网关思考很久才报错,用于验证重试仍受剩余预算/总截止约束) */
  rejectDelayMs?: number
  /** 收到拒绝应答前的回调(测试里用来同步触发用户停止) */
  onStreamReject?: () => void
}
type Call = { kind: "router" | "panel"; id: string; stream: boolean; includeUsage: boolean; at: number; prompt: string; protocol: string }

/** 本地假上游(不建真实服务):按 URL 识别协议(openai / anthropic / google),按提示词识别主脑路由/专家,按配置回挂起、错误、空内容或 SSE 流式;可带假 usage(阶段4-D) */
function createFakeUpstream() {
  const calls: Call[] = []
  let router: RouterCfg = { mode: "reply", reply: "[]" }
  let defaultPanel: PanelCfg = { mode: "ok" }
  let panels: Record<string, PanelCfg> = {}
  const toOpenAiUsage = (u: UsageCfg) => ({
    prompt_tokens: u.input || 0,
    completion_tokens: (u.output || 0) + (u.reasoning || 0),
    completion_tokens_details: { reasoning_tokens: u.reasoning || 0 },
  })
  const chatJson = (proto: string, content: string, u?: UsageCfg) => {
    if (proto === "anthropic") {
      return {
        id: "msg_fake", type: "message", role: "assistant",
        content: [{ type: "text", text: content }],
        stop_reason: "end_turn",
        ...(u ? { usage: { input_tokens: u.input || 0, output_tokens: (u.output || 0) + (u.reasoning || 0) } } : {}),
      }
    }
    if (proto === "google") {
      return {
        candidates: [{ content: { role: "model", parts: [{ text: content }] }, finishReason: "STOP" }],
        ...(u ? { usageMetadata: { promptTokenCount: u.input || 0, candidatesTokenCount: u.output || 0, thoughtsTokenCount: u.reasoning || 0 } } : {}),
      }
    }
    return {
      choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
      ...(u ? { usage: toOpenAiUsage(u) } : {}),
    }
  }
  const jsonRes = (status: number, obj: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    async text() { return JSON.stringify(obj) },
  })
  // 阶段4:流式响应只有请求里带 stream_options.include_usage=true 才返回 usage 帧(真实 OpenAI 兼容网关口径)
  const sseRes = (content: string, u?: UsageCfg, includeUsage = false) => ({
    ok: true,
    status: 200,
    async text() {
      const frames: string[] = []
      for (const ch of content.match(/.{1,4}/g) || [content]) frames.push(JSON.stringify({ choices: [{ delta: { content: ch } }] }))
      frames.push(JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }))
      if (u && includeUsage) frames.push(JSON.stringify({ choices: [], usage: toOpenAiUsage(u) }))
      return frames.map((f) => "data: " + f + "\n\n").join("") + "data: [DONE]\n\n"
    },
  })
  const okRes = (proto: string, stream: boolean, content: string, u?: UsageCfg, includeUsage = false) =>
    stream && proto === "openai" ? sseRes(content, u, includeUsage) : jsonRes(200, chatJson(proto, content, u))
  const fetchImpl = (url: string, init: any) => {
    const body = JSON.parse(String(init?.body || "{}"))
    // 协议由请求 URL 决定,与真实 buildChatRequest 一致:anthropic /v1/messages、google :generateContent、其余 OpenAI 兼容
    const protocol = /\/v1\/messages$/.test(String(url)) ? "anthropic" : (String(url).includes(":generateContent") ? "google" : "openai")
    const prompt = protocol === "google"
      ? String(body?.contents?.[0]?.parts?.[0]?.text || "")
      : String(body?.messages?.[0]?.content || "")
    const stream = body?.stream === true
    const includeUsage = body?.stream_options?.include_usage === true
    const isRouter = prompt.includes("主脑调度器")
    let id = "router"
    if (!isRouter) {
      const m = prompt.match(/你是「([^」]+)」/)
      const name = m ? m[1] : ""
      id = NAME_TO_ID[name] || name
    }
    calls.push({ kind: isRouter ? "router" : "panel", id, stream, includeUsage, at: Date.now(), prompt, protocol })
    const cfg: RouterCfg | PanelCfg = isRouter ? router : (panels[id] || defaultPanel)
    const signal: AbortSignal | undefined = init?.signal
    return new Promise((resolve, reject) => {
      let settled = false
      let timer: any = null
      const cleanup = () => {
        if (timer != null) clearTimeout(timer)
        if (signal) signal.removeEventListener("abort", onAbort)
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        const err = new Error("The operation was aborted")
        err.name = "AbortError"
        reject(err)
      }
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener("abort", onAbort, { once: true })
      }
      const finish = (res: any) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(res)
      }
      const respond = () => {
        if (settled) return
        if (isRouter) {
          const r = router
          if (r.mode === "hang") return
          if (r.mode === "error") return finish(jsonRes(r.status || 500, { error: { message: "fake router error" }, ...(r.usage ? { usage: toOpenAiUsage(r.usage) } : {}) }))
          const text = r.reply || ""
          return finish(okRes(protocol, stream, text, r.usage, includeUsage))
        }
        const p = panels[id] || defaultPanel
        const streamU = p.streamUsage || p.usage
        // 网关不认 stream_options:流式请求带该参数时回 400(可配置状态/文案/延迟),不带参数的重试正常应答
        if (p.rejectStreamOptions && stream && includeUsage) {
          const reject = () => {
            if (p.onStreamReject) p.onStreamReject()
            finish(jsonRes(p.rejectStatus || 400, { error: { message: p.rejectMessage || "Unrecognized request argument supplied: stream_options" } }))
          }
          if (p.rejectDelayMs && p.rejectDelayMs > 0) { timer = setTimeout(reject, p.rejectDelayMs); return }
          return reject()
        }
        if (p.mode === "hang") return
        if (p.mode === "http") return finish(jsonRes(p.status || 500, { error: { message: p.message || "fake http error" }, ...(p.usage ? { usage: toOpenAiUsage(p.usage) } : {}) }))
        if (p.mode === "streamHang") {
          if (stream) return
          return finish(jsonRes(200, chatJson(protocol, "", p.usage)))
        }
        if (p.mode === "streamOnly") {
          if (!stream) return
          return finish(okRes(protocol, stream, "专家意见:" + id, streamU, includeUsage))
        }
        if (p.mode === "empty") return finish(stream ? sseRes("", streamU, includeUsage) : jsonRes(200, chatJson(protocol, "", p.usage)))
        if (p.mode === "emptyNonStream") {
          return finish(stream ? sseRes("专家意见:" + id, streamU, includeUsage) : jsonRes(200, chatJson(protocol, "", p.usage)))
        }
        if (p.mode === "emptyStreamHttp") {
          // 非流式 200 空内容(带 usage) → 流式兜底返回 HTTP 错误(也带 usage,如部分中转在错误体里回 usage;流式下仍需 include_usage)
          if (stream) return finish(jsonRes(p.status || 500, { error: { message: p.message || "fake stream http error" }, ...(streamU && includeUsage ? { usage: toOpenAiUsage(streamU) } : {}) }))
          return finish(jsonRes(200, chatJson(protocol, "", p.usage)))
        }
        return finish(okRes(protocol, stream, "专家意见:" + id, p.usage, includeUsage))
      }
      const delay = Number((cfg as any).delayMs || 0)
      if (delay > 0) timer = setTimeout(respond, delay)
      else respond()
    })
  }
  return {
    fetchImpl,
    calls,
    callsOf(kind: "router" | "panel") { return calls.filter((c) => c.kind === kind) },
    setRouter(cfg: RouterCfg) { router = cfg },
    setDefaultPanel(cfg: PanelCfg) { defaultPanel = cfg },
    setPanel(id: string, cfg: PanelCfg) { panels[id] = cfg },
  }
}
type FakeUpstream = ReturnType<typeof createFakeUpstream>

const T0 = 1_760_000_000_000

async function flushMicrotasks(n = 100) {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

/** 假时钟推进到绝对时刻(毫秒),并清空微任务队列 */
async function advanceTo(targetTime: number) {
  const delta = targetTime - Date.now()
  if (delta < 0) throw new Error("假时钟不能倒流:当前 " + Date.now() + " 目标 " + targetTime)
  if (delta > 0) jest.advanceTimersByTime(delta)
  await flushMicrotasks()
}

/** 按假时钟小步推进,直到 promise 落定;绝不真的 sleep */
async function settleWithClock<T>(p: Promise<T>, maxMs = 90_000, stepMs = 50): Promise<T> {
  let done = false
  let failed: unknown
  let value: T | undefined
  p.then((v) => { done = true; value = v }, (e) => { done = true; failed = e })
  await flushMicrotasks()
  const started = Date.now()
  while (!done && Date.now() - started < maxMs) {
    const left = maxMs - (Date.now() - started)
    jest.advanceTimersByTime(Math.min(stepMs, left))
    await flushMicrotasks()
  }
  if (!done) throw new Error("假时钟推进 " + maxMs + "ms 后仍未结束")
  if (failed) throw failed
  return value as T
}

async function withPanelRun(
  fn: (ctx: { up: FakeUpstream; mod: ExpertModule; ctrl: AbortController; startedAt: number }) => Promise<void>,
  opts: { protocol?: ProtocolName; env?: Record<string, string> } = {},
) {
  jest.useFakeTimers()
  jest.setSystemTime(T0)
  const up = createFakeUpstream()
  const mod = loadExpertModule(up.fetchImpl, [PACK], opts)
  const ctrl = new AbortController()
  try {
    await fn({ up, mod, ctrl, startedAt: T0 })
  } finally {
    // 失败时也别留下挂起的假定时器/未落定的 promise
    ctrl.abort()
    await flushMicrotasks()
    jest.useRealTimers()
  }
}

afterEach(() => {
  jest.useRealTimers()
})

// ---------------------------------------------------------------- A. 超时分配

describe("阶段1-A 超时分配(假时钟 + 默认 15s / 40s / 90s)", () => {
  test("选专家挂住:15 秒超时后立即改关键词选人,不重试不兜底,专家照常跑完", async () => {
    await withPanelRun(async ({ up, mod, ctrl, startedAt }) => {
      up.setRouter({ mode: "hang" })
      up.setDefaultPanel({ mode: "ok" })
      const p = mod.runExpertPanel("帮我补测试用例", ctrl.signal, "task-a1", 1)
      let settled = false
      p.then(() => { settled = true })

      await flushMicrotasks()
      expect(up.callsOf("router").length, "启动后应立即发出主脑路由请求").toBe(1)
      expect(up.callsOf("panel").length).toBe(0)

      await advanceTo(startedAt + 14_999)
      expect(up.callsOf("router").length, "15 秒内主脑路由不应重试").toBe(1)
      expect(up.callsOf("router").filter((c) => c.stream).length, "路由不应走流式兜底").toBe(0)
      expect(settled).toBe(false)

      await advanceTo(startedAt + 15_000)
      expect(up.callsOf("router").length, "路由 15 秒超时后应立刻放弃,不重试、不走流式兜底").toBe(1)
      expect(up.callsOf("router").filter((c) => c.stream).length).toBe(0)

      await advanceTo(startedAt + 17_000)
      const panelCalls = up.callsOf("panel")
      expect(panelCalls.length, "路由 15 秒超时后应立即改关键词选人,错峰 2 秒后派发专家").toBeGreaterThan(0)
      expect(panelCalls.some((c) => c.id === "neko-tdd"), "关键词「测试/用例」应选中 neko-tdd").toBe(true)

      const r = await settleWithClock(p)
      expect(Date.now() - startedAt, "选专家挂住也不能拖过 90 秒总截止").toBeLessThanOrEqual(90_000)
      expect(r.status).toBe("ok")
      expect(r.routed, "走关键词兜底时 routed 应为 false").toBe(false)
      expect(r.selected).toBeGreaterThanOrEqual(1)
      expect(r.done).toBe(r.selected)
      expect(r.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
      expect(r.members.filter((m: any) => m.status === "unselected").every((m: any) => m.err === "本次未召集(关键词兜底)")).toBe(true)
      expect(up.callsOf("router").length, "整个会诊过程中主脑路由只应请求一次").toBe(1)
      expect(up.callsOf("router").filter((c) => c.stream).length).toBe(0)
    })
  })

  test("选专家报错(HTTP 500):立即改关键词选人,不等 8 秒短重试、不走流式兜底", async () => {
    await withPanelRun(async ({ up, mod, ctrl, startedAt }) => {
      up.setRouter({ mode: "error", status: 500 })
      up.setDefaultPanel({ mode: "ok" })
      const p = mod.runExpertPanel("帮我补测试用例", ctrl.signal, "task-a1b", 1)
      await flushMicrotasks()
      expect(up.callsOf("router").length).toBe(1)

      // 固定 2 秒错峰后:关键词选中的专家应已派发;当前实现会先等 8 秒短重试再打一次路由
      await advanceTo(startedAt + 2_000)
      expect(up.callsOf("router").length, "路由报错不应重试").toBe(1)
      expect(up.callsOf("router").filter((c) => c.stream).length, "路由报错不应走流式兜底").toBe(0)
      expect(up.callsOf("panel").some((c) => c.id === "neko-tdd"), "路由报错后应立即改关键词选人,2 秒错峰后派发专家").toBe(true)

      const r = await settleWithClock(p)
      expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
      expect(r.status).toBe("ok")
      expect(r.routed).toBe(false)
      expect(r.done).toBe(r.selected)
    })
  })

  test("专家 400/401/403/404 直接失败:不等 8 秒短重试、不重发请求(默认 8 秒重试、假时钟)", async () => {
    for (const status of [400, 401, 403, 404]) {
      await withPanelRun(async ({ up, mod, ctrl, startedAt }) => {
        up.setRouter({ mode: "reply", reply: JSON.stringify(["neko-tdd"]) })
        up.setPanel("neko-tdd", { mode: "http", status })
        const p = mod.runExpertPanel("帮我补测试用例", ctrl.signal, "task-http-" + status, 1)
        let settled = false
        let result: any = null
        p.then((v) => { settled = true; result = v })
        await flushMicrotasks()
        await advanceTo(startedAt + 2_000)
        expect(up.callsOf("panel").length, status + ": 错峰 2 秒后应发出首次专家请求").toBe(1)
        // 直接失败:不应像 5xx 那样等 8 秒再重试,3 秒内就应结束
        await advanceTo(startedAt + 3_000)
        expect(up.callsOf("panel").length, status + ": 不应重试").toBe(1)
        expect(settled, status + ": 应在首次失败后立即结束,不等 8 秒重试").toBe(true)
        expect(result.status).toBe("all_failed")
        expect(result.selected).toBe(1)
        expect(result.done).toBe(0)
        expect(result.failed).toBe(1)
        expect(String(result.reason)).toContain(String(status))
        expect(up.callsOf("panel").filter((c) => c.stream).length, status + ": 不应走流式兜底").toBe(0)
        await advanceTo(startedAt + 20_000)
        expect(up.callsOf("panel").length, status + ": 之后也不应重试").toBe(1)
        expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
      })
    }
  })

  test("专家 500 仍按原逻辑等 8 秒短重试一次(假时钟)", async () => {
    await withPanelRun(async ({ up, mod, ctrl, startedAt }) => {
      up.setRouter({ mode: "reply", reply: JSON.stringify(["neko-tdd"]) })
      up.setPanel("neko-tdd", { mode: "http", status: 500 })
      const p = mod.runExpertPanel("帮我补测试用例", ctrl.signal, "task-http-500", 1)
      let settled = false
      let result: any = null
      p.then((v) => { settled = true; result = v })
      await flushMicrotasks()
      await advanceTo(startedAt + 2_000)
      expect(up.callsOf("panel").length, "错峰 2 秒后应发出首次专家请求").toBe(1)
      await advanceTo(startedAt + 2_000 + 7_999)
      expect(up.callsOf("panel").length, "8 秒短重试等待期间不应重发").toBe(1)
      expect(settled, "500 仍要等 8 秒短重试,不能立即结束").toBe(false)
      await advanceTo(startedAt + 2_000 + 8_000)
      expect(up.callsOf("panel").length, "500 失败后应按原逻辑短重试一次").toBe(2)
      const r = await settleWithClock(p, 5_000)
      expect(r.status).toBe("all_failed")
      expect(r.done).toBe(0)
      expect(r.failed).toBe(1)
      expect(up.callsOf("panel").length).toBe(2)
      expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
    })
  })

  test("专家非流式挂住:40 秒超时后仍留足 15 秒预算,走到流式兜底并成功", async () => {
    await withPanelRun(async ({ up, mod, ctrl, startedAt }) => {
      up.setRouter({ mode: "reply", reply: JSON.stringify(["neko-tdd"]) })
      up.setPanel("neko-tdd", { mode: "streamOnly" })
      const p = mod.runExpertPanel("帮我补测试用例", ctrl.signal, "task-a2", 1)
      const nonStream = () => up.callsOf("panel").filter((c) => !c.stream)
      const stream = () => up.callsOf("panel").filter((c) => c.stream)

      await flushMicrotasks()
      await advanceTo(startedAt + 2_000)
      expect(nonStream().length, "错峰 2 秒后应发出专家非流式请求").toBe(1)
      expect(stream().length).toBe(0)

      await advanceTo(startedAt + 41_999)
      expect(nonStream().length, "非流式 40 秒上限内不应重发").toBe(1)
      expect(stream().length, "非流式 40 秒还没到点,不应提前兜底").toBe(0)

      await advanceTo(startedAt + 42_000)
      expect(stream().length, "非流式挂满 40 秒后应换新 AbortController 走流式兜底(此时剩余 48 秒)").toBe(1)
      expect(nonStream().length).toBe(1)

      const r = await settleWithClock(p)
      expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
      expect(r.status).toBe("ok")
      expect(r.done).toBe(1)
      expect(r.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
    })
  })

  test("剩余不足 15 秒:不再发起流式兜底(默认 90 秒总截止,假时钟推进到只剩 10 秒)", async () => {
    await withPanelRun(async ({ up, mod, startedAt }) => {
      up.setRouter({ mode: "reply", reply: "[]" })
      up.setDefaultPanel({ mode: "emptyNonStream" })
      const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
      try {
        expect(mod.panelDeadlineMs(), "总截止默认应为 90 秒").toBe(90_000)
        jest.advanceTimersByTime(80_000)
        await flushMicrotasks()
        expect(budget.remainingMs()).toBe(10_000)

        const route = { baseURL: "http://127.0.0.1:9/v1", apiKey: "sk-fake-stage1", modelID: "fake-model", protocol: "openai", apiId: "api_a", apiName: "假上游" }
        const p = mod.runPanelAgent("你是「云测」(测试驱动工程师)。\n请给出意见", budget, undefined, route)
        const r = await settleWithClock(p, 20_000)
        expect(up.callsOf("panel").filter((c) => c.stream).length, "剩余 10 秒(<15 秒)不应发起流式兜底").toBe(0)
        expect(r.out, "剩余不足 15 秒时不能靠兜底拿到意见").toBe("")
        expect(r.err).toBeTruthy()
        expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
      } finally {
        budget.dispose()
      }
    })
  })

  test("5 位专家全部挂住:假时钟默认值下总时长不超过 90 秒,到点取消在途调用", async () => {
    await withPanelRun(async ({ up, mod, ctrl, startedAt }) => {
      up.setRouter({ mode: "reply", reply: JSON.stringify(["neko-tdd", "neko-security", "neko-plugin-dev", "neko-architect", "neko-reviewer"]) })
      up.setDefaultPanel({ mode: "hang" })
      const p = mod.runExpertPanel("全面检查", ctrl.signal, "task-a4a", 1)
      const r = await settleWithClock(p, 90_000)
      const elapsed = Date.now() - startedAt
      expect(elapsed, "5 位专家全部挂住时总时长也不能超过 90 秒").toBeLessThanOrEqual(90_000)
      expect(r.ms).toBeLessThanOrEqual(90_000)
      expect(r.selected).toBe(5)
      expect(r.done).toBe(0)
      expect(r.failed).toBe(5)
    })
  })

  test("5 位专家非流式都挂住:假时钟默认值下 90 秒内仍能靠流式兜底跑完部分专家,总时长不超过 90 秒", async () => {
    await withPanelRun(async ({ up, mod, ctrl, startedAt }) => {
      up.setRouter({ mode: "reply", reply: JSON.stringify(["neko-tdd", "neko-security", "neko-plugin-dev", "neko-architect", "neko-reviewer"]) })
      up.setDefaultPanel({ mode: "streamOnly" })
      const p = mod.runExpertPanel("全面检查", ctrl.signal, "task-a4b", 1)
      const r = await settleWithClock(p, 90_000)
      const elapsed = Date.now() - startedAt
      expect(elapsed, "5 位专家分批跑最坏耗时也不能超过 90 秒").toBeLessThanOrEqual(90_000)
      expect(r.ms).toBeLessThanOrEqual(90_000)
      expect(r.selected).toBe(5)
      expect(r.done, "首轮并发的 2 位专家应在 40 秒超时后靠流式兜底拿到意见").toBeGreaterThanOrEqual(2)
      expect(up.callsOf("panel").filter((c) => c.stream).length, "应有专家从非流式走到流式兜底").toBeGreaterThanOrEqual(2)
      expect(r.done + r.failed).toBe(5)
      expect(up.callsOf("panel").every((c) => c.at - startedAt <= 90_000), "90 秒后不应再发起新的专家请求").toBe(true)
    })
  })

  test("被预留裁剪的非流式超时遇真实定时器晚 2ms 触发:仍留够 15 秒走流式兜底(第 2 批边界)", async () => {
    await withPanelRun(async ({ up, mod, startedAt }) => {
      up.setPanel("neko-tdd", { mode: "streamOnly" })
      const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
      try {
        // 假时钟推进到剩余 46 秒:非流式超时会被预留裁剪为 min(40s, 46s - 15s - 安全余量)
        jest.advanceTimersByTime(44_000)
        await flushMicrotasks()
        expect(budget.remainingMs()).toBe(46_000)
        // 模拟真实定时器晚 2ms 触发:本次调用内新建的定时器统一延后 2ms(总截止定时器已在上面建好,不受影响)
        const origSetTimeout = globalThis.setTimeout
        globalThis.setTimeout = ((fn: any, ms?: number, ...args: any[]) => origSetTimeout(fn, (Number(ms) || 0) + 2, ...args)) as any
        try {
          const route = { baseURL: "http://127.0.0.1:9/v1", apiKey: "sk-fake-stage1", modelID: "fake-model", protocol: "openai", apiId: "api_a", apiName: "假上游" }
          const p = mod.runPanelAgent("你是「云测」(测试驱动工程师)。\n请给出意见", budget, undefined, route)
          await flushMicrotasks()
          expect(up.callsOf("panel").filter((c) => !c.stream).length).toBe(1)
          // 预留 15s + 1s 安全余量:非流式应在 30 秒超时(不是 31 秒),超时后剩余 16 秒 ≥ 15 秒
          await advanceTo(startedAt + 73_999)
          expect(up.callsOf("panel").filter((c) => c.stream).length, "非流式应提前 1 秒让出安全余量").toBe(0)
          await advanceTo(startedAt + 74_002)
          expect(up.callsOf("panel").filter((c) => c.stream).length, "定时器晚 2ms 触发后剩余 15998ms 仍 ≥ 15 秒,应走流式兜底").toBe(1)
          const r = await settleWithClock(p, 20_000)
          expect(r.out).toContain("专家意见:neko-tdd")
          expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
        } finally {
          globalThis.setTimeout = origSetTimeout
        }
      } finally {
        budget.dispose()
      }
    })
  })

  test("选专家禁用流式兜底:不扣 15 秒预留,剩余 20 秒仍用满 15 秒额度", async () => {
    await withPanelRun(async ({ up, mod, startedAt }) => {
      up.setRouter({ mode: "hang" })
      const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
      try {
        jest.advanceTimersByTime(70_000)
        await flushMicrotasks()
        expect(budget.remainingMs()).toBe(20_000)
        const route = { baseURL: "http://127.0.0.1:9/v1", apiKey: "sk-fake-stage1", modelID: "fake-model", protocol: "openai", apiId: "api_a", apiName: "假上游" }
        const p = mod.runPanelAgent("你是专家会诊的主脑调度器。只输出一个 JSON 数组。", budget, 15, route, null, 0, { noRetry: true, allowStreamFallback: false })
        let settled = false
        p.then(() => { settled = true })
        await flushMicrotasks()
        expect(up.callsOf("router").length).toBe(1)
        await advanceTo(startedAt + 84_999)
        expect(settled, "剩余 20 秒时选专家应拿满 15 秒,不能被扣掉 15 秒预留").toBe(false)
        expect(up.callsOf("router").filter((c) => c.stream).length).toBe(0)
        await advanceTo(startedAt + 85_000)
        const r = await p
        expect(r.out).toBe("")
        expect(r.err).toBeTruthy()
        expect(up.callsOf("router").length, "选专家不重试、不走流式兜底").toBe(1)
        expect(up.callsOf("router").filter((c) => c.stream).length).toBe(0)
      } finally {
        budget.dispose()
      }
    })
  })
})

// ---------------------------------------------------------------- B. 选人解析

describe("阶段1-B 选人解析(parseRouterIds)", () => {
  const mod = loadExpertModule(() => { throw new Error("parseRouterIds 不应发请求") }, [PACK])
  const members = mod.activeExpertMembers(PACK)

  test("id 列表:精确 id 原样返回", () => {
    expect(mod.parseRouterIds('["neko-tdd","neko-security"]', members)).toEqual(["neko-tdd", "neko-security"])
  })

  test("名字列表:唯一对应的专家名字转成 id", () => {
    expect(mod.parseRouterIds('["云测","云安"]', members)).toEqual(["neko-tdd", "neko-security"])
  })

  test("混合列表:id 与名字都能识别,名字转成 id", () => {
    expect(mod.parseRouterIds('["neko-tdd","云安"]', members)).toEqual(["neko-tdd", "neko-security"])
  })

  test("名字前后空白:trim 后唯一对应也能转成 id", () => {
    expect(mod.parseRouterIds('[" 云测 "]', members)).toEqual(["neko-tdd"])
  })

  test("名字与 id 重复:去重后只保留一个", () => {
    expect(mod.parseRouterIds('["云测","neko-tdd"]', members)).toEqual(["neko-tdd"])
  })

  test("非空数组里混入认不出的项:忽略认不出的,保留能认出的", () => {
    expect(mod.parseRouterIds('["查无此人","云测"]', members)).toEqual(["neko-tdd"])
  })

  test("非空数组但一个都认不出:返回 null(走关键词兜底),不能当成空数组", () => {
    expect(mod.parseRouterIds('["查无此人"]', members)).toBeNull()
    expect(mod.parseRouterIds('["查无此人","路人甲"]', members)).toBeNull()
  })

  test("明确返回空数组:才是「无需会诊」,返回空数组而不是 null", () => {
    expect(mod.parseRouterIds("[]", members)).toEqual([])
  })

  test("重名专家无法唯一对应:不映射,视为认不出(返回 null)", () => {
    const dup = [{ id: "neko-tdd", name: "云测", role: "" }, { id: "neko-security", name: "云测", role: "" }]
    expect(mod.parseRouterIds('["云测"]', dup)).toBeNull()
    expect(mod.parseRouterIds('["云测","neko-tdd"]', dup)).toEqual(["neko-tdd"])
  })

  test("6 个名字仍截断为最多 5 位", () => {
    expect(mod.parseRouterIds('["云测","云安","云远","云简","云严","云技"]', members))
      .toEqual(["neko-tdd", "neko-security", "neko-architect", "neko-simplifier", "neko-reviewer"])
  })

  test("非 JSON / 没有方括号 / 空输出:返回 null", () => {
    expect(mod.parseRouterIds("抱歉,这次不输出 JSON", members)).toBeNull()
    expect(mod.parseRouterIds("", members)).toBeNull()
    expect(mod.parseRouterIds(null, members)).toBeNull()
  })
})

describe("阶段1-B 选人解析(会诊流程:名字/混合/全部无效/空数组)", () => {
  async function runQuick(routerReply: string, text: string) {
    jest.useFakeTimers()
    jest.setSystemTime(T0)
    const up = createFakeUpstream()
    const mod = loadExpertModule(up.fetchImpl, [PACK])
    const ctrl = new AbortController()
    try {
      up.setRouter({ mode: "reply", reply: routerReply })
      up.setDefaultPanel({ mode: "ok" })
      const p = mod.runExpertPanel(text, ctrl.signal, "task-b", 1)
      const r = await settleWithClock(p, 30_000)
      return { r, panelIds: up.callsOf("panel").map((c) => c.id) }
    } finally {
      ctrl.abort()
      await flushMicrotasks()
      jest.useRealTimers()
    }
  }

  test("主脑返回 id 列表:照常召集(routed=true)", async () => {
    const { r, panelIds } = await runQuick(JSON.stringify(["neko-tdd"]), "帮我看看")
    expect(r.status).toBe("ok")
    expect(r.routed).toBe(true)
    expect(r.selected).toBe(1)
    expect(r.done).toBe(1)
    expect(panelIds).toEqual(["neko-tdd"])
  })

  test("主脑返回专家名字:能唯一对应就转成 id,照常召集对应专家(routed=true)", async () => {
    const { r, panelIds } = await runQuick(JSON.stringify(["云测", "云安"]), "帮我看看")
    expect(r.status).toBe("ok")
    expect(r.routed).toBe(true)
    expect(r.selected).toBe(2)
    expect(r.done).toBe(2)
    expect(panelIds.sort()).toEqual(["neko-security", "neko-tdd"])
  })

  test("主脑返回 id+名字混合:都能识别并去重,照常召集", async () => {
    const { r, panelIds } = await runQuick(JSON.stringify(["neko-tdd", "云安"]), "帮我看看")
    expect(r.status).toBe("ok")
    expect(r.routed).toBe(true)
    expect(r.selected).toBe(2)
    expect(panelIds.sort()).toEqual(["neko-security", "neko-tdd"])
  })

  test("主脑返回非空数组但一个都认不出:返回 null 走关键词兜底(routed=false),不能当成无需会诊", async () => {
    const { r, panelIds } = await runQuick(JSON.stringify(["查无此人"]), "帮我做个插件")
    expect(r.status).not.toBe("no_experts")
    expect(r.reason).not.toContain("无需会诊")
    expect(r.routed).toBe(false)
    expect(r.selected).toBeGreaterThanOrEqual(1)
    expect(r.done).toBe(r.selected)
    expect(panelIds).toContain("neko-plugin-dev")
    expect(r.members.filter((m: any) => m.status === "unselected").every((m: any) => m.err === "本次未召集(关键词兜底)")).toBe(true)
  })

  test("主脑明确返回空数组:才是「无需会诊」,不调专家面板、routed=false", async () => {
    const { r, panelIds } = await runQuick("[]", "今天随便聊聊天")
    expect(r.status).toBe("no_experts")
    expect(r.reason).toContain("无需会诊")
    expect(r.routed).toBe(false)
    expect(r.selected).toBe(0)
    expect(r.done).toBe(0)
    expect(r.failed).toBe(0)
    expect(panelIds.length).toBe(0)
    expect(r.members.length).toBeGreaterThan(0)
    expect(r.members.every((m: any) => m.status === "unselected" && m.err === "本次未召集")).toBe(true)
  })

  test("非空数组含认不出的项+有效名字:忽略认不出的,按有效名字召集(routed=true)", async () => {
    const { r, panelIds } = await runQuick(JSON.stringify(["查无此人", "云测"]), "检查安全")
    expect(r.status).toBe("ok")
    expect(r.routed).toBe(true)
    expect(r.selected).toBe(1)
    expect(r.done).toBe(1)
    expect(panelIds).toEqual(["neko-tdd"])
  })
})

// ---------------------------------------------------------------- 阶段4-D:会诊用量按实际发出的请求记账

describe("阶段4-D 会诊用量漏记修复(假时钟 + 假 fetch)", () => {
  const ROUTE = { baseURL: "http://127.0.0.1:9/v1", apiKey: "sk-fake-stage4", modelID: "fake-model", protocol: "openai", apiId: "api_a", apiName: "假上游" }
  const runAgent = async (up: FakeUpstream, mod: ExpertModule, budget: any, bucket: any) => {
    // 提示词带专家名(你是「云测」),假上游才会把它识别成 neko-tdd 面板请求
    const p = mod.runPanelAgent("你是「云测」,请给出结论/依据/风险/建议四段意见", budget, 40, ROUTE, bucket, 0)
    return await settleWithClock(p, 90_000)
  }

  test("非流式超时 + 流式兜底成功:两次请求都计次(超时那次记未统计),兜底 usage 计入", async () => {
    await withPanelRun(async ({ up, mod, ctrl }) => {
      up.setPanel("neko-tdd", { mode: "streamOnly", usage: { input: 12, output: 3, reasoning: 1 } })
      const budget = mod.createPanelBudget(ctrl.signal, 90_000)
      const bucket = mod.makeUsageBucket()
      try {
        const r = await runAgent(up, mod, budget, bucket)
        expect(r.out).toContain("专家意见:neko-tdd")
        expect(up.callsOf("panel").length, "非流式超时 1 次 + 流式兜底 1 次").toBe(2)
        const u = mod.snapshotUsage(bucket)
        expect(u).toMatchObject({ input: 12, output: 3, reasoning: 1, tokens: 16, calls: 2, unknown: 1 })
        expect(u.byModel["fake-model"]).toMatchObject({ calls: 1, tokens: 16 })
      } finally {
        budget.dispose()
      }
    })
  })

  test("非流式空内容带 usage + 流式兜底成功带 usage:两次请求的 usage 相加,不互相覆盖", async () => {
    await withPanelRun(async ({ up, mod, ctrl }) => {
      up.setPanel("neko-tdd", { mode: "emptyNonStream", usage: { input: 10, output: 2 }, streamUsage: { input: 20, output: 4 } })
      const budget = mod.createPanelBudget(ctrl.signal, 90_000)
      const bucket = mod.makeUsageBucket()
      try {
        const r = await runAgent(up, mod, budget, bucket)
        expect(r.out).toContain("专家意见:neko-tdd")
        expect(up.callsOf("panel").length).toBe(2)
        const u = mod.snapshotUsage(bucket)
        expect(u, "非流式 {10,2} + 流式 {20,4} 都要计入").toMatchObject({ input: 30, output: 6, reasoning: 0, tokens: 36, calls: 2, unknown: 0 })
        expect(u.byModel["fake-model"]).toMatchObject({ calls: 2, tokens: 36 })
      } finally {
        budget.dispose()
      }
    })
  })

  test("非流式空内容带 usage + 流式兜底 500 带 usage:兜底那次 usage 也计入(5xx 短重试一轮同样逐次计)", async () => {
    await withPanelRun(async ({ up, mod, ctrl }) => {
      up.setPanel("neko-tdd", { mode: "emptyStreamHttp", status: 500, usage: { input: 10, output: 2 }, streamUsage: { input: 5, output: 1 } })
      const budget = mod.createPanelBudget(ctrl.signal, 90_000)
      const bucket = mod.makeUsageBucket()
      try {
        const r = await runAgent(up, mod, budget, bucket)
        expect(r.out).toBe("")
        // 每次尝试:非流式空内容 1 次 + 流式兜底 500 1 次;5xx 短重试一轮 → 共 4 次请求
        expect(up.callsOf("panel").length).toBe(4)
        const u = mod.snapshotUsage(bucket)
        // 4 次请求都带 usage:{10,2}×2 + {5,1}×2 = {30,6},不能丢掉兜底两次 {5,1}
        expect(u).toMatchObject({ input: 30, output: 6, reasoning: 0, tokens: 36, calls: 4, unknown: 0 })
        expect(u.byModel["fake-model"]).toMatchObject({ calls: 4, tokens: 36 })
      } finally {
        budget.dispose()
      }
    })
  })

  test("未发请求不计次:预算已截止 / 已停止时不发 fetch,calls 与 unknown 都不增(不产生幽灵调用)", async () => {
    await withPanelRun(async ({ up, mod, ctrl }) => {
      // ① runPanelAgent 入口就发现预算不够/已停止:直接返回,不发 fetch,也不计次
      const budget1 = mod.createPanelBudget(ctrl.signal, 0)
      const bucket1 = mod.makeUsageBucket()
      mod.recordCallUsage(bucket1, { input: 1, output: 1, reasoning: 0 }, "fake-model") // 预置 1 次已有 known 调用
      try {
        const r1 = await runAgent(up, mod, budget1, bucket1)
        expect(r1.out).toBe("")
        expect(up.calls.length, "预算已截止不应发出任何请求").toBe(0)
        const u1 = mod.snapshotUsage(bucket1)
        expect(u1, "没发请求不能多出 calls/unknown").toMatchObject({ input: 1, output: 1, tokens: 2, calls: 1, unknown: 0 })
      } finally {
        budget1.dispose()
      }
      // ② runPanelAgent 入口检查时还剩预算,但进入 providerChat 时已停止/已到总截止(未调用 fetch):
      //    也不能记成一次未统计调用(旧代码 :1084 仍 recordCallUsage → 幽灵 calls/unknown)
      const mkStubBudget = (kind: "stopped" | "deadline") => ({
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        deadlineAt: 0,
        isUserStopped: () => kind === "stopped",
        isDeadline: () => kind === "deadline",
        remainingMs: () => 60_000,
        dispose() {},
      })
      for (const kind of ["stopped", "deadline"] as const) {
        const bucket2 = mod.makeUsageBucket()
        mod.recordCallUsage(bucket2, { input: 1, output: 1, reasoning: 0 }, "fake-model")
        const r2 = await runAgent(up, mod, mkStubBudget(kind), bucket2)
        expect(r2.out).toBe("")
        expect(up.calls.length, kind + ":未发 fetch").toBe(0)
        const u2 = mod.snapshotUsage(bucket2)
        expect(u2, kind + ":没发请求不能产生幽灵 calls/unknown").toMatchObject({ input: 1, output: 1, tokens: 2, calls: 1, unknown: 0 })
      }
    })
  })
})

// ---------------------------------------------------------------- 阶段1-C:流式兜底预留只在可兜底时扣 + 最小请求预算

describe("阶段1-C 超时预留与最小请求预算(假时钟 + 默认 40s / 15s+1s / 90s)", () => {
  const routeOf = (protocol: ProtocolName) => ({
    baseURL: "http://127.0.0.1:9/v1", apiKey: "sk-fake-stage1", modelID: "fake-model", protocol, apiId: "api_a", apiName: "假上游",
  })
  const PROTOCOLS3: ProtocolName[] = ["openai", "anthropic", "google"]

  test("剩余 38 秒:仅 OpenAI 兼容扣 16 秒预留(22 秒非流式超时后流式兜底),Anthropic/Google 不扣(25 秒延迟响应成功)", async () => {
    for (const protocol of PROTOCOLS3) {
      await withPanelRun(async ({ up, mod, startedAt }) => {
        const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
        try {
          expect(mod.panelDeadlineMs(), "总截止默认应为 90 秒").toBe(90_000)
          jest.advanceTimersByTime(52_000)
          await flushMicrotasks()
          expect(budget.remainingMs()).toBe(38_000)
          if (protocol === "openai") up.setPanel("neko-tdd", { mode: "streamOnly" })
          else up.setPanel("neko-tdd", { mode: "ok", delayMs: 25_000 })
          const p = mod.runPanelAgent("你是「云测」(测试驱动工程师)。\n请给出意见", budget, undefined, routeOf(protocol))
          const r = await settleWithClock(p, 40_000)
          const panel = up.callsOf("panel")
          expect(panel.length, protocol + ":请求都应走所选协议").toBeGreaterThanOrEqual(1)
          expect(panel.every((c) => c.protocol === protocol), protocol + ":请求 URL 应对应所选协议").toBe(true)
          if (protocol === "openai") {
            expect(panel.length, "openai:非流式超时 + 流式兜底各 1 次").toBe(2)
            expect(panel[0].stream).toBe(false)
            expect(panel[0].at - startedAt, "openai:派发即发非流式").toBe(52_000)
            expect(panel[1].stream, "openai:非流式 22 秒超时后应走流式兜底").toBe(true)
            expect(panel[1].at - startedAt, "openai:38-16=22 秒后应发起流式兜底").toBe(52_000 + 22_000)
            expect(r.out).toContain("专家意见:neko-tdd")
          } else {
            expect(panel.length, protocol + ":非 streamable 协议不应走流式兜底、不应重试").toBe(1)
            expect(panel[0].stream).toBe(false)
            expect(panel[0].at - startedAt, protocol + ":派发即发非流式").toBe(52_000)
            expect(r.out, protocol + ":不扣 16 秒预留,剩余 38 秒应能等到 25 秒延迟响应").toContain("专家意见:neko-tdd")
            expect(Date.now() - startedAt, protocol + ":25 秒延迟响应应在 77 秒完成").toBe(52_000 + 25_000)
          }
          expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
        } finally {
          budget.dispose()
        }
      })
    }
  }, 30000)

  test("剩余 16.5 秒(扣预留后不足 15 秒):不扣预留,三种协议都拿满 16.5 秒等到 16.2 秒响应,不发毫秒级请求", async () => {
    for (const protocol of PROTOCOLS3) {
      await withPanelRun(async ({ up, mod, startedAt }) => {
        const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
        try {
          jest.advanceTimersByTime(73_500)
          await flushMicrotasks()
          expect(budget.remainingMs()).toBe(16_500)
          up.setPanel("neko-tdd", { mode: "ok", delayMs: 16_200 })
          const p = mod.runPanelAgent("你是「云测」(测试驱动工程师)。\n请给出意见", budget, undefined, routeOf(protocol))
          const r = await settleWithClock(p, 20_000)
          const panel = up.callsOf("panel")
          expect(panel.length, protocol + ":16.5s 预算应一次非流式成功,不重试不兜底").toBe(1)
          expect(panel[0].stream).toBe(false)
          expect(panel[0].at - startedAt).toBe(73_500)
          expect(r.out, protocol + ":16.5-16=0.5s<15s 不扣预留,应能等到 16.2 秒响应").toContain("专家意见:neko-tdd")
          expect(Date.now() - startedAt, protocol + ":应在 16.2 秒后拿到响应").toBe(73_500 + 16_200)
          expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
        } finally {
          budget.dispose()
        }
      })
    }
  }, 30000)

  test("剩余 16.1 秒(略高于 16 秒):不扣预留,不提前中止、不提前流式兜底,用满 16.1 秒才结束", async () => {
    for (const protocol of PROTOCOLS3) {
      await withPanelRun(async ({ up, mod, startedAt }) => {
        const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
        try {
          jest.advanceTimersByTime(73_900)
          await flushMicrotasks()
          expect(budget.remainingMs()).toBe(16_100)
          up.setPanel("neko-tdd", { mode: "hang" })
          const p = mod.runPanelAgent("你是「云测」(测试驱动工程师)。\n请给出意见", budget, undefined, routeOf(protocol))
          let settled = false
          let result: any = null
          p.then((v) => { settled = true; result = v })
          await flushMicrotasks()
          expect(up.callsOf("panel").length, protocol + ":派发即发非流式").toBe(1)
          expect(up.callsOf("panel")[0].at - startedAt).toBe(73_900)
          await advanceTo(startedAt + 73_999)
          expect(settled, protocol + ":剩余 16.1 秒不能被裁成 99ms 提前超时").toBe(false)
          await advanceTo(startedAt + 74_000)
          expect(settled, protocol + ":剩余 16.1 秒不能被裁成 100ms 提前超时").toBe(false)
          expect(up.callsOf("panel").filter((c) => c.stream).length, protocol + ":16.1 秒时不应发起流式兜底").toBe(0)
          await advanceTo(startedAt + 73_900 + 16_099)
          expect(settled, protocol + ":应拿满 16.1 秒预算").toBe(false)
          await advanceTo(startedAt + 73_900 + 16_100)
          expect(settled, protocol + ":16.1 秒用满后应结束").toBe(true)
          expect(result.out).toBe("")
          expect(["响应超时", "会诊总时限已到"]).toContain(result.err)
          expect(up.callsOf("panel").length, protocol + ":超时后不应重试或兜底").toBe(1)
          expect(up.callsOf("panel").filter((c) => c.stream).length).toBe(0)
          expect(Date.now() - startedAt).toBe(90_000)
        } finally {
          budget.dispose()
        }
      })
    }
  }, 30000)

  test("剩余不足 1 秒(999ms/900ms):三种协议都不发起 fetch,按超时返回并带完整原因,不产生幽灵用量;边界 1000ms 正常发起", async () => {
    for (const protocol of PROTOCOLS3) {
      for (const [remaining, shouldSend] of [[1000, true], [999, false], [900, false]] as const) {
        await withPanelRun(async ({ up, mod, startedAt }) => {
          const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
          try {
            jest.advanceTimersByTime(90_000 - remaining)
            await flushMicrotasks()
            expect(budget.remainingMs()).toBe(remaining)
            up.setPanel("neko-tdd", { mode: "ok" })
            const bucket = mod.makeUsageBucket()
            mod.recordCallUsage(bucket, { input: 1, output: 1, reasoning: 0 }, "fake-model")
            const p = mod.runPanelAgent("你是「云测」(测试驱动工程师)。\n请给出意见", budget, undefined, routeOf(protocol), bucket)
            const r = await settleWithClock(p, 5_000)
            if (shouldSend) {
              expect(up.callsOf("panel").length, protocol + ":剩余 1000ms 达到最小请求预算,应发起请求").toBe(1)
              expect(up.callsOf("panel")[0].protocol).toBe(protocol)
              expect(r.out).toContain("专家意见:neko-tdd")
              expect(r.err).toBe("")
            } else {
              expect(up.calls.length, protocol + ":剩余 " + remaining + "ms 不足 1 秒,不得发起任何 fetch").toBe(0)
              expect(r.out).toBe("")
              expect(r.err, protocol + ":按超时返回并带完整原因").toContain("响应超时")
              expect(r.err, protocol + ":原因要说明剩余预算不足/未发起请求").toMatch(/剩余预算不足|未发起请求/)
              expect(r.usage, protocol + ":未发请求不计次").toBeNull()
              const u = mod.snapshotUsage(bucket)
              expect(u, protocol + ":未发请求不产生幽灵 calls/unknown").toMatchObject({ input: 1, output: 1, tokens: 2, calls: 1, unknown: 0 })
            }
            expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
          } finally {
            budget.dispose()
          }
        })
      }
    }
  }, 30000)

  test("剩余 500ms:providerChat 与 runPanelAgent 都不发 fetch(sent:false,usages 为空),按超时返回", async () => {
    await withPanelRun(async ({ up, mod, startedAt }) => {
      const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
      try {
        jest.advanceTimersByTime(89_500)
        await flushMicrotasks()
        expect(budget.remainingMs()).toBe(500)
        up.setPanel("neko-tdd", { mode: "hang" })
        const r = await settleWithClock(
          mod.providerChat(routeOf("openai"), "你是「云测」(测试驱动工程师)。\n请给出意见", 40_000, 2048, budget.signal, budget),
          5_000,
        )
        expect(up.calls.length, "剩余 500ms 不足 1 秒:providerChat 不得发起 fetch").toBe(0)
        expect(r.ok).toBe(false)
        expect(r.error).toContain("响应超时")
        expect(r.error).toMatch(/剩余预算不足|未发起请求/)
        expect(r.usages, "未发请求:usages 为空(sent:false)").toEqual([])
        // runPanelAgent 在剩余 500ms 同样不发请求,按超时返回
        const bucket = mod.makeUsageBucket()
        mod.recordCallUsage(bucket, { input: 1, output: 1, reasoning: 0 }, "fake-model")
        const r2 = await mod.runPanelAgent("你是「云测」(测试驱动工程师)。\n请给出意见", budget, undefined, routeOf("openai"), bucket)
        expect(up.calls.length, "runPanelAgent 也不得发起 fetch").toBe(0)
        expect(r2.out).toBe("")
        expect(r2.err).toBe("响应超时")
        expect(mod.snapshotUsage(bucket), "未发请求不产生幽灵 calls/unknown").toMatchObject({ input: 1, output: 1, tokens: 2, calls: 1, unknown: 0 })
        expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
      } finally {
        budget.dispose()
      }
    })
  }, 30000)

  test("5 位专家每位 25 秒(并发 2、错峰 2 秒):不支持流式兜底的 Anthropic / Google 都拿到 5/5,总时长不超过 90 秒", async () => {
    const ids = ["neko-tdd", "neko-security", "neko-plugin-dev", "neko-architect", "neko-reviewer"]
    for (const protocol of ["anthropic", "google"] as const) {
      await withPanelRun(async ({ up, mod, ctrl, startedAt }) => {
        expect(mod.panelDeadlineMs(), "总截止默认应为 90 秒").toBe(90_000)
        up.setRouter({ mode: "reply", reply: JSON.stringify(ids) })
        up.setDefaultPanel({ mode: "ok", delayMs: 25_000 })
        const p = mod.runExpertPanel("全面检查", ctrl.signal, "task-stage1-5x25-" + protocol, 1)
        const r = await settleWithClock(p, 90_000)
        const elapsed = Date.now() - startedAt
        const panelCalls = up.callsOf("panel")
        expect(r.selected, protocol + ":应选满 5 位").toBe(5)
        expect(r.status, protocol + ":5 位都应拿到意见").toBe("ok")
        expect(r.done, protocol + ":不支持流式兜底的协议不扣 16 秒预留,应拿到 5/5").toBe(5)
        expect(r.failed).toBe(0)
        expect(elapsed, protocol + ":总时长不超过 90 秒").toBeLessThanOrEqual(90_000)
        expect(r.ms, protocol + ":r.ms 不超过 90 秒").toBeLessThanOrEqual(90_000)
        expect(panelCalls.length, protocol + ":每位专家各 1 次非流式请求").toBe(5)
        expect(panelCalls.filter((c) => c.stream).length, protocol + ":不应走流式兜底").toBe(0)
        expect(panelCalls.every((c) => c.protocol === protocol), protocol + ":请求 URL 应对应所选协议").toBe(true)
        expect(panelCalls[4].at - startedAt, protocol + ":第 5 位应在约 52 秒(剩余约 38 秒)派发").toBeGreaterThanOrEqual(50_000)
        expect(panelCalls[4].at - startedAt, protocol + ":第 5 位应在约 52 秒(剩余约 38 秒)派发").toBeLessThanOrEqual(55_000)
        for (const id of ids) {
          expect(r.members.find((x: any) => x.id === id), protocol + ":" + id + " 应完成").toMatchObject({ status: "done" })
        }
      }, { protocol })
    }
  }, 30000)

  test("panelErrText 保留「未发起请求/剩余预算不足」完整原因,既有归类不变", () => {
    const mod = loadExpertModule(() => { throw new Error("panelErrText 不应发请求") }, [PACK])
    const full = mod.panelErrText({ error: "响应超时：剩余预算不足，未发起请求" })
    expect(full, "不能折叠成「响应超时」,要保留完整原因").toContain("响应超时")
    expect(full, "要保留剩余预算不足").toContain("剩余预算不足")
    expect(full, "要保留未发起请求").toContain("未发起请求")
    // 守卫:既有归类保持不变
    expect(mod.panelErrText({ error: "请求 timeout" })).toBe("响应超时")
    expect(mod.panelErrText({ error: "HTTP 429 rate limit" })).toBe("上游限流")
    expect(mod.panelErrText({ error: "" })).toBe("没有输出")
  })

  test("会诊成员剩余预算不足 1 秒:slot.err 与 reason 显示完整原因,全程不发 fetch", async () => {
    await withPanelRun(async ({ up, mod, ctrl, startedAt }) => {
      up.setRouter({ mode: "reply", reply: JSON.stringify(["neko-tdd", "neko-security"]) })
      up.setDefaultPanel({ mode: "ok" })
      const p = mod.runExpertPanel("测试与安全", ctrl.signal, "task-minreq-slot", 1)
      const r = await settleWithClock(p, 5_000)
      expect(up.calls.length, "剩余预算不足 1 秒:主脑与成员都不应发 fetch").toBe(0)
      expect(r.selected).toBe(2)
      expect(r.done).toBe(0)
      expect(r.failed).toBe(2)
      expect(r.status).toBe("all_failed")
      expect(r.reason).toContain("响应超时")
      expect(r.reason).toMatch(/剩余预算不足|未发起请求/)
      const sel = r.members.filter((m: any) => m.status !== "unselected")
      expect(sel.length).toBe(2)
      for (const m of sel) {
        expect(m.status).toBe("error")
        expect(m.err, "slot.err 也要显示完整原因").toContain("响应超时")
        expect(m.err, "slot.err 要说明未发起请求").toContain("未发起请求")
        expect(m.err, "slot.err 要说明剩余预算不足").toContain("剩余预算不足")
      }
      expect(r.ms).toBeLessThanOrEqual(900)
      expect(Date.now() - startedAt).toBeLessThanOrEqual(900)
    }, { env: { WB_EXPERT_PANEL_DEADLINE_MS: "900", WB_EXPERT_PANEL_STAGGER_MS: "20" } })
  })
})

// ---------------------------------------------------------------- 阶段2-A:同一轮同路由非流式成功后不再预留流式兜底

describe("阶段2-A 同一轮同路由非流式已成功后不再预留(假时钟 + 默认 40s / 15s+1s / 90s)", () => {
  const routeOf = (overrides: Record<string, any> = {}) => ({
    baseURL: "http://127.0.0.1:9/v1", apiKey: "sk-fake-stage2a", modelID: "fake-model", protocol: "openai" as ProtocolName, apiId: "api_a", apiName: "假上游",
    ...overrides,
  })
  const PANEL_PROMPT = (name: string) => `你是「${name}」(专家)。\n请给出意见`
  const IDS5 = ["neko-tdd", "neko-security", "neko-plugin-dev", "neko-architect", "neko-reviewer"]

  test("OpenAI 兼容 5 位专家每位 25 秒(并发 2、错峰 2 秒):同路由非流式已成功后不再预留,拿到 5/5、总时长不超过 90 秒", async () => {
    await withPanelRun(async ({ up, mod, ctrl, startedAt }) => {
      expect(mod.panelDeadlineMs(), "总截止默认应为 90 秒").toBe(90_000)
      up.setRouter({ mode: "reply", reply: JSON.stringify(IDS5) })
      up.setDefaultPanel({ mode: "ok", delayMs: 25_000 })
      const p = mod.runExpertPanel("全面检查", ctrl.signal, "task-stage2-openai-5x25", 1)
      const r = await settleWithClock(p, 90_000)
      const elapsed = Date.now() - startedAt
      const panelCalls = up.callsOf("panel")
      expect(r.selected, "应选满 5 位").toBe(5)
      expect(r.status, "OpenAI 兼容 5 位都应拿到意见(修前第 5 位只剩 22 秒非流式预算,4/5 partial)").toBe("ok")
      expect(r.done, "应拿到 5/5").toBe(5)
      expect(r.failed).toBe(0)
      expect(elapsed, "总时长不超过 90 秒").toBeLessThanOrEqual(90_000)
      expect(r.ms, "r.ms 不超过 90 秒").toBeLessThanOrEqual(90_000)
      expect(panelCalls.length, "每位专家各 1 次非流式请求").toBe(5)
      expect(panelCalls.filter((c) => c.stream).length, "不应走流式兜底").toBe(0)
      expect(panelCalls.every((c) => c.protocol === "openai"), "请求 URL 应对应 OpenAI 兼容").toBe(true)
      expect(panelCalls[4].at - startedAt, "第 5 位应在约 52 秒(剩余约 38 秒)派发").toBeGreaterThanOrEqual(50_000)
      expect(panelCalls[4].at - startedAt, "第 5 位应在约 52 秒(剩余约 38 秒)派发").toBeLessThanOrEqual(55_000)
      for (const id of IDS5) {
        expect(r.members.find((x: any) => x.id === id), id + " 应完成").toMatchObject({ status: "done" })
      }
    }, { protocol: "openai" })
  }, 30000)

  test("同轮同路由非流式成功后:剩余 38 秒直接拿满 38 秒,25 秒延迟响应成功,不再扣 16 秒预留", async () => {
    await withPanelRun(async ({ up, mod, startedAt }) => {
      const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
      try {
        jest.advanceTimersByTime(52_000)
        await flushMicrotasks()
        expect(budget.remainingMs()).toBe(38_000)
        const route = routeOf()
        up.setPanel("neko-tdd", { mode: "ok" })
        const r1 = await settleWithClock(mod.runPanelAgent(PANEL_PROMPT("云测"), budget, undefined, route), 5_000)
        expect(r1.out).toContain("专家意见:neko-tdd")
        up.setPanel("neko-tdd", { mode: "ok", delayMs: 25_000 })
        const r2 = await settleWithClock(mod.runPanelAgent(PANEL_PROMPT("云测"), budget, undefined, route), 40_000)
        const panel = up.callsOf("panel")
        expect(panel.length, "两次都是非流式成功,不应发流式兜底").toBe(2)
        expect(panel[1].stream).toBe(false)
        expect(panel[1].at - startedAt).toBe(52_000)
        expect(r2.out, "同路由非流式已成功过:剩余 38 秒应能等到 25 秒响应").toContain("专家意见:neko-tdd")
        expect(Date.now() - startedAt, "应在 52+25=77 秒完成").toBe(77_000)
        expect(panel.filter((c) => c.stream).length).toBe(0)
        expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
      } finally {
        budget.dispose()
      }
    })
  }, 30000)

  test("同轮同路由非流式从未成功过(仅流式兜底成功)时:后续仍保留 16 秒预留与流式兜底", async () => {
    await withPanelRun(async ({ up, mod, startedAt }) => {
      const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
      try {
        jest.advanceTimersByTime(52_000)
        await flushMicrotasks()
        expect(budget.remainingMs()).toBe(38_000)
        const route = routeOf()
        // 第一次:非流式 200 空内容(不算成功) → 流式兜底成功;非流式从未成功过
        up.setPanel("neko-tdd", { mode: "emptyNonStream" })
        const r1 = await settleWithClock(mod.runPanelAgent(PANEL_PROMPT("云测"), budget, undefined, route), 5_000)
        expect(r1.out).toContain("专家意见:neko-tdd")
        expect(up.callsOf("panel").map((c) => c.stream)).toEqual([false, true])
        // 第二次:仍应扣 16 秒预留 → 38-16=22 秒非流式超时后走流式兜底
        up.setPanel("neko-tdd", { mode: "streamOnly" })
        const r2 = await settleWithClock(mod.runPanelAgent(PANEL_PROMPT("云测"), budget, undefined, route), 30_000)
        const panel = up.callsOf("panel")
        expect(panel.length, "第二次:非流式 + 流式兜底各 1 次").toBe(4)
        expect(panel[2].stream).toBe(false)
        expect(panel[2].at - startedAt, "第二次非流式在 52 秒派发").toBe(52_000)
        expect(panel[3].stream, "仅流式成功不算非流式成功过,仍应走流式兜底").toBe(true)
        expect(panel[3].at - startedAt, "38-16=22 秒后发起流式兜底").toBe(52_000 + 22_000)
        expect(r2.out).toContain("专家意见:neko-tdd")
        expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
      } finally {
        budget.dispose()
      }
    })
  }, 30000)

  test("禁用流式兜底的调用(主脑路由 allowStreamFallback:false)非流式成功:不减免后续同路由的 16 秒预留", async () => {
    await withPanelRun(async ({ up, mod, startedAt }) => {
      const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
      try {
        jest.advanceTimersByTime(52_000)
        await flushMicrotasks()
        expect(budget.remainingMs()).toBe(38_000)
        const route = routeOf()
        up.setRouter({ mode: "reply", reply: "[]" })
        const r1 = await settleWithClock(
          mod.runPanelAgent("你是专家会诊的主脑调度器。只输出一个 JSON 数组。", budget, 15, route, null, 0, { noRetry: true, allowStreamFallback: false }),
          5_000,
        )
        expect(r1.out).toBe("[]")
        up.setPanel("neko-tdd", { mode: "streamOnly" })
        const r2 = await settleWithClock(mod.runPanelAgent(PANEL_PROMPT("云测"), budget, undefined, route), 30_000)
        const panel = up.callsOf("panel")
        expect(panel.length, "专家:非流式超时 + 流式兜底各 1 次").toBe(2)
        expect(panel[0].stream).toBe(false)
        expect(panel[0].at - startedAt).toBe(52_000)
        expect(panel[1].stream, "主脑路由禁用兜底,其成功不应减免专家路由的预留").toBe(true)
        expect(panel[1].at - startedAt, "38-16=22 秒后发起流式兜底").toBe(52_000 + 22_000)
        expect(r2.out).toContain("专家意见:neko-tdd")
      } finally {
        budget.dispose()
      }
    })
  }, 30000)

  test("同 budget 内路由 A 非流式成功不减免路由 B(仅换 modelID / apiId / baseURL 任一都算不同路由),路由 B 仍保留 16 秒预留", async () => {
    const variants: Array<[string, Record<string, any>]> = [
      ["modelID", { modelID: "model-B" }],
      ["apiId", { apiId: "api_b", apiName: "假上游B" }],
      ["baseURL", { baseURL: "http://127.0.0.1:10/v1" }],
    ]
    for (const [label, patch] of variants) {
      await withPanelRun(async ({ up, mod, startedAt }) => {
        const budget = mod.createPanelBudget(null, mod.panelDeadlineMs())
        try {
          jest.advanceTimersByTime(52_000)
          await flushMicrotasks()
          expect(budget.remainingMs()).toBe(38_000)
          const routeA = routeOf()
          const routeB = routeOf(patch)
          up.setPanel("neko-tdd", { mode: "ok" })
          const r1 = await settleWithClock(mod.runPanelAgent(PANEL_PROMPT("云测"), budget, undefined, routeA), 5_000)
          expect(r1.out).toContain("专家意见:neko-tdd")
          up.setPanel("neko-security", { mode: "streamOnly" })
          const r2 = await settleWithClock(mod.runPanelAgent(PANEL_PROMPT("云安"), budget, undefined, routeB), 30_000)
          const panel = up.callsOf("panel")
          expect(panel.length, label + ":路由 B 应非流式超时 + 流式兜底各 1 次").toBe(3)
          expect(panel[1].id).toBe("neko-security")
          expect(panel[1].stream).toBe(false)
          expect(panel[1].at - startedAt, label + ":路由 B 在 52 秒派发").toBe(52_000)
          expect(panel[2].stream, label + ":换 " + label + " 后仍应保留 16 秒预留并走流式兜底").toBe(true)
          expect(panel[2].at - startedAt, label + ":38-16=22 秒后发起流式兜底").toBe(52_000 + 22_000)
          expect(r2.out).toContain("专家意见:neko-security")
        } finally {
          budget.dispose()
        }
      })
    }
  }, 30000)

  test("下一轮(新建 budget)同路由仍保留 16 秒预留与流式兜底,记录不串轮", async () => {
    await withPanelRun(async ({ up, mod, startedAt }) => {
      const route = routeOf()
      const b1 = mod.createPanelBudget(null, mod.panelDeadlineMs())
      try {
        jest.advanceTimersByTime(52_000)
        await flushMicrotasks()
        expect(b1.remainingMs()).toBe(38_000)
        up.setPanel("neko-tdd", { mode: "ok" })
        const r1 = await settleWithClock(mod.runPanelAgent(PANEL_PROMPT("云测"), b1, undefined, route), 5_000)
        expect(r1.out).toContain("专家意见:neko-tdd")
      } finally {
        b1.dispose()
      }
      const b2 = mod.createPanelBudget(null, mod.panelDeadlineMs())
      try {
        jest.advanceTimersByTime(52_000)
        await flushMicrotasks()
        expect(b2.remainingMs()).toBe(38_000)
        up.setPanel("neko-tdd", { mode: "streamOnly" })
        const r2 = await settleWithClock(mod.runPanelAgent(PANEL_PROMPT("云测"), b2, undefined, route), 30_000)
        const panel = up.callsOf("panel")
        expect(panel.length, "下一轮:非流式超时 + 流式兜底各 1 次").toBe(3)
        expect(panel[1].stream).toBe(false)
        expect(panel[1].at - startedAt, "下一轮在 104 秒派发").toBe(104_000)
        expect(panel[2].stream, "上一轮的非流式成功不能串到下一轮").toBe(true)
        expect(panel[2].at - startedAt, "38-16=22 秒后发起流式兜底").toBe(104_000 + 22_000)
        expect(r2.out).toContain("专家意见:neko-tdd")
      } finally {
        b2.dispose()
      }
    })
  }, 30000)
})

// ---------------------------------------------------------------- 阶段4:流式 include_usage 与网关兼容回退(4A)

describe("阶段4 流式请求 include_usage 与网关不认参数时回退(假时钟 + 假 fetch)", () => {
  const routeOf = (protocol: ProtocolName = "openai") => ({
    baseURL: "http://127.0.0.1:9/v1", apiKey: "sk-fake-stage4a", modelID: "fake-model", protocol, apiId: "api_a", apiName: "假上游",
  })
  const runAgent = async (up: FakeUpstream, mod: ExpertModule, budget: any, bucket: any, protocol: ProtocolName = "openai") => {
    const p = mod.runPanelAgent("你是「云测」,请给出结论/依据/风险/建议四段意见", budget, 40, routeOf(protocol), bucket, 0)
    return await settleWithClock(p, 90_000)
  }

  test("流式请求带 stream_options.include_usage,非流式不带;假上游只在收到该参数时才返回 usage", async () => {
    await withPanelRun(async ({ up, mod, ctrl }) => {
      up.setPanel("neko-tdd", { mode: "streamOnly", usage: { input: 12, output: 3, reasoning: 1 } })
      const budget = mod.createPanelBudget(ctrl.signal, 90_000)
      const bucket = mod.makeUsageBucket()
      try {
        const r = await runAgent(up, mod, budget, bucket)
        expect(r.out).toContain("专家意见:neko-tdd")
        const panel = up.callsOf("panel")
        expect(panel.length, "非流式超时 1 次 + 流式兜底 1 次").toBe(2)
        expect(panel[0].stream).toBe(false)
        expect(panel[0].includeUsage, "非流式请求不应带 stream_options").toBe(false)
        expect(panel[1].stream).toBe(true)
        expect(panel[1].includeUsage, "流式请求必须带 stream_options.include_usage=true").toBe(true)
        expect(mod.snapshotUsage(bucket), "假上游只在收到 include_usage 时才回 usage:流式 usage 必须计入").toMatchObject({
          input: 12, output: 3, reasoning: 1, tokens: 16, calls: 2, unknown: 1,
        })
      } finally {
        budget.dispose()
      }
    })
  })

  test("Anthropic / Google 非流式请求不带 stream_options", async () => {
    for (const protocol of ["anthropic", "google"] as const) {
      await withPanelRun(async ({ up, mod, ctrl }) => {
        up.setPanel("neko-tdd", { mode: "ok", usage: { input: 5, output: 2 } })
        const budget = mod.createPanelBudget(ctrl.signal, 90_000)
        const bucket = mod.makeUsageBucket()
        try {
          const r = await runAgent(up, mod, budget, bucket, protocol)
          expect(r.out).toContain("专家意见:neko-tdd")
          const panel = up.callsOf("panel")
          expect(panel.length).toBe(1)
          expect(panel[0].stream).toBe(false)
          expect(panel[0].includeUsage, protocol + ":非流式协议不应带 stream_options").toBe(false)
          expect(mod.snapshotUsage(bucket)).toMatchObject({ input: 5, output: 2, calls: 1, unknown: 0 })
        } finally {
          budget.dispose()
        }
      }, { protocol })
    }
  })

  test("网关不认 stream_options 报错(400/422):去掉该参数只重试一次,重试成功且按实际请求计次", async () => {
    const rejectCases = [
      { status: 400, message: "Unrecognized request argument supplied: stream_options" },
      { status: 422, message: "extra field not permitted: stream_options" },
    ]
    for (const c of rejectCases) {
      await withPanelRun(async ({ up, mod, ctrl }) => {
        up.setPanel("neko-tdd", {
          mode: "emptyNonStream", rejectStreamOptions: true, rejectStatus: c.status, rejectMessage: c.message,
          usage: { input: 10, output: 2 }, streamUsage: { input: 20, output: 4 },
        })
        const budget = mod.createPanelBudget(ctrl.signal, 90_000)
        const bucket = mod.makeUsageBucket()
        try {
          const r = await runAgent(up, mod, budget, bucket)
          expect(r.out, "去掉 stream_options 后重试应成功").toContain("专家意见:neko-tdd")
          const panel = up.callsOf("panel")
          expect(panel.length, "非流式 1 次 + 带参数流式被拒 1 次 + 去掉参数重试 1 次").toBe(3)
          expect(panel[0]).toMatchObject({ stream: false, includeUsage: false })
          expect(panel[1]).toMatchObject({ stream: true, includeUsage: true })
          expect(panel[2], "重试必须去掉 stream_options(includeUsage=false)").toMatchObject({ stream: true, includeUsage: false })
          // 非流式 {10,2} 已知;流式被拒 1 次 + 去掉参数重试 1 次(假上游只在 include_usage 时回 usage)→ 各计 1 次未统计
          expect(mod.snapshotUsage(bucket)).toMatchObject({ input: 10, output: 2, tokens: 12, calls: 3, unknown: 2 })
          expect(Date.now() - T0).toBeLessThanOrEqual(90_000)
        } finally {
          budget.dispose()
        }
      })
    }
  })

  test("流式兜底遇到与 stream_options 无关的 400:不重试", async () => {
    await withPanelRun(async ({ up, mod }) => {
      up.setPanel("neko-tdd", { mode: "emptyStreamHttp", status: 400, message: "invalid model", usage: { input: 10, output: 2 } })
      const budget = mod.createPanelBudget(null, 90_000)
      try {
        const r = await settleWithClock(
          mod.providerChat(routeOf("openai"), "你是「云测」(测试驱动工程师)。\n请给出意见", 40_000, 2048, budget.signal, budget),
          10_000,
        )
        expect(r.ok).toBe(false)
        const panel = up.callsOf("panel")
        expect(panel.length, "非流式空内容 1 次 + 流式 400 1 次,不应重试").toBe(2)
        expect(panel[1]).toMatchObject({ stream: true, includeUsage: true })
        expect(r.usages.length).toBe(2)
      } finally {
        budget.dispose()
      }
    })
  })

  test("去掉 stream_options 的重试仍受总截止约束:重试挂住时到 90 秒总截止即结束,不再重发", async () => {
    await withPanelRun(async ({ up, mod, startedAt }) => {
      up.setPanel("neko-tdd", { mode: "streamHang", rejectStreamOptions: true })
      const budget = mod.createPanelBudget(null, 90_000)
      try {
        // 先推进 60 秒:剩余 30 秒,非流式返回空内容 → 流式带参被 400 → 去掉参数重试挂住,只能到 90 秒总截止
        jest.advanceTimersByTime(60_000)
        await flushMicrotasks()
        const p = mod.providerChat(routeOf("openai"), "你是「云测」(测试驱动工程师)。\n请给出意见", 40_000, 2048, budget.signal, budget)
        const r = await settleWithClock(p, 35_000)
        expect(Date.now() - startedAt, "总时长必须卡在 90 秒总截止").toBe(90_000)
        expect(r.ok).toBe(false)
        const panel = up.callsOf("panel")
        expect(panel.length, "非流式 1 次 + 流式被拒 1 次 + 去掉参数重试 1 次,到总截止后不再重发").toBe(3)
        expect(panel[0]).toMatchObject({ stream: false, includeUsage: false })
        expect(panel[1]).toMatchObject({ stream: true, includeUsage: true })
        expect(panel[2]).toMatchObject({ stream: true, includeUsage: false })
        expect(r.usages.length, "按实际发出的 3 次请求逐条占位").toBe(3)
      } finally {
        budget.dispose()
      }
    })
  })

  test("网关拒绝后剩余不足 1 秒:不再发起去掉参数的重试", async () => {
    await withPanelRun(async ({ up, mod, startedAt }) => {
      up.setPanel("neko-tdd", {
        mode: "emptyNonStream", rejectStreamOptions: true, rejectDelayMs: 24_500,
        usage: { input: 10, output: 2 },
      })
      const budget = mod.createPanelBudget(null, 90_000)
      try {
        jest.advanceTimersByTime(65_000)
        await flushMicrotasks()
        const p = mod.providerChat(routeOf("openai"), "你是「云测」(测试驱动工程师)。\n请给出意见", 40_000, 2048, budget.signal, budget)
        const r = await settleWithClock(p, 30_000)
        expect(r.ok).toBe(false)
        const panel = up.callsOf("panel")
        expect(panel.length, "非流式 1 次 + 流式被拒 1 次;拒绝回来时只剩 500ms,不得再发重试").toBe(2)
        expect(panel[1]).toMatchObject({ stream: true, includeUsage: true })
        expect(r.usages.length).toBe(2)
        expect(Date.now() - startedAt).toBeLessThanOrEqual(90_000)
      } finally {
        budget.dispose()
      }
    })
  })

  test("网关拒绝时用户已停止:不再发起去掉参数的重试", async () => {
    await withPanelRun(async ({ up, mod, ctrl }) => {
      up.setPanel("neko-tdd", {
        mode: "emptyNonStream", rejectStreamOptions: true,
        onStreamReject: () => ctrl.abort(),
        usage: { input: 10, output: 2 },
      })
      const budget = mod.createPanelBudget(ctrl.signal, 90_000)
      try {
        const p = mod.providerChat(routeOf("openai"), "你是「云测」(测试驱动工程师)。\n请给出意见", 40_000, 2048, budget.signal, budget)
        const r = await settleWithClock(p, 10_000)
        expect(r.ok).toBe(false)
        const panel = up.callsOf("panel")
        expect(panel.length, "用户已停止:带参流式被拒后不得再发去掉参数的重试").toBe(2)
        expect(panel[1]).toMatchObject({ stream: true, includeUsage: true })
      } finally {
        budget.dispose()
      }
    })
  })
})

// ---------------------------------------------------------------- 阶段4:请求未发出就停止不记账、不算未统计(4B)

describe("阶段4 请求还没发出就停止:不记会诊用量、不算未统计(假时钟 + 假 fetch)", () => {
  test("入口已停止(signal 已 abort):不发 fetch,runExpertPanel 不带 usage 键;brief 与 recordStoppedExpertPanel 不落账", async () => {
    await withPanelRun(async ({ up, mod, ctrl }) => {
      ctrl.abort()
      const r = await mod.runExpertPanel("帮我补测试用例", ctrl.signal, "task-stop-before-req", 1)
      expect(up.calls.length, "已停止不应发出任何请求").toBe(0)
      expect(r.status).toBe("stopped")
      expect(Object.prototype.hasOwnProperty.call(r, "usage"), "没发过请求不应带 usage 键(否则被当成「未统计」)").toBe(false)
      expect(r.usage).toBeUndefined()
      const brief = mod.panelBriefOf(r)
      expect(Object.prototype.hasOwnProperty.call(brief, "usage"), "brief 不应带 usage 键").toBe(false)
      const session: any = { id: "s_fake_4b_1", messages: [], expertTokens: 0, totalTokens: 0, updatedAt: 1 }
      const stopped = mod.recordStoppedExpertPanel(session, r)
      expect(stopped && Object.prototype.hasOwnProperty.call(stopped, "usage"), "停止摘要不应带 usage 键").toBe(false)
      expect(session.stoppedExpertPanels || [], "没发请求不记 stoppedExpertPanels").toEqual([])
      expect(session.expertTokens || 0).toBe(0)
      expect(session.updatedAt, "没发请求不应触发会话落盘(updatedAt 不变)").toBe(1)
    })
  })

  test("剩余预算不足 1 秒(全程未发 fetch):runExpertPanel 不带 usage 键,brief/停止落账不计未统计", async () => {
    await withPanelRun(async ({ up, mod, ctrl }) => {
      up.setRouter({ mode: "reply", reply: JSON.stringify(["neko-tdd"]) })
      up.setDefaultPanel({ mode: "ok" })
      const r = await settleWithClock(mod.runExpertPanel("帮我补测试用例", ctrl.signal, "task-min-no-req", 1), 5_000)
      expect(up.calls.length, "剩余预算不足 1 秒:全程不发 fetch").toBe(0)
      expect(r.status).toBe("all_failed")
      expect(Object.prototype.hasOwnProperty.call(r, "usage"), "没发请求不应带 usage 键").toBe(false)
      expect(r.usage).toBeUndefined()
      const brief = mod.panelBriefOf(r)
      expect(Object.prototype.hasOwnProperty.call(brief, "usage")).toBe(false)
      const session: any = { id: "s_fake_4b_2", messages: [], updatedAt: 1 }
      mod.recordStoppedExpertPanel(session, r)
      expect(session.stoppedExpertPanels || []).toEqual([])
    }, { env: { WB_EXPERT_PANEL_DEADLINE_MS: "900", WB_EXPERT_PANEL_STAGGER_MS: "20" } })
  })

  test("守卫:发过请求但拿不到 usage 时仍带 usage:null(真实未统计不因 4B 被误删)", async () => {
    await withPanelRun(async ({ up, mod, ctrl }) => {
      up.setRouter({ mode: "reply", reply: JSON.stringify(["neko-tdd"]) })
      up.setDefaultPanel({ mode: "ok" }) // 假上游不带 usage
      const r = await settleWithClock(mod.runExpertPanel("帮我补测试用例", ctrl.signal, "task-sent-no-usage", 1), 90_000)
      expect(up.calls.length, "主脑路由 + 1 位专家 = 2 次请求").toBe(2)
      expect(Object.prototype.hasOwnProperty.call(r, "usage")).toBe(true)
      expect(r.usage).toBeNull()
      const brief = mod.panelBriefOf(r)
      expect(Object.prototype.hasOwnProperty.call(brief, "usage")).toBe(true)
      expect(brief.usage).toBeNull()
      const session: any = { id: "s_fake_4b_3", messages: [], updatedAt: 1 }
      mod.recordStoppedExpertPanel(session, r)
      expect((session.stoppedExpertPanels || []).length, "发过请求的停止仍要落账").toBe(1)
      expect(session.stoppedExpertPanels[0].expertPanel.usage).toBeNull()
    })
  })

  test("守卫:panelBriefOf 对没有 usage 键的摘要不补 null", () => {
    const mod = loadExpertModule(() => { throw new Error("不应发请求") }, [PACK])
    const brief = mod.panelBriefOf({ status: "stopped", reason: "用户已停止", selected: 0, done: 0, failed: 0, members: [], ms: 0, skipped: false, routed: false })
    expect(brief).toBeTruthy()
    expect(Object.prototype.hasOwnProperty.call(brief, "usage")).toBe(false)
  })
})
