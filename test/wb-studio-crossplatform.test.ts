import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createTcpServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// Linux 版的服务端跨平台(wb-studio.mjs 那一半;规格 WP1 第 1、3、5、6、8 条)。
//
// wb-studio.mjs 顶层直接 boot(),不能 import,所以分两层:
//   · 起真实例:在临时目录拼出「装了什么的工坊文件夹」,看服务实际怎么认(惯例照抄 wb-studio-smoke.test.ts)。
//     这些用例在两个平台上都跑,只是断言的东西跟着平台走 —— Windows 上验原来的行为一个字没变,
//     ubuntu 上才跑得到另一条分支(随包底座的文件名、PATH 的键名、自更新拒装、找不到浏览器时不崩)。
//   · 源码断言:钉住「每处改动在 Windows 上走的还是原来的分支」,以及只有真桌面才能跑通的写法。
// 全部离线:自更新的拒装在任何联网动作之前就返回,Windows 上根本不去点「开始更新」(那会真下载)。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const WIN = process.platform === "win32"
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** 本平台的 PATH 分隔符:故意写字面量,不从 node:path 取 —— 取了的话实现和断言一起错也发现不了。 */
const PATH_SEP = WIN ? ";" : ":"

type Studio = {
  base: string
  dir: string
  token: string
  proc: ReturnType<typeof spawn>
  out: () => string
  alive: () => boolean
  stop: () => Promise<void>
}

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

/** 预置一套有效 API(过 /api/task 的门);假的测试号,任务走 CLI 底座不会真去连。 */
const seedApis = (dir: string) => {
  mkdirSync(join(dir, "runtime"), { recursive: true })
  writeFileSync(join(dir, "runtime", "apis.json"), JSON.stringify({
    enabledId: "api_a",
    items: [{ id: "api_a", name: "测试号", baseURL: "https://api-a.test/v1", apiKey: "sk-aaa1111", modelID: "model-a1", models: ["model-a1"], protocol: "openai" }],
  }, null, 2) + "\n", "utf8")
}

type StartOpts = {
  /** 实例启动前往「工坊文件夹」里放东西(_zcode/、_py/、runtime/…) */
  prepare?: (dir: string) => void
  /** 并进 wb-studio.config.json 的键 */
  config?: Record<string, unknown> | ((dir: string) => Record<string, unknown>)
  /** 并进子进程的环境变量;要限制 PATH 之类「prepare 里才定下来的值」时写成函数(拿到工坊目录,prepare 之后才取值) */
  env?: Record<string, string> | ((dir: string) => Record<string, string>)
  /** 缺省 true:注 WB_STUDIO_NOWINDOW,不去开窗口 */
  nowindow?: boolean
}

/** 在临时目录起一个实例,等到 /api/health 能回话(或超时抛错)。 */
async function startStudio(opts: StartOpts = {}): Promise<Studio> {
  // tmpdir() 在 Windows 上常是 8.3 短名:换成真实路径,断言路径时两边才对得上
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "wbstudio-xplat-")))
  let child: ReturnType<typeof spawn> | null = null
  let buf = ""
  const cleanupDir = () => {
    // 删目录只是收尾:它失败不许盖掉真正的启动错误
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  const waitExit = (proc: ReturnType<typeof spawn>) => {
    // 已经退出就直接返回:否则 once("exit") 永远等不到
    if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
    return Promise.race([
      new Promise((r) => proc.once("exit", () => r(true))),
      new Promise((r) => setTimeout(() => r(false), 2000)),
    ])
  }

  // mkdtemp 成功之后任何一步抛错,目录都要收掉
  try {
    copyFileSync(join(ROOT, "wb-studio.mjs"), join(dir, "wb-studio.mjs"))
    copyFileSync(join(ROOT, "wb-agent-lib.mjs"), join(dir, "wb-agent-lib.mjs"))
    cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true })
    mkdirSync(join(dir, "workspace"), { recursive: true })
    if (opts.prepare) opts.prepare(dir)

    const port = await freePort()
    const extra = typeof opts.config === "function" ? opts.config(dir) : (opts.config || {})
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port,
      engineMode: "cli",          // 不启引擎:ensureEngine 在 cli 模式直接返回
      engineCmd: [],
      openBrowser: false,
      openMode: "browser",
      workspace: "./workspace",
      timeoutSec: 120,
      ...extra,
    }, null, 2) + "\n", "utf8")

    // env 可以写成函数:拿到工坊目录、在 prepare 之后才取值。假程序是 prepare 里才放进目录的,写死成对象的话取值发生在
    // prepare 之前 —— 「env: { PATH: bin }」里的 bin 那时还是空串,工坊拿到的 PATH 是空的,假程序根本不在 PATH 上,用例跑的
    // 其实是这台机器上真的 chromium / xdg-open(第一次上 ubuntu 时「开窗口」那三条就是这么红的,其中一条还碰巧是绿的)
    const extraEnv = typeof opts.env === "function" ? opts.env(dir) : (opts.env || {})
    if (extraEnv.PATH !== undefined && !extraEnv.PATH) {
      throw new Error("startStudio:env 里的 PATH 是空的。要限制 PATH 就写成函数:(dir) => ({ PATH: <prepare 里建的那个目录> })")
    }
    const env: Record<string, string | undefined> = { ...process.env, ...extraEnv }
    if (opts.nowindow !== false) env.WB_STUDIO_NOWINDOW = "1"
    else delete env.WB_STUDIO_NOWINDOW
    const proc = spawn(process.execPath, [join(dir, "wb-studio.mjs")], {
      cwd: dir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    child = proc
    proc.stdout?.on("data", (b) => { buf += String(b) })
    proc.stderr?.on("data", (b) => { buf += String(b) })

    const base = `http://127.0.0.1:${port}`
    const deadline = Date.now() + 25000
    let ready = false
    for (;;) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error("实例启动即退出(exit=" + proc.exitCode + ", signal=" + proc.signalCode + "):\n" + buf.slice(-2000))
      }
      try {
        const r = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1200) })
        if (r.ok) {
          // freePort 释放端口到 spawn 之间,端口可能被别的实例抢走:只有 workspace 指向本次临时目录才算
          const h = await r.json() as Record<string, unknown>
          if (String(h.workspace || "").includes(basename(dir))) { ready = true; break }
        }
      } catch {}
      if (Date.now() > deadline) {
        throw new Error("25 秒内没等到本实例的 /api/health(端口可能被别的实例占了)。输出:\n" + buf.slice(-2000))
      }
      await sleep(300)
    }
    if (!ready) throw new Error("readiness 循环意外退出")

    const token = readFileSync(join(dir, "runtime", "studio-token.txt"), "utf8").trim()
    if (!token) throw new Error("studio-token.txt 为空")

    const stop = async () => {
      try { proc.kill("SIGTERM") } catch {}
      // 给 2 秒优雅退出,再强杀;不留下占端口的孤儿
      if (!(await waitExit(proc))) { try { proc.kill("SIGKILL") } catch {} }
      // 强杀后也要等它真退出:进程还占着文件时 rm 会失败
      await waitExit(proc)
      cleanupDir()
    }

    return { base, dir, token, proc, out: () => buf, alive: () => proc.exitCode === null && proc.signalCode === null, stop }
  } catch (e) {
    if (child) {
      try { child.kill("SIGKILL") } catch {}
      await waitExit(child)
    }
    cleanupDir()
    throw e
  }
}

/** 带 token 的 POST。 */
const post = (s: Studio, path: string, body: unknown): Promise<Response> =>
  fetch(s.base + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-wb-token": s.token },
    body: JSON.stringify(body),
  })

const getJson = async (s: Studio, path: string): Promise<Record<string, any>> =>
  (await fetch(s.base + path)).json() as Promise<Record<string, any>>

/** runtime/update 下的文件名(排过序),没有这个目录就是空数组。 */
const updateFiles = (s: Studio): string[] => {
  const d = join(s.dir, "runtime", "update")
  try { return readdirSync(d).sort() } catch { return [] }
}

/** 等实例的输出里出现某句话(最多等 ms 毫秒):日志走管道,可能比动作晚到一会儿。 */
async function waitOut(s: Studio, re: RegExp, ms = 5000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (!re.test(s.out()) && Date.now() < deadline) await sleep(50)
  return re.test(s.out())
}

// ---------------------------------------------------------------- 规格 1:随包 ZCode 的 node 按平台的文件名认

