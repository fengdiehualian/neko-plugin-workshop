// 「试运行沙箱」的参数预设(二期,方案 9.3):按「插件 + 入口」存几套参数模板(名字 + 参数 JSON 原文)。
//
// 拆分原则见同目录 README:不导出可变单例。预设文件放在哪儿由调用方(wb-studio.mjs)定,每次调用传进来:
//   readSandboxPresetsFile(file)                        // 只读:整份文件读成记录;不建文件、不抛错
//   listSandboxPresets(file, pluginRef, entry)          // 列出这一对「插件 + 入口」的预设
//   saveSandboxPreset(file, input)                      // 存一套;input 带 id 是改已有的那套
//   deleteSandboxPreset(file, id)                       // 删一套
// 每个函数末尾都可以再传一个 io:只给测试用(把某一步文件操作换成会抛错的、换时钟),正式接线不要传,
// 和 runner 给摘要函数留 ctx.digest 是同一种做法。
//
// 这是二期里唯一按方案明文把参数值落盘的地方:runtime/sandbox-presets.json,明文(界面上常驻一句提醒,三处文档里都写着)。
// 所以这儿有几条硬规矩,改这个模块之前先看一遍:
//   1. 记录只按白名单的键生成(id、pluginRef、pluginId、entry、name、argsText、createdAt、updatedAt)。请求里别的键
//      (最长等待、--yes、确认许可、沙箱根、脚本路径、解释器路径这些)一律丢掉,不进文件。
//   2. 写文件只走 writeDoc 的三步:先写同目录下的 .tmp,再改名成正式文件,最后回读核对;任何一步失败都先删掉自己写出来的
//      .tmp、再返回失败。不用 util.mjs 的 writeJsonAtomic:它写失败只在控制台说一句、不把失败交给调用方,还会留下含参数值的 .tmp。
//   3. 这个模块不调用 console.*(工坊把控制台接到了 runtime/studio.log 上):参数值和预设名字不进任何日志。
//      给人看的错误里不带文件内容,也不带参数原文(文件读不动的原因里 schema 的值最多带 40 个字;参数不合规则只回一句固定的话)。
//   4. 读、改、写在一次同步调用里做完,中间不等任何东西:两次挨得很近的保存不会互相覆盖
//      (异步写法里两个请求各读到旧内容,后写的盖掉先写的)。别把这个文件里的函数改成 async。
//   5. 文件读不动(不是 JSON、形状不对、太大)时不去改它:按「没有预设」处理,原因告诉页面,保存和删除都回 400。

import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname } from "node:path"
import { ENTRY_ID_RE, PLUGIN_ID_RE, WS_DIR_RE, normalizeSandboxArgs } from "./sandbox-runner.mjs"
import { PROJECT_SLUG_RE } from "./projects.mjs"

/** 预设名字去掉首尾空白后最多几个字(页面上名字框的 maxlength 是同一个数)。方案没给,是拆解定的。 */
export const PRESET_NAME_MAX = 40
/** 每一对「插件 + 入口」最多几套、全部加起来最多几套。方案没给,是拆解定的。 */
export const PRESETS_PER_TARGET = 10
export const PRESETS_TOTAL = 50
/** 预设文件超过这么多字节就当读不动。每套的参数最多 8 KiB,50 套连名字这些杂项也到不了这个数,到了就是文件被人改过。
 *  写回之前也拿它卡一道:别写出一个自己都读不动的文件(读不动就存不了也删不了,只能手改)。 */
export const PRESETS_FILE_MAX_BYTES = 512 * 1024
/** 一条记录的 id:sp_ 加 12 位(base64url 的字母表) */
export const PRESET_ID_RE = /^sp_[A-Za-z0-9_-]{12}$/

