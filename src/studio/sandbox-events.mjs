// 试运行沙箱:事件流的解析与判定。页面与服务端共用,零依赖。
//
// 契约全部来自 plugin-forge(main 4bdf1ce1)的 skills/neko-plugin-sandbox,文档和代码对不上时以代码为准:
//   · 一行的形状、键的写出顺序、哪些键会省略:sandbox.py:1217-1240(_EventLog.emit)
//   · 七步各自发什么、失败时怎么补一条 run:sandbox.py:1731-1948(cmd_run)
//   · stop / plugin-add 带 --json 时的一行:sandbox.py:2950-2979(_run_with_events)
//   · 字段说明:references/run-events.md
//
// 为什么单独成文件:页面要逐行解析 stdout,解析器又必须有单测,而 wb-studio.mjs 顶层就 boot()、单测 import 不了。
// 所以解析与判定写在这里 —— bun test 直接 import 来测;页面用 import('/api/sandbox-events.js') 拿到的是同一份原文,
// 服务端只用其中的切行器。
//
// 硬约束:
//   · 不碰页面、不引任何 Node 模块、不持有模块级可变状态(状态由调用方拿着,见同目录 README 的拆分原则);
//   · 事件里的 detail / data.export 可能带着插件导出的用户数据:这里只取字段、只计数,不拼接、不改写、不打印;
//   · 结论只看总结事件(step=run)的 status / exit_code / attribution / data.reason 与后端记下的进程状态。
//     detail、data.status、http_status、duration_ms 只展示,不参与判断(run-events.md:24)。
//   · 拿 detail 来给提示的只有三处,都在这个模块里(页面脚本只展示它,不拿它做判断):sandboxLoadMode(第 4 步没过时 fail 事件没有
//     data.mode,装载方式只写在 detail 里,真跑记录 02-demo_broken)、forgeDetailCut(按码点数认出 forge 自己的截断,结论对象里
//     多一个 detailCut)、dryLoadFlagsAutoStart(第 4 步没过的说明里看得见「没写 auto_start」那一条问题)。三处只做子串匹配
//     或数长度,只改提示文字,不进结论。

export const SANDBOX_EVENT_SCHEMA = "neko-sandbox/run-event@1"

/** 七步的顺序与名字。step 不是这七个的事件(比如 stop、plugin-add)算「其它步骤事件」:列出来,不进七步条,不算错。 */
export const SANDBOX_STEPS = [
  { key: "doctor", name: "环境检查" },
  { key: "prepare", name: "目录与插件在位" },
  { key: "install", name: "依赖检查" },
  { key: "dry_load", name: "干装载" },
  { key: "guard", name: "试运行保护扫描" },
  { key: "start", name: "启动沙箱服务" },
  { key: "run", name: "真调入口" },
]

/** 七步各自能处的状态:图标与文字成对给出,进度条不能只靠颜色区分。「对不上」只在第 7 步出现。 */
export const SANDBOX_STEP_STATES = {
  pending: { icon: "○", label: "未开始" },
  running: { icon: "⏳", label: "进行中" },
  passed: { icon: "✓", label: "已通过" },
  passed_with_notes: { icon: "⚠", label: "过了但有保留" },
  confirm: { icon: "✋", label: "等你确认" },
  failed: { icon: "✕", label: "没过" },
  skipped: { icon: "⏭", label: "已跳过" },
  missing: { icon: "？", label: "没收到这一步的事件" },
  mismatch: { icon: "❓", label: "对不上" },
  unknown: { icon: "▢", label: "没见过的状态" },
  interrupted: { icon: "⏹", label: "中断" },
}

/** 退出码 → 类别名、谁能修、卡片配色与图标。类别名按退出码算,不按 attribution(sandbox.py:1182-1190)。 */
export const SANDBOX_EXIT_INFO = {
  10: { category: "插件代码有问题", whoCanFix: "插件作者", tone: "err", icon: "✕" },
  11: { category: "缺依赖", whoCanFix: "你或插件作者", tone: "warn", icon: "⚙" },
  12: { category: "宿主不允许这个能力", whoCanFix: "平台限制,不是插件的 bug", tone: "warn", icon: "⛔" },
  13: { category: "沙箱或环境没配好", whoCanFix: "管沙箱和环境的人", tone: "warn", icon: "⚙" },
  14: { category: "宿主接口版本对不上", whoCanFix: "先同步宿主源码,别改插件", tone: "err", icon: "✕" },
  16: { category: "没跑完", whoCanFix: null, tone: "tint", icon: "⏳" }, // 谁能修按 data.reason 分,见 timeoutKindOf
}

/** 五类归因与退出码的对应(sandbox.py:1182-1188)。16 和 20 不在其中:它们的归因不固定。 */
export const SANDBOX_EXIT_ATTRIBUTION = { plugin: 10, dependency: 11, platform: 12, sandbox: 13, version: 14 }

/** 结论 id → 结论名、卡片配色、图标。failed 的配色与图标按退出码取(SANDBOX_EXIT_INFO),16 的结论名是「没跑完」。 */
export const SANDBOX_VERDICTS = {
  running: { label: "进行中", tone: "tint", icon: "⏳" },
  spawn_failed: { label: "沙箱脚本没起来", tone: "dashed", icon: "🚫" },
  timed_out: { label: "等太久被停", tone: "dashed", icon: "💔" },
  stopped: { label: "已停止", tone: "dashed", icon: "⏹" },
  passed: { label: "跑通了", tone: "ok", icon: "✅" },
  confirm_required: { label: "等你确认", tone: "warn", icon: "✋" },
  failed: { label: "没跑通", tone: "tint", icon: "⏳" },
  inconclusive: { label: "没法下结论", tone: "dashed", icon: "❓" },
  prep_failed: { label: "准备动作没成功", tone: "warn", icon: "⚠" },
  unknown_version: { label: "forge 的事件版本面板不认识", tone: "dashed", icon: "❓" },
  incomplete: { label: "事件流没走完", tone: "dashed", icon: "💔" },
}

/**
 * data.reason 的中文名:只收代码里出现过的标签 —— classify_run_failure(sandbox.py:1392-1407)与
 * run_over_http / _cancel_after_timeout(:1466-1558)写出的那些,外加自检夹具里的 PLUGIN_ERROR(:2241)。
 * 没见过的标签原样显示并标「没见过的原因标签」,不猜。
 */
