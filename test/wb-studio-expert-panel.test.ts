import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer } from "node:http"
import { createServer as createTcpServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// 专家团会诊结局状态(1-3)端到端:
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

type PanelAction = "ok" | "429" | "401" | "hang"
type Scenario = {
  /** 默认专家面板应答;按专家 id 覆盖用 panels */
  defaultPanel?: PanelAction
  panels?: Record<string, PanelAction>
}
type Req = { kind: "panel"; id: string; prompt: string }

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
const chatJson = (content: string) => ({ choices: [{ message: { role: "assistant", content } }] })

/** 本地假上游(OpenAI 兼容):专家绑定到这套 API(providerChat 直连),按当前 scenario 应答专家面板请求 */
async function startFakeUpstream() {
  let scenario: Scenario = {}
  const requests: Req[] = []
  const srv = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("error", () => {})
    res.on("error", () => {})
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    req.on("end", () => { void handle(Buffer.concat(chunks).toString("utf8"), res) })
  })
  const send = (res: any, status: number, obj: unknown) => {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
    res.end(JSON.stringify(obj))
  }
  async function handle(raw: string, res: any) {
    let body: any = {}
    try { body = JSON.parse(raw) } catch {}
    const prompt = String(body?.messages?.[0]?.content || "")
    const sc = scenario
    const nameHit = prompt.match(/你是「([^」]+)」/)
    const name = nameHit ? nameHit[1] : ""
    const id = NAME_TO_ID[name] || name
    requests.push({ kind: "panel", id, prompt })
    const action: PanelAction = (sc.panels && sc.panels[id]) || sc.defaultPanel || "ok"
    if (action === "hang") {
      // 挂住不回,直到客户端超时/停止断开;15s 兜底避免处理函数泄漏
      if (res.destroyed || res.writableEnded) return
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(t); resolve() }
        const t = setTimeout(done, 15000)
        res.on("close", done)
      })
      return
    }
    if (action === "429") { send(res, 429, { error: { message: "rate limit exceeded" } }); return }
    if (action === "401") { send(res, 401, { error: { message: "invalid api key" } }); return }
    send(res, 200, chatJson("专家意见:" + id))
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
    reset(sc: Scenario = {}) { scenario = sc; requests.length = 0 },
    setScenario(sc: Scenario) { scenario = sc },
    close: () => new Promise<void>((resolve) => { try { srv.close(() => resolve()) } catch { resolve() } }),
  }
}

type Studio = { base: string; dir: string; token: string; capturedPrompt: () => string; setRouter: (reply: string, delayMs?: number) => void; stop: () => Promise<void> }

async function startStudio(upstreamPort: number, opts: { env?: Record<string, string> } = {}): Promise<Studio> {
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
    copyFileSync(join(ROOT, "wb-agent-lib.mjs"), join(dir, "wb-agent-lib.mjs"))
    cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true })
    cpSync(join(ROOT, "experts"), join(dir, "experts"), { recursive: true })
    mkdirSync(join(dir, "workspace"), { recursive: true })
    mkdirSync(join(dir, "runtime"), { recursive: true })
    const capturePath = join(dir, "captured-prompt.txt")
    const routerCfgPath = join(dir, "router-config.json")
    // 主脑路由走默认底座(CLI),所以让假 CLI 按 router-config.json 应答路由请求
    writeFileSync(routerCfgPath, JSON.stringify({ reply: "[]", delayMs: 0 }), "utf8")
    // 假 CLI 底座:收到主脑路由请求时回 router-config.json 里的选项;普通任务:读 stdin 落盘、回一句汇总,退出码 0
    writeFileSync(join(dir, "fake-cli.mjs"), [
      'import { readFileSync, writeFileSync } from "node:fs"',
      "const out = process.argv[2]",
      "const cfgPath = process.argv[3]",
      'let s = ""',
      'process.stdin.setEncoding("utf8")',
      'process.stdin.on("data", (c) => { s += c })',
      'process.stdin.on("end", () => {',
      '  if (s.includes("主脑调度器")) {',
      '    let cfg = { reply: "[]", delayMs: 0 }',
      "    try { cfg = { ...cfg, ...JSON.parse(readFileSync(cfgPath, \"utf8\")) } } catch {}",
      "    const go = () => process.stdout.write(String(cfg.reply ?? \"[]\"))",
      "    if (Number(cfg.delayMs) > 0) setTimeout(go, Number(cfg.delayMs)); else go()",
      "    return",
      "  }",
      "  try { writeFileSync(out, s, \"utf8\") } catch {}",
      '  process.stdout.write("主理人已完成汇总")',
      "})",
    ].join("\n"), "utf8")
    writeFileSync(join(dir, "runtime", "apis.json"), JSON.stringify({
      enabledId: "api_a",
      items: [{
        id: "api_a", name: "假上游", baseURL: `http://127.0.0.1:${upstreamPort}/v1`, apiKey: "sk-fake1234",
        modelID: "fake-model", models: ["fake-model"], protocol: "openai",
      }],
    }, null, 2) + "\n", "utf8")
    writeFileSync(join(dir, "runtime", "settings.json"), JSON.stringify({
      expertMode: true,
      expertModelMap: Object.fromEntries(ALL_MEMBER_IDS.map((id) => [id, { apiId: "api_a", model: "fake-model" }])),
      timeoutSec: 120,
    }, null, 2) + "\n", "utf8")
    const port = await freePort()
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port,
      engineMode: "cli",
      engineCmd: [process.execPath, join(dir, "fake-cli.mjs"), capturePath, routerCfgPath, "{stdin}"],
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
      setRouter: (reply: string, delayMs = 0) => { writeFileSync(routerCfgPath, JSON.stringify({ reply, delayMs }), "utf8") },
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
const task = async (s: Studio, text: string) => {
  const r = await post(s, "/api/task", { text, mode: "build" })
  return { status: r.status, j: await r.json() as Record<string, any> }
}
const progress = async (s: Studio) => (await (await fetch(s.base + "/api/expert-progress")).json()) as Record<string, any>

