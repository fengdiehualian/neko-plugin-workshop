import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer as createTcpServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { CONSULT_INPUT_TEXT_MAX } from "../wb-agent-lib.mjs"

// 4-1 专家会诊验收测试(模拟接口,不调真实模型):
//   1) 选专家:主脑 JSON 指定/无效走关键词兜底/选空无需会诊/最多 5 位
//   2) 全失败(all_failed)  3) 部分成功(partial)  4) 总超时(deadline)  5) 用户停止(stopped)
//   6) 连续两轮进度不串(顺序两轮 + 第二轮运行中)
//   7) 缺专家文件时有提示(experts/ 缺失、缺专家成员文档、缺清单)
//   8) 回归:关闭专家团(expertMode=false)时原有流程行为不变
// 做法:临时目录起隔离实例(copy wb-studio.mjs + wb-agent-lib.mjs + src + experts),
// engineMode "cli" 指向假 CLI(只落盘收到的提示词并回一句汇总),会诊走本地 127.0.0.1 假上游
// (OpenAI 兼容 /v1/chat/completions);API Key、模型名、上游全是假的,不发外网、不调真实模型。
// 错峰/重试/超时/总截止用 WB_EXPERT_PANEL_* 环境变量缩短(默认值不变)。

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

type PanelAction = "ok" | "429" | "400" | "401" | "403" | "401secret" | "hang" | "length" | "lengthOnce" | "model404" | "path404"
type Scenario = {
  /** 默认专家面板应答;按专家 id 覆盖用 panels */
  defaultPanel?: PanelAction
  panels?: Record<string, PanelAction>
  /** 自定义专家面板回复(可整体覆盖或按专家 id 覆盖;不给就回「专家意见:<id>」) */
  panelReply?: string
  panelReplies?: Record<string, string>
  /** ok 应答里带的 finish_reason(不填就不带,模拟不返回该字段的旧上游) */
  panelFinishReason?: string
}
type Req = { kind: "panel" | "router"; id: string; prompt: string; stream: boolean; model: string; maxTokens: number }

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

/** 本地假上游(OpenAI 兼容):专家与主脑路由都直连这套假 API(providerChat);router 状态独立保存。 */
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
  async function handle(raw: string, res: any) {
    let body: any = {}
    try { body = JSON.parse(raw) } catch {}
    const stream = body?.stream === true
    const model = String(body?.model || "")
    const prompt = String(body?.messages?.[0]?.content || "")
    const maxTokens = Number(body?.max_tokens ?? body?.generationConfig?.maxOutputTokens ?? 0) || 0
    const sc = scenario
    // 主脑路由也走直连 API:提示词含「主脑调度器」→ 按 router 配置应答
    if (prompt.includes("主脑调度器")) {
      requests.push({ kind: "router", id: "router", prompt, stream, model, maxTokens })
      if (router.hang) { await hang(res); return }
      if (router.delayMs > 0) await waitOrClose(res, router.delayMs)
      if (res.destroyed || res.writableEnded) return
      send(res, 200, { choices: [{ message: { role: "assistant", content: router.reply } }] })
      return
    }
    const nameHit = prompt.match(/你是「([^」]+)」/)
    const name = nameHit ? nameHit[1] : ""
    const id = NAME_TO_ID[name] || name
    requests.push({ kind: "panel", id, prompt, stream, model, maxTokens })
    panelCalls[id] = (panelCalls[id] || 0) + 1
    const action: PanelAction = (sc.panels && sc.panels[id]) || sc.defaultPanel || "ok"
    if (action === "hang") { await hang(res); return }
    if (action === "429") { send(res, 429, { error: { message: "rate limit exceeded" } }); return }
    if (action === "400") { send(res, 400, { error: { message: "invalid request" } }); return }
    if (action === "401") { send(res, 401, { error: { message: "invalid api key" } }); return }
    if (action === "403") { send(res, 403, { error: { message: "forbidden" } }); return }
    if (action === "401secret") {
      send(res, 401, { error: { message: 'bad sk-fake-err-A1B2C3 "api_key":"fake-json-XY" password: fake-yaml-Z9' } })
      return
    }
    if (action === "model404") { send(res, 404, { error: { message: 'Model "nonexistent-model-live-test" not found' } }); return }
    if (action === "path404") { send(res, 404, { error: { message: "Not Found" } }); return }
    const content = (sc.panelReplies && sc.panelReplies[id]) || sc.panelReply || ("专家意见:" + id)
    if (action === "length") {
      send(res, 200, { choices: [{ message: { role: "assistant", content }, finish_reason: "length" }] })
      return
    }
    if (action === "lengthOnce") {
      send(res, 200, { choices: [{ message: { role: "assistant", content }, finish_reason: panelCalls[id] === 1 ? "length" : "stop" }] })
      return
    }
    send(res, 200, {
      choices: [{
        message: { role: "assistant", content },
        ...(sc.panelFinishReason ? { finish_reason: sc.panelFinishReason } : {}),
      }],
    })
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
    setRouter(reply: string, delayMs = 0, hangIt = false) { router = { reply, delayMs, hang: hangIt } },
    close: () => new Promise<void>((resolve) => { try { srv.close(() => resolve()) } catch { resolve() } }),
  }
}
type FakeUpstream = Awaited<ReturnType<typeof startFakeUpstream>>

type Studio = { base: string; dir: string; token: string; capturedPrompt: () => string; setRouter: (reply: string, delayMs?: number, hangIt?: boolean) => void; stop: () => Promise<void> }

type ExpertsMode = "copy" | "none" | "missing-member" | "missing-manifest"

type StudioOpts = {
  env?: Record<string, string>
  settings?: Record<string, unknown>
  /** experts/ 目录形态:正常复制 / 整个缺失 / 缺一位专家文档 / 缺插件清单 */
  experts?: ExpertsMode
}