export const SANDBOX_REASON_ZH = {
  succeeded: "跑成功了",
  host_unreachable: "连不上宿主",
  auth: "宿主拒绝了请求(鉴权没过)",
  runs_route_missing: "宿主没有 /runs 这条路由,或不允许",
  schema_mismatch: "请求体和宿主的字段对不上",
  run_id_missing: "创建 run 的返回里没有 run_id",
  run_route_missing: "查询单个 run 的路由或字段与预期不符",
  unknown_status: "宿主返回了没见过的运行状态",
  export_route_missing: "宿主没有 export 路由,或不允许",
  cancel_route_missing: "宿主没有 cancel 路由,或不允许",
  client_timeout: "等到点了,脚本自己请求了取消",
  host_timeout: "撞上了宿主自己的时限",
  canceled: "宿主侧取消了这次运行",
  import_error: "import 失败(缺模块)",
  plugin_error: "插件报错(宿主没给错误码)",
  DEPENDENCY_MISSING: "缺依赖",
  PLUGIN_PERMISSION_DENIED: "宿主不允许这个能力",
  NOT_IMPLEMENTED: "宿主没实现这个能力",
  FORBIDDEN: "宿主拒绝",
  PLUGIN_NOT_RUNNING: "插件没在运行",
  PLUGIN_CRASHED: "插件崩了",
  NOT_READY: "插件没就绪",
  PLUGIN_NOT_FOUND: "宿主里找不到这个插件",
  NOT_FOUND: "找不到",
  VALIDATION_ERROR: "校验没通过",
  INVALID_RESPONSE: "入口返回的内容不合规格",
  PLUGIN_ERROR: "入口代码报错",
}

/** 试运行保护会报的标签,只有这四个(RISKY_CAPS,sandbox.py:1324-1329);别的原样显示、标「没见过」。 */
export const SANDBOX_RISK_LABELS = ["写盘", "联网", "监听端口", "起进程"]

/** 准备动作的两个阶段与它们在界面上的名字。 */
export const SANDBOX_PREP_LABELS = { stop: "停止沙箱服务", "plugin-add": "把插件复制进沙箱" }

/** 后端记在 proc.stageAborted 里的人话原因 → 结果卡上的那一句。认识不认识的都照原值显示,不猜。 */
export const SANDBOX_ABORT_TEXTS = { "没确认停掉": "停止沙箱服务之后,没能确认它已经退出。" }

/** detail 在卡片里最多显示这么多字,超出加「…」。forge 自己的人读模式也是截 200(sandbox.py:1244)。 */
export const SANDBOX_DETAIL_CLIP = 200
/** 原始流里一行的上限:不超过 MAX 就原样全文;超过留前 HEAD 个字 + 省略标记 + 后 TAIL 个字。
 *  forge 现在最大的一行 3~4KB(export.result 封顶 2000 字符,:1438),16384 是四倍余量。 */
export const SANDBOX_RAW_LINE_MAX = 16384
export const SANDBOX_RAW_LINE_HEAD = 12288
export const SANDBOX_RAW_LINE_TAIL = 4096
/** forge 默认保留 run 产物 7 天(sandbox.py:1192、:3087-3088);面板不传 --keep-days,所以界面提醒的是这个数。 */
export const SANDBOX_RUN_KEEP_DAYS = 7
/** run 阶段的硬上限(分钟)与一次试运行最多留的事件行数:后端照它设时限,这里照它写提示,两处共用一个数。 */
export const SANDBOX_RUN_STAGE_LIMIT_MIN = 30
export const SANDBOX_MAX_LINES = 2000

const FAILED_EXITS = [10, 11, 12, 13, 14, 16]
const MISSING_TEXT = "（事件里没有这一项）"
const NULL_TEXT = "（事件里是 null）"
const STEP_INDEX = Object.fromEntries(SANDBOX_STEPS.map((x, i) => [x.key, i]))
/** forge 给干装载失败那条说明加的固定前缀(sandbox.py:1839),6 个字 */
const DRY_FAIL_PREFIX = "干装载失败："
/** dry_load.py:186 的原文。plugin.toml 没写 [plugin_runtime] auto_start 时干装载一定把这一条列为问题(:185-187),
 *  有问题就退 1(:468),forge 停在第 4 步退 10 —— 所以没写 auto_start 的插件到不了第 6、7 步(真跑记录 02-demo_broken) */
const AUTO_START_PROBLEM = "没写 [plugin_runtime] auto_start"
/** 宿主回这三个错误码时 forge 都归 sandbox、退 13(sandbox.py:1403-1404):插件登记在宿主里,但调用时没在跑 */
const PLUGIN_NOT_RUNNING_REASONS = ["NOT_READY", "PLUGIN_NOT_RUNNING", "PLUGIN_CRASHED"]

/** 流式切行:按 \n 切、去掉行尾的 \r(Windows 上 print 输出的是 \r\n)。
 *  push(text) 返回这一块里切出来的整行;流结束时调 flush() 取最后一条没换行结尾的行(没有就是空串)。
 *  多字节的字符被切在两个数据块中间不归它管:调用方要用 decode(chunk, { stream: true }) 先解码再交过来。 */
export function createSandboxLineSplitter() {
  let buf = ""
  return {
    push(text) {
      buf += typeof text === "string" ? text : String(text == null ? "" : text)
      const out = []
      let idx
      while ((idx = buf.indexOf("\n")) >= 0) {
        let line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (line.endsWith("\r")) line = line.slice(0, -1)
        out.push(line)
      }
      return out
    },
    flush() {
      const last = buf
      buf = ""
      return last
    },
  }
}

/** 解析一行,返回它的去向(按这个顺序判):
 *    blank            去掉首尾空白后是空串 —— 不计数、不显示
 *    bad_json         JSON.parse 抛错
 *    bad_shape        不是对象(数组、数字、字符串、null),或 step / status 缺失、不是字符串
 *    unknown_version  schema 不严格等于 neko-sandbox/run-event@1。只读出 schema 原文,别的一个字段都不读
 *    event            并进状态
 *  schema 只做全等比较:不做前缀匹配,也不认大小写、空格的变体(run-events.md:6-7)。不认识的字段直接忽略。 */
