import { afterAll, describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { addLinkedProject, removeLinkedProject } from "../src/studio/projects.mjs"
import {
  ARGS_MAX_BYTES, checkSandboxForge, createSandboxState, digestPluginDir, digestPluginDirAsync, findOnPath, installSandboxSignalCleanup, killSandboxTreeSync,
  locateSandboxScript, normalizeSandboxArgs, pathsOverlap, pickSandboxIsolatedPorts, probeSandboxEnv, probeSandboxEnvSync, publicSandboxRun, quoteCmdArg,
  readForgePin, readPluginToml, readSandboxConfig, resolveSandboxPaths, sandboxArgKeys, sandboxChildEnv, sandboxCommandLines,
  sandboxRunSnapshot, startSandboxRun, startSandboxRunAsync, startSandboxServiceOp, stopSandboxRun,
} from "../src/studio/sandbox-runner.mjs"
import {
  applySandboxLine, createSandboxState as createSandboxEventState, judgeSandboxServiceOp, SANDBOX_ARG_MASK,
  SANDBOX_HISTORY_REASON_HELD, sandboxQuoteCmdArg,
} from "../src/studio/sandbox-events.mjs"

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
// 启停沙箱服务(二期,方案 9.4:启动、停止、重启)在下面「启停沙箱服务」那一组里:同一套起进程、切行、杀树,记录放在 state.svc。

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

/** 等后端把这次退 20 的许可登记上,返回那时候的进程状态。不带确认的那一次,插件源码摘要是和进程同时在后台算的
 *  (sandbox-runner.mjs 的 startDigest):进程退得比摘要快的时候,许可要等摘要到了才登记(settleGrant),刚结束那一刻
 *  canConfirm 还是假 —— 设计如此。平常摘要早就算完,这一步等不到一轮;等太久就是真没登记上,后面的断言会红。
 *  「断言手里有许可」之前都要先过它,不然就是在赌摘要比进程快 */
async function waitConfirmable(state: Rec, ms = 15_000): Promise<Rec> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline && !(publicSandboxRun(state, state.cur) as Rec).canConfirm) await sleep(10)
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

/** 真实 N.E.K.O 的默认端口(至少这六个):隔离端口绝不能落在它们上面。 */
const REAL_NEKO_PORTS = [48962, 48911, 48912, 48915, 48914, 48916]
const ISOLATED_PORT_KEYS = [
  "NEKO_ZMQ_AGENT_PUSH_PORT", "NEKO_MAIN_SERVER_PORT", "NEKO_MEMORY_SERVER_PORT", "NEKO_TOOL_SERVER_PORT",
] as const

/** 隔离端口值必须是 1-65535 的整数数字串,避开真实 N.E.K.O 的默认端口(48962/48911/48912/48915/48914/48916)。返回数值。 */
function isolatedPortValueOf(v: unknown, label: string): number {
  expect(typeof v, label + " 应当是数字串").toBe("string")
  expect(/^\d+$/.test(String(v)), label + " 应当是纯数字").toBe(true)
  const n = Number(v)
  expect(Number.isInteger(n), label + " 应当是整数").toBe(true)
  expect(n, label).toBeGreaterThanOrEqual(1)
  expect(n, label).toBeLessThanOrEqual(65535)
  for (const p of REAL_NEKO_PORTS) {
    expect(n, label + " 不能是真实 N.E.K.O 的端口 " + p).not.toBe(p)
  }
  return n
}

/** 子进程环境(假 forge 在事件里记下的 env)里的四个隔离端口:都在、合法、两两互不相同。 */
function isolatedPortsOf(env: Rec): { push: number; main: number; memory: number; tool: number } {
  const push = isolatedPortValueOf(env.NEKO_ZMQ_AGENT_PUSH_PORT, "NEKO_ZMQ_AGENT_PUSH_PORT")
  const main = isolatedPortValueOf(env.NEKO_MAIN_SERVER_PORT, "NEKO_MAIN_SERVER_PORT")
  const memory = isolatedPortValueOf(env.NEKO_MEMORY_SERVER_PORT, "NEKO_MEMORY_SERVER_PORT")
  const tool = isolatedPortValueOf(env.NEKO_TOOL_SERVER_PORT, "NEKO_TOOL_SERVER_PORT")
  const ports = { push, main, memory, tool }
  const entries = Object.entries(ports)
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      expect(entries[i][1], `${entries[i][0]} 与 ${entries[j][0]} 必须互不相同`).not.toBe(entries[j][1])
    }
  }
  return ports
}

/** 这个端口此刻能不能在 127.0.0.1 上绑上(用来核「挑出来的是当前空闲端口」)。 */
function canBindLoopback(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer()
    srv.once("error", () => resolve(false))
    srv.listen({ host: "127.0.0.1", port, exclusive: true }, () => srv.close(() => resolve(true)))
  })
}

/** 用例自己的兜底:断言失败时也不留进程。只对用例记下的 pid 动手。 */
function sweep(...pids: unknown[]) {
  for (const p of pids) {
    if (!pidAlive(p)) continue
    if (WIN) spawnSync("taskkill", ["/PID", String(p), "/T", "/F"], { stdio: "ignore" })
    else { try { process.kill(p as number, "SIGKILL") } catch { /* 已经没了 */ } }
  }
}

/** 找本机 Python 解释器(只给 Windows 上造「假 python」前缀用;不连任何服务)。测试脚本会设 WB_TEST_PYTHON。 */
function findRealPython(): string {
  const fromEnv = process.env.WB_TEST_PYTHON
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const besideRuntime = join(dirname(dirname(process.execPath)), "_py", WIN ? "python.exe" : "python3")
  if (existsSync(besideRuntime)) return besideRuntime
  for (const d of String(process.env.PATH || "").split(WIN ? ";" : ":")) {
    if (!d) continue
    for (const name of WIN ? ["python.exe"] : ["python3", "python"]) {
      const p = join(d, name)
      if (existsSync(p)) return p
    }
  }
  throw new Error("找不到本机 Python 解释器:请设置 WB_TEST_PYTHON(测试环境脚本会设)")
}

/** 造一个「假 python」:被 probe 以 -I -B -c "import venv, ensurepip" 调起时,把收到的环境写成 JSON 再退 0。
 *  Windows 上 spawn 不能直接跑 .cmd,所以用真 python 的解释器目录拼一个极小的假前缀(硬链接 python.exe/dll +
 *  pythonXY._pth 把假 Lib 排在最前,里面放假 venv.py);POSIX 上直接写一个可执行 sh 脚本。
 *  只用本机运行时/本地临时目录,不连网络、不连真实 N.E.K.O。 */