describe("Linux 版:随包 ZCode 按平台的文件名认(规格 1)", () => {
  const NODE = WIN ? "node.exe" : "node"
  const OTHER_NODE = WIN ? "node" : "node.exe"
  const withZcode = (nodeName: string) => (dir: string) => {
    mkdirSync(join(dir, "_zcode"), { recursive: true })
    writeFileSync(join(dir, "_zcode", nodeName), "")
    writeFileSync(join(dir, "_zcode", "zcode.cjs"), "")
  }

  test("_zcode 里是本平台的名字:默认底座就是随包 ZCode,不去拉本地引擎", async () => {
    const s = await startStudio({ prepare: withZcode(NODE) })
    try {
      const b = await getJson(s, "/api/backend")
      expect(b.zcodeBundled).toBe(true)
      expect(b.mode).toBe("zcode")
      expect(b.zcodeRunCmd).toEqual([join(s.dir, "_zcode", NODE), join(s.dir, "_zcode", "zcode.cjs")])
      // 启动命令指向的文件真的在:文件名写死成另一个平台的写法时,这一条就红
      expect(existsSync(b.zcodeRunCmd[0])).toBe(true)
      const h = await getJson(s, "/api/health")
      expect(h.backend).toBe("zcode")
      expect(h.zcode).toBe(true)
      expect(s.out()).toContain("底座 = ZCode,跳过本地引擎启动")
    } finally {
      await s.stop()
    }
  }, 60000)

  test("_zcode 里只有另一个平台的文件名:不认(不拿一个不存在的文件当底座)", async () => {
    const s = await startStudio({ prepare: withZcode(OTHER_NODE) })
    try {
      const b = await getJson(s, "/api/backend")
      expect(b.zcodeBundled).toBe(false)
      expect(b.mode).toBe("opencode")
      expect(b.zcodeRunCmd).toEqual(["zcode"])
      expect((await getJson(s, "/api/health")).backend).toBe("opencode")
    } finally {
      await s.stop()
    }
  }, 60000)
})

// ---------------------------------------------------------------- 规格 5:便携 Python 进的是子进程真正的 PATH

describe("Linux 版:便携 Python 目录进的是子进程真正的 PATH(规格 5)", () => {
  test("键名跟平台走(只有一个 PATH),分隔符跟平台走,便携 Python 排在最前面", async () => {
    // 「Python」只是个占位文件:boot() 只看它在不在,就把它所在的目录前置到 PATH
    const pyRel = WIN ? join("_py", "python.exe") : join("_py", "bin", "python3")
    // 假底座:把子进程环境里名字像 PATH 的变量原样打出来(stdin 读完了才退,不让管道半路断掉)
    const echoSrc = [
      "process.stdin.resume()",
      "process.stdin.on('end', () => {",
      "  const ks = Object.keys(process.env).filter((k) => k.toUpperCase() === 'PATH')",
      "  process.stdout.write(JSON.stringify(ks.map((k) => [k, process.env[k]])))",
      "})",
    ].join("\n")
    const s = await startStudio({
      prepare: (dir) => {
        seedApis(dir)
        mkdirSync(dirname(join(dir, pyRel)), { recursive: true })
        writeFileSync(join(dir, pyRel), "")
        writeFileSync(join(dir, "path-echo.js"), echoSrc, "utf8")
      },
      config: (dir) => ({ engineCmd: [process.execPath, join(dir, "path-echo.js"), "{stdin}"] }),
    })
    try {
      const r = await (await post(s, "/api/task", { text: "看看底座进程的 PATH", mode: "build" })).json() as Record<string, any>
      expect(r.ok, "任务没跑起来:" + String(r.error) + "\n" + s.out().slice(-1500)).toBe(true)
      const pairs = JSON.parse(String(r.reply)) as Array<[string, string]>
      // 只有一个:老写法在 Linux 上另起一个叫 Path 的变量,子进程真正的 PATH 根本没变
      expect(pairs.length, "子进程里名字像 PATH 的变量应当只有一个:" + JSON.stringify(pairs)).toBe(1)
      const [key, value] = pairs[0]
      expect(key.toUpperCase()).toBe("PATH")
      const pyDir = join(s.dir, WIN ? "_py" : join("_py", "bin"))
      expect(value.startsWith(pyDir + PATH_SEP), "PATH 应以便携 Python 的目录开头:" + value).toBe(true)
      // 原来的 PATH 跟在后面,没被冲掉(分隔符写错的话这里会粘成一段)
      expect(value.slice(pyDir.length + PATH_SEP.length).length).toBeGreaterThan(0)
    } finally {
      await s.stop()
    }
  }, 90000)
})

// ---------------------------------------------------------------- 规格 6:非 Windows 不做自更新

// Windows 上「开始更新」会真的下载并退出本进程,所以这两条只在非 Windows 上跑;Windows 那边的写法由下面的源码断言钉住
describe("Linux 版:自更新只检查、不安装(规格 6)", () => {
  test.skipIf(WIN)("runtime/update 里留着没装完的 pending.json:启动后什么都不做,服务照常活着", async () => {
    const s = await startStudio({
      prepare: (dir) => {
        // 照 Windows 上「下载并校验成功、安装链没跑成」留下的样子摆一份
        mkdirSync(join(dir, "runtime", "update"), { recursive: true })
        writeFileSync(join(dir, "runtime", "update", "payload.zip"), "PK\u0007\u0008demo")
        writeFileSync(join(dir, "runtime", "update", "pending.json"), JSON.stringify({
          version: "9.9.9", sha: "a".repeat(64), kind: "zip", verified: true, writtenAt: Date.now(),
        }), "utf8")
      },
    })
    try {
      const before = updateFiles(s)
      expect(before).toEqual(["payload.zip", "pending.json"])
      // 第一个请求进来 2.5 秒后才会去查断点续装:等过它,再看进程还在不在、有没有去装
      await sleep(4500)
      expect(await (await fetch(s.base + "/api/health")).json()).toHaveProperty("backend")
      expect(s.alive(), "resumePendingUpdate 不该让进程退出。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(updateFiles(s), "不该多出安装脚本,也不该动已有的文件").toEqual(before)
      expect(s.out()).not.toContain("重启安装流程")
    } finally {
      await s.stop()
    }
  }, 60000)

  test.skipIf(WIN)("点「开始更新」:不下载、不落盘、不退出,只回一句「Linux 版已暂停更新」(不引导下载)", async () => {
    const s = await startStudio()
    try {
      const idle = await getJson(s, "/api/update")
      expect(idle.ok).toBe(true)
      expect(idle.phase).toBe("idle")
      // 快照带 autoUpdate:false,前端据此只展示暂停说明、不给安装入口
      expect(idle.autoUpdate).toBe(false)
      const started = await post(s, "/api/update", { action: "start" })
      expect(started.status).toBe(200)
      // 页面是靠轮询看到结果的:照页面的样子等状态变成 error
      let snap: Record<string, any> = {}
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        snap = await getJson(s, "/api/update")
        if (snap.phase === "error") break
        await sleep(200)
      }
      expect(snap.phase, "输出:\n" + s.out().slice(-1500)).toBe("error")
      expect(snap.autoUpdate).toBe(false)
      expect(String(snap.error)).toContain("Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。")
      // 不再引导下载:发布页链接、Linux 的 tar.gz 与 Setup.exe 下载指引都不该出现
      const err = String(snap.error)
      for (const bad of ["发布页", "releases", "下载新的压缩包", "解压覆盖", "要下的是文件名里带 linux", ".tar.gz", "Setup.exe"]) {
        expect(err, "暂停更新文案不该引导下载:" + bad).not.toContain(bad)
      }
      // 没有下载、没有落盘:runtime/update 压根不该出现,更不会有 pending.json
      expect(existsSync(join(s.dir, "runtime", "update"))).toBe(false)
      expect(s.alive(), "拒装之后服务必须还在").toBe(true)
      expect((await getJson(s, "/api/health")).backend).toBeTruthy()
    } finally {
      await s.stop()
    }
  }, 60000)
})

// ---------------------------------------------------------------- 规格 3:开窗口(非 Windows 的回退路径)

