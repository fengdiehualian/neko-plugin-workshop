// 「试运行沙箱」的服务状态(二期,方案 9.4 的「数据来源」):面板下方「服务状态」那一块的数据都从这儿来。
// 读 forge 写下的 <ROOT>/sandbox.json,按里面的端口探宿主的三条只读路由,按里面的进程号探进程在不在 ——
// 这些都不是事件:页面上逐行标着出处(拆解 B6)。
//
// 为什么不让 forge 的 status --json 来报(方案缺口 A8):它没有结构化的输出 —— stdout 只有一行 step:"status" 的事件,
// 命令自己的打印全在 stderr;只要 sandbox.json 读得到它就退 0,服务在不在只字不提。所以工坊自己读文件、自己探。
//
// 拆分原则见同目录 README:不导出可变单例。沙箱根、工坊自己的端口都由调用方(wb-studio.mjs)每次传进来:
//   readSandboxStateFile(root, { stat, readFile })                         // 只读 <ROOT>/sandbox.json
//   probeSandboxHost(port, { timeoutMs, maxBytes })                        // 并行探三条路由
//   probeSandboxPid(pid)                                                   // 按进程号探进程在不在
//   sandboxServiceSnapshot(root, { ownPort, timeoutMs, maxBytes, io })     // 上面三样合起来,定出 state
// 每次调用都现读、现探:不缓存、不落盘、不进日志。这个模块不调用 console.*(工坊把控制台接到了 runtime/studio.log 上)。
//
// 几条规矩(改之前先看一遍):
//   1. 探宿主用 node:http 的 http.get,不用 fetch:bun 的 fetch 在设了 HTTP_PROXY 这类代理变量的机器上会把本机回环地址
//      也交给代理(代理没在听就是 ConnectionRefused;加了 proxy: "" 也拦不住),node:http 不读这些变量(拆解 0.2 实测)。
//      forge 在 Python 那边踩过同一个坑(sandbox.py:157-159)。工坊不替用户改环境变量。
//   2. 只发 GET;只带 accept: application/json 一个请求头;不带 Origin(带了 Origin 宿主反而要 CSRF 令牌,sandbox.py:184-187);
//      不跟随重定向(3xx 照实报码);主机写死 127.0.0.1;端口只取自 sandbox.json,而且要是 1 到 65535 的整数、不等于工坊
//      自己监听的端口才去探(等于工坊自己的端口时,那个端口上听的是工坊,不是沙箱服务)。
//   3. 宿主的应答体里什么都有:只取 /health 的 status、/plugins 每一项的插件 id、/plugin/status 每一项的插件 id 和状态
//      (列表、字典两种形状都认;每项里的状态怎么读见 pluginStatusOf —— 形状照上游宿主的源码,不照 forge 的 _plugin_rows:
//      forge 把宿主的状态对象原样打成一串,sandbox.py:1117-1121)。别的字段不取、不拼接、不返回。
//      应答体最多读 maxBytes(默认 256 KB),超了就断开、报「应答太大」。
//   4. 日志文件(log)只把路径报给页面,这个模块不读它的内容;沙箱根里别的文件也不读(只看 config.json 在不在)。
//   5. 按进程号探的时候区分错误码 —— 不能把「抛错了」一律算成「没有」:服务在跑却显示进程不在,就是这么来的。
//      没抛错是有;ESRCH 是没有;EPERM 和别的错误码是「在,但工坊没法核对」,报 null 加一句原因,不报 false。
//   6. 状态从上往下判,先中先得:broken → unprepared → stopped → unknown → running → stale(见 sandboxServiceSnapshot)。
//      状态文件在,不代表服务在(sandbox.py:772-776:等不到 /health 时停掉进程、退 2,但不删 sandbox.json),所以必须探端口。
//   7. 宁可少给(复核意见):状态文件超过 64 KB 不读;单个字符串(状态文件里的路径、时间,宿主应答里的 status、插件 id、
//      状态)最多留 200 个字;宿主应答里的插件最多列 50 条。截过的、没列的都在应答里标出来,页面上照实说,不冒充全文。
//      这些只在内存里过一遍,不是泄露;防的是状态文件被手改、宿主给出一个 250 KB 的字符串或几千个插件时,那一格被撑爆。

import { readFileSync, statSync } from "node:fs"
import { get } from "node:http"
import { join } from "node:path"
import { clipText } from "./sandbox-events.mjs"
import { readSandboxConfig } from "./sandbox-runner.mjs"

