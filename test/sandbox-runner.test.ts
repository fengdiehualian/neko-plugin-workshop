import { afterAll, describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  ARGS_MAX_BYTES, checkSandboxForge, createSandboxState, digestPluginDir, digestPluginDirAsync, findOnPath, killSandboxTreeSync,
  locateSandboxScript, normalizeSandboxArgs, probeSandboxEnv, publicSandboxRun, readForgePin, readPluginToml,
  readSandboxConfig, resolveSandboxPaths, sandboxChildEnv, sandboxCommandLines, sandboxRunSnapshot,
  startSandboxRun, startSandboxRunAsync, stopSandboxRun,
} from "../src/studio/sandbox-runner.mjs"

// 试运行沙箱 runner 的单测(方案 10.4):不需要 Python。
//
// 「解释器」传 process.execPath,「脚本」是 test/fixtures/sandbox-fake.mjs 的原文,拷在真脚本的位置
// (<语料根>/plugin-forge/src/skills/neko-plugin-sandbox/scripts/sandbox.py)—— bun 把不认识的扩展名也当 JS 跑。
// 这样 runner 核对的就是它执行的同一个文件。测的是 runner 自己的逻辑 ——
// 起进程、读流、杀树的顺序,阶段链,超时,一次性 --yes 许可,forge 核对 —— 所以脚本只要能稳定造出
// 各种「进程与流」的形态就行,不模仿 forge 的业务。
//
// forge 核对走真逻辑,不给任何「跳过核对」的开关:每个用例在临时目录拼一个「装好了 forge 的工坊」,
// workbench/ 下四个脚本原样复制,假 forge 只有那一个 sandbox.py,
// forge-pin.json 用 corpus-lock.cjs 的 treeHash 现算出来写进去,pull_forge --check 就会退 0。
//
// 这几条的顺序是实测过的(Windows 10;探针在 bun 1.4.2 与 node 24 下各跑了一遍,本文件只用 bun test 跑),
// 哪一条被改回去,对应的用例就会红(逐条改回去试过:改 exit、改 toString、杀树前先 kill、退出杀树空操作,各有用例变红):
//   · 以 close 收尾,不以 exit(case.late)
//   · 流式解码,不用 chunk.toString()(case.split)
//   · 杀树先 taskkill /T /F,不先 child.kill()(case.tree 的孙进程是 detached 起的)
//   · 工坊退出时在 process.on("exit") 里同步杀树(「工坊退出时同步杀树」那一组)
//   · spawn 当场抛出(ENAMETOOLONG)与 error 事件(ENOENT)两种起不来都要接
// 非 Windows 上杀树是另一套写法(先沿 /proc 把后代收集齐,再一起发信号;见 runner 的「非 Windows:按进程树收」):
// case.tree 那两条在 ubuntu 上同样要绿 —— POSIX 上 detached 起的孙进程另起了一个会话,光给进程组发信号到不了它。
// 另有两组只在别的平台上有意义的断言(退出码 128 + 信号号、阶段进程退了之后的补刀),Windows 上走 taskkill 也一样要绿。
// 全部在临时目录里跑,不碰任何工坊实例。会挂着的剧本由用例收尾:先 stop,再按 pid 兜底。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const FAKE = join(ROOT, "test", "fixtures", "sandbox-fake.mjs")
const RUNNER = join(ROOT, "src", "studio", "sandbox-runner.mjs")
const requireCjs = createRequire(import.meta.url)

const FORGE_SRC = join("plugin-forge", "src")
const FORGE_SCRIPT = join(FORGE_SRC, "skills", "neko-plugin-sandbox", "scripts", "sandbox.py")
const FORGE_PIN = join("packs", "neko-plugin", "skill", "neko-plugin-dev", "references", "forge-pin.json")
const WORKBENCH_FILES = ["pull_forge.cjs", "pull_pinned.cjs", "corpus-lock.cjs", "fetch_corpus.cjs"]
/** 假的 sandbox.py 的原文:里面有事件版本串 neko-sandbox/run-event@1,forge 核对第 1 道认的就是它。 */
const fakeSource = () => readFileSync(FAKE, "utf8")
const RUN_STAGES = ["run"]
const FULL_STAGES = ["stop", "plugin-add", "run"]
const WIN = process.platform === "win32"

const tmpDirs: string[] = []
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Shop = {
  dir: string
  workshopRoot: string
  corpusRoot: string
  wsRoot: string
  root: string
  forgeScript: string
  config: Record<string, unknown>
  ctx: (extra?: Record<string, unknown>) => Record<string, unknown>
}

/** 在临时目录拼一个「装好了 forge 的工坊」。forge 是那份假 sandbox.py 的原文;传 null 表示还没取到 forge。 */
function makeShop(opts: { forge?: string | null } = {}): Shop {
  // tmpdir() 在 Windows 上常是 8.3 短名(ADMINI~1):换成真实路径,断言路径时两边才对得上。
  // 要用 .native:实测 bun 的 realpathSync 不展开短名
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
  tmpDirs.push(dir)
  const workshopRoot = join(dir, "workshop")
  const corpusRoot = join(dir, "corpus")
  const wsRoot = join(dir, "workspace")
  const root = join(dir, "sandbox")
  mkdirSync(join(workshopRoot, "workbench"), { recursive: true })
  for (const f of WORKBENCH_FILES) copyFileSync(join(ROOT, "workbench", f), join(workshopRoot, "workbench", f))
  mkdirSync(wsRoot, { recursive: true })
  const forgeScript = join(corpusRoot, FORGE_SCRIPT)
  if (opts.forge !== null) writeFakeForge(corpusRoot, opts.forge ?? fakeSource())
  const config: Record<string, unknown> = {
    workspace: wsRoot,
    pythonPath: process.execPath, // 「Python」就是当前运行时
    sandboxPython: "",
    sandboxRoot: root,
  }
  // 故意带着 PYTHONPATH:runner 要把它去掉
  const env = { ...process.env, NEKO_CORPUS_DIR: corpusRoot, PYTHONPATH: join(dir, "_site") }
  const ctx = (extra: Record<string, unknown> = {}) => ({ workshopRoot, config, env, ...extra })
  return { dir, workshopRoot, corpusRoot, wsRoot, root, forgeScript, config, ctx }
}

function writeFakeForge(corpusRoot: string, body: string) {
  mkdirSync(dirname(join(corpusRoot, FORGE_SCRIPT)), { recursive: true })
  writeFileSync(join(corpusRoot, FORGE_SCRIPT), body, "utf8")
}

/** 按磁盘上的假 forge 现算树哈希,写一份 forge-pin.json(slug 仍是 plugin-forge,字段按 pin 的形状填)。
 *  语料还不存在时算不出来,返回 null(「没取到 forge」的用例用不着 pin)。 */
function writePin(shop: Shop) {
  const locklib = requireCjs(join(shop.workshopRoot, "workbench", "corpus-lock.cjs"))
  const m = locklib.treeHash(join(shop.corpusRoot, FORGE_SRC))
  if (!m) return null
  const pin = {
    schema: 2, slug: "plugin-forge", kind: "forge", source: "example/plugin-forge", ref: "main",
    commit: "0123456789abcdef0123456789abcdef01234567", version: "9.9.9",
    computedHash: m.computedHash, files: m.files, transport: "git",
  }
  mkdirSync(dirname(join(shop.workshopRoot, FORGE_PIN)), { recursive: true })
  writeFileSync(join(shop.workshopRoot, FORGE_PIN), JSON.stringify(pin, null, 2) + "\n", "utf8")
  return pin
}

/** 工作区里放一个插件。dirName 是目录名,id 是 plugin.toml 里的 id,两者可以不一样。 */
function makePlugin(wsRoot: string, dirName = "demo", id = dirName) {
  const dir = join(wsRoot, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin.toml"), `[plugin]\nid = "${id}"\nname = "示例插件"\nversion = "1.0.0"\n`, "utf8")
  writeFileSync(join(dir, "__init__.py"),
    `from plugin.sdk import plugin_entry\n\n@plugin_entry(id="${id.slice(0, 40)}.echo", name="回声")\ndef echo(args):\n    return {"success": True}\n`, "utf8")
  return dir
}

/** 沙箱里放一个已有的插件:forge 的 prepare 写下的 config.json + plugin/plugins/<id>/plugin.toml。 */
function makeSandboxPlugin(shop: Shop, id = "demo", mode = "cloned") {
  const repo = join(shop.dir, "repo")
  touch(join(shop.root, "config.json"), JSON.stringify({ repo, mode }))
  const dir = join(repo, "plugin", "plugins", id)
  touch(join(dir, "plugin.toml"), `[plugin]\nid = "${id}"\nversion = "1.0.0"\n`)
  return dir
}

function touch(file: string, body = "") {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body, "utf8")
}

type Rec = Record<string, any>

function start(shop: Shop, state: Rec, input: Rec = {}, extra: Record<string, unknown> = {}) {
  return startSandboxRun(state, { pluginRef: "ws:demo", entry: "case.ok", stages: RUN_STAGES, ...input }, shop.ctx(extra)) as Rec
}

/** 让「解释器找不到」不依赖这台机器:pythonPath 指的文件不在时,runner 退回 PATH 上的 python(方案 6.1),
 *  所以把本进程的 PATH 和子进程环境里的 PATH 都清空,它到哪儿都找不到。start 是同步的,恢复时它已经起完进程了。 */
function noPython(shop: Shop, state: Rec, stages: string[]) {
  const empty = join(shop.dir, "empty-path")
  mkdirSync(empty, { recursive: true })
  const saved = process.env.PATH
  process.env.PATH = empty
  try {
    return start(shop, state, { stages }, {
      config: { ...shop.config, pythonPath: join(shop.dir, "no-such-dir", "python.exe") },
      env: { ...shop.ctx().env, PATH: empty, Path: empty },
    })
  } finally {
    process.env.PATH = saved
  }
}

/** 等到这次试运行结束,返回给页面的进程状态。 */
async function waitEnd(state: Rec, ms = 20_000): Promise<Rec> {
  const deadline = Date.now() + ms
  while (state.cur && state.cur.alive && Date.now() < deadline) await sleep(25)
  return publicSandboxRun(state, state.cur) as Rec
}

/** 接下来的 ms 毫秒里,试运行是不是一直算在进行中。 */
async function waitAlive(state: Rec, ms: number) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (!state.cur || !state.cur.alive) return false
    await sleep(10)
  }
  return !!state.cur && state.cur.alive
}

function textsOf(state: Rec, stage?: string) {
  return (state.cur.lines as Rec[])
    .filter((l) => !stage || l.stage === stage)
    .map((l) => l.text as string)
}

/** 某个阶段最后一条带命令行的事件里,假脚本记下的命令行。 */
function argvOf(state: Rec, stage: string) {
  const lines = textsOf(state, stage)
  for (let i = lines.length - 1; i >= 0; i--) {
    const data = JSON.parse(lines[i]).data
    if (data && Array.isArray(data.argv)) return data.argv as string[]
  }
  throw new Error(`阶段 ${stage} 的事件里没有命令行`)
}

/** 进程还在不在。Windows 上实测:被 taskkill /F 收掉之后,哪怕 ChildProcess 对象还攥在手里,kill(pid, 0) 就报 ESRCH。 */
function pidAlive(pid: unknown): boolean {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false
  try {
    process.kill(pid as number, 0)
    return true
  } catch {
    return false
  }
}

async function waitDead(pid: unknown, ms = 4000) {
  const deadline = Date.now() + ms
  while (pidAlive(pid) && Date.now() < deadline) await sleep(25)
  return !pidAlive(pid)
}

/** 用例自己的兜底:断言失败时也不留进程。只对用例记下的 pid 动手。 */
function sweep(...pids: unknown[]) {
  for (const p of pids) {
    if (!pidAlive(p)) continue
    if (WIN) spawnSync("taskkill", ["/PID", String(p), "/T", "/F"], { stdio: "ignore" })
    else { try { process.kill(p as number, "SIGKILL") } catch { /* 已经没了 */ } }
  }
}

