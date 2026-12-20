// 外部半成品插件目录的原位关联管理(Phase 1,Issue #55):
//   · 仅记录白名单字段到 runtime/projects.json(slug / dir / addedAt),绝不向外部插件目录写入文件;
//   · 取消关联只改 runtime/projects.json,绝不删除磁盘上的任何插件文件;
//   · 不导出模块级可变单例:文件路径与配置每次由调用方(wb-studio.mjs)传入;
//   · 不调用 console.*;写盘走「写 .tmp → rename → 回读核对」,失败清理自己写的 .tmp。

import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, delimiter, dirname, isAbsolute, join, parse, resolve } from "node:path"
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
  write: (p, text) => writeFileSync(p, text, "utf8"),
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
  const items = []
  let skipped = 0
  for (const x of doc.items) {
    if (isProjectRecord(x)) {
      const rec = { slug: x.slug, dir: x.dir, addedAt: x.addedAt }
      if (typeof x.linkId === "string" && x.linkId) rec.linkId = x.linkId
      items.push(rec)
    } else {
      skipped++
    }
  }
  return { ok: true, doc: { version: 1, items }, skipped }
}

function readDoc(filePath, io) {
  if (!io.exists(filePath)) return { ok: true, doc: { version: 1, items: [] }, skipped: 0 }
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

/** 原子写盘:.tmp → rename → 回读核对;任何一步失败都清理自己写出的 .tmp。 */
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
  const existed = io.exists(tmp)
  try { io.mkdir(dirname(filePath)) } catch {}
  try {
    io.write(tmp, text)
  } catch (e) {
    const tail = existed ? `目标临时路径 ${basename(tmp)} 已被占用,未覆盖` : dropTmp(tmp, io)
    return { ok: false, status: 500, error: `写入项目配置临时文件失败:${e.message}${tail ? `(${tail})` : ""}` }
  }
  try {
    io.rename(tmp, filePath)
  } catch (e) {
    const tail = dropTmp(tmp, io)
    return { ok: false, status: 500, error: `保存项目配置失败:${e.message}${tail ? `(${tail})` : ""}` }
  }
  const back = readDoc(filePath, io)
  if (!back.ok || !verify(back.doc.items)) {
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
  const sanitize = (raw) => {
    const s = String(raw || "")
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^[^A-Za-z0-9]+/, "")
      .replace(/_+/g, "_")
      .slice(0, 56)
    return PROJECT_SLUG_RE.test(s) ? s : ""
  }
  const base = sanitize(basename(dir)) || sanitize(metaId) || "plugin"
  if (!used.has(base)) return base
  for (let i = 2; i < 1000; i++) {
    const suffix = `-${i}`
    const cand = `${base.slice(0, 64 - suffix.length)}${suffix}`
    if (PROJECT_SLUG_RE.test(cand) && !used.has(cand)) return cand
  }
  return ""
}