/** forge 写在沙箱根里的状态文件名(sandbox.py 的 STATE_FILE)。 */
export const SANDBOX_STATE_FILE = "sandbox.json"
/** 宿主只听本机回环地址(forge 也是往 127.0.0.1 探,sandbox.py:163)。 */
export const SANDBOX_HOST = "127.0.0.1"
/** 三条只读路由(上游 plugin/server/routes/plugins.py:42、:35;forge 的 status 探的也是这三条,sandbox.py:1135-1139)。 */
export const SANDBOX_SERVICE_ROUTES = { health: "/health", plugins: "/plugins", pluginStatus: "/plugin/status" }
/** 每条路由各算各的超时(毫秒)和应答体上限(字节)。三条并行探,最坏各等 3 秒。 */
export const SANDBOX_SERVICE_TIMEOUT_MS = 3000
export const SANDBOX_SERVICE_MAX_BYTES = 256 * 1024

// 「宁可少给」的三个数(规矩 7)。不导出:页面上写着的「200 字」要和 TEXT_MAX 对得上,由端到端用例拿真值核
/** 状态文件的上限(字节)。forge 写的那一份一般只有几百个字节(sandbox.py:136-137);超过多半是被手改过或者写坏了 */
const STATE_MAX_BYTES = 64 * 1024
/** 单个字符串最多留这么多个字:超了留前面这么多再加「…」 */
const TEXT_MAX = 200
/** 宿主应答里的插件最多列这么多条 */
const ROWS_MAX = 50

const NOT_JSON = "应答不是 JSON"
const PID_NOTE_MISSING = "状态文件里没有 pid"
const PID_NOTE_NOT_INT = "状态文件里的 pid 不是整数"
const PID_NOTE_EPERM = "工坊没有权限核对它"
/** 自己造的超时错误用的错误码(http 请求自己不会给这个码)。 */
const TIMEOUT_CODE = "SB_TIMEOUT"

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** 错误里给人看的那一小段:只带错误码,不带系统给的整句(有的带着文件路径)。 */
function errCode(e) {
  const code = e && e.code
  return typeof code === "string" && code ? code : "未知错误"
}

/** 文件在、却读不出来时原因怎么说:没权限是一种,别的是「读的时候出错」加错误码。不带文件内容。
 *  (读的时候文件已经没了不算在这儿:那按「没有这个文件」走,见 readSandboxStateFile) */
function readWhy(e) {
  const code = e && e.code
  if (code === "EACCES" || code === "EPERM") return "没有权限读这个文件(" + code + ")"
  return "读的时候出错(" + errCode(e) + ")"
}

/** 截到 TEXT_MAX 个字(emoji 不切成半个,和卡片里的截法是同一份 clipText):返回 { text, cut },cut 说明截没截过。
 *  不是字符串的一律当没有(给回 null),绝不原样往外带:宿主应答里的 status 要是对象、数组,整份带出去就是把工坊说过
 *  不取的别的字段也带了出去(最多 256 KB)。所以这个函数只有「字符串截一刀」和「不是字符串就是 null」两种结果。 */
function clipOne(v) {
  if (typeof v !== "string") return { text: null, cut: false }
  const text = clipText(v, TEXT_MAX)
  return { text, cut: text !== v }
}

// ---------------------------------------------------------------- 状态文件

/** 读 <ROOT>/sandbox.json(forge 的 cmd_serve、cmd_start 写,sandbox.py:739-741、:768-770;试运行顺带起宿主时也写同一组,:1665-1667)。
 *  返回 { exists, broken, kind, file, cut }:
 *    文件不在:exists=false、broken 是空串、file 是 null(forge 的 load_state 也当「没有这个文件」:名字对却是文件夹的同样算)。
 *    读得出:exists=true,file 是那七个键(started_at 在应答里叫 startedAt):pid、port 要是数,其余要是字符串,读不到的键、
 *      类型不对的键都是 null;字符串超过 200 个字的留前 200 个加「…」,cut 里写着哪几个键被截过。
 *    文件在却读不动:broken 里是一句原因,file 是 null,kind 是哪一种 ——
 *      tooBig     超过 64 KB,工坊没有读它(别说 forge 也读不动:没读过,不知道)
 *      badJson    内容不是合法的 JSON(空文件也是)
 *      notObject  最外层不是一个 JSON 对象
 *      readError  在,但读不出来(没权限、被占着)
 *      statError  连它在不在都没法确认(exists 是 null);别的时候 exists 是真或假
 *    forge 的 stop 读的是同一个文件、代码上不接异常:badJson、notObject 这两种它也读不动(未捕获异常、退 1、不发事件行,
 *    亲跑 2026-12-07,见拆解 E 的 P2-14),readError 多半也是(没亲跑);tooBig 不一定 —— 工坊没读过,不知道。页面按 tooBig、statError、其余这三种分三句说。
 *  io 只给测试用:换成会抛错的 stat / readFile,造出「读的时候文件正好被 forge 删了」「在、但没权限读」这两种现场造不出来的情形。
 *  只读,不写这个文件。 */
