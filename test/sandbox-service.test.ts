import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { get } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as service from "../src/studio/sandbox-service.mjs"
import {
  SANDBOX_HOST, SANDBOX_SERVICE_MAX_BYTES, SANDBOX_SERVICE_ROUTES, SANDBOX_SERVICE_TIMEOUT_MS, SANDBOX_STATE_FILE,
  probeSandboxHost, probeSandboxPid, readSandboxStateFile, sandboxServiceSnapshot,
} from "../src/studio/sandbox-service.mjs"
import { FAKE_HOST_SENTINEL, deadPort, fakeStateJson, startFakeHost } from "./helpers/sandbox-fake-host.mjs"

// 服务状态(src/studio/sandbox-service.mjs)的单测(二期,方案 9.4;拆解 B6 第 6 小节):不需要 Python、不起实例。
// 宿主是假的(test/helpers/sandbox-fake-host.mjs:起在 127.0.0.1 的随机端口上,只听三条只读路由,记下每个请求),
// 状态文件写在临时目录里。全程不碰任何在跑的工坊实例(假宿主起好先核端口不是 5099;要探的端口都是假宿主的、
// 或者刚释放的随机端口 deadPort(),不往 forge 的默认端口 43117 上探)。
//
// 这一份钉着几件事,哪一条被改坏都有用例会红:
//   · 状态文件只取七个键,类型不对的键当没有;读不动的几种各给一句原因(fileKind 分得清是哪一种),原因里不带文件内容;
//     多出来的键不带出去;超过 64 KB 不读;字符串截到 200 个字并标出来;读的时候文件正好没了按「没有这个文件」走;
//   · 探宿主的请求是「只发 GET、只带 accept、不带 Origin、主机是 127.0.0.1」;不跟随重定向;应答太大就断开;
//     连接被掐断、应答头到了正文挂着,都在给定的超时内回来,原因各说各的;宿主应答里只取插件 id 和状态(真宿主把状态写成
//     一层对象,取的是里面那个 status),别的字段(哨兵)不在结果里;字符串截到 200 个字、插件最多列 50 条,截过、没列的都标出来;
//   · 用 node:http 不用 fetch:设了代理变量的进程里 fetch 连本机回环都连不上,探测照样通;
//   · 三条路由并行探,各算各的超时;超时和应答上限按传进来的算;
//   · 按进程号探的时候 EPERM 不算成「没有」:报 null 加一句原因;别的错误码只说出错的原因;
//   · 状态从上往下判,先中先得;没去探的时候 probe 是 null,宿主一条请求都收不到;没探就没有探测时间。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SRC = join(ROOT, "src", "studio", "sandbox-service.mjs")

const tmpDirs: string[] = []
afterAll(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }) })

type Rec = Record<string, any>

/** 一个临时的「沙箱根」:config.json 在(沙箱已建立);config 给 false 时连它都没有(沙箱还没建立)。 */
function shop(opts: { config?: boolean } = {}) {
  // tmpdir() 在 Windows 上常是 8.3 短名:换成真实路径(同 test/sandbox-runner.test.ts)
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-service-")))
  tmpDirs.push(dir)
  const root = join(dir, "sandbox")
  mkdirSync(root, { recursive: true })
  if (opts.config !== false) writeFileSync(join(root, "config.json"), JSON.stringify({ mode: "cloned", repo: "" }), "utf8")
  return { dir, root, stateFile: join(root, SANDBOX_STATE_FILE) }
}

/** 往沙箱根写 sandbox.json:给对象就照 forge 的样子写(七个键),给文字就原样写。 */
function putState(root: string, o: Record<string, unknown> | string) {
  writeFileSync(join(root, SANDBOX_STATE_FILE), typeof o === "string" ? o : fakeStateJson(o), "utf8")
}

/** 一个带着错误码的错误(给 io 用:现场造不出来的读文件失败)。 */
const err = (code: string) => Object.assign(new Error(code), { code })
/** 只把 stat 或者 readFile 换成会抛给定错误码的;另一个照旧真的读 */
const ioThrowing = (what: "stat" | "readFile", code: string) => ({ [what]: () => { throw err(code) } })

/** 「设了代理变量照样通」那条在子进程里跑的那一段:子进程自己起假宿主,在同一个进程里先试 fetch(对照),再用模块探一遍,
 *  结果打成一行 JSON。参数从环境变量来:SB_TEST_HOST(假宿主的地址)、SB_TEST_MODULE(模块的地址);HTTP_PROXY 由起子进程的那一边给。
 *  假宿主要起在子进程里:起子进程用的是同步的 spawnSync,测试进程这时是堵着的,它里面的假宿主应答不了。 */
const PROXY_CHILD = [
  "(async () => {",
  "  const { startFakeHost } = await import(process.env.SB_TEST_HOST)",
  "  const { probeSandboxHost } = await import(process.env.SB_TEST_MODULE)",
  "  const host = await startFakeHost('ok')",
  "  try {",
  "    let fetchError = ''",
  "    try { await fetch('http://127.0.0.1:' + host.port + '/health', { signal: AbortSignal.timeout(4000) }) } catch (e) { fetchError = String(e.message) }",
  "    const p = await probeSandboxHost(host.port, {})",
  "    process.stdout.write(JSON.stringify({ proxy: process.env.HTTP_PROXY || '', fetchError, seen: host.requests.length, health: p.health, plugins: p.plugins, pluginStatus: p.pluginStatus }))",
  "  } finally { await host.close() }",
  "})().catch((e) => { console.error(e); process.exit(3) })",
].join("\n")

/** 起一个假宿主跑一段:不管成没成都关掉(挂着的连接也收掉)。 */
async function withHost(mode: Parameters<typeof startFakeHost>[0], run: (host: Awaited<ReturnType<typeof startFakeHost>>) => Promise<void>) {
  const host = await startFakeHost(mode)
  try { await run(host) } finally { await host.close() }
}

/** 不经过模块,用裸的 http.get 问一遍:连接被掐断(cut)时这个运行时先给 res 发什么 —— 「error:<错误码>」(先发 error)、
 *  「close」(只发 close、不发 error)、「end」(把半截正文当读完了)。模块那两条兜底谁先到谁说了算,用例拿这个去对它报的原因。 */
function rawCutEvent(port: number, path: string): Promise<string> {
  return new Promise((resolve) => {
    const req = get({ host: "127.0.0.1", port, path, method: "GET", agent: false }, (res) => {
      let first = ""
      const say = (what: string) => { if (!first) { first = what; req.destroy(); resolve(what) } }
      res.on("error", (e) => say("error:" + (e && e.code)))
      res.on("close", () => say("close"))
      res.on("end", () => say("end"))
      res.resume()
    })
    req.on("error", (e) => { if (!first) { first = "reqerror:" + (e && e.code); resolve(first) } })
  })
}

/** 一个工坊没权限核对的进程号(信号 0 发过去抛的不是 ESRCH);找不到是 0。 */
const DENIED_PID = (() => {
  for (const pid of [4, 1, 2, 44, 556, 772, 880, 1004, 1416]) {
    try { process.kill(pid, 0) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return pid }
  }
  return 0
})()

/** 一个进程号大得系统不收的(既不是 ESRCH、也不是 EPERM 的那种错误码)。bun 1.4.2 / Windows 上 2147483648 抛
 *  ERR_INVALID_ARG_TYPE;换了一个运行时它可能抛 ESRCH(等于「没有这个进程」)或者不抛,那这一条在那个运行时就验不到:
 *  按变量跳过,交付时写明。 */
const ODD_PID = (() => {
  const pid = 2147483648
  try { process.kill(pid, 0); return null } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return code === "ESRCH" || code === "EPERM" ? null : { pid, code }
  }
})()

