// 外部半成品插件目录的原位关联管理(Phase 1,Issue #55):
//   · 仅记录白名单字段到 runtime/projects.json(slug / dir / addedAt),绝不向外部插件目录写入文件;
//   · 取消关联只改 runtime/projects.json,绝不删除磁盘上的任何插件文件;
//   · 不导出模块级可变单例:文件路径与配置每次由调用方(wb-studio.mjs)传入;
//   · 不调用 console.*;写盘走「写 .tmp → rename → 回读核对」,失败清理自己写的 .tmp。

import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, fstatSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path"
import { PLUGIN_ID_RE, readPluginToml } from "./sandbox-runner.mjs"

/** 已关联外部项目的标识(用于 ext:<slug>):字母数字开头,最长 64 字符,仅含安全字符。 */
export const PROJECT_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** 每次关联生成的不可复用持久标识(不随解绑回收,用于隔离参数预设与体检缓存)。 */
export const PROJECT_LINK_ID_RE = /^lnk_[A-Za-z0-9_-]{8,32}$/

/** runtime/projects.json 文件大小上限(64 KB):防止异常/被篡改的超大文件拖垮工坊。 */
export const PROJECTS_FILE_MAX_BYTES = 64 * 1024

/** 最多关联多少个外部目录:留足余量又避免文件无限膨胀。 */
export const PROJECTS_MAX_ITEMS = 100

const REAL_IO = {
  exists: (p) => existsSync(p),
  isDir: (p) => { try { return statSync(p).isDirectory() } catch { return false } },
  isFile: (p) => { try { return statSync(p).isFile() } catch { return false } },
  size: (p) => statSync(p).size,
  read: (p) => readFileSync(p, "utf8"),
  mkdir: (p) => mkdirSync(p, { recursive: true }),
  // 独占创建(flag: wx):目标 .tmp 已存在时抛 EEXIST,绝不覆盖别人的文件
  write: (p, text) => writeFileSync(p, text, { encoding: "utf8", flag: "wx" }),
  rename: (from, to) => renameSync(from, to),
  remove: (p) => rmSync(p, { force: true }),
  realpath: (p) => { try { return realpathSync.native(p) } catch { return resolve(p) } },
  nowIso: () => new Date().toISOString(),
  homeDir: () => homedir(),
  platform: process.platform,
}

function ioOf(io) {
  return { ...REAL_IO, ...(io || {}) }
}

function isPlainObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** 规范化路径用于去重比对:按文件系统解析真实目录(realpath)避免符号链接别名重复关联,Windows 上忽略大小写。 */
function pathKey(dir, ops) {
  const norm = ops.realpath(dir)
  return ops.platform === "win32" ? norm.toLowerCase() : norm
}

/** 清理用户输入路径:去首尾空白,兼容 Windows「复制文件地址」带的一对双引号。 */
function cleanRawDir(rawDir) {
  if (typeof rawDir !== "string") return ""
  let s = rawDir.trim()
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1).trim()
  }
  return s
}

function isProjectRecord(v) {
  return isPlainObject(v)
    && typeof v.slug === "string" && PROJECT_SLUG_RE.test(v.slug)
    && (v.linkId === undefined || (typeof v.linkId === "string" && PROJECT_LINK_ID_RE.test(v.linkId)))
    && typeof v.dir === "string" && v.dir.trim().length > 0 && isAbsolute(v.dir)
    && typeof v.addedAt === "string" && v.addedAt.length > 0
}

function newLinkId(existingItems) {
  for (let i = 0; i < 8; i++) {
    const id = `lnk_${randomBytes(9).toString("base64url")}`
    if (!existingItems.some((x) => x.linkId === id)) return id
  }
  return ""
}

function parseDoc(text) {
  const src = stripBom(text)
  if (Buffer.byteLength(src, "utf8") > PROJECTS_FILE_MAX_BYTES) {
    return { ok: false, error: `项目配置文件过大(超过 ${PROJECTS_FILE_MAX_BYTES / 1024} KB)` }
  }
  let doc
  try {
    doc = JSON.parse(src)
  } catch {
    return { ok: false, error: "项目配置文件内容不是合法的 JSON" }
  }
  if (!isPlainObject(doc)) {
    return { ok: false, error: "项目配置文件最外层必须是一个 JSON 对象" }
  }
  if (doc.version !== 1) {
    return { ok: false, error: `项目配置文件版本不受支持(期望 1,实际 ${String(doc.version)})` }
  }
  if (!Array.isArray(doc.items)) {
    return { ok: false, error: "项目配置文件的 items 字段必须是数组" }
  }
  // 能识别的条目规范成白名单字段;无法识别的条目只计数、原样留在 doc.items 里,
  // 写回时照原样放回去(不能因为一次增删就把别人的条目顺手删掉)。
  const items = []
  const merged = []
  let skipped = 0
  for (const x of doc.items) {
    if (isProjectRecord(x)) {
      const rec = { slug: x.slug, dir: x.dir, addedAt: x.addedAt }
      if (typeof x.linkId === "string" && x.linkId) rec.linkId = x.linkId
      items.push(rec)
      merged.push(rec)
    } else {
      skipped++
      merged.push(x)
    }
  }
  return { ok: true, doc: { version: 1, items: merged }, items, skipped }
}