export function readSandboxStateFile(root, io = {}) {
  const stat = io.stat || statSync
  const readFile = io.readFile || readFileSync
  const file = join(root, SANDBOX_STATE_FILE)
  const none = () => ({ exists: false, broken: "", kind: "", file: null, cut: [] })
  let info
  try {
    info = stat(file)
  } catch (e) {
    const code = e && e.code
    // 没有这个文件(连它所在的文件夹都没有)就是没有;别的错误码说不准它在不在,照实说
    if (code === "ENOENT" || code === "ENOTDIR") return none()
    return { exists: null, broken: "没法确认它在不在(" + errCode(e) + ")", kind: "statError", file: null, cut: [] }
  }
  if (!info.isFile()) return none()
  if (info.size > STATE_MAX_BYTES) {
    return { exists: true, broken: "文件太大(超过 " + STATE_MAX_BYTES / 1024 + " KB)", kind: "tooBig", file: null, cut: [] }
  }
  let text
  try {
    text = readFile(file, "utf8")
  } catch (e) {
    // 刚才还在、读的时候已经没了(多半是 forge 的 stop 正好把它删了;ENOTDIR 是它所在的那段路径已经不是文件夹了):
    // 按「没有这个文件」走,不说成读不动。别的错误码照旧是读不动
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return none()
    return { exists: true, broken: readWhy(e), kind: "readError", file: null, cut: [] }
  }
  let doc
  try {
    doc = JSON.parse(stripBom(text))
  } catch {
    return { exists: true, broken: "内容不是合法的 JSON", kind: "badJson", file: null, cut: [] }
  }
  if (!isPlainObject(doc)) return { exists: true, broken: "最外层不是一个 JSON 对象", kind: "notObject", file: null, cut: [] }
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null)
  const cut = []
  const str = (key, v) => {
    if (typeof v !== "string") return null
    const c = clipOne(v)
    if (c.cut) cut.push(key)
    return c.text
  }
  return {
    exists: true,
    broken: "",
    kind: "",
    file: {
      pid: num(doc.pid),
      port: num(doc.port),
      repo: str("repo", doc.repo),
      log: str("log", doc.log),
      mode: str("mode", doc.mode),
      startedAt: str("startedAt", doc.started_at),
      root: str("root", doc.root),
    },
    cut,
  }
}

// ---------------------------------------------------------------- 按进程号探

/** 这个进程号上有没有进程(process.kill(pid, 0):只核对在不在,不发任何信号)。
 *  pidAlive 三个值:没抛错 → true;抛的是 ESRCH(没有这个进程)→ false;pid 不是正整数、抛的是 EPERM 或别的错误码 → null,
 *  原因写进 pidNote(探得到、探不到都是空串)。只说明这个进程号上有进程,不核对它是不是沙箱服务。 */
export function probeSandboxPid(pid) {
  if (pid === null || pid === undefined) return { pidAlive: null, pidNote: PID_NOTE_MISSING }
  // 0 和负数在 Windows 上不报错(kill(0, 0) 不是「探 0 号进程」),先挡掉
  if (!Number.isInteger(pid) || pid <= 0) return { pidAlive: null, pidNote: PID_NOTE_NOT_INT }
  try {
    process.kill(pid, 0)
    return { pidAlive: true, pidNote: "" }
  } catch (e) {
    const code = e && e.code
    if (code === "ESRCH") return { pidAlive: false, pidNote: "" }
    if (code === "EPERM") return { pidAlive: null, pidNote: PID_NOTE_EPERM }
    // 别的错误码(比如进程号大得系统不收):只说核对时出了什么错。「没法判断」由页面说,这儿不重复
    return { pidAlive: null, pidNote: "核对时出错(" + errCode(e) + ")" }
  }
}