const FILE_KEYS = ["pid", "port", "repo", "log", "mode", "startedAt", "root"]
const STATE_KEYS = ["exists", "broken", "kind", "file", "cut"]
const SNAP_KEYS = ["state", "rootHasConfig", "file", "fileCut", "fileBroken", "fileKind", "pidAlive", "pidNote", "probe", "checkedAt", "note"]
const IDS = ["demo", "demo2"]
const ITEMS = [{ id: "demo", status: "running" }, { id: "demo2", status: "loaded" }]
const NONE = { exists: false, broken: "", kind: "", file: null, cut: [] }
const ROUTES = ["health", "plugins", "pluginStatus"] as const
const seq = (n: number) => Array.from({ length: n }, (_, i) => i)

describe("服务状态 sandbox-service.mjs:读状态文件、探宿主、探进程(不需要 Python、不起实例)", () => {
  // ---------------------------------------------------------------- 导出与源码

  test("导出只有五个常量、四个函数(没有可变状态);几个数就是拆解定的那几个", () => {
    expect(Object.keys(service).sort()).toEqual([
      "SANDBOX_HOST", "SANDBOX_SERVICE_MAX_BYTES", "SANDBOX_SERVICE_ROUTES", "SANDBOX_SERVICE_TIMEOUT_MS", "SANDBOX_STATE_FILE",
      "probeSandboxHost", "probeSandboxPid", "readSandboxStateFile", "sandboxServiceSnapshot",
    ])
    expect([SANDBOX_STATE_FILE, SANDBOX_HOST, SANDBOX_SERVICE_TIMEOUT_MS, SANDBOX_SERVICE_MAX_BYTES]).toEqual(["sandbox.json", "127.0.0.1", 3000, 256 * 1024])
    expect(SANDBOX_SERVICE_ROUTES).toEqual({ health: "/health", plugins: "/plugins", pluginStatus: "/plugin/status" })
    for (const k of ["readSandboxStateFile", "probeSandboxPid", "probeSandboxHost", "sandboxServiceSnapshot"] as const) {
      expect(typeof service[k], k).toBe("function")
    }
  })

  test("源码守卫:模块不打日志(宿主的应答不进 studio.log)、探宿主用 node:http 不用 fetch、不写任何文件、没有路由字样(不进对外面快照)", () => {
    const src = readFileSync(SRC, "utf8")
    // 和 test/sandbox-runner.test.ts 同一条:工坊把 console.* 全局替换成「先追加到 runtime/studio.log 再输出」
    expect(/console\.(log|warn|error|info|debug|trace)\s*\(/.test(src), "模块里不该调用 console").toBe(false)
    expect(src.includes("fetch("), "探宿主用 node:http 的 http.get:bun 的 fetch 会把本机回环地址交给代理变量指的代理").toBe(false)
    expect(/^import .*"node:http"/m.test(src), "要引 node:http").toBe(true)
    // 这一块只读:状态文件是 forge 写的,面板不写它;宿主应答、探测结果都不落盘
    expect(/writeFileSync|appendFileSync|renameSync|unlinkSync|rmSync|mkdirSync|createWriteStream/.test(src), "模块不写任何文件").toBe(false)
    expect(/url\.pathname\s*===/.test(src), "新模块里不写路由字样").toBe(false)
    expect(src.includes("origin:"), "不带 Origin 头(带了宿主反而要 CSRF 令牌)").toBe(false)
    // 不读日志:状态文件里的 log 只是路径
    expect(/readFile[Ss]ync\([^)]*(log\b|\.log)/.test(src), "不读宿主日志文件的内容").toBe(false)
  })

  // ---------------------------------------------------------------- 状态文件

  test("readSandboxStateFile:七个键,先后钉住(started_at 在应答里叫 startedAt);文件不在时 exists 是假、file 是 null、broken 是空串", () => {
    const { root } = shop()
    expect(readSandboxStateFile(root)).toEqual(NONE)
    putState(root, { pid: 4242, port: 43117 })
    const st = readSandboxStateFile(root)
    expect(Object.keys(st)).toEqual(STATE_KEYS)
    expect([st.exists, st.broken, st.kind, st.cut]).toEqual([true, "", "", []])
    expect(Object.keys(st.file)).toEqual(FILE_KEYS)
    expect(st.file).toEqual({
      pid: 4242, port: 43117, repo: "C:/neko-sandbox/repo", log: "C:/neko-sandbox/logs/server-20261206-093000.log",
      mode: "start", startedAt: "2026-12-06 09:30:00", root: "C:/neko-sandbox",
    })
  })

  test("readSandboxStateFile:pid、port 要是数,其余要是字符串;缺的键、类型不对的键都是 null;文件里多出来的键不带出去;开头的 BOM 去掉", () => {
    const { root } = shop()
    putState(root, '{"pid": 4242, "port": 43117, "repo": "C:/sb/repo", "log": "C:/sb/a.log", "mode": "start", "started_at": "2026-12-06 09:30:00", "root": "C:/sb", "token": "STATE-SECRET-1", "command": "STATE-SECRET-2"}')
    const st = readSandboxStateFile(root)
    expect(Object.keys(st.file)).toEqual(FILE_KEYS)
    expect(JSON.stringify(st)).not.toContain("STATE-SECRET")
    // 类型不对:字符串的 pid、port,数字的路径和时间,超范围的数
    putState(root, '{"pid": "4242", "port": "43117", "repo": 123, "log": true, "mode": [], "started_at": 1701835800, "root": null, "pid2": 1e400}')
    expect(readSandboxStateFile(root).file).toEqual({ pid: null, port: null, repo: null, log: null, mode: null, startedAt: null, root: null })
    // 什么都缺的空对象:七个键都在,值都是 null
    putState(root, "{}")
    expect(readSandboxStateFile(root).file).toEqual({ pid: null, port: null, repo: null, log: null, mode: null, startedAt: null, root: null })
    // 开头带 BOM(有的记事本存 UTF-8 会带上):照样读得出
    writeFileSync(join(root, SANDBOX_STATE_FILE), "\ufeff" + fakeStateJson({ pid: 7 }), "utf8")
    expect(readSandboxStateFile(root).file).toMatchObject({ pid: 7, port: 43117 })
  })

  test("readSandboxStateFile:读不动的几种各给一句原因(fileKind 分得清是哪一种),原因里不带文件内容,文件原样(面板不改它):不是 JSON、最外层不是对象", () => {
    const { root, stateFile } = shop()
    const cases: [string, string, string][] = [
      ['{ "pid": "CONTENT-SECRET-1", ', "内容不是合法的 JSON", "badJson"],
      ['[1, 2, "CONTENT-SECRET-2"]', "最外层不是一个 JSON 对象", "notObject"],
      ['"CONTENT-SECRET-3"', "最外层不是一个 JSON 对象", "notObject"],
      ["3", "最外层不是一个 JSON 对象", "notObject"],
      ["null", "最外层不是一个 JSON 对象", "notObject"],
    ]
    for (const [text, why, kind] of cases) {
      putState(root, text)
      const st = readSandboxStateFile(root)
      expect(st, text).toEqual({ exists: true, broken: why, kind, file: null, cut: [] })
      expect(st.broken).not.toContain("CONTENT-SECRET")
    }
    // 空文件也是读不动(不是 JSON);forge 自己的 load_state 读到它同样报错
    putState(root, "")
    expect([readSandboxStateFile(root).broken, readSandboxStateFile(root).kind]).toEqual(["内容不是合法的 JSON", "badJson"])
    // 只读:文件还是最后写进去的那个样子
    expect(readFileSync(stateFile, "utf8")).toBe("")
    // 名字对、却是文件夹:forge 的 load_state 也当「没有这个文件」(is_file 为假),这儿一样
    rmSync(stateFile, { force: true })
    mkdirSync(stateFile)
    expect(readSandboxStateFile(root)).toEqual(NONE)
  })

  test("readSandboxStateFile:文件太大 —— 超过 64 KB 不读,原因是 tooBig(没读过,不说它坏);正好 64 KB 照读;文件原样", () => {
    const { root, stateFile } = shop()
    // forge 写的那一份一般只有几百个字节;这么大的多半是被手改过或者写坏了
    const sized = (bytes: number) => '{"repo":"' + "x".repeat(bytes - '{"repo":"'.length - '"}'.length) + '"}'
    writeFileSync(stateFile, sized(65536), "utf8")
    const ok = readSandboxStateFile(root)
    expect([ok.exists, ok.broken, ok.kind, ok.cut]).toEqual([true, "", "", ["repo"]])
    expect(ok.file.repo).toBe("x".repeat(200) + "…")
    writeFileSync(stateFile, sized(65537), "utf8")
    expect(readSandboxStateFile(root)).toEqual({ exists: true, broken: "文件太大(超过 64 KB)", kind: "tooBig", file: null, cut: [] })
    // 只读:一个字节没动
    expect(readFileSync(stateFile, "utf8")).toHaveLength(65537)
  })

  test("readSandboxStateFile:字符串太长 —— 截到 200 个字加「…」,cut 里写着哪几个键(照键的先后);正好 200 个字不算;截断处不把 emoji 切成半个", () => {
    const { root } = shop()
    putState(root, { repo: "x".repeat(250), log: "y".repeat(200), mode: "m".repeat(199) + "🐱" + "tail" })
    const st = readSandboxStateFile(root)
    expect(Object.keys(st.file)).toEqual(FILE_KEYS)
    expect(st.file).toMatchObject({ repo: "x".repeat(200) + "…", log: "y".repeat(200), mode: "m".repeat(199) + "…" })
    expect(st.cut).toEqual(["repo", "mode"])
    // 太长的后半截不在结果里
    expect(JSON.stringify(st)).not.toContain("tail")
    expect(JSON.stringify(st)).not.toContain("x".repeat(201))
    // 201 个字才截
    putState(root, { repo: "x".repeat(201) })
    expect(readSandboxStateFile(root).file.repo).toBe("x".repeat(200) + "…")
    // 五个字符串键都太长:cut 照键的先后(pid、port 是数,不截)
    putState(root, { repo: "a".repeat(250), log: "b".repeat(250), mode: "c".repeat(250), started_at: "d".repeat(250), root: "e".repeat(250) })
    expect(readSandboxStateFile(root).cut).toEqual(["repo", "log", "mode", "startedAt", "root"])
    // 正好 200 个字:原文不动,不算截过
    putState(root, { repo: "x".repeat(200) })
    expect(readSandboxStateFile(root)).toMatchObject({ cut: [], file: { repo: "x".repeat(200) } })
  })

  test("readSandboxStateFile:读的时候文件正好被 forge 删了(stat 时还在、读时 ENOENT)→ 按没有这个文件走,不说成读不动;在、但没权限读、被占着 → readError 各给一句原因;连它在不在都没法确认 → statError(exists 是 null)", () => {
    const { root } = shop()
    putState(root, { pid: 7 })
    // 「读的时候正好没了」现场造不出来:把 readFile 换成会抛 ENOENT 的
    expect(readSandboxStateFile(root, ioThrowing("readFile", "ENOENT"))).toEqual(NONE)
    // 它所在的那段路径已经不是文件夹了(ENOTDIR):同样是文件没了
    expect(readSandboxStateFile(root, ioThrowing("readFile", "ENOTDIR"))).toEqual(NONE)
    for (const [code, why] of [["EACCES", "没有权限读这个文件(EACCES)"], ["EPERM", "没有权限读这个文件(EPERM)"], ["EBUSY", "读的时候出错(EBUSY)"]] as const) {
      expect(readSandboxStateFile(root, ioThrowing("readFile", code)), code).toEqual({ exists: true, broken: why, kind: "readError", file: null, cut: [] })
    }
    // stat 抛 ENOENT(沙箱根都没了)就是没有这个文件;ENOTDIR(沙箱根那个位置现在是别的文件)也是;别的错误码说不准它在不在,照实说
    expect(readSandboxStateFile(root, ioThrowing("stat", "ENOENT"))).toEqual(NONE)
    expect(readSandboxStateFile(root, ioThrowing("stat", "ENOTDIR"))).toEqual(NONE)
    expect(readSandboxStateFile(root, ioThrowing("stat", "EACCES"))).toEqual({ exists: null, broken: "没法确认它在不在(EACCES)", kind: "statError", file: null, cut: [] })
    // 哪一次都没写文件
    expect(JSON.parse(readFileSync(join(root, SANDBOX_STATE_FILE), "utf8")).pid).toBe(7)
  })

  // ---------------------------------------------------------------- 探宿主

  test("probeSandboxHost:宿主正常 —— 三条都是 200;status、插件 id、每个插件的状态和假宿主给的一样;health 多一个用时", async () => {
    await withHost("ok", async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect(Object.keys(p)).toEqual(["health", "plugins", "pluginStatus"])
      expect(Object.keys(p.health)).toEqual(["code", "error", "status", "ms", "cut"])
      expect(Object.keys(p.plugins)).toEqual(["code", "error", "ids", "more", "cut"])
      expect(Object.keys(p.pluginStatus)).toEqual(["code", "error", "items", "more", "cut"])
      expect(p.health).toMatchObject({ code: 200, error: "", status: "ok", cut: false })
      expect(Number.isInteger(p.health.ms) && p.health.ms >= 0, "health.ms 是这一条从发出到读完的毫秒数").toBe(true)
      expect(p.plugins).toEqual({ code: 200, error: "", ids: IDS, more: 0, cut: false })
      expect(p.pluginStatus).toEqual({ code: 200, error: "", items: ITEMS, more: 0, cut: false })
      // 宿主应答里别的字段(name、pid、time、message 这些,都带着哨兵)一个都不留
      expect(JSON.stringify(p)).not.toContain(FAKE_HOST_SENTINEL)
    })
  })

  test("probeSandboxHost:请求的形状 —— 每个请求都是 GET、路径是那三条之一、不带 Origin、Host 是 127.0.0.1:<端口>;只探一次就是三条", async () => {
    await withHost("ok", async (host) => {
      host.requests.length = 0
      await probeSandboxHost(host.port, {})
      expect(host.requests).toHaveLength(3)
      expect(host.requests.map((r) => r.path).sort()).toEqual(["/health", "/plugin/status", "/plugins"])
      for (const r of host.requests) {
        expect(r.method, r.path).toBe("GET")
        expect(r.headers.origin, "不带 Origin:" + r.path).toBeUndefined()
        expect(r.headers.host).toBe("127.0.0.1:" + host.port)
        expect(r.headers.accept).toBe("application/json")
        // 只带 accept 一个业务头(host、connection 是 http 库自己加的)
        expect(Object.keys(r.headers).filter((k) => !["host", "connection", "accept"].includes(k)), "别的请求头一个都不带:" + JSON.stringify(r.headers)).toEqual([])
      }
    })
  })

  test("probeSandboxHost:连不上、超时、500 —— 端口没人听是 ECONNREFUSED;hang 到给定的超时才回「超时」;500 照实报码", async () => {
    const refused = await probeSandboxHost(await deadPort(), {})
    for (const k of ROUTES) {
      expect(refused[k], k).toMatchObject({ code: null })
      expect(refused[k].error, k).toContain("ECONNREFUSED")
    }
    expect([refused.health.status, refused.plugins.ids, refused.pluginStatus.items]).toEqual([null, null, null])

    await withHost("hang", async (host) => {
      const t0 = Date.now()
      const p = await probeSandboxHost(host.port, { timeoutMs: 300 })
      const elapsed = Date.now() - t0
      expect(p.health.code).toBeNull()
      expect(p.health.error).toBe("超时(0.3 秒)")
      expect(p.health.status).toBeNull()
      expect(elapsed, "hang 的那条到超时就回:用时在给定的超时上下(另两条是好的,不等它们)").toBeGreaterThanOrEqual(280)
      expect(elapsed, "用时不该超过给定的超时多少").toBeLessThan(1500)
      // 没挂住的那两条照常取到
      expect(p.plugins.ids).toEqual(IDS)
      expect(p.pluginStatus.items).toEqual(ITEMS)
    })

    await withHost("health500", async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect(p.health.code).toBe(500)
      expect(p.health.status).toBeNull()
      expect(p.plugins.ids).toEqual(IDS)
    })
    // 默认超时是 3000 毫秒:错误里写的秒数跟着变
    await withHost("hang", async (host) => {
      const p = await probeSandboxHost(host.port)
      expect(p.health.error).toBe("超时(3 秒)")
    })
  }, 20000)

  test("probeSandboxHost:正文没读完的两种 —— 连接被掐断:码照实是 200、error 含「应答没读完」,原因和这个运行时真发的事件对得上,马上回来不干等到超时;应答头到了正文挂着:到给定的超时才回「超时」", async () => {
    // 这两条考的是 httpGetJson 里 res 的 error、close 两条兜底:删掉它们,掐断的连接会干等到超时,原因被写成「超时(5 秒)」。
    // 两条兜底谁先到谁说了算,不同的运行时发的不一样:先自己用裸的 http.get 问一遍这个运行时先发什么,再和模块报的原因对
    await withHost("cut", async (host) => {
      const first = await rawCutEvent(host.port, "/health")
      const expected = first.startsWith("error:") ? "应答没读完(" + first.slice("error:".length) + ")"
        : first === "close" ? "应答没读完(连接断了)"
        : first === "end" ? "应答不是 JSON" : "(没见过的事件:" + first + ")"
      const t0 = Date.now()
      const p = await probeSandboxHost(host.port, { timeoutMs: 5000 })
      const elapsed = Date.now() - t0
      for (const k of ROUTES) {
        expect(p[k].code, k + ":应答头已经到了,码照实").toBe(200)
        expect(p[k].error, k + "(这个运行时先发的是 " + first + ")").toBe(expected)
        expect(p[k].error, k + ":不是等到超时才回来的").not.toContain("超时")
      }
      expect([p.health.status, p.plugins.ids, p.pluginStatus.items]).toEqual([null, null, null])
      expect(elapsed, "连接一断就回来(给的超时是 5 秒)").toBeLessThan(2500)
    })
    await withHost("hangAfterHeaders", async (host) => {
      const t0 = Date.now()
      const p = await probeSandboxHost(host.port, { timeoutMs: 300 })
      const elapsed = Date.now() - t0
      for (const k of ROUTES) {
        expect(p[k].code, k).toBeNull()
        expect(p[k].error, k).toBe("超时(0.3 秒)")
      }
      expect(elapsed, "确实等到超时才回").toBeGreaterThanOrEqual(280)
      expect(elapsed, "用时不该超过给定的超时多少").toBeLessThan(1500)
    })
  }, 20000)

  test("probeSandboxHost:不只在 200 时读 —— 503 的应答里 status 是 starting 就照取;应答里没有 status、或者它不是字符串,是 null", async () => {
    await withHost({ health: "status503" }, async (host) => {
      expect(await probeSandboxHost(host.port, {})).toMatchObject({ health: { code: 503, error: "", status: "starting" } })
    })
    await withHost({ health: { code: 200, body: { ok: true } }, plugins: { code: 200, body: { status: 5 } } }, async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect(p.health).toMatchObject({ code: 200, error: "", status: null })
      expect(p.plugins).toMatchObject({ code: 200, error: "", ids: null })
    })
    // status 不是字符串(数字、真假值、数组、对象):一律 null、cut 是假,原值一个字都不往外带 —— 对象里裹着的哨兵、长串
    // 都不在结果里。改截断的时候一度把这条弄丢过(数字、对象整份进了应答,绕开了「别的字段不取」),复核抓回来的,钉住
    await withHost({ health: { code: 503, body: { status: 5, note: FAKE_HOST_SENTINEL } } }, async (host) => {
      expect(await probeSandboxHost(host.port, {})).toMatchObject({ health: { code: 503, error: "", status: null, cut: false } })
    })
    for (const status of [true, false, ["ok"], { pad: "x".repeat(300), note: FAKE_HOST_SENTINEL }]) {
      await withHost({ health: { body: { status, note: FAKE_HOST_SENTINEL } } }, async (host) => {
        const p = await probeSandboxHost(host.port, {})
        expect([typeof p.health.status, p.health.status, p.health.cut], "status 是 " + JSON.stringify(status).slice(0, 40)).toEqual(["object", null, false])
        expect(JSON.stringify(p)).not.toContain(FAKE_HOST_SENTINEL)
        expect(JSON.stringify(p)).not.toContain("x".repeat(201))
      })
    }
    // 空串是字符串:照取(空串),不算截过
    await withHost({ health: { body: { status: "" } } }, async (host) => {
      expect((await probeSandboxHost(host.port, {})).health).toMatchObject({ code: 200, status: "", cut: false })
    })
  })

  test("probeSandboxHost:应答里的列表缺了、形状不认识、夹着不是对象的东西 —— 缺了或是别的类型是 null;空列表是空数组;不是对象的项跳过;状态只认字符串(真宿主那一层对象里的 status 另有一条用例)", async () => {
    await withHost({
      plugins: { body: { plugins: "x" } },
      pluginStatus: { body: { time: "2026-12-06T09:30:00" } },
    }, async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect([p.plugins.error, p.plugins.ids, p.plugins.more, p.plugins.cut]).toEqual(["", null, 0, false])
      expect([p.pluginStatus.error, p.pluginStatus.items, p.pluginStatus.more, p.pluginStatus.cut]).toEqual(["", null, 0, false])
    })
    await withHost({ plugins: { body: { plugins: [] } } }, async (host) => {
      expect((await probeSandboxHost(host.port, {})).plugins).toEqual({ code: 200, error: "", ids: [], more: 0, cut: false })
    })
    await withHost({ plugins: { body: { plugins: [7, null, "demo", { other: 1 }, { plugin_id: "" }, { id: "ok1" }, { plugin_id: 42, id: "ok2" }] } } }, async (host) => {
      // 只认字符串的 id:数字的不猜,空串不算
      expect((await probeSandboxHost(host.port, {})).plugins.ids).toEqual(["ok1", "ok2"])
    })
    await withHost({ pluginStatus: { body: { plugins: { a: "running", b: 5, c: { state: "ok", status: "" }, d: {}, e: { status: { code: 1 } }, f: null } } } }, async (host) => {
      // 字典形状:项是字符串就当状态;不是字符串、不是对象的当没有状态;对象里第一个非空的 status / state / runtime_load_state。
      // e 是负例,留着:status 是对象、里面没有字符串的 status —— 不往这一层的别的键里翻(code、state 都不取),当没有状态
      expect((await probeSandboxHost(host.port, {})).pluginStatus.items).toEqual([
        { id: "a", status: "running" }, { id: "b", status: null }, { id: "c", status: "ok" },
        { id: "d", status: null }, { id: "e", status: null }, { id: "f", status: null },
      ])
    })
    await withHost({ pluginStatus: { body: { plugins: [{ plugin_id: "x", runtime_load_state: "loaded" }, { plugin_id: "y", status: "err", state: "stale" }] } } }, async (host) => {
      // 列表形状:status 排在 state、runtime_load_state 前面(照 forge 的读法)
      expect((await probeSandboxHost(host.port, {})).pluginStatus.items).toEqual([{ id: "x", status: "loaded" }, { id: "y", status: "err" }])
    })
  })

  test("probeSandboxHost:字符串太长、插件太多(宁可少给)—— status、插件 id、状态都截到 200 个字加「…」,cut 是真;插件最多列 50 条,多的只在 more 里报还有几条;正好 200 个字、正好 50 条不算", async () => {
    const ids60 = seq(60).map((i) => ({ plugin_id: "p" + i }))
    const dict60 = Object.fromEntries(seq(60).map((i) => ["k" + i, "v" + i]))
    await withHost({ health: { body: { status: "x".repeat(250) } }, plugins: { body: { plugins: ids60 } }, pluginStatus: { body: { plugins: dict60 } } }, async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect(p.health).toMatchObject({ code: 200, error: "", status: "x".repeat(200) + "…", cut: true })
      // 列表形状:/plugins 最多列 50 条,照应答里的先后
      expect(p.plugins).toMatchObject({ code: 200, error: "", more: 10, cut: false })
      expect(p.plugins.ids).toEqual(seq(50).map((i) => "p" + i))
      // 字典形状:/plugin/status 同样最多 50 条
      expect(p.pluginStatus).toMatchObject({ code: 200, error: "", more: 10, cut: false })
      expect(p.pluginStatus.items).toEqual(seq(50).map((i) => ({ id: "k" + i, status: "v" + i })))
      // 没列出来的那 10 条一个都不在结果里
      expect(JSON.stringify(p)).not.toContain("p59")
      expect(JSON.stringify(p)).not.toContain("k59")
      expect(JSON.stringify(p)).not.toContain("x".repeat(201))
    })
    // 正好 200 个字、正好 50 条:不截、不多
    await withHost({
      health: { body: { status: "y".repeat(200) } },
      plugins: { body: { plugins: seq(50).map((i) => ({ id: "p" + i })) } },
      pluginStatus: { body: { plugins: seq(50).map((i) => ({ plugin_id: "k" + i, status: "v" + i })) } },
    }, async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect([p.health.status, p.health.cut]).toEqual(["y".repeat(200), false])
      expect([p.plugins.ids!.length, p.plugins.more, p.plugins.cut]).toEqual([50, 0, false])
      expect([p.pluginStatus.items!.length, p.pluginStatus.more, p.pluginStatus.cut]).toEqual([50, 0, false])
    })
    // 插件 id、状态太长:各截各的;截断处不把 emoji 切成半个
    await withHost({
      plugins: { body: { plugins: [{ plugin_id: "z".repeat(199) + "🐱" + "tail" }] } },
      pluginStatus: { body: { plugins: { demo: "r".repeat(250) } } },
    }, async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect(p.plugins).toMatchObject({ ids: ["z".repeat(199) + "…"], cut: true })
      expect(p.pluginStatus).toMatchObject({ items: [{ id: "demo", status: "r".repeat(200) + "…" }], cut: true })
    })
    // /plugins 只取插件 id:这一项的状态太长和它无关,cut 仍是假
    await withHost({ plugins: { body: { plugins: [{ plugin_id: "ok", status: "s".repeat(250) }] } } }, async (host) => {
      expect((await probeSandboxHost(host.port, {})).plugins).toEqual({ code: 200, error: "", ids: ["ok"], more: 0, cut: false })
    })
  })

  test("probeSandboxHost:应答不是 JSON(garbage)—— 码是 200、error 是「应答不是 JSON」、取不到的值是 null、不抛错;2 MB 的应答不崩,error 有说明", async () => {
    await withHost("garbage", async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect(p.health).toEqual({ code: 200, error: "应答不是 JSON", status: null, ms: p.health.ms, cut: false })
      expect(p.plugins).toEqual({ code: 200, error: "应答不是 JSON", ids: null, more: 0, cut: false })
      expect(p.pluginStatus).toEqual({ code: 200, error: "应答不是 JSON", items: null, more: 0, cut: false })
      expect(JSON.stringify(p)).not.toContain(FAKE_HOST_SENTINEL)
    })
    const why = "应答太大(超过 256 KB)"
    await withHost("big", async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect([p.health.code, p.health.error, p.health.status]).toEqual([200, why, null])
      expect([p.plugins.code, p.plugins.error, p.plugins.ids]).toEqual([200, why, null])
      expect([p.pluginStatus.code, p.pluginStatus.error, p.pluginStatus.items]).toEqual([200, why, null])
      expect(JSON.stringify(p)).not.toContain(FAKE_HOST_SENTINEL)
      // 上限按传进来的算:放到 3 MB 就读得下(应答有 2 MB 出头),值照常取到。那 2 MB 在工坊不取的字段里(pad),结果里只有插件 id
      const roomy = await probeSandboxHost(host.port, { maxBytes: 3 * 1024 * 1024 })
      expect([roomy.plugins.code, roomy.plugins.error, roomy.plugins.ids, roomy.plugins.cut]).toEqual([200, "", ["demo"], false])
      expect(JSON.stringify(roomy)).not.toContain(FAKE_HOST_SENTINEL)
    })
    // 应答头里看不出大小(不写 content-length、分块传):边读边数的那一道上限要独自拦得住
    await withHost({ plugins: "bigChunked" }, async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect([p.plugins.code, p.plugins.error, p.plugins.ids]).toEqual([200, why, null])
      expect(JSON.stringify(p)).not.toContain(FAKE_HOST_SENTINEL)
      const roomy = await probeSandboxHost(host.port, { maxBytes: 4 * 1024 * 1024 })
      expect([roomy.plugins.code, roomy.plugins.error]).toEqual([200, ""])
      expect(roomy.plugins.ids).toEqual(["demo"])
    })
  })

  test("probeSandboxHost:重定向 —— 码照实是 302,宿主只收到一次请求(没有跟过去)", async () => {
    await withHost("redirect", async (host) => {
      host.requests.length = 0
      const p = await probeSandboxHost(host.port, {})
      expect(p.health.code).toBe(302)
      expect(host.requests.filter((r) => r.path === "/health")).toHaveLength(1)
      expect(host.requests.filter((r) => r.path === "/elsewhere"), "没有跟着 Location 去请求").toHaveLength(0)
    })
  })

  test("probeSandboxHost:两种形状都认 —— /plugins 的项用 plugin_id 或 id 都行;/plugin/status 是字典时每项取状态(ok 是真宿主的样子:状态在一层对象里;dict 是平的旧写法:status、state),项本身是字符串就拿它当状态;列表形状也认", async () => {
    await withHost("ok", async (host) => {
      // ok:/plugins 是列表(一项 plugin_id、一项 id),/plugin/status 是真宿主的字典形状(两项的 status 都是一层对象,里面的 status 是 running、loaded)
      const p = await probeSandboxHost(host.port, {})
      expect(p.plugins.ids).toEqual(["demo", "demo2"])
      expect(p.pluginStatus.items).toEqual([{ id: "demo", status: "running" }, { id: "demo2", status: "loaded" }])
    })
    await withHost("list", async (host) => {
      // /plugin/status 给成列表形状:和 /plugins 同一个读法
      const p = await probeSandboxHost(host.port, {})
      expect(p.pluginStatus.items).toEqual([{ id: "demo", status: "running" }])
    })
    await withHost("dict", async (host) => {
      // /plugin/status 给成平的旧写法(字典:键是插件 id,值里是 status 或 state)
      const p = await probeSandboxHost(host.port, {})
      expect(p.pluginStatus.items).toEqual([{ id: "demo", status: "running" }, { id: "demo2", status: "loaded" }])
    })
    await withHost({ plugins: "dict" }, async (host) => {
      // /plugins 给成字典形状:插件 id 是键
      expect((await probeSandboxHost(host.port, {})).plugins.ids).toEqual(["demo"])
    })
  })

  test("probeSandboxHost:真宿主的样子(正例)—— /plugin/status 每一项的 status 自己是一个对象,状态字符串在它的 status 键里:取得到;只取这一个键,这一层、这一项里别的字段一个都不带;里面没有字符串 status 的当没有状态,不往别处翻", async () => {
    // 形状照上游 N.E.K.O 的源码(沙箱里那一份在提交 d6d9f83b):plugin/core/status.py:46-56(整项 {plugin_id, status, updated_at, source})、
    // :79-85(宿主自己合成的:status 是 {"status": "running" | "stopped" | "crashed"}),plugin/server/application/plugins/query_service.py:882-896
    // (应答是 {plugins: {<id>: 整项}, time})。二期真跑时面板只认字符串,真宿主上 8 个插件的状态全是 null(pages 写成「没写」);
    // 假宿主早先给的是平的旧写法,所以用例全绿、真机却读不出 —— 这一条按真宿主的样子写
    const S = FAKE_HOST_SENTINEL
    await withHost({
      pluginStatus: {
        body: {
          plugins: {
            demo_ok: { plugin_id: "demo_ok", status: { status: "running", pid: 4242, started_at: S, secret: S }, updated_at: "2026-12-08T14:33:52" + S, source: "child_process" },
            demo_broken: { plugin_id: "demo_broken", status: { status: "crashed", exitcode: 10, trace: S }, updated_at: S, source: "main_process_synthetic" },
            demo_off: { plugin_id: "demo_off", status: { status: "stopped" }, updated_at: S, source: "main_process_synthetic" },
            // 下面三项是反例,夹在正例中间:有读得出的、有读不出的,各归各的
            odd: { plugin_id: "odd", status: { code: 1, state: "不该取" + S, runtime_load_state: "也不该取" }, updated_at: S, source: S },
            blank: { plugin_id: "blank", status: { status: "" }, state: "退到 state" },
            nonest: { plugin_id: "nonest", source: S, updated_at: S },
          },
          time: "2026-12-08T14:33:52" + S,
        },
      },
    }, async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect(p.pluginStatus).toEqual({
        code: 200, error: "", more: 0, cut: false,
        items: [
          { id: "demo_ok", status: "running" }, { id: "demo_broken", status: "crashed" }, { id: "demo_off", status: "stopped" },
          { id: "odd", status: null }, { id: "blank", status: "退到 state" }, { id: "nonest", status: null },
        ],
      })
      // 结果里只有插件 id 和状态:状态对象里别的键(pid、exitcode)、整项里别的字段(updated_at、source)、顶上的 time 都不在
      expect(JSON.stringify(p)).not.toContain(FAKE_HOST_SENTINEL)
      expect(JSON.stringify(p)).not.toContain("4242")
    })
    // 列表形状里项的 status 是一层对象:同一个读法
    await withHost({ pluginStatus: { body: { plugins: [{ plugin_id: "a", status: { status: "running", secret: S } }, { id: "b", status: { code: 2 } }] } } }, async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect(p.pluginStatus.items).toEqual([{ id: "a", status: "running" }, { id: "b", status: null }])
      expect(JSON.stringify(p)).not.toContain(FAKE_HOST_SENTINEL)
    })
    // 里面那个 status 太长:和别的字符串一样截到 200 个字加「…」,cut 是真
    await withHost({ pluginStatus: { body: { plugins: { demo: { plugin_id: "demo", status: { status: "r".repeat(250), secret: S } } } } } }, async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect(p.pluginStatus).toMatchObject({ code: 200, error: "", items: [{ id: "demo", status: "r".repeat(200) + "…" }], more: 0, cut: true })
      expect(JSON.stringify(p)).not.toContain("r".repeat(201))
      expect(JSON.stringify(p)).not.toContain(FAKE_HOST_SENTINEL)
    })
    // 真宿主的样子插件多:同样最多列 50 条
    const many = Object.fromEntries(seq(60).map((i) => ["p" + i, { plugin_id: "p" + i, status: { status: "running" } }]))
    await withHost({ pluginStatus: { body: { plugins: many } } }, async (host) => {
      const p = await probeSandboxHost(host.port, {})
      expect(p.pluginStatus).toMatchObject({ more: 10, cut: false })
      expect(p.pluginStatus.items!.slice(0, 2)).toEqual([{ id: "p0", status: "running" }, { id: "p1", status: "running" }])
      expect(JSON.stringify(p)).not.toContain("p59")
    })
  })

  test("probeSandboxHost:三条并行探、各算各的超时 —— 三条都挂住、超时 300 毫秒:总用时不到串行(900 毫秒)的三分之二,三条各报各的", async () => {
    await withHost({ health: "hang", plugins: "hang", pluginStatus: "hang" }, async (host) => {
      const t0 = Date.now()
      const p = await probeSandboxHost(host.port, { timeoutMs: 300 })
      const elapsed = Date.now() - t0
      expect(elapsed, "三条并行:总用时贴着一条的超时").toBeLessThan(700)
      expect(elapsed, "确实等到超时才回").toBeGreaterThanOrEqual(280)
      for (const k of ROUTES) {
        expect(p[k].code, k).toBeNull()
        expect(p[k].error, k).toBe("超时(0.3 秒)")
      }
      expect(host.requests).toHaveLength(3)
    })
  })

  test("probeSandboxHost:端口不合法就不去探(三条的码是 null,error 说明没去探)", async () => {
    for (const bad of [0, -1, 70000, 43117.5, NaN]) {
      const p = await probeSandboxHost(bad, {})
      expect([p.health.code, p.health.error, p.plugins.error, p.pluginStatus.error], String(bad)).toEqual([null, "端口不合法,没去探", "端口不合法,没去探", "端口不合法,没去探"])
      expect(p.health.cut, String(bad) + " health").toBe(false)
      for (const k of ["plugins", "pluginStatus"] as const) expect([p[k].more, p[k].cut], String(bad) + " " + k).toEqual([0, false])
    }
  })

  test("probeSandboxHost:设了代理变量照样通(这是不用 fetch 的理由)—— HTTP_PROXY 指向一个没人听的端口,探测照样 200;同一个进程里 fetch 连不上;代理变量只在子进程里设,测试进程自己的环境变量一个字没动", async () => {
    // 代理变量只在子进程的环境里给,测试进程自己的环境不动。为什么:bun 在 Windows 上把环境变量删掉之后 fetch 那边还认它
    // (实测 bun 1.4.2:delete process.env.HTTP_PROXY 之后 Object.keys 里没有了,fetch 照样走代理)。在测试进程里改了再改回来,
    // 会连累同一个进程里后面起的隔离实例 —— 它们的就绪检查用的就是 fetch,整套门禁里这一个文件排在前面就全红。
    // 假宿主起在子进程里(spawnSync 期间测试进程是堵着的,它里面的假宿主应答不了);模块的地址也交给子进程
    const dead = await deadPort()
    const proxyKeys = () => Object.keys(process.env).filter((k) => /^(http_proxy|no_proxy)$/i.test(k)).sort()
    const before = proxyKeys()
    const child = spawnSync(process.execPath, ["-e", PROXY_CHILD], {
      // 代理变量只出现在子进程的环境里。原先就有的代理豁免名单(NO_PROXY)在子进程里不带:要的是最坏的情形
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(http_proxy|no_proxy)$/i.test(k))),
        SB_TEST_HOST: pathToFileURL(join(ROOT, "test", "helpers", "sandbox-fake-host.mjs")).href, SB_TEST_MODULE: pathToFileURL(SRC).href,
        HTTP_PROXY: "http://127.0.0.1:" + dead,
      },
      encoding: "utf8", timeout: 20000,
    })
    expect([child.status, String(child.stderr || "").slice(0, 400)], "子进程要跑完").toEqual([0, ""])
    const out = JSON.parse(String(child.stdout).trim()) as Rec
    expect(out.proxy, "前提:子进程里确实带着代理变量,指向没人听的端口").toBe("http://127.0.0.1:" + dead)
    // 对照:同一个进程、同一个代理变量下 fetch 的表现。工坊跑在 bun 上:fetch 把本机回环地址也交给代理,代理没在听就
    // ConnectionRefused。换了一个不这么做的运行时,对照不成立,但探测照样得通 —— 下面那几句才是断言
    if (!out.fetchError) console.warn("[sandbox-service] 这个运行时的 fetch 不受 HTTP_PROXY 影响:fetch 和 node:http 在这台机器上分不出好坏(探测的断言照做)")
    expect([out.health.code, out.health.error, out.health.status], "node:http 不读代理变量:探测照样通").toEqual([200, "", "ok"])
    expect(out.plugins.ids).toEqual(IDS)
    expect(out.pluginStatus.items).toEqual(ITEMS)
    // 宿主只收到模块那三条:fetch 那一次没到宿主(交给代理去了)
    expect(out.seen, "宿主收到的请求数").toBe(3)
    // 测试进程自己的环境变量一个字没动(后面还要在同一个进程里起隔离实例)
    expect(proxyKeys(), "测试进程里的代理变量没多也没少").toEqual(before)
  })

  // ---------------------------------------------------------------- 探进程

  test("probeSandboxPid:自己是真的;刚退出的子进程是假(ESRCH);不是正整数的 pid 是 null 并说明原因", () => {
    expect(probeSandboxPid(process.pid)).toEqual({ pidAlive: true, pidNote: "" })
    const child = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" })
    expect(child.status).toBe(0)
    expect(probeSandboxPid(child.pid)).toEqual({ pidAlive: false, pidNote: "" })
    expect(probeSandboxPid(null)).toEqual({ pidAlive: null, pidNote: "状态文件里没有 pid" })
    expect(probeSandboxPid(undefined)).toEqual({ pidAlive: null, pidNote: "状态文件里没有 pid" })
    for (const bad of ["abc", 0, -1, 1.5, NaN, true]) {
      expect(probeSandboxPid(bad as never), String(bad)).toEqual({ pidAlive: null, pidNote: "状态文件里的 pid 不是整数" })
    }
  })

  // Windows 上试 4 号系统进程:先确认它在这个运行时下抛的是 EPERM(不是就换一个,实在找不到这条按变量跳过,交付时写明)
  test.skipIf(DENIED_PID === 0)("probeSandboxPid:工坊没权限核对的进程 → null(不是假),原因里有「权限」", () => {
    if (DENIED_PID === 0) return
    // 前提:这个进程号上信号 0 发过去抛的确实不是 ESRCH
    try { process.kill(DENIED_PID, 0); throw new Error("前提不成立:" + DENIED_PID + " 号进程发信号 0 没有抛错") } catch (e) {
      expect((e as NodeJS.ErrnoException).code, "前提:" + DENIED_PID + " 号进程").not.toBe("ESRCH")
    }
    const r = probeSandboxPid(DENIED_PID)
    expect(r.pidAlive, "没权限核对不等于没有").not.toBe(false)
    expect(r.pidAlive).toBeNull()
    expect(r.pidNote).toBe("工坊没有权限核对它")
  })

  test.skipIf(ODD_PID === null)("probeSandboxPid:抛的是 ESRCH、EPERM 之外的错误码 → null,原因只说核对时出了什么错、带着错误码(「没法判断」由页面说,这儿不重复)", () => {
    if (ODD_PID === null) return
    expect(probeSandboxPid(ODD_PID.pid)).toEqual({ pidAlive: null, pidNote: "核对时出错(" + ODD_PID.code + ")" })
  })

  // ---------------------------------------------------------------- 合起来:定状态

  test("sandboxServiceSnapshot:在跑 —— /health 回 200 是 running;文件七个键原样带出,进程号探得到,探测时间是那一刻;宿主应答的别的内容不在应答里", async () => {
    const { root } = shop()
    await withHost("ok", async (host) => {
      // 状态文件里多写一个键(文件是 forge 写的,别的版本、手改都可能多出东西):应答里只有那七个键
      const text = '{"pid":' + process.pid + ',"port":' + host.port + ',"mode":"start","token":"STATE-SECRET"}'
      putState(root, text)
      const before = Date.now()
      const s = (await sandboxServiceSnapshot(root, {})) as Rec
      const after = Date.now()
      expect(Object.keys(s)).toEqual(SNAP_KEYS)
      expect(s).toMatchObject({
        state: "running", rootHasConfig: true, fileCut: [], fileBroken: "", fileKind: "", pidAlive: true, pidNote: "", note: "",
        file: { pid: process.pid, port: host.port },
      })
      expect(Object.keys(s.file)).toEqual(FILE_KEYS)
      expect(s.checkedAt).toBeGreaterThanOrEqual(before)
      expect(s.checkedAt).toBeLessThanOrEqual(after)
      expect(Object.keys(s.probe)).toEqual(["health", "plugins", "pluginStatus"])
      expect(s.probe.plugins.ids).toEqual(IDS)
      expect(JSON.stringify(s)).not.toContain(FAKE_HOST_SENTINEL)
      expect(JSON.stringify(s)).not.toContain("STATE-SECRET")
      // 只读:状态文件一个字没动
      expect(readFileSync(join(root, SANDBOX_STATE_FILE), "utf8")).toBe(text)
    })
  })

  test("sandboxServiceSnapshot:有记录但连不上 —— 端口没人听是 stale,/health 的码是 null、原因含 ECONNREFUSED;500、超时也是 stale;连接被掐断、正文没读完也是", async () => {
    const { root } = shop()
    const dead = await deadPort()
    putState(root, { pid: process.pid, port: dead })
    const s = (await sandboxServiceSnapshot(root, {})) as Rec
    expect(s.state).toBe("stale")
    expect(s.file.port).toBe(dead)
    expect(s.probe.health.code).toBeNull()
    expect(s.probe.health.error).toContain("ECONNREFUSED")
    expect([s.pidAlive, s.checkedAt > 0, s.note]).toEqual([true, true, ""])
    await withHost("health500", async (host) => {
      putState(root, { pid: process.pid, port: host.port })
      expect((await sandboxServiceSnapshot(root, {})).state).toBe("stale")
    })
    await withHost("hang", async (host) => {
      putState(root, { pid: process.pid, port: host.port })
      const h = (await sandboxServiceSnapshot(root, { timeoutMs: 300 })) as Rec
      expect([h.state, h.probe.health.error]).toEqual(["stale", "超时(0.3 秒)"])
    })
    await withHost({ health: "hangAfterHeaders" }, async (host) => {
      putState(root, { pid: process.pid, port: host.port })
      const h = (await sandboxServiceSnapshot(root, { timeoutMs: 300 })) as Rec
      expect([h.state, h.probe.health.error], "应答头到了、正文挂着:/health 没读完,不算在跑").toEqual(["stale", "超时(0.3 秒)"])
    })
  })

  test("sandboxServiceSnapshot:读不动 —— broken,fileBroken 有原因、fileKind 分得清,file 是 null,没去探(probe 是 null、没有探测时间),宿主一条请求都没收到;读不动压过「没建立」;太大没读、没法确认它在不在也是 broken", async () => {
    const { root, stateFile } = shop()
    await withHost("ok", async (host) => {
      putState(root, "{ not json")
      const s = (await sandboxServiceSnapshot(root, {})) as Rec
      expect(s).toMatchObject({ state: "broken", rootHasConfig: true, file: null, fileCut: [], fileBroken: "内容不是合法的 JSON", fileKind: "badJson", probe: null, checkedAt: 0, pidAlive: null, pidNote: "", note: "" })
      expect(Object.keys(s)).toEqual(SNAP_KEYS)
      // 状态文件里明明写着能探的端口:读不动就不拿它去探
      expect(host.requests, "宿主一条请求都没收到").toHaveLength(0)
      putState(root, { pid: process.pid, port: host.port })
      writeFileSync(stateFile, "x".repeat(70 * 1024), "utf8")
      expect(await sandboxServiceSnapshot(root, {})).toMatchObject({ state: "broken", fileBroken: "文件太大(超过 64 KB)", fileKind: "tooBig", probe: null })
      expect(host.requests).toHaveLength(0)
      // 在、但读不出来(没权限):readError。现场造不出来,把 readFile 换成会抛错的(文件先换回小的,不然先撞上「太大」)
      putState(root, { pid: process.pid, port: host.port })
      const denied = (await sandboxServiceSnapshot(root, { io: ioThrowing("readFile", "EACCES") })) as Rec
      expect(denied).toMatchObject({ state: "broken", fileBroken: "没有权限读这个文件(EACCES)", fileKind: "readError", probe: null, checkedAt: 0 })
      expect(host.requests).toHaveLength(0)
    })
    const bare = shop({ config: false })
    putState(bare.root, "[]")
    expect(await sandboxServiceSnapshot(bare.root, {})).toMatchObject({ state: "broken", rootHasConfig: false, fileBroken: "最外层不是一个 JSON 对象", fileKind: "notObject" })
  })

  test("sandboxServiceSnapshot:读的时候状态文件正好被 forge 删了 → 没在跑(stopped),不去探;沙箱根整个没了也是;连文件在不在都没法确认 → broken(statError)", async () => {
    const { root } = shop()
    await withHost("ok", async (host) => {
      putState(root, { pid: process.pid, port: host.port })
      // 现场造不出「读的时候正好没了」:readFile 换成会抛 ENOENT 的。按没有这个文件走 —— 实情就是「没在跑」
      const s = (await sandboxServiceSnapshot(root, { io: ioThrowing("readFile", "ENOENT") })) as Rec
      expect(s).toMatchObject({ state: "stopped", rootHasConfig: true, file: null, fileCut: [], fileBroken: "", fileKind: "", probe: null, checkedAt: 0 })
      expect(Object.keys(s)).toEqual(SNAP_KEYS)
      expect(host.requests, "没拿旧文件里的端口去探").toHaveLength(0)
      // stat 抛了别的错误码:说不准它在不在,照实说,也不去探
      const odd = (await sandboxServiceSnapshot(root, { io: ioThrowing("stat", "EACCES") })) as Rec
      expect(odd).toMatchObject({ state: "broken", fileBroken: "没法确认它在不在(EACCES)", fileKind: "statError", probe: null })
      expect(host.requests).toHaveLength(0)
    })
    // 沙箱根整个没了:没有状态文件;config.json 也没了,所以是「沙箱还没建立」
    rmSync(root, { recursive: true, force: true })
    expect(await sandboxServiceSnapshot(root, {})).toMatchObject({ state: "unprepared", file: null, probe: null })
  })

  test("sandboxServiceSnapshot:没法判断 —— 端口写成 abc、0、70000,或等于传进来的 ownPort:unknown,没去探,原因在 note 里", async () => {
    const { root } = shop()
    await withHost("ok", async (host) => {
      for (const port of ["abc", 0, 70000, null]) {
        putState(root, { pid: process.pid, port })
        const s = (await sandboxServiceSnapshot(root, {})) as Rec
        expect(s.state, String(port)).toBe("unknown")
        expect(s.probe, String(port)).toBeNull()
        expect(s.checkedAt, String(port)).toBe(0)
        expect(s.note, String(port)).toContain("没法去探")
        expect(Object.keys(s)).toEqual(SNAP_KEYS)
      }
      // 端口是好的,可它就是工坊自己的端口:那个端口上听的是工坊,不去探
      putState(root, { pid: process.pid, port: host.port })
      const own = (await sandboxServiceSnapshot(root, { ownPort: host.port })) as Rec
      expect(own.state).toBe("unknown")
      expect(own.probe).toBeNull()
      expect(own.note).toContain("工坊自己的端口")
      // ownPort 给成数字串也认
      expect((await sandboxServiceSnapshot(root, { ownPort: String(host.port) })).state).toBe("unknown")
      // 给了别的端口(或者没给)照常探
      expect((await sandboxServiceSnapshot(root, { ownPort: host.port + 1 })).state).toBe("running")
      expect(host.requests, "前五次没去探,最后一次探了三条").toHaveLength(3)
    })
  })

  test("sandboxServiceSnapshot:没在跑 —— 没有 sandbox.json 是 stopped,file 是 null、没去探;有了文件才探", async () => {
    const { root } = shop()
    const s = (await sandboxServiceSnapshot(root, {})) as Rec
    expect(s).toEqual({ state: "stopped", rootHasConfig: true, file: null, fileCut: [], fileBroken: "", fileKind: "", pidAlive: null, pidNote: "", probe: null, checkedAt: 0, note: "" })
    await withHost("ok", async (host) => {
      putState(root, { pid: process.pid, port: host.port })
      expect((await sandboxServiceSnapshot(root, {})).state).toBe("running")
    })
  })

  test("sandboxServiceSnapshot:沙箱还没建立 —— 沙箱根里没有 config.json 是 unprepared(哪怕有一份能探的状态文件),没去探;rootHasConfig 是假", async () => {
    const bare = shop({ config: false })
    expect(await sandboxServiceSnapshot(bare.root, {})).toMatchObject({ state: "unprepared", rootHasConfig: false, file: null, fileCut: [], fileBroken: "", fileKind: "", probe: null, checkedAt: 0 })
    await withHost("ok", async (host) => {
      putState(bare.root, { pid: process.pid, port: host.port })
      const s = (await sandboxServiceSnapshot(bare.root, {})) as Rec
      expect(s.state).toBe("unprepared")
      expect(s.probe).toBeNull()
      expect(host.requests, "没建立就不探").toHaveLength(0)
    })
  })

  test("sandboxServiceSnapshot:探测时间没探是 0;进程号那几样跟着状态文件走(没有 pid、pid 不对、进程不在、核对时出错)", async () => {
    const { root } = shop()
    await withHost("ok", async (host) => {
      putState(root, { pid: null, port: host.port })
      const none = (await sandboxServiceSnapshot(root, {})) as Rec
      expect([none.state, none.pidAlive, none.pidNote]).toEqual(["running", null, "状态文件里没有 pid"])
      putState(root, { pid: 0, port: host.port })
      expect(await sandboxServiceSnapshot(root, {})).toMatchObject({ state: "running", pidAlive: null, pidNote: "状态文件里的 pid 不是整数" })
      const gone = spawnSync(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" })
      putState(root, { pid: gone.pid, port: host.port })
      // 进程号上已经没有进程,端口上却有宿主在应答:状态按 /health 说是「在跑」,进程那一行照实说「没有」—— 两样分开报,给人自己判断
      expect(await sandboxServiceSnapshot(root, {})).toMatchObject({ state: "running", pidAlive: false, pidNote: "" })
      if (ODD_PID !== null) {
        putState(root, { pid: ODD_PID.pid, port: host.port })
        expect(await sandboxServiceSnapshot(root, {})).toMatchObject({ state: "running", pidAlive: null, pidNote: "核对时出错(" + ODD_PID.code + ")" })
      }
    })
  })

  test("sandboxServiceSnapshot:太长的、太多的也不整段带出去 —— 状态文件里的路径截到 200 个字,fileCut 写着是哪个键;宿主给的插件太多、id 太长,probe 里最多 50 条、more 报还有几条、cut 是真", async () => {
    const { root } = shop()
    const ids60 = seq(60).map((i) => ({ plugin_id: "p" + i }))
    await withHost({ health: { body: { status: "s".repeat(250) } }, plugins: { body: { plugins: ids60 } }, pluginStatus: { body: { plugins: ids60 } } }, async (host) => {
      putState(root, { pid: process.pid, port: host.port, repo: "r".repeat(250) })
      const s = (await sandboxServiceSnapshot(root, {})) as Rec
      expect(Object.keys(s)).toEqual(SNAP_KEYS)
      expect([s.state, s.fileCut, s.file.repo]).toEqual(["running", ["repo"], "r".repeat(200) + "…"])
      expect(s.probe.plugins).toMatchObject({ ids: seq(50).map((i) => "p" + i), more: 10, cut: false })
      expect(s.probe.health).toMatchObject({ status: "s".repeat(200) + "…", cut: true })
      expect(JSON.stringify(s)).not.toContain("p59")
      expect(JSON.stringify(s)).not.toContain("r".repeat(201))
      // /health 的 status 是个对象(里面裹着别的字段):不取,null;哨兵、长串都不在应答里
      await withHost({ health: { body: { status: { note: FAKE_HOST_SENTINEL, pad: "x".repeat(300) } } } }, async (host) => {
        putState(root, { pid: process.pid, port: host.port })
        const odd = (await sandboxServiceSnapshot(root, {})) as Rec
        expect([odd.state, odd.probe.health.status, odd.probe.health.cut]).toEqual(["running", null, false])
        expect(JSON.stringify(odd)).not.toContain(FAKE_HOST_SENTINEL)
        expect(JSON.stringify(odd)).not.toContain("x".repeat(201))
      })
    })
  })
})