/** 正式接线用的文件操作。测试用 io 入口换掉其中的几步。 */
const REAL_IO = {
  exists: (p) => existsSync(p),
  read: (p) => readFileSync(p, "utf8"),
  size: (p) => statSync(p).size,
  mkdir: (p) => mkdirSync(p, { recursive: true }),
  // 独占创建(flag: wx):目标 .tmp 已存在时抛 EEXIST,绝不覆盖别人的文件
  write: (p, text) => writeFileSync(p, text, { encoding: "utf8", flag: "wx" }),
  rename: (from, to) => renameSync(from, to),
  remove: (p) => rmSync(p, { force: true }),
  now: () => Date.now(),
}
const ioOf = (io) => ({ ...REAL_IO, ...(io || {}) })
const KB = PRESETS_FILE_MAX_BYTES / 1024

const REF_USAGE = "插件要写成 ws:<工作区目录名>、ext:<已关联项目标识> 或 sb:<插件 id>。"
const ENTRY_BAD = "入口 id 不合法:只能用文字、数字、下划线、点和短横线,最长 128 个字符,开头不能是短横线。"
const NO_SUCH = "没有这套预设(可能已经被删了)。刷新页面再看。"
const TOO_BIG = `预设文件要超过 ${KB} KB 了,这一套存不下:先删几套不用的再存。`
// 参数不合规则时接口只回这一句固定的话,不把 normalizeSandboxArgs 的原话转出去:那一句里带着 JSON 解析器回显的一小段
// 参数原文(比如 Unexpected identifier "…" 后面就是值),不该进应答。页面保存之前先用自己的校验说过详细原因了。
const ARGS_BAD = "参数不合规则:要是 JSON 对象(最外层是花括号,不能是数组或 null),UTF-8 不超过 8 KiB。"
const ARGS_TYPE_BAD = "参数原文(argsText)要是字符串:参数框里写的是什么就原样传什么;不带参数就传空串。"
/** 看不出字来的字符:Unicode 类别 C(控制、格式、私用、未分配),加五个类别不是 C、却什么都显示不出来的填充符。
 *  按类别判,不手写范围 —— 手写的总会漏(韩文填充符、盲文空格这些,名字框里粘贴就到得了,下拉里会多出一枚空白的选项)。
 *  连零宽连接符(U+200D,类别 C)也拦:用拼出来的 emoji 当不了名字,宁可不给。 */
const NAME_UNSEEN_RE = /[\p{gc=C}\u115F\u1160\u2800\u3164\uFFA0]/u
/** 同一组字符,带 g 的:整串都换掉用这一条(.test() 用上面那条:带 g 的 .test() 记着上次的位置,不能混用) */
const NAME_UNSEEN_ALL_RE = new RegExp(NAME_UNSEEN_RE.source, "gu")
const NAME_UNSEEN_BAD = "预设名字里不能有换行、制表这类控制字符,也不能有看不见的零宽字符,换一个名字。"
/** 看得见的字:不是上面那些,也不是空白(类别 Z)和组合符号(类别 M)。名字里至少要有一个 */
const NAME_BLANK_RE = /[\p{gc=C}\p{gc=Z}\p{gc=M}\u115F\u1160\u2800\u3164\uFFA0]/u
const NAME_BLANK_BAD = "预设名字里一个看得见的字都没有,换一个名字。"
/** 页面下拉第一项的名字:预设不能叫这个(叫了这个,下拉里分不清是「不选」还是一套预设) */
const NAME_PLACEHOLDER = "（不选）"
const NAME_PLACEHOLDER_BAD = `「${NAME_PLACEHOLDER}」是下拉第一项的名字,预设不能叫这个,换一个名字。`

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** pluginRef 的形状,和试运行是同一个规则(sandbox-runner.mjs 的 resolvePluginTarget)。只看形状,不去看插件现在在不在:
 *  预设按「插件 + 入口」存,插件目录改了名,旧预设成了孤儿,不清理、不显示。合法时返回空串。 */
function pluginRefError(raw) {
  if (typeof raw !== "string") return REF_USAGE
  const at = raw.indexOf(":")
  if (at < 0) return REF_USAGE
  const kind = raw.slice(0, at), key = raw.slice(at + 1)
  const shown = key.length > 64 ? `${key.slice(0, 64)}…` : (key || "(空)")
  if (kind === "ws") return (WS_DIR_RE.test(key) && key !== "." && key !== "..") ? "" : `工作区目录名不合法:${shown}。`
  if (kind === "ext") return PROJECT_SLUG_RE.test(key) ? "" : `已关联项目标识不合法:${shown}。`
  if (kind === "sb") return PLUGIN_ID_RE.test(key) ? "" : `插件 id 不合法:${shown}。`
  return REF_USAGE
}

