// 试运行沙箱的服务端进程管理(一期):核对 forge、起进程、切行、内存缓冲、按 PID 杀树。
//
// 拆分原则见同目录 README:不导出可变单例。状态由调用方(wb-studio.mjs)持有后传进来:
//   const sandbox = createSandboxState()        // 调用方放模块级,一个工坊实例一个
//   await startSandboxRunAsync(sandbox, input, ctx)  // 开始一次试运行,工坊的路由用这个(带确认时先把插件源码摘要算完)
//   startSandboxRun(sandbox, input, ctx)        // 同步的那一个:核对、校验、起第一个阶段都在这一次调用里,给同步调用方和测试用
//   sandboxRunSnapshot(sandbox, runId, since)   // 轮询用:进程状态 + 第 since 行之后的事件行(试运行和启停的记录都认)
//   await stopSandboxRun(sandbox, runId)        // 按 PID 停止本次试运行或这次启停(杀整棵树)
//   killSandboxTreeSync(sandbox)                // 工坊退出时在 process.on("exit") 里调,只做同步的事
//   installSandboxSignalCleanup(sandbox, opts)  // 收到 SIGINT / SIGTERM(非 Windows 还有 SIGHUP)时同步收掉同一棵进程树,再按 130 / 143(非 Windows 的 SIGHUP 129)退出
//   startSandboxServiceOp(sandbox, action, ctx) // 启动 / 停止 / 重启沙箱服务(二期,方案 9.4):只由用户在面板上点按钮触发,同步返回
//
// input = { pluginRef: "ws:<工作区目录名>" | "sb:<插件 id>", entry, argsText?, timeoutSec?, confirmFor?, stages }
// ctx   = { workshopRoot, config, env?, timeouts?, log?, digest?, pluginDigest?, update? }
//   stages 是调用方给定的阶段链,模块只管照着执行:哪种模式跑哪几个阶段由调用方读 <ROOT>/config.json 后决定
//   (克隆模式下的工作区插件是 stop → plugin-add → run;沙箱里已有的 sb: 插件是 stop → run,先停掉旧宿主避免沿用旧代码/旧环境;
//   外部模式不替用户把工作区插件放进沙箱,路由直接 400,沙箱里已有的插件同样是 stop → run)。
//   update 是更新器的快照(updater.snapshot())或返回快照的函数:更新进行中试运行与启停(启动/重启)回 429 update_running(与 setup 同口径)。
//   timeouts 只给测试用(把 30 分钟一类的时间缩短),正式接线不要传;digest 同理(换一个可控的摘要函数)。
//   pickSandboxPorts 也只给测试用(换一个可控的隔离端口挑选器,返回 { pushPort, mainPort, memoryPort, toolPort }),正式接线不要传。
//   pluginDigest 由 startSandboxRunAsync 传进来,调用方不用管。
//
// 下面几条都是实测过的(Windows 10;bun 1.4.2 与 node 24 各跑了一遍,只有第 3 条里「先 kill 再 taskkill 会留孤儿」
// 只在 bun 下跑过),别按直觉调换;test/sandbox-runner.test.ts 把每一条都钉住了:
//   1. 以 close 收尾,不以 exit:exit 到的时候 stdio 可能还没关,之后的行会丢。
//   2. 流式解码(decode(chunk, { stream: true })):chunk.toString() 会把切在两个数据块中间的多字节字符解成乱码。
//   3. 杀树先 taskkill /T /F:父进程活着时它连 detached 起的孙进程一起收;先 child.kill() 的话父进程一死,
//      taskkill 就找不着这棵树了(退 128),孙进程成了孤儿。工坊的 stopEngine() 是先 kill 再 taskkill,不能照抄到这儿。
//   4. 起不来有两种形态:命令行过长时 spawn() 当场抛出(ENAMETOOLONG),解释器不在时走 error 事件(ENOENT),两种都得接。
//      bun 下起不来之后 child.exitCode 一直是 null,所以「这个阶段结束了没有」要自己记,不能拿 exitCode === null 当还活着。
//   5. 杀掉进程不等于流关了:不在进程树里的进程(比如中间一层已经退出之后留下的 detached 孙进程)要是攥着 stdout,
//      close 要等它退出才到。所以杀完之后是「等 close、最多 5 秒,等不到记 stopFailed」,不能直接当成已停止。
//   6. 事件行里有 export:只存在内存里的当前记录中,转给页面的路上不解析、不改写;一次试运行结束时解析一遍、
//      只提取白名单字段做一条摘要(运行历史,见 finishRun),行本身不落盘。这个模块不调用 console.*,
//      log 钩子只会收到阶段名、pid、退出码、耗时、runId 这类元信息,不会收到事件行、stderr 或命令行参数。
//   7. 启停沙箱服务(二期,方案 9.4 的「操作」:启动、停止、重启)和试运行走同一套起进程、切行、杀树,记录分开放
//      (state.svc,不顶掉 state.cur 里上一次试运行的事件行)。启停只有用户在面板上点了按钮才会开始(工坊的路由只在那一个
//      POST 里调 startSandboxServiceOp),这个模块里没有任何自己发起启停的路径。启停的记录同样只在内存里:不落盘、不进日志、
//      不进运行历史(历史只记试运行),命令的事件行和 stderr 只经内存交给页面。启停和试运行同一时刻只许一个在跑,两个方向都拦
//      (startSandboxRun 和 startSandboxServiceOp 各看一眼对方的记录)。
//   8. 端口隔离(阶段 1 起,阶段 2 扩到四个端口):sandboxChildEnv 每次现挑四个空闲本机回环端口写进
//      NEKO_ZMQ_AGENT_PUSH_PORT / NEKO_MAIN_SERVER_PORT / NEKO_MEMORY_SERVER_PORT / NEKO_TOOL_SERVER_PORT
//      (两两互不相同、1-65535、避开真实 N.E.K.O 的 48962/48911/48912/48914/48915/48916、覆盖父环境同名变量)。
//      钉版 forge 的 _server_env(sandbox.py:614-672)复制 os.environ 后只删 env_is_secret 命中的凭据形状变量
//      (sandbox.py:582-611),这四个名字与纯数字值都不命中,会原样传给宿主(上游 network.py 的 _read_port_env 先读
//      NEKO_MEMORY_SERVER_PORT / NEKO_TOOL_SERVER_PORT,默认 48912 / 48915);但 _ensure_server(sandbox.py:1643-1686)
//      会直接复用 /health 200 的旧宿主、不比较 env —— 新端口只对「新起」的宿主生效。
//      所以已有服务必须先停止或重启:startSandboxServiceOp 在旧宿主还活着时拒绝单独 start(409 service_recorded),
//      restart 是 stop→start;试运行链里 sb: 插件也是 stop → run(没有 sandbox.json 时跳过 stop),先停掉旧宿主再由 run 起新宿主。
//      环境探测(probeSandboxEnv / probeSandboxEnvSync)跳过端口隔离:只带白名单与 PYTHON* 三项,不挑端口、不写四个端口变量。
//
// 非 Windows 的分支(Linux 版):阶段进程 detached 起(自己当一个进程组)。杀树是「先沿 /proc/<pid>/stat 的 PPid 把后代
// 收集齐,再一起发信号」:阶段进程那一组整组发,自己换过组的后代(setsid / setpgid 出去的)按组或逐个发 ——
// 和 Windows 上 taskkill /T 一样是按父子关系收整棵树。先 SIGTERM、3 秒没退 SIGKILL;工坊退出那条路直接 SIGKILL。
// /proc 读不到时退回「只给进程组发信号」(那时另起会话的孙进程收不到)。见下面「非 Windows:按进程树收」一节。

import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync,
} from "node:fs"
import { promises as fsp } from "node:fs"
import { createRequire } from "node:module"
import { constants as osConstants } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
// 共享模块的 createSandboxState 是「一次试运行的事件状态」;本模块自己也导出一个同名函数(调用方持有的那份状态),
// 所以引进来时换个名字
import {
  SANDBOX_EVENT_SCHEMA, SANDBOX_HISTORY_MAX, SANDBOX_HISTORY_REASON_HELD, SANDBOX_MAX_LINES, SANDBOX_PREP_LABELS,
  SANDBOX_RUN_STAGE_LIMIT_MIN, SANDBOX_SERVICE_ACTIONS, SANDBOX_SETUP_LABELS, applySandboxLine,
  buildSandboxSetupDiagnostics, cleanSandboxSetupDetail, createSandboxLineSplitter, createSandboxState as createSandboxEventState,
  extractSandboxRunSummary, judgeSandboxRun, judgeSandboxSetup, maskSandboxReasonLabel, maskSandboxSetupText,
  pushSandboxHistory,
} from "./sandbox-events.mjs"
import { planSandboxSetup, publicSetupPlan, validateSetupInput } from "./sandbox-setup.mjs"
import { resolveLinkedProject } from "./projects.mjs"

// forge 的脚本与钉版清单在哪。语料根的口径与 workbench/pull_pinned.cjs:27、fetch_corpus.cjs:33 一致,
// 不另加配置键;清单路径与 pull_forge.cjs 自己取的是同一个。
const FORGE_SLUG = "plugin-forge"
const FORGE_PIN = join("packs", "neko-plugin", "skill", "neko-plugin-dev", "references", "forge-pin.json")
const FORGE_CHECK_SCRIPT = join("workbench", "pull_forge.cjs")
const FORGE_LOCK_LIB = join("workbench", "corpus-lock.cjs")
const FORGE_SCRIPT = join("skills", "neko-plugin-sandbox", "scripts", "sandbox.py")

/** 三个阶段,次序固定;run 恒为最后一个。 */
export const SANDBOX_STAGES = ["stop", "plugin-add", "run"]

/** 入口参数序列化后的上限(字节)。来由是实测:--args 走命令行,Windows 的命令行有长度上限,
 *  而且引号、反斜杠转义之后还会变长 —— 8 KiB 全是转义引号能过,再大就不保证,所以取一个各类内容都稳妥的值。 */
export const ARGS_MAX_BYTES = 8 * 1024

// 各时限(毫秒)。run 的 30 分钟与页面上的提示共用一个数:forge 自己各处的超时加起来最坏约 15 分钟,取两倍。
const STAGE_LIMIT_MS = { stop: 60_000, "plugin-add": 120_000, run: SANDBOX_RUN_STAGE_LIMIT_MIN * 60_000 }
const DEFAULT_LIMITS = {
  forgeCheckMs: 60_000,     // 核对 forge:到点视为没核对过,不起进程
  stopMs: STAGE_LIMIT_MS.stop,
  pluginAddMs: STAGE_LIMIT_MS["plugin-add"],
  runMs: STAGE_LIMIT_MS.run,
  // 单独启动沙箱服务(启停):forge 等就绪默认 300 秒(sandbox.py:3048 的 --timeout),留 30 秒给解释器启动和收尾。
  // 到点之前让 forge 自己报「未就绪」退 2,比被工坊杀掉说得清
  startMs: 330_000,
  // 一键安装部署的五个步骤(取 forge → doctor → prepare → sync → install)。远端拉取/装依赖都可能慢,
  // 取值是建议值(uv 约 2 分钟/pip 十几分钟、克隆几百 MB);测试用 ctx.timeouts 缩短
  pullForgeMs: 15 * 60_000,
  doctorMs: 120_000,
  prepareMs: 30 * 60_000,
  syncMs: 15 * 60_000,
  installMs: 45 * 60_000,
  stopWaitMs: 5_000,        // 杀树之后等 close,最多这么久;还没结束就记 stopFailed
  yesGrantMs: 15 * 60_000,  // 一次性 --yes 许可的有效期
}
const TASKKILL_TIMEOUT_MS = 10_000
/** 一次试运行最多存这么多字符(与行数上限一起把内存封在 2MB 左右)。 */
const MAX_CHARS = 2_000_000
/** stderr 只留最后这么多字(与引擎输出尾巴同量,wb-studio.mjs 的 eat())。 */
const STDERR_TAIL_CHARS = 4000
/** 一键安装部署的 stderr 尾巴放大到 32K 字:pip / uv / git 的报错比一次试运行长得多。 */
const SETUP_STDERR_TAIL_CHARS = 32768
/** 部署的 stderr 先留这么多原始字(比尾巴长一倍):脱敏可能把短值换成更长的占位,要在完整缓冲上脱敏之后再截到尾巴长度。 */
const SETUP_STDERR_RAW_KEEP_CHARS = SETUP_STDERR_TAIL_CHARS * 2
/** 工坊更新正在进行的相位(update.mjs 的 updateState.phase):这些相位里一键部署要回 429(更新会退出本进程)。 */
const UPDATE_ACTIVE_PHASES = ["checking", "testing", "downloading", "merging", "verifying", "extracting", "applying"]

// 这三条也导出给参数预设用(sandbox-presets.mjs):预设按「插件 + 入口」存,形状的规则和试运行是同一个,不另抄一份
export const PLUGIN_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/ // 与 forge 的 plugin-add 同规则(sandbox.py:430)
export const WS_DIR_RE = /^[A-Za-z0-9_.\-]{1,64}$/
export const ENTRY_ID_RE = /^[\p{L}\p{N}_.\-]{1,128}$/u

/** 信号名 → 信号号(如 SIGTERM: 15)。取不到就当一张空表。 */
const SIGNAL_NUMBERS = (osConstants && osConstants.signals) || {}

/** 进程结束时的退出码。非 Windows 上被信号结束的进程没有退出码(close 给的是 code=null 加信号名):照 shell 的惯例
 *  记成 128 + 信号号(SIGTERM → 143、SIGKILL → 137)。不记的话后端给页面的是 null,页面分不清「进程还没退」和
 *  「已经被信号收掉了」—— 按停止、脚本自己崩掉的那几次,结果卡上就成了「后端没记到」。Windows 上阶段进程是被
 *  taskkill /F 结束的,退出码是 1,不走这里。 */
function exitStatusOf(code, signal) {
  if (code !== null && code !== undefined) return code
  if (process.platform === "win32") return null
  const signo = signal ? SIGNAL_NUMBERS[signal] : undefined
  return Number.isInteger(signo) ? 128 + signo : null
}

// ---------------------------------------------------------------- 小工具

function isFile(p) {
  try { return statSync(p).isFile() } catch { return false }
}

function isDir(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

// ---------------------------------------------------------------- 路径、解释器、沙箱配置

/** 解释器与沙箱根(方案 6.1)。
 *  sandboxPython 填了且文件在就用它;否则看 pythonPath;都不在就交给 PATH 上的 python。
 *  沙箱根相对工坊根解析;配置里没写这个键(老配置文件)就是默认的 runtime/sandbox。 */
export function resolveSandboxPaths(workshopRoot, config) {
  const pick = (p) => (p && isFile(p) ? p : "")
  const cfg = config || {}
  return {
    python: pick(cfg.sandboxPython) || pick(cfg.pythonPath) || "python",
    root: resolve(workshopRoot, cfg.sandboxRoot || join("runtime", "sandbox")),
  }
}

/** forge 的脚本在哪:只读文件、不执行。 */
export function locateSandboxScript(workshopRoot, env = process.env) {
  const corpusRoot = env.NEKO_CORPUS_DIR || join(workshopRoot, "market-corpus")
  const srcDir = join(corpusRoot, FORGE_SLUG, "src")
  return { corpusRoot, srcDir, script: join(srcDir, FORGE_SCRIPT) }
}

/** 读 <ROOT>/config.json:forge 的 prepare 写下的 mode(cloned / external)与 repo。
 *  仓库目录的取法与 forge 的 repo_dir() 同规则(sandbox.py:64-67):有 repo 键用它,没有就是 <ROOT>/repo。
 *  沙箱还没准备过时 exists=false,mode 与 repoDir 都是 null;文件在却读不动时 broken 里带着原因。 */
export function readSandboxConfig(root) {
  const empty = { exists: false, mode: null, repo: null, repoDir: null, broken: "" }
  const file = join(root, "config.json")
  if (!isFile(file)) return empty
  let cfg
  try {
    cfg = JSON.parse(stripBom(readFileSync(file, "utf8")))
  } catch (e) {
    return { ...empty, exists: true, broken: `${file} 读不动:${e.message}` }
  }
  if (!isPlainObject(cfg)) return { ...empty, exists: true, broken: `${file} 不是一个 JSON 对象` }
  const repo = typeof cfg.repo === "string" && cfg.repo ? cfg.repo : ""
  return {
    exists: true,
    mode: typeof cfg.mode === "string" ? cfg.mode : null,
    repo,
    repoDir: repo || join(root, "repo"),
    broken: "",
  }
}

/** 按行读 plugin.toml 的 [plugin] id / name / version 与 [plugin_runtime] auto_start,不引 TOML 库。
 *  写法照 forge 的 toml_section_value()(sandbox.py:70-105):只认 [section] 下单独一行的 `key = "值"`,去掉两头的引号;
 *  多行字符串、行内表、`key.x` 这类不碰 —— 面板只拿这几个标量做显示和校验,而 plugin-add 认的 id 也正是这么读出来的,
 *  两边读法必须一样,否则 run 的第一个参数会和插件真正落进去的目录名对不上。
 *  auto_start:读到是 true / false,没写是 null(上游对 auto_start 的语义是「省略=false」,调用方要能区分显式 false 和没写)。 */
export function readPluginToml(dir) {
  const file = join(dir, "plugin.toml")
  if (!isFile(file)) return null
  let text
  try { text = readFileSync(file, "utf8") } catch { return null }
  const value = (section, key) => tomlSectionValue(text, section, key)
  const autoStart = value("plugin_runtime", "auto_start")
  return {
    id: value("plugin", "id") || "",
    name: value("plugin", "name") || "",
    version: value("plugin", "version") || "",
    autoStart: autoStart === null ? null : ["true", "1", "yes", "on"].includes(autoStart.toLowerCase()),
  }
}

function tomlSectionValue(text, section, key) {
  let current = ""
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split("#", 1)[0].trim()
    if (!line) continue
    if (line.startsWith("[") && line.endsWith("]")) {
      current = line.slice(1, -1).trim()
      continue
    }
    const eq = line.indexOf("=")
    if (current !== section || eq < 0) continue
    if (line.slice(0, eq).trim() !== key) continue
    let v = line.slice(eq + 1).trim()
    if (v.length >= 2 && v[0] === v[v.length - 1] && (v[0] === '"' || v[0] === "'")) v = v.slice(1, -1)
    return v
  }
  return null
}

// ---------------------------------------------------------------- forge 核对(方案 6.1)

/** 钉版清单里的三个值,原样读;读不到是 null。 */
export function readForgePin(workshopRoot) {
  try {
    const p = JSON.parse(readFileSync(join(workshopRoot, FORGE_PIN), "utf8"))
    return { ref: String(p.ref ?? ""), commit: String(p.commit ?? ""), version: String(p.version ?? "") }
  } catch {
    return null
  }
}

/** 从脚本文本里读事件版本串:正好是面板认的那一个 → 它;是别的 @x → 那个串(forge 比面板新);都没有 → 空串(版本太旧)。
 *  先认 RUN_EVENT_SCHEMA = "…" 那一处赋值 —— forge 发事件用的就是它(sandbox.py:1177);文本里没有这一处赋值,
 *  就取出现的第一个。读出来是整个串,由调用方比全等;不能用「包不包括面板认的那个串」来判,@10、@1beta 都包括 @1。 */