/** 删掉一个链接本身,不碰它指向的东西。symlinkSync(…, "junction") 在 Windows 上建的是目录联接(reparse point),要用 rmdir;
 *  在 POSIX 上类型参数不起作用,建出来的就是符号链接 —— 对它 rmdir 报 ENOTDIR,得用 unlink。 */
const removeLink = (p: string) => (WIN ? rmdirSync : unlinkSync)(p)

/** 收掉一次还在跑的试运行:先走 runner 的停止,再同步杀树,最后按 pid 兜底。 */
async function settle(state: Rec, ...extraPids: unknown[]) {
  const run = state.cur
  const pid = run ? run.pid : null
  if (run && run.alive) await stopSandboxRun(state, run.id).catch(() => {})
  killSandboxTreeSync(state)
  sweep(pid, ...extraPids)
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

// ---------------------------------------------------------------- 切行与解码(方案 6.3)

describe("runner:逐行读 stdout(方案 6.3)", () => {
  test("多字节字符切在两个数据块中间、\\r\\n 分在两块、最后一行没有换行:行数与内容都对", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.split" })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.exitCode).toBe(0)
      // 假脚本分 5 次写、每次隔 150 毫秒:确实被切成了多块,否则这条用例证明不了流式解码
      expect(state.cur._chunks).toBeGreaterThanOrEqual(5)
      // 用 chunk.toString() 逐块拼的话,🐱 会被解成三个替换字符
      expect(textsOf(state)).toEqual(['{"k": "🐱"}', '{"step":"second","status":"ok"}', '{"step":"last","status":"ok"}'])
      expect(state.cur.lines.map((l: Rec) => l.n)).toEqual([0, 1, 2])
      expect(state.cur.lines.every((l: Rec) => l.stage === "run")).toBe(true)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("exit 早于流关闭:等 close 才收尾,晚到的那一行不丢", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.late" })
    try {
      expect(r.ok).toBe(true)
      // 等假脚本那两行到了:它发完就退,但 stdout 的写端还在它起的子进程手里,那子进程 900 毫秒后才再写一行。
      // 这段时间里试运行必须还算进行中,否则页面一停轮询最后一行就没了
      const deadline = Date.now() + 15_000
      while (textsOf(state).length < 2 && Date.now() < deadline) await sleep(10)
      expect(textsOf(state).length).toBe(2)
      expect(await waitAlive(state, 250)).toBe(true)
      const run = await waitEnd(state)
      expect(run.alive).toBe(false)
      expect(run.exitCode).toBe(0)
      const texts = textsOf(state)
      expect(texts.length).toBe(3)
      expect(JSON.parse(texts[2]).late).toBe(true)
      // 收尾发生在那行晚到的事件之后,不是在进程退出的那一刻
      expect(run.endedAt - run.startedAt).toBeGreaterThanOrEqual(800)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("行数超过 2000 就不再存:overflow、droppedLines 记数,存下的 2000 行原样完整", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.flood" })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      // 7 行正常事件 + 2500 行噪声 = 2507 行,留 2000 行,丢 507 行(方案 10.1 的 S47)
      expect(run.overflow).toBe(true)
      expect(run.total).toBe(2000)
      expect(run.droppedLines).toBe(507)
      expect(run.exitCode).toBe(0)
      const lines = state.cur.lines as Rec[]
      expect(lines.length).toBe(2000)
      expect(JSON.parse(lines[6].text).step).toBe("run") // 总结事件排在第 7 行,还在
      expect(JSON.parse(lines[1999].text).i).toBe(1992)
      expect(lines[1999].n).toBe(1999)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("合计超过 200 万字符就不再存:存下的行不被截断,丢的行记数", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.biglines" })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.overflow).toBe(true)
      expect(run.total).toBe(3) // doctor + 两条大行(各 90 万字);第三条大行与最后的总结事件没存下
      expect(run.droppedLines).toBe(2)
      const lines = state.cur.lines as Rec[]
      expect(lines.map((l) => JSON.parse(l.text).step)).toEqual(["doctor", "big", "big"])
      expect(JSON.parse(lines[2].text).pad.length).toBe(900_000)
      expect(state.cur._chars).toBeLessThanOrEqual(2_000_000)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("stderr 只留最后 4000 个字,多字节字符落在边界上也不出乱码(方案 6.4)", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.stderr" })
    try {
      expect(r.ok).toBe(true)
      await waitEnd(state)
      // 「甲」×10 + 换行 + 「乙」×5000 + 换行,共 5011 个字:只留最后 4000 个
      expect(state.cur.stderrTail).toBe("乙".repeat(3999) + "\n")
      expect(textsOf(state).length).toBe(2) // stderr 一个字都不进 stdout 的行
    } finally {
      await settle(state)
    }
  }, 60_000)
})

// ---------------------------------------------------------------- 命令行与环境变量(方案 6.2)

describe("runner:命令行与环境变量(方案 6.2)", () => {
  test("run 的命令行:数组形式、--json 在子命令后、空参数不传 --args、不传 --python / --keep-days", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state)
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.exitCode).toBe(0)
      const ev = JSON.parse(textsOf(state).at(-1)!).data
      // 脚本收到的参数(不含解释器与脚本自己的路径):数组形式、不经 shell
      expect(ev.argv).toEqual(["run", "demo", "case.ok", "--root", shop.root, "--json", "--timeout", "60"])
      // 真被执行的就是 forge 核对过的那一个文件
      expect(ev.script).toBe(shop.forgeScript)
      // 没有 -I(隔离模式会忽略 PYTHON* 变量),也不传这些 forge 的可选项
      expect(ev.argv.some((a: string) => /^-(I|python|keep-days|keep|port|start-timeout|plugin-startup-timeout|no-isolate-home)$/.test(a))).toBe(false)
      expect(ev.cwd).toBe(shop.root)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("带了参数与等待秒数:--args 原样往返(含中文与 emoji),--timeout 跟着填的数走", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const argsText = '{"text": "你好 🐱", "list": [1, 2], "q": "a\\"b", "p": "C:\\\\dir\\\\", "n": null}'
    const r = start(shop, state, { argsText, timeoutSec: 120 })
    try {
      expect(r.ok).toBe(true)
      await waitEnd(state)
      const argv = argvOf(state, "run")
      expect(argv.slice(0, 6)).toEqual(["run", "demo", "case.ok", "--root", shop.root, "--json"])
      expect(argv.slice(6)).toEqual(["--args", argsText, "--timeout", "120"])
      // 默认 60(forge 的默认值),参数是空白时也不传 --args
      const r2 = start(shop, state, { argsText: "   \n " })
      expect(r2.ok).toBe(true)
      await waitEnd(state)
      expect(argvOf(state, "run")).toEqual(["run", "demo", "case.ok", "--root", shop.root, "--json", "--timeout", "60"])
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("环境变量:PYTHONUTF8 / PYTHONIOENCODING / PYTHONDONTWRITEBYTECODE 设上,PYTHONPATH 去掉", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state)
    try {
      expect(r.ok).toBe(true)
      await waitEnd(state)
      expect(JSON.parse(textsOf(state).at(-1)!).data.env).toEqual({
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONPATH: null,
      })
    } finally {
      await settle(state)
    }
  }, 60_000)
})

// ---------------------------------------------------------------- 阶段链(方案 6.2)

describe("runner:阶段链(方案 6.2)", () => {
  test("工作区插件的链:stop → plugin-add → run,三个阶段的命令行都对,stop 在 plugin-add 之前", async () => {
    const shop = makeShop()
    writePin(shop)
    const pluginDir = makePlugin(shop.wsRoot)
    touch(join(shop.root, "sandbox.json"), JSON.stringify({ pid: 4242, port: 43117 })) // 有沙箱服务在跑的记录
    const state = createSandboxState()
    const r = start(shop, state, { stages: FULL_STAGES })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["stop", "plugin-add", "run"])
      expect(run.stages.every((s: Rec) => s.exitCode === 0 && s.endedAt >= s.startedAt)).toBe(true)
      expect(argvOf(state, "stop")).toEqual(["stop", "--root", shop.root, "--json"])
      expect(argvOf(state, "plugin-add")).toEqual(["plugin-add", "--root", shop.root, "--src", pluginDir, "--json"])
      expect(argvOf(state, "run").slice(0, 3)).toEqual(["run", "demo", "case.ok"])
      // 行号跨阶段连续,每行记着自己属于哪个阶段
      expect(state.cur.lines.map((l: Rec) => l.n)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
      expect(state.cur.lines.map((l: Rec) => l.stage)).toEqual(["stop", "plugin-add", ...Array(7).fill("run")])
      // 假脚本的 stop 确认停掉之后删了状态文件
      expect(existsSync(join(shop.root, "sandbox.json"))).toBe(false)
      expect(run.stage).toBe("run")
      expect(run.stageAborted).toBe("")
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("没有 sandbox.json 就不起 stop 阶段:第一次试运行只有 plugin-add → run", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { stages: FULL_STAGES })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["plugin-add", "run"])
      expect(textsOf(state, "stop")).toEqual([])
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("沙箱里已有的插件:只跑 run,run 的参数就是插件 id;给它配 plugin-add 会被拒", async () => {
    const shop = makeShop()
    writePin(shop)
    makeSandboxPlugin(shop)
    const state = createSandboxState()
    const bad = start(shop, state, { pluginRef: "sb:demo", stages: FULL_STAGES })
    expect(bad.ok).toBe(false)
    expect(bad.status).toBe(400)
    expect(state.cur).toBe(null)
    const r = start(shop, state, { pluginRef: "sb:demo", stages: RUN_STAGES })
    try {
      expect(r.ok).toBe(true)
      expect(r.run.pluginId).toBe("demo")
      const run = await waitEnd(state)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["run"])
      expect(argvOf(state, "run").slice(0, 3)).toEqual(["run", "demo", "case.ok"])
      expect(r.run.python).toBe(process.execPath) // 「没起来」的人话里要写解释器路径
    } finally {
      await settle(state)
    }
  }, 60_000)
})

// ---------------------------------------------------------------- 准备阶段没成功就不往下走(方案 6.2)

describe("runner:准备阶段没成功就不往下走(方案 6.2)", () => {
  test("plugin-add 退 2:没有 run 阶段,退出码 2 留给页面去判「准备动作没成功」", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    touch(join(shop.root, "fail-plugin-add"))
    const state = createSandboxState()
    const r = start(shop, state, { stages: FULL_STAGES })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["plugin-add"])
      expect(run.stages[0].exitCode).toBe(2)
      expect(run.exitCode).toBe(2)
      expect(run.stage).toBe("plugin-add")
      expect(run.stageAborted).toBe("") // 没有额外的人话原因:页面按退出码与那条事件的 detail 写
      expect(run.alive).toBe(false)
      expect(run.spawnError).toBe("")
      expect(textsOf(state, "run")).toEqual([])
      expect(JSON.parse(textsOf(state, "plugin-add")[0]).status).toBe("fail")
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("stop 退 2:没有 plugin-add,也没有 run", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    touch(join(shop.root, "sandbox.json"), "{}")
    touch(join(shop.root, "stop-fail"))
    const state = createSandboxState()
    const r = start(shop, state, { stages: FULL_STAGES })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["stop"])
      expect(run.exitCode).toBe(2)
      expect(run.stage).toBe("stop")
      expect(JSON.parse(textsOf(state, "stop")[0]).detail).toContain("pid 不是数字")
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("stop 退 0 但没确认停掉:sandbox.json 还在,就不起 plugin-add(方案缺口 A12)", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    touch(join(shop.root, "sandbox.json"), "{}")
    touch(join(shop.root, "stop-noconfirm"))
    const state = createSandboxState()
    const r = start(shop, state, { stages: FULL_STAGES })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      // forge 这时照样退 0、发 ok,只看退出码会以为停掉了
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["stop"])
      expect(run.exitCode).toBe(0)
      expect(JSON.parse(textsOf(state, "stop")[0]).status).toBe("ok")
      expect(existsSync(join(shop.root, "sandbox.json"))).toBe(true)
      expect(run.stageAborted).toBe("没确认停掉")
      expect(run.stage).toBe("stop")
      expect(run.alive).toBe(false)
      // 硬往下跑会复用一个没停掉的旧宿主,所以这里必须什么都没起
      expect(textsOf(state, "plugin-add")).toEqual([])
      expect(textsOf(state, "run")).toEqual([])
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("plugin-add 的解释器找不到:spawnError=ENOENT,零行,没有 run 阶段", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = noPython(shop, state, ["plugin-add", "run"])
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["plugin-add"])
      expect(run.spawnError).toBe("ENOENT")
      expect(run.stage).toBe("plugin-add")
      expect(run.exitCode).toBe(null)
      expect(run.total).toBe(0)
      expect(run.lines).toBe(undefined) // lines 不在进程状态里,在轮询应答里
      expect(state.cur.lines).toEqual([])
      expect(run.alive).toBe(false)
    } finally {
      await settle(state)
    }
  }, 60_000)
})

// ---------------------------------------------------------------- 按 PID 停止与杀树(方案 6.6)

describe("runner:按 PID 停止与杀树(方案 6.6)", () => {
  test("停止本次试运行:父进程与 detached 起的孙进程都被收掉,记 stopped", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.tree" })
    let pids: Rec = { parent: null, grand: null }
    try {
      expect(r.ok).toBe(true)
      // 等假脚本把孙进程起好(它把两个 pid 写在 <ROOT>/fake-tree.json)
      const file = join(shop.root, "fake-tree.json")
      const deadline = Date.now() + 15_000
      while (!existsSync(file) && state.cur.alive && Date.now() < deadline) await sleep(25)
      expect(existsSync(file), "假脚本没有把孙进程起起来。已有的事件行:" + textsOf(state).join(" | ")).toBe(true)
      pids = JSON.parse(readFileSync(file, "utf8"))
      expect(r.run.pid).toBe(pids.parent)
      expect(pidAlive(pids.parent)).toBe(true)
      expect(pidAlive(pids.grand)).toBe(true)

      const res = (await stopSandboxRun(state, r.run.id)) as Rec
      expect(res).toEqual({ ok: true, stopped: true, pid: pids.parent, stopFailed: "" })
      const run = await waitEnd(state)
      expect(run.stopped).toBe(true)
      expect(run.timedOut).toBe(false)
      expect(run.stopFailed).toBe("")
      expect(run.spawnError).toBe("")
      expect(run.endedAt).not.toBe(null)
      // 这两条是关键:孙进程是 detached 起的(照 forge 起宿主的方式)。Windows 上只有「父进程还活着时 taskkill /T」
      // 收得到它(先 child.kill() 的话它就成孤儿了);POSIX 上它另起了一个会话,光给进程组发信号到不了 ——
      // runner 先沿 /proc 的父子关系把后代收集齐再一起发,所以这边同样收得到
      expect(await waitDead(pids.parent)).toBe(true)
      expect(await waitDead(pids.grand)).toBe(true)
    } finally {
      await settle(state, pids.parent, pids.grand)
    }
  }, 60_000)

  test("阶段进程收到 SIGTERM 就退了、它的子进程不理:3 秒后补的 SIGKILL 把留下的子进程也收掉(和 taskkill /T 一样,不留孤儿)", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.treeStubborn" })
    let pids: Rec = { parent: null, grand: null }
    try {
      expect(r.ok).toBe(true)
      // 等子进程把「不理 SIGTERM」的处理器挂上(它挂好之后写 <ROOT>/fake-ready),不然下面证明不了是补刀收掉的
      const ready = join(shop.root, "fake-ready")
      const deadline = Date.now() + 15_000
      while (!existsSync(ready) && state.cur.alive && Date.now() < deadline) await sleep(25)
      expect(existsSync(ready), "假脚本没有把不理 SIGTERM 的子进程起起来。已有的事件行:" + textsOf(state).join(" | ")).toBe(true)
      pids = JSON.parse(readFileSync(join(shop.root, "fake-tree.json"), "utf8"))
      const res = (await stopSandboxRun(state, r.run.id)) as Rec
      expect(res).toMatchObject({ ok: true, stopped: true, stopFailed: "" })
      expect(await waitDead(pids.parent)).toBe(true)
      if (!WIN) expect(pidAlive(pids.grand), "子进程不理 SIGTERM,这时应当还活着").toBe(true)
      // 关键:补刀不能因为阶段进程自己已经退了就不发。只对阶段进程那一个句柄动手、或者补刀前先看它退没退的,收不到它
      expect(await waitDead(pids.grand, 8000)).toBe(true)
    } finally {
      await settle(state, pids.parent, pids.grand)
    }
  }, 60_000)

  test("被信号结束的阶段进程也记下退出码,不给页面留 null:别的平台是 128 + 信号号(不理 SIGTERM 的等 SIGKILL,记 137),Windows 是 1", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.stubborn" })
    try {
      expect(r.ok).toBe(true)
      // 等它挂好 SIGTERM 处理器并发出第二条事件:之后收掉它的一定是 SIGKILL,退出码才是确定的
      const deadline = Date.now() + 15_000
      while (textsOf(state).length < 2 && state.cur.alive && Date.now() < deadline) await sleep(25)
      expect(textsOf(state).length).toBe(2)
      const res = (await stopSandboxRun(state, r.run.id)) as Rec
      expect(res).toMatchObject({ ok: true, stopped: true, stopFailed: "" })
      const run = await waitEnd(state)
      expect(run.stopped).toBe(true)
      expect(run.exitCode, "按停止结束的进程要有退出码").toBe(WIN ? 1 : 137)
      expect(state.cur.stages[0].exitCode).toBe(WIN ? 1 : 137)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("停止只认 runId:不是当前这次的 id 回 404;结束后再停回「已经结束了」", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.hang" })
    try {
      expect(r.ok).toBe(true)
      const wrong = (await stopSandboxRun(state, "sb_不是这次")) as Rec
      expect(wrong.ok).toBe(false)
      expect(wrong.status).toBe(404)
      expect(state.cur.alive).toBe(true) // 404 不动手
      const res = (await stopSandboxRun(state, r.run.id)) as Rec
      expect(res.stopped).toBe(true)
      const again = (await stopSandboxRun(state, r.run.id)) as Rec
      expect(again).toEqual({ ok: true, stopped: false, note: "已经结束了" })
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("run 阶段到点:杀树、记 timedOut(不记 stopped),进程真的没了(方案 6.5)", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.hang" }, { timeouts: { runMs: 700 } })
    try {
      expect(r.ok).toBe(true)
      const pid = r.run.pid
      expect(pidAlive(pid)).toBe(true)
      const run = await waitEnd(state)
      expect(run.timedOut).toBe(true)
      expect(run.stopped).toBe(false)
      expect(run.stopFailed).toBe("")
      expect(run.stage).toBe("run")
      expect(run.stageAborted).toBe("")
      expect(run.alive).toBe(false)
      expect(await waitDead(pid)).toBe(true)
      expect(state.cur.alive).toBe(false)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("准备阶段到点:同样杀树,链到此为止,不起后面的阶段(方案 6.5)", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    touch(join(shop.root, "sandbox.json"), "{}")
    touch(join(shop.root, "stop-hang"))
    const state = createSandboxState()
    const r = start(shop, state, { stages: FULL_STAGES }, { timeouts: { stopMs: 500 } })
    try {
      expect(r.ok).toBe(true)
      const pid = r.run.pid
      const run = await waitEnd(state)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["stop"])
      expect(run.timedOut).toBe(true)
      expect(run.stopped).toBe(false)
      expect(run.stageAborted).toContain("停止沙箱服务")
      expect(run.stageAborted).toContain("等太久")
      expect(textsOf(state, "plugin-add")).toEqual([])
      expect(textsOf(state, "run")).toEqual([])
      expect(await waitDead(pid)).toBe(true)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("在准备阶段按停止:当前阶段结束后链不再往下走", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    touch(join(shop.root, "sandbox.json"), "{}")
    touch(join(shop.root, "stop-hang"))
    const state = createSandboxState()
    const r = start(shop, state, { stages: FULL_STAGES })
    try {
      expect(r.ok).toBe(true)
      const res = (await stopSandboxRun(state, r.run.id)) as Rec
      expect(res.stopped).toBe(true)
      const run = await waitEnd(state)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["stop"])
      expect(run.stopped).toBe(true)
      expect(run.timedOut).toBe(false)
      expect(textsOf(state, "run")).toEqual([])
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("杀了但流没关:等不到结束就记 stopFailed、试运行仍算进行中;它真结束了才收尾(方案 6.5 的「停止后等退出」)", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    // 等待上限缩到 1.5 秒:攥着管道的那个孙进程要活 4 秒,等不到
    const r = start(shop, state, { entry: "case.sticky" }, { timeouts: { stopWaitMs: 1500 } })
    let pids: Rec = {}
    try {
      expect(r.ok).toBe(true)
      // 等中间那一层(relay)退出:它没了,攥着管道的孙进程才不在进程树里
      const file = join(shop.root, "fake-sticky.json")
      const deadline = Date.now() + 15_000
      while (!existsSync(file) && state.cur.alive && Date.now() < deadline) await sleep(25)
      expect(existsSync(file), "假脚本没起出攥着管道的孙进程。事件行:" + textsOf(state).join(" | ")).toBe(true)
      pids = JSON.parse(readFileSync(file, "utf8"))
      while (pidAlive(pids.relay) && Date.now() < deadline) await sleep(25)
      expect(pidAlive(pids.holder)).toBe(true)

      const res = (await stopSandboxRun(state, r.run.id)) as Rec
      expect(res.ok).toBe(true)
      expect(res.stopped).toBe(false)
      expect(res.stopFailed).toContain("没等到它结束")
      expect(res.stopFailed).toContain(String(r.run.pid))
      // 进程本身确实被杀了;杀不到的是不在树里的那一个 —— 它攥着 stdout,流关不了
      expect(await waitDead(r.run.pid)).toBe(true)
      expect(pidAlive(pids.holder)).toBe(true)
      expect(state.cur.alive).toBe(true) // 仍算进行中:页面上保留停止按钮,不谎报「已停止」
      expect(state.cur.stopped).toBe(false)
      // 再点一次停止:进程已经退出,不会拿一个数字 pid 再去杀
      const again = (await stopSandboxRun(state, r.run.id)) as Rec
      expect(again).toEqual({ ok: true, stopped: false, note: "已经结束了" })

      const run = await waitEnd(state)
      expect(run.alive).toBe(false)
      expect(run.stopped).toBe(true)
      expect(run.timedOut).toBe(false)
      expect(run.stopFailed).toBe("") // 它真结束了,「没停掉」的提示就不该再挂着
      expect(await waitDead(pids.holder)).toBe(true)
    } finally {
      await settle(state, pids.relay, pids.holder)
    }
  }, 60_000)
})

// ---------------------------------------------------------------- 起不来(方案 6.2)

describe("runner:起不来(方案 6.2)", () => {
  test("解释器找不到:spawnError=ENOENT,零行,没有退出码", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    // pythonPath 指的文件不在:按方案 6.1 退回到 PATH 上的 python;PATH 清空,它也找不到
    const r = noPython(shop, state, RUN_STAGES)
    try {
      expect(r.ok).toBe(true)
      expect(r.run.python).toBe("python")
      const run = await waitEnd(state)
      expect(run.spawnError).toBe("ENOENT")
      expect(run.stage).toBe("run")
      expect(run.exitCode).toBe(null)
      expect(run.pid).toBe(null)
      expect(run.total).toBe(0)
      expect(state.cur.lines).toEqual([])
      expect(run.alive).toBe(false)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("命令行过长:spawn() 当场抛出的那一种也接得住,不崩、零行", async () => {
    const shop = makeShop()
    writePin(shop)
    // plugin.toml 里的 id 过得了 forge 的规则(只限字符集),但塞进命令行就超了 Windows 的 32767 字符
    const id = "a".repeat(200_000)
    makePlugin(shop.wsRoot, "wide", id)
    const state = createSandboxState()
    const r = start(shop, state, { pluginRef: "ws:wide" })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      // Windows 报 ENAMETOOLONG;类 Unix 上单个参数超过上限是 E2BIG
      expect(["ENAMETOOLONG", "E2BIG"]).toContain(run.spawnError)
      expect(run.exitCode).toBe(null)
      expect(run.total).toBe(0)
      expect(run.alive).toBe(false)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("参数超过 8 KiB:回参数错误,连记录都不建,更不起进程(ENAMETOOLONG 的模拟)", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const tooBig = JSON.stringify({ text: "x".repeat(ARGS_MAX_BYTES) })
    expect(Buffer.byteLength(tooBig, "utf8")).toBeGreaterThan(ARGS_MAX_BYTES)
    const r = start(shop, state, { argsText: tooBig })
    expect(r.ok).toBe(false)
    expect(r.status).toBe(400)
    expect(r.error).toContain("8 KiB")
    expect(r.error).toContain(String(Buffer.byteLength(tooBig, "utf8")))
    expect(state.cur).toBe(null)
    expect(existsSync(join(shop.root, "fake-tree.json"))).toBe(false)
  }, 60_000)

  test("参数正好 8 KiB:放行,并且原样到达脚本", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const head = '{"text":"'
    const argsText = head + "x".repeat(ARGS_MAX_BYTES - Buffer.byteLength(head + '"}', "utf8")) + '"}'
    expect(Buffer.byteLength(argsText, "utf8")).toBe(ARGS_MAX_BYTES)
    const r = start(shop, state, { argsText })
    try {
      expect(r.ok).toBe(true)
      await waitEnd(state)
      expect(argvOf(state, "run")).toContain(argsText)
    } finally {
      await settle(state)
    }
  }, 60_000)
})

// ---------------------------------------------------------------- 一次性 --yes 许可(方案 6.9)

describe("runner:一次性 --yes 许可(方案 6.9)", () => {
  const hasYes = (state: Rec) => argvOf(state, "run").includes("--yes")

  test("退 20 之后才有许可;不带 confirmFor 再跑还是没有 --yes;带了才有,且只能用一次", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      const first = start(shop, state, { entry: "case.exit20" })
      expect(first.ok).toBe(true)
      expect(first.run.canConfirm).toBe(false)
      const run1 = await waitEnd(state)
      expect(run1.exitCode).toBe(20)
      expect(run1.yesUsed).toBe(false)
      expect(hasYes(state)).toBe(false)
      expect(run1.canConfirm).toBe(true)

      // 不带 confirmFor:照旧退 20、没有 --yes
      const second = start(shop, state, { entry: "case.exit20" })
      expect(second.run.canConfirm).toBe(false) // 开始新的一次,手里那张许可作废
      const run2 = await waitEnd(state)
      expect(run2.exitCode).toBe(20)
      expect(hasYes(state)).toBe(false)
      expect(run2.canConfirm).toBe(true)

      // 带 confirmFor:--yes 用上,只对这一次有效
      const third = start(shop, state, { entry: "case.exit20", confirmFor: run2.id })
      expect(third.ok).toBe(true)
      expect(third.run.yesUsed).toBe(true)
      expect(third.run.canConfirm).toBe(false)
      const run3 = await waitEnd(state)
      expect(run3.exitCode).toBe(0)
      expect(hasYes(state)).toBe(true)

      // 同一个 confirmFor 再来一次:许可已经用掉。说的是实际原因,不是「换了插件、入口或参数,或者超过 15 分钟」(真跑 3c)
      const fourth = start(shop, state, { entry: "case.exit20", confirmFor: run2.id })
      expect(fourth.ok).toBe(false)
      expect(fourth.status).toBe(400)
      expect(fourth.error).toBe("确认已失效:这次确认已经用过了 —— 确认只对一次运行有效,请不带确认再跑一次。")
      expect(state.cur.id).toBe(run3.id) // 没起新的一次
    } finally {
      await settle(state)
    }
  }, 90_000)

  test("许可绑定参数、入口:换了一样再用旧的 confirmFor 都是 400", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      const argsText = '{"text": "你好"}'
      expect(start(shop, state, { entry: "case.exit20", argsText }).ok).toBe(true)
      const run1 = await waitEnd(state)
      expect(run1.canConfirm).toBe(true)

      const otherArgs = start(shop, state, { entry: "case.exit20", argsText: '{"text": "再见"}', confirmFor: run1.id })
      expect(otherArgs.status).toBe(400)
      expect(state.grant).toBe(null) // 对不上就是失效,许可清掉
      // 那张许可是被「对不上」清掉的、没用过:用原来的参数再带旧的 confirmFor,说的还是「换了…或超时」那句,不是「已经用过了」
      const retry = start(shop, state, { entry: "case.exit20", argsText, confirmFor: run1.id })
      expect(retry.status).toBe(400)
      expect(retry.error).toContain("换了插件、入口或参数,或者超过 15 分钟")
      expect(retry.error).not.toContain("已经用过了")

      // 重新拿到一张许可,再换入口试
      expect(start(shop, state, { entry: "case.exit20", argsText }).ok).toBe(true)
      const run2 = await waitEnd(state)
      expect(run2.canConfirm).toBe(true)
      const otherEntry = start(shop, state, { entry: "case.ok", argsText, confirmFor: run2.id })
      expect(otherEntry.status).toBe(400)
      expect(otherEntry.error).toContain("确认已失效")
      expect(state.cur.id).toBe(run2.id)
    } finally {
      await settle(state)
    }
  }, 90_000)

  test("许可绑定插件源码:退 20 之后改了插件的一个字节,再带旧的 confirmFor 就是 400(用例 7b)", async () => {
    const shop = makeShop()
    writePin(shop)
    const dir = makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      // 走完整的链:放进沙箱之后再退 20
      expect(start(shop, state, { entry: "case.exit20", stages: ["plugin-add", "run"] }).ok).toBe(true)
      const run1 = await waitEnd(state)
      expect(run1.exitCode).toBe(20)
      expect(run1.canConfirm).toBe(true)

      writeFileSync(join(dir, "__init__.py"), readFileSync(join(dir, "__init__.py"), "utf8") + "\n# 改了一行\n", "utf8")
      const r = start(shop, state, { entry: "case.exit20", stages: ["plugin-add", "run"], confirmFor: run1.id })
      expect(r.ok).toBe(false)
      expect(r.status).toBe(400)
      expect(r.error).toContain("插件代码变了")
      expect(state.cur.id).toBe(run1.id)
      expect(hasYes(state)).toBe(false)
    } finally {
      await settle(state)
    }
  }, 90_000)

  test("改的是 vendor/ 里的代码也一样:plugin-add 会把它复制进沙箱,旧的 confirmFor 同样是 400(评审意见 5)", async () => {
    const shop = makeShop()
    writePin(shop)
    const dir = makePlugin(shop.wsRoot)
    touch(join(dir, "vendor", "v.py"), "x = 1\n")
    const state = createSandboxState()
    try {
      expect(start(shop, state, { entry: "case.exit20", stages: ["plugin-add", "run"] }).ok).toBe(true)
      const run1 = await waitEnd(state)
      expect(run1.canConfirm).toBe(true)
      touch(join(dir, "vendor", "v.py"), "x = 2\n")
      const r = start(shop, state, { entry: "case.exit20", stages: ["plugin-add", "run"], confirmFor: run1.id })
      expect(r.ok).toBe(false)
      expect(r.status).toBe(400)
      expect(r.error).toContain("插件代码变了")
      expect(hasYes(state)).toBe(false)
    } finally {
      await settle(state)
    }
  }, 90_000)

  test("只是空白或键序不同的同一份参数,算同一次:许可还有效", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      expect(start(shop, state, { entry: "case.exit20", argsText: '{"a": 1, "b": [1, {"c": 2}]}' }).ok).toBe(true)
      const run1 = await waitEnd(state)
      const r = start(shop, state, {
        entry: "case.exit20", argsText: '{ "b": [ 1, { "c": 2 } ], "a": 1 }', confirmFor: run1.id,
      })
      expect(r.ok).toBe(true)
      expect(r.run.yesUsed).toBe(true)
      const run2 = await waitEnd(state)
      expect(run2.exitCode).toBe(0)
    } finally {
      await settle(state)
    }
  }, 90_000)

  test("许可 15 分钟后作废", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      expect(start(shop, state, { entry: "case.exit20" }, { timeouts: { yesGrantMs: 600 } }).ok).toBe(true)
      const run1 = await waitEnd(state)
      expect(run1.canConfirm).toBe(true)
      await sleep(900)
      expect(publicSandboxRun(state, state.cur).canConfirm).toBe(false)
      const r = start(shop, state, { entry: "case.exit20", confirmFor: run1.id }, { timeouts: { yesGrantMs: 600 } })
      expect(r.ok).toBe(false)
      expect(r.status).toBe(400)
      expect(r.error).toContain("确认已失效")
    } finally {
      await settle(state)
    }
  }, 90_000)
})

