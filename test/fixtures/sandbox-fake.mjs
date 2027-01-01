// 假的 sandbox.py:给 test/sandbox-runner.test.ts 用,不需要 Python。
//
// 只模仿 forge 的命令行形状与事件行的形状(一行一个 JSON),不模仿它的业务 —— runner 转给页面的路上不解析事件,
// 这里要的是能稳定造出各种「进程与流」的形态:切在两块中间的多字节字符、exit 早于流关闭、
// 会自己再起子进程的进程树、到点不退的进程。真的 forge 见 plugin-forge 的
// skills/neko-plugin-sandbox/scripts/sandbox.py,各处对着的行号写在下面。
//
// 怎么被跑起来:用例把这个文件的原样拷进临时语料根,放在真脚本的位置
// (<语料根>/plugin-forge/src/skills/neko-plugin-sandbox/scripts/sandbox.py),「Python」传 process.execPath。
// 这样 runner 核对的就是它执行的同一个文件 —— forge 核对照样走真逻辑,不需要任何「跳过核对」的开关。
// 靠的是 bun 把不认识的扩展名也当 JS 跑;单测本来就是用 bun test 跑的。
//
//   <bun> sandbox.py stop        --root <ROOT> --json
//   <bun> sandbox.py start       --root <ROOT> --json
//   <bun> sandbox.py plugin-add  --root <ROOT> --src <目录> --json
//   <bun> sandbox.py run <插件> <入口> --root <ROOT> [--args <JSON>] [--timeout <秒>] [--yes] --json
//
// run 按入口 id 选剧本(case.*)。<ROOT> 下的标记文件选分支:
//   stop-noconfirm     stop 发 ok、退 0,但不删 sandbox.json(forge 没确认进程退出时就是这样,sandbox.py:1075-1087)
//   stop-fail          stop 发 fail、退 2
//   stop-hang          stop 发一条 ok 之后挂着不退
//   start-fail         start 发 fail、退 2,sandbox.json 照写、不删(forge 等不到 /health 时就是这样,sandbox.py:772-776)
//   start-hang         start 先挂着不退,到点才发 ok(给时限、互斥、按 PID 停止用)
//   fail-plugin-add    plugin-add 发 fail、退 2
// run 的剧本(case.*)里有 reasonecho、reasonpart 两个:总结事件带原因标签,里面拼着第一个参数值(见 CASES.reason)
// start(二期,服务状态的启停)真的往 <ROOT> 写两样:调用标记 fake-start-called(内容是自己的进程号;测试靠它核
// 「面板没自己调过 start」)和 sandbox.json(七个键同真脚本,sandbox.py:768-770;进程号写自己的,端口读 <ROOT>/fake-port
// 里的整数、没有就写 43117)。它不读 <ROOT>/config.json 是不是在:面板自己按它判、先于起进程。
// 每个会挂着的剧本最多活 25 秒:用例没收住时也不留长期占着资源的进程(方案 10.5)。
// 不调用 process.exit():它可能截断还没写完的 stdout,一律设 process.exitCode 等进程自己结束。

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const SELF = fileURLToPath(import.meta.url)
const LIFE_MS = 25_000
const FIRST_SIX = ["doctor", "prepare", "install", "guard", "dry_load", "start"]
const WIN = process.platform === "win32"
const DEFAULT_PORT = 43117 // sandbox.py:47
const STATE_FILE = "sandbox.json"
const CALLED_FILE = "fake-start-called" // start 被调过的标记(内容是进程号)
const PORT_FILE = "fake-port" // 里面是一个整数:假脚本往 sandbox.json 里写的端口
const SETUP_CMDS = ["doctor", "prepare", "sync", "install"]

function parse(argv) {
  const a = argv.slice(2)
  const o = { cmd: a[0], pos: [], yes: a.includes("--yes"), json: a.includes("--json") }
  for (let i = 1; i < a.length; i++) {
    const k = a[i]
    if (k === "--root") o.root = a[++i]
    else if (k === "--src") o.src = a[++i]
    else if (k === "--args") o.args = a[++i]
    else if (k === "--timeout") o.timeout = a[++i]
    // start 的开关:真脚本都收,假脚本只记下名字(事件里的 argv 原样带着,用例据此核「面板没传」),用不上取值
    else if (k === "--port") o.port = a[++i]
    else if (k === "--python") o.python = a[++i]
    else if (k === "--plugin-startup-timeout" || k === "--start-timeout") a[++i]
    // 一键安装部署的开关:照真脚本(以及真 forge)收下;--hard 只记下来,假脚本不执行 git
    else if (k === "--repo") o.repo = a[++i]
    else if (k === "--hard") o.hard = true
    else if (k === "--no-uv") o.noUv = true
    else if (k === "--insecure-pip") o.insecurePip = true
    else if (k === "--py-version") o.pyVersion = a[++i]
    else if (!k.startsWith("--")) o.pos.push(k)
  }
  return o
}