// ---------------------------------------------------------------- 按端口探宿主

function tooBigText(maxBytes) {
  return "应答太大(超过 " + maxBytes / 1024 + " KB)"
}

function timeoutText(timeoutMs) {
  return "超时(" + timeoutMs / 1000 + " 秒)"
}

/** 发一条 GET,把应答读成 JSON。不跟随重定向、不带 Origin;只带 accept 一个请求头。
 *  返回 { code, error, body, ms }:code 是 HTTP 码(连不上、超时是 null);error 是空串或一句原因;body 是解析出来的 JSON
 *  (读不到是 null);ms 是这一条从发出到读完的毫秒数。永远 resolve,不抛。
 *  正文没读完的三种结局都要在给定的超时内回来,原因各说各的:
 *    连接被掐断        应答没读完(<错误码>)      —— res 的 error(bun 1.4.2 / Windows 亲跑是 ECONNRESET)
 *    连接断了、不发 error   应答没读完(连接断了)  —— 有的运行时只发 close,不发 error(先到的那个说了算)
 *    应答头到了、正文挂着  超时(<给定的秒数>)    —— 定时器到点把请求拆掉 */
function httpGetJson(port, path, timeoutMs, maxBytes) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    let settled = false
    let ended = false
    let timer = null
    const finish = (code, error, body) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, error, body, ms: Date.now() - startedAt })
    }
    const req = get(
      { host: SANDBOX_HOST, port, path, method: "GET", agent: false, headers: { accept: "application/json" } },
      (res) => {
        const code = res.statusCode
        // 应答头里就写明了太大:不读正文,直接断开
        const declared = Number(res.headers["content-length"])
        if (Number.isFinite(declared) && declared > maxBytes) {
          req.destroy()
          finish(code, tooBigText(maxBytes), null)
          return
        }
        const chunks = []
        let size = 0
        res.on("data", (chunk) => {
          if (settled) return
          size += chunk.length
          if (size > maxBytes) {
            chunks.length = 0
            req.destroy()
            finish(code, tooBigText(maxBytes), null)
            return
          }
          chunks.push(chunk)
        })
        res.on("end", () => {
          ended = true
          if (settled) return
          let body = null
          let error = ""
          try {
            body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          } catch {
            error = NOT_JSON
          }
          chunks.length = 0
          finish(code, error, body)
        })
        res.on("error", (e) => {
          if (!settled) finish(code, "应答没读完(" + errCode(e) + ")", null)
        })
        // 连接断了、正文没读完时有的运行时不发 error 只发 close
        res.on("close", () => {
          if (!settled && !ended) finish(code, "应答没读完(连接断了)", null)
        })
      },
    )
    req.on("error", (e) => {
      if (settled) return
      const code = e && e.code
      finish(null, code === TIMEOUT_CODE ? timeoutText(timeoutMs) : "连不上(" + errCode(e) + ")", null)
    })
    timer = setTimeout(() => {
      const e = new Error("timeout")
      e.code = TIMEOUT_CODE
      req.destroy(e)
    }, timeoutMs)
  })
}

/** 一项的插件 id:plugin_id 或 id(照 forge 的读法先找 plugin_id),要是非空的字符串;没有是 null。 */
function pluginIdOf(it) {
  for (const k of ["plugin_id", "id"]) {
    const v = it[k]
    if (typeof v === "string" && v) return v
  }
  return null
}

/** 一项的状态;没有是 null。这一项本身是字符串时就拿它当状态;是对象时:
 *  · status 自己是一个对象 → 只往下看这一层、只取它里面那个非空的字符串 status,不展开别的字段。真宿主(沙箱里的 N.E.K.O)
 *    的 /plugin/status 就是这个样子:plugins 是字典,每一项是 {plugin_id, status: {status: "running" | "stopped" | "crashed", …},
 *    updated_at, source}(plugin/core/status.py:46-56、:79-85;整项原样出现在应答里,plugin/server/application/plugins/query_service.py:882-896)。
 *    早先只认字符串,真宿主上一项都读不出、页面上却写成宿主「没写」(二期真跑记录 runs2/07-服务状态);
 *    forge 的 _plugin_rows 则把整个对象 str() 成「{'status': 'running'}」(sandbox.py:1117-1121),工坊不照它读。
 *  · status 是非空的字符串 → 取它(/plugins 的项里宿主写的就是字符串);
 *  · 都不是 → 再找 state、runtime_load_state 里第一个非空的字符串(forge 的读法也认这两个键,sandbox.py:1112)。 */
