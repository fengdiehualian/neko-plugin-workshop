import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { getEventListeners } from "node:events"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
// @ts-expect-error js 模块无类型声明
import { driveAgent, driveAgentCli, driveZcode, killAgentTree } from "../wb-agent-lib.mjs"

// Linux 版:底座进程的两处平台差异(规格 WP1 第 4、5 条)。
//   · findOnPath:PATH 的分隔符按平台取,PATHEXT 只在 Windows 上用。写死 ; 的话,Linux 上整条 PATH 被当成一个目录,
//     claude / codex / omp / opencode 这几个预设(都是裸命令)全部找不到,CLI 底座整个用不了。
//   · killTree:Windows 是 taskkill /T;别的平台底座是 detached 起的(自己一个进程组),停止时先给整组发 SIGTERM,
//     3 秒没退再补 SIGKILL。
// 每条在两个平台上都跑:Windows 上验的是原来的写法没被改坏,只有 ubuntu 上才跑得到另一条分支。

const WIN = process.platform === "win32"
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const tmpDirs: string[] = []
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 新建一个临时目录(真实路径:Windows 上 tmpdir 常是 8.3 短名),用例结束后统一删。 */
function tmpDir(tag: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), `wb-agent-${tag}-`)))
  tmpDirs.push(dir)
  return dir
}

/** 长命的「底座」:再起一个不带 detached 的子进程(和自己同一个进程组),把两个 pid 写在脚本旁边的 pids.json,自己挂着。 */
const HANG_SCRIPT = `
const { spawn } = require("node:child_process")
const { writeFileSync } = require("node:fs")
const { join } = require("node:path")
if (process.argv.includes("wb-kid")) {
  setTimeout(() => process.exit(0), 120000)
} else {
  const kid = spawn(process.execPath, [__filename, "wb-kid"], { stdio: "ignore" })
  writeFileSync(join(__dirname, "pids.json"), JSON.stringify({ parent: process.pid, kid: kid.pid }), "utf8")
  setTimeout(() => process.exit(0), 120000)
}
`

/** 不理 SIGTERM 的「底座」(其余同上):只有强杀收得掉 —— 别的平台靠 3 秒后的 SIGKILL,Windows 的 taskkill /F 本来就是强杀。 */
const STUBBORN_SCRIPT = `process.on("SIGTERM", () => {})
${HANG_SCRIPT}`

type Rec = Record<string, any>

/** 进程还在不在。 */
function pidAlive(pid: unknown): boolean {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false
  try {
    process.kill(pid as number, 0)
    return true
  } catch {
    return false
  }
}

async function waitDead(pid: unknown, ms = 6000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (pidAlive(pid) && Date.now() < deadline) await sleep(25)
  return !pidAlive(pid)
}

/** 等底座把子进程起好并记下 pid。run 是还没结束的底座调用:它先结束了就不再等。 */
async function waitPids(dir: string, run: Promise<unknown>): Promise<Rec> {
  const file = join(dir, "pids.json")
  let done = false
  run.then(() => { done = true }, () => { done = true })
  const deadline = Date.now() + 15_000
  while (!existsSync(file) && !done && Date.now() < deadline) await sleep(25)
  expect(existsSync(file), "底座没把子进程起起来").toBe(true)
  return JSON.parse(readFileSync(file, "utf8")) as Rec
}

/** 用例自己的兜底:断言失败时也不留进程。只对用例记下的 pid 动手。 */
function sweep(...pids: unknown[]) {
  for (const p of pids) {
    if (!pidAlive(p)) continue
    if (WIN) spawnSync("taskkill", ["/PID", String(p), "/T", "/F"], { stdio: "ignore" })
    else { try { process.kill(p as number, "SIGKILL") } catch { /* 已经没了 */ } }
  }
}

