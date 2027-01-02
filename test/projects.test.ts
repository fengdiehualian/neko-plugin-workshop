import { afterEach, describe, expect, test } from "bun:test"
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, renameSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, parse } from "node:path"
import { parseCheckIssues as agentParseCheckIssues } from "../src/index"
import {
  PROJECTS_FILE_MAX_BYTES,
  PROJECT_LINK_ID_RE,
  PROJECT_SLUG_RE,
  addLinkedProject,
  inspectLinkedProjects,
  listProjectArtifacts,
  resolveProjectArtifact,
  matchesOpenProjectArtifact,
  loadLinkedProjects,
  parseCheckIssues,
  pickDirectoryNative,
  removeLinkedProject,
  resolveLinkedProject,
  resolvePresetPluginRef,
  runPicker,
  runPluginCheck,
} from "../src/studio/projects.mjs"

const tmps: string[] = []
function makeTmp(prefix = "neko-proj-") {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tmps.push(dir)
  return dir
}

function makePlugin(parentDir: string, folderName: string, toml: string) {
  const dir = join(parentDir, folderName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin.toml"), toml, "utf8")
  writeFileSync(join(dir, "__init__.py"), "# plugin\n", "utf8")
  return dir
}

afterEach(() => {
  while (tmps.length) {
    const d = tmps.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch {}
  }
})

describe("src/studio/projects.mjs", () => {
  test("目录和指向目录外的 dist 都不能作为产物", () => {
    const root = makeTmp()
    const file = join(root, "projects.json")
    const dir = makePlugin(root, "folder", '[plugin]\nid = "demo"\n')
    const rec = addLinkedProject(file, dir, {}).item
    const item = inspectLinkedProjects(file).items[0]
    const sibling = join(root, "folder.neko-plugin")
    const outside = join(root, "outside")
    mkdirSync(outside)
    writeFileSync(join(outside, "demo.neko-plugin"), "outside")
    symlinkSync(outside, join(dir, "dist"), process.platform === "win32" ? "junction" : "dir")
    mkdirSync(sibling)
    expect(listProjectArtifacts(item)).toEqual([])
    expect(resolveProjectArtifact(file, rec.linkId, "dist")).toBeNull()
    expect(resolveProjectArtifact(file, rec.linkId, "sibling")).toBeNull()
  })

  // Windows 创建文件符号链接可能需要开发者模式。单独探测,不要把未运行的断言计为通过。
  const canLinkFile = (() => {
    if (process.platform !== "win32") return true
    const tmp = mkdtempSync(join(tmpdir(), "neko-link-probe-"))
    try {
      symlinkSync(join(tmp, "target"), join(tmp, "link"), "file")
      return true
    } catch (e: any) {
      if (e.code === "EPERM") return false
      throw e
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })()

  test.skipIf(!canLinkFile)("文件符号链接不能作为产物", () => {
    const root = makeTmp()
    const file = join(root, "projects.json")
    const dir = makePlugin(root, "folder", '[plugin]\nid = "demo"\n')
    const rec = addLinkedProject(file, dir, {}).item
    const item = inspectLinkedProjects(file).items[0]
    const target = join(root, "target")
    writeFileSync(target, "outside")
    symlinkSync(target, join(root, "folder.neko-plugin"), "file")
    expect(listProjectArtifacts(item)).toEqual([])
    expect(resolveProjectArtifact(file, rec.linkId, "sibling")).toBeNull()
  })

  test("校验后 dist 被替换为外部目录,即使预检和打开拿到同一个外部文件也拒绝", () => {
    const root = makeTmp()
    const file = join(root, "projects.json")
    const dir = makePlugin(root, "folder", '[plugin]\nid = "demo"\n')
    const { linkId } = addLinkedProject(file, dir, {}).item
    const dist = join(dir, "dist")
    const outside = join(root, "outside")
    mkdirSync(dist)
    mkdirSync(outside)
    writeFileSync(join(dist, "demo.neko-plugin"), "inside")
    writeFileSync(join(outside, "demo.neko-plugin"), "outside")
    const artifact = resolveProjectArtifact(file, linkId, "dist")!
    const verify = () => {
      const fd = openSync(artifact.path, "r")
      try { return matchesOpenProjectArtifact(artifact, fd) } finally { closeSync(fd) }
    }
    expect(verify()).toBe(true)
    renameSync(dist, join(dir, "old"))
    symlinkSync(outside, dist, process.platform === "win32" ? "junction" : "dir")
    // 模拟目录检查结束、lstat 尚未执行时发生替换。文件标识比对本身会通过。
    artifact.stat = lstatSync(artifact.path, { bigint: true })
    expect(verify()).toBe(false)
  })

  test("文件不存在时 loadLinkedProjects 返回空列表且不崩溃", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const r = loadLinkedProjects(file)
    expect(r.ok).toBe(true)
    expect(r.items).toEqual([])
    expect(existsSync(file)).toBe(false)
  })

  test("登记、去重、slug 冲突处理、实时回读与取消关联不删磁盘文件", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const ws = join(root, "workspace")
    mkdirSync(ws, { recursive: true })

    const p1 = makePlugin(root, "my_plugin", `[plugin]\nid = "my_plugin"\nname = "示例插件"\nversion = "0.2.0"\n\n[plugin_runtime]\nauto_start = true\n`)
    // 带双引号粘贴的路径也能正常清洗
    const r1 = addLinkedProject(file, `"${p1}"`, { workspace: ws, studioRoot: root })
    expect(r1.ok).toBe(true)
    expect(r1.alreadyLinked).toBe(false)
    expect(r1.item.slug).toBe("my_plugin")
    expect(PROJECT_SLUG_RE.test(r1.item.slug)).toBe(true)
    expect(PROJECT_LINK_ID_RE.test(r1.item.linkId)).toBe(true)
    expect(resolvePresetPluginRef(file, "ext:my_plugin")).toEqual({ ok: true, pluginRef: `ext:${r1.item.linkId}` })
    expect(r1.meta.id).toBe("my_plugin")
    expect(r1.meta.version).toBe("0.2.0")
    expect(r1.warnings.filter((w) => !w.includes("非 ASCII"))).toEqual([])

    // 重复关联同一目录 → 去重返回既有项
    const dupInput = process.platform === "win32" ? p1.toUpperCase() : p1
    const rDup = addLinkedProject(file, dupInput, { workspace: ws, studioRoot: root })
    expect(rDup.ok).toBe(true)
    expect(rDup.alreadyLinked).toBe(true)
    expect(rDup.item.slug).toBe("my_plugin")
    expect(loadLinkedProjects(file).items.length).toBe(1)

    // 同名不同路径 → 自动追加 -2 避免 slug 冲突
    const sub = join(root, "another")
    mkdirSync(sub, { recursive: true })
    const p2 = makePlugin(sub, "my_plugin", `[plugin]\nid = "my_plugin"\nname = "副本插件"\nversion = "0.3.0"\n`)
    const r2 = addLinkedProject(file, p2, { workspace: ws, studioRoot: root })
    expect(r2.ok).toBe(true)
    expect(r2.alreadyLinked).toBe(false)
    expect(r2.item.slug).toBe("my_plugin-2")
    expect(r2.warnings.some((w) => w.includes("auto_start"))).toBe(true)

    // resolveLinkedProject 二次校验并返回 meta
    const resolved = resolveLinkedProject(file, "my_plugin")
    expect(resolved.ok).toBe(true)
    expect(resolved.dir).toBe(p1)
    expect(resolved.meta.id).toBe("my_plugin")

    // inspectLinkedProjects 实时回读
    const inspected = inspectLinkedProjects(file)
    expect(inspected.ok).toBe(true)
    expect(inspected.items.length).toBe(2)
    expect(inspected.items[0].missing).toBe(false)
    expect(inspected.items[1].slug).toBe("my_plugin-2")

    // 取消关联只删配置记录,绝不碰磁盘上的任何插件文件
    const rm = removeLinkedProject(file, "my_plugin")
    expect(rm.ok).toBe(true)
    expect(existsSync(p1)).toBe(true)
    expect(existsSync(join(p1, "plugin.toml"))).toBe(true)
    expect(existsSync(join(p1, "__init__.py"))).toBe(true)
    expect(loadLinkedProjects(file).items.map((x) => x.slug)).toEqual(["my_plugin-2"])
    expect(resolveLinkedProject(file, "my_plugin").ok).toBe(false)
  })

  test("拒绝非法路径、根目录、主目录、workspace、studioRoot、缺 plugin.toml 与非法 id", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const ws = join(root, "workspace")
    mkdirSync(ws, { recursive: true })
    const opts = { workspace: ws, studioRoot: root }

    expect(addLinkedProject(file, "", opts).ok).toBe(false)
    expect(addLinkedProject(file, "relative/plugin", opts).ok).toBe(false)
    expect(addLinkedProject(file, parse(root).root, opts).ok).toBe(false)
    expect(addLinkedProject(file, homedir(), opts).ok).toBe(false)
    expect(addLinkedProject(file, ws, opts).ok).toBe(false)
    expect(addLinkedProject(file, root, opts).ok).toBe(false)
    expect(addLinkedProject(file, join(root, "no_such_dir"), opts).ok).toBe(false)

    // 目录存在但缺 plugin.toml
    const emptyDir = join(root, "empty_dir")
    mkdirSync(emptyDir, { recursive: true })
    const noToml = addLinkedProject(file, emptyDir, opts)
    expect(noToml.ok).toBe(false)
    expect(noToml.error).toContain("plugin.toml")

    // plugin.toml 中 id 不合法(含连字符或以数字开头)
    const badId = makePlugin(root, "bad_id_dir", `[plugin]\nid = "123-bad"\nname = "坏 ID"\nversion = "0.1.0"\n`)
    const rBad = addLinkedProject(file, badId, opts)
    expect(rBad.ok).toBe(false)
    expect(rBad.error).toContain("[plugin].id")
  })

  test("告警:目录名与 id 不一致、auto_start=false、中文路径", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const p = makePlugin(root, "中文插件目录", `[plugin]\nid = "demo_cn"\nname = "中文路径插件"\nversion = "1.0.0"\n\n[plugin_runtime]\nauto_start = false\n`)
    const r = addLinkedProject(file, p)
    expect(r.ok).toBe(true)
    expect(PROJECT_SLUG_RE.test(r.item.slug)).toBe(true)
    expect(r.warnings.some((w) => w.includes("不一致"))).toBe(true)
    expect(r.warnings.some((w) => w.includes("auto_start"))).toBe(true)
    expect(r.warnings.some((w) => w.includes("中文") || w.includes("非 ASCII"))).toBe(true)
  })

  test("目录被移动或删除后 inspectLinkedProjects 标 missing 且允许取消关联", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const p = makePlugin(root, "gone_plugin", `[plugin]\nid = "gone_plugin"\nname = "将被删"\nversion = "0.1.0"\n`)
    expect(addLinkedProject(file, p).ok).toBe(true)

    // 模拟用户外部删除目录
    rmSync(p, { recursive: true, force: true })

    const ins = inspectLinkedProjects(file)
    expect(ins.ok).toBe(true)
    expect(ins.items.length).toBe(1)
    expect(ins.items[0].missing).toBe(true)
    expect(resolveLinkedProject(file, "gone_plugin").ok).toBe(false)

    // 仍允许取消关联
    expect(removeLinkedProject(file, "gone_plugin").ok).toBe(true)
    expect(loadLinkedProjects(file).items).toEqual([])
  })

  test("损坏 JSON 或超 64 KB 时容错返回结构化错误且不覆盖原文件", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    mkdirSync(join(root, "runtime"), { recursive: true })

    writeFileSync(file, "{broken json", "utf8")
    const r1 = loadLinkedProjects(file)
    expect(r1.ok).toBe(false)
    expect(r1.error).toContain("JSON")

    const p = makePlugin(root, "good_p", `[plugin]\nid = "good_p"\nname = "好插件"\nversion = "0.1.0"\n`)
    expect(addLinkedProject(file, p).ok).toBe(false)
    expect(readFileSync(file, "utf8")).toBe("{broken json")

    // 超 64 KB
    writeFileSync(file, " ".repeat(PROJECTS_FILE_MAX_BYTES + 100), "utf8")
    const r2 = loadLinkedProjects(file)
    expect(r2.ok).toBe(false)
    expect(r2.error).toContain("64 KB")
  })

  test("原子写盘 rename 失败时自动清理 .tmp", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const p = makePlugin(root, "atomic_p", `[plugin]\nid = "atomic_p"\nname = "原子测试"\nversion = "0.1.0"\n`)
    const r = addLinkedProject(file, p, {}, {
      rename: () => { throw new Error("mock rename fail") },
    })
    expect(r.ok).toBe(false)
    expect(existsSync(`${file}.tmp`)).toBe(false)
  })

  test("解绑后关联同名目录 B:slug 可复用但 linkId 绝不复用,预设映射键随之隔离", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const dirA = makePlugin(join(root, "a"), "same_name", `[plugin]\nid = "demo"\nname = "A"\nversion = "0.1.0"\n`)
    const dirB = makePlugin(join(root, "b"), "same_name", `[plugin]\nid = "demo"\nname = "B"\nversion = "0.2.0"\n`)

    const a = addLinkedProject(file, dirA)
    expect(a.ok).toBe(true)
    expect(a.item.slug).toBe("same_name")
    expect(PROJECT_LINK_ID_RE.test(a.item.linkId)).toBe(true)

    expect(removeLinkedProject(file, "same_name").ok).toBe(true)

    const b = addLinkedProject(file, dirB)
    expect(b.ok).toBe(true)
    expect(b.item.slug).toBe("same_name")
    expect(PROJECT_LINK_ID_RE.test(b.item.linkId)).toBe(true)
    expect(b.item.linkId).not.toBe(a.item.linkId)

    expect(resolvePresetPluginRef(file, "ext:same_name")).toEqual({ ok: true, pluginRef: `ext:${b.item.linkId}` })
  })

  test("符号链接别名指向已关联目录时按真实目录去重,只关联一次", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const realDir = makePlugin(root, "real_plugin", `[plugin]\nid = "real_plugin"\nname = "真实目录"\nversion = "0.1.0"\n`)
    const aliasDir = join(root, "alias_plugin")
    symlinkSync(realDir, aliasDir, process.platform === "win32" ? "junction" : "dir")

    const r1 = addLinkedProject(file, realDir)
    expect(r1.ok).toBe(true)
    expect(r1.alreadyLinked).toBe(false)

    const r2 = addLinkedProject(file, aliasDir)
    expect(r2.ok).toBe(true)
    expect(r2.alreadyLinked).toBe(true)
    expect(r2.item.slug).toBe(r1.item.slug)
    expect(loadLinkedProjects(file).items.length).toBe(1)
  })

  test("关联后 plugin.toml 的 id 被改成非法值时 inspectLinkedProjects 标 validId=false", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const p = makePlugin(root, "edit_id", `[plugin]\nid = "edit_id"\nname = "可变"\nversion = "0.1.0"\n`)
    expect(addLinkedProject(file, p).ok).toBe(true)

    writeFileSync(join(p, "plugin.toml"), `[plugin]\nid = "demo-v2"\nname = "可变"\nversion = "0.1.0"\n`, "utf8")
    const ins = inspectLinkedProjects(file)
    expect(ins.items.length).toBe(1)
    expect(ins.items[0].missing).toBe(false)
    expect(ins.items[0].validId).toBe(false)
    expect(ins.items[0].warnings.some((w) => w.includes("[plugin].id"))).toBe(true)
  })

  // ---------------------------------------------------------------- K11:slug 与 linkId 字符空间隔离

  test("resolvePresetPluginRef:slug 命中优先映射为 ext:<linkId>;只有当前登记过的 linkId 可直通;未登记 ext:lnk_* 一律 404", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    mkdirSync(join(root, "runtime"), { recursive: true })
    const dir = makePlugin(root, "demo", `[plugin]\nid = "demo"\nname = "演示"\nversion = "0.1.0"\n`)
    // 旧版本/手写清单:slug 本身就是 lnk_ 形态(与 linkId 撞同一个字符空间)
    expect(PROJECT_SLUG_RE.test("lnk_12345678")).toBe(true)
    expect(PROJECT_LINK_ID_RE.test("lnk_12345678")).toBe(true)
    const legacyLinkId = "lnk_AAAAAAAA"
    const otherLinkId = "lnk_BBBBBBBB"
    writeFileSync(file, JSON.stringify({
      version: 1,
      items: [
        { slug: "lnk_12345678", linkId: legacyLinkId, dir, addedAt: "2026-01-01T00:00:00.000Z" },
        { slug: "demo_same", linkId: otherLinkId, dir, addedAt: "2026-01-01T00:00:00.000Z" },
      ],
    }, null, 2) + "\n", "utf8")

    // lnk_ 形态的 slug 必须按当前条目的 slug 精确查表映射到 ext:<linkId>,不能当 linkId 原样透传
    expect(resolvePresetPluginRef(file, "ext:lnk_12345678")).toEqual({ ok: true, pluginRef: `ext:${legacyLinkId}` })
    expect(resolvePresetPluginRef(file, "ext:demo_same")).toEqual({ ok: true, pluginRef: `ext:${otherLinkId}` })
    // 当前条目登记过的 linkId 可以直通(历史预设按 linkId 直查)
    expect(resolvePresetPluginRef(file, `ext:${legacyLinkId}`)).toEqual({ ok: true, pluginRef: `ext:${legacyLinkId}` })
    expect(resolvePresetPluginRef(file, `ext:${otherLinkId}`)).toEqual({ ok: true, pluginRef: `ext:${otherLinkId}` })
    // 未登记的 ext:lnk_* 不再凭形态放行
    const unregistered = resolvePresetPluginRef(file, "ext:lnk_zzzzzzzz")
    expect(unregistered.ok).toBe(false)
    expect(unregistered.status).toBe(404)
    expect(resolvePresetPluginRef(file, "ext:no_such_slug")).toMatchObject({ ok: false, status: 404 })
    // 形态不合法 400;非 ext: 原样返回
    expect(resolvePresetPluginRef(file, "ext:")).toMatchObject({ ok: false, status: 400 })
    expect(resolvePresetPluginRef(file, "ext:bad key!")).toMatchObject({ ok: false, status: 400 })
    expect(resolvePresetPluginRef(file, "ws:demo")).toEqual({ ok: true, pluginRef: "ws:demo" })

    // 旧条目解绑后,原来的 linkId 也不能再直通(查询预设不会漏出旧项目残留)
    expect(removeLinkedProject(file, "lnk_12345678").ok).toBe(true)
    expect(resolvePresetPluginRef(file, `ext:${legacyLinkId}`)).toMatchObject({ ok: false, status: 404 })
    expect(resolvePresetPluginRef(file, "ext:lnk_12345678")).toMatchObject({ ok: false, status: 404 })
  })

  test("lnk_ 形态的目录名生成的 slug 避开 linkId 形态;解绑重绑同名新目录时预设映射不再撞到 linkId", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const dirA = makePlugin(join(root, "a"), "lnk_12345678", `[plugin]\nid = "demo_lnk"\nname = "A"\nversion = "0.1.0"\n`)
    const dirB = makePlugin(join(root, "b"), "lnk_12345678", `[plugin]\nid = "demo_lnk"\nname = "B"\nversion = "0.2.0"\n`)

    const a = addLinkedProject(file, dirA)
    expect(a.ok).toBe(true)
    expect(PROJECT_SLUG_RE.test(a.item.slug)).toBe(true)
    expect(PROJECT_LINK_ID_RE.test(a.item.slug)).toBe(false)
    expect(PROJECT_LINK_ID_RE.test(a.item.linkId)).toBe(true)
    expect(resolvePresetPluginRef(file, `ext:${a.item.slug}`)).toEqual({ ok: true, pluginRef: `ext:${a.item.linkId}` })

    expect(removeLinkedProject(file, a.item.slug).ok).toBe(true)
    const b = addLinkedProject(file, dirB)
    expect(b.ok).toBe(true)
    expect(PROJECT_LINK_ID_RE.test(b.item.slug)).toBe(false)
    expect(b.item.linkId).not.toBe(a.item.linkId)
    // 同名目录复用 slug,但映射到新的 linkId;旧 linkId 不再可通过校验
    expect(resolvePresetPluginRef(file, `ext:${b.item.slug}`)).toEqual({ ok: true, pluginRef: `ext:${b.item.linkId}` })
    expect(resolvePresetPluginRef(file, `ext:${b.item.linkId}`)).toEqual({ ok: true, pluginRef: `ext:${b.item.linkId}` })
    expect(resolvePresetPluginRef(file, `ext:${a.item.linkId}`)).toMatchObject({ ok: false, status: 404 })
  })

  // ---------------------------------------------------------------- K12:无法识别的条目不被写没

  test("无法识别的条目只计 skipped,新增/取消关联写回时原样保留;inspectLinkedProjects 透出 skipped", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    mkdirSync(join(root, "runtime"), { recursive: true })
    const pGood = makePlugin(root, "good_one", `[plugin]\nid = "good_one"\nname = "好"\nversion = "0.1.0"\n`)
    const pNew = makePlugin(root, "new_one", `[plugin]\nid = "new_one"\nname = "新"\nversion = "0.1.0"\n`)
    const badEntries: any[] = [
      { slug: "bad_link", linkId: "not_lnk", dir: pGood, addedAt: "2026-01-01T00:00:00.000Z" }, // linkId 形态不合法
      { slug: "rel_dir", dir: "relative/path", addedAt: "2026-01-01T00:00:00.000Z" },          // dir 不是绝对路径
      { slug: "no_time", dir: pGood },                                                           // 缺 addedAt
      "not-an-object",
      null,
    ]
    const doc = {
      version: 1,
      items: [
        { slug: "good_one", linkId: "lnk_good_0001", dir: pGood, addedAt: "2026-01-01T00:00:00.000Z" },
        ...badEntries,
      ],
    }
    writeFileSync(file, JSON.stringify(doc, null, 2) + "\n", "utf8")

    const loaded = loadLinkedProjects(file)
    expect(loaded.ok).toBe(true)
    expect(loaded.items.map((x: any) => x.slug)).toEqual(["good_one"])
    expect(loaded.skipped).toBe(badEntries.length)

    const ins = inspectLinkedProjects(file)
    expect(ins.ok).toBe(true)
    expect(ins.skipped).toBe(badEntries.length)
    expect(ins.items.map((x: any) => x.slug)).toEqual(["good_one"])

    // 新增关联:无法识别的条目一条不少、内容原样
    const add = addLinkedProject(file, pNew)
    expect(add.ok).toBe(true)
    const afterAdd = JSON.parse(readFileSync(file, "utf8"))
    expect(afterAdd.items).toHaveLength(1 + badEntries.length + 1)
    expect(afterAdd.items.slice(1, 1 + badEntries.length)).toEqual(badEntries)
    expect(afterAdd.items[0].slug).toBe("good_one")
    expect(afterAdd.items[afterAdd.items.length - 1].slug).toBe("new_one")

    // 取消关联:同样不删无法识别的条目
    expect(removeLinkedProject(file, "good_one").ok).toBe(true)
    const afterRemove = JSON.parse(readFileSync(file, "utf8"))
    expect(afterRemove.items.slice(0, badEntries.length)).toEqual(badEntries)
    expect(afterRemove.items).toHaveLength(badEntries.length + 1)
    expect(afterRemove.items[afterRemove.items.length - 1].slug).toBe("new_one")
  })

  // ---------------------------------------------------------------- K45:已存在的 .tmp 不覆盖不删除

  test("预先存在的 .tmp 不被覆盖也不被删除;检查之后被抢占(EEXIST)同样不碰它", () => {
    const root = makeTmp()
    const file = join(root, "runtime", "projects.json")
    const p = makePlugin(root, "tmp_guard", `[plugin]\nid = "tmp_guard"\nname = "临时文件保护"\nversion = "0.1.0"\n`)
    mkdirSync(join(root, "runtime"), { recursive: true })
    writeFileSync(`${file}.tmp`, "PRE-EXISTING TMP", "utf8")

    // 写之前就存在:直接拒绝,原 .tmp 内容不动,正式文件不生成
    const r1 = addLinkedProject(file, p)
    expect(r1.ok).toBe(false)
    expect(r1.error).toContain("已被占用")
    expect(readFileSync(`${file}.tmp`, "utf8")).toBe("PRE-EXISTING TMP")
    expect(existsSync(file)).toBe(false)

    // 模拟检查时没看见、写入时被别的程序抢占:独占创建(wx)报 EEXIST,不覆盖也不删除
    const r2 = addLinkedProject(file, p, {}, {
      exists: (x: string) => (x === `${file}.tmp` ? false : existsSync(x)),
    })
    expect(r2.ok).toBe(false)
    expect(r2.error).toContain("已被占用")
    expect(readFileSync(`${file}.tmp`, "utf8")).toBe("PRE-EXISTING TMP")
    expect(existsSync(file)).toBe(false)
  })

  // ---------------------------------------------------------------- K44:生产副本 parseCheckIssues

  test("parseCheckIssues(projects.mjs 生产副本)与 src/index.ts 规则一致,常见错误带 file/hint", () => {
    const samples = [
      "[FAIL] demo4_broken: check found 2 error(s), 4 warning(s)\n  [ERROR] Python syntax error in __init__.py: '{' was never closed at line 7\n  [ERROR] Python syntax error in __init__.py: '{' was never closed at line 7",
      "[FAIL] check: failed to parse TOML file 'C:\\p\\plugin.toml': Invalid statement (at line 1, column 1)",
      "[ERROR] [plugin].version must be a non-empty string",
      "[ERROR] plugin.entry class 'NoSuchClass' was not found in __init__.py",
      "  [WARNING] .vscode/settings.json is missing",
      "[ERROR] 未识别的普通错误",
    ]
    for (const raw of samples) {
      expect(parseCheckIssues(raw)).toEqual(agentParseCheckIssues(raw))
    }

    const syn = parseCheckIssues(
      "[FAIL] demo4_broken: check found 2 error(s), 4 warning(s)\n  [ERROR] Python syntax error in __init__.py: '{' was never closed at line 7\n  [ERROR] Python syntax error in __init__.py: '{' was never closed at line 7",
    )
    expect(syn.length).toBe(1) // 重复行去重
    expect(syn[0]).toMatchObject({ severity: "error", file: "__init__.py", line: 7 })
    expect(syn[0].hint).toContain("第 7 行")

    const toml = parseCheckIssues("[FAIL] check: failed to parse TOML file 'C:\\p\\plugin.toml': Invalid statement (at line 1, column 1)")
    expect(toml.length).toBe(1)
    expect(toml[0].file).toContain("plugin.toml")
    expect(toml[0].hint).toContain("BOM")

    const field = parseCheckIssues("[ERROR] [plugin].version must be a non-empty string")
    expect(field[0].hint).toContain("version")

    const cls = parseCheckIssues("[ERROR] plugin.entry class 'NoSuchClass' was not found in __init__.py")
    expect(cls[0].file).toBe("__init__.py")
    expect(cls[0].hint).toContain("plugin.plugins.<id>")

    const warn = parseCheckIssues("  [WARNING] .vscode/settings.json is missing")
    expect(warn).toEqual([{ severity: "warning", message: ".vscode/settings.json is missing" }])
  })

  // ---------------------------------------------------------------- K32 / K20:runPluginCheck

  function makeCheckRepo(root: string, name: string, cliBody: string) {
    const repo = join(root, name)
    mkdirSync(join(repo, "plugin", "neko_plugin_cli"), { recursive: true })
    writeFileSync(join(repo, "plugin", "neko_plugin_cli", "cli.py"), cliBody, "utf8")
    return repo
  }

  function checkCli(stdoutText: string, exitCode = 0, stderrText = "") {
    return `process.stdout.write(${JSON.stringify(stdoutText)});\n`
      + `process.stderr.write(${JSON.stringify(stderrText)});\n`
      + `process.exitCode = ${exitCode};\n`
  }

  test("runPluginCheck:未配置源码目录/缺 plugin.toml 回 400,坏解释器回 500,超时回 504", async () => {
    const root = makeTmp()
    const pluginDir = makePlugin(root, "demo_plugin", `[plugin]\nid = "demo_plugin"\nname = "演示"\nversion = "0.1.0"\n`)
    const repo = makeCheckRepo(root, "hang_repo", "setInterval(() => {}, 1000)\n")

    const noRepo = await runPluginCheck("", pluginDir)
    expect(noRepo).toMatchObject({ ok: false, status: 400 })
    expect(noRepo.error).toContain("N.E.K.O. 源码目录")

    const noPlugin = await runPluginCheck(repo, "")
    expect(noPlugin).toMatchObject({ ok: false, status: 400 })
    expect(noPlugin.error).toContain("plugin.toml")

    const badPython = await runPluginCheck(repo, pluginDir, { python: join(root, "no_such_python.exe"), timeoutMs: 5000 })
    expect(badPython).toMatchObject({ ok: false, status: 500 })
    expect(badPython.error).toContain("无法运行 Python")

    const t0 = Date.now()
    const timedOut = await runPluginCheck(repo, pluginDir, { python: process.execPath, timeoutMs: 300 })
    expect(timedOut).toMatchObject({ ok: false, status: 504 })
    expect(timedOut.error).toContain("体检超时")
    expect(Date.now() - t0).toBeLessThan(8000)
  })

  test("runPluginCheck:exit 0 解析 [ERROR]/[WARNING] 与计数,并把 siteDir 放进 PYTHONPATH", async () => {
    const root = makeTmp()
    const pluginDir = makePlugin(root, "demo_plugin", `[plugin]\nid = "demo_plugin"\nname = "演示"\nversion = "0.1.0"\n`)
    const siteDir = join(root, "_site")
    mkdirSync(siteDir, { recursive: true })
    const outText = [
      "[FAIL] demo: check found 2 error(s), 1 warning(s)",
      "  [ERROR] Python syntax error in __init__.py: '{' was never closed at line 7",
      "  [ERROR] [plugin].version must be a non-empty string",
      "  [WARNING] .vscode/settings.json is missing",
    ].join("\n") + "\n"
    const repo = makeCheckRepo(root, "ok_repo",
      checkCli(outText, 0) + "process.stdout.write('PYTHONPATH=' + (process.env.PYTHONPATH || '') + '|UTF=' + (process.env.PYTHONUTF8 || '') + '\\n');\n")

    const r = await runPluginCheck(repo, pluginDir, { python: process.execPath, siteDir })
    expect(r.ok).toBe(true)
    expect(r.passed).toBe(true)
    expect(r.exitCode).toBe(0)
    expect(r.errors).toBe(2)
    expect(r.warnings).toBe(1)
    expect(r.issues.map((i: any) => [i.severity, i.file || "", i.line || ""])).toEqual([
      ["error", "__init__.py", 7],
      ["error", "", ""],
      ["warning", "", ""],
    ])
    expect(r.issues[0].hint).toContain("第 7 行")
    expect(r.issues[1].hint).toContain("version")
    expect(r.raw).toContain(`PYTHONPATH=${siteDir}`)
    expect(r.raw).toContain("|UTF=1")
  })

  test("runPluginCheck:非零退出时解析结构化错误,无结构化错误/编码错误补 issue 与 hint", async () => {
    const root = makeTmp()
    const pluginDir = makePlugin(root, "demo_plugin", `[plugin]\nid = "demo_plugin"\nname = "演示"\nversion = "0.1.0"\n`)

    const structured = await runPluginCheck(
      makeCheckRepo(root, "structured", checkCli("[ERROR] plugin.entry class 'NoSuchClass' was not found in __init__.py\n", 2)),
      pluginDir, { python: process.execPath },
    )
    expect(structured.ok).toBe(true)
    expect(structured.passed).toBe(false)
    expect(structured.exitCode).toBe(2)
    expect(structured.errors).toBe(1)
    expect(structured.issues.length).toBe(1)
    expect(structured.issues[0].file).toBe("__init__.py")
    expect(structured.issues[0].hint).toContain("plugin.plugins.<id>")

    const crashed = await runPluginCheck(
      makeCheckRepo(root, "crashed", checkCli("", 3, "Traceback (most recent call last):\n  boom\n")),
      pluginDir, { python: process.execPath },
    )
    expect(crashed.passed).toBe(false)
    expect(crashed.issues.length).toBe(1)
    expect(crashed.issues[0].severity).toBe("error")
    expect(crashed.issues[0].message).toContain("check 异常退出(exit 3)")
    expect(crashed.issues[0].hint).toContain("plugin.toml")

    const decodeErr = await runPluginCheck(
      makeCheckRepo(root, "decode", checkCli("", 1, "UnicodeDecodeError: 'utf-8' codec can't decode byte 0xff\n")),
      pluginDir, { python: process.execPath },
    )
    expect(decodeErr.passed).toBe(false)
    expect(decodeErr.issues[0].message).toContain("不是合法 UTF-8")
    expect(decodeErr.issues[0].hint).toContain("UTF-8")
  })

  test("runPluginCheck:多字节字符被切在两个 data 块之间时流式解码,文件名/提示不乱码", async () => {
    const root = makeTmp()
    const pluginDir = makePlugin(root, "demo_plugin", `[plugin]\nid = "demo_plugin"\nname = "演示"\nversion = "0.1.0"\n`)
    const line = "  [ERROR] Python syntax error in 中文.py: 括号未闭合 at line 12\n"
    const warnLine = "  [WARNING] 提示:目录 中文路径正常\n"
    const cli = [
      `const out = Buffer.from(${JSON.stringify(line)}, "utf8")`,
      "const cut = out.indexOf(Buffer.from('中', 'utf8')) + 1",
      "process.stdout.write(out.subarray(0, cut), () => setTimeout(() => {",
      "  process.stdout.write(out.subarray(cut))",
      "}, 40))",
      `const err = Buffer.from(${JSON.stringify(warnLine)}, "utf8")`,
      "const ecut = err.indexOf(Buffer.from('中', 'utf8')) + 1",
      "process.stderr.write(err.subarray(0, ecut), () => setTimeout(() => {",
      "  process.stderr.write(err.subarray(ecut))",
      "}, 40))",
    ].join("\n") + "\n"
    const r = await runPluginCheck(makeCheckRepo(root, "chunked", cli), pluginDir, { python: process.execPath })
    expect(r.ok).toBe(true)
    expect(r.passed).toBe(true)
    expect(JSON.stringify(r)).not.toContain("\uFFFD")
    expect(r.issues[0].file).toBe("中文.py")
    expect(r.issues[0].line).toBe(12)
    expect(r.issues[0].message).toBe("Python 语法错误:括号未闭合")
    expect(r.issues[0].hint).toContain("中文.py")
    expect(r.issues[0].hint).toContain("第 12 行")
    const warn = r.issues.find((i: any) => i.severity === "warning")
    expect(warn.message).toBe("提示:目录 中文路径正常")
  })

  // ---------------------------------------------------------------- K20 / K32:runPicker 与 pickDirectoryNative

  test("runPicker:stdout/stderr 流式解码跨块多字节字符;超时与启动失败返回结构化结果", async () => {
    const root = makeTmp()
    const script = join(root, "picker.mjs")
    writeFileSync(script, [
      "const out = Buffer.from('/home/用户/插件目录\\n', 'utf8')",
      "const cut = out.indexOf(Buffer.from('用', 'utf8')) + 1",
      "process.stdout.write(out.subarray(0, cut), () => setTimeout(() => {",
      "  process.stdout.write(out.subarray(cut))",
      "}, 40))",
      "const err = Buffer.from('提示:路径含中文\\n', 'utf8')",
      "const ecut = err.indexOf(Buffer.from('中', 'utf8')) + 1",
      "process.stderr.write(err.subarray(0, ecut), () => setTimeout(() => {",
      "  process.stderr.write(err.subarray(ecut))",
      "}, 40))",
    ].join("\n") + "\n", "utf8")
    const r = await runPicker(process.execPath, [script], 10_000)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe("/home/用户/插件目录\n")
    expect(r.stderr).toBe("提示:路径含中文\n")
    expect(JSON.stringify(r)).not.toContain("\uFFFD")

    const hang = join(root, "hang.mjs")
    writeFileSync(hang, "setInterval(() => {}, 1000)\n", "utf8")
    const timedOut = await runPicker(process.execPath, [hang], 250)
    expect(timedOut.timedOut).toBe(true)

    const missing = await runPicker(join(root, "no_such_picker_cmd.exe"), [], 5000)
    expect(missing.spawnError).toBeTruthy()
    expect(missing.code).toBe(-1)
  })

  test("pickDirectoryNative:各平台成功/取消/回退 manual 分支与 prompt 文案", async () => {
    type PickerCall = { cmd: string; args: string[]; timeoutMs: number }
    const calls: PickerCall[] = []
    const fake = (responses: Record<string, any>) => async (cmd: string, args: string[], timeoutMs: number) => {
      calls.push({ cmd, args, timeoutMs })
      return responses[cmd] || { spawnError: "ENOENT", code: -1, stdout: "", stderr: "" }
    }
    const reset = () => { calls.length = 0 }

    // Linux 无图形会话:不 spawn 直接回退
    reset()
    expect(await pickDirectoryNative({ platform: "linux", env: {}, runPicker: fake({}) })).toEqual({
      ok: false, fallback: "manual", error: "当前无图形桌面环境,请直接粘贴插件目录路径。",
    })
    expect(calls).toEqual([])

    // Linux:zenity / kdialog 都起不来 → 回退 manual
    reset()
    const missing = await pickDirectoryNative({ platform: "linux", env: { DISPLAY: ":0" }, runPicker: fake({}) })
    expect(missing.ok).toBe(false)
    expect(missing.fallback).toBe("manual")
    expect(missing.error).toContain("zenity/kdialog")
    expect(calls.map((c) => c.cmd)).toEqual(["zenity", "kdialog"])
    expect(calls[0].args).toContain("--file-selection")
    expect(calls[0].args).toContain("--directory")

    // Linux:zenity 取消
    reset()
    expect(await pickDirectoryNative({
      platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" },
      runPicker: fake({ zenity: { code: 1, stdout: "", stderr: "" } }),
    })).toEqual({ ok: true, canceled: true })
    expect(calls.map((c) => c.cmd)).toEqual(["zenity"])

    // Linux:zenity 失败 → 退回 kdialog 成功(中文路径原样返回)
    reset()
    expect(await pickDirectoryNative({
      platform: "linux", env: { DISPLAY: ":0" },
      runPicker: fake({
        zenity: { code: 5, stdout: "", stderr: "display error" },
        kdialog: { code: 0, stdout: "/home/用户/插件目录\n", stderr: "" },
      }),
    })).toEqual({ ok: true, canceled: false, dir: "/home/用户/插件目录" })
    expect(calls.map((c) => c.cmd)).toEqual(["zenity", "kdialog"])
    expect(calls[1].args[0]).toBe("--getexistingdirectory")

    // win32:成功,且 prompt 文案进入 PowerShell 脚本
    reset()
    expect(await pickDirectoryNative({
      platform: "win32",
      prompt: { title: "选 N.E.K.O. 源码", pick: "选择已有的 N.E.K.O. 源码目录", manual: "源码文件夹路径" },
      runPicker: fake({ "powershell.exe": { code: 0, stdout: "D:\\插件\\demo\r\n", stderr: "" } }),
    })).toEqual({ ok: true, canceled: false, dir: "D:\\插件\\demo" })
    expect(calls.map((c) => c.cmd)).toEqual(["powershell.exe"])
    expect(calls[0].args).toContain("-STA")
    const script = calls[0].args[calls[0].args.length - 1]
    expect(script).toContain("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8")
    expect(script).toContain("$f.Text = '选 N.E.K.O. 源码'")
    expect(script).toContain("$d.Description = '选择已有的 N.E.K.O. 源码目录'")

    // win32:取消与失败回退(manual 文案跟着 prompt 走)
    expect(await pickDirectoryNative({
      platform: "win32",
      runPicker: fake({ "powershell.exe": { code: 0, stdout: "", stderr: "" } }),
    })).toEqual({ ok: true, canceled: true })
    expect(await pickDirectoryNative({
      platform: "win32",
      prompt: { manual: "源码文件夹路径" },
      runPicker: fake({ "powershell.exe": { timedOut: true, code: -1, stdout: "", stderr: "" } }),
    })).toEqual({ ok: false, fallback: "manual", error: "无法打开系统目录选择窗口,请直接粘贴源码文件夹路径。" })

    // darwin:取消(-128)、成功(去掉末尾斜杠)、失败回退
    reset()
    expect(await pickDirectoryNative({
      platform: "darwin",
      runPicker: fake({ osascript: { code: 1, stdout: "", stderr: "execution error: User canceled. (-128)" } }),
    })).toEqual({ ok: true, canceled: true })
    expect(calls.map((c) => c.cmd)).toEqual(["osascript"])
    expect(calls[0].args[0]).toBe("-e")
    expect(calls[0].args[1]).toContain("choose folder with prompt")
    expect(await pickDirectoryNative({
      platform: "darwin",
      runPicker: fake({ osascript: { code: 0, stdout: "/Users/me/插件/\n", stderr: "" } }),
    })).toEqual({ ok: true, canceled: false, dir: "/Users/me/插件" })
    expect(await pickDirectoryNative({
      platform: "darwin",
      runPicker: fake({ osascript: { code: 2, stdout: "", stderr: "boom" } }),
    })).toEqual({ ok: false, fallback: "manual", error: "无法打开系统目录选择窗口,请直接粘贴插件目录路径。" })
  })
})