async function startStudio(upstream: FakeUpstream, opts: StudioOpts = {}): Promise<Studio> {
  const dir = mkdtempSync(join(tmpdir(), "wbstudio-consult-"))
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
    copyFileSync(join(ROOT, "wb-agent-lib.mjs"), join(dir, "wb-agent-lib.mjs"))
    cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true })
    const expertsMode = opts.experts || "copy"
    if (expertsMode !== "none") {
      cpSync(join(ROOT, "experts"), join(dir, "experts"), { recursive: true })
      if (expertsMode === "missing-member") {
        rmSync(join(dir, "experts", "neko-plugin-ops", "agents", "neko-tdd.md"), { force: true })
      } else if (expertsMode === "missing-manifest") {
        rmSync(join(dir, "experts", "neko-plugin-ops", ".codebuddy-plugin", "plugin.json"), { force: true })
      }
    }
    mkdirSync(join(dir, "workspace"), { recursive: true })
    mkdirSync(join(dir, "runtime"), { recursive: true })
    const capturePath = join(dir, "captured-prompt.txt")
    // 假 CLI 底座:普通任务读 stdin 落盘、回一句汇总,退出码 0(会诊已改为直连 API,不走 CLI)
    writeFileSync(join(dir, "fake-cli.mjs"), [
      'import { writeFileSync } from "node:fs"',
      "const out = process.argv[2]",
      'let s = ""',
      'process.stdin.setEncoding("utf8")',
      'process.stdin.on("data", (c) => { s += c })',
      'process.stdin.on("end", () => {',
      '  try { writeFileSync(out, s, "utf8") } catch {}',
      '  if (s.includes("FAIL_CLI_WITH_SECRET")) {',
      '    process.stderr.write(\'provider failure {"token": "fake-json-prev-secret"} password: fake-yaml-prev-secret\\n\')',
      '    process.exit(1)',
      '  }',
      '  process.stdout.write("主理人已完成汇总")',
      "})",
    ].join("\n"), "utf8")
    writeFileSync(join(dir, "runtime", "apis.json"), JSON.stringify({
      enabledId: "api_a",
      items: [{
        id: "api_a", name: "假上游", baseURL: `http://127.0.0.1:${upstream.port}/v1`, apiKey: "sk-fake1234",
        modelID: "fake-model", models: ["fake-model"], protocol: "openai",
      }],
    }, null, 2) + "\n", "utf8")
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
      engineCmd: [process.execPath, join(dir, "fake-cli.mjs"), capturePath, "{stdin}"],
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
    const tokPath = join(dir, "runtime", "studio-token.txt")
    const token = readFileSync(tokPath, "utf8").trim()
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
const getJson = async (s: Studio, path: string) => {
  const r = await fetch(s.base + path, { headers: { "x-wb-token": s.token } })
  return { status: r.status, j: await r.json() as Record<string, any> }
}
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
const currentSessionText = async (s: Studio) => {
  const cur = await (await fetch(s.base + "/api/sessions")).json() as Record<string, any>
  const sd = await (await fetch(s.base + "/api/sessions/" + cur.current)).json() as Record<string, any>
  return JSON.stringify(sd)
}
const sessionsFileText = (s: Studio) => readFileSync(join(s.dir, "runtime", "sessions.json"), "utf8")

// ---------------------------------------------------------------- 1-3 + 6:选专家 / 全失败 / 部分成功 / 连续两轮