export function parseSandboxLine(raw) {
  const text = typeof raw === "string" ? raw : raw == null ? "" : String(raw)
  if (text.trim() === "") return { kind: "blank" }
  let ev
  try {
    ev = JSON.parse(text)
  } catch {
    return { kind: "bad_json" }
  }
  if (ev === null || typeof ev !== "object" || Array.isArray(ev)) return { kind: "bad_shape" }
  if (ev.schema !== SANDBOX_EVENT_SCHEMA) return { kind: "unknown_version", schema: schemaText(ev.schema) }
  if (typeof ev.step !== "string" || typeof ev.status !== "string") return { kind: "bad_shape" }
  return { kind: "event", step: ev.step, status: ev.status, ev }
}

/** 空状态。一次试运行一个;开始新的一次就换一个新的,不跨试运行复用。 */
export function createSandboxState() {
  return {
    // 各类计数。total = events + unknown_version + bad_json + bad_shape(空行不算)
    counts: { total: 0, events: 0, unknown_version: 0, bad_json: 0, bad_shape: 0 },
    fed: 0, // 喂进来过的行数(含空行):没给 n 的行用它编号,空行也占一个号
    lines: [], // 每个非空行一条记录,按到达顺序:{ n, stage, kind, raw, step?, status?, ev?, schema? }
    final: null, // 最后一条被接受的 step=run 事件(结论只看它)
    runCount: 0, // 收到了几条 step=run 事件
    logPath: null, // 事件里出现过的 log_path(最后一条)
    artifactDir: null, // 事件里出现过的 data.artifact_dir(最后一条)
    unknownSchemas: [], // 被判「版本不认识」时读到的 schema 原文,去重、按首次出现
  }
}

/** 把一行并进状态:就地改,返回同一个 state。
 *  stage 是后端记下的这一行属于哪个阶段(stop / plugin-add / run),n 是它在后端那边的行号(不给就按到达顺序编)。
 *  按到达顺序处理,不按 ts 排 —— ts 只有秒级,同一秒多条事件取值相同(sandbox.py:1195-1196)。 */
export function applySandboxLine(state, raw, stage = "", n) {
  const lineNo = Number.isInteger(n) ? n : state.fed
  state.fed++
  const r = parseSandboxLine(raw)
  if (r.kind === "blank") return state
  state.counts.total++
  const rec = { n: lineNo, stage: typeof stage === "string" ? stage : "", kind: r.kind, raw }
  if (r.kind === "event") {
    state.counts.events++
    rec.step = r.step
    rec.status = r.status
    rec.ev = r.ev
    if (r.step === "run") {
      state.final = r.ev
      state.runCount++
    }
    // 只要事件里出现过 log_path 或 data.artifact_dir,结果卡就要提醒 forge 留了东西在盘上(成败都提醒)
    if (typeof r.ev.log_path === "string" && r.ev.log_path) state.logPath = r.ev.log_path
    const d = fieldObj(r.ev.data)
    if (d && typeof d.artifact_dir === "string" && d.artifact_dir) state.artifactDir = d.artifact_dir
  } else {
    state.counts[r.kind]++
    if (r.kind === "unknown_version") {
      rec.schema = r.schema
      if (!state.unknownSchemas.includes(r.schema)) state.unknownSchemas.push(r.schema)
    }
  }
  state.lines.push(rec)
  return state
}

/** 卡片里截断显示:最多 max 个字,超出留前 max 个字再加「…」。截断处不把一个字符(比如 emoji)切成半个。 */
export function clipText(s, max = SANDBOX_DETAIL_CLIP) {
  const t = s == null ? "" : typeof s === "string" ? s : String(s)
  const n = Number.isInteger(max) && max >= 0 ? max : 0
  if (t.length <= n) return t
  const head = n > 0 && isHighSurrogate(t.charCodeAt(n - 1)) ? t.slice(0, n - 1) : t.slice(0, n)
  return head + "…"
}

/** 原始流里一行的截断显示:不超过 16384 个字就原样全文;超过留前 12288 个字 + 「…(中间省略 N 字)…」+ 后 4096 个字。
 *  键的写出顺序固定:前四个键在最前、data / repro 在最后(sandbox.py:1221-1237),所以前段留足、后段保住结尾。 */
export function clipRawLine(s) {
  const t = s == null ? "" : String(s)
  if (t.length <= SANDBOX_RAW_LINE_MAX) return t
  let head = t.slice(0, SANDBOX_RAW_LINE_HEAD)
  if (isHighSurrogate(head.charCodeAt(head.length - 1))) head = head.slice(0, -1)
  let tail = t.slice(t.length - SANDBOX_RAW_LINE_TAIL)
  if (isLowSurrogate(tail.charCodeAt(0))) tail = tail.slice(1)
  const omitted = t.length - head.length - tail.length
  return head + `…(中间省略 ${omitted} 字)…` + tail
}

/** data.reason 的中文名:认识的给中文名,拼接值给「哪一步返回了 HTTP 几」,没见过的是 null。 */
export function sandboxReasonZh(raw) {
  if (typeof raw !== "string" || raw === "") return null
  if (Object.prototype.hasOwnProperty.call(SANDBOX_REASON_ZH, raw)) return SANDBOX_REASON_ZH[raw]
  const m = /^(create|get|export)_http_(\d+)$/.exec(raw)
  if (!m) return null
  const what = { create: "创建 run", get: "连续查询 run", export: "取 export" }[m[1]]
  return `${what}时返回 HTTP ${m[2]}`
}

/** 有被拒收的行时的提示;一行都没有是 null。被拒收的行不推进进度,原文在原始事件流里默认折叠。 */
export function sandboxRejectedText(counts) {
  const c = counts || {}
  const parts = []
  if (c.unknown_version > 0) parts.push(`${c.unknown_version} 行因为版本不认识被拒收`)
  if (c.bad_json > 0) parts.push(`${c.bad_json} 行不是 JSON`)
  if (c.bad_shape > 0) parts.push(`${c.bad_shape} 行不是事件对象`)
  if (!parts.length) return null
  return `有 ${parts.join(",")};它们没有用来推进进度。原始事件流里默认折叠,点开可以看原文。`
}