function readEventVersion(text) {
  const assigned = /RUN_EVENT_SCHEMA\s*=\s*["']neko-sandbox\/run-event@([A-Za-z0-9_.\-]+)["']/.exec(text)
  if (assigned) return "neko-sandbox/run-event@" + assigned[1]
  const m = /neko-sandbox\/run-event@([A-Za-z0-9_.\-]+)/.exec(text)
  return m ? "neko-sandbox/run-event@" + m[1] : ""
}

/** 「forge 不可用」的几种原因 → 给人看的一句话。面板的提示与 503 的 error 都用它(方案 8.2)。
 *  怎么补救,是对着 workbench/pull_pinned.cjs 与 fetch_corpus.cjs 的实际行为写的(两处都亲读过):
 *  取 forge 那一行已有的文件夹不覆盖 —— 树哈希对不上时 fetch_corpus --locked 只报 FAIL、不重拉(pull_pinned.cjs:183-186、
 *  fetch_corpus.cjs:399-409);树哈希对得上时它退 0,多出来的文件原样留着。所以对不上要先删文件夹,多出来的文件要自己删。
 *  每句以 😢 开头(方案 6.1 的文案):面板把这句话原样放进提示条,图标和文字要同时在,状态不只靠竖线的颜色。 */
const FORGE_TEXT = {
  missing: () => "😢 还没取到 forge:打开命令行,运行下面这一行,完成后再点「🔄 刷新」。",
  too_old: () => "😢 工坊钉住的 forge 版本里没有「试运行」功能:需要把钉版升到带这个功能的提交。请把这句话转给维护工坊的人。",
  newer: (f) => `😢 forge 比这个面板新(版本串:${f.eventVersion}):请更新工坊,不用动 forge。`,
  mismatch: (f) =>
    `😢 forge 文件夹里的源码和钉版对不上(可能被改过):工坊不会运行它。重新取一次不会覆盖已有的文件,` +
    `要先把 ${f.srcDir} 这个文件夹整个删掉,再运行下面这一行,完成后再点「🔄 刷新」。`,
  // 钉版清单和语料锁冲突时,带不带 --check 都是退 2、什么都不改(pull_pinned.cjs:109、:129):重新取一次解决不了。
  // 括号里是核对脚本自己的第一句(给维护的人看),去掉它加的「FAIL 」标签
  conflict: (f) =>
    `😢 forge 的钉版清单和语料锁对不上(${String(f.note || "").replace(/^FAIL\s+/i, "")}):工坊不会运行它。` +
    "重新取一次 forge 解决不了,请把这句话转给维护工坊的人。",
  error: (f) => `😢 没法核对 forge:工坊不会运行它。${f.note}`,
  extra_files: (f) =>
    "😢 forge 文件夹里有核对不到的文件(可能是缓存,也可能是别的程序放进来的):工坊不会运行它。" +
    `多出来的是:${f.extraFiles.join("、")}。重新取一次 forge 不会删掉它们:确认不是你放的之后,删掉它们再点「🔄 刷新」。`,
}

/**
 * 开始试运行前的三道核对。每次都重新做,不缓存结果。
 *   1. 脚本在不在、是哪个事件版本 —— 只读文件,不执行。
 *   2. 源码文件有没有被改过 —— 交给工坊自带的 pull_forge --check(只读、离线,树哈希对上才退 0)。
 *   3. 有没有核对不到的文件 —— --check 只算白名单扩展名、跳过 __pycache__ 这类目录(corpus-lock.cjs:27-31),
 *      往脚本目录里放一个 __pycache__/sandbox.cpython-311.pyc、sandbox.pyd 或 x.pth 它照样退 0;
 *      而 dry_load.py 会把脚本目录放进 sys.path 再 import sandbox(dry_load.py:284-285),这类文件能冒充 sandbox 模块。
 *      所以 --check 通过之后再减一次:磁盘上的文件减去进了哈希清单的文件,多出来的都算对不上。
 *
 * 返回的 ok 为真才能起进程。check 取 ok / mismatch / missing / conflict / error;
 * 版本太旧、forge 比面板新、有多出来的文件时 check 仍是 ok,由 reason 区分,error 是对应的人话。
 */
export function checkSandboxForge(workshopRoot, env = process.env, timeouts = {}) {
  const { srcDir, script } = locateSandboxScript(workshopRoot, env)
  const base = {
    // srcDir 给人看的提示里用(「对不上」时要先删掉的就是这个文件夹)
    script, srcDir, exists: false, eventVersion: "", versionState: "", check: "error", note: "",
    extraFiles: [], pin: readForgePin(workshopRoot), ok: false, reason: "", error: "",
  }
  const finish = (o) => {
    const r = { ...base, ...o }
    r.reason = r.check !== "ok" ? r.check
      : r.extraFiles.length ? "extra_files"
      : r.versionState === "ok" ? ""
      : r.versionState
    r.ok = r.reason === ""
    r.error = r.reason ? FORGE_TEXT[r.reason](r) : ""
    return r
  }

  // ---- 1. 在不在、哪个版本 ----
  let text = ""
  const exists = isFile(script)
  if (exists) {
    try { text = readFileSync(script, "utf8") } catch (e) { return finish({ exists, note: `脚本读不动:${e.message}` }) }
  }
  const eventVersion = readEventVersion(text)
  const versionState = eventVersion === SANDBOX_EVENT_SCHEMA ? "ok" : eventVersion ? "newer" : "too_old"
  const versionNote = versionState === "ok" ? "" : versionState === "newer" ? "forge 比面板新" : "版本太旧"
  if (!exists) return finish({ exists, eventVersion, versionState: "", check: "missing", note: `语料不存在:${script}` })

  // ---- 2. 源码文件有没有被改过 ----
  const checkScript = join(workshopRoot, FORGE_CHECK_SCRIPT)
  if (!isFile(checkScript)) return finish({ exists, eventVersion, versionState, note: `核对脚本不在:${checkScript}` })
  const r = spawnSync(process.execPath, [checkScript, "--check"], {
    cwd: workshopRoot, env: { ...env }, encoding: "utf8",
    timeout: timeouts.forgeCheckMs ?? DEFAULT_LIMITS.forgeCheckMs, windowsHide: true,
  })
  let check
  let note
  if (r.error) {
    check = "error"
    note = `核对脚本没跑起来(${r.error.code || r.error.message})`
  } else if (r.status === 0) {
    check = "ok"
    note = firstLine(r.stdout) || firstLine(r.stderr)
  } else if (r.status === 1) {
    check = "mismatch" // 脚本在而哈希对不上;语料整个不在的情况上面已经回 missing 了
    note = firstLine(r.stderr) || "退出码 1"
  } else if (r.status === 2) {
    check = "conflict" // pull_pinned.cjs 的约定:2 是 pin 与锁冲突
    note = firstLine(r.stderr) || "退出码 2"
  } else {
    check = "error"
    note = `核对脚本退出码 ${r.status}:${firstLine(r.stderr || r.stdout)}`
  }
  if (check !== "ok") return finish({ exists, eventVersion, versionState, check, note })
  if (versionNote) note = `${versionNote}(${note})`

  // ---- 3. 有没有核对不到的文件 ----
  let extraFiles
  try {
    extraFiles = listExtraFiles(workshopRoot, srcDir)
  } catch (e) {
    return finish({ exists, eventVersion, versionState, check: "error", note: `没法列出 forge 文件夹里的文件:${e.message}` })
  }
  return finish({ exists, eventVersion, versionState, check, note, extraFiles })
}

function firstLine(text) {
  const line = String(text || "").split(/\r?\n/).find((s) => s.trim() !== "")
  return line ? line.trim() : ""
}

/** 磁盘上的文件减去进了哈希清单的文件,返回多出来的绝对路径。
 *  清单直接取 corpus-lock.cjs 的 treeHash().paths,与 --check 看的是同一份;
 *  __pycache__、.venv 这些目录树哈希是跳过的,这里恰恰要进去看。清单里只有普通文件(corpus-lock.cjs:56-59),
 *  所以符号链接、junction 只要不在清单里也算多出来的。 */
function listExtraFiles(workshopRoot, srcDir) {
  const lib = join(workshopRoot, FORGE_LOCK_LIB)
  let locklib
  try {
    locklib = createRequire(lib)(lib)
  } catch (e) {
    throw new Error(`载入 ${FORGE_LOCK_LIB} 失败:${e.message}`)
  }
  const measured = locklib.treeHash(srcDir)
  if (!measured) throw new Error(`读不到语料目录:${srcDir}`)
  const listed = new Set(measured.paths)
  const extra = []
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        walk(join(dir, e.name), childRel)
        continue
      }
      if (!listed.has(childRel)) extra.push(join(dir, e.name))
    }
  }
  walk(srcDir, "")
  return extra.sort()
}

// ---------------------------------------------------------------- 起进程前的校验(方案 6.2)

/** 入口参数:省略或空白 → 不传 --args(forge 默认就是 {});否则必须是 JSON 对象,按 UTF-8 不超过 8 KiB。
 *  交给 forge 的是用户写的原文,不重新序列化 —— 往返之后要逐字节相同。
 *  error 会带着 JSON 解析错误的原文片段,只该给页面看,别写进日志。 */
export function normalizeSandboxArgs(raw) {
  const text = typeof raw === "string" ? raw.trim() : ""
  if (!text) return { ok: true, argsText: "" }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    return { ok: false, error: `参数不是 JSON 对象:${e.message}。要写成 {"键": "值"} 这样,最外层是花括号。` }
  }
  if (!isPlainObject(parsed)) return { ok: false, error: "参数不是 JSON 对象:最外层要是花括号,不能是数组或 null。" }
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes > ARGS_MAX_BYTES) {
    return { ok: false, error: `参数太长了:序列化后不能超过 8 KiB(现在是 ${bytes} 字节),命令行放不下。` }
  }
  return { ok: true, argsText: text }
}

/** 参数的指纹:键按字典序排过再序列化,所以只有空白或键序不同的同一份参数算同一次
 *  (一次性确认要比对的是「参数完全一致」,不是「文本逐字节一致」)。 */
function argsFingerprint(argsText) {
  if (!argsText) return sha256("{}")
  return sha256(JSON.stringify(sortKeysDeep(JSON.parse(argsText))))
}

function sortKeysDeep(v) {
  if (Array.isArray(v)) return v.map(sortKeysDeep)
  if (!isPlainObject(v)) return v
  // 用没有原型的对象:{"__proto__": …} 这个键要当成普通键留在指纹里,不能落到原型上去
  const out = Object.create(null)
  for (const k of Object.keys(v).sort()) out[k] = sortKeysDeep(v[k])
  return out
}

function normalizeTimeout(raw) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, timeoutSec: 60 }
  const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw
  if (!Number.isInteger(n) || n < 5 || n > 300) return { ok: false, error: "最长等待(秒)要是 5~300 的整数。" }
  return { ok: true, timeoutSec: n }
}

function validateEntry(entry) {
  if (typeof entry !== "string" || !ENTRY_ID_RE.test(entry) || entry.startsWith("-")) {
    return "入口 id 不合法:只能用文字、数字、下划线、点和短横线,最长 128 个字符,开头不能是短横线。"
  }
  return ""
}

/** 阶段链的形状:run 恒为最后一个且只出现一次;stop、plugin-add 各至多一次且 stop 在前。返回人话原因,合法时是空串。
 *  只停服务不放进插件(stop → run)是不是允许,由调用方按目标类型判(见 startSandboxRun:只给沙箱里已有的 sb: 插件)。 */
function validateStageOrder(stages) {
  if (!Array.isArray(stages) || stages.length === 0) return "没有给阶段链。"
  if (stages[stages.length - 1] !== "run") return `阶段链的最后一个必须是 run(收到的是 ${stages.join(" → ")})。`
  let last = -1
  for (const s of stages) {
    const i = SANDBOX_STAGES.indexOf(s)
    if (i < 0) return `阶段链里有不认识的阶段:${String(s)}。`
    if (i <= last) return `阶段链的次序不对:${stages.join(" → ")}。`
    last = i
  }
  return ""
}

/** 插件在哪、run 的第一个参数用什么。
 *  id 不信页面传来的:工作区插件重新读 plugin.toml 的 [plugin] id(plugin-add 也是按这个 id 决定复制到哪个目录,
 *  sandbox.py:427、:440);沙箱里已有的插件按目录名(run 找的就是 plugin/plugins/<id>/plugin.toml,sandbox.py:1788)。 */
function resolvePluginTarget(pluginRef, config, root, projectsFile) {
  const bad = (error) => ({ ok: false, error })
  const usage = "插件要写成 ws:<工作区目录名>、ext:<已关联项目标识> 或 sb:<插件 id>。"
  if (typeof pluginRef !== "string") return bad(usage)
  const at = pluginRef.indexOf(":")
  if (at < 0) return bad(usage)
  const kind = pluginRef.slice(0, at)
  const key = pluginRef.slice(at + 1)
  if (kind === "ws") {
    if (!WS_DIR_RE.test(key) || key === "." || key === "..") return bad(`工作区目录名不合法:${key || "(空)"}。`)
    // 越界检查照 wb-studio.mjs 里 /api/neko/install 的写法:名字过了白名单还不够,resolve 之后必须还在工作区里
    const wsRoot = resolve(config.workspace || ".")
    const dir = resolve(wsRoot, key)
    const rel = relative(wsRoot, dir)
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return bad("插件目录必须在工作区内。")
    const meta = readPluginToml(dir)
    if (!meta) return bad(`工作区里没有这个插件:${key} 下没有 plugin.toml。`)
    if (!PLUGIN_ID_RE.test(meta.id)) return bad(`工作区插件 ${key} 的 plugin.toml 里没解析到合法的 [plugin] id。`)
    return { ok: true, kind, dir, id: meta.id }
  }
  if (kind === "ext") {
    const resolved = resolveLinkedProject(projectsFile, key)
    if (!resolved.ok) return bad(resolved.error)
    return { ok: true, kind, dir: resolved.dir, id: resolved.meta.id }
  }
  if (kind === "sb") {
    if (!PLUGIN_ID_RE.test(key)) return bad(`插件 id 不合法:${key || "(空)"}。`)
    const sb = readSandboxConfig(root)
    if (sb.broken) return bad(`读不到沙箱配置:${sb.broken}。`)
    if (!sb.exists) return bad("沙箱还没准备过(沙箱文件夹里还没有 config.json),里面不会有插件。")
    const dir = join(sb.repoDir, "plugin", "plugins", key)
    if (!isFile(join(dir, "plugin.toml"))) return bad(`沙箱里没有这个插件:${key}。`)
    return { ok: true, kind, dir, id: key }
  }
  return bad(usage)
}

// 摘要跳过什么,跟着 forge 的 plugin-add 走:它复制插件时只忽略 .git、__pycache__ 和 *.pyc(sandbox.py:453)。
// 以前这里还跳过 .venv / vendor / node_modules(和入口扫描同一份),可是那三个目录里的代码照样会被复制进沙箱、
// 被 --yes 那一次执行 —— 改了 vendor 里一个文件,确认过的许可却还有效。入口扫描(找 @plugin_entry)只读 .py,
// 它那份跳过表不变。
const DIGEST_SKIP_DIRS = new Set([".git", "__pycache__"])
// *.pyc 跟 fnmatch 的规矩:shutil.ignore_patterns 走 os.path.normcase,Windows 上不分大小写,别处分
const DIGEST_SKIP_FILE_RE = process.platform === "win32" ? /\.pyc$/i : /\.pyc$/
const DIGEST_FILE_CAP = 64 * 1024 * 1024
const DIGEST_CHUNK = 256 * 1024

/** 相对路径按字节序排,与语料锁的树哈希同一个规矩(corpus-lock.cjs:10) */
const byBytes = (a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))

/** 目录的真身(解析过链接的路径)当成键,用来认出「绕回自己上面一层」的链接。读不出来给空串;Windows 下不分大小写。 */
function realDirKey(real) {
  const r = String(real || "")
  return r && process.platform === "win32" ? r.toLowerCase() : r
}

/** 一个目录项进不进摘要:目录、文件按 stat 判(stat 会解析链接,和 copytree 一样);悬空的链接、读不了的、
 *  既不是文件也不是目录的都不进。返回 "dir" / "file" / ""。 */
function digestEntryKind(st) {
  if (st.isDirectory()) return "dir"
  return st.isFile() ? "file" : ""
}

function digestLines(pairs) {
  const tree = createHash("sha256")
  for (const [head, rel] of pairs) tree.update(head).update(" ").update(rel).update("\n")
  return tree.digest("hex")
}

/** 插件源码摘要:相对路径(按字节序排)加文件内容的 SHA-256,算法与语料锁的树哈希同形(corpus-lock.cjs:8-12)。
 *  只给 6.9 的一次性确认用:确认的是「这份代码的这些事我认了」,确认之后代码改了,许可就该作废。
 *  哪些文件算,跟着 forge 的 plugin-add 走。它复制插件时不跳过链接:目录链接(junction、symlink)当目录进去,
 *  文件链接把指向的那份内容复制过去(shutil.copytree 默认 symlinks=False,sandbox.py:453)—— 链接指向的代码
 *  照样会被带 --yes 的那次执行,所以摘要也读它:类型按 stat 判,文件链接读的是它指向的内容。
 *  以前只认 readdir 报的「普通文件」:链接既不记录、也不读,改了链接那头的代码,确认过的许可还有效(评审意见 7)。
 *  链接绕回自己上面一层的不再进去(再进去就是死循环);同一个真目录从两条路进来的,两条路各算一份,和复制出来的一样。
 *  悬空的链接 plugin-add 遇到会报错,这里不进摘要;有目录列不出来时整个摘要给空串(许可登记不了)。
 *  文件个数不封顶:forge 的能力扫描扫的是整个插件目录、不限个数(sandbox.py:1359-1369),
 *  摘要要是只算前 200 个,排在后面的文件改了也不会让确认作废,带 --yes 的那次就会执行没被确认过的代码。
 *  单个文件只读开头 64 MiB,再带上文件大小 —— 不让一个巨大的数据文件把工坊卡死。
 *  这是同步版,一次调用里读完整棵目录:给同步调用方和测试用。起进程那条正式接线用 digestPluginDirAsync,
 *  两边算出来必须一样(test/sandbox-runner.test.ts 钉着)。 */
export function digestPluginDir(dir) {
  if (!isDir(dir)) return ""
  const files = []
  const walk = (d, rel, above) => {
    const key = realDirKey(safeRealpath(d))
    if (key && above.has(key)) return
    const seen = key ? new Set(above).add(key) : above
    for (const name of readdirSync(d)) {
      const childRel = rel ? `${rel}/${name}` : name
      let st
      try { st = statSync(join(d, name)) } catch { continue }
      const kind = digestEntryKind(st)
      if (kind === "dir") {
        if (!DIGEST_SKIP_DIRS.has(name)) walk(join(d, name), childRel, seen)
      } else if (kind === "file" && !DIGEST_SKIP_FILE_RE.test(name)) files.push(childRel)
    }
  }
  try { walk(dir, "", new Set()) } catch { return "" }
  files.sort(byBytes)
  return digestLines(files.map((rel) => [hashFileHead(join(dir, ...rel.split("/"))), rel]))
}

function safeRealpath(d) {
  try { return realpathSync.native(d) } catch { return "" }
}

/** 把路径解析成真实路径(目标尚不存在时沿最近已有祖先目录 realpath 再拼回剩余段),用于精确比较目录是否相同或重叠。 */
function canonicalPath(p) {
  if (typeof p !== "string" || !p.trim()) return ""
  const abs = resolve(p)
  const direct = safeRealpath(abs)
  if (direct) return realDirKey(direct)
  const tail = []
  let cur = abs
  for (;;) {
    const parent = dirname(cur)
    if (parent === cur) break
    tail.push(basename(cur))
    cur = parent
    const rp = safeRealpath(cur)
    if (rp) return realDirKey(join(rp, ...tail.reverse()))
  }
  return realDirKey(abs)
}

/** 两个目录(按真实路径)是否相同或相互包含(父子重叠)。 */
export function pathsOverlap(a, b) {
  const ca = canonicalPath(a)
  const cb = canonicalPath(b)
  if (!ca || !cb) return false
  if (ca === cb) return true
  const relAB = relative(ca, cb)
  if (relAB && relAB !== ".." && !relAB.startsWith(`..${sep}`) && !isAbsolute(relAB)) return true
  const relBA = relative(cb, ca)
  if (relBA && relBA !== ".." && !relBA.startsWith(`..${sep}`) && !isAbsolute(relBA)) return true
  return false
}

function hashFileHead(file) {
  const h = createHash("sha256")
  let fd
  try {
    fd = openSync(file, "r")
  } catch (e) {
    return `读不了(${e.code || e.message})`
  }
  try {
    const buf = Buffer.allocUnsafe(DIGEST_CHUNK)
    let done = 0
    for (;;) {
      const want = Math.min(buf.length, DIGEST_FILE_CAP - done)
      if (want <= 0) break
      const n = readSync(fd, buf, 0, want, null)
      if (n <= 0) break
      h.update(buf.subarray(0, n))
      done += n
    }
    return `${h.digest()} size=${fstatSync(fd).size}`
  } catch (e) {
    return `读不了(${e.code || e.message})`
  } finally {
    closeSync(fd)
  }
}

/** 和 digestPluginDir 同一个算法、同一个结果,只是列目录、读文件、解析链接每一步都让出事件循环。
 *  工坊是一个进程:同步读一棵几千个文件的目录要一两秒,那段时间页面、Agent 的请求、试运行的事件都没人应答。
 *  正式接线用这一版 —— 起进程的那条路让它和进程同时跑(startSandboxRun 里的 startDigest),
 *  带确认的那条路在起进程之前算完(startSandboxRunAsync)。 */