describe("专家会诊核心场景(4-1:选专家、全失败、部分成功、连续两轮进度)", () => {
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

  test("选专家:主脑 JSON 只召集指定专家;路由无效走关键词兜底;选空才说无需会诊;最多 5 位", async () => {
    // (a) 主脑输出 JSON 数组,只召集指定 2 位
    studio.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
    upstream.reset({ defaultPanel: "ok" })
    const r1 = await task(studio, "帮我补测试用例并检查安全", { consult: true, taskId: "pick-1" })
    expect(r1.status).toBe(200)
    expect(r1.j.ok, String(r1.j.error)).toBe(true)
    const p1 = r1.j.expertPanel
    expect(p1).toBeTruthy()
    expect(p1.status).toBe("ok")
    expect(p1.routed).toBe(true)
    expect(p1.selected).toBe(2)
    expect(p1.done).toBe(2)
    expect(p1.failed).toBe(0)
    const routerReq = upstream.requests.find((r) => r.kind === "router")
    expect(routerReq, "应发出主脑路由请求").toBeTruthy()
    expect(routerReq!.prompt).toContain("主脑调度器")
    expect(routerReq!.prompt).toContain("可选专家:")
    for (const name of Object.keys(NAME_TO_ID)) expect(routerReq!.prompt, "路由名单缺:" + name).toContain(name)
    expect(upstream.requests.filter((r) => r.kind === "panel").map((r) => r.id).sort()).toEqual(["neko-security", "neko-tdd"])
    const m1 = p1.members as any[]
    expect(m1.find((m) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
    expect(m1.find((m) => m.id === "neko-security")).toMatchObject({ status: "done" })
    expect(m1.filter((m) => m.status === "unselected").length).toBe(7)
    expect(m1.filter((m) => m.status === "unselected").every((m) => m.err === "本次未召集")).toBe(true)
    const prompt1 = studio.capturedPrompt()
    expect(prompt1).toContain("专家意见:neko-tdd")
    expect(prompt1).toContain("专家意见:neko-security")
    expect(prompt1).toContain("各专家已并行提交")

    // (b) 主脑路由输出不是 JSON → 关键词兜底(照常会诊,但 routed=false)
    studio.setRouter("我这次不输出 JSON")
    upstream.reset({ defaultPanel: "ok" })
    const r2 = await task(studio, "帮我补测试用例并加权限", { consult: true, taskId: "pick-2" })
    expect(r2.j.ok, String(r2.j.error)).toBe(true)
    const p2 = r2.j.expertPanel
    expect(p2.status).toBe("ok")
    expect(p2.routed).toBe(false)
    expect(p2.selected).toBe(2)
    expect(p2.done).toBe(2)
    expect(p2.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
    expect(p2.members.find((m: any) => m.id === "neko-security")).toMatchObject({ status: "done" })
    expect(upstream.requests.filter((r) => r.kind === "panel").map((r) => r.id).sort()).toEqual(["neko-security", "neko-tdd"])
    expect(p2.members.filter((m: any) => m.status === "unselected").every((m: any) => m.err === "本次未召集(关键词兜底)")).toBe(true)
    expect(studio.capturedPrompt()).not.toContain("主脑判断本轮无需召集专家会诊")

    // (c) 主脑选空 → no_experts,不调任何专家面板,只有这种情况提示「无需召集专家会诊」
    await newSession(studio)
    studio.setRouter("[]")
    upstream.reset({ defaultPanel: "ok" })
    const r3 = await task(studio, "今天天气不错", { consult: true, taskId: "pick-3" })
    expect(r3.j.ok, String(r3.j.error)).toBe(true)
    const p3 = r3.j.expertPanel
    expect(p3.status).toBe("no_experts")
    expect(p3.routed).toBe(false)
    expect(p3.reason).toContain("无需会诊")
    expect(p3.selected).toBe(0)
    expect(p3.done).toBe(0)
    expect(p3.failed).toBe(0)
    expect(p3.members.length).toBe(9)
    expect(p3.members.every((m: any) => m.status === "unselected" && m.err === "本次未召集")).toBe(true)
    expect(upstream.requests.filter((r) => r.kind === "panel").length, "没选专家就不该调专家面板").toBe(0)
    const prompt3 = studio.capturedPrompt()
    expect(prompt3).toContain("主脑判断本轮无需召集专家会诊")
    expect(prompt3).not.toContain("各专家已并行提交")

    // (d) 主脑选了全部 9 位 → 最多召集 5 位
    studio.setRouter(JSON.stringify(ALL_MEMBER_IDS))
    upstream.reset({ defaultPanel: "ok" })
    const r4 = await task(studio, "全面检查", { consult: true, taskId: "pick-4" })
    expect(r4.j.ok, String(r4.j.error)).toBe(true)
    expect(r4.j.expertPanel.selected).toBe(5)
    expect(r4.j.expertPanel.done).toBe(5)
    expect(upstream.requests.filter((r) => r.kind === "panel").length).toBe(5)
  }, 40000)

  test("全失败:被召集专家全部 401 → 直接失败不重试,status=all_failed,汇总失败原因,提示词说明全部失败且不说无需会诊", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
    upstream.reset({ defaultPanel: "401" })
    const r = await task(studio, "检查安全和测试", { consult: true, taskId: "all-failed-1" })
    expect(r.j.ok, "主任务不受会诊影响:" + String(r.j.error)).toBe(true)
    const p = r.j.expertPanel
    expect(p.status).toBe("all_failed")
    expect(p.routed).toBe(true)
    expect(p.selected).toBe(2)
    expect(p.done).toBe(0)
    expect(p.failed).toBe(2)
    expect(p.reason).toContain("401")
    const sel = p.members.filter((m: any) => m.status !== "unselected")
    expect(sel.map((m: any) => m.id).sort()).toEqual(["neko-security", "neko-tdd"])
    expect(sel.every((m: any) => m.status === "error" && String(m.err).includes("401")), JSON.stringify(sel)).toBe(true)
    expect(p.members.filter((m: any) => m.status === "unselected").every((m: any) => m.err === "本次未召集")).toBe(true)
    // 400/401/403/404 直接失败,不重试:2 位 × 1 次
    expect(upstream.requests.filter((x) => x.kind === "panel").length).toBe(2)
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("本轮专家会诊全部失败")
    expect(prompt).toContain("401")
    expect(prompt).not.toContain("无需召集专家会诊")
    expect(prompt).not.toContain("主脑判断")
    expect(prompt).not.toContain("各专家已并行提交")
    expect(prompt).not.toContain("专家意见:neko-tdd")
    const prog = await progress(studio, "all-failed-1")
    expect(prog.phase).toBe("done")
    expect(prog.status).toBe("all_failed")
    expect(prog.reason).toContain("401")
    expect(prog.selected).toBe(2)
    expect(prog.done).toBe(0)
    expect(prog.failed).toBe(2)
  }, 30000)

  test("400/403/404 直接失败不重试:每位成员只请求 1 次,status=all_failed", async () => {
    for (const [action, want] of [["400", "400"], ["403", "403"], ["model404", "404"], ["path404", "404"]] as const) {
      await newSession(studio)
      studio.setRouter(JSON.stringify(["neko-tdd"]))
      upstream.reset({ panels: { "neko-tdd": action } })
      const r = await task(studio, "帮我补测试用例", { consult: true, taskId: "direct-" + action })
      expect(r.j.ok, String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p.status, action).toBe("all_failed")
      expect(p.selected, action).toBe(1)
      expect(p.done, action).toBe(0)
      expect(p.failed, action).toBe(1)
      expect(String(p.reason), action).toContain(want)
      const panelReqs = upstream.requests.filter((x) => x.kind === "panel" && x.id === "neko-tdd")
      expect(panelReqs.length, action + " 不应重试").toBe(1)
    }
  }, 40000)

  test("专家上游错误原文带假密钥:提示词、响应、进度、会话文件都先脱敏再落盘", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "401secret" })
    const r = await task(studio, "帮我补测试用例", { consult: true, taskId: "mask-expert-1" })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    const p = r.j.expertPanel
    expect(p.status).toBe("all_failed")
    expect(p.selected).toBe(1)
    expect(p.done).toBe(0)
    expect(p.failed).toBe(1)
    expect(String(p.reason)).toContain("401")
    expect(String(p.reason)).toContain("<已隐去>")
    const member = p.members.find((m: any) => m.id === "neko-tdd")
    expect(member).toMatchObject({ status: "error" })
    expect(String(member.err)).toContain("401")
    expect(String(member.err)).toContain("<已隐去>")
    const SECRETS = ["sk-fake-err-A1B2C3", "fake-json-XY", "fake-yaml-Z9"]
    for (const sec of SECRETS) {
      expect(String(p.reason), "reason 泄露:" + sec).not.toContain(sec)
      expect(String(member.err), "member.err 泄露:" + sec).not.toContain(sec)
      expect(JSON.stringify(r.j), "/api/task 响应泄露:" + sec).not.toContain(sec)
    }
    // 401 直接失败:只请求 1 次
    expect(upstream.requests.filter((x) => x.kind === "panel").length).toBe(1)
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("本轮专家会诊全部失败")
    expect(prompt).toContain("401")
    expect(prompt).toContain("<已隐去>")
    for (const sec of SECRETS) expect(prompt, "主提示词泄露:" + sec).not.toContain(sec)
    const prog = JSON.stringify(await progress(studio, "mask-expert-1"))
    expect(prog).toContain("<已隐去>")
    for (const sec of SECRETS) expect(prog, "进度泄露:" + sec).not.toContain(sec)
    const sess = await currentSessionText(studio)
    expect(sess).toContain("<已隐去>")
    for (const sec of SECRETS) expect(sess, "会话接口泄露:" + sec).not.toContain(sec)
    const file = sessionsFileText(studio)
    expect(file).toContain("<已隐去>")
    for (const sec of SECRETS) expect(file, "sessions.json 泄露:" + sec).not.toContain(sec)
  }, 30000)

  test("上一轮失败只有 error 没有 content:错误原文先脱敏再写入响应/会话;下一轮会诊上文带上脱敏后的失败摘要", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { env: { WB_RETRY_MAX: "0" } })
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok" })
      const r1 = await task(s, "帮我做插件 FAIL_CLI_WITH_SECRET", { taskId: "mask-main-1" })
      expect(r1.j.ok, "假 CLI 故意失败").toBe(false)
      expect(String(r1.j.error || "")).toContain("provider failure")
      const SECRETS = ["fake-json-prev-secret", "fake-yaml-prev-secret"]
      expect(JSON.stringify(r1.j)).toContain("<已隐去>")
      for (const sec of SECRETS) {
        expect(String(r1.j.error || ""), "/api/task error 泄露:" + sec).not.toContain(sec)
        expect(String(r1.j.rawError || ""), "/api/task rawError 泄露:" + sec).not.toContain(sec)
        expect(JSON.stringify(r1.j), "/api/task 响应泄露:" + sec).not.toContain(sec)
      }
      const file1 = sessionsFileText(s)
      expect(file1).toContain("<已隐去>")
      for (const sec of SECRETS) expect(file1, "sessions.json 泄露:" + sec).not.toContain(sec)
      const sess1 = await currentSessionText(s)
      expect(sess1).toContain("<已隐去>")
      for (const sec of SECRETS) expect(sess1, "会话接口泄露:" + sec).not.toContain(sec)
      // 下一轮手动会诊:最近上文应带上上一轮失败的脱敏摘要
      up.reset({ defaultPanel: "ok" })
      const r2 = await task(s, "再检查一下", { consult: true, taskId: "mask-main-2" })
      expect(r2.j.ok, String(r2.j.error)).toBe(true)
      expect(r2.j.expertPanel.status).toBe("ok")
      const routerReq = up.requests.find((x) => x.kind === "router")
      const panelReq = up.requests.find((x) => x.kind === "panel" && x.id === "neko-tdd")
      expect(routerReq, "应发出主脑路由请求").toBeTruthy()
      expect(panelReq, "应发出专家面板请求").toBeTruthy()
      for (const req of [routerReq!, panelReq!]) {
        expect(req.prompt).toContain("上一轮失败")
        expect(req.prompt).toContain("provider failure")
        expect(req.prompt).toContain("<已隐去>")
        for (const sec of SECRETS) expect(req.prompt, req.kind + " 提示词泄露:" + sec).not.toContain(sec)
      }
    } finally {
      await s.stop()
      await up.close()
    }
  }, 40000)

  test("长 Python 报错输入:会诊提示词保留头尾异常并标明省略,先脱敏再截断不泄露尾部假密钥", async () => {
    await newSession(studio)
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok" })
    const pad = Array.from({ length: 80 }, (_, i) => {
      const mid = i === 40 ? "  # MIDDLE_PADDING_SENTINEL" : ""
      return `  File "C:\\fake\\pad_${i}.py", line ${i + 10}, in step_${i}\n    value_${i} = ${i}${mid}`
    }).join("\n")
    const longText = [
      "Traceback (most recent call last):",
      pad,
      '  File "C:\\fake\\tail.py", line 999, in <module>',
      '    cfg = {"api_key": "fake-json-tail-secret", "password": "fake-yaml-tail-secret"}  # sk-fake-tail-secret-123456',
      "ModuleNotFoundError: No module named 'fake_missing_module'",
    ].join("\n")
    expect(longText.length).toBeGreaterThan(2000)
    const r = await task(studio, longText, { consult: true, taskId: "long-traceback-1" })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    expect(r.j.expertPanel.status).toBe("ok")
    const routerReq = upstream.requests.find((x) => x.kind === "router")
    const panelReq = upstream.requests.find((x) => x.kind === "panel" && x.id === "neko-tdd")
    expect(routerReq, "应发出主脑路由请求").toBeTruthy()
    expect(panelReq, "应发出专家面板请求").toBeTruthy()
    const SECRETS = ["fake-json-tail-secret", "fake-yaml-tail-secret", "sk-fake-tail-secret-123456"]
    for (const req of [routerReq!, panelReq!]) {
      expect(req.prompt).toContain("Traceback (most recent call last):")
      expect(req.prompt).toContain("ModuleNotFoundError: No module named 'fake_missing_module'")
      expect(req.prompt).toContain("省略")
      expect(req.prompt).not.toContain("MIDDLE_PADDING_SENTINEL")
      expect(req.prompt).toContain("<已隐去>")
      for (const sec of SECRETS) expect(req.prompt, req.kind + " 提示词泄露:" + sec).not.toContain(sec)
    }
    const rm = routerReq!.prompt.match(/用户要做的事:([\s\S]*?)\n只输出一个 JSON 数组/)
    expect(rm, "路由提示词里应能找到本轮需求段").not.toBeNull()
    expect(rm![1].length).toBeLessThanOrEqual(CONSULT_INPUT_TEXT_MAX)
    const pm = panelReq!.prompt.match(/用户正在进行的工作\(原话\):([\s\S]*?)\n请只从你的专业角度/)
    expect(pm, "专家提示词里应能找到本轮需求段").not.toBeNull()
    expect(pm![1].length).toBeLessThanOrEqual(CONSULT_INPUT_TEXT_MAX)
  }, 30000)

  test("部分成功:1 位成功 + 1 位 429 → status=partial,记录参与/失败人数与原因,提示词带成功意见与失败说明", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
    upstream.reset({ panels: { "neko-tdd": "ok", "neko-security": "429" } })
    const r = await task(studio, "检查安全和测试", { consult: true, taskId: "partial-1" })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    const p = r.j.expertPanel
    expect(p.status).toBe("partial")
    expect(p.routed).toBe(true)
    expect(p.selected).toBe(2)
    expect(p.done).toBe(1)
    expect(p.failed).toBe(1)
    expect(p.reason).toBe("上游限流")
    expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
    expect(p.members.find((m: any) => m.id === "neko-security")).toMatchObject({ status: "error", err: "上游限流" })
    expect(p.members.filter((m: any) => m.status === "unselected").every((m: any) => m.err === "本次未召集")).toBe(true)
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("部分完成:已收到 1 位专家意见,1 位未完成:上游限流")
    expect(prompt).toContain("专家意见:neko-tdd")
    expect(prompt).not.toContain("专家意见:neko-security")
    expect(prompt).not.toContain("无需召集专家会诊")
    expect(prompt).not.toContain("各专家已并行提交")
    const prog = await progress(studio, "partial-1")
    expect(prog.phase).toBe("done")
    expect(prog.status).toBe("partial")
    expect(prog.reason).toBe("上游限流")
    expect(prog.selected).toBe(2)
    expect(prog.done).toBe(1)
    expect(prog.failed).toBe(1)
  }, 30000)

  test("专家输出被截断(finish_reason=length)不算成功:提高 max_tokens 重试一次仍截断 → all_failed,半句意见不注入提示词", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ panels: { "neko-tdd": "length" }, panelReplies: { "neko-tdd": "结论：半句就断在这里，风险：" } })
    const r = await task(studio, "帮我补测试用例", { consult: true, taskId: "trunc-1" })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    const p = r.j.expertPanel
    expect(p.status).toBe("all_failed")
    expect(p.routed).toBe(true)
    expect(p.selected).toBe(1)
    expect(p.done).toBe(0)
    expect(p.failed).toBe(1)
    expect(p.reason).toContain("专家输出被截断")
    expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "error", err: "专家输出被截断" })
    // 截断不算成功:首次 + 提高预算重试一次;默认预算必须给推理 token 留余量,不能还是 700
    const panelReqs = upstream.requests.filter((x) => x.kind === "panel" && x.id === "neko-tdd")
    expect(panelReqs.length).toBe(2)
    expect(panelReqs[0].maxTokens).toBeGreaterThanOrEqual(2048)
    expect(panelReqs[1].maxTokens).toBeGreaterThan(panelReqs[0].maxTokens)
    const routerReq = upstream.requests.find((x) => x.kind === "router")
    expect(routerReq?.maxTokens, "主脑路由也不能卡在 700").toBeGreaterThanOrEqual(2048)
    const prompt = studio.capturedPrompt()
    expect(prompt).not.toContain("结论：半句就断在这里")
    expect(prompt).not.toContain("各专家已并行提交")
    expect(prompt).toContain("本轮专家会诊全部失败")
    expect(prompt).toContain("专家输出被截断")
    const prog = await progress(studio, "trunc-1")
    expect(prog.phase).toBe("done")
    expect(prog.status).toBe("all_failed")
    expect(prog.reason).toContain("专家输出被截断")
    expect(prog.done).toBe(0)
    expect(prog.failed).toBe(1)
  }, 30000)

  test("首次 finish_reason=length 截断:提高 max_tokens 重试成功并采用完整四段意见", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    const full = "结论：测试应覆盖配置读取与 HTTP 失败分支。\n依据：按需求描述的入口与边界推断。\n风险：真实外网与固定睡眠会让测试不稳定。\n建议：用假上游与注入时钟替代。"
    upstream.reset({ panels: { "neko-tdd": "lengthOnce" }, panelReplies: { "neko-tdd": full } })
    const r = await task(studio, "帮我补测试用例", { consult: true, taskId: "trunc-retry-1" })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    const p = r.j.expertPanel
    expect(p.status).toBe("ok")
    expect(p.selected).toBe(1)
    expect(p.done).toBe(1)
    expect(p.failed).toBe(0)
    expect(p.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
    const panelReqs = upstream.requests.filter((x) => x.kind === "panel" && x.id === "neko-tdd")
    expect(panelReqs.length).toBe(2)
    expect(panelReqs[0].maxTokens).toBeGreaterThanOrEqual(2048)
    expect(panelReqs[1].maxTokens).toBeGreaterThan(panelReqs[0].maxTokens)
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("各专家已并行提交")
    expect(prompt).toContain("结论：测试应覆盖配置读取与 HTTP 失败分支。")
    expect(prompt).toContain("建议：用假上游与注入时钟替代。")
  }, 30000)

  test("内容过短(如仅 2 字「用户」)不算成功:不判 done、不注入主理人提示词", async () => {
    studio.setRouter(JSON.stringify(["neko-security"]))
    upstream.reset({ defaultPanel: "ok", panelReply: "用户", panelFinishReason: "stop" })
    const r = await task(studio, "从安全角度审查", { consult: true, taskId: "short-1" })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    const p = r.j.expertPanel
    expect(p.status).toBe("all_failed")
    expect(p.done).toBe(0)
    expect(p.failed).toBe(1)
    expect(p.reason).toBe("专家输出过短")
    expect(p.members.find((m: any) => m.id === "neko-security")).toMatchObject({ status: "error", err: "专家输出过短" })
    const panelReqs = upstream.requests.filter((x) => x.kind === "panel")
    expect(panelReqs.length, "过短按普通失败短重试一次").toBe(2)
    const prompt = studio.capturedPrompt()
    expect(prompt).not.toContain("【云安 · 安全工程师】")
    expect(prompt).not.toContain("各专家已并行提交")
    expect(prompt).toContain("本轮专家会诊全部失败(专家输出过短)")
  }, 30000)

  test("404 区分模型不存在与接口路径不对:原因提示模型名不对并完整保留模型名", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ panels: { "neko-tdd": "model404" } })
    const r = await task(studio, "帮我补测试用例", { consult: true, taskId: "model404-1" })
    expect(r.j.ok, String(r.j.error)).toBe(true)
    const p = r.j.expertPanel
    expect(p.status).toBe("all_failed")
    expect(p.done).toBe(0)
    expect(p.failed).toBe(1)
    expect(p.reason).toContain("模型不存在")
    expect(p.reason).toContain("nonexistent-model-live-test")
    expect(p.reason).not.toContain("Base URL")
    const member = p.members.find((m: any) => m.id === "neko-tdd")
    expect(member).toMatchObject({ status: "error" })
    expect(member.err).toContain("模型名不对")
    expect(member.err).toContain("nonexistent-model-live-test")
    expect(member.err).not.toContain("Base URL")
    expect(upstream.requests.filter((x) => x.kind === "panel" && x.id === "neko-tdd").length, "404 直接失败不重试").toBe(1)

    // 同样 404 上游只说 Not Found 时仍按「接口路径不对」提示
    await newSession(studio)
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ panels: { "neko-tdd": "path404" } })
    const r2 = await task(studio, "帮我补测试用例", { consult: true, taskId: "path404-1" })
    expect(r2.j.ok, String(r2.j.error)).toBe(true)
    const p2 = r2.j.expertPanel
    expect(p2.status).toBe("all_failed")
    expect(p2.reason).toContain("接口不存在")
    expect(p2.reason).toContain("Base URL")
    expect(upstream.requests.filter((x) => x.kind === "panel" && x.id === "neko-tdd").length, "404 直接失败不重试").toBe(1)
  }, 30000)

  test("连续两轮进度不串:第一轮 neko-tdd、第二轮 neko-security 各自进度/提示词/会话记录独立,旧 taskId 只回空进度", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok", panelReplies: { "neko-tdd": "第一轮意见:测试已覆盖" } })
    const r1 = await task(studio, "第一轮:帮我补测试用例", { taskId: "round-1" })
    expect(r1.j.ok, String(r1.j.error)).toBe(true)
    expect(r1.j.expertPanel.status).toBe("ok")
    const p1 = await progress(studio, "round-1")
    expect(p1.taskId).toBe("round-1")
    expect(p1.phase).toBe("done")
    expect(p1.status).toBe("ok")
    expect(p1.selected).toBe(1)
    expect(p1.done).toBe(1)
    expect(p1.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })
    expect(p1.members.find((m: any) => m.id === "neko-security")).toMatchObject({ status: "unselected" })
    expect(studio.capturedPrompt()).toContain("第一轮意见:测试已覆盖")

    // 第二轮(同一会话,非首轮,手动 consult):换 neko-security
    studio.setRouter(JSON.stringify(["neko-security"]))
    upstream.reset({ defaultPanel: "ok", panelReplies: { "neko-security": "第二轮意见:权限已核查" } })
    const r2 = await task(studio, "第二轮:检查一下权限安全", { consult: true, taskId: "round-2" })
    expect(r2.j.ok, String(r2.j.error)).toBe(true)
    expect(r2.j.expertPanel.status).toBe("ok")
    expect(r2.j.expertPanel.selected).toBe(1)
    expect(r2.j.expertPanel.done).toBe(1)
    const p2 = await progress(studio, "round-2")
    expect(p2.taskId).toBe("round-2")
    expect(p2.phase).toBe("done")
    expect(p2.status).toBe("ok")
    expect(p2.selected).toBe(1)
    expect(p2.done).toBe(1)
    expect(p2.failed).toBe(0)
    const p2Members = p2.members as any[]
    expect(p2Members.find((m: any) => m.id === "neko-security")).toMatchObject({ status: "done" })
    expect(p2Members.find((m: any) => m.id === "neko-tdd"), "第一轮完成的专家不能带进第二轮进度").toMatchObject({ status: "unselected", err: "本次未召集" })
    expect(p2Members.filter((m: any) => m.status === "done").map((m: any) => m.id)).toEqual(["neko-security"])
    // 用第一轮 taskId 查:只回空进度,不泄露第二轮或第一轮成员
    const stale = await progress(studio, "round-1")
    expect(stale.taskId).toBe("round-2")
    expect(stale.stale).toBe(true)
    expect(stale.phase).toBe("idle")
    expect(stale.status).toBe("idle")
    expect((stale.members || []).length).toBe(0)
    expect(JSON.stringify(stale)).not.toContain("neko-security")
    expect(JSON.stringify(stale)).not.toContain("neko-tdd")

    // 第二轮提示词只带本轮意见,不带第一轮意见
    const prompt2 = studio.capturedPrompt()
    expect(prompt2).toContain("第二轮意见:权限已核查")
    expect(prompt2).not.toContain("第一轮意见:测试已覆盖")
    expect(prompt2).toContain("各专家已并行提交")

    // 会话里两轮的 expertPanel 各自保留,没互相覆盖
    const cur = await (await fetch(studio.base + "/api/sessions")).json() as Record<string, any>
    const sd = await (await fetch(studio.base + "/api/sessions/" + cur.current)).json() as Record<string, any>
    const panels = (sd.session.messages as any[]).filter((m) => m.role === "assistant" && m.expertPanel).map((m) => m.expertPanel)
    expect(panels.length).toBe(2)
    expect(panels[0].members.find((m: any) => m.id === "neko-tdd").status).toBe("done")
    expect(panels[0].members.find((m: any) => m.id === "neko-security").status).toBe("unselected")
    expect(panels[1].members.find((m: any) => m.id === "neko-security").status).toBe("done")
    expect(panels[1].members.find((m: any) => m.id === "neko-tdd").status).toBe("unselected")
  }, 40000)
})