/** 入口 id 的形状,和试运行是同一个规则(sandbox-runner.mjs 的 validateEntry)。合法时返回空串。 */
function entryError(entry) {
  if (typeof entry !== "string" || !ENTRY_ID_RE.test(entry) || entry.startsWith("-")) return ENTRY_BAD
  return ""
}

function pluginIdError(v) {
  return (typeof v === "string" && PLUGIN_ID_RE.test(v)) ? "" : "插件 id 不合法。"
}

/** 名字合不合规矩,只看名字本身:去掉首尾空白不是空的,里面没有看不出字来的字符,至少有一个看得见的字,也不叫「（不选）」。
 *  存的时候和读文件的时候是同一条:手改进文件的空白名字,照样当格式不对的跳过(不让下拉里出现一枚空白的选项)。
 *  「（不选）」比的是去掉首尾空白之后的:存的时候这样的名字是拒的(存下来的是去掉首尾空白的名字,所以面板自己存不出这一种),
 *  只有手改文件才写得进来 —— 读的时候不拒,列出来就和下拉第一项长得一样,正是这条规矩要防的混淆。别的名字的首尾空白照旧留着,不动 */
function nameOk(name) {
  return typeof name === "string" && name.trim() !== "" && name.trim() !== NAME_PLACEHOLDER
    && !NAME_UNSEEN_RE.test(name) && [...name].some((ch) => !NAME_BLANK_RE.test(ch))
}

/** 一条记录的格式对不对:只看形状(每个键的类型,插件引用、入口 id 的形状,名字合不合规矩)。参数现在还是不是 JSON 对象不在这儿看,
 *  那是 argsOk 的事 —— 规则以后变了,老的预设照样列得出来。 */
function isPresetRecord(v) {
  return isPlainObject(v)
    && typeof v.id === "string" && PRESET_ID_RE.test(v.id)
    && typeof v.pluginRef === "string" && pluginRefError(v.pluginRef) === ""
    && typeof v.pluginId === "string" && PLUGIN_ID_RE.test(v.pluginId)
    && typeof v.entry === "string" && entryError(v.entry) === ""
    && nameOk(v.name)
    && typeof v.argsText === "string"
    && typeof v.createdAt === "number" && Number.isFinite(v.createdAt)
    && typeof v.updatedAt === "number" && Number.isFinite(v.updatedAt)
}

const sameTarget = (a, pluginRef, entry) => a.pluginRef === pluginRef && a.entry === entry
const brokenText = (reason) => `预设文件读不动:${reason}。面板没有改它;把它改好或删掉以后再点「🔄 刷新」。`

// ---------------------------------------------------------------- 读

/** 文件里 schema 的值怎么说给人听:没有这个键、是数,照实说;是字符串,带上引号、最多 40 个字;别的只说是什么。
 *  不多带文件里的内容(字符串里看不出字来的字符,和名字同一条规矩,换成问号)。 */
function schemaSay(v) {
  if (v === undefined) return "没有这个键"
  if (typeof v === "number") return Number.isFinite(v) ? `是 ${v}` : "不是一个正常的数"
  if (typeof v === "string") {
    const shown = v.replace(NAME_UNSEEN_ALL_RE, "?")
    return `是 "${shown.length > 40 ? shown.slice(0, 40) + "…" : shown}"`
  }
  if (v === null) return "是 null"
  if (Array.isArray(v)) return "是一个数组"
  if (typeof v === "boolean") return `是 ${v}`
  return "是一个对象"
}

/** 文件文本 → 一份预设。开头的 BOM 去掉(有的记事本存 UTF-8 会带上它)。读得动时 doc 是解析出来的对象,
 *  skipped 是 items 里格式不对的有几条;读不动时 error 是一句原因(不带文件内容)。 */
