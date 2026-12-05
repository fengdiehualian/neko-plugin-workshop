import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { applySandboxLine, createSandboxState, judgeSandboxRun } from "../src/studio/sandbox-events.mjs"
import * as sandboxEvents from "../src/studio/sandbox-events.mjs"

// 「试运行沙箱」面板的后端端到端(方案 10.3):真的起一个隔离的工坊实例,forge 换成假的 sandbox.py
// (test/fixtures/sandbox-fake-forge,是个真的 Python 脚本),走真的六条路由。
//
// 隔离办法照抄 wb-studio-smoke.test.ts:主文件与 src/ 复制到临时目录再跑,所有运行时路径都基于那个目录;
// 随机端口;engineMode 固定 "cli" 且 engineCmd 为空(不启引擎);预写 runtime/apis.json 让 `/` 回主页。
// forge 核对走真逻辑,不给任何「跳过核对」的开关:假 forge 放在临时语料根(NEKO_CORPUS_DIR 指过去),
// forge-pin.json 用 workbench/corpus-lock.cjs 的 treeHash 现算出来写进实例,workbench/ 下四个脚本原样复制。
// 沙箱根是实例目录里的 sandbox/(配置键 sandboxRoot),所以假脚本的 plugin-add 复制、stop 删状态文件都在临时目录里。
//
// 解释器:环境变量 WB_TEST_PYTHON → 仓库里的 _py/python.exe(存在才用)→ PATH 上的 python,要 3.10 以上。
// 代码里不写本机的绝对路径。找不到解释器时用例直接判失败;只有同时设了 WB_TEST_ALLOW_SKIP=1 才跳过
// (跳过不算通过):交付时要写明过了多少、跳过多少。
//
// 收尾:隔离实例是被强杀的,process.on("exit") 里的杀树不一定会跑,所以会挂着的剧本(case.hang 睡 60 秒)
// 都由用例自己先 POST stop;每组结束前再兜一次底(还有活的就按 pid 收掉)。
// 全程不碰任何在跑的工坊实例(端口是随机的,启动后核对 health 里的 workspace 确实是本次的临时目录)。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
/** 假 forge 的语料根:下面的相对路径从这里往下数,与真实语料根同形(<语料根>/plugin-forge/src/…) */
const FAKE_FORGE = join(ROOT, "test", "fixtures", "sandbox-fake-forge")
const FORGE_SRC = join("plugin-forge", "src")
const FORGE_SCRIPT = join(FORGE_SRC, "skills", "neko-plugin-sandbox", "scripts", "sandbox.py")
const FORGE_PIN = join("packs", "neko-plugin", "skill", "neko-plugin-dev", "references", "forge-pin.json")
const WORKBENCH_FILES = ["pull_forge.cjs", "pull_pinned.cjs", "corpus-lock.cjs", "fetch_corpus.cjs"]
const EVENTS_MODULE = join("src", "studio", "sandbox-events.mjs")
const WIN = process.platform === "win32"
const RUN_EVENT_V1 = "neko-sandbox/run-event@1"
/** 隐私哨兵:拆开写,免得别的源码扫描被这个测试文件自己带偏 */
const SENTINEL = "SB-PRIVACY-" + "SENTINEL-4f9c2e7a"
const fakeSource = () => readFileSync(join(FAKE_FORGE, FORGE_SCRIPT), "utf8")
const requireCjs = createRequire(import.meta.url)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Rec = Record<string, any>

// ---------------------------------------------------------------- 解释器

/** 解释器找的顺序见文件头。找不到、或版本不够时 path 是空串,原因写在 why 里。 */
function resolvePython(): { path: string; why: string } {
  const envPy = String(process.env.WB_TEST_PYTHON || "").trim()
  if (envPy) {
    if (!existsSync(envPy)) return { path: "", why: `WB_TEST_PYTHON 指的文件不在:${envPy}` }
    return checkPython(envPy)
  }
  const bundled = join(ROOT, "_py", WIN ? "python.exe" : join("bin", "python"))
  if (existsSync(bundled)) return checkPython(bundled)
  const onPath = spawnSync("python", ["-B", "-c", "import sys; print(sys.executable)"], { encoding: "utf8", windowsHide: true })
  const found = onPath.status === 0 ? String(onPath.stdout || "").trim() : ""
  if (!found) return { path: "", why: "没找到 Python:环境变量 WB_TEST_PYTHON 没设,仓库里没有 _py/python.exe,PATH 上也没有 python" }
  return checkPython(found)
}

function checkPython(py: string): { path: string; why: string } {
  const r = spawnSync(py, ["-B", "-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 3)"], { encoding: "utf8", windowsHide: true })
  if (r.status !== 0) return { path: "", why: `解释器 ${py} 跑不了,或者版本不到 3.10(假脚本要 3.10 以上)` }
  return { path: py, why: "" }
}

const PY = resolvePython()
/** 要起脚本的用例用它登记:没解释器又没被允许跳过时,用例跑起来就红,不会悄悄变成通过 */
const pyTest = !PY.path && process.env.WB_TEST_ALLOW_SKIP === "1" ? test.skip : test
const needPython = () => { if (!PY.path) throw new Error(PY.why) }

// ---------------------------------------------------------------- 起隔离实例

/** 拿一个空闲端口:先让 OS 分配,立刻释放,再交给被测进程。 */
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

type Studio = {
  base: string
  dir: string
  token: string
  /** 临时语料根;forge 在 <corpus>/plugin-forge/src/… */
  corpus: string
  /** 沙箱根(实例目录里的 sandbox/) */
  root: string
  /** 工作区(实例目录里的 workspace/) */
  ws: string
  out: () => string
  stop: () => Promise<void>
  /** withToken:读事件行的 GET /api/sandbox/run 要带 token(与 /api/memory 同一待遇) */
  get: (path: string, withToken?: boolean) => Promise<Response>
  post: (path: string, body: unknown) => Promise<Response>
}

type StudioOpts = {
  /** "fake"=复制夹具里的假 forge;"none"=语料根里什么都没有(还没取到 forge);字符串=把它当 sandbox.py 写进去 */
  forge?: "fake" | "none" | string
  /** 解释器;不给就用找到的那个。传 false 表示指向一个不存在的文件 */
  python?: string | false
  /** 把实例的 PATH 换成一个空目录(「找不到解释器」不能靠这台机器碰巧没装 python) */
  emptyPath?: boolean
  /** 预写 <沙箱根>/config.json(forge 的 prepare 写下的 mode / repo) */
  sandboxConfig?: Record<string, unknown>
  /** 沙箱里预先放一个插件 demo(相当于之前已经 plugin-add 过),直接用 sb:demo 的用例要它 */
  seedSandboxPlugin?: boolean
}

const tmpDirs: string[] = []

/** 按磁盘上的假 forge 现算树哈希,写一份 forge-pin.json(slug 仍是 plugin-forge,字段按 pin 的形状填)。 */
function writeForgePin(s: Pick<Studio, "dir" | "corpus">) {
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

/** 换一份 sandbox.py 并重算 pin:版本太旧、forge 比面板新这类用例要的是「核对通过、只是版本不对」。 */
function swapForge(s: Studio, body: string) {
  writeFileSync(join(s.corpus, FORGE_SCRIPT), body, "utf8")
  writeForgePin(s)
}

// 目录名很长的插件(给用例 24):forge 截不截干装载那条说明,看插件目录够不够长 —— 输出原文去掉路径是 327 个字,
// 插件目录不足 74 个字时合计不超过 400、不截(真跑记录 02-demo_broken 的目录是 97 个字)。沙箱里的插件目录 =
// 临时目录 + 「wbstudio-sandbox-」和 6 个随机字符 + 「sandbox\repo\plugin\plugins\」(共 52 个字)+ 目录名;目录名 46 个字,
// 临时目录再短(比如 /tmp)也超过 74(临时目录深的机器上,普通名字的插件本来也够,但测试不能靠这个)
const LONG_PLUGIN = "demo2_dry_load_fail_with_a_long_directory_name"

/** 工作区里放一个插件。autoStart 为 true / false 时分别显式写 auto_start = true / false(干装载只把「没写」当问题,
 *  dry_load.py:185-187,显式 false 不算);为 "omit" 时不写 [plugin_runtime] —— forge 的干装载会把它列为问题,试运行停在第 4 步。 */
function makePlugin(dir: string, id = "demo", entry = `${id}.echo`, autoStart: boolean | "omit" = true) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin.toml"),
    `[plugin]\nid = "${id}"\nname = "示例插件"\nversion = "1.0.0"\n` + (autoStart === "omit" ? "" : `\n[plugin_runtime]\nauto_start = ${autoStart ? "true" : "false"}\n`), "utf8")
  writeFileSync(join(dir, "__init__.py"),
    `from plugin.sdk import plugin_entry\n\n@plugin_entry(id="${entry}", name="回声")\ndef echo(args):\n    return {"success": True}\n`, "utf8")
  return dir
}

function touch(file: string, body = "") {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body, "utf8")
}

/** 在临时目录起一个实例,等到 /api/health 回的 workspace 确实是本次的临时目录。 */
async function startStudio(opts: StudioOpts = {}): Promise<Studio> {
  // tmpdir() 在 Windows 上常是 8.3 短名:换成真实路径,断言路径时两边才对得上
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "wbstudio-sandbox-")))
  tmpDirs.push(dir)
  let child: ReturnType<typeof spawn> | null = null
  let buf = ""
  const waitExit = (proc: ReturnType<typeof spawn>) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
    return Promise.race([
      new Promise((r) => proc.once("exit", () => r(true))),
      new Promise((r) => setTimeout(() => r(false), 2000)),
    ])
  }
  const cleanupProc = async () => {
    if (!child) return
    try { child.kill("SIGKILL") } catch {}
    await waitExit(child)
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
    const forge = opts.forge === undefined ? "fake" : opts.forge
    if (forge !== "none") {
      mkdirSync(dirname(join(corpus, FORGE_SCRIPT)), { recursive: true })
      if (forge === "fake") cpSync(join(FAKE_FORGE, FORGE_SRC), join(corpus, FORGE_SRC), { recursive: true })
      else writeFileSync(join(corpus, FORGE_SCRIPT), forge, "utf8")
      writeForgePin({ dir, corpus })
    }
    const root = join(dir, "sandbox")
    if (opts.sandboxConfig) touch(join(root, "config.json"), JSON.stringify(opts.sandboxConfig))
    if (opts.seedSandboxPlugin) makePlugin(join(root, "repo", "plugin", "plugins", "demo"))
    // apis.json 必须先于进程启动落盘(loadApis 只在模块加载时读一次):有有效密钥 `/` 才回主页
    touch(join(dir, "runtime", "apis.json"), JSON.stringify({
      enabledId: "api_a",
      items: [{ id: "api_a", name: "测试号", baseURL: "https://api-a.test/v1", apiKey: "sk-aaa1111", modelID: "model-a1", models: ["model-a1"], protocol: "openai" }],
    }, null, 2) + "\n")

    const port = await freePort()
    const python = opts.python === false ? join(dir, "no-such-python", "python.exe") : (opts.python || PY.path)
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port,
      engineMode: "cli",          // 不启引擎:ensureEngine 在 cli 模式直接返回
      engineCmd: [],
      openBrowser: false,
      openMode: "browser",
      workspace: "./workspace",
      pythonPath: python,
      sandboxPython: "",
      sandboxRoot: "./sandbox",
      timeoutSec: 120,
    }, null, 2) + "\n", "utf8")

    const env: Record<string, string> = { ...process.env, WB_STUDIO_NOWINDOW: "1", NEKO_CORPUS_DIR: corpus }
    if (opts.emptyPath) {
      const empty = join(dir, "empty-path")
      mkdirSync(empty, { recursive: true })
      for (const k of Object.keys(env)) if (k.toLowerCase() === "path") env[k] = empty
    }
    const proc = spawn(process.execPath, [join(dir, "wb-studio.mjs")], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] })
    child = proc
    proc.stdout?.on("data", (b) => { buf += String(b) })
    proc.stderr?.on("data", (b) => { buf += String(b) })

    const base = `http://127.0.0.1:${port}`
    if (port === 5099) throw new Error("随机端口撞上了真实实例的端口,中止")
    const deadline = Date.now() + 25000
    let ready = false
    for (;;) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error("实例启动即退出(exit=" + proc.exitCode + ", signal=" + proc.signalCode + "):\n" + buf.slice(-2000))
      }
      try {
        const r = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1200) })
        if (r.ok) {
          const h = await r.json() as Record<string, unknown>
          // 只有 workspace 指向本次临时目录,才算「这就是我起的那个」
          if (String(h.workspace || "").includes(basename(dir))) { ready = true; break }
        }
      } catch {}
      if (Date.now() > deadline) throw new Error("25 秒内没等到本实例的 /api/health。输出:\n" + buf.slice(-2000))
      await sleep(300)
    }
    if (!ready) throw new Error("readiness 循环意外退出")
    const token = readFileSync(join(dir, "runtime", "studio-token.txt"), "utf8").trim()
    if (!token) throw new Error("studio-token.txt 为空")

    return {
      base, dir, token, corpus, root, ws,
      out: () => buf,
      get: (path, withToken) => fetch(base + path, withToken ? { headers: { "x-wb-token": token } } : {}),
      post: (path, body) => fetch(base + path, {
        method: "POST", headers: { "content-type": "application/json", "x-wb-token": token }, body: JSON.stringify(body),
      }),
      stop: async () => {
        try { proc.kill("SIGTERM") } catch {}
        if (!(await waitExit(proc))) { try { proc.kill("SIGKILL") } catch {} }
        await waitExit(proc)
      },
    }
  } catch (e) {
    await cleanupProc()
    throw e
  }
}

