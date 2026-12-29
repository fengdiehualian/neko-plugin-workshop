import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer, request as httpRequest } from "node:http"
import { createServer as createTcpServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// 专家会诊结局状态(1-3)端到端:
//   · 没选专家(router 选空)→ status=no_experts,routed=false,只有这种才在提示词里说「无需召集专家会诊」
//   · 全部成功(ok) / 部分成功(partial,带参与/失败人数与原因)
//   · 全部失败(all_failed:全超时)/ 限流(rate_limited:1 位 429 + 连续 3 位熔断跳过)
//   · 到总时限(deadline)/ 用户停止(stopped,成员写「用户已停止」而不是时间预算用尽)
// 做法:临时目录起真实例(copy wb-studio.mjs + wb-agent-lib.mjs + src + experts),engineMode "cli" 指向一个
// 假 CLI(把收到的任务提示词落盘、回一句汇总),9 位专家用 settings.json 的 expertModelMap 绑定到本地假上游
// HTTP 服务(OpenAI 兼容 /v1/chat/completions)。所有密钥/模型/上游都是假的,不发外网。
// 错峰/重试/超时/总预算用 WB_EXPERT_PANEL_* 环境变量缩短(默认值不变),单个用例 < 3s。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 拿一个空闲端口:先让 OS 分配,立刻释放,再交给被测进程。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createTcpServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

type PanelAction = "ok" | "429" | "401" | "hang" | "streamOnly" | "streamHang" | "emptyStreamHang" | "empty" | "length" | "lengthOnce" | "model404" | "path404"
type UsageSpec = { input: number; output: number; reasoning?: number }
type Scenario = {
  /** 默认专家面板应答;按专家 id 覆盖用 panels */
  defaultPanel?: PanelAction
  panels?: Record<string, PanelAction>
  /** 响应里带的 usage(OpenAI 兼容格式);不给就不带(拿不到用量) */
  usage?: UsageSpec | null
  /** 主脑路由那次的 usage(单独指定,验证选专家那次调用也计入) */
  routerUsage?: UsageSpec | null
  /** 自定义专家面板回复(可整体覆盖或按专家 id 覆盖;不给就回「专家意见:<id>」) */
  panelReply?: string
  panelReplies?: Record<string, string>
  /** 面板/路由应答里带的结束原因(不填就不带,模拟不返回该字段的上游);如 OpenAI "length"、Anthropic "max_tokens"、Google "MAX_TOKENS" */
  finishReason?: string
  /** 按专家 id 覆盖结束原因 */
  finishReasons?: Record<string, string>
  /** 流式兜底里先吐的 reasoning_content(思考过程,不应混进专家意见) */
  streamReasoning?: string
  /** 模拟网关不认 stream_options:流式请求带 stream_options.include_usage 时回 400 */
  rejectStreamOptions?: boolean
}
type Req = { kind: "panel" | "router"; id: string; prompt: string; stream: boolean; includeUsage: boolean; model: string; maxTokens: number; at: number }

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
const ALL_MEMBER_IDS = Object.values(NAME_TO_ID)
const toOpenAiUsage = (u: UsageSpec) => ({
  prompt_tokens: u.input || 0,
  completion_tokens: (u.output || 0) + (u.reasoning || 0),
  completion_tokens_details: { reasoning_tokens: u.reasoning || 0 },
})
const chatJson = (content: string, u?: UsageSpec | null, finishReason?: string) => ({
  choices: [{ message: { role: "assistant", content }, ...(finishReason ? { finish_reason: finishReason } : {}) }],
  ...(u ? { usage: toOpenAiUsage(u) } : {}),
})

/** 本地假上游(OpenAI 兼容):专家/主脑路由直连这套 API(providerChat),按当前 scenario 应答;
 *  router 状态独立保存(setRouter),reset() 不清 router。 */
async function startFakeUpstream() {
  let scenario: Scenario = {}
  let router = { reply: "[]", delayMs: 0, hang: false }
  let panelCalls: Record<string, number> = {}
  const requests: Req[] = []
  const srv = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("error", () => {})
    res.on("error", () => {})
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    req.on("end", () => { void handle(Buffer.concat(chunks).toString("utf8"), res, req.url || "") })
  })
  const send = (res: any, status: number, obj: unknown) => {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify(obj))
  }
  // 阶段4:流式响应只有请求里带 stream_options.include_usage=true 才返回 usage 帧(真实 OpenAI 兼容网关口径)
  const sendSse = (res: any, content: string, u?: UsageSpec | null, finishReason?: string, reasoning?: string, includeUsage = false) => {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
    const frames: string[] = []
    if (reasoning) frames.push(JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] }))
    const parts = content.match(/.{1,4}/g) || [content]
    for (const ch of parts) frames.push(JSON.stringify({ choices: [{ delta: { content: ch } }] }))
    if (finishReason) frames.push(JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] }))
    if (u && includeUsage) frames.push(JSON.stringify({ choices: [], usage: toOpenAiUsage(u) }))
    res.end(frames.map((f) => "data: " + f + "\n\n").join("") + "data: [DONE]\n\n")
  }
  // 挂住不回,直到客户端超时/停止断开;15s 兜底避免处理函数泄漏
  const hang = (res: any) => new Promise<void>((resolve) => {
    if (res.destroyed || res.writableEnded) return resolve()
    const done = () => { clearTimeout(t); resolve() }
    const t = setTimeout(done, 15000)
    res.on("close", done)
  })
  const waitOrClose = (res: any, ms: number) => new Promise<void>((resolve) => {
    if (res.destroyed || res.writableEnded) return resolve()
    const done = () => { clearTimeout(t); res.off?.("close", done); resolve() }
    const t = setTimeout(done, ms)
    res.on("close", done)
  })
  // 按请求 URL 识别协议:anthropic /v1/messages、google :generateContent、其余按 OpenAI 兼容
  const protoOf = (url: string) => url.endsWith("/v1/messages") ? "anthropic" : (url.includes(":generateContent") ? "google" : "openai")
  const chatOf = (proto: string, content: string, u?: UsageSpec | null, finishReason?: string) => {
    if (proto === "anthropic") {
      return {
        content: [{ type: "text", text: content }],
        ...(finishReason ? { stop_reason: finishReason } : {}),
        ...(u ? { usage: { input_tokens: u.input || 0, output_tokens: u.output || 0 } } : {}),
      }
    }
    if (proto === "google") {
      return {
        candidates: [{ content: { parts: [{ text: content }] }, ...(finishReason ? { finishReason } : {}) }],
        ...(u ? { usageMetadata: { promptTokenCount: u.input || 0, candidatesTokenCount: u.output || 0, thoughtsTokenCount: u.reasoning || 0 } } : {}),
      }
    }
    return chatJson(content, u, finishReason)
  }
  // 截断/正常结束按协议给对应字段值
  const protoFinish = (proto: string, kind: "length" | "stop") =>
    proto === "anthropic" ? (kind === "length" ? "max_tokens" : "end_turn")
      : proto === "google" ? (kind === "length" ? "MAX_TOKENS" : "STOP")
        : kind
  async function handle(raw: string, res: any, url = "") {
    let body: any = {}
    try { body = JSON.parse(raw) } catch {}
    const stream = body?.stream === true
    const includeUsage = body?.stream_options?.include_usage === true
    const proto = protoOf(url)
    const model = String(body?.model || "")
    const prompt = String(body?.messages?.[0]?.content || body?.contents?.[0]?.parts?.[0]?.text || "")
    const maxTokens = Number(body?.max_tokens ?? body?.generationConfig?.maxOutputTokens ?? 0) || 0
    const sc = scenario
    // 主脑路由也走直连 API:提示词含「主脑调度器」→ 按 router 配置应答
    if (prompt.includes("主脑调度器")) {
      requests.push({ kind: "router", id: "router", prompt, stream, includeUsage, model, maxTokens, at: Date.now() })
      if (router.hang) { await hang(res); return }
      if (router.delayMs > 0) await waitOrClose(res, router.delayMs)
      if (res.destroyed || res.writableEnded) return
      if (stream) { sendSse(res, router.reply, sc.routerUsage, undefined, undefined, includeUsage); return }
      send(res, 200, chatOf(proto, router.reply, sc.routerUsage))
      return
    }
    const nameHit = prompt.match(/你是「([^」]+)」/)
    const name = nameHit ? nameHit[1] : ""
    const id = NAME_TO_ID[name] || name
    requests.push({ kind: "panel", id, prompt, stream, includeUsage, model, maxTokens, at: Date.now() })
    panelCalls[id] = (panelCalls[id] || 0) + 1
    const action: PanelAction = (sc.panels && sc.panels[id]) || sc.defaultPanel || "ok"
    if (sc.rejectStreamOptions && stream && includeUsage) {
      send(res, 400, { error: { message: "Unrecognized request argument supplied: stream_options" } })
      return
    }
    if (action === "hang" || action === "streamHang") { await hang(res); return }
    if (action === "streamOnly") {
      if (!stream) { await hang(res); return }
      sendSse(res, "专家意见:" + id, sc.usage, sc.finishReason, sc.streamReasoning, includeUsage)
      return
    }
    if (action === "emptyStreamHang") {
      if (!stream) { send(res, 200, chatOf(proto, "", null)); return }
      await hang(res); return
    }
    if (action === "429") { send(res, 429, { error: { message: "rate limit exceeded" } }); return }
    if (action === "401") { send(res, 401, { error: { message: "invalid api key" } }); return }
    if (action === "model404") { send(res, 404, { error: { message: 'Model "nonexistent-model-live-test" not found' } }); return }
    if (action === "path404") { send(res, 404, { error: { message: "Not Found" } }); return }
    if (action === "empty") { send(res, 200, chatOf(proto, "", sc.usage)); return }
    const content = (sc.panelReplies && sc.panelReplies[id]) || sc.panelReply || ("专家意见:" + id)
    if (action === "length") { send(res, 200, chatOf(proto, content, sc.usage, protoFinish(proto, "length"))); return }
    if (action === "lengthOnce") {
      const finish = panelCalls[id] === 1 ? protoFinish(proto, "length") : protoFinish(proto, "stop")
      send(res, 200, chatOf(proto, content, sc.usage, finish))
      return
    }
    const finish = (sc.finishReasons && sc.finishReasons[id]) || sc.finishReason
    send(res, 200, chatOf(proto, content, sc.usage, finish))
  }
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => resolve())
  })
  const addr = srv.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  return {
    port,
    requests,
    reset(sc: Scenario = {}) { scenario = sc; requests.length = 0; panelCalls = {} },
    setScenario(sc: Scenario) { scenario = sc },
    setRouter(reply: string, delayMs = 0, hangIt = false) { router = { reply, delayMs, hang: hangIt } },
    close: () => new Promise<void>((resolve) => { try { srv.close(() => resolve()) } catch { resolve() } }),
  }
}
type FakeUpstream = Awaited<ReturnType<typeof startFakeUpstream>>

type Studio = { base: string; dir: string; token: string; capturedPrompt: () => string; setRouter: (reply: string, delayMs?: number, hangIt?: boolean) => void; stop: () => Promise<void> }

type StudioOpts = {
  env?: Record<string, string>
  apis?: unknown
  settings?: Record<string, unknown>
  sessionsSeed?: unknown
  /** 只在临时副本上改 wb-studio.mjs(用于注入会诊异常等故障,不碰仓库源码) */
  patchStudio?: (src: string) => string
  /** 主任务阶段的假 CLI 收到 stdin 后写标记文件并挂住不退出(用于测试主任务停止时消息已保存) */
  hangCli?: boolean
}