// Windows 上开窗口是 cmd /c start,真会弹出浏览器,所以不在单测里跑;那边的写法由下面的源码断言钉住
describe("Linux 版:开窗口的回退路径不把服务带崩(规格 3)", () => {
  const FIXED = ["/snap/bin/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser"]

  /** 一个空目录当 PATH:里面没有浏览器,也没有 xdg-open。 */
  const emptyBin = (dir: string) => {
    const bin = join(dir, "fake-bin")
    mkdirSync(bin, { recursive: true })
    return bin
  }
  /** 让工坊只认 fake-bin 里的程序。必须是函数:对象写法 { PATH: bin } 在 prepare 之前就取值,bin 那时是空串(见 startStudio) */
  const onlyFakeBin = (dir: string) => ({ PATH: join(dir, "fake-bin") })
  /** 一个会一直开着的假浏览器(写法同下面「PATH 上有浏览器」那条):记下自己的 pid 和收到的参数,
   *  然后 exec 成随包运行时跑的一个空转脚本 —— pid 不变,按 pid 杀得到 */
  const livingFakeBrowser = (dir: string, file: string) => {
    const browserJs = join(dir, "fake-browser.js")
    const pidFile = join(dir, "browser-pid")
    const argsFile = join(dir, "browser-args")
    writeFileSync(browserJs, "setTimeout(() => process.exit(0), 120000)", "utf8")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, [
      "#!/bin/sh",
      `printf '%s\\n' "$$" > "${pidFile}"`,
      `printf '%s\\n' "$@" > "${argsFile}"`,
      `exec "${process.execPath}" "${browserJs}"`,
    ].join("\n"), { mode: 0o755 })
    return { pidFile, argsFile }
  }

  test.skipIf(WIN)("强制走系统浏览器、又找不到 xdg-open(精简桌面/WSL):日志里说清原因,服务照常活着,锁文件只写真找到的浏览器路径", async () => {
    const s = await startStudio({
      prepare: (dir) => { emptyBin(dir) },
      // openMode browser:不管机器上装没装浏览器都走「系统浏览器」这条回退
      config: { openBrowser: true, openMode: "browser" },
      env: onlyFakeBin,
      nowindow: false,
    })
    try {
      // 老写法在这里是 spawn("cmd") 找不到命令 → 没人接的 error 事件 → 进程退出;默认配置每次启动都会走到
      await sleep(4000)
      expect(s.alive(), "找不到打开命令不该让服务退出。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect((await fetch(s.base + "/api/health")).status).toBe(200)
      // 走的是「找不到命令」那条路(error 事件),不是「命令在、退出码非 0」那条:PATH 上只有那个空目录
      expect(s.out()).toContain("没能打开系统浏览器(找不到 xdg-open,或这个桌面没设默认浏览器)")
      expect(s.out()).not.toContain("没能打开系统浏览器(xdg-open 退出码")
      expect(s.out()).toContain(`请在终端里执行 xdg-open "${s.base}"`)
      // 回退不再静默(以前这一支一个字都不写):日志里说清为什么改用系统浏览器、地址是多少、关标签页不会退出工坊、怎么退出。
      // 原因照实际写,分两种。常见路径上有浏览器的机器(GitHub 的 runner 就有:LINUX_CHROMIUM_FILES 不看 PATH,这个用例拦不住)
      // 走到系统浏览器只可能是因为配置选了 openMode=browser——照实说;一台都没有(精简桌面/WSL)才说「没找到」,
      // 并教人想换回应用窗口该填什么
      const fixed = FIXED.find((p) => existsSync(p))
      if (fixed) {
        expect(s.out()).toContain(`配置 openMode=browser:用系统默认浏览器打开对话页: ${s.base}`)
        expect(s.out()).not.toContain("没找到能开工坊窗口的浏览器")
      } else {
        expect(s.out()).toContain(`没找到能开工坊窗口的浏览器,改用系统默认浏览器打开对话页: ${s.base}(没弹出来的话,把这个地址粘到浏览器里打开)`)
        expect(s.out()).toContain("把 browserExe 填成浏览器的完整路径,再重新打开工坊")
        // 没选 openMode=browser,原因就不许说成是配置选的
        expect(s.out()).not.toContain("配置 openMode=browser")
      }
      expect(s.out()).toContain("关掉浏览器标签页不会退出它;要退出:先等手头的任务做完,再在终端里运行 pkill -f wb-studio.mjs")
      // 锁文件照写(没准是上次异常退出留下的),但浏览器路径只在真找到时才写
      const lock = readFileSync(join(s.dir, "runtime", "studio.lock"), "utf8")
      expect(lock).toBe(fixed || "")
    } finally {
      await s.stop()
    }
  }, 60000)

  test.skipIf(WIN)("浏览器文件在、但没有执行位(起不来):日志里说一声并改用系统浏览器,只打开一次;锁文件改回空串(评审 M1、L2)", async () => {
    let bin = ""
    let openLog = ""
    const s = await startStudio({
      prepare: (d) => {
        bin = emptyBin(d)
        openLog = join(d, "xdg-open.log")
        // 浏览器文件在 PATH 上,但没有执行位:findChromium 找得到,spawn 起不来(缺系统库、文件坏了也是同一条路)
        const chrome = join(bin, "chromium")
        writeFileSync(chrome, "#!/bin/sh\nexit 0\n", "utf8")
        chmodSync(chrome, 0o644)
        // 假的 xdg-open:记下让它打开的地址,正常退出。PATH 上只有它和那个起不来的浏览器
        const xdg = join(bin, "xdg-open")
        writeFileSync(xdg, `#!/bin/sh\nprintf '%s\\n' "$1" >> "${openLog}"\nexit 0\n`, "utf8")
        chmodSync(xdg, 0o755)
      },
      config: { openBrowser: true, openMode: "app" },
      env: onlyFakeBin,
      nowindow: false,
    })
    try {
      // 老写法在这里是没人接的 error 事件 → 进程退出;现在说一声,改用系统浏览器
      expect(await waitOut(s, /内置窗口起不来\(/), "浏览器起不来时应当在日志里说一声。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(s.out()).toContain("改用系统浏览器")
      // 再等过「窗口开了 8 秒内就退出」的判定时间:起不来的进程有的运行时会补发 exit,不拦会开第二次
      await sleep(9500)
      expect(s.alive(), "浏览器起不来不该让服务退出。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect((await fetch(s.base + "/api/health")).status).toBe(200)
      // 系统浏览器只被打开一次,开的就是对话页
      expect(existsSync(openLog), "没有改用系统浏览器。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(readFileSync(openLog, "utf8").split("\n").filter(Boolean)).toEqual([s.base])
      // 锁文件里原本写的是这个起不来的浏览器:改回空串,启动脚本下次见到空串会改用系统浏览器
      expect(readFileSync(join(s.dir, "runtime", "studio.lock"), "utf8")).toBe("")
    } finally {
      await s.stop()
    }
  }, 90000)

  test.skipIf(WIN)("xdg-open 在、但没把浏览器开起来(退出码非 0):日志里说一声该手动打开哪里;「在文件管理器里定位」同样(评审 L1)", async () => {
    let bin = ""
    let argsLog = ""
    const s = await startStudio({
      prepare: (d) => {
        bin = emptyBin(d)
        argsLog = join(d, "xdg-open-args.log")
        // 假的 xdg-open:记下参数,照「这个桌面没设默认浏览器」的样子以非 0 退出 —— 不报错,只是退出码非 0
        const xdg = join(bin, "xdg-open")
        writeFileSync(xdg, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${argsLog}"\nexit 3\n`, "utf8")
        chmodSync(xdg, 0o755)
        writeFileSync(join(d, "workspace", "hello.txt"), "hi", "utf8")
      },
      config: { openBrowser: true, openMode: "browser" },
      env: onlyFakeBin,
      nowindow: false,
    })
    try {
      expect(await waitOut(s, /没能打开系统浏览器\(xdg-open 退出码 3/), "xdg-open 退出码非 0 时应当在日志里说一声。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(s.out()).toContain(`请在终端里执行 xdg-open "${s.base}"`)
      // 「在文件管理器里定位」:文件管理器调不起来不算失败(文件确实在),应照常 200,日志里说一声
      const r = await post(s, "/api/reveal", { path: "hello.txt" })
      expect(r.status).toBe(200)
      expect(await r.json()).toMatchObject({ ok: true })
      expect(await waitOut(s, /没能打开文件管理器/)).toBe(true)
      const args = readFileSync(argsLog, "utf8").trimEnd().split("\n")
      // 两次调用:第一次开对话页,第二次定位文件所在文件夹
      expect(args[0]).toBe(s.base)
      expect(args[1].endsWith("/workspace"), "应当去打开文件所在的文件夹:" + args[1]).toBe(true)
      expect(s.out()).toContain(`请手动打开 ${args[1]}/hello.txt`)
      // 各说一次,不多不少;服务照常活着
      expect(s.out().match(/没能打开系统浏览器/g)?.length).toBe(1)
      expect(s.out().match(/没能打开文件管理器/g)?.length).toBe(1)
      expect(s.alive()).toBe(true)
      expect((await fetch(s.base + "/api/health")).status).toBe(200)
    } finally {
      await s.stop()
    }
  }, 60000)

  test.skipIf(WIN)("PATH 上有浏览器:锁文件写它的路径,带 --app= 启动;窗口进程退出后工坊跟着安全退出", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wbstudio-xplat-browser-"))
    let bin = ""
    let browserPid = 0
    // 假浏览器:记下自己的 pid 和收到的参数,然后一直「开着」。PATH 上只有它自己,所以不能用到别处的命令:
    // 记完就 exec 成随包运行时跑的一个空转脚本 —— pid 不变,按 pid 杀得到
    const browserJs = join(dir, "fake-browser.js")
    writeFileSync(browserJs, "setTimeout(() => process.exit(0), 120000)", "utf8")
    const fake = [
      "#!/bin/sh",
      `printf '%s\\n' "$$" > "${join(dir, "browser-pid")}"`,
      `printf '%s\\n' "$@" > "${join(dir, "browser-args")}"`,
      `exec "${process.execPath}" "${browserJs}"`,
    ].join("\n")
    const s = await startStudio({
      prepare: (d) => {
        bin = emptyBin(d)
        writeFileSync(join(bin, "chromium"), fake, "utf8")
        chmodSync(join(bin, "chromium"), 0o755)
      },
      config: { openBrowser: true, openMode: "app" },
      env: onlyFakeBin,
      nowindow: false,
    })
    try {
      const argsFile = join(dir, "browser-args")
      const deadline = Date.now() + 15000
      while (!existsSync(argsFile) && Date.now() < deadline) await sleep(50)
      expect(existsSync(argsFile), "假浏览器没被拉起来。输出:\n" + s.out().slice(-1500)).toBe(true)
      const args = readFileSync(argsFile, "utf8").split("\n")
      expect(args).toContain(`--app=${s.base}`)
      expect(args.some((a) => a.startsWith("--user-data-dir="))).toBe(true)
      expect(readFileSync(join(s.dir, "runtime", "studio.lock"), "utf8")).toBe(join(bin, "chromium"))
      browserPid = Number(readFileSync(join(dir, "browser-pid"), "utf8").trim())

      // 「窗口开了 8 秒内就退出」算启动失败(不走退出流程),所以要等过这 8 秒再关窗
      await sleep(9500)
      expect(s.alive()).toBe(true)
      // 开始服务时记下自己的进程号与启动时间(安装器更新时只停这一个进程)
      const pidText = readFileSync(join(s.dir, "runtime", "studio.pid"), "utf8").trim().split(/\s+/)
      expect(pidText[0]).toBe(String(s.proc.pid))
      expect(Number.isFinite(Number(pidText[1])), "第二个字段是启动时间").toBe(true)
      process.kill(browserPid, "SIGKILL")
      const exitDeadline = Date.now() + 8000
      while (s.alive() && Date.now() < exitDeadline) await sleep(100)
      expect(s.alive(), "窗口关了工坊应该跟着退出").toBe(false)
      expect(s.proc.exitCode).toBe(0)
      expect(s.out()).toContain("工坊窗口已关闭,正在安全退出")
      expect(existsSync(join(s.dir, "runtime", "studio.lock")), "退出时要把锁文件清掉").toBe(false)
      expect(existsSync(join(s.dir, "runtime", "studio.pid")), "正常退出时要把自己的进程号摘掉").toBe(false)
      browserPid = 0 // 已经收掉了
    } finally {
      if (browserPid) { try { process.kill(browserPid, "SIGKILL") } catch { /* 已经没了 */ } }
      await s.stop()
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 只是收尾 */ }
    }
  }, 90000)

  test.skipIf(WIN)("配置 browserExe 指向包里的浏览器(相对路径):不再自动找,就用它开窗口;锁文件、--app= 参数、日志里都是它的路径", async () => {
    let autoLog = ""
    let custom = ""
    let handle = { pidFile: "", argsFile: "" }
    let browserPid = 0
    const s = await startStudio({
      prepare: (d) => {
        // PATH 上放一个「自动找得到」的浏览器:browserExe 生效的话不该轮到它(它被拉起就会留下记号)。
        // 记号用 shell 内建的重定向写:它的 PATH 上只有 fake-bin,调不了 touch
        autoLog = join(d, "auto-found.log")
        writeFileSync(join(emptyBin(d), "chromium"), `#!/bin/sh\n: > "${autoLog}"\nexit 0\n`, { mode: 0o755 })
        custom = join(d, "_bin", "my-browser")
        handle = livingFakeBrowser(d, custom)
      },
      config: { openBrowser: true, openMode: "app", browserExe: "./_bin/my-browser" },
      env: onlyFakeBin,
      nowindow: false,
    })
    try {
      const deadline = Date.now() + 15000
      while (!existsSync(handle.argsFile) && Date.now() < deadline) await sleep(50)
      expect(existsSync(handle.argsFile), "browserExe 指的浏览器没被拉起来。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(readFileSync(handle.argsFile, "utf8").split("\n")).toContain(`--app=${s.base}`)
      // 相对路径按包根解析:锁文件里写的是解析后的绝对路径(start.sh 下次照它重开窗口)
      expect(readFileSync(join(s.dir, "runtime", "studio.lock"), "utf8")).toBe(custom)
      // 日志直接写出可执行文件的完整路径,没有「文件不在」的提醒
      expect(await waitOut(s, /内置窗口: /), "日志里应当写出用的是哪个浏览器。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(s.out()).toContain(`内置窗口: ${custom}`)
      expect(s.out()).not.toContain("browserExe 指的文件不在")
      // 自动找的那条路没走:PATH 上的 chromium 没被拉起
      expect(existsSync(autoLog), "browserExe 生效时不该再去自动找浏览器").toBe(false)
      browserPid = Number(readFileSync(handle.pidFile, "utf8").trim())
      expect(s.alive()).toBe(true)
    } finally {
      if (browserPid) { try { process.kill(browserPid, "SIGKILL") } catch { /* 已经没了 */ } }
      await s.stop()
    }
  }, 60000)

  test.skipIf(WIN)("配置 browserExe 指的文件不在:日志里提醒一句(带上填的路径),照常按常见位置找——PATH 上的浏览器照常拿来开窗口", async () => {
    let bin = ""
    let handle = { pidFile: "", argsFile: "" }
    let browserPid = 0
    const s = await startStudio({
      prepare: (d) => {
        bin = emptyBin(d)
        // PATH 上的浏览器有执行位、起得来:按常见位置找时轮得到它
        handle = livingFakeBrowser(d, join(bin, "chromium"))
      },
      config: { openBrowser: true, openMode: "app", browserExe: "./_bin/no-such-browser" },
      env: onlyFakeBin,
      nowindow: false,
    })
    try {
      expect(await waitOut(s, /browserExe 指的文件不在:/), "browserExe 指的文件不在时应当在日志里说一声。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(s.out()).toContain(`配置里的 browserExe 指的文件不在:${join(s.dir, "_bin", "no-such-browser")}`)
      expect(s.out()).toContain("这次先按常见安装位置找浏览器")
      // 回退到常见位置:PATH 上那个浏览器被拿来开窗口,锁文件与日志里都是它
      expect(await waitOut(s, /内置窗口: /), "没回退到常见位置上的浏览器。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(s.out()).toContain(`内置窗口: ${join(bin, "chromium")}`)
      const deadline = Date.now() + 10000
      while (!existsSync(handle.argsFile) && Date.now() < deadline) await sleep(50)
      expect(existsSync(handle.argsFile), "PATH 上的浏览器没被拉起来。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(readFileSync(handle.argsFile, "utf8").split("\n")).toContain(`--app=${s.base}`)
      expect(readFileSync(join(s.dir, "runtime", "studio.lock"), "utf8")).toBe(join(bin, "chromium"))
      browserPid = Number(readFileSync(handle.pidFile, "utf8").trim())
    } finally {
      if (browserPid) { try { process.kill(browserPid, "SIGKILL") } catch { /* 已经没了 */ } }
      await s.stop()
    }
  }, 60000)

  test.skipIf(WIN)("配置 openMode=browser、机器上也有浏览器:照实用系统浏览器,日志里说原因是配置选的(不说「没找到」)", async () => {
    let openLog = ""
    const s = await startStudio({
      prepare: (d) => {
        const bin = emptyBin(d)
        openLog = join(d, "xdg-open.log")
        // PATH 上有浏览器,findChromium 找得到它;openMode=browser 时不拿它开窗口,只该调 xdg-open
        writeFileSync(join(bin, "chromium"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
        writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$1" >> "${openLog}"\nexit 0\n`, { mode: 0o755 })
      },
      config: { openBrowser: true, openMode: "browser" },
      env: onlyFakeBin,
      nowindow: false,
    })
    try {
      expect(await waitOut(s, /配置 openMode=browser:/), "应当说明是配置选了系统浏览器。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(s.out()).toContain(`配置 openMode=browser:用系统默认浏览器打开对话页: ${s.base}`)
      expect(s.out()).toContain("关掉浏览器标签页不会退出它")
      expect(s.out()).not.toContain("没找到能开工坊窗口的浏览器")
      expect(s.out()).not.toContain("内置窗口")
      // 只调了一次 xdg-open,开的就是对话页;没把那个浏览器当应用窗口拉起
      expect(existsSync(openLog), "没有改用系统浏览器。输出:\n" + s.out().slice(-1500)).toBe(true)
      expect(readFileSync(openLog, "utf8").split("\n").filter(Boolean)).toEqual([s.base])
      expect(s.alive()).toBe(true)
    } finally {
      await s.stop()
    }
  }, 60000)
})

// ---------------------------------------------------------------- 帮助卡片:只在一个平台上成立的话跟着平台走

// ❓ 帮助卡片(HELP_DOC)里有两句是只对 Windows 成立的:「试运行沙箱」里关于 venv 的那半句(v1.2.87 起 Windows 新安装的工坊
// 自带的 Python 也能建 venv,那半句改成以面板的探测为准;更早的安装可能不能,所以不说死);双击 start.cmd 之后窗口没出现要看记事本、查杀毒软件。
// 服务端按所在平台取值(页面脚本自己不判断)。这条在两个平台上都跑:Windows 上验现在的那句逐字在,别的平台上验换成那边成立的说法
describe("Linux 版:❓ 帮助卡片里只在一个平台上成立的话跟着平台走", () => {
  test("真的起一个实例,看它发出来的页面里那两句", async () => {
    // 没配模型服务时首页是引导页(SETUP_PAGE),帮助卡片在正式页面(PAGE)里:先种一套 API
    const s = await startStudio({ prepare: (dir) => seedApis(dir) })
    try {
      const html = await (await fetch(s.base + "/")).text()
      const i = html.indexOf("const HELP_DOC=[")
      expect(i, "页面里找不到 HELP_DOC").toBeGreaterThanOrEqual(0)
      const help = html.slice(i, html.indexOf("const helpModal=", i))
      if (WIN) {
        // Windows:两句逐字都在(连页面脚本里 runtime\\studio.log 的转义一起)
        expect(help).toContain("工坊自带的 Python 能不能用来装依赖,以面板为准(v1.2.87 起新安装的工坊能;更早安装、后来只升级的工坊不一定能):面板在「装依赖」那一行的位置写明原因、不给这条命令时,装一个完整版的 Python(带 venv)或者 uv;用完整版 Python 的话,在工坊文件夹里新建 wb-studio.config.json,写 {\"sandboxPython\": \"C:/完整版 Python 的安装文件夹/python.exe\"}(路径换成你的),保存后重新打开工坊。")
        expect(help, "v1.2.87 起随运行时包装的 Python 带 venv,不许再说它没有").not.toContain("工坊自带的 Python 没有 venv")
        expect(help).toContain("'双击后窗口一闪而过 / 没出现:用记事本打开工坊文件夹里的 runtime\\\\studio.log,翻到最后几行——有报错就照着改(常见:杀毒软件拦截、N.E.K.O 路径不对);连 studio.log 都没有,多半被杀毒软件拦了,把整个工坊文件夹加入白名单再试一次。'")
        expect(help).not.toContain("./start.sh")
        expect(help).not.toContain("Linux 首装包")
      } else {
        // 别的平台:首装包自带的 Python 带 venv,以面板的探测为准(不说死);启动脚本是在终端里运行的 ./start.sh
        expect(help).toContain("Linux 首装包自带的 Python 带 venv,可以直接用;万一不能用,面板会在「装依赖」那一行的位置写明原因、不给这条命令,这时在工坊文件夹里新建或打开 wb-studio.config.json,在 sandboxPython 里填一个带 venv 的 Python 的路径。")
        expect(help).toContain("'运行 ./start.sh 之后窗口没出现:在终端里再运行一次 ./start.sh,看它打印什么;日志在工坊文件夹里的 runtime/studio.log,")
        // 只在 Windows 上成立的两样不许出现:「用记事本打开」、杀毒软件。「没有 venv」哪边都不该再说(能不能用以面板的探测为准)
        expect(help).not.toContain("用记事本打开")
        expect(help).not.toContain("杀毒软件")
        expect(help).not.toContain("没有 venv")
      }
    } finally {
      await s.stop()
    }
  }, 60000)
})

// ---------------------------------------------------------------- 源码断言:Windows 的分支原样,别的平台各就各位

describe("源码断言:每处改动在 Windows 上走的还是原来的分支", () => {
  const src = readFileSync(join(ROOT, "wb-studio.mjs"), "utf8")
  // 拆分 #23:两个页面模板在 src/studio/pages/,内置更新在 src/studio/update.mjs;服务端其余部分仍在 wb-studio.mjs
  const pageSrc = readFileSync(join(ROOT, "src", "studio", "pages", "main-page.mjs"), "utf8")
  const updateSrc = readFileSync(join(ROOT, "src", "studio", "update.mjs"), "utf8")
  const betweenIn = (text: string, from: string, to: string) => {
    const i = text.indexOf(from)
    expect(i, "找不到:" + from).toBeGreaterThanOrEqual(0)
    const j = text.indexOf(to, i + from.length)
    expect(j, "找不到:" + to).toBeGreaterThan(i)
    return text.slice(i, j)
  }
  const between = (from: string, to: string) => betweenIn(src, from, to)

  test("规格 1:随包 node 的文件名按平台取,Windows 仍是 node.exe", () => {
    expect(src).toContain('const ZCODE_NODE = join(ZCODE_DIR, process.platform === "win32" ? "node.exe" : "node")')
    // 模块级的探测与每次取启动命令的那一处,用的都是同一个按平台取的路径
    expect(src).toContain("const BUNDLED_ZCODE = existsSync(ZCODE_NODE) && existsSync(join(ZCODE_DIR, \"zcode.cjs\"))")
    const fn = between("function bundledZcode()", "/** 实际启动命令")
    expect(fn).toContain("const exe = ZCODE_NODE")
    expect(fn).toContain("{ exe, cjs }")
    // 不许再有一处写死的 node.exe
    expect(src).not.toContain('join(ZCODE_DIR, "node.exe")')
  })

  test("规格 2:引擎的体积自检只在 Windows 上卡;两处引导文案按平台出", () => {
    expect(src).toContain('if (process.platform === "win32" && st.size < 100 * 1024 * 1024) {')
    const ensure = between("async function ensureEngine()", "/** 停掉自己拉起的引擎")
    // Windows 的几句:v1.2.89 起安装包自带引擎(用户 2026-12-08 定「全放进 exe」),先讲「重新运行安装器即可补上、默认底座不靠它」,
    // 再把被杀软删了、想用自备的那一份这两个原因留作第 ②③ 条;不许再说「安装包不带引擎」
    expect(ensure).toContain("找不到引擎程序 _engine\\\\opencode-cli.exe。常见原因:")
    expect(ensure).toContain("①安装时没装上——v1.2.89 起安装包自带 OpenCode 引擎,重新运行一次 N.E.K.O.PluginWorkshop-Setup.exe 即可补上")
    expect(ensure).toContain("(默认用随包的 ZCode 底座,没有它也能用)")
    expect(ensure).toContain("检查杀毒软件是否删除了 _engine\\\\opencode-cli.exe")
    expect(ensure, "Windows 分支不许再说「安装包不带引擎」").not.toContain("①安装包不带")
    expect(ensure, "注释里不许把事实写反").not.toContain("Windows:引擎随包")
    // 别的平台的那两句:指向 start.sh 与自备引擎,不提 Windows 才有的那两样
    const i = ensure.indexOf(": `找不到引擎程序 _engine/opencode-cli")
    expect(i).toBeGreaterThan(0)
    const linux = ensure.slice(i, ensure.indexOf("start.sh`,", i) + "start.sh`,".length)
    expect(linux).toContain("_engine/opencode-cli")
    expect(linux).toContain("start.sh")
    expect(linux).not.toContain("杀毒")
    expect(linux).not.toContain("start.cmd")
    expect(linux).not.toContain("双击")
    expect(ensure).toContain(': "引擎程序不存在或跑不起来:Linux 版安装包不带 OpenCode 引擎')
  })

  test("规格 4:引擎在非 Windows 上单独起进程组;stopEngine 的 Windows 分支原样,别的平台给整组发 SIGTERM、3 秒没退再补 SIGKILL", () => {
    expect(src).toContain('const ENGINE_DETACHED = process.platform !== "win32"')
    expect(src.match(/detached: ENGINE_DETACHED/g)?.length, "引擎的两种起法都要带").toBe(2)
    const stop = between("function stopEngine()", "// 引擎配置已更新但引擎尚未带新配置重启")
    expect(stop).toContain('if (process.platform === "win32") {')
    expect(stop).toContain("engineChild.kill()")
    expect(stop).toContain('spawn("taskkill", ["/F", "/PID", String(engineChild.pid), "/T"], { stdio: "ignore" })')
    expect(stop).toContain('.on("error"')
    expect(stop).toContain('process.kill(-engineChild.pid, "SIGTERM")')
    // 别的平台:SIGTERM 之后 3 秒还没退就给整组补 SIGKILL(定时器不挂在事件循环上,不拖着工坊退出)
    expect(stop).toContain('process.kill(-dying.pid, "SIGKILL")')
    expect(stop).toContain("}, 3000)")
    expect(stop).toContain("killer.unref?.()")
    // 补刀只在别的平台上:Windows 分支(到「其它平台」那句注释为止)里没有 SIGKILL
    const winBranch = stop.slice(0, stop.indexOf("// 其它平台:引擎是单独起的一个进程组"))
    expect(winBranch.length).toBeGreaterThan(0)
    expect(winBranch).not.toContain("SIGKILL")
  })

  test("规格 3:findChromium 在非 Windows 上按次序找 PATH 上的命令与固定路径;Windows 原有的六个候选原样;回退的两种打开方式都挂着 error 监听", () => {
    expect(src).toContain('const LINUX_CHROMIUM_CMDS = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"]')
    expect(src).toContain('const LINUX_CHROMIUM_FILES = ["/snap/bin/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser"]')
    const find = between("function findChromium()", "function openSystemBrowser(")
    expect(find).toContain('if (process.platform !== "win32") {')
    expect(find.indexOf("LINUX_CHROMIUM_CMDS")).toBeLessThan(find.indexOf("LINUX_CHROMIUM_FILES"))
    expect(find).toContain("return null")
    // Windows 的六个候选一个不少
    for (const c of ["Program Files (x86)\\\\Microsoft\\\\Edge\\\\Application\\\\msedge.exe", "Program Files\\\\Microsoft\\\\Edge\\\\Application\\\\msedge.exe",
      '"Microsoft", "Edge", "Application", "msedge.exe"', "Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe",
      "Program Files (x86)\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe", '"Google", "Chrome", "Application", "chrome.exe"']) {
      expect(find, "缺候选:" + c).toContain(c)
    }
    const open = between("function openSystemBrowser(", "function openWorkshopWindow(")
    expect(open).toContain('spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", shell: false })')
    expect(open).toContain('spawn("xdg-open", [url], { stdio: "ignore", shell: false })')
    expect(open).toContain('child.on("error"')
    // 命令在、但没把浏览器调起来(xdg-open 退出码非 0)时也说一声;只挂在别的平台上,Windows 的 cmd /c start 不看退出码
    expect(open).toContain('if (process.platform !== "win32") {')
    expect(open).toContain('child.on("exit", (code, signal) => {')
    expect(open).toContain("if (code === 0) return")
    // 三处回退(浏览器起不来、窗口 8 秒内就退、压根没找到浏览器)都走 openSystemBrowser,连同定义共四处;
    // studio 里不再有裸的 cmd /c start
    expect(src.match(/openSystemBrowser\(url\)/g)?.length, "定义一处 + 回退三处").toBe(4)
    expect(src.match(/spawn\("cmd", \["\/c", "start"/g)?.length).toBe(1)
    // 「在文件管理器里定位」那两处(别的平台才走)同样挂着 error 监听:没装 xdg-open 的机器上点了不该把服务带崩;
    // 退出码非 0(没调起文件管理器)也要说一声。每处 spawn 占一行,监听挂在它后面两行里
    const lines = src.split("\n")
    const reveals = lines.map((l, i) => (l.includes('spawn("xdg-open", [dirname(full)]') || l.includes('spawn("open", ["-R"') ? lines.slice(i, i + 3).join("\n") : "")).filter(Boolean)
    expect(reveals.length).toBe(2)
    for (const chunk of reveals) {
      expect(chunk, "找不到打开命令时只发 error 事件,必须有人接:" + chunk.trim()).toContain('.on("error"')
      expect(chunk, "退出码非 0 时要在日志里说一声:" + chunk.trim()).toContain('.on("exit"')
    }
    // 浏览器本身起不来(没有可执行权限等)也只发 error 事件
    const openWin = between("function openWorkshopWindow(", "boot()")
    expect(openWin).toContain('child.on("error", (e) => {')
    expect(openWin).toContain("if (spawnFailed) return")
    // 找不到浏览器时锁文件写空串;浏览器起不来时把已经写进去的路径改回空串(启动脚本下次见到空串会改走系统浏览器:
    // start.sh 对空串、失效路径都这样处理,start.cmd 现在同样)——两个平台一起改,不分 Windows
    expect(openWin).toContain('writeFileSync(STUDIO_LOCK, exe || "", "utf8")')
    expect(openWin).toContain('try { writeFileSync(STUDIO_LOCK, "", "utf8") } catch {}')
    expect(openWin).not.toContain('if (process.platform !== "win32") { try { writeFileSync(STUDIO_LOCK')
  })

  /** 把 findChromium 的函数体原文抠出来,换上桩再跑。
   *  wb-studio.mjs 顶层直接 boot(),import 不了;Windows 上又不能真开窗口(会弹出浏览器),所以「选中了哪个浏览器」
   *  在两个平台上只能这样验:函数体是仓库里那一份原文,桩只替换它读到的外部东西(平台、哪些文件在、PATH、配置)。 */
  function runFindChromium(o: {
    platform: "win32" | "linux"
    browserExe?: string
    /** 这些路径当作「存在」(不分大小写) */
    exists?: string[]
    /** PATH 上找得到的命令名 */
    onPath?: string[]
    localAppData?: string
  }): { found: string | null; warned: string[] } {
    const warned: string[] = []
    const exists = new Set((o.exists || []).map((p) => p.toLowerCase()))
    const onPath = new Set(o.onPath || [])
    const found = new Function(
      "process", "existsSync", "findOnPath", "join", "config", "console", "LINUX_CHROMIUM_CMDS", "LINUX_CHROMIUM_FILES",
      between("function findChromium()", "function openSystemBrowser(") + "\nreturn findChromium()",
    )(
      { platform: o.platform, env: { LOCALAPPDATA: o.localAppData || "" } },
      (p: string) => exists.has(String(p).toLowerCase()),
      (name: string) => (onPath.has(name) ? join("/fake-bin", name) : null),
      join,
      { browserExe: o.browserExe ?? "" },
      { warn: (m: string) => { warned.push(String(m)) } },
      ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"],
      ["/snap/bin/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser"],
    ) as string | null
    return { found, warned }
  }
  type FindOpts = Parameters<typeof runFindChromium>[0]
  // Windows 上各个浏览器的位置。LOCALAPPDATA 下那几个用 join 算:被测函数也用 join,两个平台上算出来的一样
  const WIN_LA = "/fake-LOCALAPPDATA"
  const WIN_CENT = "C:\\Program Files\\CentBrowser\\Application\\chrome.exe"
  const WIN_EDGE_X86 = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
  const WIN_CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  const WIN_BRAVE = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"
  const WIN_BRAVE_LA = join(WIN_LA, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
  const WIN_VIVALDI = "C:\\Program Files\\Vivaldi\\Application\\vivaldi.exe"
  const WIN_VIVALDI_LA = join(WIN_LA, "Vivaldi", "Application", "vivaldi.exe")
  const WIN_CHROMIUM = "C:\\Program Files\\Chromium\\Application\\chrome.exe"
  const WIN_CHROMIUM_X86 = "C:\\Program Files (x86)\\Chromium\\Application\\chrome.exe"
  const WIN_CHROMIUM_LA = join(WIN_LA, "Chromium", "Application", "chrome.exe")

  test("规格 3 续:findChromium 先看配置里的 browserExe(两个平台都认),再按平台找;Windows 在 Edge/Chrome 之后还认 CentBrowser、Brave、Vivaldi、Chromium 的常见安装位置", () => {
    const find = between("function findChromium()", "function openSystemBrowser(")
    // browserExe 的判断排在平台分支之前;文件不在只提醒一句、不 return,接着往下找
    expect(find).toContain('const custom = String(config.browserExe || "").trim()')
    expect(find.indexOf("config.browserExe")).toBeLessThan(find.indexOf('if (process.platform !== "win32") {'))
    expect(find).toContain("if (existsSync(custom)) return custom")
    expect(find).toContain("配置里的 browserExe 指的文件不在:")
    expect(find).toContain("这次先按常见安装位置找浏览器")
    // 新候选都排在原有六个之后,彼此也按这个次序(装了好几个时取排在前面的)
    const order = [
      '"Google", "Chrome", "Application", "chrome.exe"',   // 原有六个的最后一个
      "Program Files\\\\CentBrowser\\\\Application\\\\chrome.exe",
      "Program Files\\\\BraveSoftware\\\\Brave-Browser\\\\Application\\\\brave.exe",
      '"BraveSoftware", "Brave-Browser", "Application", "brave.exe"',
      "Program Files\\\\Vivaldi\\\\Application\\\\vivaldi.exe",
      '"Vivaldi", "Application", "vivaldi.exe"',
      "Program Files\\\\Chromium\\\\Application\\\\chrome.exe",
      "Program Files (x86)\\\\Chromium\\\\Application\\\\chrome.exe",
      '"Chromium", "Application", "chrome.exe"',
    ]
    let at = -1
    for (const piece of order) {
      expect(find, "缺候选:" + piece).toContain(piece)
      const i = find.indexOf(piece)
      expect(i, "次序不对:" + piece).toBeGreaterThan(at)
      at = i
    }
  })

  test("findChromium 在桩里跑(Windows):按次序取第一个在的,Edge/Chrome 仍最优先;只有 CentBrowser 的机器(没装 Edge/Chrome)现在也找得到;一个都没有返回 null", () => {
    const win = (o: FindOpts) => runFindChromium({ platform: "win32", localAppData: WIN_LA, ...o })
    // 一个都没有:返回 null(由 openWorkshopWindow 退回系统浏览器),这里不多说一句
    expect(win({})).toEqual({ found: null, warned: [] })
    // 只有 CentBrowser —— 发现问题的那台机器。以前只认 Edge/Chrome 的六个位置,只能退回系统浏览器
    expect(win({ exists: [WIN_CENT] }).found).toBe(WIN_CENT)
    // Edge / Chrome 仍然优先
    expect(win({ exists: [WIN_CENT, WIN_CHROME] }).found).toBe(WIN_CHROME)
    expect(win({ exists: [WIN_CENT, WIN_CHROME, WIN_EDGE_X86] }).found).toBe(WIN_EDGE_X86)
    // 装了好几个:按候选的次序取
    expect(win({ exists: [WIN_VIVALDI, WIN_BRAVE_LA, WIN_CENT] }).found).toBe(WIN_CENT)
    expect(win({ exists: [WIN_VIVALDI, WIN_BRAVE_LA] }).found).toBe(WIN_BRAVE_LA)
    // Program Files、Program Files (x86)、当前用户目录(LOCALAPPDATA)下的位置都认
    for (const p of [WIN_BRAVE, WIN_BRAVE_LA, WIN_VIVALDI, WIN_VIVALDI_LA, WIN_CHROMIUM, WIN_CHROMIUM_X86, WIN_CHROMIUM_LA]) {
      expect(win({ exists: [p] }).found, p).toBe(p)
    }
  })

  test("findChromium 在桩里跑:配置 browserExe 指的文件在就用它,不再自动找;不在就提醒一句(带上填的路径),照常找", () => {
    const win = (o: FindOpts) => runFindChromium({ platform: "win32", localAppData: WIN_LA, ...o })
    const custom = join("D:", "Tools", "my-browser.exe")
    // 在:直接返回它,连一句多余的话都没有 —— 常见位置上有 Edge、CentBrowser 也不看
    expect(win({ browserExe: custom, exists: [custom, WIN_EDGE_X86, WIN_CENT] })).toEqual({ found: custom, warned: [] })
    // 两头的空白不算数(从别处抄路径常带上空格)
    expect(win({ browserExe: "  " + custom + " ", exists: [custom] }).found).toBe(custom)
    // 不在:提醒里带上填的路径,然后照常按常见位置找
    const miss = win({ browserExe: custom, exists: [WIN_CENT] })
    expect(miss.found).toBe(WIN_CENT)
    expect(miss.warned.length).toBe(1)
    expect(miss.warned[0]).toContain("配置里的 browserExe 指的文件不在:" + custom)
    expect(miss.warned[0]).toContain("这次先按常见安装位置找浏览器")
    // 不在、别处也没有:返回 null(由 openWorkshopWindow 退回系统浏览器并说明原因),提醒照样有
    expect(win({ browserExe: custom }).found).toBeNull()
    expect(win({ browserExe: custom }).warned.length).toBe(1)
    // 只填了空白 = 没填:不提醒
    expect(win({ browserExe: "   " })).toEqual({ found: null, warned: [] })
    // 非 Windows 上同样认它:在就用;不在就提醒一句并回到 PATH 上的命令
    const nix = (o: FindOpts) => runFindChromium({ platform: "linux", ...o })
    expect(nix({ browserExe: custom, exists: [custom], onPath: ["chromium"] })).toEqual({ found: custom, warned: [] })
    const nixMiss = nix({ browserExe: custom, onPath: ["google-chrome-stable", "chromium"] })
    expect(nixMiss.found).toBe(join("/fake-bin", "google-chrome-stable"))
    expect(nixMiss.warned.length).toBe(1)
    // 非 Windows 上不受 Windows 候选的影响:那些路径「在」也不认
    expect(nix({ exists: [WIN_CENT, WIN_EDGE_X86] })).toEqual({ found: null, warned: [] })
    expect(nix({ exists: [WIN_CENT], onPath: ["brave-browser"] }).found).toBe(join("/fake-bin", "brave-browser"))
  })

  test("规格 3 续:退回系统浏览器时日志里说清原因、地址、关标签页不会退出、怎么换回应用窗口(以前这一支一个字都不写);开应用窗口时写出用的是哪个浏览器", () => {
    const openWin = between("function openWorkshopWindow(", "boot()")
    const fallback = openWin.slice(openWin.indexOf("} else {"))
    expect(fallback.length, "找不到退回系统浏览器的那一支").toBeGreaterThan(0)
    expect(fallback).toContain("改用系统默认浏览器打开对话页: ${url}")
    expect(fallback).toContain("关掉浏览器标签页不会退出它")
    expect(fallback).toContain("把 browserExe 填成浏览器的完整路径")
    // 先说明、再打开:打开失败时日志里已经有地址了
    expect(fallback).toContain("openSystemBrowser(url)")
    expect(fallback.indexOf("改用系统默认浏览器打开对话页")).toBeLessThan(fallback.indexOf("openSystemBrowser(url)"))
    // 退出的办法按平台给,都按实际写:Windows 的工坊是 bun.exe 起的、界面上没有退出入口;别的平台同 README / 使用说明里的 pkill
    expect(fallback).toContain('process.platform === "win32" ? "打开任务管理器的「详细信息」页,结束 bun.exe" : "在终端里运行 pkill -f wb-studio.mjs"')
    // Windows 上提示里的 JSON 例子用 / 分隔(JSON 里反斜杠要写成两个,照着资源管理器抄路径的人多半写坏整份配置)
    expect(fallback).toContain('例如 {"browserExe": "C:/Program Files/CentBrowser/Application/chrome.exe"}')
    // 应用窗口那行写出可执行文件的完整路径,不再只在 Edge / Chrome 里二选一
    expect(openWin).toContain("console.log(`[wb-studio] 内置窗口: ${exe}`)")
    expect(openWin).not.toContain('"Edge" : "Chrome"')
  })

  test("启动提示:未找到 N.E.K.O 时先指到设置页(新装的机器上没有 wb-studio.config.json);语料提示一眼看得出可以忽略", () => {
    // 提示让人到「设置 → 🧩 底座」里填:先钉住这个页签和那个输入框真的在(页面模板拆分 #23 起在 main-page.mjs)
    expect(pageSrc).toContain('<button type="button" class="sptab" data-tab="base">🧩 底座</button>')
    const baseTab = betweenIn(pageSrc, '<div class="sp-body" id="tab-base"', '<div class="sp-body" id="tab-run"')
    expect(baseTab).toContain("N.E.K.O 安装路径")
    expect(baseTab).toContain('<input id="nekoRepo"')
    // 日志里那句:先指到设置页;用 Setup.exe 安装的工坊在固定的位置,不再叫人挪文件夹,也不指默认不存在的配置文件
    expect(src).toContain("请到 设置 → 🧩 底座 里填 N.E.K.O 安装路径(用 Setup.exe 安装的工坊不用挪动文件夹)")
    expect(src + "\n" + pageSrc).not.toContain("或在 wb-studio.config.json 的 nekoRepo 填 N.E.K.O 安装路径")
    // 页面上那条同义的横幅说的也是「到设置里填」,和这句口径一致
    expect(pageSrc).toContain("到 设置 → 🧩 底座 里填 N.E.K.O 的安装路径")
    // 语料提示:开头就写明可以忽略;v1.2.89 起安装包自带语料,先指「重新运行安装器即可补上」;给开发者留 fetch_corpus.cjs 这条线索
    const notice = between("function corpusNotice()", "function currentProvider()")
    expect(notice).toContain("[提示,可忽略] 没找到市场语料 market-corpus,不影响使用")
    expect(notice).toContain("v1.2.89 起 Windows 安装包自带它,重新运行一次安装器即可补上")
    expect(notice).toContain("node workbench/fetch_corpus.cjs")
    expect(notice).not.toContain("本机没有市场语料")
    expect(notice, "v1.2.89 起安装包自带语料,不许再说「安装包不带」").not.toContain("安装包不带市场语料")
    // 提示里指的那份文档随安装包分发,里面确实写了这个脚本(README 里没有提它,所以不指 README)
    expect(readFileSync(join(ROOT, "THIRD_PARTY_NOTICES.md"), "utf8")).toContain("node workbench/fetch_corpus.cjs")
    expect(readFileSync(join(ROOT, "workbench", "build_payload.py"), "utf8")).toContain('"THIRD_PARTY_NOTICES.md"')
  })

  test("规格 5:PATH 找到真正的键再改,分隔符取自 path.delimiter", () => {
    const boot = between("const boot = async () =>", "// ---------- 内置窗口")
    expect(boot).toContain('Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") || "Path"')
    expect(boot).toContain(': "PATH"')
    expect(boot).toContain('process.env[pathKey] = `${pyDir}${delimiter}${process.env[pathKey] || ""}`')
    expect(boot).not.toContain("process.env.Path =")
    expect(boot).not.toContain("${pyDir};")
  })

  test("规格 5 续:随包的便携 git(v1.2.89 起)接在 PATH 的末尾,用户自己装的 git 优先;没有那一份就不动 PATH", () => {
    const boot = between("const boot = async () =>", "// ---------- 内置窗口")
    expect(boot).toContain("const gitDir = bundledGitDir(__dirname)")
    expect(boot, "接在末尾,不是开头").toContain('process.env[pathKey] = `${process.env[pathKey] || ""}${process.env[pathKey] ? delimiter : ""}${gitDir}`')
    expect(boot).not.toContain("`${gitDir}${delimiter}")
    // 状态接口里分得清「PATH 上找得到 git」和「找到的是随包那一份」;取 forge 的脚本在 PATH 上找不到 git 时退到它
    const runner = readFileSync(join(ROOT, "src/studio/sandbox-runner.mjs"), "utf8")
    expect(runner).toContain('export function bundledGitDir(workshopRoot)')
    expect(runner).toContain('return isFile(join(dir, "git.exe")) ? dir : ""')
    expect(src).toContain("pullTools: { gitOnPath: !!tools.git, tarOnPath: !!tools.tar, gitBundled: !!tools.gitBundled }")
    const fc = readFileSync(join(ROOT, "workbench/fetch_corpus.cjs"), "utf8")
    expect(fc).toContain('if (r.error && r.error.code === "ENOENT") {')
    expect(fc).toContain('if (alt) r = spawnGit(alt)')
    // 说明与面板:没装 Git 的机器上先指「用 v1.2.89 起的安装包重装」,不再只叫人去装 Git(页面模板拆分 #23 起在 main-page.mjs)
    expect(pageSrc).toContain("先装 Git(安装时勾选把它加到 PATH);用 v1.2.89 起的安装包重装一次也行,它自带便携版 git")
    expect(pageSrc).toContain("v1.2.89 起 Windows 安装包自带便携版 git,更早装的工坊要先装 Git")
  })

  test("规格 6:拒装在 runUpdate 进门处、resumePendingUpdate 进门就返回、scheduleApply 再兜一道;检查更新不按平台分流", () => {
    // 拆分 #23:更新逻辑全在 src/studio/update.mjs(函数搬进 createUpdater 工厂后缩进两格,文本切片仍按子串定位)
    const run = betweenIn(updateSrc, "async function runUpdate()", "\n  // 断点续装的武装")
    const refuse = run.indexOf("MANUAL_UPDATE_HINT")
    expect(refuse).toBeGreaterThan(0)
    // 必须排在一切动作之前:置 updateRunning、检查更新、下载都不许发生
    expect(refuse).toBeLessThan(run.indexOf("updateRunning = true"))
    expect(refuse).toBeLessThan(run.indexOf("checkUpdate()"))
    expect(refuse).toBeLessThan(run.indexOf("downloadFrom("))
    const resume = betweenIn(updateSrc, "async function resumePendingUpdate()", "function scheduleApply(")
    const gate = resume.indexOf('if (process.platform !== "win32") return')
    expect(gate).toBeGreaterThan(0)
    // 进门就返回:排在读 pending.json 之前
    expect(gate).toBeLessThan(resume.indexOf('join(UPDATE_DIR, "pending.json")'))
    const apply = betweenIn(updateSrc, "function scheduleApply(", "async function runUpdate()")
    expect(apply.indexOf('process.platform !== "win32"')).toBeLessThan(apply.indexOf('"pending.json"'))
    // pending.json 只在 scheduleApply 里写
    expect(updateSrc.match(/join\(UPDATE_DIR, "pending\.json"\)/g)?.length).toBe(2)
    expect(betweenIn(updateSrc, "async function checkUpdate()", "function updateTotalBytes()")).not.toContain("process.platform")
    // Linux 版已暂停更新:拒装提示只告知暂停,不再引导去发布页下载/解压覆盖,也不点名 .tar.gz / Setup.exe
    // (切片从 const MANUAL_UPDATE_HINT = 开始,到 const UPDATE_DIR 之前:常量里不许混进下载指引)
    const hint = betweenIn(updateSrc, "const MANUAL_UPDATE_HINT =", "const UPDATE_DIR")
    expect(hint).toContain("`Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。`")
    expect(hint).toContain("Linux 版已暂停更新")
    for (const bad of ["下载新的压缩包", "解压覆盖", "releases", "要下的是文件名里带 linux", ".tar.gz", "Setup.exe"]) {
      expect(hint, "MANUAL_UPDATE_HINT 里不该出现:" + bad).not.toContain(bad)
    }
    // 旧口径整段清掉;告警日志也改成暂停更新口径
    expect(updateSrc).not.toContain("Linux 版暂时不能自动更新")
    expect(updateSrc).not.toContain("当前平台的安装包暂时不能自动更新")
    expect(updateSrc).not.toContain("要下的是文件名里带 linux 的那个压缩包")
    expect(updateSrc).not.toContain("这个平台不能自动更新")
    expect(updateSrc).toContain("Linux 版已暂停更新,已拒绝安装")
    // 发布页链接仍留在 Windows 侧(续装失败等提示仍会用),只是不再进 Linux 的暂停更新文案
    expect(updateSrc).toContain("https://github.com/${GH_REPO}/releases")
    expect(updateSrc).toContain("https://gitee.com/${GITEE_REPO}/releases")
    // 快照带 autoUpdate:只有 Windows 为 true(前端据此给出「立即安装」入口);既有键序不变,running 仍留在最后一个键
    const snap = betweenIn(updateSrc, "function updSnapshot()", "async function fetchJSON(")
    expect(snap).toContain('autoUpdate: process.platform === "win32"')
    expect(snap.indexOf("autoUpdate:")).toBeGreaterThan(snap.indexOf("hasUpdate:"))
    expect(snap.indexOf("autoUpdate:")).toBeLessThan(snap.indexOf("running:"))
  })

  test("规格 6b:Linux 版暂停更新的界面收口——静态说明按服务端平台取值,前端按 autoUpdate===false 不引导下载/安装", () => {
    // 设置页「版本更新」静态说明按服务端平台取值:Windows 原句不变,Linux 不再写自动下载/退出重启
    expect(pageSrc).toContain('process.platform === "win32" ? "检查与下载自动选更快的通道(GitHub / 码云镜像)" : "只检查是否有新版本;Linux 版已暂停更新,不下载、不安装"')
    expect(pageSrc).toContain('process.platform === "win32" ? "下载完成后工坊会退出,安装器接管并自动重新启动;安装完成后临时文件自动删除。更新不会动 runtime/(密钥、会话、记忆)与 workspace/(插件项目)。" : "Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。')
    // 前端用 === false 判断:既有不带 autoUpdate 的 mock / Windows 响应仍走原来的「是,立即安装」
    expect(pageSrc).toContain("if(j.autoUpdate===false){")
    expect(pageSrc).toContain("if(s.autoUpdate===false){")
    expect(pageSrc).toContain("只告知发现新版本,不给「是,立即安装」")
  })

  test("规格 8:导出 Markdown 的产物名同时按 / 和 \\\\ 拆;端口被占的提示按平台点名启动脚本", () => {
    expect(src).toContain("String(a).split(/[\\\\/]/).pop()")
    expect(src).toContain('用 ${process.platform === "win32" ? "start.cmd" : "start.sh"} 或浏览器直接打开')
  })

  test("规格 9:帮助卡片里两句只在 Windows 上成立的话由服务端按平台取值;两个平台各是现在的那句", () => {
    // 拆分 #23:HELP_DOC 在主页模板里,随模板搬到了 src/studio/pages/main-page.mjs
    const help = betweenIn(pageSrc, "const HELP_DOC=[", "const helpModal=")
    // 「试运行沙箱」里关于 venv 的那半句:Windows 说以面板的探测为准(v1.2.87 起新安装的工坊自带的 Python 能建 venv,更早安装、后来只升级的不一定能;
    // 面板是在「装依赖」那一行的位置写原因、不给命令,不是在「环境检查」那一行 —— 零基础用户审读意见之后改准了);
    // 别的平台说首装包自带的 Python 带 venv。两边都不说死
    expect(help).toContain('装依赖需要 uv,或者带 venv 的 Python(装 Python 库用的部件)。${process.platform === "win32" ? "工坊自带的 Python 能不能用来装依赖,以面板为准(v1.2.87 起新安装的工坊能;更早安装、后来只升级的工坊不一定能):面板在「装依赖」那一行的位置写明原因、不给这条命令时,装一个完整版的 Python(带 venv)或者 uv;用完整版 Python 的话,在工坊文件夹里新建 wb-studio.config.json,写 {\\"sandboxPython\\": \\"C:/完整版 Python 的安装文件夹/python.exe\\"}(路径换成你的),保存后重新打开工坊。" : "Linux 首装包自带的 Python 带 venv,可以直接用;万一不能用,面板会在「装依赖」那一行的位置写明原因、不给这条命令,这时在工坊文件夹里新建或打开 wb-studio.config.json,在 sandboxPython 里填一个带 venv 的 Python 的路径。"}\',')
    // 「排查指引」的第一句:Windows 原句(连页面脚本里 runtime\\studio.log 的转义一起逐字);别的平台换成在终端里运行 ./start.sh
    expect(help).toContain('${process.platform === "win32" ? "\'双击后窗口一闪而过 / 没出现:用记事本打开工坊文件夹里的 runtime\\\\\\\\studio.log,翻到最后几行——有报错就照着改(常见:杀毒软件拦截、N.E.K.O 路径不对);连 studio.log 都没有,多半被杀毒软件拦了,把整个工坊文件夹加入白名单再试一次。\'" : "\'运行 ./start.sh 之后窗口没出现:在终端里再运行一次 ./start.sh,看它打印什么;日志在工坊文件夹里的 runtime/studio.log,翻到最后几行——有报错就照着改(常见:这台机器没有图形桌面、或桌面没设默认浏览器;N.E.K.O 路径不对)。\'"},')
    // 是服务端按平台取值,不是页面前端自己判断
    expect(help).not.toContain("navigator.platform")
  })
})