/** 读取已关联的外部插件列表(过滤非法条目;文件不存在返回空数组;损坏/超限返回结构化错误)。 */
export function loadLinkedProjects(filePath, io) {
  const ops = ioOf(io)
  const r = readDoc(filePath, ops)
  if (!r.ok) return { ok: false, error: r.error, items: [], skipped: 0 }
  return { ok: true, items: r.doc.items, skipped: r.skipped }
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
  const items = loaded.doc.items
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
  const nextDoc = { version: 1, items: [...items, item] }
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
  const items = loaded.doc.items
  if (!items.some((x) => x.slug === slug)) {
    return { ok: false, status: 404, error: `未找到已关联的项目:${slug}` }
  }
  const nextDoc = { version: 1, items: items.filter((x) => x.slug !== slug) }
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
  const rec = loaded.doc.items.find((x) => x.slug === slug)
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

/** 将参数预设接口里的 pluginRef 映射为持久存储键:ext:<slug> → ext:<linkId>,避免解绑后同名目录复用 slug 时串出旧预设。 */
export function resolvePresetPluginRef(filePath, pluginRef, io) {
  if (typeof pluginRef !== "string" || !pluginRef.startsWith("ext:")) return { ok: true, pluginRef }
  const key = pluginRef.slice(4)
  if (!PROJECT_SLUG_RE.test(key)) return { ok: false, status: 400, error: `已关联项目标识不合法:${key || "(空)"}。` }
  // 调用方已传入 ext:<linkId> 时直接沿用(如历史预设按 linkId 直查)
  if (PROJECT_LINK_ID_RE.test(key)) return { ok: true, pluginRef }
  const ops = ioOf(io)
  const loaded = readDoc(filePath, ops)
  if (!loaded.ok) return { ok: false, status: 400, error: loaded.error }
  const rec = loaded.doc.items.find((x) => x.slug === key)
  if (!rec) return { ok: false, status: 404, error: `没有找到已关联的外部插件:${key}。` }
  return { ok: true, pluginRef: rec.linkId ? `ext:${rec.linkId}` : pluginRef }
}

/** 逐项实时回读已关联项目的 plugin.toml,供 GET /api/projects 与前端展示使用。 */
export function inspectLinkedProjects(filePath, io) {
  const ops = ioOf(io)
  const loaded = readDoc(filePath, ops)
  if (!loaded.ok) return { ok: true, items: [], broken: loaded.error }
  const out = []
  for (const rec of loaded.doc.items) {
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
  return { ok: true, items: out, broken: "" }
}

// ---------------------------------------------------------------- 只读体检(neko_plugin_cli check)

function parseCheckIssues(raw) {
  const issues = []
  const seen = new Set()
  const push = (item) => {
    const key = `${item.severity}|${item.file || ""}|${item.line || ""}|${item.message}`
    if (seen.has(key)) return
    seen.add(key)
    issues.push(item)
  }
  for (const line of String(raw || "").split(/\r?\n/)) {
    const fatal = line.match(/^\[FAIL\]\s*check:\s*(.+)$/)
    if (fatal) {
      const msg = fatal[1].trim()
      const toml = msg.match(/failed to parse TOML file '(.+?)':\s*(.+)$/)
      push(toml
        ? { severity: "error", file: toml[1], message: toml[2], hint: `plugin.toml 解析失败:${toml[2]}。请检查是否为无 BOM UTF-8 且 TOML 语法正确` }
        : { severity: "error", message: msg })
      continue
    }
    const err = line.match(/^\s*\[ERROR\]\s*(.+)$/)
    if (err) {
      const m = err[1].trim()
      const syn = m.match(/^Python syntax error in (.+?):\s*(.+?)\s+at line (\d+)$/)
      if (syn) {
        push({ severity: "error", file: syn[1], line: Number(syn[3]), message: `Python 语法错误:${syn[2]}`, hint: `打开 ${syn[1]} 第 ${syn[3]} 行修复语法` })
      } else {
        push({ severity: "error", message: m })
      }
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
    child.stdout.on("data", (c) => { out += c.toString("utf8"); if (out.length > 200_000) out = out.slice(-200_000) })
    child.stderr.on("data", (c) => { errOut += c.toString("utf8"); if (errOut.length > 100_000) errOut = errOut.slice(-100_000) })
    child.on("error", (e) => finish({ ok: false, status: 500, error: `无法运行 Python(${python}):${e.message}` }))
    child.on("close", (code) => {
      const exitCode = typeof code === "number" ? code : -1
      const raw = `${out}\n${errOut}`.trim()
      const issues = parseCheckIssues(raw)
      if (exitCode !== 0 && !issues.some((i) => i.severity === "error")) {
        const tail = raw.split(/\r?\n/).filter((l) => l.trim()).slice(-4).join(" ⏎ ").slice(0, 400)
        issues.push({
          severity: "error",
          message: `check 异常退出(exit ${exitCode}):${tail || "(无输出)"}`,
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

function runPicker(cmd, args, timeoutMs = 120_000) {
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
    const done = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      res(r)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      done({ timedOut: true, code: -1, stdout, stderr })
    }, timeoutMs)
    child.stdout.on("data", (c) => { stdout += c.toString("utf8") })
    child.stderr.on("data", (c) => { stderr += c.toString("utf8") })
    child.on("error", (e) => done({ spawnError: e.code || e.message, code: -1, stdout, stderr }))
    child.on("close", (code) => done({ code: typeof code === "number" ? code : -1, stdout, stderr }))
  })
}

/** 弹出系统原生目录选择器;无桌面环境或工具缺失时返回 fallback: "manual" 由前端优雅降级。 */
export async function pickDirectoryNative(opts = {}) {
  const platform = opts.platform || process.platform
  const env = opts.env || process.env
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 120_000

  if (platform === "win32") {
    const script = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "Add-Type -AssemblyName System.Windows.Forms",
      "$f = New-Object System.Windows.Forms.Form",
      "$f.TopMost = $true",
      "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$d.Description = '选择已有的 N.E.K.O. 插件目录(需包含 plugin.toml)'",
      "$d.ShowNewFolderButton = $false",
      "if ($d.ShowDialog($f) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }",
      "$f.Dispose()",
    ].join("; ")
    const r = await runPicker("powershell.exe", ["-NoProfile", "-STA", "-Command", script], timeoutMs)
    if (r.spawnError || r.timedOut || r.code !== 0) {
      return { ok: false, fallback: "manual", error: "无法打开系统目录选择窗口,请直接粘贴插件目录路径。" }
    }
    const dir = String(r.stdout || "").trim()
    if (!dir) return { ok: true, canceled: true }
    return { ok: true, canceled: false, dir }
  }

  if (platform === "darwin") {
    const r = await runPicker("osascript", ["-e", 'POSIX path of (choose folder with prompt "选择已有的 N.E.K.O. 插件目录")'], timeoutMs)
    if (r.spawnError || r.timedOut) {
      return { ok: false, fallback: "manual", error: "无法打开系统目录选择窗口,请直接粘贴插件目录路径。" }
    }
    if (r.code !== 0) {
      if (/User canceled|-128/i.test(r.stderr)) return { ok: true, canceled: true }
      return { ok: false, fallback: "manual", error: "无法打开系统目录选择窗口,请直接粘贴插件目录路径。" }
    }
    const dir = String(r.stdout || "").trim().replace(/\/+$/, "") || "/"
    return { ok: true, canceled: false, dir }
  }

  // Linux: 需有图形会话,依次尝试 zenity / kdialog
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return { ok: false, fallback: "manual", error: "当前无图形桌面环境,请直接粘贴插件目录路径。" }
  }
  const z = await runPicker("zenity", ["--file-selection", "--directory", "--title=选择已有的 N.E.K.O. 插件目录"], timeoutMs)
  if (!z.spawnError && !z.timedOut) {
    if (z.code === 0 && z.stdout.trim()) return { ok: true, canceled: false, dir: z.stdout.trim() }
    if (z.code === 1) return { ok: true, canceled: true }
  }
  const k = await runPicker("kdialog", ["--getexistingdirectory", homedir()], timeoutMs)
  if (!k.spawnError && !k.timedOut) {
    if (k.code === 0 && k.stdout.trim()) return { ok: true, canceled: false, dir: k.stdout.trim() }
    if (k.code === 1) return { ok: true, canceled: true }
  }
  return { ok: false, fallback: "manual", error: "系统未安装 zenity/kdialog,请直接粘贴插件目录路径。" }
}
