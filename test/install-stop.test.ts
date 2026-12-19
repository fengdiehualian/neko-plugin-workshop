import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { copyFileSync, cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// 安装器「停工坊」这一步(workbench/make-setup-iexpress.py 给 install.cmd 的 :stop_workshop),以及工坊自己记进程号
// 与启动时间(runtime\studio.pid)的那两处。
//
// 背景:install.cmd 以前写的是 taskkill /IM bun.exe /F——更新一次,电脑上别的项目在用的 bun.exe 也被一起结束。
// 现在:工坊开始服务时把自己的进程号与启动时间写进 runtime\studio.pid(退出时摘掉);安装器只认这一个进程,先核对它
// 还在、进程名是 bun.exe、程序是从本安装文件夹里跑起来的,文件里记了启动时间还要对得上(相差不超过 5 秒),才连子进程
// 一起结束;号码已经被别的进程用掉的——包括同文件夹里的 _py\python.exe、_zcode\node.exe——都不动。没有这个文件时
// (老版本的工坊还没写)按监听端口找,做同样的核对(进程名、路径)。哪里都不按进程名或命令行批量去找、去停。
//
// 三层:
//   ① 源码断言(两个平台都跑):install.cmd 里不许出现按名字批量结束的写法;停止步骤的先后;那行 PowerShell 在批处理里
//      能原样到达(没有百分号、双引号,不在括号块里);工坊是开始监听之后才写、在退出回调里摘
//   ② 真进程(只在 Windows 上跑):把模板里停止这一步的原文拼成批处理交给 cmd,对着临时文件夹里的真进程验——
//      本文件夹里的 bun.exe 被停、别的 bun 活着、号码被复用的不动、同文件夹里不是 bun.exe 的程序不动、
//      启动时间对不上的不动、进程没了的跳过、没有 pid 文件时按端口找
//   ③ 真实例(两个平台都跑):开始服务后文件里是自己这个进程的号码与启动时间;重复启动的那一个不盖掉它

const WIN = process.platform === "win32"
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")

const TPL_HEAD = 'INSTALL_TEMPLATE = r"""'
/** make-setup-iexpress.py 里 install.cmd 的模板原文(占位符没填:停止这一步用不到占位符)。 */
function template(): string {
  const py = read("workbench/make-setup-iexpress.py")
  const a = py.indexOf(TPL_HEAD)
  const b = py.indexOf("\nSED = ")
  if (a < 0 || b < a) throw new Error("make-setup-iexpress.py 里找不到 INSTALL_TEMPLATE")
  return py.slice(a + TPL_HEAD.length, b)
}
const tplLines = template().split("\n")
const stopLine = tplLines.find((l) => l.startsWith("powershell -NoProfile") && l.includes("NEKO_STOP_DST")) || ""
const stopCode = stopLine.slice(stopLine.indexOf('"') + 1, stopLine.lastIndexOf('"'))

/** 把模板里「停工坊」这一步用到的原文拼成只做这一步的批处理:开头的参数处理与模式判断、停止那几行、停止子程序本身。
 *  中间解压 / 下载 / 启动的步骤被拿掉,留下的一个字都不是另写的——引号、百分号、括号怎么被 cmd 解析,
 *  只有把真原文交给 cmd 才试得出来。不给参数时安装目录是 %LOCALAPPDATA%\Programs\NEKOWorkshop。 */
function stopOnlyScript(): string {
  const iMk = tplLines.findIndex((l) => l.startsWith('if not exist "%DST%" mkdir'))
  const iCall = tplLines.indexOf('if "%MODE%"=="update" call :stop_workshop')
  const iTar = tplLines.findIndex((l) => l.includes('tar.exe" -xf "%~dp0payload.zip"'))
  const iSub = tplLines.indexOf(":stop_workshop")
  const iEnd = tplLines.indexOf("exit /b 0", iSub)
  for (const [what, i] of [["mkdir", iMk], ["call :stop_workshop", iCall], ["tar", iTar], [":stop_workshop", iSub], ["exit /b 0", iEnd]] as const) {
    expect(i, "install.cmd 的模板里找不到:" + what).toBeGreaterThanOrEqual(0)
  }
  expect(iMk).toBeLessThan(iCall)
  expect(iCall).toBeLessThan(iTar)
  expect(iTar).toBeLessThan(iSub)
  return [tplLines.slice(0, iMk + 1), tplLines.slice(iMk + 1, iTar), ["exit /b 0"], tplLines.slice(iSub, iEnd + 1)]
    .map((part) => part.join("\r\n")).join("\r\n") + "\r\n"
}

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
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------- ① 源码断言

describe("写法钉住(源码断言):安装器不再按名字结束进程,只停 runtime\\studio.pid 记下的那一个", () => {
  // 注释里引用旧写法不算,看的是代码
  const code = tplLines.filter((l) => !/^\s*rem\b/i.test(l)).join("\n")
  const at = (line: string) => {
    const i = tplLines.indexOf(line)
    expect(i, "install.cmd 的模板里找不到:" + line).toBeGreaterThanOrEqual(0)
    return i
  }

  test("install.cmd 里没有任何按进程名或命令行去找、去停的写法;taskkill 只有一处,按 PID", () => {
    expect(code).not.toMatch(/\/IM\b/)
    expect(code).not.toMatch(/IMAGENAME eq/)
    expect(code).not.toMatch(/tasklist/i)
    expect(code).not.toMatch(/wmic/i)
    expect(code.match(/taskkill/gi)?.length).toBe(1)
    expect(code).toContain("& taskkill.exe /PID $id /T /F | Out-Null")
  })

  test("停止步骤:读 pid 文件 → 核对进程还在、进程名是 bun.exe、程序是从本文件夹里跑起来的(有启动时间还要对得上)→ 才按 PID 连子进程结束;没拿到 pid 才按端口找", () => {
    expect(stopCode).toContain("runtime\\studio.pid")
    expect(stopCode).toContain("'ProcessId=' + $id")
    expect(stopCode).toContain(".StartsWith((")
    expect(stopCode).toContain("$nm=[string]$p.Name")
    expect(stopCode).toContain("if ($nm -ine 'bun.exe') { $ok=$false }")
    expect(stopCode).toContain("'^([0-9]+)(\\s+[0-9]+)?$'")
    expect(stopCode).toContain("$start=[long]$Matches[2].Trim()")
    expect(stopCode).toContain("$d -gt 5000")
    expect(stopCode).toContain("left alone'); exit 0 };")
    const iFind = stopCode.indexOf("Get-CimInstance")
    const iName = stopCode.indexOf("$nm -ine 'bun.exe'")
    const iPath = stopCode.indexOf(".StartsWith((")
    const iStart = stopCode.indexOf("$d -gt 5000")
    const iKill = stopCode.indexOf("taskkill.exe /PID")
    expect(iFind).toBeGreaterThanOrEqual(0)
    expect(iPath, "先核对再动手").toBeGreaterThan(iFind)
    expect(iName, "进程名也要核:同文件夹里的 _py\\python.exe、_zcode\\node.exe 接手了号码也不许停").toBeGreaterThan(iFind)
    expect(iStart, "文件里记了启动时间就要比对").toBeGreaterThan(iFind)
    expect(iKill, "核对过了才结束").toBeGreaterThan(iPath)
    expect(iKill).toBeGreaterThan(iName)
    expect(iKill).toBeGreaterThan(iStart)
    // 端口那条路只在没拿到 pid 时走;端口取自配置文件,默认 5099
    const iPid = stopCode.indexOf("$how='pid file'")
    const iPort = stopCode.indexOf("if ($id -eq 0) { $port=5099")
    expect(iPid).toBeGreaterThanOrEqual(0)
    expect(iPort).toBeGreaterThan(iPid)
    expect(stopCode).toContain("'wb-studio.config.json'")
    expect(stopCode).toContain("LISTENING")
    // 找不到可停的、不该停的:退出码 0;停不掉才非 0
    expect(stopCode).toContain("nothing to stop'; exit 0")
    expect(stopCode.match(/exit 1/g)?.length).toBe(1)
    // 结束之后等它真的没了(最多 10 秒),不凭 taskkill 的退出码
    expect(stopCode).toContain("$g.HasExited")
  })

  test("那行 PowerShell 在批处理里能原样到达:模板里没有百分号、没有双引号、没有非 ASCII 字符,也不在括号块里", () => {
    expect(stopLine).toMatch(/^powershell -NoProfile -ExecutionPolicy Bypass -Command ".*"$/)
    expect(stopCode).not.toContain("%")
    expect(stopCode).not.toContain('"')
    for (const ch of stopCode) expect(ch.charCodeAt(0), "非 ASCII 字符:" + ch).toBeLessThan(128)
    // 数它前面打开又没关上的括号块(if … ( / ) else ( 以左括号结尾,右括号独占一行开头)
    let open = 0
    for (const l of tplLines.slice(0, tplLines.indexOf(stopLine))) {
      if (/\($/.test(l)) open++
      if (/^\s*\)/.test(l)) open--
    }
    expect(open, "这一行不许放进括号块里").toBe(0)
  })

  test("只在更新时停(全新安装的文件夹里没有可停的),而且停在解载荷之前:文件被占用时解压会失败", () => {
    const iCall = at('if "%MODE%"=="update" call :stop_workshop')
    expect(at('set "MODE=install"')).toBeLessThan(iCall)
    expect(iCall).toBeLessThan(tplLines.findIndex((l) => l.includes('tar.exe" -xf "%~dp0payload.zip"')))
    // 子程序放在主流程的 exit /b 0 之后,不会顺着往下走到
    expect(tplLines.slice(0, at(":stop_workshop")).filter((l) => l === "exit /b 0").length).toBeGreaterThan(0)
  })

  test("工坊:开始监听之后才写,写的是自己的进程号和启动时间;退出回调里摘掉;文件在 runtime\\ 下(更新时保留、不进安装包)", () => {
    const src = read("wb-studio.mjs")
    expect(src).toContain('const STUDIO_PID = join(__dirname, "runtime", "studio.pid")')
    expect(src).toContain('const startedMs = Date.now() - Math.round(process.uptime() * 1000)')
    expect(src).toContain('writeFileSync(STUDIO_PID, String(process.pid) + " " + String(startedMs), "utf8")')
    expect(src).toContain('if (fs.readFileSync(STUDIO_PID, "utf8").trim().split(/\\s+/)[0] === String(process.pid)) fs.unlinkSync(STUDIO_PID)')
    // 只有一处调用,在开始监听的回调里(端口被占、起不来的那一个走不到这里,不会盖掉正在服务的那个实例)
    const calls = src.split("\n").filter((l) => l.trim() === "recordStudioPid()")
    expect(calls.length).toBe(1)
    const iListen = src.lastIndexOf("srv.listen(config.port")
    const iCall = src.indexOf("recordStudioPid()", iListen)
    expect(iListen).toBeGreaterThan(0)
    expect(iCall, "要在开始监听的回调里").toBeGreaterThan(iListen)
    expect(iCall).toBeLessThan(src.indexOf("openWorkshopWindow(url)", iListen))
    const iExit = src.indexOf('process.on("exit", (code) => {')
    expect(iExit).toBeGreaterThan(0)
    expect(src.indexOf("clearStudioPid()", iExit), "摘掉的那一下要在退出回调里").toBeGreaterThan(iExit)
  })
})

// ---------------------------------------------------------------- ② 真进程(只在 Windows 上跑)

describe.skipIf(!WIN)("安装器的停止步骤,拿真进程验(只在 Windows 上跑):只停本安装文件夹里记了进程号的那个", () => {
  const SLEEP = 240000
  /** 顶替「工坊」的进程:拉起一个子进程(第一行输出记下它的号码),然后一直开着——看得出停止时是不是连子进程一起收 */
  const SLEEPER = `const c=(await import('node:child_process')).spawn(process.execPath,['-e','await Bun.sleep(${SLEEP})'],{stdio:'ignore',windowsHide:true});console.log(c.pid);await Bun.sleep(${SLEEP})`
  /** 在某个端口上监听的进程(按端口找的那条路上用) */
  const LISTENER = (port: number) => `Bun.serve({port:${port},hostname:'127.0.0.1',fetch(){return new Response('ok')}});console.log('up');await Bun.sleep(${SLEEP})`

  let bunCopy = ""
  beforeAll(() => {
    // 把这份测试自己的运行器复制一份:临时「安装文件夹」里的 _bin\bun.exe 从它硬连接(不行就复制)过去
    const d = mkdtempSync(join(realpathSync.native(tmpdir()), "wbstop-bun-"))
    bunCopy = join(d, "bun.exe")
    copyFileSync(process.execPath, bunCopy)
  }, 120000)
  afterAll(() => { try { rmSync(dirname(bunCopy), { recursive: true, force: true }) } catch {} })

  let home = ""
  let dst = ""
  let elsewhere = ""
  let spawned: ChildProcess[] = []
  let kids: number[] = []
  beforeEach(() => {
    // home 顶替 %LOCALAPPDATA%:不给参数时安装目录就是它下面的 Programs\NEKOWorkshop。
    // tmpdir() 在 Windows 上常是 8.3 短名,换成真实路径(安装目录与进程的程序路径要按长名对得上)
    home = mkdtempSync(join(realpathSync.native(tmpdir()), "wbstop-"))
    dst = join(home, "Programs", "NEKOWorkshop")
    elsewhere = join(home, "another-project")
    for (const d of [join(dst, "_bin"), join(dst, "_py"), join(dst, "runtime"), elsewhere]) mkdirSync(d, { recursive: true })
    try { linkSync(bunCopy, join(dst, "_bin", "bun.exe")) } catch { copyFileSync(bunCopy, join(dst, "_bin", "bun.exe")) }
    writeFileSync(join(dst, "wb-studio.mjs"), "// stands for an installed workshop\n")
    spawned = []
    kids = []
  })
  afterEach(() => {
    // 一律按号码收尾,不按名字
    for (const pid of kids) if (alive(pid)) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
    for (const p of spawned) if (p.pid && alive(p.pid)) spawnSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], { stdio: "ignore" })
    spawned = []
    kids = []
    try { rmSync(home, { recursive: true, force: true }) } catch {}
  })

  function launch(exe: string, args: string[], cwd: string): ChildProcess {
    const p = spawn(exe, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    p.stderr?.on("data", () => {})
    spawned.push(p)
    return p
  }
  /** 起一个顶替工坊的进程(程序在本安装文件夹里);默认是带子进程的那种,返回它和它子进程的号码。 */
  async function shopInside(code: string = SLEEPER): Promise<{ pid: number; kid: number }> {
    const p = launch(join(dst, "_bin", "bun.exe"), ["-e", code], dst)
    const pid = p.pid as number
    expect(pid, "顶替工坊的进程没起来").toBeTruthy()
    const first = await firstLine(p)
    if (code === SLEEPER) {
      const kid = Number(first)
      kids.push(kid)
      return { pid, kid }
    }
    expect(first).toBe("up")
    return { pid, kid: 0 }
  }
  /** 本文件夹里跑着的、但不是 bun.exe 的进程(同文件夹里的 _py\python.exe:号码被它接手时不许停)。 */
  async function nonBunInside(code: string = SLEEPER): Promise<{ pid: number; kid: number }> {
    const exe = join(dst, "_py", "python.exe")
    try { linkSync(bunCopy, exe) } catch { copyFileSync(bunCopy, exe) }
    const p = launch(exe, ["-e", code], dst)
    const pid = p.pid as number
    expect(pid, "顶替 python.exe 的进程没起来").toBeTruthy()
    const first = await firstLine(p)
    if (code === SLEEPER) {
      const kid = Number(first)
      kids.push(kid)
      return { pid, kid }
    }
    expect(first).toBe("up")
    return { pid, kid: 0 }
  }
  /** 别的项目在用的 bun:程序在别的文件夹里。 */
  async function bunOutside(): Promise<{ pid: number; kid: number }> {
    const p = launch(process.execPath, ["-e", SLEEPER], elsewhere)
    const pid = p.pid as number
    expect(pid).toBeTruthy()
    const kid = Number(await firstLine(p))
    kids.push(kid)
    return { pid, kid }
  }
  function firstLine(p: ChildProcess): Promise<string> {
    return new Promise((resolve, reject) => {
      let buf = ""
      const t = setTimeout(() => reject(new Error("20 秒没等到进程的第一行输出:" + buf.slice(-300))), 20000)
      p.stdout?.on("data", (b: Buffer) => {
        buf += String(b)
        const i = buf.indexOf("\n")
        if (i >= 0) { clearTimeout(t); resolve(buf.slice(0, i).trim()) }
      })
      p.once("exit", (code) => { clearTimeout(t); reject(new Error("进程提前退出了(exit=" + code + ")")) })
    })
  }
  const writePid = (text: string) => writeFileSync(join(dst, "runtime", "studio.pid"), text)
  const writePort = async () => {
    const port = await freePort()
    writeFileSync(join(dst, "wb-studio.config.json"), JSON.stringify({ port }))
    return port
  }
  function runStop(): { code: number | null; out: string } {
    const script = join(home, "stop-only.cmd")
    writeFileSync(script, stopOnlyScript(), { encoding: "ascii" })
    const env: Record<string, string> = {}
    for (const k of Object.keys(process.env)) if (k.toUpperCase() !== "LOCALAPPDATA") env[k] = String(process.env[k])
    env.LOCALAPPDATA = home
    const r = spawnSync("cmd.exe", ["/d", "/c", script], { env, encoding: "utf8", windowsHide: true, timeout: 180000 })
    return { code: r.status, out: String(r.stdout || "") + String(r.stderr || "") }
  }

  const LEFT = " is gone, is not bun.exe, does not run from inside this folder, or its start time does not match: left alone"

  test("pid 文件记的就是本文件夹里跑着的工坊:只停它和它的子进程;别的项目在用的 bun 不受影响", async () => {
    const other = await bunOutside()
    const shop = await shopInside()
    writePid(String(shop.pid))
    expect(alive(shop.pid) && alive(shop.kid) && alive(other.pid) && alive(other.kid)).toBe(true)
    const r = runStop()
    expect(r.out).toContain("Stopping the workshop of this folder: process " + shop.pid + " (found by pid file)")
    expect(r.out).toContain("Stopped.")
    expect(alive(shop.pid), "本文件夹里的工坊该被停掉").toBe(false)
    expect(alive(shop.kid), "它的子进程要一起收掉").toBe(false)
    expect(alive(other.pid), "别的项目在用的 bun 被结束了").toBe(true)
    expect(alive(other.kid), "别的项目的 bun 的子进程被结束了").toBe(true)
  }, 120000)

  test("pid 文件带启动时间(新版本工坊写的):进程名 bun.exe、路径在文件夹里、启动时间对得上才停", async () => {
    const shop = await shopInside()
    writePid(String(shop.pid) + " " + String(Date.now() - 1000))
    const r = runStop()
    expect(r.out).toContain("Stopping the workshop of this folder: process " + shop.pid + " (found by pid file)")
    expect(r.out).toContain("Stopped.")
    expect(alive(shop.pid)).toBe(false)
    expect(alive(shop.kid)).toBe(false)
  }, 120000)

  test("pid 文件里的号码现在是别的程序的(号码被复用):不动它", async () => {
    const other = await bunOutside()
    writePid(String(other.pid))
    const r = runStop()
    expect(r.code).toBe(0)
    expect(r.out).toContain("Process " + other.pid + " (found by pid file)" + LEFT)
    expect(r.out).not.toContain("Stopping")
    expect(alive(other.pid)).toBe(true)
    expect(alive(other.kid)).toBe(true)
  }, 120000)

  test("pid 文件里的启动时间对不上(同文件夹里的 bun.exe 接手了这个号码):不动它", async () => {
    const shop = await shopInside()
    writePid(String(shop.pid) + " " + String(Date.now() - 60000))
    const r = runStop()
    expect(r.code).toBe(0)
    expect(r.out).toContain("Process " + shop.pid + " (found by pid file)" + LEFT)
    expect(r.out).not.toContain("Stopping")
    expect(alive(shop.pid)).toBe(true)
    expect(alive(shop.kid)).toBe(true)
  }, 120000)

  test("pid 文件指到的号码在本文件夹里、但程序不是 bun.exe(同文件夹里的 _py\\python.exe):不动它", async () => {
    const other = await nonBunInside()
    writePid(String(other.pid) + " " + String(Date.now() - 1000))
    const r = runStop()
    expect(r.code).toBe(0)
    expect(r.out).toContain("Process " + other.pid + " (found by pid file)" + LEFT)
    expect(r.out).not.toContain("Stopping")
    expect(alive(other.pid)).toBe(true)
    expect(alive(other.kid)).toBe(true)
  }, 120000)

  test("pid 文件里的进程已经不在:什么都不做,照样往下装", async () => {
    const gone = launch(process.execPath, ["-e", "process.exit(0)"], elsewhere)
    const pid = gone.pid as number
    await new Promise((r) => gone.once("exit", r))
    expect(alive(pid)).toBe(false)
    const other = await bunOutside()
    writePid(String(pid))
    const r = runStop()
    expect(r.code).toBe(0)
    expect(r.out).toContain("left alone")
    expect(alive(other.pid)).toBe(true)
  }, 120000)

  test("没有 pid 文件(老版本的工坊还没写):按端口找,程序在本文件夹里的才停,别的 bun 照样不受影响", async () => {
    const port = await writePort()
    const shop = await shopInside(LISTENER(port))
    const other = await bunOutside()
    const r = runStop()
    expect(r.out).toContain("Stopping the workshop of this folder: process " + shop.pid + " (found by port " + port + ")")
    expect(alive(shop.pid), "按端口找到的本文件夹里的工坊该被停掉").toBe(false)
    expect(alive(other.pid)).toBe(true)
    expect(alive(other.kid)).toBe(true)
  }, 120000)

  test("没有 pid 文件、端口上监听的也不是本文件夹里的程序:不动它", async () => {
    const port = await writePort()
    const foreign = launch(process.execPath, ["-e", LISTENER(port)], elsewhere)
    const pid = foreign.pid as number
    expect(await firstLine(foreign)).toBe("up")
    const r = runStop()
    expect(r.code).toBe(0)
    expect(r.out).toContain("Process " + pid + " (found by port " + port + ")" + LEFT)
    expect(alive(pid)).toBe(true)
  }, 120000)

  test("没有 pid 文件、端口上监听的是本文件夹里但不是 bun.exe 的程序:不动它", async () => {
    const port = await writePort()
    const other = await nonBunInside(LISTENER(port))
    const r = runStop()
    expect(r.code).toBe(0)
    expect(r.out).toContain("Process " + other.pid + " (found by port " + port + ")" + LEFT)
    expect(r.out).not.toContain("Stopping")
    expect(alive(other.pid)).toBe(true)
  }, 120000)

  test("没有 pid 文件、也没有东西在监听:没有可停的", async () => {
    await writePort()
    const r = runStop()
    expect(r.code).toBe(0)
    expect(r.out).toContain("The workshop of this folder is not running: nothing to stop")
  }, 120000)

  test("全新安装(文件夹里还没有 wb-studio.mjs):即使有 pid 文件也不停任何东西", async () => {
    const other = await bunOutside()
    writePid(String(other.pid))
    renameSync(join(dst, "wb-studio.mjs"), join(home, "wb-studio.mjs.aside"))
    const r = runStop()
    expect(r.out).toContain("Installing workbench to")
    expect(r.out).not.toContain("Stopping")
    expect(r.out).not.toContain("left alone")
    expect(alive(other.pid)).toBe(true)
    expect(alive(other.kid)).toBe(true)
  }, 120000)

  test("pid 文件里不是进程号:当作没有,改按端口找", async () => {
    const port = await writePort()
    const shop = await shopInside(LISTENER(port))
    writePid("not a process id")
    const r = runStop()
    expect(r.out).toContain("runtime\\studio.pid does not hold a process id: ignored")
    expect(r.out).toContain("(found by port " + port + ")")
    expect(alive(shop.pid)).toBe(false)
  }, 120000)
})

