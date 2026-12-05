/**
 * sandbox-shot - 给「试运行沙箱」面板(一期)出截图,顺带跑一遍纯文本渲染的行为守卫
 * (方案 out/sandbox-panel-plan.md 第 11 节;实例状态怎么摆照 10.3,与 test/wb-studio-sandbox.test.ts 同一套做法)
 *
 * 用法(在仓库根目录下跑;--out 相对当前目录解析):
 *   bun tools/probes/sandbox-shot.mjs --chrome "<浏览器 exe>" --out "<输出目录>"
 *
 * 隔离:探针自己起工坊实例 —— 临时目录、随机端口、假的语料根与假的 sandbox.py(test/fixtures/sandbox-fake-forge),
 * 钉版现算;不碰任何在跑的工坊。
 *   - 起实例之前断言端口不是 5099;浏览器的调试端口同样断言;浏览器只打开自己起的那个实例的地址;
 *   - 不接受 --url 参数(传了直接退出),从结构上就没法指向真实实例;
 *   - 解释器:环境变量 WB_TEST_PYTHON → 仓库里的 _py/python.exe(存在才用)→ PATH 上的 python,要 3.10 以上;
 *   - openBrowser:false、WB_STUDIO_NOWINDOW=1:实例不会去开系统浏览器。
 *
 * 截图前每张图都核过页面确实处在那张图说的状态(文字、按钮灰不灰、哪一块看得见),核不过就不算出了这张图。
 * 另外每张图都核两件方案里的硬要求(方案 7.4、7.10、11.1),核不过同样不出图:
 *   - 颜色:红、橙、绿(连工坊的错误色 --err-ink / --err-bg / --err-border 一起算)只许出现在图标、竖线、进度条上;
 *     按色相判文字色、底色、四条边,只看画得出来的元素;
 *   - 图标和文字同时在:结果卡标题、提示条第一行、七步格表头、准备动作标签,开头都得是图标。
 * 为了把整个面板收进一张静图,截的时候临时放开三处限制,截完就还原:设置面板的限高、原始事件流的滚动框、
 * 插件下拉(关闭着的 select 在截图里只看得到选中的那一项,看不见分组标题和不可选的那一项,所以 p1-01、p1-21
 * 把它按展开的样子截)。除此之外不改动页面。
 *
 * 行为守卫(方案 7.10):页面脚本运行之前,给 #tab-sandbox 子树装 innerHTML / outerHTML / insertAdjacentHTML 的
 * 陷阱,另外记下每个由 createElement 造出来的元素;跑一遍 case.xss(detail 和 export.result 里带 HTML)之后,
 * 数 #tab-sandbox 里的 img、script 元素,应为 0,陷阱没被触发过,也没有一个元素是解析 HTML 解析出来的。
 * 最后另开一页做两项自检:守卫自检(故意按三种写法违规,每一种都要被抓到)、颜色核对自检(故意放七种红字、红底、
 * 橙边,每一种都要被报出来,左竖线和图标不该被报)。自检不过,「没有被触发」「颜色核对通过」都不可信。
 *
 * 退出码:0 = 清单里的图全部出齐,且行为守卫没有被触发,且颜色核对(含自检)通过;其余都不是 0,输出里写明是哪一项没做到。
 *   1 = 有图没出 / 守卫被触发 / 颜色核不过;2 = 参数或环境不对(浏览器、解释器、输出目录),一张都没截。
 */
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"

// 仓库根目录:本文件在 <仓库>/tools/probes/ 下
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const FAKE_FORGE = join(ROOT, "test", "fixtures", "sandbox-fake-forge")
const FORGE_SRC = join("plugin-forge", "src")
const FORGE_SCRIPT = join(FORGE_SRC, "skills", "neko-plugin-sandbox", "scripts", "sandbox.py")
const FORGE_PIN = join("packs", "neko-plugin", "skill", "neko-plugin-dev", "references", "forge-pin.json")
const WORKBENCH_FILES = ["pull_forge.cjs", "pull_pinned.cjs", "corpus-lock.cjs", "fetch_corpus.cjs"]
const WIN = process.platform === "win32"
/** 真实工坊的端口:探针用到的每一个端口在用之前都断言不是它 */
const REAL_PORT = 5099
/** 视口:设置面板不限高时整张结果卡有一千多像素高,4000 够放(方案 11.1);不够时按实际高度再拉 */
const VIEW = { width: 1280, height: 4000 }
const RUN_EVENT_V1 = "neko-sandbox/run-event@1"
const LOG = "[sandbox-shot] "
const fakeSource = () => readFileSync(join(FAKE_FORGE, FORGE_SCRIPT), "utf8")
const requireCjs = createRequire(import.meta.url)

/** 清单:文件名 → 这张图是什么。出完按它逐个核对文件在不在。 */
const SHOTS = [
  ["p1-01-form.png", "初始态:表单、插件的两个分组、入口、参数"],
  ["p1-02-no-forge.png", "还没取到 forge 的引导态和可复制的整行命令"],
  ["p1-03-running.png", "运行中:走到第 4 步、进程号、停止按钮、计时"],
  ["p1-04-result-0.png", "退出码 0 的结果卡,返回结果展开"],
  ["p1-05-confirm-unchecked.png", "退出码 20 的确认卡:没勾选,按钮灰着"],
  ["p1-06-confirm-checked.png", "同一张卡:全部勾选,按钮可点"],
  ["p1-07-result-10.png", "退出码 10 的结果卡(失败说明和下一步)"],
  ["p1-08-result-11.png", "退出码 11 的结果卡"],
  ["p1-08-result-12.png", "退出码 12 的结果卡"],
  ["p1-08-result-13.png", "退出码 13 的结果卡"],
  ["p1-08-result-14.png", "退出码 14 的结果卡"],
  ["p1-08-result-16.png", "退出码 16 的结果卡"],
  ["p1-09-ast-fallback.png", "ast-fallback 提示条"],
  ["p1-10-stopped.png", "已停止卡"],
  ["p1-11-raw-stream.png", "原始事件流展开:版本不认识、不是 JSON、export 折叠着"],
  ["p1-12-yes-mark.png", "带 --yes 重跑时的标记(旁边亮着确认过的那几项)"],
  ["p1-13-dark-progress.png", "暗夜黑:进度条"],
  ["p1-13-dark-result.png", "暗夜黑:结果卡"],
  ["p1-13-dark-confirm.png", "暗夜黑:确认卡"],
  ["p1-14-default-result.png", "默认主题:结果卡"],
  ["p1-14-default-confirm.png", "默认主题:确认卡"],
  ["p1-14-sky-result.png", "天空蓝:结果卡"],
  ["p1-14-sky-confirm.png", "天空蓝:确认卡"],
  ["p1-14-white-result.png", "纯净白:结果卡"],
  ["p1-14-white-confirm.png", "纯净白:确认卡"],
  ["p1-15-prep-failed.png", "准备动作没成功"],
  ["p1-16-stop-unconfirmed.png", "没确认停掉"],
  ["p1-17-spawn-failed.png", "沙箱脚本没起来"],
  ["p1-18-forge-newer.png", "forge 比面板新的提示"],
  ["p1-18b-extra-files.png", "有核对不到的文件的提示"],
  ["p1-19-no-venv.png", "这台机器现在准备不了沙箱"],
  ["p1-20-host-down.png", "宿主没起来(并入的说明带着「来自第 6 步」)"],
  ["p1-21-external-mode.png", "外部模式:「工作区里的插件」一组不可选,给手动放入的整行命令"],
]

// ---------------------------------------------------------------- 解释器

/** 解释器找的顺序见文件头。找不到、或版本不够时 path 是空串,原因写在 why 里。 */
function resolvePython() {
  const envPy = String(process.env.WB_TEST_PYTHON || "").trim()
  if (envPy) {
    if (!existsSync(envPy)) return { path: "", why: "环境变量 WB_TEST_PYTHON 指的文件不在:" + envPy }
    return checkPython(envPy)
  }
  const bundled = join(ROOT, "_py", WIN ? "python.exe" : join("bin", "python"))
  if (existsSync(bundled)) return checkPython(bundled)
  const onPath = spawnSync("python", ["-B", "-c", "import sys; print(sys.executable)"], { encoding: "utf8", windowsHide: true })
  const found = onPath.status === 0 ? String(onPath.stdout || "").trim() : ""
  if (!found) return { path: "", why: "没找到 Python:环境变量 WB_TEST_PYTHON 没设,仓库里没有 _py/python.exe,PATH 上也没有 python" }
  return checkPython(found)
}

function checkPython(py) {
  const r = spawnSync(py, ["-B", "-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 3)"], { encoding: "utf8", windowsHide: true })
  if (r.status !== 0) return { path: "", why: "解释器 " + py + " 跑不了,或者版本不到 3.10(假脚本要 3.10 以上)" }
  const v = spawnSync(py, ["-B", "-c", "import sys; print(sys.version.split()[0])"], { encoding: "utf8", windowsHide: true })
  return { path: py, why: "", version: String(v.stdout || "").trim() }
}

/** 起进程的这个解释器自己有没有 venv(与后端 probeSandboxEnv 同一句):没有 venv 又没有 uv 时,面板才给「准备不了沙箱」那句话 */
const hasVenv = (py) => spawnSync(py, ["-I", "-B", "-c", "import venv, ensurepip"], { stdio: "ignore", windowsHide: true }).status === 0

// ---------------------------------------------------------------- 隔离实例

/** 拿一个空闲端口:先让 OS 分配,立刻释放,再交给被测进程。 */
const freePort = () => new Promise((res, rej) => {
  const srv = createServer()
  srv.once("error", rej)
  srv.listen(0, "127.0.0.1", () => {
    const a = srv.address()
    const port = typeof a === "object" && a ? a.port : 0
    srv.close(() => res(port))
  })
})

function assertNotReal(port, what) {
  if (port === REAL_PORT) throw new Error(what + "随机到的端口是 5099(真实工坊的端口),中止")
}

const tmpDirs = []

function touch(file, body = "") {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body, "utf8")
}

/** 工作区插件和沙箱插件都带这些入口:第一个是普通入口,其余是假脚本的剧本 */
const ENTRY_IDS = ["demo.echo", "case.exit0", "case.exit10", "case.exit11", "case.exit12", "case.exit13", "case.exit13nohost",
  "case.exit14", "case.exit16", "case.exit20", "case.ast", "case.noise", "case.hang", "case.xss"]

/** 插件目录:plugin.toml + 带若干 @plugin_entry 的 __init__.py。入口 id 就是假脚本的剧本名,面板扫到了才会列进入口下拉。 */
function makePlugin(dir) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin.toml"), '[plugin]\nid = "demo"\nname = "示例插件"\nversion = "1.0.0"\n\n[plugin_runtime]\nauto_start = true\n', "utf8")
  const defs = ENTRY_IDS.map((id, i) => `@plugin_entry(id="${id}", name="回声")\ndef _entry_${i}(args):\n    return {"success": True}\n\n`)
  writeFileSync(join(dir, "__init__.py"), "from plugin.sdk import plugin_entry\n\n" + defs.join(""), "utf8")
}