// ---------------------------------------------------------------- 小工具

const status = async (s: Studio): Promise<Rec> => (await s.get("/api/sandbox/status")).json() as Promise<Rec>
const targets = async (s: Studio): Promise<Rec> => (await s.get("/api/sandbox/targets")).json() as Promise<Rec>

const startRun = async (s: Studio, body: Rec): Promise<{ status: number; json: Rec }> => {
  const r = await s.post("/api/sandbox/run", body)
  return { status: r.status, json: await r.json() as Rec }
}

/** 轮询到这次试运行结束(alive=false 时行已经全部存好),或者 until 说可以了。行按 since 续着取,不重不漏。 */
async function pollRun(s: Studio, id: string, until?: (snap: Rec, lines: Rec[]) => boolean, maxMs = 40000) {
  const lines: Rec[] = []
  let snap: Rec | null = null
  const deadline = Date.now() + maxMs
  for (;;) {
    const r = await s.get(`/api/sandbox/run?id=${encodeURIComponent(id)}&since=${lines.length}`, true)
    expect(r.status, "轮询 /api/sandbox/run 应回 200").toBe(200)
    const j = await r.json() as Rec
    expect(j.ok, "轮询应答缺 ok").toBe(true)
    lines.push(...j.lines)
    snap = j
    if (!j.run.alive || (until && until(j, lines))) return { snap: snap!, lines }
    if (Date.now() > deadline) throw new Error(`${maxMs} 毫秒内这次试运行没${until ? "走到要等的状态" : "结束"}(已收到 ${lines.length} 行)。实例输出末尾:\n${s.out().slice(-1500)}`)
    await sleep(120)
  }
}

type EvLine = Rec & { ev: Rec | null }
/** 把轮询拿到的行解析成事件;解析不了的行 ev 是 null */
const evsOf = (lines: Rec[]): EvLine[] => lines.map((l) => { let ev: Rec | null = null; try { ev = JSON.parse(l.text) } catch {} return { ...l, ev } })
const runEvs = (e: { lines: Rec[] }) => evsOf(e.lines).filter((x) => x.stage === "run" && x.ev)
const lastRunEv = (e: { lines: Rec[] }): Rec => {
  const l = runEvs(e).at(-1)
  if (!l) throw new Error("没有收到 run 阶段的事件")
  return l.ev!
}
const flagsOf = (e: { lines: Rec[] }): string[] => lastRunEv(e).fake.flags

/** 页面拿到这份进程状态和这些行会下的结论:判定逻辑在共享模块里,这里拿同一个函数算。 */
function verdictOf(run: Rec, lines: Rec[]): Rec {
  const st = createSandboxState()
  for (const l of lines) applySandboxLine(st, l.text, l.stage, l.n)
  return judgeSandboxRun(st, run)
}

/** 实例一共起过几个阶段进程(runner 的日志钩子只记元信息,每起一个打一句「已起 pid=」) */
const stageStarts = (s: Studio) => s.out().split("已起 pid=").length - 1

/** 自己跑一遍工坊自带的 pull_forge:默认带 --check,它只读、离线,树哈希对上才退 0。
 *  传空数组就是面板上「取 forge」那一行本身(不带 --check):它只在语料缺失时才联网,拿它验证「重新取一次修不修得好」。 */
function pullForgeCheck(s: Studio, args: string[] = ["--check"]) {
  const r = spawnSync(process.execPath, [join(s.dir, "workbench", "pull_forge.cjs"), ...args], {
    cwd: s.dir, env: { ...process.env, NEKO_CORPUS_DIR: s.corpus }, encoding: "utf8", windowsHide: true,
  })
  return { status: r.status, text: String(r.stdout || "") + String(r.stderr || "") }
}

function pidAlive(pid: number): boolean {
  if (WIN) {
    const r = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true })
    return new RegExp(`"${pid}"`).test(String(r.stdout || ""))
  }
  try { process.kill(pid, 0); return true } catch { return false }
}

function killPid(pid: number) {
  if (WIN) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
  else { try { process.kill(pid, "SIGKILL") } catch {} }
}

/** 遍历整个目录,列出内容里含这段文字的文件(按字节找,不假设编码) */
function filesContaining(dir: string, needle: string, out: string[] = []): string[] {
  const bytes = Buffer.from(needle, "utf8")
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name)
    if (e.isDirectory()) filesContaining(full, needle, out)
    else if (e.isFile() && readFileSync(full).includes(bytes)) out.push(full)
  }
  return out
}

/** #ancestor 的第几层子级里是 #id(直接子级是 1;不是它的子级是 -1)。只数 div,脚本先去掉。 */
function divDepth(html: string, ancestorId: string, id: string): number {
  const noScript = html.replace(/<script[\s\S]*?<\/script>/g, "")
  let depth = -1
  let started = false
  for (const m of noScript.matchAll(/<div\b([^>]*)>|<\/div>/g)) {
    if (m[0] === "</div>") {
      depth--
      if (started && depth < 0) return -1
      continue
    }
    depth++
    if (!started && new RegExp(`\\bid="${ancestorId}"`).test(m[1])) { started = true; depth = 0; continue }
    if (started && new RegExp(`\\bid="${id}"`).test(m[1])) return depth
  }
  return -1
}

/** 整份主页的标签配对,照抄 tools/static_check.py 的 check_html_balance(同一条正则、同一套栈逻辑):返回配不上的地方。
 *  static_check 自己由门禁跑;这里先拦一道 —— 它是在整份主页(含内联脚本的内容)里找标签,脚本或注释里一个尖括号包住的
 *  英文名会被当成没闭合的标签,主页最后那个 script 闭合就配不上(2026-12-06 在沙箱脚本的注释里踩过)。 */
function tagBalanceProblems(html: string): string[] {
  const VOID = new Set(["br", "hr", "img", "input", "meta", "link", "source", "path", "circle", "rect", "line", "polyline", "stop",
    "area", "base", "col", "embed", "param", "track", "wbr"])
  const stack: [string, number][] = []
  const bad: string[] = []
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>/g)) {
    const close = m[1], tag = m[2].toLowerCase(), selfClose = m[4]
    if (VOID.has(tag) || selfClose === "/") continue
    if (close) {
      if (stack.length && stack[stack.length - 1][0] === tag) stack.pop()
      else {
        bad.push(`多余或错配的闭合 </${tag}> @ ${m.index}`)
        if (stack.some(([t]) => t === tag)) {
          while (stack.length && stack[stack.length - 1][0] !== tag) stack.pop()
          if (stack.length) stack.pop()
        }
      }
    } else {
      stack.push([tag, m.index])
    }
  }
  for (const [t, p] of stack) if (!["html", "body", "head"].includes(t)) bad.push(`没闭合的 <${t}> @ ${p}`)
  return bad
}
async function settle(s: Studio) {
  try {
    const run = (await status(s)).running
    if (run && run.alive) {
      await s.post("/api/sandbox/stop", { runId: run.id })
      for (let i = 0; i < 20 && pidAlive(run.pid); i++) await sleep(300)
      if (pidAlive(run.pid)) killPid(run.pid)
    }
  } catch {}
}

// ---------------------------------------------------------------- 页面(替身 DOM)

/** 主页里试运行沙箱那一段脚本的起止标记 */
const SB_BEG = "// ---------- 试运行沙箱(一期) ----------"
const SB_END = "// ---------- 试运行沙箱 结束 ----------"

/** 最小的假 DOM:只够那一段脚本跑起来。没有浏览器也能验页面自己的逻辑(段里的脚本只走纯文本接口,不拼 HTML)。 */
class FakeEl {
  tagName: string
  childNodes: FakeEl[] = []
  parentNode: FakeEl | null = null
  style: Rec = {}
  className = ""
  attrs: Rec = {}
  disabled = false
  open = false
  value = ""
  type = ""
  title = ""
  checked = false
  _text = ""
  onclick: null | (() => void) = null
  onchange: null | (() => void) = null
  oninput: null | (() => void) = null
  ontoggle: null | (() => void) = null
  constructor(tag: string) { this.tagName = tag }
  get firstChild() { return this.childNodes[0] || null }
  appendChild(n: FakeEl) {
    if (n.parentNode) n.parentNode.removeChild(n)
    n.parentNode = this; this.childNodes.push(n); this._text = ""
    return n
  }
  removeChild(n: FakeEl) {
    const i = this.childNodes.indexOf(n)
    if (i >= 0) { this.childNodes.splice(i, 1); n.parentNode = null }
    return n
  }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = []; this._text = String(v)
  }
  get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join("") }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v) }
  scrollIntoView() {}
  select() {}
  all(out: FakeEl[] = []): FakeEl[] {
    for (const c of this.childNodes) { out.push(c); c.all(out) }
    return out
  }
}

type PageWorld = { els: Rec<FakeEl>; timers: Map<number, () => void>; pending: number; inst: Rec; copied: string[] }

/** 把实例发出来的主页里那一段脚本放进假 DOM 里跑:fetch 转给真的实例,定时器由用例掌握(轮询要等 tick 才发)。 */
function pageWorld(html: string, s: Studio): PageWorld {
  const main = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).at(-1) || ""
  const a = main.indexOf(SB_BEG), b = main.indexOf(SB_END)
  if (a < 0 || b < a) throw new Error("主页里找不到试运行沙箱那一段脚本的起止标记")
  const code = main.slice(a, b).replace("import('/api/sandbox-events.js')", "__sbImport()") +
    "\nreturn {sbOpen,sbStart,sbStop,sbRender,sbOnPlugin,sbValidate,get state(){return sbState},get run(){return sbRun}};"
  const els: Rec<FakeEl> = {}
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) els[m[1]] = new FakeEl("div")
  const w: PageWorld = { els, timers: new Map(), pending: 0, inst: {}, copied: [] }
  let seq = 0
  const document = {
    getElementById: (id: string) => els[id] || null,
    createElement: (tag: string) => new FakeEl(tag),
    body: new FakeEl("body"),
    execCommand: () => true,
  }
  const fetch = async (url: string, opts?: Rec) => {
    w.pending++
    try {
      const r = opts && opts.method === "POST"
        ? await s.post(String(url), JSON.parse(opts.body))
        : await s.get(String(url), String(url).startsWith("/api/sandbox/run?"))
      // 读应答体也算「没处理完」:页面要等它回来才画、才排下一次轮询
      return {
        ok: r.ok, status: r.status,
        json: async () => { w.pending++; try { return await r.json() as Rec } finally { w.pending-- } },
      }
    } finally { w.pending-- }
  }
  w.inst = new Function("document", "fetch", "__sbImport", "navigator", "setInterval", "setTimeout", "clearTimeout", "confirm", "TextEncoder", "encodeURIComponent", code)(
    document, fetch, async () => sandboxEvents, { clipboard: { writeText: async (t: string) => { w.copied.push(t) } } }, () => 0,
    (fn: () => void) => { const id = ++seq; w.timers.set(id, fn); return id },
    (id: number) => { w.timers.delete(id) },
    () => true, TextEncoder, encodeURIComponent,
  ) as Rec
  return w
}

/** 跑一轮到点了的定时器(主要是轮询),等它引起的请求都回来 */
async function tick(w: PageWorld, rounds = 1) {
  for (let i = 0; i < rounds; i++) {
    const due = [...w.timers.values()]
    w.timers.clear()
    for (const fn of due) fn()
    for (let k = 0; k < 300 && w.pending > 0; k++) await sleep(20)
    await sleep(20)
  }
}