function readDoc(filePath, io) {
  if (!io.exists(filePath)) return { ok: true, doc: { version: 1, items: [] }, items: [], skipped: 0 }
  let text
  try {
    if (io.size(filePath) > PROJECTS_FILE_MAX_BYTES) {
      return { ok: false, error: `项目配置文件过大(超过 ${PROJECTS_FILE_MAX_BYTES / 1024} KB)` }
    }
    text = io.read(filePath)
  } catch (e) {
    return { ok: false, error: `项目配置文件读取失败:${e.message}` }
  }
  return parseDoc(text)
}

function dropTmp(tmp, io) {
  try { io.remove(tmp); return "" } catch (e) { return `临时文件清理失败(${basename(tmp)}:${e.message})` }
}

/** 原子写盘:.tmp → rename → 回读核对;只清理本次以独占方式创建出来的 .tmp,
 *  预先存在或被占用的 .tmp 既不覆盖也不删除。 */
function writeDoc(filePath, doc, io, verify) {
  let text
  try {
    text = JSON.stringify(doc, null, 2) + "\n"
  } catch (e) {
    return { ok: false, status: 500, error: `项目配置序列化失败:${e.message}` }
  }
  if (Buffer.byteLength(text, "utf8") > PROJECTS_FILE_MAX_BYTES) {
    return { ok: false, status: 400, error: `项目配置文件将超过 ${PROJECTS_FILE_MAX_BYTES / 1024} KB 上限,请先取消部分不用的关联` }
  }
  const tmp = `${filePath}.tmp`
  try { io.mkdir(dirname(filePath)) } catch {}
  if (io.exists(tmp)) {
    return { ok: false, status: 500, error: `写入项目配置临时文件失败:目标临时路径 ${basename(tmp)} 已被占用,未覆盖` }
  }
  try {
    io.write(tmp, text)
  } catch (e) {
    // 检查之后、写入之前被别的程序占上了(独占创建报 EEXIST):那不是本次写的,不去删它
    const tail = e && e.code === "EEXIST"
      ? `目标临时路径 ${basename(tmp)} 已被占用,未覆盖`
      : dropTmp(tmp, io)
    return { ok: false, status: 500, error: `写入项目配置临时文件失败:${e.message}${tail ? `(${tail})` : ""}` }
  }
  try {
    io.rename(tmp, filePath)
  } catch (e) {
    // 走到这里说明 .tmp 是本次独占创建成功的,清理它不影响别人的文件
    const tail = dropTmp(tmp, io)
    return { ok: false, status: 500, error: `保存项目配置失败:${e.message}${tail ? `(${tail})` : ""}` }
  }
  const back = readDoc(filePath, io)
  if (!back.ok || !verify(back.items)) {
    return { ok: false, status: 500, error: "项目配置写完后回读核对失败,请刷新后重试" }
  }
  return { ok: true }
}

/** 为关联目录生成提醒数组(不阻断关联,用于卡片与提示)。 */
export function collectProjectWarnings(dir, meta) {
  const warnings = []
  const dirName = basename(dir)
  if (meta && meta.id && dirName !== meta.id) {
    warnings.push(`目录名「${dirName}」与 plugin.toml 中的 id「${meta.id}」不一致`)
  }
  if (meta) {
    if (meta.autoStart === false) {
      warnings.push("plugin.toml 中 auto_start 为 false,宿主不会自动启动该插件")
    } else if (meta.autoStart !== true) {
      warnings.push("plugin.toml 未显式写 [plugin_runtime].auto_start,试运行干装载可能报错")
    }
  }
  if (/[^\x00-\x7F]/.test(dir)) {
    warnings.push("插件路径包含中文或非 ASCII 字符,部分工具链可能受影响")
  }
  return warnings
}

