import { describe, expect, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// /api/usage/stats 的端到端:起临时实例(惯例照抄 wb-studio-upload.test.ts),
// 启动前预埋 runtime/sessions.json(含已归档会话/多日期/多模型/无 model 的历史消息),
// 断言聚合:总账、按日期(本地时区)、按模型(无 model 归「未记录」)、按对话(含已归档+排序)。
// model 归因的「任务开始时捕获」发生在 /api/task 链路,端到端要驱动真实引擎,不在本测试范围
// (由 /api/usage/stats 对 message.model 的消费方契约覆盖:有就归,没有就归「未记录」)。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

type Studio = { base: string; dir: string; stop: () => Promise<void> }

/**
 * 与被测服务同一时区口径算「本地日键」。
 * 为什么不能直接在本进程算:bun test 进程在 Windows 上以 UTC 视角跑(实测 GMT+0000),
 * 而本测试 spawn 出的服务实例用系统时区(实测 GMT+0800)——同一个时间戳两边取本地日期,
 * 在本地 00:00–08:00 会差一天,凌晨跑门禁必红(2026-11-30 00:0x 实测撞上,pristine HEAD 同样红,
 * 与产品代码无关)。服务是用 process.execPath 起的,这里让同一个可执行文件的子进程算同一个
 * 时间戳的本地日键,口径天然一致,不依赖测试进程自己的时区。
 */
const dayKeyInServerTz = (ts: number) =>
  execFileSync(process.execPath, ["-e",
    `const d=new Date(${ts});const p=n=>(n<10?"0":"")+n;console.log(d.getFullYear()+"-"+p(d.getMonth()+1)+"-"+p(d.getDate()))`,
  ], { encoding: "utf8" }).trim()
const dayKeyOf = dayKeyInServerTz

/** 起实例;seed 传入时在启动前往 runtime/ 写入 sessions.json(数据全部可控)。 */
async function startStudio(seed?: unknown): Promise<Studio> {
  const dir = mkdtempSync(join(tmpdir(), "wbstudio-usage-"))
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
    mkdirSync(join(dir, "workspace"), { recursive: true })
    if (seed !== undefined) {
      mkdirSync(join(dir, "runtime"), { recursive: true })
      writeFileSync(join(dir, "runtime", "sessions.json"), JSON.stringify(seed), "utf8")
    }

    const port = await freePort()
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port, engineMode: "cli", engineCmd: [], openBrowser: false, openMode: "browser",
      workspace: "./workspace", timeoutSec: 120,
    }, null, 2) + "\n", "utf8")

    const proc = spawn(process.execPath, [join(dir, "wb-studio.mjs")], {
      cwd: dir,
      env: { ...process.env, WB_STUDIO_NOWINDOW: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    })
    child = proc
    proc.stdout?.on("data", (b) => { buf += String(b) })
    proc.stderr?.on("data", (b) => { buf += String(b) })

    const base = `http://127.0.0.1:${port}`
    const deadline = Date.now() + 25000
    for (;;) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error("实例启动即退出:\n" + buf.slice(-2000))
      }
      try {
        const r = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1200) })
        if (r.ok) break
      } catch {}
      if (Date.now() > deadline) throw new Error("25 秒内没等到 /api/health:\n" + buf.slice(-2000))
      await new Promise((r) => setTimeout(r, 300))
    }
    const stop = async () => {
      try { proc.kill("SIGTERM") } catch {}
      if (!(await waitExit(proc))) { try { proc.kill("SIGKILL") } catch {} }
      await waitExit(proc)
      cleanupDir()
    }
    return { base, dir, stop }
  } catch (e) {
    if (child) { try { child.kill("SIGKILL") } catch {} ; await waitExit(child) }
    cleanupDir()
    throw e
  }
}

const stats = (s: Studio) => fetch(s.base + "/api/usage/stats", { signal: AbortSignal.timeout(5000) })