export async function digestPluginDirAsync(dir) {
  let rootSt
  try { rootSt = await fsp.stat(dir) } catch { return "" }
  if (!rootSt.isDirectory()) return ""
  const files = []
  const walk = async (d, rel, above) => {
    const key = realDirKey(await fsp.realpath(d).catch(() => ""))
    if (key && above.has(key)) return
    const seen = key ? new Set(above).add(key) : above
    for (const name of await fsp.readdir(d)) {
      const childRel = rel ? `${rel}/${name}` : name
      const st = await fsp.stat(join(d, name)).catch(() => null)
      const kind = st ? digestEntryKind(st) : ""
      if (kind === "dir") {
        if (!DIGEST_SKIP_DIRS.has(name)) await walk(join(d, name), childRel, seen)
      } else if (kind === "file" && !DIGEST_SKIP_FILE_RE.test(name)) files.push(childRel)
    }
  }
  try { await walk(dir, "", new Set()) } catch { return "" }
  files.sort(byBytes)
  const pairs = []
  for (const rel of files) pairs.push([await hashFileHeadAsync(join(dir, ...rel.split("/"))), rel])
  return digestLines(pairs)
}

async function hashFileHeadAsync(file) {
  let fh
  try {
    fh = await fsp.open(file, "r")
  } catch (e) {
    return `读不了(${e.code || e.message})`
  }
  try {
    const h = createHash("sha256")
    const buf = Buffer.allocUnsafe(DIGEST_CHUNK)
    let done = 0
    for (;;) {
      const want = Math.min(buf.length, DIGEST_FILE_CAP - done)
      if (want <= 0) break
      const { bytesRead: n } = await fh.read(buf, 0, want, null)
      if (n <= 0) break
      h.update(buf.subarray(0, n))
      done += n
    }
    const st = await fh.stat()
    return `${h.digest()} size=${st.size}`
  } catch (e) {
    return `读不了(${e.code || e.message})`
  } finally {
    await fh.close().catch(() => {})
  }
}

// ---------------------------------------------------------------- 子进程环境、探测、整行命令

// 沙箱宿主/插件不能连到用户真实 N.E.K.O 的推送、主服务、记忆、工具端口:每次起子进程时由工坊现挑四个当前空闲、
// 互不相同的本机回环端口写进去(见 sandboxChildEnv),父环境里同名变量(比如真实 N.E.K.O 的 48962/48911/48912/48915)
// 一律不传。
export const SANDBOX_ISOLATED_PORT_KEYS = Object.freeze({
  push: "NEKO_ZMQ_AGENT_PUSH_PORT",
  main: "NEKO_MAIN_SERVER_PORT",
  memory: "NEKO_MEMORY_SERVER_PORT",
  tool: "NEKO_TOOL_SERVER_PORT",
})
/** 真实 N.E.K.O 的默认端口:隔离端口绝不能落在它们上面(推送 48962;上游 network.py:主服务 48911、记忆 48912、
 *  commenter 48914、工具 48915、用户插件 48916)。 */
export const SANDBOX_REAL_NEKO_PORTS = Object.freeze([48962, 48911, 48912, 48914, 48915, 48916])
const SANDBOX_ISOLATED_PORT_BANNED = new Set(SANDBOX_REAL_NEKO_PORTS)
const PICK_SANDBOX_PORTS_TIMEOUT_MS = 10_000

/** 在同一个运行时的一个短命子进程里真的 bind(127.0.0.1:0) 四次(四个 server 同时占着,保证端口两两不同),
 *  把端口号打成 JSON 输出。startSandboxRun / startSandboxServiceOp 都是同步 API,等不了 net.Server.listen 的异步回调,
 *  所以借子进程做这段同步探测;banned 里的端口(六个真实 N.E.K.O 默认端口与调用方另给的)直接跳过重绑。
 *  环境探测(probeSandboxEnvSync / probeSandboxEnv)不挑端口,不走这里。 */
function pickSandboxPortsScript(banned) {
  return `
const net = require("node:net")
const want = 4
const banned = new Set(${JSON.stringify(banned)})
const open = []
function pick() {
  const s = net.createServer()
  s.once("error", () => process.exit(2))
  s.listen(0, "127.0.0.1", () => {
    const a = s.address()
    const p = a && typeof a === "object" ? a.port : 0
    if (!Number.isInteger(p) || p < 1 || p > 65535 || banned.has(p) || open.some((x) => x.port === p)) {
      s.close(() => pick())
      return
    }
    open.push({ s, port: p })
    if (open.length < want) { pick(); return }
    const ports = open.map((x) => x.port)
    for (const x of open) x.s.close()
    process.stdout.write(JSON.stringify(ports))
  })
}
pick()
`.trim()
}

/** 把挑选结果(对象 { pushPort, mainPort, memoryPort, toolPort } 或数组 [push, main, memory, tool])校验成四个合法的
 *  隔离端口:1-65535 的整数、不在 banned 里、两两互不相同。不合规直接抛错(绝不退回固定端口或真实端口)。 */
function normalizeIsolatedPorts(raw, banned = SANDBOX_ISOLATED_PORT_BANNED) {
  const num = (v) => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v)
  let push
  let main
  let memory
  let tool
  if (Array.isArray(raw)) {
    push = num(raw[0]); main = num(raw[1]); memory = num(raw[2]); tool = num(raw[3])
  } else if (raw && typeof raw === "object") {
    push = num(raw.pushPort); main = num(raw.mainPort); memory = num(raw.memoryPort); tool = num(raw.toolPort)
  }
  const ok = (p) => Number.isInteger(p) && p >= 1 && p <= 65535 && !banned.has(p)
  const ports = [push, main, memory, tool]
  if (!ports.every(ok) || new Set(ports).size !== ports.length) {
    throw new Error("沙箱隔离端口不合法:需要四个互不相同、1-65535、且不是真实 N.E.K.O 端口(48911/48912/48914/48915/48916/48962)的本机端口")
  }
  return { pushPort: push, mainPort: main, memoryPort: memory, toolPort: tool }
}

/** 现挑四个当前空闲、两两互不相同、不在真实 N.E.K.O 六个默认端口(和 excludePorts)上的本机回环端口,
 *  返回 { pushPort, mainPort, memoryPort, toolPort }。
 *  默认实现由当前运行时(process.execPath)跑一段 bind(127.0.0.1:0) 的小脚本;挑不到就抛错(重试一次),
 *  不写死固定端口。excludePorts 可以再避开调用方的端口(比如工坊自己的 config.port)。 */
export function pickSandboxIsolatedPorts(excludePorts = []) {
  const banned = new Set(SANDBOX_REAL_NEKO_PORTS)
  for (const p of Array.isArray(excludePorts) ? excludePorts : [excludePorts]) {
    const n = Number(p)
    if (Number.isInteger(n) && n >= 1 && n <= 65535) banned.add(n)
  }
  let lastErr = ""
  for (let attempt = 0; attempt < 2; attempt++) {
    let r = null
    try {
      r = spawnSync(process.execPath, ["-e", pickSandboxPortsScript([...banned])], {
        stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: PICK_SANDBOX_PORTS_TIMEOUT_MS, encoding: "utf8",
      })
    } catch (e) {
      lastErr = (e && e.code) || "spawn"
      r = null
    }
    if (!r || r.error || r.status !== 0) {
      if (r && r.error && !lastErr) lastErr = r.error.code || "spawn"
      continue
    }
    let arr = null
    try { arr = JSON.parse(String(r.stdout || "").trim()) } catch { arr = null }
    if (!Array.isArray(arr) || arr.length < 4) continue
    try { return normalizeIsolatedPorts(arr, banned) } catch { /* 不合规(理论上不会)就重挑 */ }
  }
  throw new Error("挑不到四个可用的隔离端口" + (lastErr ? "(" + lastErr + ")" : ""))
}

// 起 forge 脚本用的子进程环境:只按白名单带系统变量(PATH、TEMP/TMP、用户目录、系统盘等),其余一律不传——
// 父进程环境里可能有 API 密钥、token、NEKO_*/ZCODE_* 配置或 PYTHONPATH(_site),试运行不是权限隔离,
// 但这些变量没有理由再顺手递给插件;插件真要用凭证,也得是它自己读配置,而不是环境里白捡。
const SANDBOX_ENV_ALLOW = new Set([
  "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE",
  "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "USERNAME", "USERDOMAIN", "USER", "LOGNAME",
  "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS",
  "LANG", "LC_ALL", "LC_CTYPE", "TZ", "SHELL", "DISPLAY",
])

/** 起 forge 脚本用的环境变量(白名单)。
 *  PYTHONUTF8 / PYTHONIOENCODING:不设时 stdout 是 GBK,中文按 UTF-8 解码会乱,遇到编不了的字符(emoji)直接
 *  UnicodeEncodeError、零输出、退 1。隔离模式(-I)会忽略 PYTHON* 变量,所以起进程时不能加 -I。
 *  PYTHONDONTWRITEBYTECODE:dry_load.py 会 import 同目录的 sandbox 模块,不设会往语料目录写 __pycache__,
 *  等于改了语料目录,下次还会被核对的第 3 道拦下。
 *  不传 PYTHONPATH:工坊启动时把它指向自己的 _site(wb-studio.mjs 的 boot()),那是给插件 CLI 用的,不该漏给 forge 的脚本。
 *  白名单按大写比较(Windows 上 Path/PATH 大小写不定,保留原键名),其余键(含 PYTHON* 与各种密钥)都不复制。
 *  隔离端口(阶段 1 起,阶段 2 扩到四个):白名单之后无条件写入 NEKO_ZMQ_AGENT_PUSH_PORT / NEKO_MAIN_SERVER_PORT /
 *  NEKO_MEMORY_SERVER_PORT / NEKO_TOOL_SERVER_PORT,值是每次现挑的四个空闲本机回环端口(见 pickSandboxIsolatedPorts),
 *  两两互不相同、不落在真实 N.E.K.O 的 48962/48911/48912/48914/48915/48916 上;父环境里即使有同名变量(含大小写变体)
 *  也到这里被覆盖。所有起宿主的路径(试运行 startSandboxRun、启停 start/restart)都经这里。
 *  options.isolatedPorts === false 只给环境探测(probeSandboxEnvSync / probeSandboxEnv)用:只带白名单 + PYTHON* 三项,
 *  不挑端口、不写四个端口变量(探测子进程不需要连宿主,也不该额外起挑端口进程)。
 *  options.pickPorts / options.excludePorts 只给测试与调用方注入:pickPorts({ excludePorts }) →
 *  { pushPort, mainPort, memoryPort, toolPort } 或 [push, main, memory, tool],结果同样要过 normalizeIsolatedPorts
 *  校验;excludePorts 额外避开(如工坊自己的端口)。
 *  forge 那一侧(只读核对过,不改 forge):_server_env(sandbox.py:614-672)先复制 os.environ,再只删 env_is_secret
 *  命中的凭据形状变量(sandbox.py:582-611);这四个名字和纯数字值都不命中,会原样传给宿主(上游 network.py 的
 *  _read_port_env 先读 NEKO_MEMORY_SERVER_PORT / NEKO_TOOL_SERVER_PORT,默认 48912 / 48915;钉版 forge 的
 *  profile-neko.md:272 也记着 TOOL_SERVER_PORT 默认 48915、可被 NEKO_TOOL_SERVER_PORT 覆盖)。但 _ensure_server
 *  (sandbox.py:1643-1686)看到 sandbox.json 里的宿主 /health==200 就直接复用旧宿主、不比较 env,所以新端口只对
 *  「新起」的宿主生效:已有服务必须先停止或重启(startSandboxServiceOp 在旧宿主还活着时拒绝单独 start,restart 是
 *  stop→start;试运行链里 sb: 插件也是 stop → run,wb-studio.mjs 的 /api/sandbox/run 给 sb: 的就是这条链,没有
 *  sandbox.json 时跳过 stop)。工坊也无法从外面可靠分辨旧宿主(环境不在 sandbox.json 里,跨平台读别的进程 env 不可靠),
 *  所以升级后已经在跑的旧服务必须重启一次(或者让下一次试运行/启停把它停掉)。 */
export function sandboxChildEnv(env = process.env, options = {}) {
  const e = {}
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined) continue
    if (SANDBOX_ENV_ALLOW.has(k.toUpperCase())) e[k] = String(v)
  }
  e.PYTHONUTF8 = "1"
  e.PYTHONIOENCODING = "utf-8"
  e.PYTHONDONTWRITEBYTECODE = "1"
  const opts = options && typeof options === "object" ? options : {}
  if (opts.isolatedPorts === false) return e
  const exclude = opts.excludePorts === undefined ? [] : opts.excludePorts
  const banned = new Set(SANDBOX_ISOLATED_PORT_BANNED)
  for (const p of Array.isArray(exclude) ? exclude : [exclude]) {
    const n = Number(p)
    if (Number.isInteger(n) && n >= 1 && n <= 65535) banned.add(n)
  }
  const picked = typeof opts.pickPorts === "function"
    ? opts.pickPorts({ excludePorts: Array.isArray(exclude) ? exclude.slice() : [exclude] })
    : pickSandboxIsolatedPorts([...banned])
  const ports = normalizeIsolatedPorts(picked, banned)
  e[SANDBOX_ISOLATED_PORT_KEYS.push] = String(ports.pushPort)
  e[SANDBOX_ISOLATED_PORT_KEYS.main] = String(ports.mainPort)
  e[SANDBOX_ISOLATED_PORT_KEYS.memory] = String(ports.memoryPort)
  e[SANDBOX_ISOLATED_PORT_KEYS.tool] = String(ports.toolPort)
  return e
}

/** 起子进程时隔离端口的选项:ctx.pickSandboxPorts 只给测试用(换一个可控的端口挑选器,和 ctx.digest / ctx.timeouts 同理,
 *  正式接线不要传);config.port(工坊自己的监听端口)额外避开。 */
function sandboxIsolationOptions(ctx, config) {
  const o = {}
  if (ctx && typeof ctx.pickSandboxPorts === "function") o.pickPorts = ctx.pickSandboxPorts
  const own = config && Number(config.port)
  if (Number.isInteger(own) && own >= 1 && own <= 65535) o.excludePorts = [own]
  return o
}

// 一键安装部署的子进程(pull-forge 与 forge 的 doctor / prepare / sync / install)在 sandboxChildEnv 之外还要带的
// 非密钥网络配置:代理、CA 证书文件、pip / uv 镜像。依赖这些变量的用户在自己终端里跑同一批脚本时它们本来就在环境里,
// 一刀切剥掉会让取 forge(git clone)、克隆源码、pip / uv install 在代理/企业 CA/内网镜像环境里失败;forge 的 pip
// 失败提示本身就建议设 PIP_CERT。只放网络配置,不放凭证:GITHUB_TOKEN / GH_TOKEN / API 密钥等仍不传。
// 代理 URL 里若内嵌了用户名密码,那是用户配给 git / pip 的代理凭证,要原样交给它们才连得上代理。
const SANDBOX_NET_ENV = new Set([
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "FTP_PROXY",
  "PIP_CERT", "PIP_CLIENT_CERT", "PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL", "PIP_TRUSTED_HOST", "PIP_PROXY",
  "PIP_CONFIG_FILE", "PIP_TIMEOUT", "PIP_RETRIES",
  "UV_NATIVE_TLS", "UV_SYSTEM_CERTS", "UV_INSECURE_HOST", "UV_HTTP_TIMEOUT", "UV_CONFIG_FILE",
  "UV_DEFAULT_INDEX", "UV_INDEX_URL", "UV_EXTRA_INDEX_URL", "UV_INDEX", "UV_OFFLINE",
  "GIT_SSL_CAINFO", "GIT_SSL_CAPATH",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "NODE_EXTRA_CA_CERTS",
])

/** 从父环境里挑出 SANDBOX_NET_ENV 列的非密钥网络配置(保留原键名,和 sandboxChildEnv 一样按大写比较)。 */
export function sandboxNetEnv(env = process.env) {
  const e = {}
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined || v === null) continue
    if (SANDBOX_NET_ENV.has(k.toUpperCase())) e[k] = String(v)
  }
  return e
}

// 父环境里「像代理/证书/镜像、但不在 SANDBOX_NET_ENV 里」的变量(如 PIP_REQUIRE_VIRTUALENV、GIT_PROXY_COMMAND):
// 它们没传给一键部署的子进程。只用它决定要不要在 warnings 里说一句,不回显变量名与值。
const SANDBOX_NET_ENV_HINT = /(^|_)(PROXY|CERT|CERTS|CERTIFICATE|CAINFO|CA_BUNDLE|CA_CERT|CA_PATH|SSL_CERT|TRUSTED_HOST|INDEX_URL|MIRROR|REGISTRY)($|_)|^(PIP|UV)_/
// setupForgeEnv 自己会设的几项:父环境里有同名的也不算「被忽略」。
const SANDBOX_SETUP_OWN_ENV = new Set(["PIP_PROGRESS_BAR", "PIP_DISABLE_PIP_VERSION_CHECK", "UV_NO_PROGRESS", "GIT_TERMINAL_PROMPT"])

/** 父环境里被忽略的代理/证书/镜像类变量名(按原键名回,排序稳定;给 warnings 判定用,不写进日志或警告正文)。 */
export function sandboxNetEnvIgnored(env = process.env) {
  const out = []
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined || v === null || v === "") continue
    const u = k.toUpperCase()
    if (SANDBOX_NET_ENV.has(u) || SANDBOX_SETUP_OWN_ENV.has(u)) continue
    if (SANDBOX_NET_ENV_HINT.test(u)) out.push(k)
  }
  return out.sort()
}

/** PATH 上找不找得到某个程序(只认文件,不去解析 PATHEXT 以外的东西)。找到给绝对路径,没有给空串。 */
export function findOnPath(name, env = process.env) {
  const win = process.platform === "win32"
  const dirs = String(env.Path || env.PATH || "").split(win ? ";" : ":")
  const exts = win ? [".exe", ".cmd", ".bat", ""] : [""]
  for (const d of dirs) {
    if (!d) continue
    for (const x of exts) {
      const p = join(d, name + x)
      if (isFile(p)) return p
    }
  }
  return ""
}

/** 随包的便携 git 放 git.exe 的目录(<工坊文件夹>\_tools\git\cmd),没有给空串。
 *  v1.2.89 起 Windows 安装器把它装在那里;Linux 首装包不带它,所以非 Windows 一律空串。
 *  只看 git.exe 在不在,不看安装器留的标记文件(_tools\git\.neko-bundled):标记在、exe 被删了也是没有。 */
export function bundledGitDir(workshopRoot) {
  if (process.platform !== "win32") return ""
  const dir = join(workshopRoot, "_tools", "git", "cmd")
  return isFile(join(dir, "git.exe")) ? dir : ""
}

/** 「取 forge」那一行要用的两个程序(工坊探测,不是事件):从 wb-studio.mjs 的状态接口抽出来共用。
 *  git 有两处可找:PATH 上的(用户自己装的;没有的话是启动时接在 PATH 末尾的随包便携版,见 boot),再不行是随包那一份
 *  (fetch_corpus.cjs 在 PATH 上找不到 git 时自己退到它)。gitOnPath 说的是这一行找得到 git,
 *  gitBundled 说的是找到的是不是随包那一份(v1.2.89 起 Windows 安装器带;Linux 首装包不带)。 */
export function sandboxPullTools(workshopRoot, env = process.env) {
  const bundled = bundledGitDir(workshopRoot)
  const git = findOnPath("git", env) || (bundled ? join(bundled, "git.exe") : "")
  const sameDir = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b)
  return { git, gitBundled: !!bundled && sameDir(dirname(git), bundled), tar: findOnPath("tar", env) }
}

/** 沙箱配置指向的源码目录完不完整:配置在、读得动、plugin/user_plugin_server.py 与 requirements.txt 都是普通文件。 */
export function sandboxRepoReady(cfg) {
  if (!cfg || cfg.exists !== true || cfg.broken || !cfg.repoDir) return false
  return isFile(join(cfg.repoDir, "plugin", "user_plugin_server.py")) && isFile(join(cfg.repoDir, "requirements.txt"))
}

/** 这台机器准备不准备得了沙箱(方案 6.1 的三项探测;界面标「工坊探测」,不是事件)。
 *  pythonHasVenv:起进程的那个解释器自己有没有 venv —— forge 的 install 没有 uv 时走 `python -m venv`
 *  (sandbox.py:361-376),建环境要 venv 和 ensurepip 两个模块都在。只 import 不写盘:-B 不写字节码,
 *  -I 不读 PYTHONPATH 与用户 site(工坊的 _site 不该影响这个判断)。
 *  venvExists:按 forge 的 venv_python() 认的那一个解释器文件在不在(sandbox.py:213-216),不是只看目录。
 *  探测子进程用 sandboxChildEnv(env, { isolatedPorts: false }) 的脱敏环境(白名单 + PYTHON* 三项,丢掉 PYTHONPATH
 *  与密钥),跳过端口隔离、不挑端口;canImportVenv 用 -I -B。 */