// ---------------------------------------------------------------- 互斥、记录与轮询(方案 6.7、6.10)

describe("runner:互斥、记录与轮询(方案 6.7)", () => {
  test("同一时刻只允许一次试运行:在跑的时候再开始回 429", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.hang" })
    try {
      expect(r.ok).toBe(true)
      const again = start(shop, state, { entry: "case.ok" })
      expect(again.ok).toBe(false)
      expect(again.status).toBe(429)
      expect(again.error).toContain("已有一次试运行在进行")
      expect(state.cur.id).toBe(r.run.id)
      expect(await stopSandboxRun(state, r.run.id)).toMatchObject({ ok: true, stopped: true })
      // 停了之后能开始新的一次;旧记录整体替换,旧 id 查不到
      const next = start(shop, state)
      expect(next.ok).toBe(true)
      expect(sandboxRunSnapshot(state, r.run.id)).toMatchObject({ ok: false, status: 404 })
      await waitEnd(state)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("轮询:只给第 since 行之后的行;行里带行号与阶段;stderr 尾巴一起给", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.stderr" })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      const all = sandboxRunSnapshot(state, run.id) as Rec
      expect(all.ok).toBe(true)
      expect(all.lines.map((l: Rec) => l.n)).toEqual([0, 1])
      expect(all.stderrTail.endsWith("\n")).toBe(true)
      const rest = sandboxRunSnapshot(state, run.id, 1) as Rec
      expect(rest.lines.map((l: Rec) => l.n)).toEqual([1])
      expect(rest.run.id).toBe(run.id)
      // 不合法的 since 当 0
      expect((sandboxRunSnapshot(state, run.id, -3) as Rec).lines.length).toBe(2)
      expect((sandboxRunSnapshot(state, run.id, 99) as Rec).lines).toEqual([])
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("给页面的进程状态不带内部字段", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state, { entry: "case.noout" })
    try {
      const run = await waitEnd(state)
      expect(run.exitCode).toBe(2)
      expect(run.total).toBe(0) // 一行事件都没有:stdout 空着,traceback 只在 stderr
      expect(run.stderrTail).toBe(undefined)
      expect((sandboxRunSnapshot(state, run.id) as Rec).stderrTail).toContain("ERROR")
      for (const k of Object.keys(run)) expect(k.startsWith("_")).toBe(false)
      expect(JSON.stringify(run)).not.toContain("lines")
      expect(publicSandboxRun(state, null)).toBe(null)
    } finally {
      await settle(state)
    }
  }, 60_000)
})

// ---------------------------------------------------------------- 不落日志(方案 6.8)

describe("runner:事件行不进任何日志(方案 6.8)", () => {
  test("模块自己不调用 console;log 钩子只收到阶段名、pid、退出码、耗时,收不到事件行、stderr、参数", async () => {
    // 工坊把 console.* 全局替换成「先追加到 runtime/studio.log 再输出」,一句调试日志就能把 export 写进磁盘
    expect(/console\.(log|warn|error|info|debug|trace)\s*\(/.test(readFileSync(RUNNER, "utf8"))).toBe(false)

    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const logs: string[] = []
    const argsText = JSON.stringify({ token: "PRIVATE_TOKEN_SENTINEL", text: "你好" })
    const r = start(shop, state, { entry: "case.stderr", argsText }, { log: (m: string) => logs.push(m) })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.exitCode).toBe(0)
      expect(logs.length).toBeGreaterThan(0)
      expect(logs.every((m) => m.startsWith("[sandbox] "))).toBe(true)
      expect(logs.some((m) => m.includes("阶段 run 开始") && m.endsWith("开始"))).toBe(true)
      expect(logs.some((m) => m.includes("已起 pid="))).toBe(true)
      expect(logs.some((m) => m.includes("exit=0") && m.includes("耗时="))).toBe(true)
      const all = logs.join("\n")
      expect(all).not.toContain("PRIVATE_TOKEN_SENTINEL") // 参数值
      expect(all).not.toContain("乙乙") // stderr
      expect(all).not.toContain("run-event@") // 事件行
      expect(all).not.toContain('"step"')
    } finally {
      await settle(state)
    }
  }, 60_000)
})