/** 按磁盘上的假 forge 现算树哈希,写一份 forge-pin.json(字段按 pin 的形状填)。 */
function writeForgePin(s) {
  const locklib = requireCjs(join(s.dir, "workbench", "corpus-lock.cjs"))
  const m = locklib.treeHash(join(s.corpus, FORGE_SRC))
  if (!m) throw new Error("假 forge 的树哈希算不出来:" + join(s.corpus, FORGE_SRC))
  const pin = {
    schema: 2, slug: "plugin-forge", kind: "forge", source: "example/plugin-forge", ref: "main",
    commit: "0123456789abcdef0123456789abcdef01234567", version: "9.9.9",
    computedHash: m.computedHash, files: m.files, transport: "git",
  }
  mkdirSync(dirname(join(s.dir, FORGE_PIN)), { recursive: true })
  writeFileSync(join(s.dir, FORGE_PIN), JSON.stringify(pin, null, 2) + "\n", "utf8")
}

/** 换一份 sandbox.py 并重算 pin:「forge 比面板新」要的是核对通过、只是版本不对。 */
const swapForge = (s, body) => { writeFileSync(join(s.corpus, FORGE_SCRIPT), body, "utf8"); writeForgePin(s) }

/** 在临时目录起一个实例,等到 /api/health 回的 workspace 确实是本次的临时目录。 */
async function startStudio(opts = {}) {
  // tmpdir() 在 Windows 上常是 8.3 短名:换成真实路径
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "wbstudio-sbshot-")))
  tmpDirs.push(dir)
  let child = null
  let buf = ""
  const waitExit = (proc) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
    return Promise.race([new Promise((r) => proc.once("exit", () => r(true))), new Promise((r) => setTimeout(() => r(false), 2000))])
  }
  try {
    copyFileSync(join(ROOT, "wb-studio.mjs"), join(dir, "wb-studio.mjs"))
    copyFileSync(join(ROOT, "wb-agent-lib.mjs"), join(dir, "wb-agent-lib.mjs"))
    cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true })
    mkdirSync(join(dir, "workbench"), { recursive: true })
    for (const f of WORKBENCH_FILES) copyFileSync(join(ROOT, "workbench", f), join(dir, "workbench", f))
    const ws = join(dir, "workspace")
    makePlugin(join(ws, "demo"))
    const corpus = join(dir, "corpus")
    if (!opts.noForge) {
      mkdirSync(dirname(join(corpus, FORGE_SCRIPT)), { recursive: true })
      cpSync(join(FAKE_FORGE, FORGE_SRC), join(corpus, FORGE_SRC), { recursive: true })
      writeForgePin({ dir, corpus })
    }
    const root = join(dir, "sandbox")
    if (opts.sandboxConfig) touch(join(root, "config.json"), JSON.stringify(opts.sandboxConfig))
    if (opts.seedSandboxPlugin) makePlugin(join(root, "repo", "plugin", "plugins", "demo"))
    // 外部模式:用户自己的 N.E.K.O 源码目录(放在实例目录里的另一处,不在沙箱根里),里面已经有一个插件
    if (opts.external) {
      const repo = join(dir, "neko-src")
      makePlugin(join(repo, "plugin", "plugins", "demo"))
      touch(join(root, "config.json"), JSON.stringify({ mode: "external", repo }))
    }
    // apis.json 必须先于进程启动落盘:有有效密钥 `/` 才回主页
    touch(join(dir, "runtime", "apis.json"), JSON.stringify({
      enabledId: "api_a",
      items: [{ id: "api_a", name: "测试号", baseURL: "https://api-a.test/v1", apiKey: "sk-aaa1111", modelID: "model-a1", models: ["model-a1"], protocol: "openai" }],
    }, null, 2) + "\n")

    const port = await freePort()
    assertNotReal(port, "实例的")
    const python = opts.noPython ? join(dir, "no-such-python", "python.exe") : opts.pythonPath
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port,
      engineMode: "cli",          // 不启引擎
      engineCmd: [],
      openBrowser: false,
      openMode: "browser",
      workspace: "./workspace",
      pythonPath: python,
      sandboxPython: "",
      sandboxRoot: "./sandbox",
      timeoutSec: 120,
    }, null, 2) + "\n", "utf8")

    const env = { ...process.env, WB_STUDIO_NOWINDOW: "1", NEKO_CORPUS_DIR: corpus }
    if (opts.emptyPath) {
      // 把实例的 PATH 换成一个空目录:「找不到解释器 / uv」不能靠这台机器碰巧没装
      const empty = join(dir, "empty-path")
      mkdirSync(empty, { recursive: true })
      for (const k of Object.keys(env)) if (k.toLowerCase() === "path") env[k] = empty
    }
    const proc = spawn(process.execPath, [join(dir, "wb-studio.mjs")], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] })
    child = proc
    proc.stdout.on("data", (b) => { buf += String(b) })
    proc.stderr.on("data", (b) => { buf += String(b) })

    const base = `http://127.0.0.1:${port}`
    const deadline = Date.now() + 30000
    for (;;) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error("实例启动即退出(exit=" + proc.exitCode + ", signal=" + proc.signalCode + "):\n" + buf.slice(-2000))
      }
      try {
        const r = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1200) })
        if (r.ok) {
          const h = await r.json()
          // 只有 workspace 指向本次临时目录,才算「这就是我起的那个」
          if (String(h.workspace || "").includes(basename(dir))) break
        }
      } catch {}
      if (Date.now() > deadline) throw new Error("30 秒内没等到本实例的 /api/health。输出:\n" + buf.slice(-2000))
      await sleep(300)
    }
    const token = readFileSync(join(dir, "runtime", "studio-token.txt"), "utf8").trim()
    if (!token) throw new Error("studio-token.txt 为空")

    return {
      base, port, dir, corpus, root, ws,
      out: () => buf,
      get: (path) => fetch(base + path),
      post: (path, body) => fetch(base + path, {
        method: "POST", headers: { "content-type": "application/json", "x-wb-token": token }, body: JSON.stringify(body),
      }),
      stop: async () => {
        try { proc.kill("SIGKILL") } catch {}
        await waitExit(proc)
      },
    }
  } catch (e) {
    if (child) { try { child.kill("SIGKILL") } catch {} ; await waitExit(child) }
    throw e
  }
}

function pidAlive(pid) {
  if (!pid) return false
  if (WIN) {
    const r = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true })
    return new RegExp(`"${pid}"`).test(String(r.stdout || ""))
  }
  try { process.kill(pid, 0); return true } catch { return false }
}

const killPid = (pid) => {
  if (WIN) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
  else { try { process.kill(pid, "SIGKILL") } catch {} }
}

/** 一段动作结束(或出错)之后兜的底:还有在跑的试运行就停掉,停不掉的按 pid 收掉(假脚本的 case.hang 会睡 60 秒)。 */
async function settleRun(s) {
  try {
    const run = (await (await s.get("/api/sandbox/status")).json()).running
    if (run && run.alive) {
      await s.post("/api/sandbox/stop", { runId: run.id })
      for (let i = 0; i < 40 && pidAlive(run.pid); i++) await sleep(250)
      if (pidAlive(run.pid)) killPid(run.pid)
    }
  } catch {}
}

// ---------------------------------------------------------------- 浏览器与 CDP