// ---------------------------------------------------------------- 4 + 5:总超时与用户停止

describe("专家会诊总超时与用户停止(4-1)", () => {
  test("总超时:到总截止取消在途专家,已成功意见继续主任务(partial/已到总时限);全部挂住 → deadline", async () => {
    const up = await startFakeUpstream()
    // 阶段1:新增最小请求预算门槛(剩余预算不足 1 秒不再发请求),总截止 800ms 时主脑路由/成员都会被判预算不足而不派发;
    // 这里把总截止提高到 2600ms(仍远小于 20s 单次超时与下方 5000ms 断言上界),断言全部保持不变。
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_DEADLINE_MS: "2600", WB_EXPERT_PANEL_TIMEOUT_SEC: "20", WB_EXPERT_PANEL_STAGGER_MS: "20" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd", "neko-security"]))
      up.reset({ panels: { "neko-tdd": "ok", "neko-security": "hang" } })
      const t0 = Date.now()
      const r = await task(s, "检查安全和测试", { taskId: "deadline-partial" })
      const elapsed = Date.now() - t0
      expect(r.j.ok, "主任务不受会诊影响:" + String(r.j.error)).toBe(true)
      expect(elapsed, "总截止到点应取消在途调用,不能被 20s 单次超时拖住").toBeLessThan(5000)
      const p = r.j.expertPanel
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
      expect(prompt).not.toContain("时间预算用尽")
      expect(prompt).not.toContain("各专家已并行提交")
      expect(up.requests.filter((x) => x.kind === "panel" && x.stream).length, "总截止到点取消在途调用后不再流式兜底").toBe(0)
      const prog = await progress(s, "deadline-partial")
      expect(prog.phase).toBe("done")
      expect(prog.status).toBe("partial")
      expect(prog.reason).toBe("已到总时限")
      expect(prog.done).toBe(1)
      expect(prog.failed).toBe(1)

      // 全部挂住 → deadline(不是 all_failed,文案也不是时间预算用尽)
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ panels: { "neko-tdd": "hang" } })
      const t1 = Date.now()
      const r2 = await task(s, "检查一下测试", { consult: true, taskId: "deadline-all" })
      expect(r2.j.ok, String(r2.j.error)).toBe(true)
      expect(Date.now() - t1).toBeLessThan(5000)
      const p2 = r2.j.expertPanel
      expect(p2.status).toBe("deadline")
      expect(p2.reason).toBe("已到总时限")
      expect(p2.selected).toBe(1)
      expect(p2.done).toBe(0)
      expect(p2.failed).toBe(1)
      expect(p2.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "skipped", err: "已到总时限,已跳过" })
      const prompt2 = s.capturedPrompt()
      expect(prompt2).toContain("本轮专家会诊到达总时限未能完成")
      expect(prompt2).not.toContain("无需召集专家会诊")
      expect(prompt2).not.toContain("时间预算用尽")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 45000)

  test("用户停止:点 /api/stop 立即中断会诊 → stopped,成员写「用户已停止」而不是总时限/时间预算用尽", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "20" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd", "neko-security", "neko-plugin-dev"]))
      up.reset({ defaultPanel: "hang" })
      const taskP = post(s, "/api/task", { text: "做一个喝水提醒插件", mode: "build", taskId: "stop-1" }).then(async (r) => await r.json() as Record<string, any>)
      // 等进度显示有成员真的在跑
      const t0 = Date.now()
      let prog: Record<string, any> = {}
      for (;;) {
        prog = await progress(s, "stop-1")
        if (prog.taskId === "stop-1" && prog.phase === "running" && (prog.members || []).some((m: any) => m.status === "running")) break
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
      expect(p.members.some((m: any) => /时间预算用尽|总时限/.test(String(m.err || ""))), "停止不能写成时间预算用尽/总时限").toBe(false)
      expect(p.members.filter((m: any) => m.status === "unselected").every((m: any) => m.err === "本次未召集")).toBe(true)
      const progEnd = await progress(s, "stop-1")
      expect(progEnd.phase).toBe("done")
      expect(progEnd.status).toBe("stopped")
      expect(progEnd.reason).toBe("用户已停止")
      expect(progEnd.members.filter((m: any) => m.status !== "unselected").every((m: any) => m.err === "用户已停止")).toBe(true)
    } finally {
      await s.stop()
      await up.close()
    }
  }, 45000)
})