/** 下结论。proc 是后端记下的进程状态(轮询应答里的 run 对象);缺的字段按「没有」处理。
 *  返回一份新的结论对象,不改 state。结论按下面的顺序判,先中先得:
 *    running           proc.alive
 *    spawn_failed      proc.spawnError 非空:进程根本没起来,一行事件都没有
 *    timed_out         没有总结事件,proc.timedOut(与 stopped 同时有也按这条判)
 *    stopped           没有总结事件,proc.stopped
 *    passed            总结事件 status=ok 且 exit_code=0
 *    confirm_required  总结事件 status=confirm_required 且 exit_code=20
 *    failed            总结事件 status=fail 且 exit_code 是 10 / 11 / 12 / 13 / 14 / 16
 *    inconclusive      有总结事件,但组合不在上面三种里(exit_code 不是整数也算)
 *    prep_failed       没有总结事件,链没走到 run 阶段就停了
 *    unknown_version   没有总结事件,被接受的事件 0 条,因版本不认识被拒收的至少 1 条
 *    incomplete        以上都不是,没有总结事件,进程已结束 */
export function judgeSandboxRun(state, proc) {
  const s = state || createSandboxState()
  const p = proc && typeof proc === "object" ? proc : {}
  const F = s.final || null
  const alive = p.alive === true
  const stages = Array.isArray(p.stages) ? p.stages.filter((x) => x && typeof x === "object") : []
  const stageName = typeof p.stage === "string" ? p.stage : ""
  const inRun = stageName === "run" || stages.some((x) => x.name === "run")
  const aborted = typeof p.stageAborted === "string" ? p.stageAborted : ""
  const stageRec = stageName && stageName !== "run"
    ? lastLineOf(s, (l) => l.kind === "event" && (l.step === stageName || l.stage === stageName))
    : null
  const lastStage = stages.length ? stages[stages.length - 1] : null
  const stageExit = intOr(lastStage && lastStage.exitCode, intOr(p.exitCode, null))

  let id
  let inconclusiveKind = null
  if (alive) {
    id = "running"
  } else if (p.spawnError) {
    id = "spawn_failed"
  } else if (!F && p.timedOut === true) {
    id = "timed_out"
  } else if (!F && p.stopped === true) {
    id = "stopped"
  } else if (F) {
    if (F.status === "ok" && F.exit_code === 0) {
      id = "passed"
    } else if (F.status === "confirm_required" && F.exit_code === 20) {
      id = "confirm_required"
    } else if (F.status === "fail" && FAILED_EXITS.includes(F.exit_code)) {
      id = "failed"
    } else {
      id = "inconclusive"
      inconclusiveKind = F.status === "fail" && Number.isInteger(F.exit_code) && F.exit_code !== 0 &&
        !FAILED_EXITS.includes(F.exit_code) ? "unknown_exit_code" : "unknown_combo"
    }
  } else if (!inRun && (aborted || (stageExit !== null && stageExit !== 0) || !!stageRec && stageRec.status === "fail")) {
    id = "prep_failed"
  } else if (s.counts.events === 0 && s.counts.unknown_version > 0) {
    id = "unknown_version"
  } else {
    id = "incomplete"
  }

  const meta = SANDBOX_VERDICTS[id]
  const code = id === "failed" ? F.exit_code : null
  const info = code === null ? null : SANDBOX_EXIT_INFO[code]
  const v = {
    id,
    label: code === 16 ? "没跑完" : meta.label,
    tone: info ? info.tone : meta.tone,
    icon: info ? info.icon : meta.icon,
    title: "",
    // 事件里的退出码(总结事件的,或准备阶段那条事件的);事件里没有就是 null
    exitCode: F ? F.exit_code : null,
    // 后端记下的进程退出码;没有就是 null
    procExitCode: intOr(p.exitCode, null),
    status: F ? F.status : null,
    attribution: F && typeof F.attribution === "string" && F.attribution ? F.attribution : null,
    attributionState: "unchecked",
    category: info ? info.category : null,
    whoCanFix: null,
    inconclusiveKind,
    timeoutKind: null,
    reason: describeReason(fieldObj(F && F.data)),
    actions: [],
    notes: [],
    steps: [],
    progress: { done: 0, total: SANDBOX_STEPS.length, current: 1 },
    prep: prepBadges(s, p, stages),
    loadMode: sandboxLoadMode(s),
    risks: [],
    scanned: null,
    facts: F ? buildFacts(F) : [],
    detail: null,
    detailFrom: null,
    detailFromStep: null,
    // forge 自己把这段说明截掉了:400(干装载失败那条,sandbox.py:1839)或 500(所有事件 detail 的出口,:1233);没截是 null
    detailCut: null,
    final: F,
    finalLine: lastLineOf(s, (l) => l.step === "run")?.n ?? null,
    runCount: s.runCount,
    privacy: null,
    rejected: { ...s.counts, text: sandboxRejectedText(s.counts) },
    spawn: null,
    stage: null,
    pid: intOr(p.pid, null),
    // 这两项的事实不在事件里,由页面配齐:前一项读自插件的 plugin.toml(auto_start 不是 true 时的提醒,
    // 只在没跑通且退出码是 10 / 11 时出现;退出码 13 且原因标签是 NOT_READY 时也算,见下面);后一项看后端记下的
    // 阶段清单里有没有 plugin-add(有才给「复制撤掉插件的命令」)
    autoStartMatters: code === 10 || code === 11,
    didPluginAdd: stages.some((x) => x.name === "plugin-add"),
    // 下面两项在七步算完、原因标签定了之后再填(见 computeSteps 之后和退出码 13 那一段)
    dryLoadFlagsAutoStart: false,
    pluginNotRunning: false,
  }

  // ---- 七步(算法见 computeSteps) ----
  // 脚本没起来、整条流版本不认识:不出进度条,七步全是「未开始」;没走到 run 阶段同理。
  const track = inRun && id !== "spawn_failed" && id !== "unknown_version"
  computeSteps(s, track, !alive, id === "inconclusive").forEach((st, i) => v.steps.push(stepView(s, st, i)))
  // 第 4 步没过、说明里看得见「没写 auto_start」那一条问题(dry_load.py:186 的原文):页面据此决定说不说「干装载把 auto_start
  // 列为问题之一」。只认这一句原文;说明被 forge 截在这一句之前时看不见,就是 false。只用于提醒,不进结论
  const dryStep = v.steps[3]
  v.dryLoadFlagsAutoStart = !!dryStep && dryStep.state === "failed" && typeof dryStep.detail === "string" &&
    dryStep.detail.includes(AUTO_START_PROBLEM)

  if (id === "running") {
    v.title = `⏳ 正在试运行 · 进程号(PID) ${v.pid === null ? "(后端没给)" : v.pid}`
  } else if (id === "spawn_failed") {
    v.spawn = { error: String(p.spawnError), stage: stageName, hint: spawnHintOf(p) }
    v.title = `🚫 沙箱脚本没起来:${v.spawn.hint}。一行事件都没有,插件没有被执行。`
    v.actions = ["rerun"]
  } else if (id === "timed_out") {
    // 准备阶段各有自己的时限(stop 60 秒、plugin-add 120 秒),到点同样记 timedOut,按先后也判成这一条;
    // 后端给了人话原因就照它写 ——「30 分钟」只对 run 阶段成立
    v.title = `💔 等太久了:${aborted || `超过 ${SANDBOX_RUN_STAGE_LIMIT_MIN} 分钟还没结束,工坊把它停了`}。`
    if (stageName && stageName !== "run") {
      v.stage = {
        name: stageName, label: lookup(SANDBOX_PREP_LABELS, stageName) || stageName, aborted,
        exitCode: stageExit, detail: stageRec ? strOr(stageRec.ev.detail, null) : null,
      }
    }
    v.actions = ["rerun"]
  } else if (id === "stopped") {
    v.title = "⏹ 已停止:你按了停止,这次没有结果,也没有收到总结事件。"
    v.actions = ["rerun"]
  } else if (id === "prep_failed") {
    const label = lookup(SANDBOX_PREP_LABELS, stageName) || stageName
    const ev = stageRec ? stageRec.ev : null
    const stageCode = intOr(ev && ev.exit_code, stageExit)
    v.exitCode = stageCode
    v.stage = { name: stageName, label, aborted, exitCode: stageCode, detail: strOr(ev && ev.detail, null) }
    v.whoCanFix = "你"
    // 后端给了人话原因(没确认停掉)就照它写;没给就写那个阶段最后一条事件的 detail 与退出码
    v.title = aborted
      ? `⚠ 准备动作没成功:${lookup(SANDBOX_ABORT_TEXTS, aborted) || (aborted.endsWith("。") ? aborted : aborted + "。")}`
      : `⚠ 准备动作没成功:${label}没有完成(退出码 ${showValue(stageCode)})。${v.stage.detail || ""}`
    v.actions = ["rerun", "copy_summary"]
  } else if (id === "unknown_version") {
    v.title = `❓ forge 发出的事件,这个面板不认识(版本串:${s.unknownSchemas[0]})。面板没有读这些事件,不知道插件有没有被执行。`
    v.actions = ["copy_raw_stream"]
  } else if (id === "incomplete") {
    v.title = `💔 事件流没走完就断了:进程退出码 ${v.procExitCode === null ? "(后端没记到)" : v.procExitCode},没收到总结事件。`
    v.actions = ["rerun", "copy_raw_stream"]
  } else if (id === "passed") {
    v.title = "✅ 跑通了:入口调用成功,退出码 0。"
    v.actions = ["view_export", "rerun"]
  } else if (id === "confirm_required") {
    v.title = "✋ 试运行保护:这个入口会做下面这些事,先确认再执行"
    v.whoCanFix = "你(确认后重跑)"
  } else if (id === "inconclusive") {
    if (inconclusiveKind === "unknown_exit_code") {
      v.title = `❓ 没见过的退出码 ${showValue(F.exit_code)}:事件状态是 ${F.status}、归因是 ${v.attribution || "(没有)"}。`
    } else {
      v.title = `❓ 事件对不上:状态 ${F.status} 配退出码 ${showValue(F.exit_code)},工坊不认识这个组合,没法下结论。`
    }
    v.actions = ["rerun", "copy_raw_stream"]
  } else {
    v.title = code === 16 ? `${info.icon} 没跑完(退出码 16)。` : `${info.icon} 没跑通:${info.category}(退出码 ${code})。`
    v.whoCanFix = info.whoCanFix
    v.actions = ["rerun", "copy_summary"]
    if (code === 11) v.actions.push("copy_install_cmd")
    if (code === 13) v.actions.push("copy_doctor_cmd")
    if (code === 14) v.actions.push("copy_sync_cmd")
  }

  const d = fieldObj(F && F.data)
  v.risks = describeRisks(d ? d.risks : undefined)
  v.scanned = d && typeof d.scanned === "boolean" ? d.scanned : null

  // 退出码 16:归因和原因标签都不固定(sandbox.py:1536-1541 走 classify_run_failure),按 data.reason 分
  if (code === 16) {
    v.timeoutKind = timeoutKindOf(d ? d.reason : undefined)
    v.whoCanFix = {
      client_timeout: "可以加长等待或查入口为什么慢",
      host_timeout: "入口太慢,调等待没用",
      canceled: "这次被取消了",
    }[v.timeoutKind] || null
    if (v.timeoutKind === "client_timeout") v.actions.push("longer_timeout")
  }
  // 退出码 13 里「插件在宿主里没在跑」的这一种:宿主回 NOT_READY / PLUGIN_NOT_RUNNING / PLUGIN_CRASHED,forge 归 sandbox 退 13
  // (sandbox.py:1403-1404)。宿主 0.9.1 的 /runs 在插件「登记了但没在跑」时回 NOT_READY(plugin/runs/trigger_service.py:252-262)。
  // 真机上走到这一步的是显式写 auto_start = false 的插件(干装载不把显式的 false 当问题,dry_load.py:185-187)或启动后
  // 崩了的(plugin/runs/trigger_service.py:320 起「process is not alive」);没写 auto_start 的在第 4 步就退 10,到不了这儿。
  // 这不是沙箱环境的事:页面的「谁能修 / 下一步」按它单独说,结论对象里的谁能修也跟着改,别一处说环境、一处说插件
  if (code === 13 && PLUGIN_NOT_RUNNING_REASONS.includes(v.reason.raw)) {
    v.pluginNotRunning = true
    v.whoCanFix = "你或插件作者"
    // 宿主说「没就绪」时提醒 auto_start(显式写 false 的插件走的就是这一种:宿主不自动启动它,plugin/runs/trigger_service.py:252-262);
    // 哪一种更常见,宿主的代码说明不了,这里不说);另两个标签是崩了 / 被停了,和 auto_start 无关
    if (v.reason.raw === "NOT_READY") v.autoStartMatters = true
  }

  const notes = v.notes
  if (s.runCount > 1) notes.push({ kind: "multi_run", text: `收到了 ${s.runCount} 条总结事件,以最后一条为准。` })
  // 一致性检查一:exit_code 在 10~14 里,归因却与退出码对不上(或没有)。只标注,不改变结论;
  // 类别名照退出码写,归因那一行永远显示事件里的原值。16 和 20 不做这项检查。
  if (code !== null && code >= 10 && code <= 14) {
    if (v.attribution === null) {
      v.attributionState = "missing"
      notes.push({ kind: "attribution_missing", text: "事件里没有归因,按退出码算。" })
    } else if (lookup(SANDBOX_EXIT_ATTRIBUTION, v.attribution) !== code) {
      v.attributionState = "mismatch"
      notes.push({ kind: "attribution_mismatch", text: `注意:事件里的归因是 ${v.attribution},和退出码 ${code} 对不上,按退出码算。` })
    } else {
      v.attributionState = "match"
    }
  }
  // 一致性检查二:总结事件里的 exit_code 与后端记下的进程退出码不同。进程还没退出(没有退出码)时不比。
  if (F && v.procExitCode !== null && v.procExitCode !== F.exit_code) {
    notes.push({ kind: "exit_code_mismatch", text: `注意:进程退出码是 ${v.procExitCode},事件里写的是 ${showValue(F.exit_code)},对不上。` })
  }
  // 后端的行数上限触发了:排在后面的行可能没存下,总结事件也许就在其中 —— 提示,免得被当成脚本出错
  if (p.overflow === true) {
    const dropped = intOr(p.droppedLines, 0)
    notes.push({ kind: "overflow", text: `这次的事件太多,有 ${dropped} 行没存下(一次最多留 ${SANDBOX_MAX_LINES} 行)。结论可能不准,以这里还看得到的行为准。` })
  }

  // 总结事件没有 detail 时(宿主没起来就是这样,sandbox.py:1881-1890),并入第一条 status=fail 的步骤事件的 detail
  if (F) {
    const own = strOr(F.detail, null)
    if (own !== null) {
      v.detail = own
    } else {
      const rec = s.lines.find((l) => l.kind === "event" && l.step !== "run" && l.status === "fail" && STEP_INDEX[l.step] !== undefined && strOr(l.ev.detail, null) !== null)
      if (rec) {
        v.detail = rec.ev.detail
        v.detailFrom = STEP_INDEX[rec.step] + 1
        v.detailFromStep = rec.step
      }
    }
    // forge 自己截掉的说明:总结事件自己带着干装载那段时 detailFrom 是 null,按 forge 的固定前缀认
    const dryOwn = v.detailFrom === null && typeof v.detail === "string" && v.detail.startsWith(DRY_FAIL_PREFIX)
    v.detailCut = forgeDetailCut(v.detail, v.detailFromStep === "dry_load" || dryOwn)
  }

  // 隐私提示:只要事件里出现过 data.artifact_dir 或 log_path(成败都提醒)。路径来自事件;「7 天」是 forge 的默认值
  if (s.logPath || s.artifactDir) {
    const tail = "工坊不把这些写进任何日志。别把这些文件夹发给别人。"
    v.privacy = { artifactDir: s.artifactDir, logPath: s.logPath, text: s.artifactDir
      ? `forge 把这次的入口参数值和结果留在了 ${s.artifactDir},默认保留 ${SANDBOX_RUN_KEEP_DAYS} 天;` + (s.logPath ? `宿主日志在 ${s.logPath}。` : "") + tail
      : `宿主日志在 ${s.logPath}。` + tail }
  }

  const open = v.steps.findIndex((x) => x.state === "pending" || x.state === "running")
  v.progress = {
    done: v.steps.filter((x) => x.state !== "pending" && x.state !== "running").length,
    total: SANDBOX_STEPS.length,
    current: open < 0 ? 0 : open + 1, // 第一个没到终态的步;全都到了是 0(界面写「已结束」)
  }
  return v
}