/** 最小的 CDP 客户端:一个 WebSocket、按 id 配对;事件交给 onEvent。 */
class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url)
    this.url = url
    this.seq = 0
    this.pending = new Map()
    this.onEvent = null
  }
  open() {
    return new Promise((res, rej) => {
      this.ws.onopen = res
      this.ws.onerror = () => rej(new Error("连不上调试端口:" + this.url))
      this.ws.onmessage = (ev) => {
        const m = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data))
        if (m.id && this.pending.has(m.id)) {
          const p = this.pending.get(m.id)
          this.pending.delete(m.id)
          clearTimeout(p.timer)
          if (m.error) p.rej(new Error(m.error.message))
          else p.res(m.result)
        } else if (m.method && this.onEvent) this.onEvent(m)
      }
    })
  }
  send(method, params = {}, ms = 45000) {
    return new Promise((res, rej) => {
      const id = ++this.seq
      const timer = setTimeout(() => { this.pending.delete(id); rej(new Error(method + " 超过 " + ms + " 毫秒没应答")) }, ms)
      this.pending.set(id, { res, rej, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  close() { try { this.ws.close() } catch {} }
}

const evaluate = async (cdp, expression) => {
  const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
  if (r.exceptionDetails) {
    const d = r.exceptionDetails
    throw new Error("页面里执行出错:" + (d.exception?.description || d.exception?.value || d.text))
  }
  return r.result.value
}

/** 起无头浏览器。调试端口让浏览器自己挑(=0),从它的输出里读出来;profile 是一次性的临时目录。
 *  除了自己起的实例,不跟外面有任何往来:不走代理,浏览器的后台联网(更新、同步、崩溃上报)全关。 */
async function launchBrowser(chromeExe, profileDir) {
  const proc = spawn(chromeExe, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profileDir}`, "--no-first-run", "--no-proxy-server",
    "--disable-gpu", `--window-size=${VIEW.width},1800`,
    "--disable-background-networking", "--disable-component-update", "--disable-sync", "--disable-default-apps",
    "--no-default-browser-check", "--disable-breakpad",
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] })
  // 没起来就按进程树收掉,不留一个没人管的浏览器
  const killTree = () => {
    if (proc.exitCode !== null || proc.signalCode !== null) return
    if (WIN) spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    else { try { proc.kill("SIGKILL") } catch {} }
  }
  try {
    let timer = null
    const port = await new Promise((res, rej) => {
      let text = ""
      const fail = (why) => { clearTimeout(timer); killTree(); rej(new Error(why + ";" + text.slice(-400).trim())) }
      const pick = (b) => {
        text += String(b)
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(text)
        if (m) { clearTimeout(timer); res(Number(m[1])) }
      }
      proc.stdout.on("data", pick)
      proc.stderr.on("data", pick)
      timer = setTimeout(() => fail("20 秒内浏览器没报出调试端口"), 20000)
      proc.once("error", (e) => fail("浏览器起不来:" + e.message))
      proc.once("exit", (code) => fail("浏览器一起就退出了(code=" + code + ")"))
    })
    assertNotReal(port, "浏览器的调试")
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()
    return { proc, port, version }
  } catch (e) { killTree(); throw e }
}

/** 收掉浏览器:先请它自己退(Browser.close),不退再按进程树强杀;最后删 profile。 */
async function closeBrowser(browser, profileDir) {
  const { proc } = browser
  let onExit = null
  const exited = new Promise((r) => { onExit = () => r(true); proc.once("exit", onExit) })
  try {
    const bws = new WebSocket(browser.version.webSocketDebuggerUrl)
    await new Promise((res, rej) => { bws.onopen = res; bws.onerror = rej })
    bws.send(JSON.stringify({ id: 1, method: "Browser.close" }))
    await Promise.race([exited, sleep(3000)])
    bws.close()
  } catch {}
  if (proc.exitCode === null && proc.signalCode === null) {
    if (WIN) spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    else { try { proc.kill("SIGKILL") } catch {} }
    await Promise.race([exited, sleep(5000)])
  }
  // 等子进程把手里的文件放开,再删 profile
  for (let i = 0; i < 12 && existsSync(profileDir); i++) {
    try { rmSync(profileDir, { recursive: true, force: true }) } catch { await sleep(500) }
  }
  return !existsSync(profileDir)
}

/** 开一个新标签连到隔离实例:页面脚本运行之前先装守卫,然后才导航。 */
async function openPage(ctx, s) {
  const created = await (await fetch(`http://127.0.0.1:${ctx.browser.port}/json/new?about:blank`, { method: "PUT" })).json()
  const cdp = new Cdp(created.webSocketDebuggerUrl)
  await cdp.open()
  const dialogs = []
  const pageErrors = []
  cdp.onEvent = (m) => {
    if (m.method === "Page.javascriptDialogOpening") {
      dialogs.push(String(m.params.message || ""))
      cdp.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {})
    } else if (m.method === "Runtime.exceptionThrown") {
      const d = m.params.exceptionDetails
      pageErrors.push(String(d?.exception?.description || d?.text || "").split("\n")[0])
    }
  }
  let closed = false
  const page = {
    cdp,
    dialogs,
    pageErrors,
    call: (name, ...args) => evaluate(cdp, `__shot[${JSON.stringify(name)}](${args.map((a) => JSON.stringify(a)).join(",")})`),
    evaluate: (expression) => evaluate(cdp, expression),
    close: async () => {
      if (closed) return null
      closed = true
      const report = await evaluate(cdp, "window.__sbGuard ? window.__sbGuard.report() : null").catch(() => null)
      cdp.close()
      try { await fetch(`http://127.0.0.1:${ctx.browser.port}/json/close/${created.id}`) } catch {}
      return report
    },
  }
  const bail = async (e) => { await page.close(); throw e }
  const pageUrl = s.base + "/"
  const u = new URL(pageUrl)
  if (u.hostname !== "127.0.0.1" || u.port === String(REAL_PORT)) await bail(new Error("要打开的不是隔离实例的地址:" + pageUrl))
  await cdp.send("Page.enable")
  await cdp.send("Runtime.enable")
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: GUARD_INIT })
  await cdp.send("Emulation.setDeviceMetricsOverride", { ...VIEW, deviceScaleFactor: 1, mobile: false })
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
  await cdp.send("Page.navigate", { url: pageUrl })
  // 等主页的脚本跑完(设置按钮和沙箱面板的骨架都在)
  let ready = false
  for (let i = 0; i < 200 && !ready; i++) {
    ready = await evaluate(cdp, "document.readyState === 'complete' && !!document.getElementById('sbRun')").catch(() => false)
    if (!ready) await sleep(50)
  }
  if (!ready) await bail(new Error("10 秒内主页没加载完:" + pageUrl))
  const where = await evaluate(cdp, "({ host: location.host, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, w: innerWidth, h: innerHeight })")
  if (where.host !== `127.0.0.1:${s.port}`) await bail(new Error("标签页不在隔离实例上:location.host 是 " + where.host))
  await evaluate(cdp, PAGE_LIB)
  return { page, where }
}

// ---------------------------------------------------------------- 页面里的两段脚本

/** 行为守卫(方案 7.10),在页面自己的世界里、页面脚本之前运行。 */
const GUARD_INIT = String.raw`(() => {
  if (window.__sbGuard) return
  const G = (window.__sbGuard = { hits: [], detached: [], dialogs: [], written: [], s0: null, s0Count: 0 })
  const born = new WeakSet()
  const inScope = (el) => {
    try { return !!el && el.nodeType === 1 && (el.id === "tab-sandbox" || !!el.closest("#tab-sandbox")) } catch (e) { return false }
  }
  const desc = (el) => {
    if (!el) return "?"
    if (el.nodeType !== 1) return "node" + el.nodeType
    const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).join(".") : ""
    return el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + cls
  }
  const where = () => (new Error().stack || "").split("\n").slice(3, 8).map((s) => s.trim()).join(" | ")
  const hit = (what, el) => { G.hits.push({ what, el: desc(el), where: where(), text: String((el && el.textContent) || "").slice(0, 60) }) }
  // 还没挂上文档的元素上写了 HTML:先记着,回头再看它是不是进了面板子树
  const later = (el) => { if (el && el.nodeType === 1 && !el.isConnected && G.detached.length < 5000) G.detached.push(el) }
  const wrapSetter = (proto, name) => {
    const d = Object.getOwnPropertyDescriptor(proto, name)
    if (!d || !d.set) return
    Object.defineProperty(proto, name, {
      configurable: true, enumerable: d.enumerable, get: d.get,
      set(value) {
        if (inScope(this)) hit(name, this)
        else later(this)
        return d.set.call(this, value)
      },
    })
  }
  wrapSetter(Element.prototype, "innerHTML")
  wrapSetter(Element.prototype, "outerHTML")
  if (typeof ShadowRoot !== "undefined") wrapSetter(ShadowRoot.prototype, "innerHTML")
  const wrapAdjacent = (proto) => {
    const orig = proto && proto.insertAdjacentHTML
    if (typeof orig !== "function") return
    proto.insertAdjacentHTML = function (pos, html) {
      const tgt = this.nodeType === 11 ? this.host : this
      // 往 #tab-sandbox 自己的前后插:插进去的东西是它的兄弟,不在子树里,但一样是动了面板
      if (inScope(tgt) || (tgt && tgt.id === "tab-sandbox")) hit("insertAdjacentHTML", tgt)
      else later(tgt)
      return orig.call(this, pos, html)
    }
  }
  wrapAdjacent(Element.prototype)
  wrapAdjacent(DocumentFragment.prototype)
  const contextual = Range.prototype.createContextualFragment
  Range.prototype.createContextualFragment = function (html) {
    const n = this.startContainer
    const el = n.nodeType === 1 ? n : n.parentElement
    if (inScope(el)) hit("createContextualFragment", el)
    return contextual.call(this, html)
  }
  // document.write 是每个文档自己的方法;这个工坊的主页不用它,所以只记不执行(真执行会把整页冲掉)
  for (const name of ["write", "writeln"]) {
    document[name] = function () { G.written.push(name + ":" + String(arguments[0] || "").slice(0, 60)) }
  }
  const setAttribute = Element.prototype.setAttribute
  Element.prototype.setAttribute = function (name, value) {
    if (inScope(this) && (/^on/i.test(name) || name === "srcdoc")) hit("setAttribute(" + name + ")", this)
    return setAttribute.call(this, name, value)
  }
  // 记下 createElement 造出来的元素:面板子树里凡不是骨架、也不是这么造出来的,都是解析 HTML 解析出来的
  for (const name of ["createElement", "createElementNS"]) {
    const orig = Document.prototype[name]
    Document.prototype[name] = function () { const n = orig.apply(this, arguments); if (n && n.nodeType === 1) born.add(n); return n }
  }
  const legit = (el) => born.has(el) || !!(G.s0 && G.s0.has(el))
  const clone = Node.prototype.cloneNode
  Node.prototype.cloneNode = function (deep) {
    const n = clone.call(this, deep)
    if (this.nodeType === 1 && n && n.nodeType === 1 && legit(this)) {
      born.add(n)
      if (deep) for (const d of n.querySelectorAll("*")) born.add(d)
    }
    return n
  }
  // 骨架:主页脚本跑完那一刻(DOMContentLoaded)面板子树里已有的元素
  const snap = () => {
    const root = document.getElementById("tab-sandbox")
    if (!root) return
    G.s0 = new Set([root].concat([...root.querySelectorAll("*")]))
    G.s0Count = G.s0.size
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", snap)
  else snap()
  // 停止按钮先弹 confirm():探针替用户点「确定」,并记下问过
  window.confirm = (msg) => { G.dialogs.push("confirm:" + String(msg).slice(0, 40)); return true }
  // 真弹出来的 alert 只有被注入的脚本才会触发:记下,不弹
  window.alert = (msg) => { G.dialogs.push("alert:" + String(msg).slice(0, 60)) }
  G.report = () => {
    const root = document.getElementById("tab-sandbox")
    const base = { hits: G.hits, written: G.written, dialogs: G.dialogs, foreign: [], leaked: [], imgs: 0, scripts: 0, s0Count: G.s0Count }
    if (!root || !G.s0) return base
    const foreign = []
    for (const el of root.querySelectorAll("*")) if (!born.has(el) && !G.s0.has(el)) foreign.push(desc(el))
    base.foreign = foreign
    base.leaked = G.detached.filter(inScope).map(desc)
    base.imgs = root.querySelectorAll("img").length
    base.scripts = root.querySelectorAll("script").length
    return base
  }
})()`

/** 探针放在页面里的帮手:开面板、填表、点按钮、等状态。只做用户在界面上做得到的事。 */
const PAGE_LIB = String.raw`(() => {
  if (window.__shot) return
  const $ = (id) => document.getElementById(id)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const txt = (el) => (el ? el.textContent : "")
  const RUN_LABEL = "▶ 开始试运行"
  const cardButton = (text) => [...$("sbCard").querySelectorAll("button")].find((b) => b.textContent.includes(text))
  const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  async function waitFor(fn, ms, label) {
    const end = Date.now() + ms
    for (;;) {
      let v = null
      try { v = fn() } catch (e) { v = null }
      if (v) return v
      if (Date.now() > end) throw new Error("等不到:" + label + ";此刻 → 提示区:" + txt($("sbGate")).slice(0, 140) + " | 按钮旁:" + txt($("sbMsg")).slice(0, 140) + " | 卡片:" + txt($("sbCard")).slice(0, 140))
      await sleep(50)
    }
  }
  const S = (window.__shot = {
    async open() {
      if (!$("setpanel").classList.contains("open")) $("setbtn").click()
      document.querySelector('.sptab[data-tab="sandbox"]').click()
      // sbOpen() 是异步的(动态 import → status → targets),没有「画完了」的信号:等说明区有了字、下拉里有了分组
      await waitFor(() => $("sbFoot").childElementCount > 0 && !!$("sbPlugin").querySelector("optgroup"), 30000, "沙箱面板打开")
      await sleep(200)
      return true
    },
    async refresh(text) {
      $("sbRefresh").click()
      await waitFor(() => txt($("sbGate")).includes(text), 30000, "刷新后提示区出现「" + text + "」")
      await sleep(250)
      return true
    },
    // 刷新之后提示区收起来、运行按钮又能点了(forge 又核对得过了)
    async refreshClear() {
      $("sbRefresh").click()
      await waitFor(() => !$("sbGate").textContent.trim() && !$("sbRun").disabled, 30000, "刷新后面板回到可用")
      await sleep(250)
      return true
    },
    async theme(t) { applyTheme(t); await sleep(120); return document.body.className },
    async pick(ref) {
      const s = $("sbPlugin")
      if (![...s.options].some((o) => o.value === ref && !o.disabled)) throw new Error("插件下拉里没有可选的 " + ref)
      s.value = ref
      s.dispatchEvent(new Event("change"))
      await sleep(60)
    },
    async entry(id) {
      const s = $("sbEntry")
      if (![...s.options].some((o) => o.value === id)) throw new Error("入口下拉里没有 " + id)
      s.value = id
      s.dispatchEvent(new Event("change"))
      await sleep(60)
    },
    async args(text) { $("sbArgs").value = text; $("sbArgs").dispatchEvent(new Event("input")); await sleep(60) },
    // 点开始之前先盯着结果卡:试运行快的时候「试运行中…」一闪就过,靠「卡片变过、按钮文字回到原样」认结束
    watch() {
      const w = { n: 0 }
      w.mo = new MutationObserver((recs) => { w.n += recs.length })
      w.mo.observe($("sbCard"), { childList: true, subtree: true, characterData: true })
      S._watch = w
    },
    run() {
      const b = $("sbRun")
      if (b.disabled) throw new Error("开始按钮是灰着的:" + [b.title, txt($("sbArgsErr")), txt($("sbTimeoutErr")), txt($("sbEntryErr"))].filter(Boolean).join(" "))
      b.click()
    },
    // 等到这次试运行结束(结果卡画出来、运行按钮回到「▶ 开始试运行」);没开始成(应答 4xx / 5xx)就把那句原因抛出来
    async settled() {
      const w = S._watch
      S._watch = null
      if (!w) throw new Error("没有先 watch()")
      try {
        await waitFor(() => (w.n > 0 && $("sbRun").textContent.trim() === RUN_LABEL) || $("sbMsg").classList.contains("bad"), 60000, "试运行结束")
        if (!(w.n > 0)) throw new Error("没能开始:" + txt($("sbMsg")))
      } finally { w.mo.disconnect() }
      await sleep(150)
      return txt($("sbCard")).slice(0, 200)
    },
    async running(label) {
      await waitFor(() => txt($("sbCard")).includes("正在试运行") && txt($("sbProgress")).includes(label) && $("sbRun").textContent.trim() === "⏳ 试运行中…", 40000, "运行到「" + label + "」")
      await sleep(250)
      return true
    },
    // 等卡片上的计时走过 sec 秒(刚起跑那一瞬是「已进行 0 分 0 秒」,看不出在计时)
    async elapsed(sec) {
      const gone = () => { const m = /已进行 (\d+) 分 (\d+) 秒/.exec(txt($("sbCard"))); return !!m && Number(m[1]) * 60 + Number(m[2]) >= sec }
      await waitFor(gone, 20000, "计时到 " + sec + " 秒")
      return true
    },
    // 原始事件流看完折回去:后面几张图里它按默认的样子收着
    rawClose() { $("sbRaw").open = false },
    async stop() {
      const b = cardButton("按 PID 停止")
      if (!b) throw new Error("卡片上没有停止按钮")
      b.click()
    },
    async click(text) {
      const b = cardButton(text)
      if (!b) throw new Error("卡片上没有按钮「" + text + "」")
      if (b.disabled) throw new Error("按钮「" + text + "」是灰着的")
      b.click()
      await sleep(120)
    },
    // 逐个勾上确认卡上的勾选框(每点一下卡片就重画,所以每次重新找);返回勾上的个数
    async checkAll() {
      for (let i = 0; i < 20; i++) {
        const cb = [...$("sbCard").querySelectorAll("input[type=checkbox]")].find((c) => !c.checked)
        if (!cb) break
        cb.click()
        await sleep(80)
      }
      return [...$("sbCard").querySelectorAll("input[type=checkbox]")].filter((c) => c.checked).length
    },
    async step(i) {
      const hs = $("sbProgress").querySelectorAll("button.sb-step-h")
      if (!hs[i]) throw new Error("进度条上没有第 " + (i + 1) + " 步")
      hs[i].click()
      await sleep(150)
    },
    // 原始事件流:展开外层,再点开摘要里含这些片段的行;其余的行保持默认(被拒收的行默认折叠)
    async raw(openWhere) {
      $("sbRaw").open = true
      const dets = [...$("sbRawBody").querySelectorAll("details.sb-line")]
      for (const d of dets) if ((openWhere || []).some((p) => d.querySelector(":scope > summary").textContent.includes(p))) d.open = true
      await sleep(150)
      return dets.map((d) => d.querySelector(":scope > summary").textContent + (d.open ? "  [展开]" : "  [折叠]"))
    },
    async expandExport() {
      const ph = $("sbRawBody").querySelector("details.sb-line[open] details")
      if (!ph) throw new Error("展开着的那一行里没有 export 占位")
      ph.open = true
      await sleep(150)
    },
    rules(list) {
      const bad = []
      for (const [sel, kind, val] of list) {
        // 「图标和文字同时在」:匹配到的每一段,开头都得是图标(字母、数字、汉字以外的字符);一张图里没有这一块,这条自然空过
        if (kind === "startsIcon") {
          for (const x of document.querySelectorAll(sel)) {
            const t = x.textContent.trim()
            if (t && /[\p{L}\p{N}]/u.test(t[0])) bad.push(sel + " 的开头没有图标:" + t.slice(0, 40))
          }
          continue
        }
        const el = document.querySelector(sel)
        if (!el) { bad.push("找不到 " + sel); continue }
        const t = el.textContent
        if (kind === "has" && !t.includes(val)) bad.push(sel + " 里没有「" + val + "」,实际是:" + t.slice(0, 110))
        else if (kind === "no" && t.includes(val)) bad.push(sel + " 里不该有「" + val + "」")
        else if (kind === "shown" && (getComputedStyle(el).display === "none" || el.offsetParent === null)) bad.push(sel + " 应当看得见")
        else if (kind === "hidden" && getComputedStyle(el).display !== "none") bad.push(sel + " 应当藏着")
        else if (kind === "enabled" && el.disabled) bad.push(sel + " 应当能点")
        else if (kind === "disabled" && !el.disabled) bad.push(sel + " 应当是灰的")
        else if (kind === "btnOn" || kind === "btnOff") {
          const b = [...el.querySelectorAll("button")].find((x) => x.textContent.includes(val))
          if (!b) bad.push(sel + " 里没有按钮「" + val + "」")
          else if (kind === "btnOn" && b.disabled) bad.push("按钮「" + val + "」应当能点,现在是灰的")
          else if (kind === "btnOff" && !b.disabled) bad.push("按钮「" + val + "」应当是灰的,现在能点")
        } else if (kind === "groups") {
          const got = [...el.querySelectorAll("optgroup")].map((g) => g.label)
          if (got.join("|") !== val.join("|")) bad.push(sel + " 的分组是「" + got.join(" / ") + "」,应当是「" + val.join(" / ") + "」")
        } else if (kind === "optOff") {
          const o = [...el.options].find((x) => x.textContent === val)
          if (!o || !o.disabled) bad.push(sel + " 里应当有一枚不可选的「" + val + "」")
        } else if (kind === "is") {
          // 这张图自己的几句断言:对选中的元素求值
          let ok = false
          try { ok = !!new Function("el", "return !!(" + val + ")")(el) } catch (e) { ok = false }
          if (!ok) bad.push(sel + " 上这句话不成立:" + val)
        }
      }
      return bad
    },
    // 颜色核对(核不过,这张图就不算出了):红、橙、绿只许出现在图标、竖线、进度条上。按色相判,不按几个写死的色值 ——
    // 工坊的错误色 --err-ink(默认 #5a1f1c、暗夜黑 #f2b8b5)、--err-bg、--err-border,还有半透明的橙边、淡橙底,色相都在红、橙里。
    // 上一版只比三个色值、只看文字,暗红的标题和淡色的底都没抓到。只看画得出来的元素(藏着的、收在折叠里的不算)。
    //   文字:元素自己带着文字(字母、数字、汉字)而字色是红 / 橙 / 绿 —— 图标 span 里只有符号,不算;
    //   底色:任何元素的底色是红 / 橙 / 绿(进度条的填充除外);
    //   描边:四条边里任何一条是红 / 橙 / 绿,只有卡片、提示条、「等你确认」那一格的左边框(竖线)可以。
    colors() {
      const cs = getComputedStyle(document.body)
      const parse = (s) => {
        const m = /^rgba?\(([^)]+)\)$/.exec(String(s))
        if (!m) return null
        const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number)
        return p.length >= 3 ? { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 } : null
      }
      // 色 → 红 / 橙 / 绿 / ""(别的色相,或者饱和度低到看不出颜色)。半透明只看它的色相,不管掺了多少白
      const family = (c) => {
        if (!c || c.a < 0.02) return ""
        const mx = Math.max(c.r, c.g, c.b), mn = Math.min(c.r, c.g, c.b), d = mx - mn
        if (!d) return ""
        const l = (mx + mn) / 510, s = d / 255 / (1 - Math.abs(2 * l - 1))
        if (s < 0.12) return ""
        const h = (mx === c.r ? (c.g - c.b) / d + (c.g < c.b ? 6 : 0) : mx === c.g ? (c.b - c.r) / d + 2 : (c.r - c.g) / d + 4) * 60
        if (h >= 350 || h <= 16) return "红"
        if (h <= 45) return "橙"
        if (h >= 90 && h <= 170) return "绿"
        return ""
      }
      const SIDE = { Top: "上", Right: "右", Bottom: "下", Left: "左" }
      const where = (el) => el.tagName.toLowerCase() + (typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\s+/).join(".") : "") + "「" + el.textContent.trim().slice(0, 20) + "」"
      const used = new Set()
      const bad = []
      for (const el of document.getElementById("setpanel").querySelectorAll("*")) {
        if (!el.getClientRects().length) continue
        const st = getComputedStyle(el)
        if ([...el.childNodes].some((n) => n.nodeType === 3 && /[\p{L}\p{N}]/u.test(n.textContent))) {
          used.add(st.color)
          const f = family(parse(st.color))
          if (f) bad.push(f + "字:" + where(el) + " " + st.color)
        }
        const bg = family(parse(st.backgroundColor))
        if (bg && !el.matches(".sb-bar i")) bad.push(bg + "底:" + where(el) + " " + st.backgroundColor)
        for (const side of ["Top", "Right", "Bottom", "Left"]) {
          const f = family(parse(st["border" + side + "Color"]))
          if (!f || !(parseFloat(st["border" + side + "Width"]) > 0)) continue
          if (side === "Left" && el.matches(".sb-card, .sb-note, .sb-step.confirm")) continue
          bad.push(f + "边(" + SIDE[side] + "):" + where(el) + " " + st["border" + side + "Color"])
        }
      }
      return { theme: document.body.className.split(/\s+/).find((c) => c.startsWith("theme-")) || "theme-pink", ink: cs.getPropertyValue("--ink").trim(), errInk: cs.getPropertyValue("--err-ink").trim(), textColors: [...used], bad }
    },
    // 截图前:放开限高、回到顶部,量出面板的区域
    async prep(o) {
      const sp = $("setpanel")
      const raw = $("sbRawBody")
      sp.style.maxHeight = "none"
      sp.style.overflowY = "visible"
      sp.scrollTop = 0
      raw.style.maxHeight = o.raw ? "none" : ""
      raw.scrollTop = 0
      const sel = $("sbPlugin")
      // 多给一行:分组标题那一行比选项高,行数刚好相等时最后一项会被挤掉一半
      if (o.expand) sel.size = sel.querySelectorAll("option,optgroup").length + 1
      else sel.removeAttribute("size")
      await frames()
      const r = sp.getBoundingClientRect()
      return { x: r.left, y: r.top, w: r.width, h: r.height, bottom: r.bottom, vh: innerHeight, sy: scrollY }
    },
    restore() {
      const sp = $("setpanel")
      sp.style.maxHeight = ""
      sp.style.overflowY = ""
      $("sbRawBody").style.maxHeight = ""
      $("sbPlugin").removeAttribute("size")
    },
    frames() { return frames() },
    text(sel) { return txt(document.querySelector(sel)) },
    xss() {
      const t = $("tab-sandbox").textContent
      return {
        imgAsText: t.includes("<img src=x onerror=alert(1)>"),
        scriptAsText: t.includes("</pre><script>window.__sbXss=1</script>"),
        flag: window.__sbXss === undefined ? "" : "window.__sbXss 被赋值成 " + String(window.__sbXss),
      }
    },
  })
  return "ok"
})()`

/** 守卫自检用:故意在面板子树上违规三次 —— 面板里写 innerHTML、面板里 insertAdjacentHTML、先在面板外写好再挂进去。 */
const GUARD_SELFTEST = String.raw`(() => {
  const outside = document.createElement("div")
  outside.innerHTML = "<img src=x>"
  document.getElementById("sbCard").appendChild(outside)
  document.getElementById("sbMsg").innerHTML = "故意写进去的"
  document.getElementById("sbFoot").insertAdjacentHTML("beforeend", "<b>故意的</b>")
  const r = window.__sbGuard.report()
  return { hits: r.hits.map((h) => h.what + "@" + h.el), leaked: r.leaked, foreign: r.foreign, imgs: r.imgs }
})()`

// ---------------------------------------------------------------- 出图

function pngSize(buf) {
  if (buf.length < 33 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
}

/** 每张图都核:「图标和文字同时在」—— 结果卡的标题、提示条的第一行、七步格的表头、准备动作的标签,开头都得是图标。
 *  评审意见:p1-18 / p1-18b 的提示条只有竖线和文字。一张图里没有哪一块,那一条自然空过。 */
const ICON_RULES = [
  ["#sbCard .sb-card-t", "startsIcon"],
  ["#sbGate .sb-note", "startsIcon"],
  ["#sbProgress .sb-step-h", "startsIcon"],
  ["#sbProgress .sb-prep", "startsIcon"],
]

/** 截一张:先核状态,再放开限高、按 #setpanel 的区域出图,然后还原。核不过就抛错,这张不算出了。 */
async function shot(ctx, page, file, opts = {}) {
  const problems = []
  if (opts.theme) {
    // 默认主题(樱花粉)是基线:body 上没有 theme-* 类;其余三套各挂一个类
    const classes = (await page.call("theme", opts.theme)).split(/\s+/).filter((c) => c.startsWith("theme-"))
    const want = opts.theme === "pink" ? [] : ["theme-" + opts.theme]
    if (classes.join("|") !== want.join("|")) problems.push("主题没切到 " + opts.theme + "(body 上的主题类是「" + classes.join(" ") + "」)")
  }
  problems.push(...(await page.call("rules", [...ICON_RULES, ...(opts.rules || [])])))
  const colors = await page.call("colors")
  ctx.colors.set(file, colors)
  // 颜色核不过这张图就不出:目录里的图必须都是核过的(方案 11.1:绿、橙、红只出现在图标、竖线、进度条上)
  if (colors.bad.length) problems.push("颜色:" + colors.bad.slice(0, 8).join(";") + (colors.bad.length > 8 ? ";…共 " + colors.bad.length + " 处" : ""))
  if (problems.length) throw new Error(problems.join(";"))
  if ((await page.call("text", "#tab-sandbox")).includes(":" + REAL_PORT)) throw new Error("面板上出现了 :" + REAL_PORT)
  const measure = async () => {
    const p = await page.call("prep", { expand: opts.expand || "", raw: !!opts.raw })
    // 面板比视口还高(展开的原始流很长):把视口拉到够高再量一次
    if (p.bottom + 24 > p.vh) {
      await page.cdp.send("Emulation.setDeviceMetricsOverride", { width: VIEW.width, height: Math.ceil(p.bottom + 24), deviceScaleFactor: 1, mobile: false })
      return await page.call("prep", { expand: opts.expand || "", raw: !!opts.raw })
    }
    return p
  }
  const p = await measure()
  if (p.sy !== 0) throw new Error("页面被滚动了(scrollY=" + p.sy + ")")
  await sleep(60)
  const clip = { x: p.x, y: p.y, width: Math.ceil(p.w), height: Math.ceil(p.h), scale: 1 }
  let buf
  try {
    const r = await page.cdp.send("Page.captureScreenshot", { format: "png", clip })
    buf = Buffer.from(r.data, "base64")
  } finally { await page.call("restore") }
  const size = pngSize(buf)
  if (!size) throw new Error("截下来的不是 PNG")
  if (Math.abs(size.w - clip.width) > 1 || Math.abs(size.h - clip.height) > 1) throw new Error("截下来的尺寸 " + size.w + "x" + size.h + " 和要截的区域 " + clip.width + "x" + clip.height + " 对不上")
  writeFileSync(join(ctx.outDir, file), buf)
  ctx.done.set(file, { ...size, bytes: buf.length })
  console.log(LOG + "  ✓ " + file + "  " + size.w + "x" + size.h + "  " + Math.round(buf.length / 1024) + " KB")
}

// ---------------------------------------------------------------- 状态断言(每张图截之前核)

const GROUPS_CLONED = ["工作区里的插件(运行前会自动复制进沙箱)", "沙箱里已有的插件"]
const GROUPS_EXTERNAL = ["工作区里的插件(外部模式:不可选)", "沙箱里已有的插件"]
const RUNNING = [
  ["#sbCard", "has", "正在试运行"], ["#sbCard", "has", "进程号(PID)"], ["#sbCard", "has", "已进行"], ["#sbCard", "no", "已进行 0 分 0 秒"], ["#sbCard", "btnOn", "按 PID 停止"],
  ["#sbProgress", "shown"], ["#sbProgress", "has", "第 5/7 步:试运行保护扫描"],
  ["#sbProgress", "is", "el.querySelectorAll('.sb-prep').length === 2"],
  ["#sbProgress .sb-steps", "is", "el.querySelectorAll('.sb-step').length === 7 && el.querySelectorAll('.sb-st-passed').length === 4 && el.querySelectorAll('.sb-st-running').length === 1"],
  // 减少动效已模拟:进行中的 ⏳ 不该闪(animation-name 是 none)
  ["#sbProgress .sb-st-running .sb-step-i", "is", "getComputedStyle(el).animationName === 'none'"],
  ["#sbRun", "has", "⏳ 试运行中…"], ["#sbRun", "disabled"],
]
const RESULT_10 = [
  ["#sbCard", "has", "没跑通:插件代码有问题(退出码 10)"],
  ["#sbCard", "has", "谁能修:插件作者。下一步:看下面的失败说明和日志末尾,改入口代码。"],
  ["#sbCard", "has", "说明(事件原文"], ["#sbCard", "has", "事件里写了什么"], ["#sbCard", "btnOn", "复制失败摘要"],
  ["#sbProgress .sb-steps", "is", "el.querySelectorAll('.sb-step').length === 7 && el.querySelectorAll('.sb-st-passed').length === 6 && el.querySelectorAll('.sb-st-failed').length === 1"],
]
const CONFIRM_UNCHECKED = [
  ["#sbCard", "has", "试运行保护:这个入口会做下面这些事,先确认再执行"], ["#sbCard", "has", "这次试运行没有调用入口"],
  ["#sbCard", "has", "【写盘】"], ["#sbCard", "has", "【联网】"],
  ["#sbCard .sb-risk", "is", "el.querySelectorAll('input[type=checkbox]').length === 2 && [...el.querySelectorAll('input[type=checkbox]')].every((c) => !c.checked)"],
  ["#sbCard", "btnOff", "确认并重跑(带 --yes)"], ["#sbCard", "btnOn", "先不跑"],
  ["#sbProgress .sb-steps", "is", "el.querySelectorAll('.sb-st-confirm').length === 2"],
]
const CONFIRM_CHECKED = CONFIRM_UNCHECKED.map((r) => {
  const [sel, kind, val] = r
  if (kind === "is" && sel === "#sbCard .sb-risk") return [sel, kind, "el.querySelectorAll('input[type=checkbox]').length === 2 && [...el.querySelectorAll('input[type=checkbox]')].every((c) => c.checked)"]
  if (kind === "btnOff" && val === "确认并重跑(带 --yes)") return [sel, "btnOn", val]
  return r
})
/** 退出码 11 / 12 / 13 / 14 / 16 各自的结果卡:标题、下一步、「事件里写了什么」、再跑一次 */
const exitRule = (title, next) => [
  ["#sbCard", "has", title], ["#sbCard", "has", next], ["#sbCard", "has", "事件里写了什么"], ["#sbCard", "btnOn", "再跑一次"],
  ["#sbProgress", "has", "已结束"],
]

// ---------------------------------------------------------------- 场景

/** 一段连着的动作,出一张或几张图。中途出错:记下是哪一段、为什么,把可能还在跑的试运行停掉,接着出下一段的图。 */
async function flow(ctx, s, label, fn) {
  try { await fn() } catch (e) {
    const msg = e && e.message ? e.message : String(e)
    ctx.failed.push(label + " — " + msg)
    console.log(LOG + "  ✗ " + label + ":" + msg)
    await settleRun(s)
  }
}

/** 起一次试运行并等到结束 */
async function runToEnd(page) {
  await page.call("watch")
  await page.call("run")
  return await page.call("settled")
}

/** 工作区插件的试运行之前放一份状态文件:假脚本的 stop 见到它才真的有「停止沙箱服务」这一步(它会把这个文件删掉) */
const fakeServiceState = (s) => touch(join(s.root, "sandbox.json"), JSON.stringify({ pid: 4242 }))

/** 退出码 10 的结果卡(红色那一款)、退出码 20 的确认卡(橙色那一款):各主题各截一张 */
async function themePair(ctx, page, prefix, theme) {
  await page.call("entry", "case.exit10")
  await runToEnd(page)
  await shot(ctx, page, prefix + "-result.png", { theme, rules: RESULT_10 })
  await page.call("entry", "case.exit20")
  await runToEnd(page)
  await shot(ctx, page, prefix + "-confirm.png", { theme, rules: CONFIRM_UNCHECKED })
}

/** 收页面:取走这一份守卫记录,关标签 */
async function closePage(ctx, page) {
  const report = await page.close()
  if (report) {
    ctx.guard.reports.push(report)
    // 页面里弹过的 alert(被注入的脚本才会弹)与浏览器那一级看到的对话框都算;停止按钮的 confirm 不算
    ctx.guard.dialogs.push(...report.dialogs.filter((d) => d.startsWith("alert:")), ...page.dialogs)
  }
  ctx.pageErrors.push(...page.pageErrors)
}

/** 场景一:克隆模式的默认实例,绝大多数图都在这儿出 */
async function sceneDefault(ctx, s) {
  const { page, where } = await openPage(ctx, s)
  try {
    console.log(LOG + "视口 " + where.w + "x" + where.h + ",减少动效:" + (where.reduced ? "已模拟" : "没模拟上"))
    await page.call("open")

    await flow(ctx, s, "p1-01 初始态", async () => {
      await shot(ctx, page, "p1-01-form.png", {
        expand: "#sbPlugin",
        rules: [
          ["#sbGate", "hidden"], ["#sbCard", "hidden"], ["#sbProgress", "hidden"],
          ["#sbPlugin", "groups", GROUPS_CLONED], ["#sbPlugin", "is", "[...el.options].filter((o) => !o.disabled && o.value).length === 2"],
          ["#sbEntry", "has", "demo.echo"], ["#sbEntry", "has", "手动填写…"], ["#sbArgs", "shown"], ["#sbTimeout", "shown"],
          ["#sbRun", "enabled"], ["#sbRun", "has", "▶ 开始试运行"], ["#sbModeNote", "has", "运行前会先停止沙箱服务"],
        ],
      })
    })

    // 引导 / 提示那两张要趁面板上还干干净净的时候出:工坊记着最近一次试运行,有过记录之后,
    // 哪怕刷新页面,面板也会把那一次的结果卡重放出来,挤在这两张图里
    await flow(ctx, s, "p1-18 forge 比面板新", async () => {
      const src = fakeSource()
      if (src.split(RUN_EVENT_V1).length !== 2) throw new Error("夹具里的版本标记应当只出现一次,实际是 " + (src.split(RUN_EVENT_V1).length - 1) + " 次")
      swapForge(s, src.replace(RUN_EVENT_V1, "neko-sandbox/run-event@2"))
      await page.call("refresh", "forge 比这个面板新")
      await shot(ctx, page, "p1-18-forge-newer.png", { rules: [
        ["#sbGate", "shown"], ["#sbGate", "has", "forge 比这个面板新"], ["#sbGate", "has", "neko-sandbox/run-event@2"],
        ["#sbGate", "has", "请更新工坊,不用动 forge"], ["#sbGate", "no", "pull_forge"], ["#sbRun", "disabled"], ["#sbCard", "hidden"],
      ] })
    })
    await flow(ctx, s, "p1-18b 有核对不到的文件", async () => {
      const src = fakeSource()
      swapForge(s, src)
      const pyc = join(s.corpus, dirname(FORGE_SCRIPT), "__pycache__", "sandbox.cpython-311.pyc")
      touch(pyc, "not really bytecode")
      try {
        await page.call("refresh", "核对不到的文件")
        await shot(ctx, page, "p1-18b-extra-files.png", { rules: [
          ["#sbGate", "shown"], ["#sbGate", "has", "核对不到的文件"], ["#sbGate", "has", "sandbox.cpython-311.pyc"],
          ["#sbGate", "has", "重新取一次 forge 不会删掉它们"], ["#sbGate", "no", "pull_forge"], ["#sbRun", "disabled"], ["#sbCard", "hidden"],
        ] })
      } finally { rmSync(dirname(pyc), { recursive: true, force: true }) }
    })
    // 把假 forge 还原成核对得过的那一份,面板回到可用;还原不了,后面每一张都起不了步
    await flow(ctx, s, "还原假 forge", async () => {
      swapForge(s, fakeSource())
      await page.call("refreshClear")
    })

    await flow(ctx, s, "p1-03 运行中 → p1-10 已停止", async () => {
      await page.call("theme", "pink")
      await page.call("pick", "ws:demo")
      await page.call("entry", "case.hang")
      fakeServiceState(s)
      await page.call("watch")
      await page.call("run")
      await page.call("running", "第 5/7 步:试运行保护扫描")
      await page.call("elapsed", 1)
      await shot(ctx, page, "p1-03-running.png", { rules: RUNNING })
      await page.call("stop")
      await page.call("settled")
      await shot(ctx, page, "p1-10-stopped.png", { rules: [
        ["#sbCard", "has", "已停止:你按了停止"], ["#sbCard", "btnOn", "再跑一次"], ["#sbMsg", "has", "⏹ 已停止:"],
        ["#sbProgress", "has", "已结束"], ["#sbProgress .sb-steps", "is", "el.querySelectorAll('.sb-st-interrupted').length === 1"],
        ["#sbRun", "enabled"],
      ] })
    })

    await flow(ctx, s, "p1-04 退出码 0", async () => {
      await page.call("entry", "case.exit0")
      await page.call("args", '{"text": "你好"}')
      await runToEnd(page)
      await page.call("click", "查看返回结果")
      await shot(ctx, page, "p1-04-result-0.png", {
        raw: true,
        rules: [
          ["#sbCard", "has", "跑通了:入口调用成功,退出码 0"], ["#sbCard", "has", "export 里有 1 条"], ["#sbCard", "has", "放进沙箱的副本"],
          ["#sbCard", "btnOn", "复制撤掉插件的命令"], ["#sbCard", "btnOn", "查看返回结果"],
          ["#sbRaw", "is", "el.open === true"],
          ["#sbRawBody", "is", "[...el.querySelectorAll('details.sb-line')].filter((d) => d.open).length === 1"],
          ["#sbRawBody", "is", "el.querySelectorAll('details.sb-line details').length === 1 && el.querySelector('details.sb-line details').open"],
          ["#sbRawBody", "has", "trigger_response"],
        ],
      })
      await page.call("rawClose")
      await page.call("args", "")
    })

    await flow(ctx, s, "p1-05 确认卡未勾 → p1-06 全勾 → p1-12 带 --yes 重跑", async () => {
      await page.call("pick", "sb:demo")
      await page.call("entry", "case.exit20")
      await runToEnd(page)
      await shot(ctx, page, "p1-05-confirm-unchecked.png", { rules: CONFIRM_UNCHECKED })
      const checked = await page.call("checkAll")
      if (checked !== 2) throw new Error("勾上了 " + checked + " 个勾选框,应当是 2 个")
      await shot(ctx, page, "p1-06-confirm-checked.png", { rules: CONFIRM_CHECKED })
      await page.call("watch")
      await page.call("click", "确认并重跑(带 --yes)")
      await page.call("settled")
      await shot(ctx, page, "p1-12-yes-mark.png", { rules: [
        ["#sbProgress .sb-yes", "shown"], ["#sbProgress .sb-yes", "has", "本次已带 --yes(你刚确认过):写盘、联网"],
        ["#sbCard", "has", "跑通了:入口调用成功,退出码 0"],
        ["#sbProgress .sb-steps", "is", "el.querySelectorAll('.sb-st-passed').length === 7"],
      ] })
    })

    await flow(ctx, s, "p1-07 退出码 10", async () => {
      await page.call("entry", "case.exit10")
      await runToEnd(page)
      await shot(ctx, page, "p1-07-result-10.png", { rules: RESULT_10 })
    })

    for (const [code, title, next] of [
      [11, "没跑通:缺依赖(退出码 11)", "下一步:先在沙箱里装依赖,或让作者补上依赖声明。"],
      [12, "没跑通:宿主不允许这个能力(退出码 12)", "这不是插件的 bug,是平台的限制。"],
      [13, "没跑通:沙箱或环境没配好(退出码 13)", "下一步:看日志末尾,先做一次环境检查。"],
      [14, "没跑通:宿主接口版本对不上(退出码 14)", "先把沙箱里的宿主源码同步到钉住的版本再试"],
      [16, "没跑完(退出码 16)", "沙箱已经请求取消"],
    ]) {
      await flow(ctx, s, "p1-08 退出码 " + code, async () => {
        await page.call("entry", "case.exit" + code)
        await runToEnd(page)
        await shot(ctx, page, "p1-08-result-" + code + ".png", { rules: exitRule(title, next) })
      })
    }

    await flow(ctx, s, "p1-09 ast-fallback", async () => {
      await page.call("entry", "case.ast")
      await runToEnd(page)
      await shot(ctx, page, "p1-09-ast-fallback.png", { rules: [
        ["#sbProgress .sb-note.plain", "shown"], ["#sbProgress .sb-note.plain", "has", "只做了静态检查"], ["#sbProgress .sb-note.plain", "has", "ast-fallback"],
        ["#sbCard", "has", "跑通了:入口调用成功,退出码 0"],
      ] })
    })

    await flow(ctx, s, "p1-11 原始事件流", async () => {
      await page.call("entry", "case.noise")
      await runToEnd(page)
      await page.call("raw", [" run · "])
      await shot(ctx, page, "p1-11-raw-stream.png", {
        raw: true,
        rules: [
          ["#sbRaw", "is", "el.open === true"],
          ["#sbRawTitle", "has", "版本不认识 1 条"], ["#sbRawTitle", "has", "不是 JSON 2 行"],
          ["#sbRawBody", "has", "版本不认识:neko-sandbox/run-event@2"], ["#sbRawBody", "has", "不是 JSON"],
          ["#sbRawBody", "is", "el.querySelectorAll('details.sb-line.rej').length === 3 && [...el.querySelectorAll('details.sb-line.rej')].every((d) => !d.open)"],
          ["#sbRawBody", "is", "el.querySelectorAll('details.sb-line details').length === 1 && !el.querySelector('details.sb-line details').open"],
          ["#sbProgress", "has", "它们没有用来推进进度"],
        ],
      })
      await page.call("rawClose")
    })

    await flow(ctx, s, "p1-20 宿主没起来", async () => {
      await page.call("entry", "case.exit13nohost")
      await runToEnd(page)
      await shot(ctx, page, "p1-20-host-down.png", { rules: [
        ["#sbCard", "has", "没跑通:沙箱或环境没配好(退出码 13)"], ["#sbCard", "has", "说明(事件原文,来自第 6 步):宿主没起来"], ["#sbCard", "btnOn", "看全文"],
        ["#sbProgress .sb-steps", "is", "el.querySelectorAll('.sb-st-failed').length === 2"],
      ] })
    })

    await flow(ctx, s, "p1-13 暗夜黑 · 进度条", async () => {
      await page.call("theme", "black")
      await page.call("pick", "ws:demo")
      await page.call("entry", "case.hang")
      fakeServiceState(s)
      await page.call("watch")
      await page.call("run")
      await page.call("running", "第 5/7 步:试运行保护扫描")
      await page.call("elapsed", 1)
      await shot(ctx, page, "p1-13-dark-progress.png", { theme: "black", rules: RUNNING })
      await page.call("stop")
      await page.call("settled")
    })
    await flow(ctx, s, "p1-13 暗夜黑 · 结果卡、确认卡", async () => {
      await page.call("pick", "sb:demo")
      await themePair(ctx, page, "p1-13-dark", "black")
    })
    for (const [prefix, theme] of [["p1-14-default", "pink"], ["p1-14-sky", "blue"], ["p1-14-white", "white"]]) {
      await flow(ctx, s, prefix, async () => { await themePair(ctx, page, prefix, theme) })
    }

    await flow(ctx, s, "p1-15 准备动作没成功", async () => {
      await page.call("theme", "pink")
      touch(join(s.root, "fail-plugin-add"))
      try {
        await page.call("pick", "ws:demo")
        await page.call("entry", "case.exit0")
        await runToEnd(page)
        await shot(ctx, page, "p1-15-prep-failed.png", { rules: [
          ["#sbCard", "has", "准备动作没成功:把插件复制进沙箱没有完成(退出码 2)。"], ["#sbCard", "has", "谁能修:你。下一步:看上面的说明"], ["#sbCard", "has", "后端记下的"],
          ["#sbProgress", "shown"], ["#sbProgress", "has", "已结束"],
          ["#sbProgress", "is", "el.querySelectorAll('.sb-prep').length === 1 && !!el.querySelector('.sb-prep .sb-i-err')"],
        ] })
      } finally { rmSync(join(s.root, "fail-plugin-add"), { force: true }) }
    })

    await flow(ctx, s, "p1-16 没确认停掉", async () => {
      fakeServiceState(s)
      touch(join(s.root, "stop-noconfirm"))
      try {
        await page.call("pick", "ws:demo")
        await page.call("entry", "case.exit0")
        await runToEnd(page)
        await shot(ctx, page, "p1-16-stop-unconfirmed.png", { rules: [
          ["#sbCard", "has", "准备动作没成功:停止沙箱服务之后,没能确认它已经退出。"], ["#sbCard", "has", "为了不沿用旧的沙箱服务,这次没有继续"],
          ["#sbProgress", "has", "没确认停掉"],
          ["#sbProgress", "is", "el.querySelectorAll('.sb-prep').length === 1 && !!el.querySelector('.sb-prep .sb-i-warn')"],
        ] })
      } finally {
        rmSync(join(s.root, "stop-noconfirm"), { force: true })
        rmSync(join(s.root, "sandbox.json"), { force: true })
      }
    })

    // 行为守卫用的那一次:事件里的 HTML 要以文字的形式出现在三个地方 —— 卡片的说明、点开的第 7 步、原始流里 export 的原文
    await flow(ctx, s, "行为守卫(case.xss)", async () => {
      await page.call("pick", "sb:demo")
      await page.call("entry", "case.xss")
      await runToEnd(page)
      await page.call("step", 6)
      ctx.guard.rawLines = await page.call("raw", [" run · "])
      await page.call("expandExport")
      await sleep(200)
      ctx.guard.xss = await page.call("xss")
      const g = await page.evaluate("window.__sbGuard.report()")
      ctx.guard.xssCounts = { imgs: g.imgs, scripts: g.scripts, hits: g.hits.length, foreign: g.foreign.length, leaked: g.leaked.length, written: g.written.length }
    })
  } finally {
    // 收尾之前把假 forge 还原成夹具里那一份:实例目录里不该留着一版改过的脚本
    try { swapForge(s, fakeSource()) } catch {}
    await settleRun(s)
    await closePage(ctx, page)
  }
  await guardSelfTest(ctx, s)
}

/** 颜色核对自检用:故意在面板里放几个红字、红底、橙边的元素,每一个都要被 colors() 报出来;卡片的左竖线和只有符号的图标不算。
 *  文字用「自检N」编号:colors() 报出来的元素文字只留前 20 个字,按编号对,不按整句对。 */
const COLOR_SELFTEST = String.raw`(() => {
  const mk = (css, text, cls) => { const d = document.createElement("div"); if (cls) d.className = cls; d.setAttribute("style", css); d.textContent = text; document.getElementById("sbFoot").appendChild(d); return d }
  mk("color:#c0392b", "自检1 状态红当文字")
  mk("color:#5a1f1c", "自检2 暗红的错误色当文字")
  mk("color:#f2b8b5", "自检3 暗夜黑主题的错误色当文字")
  mk("background:#fdf3f2", "自检4 淡红底")
  mk("background:rgba(230,126,34,.07)", "自检5 淡橙底")
  mk("border:1px solid rgba(230,126,34,.6)", "自检6 橙色描边")
  mk("color:#2d7a3a", "自检7 成功绿当文字")
  const line = mk("border-left:3px solid #2d7a3a", "自检8 卡片左边的绿竖线", "sb-card")
  mk("color:#c0392b", "✕")
  const r = window.__shot.colors()
  return { bad: r.bad, line: "自检8", icon: "「✕」", ink: r.ink }
})()`

/** 守卫自检:陷阱要是装歪了,「没有被触发」就什么也证明不了。所以另开一页故意违规,每一次都要被抓到;这一页的记录不进守卫结论。
 *  颜色核对的自检也在这一页做:判色要是判歪了,「颜色核对通过」同样什么也证明不了。 */
async function guardSelfTest(ctx, s) {
  const { page } = await openPage(ctx, s)
  try {
    await page.call("open")
    const r = await page.evaluate(GUARD_SELFTEST)
    const want = [
      ["面板子树上的 innerHTML", r.hits.some((h) => h.startsWith("innerHTML@"))],
      ["面板子树上的 insertAdjacentHTML", r.hits.some((h) => h.startsWith("insertAdjacentHTML@"))],
      ["先在面板外写好 HTML、再挂进面板的元素", r.leaked.length > 0],
      ["解析 HTML 解析出来的元素(img、b)", r.foreign.includes("img") && r.foreign.includes("b")],
      ["面板里 img 元素的个数", r.imgs === 1],
    ]
    const missed = want.filter(([, ok]) => !ok).map(([what]) => what)
    ctx.guard.selfTest = { ok: missed.length === 0, missed }

    const c = await page.evaluate(COLOR_SELFTEST)
    // 自检1~7 是故意放的违规,都要报出来;自检8(左竖线)和只有符号的图标不该被报
    const wantColors = ["自检1", "自检2", "自检3", "自检4", "自检5", "自检6", "自检7"]
    const missedColors = wantColors.filter((w) => !c.bad.some((b) => b.includes(w)))
    const wrongColors = c.bad.filter((b) => b.includes(c.line) || b.includes(c.icon))
    ctx.color.selfTest = { ok: missedColors.length === 0 && wrongColors.length === 0, missed: missedColors, wrong: wrongColors }
  } finally { await page.close() }
}

/** 场景二:语料根里什么都没有(还没取到 forge) */
async function sceneNoForge(ctx, s) {
  const { page } = await openPage(ctx, s)
  try {
    await page.call("open")
    await flow(ctx, s, "p1-02 没取到 forge", async () => {
      await shot(ctx, page, "p1-02-no-forge.png", { rules: [
        ["#sbGate", "shown"], ["#sbGate", "has", "还没取到 forge"], ["#sbGate .sb-cmd", "has", "pull_forge.cjs"], ["#sbGate", "btnOn", "📋 复制"],
        ["#sbCard", "hidden"], ["#sbRun", "disabled"],
      ] })
    })
  } finally { await closePage(ctx, page) }
}

/** 场景三:forge 可用、沙箱还没准备过,解释器没有 venv、PATH 上也没有 uv */
async function sceneNoVenv(ctx, s) {
  const { page } = await openPage(ctx, s)
  try {
    await page.call("open")
    await flow(ctx, s, "p1-19 准备不了沙箱", async () => {
      await shot(ctx, page, "p1-19-no-venv.png", { rules: [
        ["#sbGate", "shown"], ["#sbGate", "has", "沙箱可能还没准备好"], ["#sbGate", "has", "这台机器现在准备不了沙箱"],
        ["#sbGate", "has", "「装依赖」这一条没给命令"], ["#sbGate", "has", " doctor --root "], ["#sbGate", "no", "install --root"],
        ["#sbCard", "hidden"], ["#sbRun", "disabled"], ["#sbPlugin", "enabled"],
      ] })
    })
  } finally { await closePage(ctx, page) }
}

/** 场景四:外部模式(沙箱用 --repo 挂了用户自己的源码目录) */
async function sceneExternal(ctx, s) {
  const { page } = await openPage(ctx, s)
  try {
    await page.call("open")
    await flow(ctx, s, "p1-21 外部模式", async () => {
      await shot(ctx, page, "p1-21-external-mode.png", {
        expand: "#sbPlugin",
        rules: [
          ["#sbPlugin", "groups", GROUPS_EXTERNAL], ["#sbPlugin", "optOff", "外部模式:工坊不会自动把工作区里的插件复制进去"],
          ["#sbModeNote", "shown"], ["#sbModeNote", "has", "工坊不会自动把工作区里的插件复制进去"], ["#sbModeNote", "has", "plugin-add --root"],
          ["#sbModeNote", "btnOn", "📋 复制"], ["#sbGate", "hidden"], ["#sbCard", "hidden"], ["#sbRun", "enabled"],
        ],
      })
    })
  } finally { await closePage(ctx, page) }
}

/** 场景五:解释器指向不存在的文件、PATH 是空的 → 沙箱脚本没起来 */
async function sceneSpawnFailed(ctx, s) {
  const { page } = await openPage(ctx, s)
  try {
    await page.call("open")
    await flow(ctx, s, "p1-17 沙箱脚本没起来", async () => {
      await page.call("pick", "sb:demo")
      await page.call("entry", "case.exit0")
      await runToEnd(page)
      await shot(ctx, page, "p1-17-spawn-failed.png", { rules: [
        ["#sbCard", "has", "沙箱脚本没起来"], ["#sbCard", "has", "找不到 Python 解释器"], ["#sbCard", "has", "一行事件都没有,插件没有被执行"],
        ["#sbCard", "btnOn", "再跑一次"], ["#sbProgress", "hidden"],
      ] })
    })
  } finally { await closePage(ctx, page) }
}

/** 起一个隔离实例、跑一个场景、收掉 */
async function withStudio(ctx, opts, title, scene) {
  let s = null
  try {
    s = await startStudio({ ...opts, pythonPath: ctx.PY.path })
    console.log(LOG + "隔离实例:" + title + "(端口 " + s.port + ",临时目录 " + s.dir + ")")
    await scene(ctx, s)
  } catch (e) {
    const msg = e && e.message ? e.message : String(e)
    ctx.failed.push(title + " — " + msg)
    console.log(LOG + "  ✗ " + title + ":" + msg)
  } finally {
    if (s) { await settleRun(s); await s.stop() }
  }
}

// ---------------------------------------------------------------- 主流程

function parseArgs(argv) {
  const o = { chrome: "", out: "" }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--url" || a.startsWith("--url=")) return { error: "不接受 --url 参数:探针只截自己起的隔离实例(临时目录、随机端口),不指向任何已经在跑的工坊" }
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(a + " 后面少了一个值")
      return argv[++i]
    }
    if (a === "--chrome") o.chrome = value()
    else if (a === "--out") o.out = value()
    else return { error: "不认识的参数:" + a + "。只收 --chrome <浏览器 exe> 和 --out <输出目录>" }
  }
  if (!o.chrome) return { error: "缺 --chrome <浏览器 exe>" }
  if (!o.out) return { error: "缺 --out <输出目录>" }
  return o
}

