import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, parse } from "node:path"
import {
  PROJECTS_FILE_MAX_BYTES,
  PROJECT_LINK_ID_RE,
  PROJECT_SLUG_RE,
  addLinkedProject,
  inspectLinkedProjects,
  loadLinkedProjects,
  removeLinkedProject,
  resolveLinkedProject,
  resolvePresetPluginRef,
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
})