/** 根据目录名和插件 id 生成唯一合法的 slug。 */
function makeUniqueSlug(dir, metaId, existingItems) {
  const used = new Set(existingItems.map((x) => x.slug))
  const usable = (s) => PROJECT_SLUG_RE.test(s) && !PROJECT_LINK_ID_RE.test(s)
  const sanitize = (raw) => {
    let s = String(raw || "")
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^[^A-Za-z0-9]+/, "")
      .replace(/_+/g, "_")
      .slice(0, 56)
    // slug 与 linkId 共用字符空间:目录名恰好长成 lnk_ + 8~32 位时,加前缀避开 linkId 形态,
    // 免得在 resolvePresetPluginRef 里被当成 linkId 或与别的条目 linkId 混淆
    if (PROJECT_LINK_ID_RE.test(s)) s = `dir_${s}`
    return usable(s) ? s : ""
  }
  const base = sanitize(basename(dir)) || sanitize(metaId) || "plugin"
  if (!used.has(base) && usable(base)) return base
  for (let i = 2; i < 1000; i++) {
    const suffix = `-${i}`
    const cand = `${base.slice(0, 64 - suffix.length)}${suffix}`
    if (usable(cand) && !used.has(cand)) return cand
  }
  return ""
}

/** 读取已关联的外部插件列表(过滤非法条目;文件不存在返回空数组;损坏/超限返回结构化错误)。 */
export function loadLinkedProjects(filePath, io) {
  const ops = ioOf(io)
  const r = readDoc(filePath, ops)
  if (!r.ok) return { ok: false, error: r.error, items: [], skipped: 0 }
  return { ok: true, items: r.items, skipped: r.skipped }
}

/** 校验并原位关联一个外部插件目录。不修改原目录内任何文件。 */
export function addLinkedProject(filePath, rawDir, opts = {}, io) {
  const ops = ioOf(io)
  const cleaned = cleanRawDir(rawDir)
  if (!cleaned) return { ok: false, status: 400, error: "请输入插件目录的绝对路径" }
  if (!isAbsolute(cleaned)) {
    return { ok: false, status: 400, error: "请填写插件目录的绝对路径(例如 D:\\path\\to\\my_plugin)" }
  }
  const dir = resolve(cleaned)

  // 拒绝危险/系统级目录:盘符根目录、用户主目录、工坊 workspace、工坊根目录
  if (parse(dir).root === dir) {
    return { ok: false, status: 400, error: "不能直接关联磁盘根目录,请选择具体的插件文件夹" }
  }
  const key = pathKey(dir, ops)
  const home = ops.homeDir()
  if (home && pathKey(home, ops) === key) {
    return { ok: false, status: 400, error: "不能直接关联用户主目录,请选择具体的插件文件夹" }
  }
  if (opts.workspace && pathKey(opts.workspace, ops) === key) {
    return { ok: false, status: 400, error: "不能直接关联工坊 workspace 根目录,请选择具体的插件文件夹" }
  }
  if (opts.studioRoot && pathKey(opts.studioRoot, ops) === key) {
    return { ok: false, status: 400, error: "不能直接关联插件工坊安装目录,请选择具体的插件文件夹" }
  }

  if (!ops.isDir(dir)) {
    return { ok: false, status: 400, error: `目录不存在:${dir}` }
  }
  if (!ops.isFile(join(dir, "plugin.toml"))) {
    return { ok: false, status: 400, error: `该目录下没有 plugin.toml,不是有效的 N.E.K.O. 插件目录:${dir}` }
  }
  const meta = readPluginToml(dir)
  if (!meta) {
    return { ok: false, status: 400, error: `无法读取 ${join(dir, "plugin.toml")}` }
  }
  if (!PLUGIN_ID_RE.test(meta.id)) {
    return {
      ok: false,
      status: 400,
      error: `plugin.toml 中未解析到合法的 [plugin].id(当前值:${meta.id || "(空)"},要求字母或下划线开头,仅含字母/数字/下划线)`,
    }
  }

  const loaded = readDoc(filePath, ops)
  if (!loaded.ok) return { ok: false, status: 400, error: loaded.error }
  const items = loaded.items
  const warnings = collectProjectWarnings(dir, meta)

  // 去重:按真实目录比对(符号链接别名指向同一源码目录时只关联一次)
  const existing = items.find((x) => pathKey(x.dir, ops) === key)
  if (existing) {
    return { ok: true, alreadyLinked: true, item: existing, meta, warnings }
  }
  if (items.length >= PROJECTS_MAX_ITEMS) {
    return { ok: false, status: 400, error: `最多只能同时关联 ${PROJECTS_MAX_ITEMS} 个外部插件目录,请先取消部分不用的关联` }
  }

  const slug = makeUniqueSlug(dir, meta.id, items)
  if (!slug) {
    return { ok: false, status: 500, error: "无法为该目录分配唯一标识,请清理旧关联后重试" }
  }
  const linkId = newLinkId(items)
  if (!linkId) {
    return { ok: false, status: 500, error: "无法生成关联持久标识,请重试" }
  }
  const item = { slug, linkId, dir, addedAt: ops.nowIso() }
  // 写回时保留无法识别的原始条目(不因为新增关联就把它们删掉)
  const nextDoc = { version: 1, items: [...loaded.doc.items, item] }
  const w = writeDoc(filePath, nextDoc, ops, (back) => back.some((x) => x.slug === slug && x.linkId === linkId && x.dir === dir))
  if (!w.ok) return w
  return { ok: true, alreadyLinked: false, item, meta, warnings }
}