/** 事件行:形状照 _EventLog.emit(sandbox.py:1217-1240),前四个键在最前。 */
const emit = (step, status, extra = {}) =>
  process.stdout.write(JSON.stringify({ schema: "neko-sandbox/run-event@1", ts: new Date().toISOString(), step, status, ...extra }) + "\n")

/** 这个进程实际收到的命令行与环境,塞进事件里给用例断言。
 *  argv 不含解释器与脚本自己的路径(相当于 Python 的 sys.argv[1:]);script 是实际被执行的那个文件。 */
const seen = (o) => ({
  script: SELF,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  yes: o.yes,
  env: {
    PYTHONUTF8: process.env.PYTHONUTF8 ?? null,
    PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? null,
    PYTHONDONTWRITEBYTECODE: process.env.PYTHONDONTWRITEBYTECODE ?? null,
    PYTHONPATH: process.env.PYTHONPATH ?? null,
    // 隔离端口(阶段 1):由工坊现挑的两个空闲回环端口,父环境里的同名值不该原样到这里
    NEKO_ZMQ_AGENT_PUSH_PORT: process.env.NEKO_ZMQ_AGENT_PUSH_PORT ?? null,
    NEKO_MAIN_SERVER_PORT: process.env.NEKO_MAIN_SERVER_PORT ?? null,
    // 密钥类变量(阶段 5):父环境里的假 key / token 不该出现在试运行子进程的环境里;没传就是 null
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    ZCODE_OFFICIAL_ENDPOINT_TOKEN: process.env.ZCODE_OFFICIAL_ENDPOINT_TOKEN ?? null,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
    GH_TOKEN: process.env.GH_TOKEN ?? null,
    NEKO_API_TOKEN: process.env.NEKO_API_TOKEN ?? null,
  },
})

/** 一键安装部署四个子命令(doctor / prepare / sync / install)收到的命令行与环境(抽样)。
 *  单独一份:安装部署额外抽样网络配置等,试运行用例钉的是 seen().env 的键(含两个隔离端口与密钥类抽样键;见 sandbox-runner.test.ts)。 */
const seenSetup = (o) => ({
  script: SELF,
  cmd: o.cmd,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {
    PYTHONUTF8: process.env.PYTHONUTF8 ?? null,
    PYTHONIOENCODING: process.env.PYTHONIOENCODING ?? null,
    PYTHONDONTWRITEBYTECODE: process.env.PYTHONDONTWRITEBYTECODE ?? null,
    PYTHONPATH: process.env.PYTHONPATH ?? null,
    NEKO_CORPUS_DIR: process.env.NEKO_CORPUS_DIR ?? null,
    PIP_PROGRESS_BAR: process.env.PIP_PROGRESS_BAR ?? null,
    PIP_DISABLE_PIP_VERSION_CHECK: process.env.PIP_DISABLE_PIP_VERSION_CHECK ?? null,
    UV_NO_PROGRESS: process.env.UV_NO_PROGRESS ?? null,
    GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT ?? null,
    WB_GIT_STRICT_TLS: process.env.WB_GIT_STRICT_TLS ?? null,
    WB_GIT_SSL_BACKEND: process.env.WB_GIT_SSL_BACKEND ?? null,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
    GH_TOKEN: process.env.GH_TOKEN ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    HTTP_PROXY: process.env.HTTP_PROXY ?? null,
    HTTPS_PROXY: process.env.HTTPS_PROXY ?? null,
    ALL_PROXY: process.env.ALL_PROXY ?? null,
    NO_PROXY: process.env.NO_PROXY ?? null,
    PIP_CERT: process.env.PIP_CERT ?? null,
    PIP_INDEX_URL: process.env.PIP_INDEX_URL ?? null,
    PIP_TRUSTED_HOST: process.env.PIP_TRUSTED_HOST ?? null,
    GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO ?? null,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE ?? null,
    UV_NATIVE_TLS: process.env.UV_NATIVE_TLS ?? null,
  },
})