describe("wb-studio /api/usage/stats", () => {
  test("聚合预埋数据:总账/按日期/按模型(含未记录)/按对话(含已归档,降序)", async () => {
    const day2 = Date.now() - 2 * 86400000
    const day1 = Date.now() - 1 * 86400000
    const seed = {
      current: "s1",
      items: [
        {
          id: "s1", title: "会话一", createdAt: day2, updatedAt: day1,
          messages: [
            { role: "user", content: "hi", at: day2 },
            { role: "assistant", content: "a1", at: day2, usage: { input: 100, output: 50, reasoning: 0 }, model: "glm-5.3-flash" },
            { role: "assistant", content: "a2", at: day2, usage: { input: 10, output: 5 } },
            { role: "assistant", content: "无用量消息", at: day1 },
          ],
        },
        {
          id: "s2", title: "会话二(已归档)", createdAt: day1, updatedAt: day1, archived: true,
          messages: [
            { role: "assistant", content: "b1", at: day1, usage: { input: 200, output: 80, reasoning: 20 }, model: "deepseek-v4.1" },
          ],
        },
      ],
    }
    const s = await startStudio(seed)
    try {
      const r = await stats(s)
      expect(r.status).toBe(200)
      const j = await r.json() as Record<string, any>
      expect(j.ok).toBe(true)

      const t = j.total
      expect(t.messages).toBe(3)
      expect(t.input).toBe(310)
      expect(t.output).toBe(135)
      expect(t.reasoning).toBe(20)
      expect(t.tokens).toBe(465)

      const byDate = j.byDate as { day: string, tokens: number, messages: number }[]
      expect(byDate.length).toBe(2)
      expect(byDate[0].day).toBe(dayKeyOf(day2))
      expect(byDate[0].tokens).toBe(165)
      expect(byDate[0].messages).toBe(2)
      expect(byDate[1].day).toBe(dayKeyOf(day1))
      expect(byDate[1].tokens).toBe(300)
      expect(byDate[1].messages).toBe(1)

      const byModel = j.byModel as { model: string, tokens: number }[]
      expect(byModel.map((x) => x.model).sort()).toEqual(["deepseek-v4.1", "glm-5.3-flash", "未记录"])
      expect(byModel.find((x) => x.model === "未记录")?.tokens).toBe(15)
      expect(byModel.find((x) => x.model === "deepseek-v4.1")?.tokens).toBe(300)

      const byConv = j.byConversation as { id: string, tokens: number, archived: boolean }[]
      expect(byConv.length).toBe(2)
      expect(byConv[0].id).toBe("s2")
      expect(byConv[0].tokens).toBe(300)
      expect(byConv[0].archived).toBe(true)
      expect(byConv[1].id).toBe("s1")
      expect(byConv[1].tokens).toBe(165)
      expect(byConv[1].archived).toBe(false)
    } finally {
      await s.stop()
    }
  })

  test("会诊用量:只从 messages[].expertPanel.usage 计一次(与主模型同消息不双算);null 记未统计、按 0 加", async () => {
    const day = Date.now()
    const seed = {
      current: "s1",
      items: [
        {
          id: "s1", title: "会话一", createdAt: day, updatedAt: day,
          expertTokens: 42, totalTokens: 192,
          messages: [
            {
              role: "assistant", content: "a1", at: day,
              usage: { input: 100, output: 50 }, model: "main-model",
              expertPanel: {
                status: "ok",
                usage: {
                  input: 30, output: 10, reasoning: 2, tokens: 42, calls: 2, unknown: 0,
                  byModel: { "expert-model": { input: 30, output: 10, reasoning: 2, tokens: 42, calls: 2 } },
                },
              },
            },
            { role: "assistant", content: "a2", at: day, expertPanel: { status: "all_failed", usage: null } },
          ],
        },
      ],
    }
    const s = await startStudio(seed)
    try {
      const r = await stats(s)
      expect(r.status).toBe(200)
      const j = await r.json() as Record<string, any>
      // 100+50(主) + 42(会诊) = 192;会话累计字段不参与统计,避免双算
      expect(j.total.tokens).toBe(192)
      expect(j.total.input).toBe(130)
      expect(j.total.output).toBe(60)
      expect(j.total.reasoning).toBe(2)
      expect(j.total.messages).toBe(1)
      expect(j.total.expert).toMatchObject({ input: 30, output: 10, reasoning: 2, tokens: 42, calls: 2, unknown: 1 })
      expect(j.byConversation[0]).toMatchObject({ id: "s1", tokens: 192, expertTokens: 42 })
      expect(j.byModel.find((x: any) => x.model === "main-model").tokens).toBe(150)
      expect(j.byModel.find((x: any) => x.model === "expert-model").tokens).toBe(42)
      expect(j.byDate[0]).toMatchObject({ tokens: 192, messages: 1, expertTokens: 42 })
    } finally {
      await s.stop()
    }
  }, 30000)

  test("空库:total 全零,各分组空数组,仍 ok:true", async () => {
    const s = await startStudio()
    try {
      const r = await stats(s)
      expect(r.status).toBe(200)
      const j = await r.json() as Record<string, any>
      expect(j.ok).toBe(true)
      expect(j.total.tokens).toBe(0)
      expect(j.total.messages).toBe(0)
      expect((j.byDate as unknown[]).length).toBe(0)
      expect((j.byModel as unknown[]).length).toBe(0)
      expect((j.byConversation as unknown[]).length).toBe(0)
    } finally {
      await s.stop()
    }
  })

  test("阶段4:expertPanel 没有 usage 键(请求还没发出就停止/到总时限)不计未统计、不算调用", async () => {
    const day = Date.now()
    const seed = {
      current: "s1",
      items: [
        {
          id: "s1", title: "会话一", createdAt: day, updatedAt: day,
          messages: [
            { role: "assistant", content: "a1", at: day, expertPanel: { status: "deadline", reason: "已到总时限" } },
          ],
          stoppedExpertPanels: [
            { at: day, expertPanel: { status: "stopped", reason: "用户已停止", selected: 0, done: 0, failed: 0, members: [] } },
          ],
        },
      ],
    }
    const s = await startStudio(seed)
    try {
      const r = await stats(s)
      expect(r.status).toBe(200)
      const j = await r.json() as Record<string, any>
      expect(j.total.expert, "没有 usage 键的会诊记录不应被计成未统计").toMatchObject({
        calls: 0, unknown: 0, input: 0, output: 0, reasoning: 0, tokens: 0,
      })
      expect(j.total.tokens).toBe(0)
      expect(j.total.messages).toBe(0)
    } finally {
      await s.stop()
    }
  }, 30000)
})