function parseDoc(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  if (Buffer.byteLength(src, "utf8") > PRESETS_FILE_MAX_BYTES) return { ok: false, error: `文件太大(超过 ${KB} KB)` }
  let doc
  try { doc = JSON.parse(src) } catch { return { ok: false, error: "内容不是合法的 JSON" } }
  if (!isPlainObject(doc)) return { ok: false, error: "最外层不是一个对象(要形如 {\"schema\": 1, \"items\": […]})" }
  if (doc.schema !== 1) return { ok: false, error: `schema 不是 1(${schemaSay(doc.schema)})` }
  if (!Array.isArray(doc.items)) return { ok: false, error: "items 不是数组" }
  return { ok: true, doc, skipped: doc.items.filter((x) => !isPresetRecord(x)).length }
}

/** 读预设文件。文件不存在当空(不建文件);太大就不再往下读。 */
function readDoc(file, io) {
  if (!io.exists(file)) return { ok: true, doc: { schema: 1, items: [] }, skipped: 0 }
  let text
  try {
    if (io.size(file) > PRESETS_FILE_MAX_BYTES) return { ok: false, error: `文件太大(超过 ${KB} KB)` }
    text = io.read(file)
  } catch (e) {
    return { ok: false, error: `读不出来:${e.message}` }
  }
  return parseDoc(text)
}

/** 给页面的那一条:只有 id、name、argsText、argsOk、createdAt、updatedAt 这六个键,先后就按这个样子钉住。
 *  插件和入口不给(应答就是按那一对查出来的,页面自己知道)。argsOk 是假表示这套的参数现在不是 JSON 对象(比如规则变了):
 *  页面照常列出来、能选中、能删,只是不把它填进参数框(主会话裁定:不可选就删不掉)—— 这时 argsText 给空串,
 *  原文页面用不上,就不给它(它可能是一段带着参数值的文字)。 */
function publicItem(rec) {
  const argsOk = normalizeSandboxArgs(rec.argsText).ok
  return {
    id: rec.id, name: rec.name, argsText: argsOk ? rec.argsText : "", argsOk,
    createdAt: rec.createdAt, updatedAt: rec.updatedAt,
  }
}

/** 只读:整份文件读成记录。文件不存在当空;items 是格式对的那几条(原样);skipped 是格式不对的有几条。
 *  读不动返回 { ok: false, error, skipped: 0 },error 是一句原因。不建文件、不抛错。 */
export function readSandboxPresetsFile(file, io) {
  const ops = ioOf(io)
  const r = readDoc(file, ops)
  if (!r.ok) return { ok: false, error: r.error, skipped: 0 }
  return { ok: true, items: r.doc.items.filter(isPresetRecord), skipped: r.skipped }
}

/** 列出这一对「插件 + 入口」的预设,按存入先后。
 *  参数的形状不合规则 → { ok: false, status: 400, error }。
 *  读得到 → { ok: true, items: [公开的六键], broken: "", skipped };读不动不算失败 → items 是空的,broken 里是原因
 *  (面板按「没有预设」处理并出声,不去改这个文件)。 */
export function listSandboxPresets(file, pluginRef, entry, io) {
  const ops = ioOf(io)
  const bad = pluginRefError(pluginRef) || entryError(entry)
  if (bad) return { ok: false, status: 400, error: bad }
  const r = readDoc(file, ops)
  if (!r.ok) return { ok: true, items: [], broken: r.error, skipped: 0 }
  const items = r.doc.items.filter((x) => isPresetRecord(x) && sameTarget(x, pluginRef, entry))
  return { ok: true, items: items.map(publicItem), broken: "", skipped: r.skipped }
}

// ---------------------------------------------------------------- 写

/** 删掉面板自己写出来的 .tmp。删得掉返回空串;删不掉返回一句说明,带着它的路径(里面有参数值,得让人知道去哪儿删)。 */
function dropTmp(tmp, io) {
  try { io.remove(tmp); return "" } catch (e) { return `面板写出来的临时文件删不掉,请手动删掉它(里面有参数值):${tmp}(${e.message})。` }
}