afterAll(async () => {
  // 进程刚退的那一瞬间文件可能还被占着(Windows):删不掉就稍等再试
  for (let i = 0; i < 4; i++) {
    for (const d of tmpDirs) {
      try { rmSync(d, { recursive: true, force: true }) } catch { /* 下一轮再试 */ }
    }
    if (!tmpDirs.some((d) => existsSync(d))) return
    await sleep(300)
  }
})

describe("findOnPath:裸命令底座按本平台的规矩在 PATH 上找(规格 5)", () => {
  test("PATH 用本平台的分隔符切开:Windows 认 PATHEXT 里的 .cmd,别的平台按原名找带执行位的文件", async () => {
    const dir = tmpDir("path")
    // 目录故意带空格:拼路径不能靠空格切
    const bin = join(dir, "bin with space")
    const nope = join(dir, "nope")
    mkdirSync(bin, { recursive: true })
    const echoJs = join(dir, "echo.js")
    writeFileSync(echoJs, "process.stdout.write('ECHO:' + process.argv.slice(2).join(' '))", "utf8")
    // 假底座:Windows 上照 npm 的样子做一层 .cmd 包装(转给真实解释器跑脚本),别的平台是带执行位的 sh 包装
    if (WIN) {
      writeFileSync(join(bin, "wb-fake-cli.cmd"), `@echo off\r\n"${process.execPath}" "${echoJs}" %*\r\n`, "utf8")
    } else {
      const shim = join(bin, "wb-fake-cli")
      writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${echoJs}" "$@"\n`, "utf8")
      chmodSync(shim, 0o755)
    }
    // 前面故意放一个不存在的目录:分隔符用错的话整串会被当成一个目录,底座就找不到
    const saved = process.env.PATH
    process.env.PATH = `${nope}${WIN ? ";" : ":"}${bin}`
    try {
      const res = await driveAgentCli({ text: "你好 wb", dir, cmd: ["wb-fake-cli", "{text}"], timeoutSec: 30 })
      expect(res.error, "裸命令底座没在 PATH 上找到:" + String(res.error)).toBe(null)
      expect(res.ok).toBe(true)
      expect(res.reply).toBe("ECHO:你好 wb")
    } finally {
      process.env.PATH = saved
    }
  }, 30_000)

  test("PATH 上没有的裸命令:给一句人话,不启动任何进程", async () => {
    const dir = tmpDir("nopath")
    const saved = process.env.PATH
    process.env.PATH = join(dir, "empty")
    try {
      const res = await driveAgentCli({ text: "x", dir, cmd: ["wb-no-such-cli", "{text}"], timeoutSec: 30 })
      expect(res.ok).toBe(false)
      // 两句都逐字钉住:Windows 的原样;别的平台不提 .cmd / exe(那里根本没有这两样东西),说清楚是 PATH 上找不到
      expect(String(res.error)).toBe(WIN
        ? '无法把底座 "wb-no-such-cli" 解析为可执行文件(.cmd shim 解析失败)。请改用真实 exe/node 脚本形式,或改用 {textFile}/{stdin} 占位符'
        : 'PATH 上找不到底座命令 "wb-no-such-cli"。请先安装它,或到设置里把命令改成它的完整路径')
    } finally {
      process.env.PATH = saved
    }
  }, 30_000)
})