// ---------------------------------------------------------------- 工坊退出时同步杀树(方案 6.6、10.4)

describe("runner:工坊退出时同步杀树(方案 6.6)", () => {
  test("工坊进程退出时在 process.on(\"exit\") 里同步杀树:父进程与 detached 孙进程都没了", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const hostFile = join(shop.dir, "fake-host.mjs")
    const goFile = join(shop.dir, "go-exit")
    const treeFile = join(shop.root, "fake-tree.json")
    // 最小的宿主:起 runner → 让它拉起一个会自己再起 detached 子进程的假脚本 → 等测试放行 → process.exit()。
    // 退出门禁只有同步的份:那时事件循环已经不转了
    const hostSrc = `
import { existsSync } from "node:fs"
import { createSandboxState, killSandboxTreeSync, startSandboxRun } from ${JSON.stringify(pathToFileURL(RUNNER).href)}
const [workshopRoot, corpusRoot, workspace, sandboxRoot, goFile] = process.argv.slice(2)
const state = createSandboxState()
process.on("exit", () => { killSandboxTreeSync(state) })
const r = startSandboxRun(state, { pluginRef: "ws:demo", entry: "case.tree", stages: ["run"] }, {
  workshopRoot,
  config: { workspace, pythonPath: process.execPath, sandboxRoot },
  env: { ...process.env, NEKO_CORPUS_DIR: corpusRoot },
})
if (!r.ok) { process.stderr.write("START_FAILED " + r.error + "\\n"); process.exit(1) }
const tick = setInterval(() => {
  if (!existsSync(goFile)) return
  clearInterval(tick)
  process.exit(0)
}, 20)
`
    writeFileSync(hostFile, hostSrc, "utf8")

    const host = spawn(process.execPath, [hostFile, shop.workshopRoot, shop.corpusRoot, shop.wsRoot, shop.root, goFile],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let out = ""
    host.stdout.on("data", (b) => { out += b.toString() })
    host.stderr.on("data", (b) => { out += b.toString() })
    const hostClosed = new Promise((res) => host.on("close", res))
    let pids: Rec = { parent: null, grand: null }
    try {
      const deadline = Date.now() + 20_000
      while (!existsSync(treeFile) && host.exitCode === null && Date.now() < deadline) await sleep(25)
      expect(existsSync(treeFile), "宿主没把假脚本拉起来。宿主输出:" + out).toBe(true)
      pids = JSON.parse(readFileSync(treeFile, "utf8"))
      // 退出之前,树确实活着:父进程是宿主的子进程,孙进程是 detached 起的
      expect(host.exitCode).toBe(null)
      expect(pidAlive(pids.parent)).toBe(true)
      expect(pidAlive(pids.grand)).toBe(true)
      writeFileSync(goFile, "", "utf8")
      await hostClosed
      expect(host.exitCode, "宿主输出:" + out).toBe(0)
      // 实测过(探针,bun 宿主 + 工坊自带的 Python、按 forge 起宿主的 detached 方式):宿主退出时不调同步杀树,
      // detached 的那一层会活着留下;调了才两个都没。把 killSandboxTreeSync 改成空操作,这条用例就红
      expect(await waitDead(pids.parent)).toBe(true)
      expect(await waitDead(pids.grand)).toBe(true)
    } finally {
      if (host.exitCode === null) {
        try { host.kill() } catch { /* 已经没了 */ }
        await hostClosed
      }
      sweep(pids.parent, pids.grand)
    }
  }, 60_000)
})