// ---------------------------------------------------------------- 6:连续两轮进行中隔离

describe("连续两轮进行中进度不串(4-1)", () => {
  test("第二轮运行期间进度属于第二轮(不含第一轮已完成专家),旧 taskId 只回空进度", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "20", WB_EXPERT_PANEL_DEADLINE_MS: "30000", WB_EXPERT_PANEL_STAGGER_MS: "20" } })
    try {
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok" })
      const r1 = await task(s, "第一轮:帮我补测试用例", { taskId: "flight-1" })
      expect(r1.j.ok, String(r1.j.error)).toBe(true)
      expect(r1.j.expertPanel.status).toBe("ok")
      const p1 = await progress(s, "flight-1")
      expect(p1.taskId).toBe("flight-1")
      expect(p1.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "done" })

      // 第二轮:换 neko-security 并挂住,观察运行中的进度
      s.setRouter(JSON.stringify(["neko-security"]))
      up.reset({ panels: { "neko-security": "hang" } })
      const taskP = post(s, "/api/task", { text: "第二轮:检查权限安全", mode: "build", consult: true, taskId: "flight-2" }).then(async (r) => await r.json() as Record<string, any>)
      const t0 = Date.now()
      let p2: Record<string, any> = {}
      for (;;) {
        p2 = await progress(s, "flight-2")
        const ms = (p2.members || []) as any[]
        if (p2.taskId === "flight-2" && p2.phase === "running" && ms.some((m: any) => m.id === "neko-security" && m.status === "running")) break
        if (Date.now() - t0 > 10000) throw new Error("10 秒内没等到第二轮 neko-security 进入 running:" + JSON.stringify(p2).slice(0, 400))
        await sleep(20)
      }
      expect(p2.taskId).toBe("flight-2")
      expect(p2.phase).toBe("running")
      const ms2 = p2.members as any[]
      expect(ms2.find((m: any) => m.id === "neko-security")).toMatchObject({ status: "running" })
      expect(ms2.find((m: any) => m.id === "neko-tdd"), "第一轮已完成专家不能带进第二轮进行中进度").toMatchObject({ status: "unselected", err: "本次未召集" })
      expect(ms2.some((m: any) => m.status === "done"), "第二轮还没完成,进度里不该有 done").toBe(false)
      // 同期用第一轮 taskId 查:只回空进度(stale),不泄露任何成员
      const old = await progress(s, "flight-1")
      expect(old.taskId).toBe("flight-2")
      expect(old.stale).toBe(true)
      expect(old.phase).toBe("idle")
      expect(old.status).toBe("idle")
      expect((old.members || []).length).toBe(0)
      expect(JSON.stringify(old)).not.toContain("neko-tdd")
      expect(JSON.stringify(old)).not.toContain("neko-security")
      // 停止收尾
      await post(s, "/api/stop", {})
      const j2 = await Promise.race([taskP, sleep(12000).then(() => null)])
      expect(j2, "停止后第二轮任务应答应及时回来").not.toBeNull()
      expect(j2!.stopped).toBe(true)
      expect(j2!.expertPanel.status).toBe("stopped")
      expect(j2!.expertPanel.members.find((m: any) => m.id === "neko-tdd")).toMatchObject({ status: "unselected", err: "本次未召集" })
      expect(j2!.expertPanel.members.find((m: any) => m.id === "neko-security")).toMatchObject({ status: "skipped", err: "用户已停止" })
    } finally {
      await s.stop()
      await up.close()
    }
  }, 45000)
})