async function main() {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (e) { args = { error: e.message } }
  if (args.error) { console.error(LOG + args.error); return 2 }
  if (!existsSync(args.chrome)) { console.error(LOG + "浏览器不在:" + args.chrome); return 2 }
  const outDir = resolve(args.out)
  try { mkdirSync(outDir, { recursive: true }) } catch (e) {
    console.error(LOG + "输出目录建不出来:" + outDir + "(" + (e && e.message ? e.message : e) + ")")
    return 2
  }

  const PY = resolvePython()
  if (!PY.path) { console.error(LOG + PY.why); return 2 }
  const venv = hasVenv(PY.path)
  console.log(LOG + "解释器:" + PY.path + "(" + (PY.version || "?") + "," + (venv ? "带 venv" : "没有 venv") + ")")

  const ctx = {
    PY, outDir, browser: null,
    done: new Map(), failed: [], colors: new Map(), pageErrors: [],
    guard: { reports: [], dialogs: [], xss: null, xssCounts: null, selfTest: null, rawLines: [] },
    color: { selfTest: null },
  }
  const profileDir = mkdtempSync(join(tmpdir(), "wbstudio-sbshot-profile-"))
  const t0 = Date.now()
  let profileGone = false
  try {
    try { ctx.browser = await launchBrowser(args.chrome, profileDir) } catch (e) {
      console.error(LOG + "浏览器起不来:" + (e && e.message ? e.message : e))
      return 2
    }
    console.log(LOG + "浏览器:" + args.chrome + "(" + ctx.browser.version.Browser + "),调试端口 " + ctx.browser.port)
    // 到这儿环境都齐了,再清掉上一次的同名旧图:这次要是没出齐,目录里不能留着上一次的图冒充
    // (环境不对、退 2 的那几条路不删,免得一次没配好就把上一次出好的图清光了)
    for (const [name] of SHOTS) rmSync(join(outDir, name), { force: true })

    await withStudio(ctx, { sandboxConfig: { mode: "cloned" }, seedSandboxPlugin: true }, "克隆模式、假 forge、工作区和沙箱里各有插件 demo", sceneDefault)
    await withStudio(ctx, { noForge: true }, "语料根里什么都没有(还没取到 forge)", sceneNoForge)
    if (venv) {
      const why = "解释器 " + PY.path + " 带 venv,面板不会给「这台机器现在准备不了沙箱」那句话,这一张出不了"
      ctx.failed.push("p1-19-no-venv.png — " + why)
      console.log(LOG + "  ✗ p1-19:" + why)
    } else {
      await withStudio(ctx, { emptyPath: true }, "forge 可用、沙箱没准备过、PATH 上没有 uv", sceneNoVenv)
    }
    await withStudio(ctx, { external: true }, "外部模式(沙箱挂着实例目录里的一份源码)", sceneExternal)
    await withStudio(ctx, { noPython: true, emptyPath: true, sandboxConfig: { mode: "cloned" }, seedSandboxPlugin: true }, "解释器指向不存在的文件、PATH 是空的", sceneSpawnFailed)
  } finally {
    if (ctx.browser) profileGone = await closeBrowser(ctx.browser, profileDir)
    else { try { rmSync(profileDir, { recursive: true, force: true }) } catch {} }
    // 实例目录:Windows 上文件可能还占着,多试几次
    for (const d of tmpDirs) {
      for (let i = 0; i < 8 && existsSync(d); i++) {
        try { rmSync(d, { recursive: true, force: true }) } catch { await sleep(300) }
      }
    }
  }

  // ---- 行为守卫的结论
  const g = ctx.guard
  const guardBad = []
  if (!g.reports.length) guardBad.push("没有一份守卫记录(页面没打开过)")
  for (const r of g.reports) {
    if (!r.s0Count) guardBad.push("页面上没找到 #tab-sandbox 的骨架,守卫没法核")
    if (r.hits.length) guardBad.push("面板子树上有 " + r.hits.length + " 次 HTML 赋值:" + JSON.stringify(r.hits.slice(0, 3)))
    if (r.leaked.length) guardBad.push("先在面板外写了 HTML、后来挂进面板的元素:" + r.leaked.slice(0, 8).join(", "))
    if (r.written.length) guardBad.push("调用了 document.write:" + r.written.slice(0, 3).join(", "))
    if (r.foreign.length) guardBad.push("面板里有不是 createElement 造出来的元素:" + r.foreign.slice(0, 8).join(", "))
  }
  if (g.dialogs.length) guardBad.push("页面弹过对话框:" + g.dialogs.slice(0, 3).join(" | "))
  // 守卫自检:故意违规的那三次都要抓到,不然「没有被触发」不可信
  if (!g.selfTest) guardBad.push("守卫自检没有跑到")
  else if (!g.selfTest.ok) guardBad.push("守卫自检没过,这些故意违规的写法守卫没抓到:" + g.selfTest.missed.join("、"))
  const x = g.xss
  if (!x) guardBad.push("case.xss 那一次没有跑到")
  else {
    if (!x.imgAsText) guardBad.push("case.xss:<img src=x onerror=…> 没有以文字形式出现在面板里")
    if (!x.scriptAsText) guardBad.push("case.xss:</pre><script>… 没有以文字形式出现在面板里")
    if (x.flag) guardBad.push("case.xss:" + x.flag)
    const c = g.xssCounts
    if (c.imgs) guardBad.push("case.xss 跑完 #tab-sandbox 里有 " + c.imgs + " 个 img 元素")
    if (c.scripts) guardBad.push("case.xss 跑完 #tab-sandbox 里有 " + c.scripts + " 个 script 元素")
    if (c.foreign) guardBad.push("case.xss 跑完面板里有 " + c.foreign + " 个元素不是 createElement 造出来的")
  }
  const totalHits = g.reports.reduce((n, r) => n + r.hits.length, 0)
  console.log(LOG + "行为守卫:" + (guardBad.length ? "被触发" : "没有被触发") +
    "(守卫记录 " + g.reports.length + " 份,面板子树上的 HTML 赋值 " + totalHits + " 次" +
    (g.xssCounts ? ";case.xss 跑完 #tab-sandbox 里 img " + g.xssCounts.imgs + " 个、script " + g.xssCounts.scripts + " 个" : "") +
    (g.xss ? ";<img src=x onerror=…> 与 </pre><script>… 都以文字形式出现:" + (g.xss.imgAsText && g.xss.scriptAsText ? "是" : "否") : "") +
    ";守卫自检:" + (g.selfTest ? (g.selfTest.ok ? "故意违规的写法都抓到了" : "有没抓到的") : "没跑") + ")")
  for (const b of guardBad) console.log(LOG + "  ✗ " + b)
  if (g.rawLines.length) console.log(LOG + "case.xss 那一次的原始事件流:" + g.rawLines.join(" ｜ "))

  // ---- 颜色核对(核不过的图没有出,上面已经按 ✗ 列过;这里给结论,并计入退出码)
  const THEME_NAME = { "theme-pink": "默认", "theme-blue": "天空蓝", "theme-white": "纯净白", "theme-black": "暗夜黑" }
  const colorBad = [...ctx.colors].filter(([, c]) => c.bad.length)
  const auditBad = []
  if (colorBad.length) {
    console.log(LOG + "颜色核对:" + colorBad.length + " 张图里有红 / 橙 / 绿出现在文字、底色、描边上(这些图没有出)")
    for (const [f, c] of colorBad) console.log(LOG + "  ✗ " + f + "(" + (THEME_NAME[c.theme] || c.theme) + "):" + c.bad.slice(0, 6).join(";") + (c.bad.length > 6 ? ";…共 " + c.bad.length + " 处" : ""))
    auditBad.push("有 " + colorBad.length + " 张图的颜色核不过")
  } else console.log(LOG + "颜色核对:" + ctx.colors.size + " 张图里,红 / 橙 / 绿只出现在图标、竖线、进度条上;文字都是正文色")
  // 颜色核对的自检:故意放的七种违规都要报出来,左竖线和图标都不该被报
  if (!ctx.color.selfTest) auditBad.push("颜色核对的自检没有跑到")
  else if (!ctx.color.selfTest.ok) {
    if (ctx.color.selfTest.missed.length) auditBad.push("颜色核对的自检没过,这些故意放的没报出来:" + ctx.color.selfTest.missed.join("、"))
    if (ctx.color.selfTest.wrong.length) auditBad.push("颜色核对的自检没过,这些不该报的报了:" + ctx.color.selfTest.wrong.join(";"))
  }
  console.log(LOG + "颜色核对自检:" + (ctx.color.selfTest ? (ctx.color.selfTest.ok ? "故意放的七种违规都报出来了,左竖线和图标没有被误报" : "有没报出来的") : "没跑"))
  for (const b of auditBad) console.log(LOG + "  ✗ " + b)
  if (ctx.pageErrors.length) console.log(LOG + "页面里的 JS 异常(记录,不影响退出码):" + [...new Set(ctx.pageErrors)].slice(0, 5).join(" | "))

  // ---- 清单
  const missing = SHOTS.filter(([name]) => !ctx.done.has(name)).map(([name]) => name)
  console.log(LOG + "结果:" + ctx.done.size + "/" + SHOTS.length + " 张已生成" + (missing.length ? ",没出 " + missing.length + " 张:" + missing.join("、") : "") +
    ";行为守卫" + (guardBad.length ? "被触发" : "没有被触发") + ";颜色核对" + (auditBad.length ? "没通过" : "通过") + ";耗时 " + Math.round((Date.now() - t0) / 1000) + " 秒")
  if (!profileGone) console.log(LOG + "⚠ 浏览器的临时 profile 没删掉:" + profileDir)
  for (const d of tmpDirs) if (existsSync(d)) console.log(LOG + "⚠ 实例的临时目录没删掉:" + d)
  for (const f of ctx.failed) console.log(LOG + "  · " + f)
  return missing.length || guardBad.length || auditBad.length ? 1 : 0
}

process.exit(await main())