// ---------------------------------------------------------------- 内部实现

/**
 * 七步各自的显示状态。每次都从头按到达顺序算一遍(事件最多十几条,重算是确定的):
 *   1. 后端进了 run 阶段:第 1 步「进行中」,其余「未开始」。
 *   2. 收到第 M 步(M ≤ 6)的事件:先把编号小于 M、还停在「进行中」或「未开始」的步改成「没收到这一步的事件」
 *      (不替它当成通过);再把第 M 步按事件的 status 显示;status 是 ok / warn / skip 时第 M+1 步变「进行中」
 *      (它已经是别的状态就不动),其余 status 后面的步保持原样。
 *   3. 收到第 7 步(run)的事件:
 *      - status 是 confirm_required:最后一个收到过事件的步之后的所有步回到「未开始」—— 流程在等人确认,
 *        这些步没执行;第 7 步「等你确认」。
 *      - 其它 status:还停在「进行中」的步改成「没收到这一步的事件」;还没开始的保持「未开始」(它没有收到过事件,
 *        不是「跳过了」);第 7 步按 status 显示,结论是「没法下结论」时显示「对不上」,免得卡片和进度条各说各话。
 *        这一步不做第 2 条开头那次「没收到」的改写:总结事件一到流程就结束了,没轮到的步就是没执行。
 *   4. 同一步来了多条(guard 就会):每条都按上面走一遍,所以以最后一条为准。
 *   5. 进程结束但没收到 run 事件:正在「进行中」的那一步变「中断」。
 */