/** 把整份预设写回去,三步:写 .tmp → 改名成正式文件 → 回读核对(check 拿回读到的记录,说对不对得上)。
 *  任何一步失败都先删掉自己写出来的 .tmp 再返回 { ok: false, status, error }。那个位置上已经存在 .tmp
 *  (文件或文件夹)时直接拒绝:不覆盖它,也不删它;写这一步失败时,只有本次独占创建出来的半截文件才删。 */
function writeDoc(file, doc, io, check) {
  let text
  try { text = JSON.stringify(doc, null, 2) + "\n" } catch (e) { return { ok: false, status: 500, error: `预设没存上:写不出去(${e.message})。` } }
  if (Buffer.byteLength(text, "utf8") > PRESETS_FILE_MAX_BYTES) return { ok: false, status: 400, error: TOO_BIG }
  const tmp = `${file}.tmp`
  const taken = io.exists(tmp)
  try { io.mkdir(dirname(file)) } catch {}
  const occupied = `那个位置已经被别的东西占着,面板没有动它:把 ${basename(tmp)} 改名或删掉以后再试。`
  if (taken) return { ok: false, status: 500, error: `预设没存上:写临时文件失败(目标位置已被占用)。${occupied}` }
  try {
    io.write(tmp, text)
  } catch (e) {
    // 写之前没有它:EEXIST 是检查之后被别的程序占上了(独占创建不会覆盖它),不删;
    // 别的失败(比如磁盘满了)留下来的半截文件是面板这次写的,删掉
    const left = e && e.code === "EEXIST" ? occupied : dropTmp(tmp, io)
    return { ok: false, status: 500, error: `预设没存上:写临时文件失败(${e.message})。${left}` }
  }
  try {
    io.rename(tmp, file)
  } catch (e) {
    // 走到这里说明 .tmp 是本次独占创建成功的,清理它不影响别人的文件
    return { ok: false, status: 500, error: `预设没存上:改名失败(${e.message})。${dropTmp(tmp, io)}` }
  }
  const back = readDoc(file, io)
  if (!back.ok || !check(back.doc.items)) return { ok: false, status: 500, error: "预设没存上:写完回读对不上。请点「🔄 刷新」看一眼再试。" }
  return { ok: true }
}

function newId(items) {
  for (let i = 0; i < 8; i++) {
    const id = `sp_${randomBytes(9).toString("base64url")}`
    if (!items.some((x) => isPlainObject(x) && x.id === id)) return id
  }
  return ""
}

/** 存一套。input = { pluginRef, pluginId, entry, name, argsText, id? },其余的键一律不看。
 *  不带 id 是新建;带 id 是改已有的那套:名字和参数能改,插件和入口跟着那条记录走(请求里换了也不理)。
 *  → { ok: true, item } 或 { ok: false, status, error }:400 名字不合规则或重名、参数不是 JSON 对象或太长、到了上限、
 *  文件读不动;404 id 不在;500 写临时文件、改名失败,或者写完回读对不上。 */