/** 取消关联:仅从 runtime/projects.json 删除条目,绝不碰磁盘上的插件文件。 */
export function removeLinkedProject(filePath, slug, io) {
  const ops = ioOf(io)
  if (typeof slug !== "string" || !PROJECT_SLUG_RE.test(slug)) {
    return { ok: false, status: 400, error: `项目标识不合法:${String(slug || "(空)")}` }
  }
  const loaded = readDoc(filePath, ops)
  if (!loaded.ok) return { ok: false, status: 400, error: loaded.error }
  const items = loaded.items
  if (!items.some((x) => x.slug === slug)) {
    return { ok: false, status: 404, error: `未找到已关联的项目:${slug}` }
  }
  // 只删这一条能识别的记录;无法识别的原始条目原样保留
  const rest = loaded.doc.items.filter((x) => !(isProjectRecord(x) && x.slug === slug))
  const nextDoc = { version: 1, items: rest }
  const w = writeDoc(filePath, nextDoc, ops, (back) => !back.some((x) => x.slug === slug))
  if (!w.ok) return w
  return { ok: true, slug }
}

/** 按 slug 从白名单解析已关联项目,并二次核对目录与 plugin.toml 仍在位。 */
export function resolveLinkedProject(filePath, slug, io) {
  const ops = ioOf(io)
  if (typeof slug !== "string" || !PROJECT_SLUG_RE.test(slug)) {
    return { ok: false, error: `已关联项目标识不合法:${String(slug || "(空)")}。` }
  }
  if (!filePath) {
    return { ok: false, error: "工坊未配置关联项目文件路径。" }
  }
  const loaded = readDoc(filePath, ops)
  if (!loaded.ok) return { ok: false, error: `读不到关联项目列表:${loaded.error}。` }
  const rec = loaded.items.find((x) => x.slug === slug)
  if (!rec) return { ok: false, error: `没有找到已关联的外部插件:${slug}。` }
  if (!ops.isDir(rec.dir) || !ops.isFile(join(rec.dir, "plugin.toml"))) {
    return { ok: false, error: `已关联的外部插件目录不存在或缺少 plugin.toml:${rec.dir}。` }
  }
  const meta = readPluginToml(rec.dir)
  if (!meta || !PLUGIN_ID_RE.test(meta.id)) {
    return { ok: false, error: `已关联的外部插件 ${slug} 的 plugin.toml 里没解析到合法的 [plugin] id。` }
  }
  return { ok: true, slug: rec.slug, linkId: rec.linkId || "", dir: rec.dir, meta }
}

// 列表与下载共用这两个落点。目录名可能与插件 id 不同,verify 用前者。
function projectArtifact(dir, id, which) {
  if (!PLUGIN_ID_RE.test(id) || (which !== "sibling" && which !== "dist")) return null
  try {
    const base = which === "dist" ? dir : dirname(dir)
    const root = realpathSync.native(base)
    let parent = root
    if (which === "dist") {
      parent = realpathSync.native(join(root, "dist"))
      const rel = relative(root, parent)
      if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return null
    }
    const name = (which === "sibling" ? basename(dir) : id) + ".neko-plugin"
    const path = join(parent, name)
    const stat = lstatSync(path, { bigint: true })
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    const real = realpathSync.native(path)
    if (dirname(real) !== parent) return null
    // 只允许文件名大小写不同。打开、复核和下载都沿用磁盘上的实际拼写。
    const realName = basename(real)
    const ignoreCase = process.platform === "win32" || process.platform === "darwin"
    if (ignoreCase ? realName.toLowerCase() !== name.toLowerCase() : realName !== name) return null
    return { base, root, path: real, stat, info: { which, name: realName, size: Number(stat.size), mtime: stat.mtime.toISOString() } }
  } catch { return null }
}