function computeSteps(state, track, ended, inconclusive) {
  const st = SANDBOX_STEPS.map(() => "pending")
  const seen = SANDBOX_STEPS.map(() => false)
  if (!track) return st
  st[0] = "running"
  for (const l of state.lines) {
    if (l.kind !== "event") continue
    const m = STEP_INDEX[l.step]
    if (m === undefined) continue
    const status = l.status
    if (m < 6) {
      for (let i = 0; i < m; i++) if (st[i] === "running" || st[i] === "pending") st[i] = "missing"
      st[m] = statusState(m, status, l.ev)
      seen[m] = true
      if ((status === "ok" || status === "warn" || status === "skip") && st[m + 1] === "pending") st[m + 1] = "running"
    } else if (status === "confirm_required" && !inconclusive) {
      let last = -1
      for (let i = 0; i < 6; i++) if (seen[i]) last = i
      for (let i = last + 1; i < 6; i++) st[i] = "pending"
      st[6] = "confirm"
    } else {
      for (let i = 0; i < 6; i++) if (st[i] === "running") st[i] = "missing"
      st[6] = inconclusive ? "mismatch" : statusState(6, status, l.ev)
    }
  }
  if (ended && !state.final) {
    for (let i = 0; i < 7; i++) if (st[i] === "running") st[i] = "interrupted"
  }
  return st
}