export function saveSandboxPreset(file, input, io) {
  const ops = ioOf(io)
  const req = isPlainObject(input) ? input : {}
  const r = readDoc(file, ops)
  if (!r.ok) return { ok: false, status: 400, error: brokenText(r.error) }
  const items = r.doc.items
  const hasId = req.id !== undefined && req.id !== null && req.id !== ""
  const at = hasId ? items.findIndex((x) => isPresetRecord(x) && x.id === req.id) : -1
  if (hasId && at < 0) return { ok: false, status: 404, error: NO_SUCH }
  const old = at < 0 ? null : items[at]

  const name = typeof req.name === "string" ? req.name.trim() : ""
  if (!name) return { ok: false, status: 400, error: `先给预设起个名字(最多 ${PRESET_NAME_MAX} 个字)。` }
  // 名字里夹着看不出字来的字符(名字全是它也一样;trim 不认其中大部分,上一行拦不住)
  if (NAME_UNSEEN_RE.test(name)) return { ok: false, status: 400, error: NAME_UNSEEN_BAD }
  // 一个看得见的字都没有(只剩组合符号、填充符这些):trim 和上一行都拦不住,单独拦
  if (![...name].some((ch) => !NAME_BLANK_RE.test(ch))) return { ok: false, status: 400, error: NAME_BLANK_BAD }
  if (name.length > PRESET_NAME_MAX) {
    return { ok: false, status: 400, error: `预设名字太长了:最多 ${PRESET_NAME_MAX} 个字(现在是 ${name.length} 个字)。` }
  }
  if (name === NAME_PLACEHOLDER) return { ok: false, status: 400, error: NAME_PLACEHOLDER_BAD }
  // 传了 argsText 就得是字符串:别的类型悄悄当成空参存进去,和调用方想要的对不上
  if (req.argsText !== undefined && typeof req.argsText !== "string") return { ok: false, status: 400, error: ARGS_TYPE_BAD }
  const args = normalizeSandboxArgs(req.argsText)
  if (!args.ok) return { ok: false, status: 400, error: ARGS_BAD }

  let pluginRef, pluginId, entry
  if (old) {
    pluginRef = old.pluginRef; pluginId = old.pluginId; entry = old.entry
  } else {
    const bad = pluginRefError(req.pluginRef) || pluginIdError(req.pluginId) || entryError(req.entry)
    if (bad) return { ok: false, status: 400, error: bad }
    pluginRef = req.pluginRef; pluginId = req.pluginId; entry = req.entry
  }
  const mine = items.filter(isPresetRecord)
  // 重名只看同一对「插件 + 入口」里的;改的那套自己不算
  if (mine.some((x) => x !== old && sameTarget(x, pluginRef, entry) && x.name.trim() === name)) {
    return { ok: false, status: 400, error: `这个入口已经有叫「${name}」的预设了,换一个名字。` }
  }
  if (!old) {
    if (mine.filter((x) => sameTarget(x, pluginRef, entry)).length >= PRESETS_PER_TARGET) {
      return { ok: false, status: 400, error: `这个入口的预设已经有 ${PRESETS_PER_TARGET} 套了,先删一套再存。` }
    }
    if (mine.length >= PRESETS_TOTAL) return { ok: false, status: 400, error: `预设一共已经有 ${PRESETS_TOTAL} 套了,先删一套再存。` }
  }

  const now = ops.now()
  const id = old ? old.id : newId(items)
  if (!id) return { ok: false, status: 500, error: "预设没存上:生成不出预设的编号,再试一次。" }
  // 记录的键的先后就按这一行钉住(id、pluginRef、pluginId、entry、name、argsText、createdAt、updatedAt,一共八个):
  // 新记录照它建;改的那套也按这个先后重建,createdAt 留着
  const rec = { id, pluginRef, pluginId, entry, name, argsText: args.argsText, createdAt: old ? old.createdAt : now, updatedAt: now }
  if (old) items[at] = rec
  else items.push(rec)
  const w = writeDoc(file, { schema: 1, items }, ops, (back) => {
    const got = back.find((x) => isPlainObject(x) && x.id === id)
    return !!got && JSON.stringify(got) === JSON.stringify(rec)
  })
  return w.ok ? { ok: true, item: publicItem(rec) } : w
}

/** 删一套。→ { ok: true, id } 或 { ok: false, status, error }:400 文件读不动;404 id 不在;500 写文件失败。 */
export function deleteSandboxPreset(file, id, io) {
  const ops = ioOf(io)
  const r = readDoc(file, ops)
  if (!r.ok) return { ok: false, status: 400, error: brokenText(r.error) }
  const at = typeof id === "string" ? r.doc.items.findIndex((x) => isPresetRecord(x) && x.id === id) : -1
  if (at < 0) return { ok: false, status: 404, error: NO_SUCH }
  r.doc.items.splice(at, 1)
  const w = writeDoc(file, { schema: 1, items: r.doc.items }, ops, (back) => !back.some((x) => isPlainObject(x) && x.id === id))
  return w.ok ? { ok: true, id } : w
}