// ---------------------------------------------------------------- forge 核对(方案 6.1)

describe("runner:forge 核对(方案 6.1)", () => {
  test("三道都过:ok、版本正好,note 是核对脚本的第一行,pin 原样读", () => {
    const shop = makeShop()
    const pin = writePin(shop)
    const f = checkSandboxForge(shop.workshopRoot, shop.ctx().env as NodeJS.ProcessEnv)
    expect(f.ok).toBe(true)
    expect(f.check).toBe("ok")
    expect(f.reason).toBe("")
    expect(f.exists).toBe(true)
    expect(f.eventVersion).toBe("neko-sandbox/run-event@1")
    expect(f.versionState).toBe("ok")
    expect(f.extraFiles).toEqual([])
    expect(f.script).toBe(shop.forgeScript)
    expect(f.note.startsWith("OK")).toBe(true)
    expect(f.note).toContain("slug=plugin-forge")
    expect(f.note).toContain("version=9.9.9")
    expect(f.pin).toEqual({ ref: "main", commit: pin.commit, version: "9.9.9" })
    expect(readForgePin(shop.workshopRoot)).toEqual(f.pin)
  })

  test("每次都重新核对,不缓存:改一个字节就是 mismatch,改回去又是 ok", () => {
    const shop = makeShop()
    writePin(shop)
    const env = shop.ctx().env as NodeJS.ProcessEnv
    expect(checkSandboxForge(shop.workshopRoot, env).ok).toBe(true)
    writeFakeForge(shop.corpusRoot, fakeSource() + "\n// 多了一行\n")
    const bad = checkSandboxForge(shop.workshopRoot, env)
    expect(bad.ok).toBe(false)
    expect(bad.check).toBe("mismatch")
    expect(bad.reason).toBe("mismatch")
    expect(bad.error).toContain("对不上")
    expect(bad.note).toContain("FAIL")
    writeFakeForge(shop.corpusRoot, fakeSource())
    expect(checkSandboxForge(shop.workshopRoot, env).ok).toBe(true)
  })

  test("没取到 forge:missing;这时开始试运行回 503,不起进程", async () => {
    const shop = makeShop({ forge: null })
    writePin(shop)
    makePlugin(shop.wsRoot)
    const f = checkSandboxForge(shop.workshopRoot, shop.ctx().env as NodeJS.ProcessEnv)
    expect(f.ok).toBe(false)
    expect(f.check).toBe("missing")
    expect(f.exists).toBe(false)
    expect(f.error).toContain("还没取到 forge")
    const state = createSandboxState()
    const r = start(shop, state)
    expect(r.ok).toBe(false)
    expect(r.status).toBe(503)
    expect(r.error).toContain("还没取到 forge")
    expect(r.forge.check).toBe("missing")
    expect(state.cur).toBe(null)
    expect(existsSync(shop.root)).toBe(false)
  })

  test("forge 被改过一个字节:mismatch,503,而且没有起任何进程", async () => {
    const shop = makeShop()
    // 核对过了(树哈希现算的),但脚本已经不再是钉版的那一份
    writePin(shop)
    makePlugin(shop.wsRoot)
    writeFakeForge(shop.corpusRoot, fakeSource() + "\n// 被改过\n")
    const state = createSandboxState()
    const r = start(shop, state)
    expect(r.ok).toBe(false)
    expect(r.status).toBe(503)
    expect(r.forge.check).toBe("mismatch")
    expect(r.error).toContain("对不上")
    expect(state.cur).toBe(null)
  })

  test("版本太旧:核对能过,但没有 run 的事件版本串,503", async () => {
    // 钉住的旧版 forge 里没有这套事件协议:文本里连 run-event@ 都不出现
    const shop = makeShop({ forge: fakeSource().replace("neko-sandbox/run-event@1", "neko-sandbox/旧版没有事件协议") })
    writePin(shop)
    makePlugin(shop.wsRoot)
    const f = checkSandboxForge(shop.workshopRoot, shop.ctx().env as NodeJS.ProcessEnv)
    expect(f.check).toBe("ok")
    expect(f.exists).toBe(true)
    expect(f.eventVersion).toBe("")
    expect(f.versionState).toBe("too_old")
    expect(f.reason).toBe("too_old")
    expect(f.note).toContain("版本太旧")
    expect(f.error).toContain("没有「试运行」功能")
    const r = start(shop, createSandboxState())
    expect(r.status).toBe(503)
  })

  test("forge 比面板新:事件版本串是别的(@2),503,提示的是更新工坊", async () => {
    const shop = makeShop({ forge: fakeSource().replace("run-event@1", "run-event@2") })
    writePin(shop)
    makePlugin(shop.wsRoot)
    const f = checkSandboxForge(shop.workshopRoot, shop.ctx().env as NodeJS.ProcessEnv)
    expect(f.check).toBe("ok")
    expect(f.eventVersion).toBe("neko-sandbox/run-event@2")
    expect(f.versionState).toBe("newer")
    expect(f.reason).toBe("newer")
    expect(f.note).toContain("forge 比面板新")
    expect(f.error).toContain("更新工坊")
    const r = start(shop, createSandboxState())
    expect(r.status).toBe(503)
    expect(r.error).toContain("run-event@2")
  })

  test("事件版本串是 @10、@1beta:都包括 @1 这几个字,但不是面板认的那一个,同样是 forge 比面板新(评审意见 7)", async () => {
    for (const ver of ["10", "1beta"]) {
      const shop = makeShop({ forge: fakeSource().replace("run-event@1", "run-event@" + ver) })
      writePin(shop)
      makePlugin(shop.wsRoot)
      const f = checkSandboxForge(shop.workshopRoot, shop.ctx().env as NodeJS.ProcessEnv)
      expect(f.check, ver).toBe("ok")
      expect(f.eventVersion, ver).toBe("neko-sandbox/run-event@" + ver)
      expect(f.versionState, ver).toBe("newer")
      expect(f.reason, ver).toBe("newer")
      const r = start(shop, createSandboxState())
      expect(r.status, ver).toBe(503)
      expect(r.error, ver).toContain("run-event@" + ver)
    }
  })

  test("钉版清单与语料锁冲突:conflict(pull_forge --check 退 2)", () => {
    const shop = makeShop()
    const pin = writePin(shop)
    writeFileSync(join(shop.corpusRoot, "corpus.lock.json"), JSON.stringify({
      schema: 2, algo: "tree-sha256-v0", note: "测试用锁",
      entries: { "plugin-forge": { ...pin, version: "0.0.1" } },
    }), "utf8")
    const f = checkSandboxForge(shop.workshopRoot, shop.ctx().env as NodeJS.ProcessEnv)
    expect(f.ok).toBe(false)
    expect(f.check).toBe("conflict")
    expect(f.reason).toBe("conflict")
    expect(f.error).toContain("语料锁")
  })

  test("核对脚本不在、或者卡住:都是 error,到点视为没核对过,不起进程", async () => {
    // 不在
    const shop = makeShop()
    writePin(shop)
    rmSync(join(shop.workshopRoot, "workbench", "pull_forge.cjs"))
    const gone = checkSandboxForge(shop.workshopRoot, shop.ctx().env as NodeJS.ProcessEnv)
    expect(gone.check).toBe("error")
    expect(gone.error).toContain("没法核对 forge")
    expect(gone.note).toContain("核对脚本不在")

    // 卡住:换成一个永远不退的核对脚本,时限缩到 800 毫秒
    const shop2 = makeShop()
    writePin(shop2)
    makePlugin(shop2.wsRoot)
    writeFileSync(join(shop2.workshopRoot, "workbench", "pull_forge.cjs"), "setInterval(() => {}, 1000)\n", "utf8")
    const env2 = shop2.ctx().env as NodeJS.ProcessEnv
    const t0 = Date.now()
    const hung = checkSandboxForge(shop2.workshopRoot, env2, { forgeCheckMs: 800 })
    expect(Date.now() - t0).toBeLessThan(10_000)
    expect(hung.check).toBe("error")
    expect(hung.reason).toBe("error")
    expect(hung.note).toContain("没跑起来")
    const r = start(shop2, createSandboxState(), {}, { timeouts: { forgeCheckMs: 800 } })
    expect(r.ok).toBe(false)
    expect(r.status).toBe(503)
    expect(r.error).toContain("没法核对 forge")
  }, 60_000)

  test("有核对不到的文件:--check 照样退 0,但减一次哈希清单就把 .pyc / .pyd / .pth 全查出来,503,没起进程", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const env = shop.ctx().env as NodeJS.ProcessEnv
    const scripts = join(shop.corpusRoot, FORGE_SRC, "skills", "neko-plugin-sandbox", "scripts")
    const extras = [
      join(scripts, "__pycache__", "sandbox.cpython-311.pyc"),
      join(scripts, "json.pyd"),
      join(scripts, "x.pth"),
    ]
    for (const f of extras) touch(f, "binary")
    // 第 2 道对这些文件是瞎的:树哈希只算白名单扩展名,还跳过 __pycache__
    const check = spawnSync(process.execPath, [join(shop.workshopRoot, "workbench", "pull_forge.cjs"), "--check"],
      { cwd: shop.workshopRoot, env, encoding: "utf8" })
    expect(check.status).toBe(0)

    const f = checkSandboxForge(shop.workshopRoot, env)
    expect(f.check).toBe("ok")
    expect(f.ok).toBe(false)
    expect(f.reason).toBe("extra_files")
    expect(f.extraFiles).toEqual([...extras].sort())
    expect(f.error).toContain("核对不到的文件")
    expect(f.error).toContain("sandbox.cpython-311.pyc")

    const state = createSandboxState()
    const r = start(shop, state)
    expect(r.ok).toBe(false)
    expect(r.status).toBe(503)
    expect(r.forge.extraFiles.length).toBe(3)
    expect(state.cur).toBe(null)

    // 删掉就恢复
    for (const x of extras) rmSync(x, { force: true })
    expect(checkSandboxForge(shop.workshopRoot, env).ok).toBe(true)
  }, 60_000)

  test("语料根的口径与 workbench 的工具一致:NEKO_CORPUS_DIR 优先,否则 <工坊根>/market-corpus", () => {
    const shop = makeShop()
    expect(locateSandboxScript(shop.workshopRoot, { NEKO_CORPUS_DIR: "D:/corpus" } as NodeJS.ProcessEnv).script)
      .toBe(join("D:/corpus", FORGE_SCRIPT))
    expect(locateSandboxScript(shop.workshopRoot, {} as NodeJS.ProcessEnv).script)
      .toBe(join(shop.workshopRoot, "market-corpus", FORGE_SCRIPT))
  })
})