/** 事件的 status → 这一步的显示状态。doctor 的 data.repo_ok 是 false 时,事件虽然写的是 ok,这一步按「过了但有保留」显示。 */
function statusState(m, status, ev) {
  if (status === "ok") {
    const d = fieldObj(ev && ev.data)
    return m === 0 && d && d.repo_ok === false ? "passed_with_notes" : "passed"
  }
  if (status === "warn") return "passed_with_notes"
  if (status === "skip") return "skipped"
  if (status === "fail") return "failed"
  if (status === "confirm_required") return "confirm"
  return "unknown" // 没见过的 status 字符串:不算通过
}

/** forge 自己截掉的说明:返回截在几个字,没截返回 null。
 *  干装载失败那条在 sandbox.py:1839 先截在 400 字(_short(tail, 400)),连同 6 个字的固定前缀正好 407 个字;
 *  所有事件的 detail 出口再统一截在 500 字(:1233),正好 501 个字。两处都是「前 N 个字 + 「…」」,而没被截的说明
 *  最长是 406(干装载)或 500 个字,所以「正好那么长、又以「…」结尾」只可能是截断。forge 按码点数截,这里也按码点数。 */
function forgeDetailCut(text, fromDryLoad) {
  if (typeof text !== "string" || !text.endsWith("…")) return null
  const n = [...text].length
  if (fromDryLoad && n === DRY_FAIL_PREFIX.length + 400 + 1) return 400
  return n === 500 + 1 ? 500 : null
}

/** 一步的详情:这一步最后一条事件的 status / http_status / log_path / detail,加按 data 给的提示。不显示 duration_ms。 */
function stepView(state, st, i) {
  const def = SANDBOX_STEPS[i]
  const meta = SANDBOX_STEP_STATES[st]
  const view = {
    n: i + 1,
    key: def.key,
    name: def.name,
    state: st,
    icon: meta.icon,
    label: meta.label,
    count: 0,
    status: null,
    httpStatus: null,
    logPath: null,
    detail: null,
    line: null,
    hints: [],
  }
  const last = lastLineOf(state, (l) => l.kind === "event" && l.step === def.key)
  if (!last) return view
  const ev = last.ev
  const d = fieldObj(ev.data)
  view.count = state.lines.filter((l) => l.kind === "event" && l.step === def.key).length
  view.status = last.status
  view.httpStatus = intOr(ev.http_status, null)
  view.logPath = strOr(ev.log_path, null)
  view.detail = strOr(ev.detail, null)
  view.line = last.n
  if (st === "unknown") view.label = `没见过的状态:${last.status}`
  if (def.key === "doctor") view.hints = doctorHints(d)
  if (def.key === "guard") {
    view.risks = d && Array.isArray(d.risks) ? describeRisks(d.risks) : null
    view.scanned = d && typeof d.scanned === "boolean" ? d.scanned : null
  }
  if (def.key === "dry_load") view.mode = strOr(d && d.mode, null)
  return view
}

/** doctor 那条的 data 里值得提示的几项:只提示,不改变结论。这一步自己永远发 ok(sandbox.py:1769-1786)。 */
function doctorHints(d) {
  const out = []
  if (!d) return out
  if (d.python_ok === false) out.push("⚠ Python 版本不够")
  if (d.venv === false) out.push("⚠ 用的是当前解释器,没用上沙箱自己的虚拟环境")
  if (d.repo_ok === false) out.push("⚠ 源码目录不在位:先执行 prepare,再运行")
  if (d.git === null) out.push("没找到 git:不影响这次运行,但复现信息里的提交号会是空的")
  if (d.uv === null) out.push("没找到 uv:装依赖时会退回 pip,比较慢")
  return out
}

/**
 * 装载方式:看 dry_load 步最后一条被接受的事件,按子串判(run-events.md:45)。
 * 它不改变结论 —— 降级时 forge 这一关的 status 仍是 ok。mode 是 dry_load 输出里「模式：」那一整行(dry_load.py:475-476)。
 *
 * 第 4 步没过时 fail 事件没有 data(sandbox.py:1760-1762),装载方式只写在 detail 里 —— dry_load 输出的末 6 行用「 | 」
 * 接起来、前面加「干装载失败：」(sandbox.py:1838-1839),「模式：」那一行在其中。这时对 detail 做同样的子串匹配,
 * 只用于提示、不参与判断:forge 真机上唯一的 ast-fallback 样例就是这样(真跑记录 02-demo_broken),
 * 只读 data.mode 的话这次运行一句「只做了静态检查」都提示不出来。
 * 没过就别写「第 4 步到底怎么过的」:它没过。
 */
export function sandboxLoadMode(state) {
  const s = state || createSandboxState()
  const rec = lastLineOf(s, (l) => l.kind === "event" && l.step === "dry_load")
  const d = fieldObj(rec && rec.ev && rec.ev.data)
  const mode = strOr(d && d.mode, "") || ""
  const failed = !!rec && rec.status === "fail"
  const fromDetail = !mode && failed // 第 4 步没过、没有 data.mode:装载方式只可能写在 detail 里
  const text = fromDetail ? strOr(rec.ev.detail, "") || "" : mode
  if (text.includes("ast-fallback")) {
    let rest = ""
    const at = text.indexOf("降级原因：")
    if (at >= 0) {
      rest = text.slice(at + "降级原因：".length)
      // detail 里模式行后面还接着别的行,降级原因到下一个「 | 」为止;data.mode 里它就在末尾
      if (fromDetail) rest = rest.split(" | ")[0]
    }
    const reason = rest.trim()
    if (!fromDetail) {
      return {
        kind: "ast-fallback",
        mode,
        degradeReason: reason || null,
        text: "⚠ 只做了静态检查:第 4 步没有真的把插件装起来(事件 data.mode 里写的是 ast-fallback)。静态检查过了不代表入口能被调用,结论要看后面的步骤。" +
          (reason ? `降级原因:${reason}` : ""),
      }
    }
    return {
      kind: "ast-fallback",
      mode: null, // 事件里没有 data.mode,这一条是从 detail 认出来的
      degradeReason: reason || null,
      text: "⚠ 只做了静态检查:第 4 步没有真的把插件装起来,报告的问题是静态查出来的。" + (reason ? `降级原因:${reason}` : ""),
    }
  }
  if (mode.includes("real-import")) return { kind: "real-import", mode, degradeReason: null, text: "✓ 真的装载过一次插件(data.mode:real-import)" }
  return {
    kind: "unknown",
    mode: mode || null,
    degradeReason: null,
    text: failed
      ? "⚠ 没拿到装载方式:干装载这一步没过,事件里没有 data.mode。"
      : "⚠ 没拿到装载方式:" + (mode ? "" : "事件 data.mode 是空的。") + "第 4 步到底怎么过的,请看原始事件流。",
  }
}