function makeFakePython(dir: string): { python: string; outFile: string; readEnv: () => Rec } {
  const pyDir = join(dir, "fake-python")
  mkdirSync(pyDir, { recursive: true })
  const outFile = join(dir, "probe-env.json")
  const readEnv = () => JSON.parse(readFileSync(outFile, "utf8")).env as Rec
  if (WIN) {
    const real = findRealPython()
    const home = dirname(real)
    const libDir = join(pyDir, "Lib")
    mkdirSync(libDir, { recursive: true })
    const linkOrCopy = (src: string, dst: string) => {
      try { linkSync(src, dst) } catch { copyFileSync(src, dst) }
    }
    linkOrCopy(real, join(pyDir, "python.exe"))
    let tag = ""
    for (const f of readdirSync(home)) {
      if (!/^python\d+\.dll$/i.test(f)) continue
      linkOrCopy(join(home, f), join(pyDir, f))
      const m = /^(python\d+)\.dll$/i.exec(f)
      if (m && m[1].length > "python3".length) tag = m[1].toLowerCase()
    }
    expect(tag, "没在 Python 解释器目录里找到 python3xx.dll").not.toBe("")
    const pth = [libDir, join(home, tag + ".zip"), join(home, "DLLs"), join(home, "Lib"), home, join(home, "Lib", "site-packages")]
    writeFileSync(join(pyDir, tag + "._pth"), pth.join("\n") + "\n", "utf8")
    const pyCode = [
      "import json, os, sys",
      `with open(${JSON.stringify(outFile)}, "w", encoding="utf-8") as f:`,
      '    json.dump({"argv": sys.argv, "env": dict(os.environ)}, f)',
      "raise SystemExit(0)",
      "",
    ].join("\n")
    writeFileSync(join(libDir, "venv.py"), pyCode, "utf8")
    writeFileSync(join(libDir, "ensurepip.py"), "x = 1\n", "utf8")
    return { python: join(pyDir, "python.exe"), outFile, readEnv }
  }
  const writer = join(pyDir, "record.mjs")
  writeFileSync(writer,
    `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(outFile)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }), "utf8")\n`,
    "utf8")
  const script = join(pyDir, "python")
  writeFileSync(script, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(writer)} "$@"\n`, "utf8")
  chmodSync(script, 0o755)
  return { python: script, outFile, readEnv }
}

/** 环境变量的键按大写归一(Windows 的 os.environ 会大写键名;POSIX 上保留原键名)。 */
function upperEnv(env: Rec): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env || {})) out[k.toUpperCase()] = String(v)
  return out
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

// ---- 启停沙箱服务(二期,方案 9.4) ----

/** 发一次启停(启动 / 停止 / 重启沙箱服务)。action 故意不限类型:用例要核「不认识的动作」怎么回。 */
function startOp(shop: Shop, state: Rec, action: unknown, extra: Record<string, unknown> = {}) {
  return startSandboxServiceOp(state, action, shop.ctx(extra)) as Rec
}

/** 等到这次启停结束,返回给页面的操作对象。 */
async function waitOpEnd(state: Rec, ms = 20_000): Promise<Rec> {
  const deadline = Date.now() + ms
  while (state.svc && state.svc.alive && Date.now() < deadline) await sleep(25)
  return publicSandboxRun(state, state.svc) as Rec
}

/** 这次启停的事件行原文(可以只取某个阶段的)。 */
const opTexts = (state: Rec, stage?: string) =>
  ((state.svc ? state.svc.lines : []) as Rec[]).filter((l) => !stage || l.stage === stage).map((l) => l.text as string)

/** 像页面那样把这次启停的行喂进一个事件状态,再下结论(结论的规矩在共享模块里,这里拿同一个函数算)。 */
function opVerdict(state: Rec) {
  const st = createSandboxEventState()
  for (const line of (state.svc ? state.svc.lines : []) as Rec[]) applySandboxLine(st, line.text, line.stage, line.n)
  return judgeSandboxServiceOp(st, publicSandboxRun(state, state.svc))
}

/** 收掉一次还在跑的启停:先走 runner 的停止,再同步杀树,最后按 pid 兜底。 */
async function settleOp(state: Rec) {
  const op = state.svc
  const pid = op ? op.pid : null
  if (op && op.alive) await stopSandboxRun(state, op.id).catch(() => {})
  killSandboxTreeSync(state)
  sweep(pid)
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

  test("环境变量:PYTHONUTF8 / PYTHONIOENCODING / PYTHONDONTWRITEBYTECODE 设上,PYTHONPATH 去掉,四个宿主端口换成隔离端口(覆盖父环境里的 48962/48911/48912/48915)", async () => {
    const shop = makeShop({ forge: FOUR_PORT_FAKE })
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    // 父环境故意带着真实 N.E.K.O 的默认端口:子进程拿到的必须是另外挑的空闲端口,不能原样继承
    const env = {
      ...(shop.ctx().env as Rec),
      NEKO_ZMQ_AGENT_PUSH_PORT: "48962", NEKO_MAIN_SERVER_PORT: "48911",
      NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
    }
    const r = start(shop, state, {}, { env })
    try {
      expect(r.ok).toBe(true)
      await waitEnd(state)
      const got = JSON.parse(textsOf(state).at(-1)!).data.env as Rec
      // 改期望的理由:阶段 2 起 sandboxChildEnv 在原有 push/main 之外还要带 NEKO_MEMORY_SERVER_PORT / NEKO_TOOL_SERVER_PORT
      // (假 forge 夹具 FOUR_PORT_FAKE 记下这四个端口与原来那九个键);断言强度不放宽:四个端口先逐条核
      // (存在、合法、两两互不相同、不是六个真实 N.E.K.O 默认端口),剩下九个键仍做整对象全等。
      const ports = isolatedPortsOf(got)
      expect(ports.push).not.toBe(48962)
      expect(ports.main).not.toBe(48911)
      expect(ports.memory).not.toBe(48912)
      expect(ports.tool).not.toBe(48915)
      // 除四个隔离端口外,其余键和以前逐字一致(白名单 + PYTHON* 三项 + PYTHONPATH: null 这个抽样槽 + 阶段 5 的五个密钥抽样键)
      const { NEKO_ZMQ_AGENT_PUSH_PORT: _push, NEKO_MAIN_SERVER_PORT: _main, NEKO_MEMORY_SERVER_PORT: _memory, NEKO_TOOL_SERVER_PORT: _tool, ...rest } = got
      expect(rest).toEqual({
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONPATH: null,
        OPENAI_API_KEY: null,
        ZCODE_OFFICIAL_ENDPOINT_TOKEN: null,
        GITHUB_TOKEN: null,
        GH_TOKEN: null,
        NEKO_API_TOKEN: null,
      })
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("试运行路径密钥隔离(阶段 5):父环境里的假 API key / token 不传给子进程(试运行、异步入口、启停 start 都一样),事件行、stderr、公开快照与运行历史里也没有这些假值", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    touch(join(shop.root, "config.json"), JSON.stringify({ mode: "cloned" }))
    const state = createSandboxState()
    // 短假值(不是真 key 的形状、不拼长串):父进程环境里有,子进程环境里一个都不该有
    const FAKE_SECRETS = {
      OPENAI_API_KEY: "sk-fake-123",
      ZCODE_OFFICIAL_ENDPOINT_TOKEN: "fake-token-123",
      GITHUB_TOKEN: "fake-gh-123",
      GH_TOKEN: "fake-gh-456",
      NEKO_API_TOKEN: "fake-neko-123",
    }
    const SECRET_VALUES = Object.values(FAKE_SECRETS)
    const parentEnv = { ...(shop.ctx().env as Rec), ...FAKE_SECRETS }
    const envClean = (label: string, env: Rec) => {
      for (const k of Object.keys(FAKE_SECRETS)) expect(env[k], `${label}:子进程环境里的 ${k} 不该有值`).toBe(null)
    }
    const noSecrets = (label: string, text: string) => {
      for (const v of SECRET_VALUES) expect(text, `${label} 里不该有假密钥 ${v}`).not.toContain(v)
    }
    try {
      // 1) 同步入口 startSandboxRun
      const r = start(shop, state, { entry: "case.ok" }, { env: parentEnv })
      expect(r.ok, r.error).toBe(true)
      await waitEnd(state)
      envClean("startSandboxRun", JSON.parse(textsOf(state).at(-1)!).data.env as Rec)
      noSecrets("startSandboxRun 事件行", textsOf(state).join("\n"))
      noSecrets("startSandboxRun stderr", String(state.cur.stderrTail || ""))
      noSecrets("startSandboxRun 公开快照", JSON.stringify(sandboxRunSnapshot(state, state.cur.id)))
      noSecrets("startSandboxRun 运行历史", JSON.stringify(state.history))
      // 2) 异步入口 startSandboxRunAsync(工坊路由走的就是它)
      const r2 = await startSandboxRunAsync(state, { pluginRef: "ws:demo", entry: "case.ok", stages: RUN_STAGES }, shop.ctx({ env: parentEnv })) as Rec
      expect(r2.ok, r2.error).toBe(true)
      await waitEnd(state)
      envClean("startSandboxRunAsync", JSON.parse(textsOf(state).at(-1)!).data.env as Rec)
      noSecrets("startSandboxRunAsync 事件行", textsOf(state).join("\n"))
      noSecrets("startSandboxRunAsync 公开快照", JSON.stringify(sandboxRunSnapshot(state, state.cur.id)))
      // 3) 启停沙箱服务的 start 路径(startSandboxServiceOp):同样只拿到白名单环境
      const op = startOp(shop, state, "start", { env: parentEnv }) as Rec
      expect(op.ok, op.error).toBe(true)
      const opRun = await waitOpEnd(state)
      expect(opRun.exitCode).toBe(0)
      envClean("startSandboxServiceOp start", JSON.parse(opTexts(state).at(-1)!).data.env as Rec)
      noSecrets("startSandboxServiceOp 事件行", opTexts(state).join("\n"))
      noSecrets("startSandboxServiceOp 公开快照", JSON.stringify(sandboxRunSnapshot(state, state.svc.id)))
    } finally {
      await settleOp(state)
      await settle(state)
    }
  }, 90_000)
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

  test("沙箱里已有的插件:只给 run 时只跑 run,run 的参数就是插件 id;给它配 plugin-add 会被拒", async () => {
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

  test("沙箱里已有的插件:stop → run 是合法链,先停服务再 run;只给 [\"stop\"] 或给 ws: 传 [\"stop\",\"run\"] 都被拒", async () => {
    const shop = makeShop()
    writePin(shop)
    makeSandboxPlugin(shop)
    makePlugin(shop.wsRoot)
    touch(join(shop.root, "sandbox.json"), JSON.stringify({ pid: 4242, port: 43117 }))
    const state = createSandboxState()
    // 只停不跑:阶段链最后必须是 run
    const onlyStop = start(shop, state, { pluginRef: "sb:demo", stages: ["stop"] })
    expect(onlyStop.ok).toBe(false)
    expect(onlyStop.status).toBe(400)
    expect(onlyStop.error).toContain("最后一个必须是 run")
    // 工作区插件只停服务、不放进沙箱:仍拒
    const wsStopOnly = start(shop, state, { pluginRef: "ws:demo", stages: ["stop", "run"] })
    expect(wsStopOnly.ok).toBe(false)
    expect(wsStopOnly.status).toBe(400)
    expect(wsStopOnly.error).toContain("停止沙箱服务")
    expect(state.cur).toBe(null)
    // sb: 的 stop → run:stop 先执行、确认停掉后 sandbox.json 没了,再 run
    const r = start(shop, state, { pluginRef: "sb:demo", entry: "case.ok", stages: ["stop", "run"] })
    try {
      expect(r.ok, r.error).toBe(true)
      const run = await waitEnd(state)
      expect(run.exitCode).toBe(0)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["stop", "run"])
      expect(argvOf(state, "stop")).toEqual(["stop", "--root", shop.root, "--json"])
      expect(argvOf(state, "run").slice(0, 3)).toEqual(["run", "demo", "case.ok"])
      expect(existsSync(join(shop.root, "sandbox.json")), "stop 确认停掉后删了状态文件").toBe(false)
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

  test("sb: 的 stop 退 2:没有 run 阶段,事件里带着 forge 的原因", async () => {
    const shop = makeShop()
    writePin(shop)
    makeSandboxPlugin(shop)
    touch(join(shop.root, "sandbox.json"), "{}")
    touch(join(shop.root, "stop-fail"))
    const state = createSandboxState()
    const r = start(shop, state, { pluginRef: "sb:demo", entry: "case.ok", stages: ["stop", "run"] })
    try {
      expect(r.ok, r.error).toBe(true)
      const run = await waitEnd(state)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["stop"])
      expect(run.exitCode).toBe(2)
      expect(run.stage).toBe("stop")
      expect(run.stageAborted).toBe("")
      expect(run.alive).toBe(false)
      expect(JSON.parse(textsOf(state, "stop")[0]).detail).toContain("pid 不是数字")
      expect(textsOf(state, "run")).toEqual([])
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("sb: 的 stop 退 0 但没确认停掉:sandbox.json 还在,stageAborted=「没确认停掉」,不起 run", async () => {
    const shop = makeShop()
    writePin(shop)
    makeSandboxPlugin(shop)
    touch(join(shop.root, "sandbox.json"), "{}")
    touch(join(shop.root, "stop-noconfirm"))
    const state = createSandboxState()
    const r = start(shop, state, { pluginRef: "sb:demo", entry: "case.ok", stages: ["stop", "run"] })
    try {
      expect(r.ok, r.error).toBe(true)
      const run = await waitEnd(state)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["stop"])
      expect(run.exitCode).toBe(0)
      expect(run.stage).toBe("stop")
      expect(run.stageAborted).toBe("没确认停掉")
      expect(run.alive).toBe(false)
      expect(existsSync(join(shop.root, "sandbox.json"))).toBe(true)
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
      expect((await waitConfirmable(state)).canConfirm).toBe(true)

      // 不带 confirmFor:照旧退 20、没有 --yes
      const second = start(shop, state, { entry: "case.exit20" })
      expect(second.run.canConfirm).toBe(false) // 开始新的一次,手里那张许可作废
      const run2 = await waitEnd(state)
      expect(run2.exitCode).toBe(20)
      expect(hasYes(state)).toBe(false)
      expect((await waitConfirmable(state)).canConfirm).toBe(true)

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
      expect((await waitConfirmable(state)).canConfirm).toBe(true)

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
      expect((await waitConfirmable(state)).canConfirm).toBe(true)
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
      // 许可登记上了(摘要算完了)再改插件:许可里记的是改之前的摘要
      expect((await waitConfirmable(state)).canConfirm).toBe(true)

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
      expect((await waitConfirmable(state)).canConfirm).toBe(true)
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
      expect((await waitConfirmable(state)).canConfirm).toBe(true)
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

// ---------------------------------------------------------------- 运行历史(二期,方案 9.1)

describe("runner:运行历史(二期,方案 9.1)", () => {
  /** 摘要的键,先后钉住(和 test/sandbox-events.test.ts 的 SUMMARY_KEYS 是同一张单子) */
  const KEYS = [
    "id", "startedAt", "endedAt", "verdict", "label", "icon", "tone",
    "exitCode", "status", "attribution", "reason", "hostStatus", "http", "canceled", "procExitCode",
    "stepStatus", "stepState", "loadMode", "logPath", "artifactDir",
    "pluginRef", "pluginId", "entry", "argKeys", "argKeysMore", "timeoutSec", "yesUsed", "overflow", "droppedLines",
  ]
  const ARG_SECRET = "参数哨兵-不要进历史"
  const failLines = (logs: string[]) => logs.filter((m) => m.includes("提取运行摘要失败"))

  /** 等到许可登记上(退 20 的那一次:源码摘要在后台算,算完才登记) */
  async function waitGrant(state: Rec, ms = 8000) {
    const deadline = Date.now() + ms
    while (!state.grant && Date.now() < deadline) await sleep(20)
    return state.grant
  }

  test("跑完一次就多一条:id 是这次 runId、结论是跑通了;再跑一次是两条、新的在前;带参数时只记键名、按书写顺序(纯数字的键也不跑前)", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const logs: string[] = []
    try {
      expect(state.history).toEqual([])
      // 参数里故意混着纯数字的键:JSON 解析会把它们提到最前、按数值排(Object.keys 给的是 1、2、10、text、n),历史里要照书写的先后
      const NUM_SECRET = ["数值甲", "数值乙", "数值丙"]
      const first = start(shop, state, { entry: "case.ok", argsText: `{"text": "${ARG_SECRET}", "n": 1, "2": "${NUM_SECRET[0]}", "10": "${NUM_SECRET[1]}", "1": "${NUM_SECRET[2]}"}` }, { log: (m: string) => logs.push(m) })
      expect(first.ok).toBe(true)
      expect(state.history, "进程还没结束:这一条还没记").toEqual([])
      const run1 = await waitEnd(state)
      expect(state.history).toHaveLength(1)
      expect(Object.keys(state.history[0])).toEqual(KEYS)
      // 假脚本的七步事件都不带 data、总结事件只带命令行与环境:所以事件里那一组(归因、原因标签……)都是 null
      expect(state.history[0]).toEqual({
        id: run1.id, startedAt: run1.startedAt, endedAt: run1.endedAt,
        verdict: "passed", label: "跑通了", icon: "✅", tone: "ok",
        exitCode: 0, status: "ok", attribution: null, reason: null, hostStatus: null, http: null, canceled: null, procExitCode: 0,
        stepStatus: ["ok", "ok", "ok", "ok", "ok", "ok", "ok"],
        stepState: ["passed", "passed", "passed", "passed", "passed", "passed", "passed"],
        loadMode: "unknown", logPath: null, artifactDir: null,
        pluginRef: "ws:demo", pluginId: "demo", entry: "case.ok",
        argKeys: ["text", "n", "2", "10", "1"], argKeysMore: 0, timeoutSec: 60, yesUsed: false, overflow: false, droppedLines: 0,
      })
      // 日志只写「已记入运行历史」加 runId
      expect(logs.filter((m) => m.includes("运行历史"))).toEqual([`[sandbox] 已记入运行历史 ${run1.id}`])
      const all = logs.join("\n")
      expect(all).not.toContain(ARG_SECRET)
      for (const v of NUM_SECRET) expect(all, "参数的值不进日志").not.toContain(v)
      expect(all).not.toContain("run-event@")

      // 再跑一次:两条,新的在前
      const second = start(shop, state, { entry: "case.exit3" })
      expect(second.ok).toBe(true)
      const run2 = await waitEnd(state)
      expect(state.history.map((x) => x.id)).toEqual([run2.id, run1.id])
      // 没带参数的那一次:键名是 null(和「带了参数、是空对象」的 [] 分开说,总审查意见第 17 条)
      expect(state.history[0]).toMatchObject({ verdict: "incomplete", label: "事件流没走完", tone: "dashed", exitCode: null, procExitCode: 3, argKeys: null, argKeysMore: 0 })
      expect(state.history[1].id).toBe(run1.id) // 前一条没被动过
    } finally {
      await settle(state)
    }
  }, 90_000)

  test("历史里只有白名单:假脚本塞进事件的命令行和环境变量不进历史,沙箱根的路径也不进", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      const r = start(shop, state, { entry: "case.exit20", argsText: `{"text": "${ARG_SECRET}"}` })
      expect(r.ok).toBe(true)
      await waitEnd(state)
      // 前提:事件行里确实有这些东西(否则下面的「不含」是空过)。路径在事件的 JSON 里是转义过的,所以解析出来比
      const data = JSON.parse(textsOf(state).at(-1)!).data as Rec
      expect(data.argv).toEqual(expect.any(Array))
      expect(data.cwd).toBe(shop.root)
      expect(data.argv).toContain(shop.root)
      expect(data.script).toContain("sandbox.py")
      expect(data.script.startsWith(shop.dir)).toBe(true)
      expect(data.argv.join(" ")).toContain(ARG_SECRET) // 命令行里带着参数原文
      expect(data.risks).toEqual(["写盘", "联网"])
      expect(data.scanned).toBe(true)
      expect(data.env.PYTHONUTF8).toBe("1")
      const text = JSON.stringify(state.history)
      expect(state.history).toHaveLength(1)
      expect(Object.keys(state.history[0])).toEqual(KEYS)
      // 参数的键名(text)在记录里,是应当的;参数的值、别的一切都不在
      for (const bad of ["argv", "cwd", "PYTHONUTF8", "PYTHONIOENCODING", "PYTHONDONTWRITEBYTECODE", "PYTHONPATH", "script", shop.root, shop.dir,
        "sandbox.py", "写盘", "联网", "scanned", "risks", "run-event@", '"step"', ARG_SECRET, "参数哨兵"]) {
        expect(text, `历史里不该有:${bad}`).not.toContain(bad)
      }
      // 退 20 这一条本身记对了:结论是等你确认、退出码 20;参数只记了键名
      expect(state.history[0]).toMatchObject({ verdict: "confirm_required", tone: "warn", icon: "✋", exitCode: 20, procExitCode: 20, argKeys: ["text"], argKeysMore: 0 })
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("原因标签记进历史之前过一遍换参数值(总审查意见第 18 条):标签是宿主回的原值(forge 转成大写后当标签用),插件把入口参数拼了进去 —— 整个参数值(连转成大写的写法)换成 <参数已略去>;只是参数值中间一段的半截换不掉,整条原文不记、写 SANDBOX_HISTORY_REASON_HELD;日志里也没有参数值", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const logs: string[] = []
    const SECRET = "参数哨兵-abcd-efgh-不要进历史"
    const up = SECRET.toUpperCase()
    const PART = SECRET.slice(4, 18) // 假脚本的 reasonpart 取的那一段
    try {
      expect(PART.length).toBe(14)
      expect(start(shop, state, { entry: "case.reasonecho", argsText: `{"text": "${SECRET}"}` }, { log: (m: string) => logs.push(m) }).ok).toBe(true)
      const run1 = await waitEnd(state)
      // 前提:事件里的原因标签确实带着参数值(forge 把宿主回的 error.code 转成大写之后的样子),下面那句「不含」才不是空过
      const ev = JSON.parse(textsOf(state).at(-1)!) as Rec
      expect((ev.data as Rec).reason).toBe(up)
      expect(state.history).toHaveLength(1)
      expect(Object.keys(state.history[0])).toEqual(KEYS)
      expect(state.history[0]).toMatchObject({
        id: run1.id, verdict: "failed", exitCode: 10, attribution: "plugin", reason: SANDBOX_ARG_MASK, argKeys: ["text"], argKeysMore: 0,
      })
      const first = JSON.stringify(state.history)
      for (const bad of [SECRET, up, "参数哨兵", "不要进历史"]) expect(first, `历史里不该有:${bad}`).not.toContain(bad)

      // 半截:标签只是参数值中间的 14 个字,和哪条写法都不逐字相同、换不掉 —— 整条原文不记,写那一句占位
      expect(start(shop, state, { entry: "case.reasonpart", argsText: `{"text": "${SECRET}"}` }, { log: (m: string) => logs.push(m) }).ok).toBe(true)
      const run2 = await waitEnd(state)
      const ev2 = JSON.parse(textsOf(state).at(-1)!) as Rec
      expect((ev2.data as Rec).reason).toBe(PART)
      expect(state.history.map((x) => x.id)).toEqual([run2.id, run1.id])
      expect(Object.keys(state.history[0])).toEqual(KEYS)
      expect(state.history[0]).toMatchObject({ verdict: "failed", exitCode: 10, attribution: "plugin", reason: SANDBOX_HISTORY_REASON_HELD, argKeys: ["text"], argKeysMore: 0 })
      const text = JSON.stringify(state.history)
      for (const bad of [PART, SECRET, up, "参数哨兵"]) expect(text, `历史里不该有:${bad}`).not.toContain(bad)
      // 日志:每次只有那一句「已记入运行历史」加 runId,参数值的任何一段都不在
      expect(logs.filter((m) => m.includes("运行历史"))).toEqual([`[sandbox] 已记入运行历史 ${run1.id}`, `[sandbox] 已记入运行历史 ${run2.id}`])
      const all = logs.join("\n")
      for (const bad of [PART, SECRET, up, "参数哨兵"]) expect(all, "参数的值不进日志").not.toContain(bad)
    } finally {
      await settle(state)
    }
  }, 90_000)

  test("脚本没起来的那一次也有一条:结论是「沙箱脚本没起来」,七步都没收到事件", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const r = noPython(shop, state, RUN_STAGES)
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.spawnError).toBe("ENOENT")
      expect(state.history).toHaveLength(1)
      expect(Object.keys(state.history[0])).toEqual(KEYS)
      expect(state.history[0]).toMatchObject({
        id: run.id, verdict: "spawn_failed", label: "沙箱脚本没起来", icon: "🚫", tone: "dashed",
        exitCode: null, procExitCode: null, stepStatus: Array(7).fill(null), endedAt: run.endedAt,
      })
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("历史满了(50 条)再记一条:最旧的被挤掉,还是 50 条、新的在前", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    // 历史是新的在前:old0 最新、old49 最旧
    state.history = Array.from({ length: 50 }, (_, i) => ({ id: `old${i}` }))
    try {
      expect(start(shop, state).ok).toBe(true)
      const run = await waitEnd(state)
      expect(state.history).toHaveLength(50)
      expect(state.history[0].id).toBe(run.id)
      expect(state.history[1].id).toBe("old0")
      expect(state.history[49].id).toBe("old48")
      expect(state.history.some((x) => x.id === "old49"), "最旧的那条被挤掉").toBe(false)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("提取失败不带崩工坊:只把 state.history 设成不可写 → 试运行照常结束,只多一句不带内容的日志,历史还是原来那个空数组", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const logs: string[] = []
    // start() 一返回(同一个同步段里,子进程还来不及结束)就把 history 这一个属性设成不可写。
    // 不能冻整个状态对象:startSandboxRun() 一开始就要往 state.cur、state.grant 上赋值,冻了试运行根本起不来
    const r = start(shop, state, { entry: "case.ok" }, { log: (m: string) => logs.push(m) })
    const empty = state.history
    Object.defineProperty(state, "history", { writable: false })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      // 走到这儿用例进程还活着:finishRun() 里那句赋值抛的错被接住了,没把进程带下去
      expect(run.alive).toBe(false)
      expect(run.endedAt).toBeGreaterThan(0)
      expect(run.exitCode).toBe(0)
      // 记历史是给 state.history 赋一个新数组:不可写就抛错。要是在原来的数组上头插,这里改得动、也不抛错,下面的断言就红
      expect(state.history).toBe(empty)
      expect(state.history).toHaveLength(0)
      // 只多一句「提取运行摘要失败:<错误类型>」:别的一个字都不写
      expect(failLines(logs)).toHaveLength(1)
      expect(failLines(logs)[0]).toMatch(/^\[sandbox\] 提取运行摘要失败:[A-Za-z]{1,40}$/)
      expect(logs.some((m) => m.includes("已记入运行历史"))).toBe(false)
      const line = failLines(logs)[0]
      for (const raw of textsOf(state)) {
        expect(raw).toContain("run-event@")
        const ev = JSON.parse(raw) as Rec
        for (const frag of ["run-event@", '"step"', ev.step, String(ev.ts), "case.ok", '"data"', "duration_ms"]) expect(line).not.toContain(frag)
      }
      // 前面的阶段日志照旧都在
      expect(logs.some((m) => m.includes("阶段 run 开始"))).toBe(true)
      expect(logs.some((m) => m.includes("exit=0"))).toBe(true)
    } finally {
      await settle(state)
      Object.defineProperty(state, "history", { writable: true })
    }
  }, 60_000)

  test("提取失败也不影响登记许可:退 20 的那一次历史写不进去,许可照样登记(canConfirm 为真)", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const logs: string[] = []
    const r = start(shop, state, { entry: "case.exit20" }, { log: (m: string) => logs.push(m) })
    Object.defineProperty(state, "history", { writable: false })
    try {
      expect(r.ok).toBe(true)
      const run = await waitEnd(state)
      expect(run.exitCode).toBe(20)
      expect(run.alive).toBe(false)
      expect(state.history).toHaveLength(0)
      expect(failLines(logs)).toHaveLength(1)
      // 登记许可那一段排在记历史之前:赋值抛错影响不到它
      expect(await waitGrant(state)).toMatchObject({ forRunId: run.id, pluginRef: "ws:demo", entry: "case.exit20" })
      expect(publicSandboxRun(state, state.cur).canConfirm).toBe(true)
      expect(sandboxRunSnapshot(state, run.id)).toMatchObject({ ok: true, run: { canConfirm: true } })
    } finally {
      await settle(state)
      Object.defineProperty(state, "history", { writable: true })
    }
  }, 60_000)

  test("参数的键名(sandboxArgKeys):最外层的键、按书写顺序(纯数字的键不跑前);不是 JSON 对象就是空数组", () => {
    expect(sandboxArgKeys('{"text": "你好"}')).toEqual(["text"])
    expect(sandboxArgKeys('{"b": 1, "a": {"c": [1, {"d": 2}]}}')).toEqual(["b", "a"]) // 只取最外层
    // 纯数字的键:JSON 解析会把它们提到最前、按数值排(前提,拿 Object.keys 对照);这儿照原文里出现的先后
    const numeric = '{"b": 1, "2": 2, "a": 3, "10": 4, "1": 5}'
    expect(Object.keys(JSON.parse(numeric))).toEqual(["1", "2", "10", "b", "a"])
    expect(sandboxArgKeys(numeric)).toEqual(["b", "2", "a", "10", "1"])
    expect(sandboxArgKeys('{"2": {"9": 1}, "1": [3]}'), "里层的数字键不算").toEqual(["2", "1"])
    // 键名里带着转义的引号、大括号、冒号;里层的键、值里的字符串都不算键
    expect(sandboxArgKeys(String.raw`{"a\"}{b": 1, "c:d": [1, {"e": 2}], "f": {"g": "h,i"}, "k": "x:y"}`)).toEqual(['a"}{b', "c:d", "f", "k"])
    // 键名在原文里是用转义写的:记的是解出来的那个字
    expect(sandboxArgKeys(String.raw`{ "\u00e9": 1, "e\n": 2 }`)).toEqual(["é", "e\n"])
    // 键和冒号之间、前后可以有空白和换行;同一个键写了两遍只记一遍(和 JSON.parse 的结果对得上)
    expect(sandboxArgKeys('\n { "a" \t:\r\n 1,\n"z": 2 , "a": 3 }\n ')).toEqual(["a", "z"])
    expect(sandboxArgKeys("")).toEqual([])
    expect(sandboxArgKeys(undefined)).toEqual([])
    expect(sandboxArgKeys(null)).toEqual([])
    for (const bad of ["[1,2]", "{bad", "null", '"字符串"', "123", "true"]) expect(sandboxArgKeys(bad), bad).toEqual([])
    // 这样的键名也照记:只是名字,渲染成纯文本;不拿它去读任何对象上的属性
    expect(sandboxArgKeys('{"__proto__": 1, "constructor": 2, "": 3}')).toEqual(["__proto__", "constructor", ""])
  })
})

// ---------------------------------------------------------------- 启停沙箱服务(二期,方案 9.4)

describe("runner:启停沙箱服务(二期,方案 9.4)", () => {
  /** 起一步之前的准备:forge 核对得过、沙箱准备过(<ROOT>/config.json 在)。返回记日志的数组 */
  function prepared(shop: Shop) {
    writePin(shop)
    touch(join(shop.root, "config.json"), JSON.stringify({ mode: "cloned" }))
    const logs: string[] = []
    return { logs, log: (m: string) => logs.push(m) }
  }
  const stateFile = (shop: Shop) => join(shop.root, "sandbox.json")
  const called = (shop: Shop) => join(shop.root, "fake-start-called")
  /** 等假脚本的 start 把 sandbox.json 写出来。start-hang 是写完才挂着,可它要先过解释器启动这一段,快慢看机器;
   *  靠「状态文件还在」说话的断言(之后还能停止、重启是 stop + start 两行)得先等它。不等的话收进程可能赶在写文件之前 ——
   *  Linux 上一收就死,CI 上红过(2026-12-08,ubuntu);Windows 上 taskkill 起得慢,一直没露。 */
  async function waitStateFile(shop: Shop, ms = 10_000) {
    const deadline = Date.now() + ms
    while (!existsSync(stateFile(shop)) && Date.now() < deadline) await sleep(25)
    return existsSync(stateFile(shop))
  }
  /** 日志里起过几个阶段进程(每起一个打一句「已起 pid=」) */
  const spawned = (logs: string[]) => logs.filter((m) => m.includes("已起 pid=")).length
  const names = (o: Rec) => o.stages.map((s: Rec) => s.name)

  test("启动:阶段只有 start,命令行只带 --root 和 --json;一行事件是 ok;sandbox.json 写出来、七个键都在;不进运行历史、不动许可、不顶掉上一次试运行;日志只有元信息", async () => {
    const shop = makeShop()
    const { logs, log } = prepared(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      // 先跑完一次试运行:它的记录(和历史里那一条)要在启停之后还留着
      expect(state.svc, "新状态里没有启停的记录").toBe(null)
      const first = start(shop, state, { entry: "case.ok" }, { log })
      expect(first.ok).toBe(true)
      const trial = await waitEnd(state)
      expect(state.history).toHaveLength(1)
      const n0 = spawned(logs)

      const r = startOp(shop, state, "start", { log })
      expect(r.ok, r.error).toBe(true)
      expect(r.op).toMatchObject({ kind: "service", action: "start", yesUsed: false, alive: true, canConfirm: false, stage: "start" })
      expect(spawned(logs), "起了一个阶段进程").toBe(n0 + 1)
      const op = await waitOpEnd(state)
      expect(op.alive).toBe(false)
      expect(op.endedAt).not.toBe(null)
      expect(names(op)).toEqual(["start"])
      expect(op).toMatchObject({ exitCode: 0, spawnError: "", stage: "start", stageAborted: "", stopped: false, timedOut: false })
      // 命令行:数组形式,只有 --root 和 --json —— 没有 --port、--python、--timeout、--plugin-startup-timeout、--no-isolate-home、--force
      const texts = opTexts(state)
      expect(texts).toHaveLength(1)
      const ev = JSON.parse(texts[0]) as Rec
      expect([ev.step, ev.status]).toEqual(["start", "ok"])
      expect(ev.data.argv).toEqual(["start", "--root", shop.root, "--json"])
      expect(ev.data.argv.filter((a: string) => a.startsWith("--"))).toEqual(["--root", "--json"])
      expect(ev.data.script).toBe(shop.forgeScript) // 真被执行的就是 forge 核对过的那一个文件
      expect(ev.data.cwd).toBe(shop.root)
      // 状态文件:真脚本的七个键(sandbox.py:768-770),进程号是假脚本自己的
      const st = JSON.parse(readFileSync(stateFile(shop), "utf8")) as Rec
      expect(Object.keys(st).sort()).toEqual(["log", "mode", "pid", "port", "repo", "root", "started_at"])
      expect(st).toMatchObject({ pid: op.pid, port: 43117, mode: "start", root: shop.root })
      expect(readFileSync(called(shop), "utf8"), "调用标记里是假脚本自己的进程号").toBe(String(op.pid))
      // 不进运行历史、不登记许可;上一次试运行的记录没被顶掉,它的 kind 是 trial
      expect(state.history.map((x: Rec) => x.id)).toEqual([trial.id])
      expect(state.grant).toBe(null)
      expect(state.cur.id).toBe(trial.id)
      expect(state.cur.kind).toBe("trial")
      // 日志:只有动作、阶段名、进程号、退出码、耗时;沙箱根的路径、事件行都不在
      const mine = logs.slice(logs.findIndex((m) => m.includes("启停开始")))
      expect(mine[0]).toBe("[sandbox] 启停开始 动作=start")
      expect(mine.some((m) => m === "[sandbox] 阶段 start 开始")).toBe(true)
      expect(mine.some((m) => m.includes("阶段 start 结束 exit=0") && m.includes("耗时="))).toBe(true)
      expect(mine.some((m) => m.includes("运行历史"))).toBe(false)
      for (const bad of ["run-event@", '"step"', shop.root, shop.dir, "sandbox.json"]) expect(mine.join("\n"), `日志里不该有:${bad}`).not.toContain(bad)
    } finally {
      await settleOp(state)
      await settle(state)
    }
  }, 60_000)

  test("停止:先有 sandbox.json 才起进程,命令行只有 --root 和 --json(不带 --force),完事文件没了;没有 sandbox.json 时回 400、没起进程", async () => {
    const shop = makeShop()
    const { logs, log } = prepared(shop)
    const state = createSandboxState()
    try {
      const no = startOp(shop, state, "stop", { log })
      expect(no).toEqual({ ok: false, status: 400, error: "沙箱服务没有在跑的记录,没有可停的。" })
      expect(state.svc).toBe(null)
      expect(spawned(logs), "被拒的不该起进程").toBe(0)

      touch(stateFile(shop), "{}")
      const r = startOp(shop, state, "stop", { log })
      expect(r.ok, r.error).toBe(true)
      expect(r.op).toMatchObject({ kind: "service", action: "stop", stage: "stop" })
      const op = await waitOpEnd(state)
      expect(names(op)).toEqual(["stop"])
      expect(op).toMatchObject({ exitCode: 0, stageAborted: "" })
      const texts = opTexts(state)
      expect(texts).toHaveLength(1)
      const ev = JSON.parse(texts[0]) as Rec
      expect([ev.step, ev.status, ev.exit_code]).toEqual(["stop", "ok", 0])
      expect(ev.data.argv).toEqual(["stop", "--root", shop.root, "--json"])
      expect(existsSync(stateFile(shop)), "确认退出才会删状态文件").toBe(false)
      expect(existsSync(called(shop)), "停止不碰 start 的调用标记").toBe(false)
    } finally {
      await settleOp(state)
    }
  }, 60_000)

  test("重启:有 sandbox.json 是 stop → start,两行事件、行号连续;没有 sandbox.json 就只有 start(服务没在跑时重启等于启动);下一次启停整体替换上一次", async () => {
    const shop = makeShop()
    prepared(shop)
    const state = createSandboxState()
    try {
      const a = startOp(shop, state, "restart")
      expect(a.ok, a.error).toBe(true)
      const opA = await waitOpEnd(state)
      expect(names(opA)).toEqual(["start"])
      expect(opTexts(state).map((t) => (JSON.parse(t) as Rec).step)).toEqual(["start"])
      // start 写下了 sandbox.json:再重启一次就是先停后起
      const b = startOp(shop, state, "restart")
      expect(b.ok).toBe(true)
      const opB = await waitOpEnd(state)
      expect(names(opB)).toEqual(["stop", "start"])
      expect(opB.stages.every((s: Rec) => s.exitCode === 0 && s.endedAt >= s.startedAt)).toBe(true)
      expect(opB).toMatchObject({ kind: "service", action: "restart", exitCode: 0, stage: "start", stageAborted: "" })
      expect(opTexts(state).map((t) => (JSON.parse(t) as Rec).step)).toEqual(["stop", "start"])
      expect(state.svc.id).toBe(opB.id)
      expect(state.svc.lines.map((l: Rec) => l.n)).toEqual([0, 1])
      expect(state.svc.lines.map((l: Rec) => l.stage)).toEqual(["stop", "start"])
      expect(existsSync(stateFile(shop)), "重启之后服务有记录").toBe(true)
      expect(sandboxRunSnapshot(state, opA.id), "上一次启停的记录已经没了").toMatchObject({ ok: false, status: 404, error: "这次启停的记录已经没了" })
    } finally {
      await settleOp(state)
    }
  }, 60_000)

  test("重启遇到 stop-noconfirm:forge 照样发 ok、退 0,可 sandbox.json 还在 → stageAborted 是「没确认停掉」,没有起 start(没有调用标记)", async () => {
    const shop = makeShop()
    prepared(shop)
    const state = createSandboxState()
    try {
      touch(stateFile(shop), "{}")
      touch(join(shop.root, "stop-noconfirm"))
      const r = startOp(shop, state, "restart")
      expect(r.ok, r.error).toBe(true)
      const op = await waitOpEnd(state)
      expect(names(op)).toEqual(["stop"])
      expect(op).toMatchObject({ exitCode: 0, stage: "stop", stageAborted: "没确认停掉", alive: false })
      expect(JSON.parse(opTexts(state)[0])).toMatchObject({ step: "stop", status: "ok" })
      expect(opTexts(state, "start")).toEqual([])
      expect(existsSync(called(shop)), "没确认停掉就硬起启动,会复用一个没停掉的旧宿主").toBe(false)
      expect(existsSync(stateFile(shop))).toBe(true)
      expect(opVerdict(state)).toMatchObject({ id: "unconfirmed", stage: "stop" })
    } finally {
      await settleOp(state)
      rmSync(join(shop.root, "stop-noconfirm"), { force: true })
    }
  }, 60_000)

  test("start-fail:照真脚本等不到就绪的结局 —— 发 fail、exit_code 2、带说明;sandbox.json 照写、不删;结论是「没成功」,说明在 start 这一条上", async () => {
    const shop = makeShop()
    prepared(shop)
    const state = createSandboxState()
    try {
      touch(join(shop.root, "start-fail"))
      const r = startOp(shop, state, "start")
      expect(r.ok, r.error).toBe(true)
      const op = await waitOpEnd(state)
      expect(names(op)).toEqual(["start"])
      expect(op).toMatchObject({ exitCode: 2, stage: "start", stageAborted: "", timedOut: false })
      const ev = JSON.parse(opTexts(state)[0]) as Rec
      expect([ev.step, ev.status, ev.exit_code]).toEqual(["start", "fail", 2])
      expect(ev.detail).toContain("/health 未就绪")
      expect(existsSync(stateFile(shop)), "和真脚本一样,等不到就绪时状态文件不删").toBe(true)
      expect(existsSync(called(shop))).toBe(true)
      const v = opVerdict(state)
      expect(v.id).toBe("failed")
      expect(v.stage).toBe("start")
      expect(v.detail).toBe(ev.detail)
    } finally {
      await settleOp(state)
    }
  }, 60_000)

  test("时限:startMs 到点就杀树、记 timedOut(不记 stopped),人话原因里是「启动沙箱服务…等太久」;进程真的没了,一行事件都没发。默认 330 秒写死在 runner 里", async () => {
    const shop = makeShop()
    prepared(shop)
    const state = createSandboxState()
    try {
      touch(join(shop.root, "start-hang"))
      const r = startOp(shop, state, "start", { timeouts: { startMs: 500 } })
      expect(r.ok, r.error).toBe(true)
      const pid = r.op.pid
      expect(pidAlive(pid)).toBe(true)
      const op = await waitOpEnd(state)
      expect(op.timedOut).toBe(true)
      expect(op.stopped).toBe(false)
      expect(op.stopFailed).toBe("")
      expect(op).toMatchObject({ stage: "start", stageAborted: "启动沙箱服务等太久,工坊把它停了(超过 1 秒)", alive: false })
      expect(opTexts(state), "start-hang 到点才发 ok:被杀之前一行都没有").toEqual([])
      expect(await waitDead(pid)).toBe(true)
      expect(state.svc.alive).toBe(false)
      expect(opVerdict(state)).toMatchObject({ id: "timed_out", stage: "start", status: null })
      // 页面上「超过 N 秒」的那个数来自这里:forge 等就绪默认 300 秒(sandbox.py:3048),留 30 秒给解释器启动和收尾。
      // 默认值没法在用例里等出来(330 秒),所以对着源码钉住
      expect(readFileSync(RUNNER, "utf8")).toContain("startMs: 330_000,")
    } finally {
      await settleOp(state)
    }
  }, 60_000)

  test("互斥:试运行在跑时三种动作都回 429(trial_running);启停在跑时试运行回 429(service_busy)、再发一次启停也回 429;被拒的一个进程都不起", async () => {
    const shop = makeShop()
    const { logs, log } = prepared(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      expect(start(shop, state, { entry: "case.hang" }, { log }).ok).toBe(true)
      const trialId = state.cur.id
      let n = spawned(logs)
      for (const action of ["start", "stop", "restart"]) {
        const r = startOp(shop, state, action, { log })
        expect(r, action).toEqual({ ok: false, status: 429, error: "试运行进行中,完成后再启停沙箱服务", code: "trial_running" })
      }
      expect(state.svc).toBe(null)
      // 试运行自己在跑时再发一次试运行:文字不变,多带一个 code
      const again = start(shop, state, { entry: "case.ok" }, { log })
      expect(again).toMatchObject({ ok: false, status: 429, code: "trial_running" })
      expect(again.error).toBe("已有一次试运行在进行,等它结束或者先停止它")
      expect(spawned(logs), "被拒的不该起进程").toBe(n)
      await stopSandboxRun(state, trialId)
      await waitEnd(state)

      touch(join(shop.root, "start-hang"))
      const opR = startOp(shop, state, "start", { log })
      expect(opR.ok, opR.error).toBe(true)
      n = spawned(logs)
      const trial = start(shop, state, { entry: "case.ok" }, { log })
      expect(trial).toEqual({ ok: false, status: 429, error: "沙箱服务正在启动或停止,等它完成再试运行", code: "service_busy" })
      expect(state.cur.id, "没建新的试运行记录").toBe(trialId)
      for (const action of ["start", "stop", "restart"]) {
        const r = startOp(shop, state, action, { log })
        expect(r, action).toEqual({ ok: false, status: 429, error: "已有一次启停在进行,等它结束或者先停止它", code: "service_busy" })
      }
      expect(state.svc.id, "没建新的启停记录").toBe(opR.op.id)
      expect(spawned(logs), "被拒的不该起进程").toBe(n)
      // 启停结束后都能再发。前提:挂着的 start 已经把 sandbox.json 写出来了(「停止」发得出去靠的是有在跑的记录)
      expect(await waitStateFile(shop), "假脚本的 start 写出了 sandbox.json").toBe(true)
      await settleOp(state)
      expect(startOp(shop, state, "stop").ok, true).toBe(true)
      await waitOpEnd(state)
    } finally {
      await settleOp(state)
      await settle(state)
    }
  }, 90_000)

  test("没准备过、配置读不动、forge 被改:都在起进程之前拦下(400 / 400 / 503),没有调用标记、没有记录", async () => {
    // 沙箱根里没有 config.json:启动、重启回 400(停止不看 config.json,看 sandbox.json)
    const bare = makeShop()
    const a = { logs: [] as string[], log: (m: string) => a.logs.push(m) }
    writePin(bare)
    const stateA = createSandboxState()
    for (const action of ["start", "restart"]) {
      const r = startOp(bare, stateA, action, a)
      expect(r, action).toEqual({ ok: false, status: 400, error: "沙箱还没准备好,先按面板里的命令准备再运行。" })
    }
    expect(stateA.svc).toBe(null)
    expect(spawned(a.logs)).toBe(0)
    expect(existsSync(called(bare))).toBe(false)

    // config.json 在,但读不动
    touch(join(bare.root, "config.json"), "{not json")
    const broken = startOp(bare, stateA, "start", a)
    expect(broken.ok).toBe(false)
    expect(broken.status).toBe(400)
    expect(broken.error).toContain("读不到沙箱配置")
    expect(stateA.svc).toBe(null)
    expect(spawned(a.logs)).toBe(0)

    // forge 的脚本被改了一个字节、钉版没重算:503,带着核对结果
    const shop = makeShop()
    const b = { logs: [] as string[], log: (m: string) => b.logs.push(m) }
    writePin(shop)
    touch(join(shop.root, "config.json"), "{}")
    writeFakeForge(shop.corpusRoot, fakeSource() + "\n// 被改过\n")
    const state = createSandboxState()
    touch(stateFile(shop), "{}")
    for (const action of ["start", "stop", "restart"]) {
      const r = startOp(shop, state, action, b)
      expect(r.ok, action).toBe(false)
      expect(r.status, action).toBe(503)
      expect(r.forge.check, action).toBe("mismatch")
      expect(r.error, action).toContain("对不上")
    }
    expect(state.svc).toBe(null)
    expect(spawned(b.logs)).toBe(0)
    expect(existsSync(called(shop))).toBe(false)
  }, 60_000)

  test("动作只认那三个:没给、大小写不同、带空格、原型上的名字、别的类型都回 400,原值写在那句话里(太长的截到 40 个字);ctx 没给是调用方的错,直接抛", () => {
    const shop = makeShop()
    const { logs, log } = prepared(shop)
    const state = createSandboxState()
    const cases: [unknown, string][] = [
      [undefined, "undefined"], [null, "null"], ["", ""], ["Start", "Start"], ["start ", "start "], ["STOP", "STOP"],
      ["run", "run"], ["plugin-add", "plugin-add"], ["__proto__", "__proto__"], ["constructor", "constructor"], ["toString", "toString"],
      [42, "42"], [true, "true"], [{ action: "start" }, '{"action":"start"}'], [["start"], '["start"]'],
      ["x".repeat(100), "x".repeat(40) + "…"],
    ]
    for (const [action, shown] of cases) {
      const r = startOp(shop, state, action, { log })
      expect(r, String(action)).toEqual({ ok: false, status: 400, error: `不认识这个动作:${shown}` })
    }
    expect(state.svc).toBe(null)
    expect(spawned(logs)).toBe(0)
    expect(() => (startSandboxServiceOp as any)(null, "start", shop.ctx())).toThrow(TypeError)
    expect(() => (startSandboxServiceOp as any)(state, "start", { config: shop.config })).toThrow(TypeError)
  }, 30_000)

  test("按 PID 停止、轮询快照:对启停的记录同样管用 —— 按 id 找得到、停的是它那棵树;快照给的是启停的行;试运行的记录照旧按它的 id 取;404 那句看实例里有哪一种记录", async () => {
    const shop = makeShop()
    prepared(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      // 先留一份试运行记录(已结束):这个实例里两种记录都有
      expect(start(shop, state, { entry: "case.ok" }).ok).toBe(true)
      const trial = await waitEnd(state)

      touch(join(shop.root, "start-hang"))
      const r = startOp(shop, state, "start")
      const opId = r.op.id as string
      const pid = r.op.pid as number
      expect(pidAlive(pid)).toBe(true)
      // 不认识的 id:404,不动手。实例里有试运行的记录:说的还是试运行那句
      const wrong = (await stopSandboxRun(state, "sb_不是这次")) as Rec
      expect(wrong).toEqual({ ok: false, status: 404, error: "这次试运行的记录已经没了" })
      expect(state.svc.alive).toBe(true)
      expect((sandboxRunSnapshot(state, "sb_不是这次") as Rec).error).toBe("这次试运行的记录已经没了")
      // 拿试运行的 id 来停:那一次早就结束了,如实说,不动启停
      expect(await stopSandboxRun(state, trial.id)).toEqual({ ok: true, stopped: false, note: "已经结束了" })
      expect(state.svc.alive).toBe(true)
      expect(pidAlive(pid)).toBe(true)
      // 前提:start 已经把 sandbox.json 写出来了(下面「再重启是 stop、start 两行」靠的是它在)
      expect(await waitStateFile(shop), "假脚本的 start 写出了 sandbox.json").toBe(true)
      // 按启停的 id 停:停掉的就是它那个进程
      const res = (await stopSandboxRun(state, opId)) as Rec
      expect(res).toEqual({ ok: true, stopped: true, pid, stopFailed: "" })
      const op = await waitOpEnd(state)
      expect(op.stopped).toBe(true)
      expect(op.timedOut).toBe(false)
      expect(await waitDead(pid)).toBe(true)
      expect(opVerdict(state)).toMatchObject({ id: "stopped", action: "start" })

      // 快照:start-hang 那一次写下过 sandbox.json → 再重启是 stop、start 两行
      rmSync(join(shop.root, "start-hang"), { force: true })
      const two = startOp(shop, state, "restart")
      const op2 = await waitOpEnd(state)
      const all = sandboxRunSnapshot(state, op2.id) as Rec
      expect(all.ok).toBe(true)
      expect(all.run).toMatchObject({ id: op2.id, kind: "service", action: "restart", alive: false })
      expect(all.lines.map((l: Rec) => [l.n, l.stage])).toEqual([[0, "stop"], [1, "start"]])
      expect((sandboxRunSnapshot(state, op2.id, 1) as Rec).lines.map((l: Rec) => l.n)).toEqual([1])
      expect((sandboxRunSnapshot(state, op2.id, 99) as Rec).lines).toEqual([])
      expect(two.op.id).toBe(op2.id)
      // 试运行的记录没被顶掉,照旧按它的 id 取,行还是它那些
      const t = sandboxRunSnapshot(state, trial.id) as Rec
      expect(t.run.id).toBe(trial.id)
      expect(t.run.kind).toBe("trial")
      expect(t.lines.length).toBeGreaterThan(1)

      // 一个只做过启停、没跑过试运行的实例:404 说启停那句
      const only = createSandboxState()
      expect(startOp(shop, only, "stop").ok).toBe(true)
      await waitOpEnd(only)
      expect(await stopSandboxRun(only, "sb_没有这个")).toEqual({ ok: false, status: 404, error: "这次启停的记录已经没了" })
      expect(sandboxRunSnapshot(only, "sb_没有这个")).toEqual({ ok: false, status: 404, error: "这次启停的记录已经没了" })
    } finally {
      await settleOp(state)
      await settle(state)
    }
  }, 90_000)

  test("给页面的对象:试运行是 kind: trial(没有 action),启停是 kind: service 加 action,没有插件、入口那些试运行才有的键;内部字段照旧不带出去", async () => {
    const shop = makeShop()
    prepared(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      expect(start(shop, state, { entry: "case.ok" }).ok).toBe(true)
      const trial = await waitEnd(state)
      expect(startOp(shop, state, "stop").ok).toBe(false) // 没有 sandbox.json
      touch(stateFile(shop), "{}")
      expect(startOp(shop, state, "restart").ok).toBe(true)
      const op = await waitOpEnd(state)
      const sent = (o: Rec) => JSON.parse(JSON.stringify(o)) as Rec
      const t = sent(publicSandboxRun(state, state.cur))
      const o = sent(publicSandboxRun(state, state.svc))
      expect(Object.keys(t)).toEqual([
        "id", "kind", "pid", "startedAt", "endedAt", "alive", "exitCode", "spawnError", "stopped", "timedOut", "stopFailed", "yesUsed",
        "stage", "stageAborted", "pluginRef", "pluginId", "entry", "timeoutSec", "python", "stages", "overflow", "droppedLines", "total", "canConfirm",
      ])
      expect(t.kind).toBe("trial")
      expect("action" in t).toBe(false)
      expect(Object.keys(o)).toEqual([
        "id", "kind", "action", "pid", "startedAt", "endedAt", "alive", "exitCode", "spawnError", "stopped", "timedOut", "stopFailed", "yesUsed",
        "stage", "stageAborted", "python", "stages", "overflow", "droppedLines", "total", "canConfirm",
      ])
      expect(o).toMatchObject({ id: op.id, kind: "service", action: "restart", yesUsed: false, alive: false, canConfirm: false, total: 2, stage: "start" })
      expect(o.python).toBe(process.execPath) // 「沙箱脚本没起来」的人话里要写解释器路径
      for (const k of [...Object.keys(t), ...Object.keys(o)]) expect(k.startsWith("_"), k).toBe(false)
      expect(trial.id).toBe(t.id)
      expect(publicSandboxRun(state, null)).toBe(null)
    } finally {
      await settleOp(state)
      await settle(state)
    }
  }, 60_000)

  test("工坊退出时同步杀树:试运行的和启停的记录各收各的,返回的进程号两份都收齐", async () => {
    const shopA = makeShop()
    prepared(shopA)
    makePlugin(shopA.wsRoot)
    const shopB = makeShop()
    prepared(shopB)
    const stateA = createSandboxState()
    const stateB = createSandboxState()
    try {
      expect(start(shopA, stateA, { entry: "case.hang" }).ok).toBe(true)
      touch(join(shopB.root, "start-hang"))
      expect(startOp(shopB, stateB, "start").ok).toBe(true)
      const trialPid = stateA.cur.pid as number
      const opPid = stateB.svc.pid as number
      expect(pidAlive(trialPid)).toBe(true)
      expect(pidAlive(opPid)).toBe(true)
      // 只收传进去的那一份:拿 A 的状态调,收的是试运行那棵树;启停那棵不在 A 的状态里,不归它管
      expect(killSandboxTreeSync(stateA)).toEqual([trialPid])
      await waitEnd(stateA)
      expect(await waitDead(trialPid)).toBe(true)
      expect(pidAlive(opPid), "另一份记录不在传进去的状态里,不该被它收掉").toBe(true)
      // 正常情况下两份不会同时在跑(互斥拦着)。把两份真实的记录拼到一个状态上,核「两份都收、返回值也收齐」
      expect(start(shopA, stateA, { entry: "case.hang" }).ok).toBe(true)
      const trialPid2 = stateA.cur.pid as number
      const both = { ...stateA, svc: stateB.svc }
      const pids = killSandboxTreeSync(both) as number[]
      expect([...pids].sort((x, y) => x - y)).toEqual([trialPid2, opPid].sort((x, y) => x - y))
      expect(await waitDead(trialPid2)).toBe(true)
      expect(await waitDead(opPid)).toBe(true)
      // 同步杀树不等流关(退出门禁里事件循环已经不转了):两份记录要到 close 才算结束。结束后再收就是空数组
      await waitEnd(stateA)
      for (let i = 0; i < 80 && stateB.svc.alive; i++) await sleep(25)
      expect(stateB.svc.alive, "流关了,启停的记录也结束了").toBe(false)
      expect(killSandboxTreeSync(both), "两份都结束了:空数组").toEqual([])
      expect(killSandboxTreeSync(createSandboxState())).toEqual([])
      expect(killSandboxTreeSync(null)).toEqual([])
    } finally {
      await settleOp(stateB)
      await settle(stateA)
    }
  }, 60_000)

  test("阶段 1:更新进行中(各活动相位 / running:true / 快照函数)拦住启动与重启:429 update_running、文案与试运行同口径、不起进程;停止不被更新挡住", async () => {
    const shop = makeShop()
    const { logs, log } = prepared(shop)
    const state = createSandboxState()
    const active: unknown[] = [
      { phase: "checking" }, { phase: "testing" }, { phase: "downloading" }, { phase: "merging" },
      { phase: "verifying" }, { phase: "extracting" }, { phase: "applying" },
      { phase: "applying", running: false }, { phase: "idle", running: true }, () => ({ phase: "downloading" }),
    ]
    try {
      for (const upd of active) {
        for (const action of ["start", "restart"]) {
          const r = startOp(shop, state, action, { update: upd, log })
          expect(r.ok, action + " " + String(upd)).toBe(false)
          expect(r.status, action + " " + String(upd)).toBe(429)
          expect(r.code, action + " " + String(upd)).toBe("update_running")
          // 与试运行同一套口径:开头点明「工坊正在检查或安装更新」,后半句说等它完成再做什么
          expect(r.error, action + " " + String(upd)).toMatch(/^工坊正在检查或安装更新,等它完成再.*沙箱服务$/)
        }
      }
      expect(state.svc, "被拒的不建记录").toBe(null)
      expect(spawned(logs), "被拒的不该起进程").toBe(0)
      expect(existsSync(called(shop))).toBe(false)
      // 更新进行中允许停止沙箱服务(先放一份 sandbox.json 当在跑的记录)
      touch(stateFile(shop), "{}")
      const stop = startOp(shop, state, "stop", { update: { phase: "applying", running: true }, log })
      expect(stop.ok, stop.error).toBe(true)
      expect(stop.op).toMatchObject({ kind: "service", action: "stop" })
      const stopped = await waitOpEnd(state)
      expect(stopped.exitCode).toBe(0)
      expect(existsSync(stateFile(shop)), "停止确认后状态文件删了").toBe(false)
      // 更新结束(idle 且 running=false):启动照常放行
      const ok = startOp(shop, state, "start", { update: { phase: "idle", running: false }, log })
      expect(ok.ok, ok.error).toBe(true)
      const started = await waitOpEnd(state)
      expect(started.exitCode).toBe(0)
    } finally {
      await settleOp(state)
    }
  }, 90_000)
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

// ---------------------------------------------------------------- 工坊进程收到 SIGINT / SIGTERM / SIGHUP 时同步杀树(阶段 5、阶段 3)

describe("runner:工坊收到 SIGINT / SIGTERM / SIGHUP 时同步杀树(阶段 5 + 阶段 3)", () => {
  /** 假 process:只记 on/removeListener,exit 不真的退。platform 由用例注入,不碰测试进程自己。 */
  const fakeSignalProc = () => {
    const listeners: Record<string, Array<() => void>> = {}
    return {
      listeners,
      proc: {
        on(sig: string, fn: () => void) { (listeners[sig] ||= []).push(fn) },
        removeListener(sig: string, fn: () => void) { listeners[sig] = (listeners[sig] || []).filter((x) => x !== fn) },
        exit(_code: number) {},
      },
    }
  }
  test("installSandboxSignalCleanup(Windows):只挂 SIGINT / SIGTERM,清理一次后按 130 / 143 退出,不注册 SIGHUP;重复信号不再清理也不再退出;dispose 摘掉监听", () => {
    for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
      const { listeners, proc: fakeProc } = fakeSignalProc()
      const events: string[] = []
      const state = { tag: sig }
      const api = installSandboxSignalCleanup(state, {
        platform: "win32",
        proc: fakeProc,
        kill: (s: Rec) => { events.push(`kill:${s.tag}`); return [4242] },
        exit: (c: number) => { events.push(`exit:${c}`) },
        onCleaned: (s: string, pids: number[], c: number) => { events.push(`cleaned:${s}:${pids.join(",")}:${c}`) },
      })
      // Windows 行为不变:默认监听器只有 SIGINT / SIGTERM,不注册 SIGHUP
      expect(Object.keys(listeners).sort()).toEqual(["SIGINT", "SIGTERM"])
      expect(listeners.SIGHUP).toBeUndefined()
      expect(listeners[sig]).toHaveLength(1)
      const other = sig === "SIGINT" ? "SIGTERM" : "SIGINT"
      // SIGHUP 在 Windows 上不归这里管:handle 不认、不动手
      expect(api.handle("SIGHUP")).toBe(false)
      expect(events).toEqual([])
      listeners[sig][0]()
      expect(events).toEqual([`kill:${sig}`, `cleaned:${sig}:4242:${code}`, `exit:${code}`])
      // 重复信号(包括另一个信号)不再清理、不再退出
      listeners[sig][0]()
      listeners[other][0]()
      expect(events).toHaveLength(3)
      // handle 同样走一次性判断;不认识的信号名(含 SIGHUP)不动手
      expect(api.handle(sig)).toBe(false)
      expect(api.handle("SIGHUP")).toBe(false)
      expect(api.handle("SIGKILL")).toBe(false)
      expect(events).toHaveLength(3)
      api.dispose()
      expect(listeners[sig]).toHaveLength(0)
      expect(listeners[other]).toHaveLength(0)
    }
  })

  test("installSandboxSignalCleanup(Linux):SIGHUP 走同一条一次性清理,退出码 129;SIGHUP / SIGINT / SIGTERM 任一先到都只清理一次,重复信号不再清理也不再退出;dispose 摘掉三个监听", () => {
    for (const [sig, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]] as const) {
      const { listeners, proc: fakeProc } = fakeSignalProc()
      const events: string[] = []
      const state = { tag: sig }
      const api = installSandboxSignalCleanup(state, {
        platform: "linux",
        proc: fakeProc,
        kill: (s: Rec) => { events.push(`kill:${s.tag}`); return [4242] },
        exit: (c: number) => { events.push(`exit:${c}`) },
        onCleaned: (s: string, pids: number[], c: number) => { events.push(`cleaned:${s}:${pids.join(",")}:${c}`) },
      })
      expect(Object.keys(listeners).sort()).toEqual(["SIGHUP", "SIGINT", "SIGTERM"])
      expect(listeners[sig]).toHaveLength(1)
      // 通过真实监听器触发(和真实信号走同一条路;不真的给测试进程发信号)
      listeners[sig][0]()
      expect(events).toEqual([`kill:${sig}`, `cleaned:${sig}:4242:${code}`, `exit:${code}`])
      // 重复信号(包括 SIGHUP 和别的信号)不再清理、不再退出
      for (const k of ["SIGHUP", "SIGINT", "SIGTERM"]) listeners[k][0]()
      expect(events).toHaveLength(3)
      expect(api.handle(sig)).toBe(false)
      expect(api.handle("SIGHUP")).toBe(false)
      expect(api.handle("SIGKILL")).toBe(false)
      expect(events).toHaveLength(3)
      api.dispose()
      for (const k of ["SIGHUP", "SIGINT", "SIGTERM"]) expect(listeners[k]).toHaveLength(0)
    }
  })

  test("installSandboxSignalCleanup:不传 platform 时按 process.platform 决定(Windows 仍只有 SIGINT / SIGTERM,别的平台含 SIGHUP)", () => {
    const { listeners, proc: fakeProc } = fakeSignalProc()
    const api = installSandboxSignalCleanup({}, { proc: fakeProc, kill: () => [], exit: () => {} })
    const expected = process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGHUP", "SIGINT", "SIGTERM"]
    expect(Object.keys(listeners).sort()).toEqual(expected)
    expect(listeners.SIGHUP === undefined).toBe(process.platform === "win32")
    api.dispose()
    for (const k of expected) expect(listeners[k]).toHaveLength(0)
  })

  test("假 host 进程收到 SIGINT / SIGTERM:自己拉起的整棵进程树(父进程 + detached 孙进程)被同步收掉,不相关进程不受影响,退出码 130 / 143", async () => {
    for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
      const shop = makeShop()
      writePin(shop)
      makePlugin(shop.wsRoot)
      const hostFile = join(shop.dir, "fake-signal-host.mjs")
      const triggerFile = join(shop.dir, "signal-trigger")
      const resultFile = join(shop.dir, "signal-result.json")
      const treeFile = join(shop.root, "fake-tree.json")
      // 假 host:起 runner 拉起 case.tree(父进程再起一个 detached 孙进程),装上 SIGINT/SIGTERM 清理后挂着。
      // POSIX 上由测试发真实信号;Windows 上 process.kill 会直接强杀、不触发 JS 监听,所以由宿主自己 process.emit 同一个信号
      // (走的是同一个监听器与清理路径;Windows 真实 OS 信号投递单测里发不了,如实记在 unverified)
      const hostSrc = `
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createSandboxState, installSandboxSignalCleanup, startSandboxRun } from ${JSON.stringify(pathToFileURL(RUNNER).href)}
const [workshopRoot, corpusRoot, workspace, sandboxRoot, triggerFile, resultFile] = process.argv.slice(2)
const state = createSandboxState()
installSandboxSignalCleanup(state, {
  onCleaned: (sig, pids, code) => { writeFileSync(resultFile, JSON.stringify({ sig, pids, code }), "utf8") },
})
const r = startSandboxRun(state, { pluginRef: "ws:demo", entry: "case.tree", stages: ["run"] }, {
  workshopRoot,
  config: { workspace, pythonPath: process.execPath, sandboxRoot },
  env: { ...process.env, NEKO_CORPUS_DIR: corpusRoot },
})
if (!r.ok) { process.stderr.write("START_FAILED " + r.error + "\\n"); process.exit(1) }
const tick = setInterval(() => {
  if (!existsSync(triggerFile)) return
  clearInterval(tick)
  const sig = readFileSync(triggerFile, "utf8").trim()
  if (process.platform === "win32") process.emit(sig)
  else process.kill(process.pid, sig)
}, 20)
`
      writeFileSync(hostFile, hostSrc, "utf8")
      // 不相关进程:不在 runner 记录里,也不在假 host 的进程树里;清理只按自己记下的句柄/PID,不该碰它
      const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true })
      const host = spawn(process.execPath, [hostFile, shop.workshopRoot, shop.corpusRoot, shop.wsRoot, shop.root, triggerFile, resultFile],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
      let out = ""
      host.stdout.on("data", (b) => { out += b.toString() })
      host.stderr.on("data", (b) => { out += b.toString() })
      const hostClosed = new Promise((res) => host.on("close", res))
      let pids: Rec = { parent: null, grand: null }
      try {
        const deadline = Date.now() + 20_000
        while (!existsSync(treeFile) && host.exitCode === null && Date.now() < deadline) await sleep(25)
        expect(existsSync(treeFile), `${sig}:宿主没把假脚本拉起来。宿主输出:` + out).toBe(true)
        pids = JSON.parse(readFileSync(treeFile, "utf8"))
        expect(host.exitCode).toBe(null)
        expect(pidAlive(pids.parent)).toBe(true)
        expect(pidAlive(pids.grand)).toBe(true)
        expect(pidAlive(unrelated.pid), "不相关进程清理前活着").toBe(true)
        if (WIN) writeFileSync(triggerFile, sig, "utf8")
        else process.kill(host.pid as number, sig)
        await hostClosed
        expect(host.exitCode, `${sig}:宿主输出:` + out).toBe(code)
        expect(await waitDead(pids.parent), `${sig}:父进程应被收掉`).toBe(true)
        expect(await waitDead(pids.grand), `${sig}:detached 孙进程应被收掉`).toBe(true)
        expect(pidAlive(unrelated.pid), `${sig}:不相关进程不该被收掉`).toBe(true)
        const res = JSON.parse(readFileSync(resultFile, "utf8")) as Rec
        expect(res).toEqual({ sig, pids: [pids.parent], code })
      } finally {
        if (host.exitCode === null) {
          try { host.kill() } catch { /* 已经没了 */ }
          await hostClosed
        }
        sweep(pids.parent, pids.grand)
        sweep(unrelated.pid)
        await waitDead(unrelated.pid)
      }
    }
  }, 90_000)

  test("写法钉住:清理只按 PID/句柄(没有 taskkill /IM、pkill、killall);wb-studio 的 exit、窗口关闭、SIGINT/SIGTERM/SIGHUP 三条路共用一次性清理", () => {
    const runnerSrc = readFileSync(RUNNER, "utf8")
    expect(runnerSrc).not.toMatch(/\/IM\b/)
    expect(runnerSrc).not.toMatch(/\b(pkill|killall)\b/)
    const studioSrc = readFileSync(join(ROOT, "wb-studio.mjs"), "utf8")
    expect(studioSrc).toContain("installSandboxSignalCleanup(sandboxState, {")
    expect(studioSrc).toContain('process.on("exit", (code) => {')
    expect(studioSrc.match(/const sbKilled = cleanupSandboxTreeOnce\(\)/g)?.length, "exit 监听与窗口关闭各一处").toBe(2)
    expect(studioSrc).toContain("kill: cleanupSandboxTreeOnce,")
    // 直接调 killSandboxTreeSync(sandboxState) 的只剩一次性清理函数这一处
    expect(studioSrc.match(/killSandboxTreeSync\(sandboxState\)/g)?.length).toBe(1)
    // 信号监听(含 Linux 的 SIGHUP)全交给 runner 的 installSandboxSignalCleanup,wb-studio 不另挂自己的信号监听
    expect(studioSrc).not.toMatch(/process\.on\(\s*["'](SIGINT|SIGTERM|SIGHUP)["']/)
  })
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

  test("pluginRef:ext:<slug> 只从 projectsFile 白名单解析,不信任任意路径,走完整 stop → plugin-add → run", async () => {
    const shop = shopWithPlugin()
    const extParent = mkdtempSync(join(tmpdir(), "neko-ext-"))
    try {
      const extDir = makePlugin(extParent, "ext-folder", "ext_real_id")
      const projectsFile = join(shop.workshopRoot, "runtime", "projects.json")
      const linked = addLinkedProject(projectsFile, extDir, { workspace: shop.wsRoot, studioRoot: shop.workshopRoot })
      expect(linked.ok).toBe(true)

      // 未传 projectsFile / 不合法 slug / 不在白名单里 → 400
      expect(start(shop, createSandboxState(), { pluginRef: "ext:ext-folder" }).status).toBe(400)
      expect(start(shop, createSandboxState(), { pluginRef: "ext:../evil" }, { projectsFile }).status).toBe(400)
      expect(start(shop, createSandboxState(), { pluginRef: "ext:not_registered" }, { projectsFile }).status).toBe(400)

      // 正常解析并通过 plugin-add --src <extDir> 与 run <id> 执行,且运行快照保留当次运行的 pluginDir(供修复流程用)
      const state = createSandboxState()
      const r = start(shop, state, { pluginRef: `ext:${linked.item.slug}`, stages: FULL_STAGES }, { projectsFile })
      try {
        expect(r.ok).toBe(true)
        expect(r.run.pluginId).toBe("ext_real_id")
        expect(r.run.pluginDir).toBe(extDir)
        await waitEnd(state)
        expect(argvOf(state, "plugin-add")).toContain(extDir)
        expect(argvOf(state, "run").slice(0, 3)).toEqual(["run", "ext_real_id", "case.ok"])
      } finally {
        await settle(state)
      }
    } finally {
      try { rmSync(extParent, { recursive: true, force: true }) } catch {}
    }
  })

  test("plugin-add 拒绝源目录与沙箱目标目录相同或重叠,防止 rmtree(dest) 误删源文件(含符号链接别名、父目录、同前缀不误杀)", () => {
    const shop = shopWithPlugin()
    mkdirSync(shop.root, { recursive: true })
    writeFileSync(join(shop.root, "config.json"), JSON.stringify({ mode: "cloned" }), "utf8")
    const pluginsRoot = join(shop.root, "repo", "plugin", "plugins")
    const sbPluginDir = makePlugin(pluginsRoot, "demo", "demo")
    const sbPluginDir2 = makePlugin(pluginsRoot, "demo2", "demo2")
    const projectsFile = join(shop.workshopRoot, "runtime", "projects.json")

    // 空值保护:不抛 TypeError
    expect(pathsOverlap(undefined as any, sbPluginDir)).toBe(false)
    expect(pathsOverlap(sbPluginDir, "")).toBe(false)
    // 同前缀目录 plugins/demo 与 plugins/demo2 不算重叠
    expect(pathsOverlap(sbPluginDir, sbPluginDir2)).toBe(false)
    // src 是 dest 的父目录 → 重叠
    expect(pathsOverlap(pluginsRoot, sbPluginDir)).toBe(true)

    // 1. 源目录与目标目录完全相同 → 400
    const linked = addLinkedProject(projectsFile, sbPluginDir, { workspace: shop.wsRoot, studioRoot: shop.workshopRoot })
    expect(linked.ok).toBe(true)
    const r = start(shop, createSandboxState(), { pluginRef: `ext:${linked.item.slug}`, stages: FULL_STAGES }, { projectsFile })
    expect(r.ok).toBe(false)
    expect(r.status).toBe(400)
    expect(r.error).toContain("相同或重叠")
    expect(existsSync(join(sbPluginDir, "plugin.toml"))).toBe(true)

    // 2. 符号链接别名指向 dest → 同样判为重叠并拒绝(Windows 用 junction 免管理员权限)
    const linkParent = mkdtempSync(join(tmpdir(), "neko-sym-"))
    try {
      const aliasDir = join(linkParent, "demo_alias")
      symlinkSync(sbPluginDir, aliasDir, process.platform === "win32" ? "junction" : "dir")
      expect(pathsOverlap(aliasDir, sbPluginDir)).toBe(true)
      // addLinkedProject 按真实目录去重:别名返回已有关联项,不会再生成第二条
      const aliasLinked = addLinkedProject(projectsFile, aliasDir, { workspace: shop.wsRoot, studioRoot: shop.workshopRoot })
      expect(aliasLinked.ok).toBe(true)
      expect(aliasLinked.alreadyLinked).toBe(true)
      expect(aliasLinked.item.slug).toBe(linked.item.slug)
      // 手写一条别名条目(模拟旧清单/手工编辑留下的记录),start 必须同样按真实路径判为重叠并拒绝
      const rawDoc = JSON.parse(readFileSync(projectsFile, "utf8"))
      rawDoc.items.push({ slug: "demo_alias", dir: aliasDir, addedAt: new Date().toISOString() })
      writeFileSync(projectsFile, JSON.stringify(rawDoc, null, 2) + "\n", "utf8")
      const rAlias = start(shop, createSandboxState(), { pluginRef: "ext:demo_alias", stages: FULL_STAGES }, { projectsFile })
      expect(rAlias.ok).toBe(false)
      expect(rAlias.status).toBe(400)
      expect(rAlias.error).toContain("相同或重叠")
      expect(existsSync(join(sbPluginDir, "plugin.toml"))).toBe(true)
    } finally {
      try { rmSync(linkParent, { recursive: true, force: true }) } catch {}
    }

    // 3. src 是 dest 的父目录(例如把带 plugin.toml 的 plugins 根目录关联进来) → 400
    writeFileSync(join(pluginsRoot, "plugin.toml"), `[plugin]\nid = "demo"\nname = "父目录"\nversion = "0.1.0"\n`, "utf8")
    const parentLinked = addLinkedProject(projectsFile, pluginsRoot, { workspace: shop.wsRoot, studioRoot: shop.workshopRoot })
    expect(parentLinked.ok).toBe(true)
    const rParent = start(shop, createSandboxState(), { pluginRef: `ext:${parentLinked.item.slug}`, stages: FULL_STAGES }, { projectsFile })
    expect(rParent.ok).toBe(false)
    expect(rParent.status).toBe(400)
    expect(rParent.error).toContain("相同或重叠")
  })

  test("confirmFor 绑定解析目录:解绑并重绑同名目录 B 后,绝不用目录 A 的摘要确认目录 B", async () => {
    const shop = shopWithPlugin()
    const parentA = mkdtempSync(join(tmpdir(), "neko-ext-a-"))
    const parentB = mkdtempSync(join(tmpdir(), "neko-ext-b-"))
    try {
      const dirA = makePlugin(parentA, "same_slug", "same_id")
      const dirB = makePlugin(parentB, "same_slug", "same_id")
      const projectsFile = join(shop.workshopRoot, "runtime", "projects.json")
      expect(addLinkedProject(projectsFile, dirA, { workspace: shop.wsRoot, studioRoot: shop.workshopRoot }).ok).toBe(true)

      // 1. 目录 A 跑 case.exit20 拿到一次性确认许可
      const state = createSandboxState()
      const r1 = start(shop, state, { pluginRef: "ext:same_slug", entry: "case.exit20", stages: FULL_STAGES }, { projectsFile })
      expect(r1.ok).toBe(true)
      await waitEnd(state)
      if (state.cur && state.cur._digest) await state.cur._digest
      const grant = state.grant
      expect(grant).toBeTruthy()
      expect(grant.forRunId).toBe(r1.run.id)

      // 2. 解绑 A 并重绑同名目录 B(复用了 same_slug)
      expect(removeLinkedProject(projectsFile, "same_slug").ok).toBe(true)
      expect(addLinkedProject(projectsFile, dirB, { workspace: shop.wsRoot, studioRoot: shop.workshopRoot }).ok).toBe(true)

      // 3a. 模拟异步入口算完 A 的摘要后同步入口解析出 B(ctx.pluginDigestDir 与当前 target.dir 不一致):必须拒掉并清掉许可
      const r2 = start(shop, state, { pluginRef: "ext:same_slug", entry: "case.exit20", confirmFor: r1.run.id, stages: FULL_STAGES }, {
        projectsFile,
        pluginDigest: grant.pluginDigest,
        pluginDigestDir: dirA,
      })
      expect(r2.ok).toBe(false)
      expect(r2.status).toBe(400)
      expect(r2.error).toContain("目录已变化")
      expect(state.grant).toBeNull()

      // 3b. 经 startSandboxRunAsync(会传 pluginDigestDir=dirB)消费绑定 A 的许可 → 命中 consumeGrant 的 grant.pluginDir 校验
      state.grant = grant
      const r3 = await startSandboxRunAsync(state, { pluginRef: "ext:same_slug", entry: "case.exit20", confirmFor: r1.run.id, stages: FULL_STAGES }, shop.ctx({ projectsFile })) as Rec
      expect(r3.ok).toBe(false)
      expect(r3.status).toBe(400)
      expect(r3.error).toContain("目录已变化")
      expect(state.grant).toBeNull()

      // 3c. 直接同步调用 start() 且不传 pluginDigestDir → 同样由 consumeGrant 的 grant.pluginDir 拦截
      state.grant = grant
      const r4 = start(shop, state, { pluginRef: "ext:same_slug", entry: "case.exit20", confirmFor: r1.run.id, stages: FULL_STAGES }, { projectsFile })
      expect(r4.ok).toBe(false)
      expect(r4.status).toBe(400)
      expect(r4.error).toContain("目录已变化")
      expect(state.grant).toBeNull()
    } finally {
      try { rmSync(parentA, { recursive: true, force: true }) } catch {}
      try { rmSync(parentB, { recursive: true, force: true }) } catch {}
    }
  })

  test("阶段链:run 恒为最后一个且只出现一次,stop 只在 plugin-add 之前(或给沙箱里已有的 sb: 插件试运行前)", () => {
    const shop = shopWithPlugin()
    const bad = [undefined, [], ["plugin-add"], ["stop"], ["run", "stop"], ["stop", "run"], ["stop", "plugin-add", "stop", "run"], ["plugin-add", "stop", "run"], ["run", "run"], ["prepare", "run"], "run"]
    const state = createSandboxState()
    for (const stages of bad) {
      const r = start(shop, state, { stages })
      expect(r.ok).toBe(false)
      expect(r.status).toBe(400)
      expect(typeof r.error === "string" && r.error.length > 0).toBe(true)
      expect(state.cur).toBe(null)
    }
    // ws: 的 ["stop","run"] 是被「只停服务不放进插件」那条拦下的(不是阶段次序错);sb: 的 ["stop","run"] 正例见阶段链那一组
    const wsStopOnly = start(shop, state, { stages: ["stop", "run"] })
    expect(wsStopOnly.status).toBe(400)
    expect(wsStopOnly.error).toContain("停止沙箱服务")
    // 这些链一个进程都不该起:沙箱根目录是起进程之前才建的,它都还不存在
    expect(existsSync(shop.root)).toBe(false)
  })

  test("更新进行中(snapshot 各形态)拒绝试运行:429 update_running、文案明确、零进程;idle 且 running=false 放行", async () => {
    const shop = makeShop()
    writePin(shop)
    makeSandboxPlugin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const logs: string[] = []
    const active = [
      { phase: "checking" }, { phase: "testing" }, { phase: "downloading" }, { phase: "merging" },
      { phase: "verifying" }, { phase: "extracting" }, { phase: "applying" },
      { phase: "applying", running: false }, { phase: "idle", running: true }, () => ({ phase: "downloading" }),
    ]
    for (const upd of active) {
      for (const body of [
        { pluginRef: "ws:demo", entry: "case.ok", stages: FULL_STAGES },
        { pluginRef: "sb:demo", entry: "case.ok", stages: ["stop", "run"] },
      ]) {
        const r = start(shop, state, body, { update: upd, log: (m: string) => logs.push(m) })
        expect(r.ok, JSON.stringify(upd)).toBe(false)
        expect(r.status, JSON.stringify(upd)).toBe(429)
        expect(r.code).toBe("update_running")
        expect(r.error).toBe("工坊正在检查或安装更新,等它完成再试运行")
        expect(state.cur).toBe(null)
      }
    }
    expect(logs, "被拒的不该起任何阶段进程").toEqual([])
    expect(existsSync(join(shop.root, "sandbox.json"))).toBe(false)
    // 相位 idle 且 running=false:放行(forge 核对通过后正常起 run)
    const ok = start(shop, state, { pluginRef: "sb:demo", entry: "case.ok", stages: ["run"] }, { update: { phase: "idle", running: false } })
    try {
      expect(ok.ok, ok.error).toBe(true)
      const run = await waitEnd(state)
      expect(run.exitCode).toBe(0)
    } finally {
      await settle(state)
    }
  }, 60_000)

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

  test("阶段 1:摘要期间开始更新(活动相位或 running:true)—— 异步入口带确认算完摘要后 429 update_running、不起进程、不消费许可", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    try {
      // 先跑一次退 20 的,拿到一张 --yes 许可(同步入口默认摘要)
      expect(start(shop, state, { entry: "case.exit20" }).ok).toBe(true)
      const run1 = await waitEnd(state)
      expect(run1.exitCode).toBe(20)
      const ready = await waitConfirmable(state)
      expect(ready.canConfirm, "退 20 之后手里有一张许可").toBe(true)
      expect(state.grant && state.grant.forRunId).toBe(run1.id)
      const active = [
        { phase: "testing", running: false },
        { phase: "downloading", running: false },
        { phase: "merging", running: false },
        { phase: "verifying", running: false },
        { phase: "extracting", running: false },
        { phase: "applying", running: false },
        { phase: "idle", running: true },
      ]
      for (const snap of active) {
        const snapshot = { phase: "idle", running: false }
        // 异步入口一开始算摘要就把快照改成活动相位:模拟「算插件摘要期间用户点了更新」
        const pending = startSandboxRunAsync(
          state,
          { pluginRef: "ws:demo", entry: "case.exit20", stages: RUN_STAGES, confirmFor: run1.id },
          shop.ctx({ update: () => snapshot }),
        ) as Promise<Rec>
        Object.assign(snapshot, snap)
        const r = await pending
        expect(r.ok, JSON.stringify(snap)).toBe(false)
        expect(r.status, JSON.stringify(snap)).toBe(429)
        expect(r.code, JSON.stringify(snap)).toBe("update_running")
        expect(r.error, JSON.stringify(snap)).toBe("工坊正在检查或安装更新,等它完成再试运行")
        // 没建新记录、没起进程;那张许可还在(被挡不算消费)
        expect(state.cur.id, JSON.stringify(snap)).toBe(run1.id)
        expect(state.grant && state.grant.forRunId, JSON.stringify(snap)).toBe(run1.id)
      }
      // 对照:更新结束(idle 且 running=false),同一张许可照常换到 --yes(证明上面没被误清)
      const idle = { phase: "idle", running: false }
      const ok = await startSandboxRunAsync(
        state,
        { pluginRef: "ws:demo", entry: "case.exit20", stages: RUN_STAGES, confirmFor: run1.id },
        shop.ctx({ update: () => idle }),
      ) as Rec
      expect(ok.ok, ok.error).toBe(true)
      expect(ok.run.yesUsed).toBe(true)
      const run2 = await waitEnd(state)
      expect(run2.exitCode).toBe(0)
    } finally {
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

  test("probeSandboxEnvSync:探测跳过端口隔离(不挑端口、不传四个 NEKO_*_PORT),仍按白名单剔除父环境里的假密钥/token", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    tmpDirs.push(dir)
    const fake = makeFakePython(dir)
    const FAKE_SECRETS = {
      OPENAI_API_KEY: "sk-fake-123",
      NEKO_TOKEN: "fake-neko-token-123",
      NEKO_API_TOKEN: "fake-neko-api-123",
      ZCODE_TOKEN: "fake-zcode-123",
      ZCODE_OFFICIAL_ENDPOINT_TOKEN: "fake-token-123",
      GITHUB_TOKEN: "fake-gh-123",
      GH_TOKEN: "fake-gh-456",
    }
    const parentEnv = {
      PATH: "x", TEMP: "t", SystemRoot: "C:/Windows", USERPROFILE: "C:/u", HOME: "/h",
      PYTHONPATH: "leak-path", NEKO_CORPUS_DIR: "corpus-should-not-leak",
      NEKO_ZMQ_AGENT_PUSH_PORT: "48962", NEKO_MAIN_SERVER_PORT: "48911",
      NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
      ...FAKE_SECRETS,
    } as Record<string, string>
    const r = probeSandboxEnvSync(fake.python, join(dir, "sbx"), parentEnv as NodeJS.ProcessEnv)
    expect(r).toEqual({ pythonRuns: true, pythonHasVenv: true, uvOnPath: false, venvExists: false })
    const got = upperEnv(fake.readEnv())
    // 假 python 被调起时收到的环境里不能有父环境的假密钥/token、PYTHONPATH 或任何 NEKO_* 变量
    for (const k of [...Object.keys(FAKE_SECRETS), "PYTHONPATH", "NEKO_CORPUS_DIR"]) {
      expect(k in got, `${k} 不该传给探测子进程`).toBe(false)
    }
    expect(Object.keys(got).filter((k) => /^NEKO_/.test(k)), "探测不该带任何 NEKO_* 变量(也不该挑隔离端口)").toEqual([])
    for (const k of ISOLATED_PORT_KEYS) {
      expect(k in got, `${k} 不该出现在探测子进程环境里:探测跳过端口隔离,不挑端口也不继承父环境同名值`).toBe(false)
    }
    // 白名单与 PYTHON* 三项保持原样
    expect(got.PATH).toBe("x")
    expect(got.TEMP).toBe("t")
    expect(got.SYSTEMROOT).toBe("C:/Windows")
    expect(got.PYTHONUTF8).toBe("1")
    expect(got.PYTHONIOENCODING).toBe("utf-8")
    expect(got.PYTHONDONTWRITEBYTECODE).toBe("1")
  })

  test("probeSandboxEnv(异步):同样跳过端口隔离并剔除父环境里的假密钥/token,不因探测而挑端口", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-runner-")))
    tmpDirs.push(dir)
    const fake = makeFakePython(dir)
    const FAKE_SECRETS = {
      OPENAI_API_KEY: "sk-fake-123",
      NEKO_TOKEN: "fake-neko-token-123",
      NEKO_API_TOKEN: "fake-neko-api-123",
      ZCODE_TOKEN: "fake-zcode-123",
      ZCODE_OFFICIAL_ENDPOINT_TOKEN: "fake-token-123",
      GITHUB_TOKEN: "fake-gh-123",
      GH_TOKEN: "fake-gh-456",
    }
    const parentEnv = {
      PATH: "x", TEMP: "t", SystemRoot: "C:/Windows", USERPROFILE: "C:/u", HOME: "/h",
      PYTHONPATH: "leak-path", NEKO_CORPUS_DIR: "corpus-should-not-leak",
      NEKO_ZMQ_AGENT_PUSH_PORT: "48962", NEKO_MAIN_SERVER_PORT: "48911",
      NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
      ...FAKE_SECRETS,
    } as Record<string, string>
    const p = await probeSandboxEnv(fake.python, join(dir, "sbx"), parentEnv as NodeJS.ProcessEnv)
    expect(p).toEqual({ pythonHasVenv: true, uvOnPath: false, venvExists: false })
    const got = upperEnv(fake.readEnv())
    for (const k of [...Object.keys(FAKE_SECRETS), "PYTHONPATH", "NEKO_CORPUS_DIR"]) {
      expect(k in got, `${k} 不该传给探测子进程`).toBe(false)
    }
    expect(Object.keys(got).filter((k) => /^NEKO_/.test(k)), "探测不该带任何 NEKO_* 变量(也不该挑隔离端口)").toEqual([])
    for (const k of ISOLATED_PORT_KEYS) {
      expect(k in got, `${k} 不该出现在探测子进程环境里:探测跳过端口隔离,不挑端口也不继承父环境同名值`).toBe(false)
    }
    expect(got.PATH).toBe("x")
    expect(got.TEMP).toBe("t")
  })

  test("整行命令:绝对路径、带空格也加引号;装不了依赖时 install 是空串;带 --force 的停止只有这一行", () => {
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
    // 带 --force 的停止(面板的停止被 forge 拒绝、要人自己核对端口归属之后跑的那一条):只给整行文字、不做按钮,不带 --json
    // (总审查意见第 14 条)
    expect(c.stopForce).toBe(`${py} "${shop.forgeScript}" stop --root "${shop.root}" --force`)
    for (const line of [c.doctor, c.pluginRm("demo"), c.stopForce]) expect(line.startsWith(`${py} "${shop.forgeScript}" `)).toBe(true)
    const ok = sandboxCommandLines(shop.workshopRoot, paths, { pythonHasVenv: false, uvOnPath: true })
    expect(ok.install).toBe(`${py} "${shop.forgeScript}" install --root "${shop.root}"`)
    expect(ok.prepareExternal).toContain('--repo "<N.E.K.O 源码文件夹>"')
  })

  test("加引号的两份实现不走散:runner 的 quoteCmdArg(面板上给人复制的整行命令)和共享模块的 sandboxQuoteCmdArg(x, \"win32\")(二期的复现命令)对同一组输入结果相同", () => {
    // 两边各写一份(共享模块不引任何模块,引不了 runner 的那一个),所以拿一组刁钻的输入钉住:双引号、引号前面的反斜杠、
    // 结尾的反斜杠、只有反斜杠或引号的、空的、带空格的、带中文的
    const samples = [
      "C:\\Program Files\\py\\python.exe", "C:\\dir\\", "C:\\dir\\\\", "C:\\dir\\\\\\", 'a"b', 'a\\""b', 'a\\\\""b', '""', '"', '"""',
      "\\", "\\\\", "a\\", "", " ", "it's", "带 空格 的 路径", '{"text": "你好"}', "neko-sandbox/run-event@1",
    ]
    for (const s of samples) expect(sandboxQuoteCmdArg(s, "win32"), JSON.stringify(s)).toBe(quoteCmdArg(s))
    // 随机拼一批(只含会出事的几个字符),也一样
    let seed = 20261207
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
    const pool = ['a', "\\", '"', " ", "你", "/"]
    for (let i = 0; i < 500; i++) {
      const s = Array.from({ length: 1 + Math.floor(next() * 8) }, () => pool[Math.floor(next() * pool.length)]).join("")
      expect(sandboxQuoteCmdArg(s, "win32"), JSON.stringify(s)).toBe(quoteCmdArg(s))
    }
    // 加出来的确实是 win32 的规矩:外面一对双引号,里面的双引号前有反斜杠,结尾的反斜杠成对
    expect(quoteCmdArg('a"b\\')).toBe('"a\\"b\\\\"')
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

  test("子进程环境变量按白名单带:系统变量留,PYTHON* 三项设上,四个宿主端口换成隔离端口并覆盖父环境同名值(含大小写变体),PYTHONPATH 与密钥类变量一律不传", () => {
    const env = sandboxChildEnv({
      PATH: "x", Path: "y", TEMP: "t", SystemRoot: "C:/Windows", USERPROFILE: "C:/u", HOME: "/h",
      NEKO_CORPUS_DIR: "/corpus", PYTHONPATH: "leak", PYTHONUTF8: "0",
      NEKO_ZMQ_AGENT_PUSH_PORT: "48962", NEKO_MAIN_SERVER_PORT: "48911",
      NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
      neko_memory_server_port: "45091", Neko_Tool_Server_Port: "45092",
      OPENAI_API_KEY: "sk-secret", NEKO_TOKEN: "fake-neko-token-123", NEKO_API_TOKEN: "fake-neko-api-123",
      GITHUB_TOKEN: "fake-gh-123", GH_TOKEN: "fake-gh-456", ZCODE_TOKEN: "tok", OTHER: "1",
    } as NodeJS.ProcessEnv)
    // 改期望的理由:阶段 2 起 sandboxChildEnv 还要带 NEKO_MEMORY_SERVER_PORT / NEKO_TOOL_SERVER_PORT(共四个隔离端口),
    // 不再是阶段 1 的两个端口。原来「逐键全等 + 密钥/白名单外变量一个不留」的强度保留:
    // 四个端口先用 isolatedPortsOf 逐条核(存在、合法、两两互不相同、避开六个真实 N.E.K.O 默认端口),剩下的键再做整对象全等。
    const ports = isolatedPortsOf(env as Rec)
    expect(ports.push).not.toBe(48962)
    expect(ports.main).not.toBe(48911)
    expect(ports.memory).not.toBe(48912)
    expect(ports.tool).not.toBe(48915)
    const { NEKO_ZMQ_AGENT_PUSH_PORT: _push, NEKO_MAIN_SERVER_PORT: _main, NEKO_MEMORY_SERVER_PORT: _memory, NEKO_TOOL_SERVER_PORT: _tool, ...rest } = env as Rec
    expect(rest).toEqual({
      PATH: "x", Path: "y", TEMP: "t", SystemRoot: "C:/Windows", USERPROFILE: "C:/u", HOME: "/h",
      PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1",
    })
    for (const k of ["PYTHONPATH", "NEKO_CORPUS_DIR", "OPENAI_API_KEY", "NEKO_TOKEN", "NEKO_API_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "ZCODE_TOKEN", "OTHER", "neko_memory_server_port", "Neko_Tool_Server_Port"]) {
      expect(k in env, k + " 不该传给子进程").toBe(false)
    }
  })
})

// ---------------------------------------------------------------- 沙箱端口隔离(阶段 1):所有起宿主的路径都带隔离端口,旧服务必须重启

// 最小的「像 forge 一样复用宿主」的假脚本:run/start 前看 <ROOT>/sandbox.json,端口 /health 回 200 就复用旧宿主
// (不比较 env,照 sandbox.py:1643-1686 的 _ensure_server);否则起一个 __host 子进程:宿主听 127.0.0.1 的随机端口,
// 只回 /health 200,把自己的 { pid, port, pushPort, mainPort } 写进 info 文件。stop 杀 sandbox.json 里的 pid 并删状态文件。
// 给「旧宿主还在时只跑 run 会被复用、restart(stop→start)后新宿主才拿到隔离 env」用。
const ENSURE_SERVER_FAKE = `
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer, get } from "node:http"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
const SELF = fileURLToPath(import.meta.url)
const RUN_EVENT_SCHEMA = "neko-sandbox/run-event@1"
const emit = (step, status, extra = {}) => process.stdout.write(JSON.stringify({ schema: RUN_EVENT_SCHEMA, ts: new Date().toISOString(), step, status, ...extra }) + "\\n")
const arg = (name) => process.argv[process.argv.indexOf(name) + 1]
const root = arg("--root") || "."
const stateFile = join(root, "sandbox.json")
const repoDir = () => {
  try { const c = JSON.parse(readFileSync(join(root, "config.json"), "utf8")); if (c && typeof c.repo === "string" && c.repo) return c.repo } catch {}
  return join(root, "repo")
}
const pluginFileOf = (pluginId) => join(repoDir(), "plugin", "plugins", String(pluginId || ""), "version.txt")
const seen = () => ({
  argv: process.argv.slice(2), cwd: process.cwd(), script: SELF,
  env: {
    PYTHONUTF8: process.env.PYTHONUTF8 ?? null,
    PYTHONPATH: process.env.PYTHONPATH ?? null,
    NEKO_ZMQ_AGENT_PUSH_PORT: process.env.NEKO_ZMQ_AGENT_PUSH_PORT ?? null,
    NEKO_MAIN_SERVER_PORT: process.env.NEKO_MAIN_SERVER_PORT ?? null,
    NEKO_MEMORY_SERVER_PORT: process.env.NEKO_MEMORY_SERVER_PORT ?? null,
    NEKO_TOOL_SERVER_PORT: process.env.NEKO_TOOL_SERVER_PORT ?? null,
  },
})
const getJson = (port, path) => new Promise((resolve) => {
  const req = get({ host: "127.0.0.1", port, path, agent: false, timeout: 2000 }, (res) => {
    let body = ""
    res.setEncoding("utf8")
    res.on("data", (c) => { body += c })
    res.on("end", () => { try { resolve(res.statusCode === 200 ? JSON.parse(body) : null) } catch { resolve(null) } })
  })
  req.on("error", () => resolve(null))
  req.on("timeout", () => { req.destroy(); resolve(null) })
})
const health = (port) => getJson(port, "/health").then((v) => !!v)
async function launchHost(pluginId) {
  const info = join(root, "host-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".json")
  const child = spawn(process.execPath, [SELF, "__host", info, pluginFileOf(pluginId)], { env: process.env, stdio: "ignore", windowsHide: true, detached: true })
  child.unref()
  for (let i = 0; i < 400 && !existsSync(info); i++) await sleep(25)
  if (!existsSync(info)) throw new Error("host did not start")
  const infoDoc = JSON.parse(readFileSync(info, "utf8"))
  writeFileSync(stateFile, JSON.stringify({ pid: infoDoc.pid, port: infoDoc.port, root, repo: repoDir(), log: join(root, "logs", "server.log"), mode: "start", started_at: "2026-01-01 00:00:00" }, null, 2), "utf8")
  return infoDoc
}
async function ensureServer(pluginId) {
  if (existsSync(stateFile)) {
    try {
      const st = JSON.parse(readFileSync(stateFile, "utf8"))
      if (st && st.port && await health(Number(st.port))) return { reused: true, pid: st.pid, port: st.port }
    } catch {}
  }
  const info = await launchHost(pluginId)
  return { reused: false, ...info }
}
if (process.argv[2] === "__host") {
  const info = process.argv[3]
  let version = null
  try { version = readFileSync(process.argv[4], "utf8").trim() } catch {}
  const server = createServer((req, res) => {
    if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status: "ok" })) }
    else if (req.url === "/plugin-version") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version })) }
    else { res.writeHead(404); res.end("{}") }
  })
  server.listen(0, "127.0.0.1", () => {
    writeFileSync(info, JSON.stringify({
      pid: process.pid, port: server.address().port,
      pushPort: process.env.NEKO_ZMQ_AGENT_PUSH_PORT ?? null,
      mainPort: process.env.NEKO_MAIN_SERVER_PORT ?? null,
      memoryPort: process.env.NEKO_MEMORY_SERVER_PORT ?? null,
      toolPort: process.env.NEKO_TOOL_SERVER_PORT ?? null,
      version,
    }), "utf8")
  })
  setTimeout(() => process.exit(0), 60_000)
} else if (process.argv[2] === "stop") {
  let pid = null
  try { pid = JSON.parse(readFileSync(stateFile, "utf8")).pid } catch {}
  if (Number.isInteger(pid) && pid > 0) {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
    else { try { process.kill(pid, "SIGKILL") } catch {} }
  }
  rmSync(stateFile, { force: true })
  emit("stop", "ok", { duration_ms: 1, exit_code: 0, data: seen() })
} else if (process.argv[2] === "run") {
  const host = await ensureServer(process.argv[3])
  const pv = await getJson(Number(host.port), "/plugin-version")
  emit("run", "ok", { exit_code: 0, data: { ...seen(), host, executed: pv ? pv.version : null } })
} else if (process.argv[2] === "start") {
  const host = await launchHost("")
  emit("start", "ok", { duration_ms: 1, exit_code: 0, data: { ...seen(), host: { reused: false, ...host } } })
} else {
  emit(String(process.argv[2] || "unknown"), "fail", { exit_code: 2, detail: "unsupported" })
}
`

// 阶段 2 的假 forge 夹具:在事件里记下子进程实际收到的四个隔离端口与密钥抽样键(原 test/fixtures/sandbox-fake.mjs
// 只记 push/main 两个;阶段 2 不改夹具,改在测试里给需要四个端口的用例用这一份最小假 forge)。
// run / start / stop / plugin-add 都发 ok 事件;start 照真脚本写 sandbox.json(pid 是自己的),stop 删状态文件。
const FOUR_PORT_FAKE = `
import { rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
const RUN_EVENT_SCHEMA = "neko-sandbox/run-event@1"
const emit = (step, status, extra = {}) => process.stdout.write(JSON.stringify({ schema: RUN_EVENT_SCHEMA, ts: new Date().toISOString(), step, status, ...extra }) + "\\n")
const arg = (name) => process.argv[process.argv.indexOf(name) + 1]
const cmd = process.argv[2] || "unknown"
const root = resolve(arg("--root") || ".")
const seen = {
  argv: process.argv.slice(2),
  env: {
    PYTHONUTF8: process.env.PYTHONUTF8 ?? null,
    PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? null,
    PYTHONDONTWRITEBYTECODE: process.env.PYTHONDONTWRITEBYTECODE ?? null,
    PYTHONPATH: process.env.PYTHONPATH ?? null,
    NEKO_ZMQ_AGENT_PUSH_PORT: process.env.NEKO_ZMQ_AGENT_PUSH_PORT ?? null,
    NEKO_MAIN_SERVER_PORT: process.env.NEKO_MAIN_SERVER_PORT ?? null,
    NEKO_MEMORY_SERVER_PORT: process.env.NEKO_MEMORY_SERVER_PORT ?? null,
    NEKO_TOOL_SERVER_PORT: process.env.NEKO_TOOL_SERVER_PORT ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    ZCODE_OFFICIAL_ENDPOINT_TOKEN: process.env.ZCODE_OFFICIAL_ENDPOINT_TOKEN ?? null,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
    GH_TOKEN: process.env.GH_TOKEN ?? null,
    NEKO_API_TOKEN: process.env.NEKO_API_TOKEN ?? null,
  },
}
if (cmd === "stop") {
  rmSync(join(root, "sandbox.json"), { force: true })
  emit("stop", "ok", { data: seen })
} else if (cmd === "start") {
  writeFileSync(join(root, "fake-start-called"), String(process.pid), "utf8")
  writeFileSync(join(root, "sandbox.json"), JSON.stringify({
    pid: process.pid, port: 43117, root, repo: join(root, "repo"),
    log: join(root, "logs", "server.log"), mode: "start", started_at: "2026-01-01 00:00:00",
  }, null, 2), "utf8")
  emit("start", "ok", { duration_ms: 1, exit_code: 0, data: seen })
} else if (cmd === "plugin-add") {
  emit("plugin-add", "ok", { duration_ms: 1, exit_code: 0, data: seen })
} else {
  emit(cmd, "ok", { exit_code: 0, data: seen })
}
`

describe("沙箱端口隔离(阶段 1):隔离端口、起宿主路径与旧服务重启", () => {
  test("pickSandboxIsolatedPorts:每次现挑四个两两互不相同、1-65535、避开真实 N.E.K.O 六个默认端口、当前真能绑上的本机回环端口", async () => {
    // 改期望的理由:阶段 2 起隔离端口从两个扩到四个(新增 memory/tool),断言强度只增不减:四个都查范围、六个默认端口、两两不同、真能绑上。
    for (let i = 0; i < 2; i++) {
      const quad = pickSandboxIsolatedPorts()
      const values = [quad.pushPort, quad.mainPort, quad.memoryPort, quad.toolPort]
      for (const p of values) {
        expect(Number.isInteger(p), "端口是整数").toBe(true)
        expect(p).toBeGreaterThanOrEqual(1)
        expect(p).toBeLessThanOrEqual(65535)
        for (const banned of REAL_NEKO_PORTS) expect(p, "不能是真实 N.E.K.O 的端口 " + banned).not.toBe(banned)
      }
      expect(new Set(values).size, "四个隔离端口必须两两互不相同").toBe(4)
      // 真的是空闲端口:此刻四个都能在 127.0.0.1 上绑上
      for (const p of values) expect(await canBindLoopback(p), "端口 " + p + " 当前空闲").toBe(true)
    }
    // excludePorts 也要覆盖四个端口:刚挑出来的四个再作为 excludePorts 传进去,下一组一个都不能撞上
    const first = pickSandboxIsolatedPorts()
    const excluded = new Set([first.pushPort, first.mainPort, first.memoryPort, first.toolPort])
    const next = pickSandboxIsolatedPorts([...excluded])
    for (const p of [next.pushPort, next.mainPort, next.memoryPort, next.toolPort]) {
      expect(excluded.has(p), "excludePorts 里的端口不能再被挑中: " + p).toBe(false)
    }
  }, 30_000)

  test("sandboxChildEnv:端口挑选可注入四个端口,父环境同名变量一律覆盖(含大小写变体);不合法/重复/落在禁用端口的注入被拒;原有 PYTHON* 与白名单不破坏", () => {
    // 改期望的理由:旧注入器只返回 { pushPort, mainPort } 两个端口;阶段 2 起要返回四个(push/main/memory/tool),
    // 旧的两端口注入器、缺端口/重复/越界/禁用端口的注入一律拒;整对象全等与白名单/密钥断言保持原强度。
    const e1 = sandboxChildEnv(
      {
        PATH: "x", NEKO_ZMQ_AGENT_PUSH_PORT: "48962", NEKO_MAIN_SERVER_PORT: "48911",
        NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
        OPENAI_API_KEY: "sk-secret", NEKO_CORPUS_DIR: "/c",
      } as NodeJS.ProcessEnv,
      { pickPorts: () => ({ pushPort: 45001, mainPort: 45002, memoryPort: 45003, toolPort: 45004 }) },
    )
    expect(e1).toEqual({
      PATH: "x",
      PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1",
      NEKO_ZMQ_AGENT_PUSH_PORT: "45001", NEKO_MAIN_SERVER_PORT: "45002",
      NEKO_MEMORY_SERVER_PORT: "45003", NEKO_TOOL_SERVER_PORT: "45004",
    })
    // 父环境带着另一组假端口(含大小写变体):仍被注入值覆盖,小写/混合大小写键也不漏进子进程环境
    const e2 = sandboxChildEnv(
      {
        NEKO_ZMQ_AGENT_PUSH_PORT: "45011", NEKO_MAIN_SERVER_PORT: "45012",
        NEKO_MEMORY_SERVER_PORT: "45013", NEKO_TOOL_SERVER_PORT: "45014",
        neko_zqm_agent_push_port: "45095", neko_main_server_port: "45096",
        neko_memory_server_port: "45093", Neko_Tool_Server_Port: "45094",
      } as NodeJS.ProcessEnv,
      { pickPorts: () => ({ pushPort: 45005, mainPort: 45006, memoryPort: 45007, toolPort: 45008 }) },
    )
    expect([e2.NEKO_ZMQ_AGENT_PUSH_PORT, e2.NEKO_MAIN_SERVER_PORT, e2.NEKO_MEMORY_SERVER_PORT, e2.NEKO_TOOL_SERVER_PORT])
      .toEqual(["45005", "45006", "45007", "45008"])
    for (const k of ["neko_zqm_agent_push_port", "neko_main_server_port", "neko_memory_server_port", "Neko_Tool_Server_Port"]) {
      expect(k in e2, k + " 不该传给子进程").toBe(false)
    }
    // 数组形式注入同样认四个端口(旧契约支持 [push, main],阶段 2 扩到四个)
    const e3 = sandboxChildEnv({} as NodeJS.ProcessEnv, { pickPorts: () => [45009, 45010, 45019, 45020] as any })
    expect([e3.NEKO_ZMQ_AGENT_PUSH_PORT, e3.NEKO_MAIN_SERVER_PORT, e3.NEKO_MEMORY_SERVER_PORT, e3.NEKO_TOOL_SERVER_PORT])
      .toEqual(["45009", "45010", "45019", "45020"])
    // 注入的挑选结果也要守规矩:真实默认端口、重复、越界、缺失、不合法都不行
    const good = { pushPort: 45001, mainPort: 45002, memoryPort: 45003, toolPort: 45004 }
    const slots = ["pushPort", "mainPort", "memoryPort", "toolPort"] as const
    for (const banned of REAL_NEKO_PORTS) {
      for (const slot of slots) {
        const bad = { ...good, [slot]: banned }
        expect(() => sandboxChildEnv({} as NodeJS.ProcessEnv, { pickPorts: () => bad }), JSON.stringify(bad)).toThrow()
      }
    }
    for (let i = 0; i < slots.length; i++) {
      for (let j = i + 1; j < slots.length; j++) {
        const bad = { ...good, [slots[j]]: good[slots[i]] }
        expect(() => sandboxChildEnv({} as NodeJS.ProcessEnv, { pickPorts: () => bad }), JSON.stringify(bad)).toThrow()
      }
    }
    for (const badVal of [0, -1, 65536, 70000, 1.5, NaN, "abc", "", null, undefined]) {
      const bad = { ...good, toolPort: badVal }
      expect(() => sandboxChildEnv({} as NodeJS.ProcessEnv, { pickPorts: () => bad }), JSON.stringify(bad)).toThrow()
    }
    // 缺端口(阶段 1 只返回两个端口的旧注入器、或长度不够的数组)也要拒
    expect(() => sandboxChildEnv({} as NodeJS.ProcessEnv, { pickPorts: () => ({ pushPort: 45001, mainPort: 45002 }) as any })).toThrow()
    expect(() => sandboxChildEnv({} as NodeJS.ProcessEnv, { pickPorts: () => [45001, 45002] as any })).toThrow()
    expect(() => sandboxChildEnv({} as NodeJS.ProcessEnv, { pickPorts: () => [45001, 45002, 45003] as any })).toThrow()
    // 挑选器返回 null / 字符串 / 空对象也不行
    for (const bad of [null, "45001,45002,45003,45004", {}, []]) {
      expect(() => sandboxChildEnv({} as NodeJS.ProcessEnv, { pickPorts: () => bad as any }), JSON.stringify(bad)).toThrow()
    }
    // excludePorts(工坊自己的端口)同样不许落在任何一个隔离端口上
    for (const slot of slots) {
      expect(() => sandboxChildEnv({} as NodeJS.ProcessEnv, { pickPorts: () => good, excludePorts: [good[slot]] }), "excludePorts=" + good[slot]).toThrow()
    }
  })

  test("试运行路径 startSandboxRun:假 forge 子进程实际拿到的四个端口合法、两两互不相同、覆盖父环境 48962/48911/48912/48915;ctx.pickSandboxPorts 可注入确定值", async () => {
    const shop = makeShop({ forge: FOUR_PORT_FAKE })
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const parentEnv = {
      ...(shop.ctx().env as Rec),
      NEKO_ZMQ_AGENT_PUSH_PORT: "48962", NEKO_MAIN_SERVER_PORT: "48911",
      NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
    }
    try {
      const r = start(shop, state, { entry: "case.ok" }, { env: parentEnv })
      expect(r.ok, r.error).toBe(true)
      const run = await waitEnd(state)
      expect(run.exitCode).toBe(0)
      const env = JSON.parse(textsOf(state).at(-1)!).data.env as Rec
      const ports = isolatedPortsOf(env)
      expect(ports.push).not.toBe(48962)
      expect(ports.main).not.toBe(48911)
      expect(ports.memory).not.toBe(48912)
      expect(ports.tool).not.toBe(48915)
      // 注入:下一轮换一组假父环境值(含上游另外两个默认端口 48914/48916),子进程拿到的就是注入的四个端口
      const injected = start(shop, state, { entry: "case.ok" }, {
        env: {
          ...parentEnv,
          NEKO_ZMQ_AGENT_PUSH_PORT: "48914", NEKO_MAIN_SERVER_PORT: "48916",
          NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
        },
        pickSandboxPorts: () => ({ pushPort: 45021, mainPort: 45022, memoryPort: 45023, toolPort: 45024 }),
      })
      expect(injected.ok, injected.error).toBe(true)
      const run2 = await waitEnd(state)
      expect(run2.exitCode).toBe(0)
      const env2 = JSON.parse(textsOf(state).at(-1)!).data.env as Rec
      expect(env2.NEKO_ZMQ_AGENT_PUSH_PORT).toBe("45021")
      expect(env2.NEKO_MAIN_SERVER_PORT).toBe("45022")
      expect(env2.NEKO_MEMORY_SERVER_PORT).toBe("45023")
      expect(env2.NEKO_TOOL_SERVER_PORT).toBe("45024")
      // 工坊路由走的异步入口 startSandboxRunAsync 同样把四个隔离端口带进子进程(它最终交给 startSandboxRun)
      const rAsync = await startSandboxRunAsync(state, { pluginRef: "ws:demo", entry: "case.ok", stages: RUN_STAGES }, shop.ctx({ env: parentEnv })) as Rec
      expect(rAsync.ok, rAsync.error).toBe(true)
      const run3 = await waitEnd(state)
      expect(run3.exitCode).toBe(0)
      const env3 = JSON.parse(textsOf(state).at(-1)!).data.env as Rec
      const p3 = isolatedPortsOf(env3)
      expect(p3.push).not.toBe(48962)
      expect(p3.main).not.toBe(48911)
      expect(p3.memory).not.toBe(48912)
      expect(p3.tool).not.toBe(48915)
    } finally {
      await settle(state)
    }
  }, 60_000)

  test("本地假接收器:父环境里的真实端口被本机临时接收器占住,试运行子进程只连自己的隔离端口(连不上、不挂住、接收器 0 命中)", async () => {
    const shop = makeShop()
    writePin(shop)
    makePlugin(shop.wsRoot)
    const state = createSandboxState()
    const hits = { push: 0, main: 0 }
    const listenReceiver = (onHit: () => void) => new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) => {
      const sockets = new Set<any>()
      const srv = createServer((sock) => {
        onHit()
        sockets.add(sock)
        sock.on("close", () => sockets.delete(sock))
        sock.destroy()
      })
      srv.once("error", reject)
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address()
        const port = addr && typeof addr === "object" ? addr.port : 0
        resolve({
          port,
          close: () => new Promise<void>((res) => {
            for (const s of sockets) { try { s.destroy() } catch { /* 只是收尾 */ } }
            srv.close(() => res())
          }),
        })
      })
    })
    const recvPush = await listenReceiver(() => { hits.push++ })
    const recvMain = await listenReceiver(() => { hits.main++ })
    try {
      const parentEnv = {
        ...(shop.ctx().env as Rec),
        NEKO_ZMQ_AGENT_PUSH_PORT: String(recvPush.port), NEKO_MAIN_SERVER_PORT: String(recvMain.port),
        NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
      }
      const t0 = Date.now()
      const r = start(shop, state, { entry: "case.portprobe" }, { env: parentEnv })
      expect(r.ok, r.error).toBe(true)
      const run = await waitEnd(state, 15_000)
      expect(run.alive, "子进程不该挂住").toBe(false)
      expect(run.timedOut).toBe(false)
      expect(run.exitCode).toBe(0)
      expect(Date.now() - t0, "从起到结束要在限定时间内").toBeLessThan(15_000)
      const data = JSON.parse(textsOf(state).at(-1)!).data as Rec
      // 这个假脚本(默认夹具)只记 push/main 两个端口;四个端口的完整断言在 startSandboxRun 那条用例里
      const pushPort = isolatedPortValueOf(data.env.NEKO_ZMQ_AGENT_PUSH_PORT, "NEKO_ZMQ_AGENT_PUSH_PORT")
      const mainPort = isolatedPortValueOf(data.env.NEKO_MAIN_SERVER_PORT, "NEKO_MAIN_SERVER_PORT")
      expect(pushPort).not.toBe(mainPort)
      // 子进程拿到的隔离端口和父环境里的「真实端口」(接收器占着的那两个)都不是同一个
      expect(String(pushPort)).not.toBe(String(recvPush.port))
      expect(String(mainPort)).not.toBe(String(recvMain.port))
      expect(data.env.NEKO_ZMQ_AGENT_PUSH_PORT).not.toBe(String(recvPush.port))
      expect(data.env.NEKO_MAIN_SERVER_PORT).not.toBe(String(recvMain.port))
      // 子进程向自己配置的端口试连:没有接收者 → 很快被拒,不是连上了、也不是挂到超时
      expect(data.probe.push.port).toBe(pushPort)
      expect(data.probe.main.port).toBe(mainPort)
      expect(data.probe.push.connected, "不能连上父环境里的真实端口").toBe(false)
      expect(data.probe.main.connected, "不能连上父环境里的真实端口").toBe(false)
      expect(data.probe.push.code).not.toBe("CONNECTED")
      expect(data.probe.main.code).not.toBe("CONNECTED")
      expect(data.probe.push.code).not.toBe("TIMEOUT")
      expect(data.probe.main.code).not.toBe("TIMEOUT")
      await sleep(100)
      // 假接收器占着父环境里的「真实端口」:一个连接都没收到
      expect(hits).toEqual({ push: 0, main: 0 })
    } finally {
      await settle(state)
      await recvPush.close()
      await recvMain.close()
    }
  }, 60_000)

  test("启停路径 service start:假 forge 子进程实际拿到四个隔离端口(覆盖父环境 48962/48911/48912/48915);ctx.pickSandboxPorts 注入同样生效", async () => {
    const shop = makeShop({ forge: FOUR_PORT_FAKE })
    writePin(shop)
    touch(join(shop.root, "config.json"), JSON.stringify({ mode: "cloned" }))
    const state = createSandboxState()
    const parentEnv = {
      ...(shop.ctx().env as Rec),
      NEKO_ZMQ_AGENT_PUSH_PORT: "48962", NEKO_MAIN_SERVER_PORT: "48911",
      NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
    }
    try {
      const r = startSandboxServiceOp(state, "start", shop.ctx({
        env: parentEnv,
        pickSandboxPorts: () => ({ pushPort: 45031, mainPort: 45032, memoryPort: 45033, toolPort: 45034 }),
      })) as Rec
      expect(r.ok, r.error).toBe(true)
      const op = await waitOpEnd(state)
      expect(op.exitCode).toBe(0)
      const ev = JSON.parse(opTexts(state)[0]) as Rec
      expect(ev.data.env.NEKO_ZMQ_AGENT_PUSH_PORT).toBe("45031")
      expect(ev.data.env.NEKO_MAIN_SERVER_PORT).toBe("45032")
      expect(ev.data.env.NEKO_MEMORY_SERVER_PORT).toBe("45033")
      expect(ev.data.env.NEKO_TOOL_SERVER_PORT).toBe("45034")
      // 换回真实挑选器再起一次(先清掉状态文件,单独 start 才不会被旧记录拦住)
      rmSync(join(shop.root, "sandbox.json"), { force: true })
      const r2 = startSandboxServiceOp(state, "start", shop.ctx({ env: parentEnv })) as Rec
      expect(r2.ok, r2.error).toBe(true)
      const op2 = await waitOpEnd(state)
      expect(op2.exitCode).toBe(0)
      const ev2 = JSON.parse(opTexts(state)[0]) as Rec
      const ports = isolatedPortsOf(ev2.data.env)
      expect(ports.push).not.toBe(48962)
      expect(ports.main).not.toBe(48911)
      expect(ports.memory).not.toBe(48912)
      expect(ports.tool).not.toBe(48915)
    } finally {
      await settleOp(state)
    }
  }, 60_000)

  test("启停路径 service restart:先 stop 再 start,两个阶段的子进程环境都带同一组四个隔离端口(覆盖父环境 48962/48911/48912/48915)", async () => {
    const shop = makeShop({ forge: FOUR_PORT_FAKE })
    writePin(shop)
    touch(join(shop.root, "config.json"), JSON.stringify({ mode: "cloned" }))
    touch(join(shop.root, "sandbox.json"), JSON.stringify({ pid: 424242, port: 43117 }))
    const state = createSandboxState()
    const parentEnv = {
      ...(shop.ctx().env as Rec),
      NEKO_ZMQ_AGENT_PUSH_PORT: "48962", NEKO_MAIN_SERVER_PORT: "48911",
      NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
    }
    try {
      const r = startSandboxServiceOp(state, "restart", shop.ctx({ env: parentEnv })) as Rec
      expect(r.ok, r.error).toBe(true)
      const op = await waitOpEnd(state)
      expect(op.exitCode).toBe(0)
      expect(op.stages.map((s: Rec) => s.name)).toEqual(["stop", "start"])
      const evs = opTexts(state).map((t) => JSON.parse(t) as Rec)
      const stopEv = evs.find((e) => e.step === "stop")!
      const startEv = evs.find((e) => e.step === "start")!
      const p1 = isolatedPortsOf(stopEv.data.env)
      const p2 = isolatedPortsOf(startEv.data.env)
      expect(p1.push).not.toBe(48962)
      expect(p1.main).not.toBe(48911)
      expect(p1.memory).not.toBe(48912)
      expect(p1.tool).not.toBe(48915)
      expect(p2.push).not.toBe(48962)
      expect(p2.main).not.toBe(48911)
      expect(p2.memory).not.toBe(48912)
      expect(p2.tool).not.toBe(48915)
      // 同一次启停的 stop 与 start 共用一份环境:两个阶段拿到的四个端口一致
      expect(p2).toEqual(p1)
      // restart 之后状态文件是新 start 写的(旧的 pid 换掉了)
      const st = JSON.parse(readFileSync(join(shop.root, "sandbox.json"), "utf8")) as Rec
      expect(st.pid).toBe(op.pid)
    } finally {
      await settleOp(state)
    }
  }, 60_000)

  test("单独启动遇到仍活着的旧服务记录(sandbox.json 里的 pid 还在)被拒(409 service_recorded)、不起进程;pid 不是活进程时照常允许启动", async () => {
    const shop = makeShop()
    writePin(shop)
    touch(join(shop.root, "config.json"), JSON.stringify({ mode: "cloned" }))
    const state = createSandboxState()
    const logs: string[] = []
    try {
      // 旧服务还活着(用测试进程自己的 pid 当「活着的旧宿主」)
      touch(join(shop.root, "sandbox.json"), JSON.stringify({ pid: process.pid, port: 43117 }))
      const blocked = startSandboxServiceOp(state, "start", shop.ctx({ log: (m: string) => logs.push(m) })) as Rec
      expect(blocked.ok).toBe(false)
      expect(blocked.status).toBe(409)
      expect(blocked.code).toBe("service_recorded")
      expect(blocked.error).toContain("重启")
      expect(blocked.error).toContain("停止")
      expect(state.svc).toBe(null)
      expect(logs).toEqual([])
      expect(existsSync(join(shop.root, "fake-start-called")), "被拒的不该起进程").toBe(false)
      // 记录里的 pid 不是活进程(已退出/不合法):不挡启动
      touch(join(shop.root, "sandbox.json"), JSON.stringify({ pid: 0, port: 43117 }))
      const ok = startSandboxServiceOp(state, "start", shop.ctx({ log: (m: string) => logs.push(m) })) as Rec
      expect(ok.ok, ok.error).toBe(true)
      const op = await waitOpEnd(state)
      expect(op.exitCode).toBe(0)
      expect(existsSync(join(shop.root, "fake-start-called"))).toBe(true)
    } finally {
      await settleOp(state)
    }
  }, 60_000)

  test("旧服务必须重启:只跑 run 的链被 forge _ensure_server 复用旧宿主(旧宿主拿不到新环境);restart(stop→start)后旧宿主被停掉、新宿主拿到隔离端口", async () => {
    const shop = makeShop({ forge: ENSURE_SERVER_FAKE })
    writePin(shop)
    makeSandboxPlugin(shop) // 这里显式给 ["run"] 证明只跑 run 的反例;路由给 sb: 的是 ["stop","run"](见下一条)
    const state = createSandboxState()
    const hostFiles = () => readdirSync(shop.root).filter((f) => /^host-.*\.json$/.test(f)).sort()
    const hostDocs = () => hostFiles().map((f) => JSON.parse(readFileSync(join(shop.root, f), "utf8")) as Rec)
    const pids: number[] = []
    try {
      // 旧环境的宿主(没有隔离端口:模拟升级前/直接连默认端口的旧服务)
      const oldInfoPath = join(shop.root, "host-old.json")
      const oldEnv = { ...(process.env as Rec) }
      delete oldEnv.NEKO_ZMQ_AGENT_PUSH_PORT
      delete oldEnv.NEKO_MAIN_SERVER_PORT
      delete oldEnv.NEKO_MEMORY_SERVER_PORT
      delete oldEnv.NEKO_TOOL_SERVER_PORT
      const oldChild = spawn(process.execPath, [shop.forgeScript, "__host", oldInfoPath], {
        env: oldEnv as NodeJS.ProcessEnv, stdio: "ignore", windowsHide: true, detached: true,
      })
      oldChild.unref()
      let deadline = Date.now() + 10_000
      while (!existsSync(oldInfoPath) && Date.now() < deadline) await sleep(25)
      expect(existsSync(oldInfoPath), "旧宿主起来了").toBe(true)
      const oldHost = JSON.parse(readFileSync(oldInfoPath, "utf8")) as Rec
      pids.push(oldHost.pid)
      expect(oldHost.pushPort).toBe(null)
      expect(oldHost.mainPort).toBe(null)
      expect(oldHost.memoryPort).toBe(null)
      expect(oldHost.toolPort).toBe(null)
      touch(join(shop.root, "sandbox.json"), JSON.stringify({
        pid: oldHost.pid, port: oldHost.port, root: shop.root, repo: join(shop.root, "repo"),
        log: join(shop.root, "logs", "server.log"), mode: "start", started_at: "2026-01-01 00:00:00",
      }))

      // 1) 只给 ["run"] 的试运行:forge 看到 sandbox.json + /health 200 就复用旧宿主,不换 env
      //    (路由现在给 sb: 的是 ["stop","run"],不再只跑 run;这里保留这条反例钉住「只跑 run 会复用旧宿主」)
      const tr = start(shop, state, { pluginRef: "sb:demo", entry: "case.ok" }, {
        env: {
          ...(shop.ctx().env as Rec),
          NEKO_ZMQ_AGENT_PUSH_PORT: "48962", NEKO_MAIN_SERVER_PORT: "48911",
          NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
        },
      })
      expect(tr.ok, tr.error).toBe(true)
      const trialRun = await waitEnd(state)
      expect(trialRun.exitCode).toBe(0)
      const trialEv = JSON.parse(textsOf(state).at(-1)!) as Rec
      expect(trialEv.data.host).toMatchObject({ reused: true, pid: oldHost.pid, port: oldHost.port })
      // 试运行自己的 forge 进程带着四个隔离端口(所以事件里的 env 有),但被复用的旧宿主没换环境
      isolatedPortsOf(trialEv.data.env)
      expect(hostFiles(), "只跑 run 没有起新宿主").toEqual(["host-old.json"])
      expect(JSON.parse(readFileSync(oldInfoPath, "utf8")), "旧宿主的环境没变").toEqual(oldHost)
      expect(oldHost.pushPort).toBe(null)
      expect(oldHost.mainPort).toBe(null)
      expect(oldHost.memoryPort).toBe(null)
      expect(oldHost.toolPort).toBe(null)

      // 2) 单独 start:旧宿主还活着 → 被拒,不会另起第二个宿主把旧的变成孤儿
      const blocked = startSandboxServiceOp(state, "start", shop.ctx()) as Rec
      expect(blocked.ok).toBe(false)
      expect(blocked.status).toBe(409)
      expect(blocked.code).toBe("service_recorded")
      expect(hostFiles(), "被拒时没起新宿主").toEqual(["host-old.json"])

      // 3) restart = stop + start:旧宿主被停掉,新宿主用隔离环境起来
      const rr = startSandboxServiceOp(state, "restart", shop.ctx({
        env: {
          ...(shop.ctx().env as Rec),
          NEKO_ZMQ_AGENT_PUSH_PORT: "48962", NEKO_MAIN_SERVER_PORT: "48911",
          NEKO_MEMORY_SERVER_PORT: "48912", NEKO_TOOL_SERVER_PORT: "48915",
        },
      })) as Rec
      expect(rr.ok, rr.error).toBe(true)
      const op = await waitOpEnd(state)
      expect(op.exitCode).toBe(0)
      expect(op.stages.map((s: Rec) => s.name)).toEqual(["stop", "start"])
      expect(await waitDead(oldHost.pid), "旧宿主被 stop 停掉了").toBe(true)
      const st = JSON.parse(readFileSync(join(shop.root, "sandbox.json"), "utf8")) as Rec
      expect(st.pid).not.toBe(oldHost.pid)
      const newHost = hostDocs().find((h) => h.pid === st.pid)
      expect(newHost, "新宿主留下了 info 文件").toBeTruthy()
      pids.push(newHost!.pid)
      const newPorts = isolatedPortsOf({
        NEKO_ZMQ_AGENT_PUSH_PORT: newHost!.pushPort, NEKO_MAIN_SERVER_PORT: newHost!.mainPort,
        NEKO_MEMORY_SERVER_PORT: newHost!.memoryPort, NEKO_TOOL_SERVER_PORT: newHost!.toolPort,
      })
      expect(newPorts.push).not.toBe(48962)
      expect(newPorts.main).not.toBe(48911)
      expect(newPorts.memory).not.toBe(48912)
      expect(newPorts.tool).not.toBe(48915)
      const startEv = opTexts(state).map((t) => JSON.parse(t) as Rec).find((e) => e.step === "start")!
      expect(startEv.data.host).toMatchObject({ reused: false, pid: newHost!.pid })
      expect(String(newPorts.push)).toBe(startEv.data.env.NEKO_ZMQ_AGENT_PUSH_PORT)
      expect(String(newPorts.main)).toBe(startEv.data.env.NEKO_MAIN_SERVER_PORT)
      expect(String(newPorts.memory)).toBe(startEv.data.env.NEKO_MEMORY_SERVER_PORT)
      expect(String(newPorts.tool)).toBe(startEv.data.env.NEKO_TOOL_SERVER_PORT)
    } finally {
      await settleOp(state)
      await settle(state)
      for (const f of hostFiles()) {
        try { pids.push((JSON.parse(readFileSync(join(shop.root, f), "utf8")) as Rec).pid) } catch { /* 半截文件不挡收尾 */ }
      }
      sweep(...pids)
      for (const p of pids) await waitDead(p, 4000)
    }
  }, 90_000)

  test("sb: 的 stop → run 链:改完插件文件后重跑,先停掉旧宿主,再 run 起的新宿主读到的是新代码(不是旧进程/旧缓存)", async () => {
    const shop = makeShop({ forge: ENSURE_SERVER_FAKE })
    writePin(shop)
    const pluginDir = makeSandboxPlugin(shop)
    const versionFile = join(pluginDir, "version.txt")
    writeFileSync(versionFile, "v1", "utf8")
    const state = createSandboxState()
    const hostFiles = () => readdirSync(shop.root).filter((f) => /^host-.*\.json$/.test(f)).sort()
    const hostDocs = () => hostFiles().map((f) => JSON.parse(readFileSync(join(shop.root, f), "utf8")) as Rec)
    const pids: number[] = []
    try {
      // 1) 第一次 sb:demo(没有 sandbox.json → 跳过 stop,只有 run):新起宿主读到 v1,写下 sandbox.json
      const r1 = start(shop, state, { pluginRef: "sb:demo", entry: "case.ok", stages: ["stop", "run"] })
      expect(r1.ok, r1.error).toBe(true)
      const run1 = await waitEnd(state)
      expect(run1.exitCode).toBe(0)
      expect(run1.stages.map((s: Rec) => s.name)).toEqual(["run"])
      const ev1 = JSON.parse(textsOf(state).at(-1)!) as Rec
      expect(ev1.data.host).toMatchObject({ reused: false })
      expect(ev1.data.executed, "第一次跑的是旧插件 v1").toBe("v1")
      const host1Pid = ev1.data.host.pid as number
      pids.push(host1Pid)
      expect(hostDocs().find((h) => h.pid === host1Pid)?.version).toBe("v1")
      expect(existsSync(join(shop.root, "sandbox.json")), "run 起了宿主,sandbox.json 写下了").toBe(true)

      // 2) 改插件文件为 v2,再从 sb: 触发试运行(stop → run):先 stop 停掉旧宿主并删 sandbox.json,再 run 起新宿主读到 v2
      writeFileSync(versionFile, "v2", "utf8")
      const r2 = start(shop, state, { pluginRef: "sb:demo", entry: "case.ok", stages: ["stop", "run"] })
      expect(r2.ok, r2.error).toBe(true)
      const run2 = await waitEnd(state)
      expect(run2.exitCode).toBe(0)
      expect(run2.stages.map((s: Rec) => s.name)).toEqual(["stop", "run"])
      const evs = textsOf(state).map((t) => JSON.parse(t) as Rec)
      expect(evs.map((e) => e.step)).toEqual(["stop", "run"])
      expect(evs[0].data.argv).toEqual(["stop", "--root", shop.root, "--json"])
      expect(evs[1].data.argv.slice(0, 3)).toEqual(["run", "demo", "case.ok"])
      expect(await waitDead(host1Pid), "旧宿主被 stop 停掉了").toBe(true)
      expect(evs[1].data.host.reused, "新宿主不是复用的旧宿主").toBe(false)
      expect(evs[1].data.host.pid).not.toBe(host1Pid)
      expect(evs[1].data.executed, "新宿主读到的是改完的新插件代码").toBe("v2")
      const host2Pid = evs[1].data.host.pid as number
      pids.push(host2Pid)
      expect(hostDocs().find((h) => h.pid === host2Pid)?.version).toBe("v2")
      const st = JSON.parse(readFileSync(join(shop.root, "sandbox.json"), "utf8")) as Rec
      expect(st.pid, "sandbox.json 换成了新宿主的进程号").toBe(host2Pid)
    } finally {
      await settle(state)
      for (const f of hostFiles()) {
        try { pids.push((JSON.parse(readFileSync(join(shop.root, f), "utf8")) as Rec).pid) } catch { /* 半截文件不挡收尾 */ }
      }
      sweep(...pids)
      for (const p of pids) await waitDead(p, 4000)
    }
  }, 90_000)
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