async function startStudio(upstream: FakeUpstream, opts: StudioOpts = {}): Promise<Studio> {
  const dir = mkdtempSync(join(tmpdir(), "wbstudio-panel-"))
  let child: ReturnType<typeof spawn> | null = null
  let buf = ""
  const cleanupDir = () => { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
  const waitExit = (proc: ReturnType<typeof spawn>) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
    return Promise.race([
      new Promise((r) => proc.once("exit", () => r(true))),
      new Promise((r) => setTimeout(() => r(false), 2000)),
    ])
  }
  try {
    copyFileSync(join(ROOT, "wb-studio.mjs"), join(dir, "wb-studio.mjs"))
    if (opts.patchStudio) {
      const p = join(dir, "wb-studio.mjs")
      writeFileSync(p, opts.patchStudio(readFileSync(p, "utf8")), "utf8")
    }
    copyFileSync(join(ROOT, "wb-agent-lib.mjs"), join(dir, "wb-agent-lib.mjs"))
    cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true })
    cpSync(join(ROOT, "experts"), join(dir, "experts"), { recursive: true })
    mkdirSync(join(dir, "workspace"), { recursive: true })
    mkdirSync(join(dir, "runtime"), { recursive: true })
    const capturePath = join(dir, "captured-prompt.txt")
    // 假 CLI 底座:普通任务读 stdin 落盘、回一句汇总,退出码 0(会诊已改为直连 API,不再走 CLI)
    writeFileSync(join(dir, "fake-cli.mjs"), [
      'import { writeFileSync } from "node:fs"',
      "const out = process.argv[2]",
      'let s = ""',
      'process.stdin.setEncoding("utf8")',
      'process.stdin.on("data", (c) => { s += c })',
      'process.stdin.on("end", () => {',
      '  try { writeFileSync(out, s, "utf8") } catch {}',
      '  process.stdout.write("主理人已完成汇总")',
      "})",
    ].join("\n"), "utf8")
    const cliStartedMarker = join(dir, "cli-started.txt")
    if (opts.hangCli) {
      // 挂住不返回的假 CLI:收到任务文本先落标记文件,再一直等 /api/stop 杀掉进程树
      writeFileSync(join(dir, "fake-cli-hang.mjs"), [
        'import { writeFileSync } from "node:fs"',
        "const out = process.argv[2]",
        'let s = ""',
        'process.stdin.setEncoding("utf8")',
        'process.stdin.on("data", (c) => { s += c })',
        'process.stdin.on("end", () => {',
        '  try { writeFileSync(out, s, "utf8") } catch {}',
        "  setInterval(() => {}, 1000)",
        "})",
      ].join("\n"), "utf8")
    }
    if (opts.sessionsSeed !== undefined) {
      writeFileSync(join(dir, "runtime", "sessions.json"), JSON.stringify(opts.sessionsSeed), "utf8")
    }
    const apisJson = opts.apis !== undefined ? opts.apis : {
      enabledId: "api_a",
      items: [{
        id: "api_a", name: "假上游", baseURL: `http://127.0.0.1:${upstream.port}/v1`, apiKey: "sk-fake1234",
        modelID: "fake-model", models: ["fake-model"], protocol: "openai",
      }],
    }
    writeFileSync(join(dir, "runtime", "apis.json"), JSON.stringify(apisJson, null, 2) + "\n", "utf8")
    writeFileSync(join(dir, "runtime", "settings.json"), JSON.stringify({
      expertMode: true,
      expertModelMap: Object.fromEntries(ALL_MEMBER_IDS.map((id) => [id, { apiId: "api_a", model: "fake-model" }])),
      timeoutSec: 120,
      ...(opts.settings || {}),
    }, null, 2) + "\n", "utf8")
    const port = await freePort()
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port,
      engineMode: "cli",
      engineCmd: opts.hangCli
        ? [process.execPath, join(dir, "fake-cli-hang.mjs"), cliStartedMarker, "{stdin}"]
        : [process.execPath, join(dir, "fake-cli.mjs"), capturePath, "{stdin}"],
      openBrowser: false,
      openMode: "browser",
      workspace: "./workspace",
      timeoutSec: 120,
    }, null, 2) + "\n", "utf8")

    const proc = spawn(process.execPath, [join(dir, "wb-studio.mjs")], {
      cwd: dir,
      env: {
        ...process.env,
        WB_STUDIO_NOWINDOW: "1",
        WB_EXPERT_PANEL_STAGGER_MS: "25",
        WB_EXPERT_PANEL_RETRY_MS: "40",
        WB_EXPERT_PANEL_TIMEOUT_SEC: "1",
        ...(opts.env || {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    child = proc
    proc.stdout?.on("data", (b) => { buf += String(b) })
    proc.stderr?.on("data", (b) => { buf += String(b) })

    const base = `http://127.0.0.1:${port}`
    const deadline = Date.now() + 25000
    for (;;) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error("实例启动即退出(exit=" + proc.exitCode + ", signal=" + proc.signalCode + "):\n" + buf.slice(-2000))
      }
      try {
        const r = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1200) })
        if (r.ok) {
          const h = await r.json() as Record<string, unknown>
          if (String(h.workspace || "").includes(basename(dir))) break
        }
      } catch {}
      if (Date.now() > deadline) throw new Error("25 秒内没等到本实例的 /api/health。输出:\n" + buf.slice(-2000))
      await sleep(250)
    }
    const token = readFileSync(join(dir, "runtime", "studio-token.txt"), "utf8").trim()
    if (!token) throw new Error("studio-token.txt 为空")
    const stop = async () => {
      try { proc.kill("SIGTERM") } catch {}
      if (!(await waitExit(proc))) { try { proc.kill("SIGKILL") } catch {} }
      await waitExit(proc)
      cleanupDir()
    }
    return {
      base, dir, token,
      capturedPrompt: () => { try { return readFileSync(capturePath, "utf8") } catch { return "" } },
      setRouter: (reply: string, delayMs = 0, hangIt = false) => { upstream.setRouter(reply, delayMs, hangIt) },
      stop,
    }
  } catch (e) {
    if (child) {
      try { child.kill("SIGKILL") } catch {}
      await waitExit(child)
    }
    cleanupDir()
    throw e
  }
}

const post = (s: Studio, path: string, body: unknown) =>
  fetch(s.base + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-wb-token": s.token },
    body: JSON.stringify(body),
  })
const task = async (s: Studio, text: string, extra: Record<string, unknown> = {}) => {
  const r = await post(s, "/api/task", { text, mode: "build", ...extra })
  return { status: r.status, j: await r.json() as Record<string, any> }
}
const progress = async (s: Studio, taskId?: string) => {
  const u = s.base + "/api/expert-progress" + (taskId ? "?taskId=" + encodeURIComponent(taskId) : "")
  return (await (await fetch(u)).json()) as Record<string, any>
}
const newSession = async (s: Studio) => {
  const r = await post(s, "/api/sessions", {})
  return await r.json() as Record<string, any>
}