describe("killTree:停止底座时连它拉起的子进程一起收掉(规格 4)", () => {
  test("CLI 底座:点停止后底座进程和它的子进程都不在了", async () => {
    const dir = tmpDir("kill-cli")
    const script = join(dir, "hang.cjs")
    writeFileSync(script, HANG_SCRIPT, "utf8")
    const ctrl = new AbortController()
    let pids: Rec = { parent: null, kid: null }
    try {
      const run = driveAgentCli({ text: "x", dir, cmd: [process.execPath, script, "{text}"], timeoutSec: 60, signal: ctrl.signal })
      pids = await waitPids(dir, run)
      expect(pidAlive(pids.parent), "底座进程应该还活着").toBe(true)
      expect(pidAlive(pids.kid), "底座的子进程应该还活着").toBe(true)
      expect(getEventListeners(ctrl.signal, "abort").length, "跑着的时候 signal 上应当挂着这一轮的停止监听").toBe(1)
      ctrl.abort()
      const res = await run
      expect(res.stopped).toBe(true)
      expect(res.error).toBe("任务已停止")
      expect(getEventListeners(ctrl.signal, "abort").length, "这一轮结束了,停止监听要跟着摘掉").toBe(0)
      // 关键:子进程也不在了。非 Windows 上靠的是「底座 detached 起 + 给整组发信号」,少任何一半都只收得到底座自己
      expect(await waitDead(pids.parent)).toBe(true)
      expect(await waitDead(pids.kid)).toBe(true)
    } finally {
      ctrl.abort()
      sweep(pids.parent, pids.kid)
    }
  }, 60_000)

  test("ZCode 底座:同上", async () => {
    const dir = tmpDir("kill-zcode")
    const script = join(dir, "hang.cjs")
    writeFileSync(script, HANG_SCRIPT, "utf8")
    const ctrl = new AbortController()
    let pids: Rec = { parent: null, kid: null }
    try {
      const run = driveZcode({ text: "x", dir, cmd: [process.execPath, script], timeoutSec: 60, signal: ctrl.signal })
      pids = await waitPids(dir, run)
      expect(pidAlive(pids.parent)).toBe(true)
      expect(pidAlive(pids.kid)).toBe(true)
      expect(getEventListeners(ctrl.signal, "abort").length).toBe(1)
      ctrl.abort()
      const res = await run
      expect(res.stopped).toBe(true)
      expect(res.error).toBe("任务已停止")
      expect(getEventListeners(ctrl.signal, "abort").length).toBe(0)
      expect(await waitDead(pids.parent)).toBe(true)
      expect(await waitDead(pids.kid)).toBe(true)
    } finally {
      ctrl.abort()
      sweep(pids.parent, pids.kid)
    }
  }, 60_000)

  test("底座不理 SIGTERM:点停止后几秒内底座和它的子进程也都不在了(评审 M2 的 SIGKILL 补刀)", async () => {
    const dir = tmpDir("kill-stubborn")
    const script = join(dir, "stubborn.cjs")
    writeFileSync(script, STUBBORN_SCRIPT, "utf8")
    const ctrl = new AbortController()
    let pids: Rec = { parent: null, kid: null }
    try {
      const run = driveAgentCli({ text: "x", dir, cmd: [process.execPath, script, "{text}"], timeoutSec: 60, signal: ctrl.signal })
      pids = await waitPids(dir, run)
      expect(pidAlive(pids.parent)).toBe(true)
      expect(pidAlive(pids.kid)).toBe(true)
      const abortedAt = Date.now()
      ctrl.abort()
      const res = await run
      expect(res.stopped).toBe(true)
      if (!WIN) {
        // 先确认这个假底座真的不理 SIGTERM(整组的信号已经发出去了,它还活着)—— 不然下面那条「收掉了」证明不了补刀
        await sleep(Math.max(0, abortedAt + 1000 - Date.now()))
        expect(pidAlive(pids.parent), "假底座应当不理 SIGTERM,这时还活着").toBe(true)
      }
      // Windows 上 taskkill /F 本来就是强杀;别的平台 3 秒后给整组补 SIGKILL。没有补刀的话这两个会一直活着
      expect(await waitDead(pids.parent, 10000)).toBe(true)
      expect(await waitDead(pids.kid, 10000)).toBe(true)
    } finally {
      ctrl.abort()
      sweep(pids.parent, pids.kid)
    }
  }, 60_000)
})