export async function probeSandboxEnv(python, root, env = process.env) {
  return {
    pythonHasVenv: await canImportVenv(python, env),
    uvOnPath: !!findOnPath("uv", env),
    venvExists: isFile(venvPython(root)),
  }
}

/** probeSandboxEnv 的同步版(一键安装部署的预检用):多返回 pythonRuns —— 解释器本身起不起得来。
 *  子进程环境显式用 sandboxChildEnv(env, { isolatedPorts: false })(白名单,丢掉 PYTHONPATH 与密钥;探测跳过端口隔离,
 *  不挑端口也不带四个 NEKO_*_PORT),-I -B 不写字节码、不读用户 site。
 *  判法:spawnSync 报错或 status===null(超时/被信号收掉)→ 解释器起不来(pythonRuns=false,pythonHasVenv=false);
 *  status===0 → 两者都是 true;status 是其它整数(解释器起来了,但 import venv, ensurepip 失败)→ pythonRuns=true,pythonHasVenv=false。 */
export function probeSandboxEnvSync(python, root, env = process.env) {
  const r = canImportVenvSync(python, env)
  return {
    pythonRuns: r.pythonRuns,
    pythonHasVenv: r.pythonHasVenv,
    uvOnPath: !!findOnPath("uv", env),
    venvExists: isFile(venvPython(root)),
  }
}

function canImportVenvSync(python, env) {
  let r
  try {
    r = spawnSync(python, ["-I", "-B", "-c", "import venv, ensurepip"], {
      stdio: "ignore", timeout: 10_000, windowsHide: true, env: sandboxChildEnv(env, { isolatedPorts: false }),
    })
  } catch {
    return { pythonRuns: false, pythonHasVenv: false }
  }
  if (!r || r.error || r.status === null) return { pythonRuns: false, pythonHasVenv: false }
  if (r.status === 0) return { pythonRuns: true, pythonHasVenv: true }
  return { pythonRuns: true, pythonHasVenv: false }
}

function venvPython(root) {
  const win = process.platform === "win32"
  return join(root, ".venv", win ? "Scripts" : "bin", win ? "python.exe" : "python")
}

function canImportVenv(python, env) {
  return new Promise((res) => {
    let child
    try {
      child = spawn(python, ["-I", "-B", "-c", "import venv, ensurepip"], {
        stdio: "ignore", windowsHide: true, env: sandboxChildEnv(env, { isolatedPorts: false }),
      })
    } catch {
      res(false)
      return
    }
    let settled = false
    let timer = null
    const done = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      res(ok)
    }
    timer = setTimeout(() => {
      done(false)
      try { child.kill() } catch { /* 只是收尾 */ }
    }, 10_000)
    child.on("error", () => done(false))
    child.on("exit", (code) => done(code === 0))
  })
}

/** 拼给用户复制的命令行:路径与命令一律加双引号(路径里有空格也整段可用)。
 *  引号与结尾反斜杠按 Windows 命令行的规矩转义;resolve 过的路径结尾不会带反斜杠,这里只是兜底。 */
export function quoteCmdArg(a) {
  const s = String(a)
  return `"${s.replace(/(\\*)"/g, "$1$1\\\"").replace(/(\\+)$/, "$1$1")}"`
}

/** 给页面复制的整行命令(方案 6.1、8.2):解释器和脚本都用绝对路径 —— 装机版的命令行里直接敲 python、node 是找不到的。
 *  probe 是 probeSandboxEnv() 的结果:解释器没有 venv 又没有 uv 时 install 这一条给空串,页面改显说明文字。
 *  只有 prepareExternal 里的源码目录保留尖括号,要用户自己填。 */
export function sandboxCommandLines(workshopRoot, paths, probe) {
  const py = quoteCmdArg(paths.python)
  const sc = quoteCmdArg(paths.script)
  const root = quoteCmdArg(paths.root)
  // 跑核对脚本的随包运行时,文件名按平台取(Windows 是 node.exe / bun.exe,Linux 没有扩展名):_zcode 的 node 在就用它,不在再退回 _bin 的 bun
  const ext = process.platform === "win32" ? ".exe" : ""
  const node = join(workshopRoot, "_zcode", "node" + ext)
  const runtime = isFile(node) ? node : join(workshopRoot, "_bin", "bun" + ext)
  const canInstall = !probe || probe.pythonHasVenv || probe.uvOnPath
  return {
    pullForge: `${quoteCmdArg(runtime)} ${quoteCmdArg(join(workshopRoot, FORGE_CHECK_SCRIPT))}`,
    doctor: `${py} ${sc} doctor --root ${root}`,
    prepare: `${py} ${sc} prepare --root ${root}`,
    prepareExternal: `${py} ${sc} prepare --root ${root} --repo "<N.E.K.O 源码文件夹>"`,
    sync: `${py} ${sc} sync --root ${root}`,
    install: canInstall ? `${py} ${sc} install --root ${root}` : "",
    // 停止沙箱服务、带 --force(二期,总审查意见第 14 条):forge 读不到进程的命令行时拒绝停止,要人核对端口归属之后带 --force 重跑
    // (sandbox.py:1066-1070)。面板自己发的停止不带 --force(stageArgv),这一行只给文字:停止被 forge 拒绝时页面把它写出来,
    // 由你自己到命令行里跑(不给按钮,面板不替你按)。和别的整行命令一样不带 --json:人读的输出
    stopForce: `${py} ${sc} stop --root ${root} --force`,
    // 撤掉放进沙箱的插件(sandbox.py:3031-3035)。只复制、不执行;id 不合法就不给命令
    pluginRm: (id) => (PLUGIN_ID_RE.test(String(id)) ? `${py} ${sc} plugin-rm --root ${root} --id "${id}"` : ""),
    // 单独跑一次干装载(forge 的第 0 步,F/SKILL.md:103):第 5 步的说明被 forge 截在 400 字时(sandbox.py:2129),靠它看完整报告。
    // dry_load.py 和 sandbox.py 在同一个目录(sandbox.py:2116),第 5 步跑得起来它就在。只复制、不执行。
    // -B 必须带:带 --root 时 dry_load.py 会 import 同目录的 sandbox 模块(dry_load.py:429-432),不带 -B 时 Python 会往
    // forge 的脚本目录里写 __pycache__,那正是 forge 核对第 3 道(listExtraFiles)要抓的「多出来的文件」:之后试运行回 503,
    // 「取 forge」也不会删它。面板自己起子进程时靠的是 PYTHONDONTWRITEBYTECODE=1(见 sandboxChildEnv),用户在自己的
    // 控制台里跑这条命令时没有这个环境变量。别的整行命令(doctor / prepare / sync / install / plugin-rm)跑的都是
    // sandbox.py 本身:主脚本不写缓存,它也不 import 同目录的模块,不会往 forge 的目录里写东西,所以那几条不带 -B
    dryLoad: (pluginDir) => {
      const dl = quoteCmdArg(join(dirname(paths.script), "dry_load.py"))
      return pluginDir ? `${py} -B ${dl} ${quoteCmdArg(pluginDir)} --root ${root}` : ""
    },
  }
}

// ---------------------------------------------------------------- 试运行:状态、开始、停止

/** 调用方持有的状态:cur 是最近一次试运行的记录(开始新的一次就整体替换),grant 是手里那张没用掉的 --yes 许可。
 *  用来换过 --yes 的那些 runId 记在 usedGrants 里(只留最近几个):同一个确认再来一次时,好说清是「已经用过了」,
 *  而不是「换了参数或超时」。history 是运行历史(二期,方案 9.1):每跑完一次多一条摘要,新的在前,
 *  最多留 SANDBOX_HISTORY_MAX 条,只收白名单字段(共享模块的 extractSandboxRunSummary)—— 没有事件行、export、
 *  detail、stderr、参数值。svc 是最近一次启停沙箱服务的记录(二期,方案 9.4:启动 / 停止 / 重启;下一次启停开始就整体替换),
 *  和 cur 分开放,不顶掉上一次试运行的事件行;启停不进运行历史。
 *  几样都只在内存里:不进配置、不落盘,工坊重启即清空。
 *  setup 是一键安装部署的记录(二期,同一条起进程/切行/杀树的路;下一次安装部署开始就整体替换),和 cur / svc 分开放,
 *  不顶掉试运行与启停的事件行;同样不进运行历史、不落盘。
 *  setupDiag 是最近一次已结束的一键安装部署的脱敏诊断(只留一份,只在 finishRun 写、下一次安装部署一开始就清空):
 *  里面有沙箱根、源码目录、每步说明(脱敏、最多 500 字)、stderr 末尾(脱敏、最多 8192 字)和部署开始时的预检环境事实;
 *  只在内存里,不进配置、不落盘、不进日志。 */
export function createSandboxState() {
  return { cur: null, grant: null, usedGrants: [], history: [], svc: null, setup: null, setupDiag: null }
}

const CONFIRM_EXPIRED = "确认已失效(换了插件、入口或参数,或者超过 15 分钟):请先不带确认再跑一次。"
// 同一个确认再用一次:那张许可在上一次带 --yes 的运行里已经用掉了(真跑 3c)。开头和上一句一样是「确认已失效」,
// 后面说的是实际原因 —— 不然用户会以为自己改了什么东西
const CONFIRM_USED = "确认已失效:这次确认已经用过了 —— 确认只对一次运行有效,请不带确认再跑一次。"
/** 记多少个用过的 runId:页面只会拿最近一次的 runId 来换,留有余量就够了 */
const USED_GRANT_KEEP = 16

/** 许可对不对得上这次请求。对得上返回空串;对不上返回给页面的人话,并把许可清掉(用掉即没,失效也算没)。 */
function consumeGrant(state, input, argsHash, pluginDigest, pluginDirKey, now) {
  const g = state.grant
  let why = ""
  if (!g || g.forRunId !== input.confirmFor || g.pluginRef !== input.pluginRef || g.entry !== input.entry ||
      g.argsHash !== argsHash || now >= g.expiresAt) {
    // 这个 confirmFor 之前换到过 --yes:就是同一个确认再用一次,不是换了参数或超时。一次退 20 只发一张许可,
    // 用过的 runId 不会再有第二张,所以不用管手里现在有没有别的许可
    why = grantWasUsed(state, input.confirmFor) ? CONFIRM_USED : CONFIRM_EXPIRED
  } else if (g.pluginDir && g.pluginDir !== pluginDirKey) {
    // 关联的插件目录变了(例如解绑后重绑同名目录):带 --yes 的那次会执行另一个目录的代码
    why = "确认已失效:关联的插件目录已变化,要重新确认。请先不带确认再跑一次。"
  } else if (g.pluginDigest !== pluginDigest) {
    // 确认之后代码改了:带 --yes 的那次会执行没被确认过的代码
    why = "确认已失效:插件代码变了,要重新确认。请先不带确认再跑一次。"
  }
  if (!why) rememberUsedGrant(state, g.forRunId)
  state.grant = null
  return { why, yes: why === "" }
}

function rememberUsedGrant(state, forRunId) {
  if (!Array.isArray(state.usedGrants)) state.usedGrants = []
  state.usedGrants.push(forRunId)
  if (state.usedGrants.length > USED_GRANT_KEEP) state.usedGrants.splice(0, state.usedGrants.length - USED_GRANT_KEEP)
}

function grantWasUsed(state, forRunId) {
  return typeof forRunId === "string" && Array.isArray(state.usedGrants) && state.usedGrants.includes(forRunId)
}

/**
 * 开始一次试运行。同步返回:{ ok: true, run } 或 { ok: false, status, error, forge? }。
 * status:400 参数不合法 / 参数太长 / 确认失效;429 已有试运行、启停、安装部署或更新在跑;503 forge 不可用;500 沙箱根目录建不出来。
 * 任何一条不通过都不起进程。
 * 工坊的路由走 startSandboxRunAsync:带确认时它先把插件源码摘要算完,经 ctx.pluginDigest 传进来。
 * 同步调用方(测试)没传就在这里同步算一次;不带确认的那次不在调用里算,起进程之后放到后台算(startDigest)。
 * ctx.digest 只给测试用(换一个可控的摘要函数),正式接线不要传。
 */
export function startSandboxRun(state, input, ctx) {
  if (!state || typeof state !== "object") throw new TypeError("startSandboxRun:state 要由调用方持有并传入(createSandboxState())")
  if (!ctx || !ctx.workshopRoot) throw new TypeError("startSandboxRun:ctx.workshopRoot(工坊根目录)必填")
  const req = input && typeof input === "object" ? input : {}
  const config = ctx.config || {}
  const env = ctx.env || process.env
  const limits = { ...DEFAULT_LIMITS, ...(ctx.timeouts || {}) }
  const reject = (status, error, extra) => ({ ok: false, status, error, ...(extra || {}) })

  // 1. 参数(页面做一遍,后端再做一遍:非法时 forge 退 2、一行事件都没有,得在起进程之前拦下)
  const orderError = validateStageOrder(req.stages)
  if (orderError) return reject(400, orderError)
  const args = normalizeSandboxArgs(req.argsText)
  if (!args.ok) return reject(400, args.error)
  const entryError = validateEntry(req.entry)
  if (entryError) return reject(400, entryError)
  const timeout = normalizeTimeout(req.timeoutSec)
  if (!timeout.ok) return reject(400, timeout.error)
  const paths = resolveSandboxPaths(ctx.workshopRoot, config)
  const target = resolvePluginTarget(req.pluginRef, config, paths.root, ctx.projectsFile)
  if (!target.ok) return reject(400, target.error)
  if (req.stages.includes("plugin-add") && target.kind !== "ws" && target.kind !== "ext") {
    return reject(400, "只有工作区或已关联的外部插件才要放进沙箱;沙箱里已有的插件直接试运行。")
  }
  // 停止沙箱服务只在两种链里做:工作区/已关联外部插件先 stop → plugin-add → run;沙箱里已有的 sb: 插件先 stop → run
  // (停掉旧宿主,不沿用旧代码/旧环境)。只停服务、既不放进插件也不给 sb: 跑的链拒绝(ws:/ext: 传 ["stop","run"] 仍 400)
  if (req.stages.includes("stop") && !req.stages.includes("plugin-add") && target.kind !== "sb") {
    return reject(400, "停止沙箱服务只在把插件放进沙箱之前做,或者给沙箱里已有的插件试运行前停服务;不能单独跑。")
  }
  if (req.stages.includes("plugin-add")) {
    // forge 的 plugin-add 会先 rmtree(dest) 再 copytree(src, dest):源与目标相同或相互包含时会先删掉源目录再失败
    const sb = readSandboxConfig(paths.root)
    const destDir = join(sb.repoDir || join(paths.root, "repo"), "plugin", "plugins", target.id)
    if (pathsOverlap(target.dir, destDir)) {
      return reject(400, "插件源目录与沙箱目标目录相同或重叠,为避免 plugin-add 清理目标目录时误删源文件,已拒绝执行;沙箱里已有的插件请直接从「沙箱里已有的插件」中选择。")
    }
  }

  // 2. 同一时刻只允许一次试运行(方案 6.7):forge 的状态文件、端口挑选、产物清理都不是为并发设计的。
  //    有启停在跑时同样不起(二期,两个方向都拦):启停和试运行链里的「先停服务」会同时动同一个 sandbox.json 和同一个端口。
  //    更新进行中也不起(阶段 4):更新可能退出本进程,把正在跑的 sandbox.py run 杀掉;相位与 setup 的互斥同一套口径。
  //    429 多带一个机器能读的 code:页面按它说不同的话(这几种原因各有一句)
  if (state.cur && state.cur.alive) return reject(429, "已有一次试运行在进行,等它结束或者先停止它", { code: "trial_running" })
  if (state.svc && state.svc.alive) return reject(429, "沙箱服务正在启动或停止,等它完成再试运行", { code: "service_busy" })
  if (state.setup && state.setup.alive) return reject(429, "沙箱正在安装部署,等它完成或者先停止它再试运行", { code: "setup_busy" })
  const upd = readUpdateSnapshot(ctx.update)
  if (upd && (upd.running === true || UPDATE_ACTIVE_PHASES.includes(upd.phase))) {
    return reject(429, "工坊正在检查或安装更新,等它完成再试运行", { code: "update_running" })
  }

  // 3. forge 核对:三道都过、版本正好,才往下走
  const forge = checkSandboxForge(ctx.workshopRoot, env, limits)
  if (!forge.ok) return reject(503, forge.error, { forge })

  // 4. 一次性 --yes 许可(方案 6.9):页面不能直接说 yes,只能拿上一次退 20 的 runId 来换
  let yesUsed = false
  let pluginDigest = ""
  const argsHash = argsFingerprint(args.argsText)
  if (req.confirmFor !== undefined && req.confirmFor !== null && req.confirmFor !== "") {
    if (typeof req.confirmFor !== "string") return reject(400, CONFIRM_EXPIRED)
    const targetDirKey = canonicalPath(target.dir)
    // 异步入口算完摘要到此处同步重新解析之间,若 ext:<slug> 被解绑并重绑到另一个目录,绝不用旧目录的摘要确认新目录
    if (typeof ctx.pluginDigestDir === "string" && ctx.pluginDigestDir && canonicalPath(ctx.pluginDigestDir) !== targetDirKey) {
      state.grant = null
      return reject(400, "确认已失效:关联的插件目录已变化,要重新确认。请先不带确认再跑一次。")
    }
    // 摘要:调用方传了就用传的(哪怕是空串 —— 路由那边已经算过,或者上一次的许可已经没了);没传才在这儿同步算
    pluginDigest = typeof ctx.pluginDigest === "string" ? ctx.pluginDigest : digestPluginDir(target.dir)
    const g = consumeGrant(state, req, argsHash, pluginDigest, targetDirKey, Date.now())
    if (g.why) return reject(400, g.why)
    yesUsed = true
  }

  // 5. 建记录、起第一个阶段
  try {
    mkdirSync(paths.root, { recursive: true })
  } catch (e) {
    return reject(500, `沙箱根目录建不出来:${e.message}`)
  }
  const run = {
    id: `sb_${randomBytes(9).toString("base64url")}`,
    // 这份记录是哪一种:trial 是试运行,service 是启停沙箱服务(startSandboxServiceOp 建的)。按 id 找记录的两条路共用,
    // 页面按它分清轮询应答里的 run 是哪一种
    kind: "trial",
    pluginRef: req.pluginRef, pluginId: target.id, entry: req.entry, timeoutSec: timeout.timeoutSec, yesUsed,
    // 不带确认的那次由 startDigest 在后台填;带确认的那次就是上面核对过的那一个
    argsHash, pluginDigest,
    pid: null, startedAt: Date.now(), endedAt: null, alive: true,
    exitCode: null, spawnError: "", stopped: false, timedOut: false, stopFailed: "",
    stage: "", stageAborted: "", stages: [],
    overflow: false, droppedLines: 0, lines: [], stderrTail: "",
    // 以下都是内部字段,publicSandboxRun() 不会带出去
    _state: state, _queue: [...req.stages], _cur: null, _chars: 0, _chunks: 0,
    _digest: null, _grantPending: false,
    _python: paths.python, _script: forge.script, _root: paths.root, _src: target.dir, _argsText: args.argsText,
    // _env 带着这次试运行现挑的四个隔离端口(见 sandboxChildEnv):阶段链里有 stop 时先把旧宿主停掉,再由 run 起新宿主继承这份环境拿到隔离端口;
    // 沙箱里已有的 sb: 插件由调用方给 stop → run(没有 sandbox.json 时跳过 stop,只有 run)。只给 ["run"] 的调用方会撞上 forge 的
    // _ensure_server 复用旧宿主(旧宿主仍是旧环境),所以 /api/sandbox/run 路由不再给 sb: 只跑 run
    _env: sandboxChildEnv(env, sandboxIsolationOptions(ctx, config)), _limits: limits, _log: typeof ctx.log === "function" ? ctx.log : null,
  }
  state.cur = run
  state.grant = null // 开始新的一次,手里那张许可作废(上面刚用掉的那张已经清了)
  if (!yesUsed) startDigest(run, ctx)
  startNextStage(run)
  return { ok: true, run: publicSandboxRun(state, run) }
}