describe("专家会诊结局状态(1-3)", () => {
  let upstream: Awaited<ReturnType<typeof startFakeUpstream>>
  let studio: Studio

  beforeAll(async () => {
    upstream = await startFakeUpstream()
    studio = await startStudio(upstream)
  })
  afterAll(async () => {
    if (studio) await studio.stop()
    if (upstream) await upstream.close()
  })
  beforeEach(async () => {
    upstream.reset({})
    // 每个用例都用全新会话(首轮):首轮才会注入会诊失败/限流等「未拿到意见」的说明;也顺带验证首轮自动触发
    await newSession(studio)
  })

  test("没选专家(router 选空):status=no_experts、routed=false,只有这种才在提示词里说无需召集会诊", async () => {
    studio.setRouter("[]")
    upstream.reset({ defaultPanel: "429" })
    const { status, j } = await task(studio, "今天随便聊聊天", { consult: true })
    expect(status).toBe(200)
    expect(j.ok, "主任务不受会诊影响:" + String(j.error)).toBe(true)
    const p = j.expertPanel
    expect(p.status).toBe("no_experts")
    expect(p.routed).toBe(false)
    expect(p.reason).toContain("无需会诊")
    expect(p.selected).toBe(0)
    expect(p.done).toBe(0)
    expect(p.failed).toBe(0)
    expect(p.members.length).toBeGreaterThan(0)
    expect(p.members.every((m: any) => m.status === "unselected" && m.err === "本次未召集")).toBe(true)
    expect(upstream.requests.filter((r) => r.kind === "panel").length, "没选专家就不该调专家面板").toBe(0)
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("主脑判断本轮无需召集专家会诊")
    expect(prompt).not.toContain("各专家已并行提交")
    // 3E:本轮触发了会诊但没拿到意见,也要注入【专家会诊模式】块 + 工坊专用规则
    expect(prompt).toContain("专家会诊模式(已启用)")
    expect(prompt).toContain("工坊专用规则")
    expect(prompt).toContain("意见仅供参考")
    expect(prompt).toContain("工坊规则优先")
    expect(prompt).toContain("不套用 forge 门禁")
    const prog = await progress(studio)
    expect(prog.phase).toBe("done")
    expect(prog.status).toBe("no_experts")
  }, 30000)

  test("全部成功:status=ok、routed=true,提示词带专家意见并说明各专家已并行提交", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok" })
    const { j } = await task(studio, "帮我补测试用例", { consult: true })
    expect(j.ok).toBe(true)
    const p = j.expertPanel
    expect(p.status).toBe("ok")
    expect(p.routed).toBe(true)
    expect(p.reason).toBe("")
    expect(p.selected).toBe(1)
    expect(p.done).toBe(1)
    expect(p.failed).toBe(0)
    expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("专家意见:neko-tdd")
    expect(prompt).toContain("各专家已并行提交")
    expect(prompt).not.toContain("无需召集专家会诊")
    // 3-1:专家收到的会诊提示词来自各自文档里的「## 会诊卡」(四字段齐全),而不是整篇人设截断
    const panelReq = upstream.requests.find((r) => r.kind === "panel" && r.id === "neko-tdd")
    expect(panelReq?.prompt).toContain("【会诊卡】")
    for (const label of ["职责:", "不管什么:", "检查要点:", "输出格式:"]) {
      expect(panelReq?.prompt).toContain(label)
    }
    // 阶段2:会诊卡改为开工前提醒口径(不再要求「红-绿-重构」),这里改断言新卡仍保留的短语,继续覆盖「卡片内容进入提示词」
    expect(panelReq?.prompt).toContain("测试先行")
    expect(panelReq?.prompt).toContain("正常路径")
    expect(panelReq?.prompt).not.toContain("缺会诊卡")
  }, 30000)

  test("主脑路由输出无效走关键词兜底:照常会诊,但主脑没选到人 → routed=false,未召集原因标关键词兜底", async () => {
    studio.setRouter("抱歉,我这次不输出 JSON")
    upstream.reset({ defaultPanel: "ok" })
    const { j } = await task(studio, "帮我做个插件", { consult: true })
    expect(j.ok).toBe(true)
    const p = j.expertPanel
    expect(p.status).toBe("ok")
    expect(p.routed).toBe(false)
    expect(p.selected).toBeGreaterThan(0)
    expect(p.done).toBe(p.selected)
    expect(p.members.filter((m: any) => m.status === "unselected").every((m: any) => m.err === "本次未召集(关键词兜底)")).toBe(true)
  }, 30000)

  test("部分成功:status=partial,记录参与/失败人数与失败原因,提示词说明收到几位、失败几位", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
    upstream.reset({ panels: { "neko-tdd": "ok", "neko-security": "429" } })
    const { j } = await task(studio, "检查安全和测试", { consult: true })
    expect(j.ok).toBe(true)
    const p = j.expertPanel
    expect(p.status).toBe("partial")
    expect(p.routed).toBe(true)
    expect(p.selected).toBe(2)
    expect(p.done).toBe(1)
    expect(p.failed).toBe(1)
    expect(p.reason).toBe("上游限流")
    expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
    expect(p.members.find((m: any) => m.id === "neko-security")).toMatchObject({ status: "error", err: "上游限流" })
    expect(p.members.filter((m: any) => m.status === "unselected").every((m: any) => m.err === "本次未召集")).toBe(true)
    expect(p.members.filter((m: any) => m.status === "unselected").length).toBeGreaterThan(0)
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("部分完成:已收到 1 位专家意见,1 位未完成:上游限流")
    expect(prompt).toContain("专家意见:neko-tdd")
    expect(prompt).not.toContain("无需召集专家会诊")
    expect(prompt).not.toContain("各专家已并行提交")
  }, 30000)

  test("全部失败(全超时):status=all_failed,失败原因来自 selected 成员,提示词不说无需会诊", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
    upstream.reset({ defaultPanel: "hang" })
    const { j } = await task(studio, "检查安全和测试", { consult: true })
    expect(j.ok).toBe(true)
    const p = j.expertPanel
    expect(p.status).toBe("all_failed")
    expect(p.routed).toBe(true)
    expect(p.selected).toBe(2)
    expect(p.done).toBe(0)
    expect(p.failed).toBe(2)
    expect(p.reason).toBe("响应超时")
    const sel = p.members.filter((m: any) => m.status !== "unselected")
    expect(sel.length).toBe(2)
    expect(sel.every((m: any) => m.status === "error" && m.err === "响应超时")).toBe(true)
    // 每位失败成员短重试一次:2 位 × 2 次 = 4 次非流式面板请求;
    // 每次非流式超时后(总截止还远,剩余足够)换新 AbortController 走流式兜底,再各发 1 次(全挂住 → 同样响应超时)
    const panelReqs = upstream.requests.filter((r) => r.kind === "panel")
    expect(panelReqs.filter((r) => !r.stream).length).toBe(4)
    expect(panelReqs.filter((r) => r.stream).length, "非流式超时后应换新取消信号走流式兜底").toBe(4)
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("本轮专家会诊全部失败(响应超时)")
    expect(prompt).not.toContain("无需召集专家会诊")
    expect(prompt).not.toContain("主脑判断")
    expect(prompt).not.toContain("各专家已并行提交")
    // 3E:全部失败没拿到意见,仍注入【专家会诊模式】块 + 工坊专用规则
    expect(prompt).toContain("专家会诊模式(已启用)")
    expect(prompt).toContain("工坊专用规则")
    expect(prompt).toContain("意见仅供参考")
    expect(prompt).toContain("工坊规则优先")
    expect(prompt).toContain("不套用 forge 门禁")
    const prog = await progress(studio)
    expect(prog.phase).toBe("done")
    expect(prog.status).toBe("all_failed")
    expect(prog.reason).toBe("响应超时")
    expect(prog.done).toBe(0)
    expect(prog.failed).toBe(2)
    expect(prog.selected).toBe(2)
  }, 30000)

  test("限流(1 位 429,未到熔断阈值):status=rate_limited,不显示成无需会诊", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "429" })
    const { j } = await task(studio, "帮我补测试用例", { consult: true })
    expect(j.ok).toBe(true)
    const p = j.expertPanel
    expect(p.status).toBe("rate_limited")
    expect(p.routed).toBe(true)
    expect(p.selected).toBe(1)
    expect(p.done).toBe(0)
    expect(p.failed).toBe(1)
    expect(p.reason).toBe("上游限流")
    expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "error", err: "上游限流" })
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("本轮专家会诊因上游限流未能完成")
    expect(prompt).not.toContain("无需召集专家会诊")
    expect(prompt).not.toContain("各专家已并行提交")
    // 3E:限流没拿到意见,仍注入【专家会诊模式】块 + 工坊专用规则
    expect(prompt).toContain("专家会诊模式(已启用)")
    expect(prompt).toContain("工坊专用规则")
    expect(prompt).toContain("意见仅供参考")
    expect(prompt).toContain("工坊规则优先")
    expect(prompt).toContain("不套用 forge 门禁")
    // 429 限流不重试:1 位专家只请求 1 次
    expect(upstream.requests.filter((r) => r.kind === "panel").length).toBe(1)
  }, 30000)

  test("限流熔断(连续 3 位 429):status=rate_limited,剩余成员标「上游限流,已跳过」,skipped=true", async () => {
    studio.setRouter(JSON.stringify(["neko-plugin-dev", "neko-tdd", "neko-architect", "neko-security", "neko-reviewer"]))
    upstream.reset({ defaultPanel: "429" })
    const { j } = await task(studio, "全面检查", { consult: true })
    expect(j.ok).toBe(true)
    const p = j.expertPanel
    expect(p.status).toBe("rate_limited")
    expect(p.reason).toBe("上游限流")
    expect(p.skipped).toBe(true)
    expect(p.selected).toBe(5)
    expect(p.done).toBe(0)
    expect(p.failed).toBe(5)
    const sel = p.members.filter((m: any) => m.status !== "unselected")
    expect(sel.length).toBe(5)
    expect(sel.every((m: any) => (m.status === "error" && m.err === "上游限流") || (m.status === "skipped" && m.err === "上游限流,已跳过"))).toBe(true)
    expect(sel.some((m: any) => m.status === "skipped" && m.err === "上游限流,已跳过"), "熔断后应至少跳过 1 位剩余成员").toBe(true)
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("本轮专家会诊因上游限流未能完成")
    expect(prompt).not.toContain("无需召集专家会诊")
  }, 30000)

  test("用户停止:点 /api/stop 中断会诊 → 返回 stopped + expertPanel.status=stopped,成员写「用户已停止」而不是时间预算用尽", async () => {
    const up = await startFakeUpstream()
    // 超时放宽到 20s,确保是用户停止而不是成员超时
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "20" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd", "neko-security", "neko-plugin-dev"]))
      up.reset({ defaultPanel: "hang" })
      const taskP = post(s, "/api/task", { text: "做一个喝水提醒插件", mode: "build" }).then(async (r) => await r.json() as Record<string, any>)
      // 等进度显示有成员真的在跑
      const t0 = Date.now()
      let prog: Record<string, any> = {}
      for (;;) {
        prog = await progress(s)
        if (prog.phase === "running" && (prog.members || []).some((m: any) => m.status === "running")) break
        if (Date.now() - t0 > 10000) throw new Error("10 秒内没等到专家成员进入 running:" + JSON.stringify(prog).slice(0, 400))
        await sleep(20)
      }
      const stopRes = await post(s, "/api/stop", {})
      expect(stopRes.status).toBe(200)
      const j = await Promise.race([taskP, sleep(15000).then(() => null)])
      expect(j, "停止后 /api/task 应答应在 15s 内回来").not.toBeNull()
      expect(j!.ok).toBe(false)
      expect(j!.stopped).toBe(true)
      expect(j!.expertRoundDone, "首轮会诊停止不写 user 消息 → 仍算首轮").toBe(false)
      expect(j!.messageSaved, "停止响应单独说明本轮消息未保存").toBe(false)
      const p = j!.expertPanel
      expect(p, "停止响应要带上会诊结局").toBeTruthy()
      expect(p.status).toBe("stopped")
      expect(p.reason).toBe("用户已停止")
      expect(p.selected).toBe(3)
      expect(p.done).toBe(0)
      expect(p.failed).toBe(3)
      const sel = p.members.filter((m: any) => m.status !== "unselected")
      expect(sel.length).toBe(3)
      expect(sel.every((m: any) => m.status === "skipped" && m.err === "用户已停止"), JSON.stringify(sel)).toBe(true)
      expect(p.members.some((m: any) => String(m.err || "").includes("时间预算用尽")), "停止不能写成时间预算用尽").toBe(false)
      expect(p.members.some((m: any) => String(m.err || "").includes("总时限")), "停止不能写成总时限").toBe(false)
      // unselected 成员保持「本次未召集」
      expect(p.members.filter((m: any) => m.status === "unselected").every((m: any) => m.err === "本次未召集")).toBe(true)
      const progEnd = await progress(s)
      expect(progEnd.phase).toBe("done")
      expect(progEnd.status).toBe("stopped")
      expect(progEnd.reason).toBe("用户已停止")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 45000)

  test("到总时限(deadline):到点取消在途成员,已成功的意见继续主任务(partial/已到总时限)", async () => {
    const up = await startFakeUpstream()
    // 阶段1:新增最小请求预算门槛(剩余预算不足 1 秒不再发请求),总截止 900ms 时主脑路由/成员都会被判预算不足而不派发;
    // 这里把总截止提高到 2600ms(仍远小于 20s 单次超时与下方 5000ms 断言上界),断言全部保持不变。
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_DEADLINE_MS: "2600", WB_EXPERT_PANEL_TIMEOUT_SEC: "20", WB_EXPERT_PANEL_STAGGER_MS: "20" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
      up.reset({ panels: { "neko-tdd": "ok", "neko-security": "hang" } })
      const t0 = Date.now()
      const { j } = await task(s, "检查安全和测试", { consult: true })
      const elapsed = Date.now() - t0
      expect(j.ok, "主任务不受会诊影响:" + String(j.error)).toBe(true)
      expect(elapsed, "总截止到点应取消在途调用,不能被 20s 单次超时拖住").toBeLessThan(5000)
      const p = j.expertPanel
      expect(p.status).toBe("partial")
      expect(p.reason).toBe("已到总时限")
      expect(p.routed).toBe(true)
      expect(p.selected).toBe(2)
      expect(p.done).toBe(1)
      expect(p.failed).toBe(1)
      expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
      expect(p.members.find((m: any) => m.id === "neko-security")).toMatchObject({ status: "skipped", err: "已到总时限,已跳过" })
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("部分完成:已收到 1 位专家意见,1 位未完成:已到总时限")
      expect(prompt).toContain("专家意见:neko-tdd")
      expect(prompt).not.toContain("各专家已并行提交")
      expect(up.requests.filter((r) => r.kind === "panel" && r.stream).length, "在途调用被总截止取消后不再流式兜底").toBe(0)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("剩余预算不足:主脑路由与成员都不派发,直接 deadline,不说无需会诊", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_DEADLINE_MS: "100" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
      up.reset({ defaultPanel: "ok" })
      const t0 = Date.now()
      const { j } = await task(s, "检查安全和测试", { consult: true })
      expect(Date.now() - t0).toBeLessThan(5000)
      expect(j.ok, "主任务不受会诊影响:" + String(j.error)).toBe(true)
      const p = j.expertPanel
      expect(p.status).toBe("deadline")
      expect(p.reason).toBe("已到总时限")
      expect(p.done).toBe(0)
      expect(p.selected).toBeGreaterThan(0)
      expect(p.failed).toBe(p.selected)
      const sel = p.members.filter((m: any) => m.status !== "unselected")
      expect(sel.length).toBeGreaterThan(0)
      expect(sel.every((m: any) => m.status === "skipped" && m.err === "已到总时限,已跳过"), JSON.stringify(sel)).toBe(true)
      expect(p.members.some((m: any) => String(m.err || "").includes("时间预算用尽")), "文案统一为已到总时限").toBe(false)
      expect(up.requests.length, "剩余预算不足就不该派发主脑路由或成员调用").toBe(0)
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("本轮专家会诊到达总时限未能完成")
      expect(prompt).not.toContain("无需召集专家会诊")
      expect(prompt).not.toContain("时间预算用尽")
      // 3E:到总时限没拿到意见,仍注入【专家会诊模式】块 + 工坊专用规则
      expect(prompt).toContain("专家会诊模式(已启用)")
      expect(prompt).toContain("工坊专用规则")
      expect(prompt).toContain("意见仅供参考")
      expect(prompt).toContain("工坊规则优先")
      expect(prompt).toContain("不套用 forge 门禁")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

// ---------------------------------------------------------------- 阶段2:2-1 触发与注入

describe("专家会诊触发与注入(2-1)", () => {
  let upstream: FakeUpstream
  let studio: Studio
  beforeAll(async () => {
    upstream = await startFakeUpstream()
    studio = await startStudio(upstream)
  })
  afterAll(async () => {
    if (studio) await studio.stop()
    if (upstream) await upstream.close()
  })
  beforeEach(() => { upstream.reset({}) })

  test("首轮自动触发并注入纪律块;第二轮默认不触发也不注入;手动 consult 触发即注入(拿到意见带意见,没拿到意见带说明与工坊规则)", async () => {
    await newSession(studio)
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok" })
    // 首轮:不传 consult 也自动会诊,提示词带专家会诊纪律块 + 会诊意见
    const r1 = await task(studio, "帮我补测试用例")
    expect(r1.j.ok, String(r1.j.error)).toBe(true)
    expect(r1.j.expertPanel, "首轮应自动会诊").toBeTruthy()
    expect(r1.j.expertPanel.status).toBe("ok")
    expect(r1.j.expertRoundDone).toBe(true)
    let prompt = studio.capturedPrompt()
    expect(prompt).toContain("专家会诊模式(已启用)")
    expect(prompt).toContain("专家意见:neko-tdd")
    expect(prompt).toContain("各专家已并行提交")
    // 第二轮:不传 consult 默认不触发,也不注入 formatExpertBlock / 会诊结果
    const before = upstream.requests.length
    const r2 = await task(studio, "再补一个用例")
    expect(r2.j.ok, String(r2.j.error)).toBe(true)
    expect(r2.j.expertPanel, "非首轮默认不触发会诊").toBeUndefined()
    expect(upstream.requests.length, "非首轮默认不该发起任何会诊调用").toBe(before)
    prompt = studio.capturedPrompt()
    expect(prompt).not.toContain("专家会诊模式(已启用)")
    expect(prompt).not.toContain("专家会诊")
    // 第二轮手动 consult:true:触发并注入
    const r3 = await task(studio, "再检查一下", { consult: true })
    expect(r3.j.ok, String(r3.j.error)).toBe(true)
    expect(r3.j.expertPanel).toBeTruthy()
    expect(r3.j.expertPanel.status).toBe("ok")
    expect(upstream.requests.length).toBeGreaterThan(before)
    prompt = studio.capturedPrompt()
    expect(prompt).toContain("专家会诊模式(已启用)")
    expect(prompt).toContain("专家意见:neko-tdd")
    // 第二轮手动 consult:true 但本轮没选到专家(没拿到意见):3E 选项A 仍注入专家块 + 工坊专用规则 + 跳过说明
    studio.setRouter("[]")
    upstream.reset({ defaultPanel: "ok" })
    const r4 = await task(studio, "随便聊聊", { consult: true })
    expect(r4.j.ok, String(r4.j.error)).toBe(true)
    expect(r4.j.expertPanel.status).toBe("no_experts")
    prompt = studio.capturedPrompt()
    expect(prompt).toContain("专家会诊模式(已启用)")
    expect(prompt).toContain("工坊专用规则")
    expect(prompt).toContain("意见仅供参考")
    expect(prompt).toContain("工坊规则优先")
    expect(prompt).toContain("不套用 forge 门禁")
    expect(prompt).toContain("主脑判断本轮无需召集专家会诊")
    expect(prompt).not.toContain("本轮没有可用的专家成员")
  }, 30000)

  test("会诊中途被用户停止、user 消息没写入:会话仍算首轮,下次不传 consult 仍自动会诊", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "20" } })
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
      up.reset({ defaultPanel: "hang" })
      const taskP = post(s, "/api/task", { text: "做一个喝水提醒插件", mode: "build" }).then(async (r) => await r.json() as Record<string, any>)
      const t0 = Date.now()
      let prog: Record<string, any> = {}
      for (;;) {
        prog = await progress(s)
        if (prog.phase === "running" && (prog.members || []).some((m: any) => m.status === "running")) break
        if (Date.now() - t0 > 10000) throw new Error("10 秒内没等到专家成员进入 running:" + JSON.stringify(prog).slice(0, 400))
        await sleep(20)
      }
      await post(s, "/api/stop", {})
      const j1 = await Promise.race([taskP, sleep(15000).then(() => null)])
      expect(j1, "停止后任务应答应在 15s 内回来").not.toBeNull()
      expect(j1!.stopped).toBe(true)
      expect(j1!.expertRoundDone, "user 消息没写入 → 仍算首轮").toBe(false)
      expect(j1!.messageSaved, "停止响应单独说明本轮消息未保存").toBe(false)
      const cur = await (await fetch(s.base + "/api/sessions")).json() as Record<string, any>
      const sd = await (await fetch(s.base + "/api/sessions/" + cur.current)).json() as Record<string, any>
      expect(sd.session.expertRoundDone).toBe(false)
      expect((sd.session.messages || []).filter((m: any) => m.role === "user").length).toBe(0)
      // 下一次任务不传 consult:仍算首轮 → 自动会诊
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok" })
      const r2 = await task(s, "再来一次")
      expect(r2.j.ok, String(r2.j.error)).toBe(true)
      expect(r2.j.expertPanel, "会诊被停止后下一轮仍算首轮").toBeTruthy()
      expect(r2.j.expertPanel.status).toBe("ok")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 45000)

  test("会话标记:压缩清掉旧 user 消息后仍算非首轮(默认不自动会诊、不注入)", async () => {
    const up = await startFakeUpstream()
    const seed = {
      current: "s_mark",
      items: [{
        id: "s_mark", title: "老会话", createdAt: Date.now() - 2000, updatedAt: Date.now() - 1000,
        expertRoundDone: true,
        messages: [{ role: "assistant", content: "旧内容已被摘要压缩", at: Date.now() - 500 }],
      }],
    }
    const s = await startStudio(up, { sessionsSeed: seed })
    try {
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok" })
      const r = await task(s, "继续做插件")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      expect(r.j.expertPanel, "有已过首轮标记就不该自动会诊").toBeUndefined()
      expect(up.requests.length, "不该发起任何会诊调用").toBe(0)
      expect(s.capturedPrompt()).not.toContain("专家会诊模式(已启用)")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

// ---------------------------------------------------------------- 阶段2:2-3 直连 API

describe("会诊直连 API(2-3)", () => {
  test("没有可用直连 API:跳过并说明原因,主任务照常完成,不发任何会诊请求(不走 CLI)", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { apis: { enabledId: null, items: [] } })
    try {
      const r = await task(s, "帮我做个提醒插件")
      expect(r.j.ok, "主任务照常继续:" + String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p).toBeTruthy()
      expect(p.status).toBe("no_api")
      expect(p.reason).toContain("没有可用的直连 API")
      expect(p.reason).toContain("已跳过")
      expect(p.members.length).toBeGreaterThan(0)
      expect(p.members.every((m: any) => m.status === "skipped" && String(m.err).includes("没有可用的直连 API"))).toBe(true)
      expect(up.requests.length, "没有可用直连 API 时不该发任何会诊请求").toBe(0)
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("本轮专家会诊未进行——没有可用的直连 API,已跳过会诊")
      expect(prompt).not.toContain("专家意见:")
      // 3E:没有可用直连 API(no_api)没拿到意见,仍注入【专家会诊模式】块 + 工坊专用规则
      expect(prompt).toContain("专家会诊模式(已启用)")
      expect(prompt).toContain("工坊专用规则")
      expect(prompt).toContain("意见仅供参考")
      expect(prompt).toContain("工坊规则优先")
      expect(prompt).toContain("不套用 forge 门禁")
      const prog = await progress(s)
      expect(prog.phase).toBe("done")
      expect(prog.status).toBe("no_api")
      expect(prog.reason).toContain("没有可用的直连 API")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("启用 API 字段不完整(baseURL/apiKey/protocol 校验不过)同样按没有可用直连 API 跳过", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, {
      apis: { enabledId: "api_bad", items: [{ id: "api_bad", name: "坏配置", baseURL: "not-a-url", apiKey: "YOUR_API_KEY", modelID: "m", protocol: "weird" }] },
      settings: { expertModelMap: {} },
    })
    try {
      const r = await task(s, "帮我做个提醒插件")
      expect(r.j.ok, "主任务照常继续:" + String(r.j.error)).toBe(true)
      expect(r.j.expertPanel.status).toBe("no_api")
      expect(r.j.expertPanel.reason).toContain("没有可用的直连 API")
      expect(up.requests.length).toBe(0)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("默认路由来自启用的 API,用户绑定优先;via 标明来源", async () => {
    const up = await startFakeUpstream()
    const base = `http://127.0.0.1:${up.port}/v1`
    const s = await startStudio(up, {
      apis: {
        enabledId: "api_default",
        items: [
          { id: "api_default", name: "默认接口", baseURL: base, apiKey: "sk-fake-default", modelID: "default-model", models: ["default-model"], protocol: "openai" },
          { id: "api_bound", name: "绑定接口", baseURL: base, apiKey: "sk-fake-bound", modelID: "bound-model", models: ["bound-model"], protocol: "openai" },
        ],
      },
      settings: { expertModelMap: { "neko-tdd": { apiId: "api_bound", model: "bound-model" } } },
    })
    try {
      s.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
      up.reset({ defaultPanel: "ok" })
      const r = await task(s, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p.status).toBe("ok")
      expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done", via: "绑定接口 · bound-model" })
      expect(p.members.find((m: any) => m.id === "neko-security")).toMatchObject({ status: "done", via: "默认 · 默认接口 · default-model" })
      const routerReq = up.requests.find((x) => x.kind === "router")
      expect(routerReq && routerReq.model, "主脑路由用默认启用的 API").toBe("default-model")
      expect(up.requests.find((x) => x.kind === "panel" && x.id === "neko-tdd")?.model, "用户绑定优先").toBe("bound-model")
      expect(up.requests.find((x) => x.kind === "panel" && x.id === "neko-security")?.model, "未绑定跟随当前启用的 API").toBe("default-model")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

// ---------------------------------------------------------------- 阶段2:2-4 任务 id

describe("任务 id 与进度隔离(2-4)", () => {
  let upstream: FakeUpstream
  let studio: Studio
  beforeAll(async () => {
    upstream = await startFakeUpstream()
    studio = await startStudio(upstream)
  })
  afterAll(async () => {
    if (studio) await studio.stop()
    if (upstream) await upstream.close()
  })
  beforeEach(() => { upstream.reset({}) })

  test("taskId 随任务下发并回显;不匹配的 taskId 查询只回空进度;新任务重置进度不串旧结果", async () => {
    await newSession(studio)
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok" })
    const r1 = await task(studio, "帮我补测试用例", { taskId: "task-A-1" })
    expect(r1.j.ok, String(r1.j.error)).toBe(true)
    const pA = await progress(studio, "task-A-1")
    expect(pA.taskId).toBe("task-A-1")
    expect(pA.phase).toBe("done")
    expect(pA.status).toBe("ok")
    expect(pA.members.some((m: any) => m.id === "neko-tdd" && m.status === "done")).toBe(true)
    // 用别的 taskId 查:不回旧任务的成员/结局
    const pStale = await progress(studio, "task-not-this-one")
    expect(pStale.taskId).toBe("task-A-1")
    expect(pStale.stale).toBe(true)
    expect(pStale.phase).toBe("idle")
    expect(pStale.status).toBe("idle")
    expect((pStale.members || []).length).toBe(0)
    expect(JSON.stringify(pStale)).not.toContain("neko-tdd")
    // 新任务:进度重置并挂到新的 taskId 上,旧 taskId 查询不再拿到任何东西
    await newSession(studio)
    upstream.reset({ defaultPanel: "ok" })
    const r2 = await task(studio, "再检查一次", { taskId: "task-B-2" })
    expect(r2.j.ok, String(r2.j.error)).toBe(true)
    const pB = await progress(studio, "task-B-2")
    expect(pB.taskId).toBe("task-B-2")
    expect(pB.phase).toBe("done")
    expect(pB.status).toBe("ok")
    const pOld = await progress(studio, "task-A-1")
    expect(pOld.taskId).toBe("task-B-2")
    expect(pOld.stale).toBe(true)
    expect(pOld.phase).toBe("idle")
    expect((pOld.members || []).length).toBe(0)
  }, 30000)

  test("任务一开始(读 body 之前的任何 await 前)就重置进度并带新 taskId", async () => {
    await newSession(studio)
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok" })
    const old = await task(studio, "先跑一轮", { taskId: "task-old-1" })
    expect(old.j.ok, String(old.j.error)).toBe(true)
    expect((await progress(studio)).taskId).toBe("task-old-1")
    // 发一个只写了半截 body、不结束的 /api/task:服务端进入路由即占位重置,不能等 readBody 结束
    const port = Number(new URL(studio.base).port)
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/api/task", method: "POST",
      headers: { "content-type": "application/json", "x-wb-token": studio.token, "content-length": "9999" },
    })
    req.on("error", () => {})
    req.write('{"text":"半截 body')
    try {
      let p: Record<string, any> = {}
      const t0 = Date.now()
      for (;;) {
        p = await progress(studio)
        if (p.taskId !== "task-old-1") break
        if (Date.now() - t0 > 3000) throw new Error("3 秒内没等到任务开始重置进度:" + JSON.stringify(p))
        await sleep(20)
      }
      expect(p.taskId).toBeTruthy()
      expect(p.taskId).not.toBe("task-old-1")
      expect(p.phase).toBe("idle")
      expect(p.status).toBe("idle")
      expect((p.members || []).length, "重置后不应残留上一任务的成员").toBe(0)
    } finally {
      req.destroy()
    }
    // 半截请求断开后占位释放,实例可继续用
    const t1 = Date.now()
    for (;;) {
      const h = await (await fetch(studio.base + "/api/health")).json() as Record<string, any>
      if (!h.busy) break
      if (Date.now() - t1 > 3000) throw new Error("半截请求断开后 busy 未释放")
      await sleep(30)
    }
  }, 30000)
})

// ---------------------------------------------------------------- 阶段2:2-5 会诊用量

describe("会诊用量(2-5)", () => {
  test("OpenAI 协议:主脑路由+成员调用都计入 expertPanel.usage,明细只存 expertPanel.usage,会话累计/统计不双算", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up)
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok", routerUsage: { input: 10, output: 4 }, usage: { input: 20, output: 6, reasoning: 2 } })
      const r = await task(s, "帮我补测试用例", { taskId: "usage-1" })
      expect(r.j.ok, String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p.status).toBe("ok")
      expect(p.usage).toBeTruthy()
      expect(p.usage).toMatchObject({ input: 30, output: 10, reasoning: 2, tokens: 42, calls: 2, unknown: 0 })
      expect(p.usage.byModel["fake-model"]).toMatchObject({ input: 30, output: 10, reasoning: 2, tokens: 42, calls: 2 })
      // 会话消息:明细只在 expertPanel.usage;不写主消息 usage、不新建 notice
      const cur = await (await fetch(s.base + "/api/sessions")).json() as Record<string, any>
      const curId = cur.current
      const conv = cur.items.find((x: any) => x.id === curId)
      expect(conv.expertTokens, "会话另记专家累计").toBe(42)
      expect(conv.tokens, "并入 s.totalTokens 一次").toBe(42)
      const sd = await (await fetch(s.base + "/api/sessions/" + curId)).json() as Record<string, any>
      const msgs = sd.session.messages as any[]
      expect(msgs.filter((m) => m.notice === "expert-usage").length, "不新建 notice").toBe(0)
      const am = msgs.filter((m) => m.role === "assistant" && m.expertPanel)
      expect(am.length).toBe(1)
      expect(am[0].expertPanel.usage.tokens).toBe(42)
      expect(am[0].usage).toBeUndefined()
      // 统计:只从 messages[].expertPanel.usage 计一次
      const st = await (await fetch(s.base + "/api/usage/stats")).json() as Record<string, any>
      expect(st.total.tokens, "总用量含会诊一次").toBe(42)
      expect(st.total.expert).toMatchObject({ input: 30, output: 10, reasoning: 2, tokens: 42, calls: 2, unknown: 0 })
      expect(st.total.messages).toBe(1)
      expect(st.byConversation[0]).toMatchObject({ id: curId, tokens: 42, expertTokens: 42 })
      expect(st.byDate[0]).toMatchObject({ tokens: 42, expertTokens: 42, messages: 1 })
      expect(st.byModel.find((x: any) => x.model === "fake-model").tokens).toBe(42)
      // 新会话不拿旧会话累计重复加:空会话上再跑一次只统计新增
      const stBefore = st.total.tokens
      const r2 = await task(s, "再检查一次", { consult: true, taskId: "usage-2" })
      expect(r2.j.ok, String(r2.j.error)).toBe(true)
      const st2 = await (await fetch(s.base + "/api/usage/stats")).json() as Record<string, any>
      expect(st2.total.tokens).toBe(stBefore + 42)
      expect(st2.total.expert.tokens).toBe(84)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 40000)

  test("拿不到用量:expertPanel.usage=null,界面按「未统计」,统计按 0 加且记未统计数", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up)
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok" })
      const r = await task(s, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(Object.prototype.hasOwnProperty.call(p, "usage")).toBe(true)
      expect(p.usage).toBeNull()
      const cur = await (await fetch(s.base + "/api/sessions")).json() as Record<string, any>
      const curId = cur.current
      const conv = cur.items.find((x: any) => x.id === curId)
      expect(conv.expertTokens || 0).toBe(0)
      const sd = await (await fetch(s.base + "/api/sessions/" + curId)).json() as Record<string, any>
      const am = (sd.session.messages as any[]).filter((m) => m.role === "assistant" && m.expertPanel)
      expect(am.length).toBe(1)
      expect(Object.prototype.hasOwnProperty.call(am[0].expertPanel, "usage")).toBe(true)
      expect(am[0].expertPanel.usage).toBeNull()
      const st = await (await fetch(s.base + "/api/usage/stats")).json() as Record<string, any>
      expect(st.total.expert.tokens).toBe(0)
      expect(st.total.expert.unknown).toBeGreaterThan(0)
      expect(st.total.tokens).toBe(0)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("用户中途停止会诊:停止前已消耗的用量(主脑路由+已完成专家)计入会话累计与用量统计,仍算首轮且不写消息", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "20", WB_EXPERT_PANEL_DEADLINE_MS: "30000" } })
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
      up.reset({
        panels: { "neko-tdd": "ok", "neko-security": "hang" },
        usage: { input: 20, output: 6, reasoning: 2 },
        routerUsage: { input: 10, output: 4 },
      })
      const taskP = post(s, "/api/task", { text: "帮我补测试用例", mode: "build" }).then(async (r) => await r.json() as Record<string, any>)
      // 等主脑路由完成、neko-tdd 已完成、neko-security 仍在跑:此时已实际消耗路由 + 1 位专家的 token
      const t0 = Date.now()
      let prog: Record<string, any> = {}
      for (;;) {
        prog = await progress(s)
        const ms = prog.members || []
        if (prog.phase === "running" && ms.some((m: any) => m.id === "neko-tdd" && m.status === "done") && ms.some((m: any) => m.status === "running")) break
        if (Date.now() - t0 > 10000) throw new Error("10 秒内没等到 1 位专家完成、另 1 位仍在跑:" + JSON.stringify(prog).slice(0, 400))
        await sleep(20)
      }
      const stopRes = await post(s, "/api/stop", {})
      expect(stopRes.status).toBe(200)
      const j = await Promise.race([taskP, sleep(15000).then(() => null)])
      expect(j, "停止后 /api/task 应答应在 15s 内回来").not.toBeNull()
      expect(j!.ok).toBe(false)
      expect(j!.stopped).toBe(true)
      expect(j!.messageSaved, "停止响应单独说明本轮消息未保存").toBe(false)
      const p = j!.expertPanel
      expect(p.status).toBe("stopped")
      expect(p.done).toBe(1)
      // 路由(10+4)+ neko-tdd(20+6+2)=42;被取消的在途成员调用记 1 次未统计
      expect(p.usage).toMatchObject({ input: 30, output: 10, reasoning: 2, tokens: 42, calls: 3, unknown: 1 })
      expect(p.usage.byModel["fake-model"]).toMatchObject({ input: 30, output: 10, reasoning: 2, tokens: 42, calls: 2 })
      // 会话累计:停止前已消耗的会诊 token 照常落账
      const cur = await (await fetch(s.base + "/api/sessions")).json() as Record<string, any>
      const curId = cur.current
      const conv = cur.items.find((x: any) => x.id === curId)
      expect(conv.expertTokens, "会话另记专家累计").toBe(42)
      expect(conv.tokens, "并入 s.totalTokens 一次").toBe(42)
      // 不写 user/assistant 消息:仍算首轮,消息列表不被污染
      const sd = await (await fetch(s.base + "/api/sessions/" + curId)).json() as Record<string, any>
      expect(sd.session.expertRoundDone).toBe(false)
      expect((sd.session.messages || []).length, "停止会诊不写消息").toBe(0)
      // 用量统计:被停止的会诊消耗也聚合进总账/按对话/按日期/按模型
      const st = await (await fetch(s.base + "/api/usage/stats")).json() as Record<string, any>
      expect(st.total.tokens, "总用量含停止前会诊消耗一次").toBe(42)
      expect(st.total.expert).toMatchObject({ input: 30, output: 10, reasoning: 2, tokens: 42, calls: 3, unknown: 1 })
      expect(st.total.messages).toBe(1)
      expect(st.byConversation[0]).toMatchObject({ id: curId, tokens: 42, expertTokens: 42 })
      expect(st.byDate[0]).toMatchObject({ tokens: 42, expertTokens: 42, messages: 1 })
      expect(st.byModel.find((x: any) => x.model === "fake-model").tokens).toBe(42)
      // 下一轮不传 consult 仍算首轮(自动会诊);新会诊继续累加,停止记录不重复计
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok", usage: { input: 2, output: 1 }, routerUsage: { input: 1, output: 1 } })
      const r2 = await task(s, "再帮我补测试用例")
      expect(r2.j.ok, String(r2.j.error)).toBe(true)
      expect(r2.j.expertPanel.status).toBe("ok")
      const st2 = await (await fetch(s.base + "/api/usage/stats")).json() as Record<string, any>
      expect(st2.total.expert.tokens, "停止记录只计一次,新会诊 5 继续累加").toBe(47)
      expect(st2.total.tokens).toBe(47)
      const conv2 = (await (await fetch(s.base + "/api/sessions")).json() as Record<string, any>).items.find((x: any) => x.id === curId)
      expect(conv2.expertTokens).toBe(47)
      expect(conv2.tokens).toBe(47)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 45000)

  test("Anthropic / Google 协议响应里的 usage 也能解析并汇总", async () => {
    const up = await startFakeUpstream()
    const sA = await startStudio(up, {
      apis: { enabledId: "api_a", items: [{ id: "api_a", name: "假上游", baseURL: `http://127.0.0.1:${up.port}`, apiKey: "sk-fake1234", modelID: "fake-model", models: ["fake-model"], protocol: "anthropic" }] },
      settings: { expertModelMap: {} },
    })
    try {
      sA.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok", usage: { input: 7, output: 5 }, routerUsage: { input: 7, output: 5 } })
      const r = await task(sA, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      expect(r.j.expertPanel.status).toBe("ok")
      expect(r.j.expertPanel.usage).toMatchObject({ input: 14, output: 10, reasoning: 0, tokens: 24, calls: 2, unknown: 0 })
    } finally {
      await sA.stop()
    }
    const sG = await startStudio(up, {
      apis: { enabledId: "api_g", items: [{ id: "api_g", name: "假上游", baseURL: `http://127.0.0.1:${up.port}`, apiKey: "sk-fake1234", modelID: "fake-model", models: ["fake-model"], protocol: "google" }] },
      settings: { expertModelMap: {} },
    })
    try {
      sG.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok", usage: { input: 7, output: 5, reasoning: 2 }, routerUsage: { input: 7, output: 5, reasoning: 2 } })
      const r = await task(sG, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      expect(r.j.expertPanel.status).toBe("ok")
      expect(r.j.expertPanel.usage).toMatchObject({ input: 14, output: 10, reasoning: 4, tokens: 28, calls: 2, unknown: 0 })
    } finally {
      await sG.stop()
      await up.close()
    }
  }, 45000)

  test("阶段4:请求还没发出就停止:不记会诊用量、不算「未统计」,不写 stoppedExpertPanels", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, {
      // 只改临时副本:让 getExperts 在会诊真正发出任何 fetch 之前停住,便于确定性地"还没发请求就停止"
      patchStudio: (src) => {
        const needle = "async function getExperts() {"
        if (!src.includes(needle)) throw new Error("wb-studio.mjs 找不到 getExperts")
        return src.replace(needle, needle + `
  {
    const __fs = await import("node:fs")
    __fs.writeFileSync("runtime/panel-gate-entered.flag", "1")
    while (!__fs.existsSync("runtime/panel-gate-release.flag")) await new Promise((__r) => setTimeout(__r, 10))
  }`)
      },
    })
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok", usage: { input: 20, output: 6 }, routerUsage: { input: 10, output: 4 } })
      const taskP = post(s, "/api/task", { text: "帮我补测试用例", mode: "build" }).then(async (r) => await r.json() as Record<string, any>)
      const entered = join(s.dir, "runtime", "panel-gate-entered.flag")
      const t0 = Date.now()
      while (!existsSync(entered)) {
        if (Date.now() - t0 > 10000) throw new Error("10 秒内没等到会诊进入 getExperts")
        await sleep(20)
      }
      const stopRes = await post(s, "/api/stop", {})
      expect(stopRes.status).toBe(200)
      writeFileSync(join(s.dir, "runtime", "panel-gate-release.flag"), "1")
      const j = await Promise.race([taskP, sleep(10000).then(() => null)])
      expect(j, "停止后 /api/task 应答应在 10s 内回来").not.toBeNull()
      expect(j!.ok).toBe(false)
      expect(j!.stopped).toBe(true)
      expect(j!.messageSaved).toBe(false)
      const p = j!.expertPanel
      expect(p, "停止响应要带上会诊结局").toBeTruthy()
      expect(p.status).toBe("stopped")
      expect(up.requests.length, "请求还没发出就停止:不应发出任何上游请求").toBe(0)
      expect(Object.prototype.hasOwnProperty.call(p, "usage"), "没发请求不应带 usage 键(否则界面显示「未统计」)").toBe(false)
      expect(p.usage).toBeUndefined()
      const cur = await (await fetch(s.base + "/api/sessions")).json() as Record<string, any>
      const sd = await (await fetch(s.base + "/api/sessions/" + cur.current)).json() as Record<string, any>
      expect((sd.session.stoppedExpertPanels || []).length, "没发请求不记 stoppedExpertPanels").toBe(0)
      expect((sd.session.messages || []).length, "停止不写消息").toBe(0)
      expect(sd.session.expertTokens || 0).toBe(0)
      const st = await (await fetch(s.base + "/api/usage/stats")).json() as Record<string, any>
      expect(st.total.expert, "没发请求不算「未统计」").toMatchObject({ calls: 0, unknown: 0, input: 0, output: 0, reasoning: 0, tokens: 0 })
      expect(st.total.tokens).toBe(0)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 40000)
})

// ---------------------------------------------------------------- 阶段2:2-6 流式兜底与取消

describe("流式兜底与取消(2-6)", () => {
  test("非流式挂住→换新 AbortController 走流式兜底成功,并解析流式帧里的 usage", async () => {
    const up = await startFakeUpstream()
    // 默认兜底最低剩余 15s;本用例把总截止缩到 6s,兜底预留同步缩短,保留「非流式超时→流式兜底」覆盖
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "0.3", WB_EXPERT_PANEL_DEADLINE_MS: "6000", WB_EXPERT_PANEL_FALLBACK_RESERVE_MS: "500" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ panels: { "neko-tdd": "streamOnly" }, usage: { input: 12, output: 3, reasoning: 1 } })
      const t0 = Date.now()
      const r = await task(s, "帮我补测试用例")
      const elapsed = Date.now() - t0
      expect(r.j.ok, String(r.j.error)).toBe(true)
      expect(elapsed, "非流式 0.3s 超时后应立刻走流式兜底成功").toBeLessThan(4000)
      const p = r.j.expertPanel
      expect(p.status).toBe("ok")
      expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
      const panelReqs = up.requests.filter((x) => x.kind === "panel")
      expect(panelReqs.some((x) => !x.stream), "先试非流式").toBe(true)
      expect(panelReqs.some((x) => x.stream), "超时后换新取消信号走流式兜底").toBe(true)
      expect(p.usage, "流式帧里的 usage 也要解析").toMatchObject({ input: 12, output: 3, reasoning: 1, tokens: 16 })
      // 阶段4-D:按实际发出的请求计次——主脑路由 1 次(无 usage)+ 非流式超时 1 次(无 usage)+ 流式兜底 1 次(有 usage)
      expect(p.usage.calls).toBe(3)
      expect(p.usage.unknown, "主脑路由与非流式超时两次都没带 usage → 各计 1 次未统计").toBe(2)
      expect(p.usage.byModel["fake-model"]).toMatchObject({ input: 12, output: 3, reasoning: 1, tokens: 16, calls: 1 })
      expect(s.capturedPrompt()).toContain("专家意见:neko-tdd")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("非流式与流式都挂住:总截止到点取消在途调用,总耗时受上界约束(远小于单次 20s 超时)", async () => {
    const up = await startFakeUpstream()
    // 阶段1:新增最小请求预算门槛(剩余预算不足 1 秒不再发请求),总截止 900ms 时成员请求不会发出;
    // 这里把总截止提高到 2500ms 并保留 20ms 错峰(仍远小于 20s 单次超时与下方 4000ms 断言上界),断言全部保持不变。
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "20", WB_EXPERT_PANEL_DEADLINE_MS: "2500", WB_EXPERT_PANEL_STAGGER_MS: "20" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "streamHang" })
      const t0 = Date.now()
      const r = await task(s, "帮我补测试用例")
      const elapsed = Date.now() - t0
      expect(r.j.ok, "主任务不受会诊影响:" + String(r.j.error)).toBe(true)
      expect(elapsed, "应被总截止 2.5s 取消,而不是等 20s 单次超时").toBeLessThan(4000)
      const p = r.j.expertPanel
      expect(p.status).toBe("deadline")
      expect(p.reason).toBe("已到总时限")
      expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "skipped", err: "已到总时限,已跳过" })
      expect(up.requests.filter((x) => x.kind === "panel" && x.stream).length, "总截止已到不再发起流式兜底").toBe(0)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("流式兜底过程中用户停止:立即返回 stopped,成员写「用户已停止」而不是总时限", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "20", WB_EXPERT_PANEL_DEADLINE_MS: "30000" } })
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ panels: { "neko-tdd": "emptyStreamHang" } })
      const taskP = post(s, "/api/task", { text: "帮我补测试用例", mode: "build" }).then(async (r) => await r.json() as Record<string, any>)
      const t0 = Date.now()
      for (;;) {
        if (up.requests.some((x) => x.kind === "panel" && x.stream)) break
        if (Date.now() - t0 > 8000) throw new Error("8 秒内没等到流式兜底请求发出:" + JSON.stringify(up.requests))
        await sleep(20)
      }
      const tStop = Date.now()
      await post(s, "/api/stop", {})
      const j = await Promise.race([taskP, sleep(8000).then(() => null)])
      expect(j, "停止后 /api/task 应答应在 8s 内回来").not.toBeNull()
      expect(Date.now() - tStop, "流式请求应被立刻取消").toBeLessThan(3000)
      expect(j!.ok).toBe(false)
      expect(j!.stopped).toBe(true)
      expect(j!.messageSaved, "停止响应单独说明本轮消息未保存").toBe(false)
      const p = j!.expertPanel
      expect(p).toBeTruthy()
      expect(p.status).toBe("stopped")
      expect(p.reason).toBe("用户已停止")
      const sel = p.members.filter((m: any) => m.status !== "unselected")
      expect(sel.length).toBe(1)
      expect(sel[0]).toMatchObject({ status: "skipped", err: "用户已停止" })
      expect(sel.some((m: any) => String(m.err || "").includes("总时限") || String(m.err || "").includes("时间预算用尽"))).toBe(false)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 40000)

  test("阶段4:流式兜底请求带 stream_options.include_usage,非流式不带;假上游只在收到该参数时返回 usage", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "0.3", WB_EXPERT_PANEL_DEADLINE_MS: "6000", WB_EXPERT_PANEL_FALLBACK_RESERVE_MS: "500" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ panels: { "neko-tdd": "streamOnly" }, usage: { input: 12, output: 3, reasoning: 1 } })
      const r = await task(s, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p.status).toBe("ok")
      expect(p.usage, "流式帧 usage 只在带 include_usage 时返回,必须计入").toMatchObject({ input: 12, output: 3, reasoning: 1, tokens: 16 })
      const panelReqs = up.requests.filter((x) => x.kind === "panel")
      const nonStream = panelReqs.filter((x) => !x.stream)
      const stream = panelReqs.filter((x) => x.stream)
      expect(nonStream.length).toBe(1)
      expect(stream.length).toBe(1)
      expect(nonStream[0].includeUsage, "非流式请求不应带 stream_options").toBe(false)
      expect(stream[0].includeUsage, "流式兜底请求必须带 stream_options.include_usage=true").toBe(true)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("阶段4:网关不认 stream_options(400) 时去掉该参数重试一次,流式兜底成功且按实际请求计次", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "0.3", WB_EXPERT_PANEL_DEADLINE_MS: "6000", WB_EXPERT_PANEL_FALLBACK_RESERVE_MS: "500" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({
        panels: { "neko-tdd": "streamOnly" }, rejectStreamOptions: true,
        routerUsage: { input: 10, output: 4 }, usage: { input: 12, output: 3 },
      })
      const r = await task(s, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p.status).toBe("ok")
      expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
      const panelReqs = up.requests.filter((x) => x.kind === "panel")
      expect(panelReqs.length, "非流式超时 1 次 + 带参数流式被 400 1 次 + 去掉参数重试 1 次").toBe(3)
      expect(panelReqs[0]).toMatchObject({ stream: false, includeUsage: false })
      expect(panelReqs[1]).toMatchObject({ stream: true, includeUsage: true })
      expect(panelReqs[2], "重试必须去掉 stream_options").toMatchObject({ stream: true, includeUsage: false })
      expect(s.capturedPrompt()).toContain("专家意见:neko-tdd")
      // 用量:主脑路由 {10,4} 已知;非流式超时 1 次 + 400 1 次 + 去掉参数重试 1 次(假上游只在 include_usage 时回 usage)→ 3 次未统计
      expect(p.usage).toMatchObject({ input: 10, output: 4, reasoning: 0, tokens: 14, calls: 4, unknown: 3 })
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

// ---------------------------------------------------------------- 第1轮真实 API 修复:截断 / 推理 token / 流式思考

describe("专家输出截断与失败原因(第1轮实测修复)", () => {
  test("推理模型 finish_reason=length 且 reasoning_tokens 占预算:提高 max_tokens 重试成功,usage 拆分正确", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up)
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd"]))
      const full = "结论:测试应覆盖配置读取与 HTTP 失败分支。\n依据:按需求描述的入口与边界推断。\n风险:真实外网与固定睡眠会让测试不稳定。\n建议:用假上游与注入时钟替代。"
      up.reset({
        panels: { "neko-tdd": "lengthOnce" },
        panelReplies: { "neko-tdd": full },
        usage: { input: 100, output: 40, reasoning: 660 },
        routerUsage: { input: 10, output: 2 },
      })
      const r = await task(s, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p.status).toBe("ok")
      expect(p.done).toBe(1)
      expect(p.failed).toBe(0)
      expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
      const panelReqs = up.requests.filter((x) => x.kind === "panel" && x.id === "neko-tdd")
      expect(panelReqs.length, "首次 length 截断后提高预算重试一次").toBe(2)
      expect(panelReqs[0].maxTokens, "专家调用默认预算 ≥2048,给推理 token 留余量").toBeGreaterThanOrEqual(2048)
      expect(panelReqs[1].maxTokens).toBeGreaterThan(panelReqs[0].maxTokens)
      const routerReq = up.requests.find((x) => x.kind === "router")
      expect(routerReq?.maxTokens, "主脑路由同样不能卡在 700").toBeGreaterThanOrEqual(2048)
      // 两次专家调用的 completion_tokens 都含 reasoning_tokens,拆分后不重复计
      expect(p.usage).toMatchObject({ input: 210, output: 82, reasoning: 1320, tokens: 1612, calls: 3, unknown: 0 })
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("各专家已并行提交")
      expect(prompt).toContain("结论:测试应覆盖配置读取与 HTTP 失败分支。")
      expect(prompt).toContain("建议:用假上游与注入时钟替代。")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 40000)

  test("Anthropic stop_reason=max_tokens / Google finishReason=MAX_TOKENS 也判截断:不注入半句且提高预算重试", async () => {
    const up = await startFakeUpstream()
    const sA = await startStudio(up, {
      apis: { enabledId: "api_a", items: [{ id: "api_a", name: "假上游", baseURL: `http://127.0.0.1:${up.port}`, apiKey: "sk-fake1234", modelID: "fake-model", models: ["fake-model"], protocol: "anthropic" }] },
      settings: { expertModelMap: {} },
    })
    try {
      sA.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok", finishReason: "max_tokens", panelReply: "结论:半句就断在这里" })
      const r = await task(sA, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p.status).toBe("all_failed")
      expect(p.done).toBe(0)
      expect(p.failed).toBe(1)
      expect(p.reason).toContain("专家输出被截断")
      expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "error", err: "专家输出被截断" })
      const reqs = up.requests.filter((x) => x.kind === "panel")
      expect(reqs.length).toBe(2)
      expect(reqs[0].maxTokens).toBeGreaterThanOrEqual(2048)
      expect(reqs[1].maxTokens).toBeGreaterThan(reqs[0].maxTokens)
      expect(sA.capturedPrompt()).not.toContain("结论:半句就断在这里")
    } finally {
      await sA.stop()
    }
    const sG = await startStudio(up, {
      apis: { enabledId: "api_g", items: [{ id: "api_g", name: "假上游", baseURL: `http://127.0.0.1:${up.port}`, apiKey: "sk-fake1234", modelID: "fake-model", models: ["fake-model"], protocol: "google" }] },
      settings: { expertModelMap: {} },
    })
    try {
      sG.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok", finishReason: "MAX_TOKENS", panelReply: "结论:半句就断在这里" })
      const r = await task(sG, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p.status).toBe("all_failed")
      expect(p.done).toBe(0)
      expect(p.reason).toContain("专家输出被截断")
      const reqs = up.requests.filter((x) => x.kind === "panel")
      expect(reqs.length).toBe(2)
      expect(reqs[1].maxTokens).toBeGreaterThan(reqs[0].maxTokens)
      expect(sG.capturedPrompt()).not.toContain("结论:半句就断在这里")
    } finally {
      await sG.stop()
      await up.close()
    }
  }, 60000)

  test("流式兜底只取正文 content:推理模型先吐的 reasoning_content 不混进专家意见", async () => {
    const up = await startFakeUpstream()
    // 默认兜底最低剩余 15s;本用例把总截止缩到 6s,兜底预留同步缩短,保留「流式兜底只取正文」覆盖
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "0.3", WB_EXPERT_PANEL_DEADLINE_MS: "6000", WB_EXPERT_PANEL_FALLBACK_RESERVE_MS: "500" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ panels: { "neko-tdd": "streamOnly" }, streamReasoning: "原始思考过程:先拆解需求再给结论", usage: { input: 12, output: 5, reasoning: 3 } })
      const r = await task(s, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p.status).toBe("ok")
      expect(p.done).toBe(1)
      expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
      expect(p.usage).toMatchObject({ input: 12, output: 5, reasoning: 3, tokens: 20 })
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("专家意见:neko-tdd")
      expect(prompt).not.toContain("原始思考过程")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

// ---------------------------------------------------------------- 阶段3:3-2 会诊输入 / 3-3 输出 / 3-4 工坊注入

describe("会诊输入带上最近上文并先脱敏(3-2)", () => {
  test("路由与专家提示词共用处理后的输入:含此前往来、排除 notice/空 content、密钥一律脱敏", async () => {
    const up = await startFakeUpstream()
    const seed = {
      current: "s_ctx",
      items: [{
        id: "s_ctx", title: "老会话", createdAt: Date.now() - 5000, updatedAt: Date.now() - 2000,
        messages: [
          { role: "user", content: "上一轮我说要做一个喝水提醒插件,旧密钥 sk-oldsecret1234567890", at: Date.now() - 4000 },
          { role: "assistant", content: "notice 内部内容不应带上", notice: "compact", at: Date.now() - 3500 },
          { role: "assistant", content: "   ", at: Date.now() - 3200 },
          { role: "assistant", content: "上一轮我回复:镜像地址 https://bob:OLDPASS@mirror.invalid/simple,认证 Authorization: Bearer oldtoken1234567890", at: Date.now() - 3000 },
        ],
      }],
    }
    const s = await startStudio(up, { sessionsSeed: seed })
    try {
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok" })
      const current = "当前需求:用 OPENAI_API_KEY=super-plain-secret 继续,新密钥 sk-live-CURRENT1234567890,地址 https://carol:CURPASS@example.invalid/x"
      const r = await task(s, current, { consult: true })
      expect(r.j.ok, String(r.j.error)).toBe(true)
      expect(r.j.expertPanel.status).toBe("ok")
      const routerReq = up.requests.find((x) => x.kind === "router")
      const panelReq = up.requests.find((x) => x.kind === "panel" && x.id === "neko-tdd")
      expect(routerReq, "应发出主脑路由请求").toBeTruthy()
      expect(panelReq, "应发出专家面板请求").toBeTruthy()
      for (const req of [routerReq!, panelReq!]) {
        expect(req.prompt).toContain("上一轮我说要做一个喝水提醒插件")
        expect(req.prompt).toContain("上一轮我回复")
        expect(req.prompt).toContain("用户:")
        expect(req.prompt).toContain("助手:")
        expect(req.prompt).toContain("https://<已隐去>@mirror.invalid/simple")
        expect(req.prompt).toContain("Authorization: <已隐去>")
        expect(req.prompt).toContain("OPENAI_API_KEY=<已隐去>")
        expect(req.prompt).toContain("https://<已隐去>@example.invalid/x")
        for (const secret of ["oldsecret1234567890", "OLDPASS", "oldtoken1234567890", "bob:", "super-plain-secret", "CURRENT1234567890", "CURPASS", "carol:"]) {
          expect(req.prompt, req.kind + " 提示词泄露了密钥:" + secret).not.toContain(secret)
        }
        expect(req.prompt, "notice 消息不该进最近上文").not.toContain("notice 内部内容")
        expect(req.prompt.split("当前需求:").length - 1, "本轮需求只出现一次(不在最近上文里重复)").toBe(1)
      }
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

describe("会诊输出四段模板与工坊专用注入(3-3 / 3-4)", () => {
  let upstream: FakeUpstream
  let studio: Studio
  beforeAll(async () => {
    upstream = await startFakeUpstream()
    studio = await startStudio(upstream)
  })
  afterAll(async () => {
    if (studio) await studio.stop()
    if (upstream) await upstream.close()
  })
  beforeEach(async () => {
    upstream.reset({})
    await newSession(studio)
  })

  test("3-3:专家提示词统一要求 结论/依据/风险/建议 四段与 60/100/70/70、总 300 字上限,没把握要写明", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok" })
    const r = await task(studio, "帮我补测试用例", { consult: true })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    const req = upstream.requests.find((x) => x.kind === "panel" && x.id === "neko-tdd")
    expect(req).toBeTruthy()
    const p = req!.prompt
    for (const sec of ["结论", "依据", "风险", "建议"]) expect(p, "缺段落:" + sec).toContain(sec + ":")
    expect(p).toContain("60 字以内")
    expect(p).toContain("100 字以内")
    expect(p).toContain("70 字以内")
    expect(p).toContain("300 字以内")
    expect(p).toContain("没把握")
    expect(p).not.toContain("3-5 条")
    expect(p).not.toContain("总字数 200 以内")
    // 会诊卡的「输出格式」只作四段模板的补充,模板优先;卡片不再要求写命令/代码
    expect(p).toContain("以四段模板为准")
    expect(p).not.toContain("复制即可用")
  }, 30000)

  test("3-3:输出超长沿用硬截断(单人 600 字、汇总 3000 字),不新增丢弃逻辑", async () => {
    const five = ["neko-plugin-dev", "neko-tdd", "neko-architect", "neko-security", "neko-reviewer"]
    studio.setRouter(JSON.stringify(five))
    upstream.reset({ defaultPanel: "ok", panelReply: "意".repeat(1000) })
    const r = await task(studio, "全面检查一下", { consult: true })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    expect(r.j.expertPanel.status).toBe("ok")
    expect(r.j.expertPanel.done).toBe(5)
    const prompt = studio.capturedPrompt()
    expect(prompt, "单人意见硬截断 600 字").not.toContain("意".repeat(601))
    expect(prompt).toContain("意".repeat(500))
    expect(prompt).toContain("…(会诊意见过长已截断)")
    const marker = "【专家会诊结果(各专家已并行提交)】\n"
    const start = prompt.indexOf(marker)
    const end = prompt.indexOf("\n\n(以上是专家们的意见。", start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const summary = prompt.slice(start + marker.length, end)
    expect(summary.length).toBeLessThanOrEqual(3000 + "\n…(会诊意见过长已截断)".length)
    expect(summary.endsWith("…(会诊意见过长已截断)")).toBe(true)
  }, 30000)

  test("3-4:触发会诊就注入工坊专用短文本(拿到意见带意见;没拿到意见也带失败/跳过说明与工坊规则);非首轮默认不注入", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok" })
    const r1 = await task(studio, "帮我补测试用例")
    expect(r1.j.ok, String(r1.j.error)).toBe(true)
    expect(r1.j.expertPanel.status).toBe("ok")
    let prompt = studio.capturedPrompt()
    expect(prompt).toContain("意见仅供参考")
    expect(prompt).toContain("工坊规则优先")
    expect(prompt, "工坊规则优先保留,但不再引用已删除的「专家会诊宪法」").not.toContain("专家会诊宪法")
    expect(prompt).toContain("不套用 forge 门禁")
    expect(prompt).toContain("大白话")
    expect(prompt, "不再注入 readLeadConstitution 抽出的团队总原则").not.toContain("团队总原则")
    expect(prompt).not.toContain("调用宿主能力前先查证")
    // 第二轮默认不触发、不注入
    const r2 = await task(studio, "再补一个用例")
    expect(r2.j.ok, String(r2.j.error)).toBe(true)
    prompt = studio.capturedPrompt()
    expect(prompt).not.toContain("意见仅供参考")
    expect(prompt).not.toContain("工坊规则优先")
    expect(prompt).not.toContain("专家会诊模式(已启用)")
    // 非首轮手动 consult:true 但全部失败(没拿到意见):仍注入专家块 + 工坊专用规则 + 失败说明
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "401" })
    const r3 = await task(studio, "再检查一下", { consult: true })
    expect(r3.j.ok, String(r3.j.error)).toBe(true)
    expect(r3.j.expertPanel.status).toBe("all_failed")
    prompt = studio.capturedPrompt()
    expect(prompt).toContain("专家会诊模式(已启用)")
    expect(prompt).toContain("工坊专用规则")
    expect(prompt).toContain("意见仅供参考")
    expect(prompt).toContain("工坊规则优先")
    expect(prompt).toContain("不套用 forge 门禁")
    expect(prompt).toContain("本轮专家会诊全部失败")
    // 非首轮手动 consult:true 但主脑没选到专家(没拿到意见):同样注入
    studio.setRouter("[]")
    upstream.reset({ defaultPanel: "ok" })
    const r4 = await task(studio, "随便聊聊", { consult: true })
    expect(r4.j.ok, String(r4.j.error)).toBe(true)
    expect(r4.j.expertPanel.status).toBe("no_experts")
    prompt = studio.capturedPrompt()
    expect(prompt).toContain("专家会诊模式(已启用)")
    expect(prompt).toContain("工坊专用规则")
    expect(prompt).toContain("意见仅供参考")
    expect(prompt).toContain("工坊规则优先")
    expect(prompt).toContain("不套用 forge 门禁")
    expect(prompt).toContain("主脑判断本轮无需召集专家会诊")
    // 首轮自动会诊但没选到专家(没拿到意见):同样注入
    await newSession(studio)
    studio.setRouter("[]")
    upstream.reset({ defaultPanel: "ok" })
    const r5 = await task(studio, "今天随便聊聊天")
    expect(r5.j.ok, String(r5.j.error)).toBe(true)
    expect(r5.j.expertPanel.status).toBe("no_experts")
    prompt = studio.capturedPrompt()
    expect(prompt).toContain("专家会诊模式(已启用)")
    expect(prompt).toContain("工坊专用规则")
    expect(prompt).toContain("意见仅供参考")
    expect(prompt).toContain("工坊规则优先")
    expect(prompt).toContain("不套用 forge 门禁")
    expect(prompt).toContain("主脑判断本轮无需召集专家会诊")
  }, 40000)

  test("3E:会诊异常(runExpertPanel 抛错)时:响应/历史消息/实时进度都带失败摘要(all_failed,原因含会诊异常),提示词明说全部失败不要让主模型以为会诊过;非首轮未触发不注入", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, {
      patchStudio: (src) => {
        const needle = "panelInfo = await runExpertPanel("
        if (!src.includes(needle)) throw new Error("wb-studio.mjs 找不到会诊调用点")
        return src.replace(needle, 'throw new Error("fake panel boom")\n            ' + needle)
      },
    })
    try {
      // 首轮自动触发会诊 → runExpertPanel 抛错
      const r1 = await task(s, "帮我补测试用例")
      expect(r1.j.ok, String(r1.j.error)).toBe(true)
      // 阶段4-C:会诊自身抛异常也要给失败摘要,不能像没会诊过一样留空
      const p1 = r1.j.expertPanel
      expect(p1, "会诊异常必须返回失败摘要(expertPanel)").toBeTruthy()
      expect(p1.status).toBe("all_failed")
      expect(String(p1.reason), "失败原因要说明是会诊异常").toContain("会诊异常")
      expect(String(p1.reason)).toContain("fake panel boom")
      expect(p1.selected).toBe(0)
      expect(p1.done).toBe(0)
      expect(p1.failed).toBe(0)
      let prompt = s.capturedPrompt()
      expect(prompt).toContain("专家会诊模式(已启用)")
      expect(prompt).toContain("工坊专用规则")
      expect(prompt).toContain("意见仅供参考")
      expect(prompt).toContain("工坊规则优先")
      expect(prompt).not.toContain("专家会诊宪法")
      expect(prompt).toContain("不套用 forge 门禁")
      // 主模型侧不能以为会诊过:明确说全部失败、不要假装引用专家意见
      expect(prompt, "会诊异常也要明确告诉主模型本轮全部失败").toContain("本轮专家会诊全部失败")
      expect(prompt).toContain("会诊异常")
      expect(prompt).toContain("不要假装引用专家意见")
      expect(prompt).not.toContain("各专家已并行提交")
      // 历史消息也存失败摘要,切回会话仍能显示失败
      const cur = await (await fetch(s.base + "/api/sessions")).json() as Record<string, any>
      const sd = await (await fetch(s.base + "/api/sessions/" + cur.current)).json() as Record<string, any>
      const am = (sd.session.messages as any[]).filter((m) => m.role === "assistant")
      expect(am.length).toBe(1)
      expect(am[0].expertPanel, "历史消息也要带失败摘要").toBeTruthy()
      expect(am[0].expertPanel.status).toBe("all_failed")
      expect(String(am[0].expertPanel.reason)).toContain("会诊异常")
      // 实时进度卡收口成失败,不能停在 running/idle
      const prog = await progress(s)
      expect(prog.phase, "会诊异常也要把实时进度收口成 done").toBe("done")
      expect(prog.status).toBe("all_failed")
      expect(String(prog.reason)).toContain("会诊异常")
      expect(Array.isArray(prog.members)).toBe(true)
      // 非首轮手动 consult:true → 同样触发会诊后抛错,仍注入
      const r2 = await task(s, "再检查一下", { consult: true })
      expect(r2.j.ok, String(r2.j.error)).toBe(true)
      expect(r2.j.expertPanel, "非首轮手动会诊异常同样给失败摘要").toBeTruthy()
      expect(r2.j.expertPanel.status).toBe("all_failed")
      expect(String(r2.j.expertPanel.reason)).toContain("会诊异常")
      prompt = s.capturedPrompt()
      expect(prompt).toContain("专家会诊模式(已启用)")
      expect(prompt).toContain("工坊专用规则")
      expect(prompt).toContain("意见仅供参考")
      expect(prompt).toContain("工坊规则优先")
      expect(prompt).toContain("不套用 forge 门禁")
      expect(prompt).toContain("本轮专家会诊全部失败")
      expect(prompt).toContain("不要假装引用专家意见")
      expect(prompt).not.toContain("各专家已并行提交")
      // 非首轮未触发会诊 → 不注入
      const r3 = await task(s, "继续做")
      expect(r3.j.ok, String(r3.j.error)).toBe(true)
      prompt = s.capturedPrompt()
      expect(prompt).not.toContain("专家会诊模式(已启用)")
      expect(prompt).not.toContain("工坊专用规则")
      expect(prompt).not.toContain("意见仅供参考")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

describe("会诊提示词固定背景(阶段2)", () => {
  let upstream: FakeUpstream
  let studio: Studio
  beforeAll(async () => {
    upstream = await startFakeUpstream()
    studio = await startStudio(upstream)
  })
  afterAll(async () => {
    if (studio) await studio.stop()
    if (upstream) await upstream.close()
  })
  beforeEach(async () => {
    upstream.reset({})
    await newSession(studio)
  })

  test("专家提示词带固定背景六项:这是 N.E.K.O 插件、用户零基础、看不到代码不能运行、只给开工前要注意的点、不写行号/测试结果/审查结论、不确定就说不确定", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok" })
    const r = await task(studio, "帮我补测试用例", { consult: true })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    const req = upstream.requests.find((x) => x.kind === "panel" && x.id === "neko-tdd")
    expect(req, "应发出专家面板请求").toBeTruthy()
    const p = req!.prompt
    expect(p, "固定背景缺「这是 N.E.K.O 插件」").toMatch(/N\.?E\.?K\.?O\.?[^\n]{0,4}插件/)
    expect(p, "固定背景缺「用户零基础」").toContain("零基础")
    expect(p, "固定背景缺「专家看不到代码」").toMatch(/(?:看不到|看不见|不能看|无法看|没法看)[^\n]{0,6}代码/)
    expect(p, "固定背景缺「专家不能运行」").toMatch(/(?:不能|无法|没法|不可)[^\n]{0,6}运行/)
    expect(p, "固定背景缺「开工前」").toContain("开工前")
    expect(p, "固定背景缺「只给开工前要注意的点」").toMatch(/只[^\n]{0,12}(?:开工前|要注意|注意)/)
    // 「不写行号、测试结果和审查结论」:三个词都要出现且在同一句否定语境里
    expect(p, "固定背景缺「不写行号」").toMatch(/(?:不|别|勿|无需|无须|不要|不用|不得|禁止)[^\n。；;]{0,40}行号/)
    expect(p, "固定背景缺「不写测试结果」").toMatch(/(?:不|别|勿|无需|无须|不要|不用|不得|禁止)[^\n。；;]{0,40}测试结果/)
    expect(p, "固定背景缺「不写审查结论」").toMatch(/(?:不|别|勿|无需|无须|不要|不用|不得|禁止)[^\n。；;]{0,40}审查结论/)
    expect(p, "固定背景缺「不确定就说不确定」").toMatch(/不确定就(?:说|写|标明|说明)?不确定|没把握/)
  }, 30000)

  test("主脑路由提示词同样带固定背景六项:这是 N.E.K.O 插件、用户零基础、看不到代码不能运行、只给开工前要注意的点、不写行号/测试结果/审查结论、不确定就说不确定", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok" })
    const r = await task(studio, "帮我补测试用例", { consult: true })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    const req = upstream.requests.find((x) => x.kind === "router")
    expect(req, "应发出主脑路由请求").toBeTruthy()
    const p = req!.prompt
    expect(p, "主脑路由固定背景缺「这是 N.E.K.O 插件」").toMatch(/N\.?E\.?K\.?O\.?[^\n]{0,4}插件/)
    expect(p, "主脑路由固定背景缺「用户零基础」").toContain("零基础")
    expect(p, "主脑路由固定背景缺「专家看不到代码」").toMatch(/(?:看不到|看不见|不能看|无法看|没法看)[^\n]{0,6}代码/)
    expect(p, "主脑路由固定背景缺「专家不能运行」").toMatch(/(?:不能|无法|没法|不可)[^\n]{0,6}运行/)
    expect(p, "主脑路由固定背景缺「开工前」").toContain("开工前")
    expect(p, "主脑路由固定背景缺「只给开工前要注意的点」").toMatch(/只[^\n]{0,12}(?:开工前|要注意|注意)/)
    expect(p, "主脑路由固定背景缺「不写行号」").toMatch(/(?:不|别|勿|无需|无须|不要|不用|不得|禁止)[^\n。；;]{0,40}行号/)
    expect(p, "主脑路由固定背景缺「不写测试结果」").toMatch(/(?:不|别|勿|无需|无须|不要|不用|不得|禁止)[^\n。；;]{0,40}测试结果/)
    expect(p, "主脑路由固定背景缺「不写审查结论」").toMatch(/(?:不|别|勿|无需|无须|不要|不用|不得|禁止)[^\n。；;]{0,40}审查结论/)
    expect(p, "主脑路由固定背景缺「不确定就说不确定」").toMatch(/不确定就(?:说|写|标明|说明)?不确定|没把握/)
  }, 30000)
})

describe("专家模式关闭时不注入工坊专用文本(3-4)", () => {
  test("expertMode=false:任务提示词不含工坊专用规则/意见仅供参考,也不发会诊请求", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { settings: { expertMode: false } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok" })
      const r = await task(s, "帮我补测试用例")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      expect(r.j.expertPanel).toBeUndefined()
      expect(up.requests.length, "专家关闭不该发任何会诊请求").toBe(0)
      const prompt = s.capturedPrompt()
      expect(prompt).not.toContain("工坊专用规则")
      expect(prompt).not.toContain("意见仅供参考")
      expect(prompt).not.toContain("工坊规则优先")
      expect(prompt).not.toContain("不套用 forge 门禁")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

// ---------------------------------------------------------------- 4-3: 主理人从专家列表里完全隐藏

const LEAD_ID = "neko-plugin-ops-team-lead"
const getJson = async (s: Studio, path: string) => {
  const r = await fetch(s.base + path, { headers: { "x-wb-token": s.token } })
  return { status: r.status, j: await r.json() as Record<string, any> }
}

describe("专家会诊列表隐藏主理人(4-3)", () => {
  test("快照成员只列可切换的真实专家,不含主理人", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up)
    try {
      const { status, j } = await getJson(s, "/api/experts")
      expect(status).toBe(200)
      const members = ((((j.packs || [])[0] || {}).members) || []) as Array<Record<string, any>>
      expect(members.length).toBe(9)
      expect(members.some((m) => m.id === LEAD_ID || m.role === "lead" || /主理人/.test(String(m.name || "")))).toBe(false)
      expect(members.map((m) => m.id)).toContain("neko-tdd")
      expect(members.map((m) => m.id)).toContain("neko-security")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("POST /api/experts 与 /api/experts/model 拒绝主理人,不写入配置", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up)
    try {
      const r1 = await post(s, "/api/experts", { member: LEAD_ID, on: false })
      expect(r1.status).toBe(400)
      const j1 = await r1.json() as Record<string, any>
      expect(j1.ok).toBe(false)
      expect(String(j1.error || "")).toContain(LEAD_ID)
      const r2 = await post(s, "/api/experts/model", { member: LEAD_ID, apiId: "api_a", model: "fake-model" })
      expect(r2.status).toBe(400)
      const j2 = await r2.json() as Record<string, any>
      expect(j2.ok).toBe(false)
      const r3 = await post(s, "/api/experts/model", { member: LEAD_ID, apiId: "", model: "" })
      expect(r3.status).toBe(400)
      const st = JSON.parse(readFileSync(join(s.dir, "runtime", "settings.json"), "utf8")) as Record<string, any>
      expect(st.expertDisabled || []).not.toContain(LEAD_ID)
      expect(Object.prototype.hasOwnProperty.call(st.expertModelMap || {}, LEAD_ID)).toBe(false)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("旧配置里主理人的开关/模型绑定被忽略并清理,真实专家的配置照常生效", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, {
      settings: {
        expertMode: true,
        expertDisabled: [LEAD_ID, "neko-tdd"],
        expertModelMap: {
          [LEAD_ID]: { apiId: "api_a", model: "fake-model" },
          "neko-tdd": { apiId: "api_a", model: "fake-model" },
          "neko-security": { apiId: "api_a", model: "fake-model" },
        },
      },
    })
    try {
      const { j } = await getJson(s, "/api/experts")
      const members = ((((j.packs || [])[0] || {}).members) || []) as Array<Record<string, any>>
      expect(members.length).toBe(9)
      expect(members.some((m) => m.id === LEAD_ID)).toBe(false)
      const tdd = members.find((m) => m.id === "neko-tdd")
      const sec = members.find((m) => m.id === "neko-security")
      expect(tdd && tdd.on).toBe(false)
      expect(sec && sec.on).toBe(true)
      expect(sec && sec.bind && sec.bind.model).toBe("fake-model")
      const st = JSON.parse(readFileSync(join(s.dir, "runtime", "settings.json"), "utf8")) as Record<string, any>
      expect(st.expertDisabled).toEqual(["neko-tdd"])
      expect(Object.keys(st.expertModelMap || {}).sort()).toEqual(["neko-security", "neko-tdd"])
      expect(st.expertModelMap[LEAD_ID]).toBeUndefined()
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

// ---------------------------------------------------------------- 第3轮实测修复:并发错峰 / 专家设置任务中保护

describe("并发会诊错峰派发(第3轮实测修复)", () => {
  test("两个并发 worker 同时启动:首个派发时刻互相错开,不会同时敲上游(不再一起等同一个 STAGGER)", async () => {
    const up = await startFakeUpstream()
    // 错峰放宽到 800ms,阈值取 200ms:旧实现两个 worker 同时等同一个 800ms 后齐发(间隔≈0)必挂
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_STAGGER_MS: "800", WB_EXPERT_PANEL_DEADLINE_MS: "60000", WB_EXPERT_PANEL_TIMEOUT_SEC: "20" } })
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
      up.reset({ defaultPanel: "ok" })
      const r = await task(s, "帮我补测试用例并检查安全")
      expect(r.j.ok, String(r.j.error)).toBe(true)
      expect(r.j.expertPanel.status).toBe("ok")
      expect(r.j.expertPanel.done).toBe(2)
      const panelReqs = up.requests.filter((x) => x.kind === "panel")
      expect(panelReqs.length).toBe(2)
      const gap = panelReqs[1].at - panelReqs[0].at
      expect(gap, `两位专家首个请求应错峰到达,实际间隔 ${gap}ms`).toBeGreaterThanOrEqual(200)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

describe("专家设置任务中保护(第3轮实测修复)", () => {
  test("会诊进行中:改开关/成员/绑定一律 429 且不落盘,本轮会诊与主提示词仍按原配置生效", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_STAGGER_MS: "20", WB_EXPERT_PANEL_TIMEOUT_SEC: "1", WB_EXPERT_PANEL_DEADLINE_MS: "60000", WB_EXPERT_PANEL_RETRY_MS: "20" } })
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ panels: { "neko-tdd": "hang" } })
      const taskP = post(s, "/api/task", { text: "帮我补测试用例", mode: "build" }).then(async (r) => await r.json() as Record<string, any>)
      // 等专家面板请求真的发出:此时 busy=true,会诊正在进行
      const t0 = Date.now()
      for (;;) {
        if (up.requests.some((x) => x.kind === "panel")) break
        if (Date.now() - t0 > 8000) throw new Error("8 秒内没等到专家面板请求发出:" + JSON.stringify(up.requests))
        await sleep(20)
      }
      const expectBusy429 = async (label: string, p: Promise<Response>) => {
        const r = await p
        expect(r.status, label + " 任务中应 429").toBe(429)
        const j = await r.json() as Record<string, any>
        expect(j.ok, label + " 应回 ok:false").toBe(false)
        expect(String(j.error), label + " 错误要说人话").toContain("任务进行中")
        expect(String(j.error), label + " 错误要说明改什么").toContain("修改专家设置")
      }
      await expectBusy429("关闭专家模式", post(s, "/api/experts", { enabled: false }))
      await expectBusy429("关闭专家成员", post(s, "/api/experts", { member: "neko-tdd", on: false }))
      await expectBusy429("改专家调用来源", post(s, "/api/experts/model", { member: "neko-tdd", apiId: "api_a", model: "fake-model" }))
      // 429 在任何写入之前返回:settings.json 仍是启动时的专家配置
      const st = JSON.parse(readFileSync(join(s.dir, "runtime", "settings.json"), "utf8")) as Record<string, any>
      expect(st.expertMode).toBe(true)
      expect(st.expertDisabled || []).not.toContain("neko-tdd")
      expect(st.expertModelMap["neko-tdd"]).toEqual({ apiId: "api_a", model: "fake-model" })
      // 本轮任务照常跑完:主提示词仍带专家模式块与「会诊全部失败」说明(没被中途关掉)
      const j = await Promise.race([taskP, sleep(15000).then(() => null)])
      expect(j, "任务应在 15s 内完成").not.toBeNull()
      expect(j!.ok, String(j!.error)).toBe(true)
      expect(j!.expertPanel.status).toBe("all_failed")
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("专家会诊模式(已启用)")
      expect(prompt).toContain("本轮专家会诊全部失败")
      // 任务结束后设置恢复可改:证明 429 是任务中保护,不是永久封锁
      const off = await post(s, "/api/experts", { enabled: false })
      expect(off.status, "任务结束后设置应恢复可改").toBe(200)
      const offJ = await off.json() as Record<string, any>
      expect(offJ.enabled).toBe(false)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 45000)
})

// ---------------------------------------------------------------- 阶段3:停止响应单独返回消息是否已保存

describe("阶段3:停止响应 messageSaved(与 expertRoundDone 解耦)", () => {
  test("手动会诊中途停止(会话已过首轮):expertRoundDone:true、messageSaved:false,会话不新增 user 消息", async () => {
    const up = await startFakeUpstream()
    const seed = {
      current: "s_manual",
      items: [{
        id: "s_manual", title: "已过首轮", createdAt: Date.now() - 5000, updatedAt: Date.now() - 2000,
        expertRoundDone: true,
        messages: [
          { role: "user", content: "旧问题", at: Date.now() - 4000 },
          { role: "assistant", content: "旧回答", at: Date.now() - 3000 },
        ],
      }],
    }
    const s = await startStudio(up, {
      sessionsSeed: seed,
      env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "20", WB_EXPERT_PANEL_DEADLINE_MS: "30000" },
    })
    try {
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "hang" })
      const taskP = post(s, "/api/task", { text: "手动会诊中途停止测试", mode: "build", sessionId: "s_manual", consult: true })
        .then(async (r) => await r.json() as Record<string, any>)
      const t0 = Date.now()
      let prog: Record<string, any> = {}
      for (;;) {
        prog = await progress(s)
        if (prog.phase === "running" && (prog.members || []).some((m: any) => m.status === "running")) break
        if (Date.now() - t0 > 10000) throw new Error("10 秒内没等到专家成员进入 running:" + JSON.stringify(prog).slice(0, 400))
        await sleep(20)
      }
      const stopRes = await post(s, "/api/stop", {})
      expect(stopRes.status).toBe(200)
      const j = await Promise.race([taskP, sleep(15000).then(() => null)])
      expect(j, "停止后 /api/task 应答应在 15s 内回来").not.toBeNull()
      expect(j!.ok).toBe(false)
      expect(j!.stopped).toBe(true)
      expect(j!.expertRoundDone, "会话早已过首轮").toBe(true)
      const sd = await (await fetch(s.base + "/api/sessions/s_manual")).json() as Record<string, any>
      const users = (sd.session.messages || []).filter((m: any) => m.role === "user")
      expect(users.length, "停止不能把本轮 user 消息写进会话").toBe(1)
      expect(users[0].content).toBe("旧问题")
      expect(j!.messageSaved, "本轮 user 消息没有保存,停止响应必须单独说明").toBe(false)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 45000)

  test("主任务阶段停止(user 消息已写入):expertRoundDone:true、messageSaved:true,会话有本轮 user 消息", async () => {
    const up = await startFakeUpstream()
    const seed = {
      current: "s_hang",
      items: [{
        id: "s_hang", title: "主任务停止", createdAt: Date.now() - 5000, updatedAt: Date.now() - 2000,
        expertRoundDone: true,
        messages: [
          { role: "user", content: "旧问题", at: Date.now() - 4000 },
          { role: "assistant", content: "旧回答", at: Date.now() - 3000 },
        ],
      }],
    }
    const s = await startStudio(up, { sessionsSeed: seed, hangCli: true })
    try {
      const taskP = post(s, "/api/task", { text: "主任务阶段停止测试", mode: "build", sessionId: "s_hang" })
        .then(async (r) => await r.json() as Record<string, any>)
      const marker = join(s.dir, "cli-started.txt")
      const t0 = Date.now()
      while (!existsSync(marker)) {
        if (Date.now() - t0 > 10000) throw new Error("10 秒内没等到主任务 CLI 启动")
        await sleep(20)
      }
      const stopRes = await post(s, "/api/stop", {})
      expect(stopRes.status).toBe(200)
      const j = await Promise.race([taskP, sleep(15000).then(() => null)])
      expect(j, "停止后 /api/task 应答应在 15s 内回来").not.toBeNull()
      expect(j!.ok).toBe(false)
      expect(j!.stopped).toBe(true)
      expect(j!.expertRoundDone, "已写入 user 消息 → 已过首轮").toBe(true)
      const sd = await (await fetch(s.base + "/api/sessions/s_hang")).json() as Record<string, any>
      const users = (sd.session.messages || []).filter((m: any) => m.role === "user")
      expect(users.map((m: any) => m.content)).toContain("主任务阶段停止测试")
      expect(sd.session.expertRoundDone).toBe(true)
      expect(j!.messageSaved, "主任务阶段停止时本轮 user 消息已写入会话").toBe(true)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 45000)
})