describe("killAgentTree:没起来或已经退出过的底座不动手;停止监听用完就摘(评审 L5)", () => {
  test("pid 不是数字、已经退出过、或者被信号收过:直接返回 false,不按这个 pid 动手", () => {
    // pid 故意用一个不可能存在的:守卫要是没了,下一步就是真的去杀
    const gone = [
      { pid: undefined, exitCode: null, signalCode: null },        // 没起来:spawn 失败后 pid 是 undefined
      { pid: 2147483647, exitCode: 0, signalCode: null },          // 自己退出了
      { pid: 2147483647, exitCode: null, signalCode: "SIGTERM" },  // 被信号收掉了
    ]
    for (const g of gone) {
      let touched = 0
      const fake = { ...g, kill: () => { touched += 1; return true } }
      expect(killAgentTree(fake as any), JSON.stringify(g)).toBe(false)
      expect(touched, "退回去的 child.kill() 也不许调:" + JSON.stringify(g)).toBe(0)
    }
    expect(killAgentTree(null as any)).toBe(false)
  })

  test("同一条 signal 先后给几轮底座用:每轮结束 signal 上都不留监听(不摘的话越挂越多,点一次停止它们还各杀一遍)", async () => {
    const dir = tmpDir("unlisten")
    const okJs = join(dir, "ok.js")
    writeFileSync(okJs, 'process.stdout.write("WB-OK")', "utf8")
    const ctrl = new AbortController()
    for (let i = 1; i <= 3; i += 1) {
      const res = await driveAgentCli({ text: "x", dir, cmd: [process.execPath, okJs, "{text}"], timeoutSec: 30, signal: ctrl.signal })
      expect(res.reply).toBe("WB-OK")
      expect(getEventListeners(ctrl.signal, "abort").length, `CLI 底座第 ${i} 轮结束后`).toBe(0)
    }
    // ZCode 底座的重试就是「同一条 signal 反复用」的现实场景,这里跑一轮:结束时同样不留
    const z = await driveZcode({ text: "x", dir, cmd: [process.execPath, okJs], timeoutSec: 30, signal: ctrl.signal, noRetry: true })
    expect(z.reply).toBe("WB-OK")
    expect(getEventListeners(ctrl.signal, "abort").length, "ZCode 底座这一轮结束后").toBe(0)
    // 这时点停止:几轮早就结束了,没有任何残余的监听被触发
    ctrl.abort()
    await sleep(200)
    expect(getEventListeners(ctrl.signal, "abort").length).toBe(0)
  }, 30_000)
})