/**
 * 工坊的路由走的入口:返回的形状和 startSandboxRun 一样,但不把读插件目录这件事压在一次同步调用里。
 * 带 confirmFor:先把插件源码摘要算完(每一步都让出事件循环)再交给 startSandboxRun,和许可里记的那个比。
 *   上一次试运行的摘要要是还没算完(目录大、进程退得快),许可也还没登记:先等它,不然这次会被判成「确认已失效」。
 *   许可已经没了的(过期、用过)不算摘要,直接交给 startSandboxRun 按它的规矩回 400。
 * 不带 confirmFor:和 startSandboxRun 一样,摘要由它在进程跑的时候放到后台算。
 */
export async function startSandboxRunAsync(state, input, ctx) {
  const req = input && typeof input === "object" ? input : {}
  if (req.confirmFor === undefined || req.confirmFor === null || req.confirmFor === "") return startSandboxRun(state, input, ctx)
  if (!state || typeof state !== "object") throw new TypeError("startSandboxRunAsync:state 要由调用方持有并传入(createSandboxState())")
  if (!ctx || !ctx.workshopRoot) throw new TypeError("startSandboxRunAsync:ctx.workshopRoot(工坊根目录)必填")
  const config = ctx.config || {}
  const target = resolvePluginTarget(req.pluginRef, config, resolveSandboxPaths(ctx.workshopRoot, config).root, ctx.projectsFile)
  if (!target.ok) return startSandboxRun(state, input, ctx)
  const prev = state.cur
  if (prev && prev._digest) await prev._digest
  const g = state.grant
  const pluginDigest = g && g.forRunId === req.confirmFor ? await digestPluginDirAsync(target.dir) : ""
  return startSandboxRun(state, input, { ...ctx, pluginDigest, pluginDigestDir: target.dir })
}

/** 给人看的「动作原值」:字符串原样,别的按 JSON 写;最多 40 个字。这句话会原样显示在页面上,不把一个超长的值回显出来。 */
function showAction(action) {
  let text
  try {
    text = typeof action === "string" ? action : String(JSON.stringify(action))
  } catch {
    text = String(action)
  }
  return text.length > 40 ? text.slice(0, 40) + "…" : text
}