const marker = (root, name) => existsSync(join(root, name))
const okLine = (step) => emit(step, "ok")

/** guard 事件的 data：新 forge 的 ok / warn / confirm_required / skip 四个分支形状一致（run-events.md 第二节）。 */
const guardData = (risks, scanned = true) => ({
  risks,
  scanned,
  scan_status: scanned ? "completed" : null,
  scan_error: scanned ? null : "能力扫描没有返回报告",
  scan_warnings: [],
  blind_spot_files: [],
  not_analyzed: [],
  files_analyzed: scanned ? 3 : null,
  blind_spots: {
    available: scanned,
    limit: 20,
    blind_spot_files_count: 0,
    blind_spot_files_truncated: false,
    blind_spot_files_omitted: 0,
    not_analyzed_count: 0,
    not_analyzed_truncated: false,
    not_analyzed_omitted: 0,
    labels: [],
    notes: [],
  },
})

const CASES = {
  // 七步全过。总结事件带收到的命令行与环境
  ok: (o) => {
    for (const s of FIRST_SIX) okLine(s)
    emit("run", "ok", { exit_code: 0, data: seen(o) })
    return 0
  },

  // 试运行保护拦下:guard 与 run 都是 confirm_required、退 20,还没走到干装载、启动服务那几步(sandbox.py:2080-2113)。
  // 带了 --yes 就放行:扫到风险时 guard 发 skip(detail 写明已用 --yes 跳过确认),然后才 dry_load → start → run
  exit20: (o) => {
    for (const s of FIRST_SIX.slice(0, 3)) okLine(s) // doctor / prepare / install;guard 是第 4 步
    if (o.yes) {
      emit("guard", "skip", { detail: "入口涉及：写盘、联网（已用 --yes 跳过确认）", data: guardData(["写盘", "联网"]) })
      okLine("dry_load")
      okLine("start")
      emit("run", "ok", { exit_code: 0, data: { ...seen(o), ...guardData(["写盘", "联网"]) } })
      return 0
    }
    emit("guard", "confirm_required", { detail: "入口涉及：写盘、联网", data: guardData(["写盘", "联网"]) })
    // 总结事件里也带上命令行:用例要能断言「这一次没有 --yes」
    emit("run", "confirm_required", { exit_code: 20, data: { ...guardData(["写盘", "联网"]), ...seen(o) } })
    return 20
  },

  // 发两行就挂着,给停止、超时、互斥用
  hang: async (o) => {
    okLine("doctor")
    okLine("prepare")
    await sleep(LIFE_MS)
    emit("run", "ok", { exit_code: 0, data: seen(o) })
    return 0
  },

  // 照 forge 起宿主的方式(sandbox.py:711-714:detached、输出不走管道)再起一个 detached 孙进程,
  // 自己活着。父进程与孙进程的 pid 写进 <ROOT>/fake-tree.json
  tree: async (o) => {
    const g = spawn(process.execPath, [SELF, "grandchild"], { detached: true, stdio: "ignore" })
    g.unref()
    const pids = { parent: process.pid, grand: g.pid }
    writeFileSync(join(o.root, "fake-tree.json"), JSON.stringify(pids), "utf8")
    emit("start", "ok", { data: pids })
    await sleep(LIFE_MS)
    return 0
  },

  // 不理 SIGTERM 的阶段进程:只有 SIGKILL 收得掉它(Windows 上 taskkill /F 本来就是强杀)。挂 SIGTERM 处理器在先、
  // 发事件在后:看到第二条事件就可以确定它已经不理 SIGTERM 了
  stubborn: async (o) => {
    process.on("SIGTERM", () => {})
    okLine("doctor")
    okLine("prepare")
    await sleep(LIFE_MS)
    return 0
  },

  // 自己收到 SIGTERM 就退;起一个**不带 detached** 的子进程(同一个进程组),它不理 SIGTERM。父进程退了之后,
  // 留下的子进程只有「3 秒后补的 SIGKILL」收得掉。两个 pid 写进 <ROOT>/fake-tree.json(和 case.tree 同一个文件名);
  // 子进程挂好 SIGTERM 处理器之后写 <ROOT>/fake-ready,免得用例在它还没挂上的时候就按停止
  treeStubborn: async (o) => {
    const g = spawn(process.execPath, [SELF, "grandchild-stubborn", "--root", o.root], { stdio: "ignore" })
    const pids = { parent: process.pid, grand: g.pid }
    writeFileSync(join(o.root, "fake-tree.json"), JSON.stringify(pids), "utf8")
    emit("start", "ok", { data: pids })
    await sleep(LIFE_MS)
    return 0
  },

  // 杀了父进程,流也未必立刻关:子进程 relay 继承 stdout,再起一个 detached 的孙进程(也继承 stdout)后立刻退出;
  // 父进程被 taskkill /T 收掉时那个孙进程已经不在这棵树里(relay 没了),它会攥着管道的写端再活 4 秒。
  // 给「杀了但没等到结束 → stopFailed」的用例用。relay 与孙进程的 pid 写进 <ROOT>/fake-sticky.json
  sticky: async (o) => {
    spawn(process.execPath, [SELF, "relay", "--root", o.root], { stdio: ["ignore", "inherit", "inherit"] })
    okLine("doctor")
    await sleep(LIFE_MS)
    return 0
  },

  // exit 早于流关闭:本进程发两行就退出,但 stdout 的写端还攥在一个子进程手里(它继承了管道),
  // 它 900 毫秒后自己往这条管道里再写一行才退。只等 exit 的话这最后一行会丢。
  // 子进程必须 detached:实测(bun 1.4.2 / Windows)不 detached 的子进程攥不住父进程的管道,父进程一退管道就关了
  late: () => {
    okLine("doctor")
    okLine("prepare")
    const late = spawn(process.execPath, [SELF, "late-line"], { detached: true, stdio: ["ignore", "inherit", "inherit"] })
    late.unref()
    return 0
  },

  // 多字节字符(🐱 = F0 9F 90 B1)切在两次 write 之间;\r 与 \n 分在两块;最后一行没有结尾换行
  split: async () => {
    process.stdout.write(Buffer.from([0x7b, 0x22, 0x6b, 0x22, 0x3a, 0x20, 0x22, 0xf0, 0x9f])) // {"k": " 加 🐱 的前两个字节
    await sleep(150)
    process.stdout.write(Buffer.from([0x90, 0xb1, 0x22, 0x7d, 0x0d])) // 🐱 的后两个字节加 "},再单独一个 \r
    await sleep(150)
    process.stdout.write(Buffer.from("0a", "hex")) // \n
    await sleep(150)
    process.stdout.write('{"step":"second","status":"ok"}\n')
    await sleep(150)
    process.stdout.write('{"step":"last","status":"ok"}')
    return 0
  },

  // 先 7 行正常事件,再 2500 行噪声:越过 2000 行的上限(方案 10.1 的 S47)
  flood: (o) => {
    for (const s of FIRST_SIX) okLine(s)
    emit("run", "ok", { exit_code: 0, data: seen(o) })
    for (let i = 0; i < 2500; i++) emit("noise", "ok", { i })
    return 0
  },

  // 三条 90 万字的大行:越过 200 万字符的上限,排在后面的总结事件存不下来
  biglines: (o) => {
    okLine("doctor")
    const pad = "x".repeat(900_000)
    for (let i = 0; i < 3; i++) emit("big", "ok", { i, pad })
    emit("run", "ok", { exit_code: 0, data: seen(o) })
    return 0
  },

  // stderr 超过 4000 字,且是多字节字符:只该留最后 4000 个字
  stderr: (o) => {
    okLine("doctor")
    process.stderr.write("甲".repeat(10) + "\n")
    process.stderr.write("乙".repeat(5000) + "\n")
    emit("run", "ok", { exit_code: 0, data: seen(o) })
    return 0
  },

  // stdout 一个字节都没有,退 2,traceback 只在 stderr(forge 的用法错误就是这样,sandbox.py:123)
  noout: () => {
    process.stderr.write("[sandbox][ERROR] --args 不是合法 JSON:Expecting value\n")
    return 2
  },

  // 一行之后就以非零码退出
  exit3: () => {
    okLine("doctor")
    return 3
  },

  // 总结事件带原因标签(data.reason)。宿主回的 error.code 是插件自己定的,forge 的 classify_run_failure 转成大写后当标签用
  // (sandbox.py:1392、:1407):reasonecho 把收到的第一个参数值转成大写当标签;reasonpart 只取它中间的 14 个字(半截回显)。
  // 参数只进 data.reason,不进 detail。给运行历史的「记摘要之前给原因标签过一遍换参数值」用(总审查意见第 18 条)
  reason: (o, part) => {
    for (const s of FIRST_SIX) okLine(s)
    let first = ""
    try {
      first = String(Object.values(JSON.parse(o.args || "{}"))[0] ?? "")
    } catch {
      first = ""
    }
    emit("run", "fail", {
      attribution: "plugin", exit_code: 10, http_status: 200,
      data: { reason: part ? first.slice(4, 18) : first.toUpperCase(), ...seen(o) },
    })
    return 10
  },
  reasonecho: (o) => CASES.reason(o, false),
  reasonpart: (o) => CASES.reason(o, true),

  // 端口隔离:向自己的两个隔离端口(环境里的 NEKO_ZMQ_AGENT_PUSH_PORT / NEKO_MAIN_SERVER_PORT)各试连一次。
  // 没有接收者时应很快被拒(不挂住);连上或超时都如实写进总结事件的 data.probe,给假接收器用例断言「没连到别处」。
  portprobe: async (o) => {
    const probeOne = (value) => new Promise((resolve) => {
      const port = Number(value)
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        resolve({ port: null, connected: false, code: "BAD_PORT" })
        return
      }
      let settled = false
      const sock = connect({ host: "127.0.0.1", port })
      const finish = (connected, code) => {
        if (settled) return
        settled = true
        try { sock.destroy() } catch { /* 只是收尾 */ }
        resolve({ port, connected, code })
      }
      sock.setTimeout(1500, () => finish(false, "TIMEOUT"))
      sock.once("connect", () => finish(true, "CONNECTED"))
      sock.once("error", (e) => finish(false, String((e && e.code) || "ERROR")))
    })
    const push = await probeOne(process.env.NEKO_ZMQ_AGENT_PUSH_PORT)
    const main = await probeOne(process.env.NEKO_MAIN_SERVER_PORT)
    for (const s of FIRST_SIX) okLine(s)
    emit("run", "ok", { exit_code: 0, data: { ...seen(o), probe: { push, main } } })
    return 0
  },

  // 说明原文里带假密钥(不带 sk- 的大写 KEY=值 赋值、网址 userinfo、用户目录):试运行版的求助文本(任务文本、复现包、失败摘要)都要脱敏
  secret: (o) => {
    emit("run", "fail", {
      attribution: "plugin", exit_code: 10, http_status: 200,
      detail: 'run 状态 failed：OPENAI_API_KEY=plain-openai PASSWORD="p@ss word" TOKEN=plain-token https://bob:SI_SECRET_PW@mirror.invalid/simple C:\\Users\\alice\\x',
      data: seen(o),
    })
    return 10
  },
}