describe("driveAgent v1 协议(无 auth 的 bun dev serve):回复收进 finalReply,每请求带 ?directory= 路由", () => {
  type Req = { method: string; path: string; directory: string | null; body: string }

  /** 假 v1 引擎:POST /session 建会话;GET /event 保持 SSE;收到 prompt_async 后按序推事件;GET /session/status 报空闲 */
  const startFakeV1Engine = (sessionID: string, events: Array<Record<string, any>>) => {
    const requests: Req[] = []
    const pending: string[] = []
    let eventRes: any = null
    const send = (payload: string) => {
      if (eventRes) eventRes.write(payload)
      else pending.push(payload)
    }
    const server = createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1")
      let body = ""
      req.on("data", (c) => { body += c })
      req.on("end", () => {
        requests.push({ method: req.method || "", path: u.pathname, directory: u.searchParams.get("directory"), body })
        if (req.method === "POST" && u.pathname === "/session") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ id: sessionID }))
          return
        }
        if (req.method === "GET" && u.pathname === "/event") {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
          res.flushHeaders?.()
          eventRes = res
          for (const p of pending.splice(0)) res.write(p)
          return
        }
        if (req.method === "POST" && /^\/session\/[^/]+\/prompt_async$/.test(u.pathname)) {
          res.writeHead(200, { "content-type": "application/json" })
          res.end("{}")
          // 等 prompt 响应先送回,再经事件流推文本增量与空闲状态
          setTimeout(() => {
            for (const evt of events) send(`data: ${JSON.stringify(evt)}\n\n`)
          }, 30)
          return
        }
        if (req.method === "GET" && u.pathname === "/session/status") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ [sessionID]: { type: "idle" } }))
          return
        }
        res.writeHead(404, { "content-type": "application/json" })
        res.end("{}")
      })
    })
    return new Promise<{ server: ReturnType<typeof createServer>; port: number; requests: Req[] }>((resolve, reject) => {
      server.on("error", reject)
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address()
        const port = typeof addr === "object" && addr ? addr.port : 0
        resolve({ server, port, requests })
      })
    })
  }

  const part = (sessionID: string, messageID: string, text: string) => ({
    type: "message.part.updated",
    properties: { part: { type: "text", sessionID, messageID, text } },
  })
  const idle = (sessionID: string) => ({
    type: "session.status",
    properties: { sessionID, status: { type: "idle" } },
  })

  test("事件流里的文本写入 finalReply(取最后一条非空消息),不再恒 ok:false / reply:null;所有请求带 directory", async () => {
    const dir = tmpDir("v1")
    const sessionID = "v1-sess-1"
    const { server, port, requests } = await startFakeV1Engine(sessionID, [
      part(sessionID, "m1", "先看一下文件"),
      part(sessionID, "m1", "先看一下文件,再动手"),
      part(sessionID, "m2", "最终回复:插件做好了"),
      idle(sessionID),
    ])
    try {
      const res = await driveAgent({
        text: "帮我做个插件",
        dir,
        model: "sensenova/kimi-k3",
        server: `http://127.0.0.1:${port}`,
        timeout: 30,
      })
      expect(res.ok, "v1 任务应当成功:" + String(res.error)).toBe(true)
      expect(res.error).toBe(null)
      expect(res.reply).toBe("最终回复:插件做好了")
      expect(res.idle).toBe(true)
      // 每条 v1 请求(含事件流与状态复核)都要带 ?directory= 路由到工作区
      expect(requests.length).toBeGreaterThan(0)
      for (const r of requests) expect(r.directory, `${r.method} ${r.path} 缺 directory`).toBe(dir)
      const paths = requests.map((r) => r.path)
      expect(paths).toContain("/session")
      expect(paths).toContain("/event")
      expect(paths).toContain(`/session/${sessionID}/prompt_async`)
      expect(paths).toContain("/session/status")
      expect(requests.find((r) => r.path.endsWith("/prompt_async"))!.body).toContain("帮我做个插件")
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>((r) => server.close(() => r()))
    }
  }, 40_000)
})

describe("CLI/ZCode 底座:跨块的多字节 UTF-8 输出按流解码,不被劈成 U+FFFD", () => {
  // 120000 个汉字(360KB)经管道分块送达,块边界会落在 3 字节字符中间;以前逐块 += 会解出 U+FFFD
  const BIG_CN = "汉".repeat(120000)
  const script = (dir: string) => {
    const p = join(dir, "big-utf8.js")
    writeFileSync(p, 'process.stdout.write("汉".repeat(120000))', "utf8")
    return p
  }

  test("CLI 底座:stdout 长中文原样保留", async () => {
    const dir = tmpDir("utf8-cli")
    const res = await driveAgentCli({ text: "x", dir, cmd: [process.execPath, script(dir), "{text}"], timeoutSec: 30 })
    expect(res.ok, String(res.error)).toBe(true)
    expect(res.reply!.length).toBe(120000)
    expect(res.reply!.includes("\uFFFD"), "出现了被劈坏的替换字符").toBe(false)
    expect(res.reply).toBe(BIG_CN)
  }, 40_000)

  test("CLI 底座:stderr 长中文同样不被劈坏", async () => {
    const dir = tmpDir("utf8-cli-err")
    const p = join(dir, "big-err.js")
    writeFileSync(p, 'process.stderr.write("汉".repeat(120000));process.exit(1)', "utf8")
    const res = await driveAgentCli({ text: "x", dir, cmd: [process.execPath, p, "{text}"], timeoutSec: 30 })
    expect(res.ok).toBe(false)
    expect(String(res.error).includes("\uFFFD"), "stderr 出现了被劈坏的替换字符:" + String(res.error).slice(0, 80)).toBe(false)
    // 错误信息取 stderr 末尾 800 字:全是「汉」+ 前缀
    expect(String(res.error).endsWith("汉".repeat(700))).toBe(true)
  }, 40_000)

  test("ZCode 底座:stdout 长中文原样保留", async () => {
    const dir = tmpDir("utf8-zcode")
    const res = await driveZcode({ text: "x", dir, cmd: [process.execPath, script(dir)], timeoutSec: 30, noRetry: true })
    expect(res.ok, String(res.error)).toBe(true)
    expect(res.reply!.length).toBe(120000)
    expect(res.reply!.includes("\uFFFD"), "出现了被劈坏的替换字符").toBe(false)
    expect(res.reply).toBe(BIG_CN)
  }, 40_000)
})