/** <ROOT>/sandbox.json 里登记的宿主进程号(只读,不改文件):文件不在/读不动/pid 不是正整数 → null。 */
function sandboxRecordedHostPid(root) {
  try {
    const doc = JSON.parse(stripBom(readFileSync(join(root, "sandbox.json"), "utf8")))
    const pid = isPlainObject(doc) ? doc.pid : null
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/** sandbox.json 里登记的宿主进程还在不在:只核对在不在(process.kill(pid, 0)),不发任何信号。
 *  没抛错 → 在;ESRCH → 不在;EPERM → 在但没权限;别的错按不在处理(不拦启动,交给 forge 自己判)。 */
function sandboxRecordedHostAlive(root) {
  const pid = sandboxRecordedHostPid(root)
  if (pid === null) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return !!e && e.code === "EPERM"
  }
}

/**
 * 启动 / 停止 / 重启沙箱服务(二期,方案 9.4 的「操作」)。只有用户在面板上点按钮才会走到这儿:工坊的路由在那一个 POST 里调它,
 * 这个模块里没有别的调用方,也没有任何自己发起的路径。
 * 同步返回:{ ok: true, op } 或 { ok: false, status, error, code?, forge? },形状同 startSandboxRun 的返回。
 * op 是给页面的操作对象(publicSandboxRun 的那个形状,kind 是 "service",多一个 action),页面拿 op.id 去轮询
 * GET /api/sandbox/run?id=<opId>&since=N(和试运行同一个接口)。
 * 按这个顺序判,任何一条不过都不起进程:
 *   400  动作不是 start / stop / restart(「不认识这个动作:<原值>」)。阶段队列只从共享模块的 SANDBOX_SERVICE_ACTIONS 取,不收客户端给的阶段名
 *   429  有试运行在跑(code: trial_running);有启停在跑(code: service_busy);一键安装部署在进行(code: setup_busy);
 *        启动、重启时更新进行中(code: update_running;ctx.update 传更新器快照或返回快照的函数,相位口径同试运行/一键部署)。
 *        停止不受更新影响:更新进行中仍允许用户停掉沙箱服务
 *   503  forge 核对没过(三道,和试运行同一个调用;带 forge)
 *   400  沙箱配置(<ROOT>/config.json)读不动;启动、重启时沙箱还没准备过;停止时没有 sandbox.json(没有可停的)。
 *        这几条 forge 都会以退出码 2 收场、一行事件都读不出来,所以工坊自己先判,在起进程之前拦下
 *   409  单独「启动」(start)时 sandbox.json 里登记的宿主进程还活着(code: service_recorded):必须先停止或重启。
 *        forge 的 cmd_start(sandbox.py:748-780)不检查旧记录,会另起宿主、覆盖 sandbox.json,旧宿主成孤儿且仍是旧环境;
 *        restart(stop→start)和试运行链里带 stop 的路线不受这条拦
 * 执行的是 forge 的 sandbox.py start --json 和 stop --json,一条命令一行事件;不传 --port、--python、--timeout、
 * --plugin-startup-timeout、--no-isolate-home、--force(理由见 stageArgv)。重启是先 stop、再 start:沙箱根里没有 sandbox.json
 * 时跳过停止(和试运行链同一个规矩,见 startNextStage),所以服务没在跑时重启就是启动。
 * 记录放在 state.svc:和 state.cur(最近一次试运行)分开放,不顶掉上一次试运行的事件行;下一次启停开始就整体替换。
 * 不动手里那张 --yes 许可:它绑的是插件、入口、参数和插件源码摘要,和沙箱服务在不在无关(启停不登记许可,也不作废它)。
 */
export function startSandboxServiceOp(state, action, ctx) {
  if (!state || typeof state !== "object") throw new TypeError("startSandboxServiceOp:state 要由调用方持有并传入(createSandboxState())")
  if (!ctx || !ctx.workshopRoot) throw new TypeError("startSandboxServiceOp:ctx.workshopRoot(工坊根目录)必填")
  const config = ctx.config || {}
  const env = ctx.env || process.env
  const limits = { ...DEFAULT_LIMITS, ...(ctx.timeouts || {}) }
  const reject = (status, error, extra) => ({ ok: false, status, error, ...(extra || {}) })

  // 1. 动作:只认那三个(键是对象自己的,不从原型上摸)
  const queue = typeof action === "string" && Object.prototype.hasOwnProperty.call(SANDBOX_SERVICE_ACTIONS, action)
    ? SANDBOX_SERVICE_ACTIONS[action] : null
  if (!queue) return reject(400, `不认识这个动作:${showAction(action)}`)
  const wantStart = queue.includes("start")

  // 2. 同一时刻只许一个在跑(两个方向都拦):启停和试运行链里的「先停服务」会同时动同一个 sandbox.json 和同一个端口
  if (state.cur && state.cur.alive) return reject(429, "试运行进行中,完成后再启停沙箱服务", { code: "trial_running" })
  if (state.svc && state.svc.alive) return reject(429, "已有一次启停在进行,等它结束或者先停止它", { code: "service_busy" })
  if (state.setup && state.setup.alive) return reject(429, "沙箱正在安装部署,等它完成或者先停止它再启停沙箱服务", { code: "setup_busy" })
  // 更新进行中(start / restart)不让启停:更新安装链会退出本进程,正在跑的 sandbox.py start 会被直接杀掉,服务可能启动了一半。
  // 停止不拦 —— 更新期间用户仍可以停掉沙箱服务。相位口径与试运行、一键部署同一套(ctx.update 可以是快照或返回快照的函数)
  if (wantStart) {
    const upd = readUpdateSnapshot(ctx.update)
    if (upd && (upd.running === true || UPDATE_ACTIVE_PHASES.includes(upd.phase))) {
      return reject(429, "工坊正在检查或安装更新,等它完成再启停沙箱服务", { code: "update_running" })
    }
  }

  // 3. forge 核对:三道都过、版本正好,才往下走
  const forge = checkSandboxForge(ctx.workshopRoot, env, limits)
  if (!forge.ok) return reject(503, forge.error, { forge })

  // 4. 沙箱配置与状态文件:都在起进程之前判。「沙箱还没准备好」那句和试运行路由里是同一句
  const paths = resolveSandboxPaths(ctx.workshopRoot, config)
  const sb = readSandboxConfig(paths.root)
  if (sb.broken) return reject(400, `读不到沙箱配置:${sb.broken}`)
  if (wantStart && !sb.exists) return reject(400, "沙箱还没准备好,先按面板里的命令准备再运行。")
  if (!wantStart && !existsSync(join(paths.root, "sandbox.json"))) return reject(400, "沙箱服务没有在跑的记录,没有可停的。")
  // 单独「启动」撞上还活着的旧服务记录 → 拒绝。forge 的 cmd_start(sandbox.py:748-780)不看旧记录:它会另起一个宿主、
  // 用 pick_port 挑端口并覆盖 sandbox.json,旧宿主成了没有记录的孤儿,而且旧宿主仍是旧环境(隔离端口只随新进程的环境来,
  // 而 _ensure_server 复用旧宿主时不换 env)。restart 的队列是 stop → start,会先把旧宿主停干净再起新的,不受这条拦。
  if (action === "start" && sandboxRecordedHostAlive(paths.root)) {
    return reject(409, "沙箱服务已有在跑的记录:直接启动会另起一个宿主并覆盖记录,旧宿主就没有记录了,也换不上新的隔离端口。请用「重启」或先「停止」。", { code: "service_recorded" })
  }

  // 5. 建记录、起第一个阶段。形状同试运行的记录,少试运行才有的那几样(插件、入口、参数、最长等待、源码摘要)
  const op = {
    id: `sb_${randomBytes(9).toString("base64url")}`,
    kind: "service",
    action,
    yesUsed: false,
    pid: null, startedAt: Date.now(), endedAt: null, alive: true,
    exitCode: null, spawnError: "", stopped: false, timedOut: false, stopFailed: "",
    stage: "", stageAborted: "", stages: [],
    overflow: false, droppedLines: 0, lines: [], stderrTail: "",
    // 以下都是内部字段,publicSandboxRun() 不会带出去
    _state: state, _queue: [...queue], _cur: null, _chars: 0, _chunks: 0,
    _python: paths.python, _script: forge.script, _root: paths.root,
    // 同一次启停的 stop 与 start 共用这份环境:restart = stop → start 时,新宿主从 start 阶段继承四个隔离端口(见 sandboxChildEnv)
    _env: sandboxChildEnv(env, sandboxIsolationOptions(ctx, config)), _limits: limits,
    _log: typeof ctx.log === "function" ? ctx.log : null,
  }
  state.svc = op
  log(op, `启停开始 动作=${action}`)
  startNextStage(op)
  return { ok: true, op: publicSandboxRun(state, op) }
}

// ---------------------------------------------------------------- 一键安装部署(二期)

/** 取 forge 那一步的环境:白名单 + 非密钥网络配置(代理/CA/镜像,见 SANDBOX_NET_ENV)+ 父环境里有的 NEKO_CORPUS_DIR
 *  (workbench/pull_pinned.cjs:27、fetch_corpus.cjs:33 都读它,自定义语料根/测试里 check 与 pull 必须看同一个目录)
 *  + 可选的 WB_GIT_STRICT_TLS / WB_GIT_SSL_BACKEND(非密钥,fetch_corpus.cjs:239-244 读)。
 *  GITHUB_TOKEN / GH_TOKEN(fetch_corpus.cjs:66 会读)与各种密钥一律不传。 */
function setupPullEnv(env) {
  const e = { ...sandboxChildEnv(env), ...sandboxNetEnv(env) }
  const src = env && typeof env === "object" ? env : {}
  const pick = (name) => {
    for (const [k, v] of Object.entries(src)) {
      if (k.toUpperCase() === name && v !== undefined) return String(v)
    }
    return ""
  }
  const corpus = pick("NEKO_CORPUS_DIR")
  if (corpus) e.NEKO_CORPUS_DIR = corpus
  const strict = pick("WB_GIT_STRICT_TLS")
  if (strict) e.WB_GIT_STRICT_TLS = strict
  const backend = pick("WB_GIT_SSL_BACKEND")
  if (backend) e.WB_GIT_SSL_BACKEND = backend
  return e
}

/** forge 子命令(doctor / prepare / sync / install)的环境:白名单 + 非密钥网络配置(代理/CA/镜像,见 SANDBOX_NET_ENV)
 *  + 关掉进度条与交互提示(非密钥)。pip / uv 的进度条用 \r 不换行,不关掉时单行会无限增长;GIT_TERMINAL_PROMPT=0
 *  不让 git 弹凭据窗口。 */
function setupForgeEnv(env) {
  const e = { ...sandboxChildEnv(env), ...sandboxNetEnv(env) }
  e.PIP_PROGRESS_BAR = "off"
  e.PIP_DISABLE_PIP_VERSION_CHECK = "1"
  e.UV_NO_PROGRESS = "1"
  e.GIT_TERMINAL_PROMPT = "0"
  return e
}

function readUpdateSnapshot(update) {
  let v = update
  if (typeof v === "function") {
    try { v = v() } catch { v = null }
  }
  return v && typeof v === "object" ? v : null
}

function setupReject(reject, planned) {
  const extra = {}
  if (planned && planned.code) extra.code = planned.code
  if (planned && planned.forge) extra.forge = planned.forge
  return reject(planned.status, planned.error, Object.keys(extra).length ? extra : undefined)
}

/** 错误只留错误的 code 或类名(截断、只认字母数字),不把异常对象/消息原文写进记录或日志。 */
function safeReasonName(e) {
  const code = e && typeof e.code === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(e.code) ? e.code : ""
  const name = e && typeof e.name === "string" && /^[A-Za-z0-9_]{1,40}$/.test(e.name) ? e.name : "Error"
  return code || name
}

function setupTools(ctx, workshopRoot, env) {
  const o = ctx ? ctx.tools : undefined
  if (o && typeof o === "object") {
    if (typeof o.gitOk === "boolean" || typeof o.tarOk === "boolean") return { gitOk: o.gitOk === true, tarOk: o.tarOk === true }
    if ("git" in o || "tar" in o) return { gitOk: !!o.git, tarOk: !!o.tar }
  }
  const t = sandboxPullTools(workshopRoot, env)
  return { gitOk: !!t.git, tarOk: !!t.tar }
}

function setupProbe(ctx, python, root, env) {
  const ov = ctx ? ctx.probe : undefined
  if (ov !== undefined && ov !== null) {
    let raw = ov
    if (typeof ov === "function") {
      try { raw = ov(python, root, env) } catch {
        return { pythonRuns: false, pythonHasVenv: false, uvOnPath: false, venvExists: false }
      }
    }
    if (raw && typeof raw === "object") {
      return {
        pythonRuns: raw.pythonRuns === undefined ? true : raw.pythonRuns === true,
        pythonHasVenv: raw.pythonHasVenv === true,
        uvOnPath: raw.uvOnPath === true,
        venvExists: raw.venvExists === true,
      }
    }
  }
  return probeSandboxEnvSync(python, root, env)
}

/** 克隆模式:仓库等于沙箱根、或者包含沙箱根(仓库是沙箱的祖先)才拒;默认的 <root>/repo 在沙箱根里面,是正常布局。 */
function rootInsideOrSame(repoDir, root) {
  const cr = canonicalPath(repoDir)
  const cs = canonicalPath(root)
  if (!cr || !cs) return false
  if (cr === cs) return true
  const rel = relative(cr, cs)
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** 只读文件系统得到的事实(不 spawn):配置、模式冲突、repo 完整性/重叠、sandbox.json。 */
function setupFacts(req, paths, located, sbcfg, env) {
  const root = paths.root
  const configExists = !!sbcfg.exists
  const configBroken = sbcfg.broken || ""
  const configMode = configExists && !configBroken && typeof sbcfg.mode === "string" ? sbcfg.mode : ""
  const reqMode = req && typeof req.mode === "string" ? req.mode : ""
  const reqRepo = req && typeof req.repo === "string" ? req.repo.trim() : ""
  const mode = configExists && !configBroken ? configMode : (reqMode || "cloned")
  const configRepoEmpty = configExists && !configBroken && configMode === "external" && !(typeof sbcfg.repo === "string" && sbcfg.repo)
  let effectiveRepoDir = ""
  if (configExists && !configBroken) {
    if (configMode === "external") effectiveRepoDir = configRepoEmpty ? "" : String(sbcfg.repoDir || "")
    else effectiveRepoDir = String(sbcfg.repoDir || join(root, "repo"))
  } else if (mode === "external") {
    effectiveRepoDir = reqRepo ? resolve(reqRepo) : ""
  } else {
    effectiveRepoDir = join(root, "repo")
  }
  const repoExists = !!effectiveRepoDir && existsSync(effectiveRepoDir)
  const repoIsDir = !!effectiveRepoDir && isDir(effectiveRepoDir)
  const repoHasEntry = repoIsDir && isFile(join(effectiveRepoDir, "plugin", "user_plugin_server.py"))
  const repoHasRequirements = repoIsDir && isFile(join(effectiveRepoDir, "requirements.txt"))
  const repoReady = repoExists && repoIsDir && repoHasEntry && repoHasRequirements
  const repoHasGit = repoIsDir && existsSync(join(effectiveRepoDir, ".git"))
  let repoOverlap = false
  if (effectiveRepoDir) {
    if (mode === "external") repoOverlap = pathsOverlap(effectiveRepoDir, root)
    else repoOverlap = rootInsideOrSame(effectiveRepoDir, root)
  }
  const conflict = { modeMismatch: false, repoMismatch: false }
  if (configExists && !configBroken) {
    if (reqMode && configMode && reqMode !== configMode) conflict.modeMismatch = true
    if (configMode === "external" && reqRepo) {
      const a = canonicalPath(resolve(reqRepo))
      const b = canonicalPath(sbcfg.repoDir || "")
      conflict.repoMismatch = !a || !b || a !== b
    }
  }
  return {
    paths: {
      workshopRoot: paths.workshopRoot, root, python: paths.python, script: located.script, execPath: process.execPath,
      pullForgeScript: join(paths.workshopRoot, FORGE_CHECK_SCRIPT), sandboxJson: join(root, "sandbox.json"),
    },
    mode, configExists, configMode, configBroken, configRepoEmpty,
    configRepo: configExists && !configBroken ? String(sbcfg.repo || "") : "",
    effectiveRepoDir, repoExists, repoIsDir, repoHasEntry, repoHasRequirements, repoHasGit, repoReady, repoOverlap,
    serviceStateExists: existsSync(join(root, "sandbox.json")),
    conflict, tools: { gitOk: true, tarOk: true }, forge: null, probe: null,
    // 父环境里有不在 SANDBOX_NET_ENV 里的代理/证书/镜像类变量:planSandboxSetup 会在 warnings 里说明它们没传给子进程
    netEnvIgnored: sandboxNetEnvIgnored(env).length > 0,
  }
}

/**
 * 一键安装部署(取 forge → 环境检查 doctor → 取源码 prepare → 同步源码 sync → 装依赖 install)。
 * 只有用户在面板上点按钮并确认后,工坊的路由才调它;同步返回 { ok: true, op } 或 { ok: false, status, error, code?, forge? }。
 * 严格按这个顺序预检,任何一步不过都在建 state.setup 与 spawn 阶段进程之前返回:
 *   1. 入参(纯):validateSetupInput(只认 mode / repo;未知键忽略)
 *   2. 忙与更新互斥(纯):trial_running / service_busy / setup_busy / update_running(ctx.update 传 updater.snapshot())
 *   3. 只读文件系统(无 spawn):配置读不动 400、sandbox.json 存在 409、模式冲突/未知 400、repo 不存在/不完整/重叠 400
 *   4. 工具(只 findOnPath):pull-forge 要 git+tar;克隆 prepare/sync 要 git;外部新 prepare 且 repo 有 .git 要 git → 缺 400
 *      第 1-4 步的错误不触发任何探测子进程(forge --check / Python 探测都不跑)。
 *   5. forge 核对(checkSandboxForge,可能 spawnSync --check 最长 60 秒;脚本缺失时不 spawn):
 *      ok → 跳过 pull-forge;missing 且 srcDir 已存在 → 503 说明先清理;missing 且 pull_forge.cjs 缺失 → 503;
 *      其它(对不上/多文件/冲突/版本不对/error)→ 503 { error: forge.error, forge };绝不自动删改 forge 目录。
 *   6. Python 能力探测(probeSandboxEnvSync,spawnSync 上限 10 秒):解释器起不来 400;pythonRuns 且 (venvExists||pythonHasVenv||uvOnPath) 才放行。
 *   7. 再用完整 facts 调 planSandboxSetup,建 state.setup、起第一步(startNextStage 外层 try/catch,异常也收尾、不留在 alive)。
 * 记录放 state.setup(下一次安装部署整体替换),不进运行历史、不落盘、不写 studio.log;事件行与 stderr 只在内存里,
 * 只经要 token 的 GET /api/sandbox/run 下发。日志钩子只收 id、模式、阶段名、pid、退出码、耗时、spawnError code。
 * ctx 的可选测试钩子(正式路由不传):tools、probe、timeouts、env、log、update、makeSplitter、recheckForge、recheckPrepare。
 */
export function startSandboxSetup(state, input, ctx) {
  if (!state || typeof state !== "object") throw new TypeError("startSandboxSetup:state 要由调用方持有并传入(createSandboxState())")
  if (!ctx || !ctx.workshopRoot) throw new TypeError("startSandboxSetup:ctx.workshopRoot(工坊根目录)必填")
  const config = ctx.config || {}
  const env = ctx.env || process.env
  const limits = { ...DEFAULT_LIMITS, ...(ctx.timeouts || {}) }
  const reject = (status, error, extra) => ({ ok: false, status, error, ...(extra || {}) })

  // 1. 入参(纯)
  const v = validateSetupInput(input)
  if (!v.ok) return reject(400, v.error, v.code ? { code: v.code } : undefined)
  const req = { mode: v.mode, repo: v.repo }

  // 2. 忙与更新互斥(纯,只读内存 / snapshot)
  if (state.cur && state.cur.alive) return reject(429, "已有一次试运行在进行,等它结束或者先停止它", { code: "trial_running" })
  if (state.svc && state.svc.alive) return reject(429, "沙箱服务正在启动或停止,等它完成再安装部署", { code: "service_busy" })
  if (state.setup && state.setup.alive) return reject(429, "已有一次安装部署在进行,等它结束或者先停止它", { code: "setup_busy" })
  const upd = readUpdateSnapshot(ctx.update)
  if (upd && (upd.running === true || UPDATE_ACTIVE_PHASES.includes(upd.phase))) {
    return reject(429, "工坊正在检查或安装更新,等它完成再安装部署", { code: "update_running" })
  }

  // 3. 只读文件系统(无 spawn)+ 4. 工具(只 findOnPath)
  const paths = resolveSandboxPaths(ctx.workshopRoot, config)
  const located = locateSandboxScript(ctx.workshopRoot, env)
  const sbcfg = readSandboxConfig(paths.root)
  const pullForgeScript = join(ctx.workshopRoot, FORGE_CHECK_SCRIPT)
  const facts = setupFacts(req, { ...paths, workshopRoot: ctx.workshopRoot }, located, sbcfg, env)
  facts.tools = setupTools(ctx, ctx.workshopRoot, env)
  const pre = planSandboxSetup(req, { ...facts, forge: null, probe: null })
  if (!pre.ok) return setupReject(reject, pre)

  // 5. forge 核对(可能 spawnSync --check;脚本缺失时不 spawn)
  let forge
  try {
    forge = checkSandboxForge(ctx.workshopRoot, env, limits)
  } catch (e) {
    const why = safeReasonName(e)
    forge = {
      ok: false, reason: "error", error: `😢 没法核对 forge:工坊不会运行它。${why}`, note: why,
      script: located.script, srcDir: located.srcDir, exists: false, eventVersion: "", versionState: "", check: "error",
      extraFiles: [], pin: null,
    }
  }
  facts.forge = { ...forge, srcExists: existsSync(forge.srcDir), pullScriptExists: isFile(pullForgeScript) }

  // 6. Python 能力探测(spawnSync,上限 10 秒)
  facts.probe = setupProbe(ctx, paths.python, paths.root, env)

  // 7. 完整 facts 再算一次计划(503/400 时把原始 forge 核对结果带回去)
  const planned = planSandboxSetup(req, facts)
  if (!planned.ok) {
    const extra = {}
    if (planned.code) extra.code = planned.code
    if (planned.forge) extra.forge = forge
    return reject(planned.status, planned.error, Object.keys(extra).length ? extra : undefined)
  }

  // 8. 建记录、起第一步
  const plan = planned.plan.map((s) => ({ ...s, label: SANDBOX_SETUP_LABELS[s.name] || s.label }))
  const specs = {}
  for (const s of plan) specs[s.name] = s.spec || null
  const op = {
    id: `sb_${randomBytes(9).toString("base64url")}`,
    kind: "setup",
    mode: planned.mode,
    repoDir: planned.repoDir,
    warnings: planned.warnings,
    plan,
    yesUsed: false,
    pid: null, startedAt: Date.now(), endedAt: null, alive: true,
    exitCode: null, spawnError: "", stopped: false, timedOut: false, stopFailed: "",
    stage: "", stageAborted: "", stages: [],
    overflow: false, droppedLines: 0, lines: [], stderrTail: "",
    // 以下都是内部字段,publicSandboxRun() 不会带出去
    // _stderrRawChars 累计 stderr 原始字数(诊断的 stderrTruncated 按它算);_stderrRawTail 留原始尾巴,供 setup 整段脱敏后再截
    _stderrRawChars: 0, _stderrRawTail: "",
    _state: state, _queue: plan.map((s) => s.name), _cur: null, _chars: 0, _chunks: 0, _specs: specs,
    _python: paths.python, _script: located.script, _root: paths.root, _workshopRoot: ctx.workshopRoot,
    _env: setupForgeEnv(env), _envPull: setupPullEnv(env), _checkEnv: setupPullEnv(env), _limits: limits,
    _log: typeof ctx.log === "function" ? ctx.log : null,
    _makeSplitter: typeof ctx.makeSplitter === "function" ? ctx.makeSplitter : createSandboxLineSplitter,
    _recheckForge: typeof ctx.recheckForge === "function" ? ctx.recheckForge : null,
    _recheckPrepare: typeof ctx.recheckPrepare === "function" ? ctx.recheckPrepare : null,
    // 部署开始时预检的事实(只含布尔、枚举和解释器路径;结束时的脱敏诊断要带出去,publicSandboxRun 不会带出 _ 开头的键)
    _facts: {
      python: paths.python,
      pythonRuns: facts.probe && facts.probe.pythonRuns === true,
      pythonHasVenv: facts.probe && facts.probe.pythonHasVenv === true,
      uvOnPath: facts.probe && facts.probe.uvOnPath === true,
      venvExists: facts.probe && facts.probe.venvExists === true,
      gitOk: facts.tools && facts.tools.gitOk === true,
      tarOk: facts.tools && facts.tools.tarOk === true,
      forgeOk: facts.forge && facts.forge.ok === true,
      forgeReason: facts.forge && typeof facts.forge.reason === "string" ? facts.forge.reason : "",
    },
  }
  state.setup = op
  // 新部署一开始就清掉上一次已结束部署的诊断:在跑期间 GET /api/sandbox/setup/diagnostics 回 404
  state.setupDiag = null
  log(op, `安装部署开始 模式=${planned.mode}`)
  startNextStage(op)
  return { ok: true, op: publicSandboxRun(state, op) }
}

/** GET /api/sandbox/setup 的应答(不要 token,只读内存、不调探测、不写盘):
 *  { ok, busy, op, trialRunning, serviceBusy, setupRunning };busy 时 op 只给接上轮询要用的元信息 + 公开计划
 *  (不带 spec/argv/detail/lines/stderr/repoDir;warnings 是固定文案不含路径)。 */
export function sandboxSetupStatus(state) {
  const op = state && state.setup ? state.setup : null
  const busy = !!(op && op.alive)
  return {
    ok: true,
    busy,
    op: busy ? {
      id: op.id, kind: "setup", stage: op.stage, pid: typeof op.pid === "number" ? op.pid : null,
      startedAt: op.startedAt, alive: true, mode: op.mode,
      warnings: Array.isArray(op.warnings) ? op.warnings.slice() : [],
      plan: publicSetupPlan(op.plan),
    } : null,
    trialRunning: !!(state && state.cur && state.cur.alive),
    serviceBusy: !!(state && state.svc && state.svc.alive),
    setupRunning: busy,
  }
}

/** 不带 --yes 的那一次:插件源码摘要和进程同时在后台算,算完记到这次试运行上。
 *  退 20 的那一刻还没算完的,许可等它算完再登记(finishRun / settleGrant);算不出来(空串)的不登记 ——
 *  宁可让用户再跑一次,也不发一张没核过代码的许可。 */
function startDigest(run, ctx) {
  const digest = typeof ctx.digest === "function" ? ctx.digest : digestPluginDirAsync
  run._digest = Promise.resolve()
    .then(() => digest(run._src))
    .then((d) => { run.pluginDigest = typeof d === "string" ? d : "" }, () => { run.pluginDigest = "" })
    .then(() => { run._digest = null; settleGrant(run) })
}

function settleGrant(run) {
  // 摘要是这次试运行期间在后台算的,退 20 时没算完就先记一笔,到这里才登记。
  // 这中间又开始了一次新的试运行的话不登记:开始新的一次时手里的许可作废,不能等它回来再冒出来一张旧的
  if (!run._grantPending || run.alive || run._state.cur !== run) return
  run._grantPending = false
  registerGrant(run)
}

function registerGrant(run) {
  if (!run.pluginDigest) return
  run._state.grant = {
    forRunId: run.id, pluginRef: run.pluginRef, pluginDir: canonicalPath(run._src),
    entry: run.entry, argsHash: run.argsHash, pluginDigest: run.pluginDigest,
    expiresAt: Date.now() + run._limits.yesGrantMs,
  }
}

/** 每个阶段的命令行(数组形式,不经 shell)。
 *  --json 放在子命令后面;空参数不传 --args。
 *  不传 --port、--python、--start-timeout、--plugin-startup-timeout、--no-isolate-home、--keep、--keep-days:
 *  --python 是「宿主用哪个解释器」,传了会盖掉沙箱自己的 .venv;--keep-days 保持 forge 默认的 7 天。
 *  start(单独启动沙箱服务,启停用)同理只带 --root 和 --json;stop 不带 --force —— 那是 forge 说「确认进程号仍属于沙箱服务之后
 *  再用」的开关(sandbox.py:1066-1070),面板不替你按。 */
function stageArgv(run, name) {
  if (name === "stop") return [run._script, "stop", "--root", run._root, "--json"]
  if (name === "start") return [run._script, "start", "--root", run._root, "--json"]
  if (name === "plugin-add") return [run._script, "plugin-add", "--root", run._root, "--src", run._src, "--json"]
  const argv = [run._script, "run", run.pluginId, run.entry, "--root", run._root, "--json"]
  if (run._argsText) argv.push("--args", run._argsText)
  argv.push("--timeout", String(run.timeoutSec))
  if (run.yesUsed) argv.push("--yes")
  return argv
}

function setupStepOf(run, name) {
  if (!run || !Array.isArray(run.plan)) return null
  for (const s of run.plan) if (s && s.name === name) return s
  return null
}

/** 这一阶段的时限键:试运行/启停按阶段名,一键部署按五个固定的键。startNextStage 与 onStageTimeout 必须共用,
 *  免得 pull-forge 取 `${name}Ms` 拿到 undefined 立即超时。 */
const STAGE_LIMIT_KEYS = {
  stop: "stopMs", "plugin-add": "pluginAddMs", start: "startMs", run: "runMs",
  "pull-forge": "pullForgeMs", doctor: "doctorMs", prepare: "prepareMs", sync: "syncMs", install: "installMs",
}
function stageLimitMs(run, name) {
  const key = STAGE_LIMIT_KEYS[name]
  if (key) return run && run._limits ? run._limits[key] : undefined
  return run && run._limits && run.kind !== "setup" ? run._limits[`${name}Ms`] : undefined
}

function stageLabelOf(run, name) {
  if (run && run.kind === "setup") return SANDBOX_SETUP_LABELS[name] || name
  return SANDBOX_PREP_LABELS[name] || name
}

function stderrTailLimit(run) {
  return run && run.kind === "setup" ? SETUP_STDERR_TAIL_CHARS : STDERR_TAIL_CHARS
}

/** 把一次解码出来的 stderr 文本追加到记录上(数据块和收尾冲解码器都走这里)。
 *  试运行/启停:和以前一样只留最后 4000 字(裸截)。
 *  一键安装部署:原始字数一直累计到 _stderrRawChars;原文留在 _stderrRawTail(够长,跨数据块的凭据能拼起来),
 *  每次在完整缓冲上先 maskSandboxSetupText(密钥类 + 用户文件夹下的用户名)再截到最后 32768 字写进 run.stderrTail ——
 *  页面的 stderr 折叠块、轮询快照和诊断拿到的都不是明文,小 stderr 也一样;不等超过上限才脱敏。 */
function appendStderr(run, text) {
  if (run.kind !== "setup") {
    run.stderrTail = (run.stderrTail + text).slice(-stderrTailLimit(run))
    return
  }
  run._stderrRawChars = (Number.isInteger(run._stderrRawChars) ? run._stderrRawChars : 0) + text.length
  const raw = ((typeof run._stderrRawTail === "string" ? run._stderrRawTail : "") + text).slice(-SETUP_STDERR_RAW_KEEP_CHARS)
  run._stderrRawTail = raw
  run.stderrTail = maskSandboxSetupText(raw).slice(-SETUP_STDERR_TAIL_CHARS)
}

/** 一键部署一步的完整 spawn 参数。口径唯一:
 *   · exec === "python" → file 是解释器,argv = [脚本, ...spec.args](spec.args 不含脚本,从子命令开始);
 *   · exec === "self"   → file 是当前运行时(process.execPath),argv = spec.args(不含可执行文件)。
 *  cwd 用 spec.cwd(工坊根;doctor 时沙箱根可能还没建),env 按 envKind 取白名单那一份。 */
function setupSpawnOf(run, name, spec) {
  if (!spec || typeof spec !== "object") return null
  const env = spec.envKind === "pull-forge" ? run._envPull : run._env
  const cwd = typeof spec.cwd === "string" && spec.cwd ? spec.cwd : run._workshopRoot
  if (spec.exec === "self") {
    const args = Array.isArray(spec.args) ? spec.args.map(String) : []
    return { file: process.execPath, argv: args, cwd, env }
  }
  if (spec.exec === "python") {
    const args = Array.isArray(spec.args) ? spec.args.map(String) : []
    return { file: run._python, argv: [run._script, ...args], cwd, env }
  }
  return null
}

function startNextStage(run) {
  try {
    startNextStageInner(run)
  } catch (e) {
    // 任何异常(切行器构造失败、命令行组装出错、事件挂接抛错……)都不能让记录永久留在 alive=true:
    // 当前步标 fail、写 stageAborted、后续步 not_run、alive 置假
    abortRunOnException(run, e)
  }
}

function startNextStageInner(run) {
  let name = ""
  let step = null
  for (;;) {
    if (!run._queue.length) return finishRun(run)
    const next = run._queue.shift()
    if (run.kind === "setup") {
      // 跳过计划里已跳过的步骤(不 spawn、不记进 stages);只执行 pending 的
      const s = setupStepOf(run, next)
      if (!s || s.state !== "pending") continue
      name = next
      step = s
      break
    }
    // 没有状态文件 = 没有沙箱服务在跑的记录:这一步不用做,也不记进 stages(第一次试运行、或服务早就停了)。
    // 重启(启停)走的是同一句:服务没在跑时跳过停止、直接启动。「停止」那一个动作到不了这儿 —— 没有状态文件时
    // startSandboxServiceOp 在起进程之前就回了 400
    if (next === "stop" && !existsSync(join(run._root, "sandbox.json"))) continue
    name = next
    break
  }
  const startedAt = Date.now()
  const st = { name, startedAt, endedAt: null, exitCode: null }
  run.stages.push(st)
  run.stage = name
  if (run.kind === "setup") {
    run.pid = null
    if (step) {
      step.state = "running"
      step.startedAt = startedAt
      step.endedAt = null
      step.exitCode = null
    }
  }
  // 切行器先建好再起进程:它要是建不出来(共享模块没接上),宁可这一步抛错,也不要起一个没人读流的进程
  const mkSplitter = typeof run._makeSplitter === "function" ? run._makeSplitter : createSandboxLineSplitter
  const cur = {
    st, child: null, decoder: new TextDecoder("utf-8"), errDecoder: new TextDecoder("utf-8"),
    splitter: mkSplitter(), done: false, stopRequested: false, waiters: [], timer: null, waitTimer: null,
  }
  run._cur = cur
  log(run, `阶段 ${name} 开始`)
  let child
  try {
    if (run.kind === "setup") {
      const spec = (run._specs && run._specs[name]) || (step && step.spec) || null
      const sp = setupSpawnOf(run, name, spec)
      if (!sp) {
        const err = new Error("安装部署这一步没有命令行")
        err.code = "NOSPEC"
        throw err
      }
      child = spawn(sp.file, sp.argv, {
        cwd: sp.cwd, stdio: ["ignore", "pipe", "pipe"], env: sp.env, windowsHide: true,
        detached: process.platform !== "win32",
      })
    } else {
      child = spawn(run._python, stageArgv(run, name), {
        cwd: run._root, stdio: ["ignore", "pipe", "pipe"], env: run._env, windowsHide: true,
        // 非 Windows 上让阶段进程自己当一个进程组的组长:杀树时它和没换过组的子进程(宿主)按 -pid 整组一起收,
        // 换了组的后代另按 /proc 的父子关系收(见 killTree)。
        // Windows 的进程树靠 taskkill /T 按父子关系收,不分离(那里恒为 false,行为不变)
        detached: process.platform !== "win32",
      })
    }
  } catch (e) {
    // 命令行过长时 spawn() 当场抛出(ENAMETOOLONG),后面不会有 error 事件
    return closeStage(run, cur, null, (e && e.code) || "ERROR")
  }
  cur.child = child
  run.pid = typeof child.pid === "number" ? child.pid : null
  log(run, `阶段 ${name} 已起 pid=${run.pid}`)
  child.stdout.on("data", (chunk) => onStdout(run, cur, chunk))
  child.stderr.on("data", (chunk) => {
    appendStderr(run, cur.errDecoder.decode(chunk, { stream: true }))
  })
  child.on("error", (e) => onChildError(run, cur, e))
  // 以 close 收尾,不以 exit:close 要等进程结束且 stdio 都关了,exit 时流里可能还有没读完的行。
  // 非 Windows 上被信号结束的进程 code 是 null、信号名在第二个参数上:折算成 128+信号号(见 exitStatusOf)
  child.on("close", (code, signal) => onStageClose(run, cur, exitStatusOf(code, signal)))
  const ms = stageLimitMs(run, name)
  cur.timer = setTimeout(() => onStageTimeout(run, cur), typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : 60_000)
  cur.timer.unref?.()
}

function onStdout(run, cur, chunk) {
  run._chunks++
  // 流式解码:多字节字符切在两个数据块之间时,解码器会把前半个字符留到下一块再解
  const text = cur.decoder.decode(chunk, { stream: true })
  for (const line of cur.splitter.push(text)) pushLine(run, cur.st.name, line)
}

/** 每一行原样存:转给页面的路上后端不解析、不改写、不补字段,JSON.parse 是页面的事;一次试运行结束时,
 *  后端为了记运行历史会把这些行解析一遍,只提取白名单字段(见 finishRun)。
 *  超过上限就不再存,只记数。代价是排在后面的总结事件可能存不下来,结论会退化成「事件流没走完」,所以 overflow 要带给页面。 */
function pushLine(run, stage, text) {
  if (run.overflow) {
    run.droppedLines++
    return
  }
  if (run.lines.length >= SANDBOX_MAX_LINES || run._chars + text.length > MAX_CHARS) {
    run.overflow = true
    run.droppedLines++
    return
  }
  run.lines.push({ n: run.lines.length, stage, text })
  run._chars += text.length
}

function onChildError(run, cur, e) {
  if (cur.done) return
  const code = (e && e.code) || "ERROR"
  if (cur.child && typeof cur.child.pid === "number") {
    // 进程已经起来了才出的错(比如 POSIX 上信号发不出去):进程还在,不能当成「没起来」
    if (!run.stopFailed) run.stopFailed = `系统报错 ${code}`
    return
  }
  // 解释器不在(ENOENT)这类:没有进程,也没有事件流。bun 下这之后 exitCode 一直是 null,所以在这里就把阶段结掉
  closeStage(run, cur, null, code)
}

function onStageClose(run, cur, code) {
  if (cur.done) return
  appendStderr(run, cur.errDecoder.decode())
  // close 之后先把解码器里剩的字节冲出来,再取最后一行(没有结尾换行的那一行)
  for (const line of cur.splitter.push(cur.decoder.decode())) pushLine(run, cur.st.name, line)
  const last = cur.splitter.flush()
  if (last) pushLine(run, cur.st.name, last)
  closeStage(run, cur, code, "")
}

function normalizeReview(r, fallback) {
  if (r === undefined || r === null || r === true) return { ok: true, error: "" }
  if (r === false) return { ok: false, error: fallback }
  if (typeof r === "string") return { ok: false, error: r || fallback }
  if (typeof r === "object") {
    if (r.ok === true) return { ok: true, error: "" }
    return { ok: false, error: typeof r.error === "string" && r.error ? r.error : fallback }
  }
  return { ok: true, error: "" }
}

/** 取完 forge 退 0 后的复核:三道重新核对(checkSandboxForge 只读、离线;环境补回 NEKO_CORPUS_DIR 才看对语料根)。 */
function reviewRecheckForge(run) {
  if (typeof run._recheckForge === "function") return run._recheckForge(run._workshopRoot, run._checkEnv, run._limits)
  return checkSandboxForge(run._workshopRoot, run._checkEnv, run._limits)
}

/** 取完源码退 0 后的默认复核:配置必须写出来、模式与这次一致、repoDir 按真实路径(canonicalPath)与这次一致;外部/克隆都要求源码目录完整。 */
function defaultRecheckPrepare(run) {
  const cfg = readSandboxConfig(run._root)
  if (!cfg.exists) return { ok: false, error: "😢 取源码之后没找到沙箱配置(config.json 没写出来)。" }
  if (cfg.broken) return { ok: false, error: `读不到沙箱配置:${cfg.broken}` }
  if (cfg.mode !== run.mode) {
    return { ok: false, error: `沙箱配置里的模式和这次要的不一样(配置:${cfg.mode || "空"},这次:${run.mode})。` }
  }
  if (!cfg.repoDir || canonicalPath(cfg.repoDir) !== canonicalPath(run.repoDir)) {
    return { ok: false, error: "沙箱配置里登记的源码目录和这次准备的不一致。" }
  }
  const missing = []
  if (!isFile(join(cfg.repoDir, "plugin", "user_plugin_server.py"))) missing.push("plugin/user_plugin_server.py")
  if (!isFile(join(cfg.repoDir, "requirements.txt"))) missing.push("requirements.txt")
  if (missing.length) return { ok: false, error: `沙箱里的源码仓库不完整:缺 ${missing.join(" 和 ")}。` }
  return { ok: true }
}

/** 一个阶段结束(正常退出、被杀、没起来都走这里):记结果,决定链往哪走。 */
function closeStage(run, cur, code, spawnError) {
  cur.done = true
  clearTimeout(cur.timer)
  clearTimeout(cur.waitTimer)
  const st = cur.st
  const failed = spawnError !== ""
  st.endedAt = Date.now()
  st.exitCode = failed ? null : code
  run.exitCode = st.exitCode
  if (failed) run.spawnError = spawnError
  // 只有是「按停止」杀掉之后才结束的才算已停止;到点被停只记 timedOut。
  // stopped 只说「进程是被停止请求结束的」,不说有没有结果:总结事件可能在这之前就已经发出来了
  // (脚本发完事件、进程还没退干净的那一小段里按了停止)。有没有结果由事件判 —— 页面的结论先看总结事件,没有才看 stopped。
  if (cur.stopRequested && !failed) run.stopped = true
  // 「杀了但没等到结束」的提示只在它真的还没结束时才挂着;现在流关了,它就是结束了
  if (!failed && (cur.stopRequested || run.timedOut)) run.stopFailed = ""
  log(run, `阶段 ${st.name} 结束 exit=${st.exitCode} 耗时=${st.endedAt - st.startedAt}ms${failed ? ` 没起来(${spawnError})` : ""}`)
  for (const f of cur.waiters.splice(0)) { try { f() } catch { /* 等结束的回调出错不影响收尾 */ } }

  if (run.kind === "setup") {
    const step = setupStepOf(run, st.name)
    if (step) {
      step.endedAt = st.endedAt
      step.exitCode = st.exitCode
    }
    if (failed || run.timedOut || cur.stopRequested || code !== 0) {
      if (step) step.state = cur.stopRequested && !run.timedOut ? "cancelled" : "fail"
      return finishRun(run)
    }
    // 退 0 之后的复核:取 forge 后三道重新核对,取源码后配置的 mode / repoDir(按真实路径)与这次一致且源码完整。
    // 复核抛错也只让这一步失败:不让异常跑出去把工坊或 state.setup 留在 alive。
    let reviewError = ""
    try {
      if (st.name === "pull-forge") {
        const f = reviewRecheckForge(run)
        if (!f || f.ok !== true) reviewError = f && typeof f.error === "string" && f.error ? f.error : "😢 取完 forge 后复核没过。"
      } else if (st.name === "prepare") {
        const r = typeof run._recheckPrepare === "function" ? run._recheckPrepare(run) : defaultRecheckPrepare(run)
        const norm = normalizeReview(r, "😢 取完源码后复核没过。")
        if (!norm.ok) reviewError = norm.error
      }
    } catch (e) {
      reviewError = `复核时出错(${safeReasonName(e)})`
    }
    if (reviewError) {
      if (step) step.state = "fail"
      run.stageAborted = reviewError
      log(run, `阶段 ${st.name} 复核没过`)
      return finishRun(run)
    }
    if (step) step.state = "ok"
    return startNextStage(run)
  }

  if (st.name !== "run") {
    // 准备阶段没成功就不往下走,不起后面的阶段(方案 6.2)。
    // 退出码不是 0 时 stageAborted 留空:页面按「最后一个阶段退出码不是 0」自己能判,还会把那条事件的 detail 写出来。
    if (failed || run.timedOut || cur.stopRequested || code !== 0) return finishRun(run)
    // stop --json 在 taskkill 之后没确认进程退出时,只往 stderr 写一句,照样退 0、发 ok(sandbox.py:1075-1087)。
    // 确认退出才会删状态文件,所以要看 <ROOT>/sandbox.json 还在不在:还在就是没停掉,不能接着往下跑 ——
    // 硬跑会复用一个没停掉的旧宿主,而先停掉它正是为了不沿用旧代码。
    if (st.name === "stop" && existsSync(join(run._root, "sandbox.json"))) {
      run.stageAborted = "没确认停掉"
      return finishRun(run)
    }
  }
  // 启停的记录(启动、停止、重启)也走上面这一段:重启时停止没成功就到此为止、不起启动。单独启动不核对状态文件 ——
  // 命令结束就完了(等不到就绪时 forge 自己停掉进程、退 2,那条事件是 fail),服务现在在不在由面板的探测说
  return startNextStage(run)
}

/** 起进程/组装阶段时抛了异常:当前步标 fail(计划里没有就补一条阶段记录)、写 stageAborted、杀掉已起的进程、
 *  后续步由 finishRun 标 not_run、alive 置假。全程兜底,任何情况下不让记录留在 alive=true。 */
function abortRunOnException(run, e) {
  const reason = safeReasonName(e)
  try {
    const cur = run._cur
    const ts = Date.now()
    if (cur) {
      cur.done = true
      clearTimeout(cur.timer)
      clearTimeout(cur.waitTimer)
    }
    const st = cur && cur.st ? cur.st : (run.stages[run.stages.length - 1] || null)
    if (st && st.endedAt == null) {
      st.endedAt = ts
      st.exitCode = null
    }
    if (run.kind === "setup") {
      let step = st ? setupStepOf(run, st.name) : null
      if (!step) step = (run.plan || []).find((s) => s && (s.state === "pending" || s.state === "running")) || null
      if (step && (step.state === "pending" || step.state === "running")) {
        if (step.startedAt == null) step.startedAt = ts
        step.state = "fail"
        step.endedAt = ts
        step.exitCode = null
      }
    }
    if (cur && isLive(cur)) {
      try { killTree(cur.child) } catch { /* 杀不动由后面的兜底收尾 */ }
    }
    if (!run.stageAborted) run.stageAborted = `工坊起这一步时出错(${reason})`
    log(run, `阶段 ${run.stage || "?"} 出错:${reason}`)
    for (const f of cur ? cur.waiters.splice(0) : []) { try { f() } catch { /* 收尾 */ } }
    finishRun(run)
  } catch {
    run.alive = false
    run.endedAt = run.endedAt || Date.now()
    if (run.kind === "setup" && Array.isArray(run.plan)) {
      for (const s of run.plan) {
        if (!s) continue
        if (s.state === "running") s.state = "fail"
        else if (s.state === "pending") s.state = "not_run"
      }
    }
  }
}

function finishRun(run) {
  // 幂等:已经收尾过(endedAt 记下且 alive 已假)就直接返回,重复的 close/异常收尾不会把记录改坏
  if (run.endedAt && !run.alive) return
  const last = run.stages[run.stages.length - 1]
  // forge 用退出码 20 说「试运行保护要求先确认」:从退出码登记一张一次性许可,不解析事件流(方案 6.9)。
  // 启停的记录走不到这儿(它最后一个阶段不会是 run),kind 上再拦一道
  if (run.kind === "trial" && !run.yesUsed && !run.stopped && !run.timedOut && !run.spawnError && last && last.name === "run" && last.exitCode === 20) {
    // 摘要是和进程同时在后台算的:进程退得比摘要快时就先记一笔,摘要到了再登记(settleGrant)
    if (run._digest) run._grantPending = true
    else registerGrant(run)
  }
  if (run.kind === "setup" && Array.isArray(run.plan)) {
    // 没轮到的步骤标未执行;计划里已跳过的保持 skipped
    for (const s of run.plan) if (s && s.state === "pending") s.state = "not_run"
  }
  run.alive = false
  run.endedAt = Date.now()
  // 运行历史只记试运行:启停与一键安装部署不是试运行,不进历史
  if (run.kind === "trial") recordHistory(run)
  // 一键部署结束(成功、失败、超时、取消、起不来都算):记下这一次的脱敏诊断,只留最近一次已结束的
  if (run.kind === "setup") recordSetupDiagnostics(run)
}

/** 一键安装部署结束,记下这一次的脱敏诊断(二期:GET /api/sandbox/setup/diagnostics 与部署版「让 AI 帮我修」用)。
 *  必须在 alive 置假、endedAt 记下之后调(结论要按「进程已结束」算);finishRun 幂等,不会重复写。
 *  做法和 recordHistory 一样:建一个新的事件状态,把这次存下的行逐行并进去,再下结论、交给共享模块的
 *  buildSandboxSetupDiagnostics 按白名单脱敏截断(密钥类内容换成 <已隐去>,用户文件夹下的用户名换成 <用户>,
 *  每步说明最多 500 字、stderr 只留最后 8192 字;沙箱根、源码目录保留真实路径)。
 *  stderr 尾巴在追加时已经按「先脱敏再截到 32768 字」存过;这里再传 stderrRawLength = _stderrRawChars(原始字数),
 *  诊断的 stderrTruncated 仍按原始长度与 8192 比较。
 *  只挂在 state.setupDiag 上,下一次安装部署一开始就清空(startSandboxSetup),工坊重启即无;不落盘、不进日志、不进运行历史。
 *  互斥保证旧 run 的收尾不会晚于新部署开始(startSandboxSetup 先看 state.setup.alive),所以不会写坏新诊断。
 *  整段包在 try / catch 里:finishRun() 跑在子进程 close 的事件处理器里,这里抛错会把整个工坊进程带下去。
 *  出错只写错误的类型名(和 recordHistory 同一个规矩),不把事件行、stderr、说明原文传给日志。 */
function recordSetupDiagnostics(run) {
  const state = run._state
  try {
    const st = createSandboxEventState()
    for (const line of run.lines) applySandboxLine(st, line.text, line.stage, line.n)
    const proc = publicSandboxRun(state, run)
    const verdict = judgeSandboxSetup(st, proc)
    state.setupDiag = buildSandboxSetupDiagnostics({
      id: run.id, mode: run.mode, root: run._root, repoDir: run.repoDir,
      startedAt: run.startedAt, endedAt: run.endedAt, exitCode: run.exitCode,
      stopped: run.stopped, timedOut: run.timedOut, spawnError: run.spawnError,
      stage: run.stage, stageAborted: run.stageAborted, verdict,
      detailCuts: setupPlanDetailCuts(run),
      stages: run.stages.map((s) => ({ name: s.name, startedAt: s.startedAt, endedAt: s.endedAt, exitCode: s.exitCode })),
      stderrTail: run.stderrTail, stderrRawLength: run._stderrRawChars, overflow: run.overflow, droppedLines: run.droppedLines,
      totalLines: run.lines.length, env: run._facts || {},
    })
    log(run, `已记下部署诊断 ${run.id}`)
  } catch (e) {
    const kind = e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error"
    log(run, `记录部署诊断失败:${kind}`)
  }
}

/** GET /api/sandbox/setup/diagnostics 的应答(只读内存 state.setupDiag,不读盘、不写盘、不打日志):
 *  { ok: true, diag } 或 { ok: false, status: 404, error }。
 *  setupDiag 只在 finishRun 写、只在 startSandboxSetup 建新记录时清;所以 200 只在「最近一次部署已结束、
 *  工坊没重启、也没开始新的一次部署」时出现。新部署在跑期间没有诊断,回 404。 */
export function sandboxSetupDiagnostics(state) {
  const d = state && typeof state === "object" ? state.setupDiag : null
  if (d && typeof d === "object") return { ok: true, diag: d }
  return { ok: false, status: 404, error: "没有可以取的部署诊断(只留最近一次已结束的部署;工坊重启过,或者又开始了新的一次部署就没了)" }
}

/** 一次试运行结束,记一条运行历史(二期,方案 9.1)。必须在 alive 置假、endedAt 记下之后调:结论要按「进程已结束」算。
 *  做法:建一个新的事件状态,把这次存下的行逐行并进去,再下结论、提取摘要 —— 页面在同一份数据上下的是同一个结论。
 *  历史不依赖页面开着:关掉页面、刷新页面、接着跑下一次,记录都在。
 *  结论对象和那个临时的事件状态(里面带着事件原文)用完即丢,不挂在任何长期存在的变量上;推进历史的只有那条摘要。
 *  摘要里取自事件的只有白名单字段;其中原因标签(data.reason)单独过一遍换参数值(maskSandboxReasonLabel,共享模块的;复现包和
 *  「让 AI 帮我修」的任务文本里是同一件事):forge 把宿主回的 error.code 转成大写后当标签用,插件自己定得了一部分,里面可能带着
 *  参数的内容,而运行历史只留键名、不留值。后端这时手里有参数原文(记在这次运行上的那个内部字段),换完参数原文不进摘要;
 *  标签里留着长参数值的半截、换不掉的,整条原文不记,只记那一句占位。换下来的原文和参数原文都不写日志。
 *  「参数的键名」:这次没带参数时记 null,带了参数时记键名(空数组是带了参数、是空对象)—— 页面把这两种分两句说。
 *  记历史是给 state.history 赋一个新数组(pushSandboxHistory 的返回),不在原来的数组上头插。
 *  整段包在 try / catch 里:finishRun() 跑在子进程 close 的事件处理器里,这里抛错会把整个工坊进程带下去。
 *  提取失败就算了 —— 这一次不进历史,只写一句不带内容的日志;前面的许可登记、alive、endedAt 已经做完,不受影响。 */
function recordHistory(run) {
  const state = run._state
  try {
    const st = createSandboxEventState()
    for (const line of run.lines) applySandboxLine(st, line.text, line.stage, line.n)
    const proc = publicSandboxRun(state, run)
    const argsText = typeof run._argsText === "string" ? run._argsText : ""
    const summary = extractSandboxRunSummary(judgeSandboxRun(st, proc), proc, argsText ? sandboxArgKeys(argsText) : null)
    const label = maskSandboxReasonLabel(summary.reason, argsText)
    summary.reason = label.held ? SANDBOX_HISTORY_REASON_HELD : label.text
    state.history = pushSandboxHistory(state.history, summary, SANDBOX_HISTORY_MAX)
    log(run, `已记入运行历史 ${run.id}`)
  } catch (e) {
    // 只写错误的类型:错误信息里可能带着解析对象的片段,不写
    const kind = e && typeof e.name === "string" && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : "Error"
    log(run, `提取运行摘要失败:${kind}`)
  }
}

/** 运行历史里记的「参数的键名」:参数原文最外层的键,按书写顺序。只留键名,值永远不留(值里可能有隐私)。
 *  原文不是 JSON 对象就当没有,给空数组(按理到不了这儿:开始试运行时 normalizeSandboxArgs 已经校验过)。
 *  先后按原文里出现的先后,不直接用 Object.keys:JSON 解析会把纯数字的键(像 "2")提到最前、按数值排,别的键才按书写顺序 ——
 *  遇到这种参数,历史里键名的先后就和用户写的不一样了。
 *  做法:JSON.parse 认一遍,键名只认它给出的;再扫一遍原文记下最外层键名出现的先后(topLevelKeyOrder)。两边的个数对不上
 *  (扫到一半认不出)就退回 Object.keys 的顺序 —— 名字还是那些,只是先后不保证。 */
export function sandboxArgKeys(argsText) {
  let parsed
  try { parsed = JSON.parse(typeof argsText === "string" ? argsText : "") } catch { return [] }
  if (!isPlainObject(parsed)) return []
  const keys = Object.keys(parsed)
  const order = topLevelKeyOrder(argsText)
  if (!order) return keys
  const have = new Set(keys)
  const out = []
  for (const k of order) if (have.has(k) && !out.includes(k)) out.push(k)
  return out.length === keys.length ? out : keys
}

/** 扫一份已经解析成功的 JSON 对象原文,按出现的先后记最外层的键名:text 是那份原文(一个 JSON 对象)。
 *  只认紧跟冒号的字符串,而且只认最外层一层的:里层对象、数组里的键不算,值里的字符串不算(值的后面只能是逗号或右括号)。
 *  字符串按 JSON 的规矩找到结尾(反斜杠跳两个字符),键名按 JSON.parse 解出来的记(原文里用转义写的,记成解出来的那个字)。
 *  认不出(字符串没找到结尾、键名解不出来)返回 null,调用方退回 Object.keys 的顺序。 */
function topLevelKeyOrder(text) {
  const keys = []
  try {
    let depth = 0
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (ch === '"') {
        let j = i + 1
        while (j < text.length) {
          if (text[j] === '"') break
          j += text[j] === "\\" ? 2 : 1
        }
        if (j >= text.length) return null
        if (depth === 1) {
          let k = j + 1
          while (k < text.length && /\s/.test(text[k])) k++
          if (text[k] === ":") keys.push(String(JSON.parse(text.slice(i, j + 1))))
        }
        i = j
      } else if (ch === "{" || ch === "[") depth++
      else if (ch === "}" || ch === "]") depth--
    }
  } catch {
    return null
  }
  return keys
}

/** 到点了:走杀树流程,记 timedOut(不记 stopped),链到此为止。 */
function onStageTimeout(run, cur) {
  if (cur.done) return
  run.timedOut = true
  const name = cur.st.name
  if (run.kind === "setup" || name !== "run") {
    const ms = stageLimitMs(run, name)
    const sec = Math.round((typeof ms === "number" && Number.isFinite(ms) ? ms : 0) / 1000)
    run.stageAborted = `${stageLabelOf(run, name)}等太久,工坊把它停了(超过 ${sec} 秒)`
  }
  log(run, `阶段 ${name} 超时,按 PID 杀树 pid=${cur.child ? cur.child.pid : null}`)
  killTree(cur.child)
  armWait(run, cur, (pid) => `等太久,已经按 PID ${pid} 停了,但没等到它结束;可以${manualKill(pid)}。`)
}

/** 杀完之后等 close,最多 stopWaitMs;还没结束就记 stopFailed,试运行仍算在进行中(页面上保留停止按钮)。 */
function armWait(run, cur, why) {
  clearTimeout(cur.waitTimer)
  cur.waitTimer = setTimeout(() => {
    if (cur.done) return
    const pid = cur.child ? cur.child.pid : null
    run.stopFailed = why(pid)
    log(run, `阶段 ${cur.st.name} 杀了之后没等到结束 pid=${pid}`)
  }, run._limits.stopWaitMs)
  cur.waitTimer.unref?.()
}

// ---------------------------------------------------------------- 非 Windows:按进程树收

// 阶段进程是 detached 起的:自己一个会话、一个进程组。给整组发信号收得到它,也收得到没换过组的后代(forge 在 POSIX 上
// 起宿主不加任何旗标,宿主就在这一组里);自己 setsid / setpgid 出去的后代(守护进程、nohup 起的服务)不在这一组里,
// 按组发信号到不了。所以动手之前先沿 /proc/<pid>/stat 的 PPid 把后代收集齐,再一起发 —— 和 Windows 上 taskkill /T
// 一样是「按父子关系收整棵树」,也只收得到祖先链还在的:父进程已经退了的孤儿(sandbox-runner.test.ts 的
// case.sticky 攥着管道的那一个)两边都找不到。
// 数字 pid 只发给此刻从 /proc 里查到、祖先链一路核到阶段进程的;3 秒后的补刀只认名单上启动时刻没变的(pid 被别的进程
// 复用之后启动时刻会变),并从它们往下重新收一遍。

/** /proc/<pid>/stat 里用得上的三项:ppid(父进程号)、pgrp(进程组号)、start(启动时刻,开机以来的 tick 数;
 *  同一个 pid 被别的进程复用之后它会变)。comm 字段里可能有空格和括号,所以从最后一个 ')' 之后开始切。
 *  进程已经没了、或者读不到,给 null。 */
function procInfo(pid) {
  let text
  try { text = readFileSync(`/proc/${pid}/stat`, "utf8") } catch { return null }
  const end = text.lastIndexOf(")")
  if (end < 0) return null
  // ')' 之后依次是第 3 项 state、第 4 项 ppid、第 5 项 pgrp …… 第 22 项 starttime
  const f = text.slice(end + 2).split(" ")
  const ppid = Number(f[1])
  const pgrp = Number(f[2])
  const start = Number(f[19])
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp) || !Number.isInteger(start)) return null
  return { ppid, pgrp, start }
}