function pluginStatusOf(it) {
  if (typeof it === "string") return it || null
  if (!isPlainObject(it)) return null
  const inner = it.status
  if (isPlainObject(inner) && typeof inner.status === "string" && inner.status) return inner.status
  for (const k of ["status", "state", "runtime_load_state"]) {
    const v = it[k]
    if (typeof v === "string" && v) return v
  }
  return null
}

/** 应答体 → 每项 { id, status }(id 照 forge 的 _plugin_rows 先找 plugin_id、再找 id;状态见 pluginStatusOf;这一步不截、不限条数,
 *  由 probeSandboxHost 收口):plugins 是列表时每项是对象才算;是字典时键是插件 id、值是对象(从里面取状态)或字符串(它就是状态)。
 *  应答体里没有 plugins、或者它既不是列表也不是字典 → null。 */
function pluginRows(body) {
  if (!isPlainObject(body)) return null
  const list = body.plugins
  const rows = []
  if (Array.isArray(list)) {
    for (const it of list) {
      if (!isPlainObject(it)) continue
      const id = pluginIdOf(it)
      if (id !== null) rows.push({ id, status: pluginStatusOf(it) })
    }
    return rows
  }
  if (isPlainObject(list)) {
    for (const id of Object.keys(list)) rows.push({ id, status: pluginStatusOf(list[id]) })
    return rows
  }
  return null
}

/** 最多列 ROWS_MAX 条,每条的 id、status 截到 200 个字。返回 { list, more, idCut, cut }:more 是没列出来的条数;
 *  idCut 说明有没有哪条的插件 id 被截过,cut 说明 id 或状态有没有被截过。 */
function clipRows(rows) {
  let idCut = false
  let cut = false
  const list = rows.slice(0, ROWS_MAX).map((r) => {
    const id = clipOne(r.id)
    const status = clipOne(r.status)
    idCut = idCut || id.cut
    cut = cut || id.cut || status.cut
    return { id: id.text, status: status.text }
  })
  return { list, more: Math.max(0, rows.length - ROWS_MAX), idCut, cut }
}

/** 并行探三条只读路由,各算各的超时。返回 { health, plugins, pluginStatus }:
 *  health        { code, error, status, ms, cut }     status 是 /health 应答里 status 是字符串时取它,否则 null
 *  plugins       { code, error, ids, more, cut }      ids 是每一项的插件 id(照应答里的先后,最多 50 条);应答里没有列表是 null
 *  pluginStatus  { code, error, items, more, cut }    items 是 [{ id, status }](最多 50 条);应答里没有列表是 null
 *  code 是 HTTP 码(连不上、超时是 null);error 是空串或一句原因(连不上(ECONNREFUSED)、超时(3 秒)、应答不是 JSON、
 *  应答太大(超过 256 KB)、应答没读完(…))。没取到值的原因在 error 里时,值是 null。
 *  字符串截到 200 个字时 cut 是真;超过 50 条时 more 是没列的条数(没截、没多的是 false、0)。port 不合法时三条都不去探。 */
export async function probeSandboxHost(port, { timeoutMs = SANDBOX_SERVICE_TIMEOUT_MS, maxBytes = SANDBOX_SERVICE_MAX_BYTES } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    const why = "端口不合法,没去探"
    return {
      health: { code: null, error: why, status: null, ms: 0, cut: false },
      plugins: { code: null, error: why, ids: null, more: 0, cut: false },
      pluginStatus: { code: null, error: why, items: null, more: 0, cut: false },
    }
  }
  const t = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : SANDBOX_SERVICE_TIMEOUT_MS
  const cap = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : SANDBOX_SERVICE_MAX_BYTES
  const one = (path) => httpGetJson(port, path, t, cap)
  const [health, plugins, pluginStatus] = await Promise.all([
    one(SANDBOX_SERVICE_ROUTES.health),
    one(SANDBOX_SERVICE_ROUTES.plugins),
    one(SANDBOX_SERVICE_ROUTES.pluginStatus),
  ])
  // /health 的 status 只认字符串:数字、真假值、对象、数组都是 null(不是「截一下」—— 对象整份带出去就绕开了「别的字段不取」)
  const hs = isPlainObject(health.body) && typeof health.body.status === "string" ? clipOne(health.body.status) : { text: null, cut: false }
  const idRows = pluginRows(plugins.body)
  const stRows = pluginRows(pluginStatus.body)
  const idClipped = idRows === null ? null : clipRows(idRows)
  const stClipped = stRows === null ? null : clipRows(stRows)
  return {
    health: { code: health.code, error: health.error, status: hs.text, ms: health.ms, cut: hs.cut },
    plugins: {
      // /plugins 只取插件 id:状态截没截过和这一条无关,只看 id
      code: plugins.code, error: plugins.error,
      ids: idClipped === null ? null : idClipped.list.map((r) => r.id),
      more: idClipped === null ? 0 : idClipped.more,
      cut: idClipped === null ? false : idClipped.idCut,
    },
    pluginStatus: {
      code: pluginStatus.code, error: pluginStatus.error,
      items: stClipped === null ? null : stClipped.list,
      more: stClipped === null ? 0 : stClipped.more,
      cut: stClipped === null ? false : stClipped.cut,
    },
  }
}