// ---------------------------------------------------------------- 起进程前的校验(方案 6.2)

describe("runner:起进程前的校验(方案 6.2)", () => {
  function shopWithPlugin() {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    return shop
  }

  test("参数必须是 JSON 对象:不是 JSON、是数组、是 null 都回 400", () => {
    expect(normalizeSandboxArgs(undefined)).toEqual({ ok: true, argsText: "" })
    expect(normalizeSandboxArgs("  \n")).toEqual({ ok: true, argsText: "" })
    expect(normalizeSandboxArgs('{"a": 1}')).toEqual({ ok: true, argsText: '{"a": 1}' })
    for (const bad of ["{not json", "[1, 2, 3]", "null", "42", '"字串"', "true"]) {
      const r = normalizeSandboxArgs(bad)
      expect(r.ok).toBe(false)
      expect(r.error).toContain("不是 JSON 对象")
    }
  })

  test("入口 id:不能以短横线开头(argparse 会当成选项),最长 128", async () => {
    const shop = shopWithPlugin()
    for (const entry of ["-h", "--help", "a".repeat(129), "", "a b", "a;b"]) {
      const r = start(shop, createSandboxState(), { entry })
      expect(r.ok).toBe(false)
      expect(r.status).toBe(400)
      expect(r.error).toContain("入口 id")
    }
    const state = createSandboxState()
    const r = start(shop, state, { entry: "demo.echo" })
    try {
      expect(r.ok).toBe(true)
      await waitEnd(state)
    } finally {
      await settle(state)
    }
  })

  test("最长等待:5~300 的整数,默认 60;超出回 400,不起进程", async () => {
    const shop = shopWithPlugin()
    for (const timeoutSec of [4, 301, 0, -1, 1.5, "abc", "1e2", {}]) {
      const r = start(shop, createSandboxState(), { timeoutSec })
      expect(r.ok).toBe(false)
      expect(r.status).toBe(400)
      expect(r.error).toContain("5~300")
    }
    const state = createSandboxState()
    try {
      // 没填是 60(与 forge 的默认值相同);页面上的输入框可能给的是数字字符串
      for (const [timeoutSec, want] of [[undefined, 60], [5, 5], [300, 300], ["120", 120]] as const) {
        const r = start(shop, state, { timeoutSec })
        expect(r.ok).toBe(true)
        const run = await waitEnd(state)
        expect(run.timeoutSec).toBe(want)
        expect(argvOf(state, "run").slice(-2)).toEqual(["--timeout", String(want)])
      }
    } finally {
      await settle(state)
    }
  }, 90_000)

  test("pluginRef:目录名过白名单还不够,resolve 之后必须还在工作区里", () => {
    const shop = shopWithPlugin()
    for (const pluginRef of ["ws:..", "ws:.", "ws:../demo", "ws:", "ws:a/b", "ws:a\\b", "ws:%TEMP%", "demo", "xy:demo", "sb:", "sb:../x", "sb:1abc", 42]) {
      const r = start(shop, createSandboxState(), { pluginRef })
      expect(r.ok).toBe(false)
      expect(r.status).toBe(400)
    }
    // 工作区里没有的插件
    const missing = start(shop, createSandboxState(), { pluginRef: "ws:nope" })
    expect(missing.status).toBe(400)
    expect(missing.error).toContain("没有这个插件")
    // 沙箱还没准备过(没有 config.json):说清楚,而不是去猜仓库目录在哪
    const notPrepared = start(shop, createSandboxState(), { pluginRef: "sb:demo", stages: RUN_STAGES })
    expect(notPrepared.status).toBe(400)
    expect(notPrepared.error).toContain("沙箱还没准备过")
    // 沙箱里没有的插件
    makeSandboxPlugin(shop)
    const sbMissing = start(shop, createSandboxState(), { pluginRef: "sb:nope", stages: RUN_STAGES })
    expect(sbMissing.status).toBe(400)
    expect(sbMissing.error).toContain("沙箱里没有这个插件")
  })

  test("run 的第一个参数读自 plugin.toml 的 id,不是目录名,也不信页面;id 不合法就拒", async () => {
    const shop = shopWithPlugin()
    makePlugin(shop.wsRoot, "dir-name", "real_id")
    const state = createSandboxState()
    const r = start(shop, state, { pluginRef: "ws:dir-name" })
    try {
      expect(r.ok).toBe(true)
      expect(r.run.pluginId).toBe("real_id")
      await waitEnd(state)
      expect(argvOf(state, "run").slice(0, 3)).toEqual(["run", "real_id", "case.ok"])
    } finally {
      await settle(state)
    }
    makePlugin(shop.wsRoot, "bad", "1bad id")
    const bad = start(shop, createSandboxState(), { pluginRef: "ws:bad" })
    expect(bad.status).toBe(400)
    expect(bad.error).toContain("[plugin] id")
  })

  test("阶段链:run 恒为最后一个且只出现一次,stop 只在 plugin-add 之前", () => {
    const shop = shopWithPlugin()
    const bad = [undefined, [], ["plugin-add"], ["run", "stop"], ["stop", "run"], ["stop", "plugin-add", "stop", "run"], ["run", "run"], ["prepare", "run"], "run"]
    const state = createSandboxState()
    for (const stages of bad) {
      const r = start(shop, state, { stages })
      expect(r.ok).toBe(false)
      expect(r.status).toBe(400)
      expect(typeof r.error === "string" && r.error.length > 0).toBe(true)
      expect(state.cur).toBe(null)
    }
    // 这些链一个进程都不该起:沙箱根目录是起进程之前才建的,它都还不存在
    expect(existsSync(shop.root)).toBe(false)
  })

  test("ctx 没给 state 或工坊根:是调用方的错,直接抛", () => {
    const shop = shopWithPlugin()
    expect(() => (startSandboxRun as any)(null, {}, shop.ctx())).toThrow(TypeError)
    expect(() => (startSandboxRun as any)(createSandboxState(), {}, { config: shop.config })).toThrow(TypeError)
  })
})

// ---------------------------------------------------------------- 纯函数:路径、配置、摘要、探测、整行命令

describe("runner:路径、沙箱配置与 plugin.toml", () => {
  test("解释器:sandboxPython 指了且文件在就用它,否则 pythonPath,都没有就交给 PATH", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    tmpDirs.push(dir)
    touch(join(dir, "a.exe"))
    touch(join(dir, "b.exe"))
    const mk = (config: Record<string, unknown>) => resolveSandboxPaths(dir, { sandboxRoot: "", ...config })
    expect(mk({ sandboxPython: join(dir, "a.exe"), pythonPath: join(dir, "b.exe") })).toEqual({ python: join(dir, "a.exe"), root: join(dir, "runtime", "sandbox") })
    // sandboxPython 指的文件不在:退回 pythonPath,不会更坏
    expect(mk({ sandboxPython: join(dir, "nope.exe"), pythonPath: join(dir, "b.exe") }).python).toBe(join(dir, "b.exe"))
    expect(mk({ sandboxPython: "", pythonPath: join(dir, "nope.exe") }).python).toBe("python")
    // 沙箱根相对工坊根解析;绝对路径原样用
    expect(resolveSandboxPaths(dir, { sandboxRoot: "./sbx" }).root).toBe(join(dir, "sbx"))
    expect(resolveSandboxPaths(dir, { sandboxRoot: join(dir, "elsewhere") }).root).toBe(join(dir, "elsewhere"))
  })

  test("<ROOT>/config.json:模式与仓库目录;没准备过、读不动各是一种", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    tmpDirs.push(dir)
    const root = join(dir, "sbx")
    mkdirSync(root)
    expect(readSandboxConfig(root)).toEqual({ exists: false, mode: null, repo: null, repoDir: null, broken: "" })
    touch(join(root, "config.json"), JSON.stringify({ repo: "D:/neko-src", mode: "external" }))
    expect(readSandboxConfig(root)).toEqual({ exists: true, mode: "external", repo: "D:/neko-src", repoDir: "D:/neko-src", broken: "" })
    touch(join(root, "config.json"), JSON.stringify({ mode: "cloned" }))
    expect(readSandboxConfig(root).repoDir).toBe(join(root, "repo")) // 与 forge 的 repo_dir() 同规则
    touch(join(root, "config.json"), "{not json")
    expect(readSandboxConfig(root).broken).toContain("读不动")
  })

  test("plugin.toml 按行读:只认 [section] 下单独一行的键,auto_start 三态", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    tmpDirs.push(dir)
    touch(join(dir, "plugin.toml"), [
      '# 注释',
      '[plugin]',
      'id = "demo_1"  # 行尾注释',
      "name = '单引号也算'",
      'version = "0.1.0"',
      '',
      '[plugin.ui]',
      'id = "不该取到这里"',
      '',
      '[plugin_runtime]',
      'auto_start = false',
    ].join("\n"))
    expect(readPluginToml(dir)).toEqual({ id: "demo_1", name: "单引号也算", version: "0.1.0", autoStart: false })
    touch(join(dir, "plugin.toml"), '[plugin]\nid = "demo"\n[plugin_runtime]\nauto_start = "yes"\n')
    expect(readPluginToml(dir)?.autoStart).toBe(true)
    touch(join(dir, "plugin.toml"), '[plugin]\nid = "demo"\n')
    expect(readPluginToml(dir)?.autoStart).toBe(null) // 没写
    expect(readPluginToml(join(dir, "nope"))).toBe(null)
  })
})