/** 从 anchors 出发沿 PPid 一层层往下收(anchors 自己也在里面;已经不在 /proc 里的不含):pid → { ppid, pgrp, start }。
 *  /proc 读不到(不是 Linux、被挂成 hidepid 之类)给 null,调用方退回「只给进程组发信号」。同步读,退出门禁里也能用;
 *  一台机器几百个进程,读一遍 /proc 是几毫秒的事。 */
function procTree(anchors) {
  let names
  try { names = readdirSync("/proc") } catch { return null }
  const table = new Map()
  for (const name of names) {
    const pid = Number(name)
    if (!Number.isInteger(pid) || pid <= 0) continue // self、thread-self、sys、acpi 这些不是进程
    const info = procInfo(pid)
    if (info) table.set(pid, info)
  }
  const kids = new Map()
  for (const [pid, info] of table) {
    if (!kids.has(info.ppid)) kids.set(info.ppid, [])
    kids.get(info.ppid).push(pid)
  }
  const tree = new Map()
  const stack = [...anchors]
  while (stack.length) {
    const pid = stack.pop()
    if (tree.has(pid)) continue
    const info = table.get(pid)
    if (!info) continue
    tree.set(pid, info)
    for (const kid of kids.get(pid) || []) stack.push(kid)
  }
  return tree
}