/** 发送响应头之前复核已打开的文件。只比对两次文件标识不够:
 *  如果在解析 dist 后、lstat 之前换掉上级目录,两次可能都指向同一个外部文件。 */
export function matchesOpenProjectArtifact(artifact, fd) {
  try {
    const { base, root, path, stat, info } = artifact
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return false
    // Linux 可直接从文件描述符核对真实落点。各平台都重新解析关联路径和完整文件名,
    // 并核对当前路径仍指向这个已打开的普通文件。后续只从该描述符读取。
    if (process.platform === "linux" && readlinkSync(`/proc/self/fd/${fd}`) !== path) return false
    if (realpathSync.native(base) !== root) return false
    if (info.which === "dist" && realpathSync.native(join(root, "dist")) !== dirname(path)) return false
    const current = lstatSync(path, { bigint: true })
    return current.isFile() && current.dev === opened.dev && current.ino === opened.ino
      && realpathSync.native(path) === path
  } catch { return false }
}

/** 只向页面给文件信息,不暴露内部路径或文件标识。 */
export function listProjectArtifacts(item) {
  if (!item.linkId || !item.validId || item.missing) return []
  return ["sibling", "dist"].flatMap((which) => {
    const artifact = projectArtifact(item.dir, item.id, which)
    return artifact ? [artifact.info] : []
  })
}

/** 每次下载重新按 linkId 查清单,旧链接不能跟着复用的 slug 跳到新目录。 */
export function resolveProjectArtifact(filePath, linkId, which) {
  const loaded = loadLinkedProjects(filePath)
  if (!loaded.ok || !PROJECT_LINK_ID_RE.test(linkId)) return null
  const matches = loaded.items.filter((x) => x.linkId === linkId)
  if (matches.length !== 1) return null
  const { dir } = matches[0]
  if (!REAL_IO.isFile(join(dir, "plugin.toml"))) return null
  const meta = readPluginToml(dir)
  return meta?.id ? projectArtifact(dir, meta.id, which) : null
}

/** 将参数预设接口里的 pluginRef 映射为持久存储键:ext:<slug> → ext:<linkId>,避免解绑后同名目录复用 slug 时串出旧预设。
 *  slug 与 linkId 共用字符空间,所以不凭正则形态放行 linkId:先按当前条目的 slug 精确查表,
 *  未命中再仅当 key 精确等于某个当前条目的 linkId 时沿用(历史预设按 linkId 直查),否则 404。 */
export function resolvePresetPluginRef(filePath, pluginRef, io) {
  if (typeof pluginRef !== "string" || !pluginRef.startsWith("ext:")) return { ok: true, pluginRef }
  const key = pluginRef.slice(4)
  if (!PROJECT_SLUG_RE.test(key)) return { ok: false, status: 400, error: `已关联项目标识不合法:${key || "(空)"}。` }
  const ops = ioOf(io)
  const loaded = readDoc(filePath, ops)
  if (!loaded.ok) return { ok: false, status: 400, error: loaded.error }
  const bySlug = loaded.items.find((x) => x.slug === key)
  if (bySlug) return { ok: true, pluginRef: bySlug.linkId ? `ext:${bySlug.linkId}` : pluginRef }
  const byLink = loaded.items.find((x) => x.linkId && x.linkId === key)
  if (byLink) return { ok: true, pluginRef: `ext:${byLink.linkId}` }
  return { ok: false, status: 404, error: `没有找到已关联的外部插件:${key}。` }
}

/** 逐项实时回读已关联项目的 plugin.toml,供 GET /api/projects 与前端展示使用。
 *  skipped 是 projects.json 里格式不对、被跳过的条目数(这些条目在写回时原样保留)。 */