function cmdStop(o) {
  const root = resolve(o.root)
  if (marker(root, "stop-fail")) {
    emit("stop", "fail", { exit_code: 2, detail: "状态文件里的 pid 不是数字('abc')。先核对端口归属,再手工删 sandbox.json", data: seen(o) })
    return 2
  }
  if (marker(root, "stop-hang")) {
    emit("stop", "ok", { data: seen(o) })
    return sleep(LIFE_MS).then(() => 0)
  }
  if (marker(root, "stop-noconfirm")) {
    // 照 forge:taskkill 之后没确认进程退出,只往 stderr 写一句,照样退 0、发 ok,状态文件留着
    process.stderr.write("[sandbox] pid=4242 没确认退出。状态文件留着,端口大概率还被它占着。\n")
    emit("stop", "ok", { duration_ms: 1, exit_code: 0, data: seen(o) })
    return 0
  }
  // 确认退出才会删状态文件(sandbox.py:1076)
  rmSync(join(root, "sandbox.json"), { force: true })
  emit("stop", "ok", { duration_ms: 1, exit_code: 0, data: seen(o) })
  return 0
}

/** start(二期,服务状态的启停)。照真脚本的 cmd_start(sandbox.py:748-780)的结局演,但不起宿主:
 *  先写调用标记,再写 sandbox.json(七个键同真脚本,:768-770;进程号写自己的,端口读 <ROOT>/fake-port、没有就写 43117);
 *  沙箱根里有 start-fail 就演「等不到 /health」:状态文件照写、发 fail 退 2、状态文件不删(:772-776);
 *  有 start-hang 就先挂着不退,到点才发 ok。 */