/** 这个 pid 现在还是不是名单上的那个进程(启动时刻相同就是;退出后被别的进程复用了就不是)。 */
function sameProc(pid, start) {
  const info = procInfo(pid)
  return !!info && info.start === start
}

/** 给名单里的进程发信号,能整组发的整组发(名单之后才 fork 出来的同组成员也到得到),一个组只发一次:
 *  进程自己装的 SIGTERM 处理函数不会被同一轮叫两遍。
 *   · 阶段进程那一组(pgrp 等于它的 pid):整组发。这个组是它 setsid 出来的,组里只会有它的后代
 *   · 自己换过组的后代:组长也在名单里的(setsid / setpgid 出去的那个自己当组长),同样整组发;
 *     并进了别的组的只发它自己,不碰同组里不相干的进程 */
function signalTree(rootPid, tree, sig) {
  const groups = new Set()
  const singles = []
  for (const [pid, info] of tree) {
    if (info.pgrp === rootPid || tree.has(info.pgrp)) groups.add(info.pgrp)
    else singles.push(pid)
  }
  for (const g of groups) { try { process.kill(-g, sig) } catch { /* 组已经没了 */ } }
  for (const pid of singles) { try { process.kill(pid, sig) } catch { /* 已经没了,或者没权限 */ } }
}

/** 非 Windows 上 /proc 读不到时的退路:给阶段进程所在的进程组发信号。组发不出去(已经没了、这个进程不是组长)
 *  就退回只发给它自己。这时另起会话的孙进程收不到。 */
function signalGroup(child, sig) {
  try { process.kill(-child.pid, sig) } catch { try { child.kill(sig) } catch { /* 杀不动由调用方按「没等到结束」处理 */ } }
}

/**
 * 杀整棵进程树。Windows 上先 taskkill /T /F,再核对:父进程活着时它把子孙进程全部收掉,连 detached 起的宿主也收。
 * 先 child.kill() 再 taskkill 就收不到 —— 父进程一死 taskkill 报「process not found」、退 128,子进程成了孤儿。
 * 别处只剩 child 一个句柄,所以 Windows 上只对它动手,不拿别处的数字 pid 去杀。
 * 非 Windows:先沿 /proc 把后代收集齐(见「非 Windows:按进程树收」),再一起发 SIGTERM,3 秒后还在的补 SIGKILL。
 */
function killTree(child) {
  if (!child || typeof child.pid !== "number") return
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore", timeout: TASKKILL_TIMEOUT_MS, windowsHide: true,
      })
    } catch { /* 杀不动由调用方按「没等到结束」处理 */ }
    return
  }
  // 先收集,再一起发 SIGTERM。收集到的名单留给 3 秒后的补刀
  const first = procTree([child.pid])
  if (first && first.size) signalTree(child.pid, first, "SIGTERM")
  else signalGroup(child, "SIGTERM")
  const t = setTimeout(() => {
    if (!first || !first.size) {
      if (child.exitCode === null && child.signalCode === null) signalGroup(child, "SIGKILL")
      return
    }
    // 3 秒后还在的补 SIGKILL。阶段进程自己退了也补:它拉起的子进程未必跟着退(taskkill /T 是一次把整棵树收掉,
    // 这边要走到这一步才等价)。名单上的 pid 先核对启动时刻 —— 退出之后被别的进程复用了的不算,不打到别人;
    // 再从还活着的这些往下重新收一遍,这 3 秒里新拉起的也在内
    const alive = []
    for (const [pid, info] of first) {
      if (pid !== child.pid && sameProc(pid, info.start)) alive.push(pid)
    }
    const rootAlive = child.exitCode === null && child.signalCode === null
    const anchors = rootAlive ? [child.pid, ...alive] : alive
    if (!anchors.length) return
    const again = procTree(anchors)
    if (again && again.size) signalTree(child.pid, again, "SIGKILL")
    else for (const pid of anchors) { try { process.kill(pid, "SIGKILL") } catch { /* 已经没了 */ } }
  }, 3000)
  t.unref?.()
}

/** 「杀了但没等到结束」时给用户的手动收尾办法(接在「可以」后面):Windows 说任务管理器,别的平台说终端里的 kill。 */
const manualKill = (pid) => (process.platform === "win32" ? "在任务管理器里结束这个进程号" : `在终端里执行 kill -9 ${pid}`)

/** 这个阶段的进程还活着吗:句柄在、拿得到 pid、而且还没退出过。
 *  bun 下起不来之后 exitCode 一直是 null,所以先看自己记的 done;已退出就一律不动手(防 PID 复用)。 */
function isLive(cur) {
  const c = cur && cur.child
  return !!c && !cur.done && typeof c.pid === "number" && c.exitCode === null && c.signalCode === null
}

/** 按 id 找记录:先在最近一次试运行里找,找不到再在最近一次启停里找,最后在最近一次安装部署里找。轮询和按 PID 停止两条路共用。 */
function recordById(state, id) {
  const cur = state ? state.cur : null
  if (cur && cur.id === id) return cur
  const svc = state ? state.svc : null
  if (svc && svc.id === id) return svc
  const setup = state ? state.setup : null
  return setup && setup.id === id ? setup : null
}

/** 按 id 找不到记录时那句 404。实例里只做过安装部署、没跑过试运行或启停时,说安装部署的那句;
 *  只做过启停、没跑过试运行且没有试运行记录时说启停的那句;其余照旧说试运行的那句(调用方多半在停一次试运行)。 */
function recordGoneError(state) {
  const hasCur = !!(state && state.cur)
  const hasSvc = !!(state && state.svc)
  const hasSetup = !!(state && state.setup)
  if (!hasCur && !hasSvc && hasSetup) return "这次安装部署的记录已经没了"
  if (!hasCur && hasSvc) return "这次启停的记录已经没了"
  return "这次试运行的记录已经没了"
}

/**
 * 按 PID 停止本次试运行,或者这次启停。只认 id(runId),不接收客户端给的 pid。
 * 应答:{ ok: true, stopped: true, pid } / { ok: true, stopped: false, note: "已经结束了" } /
 *       { ok: true, stopped: false, pid, stopFailed }(杀了但没等到结束)/ { ok: false, status: 404, error }。
 * stopped 为真只表示进程是被这次停止结束的:之前有没有发出总结事件这里不看(按停止这条路不看事件流),页面按事件下结论,
 * 所以收尾的那句话不能替页面说「没有结果」。
 */
export function stopSandboxRun(state, runId) {
  return new Promise((resolve) => {
    const run = recordById(state, runId)
    if (!run) {
      resolve({ ok: false, status: 404, error: recordGoneError(state) })
      return
    }
    const cur = run._cur
    if (!run.alive || !isLive(cur)) {
      resolve({ ok: true, stopped: false, note: "已经结束了" })
      return
    }
    const pid = cur.child.pid
    cur.stopRequested = true
    run.stopFailed = ""
    log(run, `按 PID 停止:阶段 ${cur.st.name} pid=${pid}`)
    killTree(cur.child)
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cur.waiters = cur.waiters.filter((f) => f !== onEnd)
      run.stopFailed = `已经按 PID ${pid} 停了,但没等到它结束;可以再点一次停止,或${manualKill(pid)}。`
      log(run, `按 PID 停止:pid=${pid} 没等到结束`)
      resolve({ ok: true, stopped: false, pid, stopFailed: run.stopFailed })
    }, run._limits.stopWaitMs)
    const onEnd = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: true, stopped: run.stopped, pid, stopFailed: run.stopFailed })
    }
    cur.waiters.push(onEnd)
  })
}

/**
 * 工坊退出时的同步杀树:给 process.on("exit") 和窗口关闭的退出路径用,避免留下没人管的 sandbox.py run。
 * 只做同步的事(Windows 上 taskkill 是同步的);不等 close,那时事件循环已经不转了。
 * 非 Windows 不走 killTree 那条「SIGTERM → 3 秒后 SIGKILL」:退出门禁跑的时候定时器不会再触发,
 * 那个 3 秒的宽限等于永远等不到,所以直接给整棵树 SIGKILL —— 同样先沿 /proc 把后代收集齐(另起会话的孙进程
 * 按组发信号到不了,得点名),读 /proc 是同步的,退出门禁里做得完。
 * 返回这次请它收掉的 pid(没有在跑的阶段就是空数组),给调用方写日志用:最近一次试运行的和最近一次启停的都算,
 * 两份记录各收各的(正常情况下同一时刻只有一份在跑,两份都活着只出现在「杀了但没等到流关」这类没收干净的现场)。
 * 用任务管理器强杀工坊时没有任何回调会跑,这条路管不到,页面上的停止按钮才是主要手段。
 */
export function killSandboxTreeSync(state) {
  const pids = []
  for (const run of [state ? state.cur : null, state ? state.svc : null, state ? state.setup : null]) {
    if (!run || !run.alive) continue
    const cur = run._cur
    if (!isLive(cur)) continue
    const pid = cur.child.pid
    if (process.platform === "win32") killTree(cur.child)
    else {
      const tree = procTree([pid])
      if (tree && tree.size) signalTree(pid, tree, "SIGKILL")
      else signalGroup(cur.child, "SIGKILL")
    }
    pids.push(pid)
  }
  return pids
}

/**
 * 工坊进程收到 SIGINT / SIGTERM(非 Windows 还有 SIGHUP:终端关闭、ssh 断开)时的同步清理:
 * 和 process.on("exit") 那条路共用 killSandboxTreeSync —— 只按 runner 记下的句柄/PID 收掉自己拉起的沙箱子进程
 * (state.cur / state.svc / state.setup;Windows 是 taskkill /PID /T /F,其它平台按 /proc 进程树或进程组发信号),
 * 绝不按名字杀,也不碰不在这份状态里的进程。清理完按惯例退出:SIGINT → 130,SIGTERM → 143;
 * 非 Windows 上 SIGHUP 走同一条一次性清理,退出码 129(Windows 不注册 SIGHUP,也不认它)。
 * 只处理一次(一次性标记):handler 里 process.exit 还会再触发 process.on("exit"),调用方应把同一个一次性清理函数
 * 通过 options.kill 传进来(工坊用 cleanupSandboxTreeOnce),这样不会重复 taskkill、也不会重复记收掉的 pid。
 * options 只给调用方与测试注入:
 *   proc      挂监听的对象,默认 process
 *   platform  平台名,默认 process.platform(只决定是否注册 SIGHUP:win32 只挂 SIGINT / SIGTERM)
 *   kill      清理函数 (state) → 收掉的 pid 数组,默认 killSandboxTreeSync
 *   exit      退出函数 (code) → 无,默认 proc.exit
 *   onCleaned 清理完、退出前的回调 (sig, pids, code)(写日志用;抛错不影响退出)
 * 返回 { handle(sig), dispose() }:handle 给测试直接触发某个信号(和真实信号走同一个一次性判断),
 * 正式接线只用它的副作用(注册监听)。
 */
export function installSandboxSignalCleanup(state, options = {}) {
  const opts = options && typeof options === "object" ? options : {}
  const proc = opts.proc || process
  const platform = typeof opts.platform === "string" && opts.platform ? opts.platform : process.platform
  const kill = typeof opts.kill === "function" ? opts.kill : killSandboxTreeSync
  const exit = typeof opts.exit === "function" ? opts.exit : (code) => proc.exit(code)
  const onCleaned = typeof opts.onCleaned === "function" ? opts.onCleaned : null
  const codes = platform === "win32" ? { SIGINT: 130, SIGTERM: 143 } : { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }
  const listeners = {}
  let done = false
  const handle = (sig) => {
    if (done || !Object.prototype.hasOwnProperty.call(codes, sig)) return false
    done = true
    const pids = kill(state)
    const code = codes[sig]
    if (onCleaned) {
      try { onCleaned(sig, pids, code) } catch { /* 日志钩子出错不许影响退出 */ }
    }
    exit(code)
    return true
  }
  for (const sig of Object.keys(codes)) {
    listeners[sig] = () => { handle(sig) }
    proc.on(sig, listeners[sig])
  }
  return {
    handle,
    dispose() {
      for (const sig of Object.keys(listeners)) {
        try { proc.removeListener(sig, listeners[sig]) } catch { /* 已经摘掉了 */ }
      }
    },
  }
}

/** 一键部署这一步最后一条事件里的 detail(最多 500 字);没有事件(pull-forge 是纯文本)或事件不带 detail 就是 null。
 *  清洗走共享模块的 cleanSandboxSetupDetail(raw, false):先在脱敏前认上游是不是已经截过(钉版 forge 会先把事件 detail
 *  截到 500 字再补「…」;原始 501 字等形态),是的话把末尾残缺的凭据片段(网址、KEY=值、sk-/ghp_/Bearer、没合上的引号)
 *  整段换成 <已隐去>,再用 maskSandboxSecrets 脱敏(公开 run.plan[].detail 不换用户名,和以前一致,诊断和任务文本那一侧
 *  还会过 maskSandboxSetupText),最后用 clipText 截:留前 500 字再加「…」(长度 501)。
 *  不能先截再脱敏,否则卡在第 500 字处的网址「用户名:密码@」会被切掉 @,脱敏就认不出来了。
 *  返回的 detailCut 按抹尾、脱敏之前的原文算(超过 500 字或被上游截断过),抹完变短了也保持 true;
 *  recordSetupDiagnostics 把它按步骤名交给 buildSandboxSetupDiagnostics,诊断的 detailCut 与任务文本的注意句据此来。 */
function setupStepDetail(run, name) {
  const none = { detail: null, detailCut: false }
  if (!run || !Array.isArray(run.lines) || !name) return none
  for (let i = run.lines.length - 1; i >= 0; i--) {
    const line = run.lines[i]
    if (!line || typeof line.text !== "string") continue
    let ev
    try { ev = JSON.parse(line.text) } catch { continue }
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) continue
    if (ev.step !== name) continue
    if (typeof ev.detail === "string" && ev.detail) return cleanSandboxSetupDetail(ev.detail, false)
  }
  return none
}

/** 每步说明的 detailCut(按步骤名):recordSetupDiagnostics 传给 buildSandboxSetupDiagnostics。 */
function setupPlanDetailCuts(run) {
  const out = {}
  const steps = Array.isArray(run && run.plan) ? run.plan : []
  for (const s of steps) {
    const name = s && typeof s.name === "string" ? s.name : ""
    if (name) out[name] = setupStepDetail(run, name).detailCut
  }
  return out
}

/** 一键部署的公开计划(GET /api/sandbox/run 用):公开字段 + 每步最后一条事件的 detail。 */
function setupRunPlan(run) {
  const steps = Array.isArray(run && run.plan) ? run.plan : []
  const base = publicSetupPlan(steps)
  return base.map((s) => ({ ...s, detail: setupStepDetail(run, s.name).detail }))
}

/** 给页面的进程状态(轮询应答里的 run 对象;启停与一键部署的操作对象也是它)。内部字段一律不带出去。
 *  一键部署的记录(kind === "setup")在对象末尾追加 mode / repoDir / warnings / plan(带 detail);
 *  试运行与启停的键序不变。 */
export function publicSandboxRun(state, run) {
  if (!run) return null
  const g = state.grant
  const out = {
    id: run.id,
    // 这份记录是哪一种:trial 试运行,service 启停沙箱服务(后者多一个 action: start / stop / restart),setup 一键安装部署
    kind: run.kind,
    action: run.action,
    pid: run.pid,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    alive: run.alive,
    exitCode: run.exitCode,
    spawnError: run.spawnError,
    stopped: run.stopped,
    timedOut: run.timedOut,
    stopFailed: run.stopFailed,
    yesUsed: run.yesUsed,
    stage: run.stage,
    stageAborted: run.stageAborted,
    pluginRef: run.pluginRef,
    pluginId: run.pluginId,
    // 仅外部关联插件的试运行带出本次运行的真实源码目录(来自 _src),供「让 AI 帮我修」定位源码;不进运行历史与公开复现包
    pluginDir: typeof run.pluginRef === "string" && run.pluginRef.startsWith("ext:") ? run._src : undefined,
    entry: run.entry,
    timeoutSec: run.timeoutSec,
    // 「沙箱脚本没起来」的人话里要写解释器路径:它读自这里,不是事件
    python: run._python,
    stages: run.stages.map((s) => ({ name: s.name, startedAt: s.startedAt, endedAt: s.endedAt, exitCode: s.exitCode })),
    overflow: run.overflow,
    droppedLines: run.droppedLines,
    total: run.lines.length,
    // 手里有一张这次试运行的、还没过期的许可
    canConfirm: !!g && g.forRunId === run.id && g.expiresAt > Date.now(),
  }
  if (run.kind === "setup") {
    out.mode = run.mode
    out.repoDir = run.repoDir
    out.warnings = Array.isArray(run.warnings) ? run.warnings.slice() : []
    out.plan = setupRunPlan(run)
  }
  return out
}

/** 轮询用:试运行和启停的记录都认(先在最近一次试运行里找,再在最近一次启停里找)。id 不是当前留着的记录时回 404
 *  (试运行的记录只留最近一次,启停的也是:开始新的一次,旧的就没了)。since 是「第 since 行之后」。 */
export function sandboxRunSnapshot(state, runId, since = 0) {
  const run = recordById(state, runId)
  if (!run) return { ok: false, status: 404, error: recordGoneError(state) }
  const from = Number.isInteger(since) && since > 0 ? since : 0
  return { ok: true, run: publicSandboxRun(state, run), lines: run.lines.slice(from), stderrTail: run.stderrTail }
}

function log(run, msg) {
  if (typeof run._log !== "function") return
  try { run._log(`[sandbox] ${msg}`) } catch { /* 日志钩子出错不许影响试运行 */ }
}