export function inspectLinkedProjects(filePath, io) {
  const ops = ioOf(io)
  const loaded = readDoc(filePath, ops)
  if (!loaded.ok) return { ok: true, items: [], broken: loaded.error, skipped: 0 }
  const out = []
  for (const rec of loaded.items) {
    const okDir = ops.isDir(rec.dir)
    const okToml = okDir && ops.isFile(join(rec.dir, "plugin.toml"))
    if (!okDir || !okToml) {
      out.push({
        ref: `ext:${rec.slug}`,
        slug: rec.slug,
        linkId: rec.linkId || "",
        dir: rec.dir,
        addedAt: rec.addedAt,
        missing: true,
        validId: false,
        id: "",
        name: "",
        version: "",
        autoStart: null,
        warnings: [okDir ? "目录下已缺少 plugin.toml,可点击取消关联" : "目录不存在(可能已被移动或删除),可点击取消关联"],
      })
      continue
    }
    const meta = readPluginToml(rec.dir)
    const warnings = collectProjectWarnings(rec.dir, meta)
    const validId = !!(meta && PLUGIN_ID_RE.test(meta.id))
    if (!validId) {
      warnings.unshift("plugin.toml 缺少合法的 [plugin].id")
    }
    out.push({
      ref: `ext:${rec.slug}`,
      slug: rec.slug,
      linkId: rec.linkId || "",
      dir: rec.dir,
      addedAt: rec.addedAt,
      missing: false,
      validId,
      id: (meta && meta.id) || "",
      name: (meta && meta.name) || "",
      version: (meta && meta.version) || "",
      autoStart: meta ? meta.autoStart : null,
      warnings,
    })
  }
  return { ok: true, items: out, broken: "", skipped: loaded.skipped }
}

// ---------------------------------------------------------------- 只读体检(neko_plugin_cli check)

function checkErrorWithHint(message) {
  // Python syntax error in __init__.py: '{' was never closed at line 7
  const syn = message.match(/^Python syntax error in (.+?):\s*(.+?)\s+at line (\d+)$/)
  if (syn) {
    return {
      severity: "error",
      file: syn[1],
      line: Number(syn[3]),
      message: `Python 语法错误:${syn[2]}`,
      hint: `打开 ${syn[1]} 第 ${syn[3]} 行修复语法(常见:括号/引号未闭合、缩进错误、冒号遗漏)`,
    }
  }
  // plugin.entry class 'NoSuchClass' was not found in __init__.py
  const cls = message.match(/^plugin\.entry class '(.+?)' was not found in (.+)$/)
  if (cls) {
    return {
      severity: "error",
      file: cls[2],
      message,
      hint: `plugin.toml 的 entry 指向的类 ${cls[1]} 在 ${cls[2]} 中不存在;确保 entry 格式为 plugin.plugins.<id>:<类名>,且代码里 @neko_plugin 类名与之一致`,
    }
  }
  // [plugin].version must be a non-empty string
  const field = message.match(/^\[plugin\]\.(\w+)\s+(.+)$/)
  if (field) {
    return {
      severity: "error",
      message,
      hint: `在 plugin.toml 的 [plugin] 段补上 ${field[1]} 字段(参考模板 plugin.toml.tpl)`,
    }
  }
  return { severity: "error", message }
}

/** 按实测样本解析 check 输出;识别常见错误并附中文修复提示。
 *  与 src/index.ts 里的同名解析保持同一套规则(两份实现由 test/projects.test.ts 钉住一致性)。 */
export function parseCheckIssues(raw) {
  const issues = []
  const seen = new Set()
  const push = (item) => {
    const key = `${item.severity}|${item.file || ""}|${item.line || ""}|${item.message}`
    if (seen.has(key)) return
    seen.add(key)
    issues.push(item)
  }
  for (const line of String(raw || "").split(/\r?\n/)) {
    // 致命行(清单本身解析不了):[FAIL] check: failed to parse TOML file '<path>': <原因>
    const fatal = line.match(/^\[FAIL\]\s*check:\s*(.+)$/)
    if (fatal) {
      const msg = fatal[1].trim()
      const toml = msg.match(/failed to parse TOML file '(.+?)':\s*(.+)$/)
      push(toml
        ? {
            severity: "error",
            file: toml[1],
            message: toml[2],
            hint: `plugin.toml 解析失败:${toml[2]}。常见原因是 UTF-8 BOM(Windows 记事本保存导致)或语法错误,用无 BOM UTF-8 重新保存`,
          }
        : { severity: "error", message: msg })
      continue
    }
    const err = line.match(/^\s*\[ERROR\]\s*(.+)$/)
    if (err) {
      push(checkErrorWithHint(err[1].trim()))
      continue
    }
    const warn = line.match(/^\s*\[WARNING\]\s*(.+)$/)
    if (warn) push({ severity: "warning", message: warn[1].trim() })
  }
  return issues
}