// ---------------------------------------------------------------- 合起来:定状态

/** 服务状态的一份快照:readSandboxStateFile、probeSandboxPid、probeSandboxHost 合起来,按先后定出 state(先中先得):
 *    broken      sandbox.json 在,但读不动(或太大没读、或没法确认它在不在)
 *    unprepared  沙箱根里没有 config.json(沙箱还没建立)
 *    stopped     没有 sandbox.json
 *    unknown     端口不是 1 到 65535 的整数,或等于工坊自己的端口(不去探)
 *    running     /health 回 200
 *    stale       有 sandbox.json,/health 不是 200(连不上、超时、别的码)
 *  返回 { state, rootHasConfig, file, fileCut, fileBroken, fileKind, pidAlive, pidNote, probe, checkedAt, note }:file 没有时是 null;
 *  fileCut 是 file 里被截过的键名(没截过是空数组);fileBroken 是读不动的原因、fileKind 是哪一种(都只在 broken 时有内容);
 *  probe 只有真去探了才有(health 回 200 与否都算探过),别的时候是 null;checkedAt 是去探那一刻的工坊时钟(毫秒),没探是 0;
 *  note 只在「没法判断」时有内容(端口为什么不能探),别的时候是空串。io 只给测试用(原样交给 readSandboxStateFile)。 */
export async function sandboxServiceSnapshot(root, { ownPort = null, timeoutMs = SANDBOX_SERVICE_TIMEOUT_MS, maxBytes = SANDBOX_SERVICE_MAX_BYTES, io = {} } = {}) {
  const base = { state: "stopped", rootHasConfig: false, file: null, fileCut: [], fileBroken: "", fileKind: "", pidAlive: null, pidNote: "", probe: null, checkedAt: 0, note: "" }
  const st = readSandboxStateFile(root, io)
  const rootHasConfig = readSandboxConfig(root).exists
  if (st.broken) return { ...base, state: "broken", rootHasConfig, fileBroken: st.broken, fileKind: st.kind }
  if (!rootHasConfig) return { ...base, state: "unprepared" }
  if (!st.file) return { ...base, state: "stopped", rootHasConfig: true }
  const file = st.file
  const pid = probeSandboxPid(file.pid)
  const port = file.port
  const portOk = Number.isInteger(port) && port >= 1 && port <= 65535
  // 工坊自己的端口(调用方给成数或者数字串都认);没给就不比
  const own = ownPort === null || ownPort === undefined ? NaN : Number(ownPort)
  const isOwnPort = Number.isInteger(own) && own === port
  if (!portOk || isOwnPort) {
    const note = !portOk
      ? (port === null ? "状态文件里没有端口(或者它不是一个数),工坊没法去探。" : "状态文件里的端口不是 1 到 65535 的整数,工坊没法去探。")
      : "状态文件里的端口和工坊自己的端口相同:那个端口上听的是工坊,不是沙箱服务,工坊没有去探。"
    return { ...base, state: "unknown", rootHasConfig: true, file, fileCut: st.cut, pidAlive: pid.pidAlive, pidNote: pid.pidNote, note }
  }
  const probe = await probeSandboxHost(port, { timeoutMs, maxBytes })
  return {
    state: probe.health.code === 200 ? "running" : "stale",
    rootHasConfig: true,
    file,
    fileCut: st.cut,
    fileBroken: "",
    fileKind: "",
    pidAlive: pid.pidAlive,
    pidNote: pid.pidNote,
    probe,
    checkedAt: Date.now(),
    note: "",
  }
}