async function cmdStart(o) {
  const root = resolve(o.root)
  writeFileSync(join(root, CALLED_FILE), String(process.pid), "utf8")
  let port = DEFAULT_PORT
  try {
    port = Number.parseInt(readFileSync(join(root, PORT_FILE), "utf8").trim(), 10)
    if (!Number.isInteger(port)) port = DEFAULT_PORT
  } catch {
    port = DEFAULT_PORT
  }
  const logFile = join(root, "logs", `server-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Date.now()}.log`)
  writeFileSync(join(root, STATE_FILE), JSON.stringify({
    pid: process.pid,
    port,
    root,
    repo: join(root, "repo"),
    log: logFile,
    mode: "start",
    started_at: new Date().toISOString().slice(0, 19).replace("T", " "),
  }, null, 2), "utf8")
  if (marker(root, "start-fail")) {
    emit("start", "fail", { exit_code: 2, detail: `${o.timeout || 300}s 内 /health 未就绪，见 ${logFile}`, data: seen(o) })
    return 2
  }
  if (marker(root, "start-hang")) await sleep(LIFE_MS)
  emit("start", "ok", { duration_ms: 1, exit_code: 0, data: seen(o) })
  return 0
}

function cmdPluginAdd(o) {
  if (marker(resolve(o.root), "fail-plugin-add")) {
    emit("plugin-add", "fail", { exit_code: 2, detail: `${o.src} 下没有 plugin.toml,不是合法插件目录`, data: seen(o) })
    return 2
  }
  emit("plugin-add", "ok", { duration_ms: 1, exit_code: 0, data: seen(o) })
  return 0
}