/** 把页面驱动到没有待处理的轮询为止(试运行结束后轮询链自己会停);一直不停就是用例的问题 */
async function drain(w: PageWorld, maxMs = 40000) {
  const end = Date.now() + maxMs
  let quiet = 0
  while (Date.now() < end) {
    if (w.timers.size === 0 && w.pending === 0) { if (++quiet >= 3) return } else quiet = 0
    await tick(w)
  }
  throw new Error("页面没有停下来:结果卡是 " + w.els.sbCard.textContent.slice(0, 80))
}

// ---------------------------------------------------------------- 用例

describe("试运行沙箱面板:后端端到端(假的 sandbox.py)", () => {
  // ------------------------------------------------ forge 核对、共享模块、页面骨架(不需要解释器)
  describe("forge 核对与页面骨架", () => {
    let s: Studio
    // 沙箱配置先写好:这几条测的是 forge 核对,不是「沙箱还没准备」(那一条单独在 4c 里测)
    beforeAll(async () => { s = await startStudio({ forge: "none", sandboxConfig: { mode: "cloned" } }) }, 60000)
    afterAll(async () => { if (s) { await settle(s); await s.stop() } })

    test("2 forge 缺失:status 报 missing,POST run 回 503,没起进程", async () => {
      const st = await status(s)
      expect(st.ok).toBe(true)
      expect(st.forge.exists).toBe(false)
      expect(st.forge.check).toBe("missing")
      expect(st.forge.ok).toBe(false)
      expect(st.forge.error).toContain("还没取到 forge")
      expect(st.running).toBeNull()
      expect(st.commands.pullForge).toContain("pull_forge.cjs")
      const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0" })
      expect(r.status).toBe(503)
      expect(r.json.ok).toBe(false)
      expect(r.json.error).toContain("还没取到 forge")
      expect(r.json.forge.check).toBe("missing")
      expect((await status(s)).running).toBeNull()
      expect(stageStarts(s)).toBe(0)
    }, 30000)

    test("1 共享模块原样下发:200、text/javascript、与磁盘文件逐字节相同、不让缓存", async () => {
      const r = await s.get("/api/sandbox-events.js")
      expect(r.status).toBe(200)
      expect(r.headers.get("content-type") || "").toContain("text/javascript")
      expect(r.headers.get("cache-control")).toBe("no-store")
      const body = Buffer.from(await r.text(), "utf8")
      expect(body.equals(readFileSync(join(s.dir, EVENTS_MODULE))), "与实例里的那份逐字节相同").toBe(true)
      expect(body.equals(readFileSync(join(ROOT, EVENTS_MODULE))), "与仓库里的那份逐字节相同").toBe(true)
    }, 30000)

    test("3 forge 被改过:check=mismatch,POST run 回 503,没起进程", async () => {
      // 先把假 forge 装进语料根(上一条是「还没取到」的状态):核对走真逻辑,对上时 pull_forge --check 退 0
      mkdirSync(dirname(join(s.corpus, FORGE_SCRIPT)), { recursive: true })
      cpSync(join(FAKE_FORGE, FORGE_SRC), join(s.corpus, FORGE_SRC), { recursive: true })
      writeForgePin(s)
      expect(pullForgeCheck(s).status, "对上时 --check 退 0").toBe(0)
      const good = await status(s)
      expect(good.forge.check).toBe("ok")
      expect(good.forge.eventVersion).toBe(RUN_EVENT_V1)
      expect(good.forge.ok).toBe(true)
      expect(good.forge.extraFiles).toEqual([])

      // 改一个字节
      const original = fakeSource()
      expect(original).toContain("DEFAULT_PORT = 43117")
      writeFileSync(join(s.corpus, FORGE_SCRIPT), original.replace("DEFAULT_PORT = 43117", "DEFAULT_PORT = 43118"), "utf8")
      try {
        expect(pullForgeCheck(s).status, "差一个字节 --check 退 1").toBe(1)
        const st = await status(s)
        expect(st.forge.check).toBe("mismatch")
        expect(st.forge.ok).toBe(false)
        expect(st.forge.error).toContain("对不上")
        // 补救写的是「先删文件夹再取」,并把要删的那个文件夹写明白(评审意见 6):重新取本身不覆盖已有的文件
        expect(st.forge.error).toContain("重新取一次不会覆盖已有的文件")
        expect(st.forge.error).toContain("整个删掉")
        expect(st.forge.srcDir).toBe(join(s.corpus, FORGE_SRC))
        expect(st.forge.error).toContain(join(s.corpus, FORGE_SRC))
        expect(st.commands.pullForge).toContain("pull_forge.cjs")
        const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0" })
        expect(r.status).toBe(503)
        expect(r.json.ok).toBe(false)
        expect(r.json.forge.check).toBe("mismatch")
        expect(r.json.error).toContain("整个删掉")
        expect((await status(s)).running).toBeNull()
        expect(stageStarts(s)).toBe(0)
      } finally {
        writeFileSync(join(s.corpus, FORGE_SCRIPT), original, "utf8")
      }
      expect((await status(s)).forge.check, "改回去之后恢复 ok").toBe("ok")
    }, 60000)

    test("3b 「取 forge」那一行修不了「对不上」:实跑 pull_forge(不带 --check)退 1,被改的字节还在;所以提示才让人先删文件夹", async () => {
      const original = fakeSource()
      const tampered = original.replace("DEFAULT_PORT = 43117", "DEFAULT_PORT = 43118")
      const lock = join(s.corpus, "corpus.lock.json")
      expect(existsSync(lock), "这条用例要先没有锁(上一条跑完清掉了)").toBe(false)
      writeFileSync(join(s.corpus, FORGE_SCRIPT), tampered, "utf8")
      try {
        // 语料在、树哈希和钉版不符:拉取脚本交给 fetch_corpus --locked,它只报 FAIL、不重拉(不联网)
        const pull = pullForgeCheck(s, [])
        expect(pull.status, pull.text).not.toBe(0)
        expect(pull.text).toContain("树哈希不符")
        expect(readFileSync(join(s.corpus, FORGE_SCRIPT), "utf8"), "重新取一次不覆盖已有的文件").toBe(tampered)
        expect((await status(s)).forge.check).toBe("mismatch")
      } finally {
        writeFileSync(join(s.corpus, FORGE_SCRIPT), original, "utf8")
        // 不带 --check 那一次就地生成了锁:清掉,实例回到这条用例之前的样子
        rmSync(lock, { force: true })
      }
      expect((await status(s)).forge.ok).toBe(true)
    }, 60000)

    test("3c 钉版清单和语料锁对不上:--check 退 2 → conflict,提示写「重新取一次解决不了」并带核对脚本的原话;不带 --check 实跑同样退 2、什么都不改", async () => {
      const lock = join(s.corpus, "corpus.lock.json")
      expect(existsSync(lock), "这条用例要先没有锁").toBe(false)
      const pin = JSON.parse(readFileSync(join(s.dir, FORGE_PIN), "utf8")) as Rec
      // 仓库里那种锁(不是「本机生成」的):条目和 pin 只差 commit
      const entry = {
        source: pin.source, kind: pin.kind, transport: pin.transport, ref: pin.ref,
        commit: "fedcba9876543210fedcba9876543210fedcba98", version: pin.version, computedHash: pin.computedHash, files: pin.files,
      }
      const lockBody = JSON.stringify({ schema: 2, algo: "tree-sha256-v0", note: "测试用:仓库里的锁", entries: { "plugin-forge": entry } }, null, 2) + "\n"
      writeFileSync(lock, lockBody, "utf8")
      try {
        const check = pullForgeCheck(s)
        expect(check.status, check.text).toBe(2)
        const st = await status(s)
        expect(st.forge.check).toBe("conflict")
        expect(st.forge.ok).toBe(false)
        expect(st.forge.note).toContain("锁与 pin 对不上")
        expect(st.forge.error).toContain("钉版清单和语料锁对不上")
        expect(st.forge.error).toContain("锁与 pin 对不上(commit")
        expect(st.forge.error).not.toContain("(FAIL") // 括号里不重复核对脚本自己的 FAIL 标签
        expect(st.forge.error).toContain("重新取一次 forge 解决不了")
        expect(st.commands.pullForge).toBe("")
        // 「取 forge」那一行本身:同样退 2(冲突不因重跑而消失),锁和源码都没被动
        const pull = pullForgeCheck(s, [])
        expect(pull.status, pull.text).toBe(2)
        expect(readFileSync(lock, "utf8")).toBe(lockBody)
        const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0" })
        expect(r.status).toBe(503)
        expect(r.json.error).toContain("钉版清单和语料锁对不上")
        expect(stageStarts(s)).toBe(0)
      } finally {
        rmSync(lock, { force: true })
      }
      expect((await status(s)).forge.ok).toBe(true)
    }, 60000)

    test("4 版本太旧:脚本文本里没有 run 事件标记 → eventVersion 为空、提示「版本太旧」、run 回 503", async () => {
      const original = fakeSource()
      const old = original.replace(`RUN_EVENT_SCHEMA = "${RUN_EVENT_V1}"`, 'RUN_EVENT_SCHEMA = "neko-sandbox/step-event@1"')
      expect(old).not.toBe(original)
      expect(old).not.toContain("neko-sandbox/run-event@")
      swapForge(s, old)
      try {
        expect(pullForgeCheck(s).status, "源码对得上钉版:退 0").toBe(0)
        const st = await status(s)
        expect(st.forge.check).toBe("ok")
        expect(st.forge.eventVersion).toBe("")
        expect(st.forge.versionState).toBe("too_old")
        expect(st.forge.note).toContain("版本太旧")
        expect(st.forge.ok).toBe(false)
        expect(st.forge.error).toContain("钉住的 forge 版本里没有「试运行」功能")
        const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0" })
        expect(r.status).toBe(503)
        expect(r.json.error).toContain("钉住的 forge 版本里没有「试运行」功能")
        expect(stageStarts(s)).toBe(0)
      } finally {
        swapForge(s, original)
      }
      expect((await status(s)).forge.ok).toBe(true)
    }, 60000)

    test("4b forge 比面板新:标记是 @2 → eventVersion 是 @2、提示「forge 比面板新」,commands 里没有重新取 forge 的命令", async () => {
      const original = fakeSource()
      expect(original.split(RUN_EVENT_V1).length - 1, "夹具里版本标记只该出现一次").toBe(1)
      swapForge(s, original.replace(RUN_EVENT_V1, "neko-sandbox/run-event@2"))
      try {
        expect(pullForgeCheck(s).status).toBe(0)
        const st = await status(s)
        expect(st.forge.check).toBe("ok")
        expect(st.forge.eventVersion).toBe("neko-sandbox/run-event@2")
        expect(st.forge.versionState).toBe("newer")
        expect(st.forge.note).toContain("forge 比面板新")
        expect(st.forge.ok).toBe(false)
        expect(st.forge.error).toContain("forge 比这个面板新")
        expect(st.forge.error).toContain("请更新工坊")
        // 该升的是工坊,不是 forge:一条重新取 forge 的命令都不给
        expect(st.commands.pullForge).toBe("")
        for (const [k, v] of Object.entries(st.commands)) expect(String(v), k).not.toContain("pull_forge")
        const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0" })
        expect(r.status).toBe(503)
        expect(r.json.error).toContain("forge 比这个面板新")
        expect(stageStarts(s)).toBe(0)
      } finally {
        swapForge(s, original)
      }
      expect((await status(s)).forge.ok).toBe(true)
    }, 60000)

    test("13 有核对不到的文件:--check 仍退 0,但 status 的 extraFiles 列出它、run 回 503;「取 forge」那一行删不掉它;删掉后恢复", async () => {
      const pyc = join(dirname(join(s.corpus, FORGE_SCRIPT)), "__pycache__", "sandbox.cpython-311.pyc")
      const lock = join(s.corpus, "corpus.lock.json")
      expect(existsSync(lock), "这条用例要先没有锁").toBe(false)
      touch(pyc, "not really bytecode")
      try {
        expect(pullForgeCheck(s).status, "--check 看不见 __pycache__ 里的文件").toBe(0)
        const st = await status(s)
        expect(st.forge.check).toBe("ok")
        expect(st.forge.reason).toBe("extra_files")
        expect(st.forge.ok).toBe(false)
        expect(st.forge.extraFiles).toHaveLength(1)
        expect(st.forge.extraFiles[0].split("\\").join("/")).toEndWith("__pycache__/sandbox.cpython-311.pyc")
        expect(st.forge.error).toContain("核对不到的文件")
        expect(st.forge.error).toContain("sandbox.cpython-311.pyc")
        // 补救是自己删,不是重新取(评审意见 6):树哈希对得上,「取 forge」那一行退 0、什么都不删(实跑)
        expect(st.forge.error).toContain("重新取一次 forge 不会删掉它们")
        expect(st.commands.pullForge).toBe("")
        const pull = pullForgeCheck(s, [])
        expect(pull.status, pull.text).toBe(0)
        expect(existsSync(pyc), "重新取一次不会删掉多出来的文件").toBe(true)
        expect((await status(s)).forge.reason).toBe("extra_files")
        const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0" })
        expect(r.status).toBe(503)
        expect(r.json.error).toContain("核对不到的文件")
        expect((await status(s)).running).toBeNull()
        expect(stageStarts(s)).toBe(0)
        // 面板:写提示,不给「取 forge」的命令(给了也没用)
        const w = pageWorld(await (await s.get("/")).text(), s)
        await w.inst.sbOpen()
        await tick(w, 2)
        expect(w.els.sbGate.textContent).toContain("重新取一次 forge 不会删掉它们")
        expect(w.els.sbGate.textContent).toContain("sandbox.cpython-311.pyc")
        expect(w.els.sbGate.textContent).not.toContain("pull_forge")
        expect(w.els.sbGate.all().some((e) => e.tagName === "button" && /取 forge/.test(e.textContent))).toBe(false)
      } finally {
        rmSync(dirname(pyc), { recursive: true, force: true })
        rmSync(lock, { force: true })
      }
      const back = await status(s)
      expect(back.forge.ok).toBe(true)
      expect(back.forge.extraFiles).toEqual([])
    }, 60000)

    test("4c 沙箱还没准备过(没有 config.json):带 ws: 的 POST run 回 400「先按面板里的命令准备再运行」,不起进程,也不留下半截的 repo 目录", async () => {
      const cfg = join(s.root, "config.json")
      const body = readFileSync(cfg, "utf8")
      rmSync(cfg)
      const before = stageStarts(s)
      try {
        const st = await status(s)
        expect(st.rootHasConfig).toBe(false)
        expect(st.forge.ok, st.forge.error).toBe(true)
        const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0" })
        expect(r.status, JSON.stringify(r.json)).toBe(400)
        expect(r.json.ok).toBe(false)
        expect(r.json.error).toContain("沙箱还没准备好")
        expect(r.json.error).toContain("先按面板里的命令准备再运行")
        // forge 不会有机会把插件复制到 <沙箱根>\repo\plugin\plugins\<id>\ 去(那会让以后的 prepare 报「已存在但不是有效仓库」)
        expect(existsSync(join(s.root, "repo")), "没留下半截的 repo 目录").toBe(false)
        expect(stageStarts(s), "没起任何进程").toBe(before)
        expect((await status(s)).running).toBeNull()
      } finally {
        writeFileSync(cfg, body, "utf8")
      }
      expect((await status(s)).rootHasConfig).toBe(true)
    }, 60000)

    test("12 页面骨架与源码守卫:页签在最后、共享模块动态引入、标记之间的脚本不用 innerHTML 那一套", async () => {
      const r = await s.get("/")
      expect(r.status).toBe(200)
      const html = await r.text()
      expect(html).toContain('id="tab-sandbox"')
      expect(divDepth(html, "setpanel", "tab-sandbox"), "#tab-sandbox 必须是 #setpanel 的直接子级").toBe(1)
      // 排在最后(决定第 9 条):页签面板在原来最后一个 update 之后,页签按钮也是最后一个
      expect(html.indexOf('id="tab-sandbox"')).toBeGreaterThan(html.indexOf('id="tab-update"'))
      const tabs = [...html.matchAll(/<button[^>]*class="sptab"[^>]*>/g)].map((m) => m[0])
      expect(tabs.at(-1)).toContain('data-tab="sandbox"')
      expect(html).toContain("await import('/api/sandbox-events.js')")
      for (const id of ["sbPlugin", "sbEntry", "sbArgs", "sbRun", "sbCard", "sbRaw"]) expect(html, id).toContain(`id="${id}"`)
      // 标记之间的脚本:不许出现方案 7.10 右列的标识符,和主页里内部走 innerHTML 的帮助函数名
      const BEG = "// ---------- 试运行沙箱(一期) ----------"
      const END = "// ---------- 试运行沙箱 结束 ----------"
      const a = html.indexOf(BEG)
      const b = html.indexOf(END)
      expect(a, "起始标记").toBeGreaterThan(0)
      expect(b, "结束标记在起始标记之后").toBeGreaterThan(a)
      const seg = html.slice(a, b)
      for (const w of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document\\.write", "eval", "new Function"]) {
        expect(new RegExp(`\\b${w}\\b`).test(seg), `标记之间不该出现:${w}`).toBe(false)
      }
      for (const fn of ["add(", "errHtml(", "extrasHtml(", "helpRender("]) expect(seg.includes(fn), `标记之间不该出现:${fn}`).toBe(false)
      expect(/setTimeout\(\s*['"`]/.test(seg), "不许用字符串形式的 setTimeout").toBe(false)
      expect(/setAttribute\(\s*['"]on/.test(seg), "不许挂内联 on* 字符串").toBe(false)
      for (const w of ["安全", "风险"]) expect(seg.includes(w), `界面文字里不该出现:${w}`).toBe(false)
      // 这段脚本是主页内联 script 的一部分:整份主页的标签必须配得上对(同 tools/static_check.py 的 check_html_balance),
      // 否则 static_check 这道门禁会红 —— 沙箱脚本里(注释也一样)不许有尖括号包住的英文名
      expect(tagBalanceProblems(html), "主页的标签配对").toEqual([])
      // 共享模块必须是纯逻辑
      const mod = readFileSync(join(ROOT, EVENTS_MODULE), "utf8")
      for (const w of ["innerHTML", "document", "window"]) expect(new RegExp(`\\b${w}\\b`).test(mod), `共享模块不该出现:${w}`).toBe(false)
    }, 30000)
  })

  // ------------------------------------------------ 全链路、一次性确认、参数、隐私
  describe("全链路、一次性确认、参数、隐私", () => {
    let s: Studio
    beforeAll(async () => {
      s = await startStudio({ sandboxConfig: { mode: "cloned" } })
      if (PY.path) needPython()
    }, 60000)
    afterAll(async () => { if (s) { await settle(s); await s.stop() } })

    pyTest("5 全链路:targets 列出工作区插件 → run → 先 plugin-add 再 run 七步 → 结论 0;后端是怎么调脚本的都对得上", async () => {
      const tg = await targets(s)
      expect(tg.ok).toBe(true)
      const it = tg.items.find((x: Rec) => x.ref === "ws:demo")
      expect(it, "工作区插件要在清单里").toBeTruthy()
      expect(it).toMatchObject({
        source: "workspace", id: "demo", name: "示例插件", version: "1.0.0", autoStart: true,
        entries: [{ id: "demo.echo", file: "__init__.py" }],
      })
      expect(it.dir).toBe(join(s.ws, "demo"))
      expect(tg.external).toBe(false)

      const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0", argsText: '{"text":"你好"}', timeoutSec: 30 })
      expect(r.status, JSON.stringify(r.json)).toBe(200)
      expect(r.json.run.alive).toBe(true)
      expect(typeof r.json.run.pid).toBe("number")
      const e = await pollRun(s, r.json.run.id)
      const run = e.snap.run
      expect(run.alive).toBe(false)
      expect(run.exitCode).toBe(0)
      expect(run.stopped).toBe(false)
      expect(run.overflow).toBe(false)
      // 没有 sandbox.json 就没有「停止沙箱服务」这一步;工作区插件是 plugin-add → run
      expect(run.stages.map((x: Rec) => x.name)).toEqual(["plugin-add", "run"])
      expect(run.stages.every((x: Rec) => x.exitCode === 0)).toBe(true)
      const evs = evsOf(e.lines)
      const prep = evs.filter((x) => x.stage === "plugin-add")
      const steps = evs.filter((x) => x.stage === "run")
      expect(prep.map((x) => x.ev.step)).toEqual(["plugin-add"])
      expect(prep[0].ev.status).toBe("ok")
      expect(steps.map((x) => x.ev.step)).toEqual(["doctor", "prepare", "install", "dry_load", "guard", "start", "run"])
      expect(e.lines.map((l: Rec) => l.n)).toEqual(e.lines.map((_: Rec, i: number) => i))
      // 假脚本把自己收到的 argv 和 PYTHONUTF8 写进了事件
      const last = steps.at(-1)!.ev
      expect(last.exit_code).toBe(0)
      expect(last.schema).toBe(RUN_EVENT_V1)
      const fake = last.fake
      expect(fake.PYTHONUTF8).toBe("1")
      for (const f of ["--root", "--json", "--timeout"]) expect(fake.flags, f).toContain(f)
      expect(fake.flags).not.toContain("--python")
      expect(fake.flags).not.toContain("--yes")
      const argv: string[] = fake.argv
      // 假脚本回报的是 sys.argv[1:](不带脚本自己的路径):子命令、插件 id、入口 id 排在最前
      expect(argv.slice(0, 3)).toEqual(["run", "demo", "case.exit0"])
      expect(argv[argv.indexOf("--root") + 1]).toBe(s.root)
      expect(argv[argv.indexOf("--timeout") + 1]).toBe("30")
      expect(argv[argv.indexOf("--args") + 1], "--args 的取值不进事件").toContain("已略去")
      expect(argv).not.toContain("--python")
      // 插件真的被复制进了沙箱
      expect(existsSync(join(s.root, "repo", "plugin", "plugins", "demo", "plugin.toml"))).toBe(true)
      const v = verdictOf(run, e.lines)
      expect(v.id).toBe("passed")

      // 中文和 emoji:原始行能 JSON.parse,内容原样
      const r2 = await startRun(s, { pluginRef: "sb:demo", entry: "case.emoji", timeoutSec: 30 })
      expect(r2.status, JSON.stringify(r2.json)).toBe(200)
      const e2 = await pollRun(s, r2.json.run.id)
      expect(e2.snap.run.exitCode).toBe(0)
      expect(e2.snap.run.stages.map((x: Rec) => x.name), "沙箱里已有的插件只跑 run").toEqual(["run"])
      const emoji = lastRunEv(e2)
      expect(emoji.data.export.result.data).toEqual({ text: "你好，世界 🌍", mood: "🐱" })
      expect(JSON.stringify(emoji).includes("\\ufffd"), "不该有解坏的字").toBe(false)
    }, 90000)

    pyTest("6 一次性确认:退 20 → 不带 confirmFor 再跑仍是 20、argv 里没有 --yes;带 confirmFor 才有 --yes 且只能用一次", async () => {
      const body = { pluginRef: "sb:demo", entry: "case.exit20", argsText: '{"a":1}' }
      const r1 = await startRun(s, body)
      expect(r1.status).toBe(200)
      expect(r1.json.run.yesUsed).toBe(false)
      const e1 = await pollRun(s, r1.json.run.id)
      expect(e1.snap.run.exitCode).toBe(20)
      expect(e1.snap.run.canConfirm, "退 20 之后后端手里有一张许可").toBe(true)
      expect(flagsOf(e1)).not.toContain("--yes")
      const guard = evsOf(e1.lines).find((x) => x.ev && x.ev.step === "guard")!
      expect(guard.ev.status).toBe("confirm_required")
      expect(guard.ev.data.risks).toEqual(["写盘", "联网"])
      expect(verdictOf(e1.snap.run, e1.lines).id).toBe("confirm_required")

      // 不带 confirmFor 再跑:页面不能自己说 yes
      const r2 = await startRun(s, body)
      expect(r2.status).toBe(200)
      const e2 = await pollRun(s, r2.json.run.id)
      expect(e2.snap.run.exitCode).toBe(20)
      expect(flagsOf(e2)).not.toContain("--yes")
      expect(e2.snap.run.canConfirm).toBe(true)

      // 带上第二次退 20 的 runId:只有这一次带 --yes
      const r3 = await startRun(s, { ...body, confirmFor: e2.snap.run.id })
      expect(r3.status, JSON.stringify(r3.json)).toBe(200)
      expect(r3.json.run.yesUsed).toBe(true)
      const e3 = await pollRun(s, r3.json.run.id)
      expect(e3.snap.run.exitCode).toBe(0)
      expect(e3.snap.run.yesUsed).toBe(true)
      expect(flagsOf(e3)).toContain("--yes")
      const guard3 = evsOf(e3.lines).find((x) => x.ev && x.ev.step === "guard")!
      expect(guard3.ev.status).toBe("ok")
      expect(guard3.ev.detail).toContain("已 --yes 放行")
      expect(e3.snap.run.canConfirm).toBe(false)

      // 同一个 confirmFor 再用一次:许可已经用掉。说的是实际原因(真跑 3c),不是「换了参数或超时」
      const r4 = await startRun(s, { ...body, confirmFor: e2.snap.run.id })
      expect(r4.status).toBe(400)
      expect(r4.json.ok).toBe(false)
      expect(r4.json.error).toContain("确认已失效")
      expect(r4.json.error).toContain("这次确认已经用过了")
      expect(r4.json.error).not.toContain("超过 15 分钟")
    }, 90000)

    pyTest("7 确认绑定参数:换了参数再用旧的 confirmFor → 400", async () => {
      const r1 = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit20", argsText: '{"a":1}' })
      const e1 = await pollRun(s, r1.json.run.id)
      expect(e1.snap.run.exitCode).toBe(20)
      expect(e1.snap.run.canConfirm).toBe(true)
      const before = stageStarts(s)
      const r2 = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit20", argsText: '{"a":2}', confirmFor: e1.snap.run.id })
      expect(r2.status).toBe(400)
      expect(r2.json.error).toContain("确认已失效")
      expect(stageStarts(s), "不该起进程").toBe(before)
      // 换入口也一样:确认的是「这个入口、这些参数」
      const r1b = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit20", argsText: '{"a":1}' })
      const e1b = await pollRun(s, r1b.json.run.id)
      expect(e1b.snap.run.canConfirm).toBe(true)
      const before2 = stageStarts(s)
      const r3 = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit20noscan", argsText: '{"a":1}', confirmFor: e1b.snap.run.id })
      expect(r3.status).toBe(400)
      expect(stageStarts(s)).toBe(before2)
    }, 60000)

    pyTest("7b 确认绑定插件源码:退 20 之后改了插件的一个 .py,再用旧的 confirmFor → 400「插件代码变了」", async () => {
      const r1 = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit20" })
      const e1 = await pollRun(s, r1.json.run.id)
      expect(e1.snap.run.exitCode).toBe(20)
      expect(e1.snap.run.canConfirm).toBe(true)
      const file = join(s.ws, "demo", "__init__.py")
      writeFileSync(file, readFileSync(file, "utf8") + "\n# 退 20 之后改了一行\n", "utf8")
      const before = stageStarts(s)
      const r2 = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit20", confirmFor: e1.snap.run.id })
      expect(r2.status).toBe(400)
      expect(r2.json.ok).toBe(false)
      expect(r2.json.error).toContain("确认已失效")
      expect(r2.json.error).toContain("插件代码变了")
      expect(stageStarts(s), "不该起进程").toBe(before)
    }, 60000)

    pyTest("11 参数校验:不是对象 → 400;序列化后超过 8 KiB → 400;都没起进程", async () => {
      const before = stageStarts(s)
      for (const bad of ["[1,2]", "{bad", "null", '"字符串"']) {
        const r = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit0", argsText: bad })
        expect(r.status, bad).toBe(400)
        expect(r.json.ok, bad).toBe(false)
        expect(r.json.error, bad).toContain("参数不是 JSON 对象")
      }
      const big = JSON.stringify({ pad: "x".repeat(9000) })
      expect(Buffer.byteLength(big, "utf8")).toBeGreaterThan(8 * 1024)
      const r = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit0", argsText: big })
      expect(r.status).toBe(400)
      expect(r.json.error).toContain("参数太长")
      expect(r.json.error).toContain("8 KiB")
      // 入口 id、最长等待也在起进程之前拦下
      const badEntry = await startRun(s, { pluginRef: "sb:demo", entry: "--help" })
      expect(badEntry.status).toBe(400)
      const badTimeout = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit0", timeoutSec: 1 })
      expect(badTimeout.status).toBe(400)
      expect(stageStarts(s), "四次 400 都不该起进程").toBe(before)
    }, 60000)

    pyTest("11b 参数往返:几千字节、全是引号和中文的参数,假脚本收到的与发送的逐字节相同", async () => {
      const args = {
        文本: '他说:"你好"&<b>加粗</b>',
        '键"值': "‘单引号’“双引号”\\反斜杠\\",
        列表: ["中文\"引号\"", "a\\b", "行尾\\"],
        长文: "“引号”和'中文'".repeat(200),
      }
      const argsText = JSON.stringify(args)
      const bytes = Buffer.byteLength(argsText, "utf8")
      expect(bytes).toBeGreaterThan(4000)
      expect(bytes).toBeLessThan(8 * 1024)
      const r = await startRun(s, { pluginRef: "sb:demo", entry: "case.echoargs", argsText, timeoutSec: 30 })
      expect(r.status, JSON.stringify(r.json)).toBe(200)
      const e = await pollRun(s, r.json.run.id)
      expect(e.snap.run.exitCode).toBe(0)
      const last = lastRunEv(e)
      expect(last.fake.args_raw, "收到的 --args 原文").toBe(argsText)
      expect(Buffer.compare(Buffer.from(last.fake.args_raw, "utf8"), Buffer.from(argsText, "utf8"))).toBe(0)
    }, 60000)

    pyTest("10 隐私:export 里的哨兵不落任何文件;读事件行的接口要 token;应答一律 no-store", async () => {
      const r = await startRun(s, { pluginRef: "sb:demo", entry: "case.privacy" })
      expect(r.status).toBe(200)
      const id = r.json.run.id
      const e = await pollRun(s, id)
      expect(e.snap.run.exitCode).toBe(0)
      // 哨兵确实经过了 stdout(否则下面的扫描是空扫)
      expect(lastRunEv(e).data.export.result.data.note).toBe(SENTINEL)
      expect(JSON.stringify(e.snap.run), "进程状态对象里不该带事件内容").not.toContain("SENTINEL-4f9c")
      // 遍历整个实例目录(runtime\、workspace\、沙箱根都在里面)
      const scanned = (() => { let n = 0; const walk = (d: string) => { for (const x of readdirSync(d, { withFileTypes: true })) x.isDirectory() ? walk(join(d, x.name)) : x.isFile() && n++ }; walk(s.dir); return n })()
      expect(scanned, "实例目录里要有文件可扫").toBeGreaterThan(5)
      expect(filesContaining(s.dir, SENTINEL), "实例目录里的文件都不含哨兵").toEqual([])
      expect(s.out(), "实例的输出里也不该有").not.toContain("SENTINEL-4f9c")
      // 事件行只能从带 token 的接口读
      const noToken = await fetch(`${s.base}/api/sandbox/run?id=${encodeURIComponent(id)}&since=0`)
      expect(noToken.status).toBe(403)
      expect(await noToken.json()).toMatchObject({ ok: false })
      const runPath = `/api/sandbox/run?id=${encodeURIComponent(id)}&since=0`
      const resp = [await s.get("/api/sandbox/status"), await s.get("/api/sandbox/targets"), await s.get(runPath, true), await s.get("/api/sandbox-events.js")]
      for (const x of resp) expect(x.headers.get("cache-control"), x.url).toBe("no-store")
      expect((await resp[2].json() as Rec).lines.some((l: Rec) => l.text.includes("SENTINEL-4f9c")), "带 token 才读得到含 export 的事件行").toBe(true)
      const stale = await s.post("/api/sandbox/stop", { runId: "sb_no_such_run" })
      expect(stale.headers.get("cache-control")).toBe("no-store")
    }, 60000)
  })

  // ------------------------------------------------ 按 PID 停止、互斥、挡住内置更新
  describe("按 PID 停止、互斥、挡住内置更新", () => {
    let s: Studio
    beforeAll(async () => {
      s = await startStudio({ sandboxConfig: { mode: "cloned" }, seedSandboxPlugin: true })
      if (PY.path) needPython()
    }, 60000)
    afterAll(async () => { if (s) { await settle(s); await s.stop() } })

    /** 起 case.hang(打完 4 行睡 60 秒),等到 4 行都到了、进程还活着 */
    const startHang = async () => {
      const r = await startRun(s, { pluginRef: "sb:demo", entry: "case.hang", timeoutSec: 120 })
      expect(r.status, JSON.stringify(r.json)).toBe(200)
      const live = await pollRun(s, r.json.run.id, (snap, lines) => lines.length >= 4 && snap.run.alive)
      return { id: r.json.run.id as string, pid: r.json.run.pid as number, live }
    }

    pyTest("8 按 PID 停止:停的是这一次试运行的进程,停完假脚本进程真的没了", async () => {
      const { id, pid, live } = await startHang()
      expect(live.lines.length).toBe(4)
      expect(live.snap.run.alive).toBe(true)
      expect(typeof pid).toBe("number")
      expect(pidAlive(pid), "停止前进程在").toBe(true)
      const r = await s.post("/api/sandbox/stop", { runId: id })
      expect(r.status).toBe(200)
      expect(await r.json()).toMatchObject({ ok: true, stopped: true, pid })
      const done = await pollRun(s, id)
      expect(done.snap.run.alive).toBe(false)
      expect(done.snap.run.stopped).toBe(true)
      expect(done.snap.run.exitCode, "被杀掉的退出码不拿来下结论").not.toBe(0)
      expect(pidAlive(pid), "停止后进程没了").toBe(false)
      expect(verdictOf(done.snap.run, done.lines).id).toBe("stopped")
      // 已经结束了再停:如实说已经结束,不报错
      const again = await s.post("/api/sandbox/stop", { runId: id })
      expect(again.status).toBe(200)
      expect(await again.json()).toMatchObject({ ok: true, stopped: false })
      const unknown = await s.post("/api/sandbox/stop", { runId: "sb_no_such_run" })
      expect(unknown.status).toBe(404)
    }, 60000)

    pyTest("9 互斥:hang 期间再 POST run → 429", async () => {
      const { id, pid, live } = await startHang()
      expect(live.snap.run.alive).toBe(true)
      expect((await status(s)).running.id).toBe(id)
      const before = stageStarts(s)
      const again = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit0" })
      expect(again.status).toBe(429)
      expect(again.json.ok).toBe(false)
      expect(again.json.error).toContain("已有一次试运行在进行")
      expect(stageStarts(s), "被拒的不该起进程").toBe(before)
      await s.post("/api/sandbox/stop", { runId: id })
      await pollRun(s, id)
      expect(pidAlive(pid)).toBe(false)
      // 停完就能再跑
      const ok = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit0", timeoutSec: 30 })
      expect(ok.status).toBe(200)
      expect((await pollRun(s, ok.json.run.id)).snap.run.exitCode).toBe(0)
    }, 60000)

    pyTest("9b 试运行时挡住内置更新:hang 期间 POST /api/update(start)→ 429「试运行进行中,完成后再更新」", async () => {
      const { id, pid, live } = await startHang()
      expect(live.snap.run.alive).toBe(true)
      const upd = await s.post("/api/update", { action: "start" })
      expect(upd.status, "试运行进行中不许启动更新").toBe(429)
      const j = await upd.json() as Rec
      expect(j.ok).toBe(false)
      expect(j.error).toBe("试运行进行中,完成后再更新")
      // 更新没有真的开始(它会让本进程退出):相位仍是 idle
      const snap = await (await s.get("/api/update")).json() as Rec
      expect(snap.phase).toBe("idle")
      await s.post("/api/sandbox/stop", { runId: id })
      await pollRun(s, id)
      expect(pidAlive(pid)).toBe(false)
    }, 60000)
  })

  // ------------------------------------------------ 准备阶段
  describe("准备阶段没成功就不往下走", () => {
    let s: Studio
    beforeAll(async () => {
      s = await startStudio({ sandboxConfig: { mode: "cloned" } })
      if (PY.path) needPython()
    }, 60000)
    afterAll(async () => { if (s) { await settle(s); await s.stop() } })

    pyTest("14 停了但没确认停掉:stop 退 0、发 ok,但 sandbox.json 还在 → stageAborted=「没确认停掉」,没有起 plugin-add", async () => {
      touch(join(s.root, "sandbox.json"), JSON.stringify({ pid: 4242 }))
      touch(join(s.root, "stop-noconfirm"))
      try {
        const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0" })
        expect(r.status, JSON.stringify(r.json)).toBe(200)
        const e = await pollRun(s, r.json.run.id)
        expect(e.snap.run.stageAborted).toBe("没确认停掉")
        expect(e.snap.run.stages.map((x: Rec) => x.name), "链没往下走").toEqual(["stop"])
        expect(e.snap.run.stages[0].exitCode).toBe(0)
        expect(evsOf(e.lines).map((x) => x.ev && x.ev.step)).toEqual(["stop"])
        expect(existsSync(join(s.root, "sandbox.json")), "状态文件还留着").toBe(true)
        const v = verdictOf(e.snap.run, e.lines)
        expect(v.id).toBe("prep_failed")
        expect(v.title).toContain("准备动作没成功")
        expect(v.title).toContain("没能确认它已经退出")
      } finally {
        rmSync(join(s.root, "sandbox.json"), { force: true })
        rmSync(join(s.root, "stop-noconfirm"), { force: true })
      }
    }, 60000)

    pyTest("16 准备动作失败不往下走:plugin-add 退 2 → 没有 run 阶段;界面结论「准备动作没成功」", async () => {
      touch(join(s.root, "fail-plugin-add"))
      try {
        const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0" })
        expect(r.status, JSON.stringify(r.json)).toBe(200)
        const e = await pollRun(s, r.json.run.id)
        expect(e.snap.run.stages.map((x: Rec) => x.name)).toEqual(["plugin-add"])
        expect(e.snap.run.exitCode).toBe(2)
        const evs = evsOf(e.lines)
        expect(evs.map((x) => x.ev && x.ev.step)).toEqual(["plugin-add"])
        expect(evs[0].ev.status).toBe("fail")
        expect(evs[0].ev.exit_code).toBe(2)
        const v = verdictOf(e.snap.run, e.lines)
        expect(v.id).toBe("prep_failed")
        expect(v.label).toBe("准备动作没成功")
        expect(v.title).toContain("把插件复制进沙箱")
        expect(v.whoCanFix).toBe("你")
      } finally {
        rmSync(join(s.root, "fail-plugin-add"), { force: true })
      }
      // 撤掉标记就恢复正常
      const ok = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0", timeoutSec: 30 })
      expect(ok.status).toBe(200)
      const e = await pollRun(s, ok.json.run.id)
      expect(e.snap.run.exitCode).toBe(0)
      expect(e.snap.run.stages.map((x: Rec) => x.name)).toEqual(["plugin-add", "run"])
    }, 60000)
  })

  // ------------------------------------------------ 外部模式(决定第 3 条)
  describe("外部模式:不自动把工作区插件放进去", () => {
    let s: Studio
    const srcRepo = () => join(s.dir, "neko-src")
    beforeAll(async () => {
      s = await startStudio()
      // 用户自己的 N.E.K.O 源码目录(这里放在实例目录里的另一处,不在沙箱根里),里面已经有一个插件
      makePlugin(join(srcRepo(), "plugin", "plugins", "demo"))
      touch(join(s.root, "config.json"), JSON.stringify({ mode: "external", repo: srcRepo() }))
      if (PY.path) needPython()
    }, 60000)
    afterAll(async () => { if (s) { await settle(s); await s.stop() } })

    pyTest("外部模式一:targets 只列沙箱里已有的插件,工作区那一组不可选,并给手动放入的 plugin-add 整行命令", async () => {
      const tg = await targets(s)
      expect(tg.ok).toBe(true)
      expect(tg.external).toBe(true)
      expect(tg.items.map((x: Rec) => x.ref)).toEqual(["sb:demo"])
      expect(tg.items.every((x: Rec) => x.source === "sandbox")).toBe(true)
      expect(tg.items[0].dir).toBe(join(srcRepo(), "plugin", "plugins", "demo"))
      expect(tg.errors).toEqual([])
      // 放进去、撤掉:两条都是后端拼好的整行命令,只给文字
      expect(tg.items[0].addCmd).toContain("plugin-add --root")
      expect(tg.items[0].addCmd).toContain(`--src "${join(srcRepo(), "plugin", "plugins", "demo")}"`)
      expect(tg.items[0].removeCmd).toContain('plugin-rm --root')
      expect(tg.items[0].removeCmd).toContain('--id "demo"')
      // 单独跑一次干装载(forge 的第 0 步):dry_load.py 与 sandbox.py 同目录,带插件目录和 --root;解释器后面跟 -B ——
      // 不带 -B 时 dry_load.py 会 import 同目录的 sandbox 模块(dry_load.py:429-432),Python 往 forge 的脚本目录里写
      // __pycache__,那是 forge 核对第 3 道要抓的「多出来的文件」。整行是:<解释器> -B <dry_load.py> <插件目录> --root <沙箱根>
      const addCmd: string = tg.items[0].addCmd
      const rootArg = addCmd.slice(addCmd.indexOf("--root ") + "--root ".length, addCmd.indexOf(" --src "))
      const pyEnd = addCmd.indexOf(' "')
      const pyArg = addCmd.slice(0, pyEnd) // 第一段:带引号的解释器
      const scriptPath = addCmd.slice(pyEnd + 2, addCmd.indexOf('" plugin-add')) // 第二段:带引号的 sandbox.py
      const dry: string = tg.items[0].dryLoadCmd
      expect(dry).toBe(pyArg + ' -B "' + join(dirname(scriptPath), "dry_load.py") + '" "' +
        join(srcRepo(), "plugin", "plugins", "demo") + '" --root ' + rootArg)
      expect(tg.items[0].addCmd).not.toContain(" -B ") // 别的整行命令跑的是 sandbox.py 本身,不带
      const st = await status(s)
      expect(st.external).toBe(true)
      expect(st.repoMode).toBe("external")
      expect(st.repoDir).toBe(srcRepo())
      expect(st.commands.pluginAdd).toContain("plugin-add --root")
      expect(st.commands.pluginAdd).toContain("--src \"<工作区里的插件目录>\"")
      expect(st.commands.doctor).toContain("doctor --root")
      // 页面上把话说清:第一组不可选、为什么不自动放
      const html = await (await s.get("/")).text()
      expect(html).toContain("这个沙箱直接用你的 N.E.K.O 源码目录")
      expect(html).toContain("工坊不会自动把工作区里的插件复制进去")
      expect(html).toContain("外部模式:不可选")
    }, 30000)

    pyTest("外部模式二:带 ws: 的 POST run 回 400 并说明原因,不起 stop 和 plugin-add;沙箱里已有的插件照常只跑 run", async () => {
      const before = stageStarts(s)
      const beforeRun = (await status(s)).running
      const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0" })
      expect(r.status).toBe(400)
      expect(r.json.ok).toBe(false)
      expect(r.json.error).toContain("外部模式")
      expect(r.json.error).toContain("不会自动把工作区里的插件复制进去")
      expect(r.json.error).toContain("手动放入")
      expect((await status(s)).running, "没建新的试运行记录").toEqual(beforeRun)
      expect(stageStarts(s), "没起任何进程(既没有 stop 也没有 plugin-add)").toBe(before)
      // 只认沙箱里已有的插件
      const ok = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit0", timeoutSec: 30 })
      expect(ok.status, JSON.stringify(ok.json)).toBe(200)
      const e = await pollRun(s, ok.json.run.id)
      expect(e.snap.run.exitCode).toBe(0)
      expect(e.snap.run.stages.map((x: Rec) => x.name)).toEqual(["run"])
      expect(stageStarts(s)).toBe(before + 1)
      expect(existsSync(join(s.root, "repo", "plugin", "plugins", "demo")), "工作区插件没有被复制进沙箱根").toBe(false)
    }, 60000)
  })

  // ------------------------------------------------ 脚本没起来(不需要解释器)
  describe("脚本没起来", () => {
    let s: Studio
    beforeAll(async () => { s = await startStudio({ python: false, emptyPath: true, sandboxConfig: { mode: "cloned" }, seedSandboxPlugin: true }) }, 60000)
    afterAll(async () => { if (s) { await settle(s); await s.stop() } })

    test("15 解释器找不到:pythonPath 指向不存在的文件、sandboxPython 留空 → spawnError=ENOENT、零行;文案是「找不到 Python 解释器」", async () => {
      const st = await status(s)
      expect(st.python, "三个都不在,退回 PATH 上的 python").toBe("python")
      expect(st.forge.ok, "forge 本身是好的:" + st.forge.error).toBe(true)
      const r = await startRun(s, { pluginRef: "sb:demo", entry: "case.exit0" })
      expect(r.status, JSON.stringify(r.json)).toBe(200)
      const e = await pollRun(s, r.json.run.id)
      expect(e.snap.run.spawnError).toBe("ENOENT")
      expect(e.snap.run.alive).toBe(false)
      expect(e.snap.run.total).toBe(0)
      expect(e.lines).toEqual([])
      expect(e.snap.run.stages.map((x: Rec) => x.name)).toEqual(["run"])
      expect(e.snap.run.pid).toBeNull()
      const v = verdictOf(e.snap.run, e.lines)
      expect(v.id).toBe("spawn_failed")
      expect(v.title).toContain("找不到 Python 解释器")
      expect(v.title).not.toContain("事件流没走完")
    }, 30000)
  })

  // ------------------------------------------------ 页面自己的逻辑:主页里那一段脚本放进替身 DOM 里跑,后端是真的
  describe("页面:主页里那段脚本在替身 DOM 里跑(评审之后补的)", () => {
    let s: Studio
    let html: string
    beforeAll(async () => {
      s = await startStudio({ sandboxConfig: { mode: "cloned" }, seedSandboxPlugin: true })
      // 插件的 auto_start 分三种,剧本要配得和真机上一样(dry_load.py:185-187 只把「没写」当问题,显式 false 不算):
      // LONG_PLUGIN 没写 —— 配「干装载失败」的剧本(没写的在第 4 步就退 10,真跑记录 02-demo_broken;用例 24);
      // demo3 显式写 false —— 配「登记了但没在跑」的剧本(干装载会过,宿主不自动启动它,真调时回 NOT_READY;用例 18 / 18b)。
      // demo(auto_start = true)是各用例通用的;「没列出」那一种也配它(用例 18 / 18b)
      makePlugin(join(s.ws, "demo3"), "demo3", "demo3.echo", false)
      makePlugin(join(s.ws, LONG_PLUGIN), LONG_PLUGIN, `${LONG_PLUGIN}.echo`, "omit")
      // 沙箱里放一个目录名和 plugin.toml 的 id 不一样的插件
      makePlugin(join(s.root, "repo", "plugin", "plugins", "demo_dir"), "demo_id", "demo_id.echo")
      if (PY.path) needPython()
      html = await (await s.get("/")).text()
    }, 60000)
    afterAll(async () => { if (s) { await settle(s); await s.stop() } })

    const text = (el: FakeEl) => el.textContent
    const button = (root: FakeEl, re: RegExp) => root.all().find((e) => e.tagName === "button" && re.test(e.textContent))
    const open = async () => { const w = pageWorld(html, s); await w.inst.sbOpen(); await tick(w, 2); return w }

    pyTest("17 export 超过 8 条:事件里的摘要只带 8 行,面板说的条数是 count(12),并写明只带了前 8 条的标签", async () => {
      const w = await open()
      await w.inst.sbStart({ pluginRef: "ws:demo", entry: "case.export12", argsText: "", timeoutSec: 60 })
      await drain(w)
      expect(text(w.els.sbCard)).toContain("跑通了")
      const view = button(w.els.sbCard, /查看返回结果/)
      expect(view, "跑通且带 export 时应给「查看返回结果」").toBeTruthy()
      view!.onclick!()
      const t = text(w.els.sbCard)
      expect(t).toContain("export 里有 12 条")
      expect(t).toContain("只带了前 8 条的标签")
      expect(t).not.toMatch(/export 里有 8 条/)
    }, 60000)

    pyTest("18 服务起来了但插件没在跑:宿主里没列出 → 退 10、总结事件没有 data;登记了但没在跑(宿主 0.9.1)→ 第 6 步照样过,真调后宿主回 NOT_READY、退 13;auto_start 那一句按 plugin.toml 说话", async () => {
      // 宿主 0.9.1 的 /plugin/status 给的是状态对象:forge「状态不对就停在第 6 步」那一支只在插件没列出时走得到
      // (sandbox.py:1895)。登记了但没在跑的插件第 6 步照样 ok,第 7 步真调,宿主回 NOT_READY,forge 归 sandbox 退 13。
      // 剧本配的插件要是真机上会走到那一步的:没写 auto_start 的在第 4 步就退 10、到不了第 6 步(dry_load.py:185-187);
      // 「登记了但没在跑」配显式写 false 的 demo3;「没列出」(登记都没成)配 auto_start = true 的 demo,这时 auto_start
      // 不是原因,结果卡不提它
      const cases = [
        ["demo", "case.exit10notrunning", 10, "插件代码有问题", false],   // 没列出:停在总结事件,不带 data
        ["demo3", "case.exit13notrunning", 13, "沙箱或环境没配好", true], // 登记了但没在跑:真调,NOT_READY
      ] as const
      for (const [plugin, entry, code, category, reminder] of cases) {
        const w = await open()
        await w.inst.sbStart({ pluginRef: "ws:" + plugin, entry, argsText: "", timeoutSec: 60 })
        await drain(w)
        expect((w.inst.run as Rec).exitCode, entry).toBe(code)
        const card = text(w.els.sbCard)
        expect(card, entry).toContain(`没跑通:${category}(退出码 ${code})`)
        const cells = w.els.sbProgress.all().filter((e) => /^sb-step sb-st-/.test(e.className))
        expect(cells, entry).toHaveLength(7)
        expect(cells.slice(0, 6).every((c) => c.className.includes("sb-st-passed")), entry + ":前六步应已通过").toBe(true)
        expect(cells[6].className, entry).toContain("sb-st-failed")
        // auto_start 那一行读自 plugin.toml,不是事件:显式 false 时提,是 true 时不提
        if (reminder) expect(card, entry).toContain("plugin.toml 里 auto_start 是 false:宿主不会自动启动这个插件,入口调不通可能和这有关。")
        else expect(card, entry).not.toContain("auto_start")
        // 「下一步:看下面的失败说明」下面真的有失败说明(来自 forge / 宿主),没被 forge 截过,所以叫「看全文」
        expect(card, entry).toMatch(/说明\(事件原文\):[^\n]*(在宿主里的状态是 未列出|is registered but not running)/)
        expect(button(w.els.sbCard, /^看全文$/), entry).toBeTruthy()
      }
    }, 90000)

    pyTest("18b 没列出与登记了但没在跑:两张卡各说各的(第 6 步的说明、原因标签、运行状态、下一步)", async () => {
      const run = async (plugin: string, entry: string) => {
        const w = await open()
        await w.inst.sbStart({ pluginRef: "ws:" + plugin, entry, argsText: "", timeoutSec: 60 })
        await drain(w)
        w.els.sbProgress.all().filter((e) => e.className === "sb-step-h")[5].onclick!() // 点开第 6 步
        return { card: text(w.els.sbCard), progress: text(w.els.sbProgress), v: judgeSandboxRun(w.inst.state, w.inst.run) }
      }
      const unlisted = await run("demo", "case.exit10notrunning")
      expect(unlisted.progress).toContain("port=43117 新起 · 插件状态=未列出")
      expect(unlisted.card).toContain("在宿主里的状态是 未列出，入口调不通")
      expect(unlisted.card).toContain("（事件里没有这一项）") // 总结事件没有 data:原因标签、运行状态都是「没有这一项」
      expect(unlisted.v.autoStartMatters).toBe(true) // 退 10:提不提由页面按 plugin.toml 定(demo 是 true,所以不提)
      expect(unlisted.v.pluginNotRunning).toBe(false) // 没列出是 forge 停在第 6 步之后报的,不走退 13 那一种
      expect(unlisted.card).toContain("谁能修:插件作者。下一步:看下面的失败说明和日志末尾,改入口代码。")

      const idle = await run("demo3", "case.exit13notrunning")
      // 第 6 步的说明照宿主 0.9.1 的真实形状:状态是个对象
      expect(idle.progress).toContain("说明(原文):port=43117 新起 · 插件状态={'status': 'stopped'}")
      expect(idle.card).toContain("NOT_READY(插件没就绪)")
      expect(idle.card).toContain("Plugin 'demo3' is registered but not running")
      expect(idle.card).toContain("宿主里的运行状态(data.status)failed")
      expect(idle.v.reason).toEqual({ raw: "NOT_READY", zh: "插件没就绪", known: true })
      expect(idle.v.final.data.status).toBe("failed")
      expect(idle.v.autoStartMatters).toBe(true)
      expect(idle.v.pluginNotRunning).toBe(true)
      expect(idle.v.whoCanFix).toBe("你或插件作者")
      // 插件登记了但没在跑:不是沙箱环境的事。「谁能修 / 下一步」不推给管沙箱的人,也不让人去做环境检查;
      // 用的是事件里已有的标签和宿主自己的 hint(plugin/runs/trigger_service.py:257)
      expect(idle.card).toContain("插件在宿主里没在跑。谁能修:你或插件作者。下一步:看 plugin.toml 里的 auto_start(不是 true,宿主就不会自动启动这个插件),或让宿主启动这个插件后再试;宿主对「登记了但没在跑」给的提示是 POST /plugin/demo3/start。")
      expect(idle.card).not.toContain("管沙箱和环境的人")
      expect(idle.card).not.toContain("先做一次环境检查")
      // 真机上这一种是显式写 false 的插件(dry_load.py 不把显式的 false 当问题,干装载会过):那一句说的是 false
      expect(idle.card).toContain("plugin.toml 里 auto_start 是 false:宿主不会自动启动这个插件,入口调不通可能和这有关。")
      expect(idle.card).not.toContain("auto_start 是 没写")
    }, 90000)

    pyTest("19 带 --yes 重跑时进度条上方的标记:扫描跑成了就列出会做的事;扫描没跑成就写没有扫描结果,不替 forge 下结论", async () => {
      const rerun = async (entry: string, boxes: number) => {
        const w = await open()
        await w.inst.sbStart({ pluginRef: "ws:demo", entry, argsText: "", timeoutSec: 60 })
        await drain(w)
        expect(text(w.els.sbCard), entry).toContain("试运行保护")
        const cbs = w.els.sbCard.all().filter((e) => e.tagName === "label").map((l) => l.childNodes[0])
        expect(cbs, entry).toHaveLength(boxes)
        for (const cb of cbs) { cb.checked = true; cb.onchange!() }
        const go = button(w.els.sbCard, /确认并重跑/)!
        expect(go.disabled, entry).toBe(false)
        go.onclick!()
        await drain(w)
        expect((w.inst.run as Rec).yesUsed, entry).toBe(true)
        const y = w.els.sbProgress.all().find((e) => e.className === "sb-yes")
        return text(y!)
      }
      expect(await rerun("case.exit20", 2)).toBe("⚠本次已带 --yes(你刚确认过):写盘、联网")
      expect(await rerun("case.exit20noscan", 1)).toBe("⚠本次已带 --yes(你刚确认过):这一轮的能力扫描没跑成,--yes 跳过了确认:这次没有扫描结果。")
    }, 120000)

    pyTest("20 stdout 里夹着空行:后端给空行也编号,面板「在原始事件流里查看」打开的是同一行号的那一行", async () => {
      const w = await open()
      await w.inst.sbStart({ pluginRef: "ws:demo", entry: "case.blankline", argsText: "", timeoutSec: 60 })
      await drain(w)
      expect(text(w.els.sbCard)).toContain("跑通了")
      const { lines } = await pollRun(s, (w.inst.run as Rec).id)
      const blanks = lines.filter((l) => l.text === "")
      expect(blanks.length, "这个剧本的 stdout 里应有空行").toBeGreaterThan(0)
      const finalLine = lines.find((l) => { try { return JSON.parse(l.text).step === "run" } catch { return false } })!
      // 原始流里只画非空行:折叠块比行数少,块在列表里的位置和行号对不上
      expect(w.els.sbRawBody.childNodes.length).toBe(lines.length - blanks.length)
      expect(lines.length - blanks.length).toBeLessThan(finalLine.n + 1)
      w.els.sbProgress.all().filter((e) => e.className === "sb-step-h")[6].onclick!()
      button(w.els.sbProgress, /在原始事件流里查看/)!.onclick!()
      const opened = w.els.sbRawBody.childNodes.filter((d) => d.open)
      expect(opened).toHaveLength(1)
      expect(text(opened[0].childNodes[0])).toMatch(new RegExp(`^#${finalLine.n} `))
      expect(text(opened[0].childNodes[0])).toContain("run · ok")
    }, 60000)

    pyTest("21 按 PID 停止之后:运行按钮旁那句话收尾成「已停止」,结果卡写成已停止", async () => {
      const w = await open()
      await w.inst.sbStart({ pluginRef: "ws:demo", entry: "case.hang", argsText: "", timeoutSec: 60 })
      await tick(w, 3)
      expect(text(w.els.sbCard)).toContain("正在试运行")
      button(w.els.sbCard, /按 PID 停止/)!.onclick!()
      await drain(w)
      expect(text(w.els.sbMsg)).toBe("⏹ 已停止:这次试运行中断,没有结果。")
      expect(text(w.els.sbMsg) + text(w.els.sbRun)).not.toContain("正在停止")
      expect(text(w.els.sbCard)).toContain("已停止")
    }, 60000)

    pyTest("21b 停止落在总结事件之后(case.exit0hang):结果卡仍是那一次的结果,运行按钮旁那句收尾的话不再说「没有结果」", async () => {
      const w = await open()
      await w.inst.sbStart({ pluginRef: "ws:demo", entry: "case.exit0hang", argsText: "", timeoutSec: 60 })
      try {
        // 总结事件到了(假脚本发完它睡 60 秒)、进程还活着:这时按停止
        for (let i = 0; i < 60 && !((w.inst.state as Rec).final && (w.inst.run as Rec).alive); i++) await tick(w)
        expect((w.inst.state as Rec).final, "总结事件应已到").toBeTruthy()
        expect((w.inst.run as Rec).alive).toBe(true)
        expect(text(w.els.sbCard)).toContain("正在试运行")
        button(w.els.sbCard, /按 PID 停止/)!.onclick!()
        await drain(w)
        const run = w.inst.run as Rec
        // 后端照实记:进程是被停止请求结束的,退出码不是 0;页面按事件下结论,结论是跑通了,另附退出码对不上的提示
        expect(run.stopped).toBe(true)
        expect(run.exitCode).not.toBe(0)
        expect(text(w.els.sbCard)).toContain("跑通了")
        expect(text(w.els.sbCard)).toMatch(/注意:进程退出码是 \d+,事件里写的是 0,对不上。/)
        expect(text(w.els.sbMsg)).toBe("⏹ 已停止:按停止之前脚本已经发出了总结事件,结论看结果卡(进程是被结束的,所以进程退出码和事件里的对不上)。")
        expect(text(w.els.sbMsg)).not.toContain("没有结果")
        expect(text(w.els.sbMsg) + text(w.els.sbRun)).not.toContain("正在停止")
        expect(text(w.els.sbMsg)).not.toContain("正在取最后的事件")
      } finally {
        await settle(s) // 中途断言失败时那个睡着的进程也得收掉,不然后面的用例全被 429 挡住
      }
    }, 90000)

    pyTest("21c 确认之后重跑、扫描之前被停掉(case.exit20hang 带 --yes):标记写「没有走到扫描这一步」并照写上一轮确认时列出的事;收尾的话是「没有结果」", async () => {
      const w = await open()
      await w.inst.sbStart({ pluginRef: "ws:demo", entry: "case.exit20hang", argsText: "", timeoutSec: 60 })
      await drain(w)
      expect(text(w.els.sbCard)).toContain("试运行保护")
      const cbs = w.els.sbCard.all().filter((e) => e.tagName === "label").map((l) => l.childNodes[0])
      expect(cbs).toHaveLength(2)
      for (const cb of cbs) { cb.checked = true; cb.onchange!() }
      const go = button(w.els.sbCard, /确认并重跑/)!
      expect(go.disabled).toBe(false)
      go.onclick!()
      // 重跑带 --yes:假脚本打完 dry_load 那一行就睡 60 秒,扫描没走到。等进行中的标记画出来再停
      // (标记是第一次轮询之后才画的:那之前 sbRun 已经换成新的一次,但进度条还没重画)
      const marker = () => { const el = w.els.sbProgress.all().find((e) => e.className === "sb-yes"); return el ? el.textContent : "" }
      try {
        for (let i = 0; i < 60 && !((w.inst.run as Rec).yesUsed && marker().includes("扫描结果还没到")); i++) await tick(w)
        expect((w.inst.run as Rec).yesUsed).toBe(true)
        expect((w.inst.run as Rec).alive).toBe(true)
        expect(marker()).toBe("⚠本次已带 --yes(你刚确认过):这一轮的扫描结果还没到。上一轮确认时列出的是:写盘、联网。")
        button(w.els.sbCard, /按 PID 停止/)!.onclick!()
        await drain(w)
        expect((w.inst.run as Rec).stopped).toBe(true)
        expect(text(w.els.sbMsg)).toBe("⏹ 已停止:这次试运行中断,没有结果。")
        expect(text(w.els.sbCard)).toContain("已停止")
        expect(marker()).toBe("⚠本次已带 --yes(你刚确认过):这次没有走到扫描这一步,没有新的扫描结果。上一轮确认时列出的是:写盘、联网。")
      } finally {
        await settle(s) // 中途断言失败时那个睡着的进程也得收掉,不然后面的用例全被 429 挡住
      }
    }, 120000)

    pyTest("22 刷新页面接上一次已经跑完的试运行:第一次轮询回来之前不画结果卡,回来直接是正确结论,不闪「事件流没走完」", async () => {
      const r = await startRun(s, { pluginRef: "ws:demo", entry: "case.exit0", timeoutSec: 60 })
      expect(r.status, JSON.stringify(r.json)).toBe(200)
      await pollRun(s, r.json.run.id)
      const w = pageWorld(html, s)
      await w.inst.sbOpen()
      // 轮询还没发出(替身里的定时器要等 tick 才跑):这时结果卡必须是空的 —— 拿「零行 + 已结束」去画,
      // 画出来的就是「事件流没走完就断了」
      expect(w.els.sbCard.childNodes.length, "第一帧不该画:" + text(w.els.sbCard).slice(0, 60)).toBe(0)
      expect(w.els.sbCard.style.display).toBe("none")
      await tick(w, 2)
      expect(text(w.els.sbCard)).toContain("跑通了")
      expect(text(w.els.sbCard)).not.toContain("事件流没走完")
    }, 60000)

    test("23 status 与 targets 多报的几项:取 forge 要用的程序在不在、当前底座下拦截生不生效、沙箱插件的 tomlId;面板照实写;手填入口 id 与后端同一套规则", async () => {
      const st = await status(s)
      expect(st.pullTools).toEqual({ gitOnPath: expect.any(Boolean), tarOnPath: expect.any(Boolean) })
      // 这个实例是 CLI 底座:Agent 自己跑试运行脚本的拦截不生效,后端照实报
      expect(st.agentGate).toEqual({ base: "cli", enforced: false })
      const tg = await targets(s)
      expect(tg.items.find((x: Rec) => x.ref === "sb:demo")).toMatchObject({ id: "demo", tomlId: "demo" })
      expect(tg.items.find((x: Rec) => x.ref === "sb:demo_dir")).toMatchObject({ id: "demo_dir", tomlId: "demo_id" })
      const w = await open()
      const foot = text(w.els.sbFoot)
      expect(foot).toContain("当前底座是 CLI 底座")
      expect(foot).toContain("这条拦截在这个底座下不生效")
      expect(foot).toContain("(模式读自沙箱配置)")
      // 目录名和 plugin.toml 的 id 不一样的沙箱插件:信息行分开写两样,并提醒
      w.els.sbPlugin.value = "sb:demo_dir"
      w.inst.sbOnPlugin()
      const info = text(w.els.sbPluginInfo)
      expect(info).toContain("目录 demo_dir · id demo_id · 名称:示例插件 · 版本:1.0.0(读自 plugin.toml)")
      expect(info).toContain("目录名和 plugin.toml 里的 id 不一样")
      // 手填入口 id:页面用的规则与后端逐字相同,不合规则的在页面上就提交不了、并写明原因
      w.els.sbPlugin.value = "ws:demo"
      w.inst.sbOnPlugin()
      w.els.sbArgs.value = ""
      w.els.sbTimeout.value = "60"
      w.els.sbEntry.value = ""
      for (const bad of ["demo:echo", "-demo", "a b", "demo/x", "x".repeat(129)]) {
        w.els.sbEntryManual.value = bad
        expect(w.inst.sbValidate(), JSON.stringify(bad)).toBeNull()
        expect(w.els.sbEntryErr.style.display, JSON.stringify(bad)).not.toBe("none")
        expect(text(w.els.sbEntryErr)).toContain("入口 id 不合法")
      }
      for (const ok of ["demo.echo", "demo_echo-1", "入口一"]) {
        w.els.sbEntryManual.value = ok
        const form = w.inst.sbValidate() as Rec | null
        expect(form && form.entry, JSON.stringify(ok)).toBe(ok)
        expect(w.els.sbEntryErr.style.display).toBe("none")
      }
    }, 30000)

    /** 点一个复制按钮,等它复制完:返回这次复制进去的文字 */
    const clickCopy = async (w: PageWorld, root: FakeEl, re: RegExp) => {
      const before = w.copied.length
      const b = button(root, re)
      expect(b, `应有按钮 ${re}`).toBeTruthy()
      b!.onclick!()
      for (let i = 0; i < 50 && w.copied.length === before; i++) await sleep(10)
      expect(w.copied.length, `点了「${b!.textContent}」应复制一次`).toBe(before + 1)
      return w.copied[w.copied.length - 1]
    }

    pyTest("24 干装载没过、说明被 forge 截在 400 字(case.exit10dry):卡片截 200 字并写明 forge 截过,按钮叫「看事件里的原文」,下一步与 auto_start 两句不再指向没发生过的事,给单独跑干装载的命令(带 -B)", async () => {
      // 用目录名很长的插件(LONG_PLUGIN):假脚本的干装载输出是真跑记录 02 那 6 行的原文,forge 截不截看插件目录够不够长
      const w = await open()
      await w.inst.sbStart({ pluginRef: "ws:" + LONG_PLUGIN, entry: "case.exit10dry", argsText: "", timeoutSec: 60 })
      await drain(w)
      expect((w.inst.run as Rec).exitCode).toBe(10)
      const v = judgeSandboxRun(w.inst.state, w.inst.run)
      // 假脚本照 forge 的算法算出来的说明(sandbox.py:1839):正好 407 个字、以「…」结尾,同真跑记录 02-demo_broken;
      // 「结论」行和第二个问题的后半截在窗口之外
      expect([...v.detail].length).toBe(6 + 400 + 1)
      expect(v.detail.endsWith("…")).toBe(true)
      expect(v.detailCut).toBe(400)
      expect(v.detail).toContain("[问题] 没写 [plugin_runtime] auto_start")
      expect(v.detail).not.toContain("结论：")
      const card = text(w.els.sbCard)
      expect(card).toContain("没跑通:插件代码有问题(退出码 10)")
      // 卡片里 200 字加「…」,不是全文
      const clipped = [...v.detail].slice(0, 200).join("") + "…"
      expect(clipped.length).toBe(201)
      expect(card).toContain(clipped)
      expect(card).toContain("forge 把这段说明截在 400 字,后面没有了。完整的干装载报告要用这条命令自己跑一次。")
      // 停在第 4 步:宿主没起、入口没被调用、没有日志,那两句就不该往日志末尾和「入口调不通」上引
      expect(card).toContain("谁能修:插件作者。下一步:看干装载的报告,改 plugin.toml 或入口代码。")
      expect(card).not.toContain("日志末尾")
      // 「干装载把 auto_start 列为问题之一」这半句,只在说明里看得见那一条问题时才有(判定模块的 dryLoadFlagsAutoStart:
      // 临时目录特别长的机器上这一条会被截在窗口之外,那时只有后半句)
      expect(v.dryLoadFlagsAutoStart).toBe(v.detail.includes("[问题] 没写 [plugin_runtime] auto_start"))
      expect(card).toContain("plugin.toml 里 auto_start 是 没写:" + (v.dryLoadFlagsAutoStart ? "干装载把 auto_start 列为问题之一 —— " : "") + "forge 的干装载只要 plugin.toml 没写 auto_start 就过不了。")
      expect(card).not.toContain("入口调不通可能和这有关")
      // 原始事件流里那一行也是截过的:按钮不叫「看全文」,点开是总结事件那一行
      expect(button(w.els.sbCard, /看全文/), "forge 截过的说明不该有「看全文」").toBeUndefined()
      button(w.els.sbCard, /看事件里的原文/)!.onclick!()
      const opened = w.els.sbRawBody.childNodes.filter((d) => d.open)
      expect(opened).toHaveLength(1)
      expect(w.els.sbRaw.open).toBe(true)
      expect(text(opened[0].childNodes[0])).toMatch(new RegExp(`^#${v.finalLine} `))
      expect(text(opened[0].childNodes[0])).toContain("run · fail")
      // 进度条下写着只做了静态检查:第 4 步没过、没有 data.mode,是从说明文字里认出来的
      expect(text(w.els.sbProgress)).toContain("⚠ 只做了静态检查:第 4 步没有真的把插件装起来,报告的问题是静态查出来的。")
      // 给一条单独跑干装载的整行命令(forge 的第 0 步),只复制、不执行:<解释器> -B <和 sandbox.py 同目录的 dry_load.py>
      // <工作区里的插件目录> --root <沙箱根>。-B 必须在:不带的话 dry_load.py 会 import 同目录的 sandbox 模块
      // (dry_load.py:429-432),Python 往 forge 的脚本目录里写 __pycache__,那是 forge 核对第 3 道要抓的多出来的文件
      // (用户在自己的控制台里跑,没有面板给子进程的 PYTHONDONTWRITEBYTECODE)。卡片上也说明了这一点
      expect(text(w.els.sbCard)).toContain("-B 是让 Python 不往 forge 的脚本目录里写缓存文件")
      const cmd = await clickCopy(w, w.els.sbCard, /复制干装载的整行命令/)
      const dryScript = join(dirname(join(s.corpus, FORGE_SCRIPT)), "dry_load.py") // 与 sandbox.py 同目录
      expect(cmd).toContain(' -B "' + dryScript + '" "' + join(s.ws, LONG_PLUGIN) + '" --root "')
      expect(cmd.indexOf('" -B "'), "-B 紧跟在解释器后面").toBe(cmd.indexOf('" ')) // 「引号加空格」第一次出现就是第一段的结尾
      expect(cmd.endsWith('"'), "结尾是带引号的沙箱根").toBe(true)
      expect(text(w.els.sbMsg)).toContain("已复制")
      // 失败摘要带着「forge 截在 400 字」这一句:贴到 issue 里的人要知道后面没有了
      const summary = await clickCopy(w, w.els.sbCard, /复制失败摘要/)
      expect(summary).toContain("说明(原文):" + v.detail)
      expect(summary).toContain("注意:forge 把这段说明截在 400 字,后面没有了(完整的干装载报告要单独跑一次 dry_load.py 才看得到)。")
    }, 60000)

    pyTest("25 复现信息读得到的样子(case.realsample):提交号、SDK 显示的是值,不是「事件里是 null」", async () => {
      const w = await open()
      await w.inst.sbStart({ pluginRef: "ws:demo", entry: "case.realsample", argsText: "", timeoutSec: 60 })
      await drain(w)
      const card = text(w.els.sbCard)
      expect(card).toContain("跑通了:入口调用成功,退出码 0")
      expect(card).toContain("宿主版本(repro.host.version)0.9.1")
      expect(card).toContain("SDK(repro.host.sdk)0.1.0")
      expect(card).toContain("宿主提交(repro.host.commit)d6d9f83")
      expect(card).toContain("插件版本(repro.plugin.version)1.0.0")
      expect(card).toContain("插件提交(repro.plugin.commit)d6d9f83")
      expect(card).not.toContain("（事件里是 null）")
      expect(judgeSandboxRun(w.inst.state, w.inst.run).final.repro.plugin.same_checkout).toBe(true)
    }, 60000)

    pyTest("26 真样本夹具直接喂给页面(S50,反斜杠加中文的路径):隐私提示、事件清单、第 6 步的说明原样显示", async () => {
      // 假沙箱的根在临时目录里、只能是纯 ASCII,带中文的路径没法从假脚本一路传过来;所以先把页面驱动到跑完,
      // 再把它手里的状态换成夹具那 8 行(plugin-add + run 阶段)重画:渲染只看这份状态和后端记下的进程状态
      const w = await open()
      await w.inst.sbStart({ pluginRef: "ws:demo", entry: "case.exit0", argsText: "", timeoutSec: 60 })
      await drain(w)
      const st = createSandboxState()
      const stages = ["plugin-add", "run"]
      readFileSync(join(ROOT, "test", "fixtures", "sandbox-streams", "s50-real-pass.ndjson"), "utf8").split("\n")
        .filter((l) => l.trim()).forEach((l, i) => applySandboxLine(st, l, stages[Math.min(i, 1)], i))
      Object.assign(w.inst.state, st)
      w.inst.sbRender()
      const SB = "D:\\猫娘工坊\\示例工作区\\neko-plugin-workshop\\runtime\\试运行实例-20261205\\sandbox" // 样例世界,同 S10b
      const card = text(w.els.sbCard)
      expect(card).toContain("跑通了:入口调用成功,退出码 0")
      expect(card).toContain("宿主日志在 " + SB + "\\logs\\server-20261205-234857.log")
      expect(card).toContain("日志路径(log_path)" + SB + "\\logs\\server-20261205-234857.log")
      expect(card).toContain("结果目录(data.artifact_dir)" + SB + "\\runs\\00000000-0000-4000-8000-000000000001")
      w.els.sbProgress.all().filter((e) => e.className === "sb-step-h")[5].onclick!()
      expect(text(w.els.sbProgress)).toContain("说明(原文):port=43117 新起 · 插件状态={'status': 'running'}")
    }, 60000)
  })
})

afterAll(() => {
  for (const d of tmpDirs) {
    for (let i = 0; i < 5; i++) {
      try { rmSync(d, { recursive: true, force: true }); break } catch { /* Windows 上文件还占着:稍后再删 */ }
      Bun.sleepSync(300)
    }
  }
})