// ---------------------------------------------------------------- 7:缺专家文件时有提示

describe("缺专家文件时有提示(4-1)", () => {
  test("experts/ 目录整个缺失:快照明确为空、开启被拒并提示;任务照常完成并提示没有可用的专家成员", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { experts: "none" })
    try {
      const snap = await getJson(s, "/api/experts")
      expect(snap.status).toBe(200)
      expect(snap.j.ok).toBe(true)
      expect(snap.j.enabled).toBe(true)
      expect(snap.j.packs).toEqual([])
      expect(snap.j.active).toBeNull()
      // 开启专家会诊被拒:明确提示没有可用专家包 / experts/ 为空
      const enable = await post(s, "/api/experts", { enabled: true })
      expect(enable.status).toBe(400)
      const ej = await enable.json() as Record<string, any>
      expect(ej.ok).toBe(false)
      expect(String(ej.error || "")).toContain("没有可用的专家包")
      expect(String(ej.error || "")).toContain("experts/")
      // 任务照常完成,会诊结局提示没有可用的专家成员
      await newSession(s)
      up.reset({ defaultPanel: "ok" })
      const r = await task(s, "帮我补测试用例", { taskId: "no-dir-1" })
      expect(r.j.ok, "缺专家文件不影响主任务:" + String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p).toBeTruthy()
      expect(p.status).toBe("no_experts")
      expect(p.reason).toBe("没有可用的专家成员")
      expect(p.members).toEqual([])
      expect(p.selected).toBe(0)
      expect(p.done).toBe(0)
      expect(p.failed).toBe(0)
      expect(up.requests.length, "没有专家包就不该发任何会诊请求").toBe(0)
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("帮我补测试用例")
      expect(prompt).not.toContain("主脑判断本轮无需召集专家会诊")
      expect(prompt).not.toContain("专家意见:")
      // 无可用专家包但本轮触发了会诊(首轮自动):也要注入工坊专用规则
      expect(prompt).toContain("工坊专用规则")
      expect(prompt).toContain("意见仅供参考")
      expect(prompt).toContain("工坊规则优先")
      expect(prompt).toContain("不套用 forge 门禁")
      const prog = await progress(s, "no-dir-1")
      expect(prog.phase).toBe("done")
      expect(prog.status).toBe("no_experts")
      expect(prog.reason).toBe("没有可用的专家成员")
      expect(prog.members).toEqual([])
      // 会话记录保留结局(界面据此显示「专家会诊:没有可用的专家成员」)
      const cur = await (await fetch(s.base + "/api/sessions")).json() as Record<string, any>
      const sd = await (await fetch(s.base + "/api/sessions/" + cur.current)).json() as Record<string, any>
      const am = (sd.session.messages as any[]).filter((m) => m.role === "assistant" && m.expertPanel)
      expect(am.length).toBe(1)
      expect(am[0].expertPanel.status).toBe("no_experts")
      expect(am[0].expertPanel.reason).toBe("没有可用的专家成员")
      // 非首轮手动 consult:true 同样触发会诊但无可用专家包:仍注入工坊专用规则
      const r2 = await task(s, "再补一个用例", { consult: true, taskId: "no-dir-2" })
      expect(r2.j.ok, String(r2.j.error)).toBe(true)
      expect(r2.j.expertPanel.status).toBe("no_experts")
      expect(up.requests.length, "没有专家包就不该发任何会诊请求").toBe(0)
      const prompt2 = s.capturedPrompt()
      expect(prompt2).toContain("工坊专用规则")
      expect(prompt2).toContain("意见仅供参考")
      expect(prompt2).toContain("工坊规则优先")
      expect(prompt2).toContain("不套用 forge 门禁")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("缺专家成员文档:快照 problems 指明缺哪个文件,开启被拒;任务照常完成并提示没有可用的专家成员", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { experts: "missing-member" })
    try {
      const snap = await getJson(s, "/api/experts")
      expect(snap.status).toBe(200)
      expect(snap.j.ok).toBe(true)
      expect((snap.j.packs || []).length).toBe(1)
      const pack = snap.j.packs[0]
      expect(pack.id).toBe("neko-plugin-ops")
      expect(Array.isArray(pack.problems)).toBe(true)
      expect(pack.problems.some((x: string) => x.includes("agents 指向的文件不存在") && x.includes("neko-tdd.md")), JSON.stringify(pack.problems)).toBe(true)
      expect(pack.problems.some((x: string) => x.includes("neko-tdd")), JSON.stringify(pack.problems)).toBe(true)
      expect(snap.j.active, "清单校验没过,不能把有问题的包当可用").toBeNull()
      const enable = await post(s, "/api/experts", { enabled: true })
      expect(enable.status).toBe(400)
      const ej = await enable.json() as Record<string, any>
      expect(String(ej.error || "")).toContain("没有可用的专家包")

      await newSession(s)
      up.reset({ defaultPanel: "ok" })
      const r = await task(s, "帮我补测试用例", { taskId: "no-member-1" })
      expect(r.j.ok, "缺专家文档不影响主任务:" + String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p).toBeTruthy()
      expect(p.status).toBe("no_experts")
      expect(p.reason).toBe("没有可用的专家成员")
      expect(p.members).toEqual([])
      expect(up.requests.length, "专家包不可用就不该发任何会诊请求").toBe(0)
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("帮我补测试用例")
      expect(prompt).not.toContain("主脑判断本轮无需召集专家会诊")
      expect(prompt).toContain("工坊专用规则")
      expect(prompt).toContain("意见仅供参考")
      expect(prompt).toContain("工坊规则优先")
      expect(prompt).toContain("不套用 forge 门禁")
      const prog = await progress(s, "no-member-1")
      expect(prog.phase).toBe("done")
      expect(prog.status).toBe("no_experts")
      expect(prog.reason).toBe("没有可用的专家成员")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)

  test("缺专家清单 plugin.json:快照 problems 提示缺少 plugin.json,任务照常完成并提示没有可用的专家成员", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { experts: "missing-manifest" })
    try {
      const snap = await getJson(s, "/api/experts")
      expect(snap.status).toBe(200)
      expect(snap.j.ok).toBe(true)
      expect((snap.j.packs || []).length).toBe(1)
      const pack = snap.j.packs[0]
      expect(pack.id).toBe("neko-plugin-ops")
      expect(pack.members).toEqual([])
      expect(pack.problems).toContain("缺少 .codebuddy-plugin/plugin.json")
      expect(snap.j.active).toBeNull()
      await newSession(s)
      up.reset({ defaultPanel: "ok" })
      const r = await task(s, "帮我补测试用例", { taskId: "no-manifest-1" })
      expect(r.j.ok, "缺清单不影响主任务:" + String(r.j.error)).toBe(true)
      const p = r.j.expertPanel
      expect(p).toBeTruthy()
      expect(p.status).toBe("no_experts")
      expect(p.reason).toBe("没有可用的专家成员")
      expect(p.members).toEqual([])
      expect(up.requests.length).toBe(0)
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("工坊专用规则")
      expect(prompt).toContain("意见仅供参考")
      expect(prompt).toContain("工坊规则优先")
      expect(prompt).toContain("不套用 forge 门禁")
      const prog = await progress(s, "no-manifest-1")
      expect(prog.phase).toBe("done")
      expect(prog.status).toBe("no_experts")
      expect(prog.reason).toBe("没有可用的专家成员")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 30000)
})

// ---------------------------------------------------------------- 8:关闭专家团时原有流程行为不变(回归)

describe("关闭专家团时原有流程行为不变(4-1 回归)", () => {
  test("expertMode=false:不触发会诊、不注入专家块、不发会诊请求,任务/会话/进度按原流程走", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up, { settings: { expertMode: false } })
    try {
      const snap = await getJson(s, "/api/experts")
      expect(snap.status).toBe(200)
      expect(snap.j.enabled).toBe(false)
      expect(snap.j.active).toBeNull()
      await newSession(s)
      s.setRouter(JSON.stringify(["neko-tdd"]))
      up.reset({ defaultPanel: "ok" })
      const beforeProg = await progress(s)
      // 即使手动传 consult:true,关闭专家团也不做会诊
      const r = await task(s, "帮我补测试用例", { consult: true, taskId: "off-1" })
      expect(r.status).toBe(200)
      expect(r.j.ok, String(r.j.error)).toBe(true)
      expect(r.j.expertPanel, "关闭专家团不返回 expertPanel").toBeUndefined()
      expect(Object.prototype.hasOwnProperty.call(r.j, "expertPanel")).toBe(false)
      expect(up.requests.length, "关闭专家团不该发任何会诊请求").toBe(0)
      // 原流程:提示词就是普通任务书(含需求原文),不含任何专家会诊块/工坊专用注入文本
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("帮我补测试用例")
      for (const forbidden of ["专家会诊", "专家意见", "工坊专用规则", "意见仅供参考", "工坊规则优先", "不套用 forge 门禁", "主脑判断本轮无需召集专家会诊"]) {
        expect(prompt, "关闭专家团时提示词不应含:" + forbidden).not.toContain(forbidden)
      }
      // 会话按原流程写入 user + assistant(无 expertPanel),首轮标记照常置位
      const cur = await (await fetch(s.base + "/api/sessions")).json() as Record<string, any>
      expect(cur.current).toBeTruthy()
      const sd = await (await fetch(s.base + "/api/sessions/" + cur.current)).json() as Record<string, any>
      const msgs = sd.session.messages as any[]
      expect(msgs.filter((m) => m.role === "user").length).toBe(1)
      expect(msgs.filter((m) => m.role === "assistant").length).toBeGreaterThanOrEqual(1)
      expect(msgs.filter((m) => m.role === "assistant").every((m) => m.expertPanel === undefined)).toBe(true)
      expect(sd.session.expertRoundDone).toBe(true)
      // 原有流程的进度对象不被重置、不挂 taskId
      const afterProg = await progress(s)
      expect(afterProg).toMatchObject(beforeProg)
      expect(afterProg.taskId).toBe("")
      expect(afterProg.phase).toBe("idle")
      expect(afterProg.status).toBe("idle")
      expect((afterProg.members || []).length).toBe(0)
      // 第二轮(不传 consult / 传 consult)同样不触发
      up.reset({ defaultPanel: "ok" })
      const r2 = await task(s, "再补一个用例")
      expect(r2.j.ok, String(r2.j.error)).toBe(true)
      expect(r2.j.expertPanel).toBeUndefined()
      expect(up.requests.length).toBe(0)
      expect(s.capturedPrompt()).toContain("再补一个用例")
      expect(s.capturedPrompt()).not.toContain("专家会诊")
      expect((await progress(s)).taskId).toBe("")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 40000)
})