/** 一键安装部署(二期)的四个子命令。沙箱根里的标记:
 *    fail-<cmd>         发 fail、退 2   hang-<cmd>  先挂着不退(25 秒后返回 0)
 *    fail-<cmd>-long    发 fail、退 2,说明超过 500 字(前 500 字之后还有「TAIL_500_后面还有内容」;给「说明只带了开头部分」的注意句用)
 *    fail-<cmd>-secret  发 fail、退 2,短说明里带假密钥(OPENAI_API_KEY/PASSWORD/TOKEN 的 KEY=值 赋值、网址 userinfo、sk-、用户目录)
 *    fail-<cmd>-secret500 发 fail、退 2,说明超过 500 字,网址的「用户名:密码@」正好卡在第 500 字处(原样先截会剩半截密码)
 *    fail-<cmd>-forgecut 发 fail、退 2,模拟钉版 forge 的 _EventLog.emit 先把说明截到 500 字再加「…」再发事件
 *                       (上游预截断留下的残缺凭据片段由工坊在脱敏前认出来整段换成 <已隐去>,detailCut 按抹尾前原文仍是 true)
 *    delay-<cmd>        内容是毫秒数:先睡这么久再发 ok(给「进行中」轮询用)
 *    prepare-bad-config prepare 写一份 mode/repo 不对的 config.json 再退 0(给「退 0 但复核失败」用) */