// ---------------------------------------------------------------- ③ 真实例(两个平台都跑)

describe("工坊记下自己的进程号(起真实例,两个平台都跑)", () => {
  const dirs: string[] = []
  const procs: ChildProcess[] = []
  afterEach(async () => {
    for (const p of procs) { try { p.kill("SIGKILL") } catch {} }
    for (const p of procs) await waitExit(p)
    procs.length = 0
    for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }) } catch {} }
    dirs.length = 0
  })

  /** 备好一个空临时目录(做法同 wb-studio-setup.test.ts:随机端口、engineMode cli 不拉引擎、不开窗口),返回起进程的办法。 */
  async function prepare(): Promise<{ dir: string; base: string; start: () => ChildProcess }> {
    const dir = mkdtempSync(join(tmpdir(), "wbstudio-pid-"))
    dirs.push(dir)
    copyFileSync(join(ROOT, "wb-studio.mjs"), join(dir, "wb-studio.mjs"))
    copyFileSync(join(ROOT, "wb-agent-lib.mjs"), join(dir, "wb-agent-lib.mjs"))
    cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true })
    mkdirSync(join(dir, "workspace"), { recursive: true })
    const port = await freePort()
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port, engineMode: "cli", engineCmd: [], openBrowser: false, openMode: "browser", workspace: "./workspace", timeoutSec: 120,
    }, null, 2) + "\n", "utf8")
    const start = () => {
      const p = spawn(process.execPath, [join(dir, "wb-studio.mjs")], { cwd: dir, env: { ...process.env, WB_STUDIO_NOWINDOW: "1" }, stdio: ["ignore", "pipe", "pipe"] })
      p.stdout?.on("data", () => {})
      p.stderr?.on("data", () => {})
      procs.push(p)
      return p
    }
    return { dir, base: `http://127.0.0.1:${port}`, start }
  }

  /** 等 /api/health 回话,而且回话的是这个目录里的实例。 */
  async function waitReady(s: { dir: string; base: string }, proc: ChildProcess): Promise<void> {
    const deadline = Date.now() + 25000
    for (;;) {
      if (proc.exitCode !== null || proc.signalCode !== null) throw new Error("实例启动即退出(exit=" + proc.exitCode + ")")
      try {
        const r = await fetch(s.base + "/api/health", { signal: AbortSignal.timeout(1200) })
        if (r.ok) {
          const h = await r.json() as Record<string, unknown>
          if (String(h.workspace || "").includes(basename(s.dir))) return
        }
      } catch {}
      if (Date.now() > deadline) throw new Error("25 秒内没等到本实例的 /api/health")
      await sleep(300)
    }
  }
  function waitExit(p: ChildProcess): Promise<void> {
    return new Promise((r) => {
      if (p.exitCode !== null || p.signalCode !== null) { r(); return }
      const t = setTimeout(r, 20000)
      p.once("exit", () => { clearTimeout(t); r() })
    })
  }

  test("开始服务后 runtime/studio.pid 里是自己这个进程的号码和启动时间", async () => {
    const s = await prepare()
    const proc = s.start()
    await waitReady(s, proc)
    expect(proc.pid).toBeTruthy()
    const parts = readFileSync(join(s.dir, "runtime", "studio.pid"), "utf8").trim().split(/\s+/)
    expect(parts.length).toBe(2)
    expect(parts[0]).toBe(String(proc.pid))
    const startedMs = Number(parts[1])
    expect(Number.isFinite(startedMs), "第二个字段是启动时间(Unix 纪元毫秒)").toBe(true)
    expect(startedMs).toBeGreaterThan(Date.now() - 120000)
    expect(startedMs).toBeLessThanOrEqual(Date.now())
  }, 60000)

  test("同一个目录重复启动的那一个不起服务,也不改这个文件(盖掉的话安装器就找错进程了)", async () => {
    const s = await prepare()
    const first = s.start()
    await waitReady(s, first)
    const before = readFileSync(join(s.dir, "runtime", "studio.pid"), "utf8")
    expect(before.trim().split(/\s+/)[0]).toBe(String(first.pid))
    const second = s.start()
    await waitExit(second)
    expect(second.exitCode, "重复启动的实例该自己退出").toBe(0)
    expect(readFileSync(join(s.dir, "runtime", "studio.pid"), "utf8")).toBe(before)
    expect(first.exitCode, "先启动的那个不受影响").toBeNull()
    const r = await fetch(s.base + "/api/health", { signal: AbortSignal.timeout(3000) })
    expect(r.ok).toBe(true)
  }, 60000)
})