/** 仅执行只读 `neko_plugin_cli check <pluginDir>`,不修改插件目录、不执行 git init。 */
export function runPluginCheck(nekoRepoRoot, pluginDir, opts = {}) {
  return new Promise((res) => {
    if (!nekoRepoRoot || !existsSync(join(nekoRepoRoot, "plugin", "neko_plugin_cli", "cli.py"))) {
      res({ ok: false, status: 400, error: "尚未配置或未探测到 N.E.K.O. 源码目录(需包含 plugin/neko_plugin_cli/cli.py),请在「⚙ 设置 → 🧩 底座」里配置" })
      return
    }
    if (!pluginDir || !existsSync(join(pluginDir, "plugin.toml"))) {
      res({ ok: false, status: 400, error: `插件目录不存在或缺少 plugin.toml:${pluginDir || "(空)"}` })
      return
    }
    const python = opts.python || "python"
    const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 30_000
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" }
    if (opts.siteDir && existsSync(opts.siteDir)) {
      env.PYTHONPATH = env.PYTHONPATH ? `${opts.siteDir}${delimiter}${env.PYTHONPATH}` : opts.siteDir
    }
    const args = ["plugin/neko_plugin_cli/cli.py", "check", pluginDir]
    let child
    try {
      child = spawn(python, args, { cwd: nekoRepoRoot, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    } catch (e) {
      res({ ok: false, status: 500, error: `启动体检进程失败:${e.message}` })
      return
    }
    let out = ""
    let errOut = ""
    let settled = false
    // 流式 UTF-8 解码:多字节字符被切在两个 data 块之间时也不会变成 U+FFFD
    const outDecoder = new TextDecoder("utf-8")
    const errDecoder = new TextDecoder("utf-8")
    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      res(payload)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish({ ok: false, status: 504, error: `体检超时(超过 ${Math.round(timeoutMs / 1000)} 秒)` })
    }, timeoutMs)
    child.stdout.on("data", (c) => {
      if (settled) return
      out += outDecoder.decode(c, { stream: true })
      if (out.length > 200_000) out = out.slice(-200_000)
    })
    child.stderr.on("data", (c) => {
      if (settled) return
      errOut += errDecoder.decode(c, { stream: true })
      if (errOut.length > 100_000) errOut = errOut.slice(-100_000)
    })
    child.on("error", (e) => finish({ ok: false, status: 500, error: `无法运行 Python(${python}):${e.message}` }))
    child.on("close", (code) => {
      if (settled) return
      out += outDecoder.decode()
      errOut += errDecoder.decode()
      const exitCode = typeof code === "number" ? code : -1
      const raw = `${out}\n${errOut}`.trim()
      const issues = parseCheckIssues(raw)
      if (exitCode !== 0 && !issues.some((i) => i.severity === "error")) {
        const tail = raw.split(/\r?\n/).filter((l) => l.trim()).slice(-4).join(" ⏎ ").slice(0, 400)
        const decode = /UnicodeDecodeError|can't decode|invalid .*byte|codec/i.test(raw)
        issues.push(decode
          ? {
              severity: "error",
              message: `文件不是合法 UTF-8,check 无法读取:${tail}`,
              hint: "不要重试同一条命令。用文件写入工具以 UTF-8 直接重写 plugin.toml(修正 name 等字段)与代码文件,再跑一次 verify",
            }
          : {
              severity: "error",
              message: `check 异常退出(exit ${exitCode}),未能解析出结构化错误:${tail || "(无输出)"}`,
              hint: "直接读取插件目录里的文件排查(优先 plugin.toml 与 __init__.py),不要盲目重试同一命令",
            })
      }
      const m = raw.match(/(\d+)\s*error\(s\)\s*,\s*(\d+)\s*warning\(s\)/)
      const errCount = issues.filter((i) => i.severity === "error").length
      const errors = Math.max(m ? Number(m[1]) : 0, errCount, exitCode === 0 ? 0 : 1)
      const warnings = m ? Number(m[2]) : issues.filter((i) => i.severity === "warning").length
      finish({
        ok: true,
        passed: exitCode === 0,
        exitCode,
        errors,
        warnings,
        issues,
        raw: raw.slice(0, 8000),
      })
    })
  })
}

// ---------------------------------------------------------------- 系统原生目录选择对话框