async function cmdSetup(o, cmd) {
  const root = o.root ? resolve(o.root) : ""
  if (root && marker(root, "big-stderr")) {
    process.stderr.write("甲".repeat(30000) + "乙".repeat(20000))
  }
  // 诊断脱敏用:带上各类要换掉的东西(OpenAI 形态密钥、Bearer、网址里的 user:pass、查询参数、用户文件夹路径)。
  // 分两行写:Authorization 那条规则会把同一行后面到行尾的内容一起换掉(R4 的过掩),网址和路径另起一行才看得出它们各自的脱敏。
  // 写在 big-stderr 之后、fail-<cmd> 之前;用例不要和 big-stderr 同用(不然这一行会被 30000 字挤掉)
  if (root && marker(root, "leak-stderr")) {
    process.stderr.write("OPENAI_API_KEY=sk-live-ABCdef1234567890 Authorization: Bearer abcdef1234567890\nhttps://bob:SI_SECRET_PW@mirror.invalid/simple?token=SI_TOKEN_1&api_key=SI_KEY_2 C:\\Users\\alice\\x\n")
  }
  if (root && cmd === "doctor" && marker(root, "flood-doctor")) {
    for (let i = 0; i < 2100; i++) emit("doctor", "ok", { i })
  }
  if (root && marker(root, `delay-${cmd}`)) {
    let ms = 200
    try { ms = Number.parseInt(readFileSync(join(root, `delay-${cmd}`), "utf8").trim(), 10) || 200 } catch {}
    await sleep(ms)
  }
  if (root && marker(root, `hang-${cmd}`)) {
    await sleep(LIFE_MS)
    return 0
  }
  const forgeCut = root && marker(root, `fail-${cmd}-forgecut`)
  if (root && (marker(root, `fail-${cmd}-secret500`) || forgeCut)) {
    // 网址的「用户名:密码@」正好卡在第 500 字处:网址从第 480 个字开始,@ 在第 504 个字(> 500)。
    // 假 forge 默认不截(原样超长);forgecut 标记模拟真 forge 先在 500 字处切一刀再加「…」(_short 的样子)。
    // 先脱敏后截断(工坊这一侧)能整段换掉 userinfo;被 forge 预截断过的半截密码由工坊认出来整段换成 <已隐去>。
    const head = `${cmd} 失败（沙箱根里有 fail-${cmd}-${forgeCut ? "forgecut" : "secret500"} 标记）；OPENAI_API_KEY=plain-openai PASSWORD="p@ss word" `
    const pad = "长".repeat(Math.max(0, 480 - head.length))
    const raw = `${head}${pad}https://bob:SI_SECRET_PW@mirror.invalid/simple ${"尾".repeat(200)}`
    const detail = forgeCut ? raw.slice(0, 500) + "…" : raw
    emit(cmd, "fail", { exit_code: 2, detail, data: seenSetup(o) })
    return 2
  }
  if (root && marker(root, `fail-${cmd}-secret`)) {
    emit(cmd, "fail", {
      exit_code: 2,
      detail: `${cmd} 失败（沙箱根里有 fail-${cmd}-secret 标记）；OPENAI_API_KEY=plain-openai PASSWORD="p@ss word" TOKEN=plain-token https://bob:SI_SECRET_PW@mirror.invalid/simple C:\\Users\\alice\\x`,
      data: seenSetup(o),
    })
    return 2
  }
  if (root && marker(root, `fail-${cmd}-long`)) {
    // 说明超过 500 字:事件里的 detail 原样(不截,和真 forge 截在 500 字 +「…」是两种形态,工坊两边都要认成 detailCut);
    // 前 500 字之后还有内容(TAIL_500_后面还有内容),「这段说明只带了开头部分（最多 500 字），后面没有了。」的注意句就是给它写的
    emit(cmd, "fail", { exit_code: 2, detail: `${cmd} 失败（沙箱根里有 fail-${cmd}-long 标记，是测试让它失败的）；` + "长".repeat(600) + " TAIL_500_后面还有内容", data: seenSetup(o) })
    return 2
  }
  if (root && marker(root, `fail-${cmd}`)) {
    emit(cmd, "fail", { exit_code: 2, detail: `${cmd} 失败（沙箱根里有 fail-${cmd} 标记，是测试让它失败的）`, data: seenSetup(o) })
    return 2
  }
  if (cmd === "doctor") {
    process.stderr.write("[sandbox] 环境检查（fake）\n")
    emit("doctor", "ok", { duration_ms: 1, exit_code: 0, data: seenSetup(o) })
    return 0
  }
  if (cmd === "prepare") {
    if (!root) { emit("prepare", "fail", { exit_code: 2, detail: "缺 --root" }); return 2 }
    if (marker(root, "prepare-bad-config")) {
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, "config.json"), JSON.stringify({ repo: join(root, "repo-wrong"), mode: "external" }), "utf8")
      emit("prepare", "ok", { duration_ms: 1, exit_code: 0, detail: "写了不对的 config（marker）", data: seenSetup(o) })
      return 0
    }
    if (marker(root, "prepare-bad-repo")) {
      // 模式对、config 也写出来了,但登记的 repoDir 和这次准备的不是同一个(canonical 比对要抓出来)
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, "config.json"), JSON.stringify({ repo: join(root, "repo-other"), mode: "cloned" }), "utf8")
      emit("prepare", "ok", { duration_ms: 1, exit_code: 0, detail: "写了 repo 不对的 config（marker）", data: seenSetup(o) })
      return 0
    }
    if (o.repo) {
      const repo = resolve(o.repo)
      if (!existsSync(join(repo, "plugin", "user_plugin_server.py"))) {
        emit("prepare", "fail", { exit_code: 2, detail: `${repo} 下没有 plugin/user_plugin_server.py，不是 N.E.K.O 源码目录`, data: seenSetup(o) })
        return 2
      }
      mkdirSync(root, { recursive: true })
      writeFileSync(join(root, "config.json"), JSON.stringify({ repo, mode: "external" }), "utf8")
      emit("prepare", "ok", { duration_ms: 1, exit_code: 0, detail: `已挂载外部源码: ${repo}`, data: seenSetup(o) })
      return 0
    }
    const repo = join(root, "repo")
    if (!existsSync(join(repo, "plugin", "user_plugin_server.py"))) {
      mkdirSync(join(repo, "plugin"), { recursive: true })
      writeFileSync(join(repo, "plugin", "user_plugin_server.py"), "# fake\n", "utf8")
      writeFileSync(join(repo, "requirements.txt"), "# fake requirements\n", "utf8")
      mkdirSync(join(repo, ".git"), { recursive: true })
    }
    mkdirSync(root, { recursive: true })
    writeFileSync(join(root, "config.json"), JSON.stringify({ repo, mode: "cloned" }), "utf8")
    emit("prepare", "ok", { duration_ms: 1, exit_code: 0, detail: `克隆(fake) ${repo}`, data: seenSetup(o) })
    return 0
  }
  if (cmd === "sync") {
    emit("sync", "ok", { duration_ms: 1, exit_code: 0, detail: `已是最新（fake sync，--hard=${o.hard ? "1" : "0"}）`, data: seenSetup(o) })
    return 0
  }
  if (cmd === "install") {
    if (!root) { emit("install", "fail", { exit_code: 2, detail: "缺 --root" }); return 2 }
    let repo = join(root, "repo")
    try {
      const c = JSON.parse(readFileSync(join(root, "config.json"), "utf8"))
      if (c && typeof c.repo === "string" && c.repo) repo = c.repo
    } catch {}
    if (!existsSync(join(repo, "requirements.txt"))) {
      emit("install", "fail", { exit_code: 2, detail: "仓库不完整，先 prepare", data: seenSetup(o) })
      return 2
    }
    const venvDir = join(root, ".venv", WIN ? "Scripts" : "bin")
    mkdirSync(venvDir, { recursive: true })
    writeFileSync(join(venvDir, WIN ? "python.exe" : "python"), "fake venv python\n", "utf8")
    process.stderr.write("[sandbox] 依赖安装完成（fake install，未联网）\n")
    emit("install", "ok", { duration_ms: 1, exit_code: 0, detail: "依赖安装完成（fake install，未联网）", data: seenSetup(o) })
    return 0
  }
  return 2
}