describe("专家团会诊结局状态(1-3)", () => {
  let upstream: Awaited<ReturnType<typeof startFakeUpstream>>
  let studio: Studio

  beforeAll(async () => {
    upstream = await startFakeUpstream()
    studio = await startStudio(upstream.port)
  })
  afterAll(async () => {
    if (studio) await studio.stop()
    if (upstream) await upstream.close()
  })
  beforeEach(() => { upstream.reset({}) })

  test("没选专家(router 选空):status=no_experts、routed=false,只有这种才在提示词里说无需召集会诊", async () => {
    studio.setRouter("[]")
    upstream.reset({ defaultPanel: "429" })
    const { status, j } = await task(studio, "今天随便聊聊天")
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
    const prog = await progress(studio)
    expect(prog.phase).toBe("done")
    expect(prog.status).toBe("no_experts")
  }, 30000)

  test("全部成功:status=ok、routed=true,提示词带专家意见并说明各专家已并行提交", async () => {
    studio.setRouter(JSON.stringify(["neko-tdd"]))
    upstream.reset({ defaultPanel: "ok" })
    const { j } = await task(studio, "帮我补测试用例")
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
  }, 30000)

  test("主脑路由输出无效走关键词兜底:照常会诊,但主脑没选到人 → routed=false,未召集原因标关键词兜底", async () => {
    studio.setRouter("抱歉,我这次不输出 JSON")
    upstream.reset({ defaultPanel: "ok" })
    const { j } = await task(studio, "帮我做个插件")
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
    const { j } = await task(studio, "检查安全和测试")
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
    const { j } = await task(studio, "检查安全和测试")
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
    // 每位失败成员短重试一次:2 位 × 2 次 = 4 次面板请求
    expect(upstream.requests.filter((r) => r.kind === "panel").length).toBe(4)
    const prompt = studio.capturedPrompt()
    expect(prompt).toContain("本轮专家会诊全部失败(响应超时)")
    expect(prompt).not.toContain("无需召集专家会诊")
    expect(prompt).not.toContain("主脑判断")
    expect(prompt).not.toContain("各专家已并行提交")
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
    const { j } = await task(studio, "帮我补测试用例")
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
  }, 30000)

  test("限流熔断(连续 3 位 429):status=rate_limited,剩余成员标「上游限流,已跳过」,skipped=true", async () => {
    studio.setRouter(JSON.stringify(["neko-plugin-dev", "neko-tdd", "neko-architect", "neko-security", "neko-reviewer"]))
    upstream.reset({ defaultPanel: "429" })
    const { j } = await task(studio, "全面检查")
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
    const s = await startStudio(up.port, { env: { WB_EXPERT_PANEL_TIMEOUT_SEC: "20" } })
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

  test("到总时限(deadline):router 慢到超过总预算 → status=deadline,未开始成员标「已到总时限,已跳过」,不说无需会诊", async () => {
    const up = await startFakeUpstream()
    const s = await startStudio(up.port, { env: { WB_EXPERT_PANEL_BUDGET_MS: "100" } })
    try {
      s.setRouter(JSON.stringify(["neko-tdd", "neko-security"]), 300)
      up.reset({ defaultPanel: "ok" })
      const { j } = await task(s, "检查安全和测试")
      expect(j.ok, "主任务不受会诊影响:" + String(j.error)).toBe(true)
      const p = j.expertPanel
      expect(p.status).toBe("deadline")
      expect(p.reason).toBe("已到总时限")
      expect(p.routed).toBe(true)
      expect(p.selected).toBe(2)
      expect(p.done).toBe(0)
      expect(p.failed).toBe(2)
      const sel = p.members.filter((m: any) => m.status !== "unselected")
      expect(sel.length).toBe(2)
      expect(sel.every((m: any) => m.status === "skipped" && m.err === "已到总时限,已跳过"), JSON.stringify(sel)).toBe(true)
      expect(p.members.some((m: any) => String(m.err || "").includes("时间预算用尽")), "文案统一为已到总时限").toBe(false)
      expect(up.requests.filter((r) => r.kind === "panel").length, "已到总时限就不该再调专家面板").toBe(0)
      const prompt = s.capturedPrompt()
      expect(prompt).toContain("本轮专家会诊到达总时限未能完成")
      expect(prompt).not.toContain("无需召集专家会诊")
      expect(prompt).not.toContain("时间预算用尽")
    } finally {
      await s.stop()
      await up.close()
    }
  }, 45000)
})