describe("runner:插件源码摘要", () => {
  test("文件内容、相对路径都进摘要;改一个字节就变;缓存目录不进;与建文件的先后次序无关", () => {
    const a = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    const b = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    tmpDirs.push(a, b)
    // 同样的内容,换个次序建
    touch(join(a, "__init__.py"), "print(1)\n")
    touch(join(a, "sub", "x.py"), "x = 1\n")
    touch(join(b, "sub", "x.py"), "x = 1\n")
    touch(join(b, "__init__.py"), "print(1)\n")
    const d1 = digestPluginDir(a)
    expect(d1).toMatch(/^[0-9a-f]{64}$/)
    expect(digestPluginDir(b)).toBe(d1)
    // 这些不进摘要:跟着 forge 的 plugin-add 复制插件时的忽略表走(.git、__pycache__、*.pyc,sandbox.py:453)
    for (const f of ["__pycache__/x.cpython-311.pyc", "mod.pyc", ".git/config"]) {
      touch(join(a, ...f.split("/")))
    }
    expect(digestPluginDir(a)).toBe(d1)
    // .venv / vendor / node_modules 里的代码 plugin-add 照样复制进沙箱、照样会被执行,所以照样进摘要
    for (const f of [".venv/pyvenv.cfg", "vendor/v.py", "node_modules/a/index.js"]) {
      touch(join(a, ...f.split("/")))
      expect(digestPluginDir(a), f).not.toBe(d1)
      rmSync(join(a, ...f.split("/")))
      expect(digestPluginDir(a), f).toBe(d1)
    }
    // 改一个字节、加一个文件、换相对路径,都要变
    touch(join(a, "sub", "x.py"), "x = 2\n")
    expect(digestPluginDir(a)).not.toBe(d1)
    touch(join(a, "sub", "x.py"), "x = 1\n")
    expect(digestPluginDir(a)).toBe(d1)
    touch(join(a, "new.py"))
    expect(digestPluginDir(a)).not.toBe(d1)
    rmSync(join(a, "new.py"))
    expect(digestPluginDir(a)).toBe(d1)
    mkdirSync(join(a, "deep"))
    renameSync(join(a, "sub", "x.py"), join(a, "deep", "x.py"))
    expect(digestPluginDir(a)).not.toBe(d1)
    expect(digestPluginDir(join(a, "nope"))).toBe("")
  })

  test("链接跟着读:目录链接当目录进去、文件链接读它指向的内容,链接那头的代码改了摘要就变;绕回自己的不再进去(评审意见 7)", async () => {
    const a = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    tmpDirs.push(a)
    // 链接的目标在插件目录外面:forge 的 plugin-add 复制插件时不跳过链接,那边的内容会进沙箱,摘要也要读到它
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-outside-")))
    tmpDirs.push(outside)
    touch(join(a, "__init__.py"), "print(1)\n")
    touch(join(outside, "pkg", "v.py"), "x = 1\n")
    touch(join(outside, "one.py"), "y = 1\n")
    const plain = digestPluginDir(a)
    symlinkSync(join(outside, "pkg"), join(a, "linked_dir"), "junction")
    const withDirLink = digestPluginDir(a)
    expect(withDirLink).not.toBe(plain)
    touch(join(outside, "pkg", "v.py"), "x = 2\n")
    expect(digestPluginDir(a), "目录链接那头的代码改了,摘要要变").not.toBe(withDirLink)
    touch(join(outside, "pkg", "v.py"), "x = 1\n")
    expect(digestPluginDir(a)).toBe(withDirLink)
    // 文件链接要管理员权限或开发者模式;这台机器不让建就只测目录链接那一半
    let fileLinked = true
    try {
      symlinkSync(join(outside, "one.py"), join(a, "linked_file.py"), "file")
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EPERM") throw e
      fileLinked = false
    }
    let viaLink = withDirLink
    if (fileLinked) {
      viaLink = digestPluginDir(a)
      expect(viaLink).not.toBe(withDirLink)
      touch(join(outside, "one.py"), "y = 2\n")
      expect(digestPluginDir(a), "文件链接那头改了,摘要要变").not.toBe(viaLink)
      touch(join(outside, "one.py"), "y = 1\n")
      expect(digestPluginDir(a)).toBe(viaLink)
    }
    // 和「把链接换成它指向的那份内容」是同一个摘要:copytree 复制出来的正是这个样子
    removeLink(join(a, "linked_dir"))
    if (fileLinked) unlinkSync(join(a, "linked_file.py"))
    touch(join(a, "linked_dir", "v.py"), "x = 1\n")
    if (fileLinked) touch(join(a, "linked_file.py"), "y = 1\n")
    expect(digestPluginDir(a)).toBe(viaLink)
    // 悬空的链接不进摘要;绕回自己上面一层的不再进去(不然是死循环),摘要照样算得出来,异步版算出来一样
    symlinkSync(join(outside, "no-such-dir"), join(a, "dangling"), "junction")
    expect(digestPluginDir(a)).toBe(viaLink)
    symlinkSync(a, join(a, "loop"), "junction")
    try {
      const withLoop = digestPluginDir(a)
      expect(withLoop).toMatch(/^[0-9a-f]{64}$/)
      expect(await digestPluginDirAsync(a)).toBe(withLoop)
    } finally {
      // 收尾时只删链接本身:afterAll 的 rmSync 不该碰到一个绕回自己的 junction
      for (const j of ["dangling", "loop"]) { try { removeLink(join(a, j)) } catch { /* 已经不在了 */ } }
    }
  })
})

describe("runner:摘要的异步版与许可的登记时机(评审意见 8、12)", () => {
  /** 一个把摘要卡在门口的函数:release() 之前不算完。模拟「插件目录大、进程退得比摘要快」。 */
  function gatedDigest() {
    let release = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const digest = async (dir: string) => { await gate; return digestPluginDir(dir) }
    return { digest, release: () => release() }
  }
  const waitConfirmable = async (state: Rec) => {
    for (let i = 0; i < 200 && !publicSandboxRun(state, state.cur).canConfirm; i++) await sleep(10)
    return publicSandboxRun(state, state.cur) as Rec
  }

  test("异步版和同步版算出来一样;同步版算的时候事件循环停着,异步版算的时候定时器照常跑", async () => {
    const a = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    tmpDirs.push(a)
    touch(join(a, "__init__.py"), "print(1)\n")
    for (let d = 0; d < 3; d++) for (let i = 0; i < 300; i++) touch(join(a, "pkg" + d, "m" + i + ".py"), `x = ${i}\n`.repeat(20))
    for (const f of ["__pycache__/x.cpython-311.pyc", "mod.pyc", ".git/config", "vendor/v.py"]) touch(join(a, ...f.split("/")))
    expect(await digestPluginDirAsync(a)).toBe(digestPluginDir(a))
    expect(await digestPluginDirAsync(join(a, "nope"))).toBe("")
    const ticksDuring = (work: () => Promise<unknown>) => new Promise<number>((resolve) => {
      let n = 0
      const t = setInterval(() => n++, 1)
      work().then(() => { clearInterval(t); resolve(n) }, () => { clearInterval(t); resolve(-1) })
    })
    expect(await ticksDuring(() => digestPluginDirAsync(a)), "异步版算摘要时事件循环要让出来").toBeGreaterThan(0)
    expect(await ticksDuring(() => Promise.resolve(digestPluginDir(a))), "同步版算摘要时事件循环是停的(所以正式接线不用它)").toBe(0)
  }, 30_000)

  test("进程退 20 的时候摘要还没算完:许可等摘要到了才登记;经异步入口带确认能换到 --yes", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const slow = gatedDigest()
    try {
      expect(start(shop, state, { entry: "case.exit20" }, { digest: slow.digest }).ok).toBe(true)
      const run1 = await waitEnd(state)
      expect(run1.exitCode).toBe(20)
      expect(run1.canConfirm, "摘要没到,许可不该先登记").toBe(false)
      // 用户手快:摘要还没到就点了「确认并重跑」—— 异步入口先等摘要,应答回来时许可已经在
      const pending = startSandboxRunAsync(state, { pluginRef: "ws:demo", entry: "case.exit20", stages: RUN_STAGES, confirmFor: run1.id }, shop.ctx()) as Promise<Rec>
      slow.release()
      const r = await pending
      expect(r.ok, r.error).toBe(true)
      expect(r.run.yesUsed).toBe(true)
      const run2 = await waitEnd(state)
      expect(run2.exitCode).toBe(0)
      expect(argvOf(state, "run").includes("--yes")).toBe(true)
    } finally {
      slow.release()
      await settle(state)
    }
  }, 90_000)

  test("摘要没算完就开始了下一次试运行:手里那张许可作废,摘要到了也不登记;算不出来(空串)的也不登记", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const slow = gatedDigest()
    try {
      expect(start(shop, state, { entry: "case.exit20" }, { digest: slow.digest }).ok).toBe(true)
      const run1 = await waitEnd(state)
      expect(run1.canConfirm).toBe(false)
      expect(start(shop, state, { entry: "case.ok" }).ok).toBe(true)
      await waitEnd(state)
      slow.release()
      await sleep(100)
      expect(state.grant, "旧的那张许可不能在新的一次开始之后冒出来").toBe(null)
      expect(publicSandboxRun(state, state.cur).canConfirm).toBe(false)
      // 许可已经没了:异步入口不算摘要,照 400
      const stale = await startSandboxRunAsync(state, { pluginRef: "ws:demo", entry: "case.exit20", stages: RUN_STAGES, confirmFor: run1.id }, shop.ctx()) as Rec
      expect(stale.ok).toBe(false)
      expect(stale.status).toBe(400)
      expect(stale.error).toContain("确认已失效")
      // 摘要算不出来(空串):退 20 也不登记 —— 不发一张没核过代码的许可
      expect(start(shop, state, { entry: "case.exit20" }, { digest: async () => "" }).ok).toBe(true)
      const run3 = await waitEnd(state)
      expect(run3.exitCode).toBe(20)
      for (let i = 0; i < 50 && state.cur._digest; i++) await sleep(10)
      expect(state.grant).toBe(null)
      expect(run3.canConfirm).toBe(false)
    } finally {
      slow.release()
      await settle(state)
    }
  }, 90_000)
})