async function main() {
  const o = parse(process.argv)
  if (o.cmd === "grandchild") return sleep(LIFE_MS).then(() => 0) // 长命的孙进程,等别人来收
  if (o.cmd === "grandchild-stubborn") {
    process.on("SIGTERM", () => {})
    writeFileSync(join(o.root, "fake-ready"), String(process.pid), "utf8")
    return sleep(LIFE_MS).then(() => 0) // 不理 SIGTERM 的子进程,只有 SIGKILL 收得掉
  }
  if (o.cmd === "late-line") {
    await sleep(900)
    emit("run", "ok", { late: true })
    return 0
  }
  if (o.cmd === "relay") {
    // 子:起一个 detached 的孙(也继承 stdout),记下两个 pid,自己立刻退
    const g = spawn(process.execPath, [SELF, "sticky-holder"], { detached: true, stdio: ["ignore", "inherit", "inherit"] })
    g.unref()
    writeFileSync(join(resolve(o.root), "fake-sticky.json"), JSON.stringify({ relay: process.pid, holder: g.pid }), "utf8")
    return 0
  }
  if (o.cmd === "sticky-holder") return sleep(4_000).then(() => 0) // 攥着继承来的 stdout 活 4 秒
  if (o.cmd === "stop") return cmdStop(o)
  if (o.cmd === "start") return cmdStart(o)
  if (o.cmd === "plugin-add") return cmdPluginAdd(o)
  if (SETUP_CMDS.includes(o.cmd)) return cmdSetup(o, o.cmd)
  if (o.cmd === "run") {
    // 入口 id 形如 case.ok:前缀之后是剧本名
    const fn = CASES[String(o.pos[1] || "").replace(/^case\./, "")]
    if (!fn) {
      emit("run", "fail", { exit_code: 2, detail: `假脚本不认识入口 ${o.pos[1]}` })
      return 2
    }
    return fn(o)
  }
  process.stderr.write(`[sandbox][ERROR] 假脚本不认识子命令 ${o.cmd}\n`)
  return 2
}

process.exitCode = await main()