/** 跑一个系统对话框辅助命令并收集输出。导出只给测试用(验证流式 UTF-8 解码与超时/启动失败)。 */
export function runPicker(cmd, args, timeoutMs = 120_000) {
  return new Promise((res) => {
    let child
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    } catch (e) {
      res({ spawnError: e.code || e.message, code: -1, stdout: "", stderr: "" })
      return
    }
    let stdout = ""
    let stderr = ""
    let settled = false
    // 流式 UTF-8 解码:选择器返回的中文路径被切在两个 data 块之间时也不会变成 U+FFFD
    const outDecoder = new TextDecoder("utf-8")
    const errDecoder = new TextDecoder("utf-8")
    const flush = () => {
      stdout += outDecoder.decode()
      stderr += errDecoder.decode()
    }
    const done = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      res(r)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      flush()
      done({ timedOut: true, code: -1, stdout, stderr })
    }, timeoutMs)
    child.stdout.on("data", (c) => { if (!settled) stdout += outDecoder.decode(c, { stream: true }) })
    child.stderr.on("data", (c) => { if (!settled) stderr += errDecoder.decode(c, { stream: true }) })
    child.on("error", (e) => done({ spawnError: e.code || e.message, code: -1, stdout, stderr }))
    child.on("close", (code) => {
      if (settled) return
      flush()
      done({ code: typeof code === "number" ? code : -1, stdout, stderr })
    })
  })
}

const PICKER_PROMPT_DEFAULT = {
  title: "选择已有的 N.E.K.O. 插件目录",
  pick: "选择已有的 N.E.K.O. 插件目录(需包含 plugin.toml)",
  manual: "插件目录路径",
}

/** 对话框文案(可选,只取三个字符串;不传/缺项时用默认文案)。 */
function pickerPrompt(raw) {
  const src = isPlainObject(raw) ? raw : {}
  const take = (key) => (typeof src[key] === "string" && src[key].trim() ? src[key].trim().slice(0, 200) : PICKER_PROMPT_DEFAULT[key])
  return { title: take("title"), pick: take("pick"), manual: take("manual") }
}

function psSingleQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`
}

function appleScriptQuote(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

/** 弹出系统原生目录选择器;无桌面环境或工具缺失时返回 fallback: "manual" 由前端优雅降级。
 *  opts.prompt 可覆盖对话框标题/说明与回退提示里的目录称呼(一键部署选 N.E.K.O. 源码目录时用);
 *  opts.runPicker 只给测试注入用。 */
export async function pickDirectoryNative(opts = {}) {
  const platform = opts.platform || process.platform
  const env = opts.env || process.env
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 120_000
  const prompt = pickerPrompt(opts.prompt)
  const run = typeof opts.runPicker === "function" ? opts.runPicker : runPicker
  const manual = (why) => ({ ok: false, fallback: "manual", error: `${why},请直接粘贴${prompt.manual}。` })

  if (platform === "win32") {
    const script = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "Add-Type -AssemblyName System.Windows.Forms",
      "$f = New-Object System.Windows.Forms.Form",
      `$f.Text = ${psSingleQuote(prompt.title)}`,
      "$f.TopMost = $true",
      "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
      `$d.Description = ${psSingleQuote(prompt.pick)}`,
      "$d.ShowNewFolderButton = $false",
      "if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }",
      "$f.Dispose()",
    ].join("; ")
    const r = await run("powershell.exe", ["-NoProfile", "-STA", "-Command", script], timeoutMs)
    if (r.spawnError || r.timedOut || r.code !== 0) return manual("无法打开系统目录选择窗口")
    const dir = String(r.stdout || "").trim()
    if (!dir) return { ok: true, canceled: true }
    return { ok: true, canceled: false, dir }
  }

  if (platform === "darwin") {
    const r = await run("osascript", ["-e", `POSIX path of (choose folder with prompt "${appleScriptQuote(prompt.pick)}")`], timeoutMs)
    if (r.spawnError || r.timedOut) return manual("无法打开系统目录选择窗口")
    if (r.code !== 0) {
      if (/User canceled|-128/i.test(r.stderr)) return { ok: true, canceled: true }
      return manual("无法打开系统目录选择窗口")
    }
    const dir = String(r.stdout || "").trim().replace(/\/+$/, "") || "/"
    return { ok: true, canceled: false, dir }
  }

  // Linux: 需有图形会话,依次尝试 zenity / kdialog
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return manual("当前无图形桌面环境")
  const z = await run("zenity", ["--file-selection", "--directory", `--title=${prompt.title}`], timeoutMs)
  if (!z.spawnError && !z.timedOut) {
    if (z.code === 0 && z.stdout.trim()) return { ok: true, canceled: false, dir: z.stdout.trim() }
    if (z.code === 1) return { ok: true, canceled: true }
  }
  const k = await run("kdialog", ["--getexistingdirectory", homedir(), "--title", prompt.title], timeoutMs)
  if (!k.spawnError && !k.timedOut) {
    if (k.code === 0 && k.stdout.trim()) return { ok: true, canceled: false, dir: k.stdout.trim() }
    if (k.code === 1) return { ok: true, canceled: true }
  }
  return manual("系统未安装 zenity/kdialog")
}