describe("runner:探测与整行命令(方案 6.1)", () => {
  test("PATH 上找 uv:只认文件,找到给绝对路径", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    tmpDirs.push(dir)
    const bin = join(dir, "bin with space")
    const key = WIN ? "Path" : "PATH"
    expect(findOnPath("uv", { [key]: bin } as NodeJS.ProcessEnv)).toBe("")
    touch(join(bin, WIN ? "uv.exe" : "uv"))
    expect(findOnPath("uv", { [key]: `${dir}\\nope${WIN ? ";" : ":"}${bin}` } as NodeJS.ProcessEnv)).toBe(join(bin, WIN ? "uv.exe" : "uv"))
    expect(findOnPath("uv", {} as NodeJS.ProcessEnv)).toBe("")
  })

  test("probeSandboxEnv:解释器没有 venv、PATH 上没有 uv、.venv 不在", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    tmpDirs.push(dir)
    // 当前运行时不是 Python:-I -B -c 它跑不了,所以是 false
    const p = await probeSandboxEnv(process.execPath, join(dir, "sbx"), { Path: "", PATH: "" } as NodeJS.ProcessEnv)
    expect(p).toEqual({ pythonHasVenv: false, uvOnPath: false, venvExists: false })
    touch(join(dir, "sbx", ".venv", WIN ? "Scripts" : "bin", WIN ? "python.exe" : "python"))
    expect((await probeSandboxEnv(process.execPath, join(dir, "sbx"), {} as NodeJS.ProcessEnv)).venvExists).toBe(true)
  })

  test("整行命令:绝对路径、带空格也加引号;装不了依赖时 install 是空串", () => {
    const shop = makeShop()
    const paths = { python: join(shop.dir, "py dir", "python.exe"), script: shop.forgeScript, root: shop.root }
    const c = sandboxCommandLines(shop.workshopRoot, paths, { pythonHasVenv: false, uvOnPath: false })
    const py = `"${join(shop.dir, "py dir", "python.exe")}"`
    expect(c.doctor).toBe(`${py} "${shop.forgeScript}" doctor --root "${shop.root}"`)
    expect(c.install).toBe("")
    expect(c.pullForge).toContain("workbench")
    expect(c.pluginRm("demo")).toBe(`${py} "${shop.forgeScript}" plugin-rm --root "${shop.root}" --id "demo"`)
    expect(c.pluginRm("../x")).toBe("")
    // 单独跑一次干装载(forge 的第 0 步,F/SKILL.md:103):和 sandbox.py 同目录的 dry_load.py、插件目录、--root;没给插件目录是空串。
    // 解释器后面跟 -B:带 --root 时 dry_load.py 会 import 同目录的 sandbox 模块(dry_load.py:429-432),不带 -B 时 Python
    // 会往 forge 的脚本目录里写 __pycache__ —— 那是 forge 核对第 3 道要抓的多出来的文件(用户在自己的控制台里跑,
    // 没有面板给子进程的 PYTHONDONTWRITEBYTECODE)。别的整行命令跑的是 sandbox.py 本身,不带 -B
    const dry = join(dirname(shop.forgeScript), "dry_load.py")
    expect(c.dryLoad(join(shop.dir, "my plugin"))).toBe(`${py} -B "${dry}" "${join(shop.dir, "my plugin")}" --root "${shop.root}"`)
    expect(c.dryLoad("")).toBe("")
    for (const line of [c.doctor, c.pluginRm("demo")]) expect(line.startsWith(`${py} "${shop.forgeScript}" `)).toBe(true)
    const ok = sandboxCommandLines(shop.workshopRoot, paths, { pythonHasVenv: false, uvOnPath: true })
    expect(ok.install).toBe(`${py} "${shop.forgeScript}" install --root "${shop.root}"`)
    expect(ok.prepareExternal).toContain('--repo "<N.E.K.O 源码文件夹>"')
  })

  test("整行命令里的随包运行时按平台取:Windows 是 node.exe / bun.exe,Linux 没有扩展名;另一个平台的文件名不算数", () => {
    const shop = makeShop()
    const paths = { python: "python", script: shop.forgeScript, root: shop.root }
    const ext = WIN ? ".exe" : ""
    const pull = () => sandboxCommandLines(shop.workshopRoot, paths, null).pullForge
    const quoted = (rel: string) => `"${join(shop.workshopRoot, rel)}"`
    // 两个都不在:命令里写的是 _bin 下那一个的名字
    expect(pull().startsWith(quoted(join("_bin", "bun" + ext)))).toBe(true)
    // 只有另一个平台的文件在:不认(写死 .exe 的话 Linux 上拼出来的就是一条指向不存在文件的命令,反过来同理)
    touch(join(shop.workshopRoot, "_zcode", WIN ? "node" : "node.exe"))
    touch(join(shop.workshopRoot, "_bin", WIN ? "bun" : "bun.exe"))
    expect(pull().startsWith(quoted(join("_bin", "bun" + ext)))).toBe(true)
    expect(pull()).not.toContain(`${join("_zcode", WIN ? "node" : "node.exe")}"`)
    // 本平台的 bun 在:用它;_zcode 的 node 也在:优先 node
    touch(join(shop.workshopRoot, "_bin", "bun" + ext))
    expect(pull().startsWith(quoted(join("_bin", "bun" + ext)))).toBe(true)
    touch(join(shop.workshopRoot, "_zcode", "node" + ext))
    expect(pull().startsWith(quoted(join("_zcode", "node" + ext)))).toBe(true)
  })

  test("子进程环境变量:设三个、去一个,别的不动", () => {
    const env = sandboxChildEnv({ PATH: "x", PYTHONPATH: "leak", PYTHONUTF8: "0", OTHER: "1" } as NodeJS.ProcessEnv)
    expect(env).toEqual({ PATH: "x", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1", OTHER: "1" })
    expect("PYTHONPATH" in env).toBe(false)
  })
})

// ---------------------------------------------------------------- Linux 版:整组一起收(方案 6.6 在非 Windows 上的对应)

// case.tree 的孙进程是 detached 起的:Windows 上 taskkill /T 照样收得到;POSIX 上 detached 是另起一个会话,光给进程组发信号
// 到不了它 —— runner 先沿 /proc 的父子关系把后代收集齐再一起发信号,所以上面「停止本次试运行」「工坊退出时同步杀树」
// 那两条在 ubuntu 上同样要绿。这一组钉的是另一种形态,也是 forge 在 POSIX 上的真实起法:子进程**不带 detached**、和阶段进程
// 同一个进程组(sandbox.py:711-717 不加任何旗标),靠的是「阶段进程 detached 起 + 给整组发信号」。
// Windows 上这两条走原来的 taskkill /T,一样要绿 —— 顺手钉住那边的写法没被改坏。

/** 最小的假 forge:run 时发一条事件,再起一个不带 detached 的长命子进程,把两个 pid 写进 <ROOT>/fake-group.json,自己挂着。 */
const GROUP_FAKE = `
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
const SELF = fileURLToPath(import.meta.url)
const LIFE_MS = 60_000 // 用例没收住时也不长期占着进程
if (process.argv[2] === "kid") {
  setTimeout(() => process.exit(0), LIFE_MS)
} else {
  const root = process.argv[process.argv.indexOf("--root") + 1]
  const kid = spawn(process.execPath, [SELF, "kid"], { stdio: "ignore" })
  writeFileSync(join(root, "fake-group.json"), JSON.stringify({ parent: process.pid, kid: kid.pid }), "utf8")
  process.stdout.write(JSON.stringify({ schema: "neko-sandbox/run-event@1", step: "start", status: "ok" }) + "\\n")
  setTimeout(() => process.exit(0), LIFE_MS)
}
`

describe("runner:整组一起收(Linux 版;Windows 上仍是 taskkill /T)", () => {
  /** 等假脚本把子进程起好,返回 { parent, kid }。alive():还要不要继续等。 */
  const waitGroup = async (shop: Shop, alive: () => boolean): Promise<Rec> => {
    const file = join(shop.root, "fake-group.json")
    const deadline = Date.now() + 15_000
    while (!existsSync(file) && alive() && Date.now() < deadline) await sleep(25)
    expect(existsSync(file), "假脚本没把子进程起起来").toBe(true)
    return JSON.parse(readFileSync(file, "utf8")) as Rec
  }

  test("按 PID 停止:阶段进程和它拉起的子进程(同一个进程组)一起被收掉,记 stopped", async () => {
    const shop = makeShop({ forge: GROUP_FAKE })
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = start(shop, state)
    let pids: Rec = { parent: null, kid: null }
    try {
      expect(r.ok).toBe(true)
      pids = await waitGroup(shop, () => state.cur.alive)
      expect(r.run.pid).toBe(pids.parent)
      expect(pidAlive(pids.parent)).toBe(true)
      expect(pidAlive(pids.kid)).toBe(true)
      const res = (await stopSandboxRun(state, r.run.id)) as Rec
      expect(res).toEqual({ ok: true, stopped: true, pid: pids.parent, stopFailed: "" })
      const run = await waitEnd(state)
      expect(run.stopped).toBe(true)
      expect(run.timedOut).toBe(false)
      expect(run.stopFailed).toBe("")
      // 关键:子进程也不在了。非 Windows 上靠的是「阶段进程 detached 起 + 给整组发信号」,
      // 少任何一半都只会收掉阶段进程自己,子进程成了没人管的孤儿
      expect(await waitDead(pids.parent)).toBe(true)
      expect(await waitDead(pids.kid)).toBe(true)
    } finally {
      await settle(state, pids.parent, pids.kid)
    }
  }, 60_000)

  test("工坊进程退出时在 process.on(\"exit\") 里同步收掉整组:阶段进程与它的子进程都没了", async () => {
    const shop = makeShop({ forge: GROUP_FAKE })
    writePin(shop)
    makePlugin(shop.wsRoot)
    const hostFile = join(shop.dir, "fake-host.mjs")
    const goFile = join(shop.dir, "go-exit")
    // 最小的宿主:起 runner → 等测试放行 → process.exit()。退出门禁只有同步的份:那时事件循环已经不转了,
    // 非 Windows 上不能等「SIGTERM 后 3 秒再 SIGKILL」那个定时器,得当场把整组收掉
    const hostSrc = `
import { existsSync } from "node:fs"
import { createSandboxState, killSandboxTreeSync, startSandboxRun } from ${JSON.stringify(pathToFileURL(RUNNER).href)}
const [workshopRoot, corpusRoot, workspace, sandboxRoot, goFile] = process.argv.slice(2)
const state = createSandboxState()
process.on("exit", () => { killSandboxTreeSync(state) })
const r = startSandboxRun(state, { pluginRef: "ws:demo", entry: "case.group", stages: ["run"] }, {
  workshopRoot,
  config: { workspace, pythonPath: process.execPath, sandboxRoot },
  env: { ...process.env, NEKO_CORPUS_DIR: corpusRoot },
})
if (!r.ok) { process.stderr.write("START_FAILED " + r.error + "\\n"); process.exit(1) }
const tick = setInterval(() => {
  if (!existsSync(goFile)) return
  clearInterval(tick)
  process.exit(0)
}, 20)
`
    writeFileSync(hostFile, hostSrc, "utf8")

    const host = spawn(process.execPath, [hostFile, shop.workshopRoot, shop.corpusRoot, shop.wsRoot, shop.root, goFile],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let out = ""
    host.stdout.on("data", (b) => { out += b.toString() })
    host.stderr.on("data", (b) => { out += b.toString() })
    const hostClosed = new Promise((res) => host.on("close", res))
    let pids: Rec = { parent: null, kid: null }
    try {
      pids = await waitGroup(shop, () => host.exitCode === null)
      expect(host.exitCode).toBe(null)
      expect(pidAlive(pids.parent)).toBe(true)
      expect(pidAlive(pids.kid)).toBe(true)
      writeFileSync(goFile, "", "utf8")
      await hostClosed
      expect(host.exitCode, "宿主输出:" + out).toBe(0)
      expect(await waitDead(pids.parent)).toBe(true)
      expect(await waitDead(pids.kid)).toBe(true)
    } finally {
      if (host.exitCode === null) {
        try { host.kill() } catch { /* 已经没了 */ }
        await hostClosed
      }
      sweep(pids.parent, pids.kid)
    }
  }, 60_000)
})