/** 准备动作的标签:没有这个阶段就不出现。「没确认停掉」是后端看了 <ROOT>/sandbox.json 得出的;
 *  准备阶段到点被停是另一种(💔),别混成「没确认停掉」。 */
function prepBadges(state, p, stages) {
  const out = []
  for (const key of ["stop", "plugin-add"]) {
    const rec = lastLineOf(state, (l) => l.kind === "event" && l.step === key)
    // 这个阶段有没有出现过:有它的事件、阶段清单里有它、或后端说当前就停在它,都算
    if (!rec && !stages.some((x) => x.name === key) && p.stage !== key) continue
    const timedOut = p.timedOut === true && p.stage === key
    const unconfirmed = !timedOut && !!p.stageAborted && p.stage === key
    const ok = rec && rec.status === "ok"
    const failed = rec && rec.status === "fail"
    out.push({
      key,
      label: SANDBOX_PREP_LABELS[key],
      state: timedOut ? "timed_out" : unconfirmed ? "unconfirmed" : ok ? "passed" : failed ? "failed" : "unknown",
      icon: timedOut ? "💔" : unconfirmed ? "⚠" : ok ? "✓" : failed ? "✕" : "▢",
      status: rec ? rec.status : null,
      exitCode: rec ? intOr(rec.ev.exit_code, null) : null,
      detail: rec ? strOr(rec.ev.detail, null) : null,
    })
  }
  return out
}

/** 「事件里写了什么」清单:每项标字段名;没有的写「（事件里没有这一项）」,null 写「（事件里是 null）」。 */
function buildFacts(F) {
  const d = fieldObj(F.data)
  const http = d ? fieldObj(d.http) : null
  const repro = fieldObj(F.repro)
  const host = repro ? fieldObj(repro.host) : null
  const plugin = repro ? fieldObj(repro.plugin) : null
  const reason = fact("data.reason", "原因标签", d ? d.reason : undefined)
  if (reason.state === "present") {
    const zh = sandboxReasonZh(reason.value)
    reason.text = `${showValue(reason.value)}${zh ? `(${zh})` : " (没见过的原因标签)"}`
  }
  return [
    fact("exit_code", "退出码", F.exit_code),
    fact("status", "事件状态", F.status),
    fact("attribution", "归因", F.attribution),
    reason,
    fact("data.status", "宿主里的运行状态", d ? d.status : undefined),
    fact("data.http.create", "HTTP 码 create", http ? http.create : undefined),
    fact("data.http.get", "HTTP 码 get", http ? http.get : undefined),
    fact("data.http.export", "HTTP 码 export", http ? http.export : undefined),
    fact("data.http.cancel", "HTTP 码 cancel", http ? http.cancel : undefined),
    fact("data.canceled", "是否已取消", d ? d.canceled : undefined),
    fact("log_path", "日志路径", F.log_path),
    fact("data.artifact_dir", "结果目录", d ? d.artifact_dir : undefined),
    fact("data.run_id", "运行编号", d ? d.run_id : undefined),
    fact("repro.host.version", "宿主版本", host ? host.version : undefined),
    fact("repro.host.sdk", "SDK", host ? host.sdk : undefined),
    fact("repro.host.commit", "宿主提交", host ? host.commit : undefined),
    fact("repro.plugin.version", "插件版本", plugin ? plugin.version : undefined),
    fact("repro.plugin.commit", "插件提交", plugin ? plugin.commit : undefined),
  ]
}

function fact(field, label, value) {
  const state = valueState(value)
  const text = state === "missing" ? MISSING_TEXT : state === "null" ? NULL_TEXT : showValue(value)
  return { field, label, value: state === "missing" ? undefined : value, state, text }
}

/** 退出码 16 的解释按 data.reason 分;别的不解释。 */
function timeoutKindOf(raw) {
  if (raw === "client_timeout" || raw === "host_timeout" || raw === "canceled") return raw
  return "other"
}

function describeReason(d) {
  const raw = d && d.reason != null ? d.reason : null
  const zh = sandboxReasonZh(raw)
  return { raw, zh, known: zh !== null }
}

function describeRisks(list) {
  if (!Array.isArray(list)) return []
  return list.filter((x) => typeof x === "string").map((label) => ({ label, known: SANDBOX_RISK_LABELS.includes(label) }))
}

/** spawn 报错的人话。ENOENT 那条的解释器路径由调用方放进 proc.python(读自 /api/sandbox/status,不是事件);没给就只说前半句。 */
function spawnHintOf(p) {
  const code = String(p.spawnError).trim()
  if (code.includes("ENOENT")) {
    return typeof p.python === "string" && p.python ? `找不到 Python 解释器(${p.python})` : "找不到 Python 解释器"
  }
  if (code.includes("ENAMETOOLONG")) return "命令行太长,多半是参数太长"
  return `系统报错 ${code}`
}

function schemaText(v) {
  if (v === undefined) return "(没有 schema 字段)"
  return typeof v === "string" ? v : JSON.stringify(v)
}

function fieldObj(v) {
  return v && typeof v === "object" && !Array.isArray(v) ? v : null
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff
}

function lastLineOf(state, pred) {
  for (let i = state.lines.length - 1; i >= 0; i--) if (pred(state.lines[i])) return state.lines[i]
  return null
}

function intOr(v, fallback) {
  return Number.isInteger(v) ? v : fallback
}

/** 只认对象自己的键:免得 "constructor" 这类取值从原型上摸出一个函数来。 */
function lookup(table, key) {
  return typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined
}

function strOr(v, fallback) {
  return typeof v === "string" && v !== "" ? v : fallback
}

function showValue(v) {
  return typeof v === "number" || typeof v === "string" ? String(v) : JSON.stringify(v)
}

function valueState(v) {
  if (v === undefined) return "missing"
  return v === null ? "null" : "present"
}