describe("写法钉住(源码断言):Windows 的 taskkill /T 原样,别的平台按进程组发信号", () => {
  test("两处底座共用一份起法与收法;PATH 的分隔符取自 path.delimiter,PATHEXT 只在 Windows 上用", () => {
    const src = readFileSync(join(ROOT, "wb-agent-lib.mjs"), "utf8")
    expect(src).toContain('const AGENT_DETACHED = process.platform !== "win32"')
    // 起进程:两处都带 detached: AGENT_DETACHED(Windows 上恒为 false,与改动前一致)
    expect(src.match(/detached: AGENT_DETACHED/g)?.length, "两处底座的 spawn 都要带 detached").toBe(2)
    const kill = src.slice(src.indexOf("function agentTreeGone"), src.indexOf("export async function driveAgentCli"))
    // 没起来(pid 不是数字)或已经退出过的不动手:pid 退出后会被系统分给别的进程,再按它杀就是杀别人
    expect(kill).toContain("typeof child.pid !== \"number\" || child.exitCode !== null || child.signalCode !== null")
    expect(kill).toContain("if (agentTreeGone(child)) return false")
    expect(kill).toContain('spawn("taskkill", ["/F", "/PID", String(child.pid), "/T"], { stdio: "ignore" })')
    expect(kill).toContain(".on(\"error\"")
    // 别的平台:先给整组 SIGTERM,3 秒后还活着再给整组 SIGKILL(定时器不挂在事件循环上);两步都排在 Windows 分支之后
    const win = kill.indexOf('if (process.platform === "win32") {')
    const term = kill.indexOf('signalGroup(child, "SIGTERM")')
    const kill2 = kill.indexOf('signalGroup(child, "SIGKILL")')
    expect(win).toBeGreaterThan(0)
    expect(term).toBeGreaterThan(win)
    expect(kill2).toBeGreaterThan(term)
    expect(kill).toContain("process.kill(-child.pid, sig)")
    expect(kill).toContain("child.kill(sig)")
    expect(kill).toContain("}, 3000)")
    expect(kill).toContain("t.unref?.()")
    // studio 里不许再留一份各写各的 taskkill(留了就绕过了 error 监听与平台分支)
    expect(src.match(/spawn\("taskkill"/g)?.length).toBe(1)
    expect(src.match(/const killTree = \(\) => killAgentTree\(child\)/g)?.length).toBe(2)
    // 停止监听:两处底座都是「挂上有名字的监听,finish 里摘掉」(zcodeSleep 那处不在比较之列:它自己会摘)
    expect(src.match(/else opts\.signal\.addEventListener\("abort", onAbort, \{ once: true \}\)/g)?.length, "两处底座都要挂停止监听").toBe(2)
    expect(src.match(/removeEventListener\?\.\("abort", onAbort\)/g)?.length, "两处 finish 都要把停止监听摘掉").toBe(2)
    const find = src.slice(src.indexOf("function findOnPath"), src.indexOf("function parseCmdShim"))
    expect(find).toContain("const win = process.platform === \"win32\"")
    expect(find).toContain("win ? (process.env.PATHEXT || \".COM;.EXE;.BAT;.CMD\").split(delimiter)")
    expect(find).toContain('(process.env.PATH || "").split(delimiter)')
    expect(find).not.toContain('split(";")')
  })
})
