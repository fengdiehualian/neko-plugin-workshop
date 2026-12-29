import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// 守卫(阶段3 3F):专家文档被删除或改名时,必须在 workbench/retired-files.json 登记旧路径 + 旧 sha256,
// 否则旧安装里的旧文件永远不会被 cleanup-retired.ps1 清理(它只删名单内且哈希匹配的精确路径)。
// 基线只增不减:当前 experts/ 下 29 个文件 + 历史已删的 references/system.llm。
// 新增/改名专家文件时把新路径追加进基线;删除/改名旧文件时把旧路径登记进 retired-files.json。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const MANIFEST_REL = "workbench/retired-files.json"
const CLEANUP_REL = "workbench/cleanup-retired.ps1"
const SHIPPED_EXPERT_FILES = [
  "experts/README.md",
  "experts/neko-plugin-ops/.codebuddy-plugin/plugin.json",
  "experts/neko-plugin-ops/README.md",
  "experts/neko-plugin-ops/intro.html",
  "experts/neko-plugin-ops/settings.json",
  "experts/neko-plugin-ops/agents/neko-architect.md",
  "experts/neko-plugin-ops/agents/neko-planner.md",
  "experts/neko-plugin-ops/agents/neko-plugin-dev.md",
  "experts/neko-plugin-ops/agents/neko-plugin-ops-team-lead.md",
  "experts/neko-plugin-ops/agents/neko-reliability.md",
  "experts/neko-plugin-ops/agents/neko-reviewer.md",
  "experts/neko-plugin-ops/agents/neko-security.md",
  "experts/neko-plugin-ops/agents/neko-simplifier.md",
  "experts/neko-plugin-ops/agents/neko-skill-ops.md",
  "experts/neko-plugin-ops/agents/neko-tdd.md",
  "experts/neko-plugin-ops/avatars/neko-architect.jpg",
  "experts/neko-plugin-ops/avatars/neko-planner.jpg",
  "experts/neko-plugin-ops/avatars/neko-plugin-dev.jpg",
  "experts/neko-plugin-ops/avatars/neko-plugin-ops-team-lead.jpg",
  "experts/neko-plugin-ops/avatars/neko-reliability.jpg",
  "experts/neko-plugin-ops/avatars/neko-reviewer.jpg",
  "experts/neko-plugin-ops/avatars/neko-security.jpg",
  "experts/neko-plugin-ops/avatars/neko-simplifier.jpg",
  "experts/neko-plugin-ops/avatars/neko-skill-ops.jpg",
  "experts/neko-plugin-ops/avatars/neko-tdd.jpg",
  "experts/neko-plugin-ops/avatars/team.jpg",
  "experts/neko-plugin-ops/references/neko-market-patterns.md",
  "experts/neko-plugin-ops/references/neko-sources.md",
  "experts/neko-plugin-ops/references/plugin-system-prompt-template.md",
  // 历史文件:阶段1 已从仓库删除,必须留在清理名单里
  "experts/neko-plugin-ops/references/system.llm",
]

function walkFiles(dir: string, base = dir): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name)
    if (e.isDirectory()) out.push(...walkFiles(abs, base))
    else out.push(abs.slice(base.length + 1).replace(/\\/g, "/"))
  }
  return out.sort()
}

// 与 workbench/cleanup-retired.ps1 的 Test-SafeRelPath 同口径
const SAFE_REL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/
const PROTECTED_DIRS = ["runtime/", "workspace/", "market-corpus/", "_engine/", "_tools/", "_bin/", "_py/", "_site/", "_zcode/"]
function isSafeRetiredPath(p: string): boolean {
  if (typeof p !== "string" || !SAFE_REL_RE.test(p)) return false
  for (const part of p.split("/")) {
    if (part === "." || part === ".." || part.endsWith(".")) return false
  }
  const lower = p.toLowerCase()
  if (lower === "wb-studio.config.json" || lower === "runtime" || lower === "workspace") return false
  for (const dir of PROTECTED_DIRS) if (lower.startsWith(dir)) return false
  return true
}

/**
 * 纯函数守卫:检查「基线里曾随包发布的 experts/ 文件」与「当前磁盘 experts/ 文件」和清理名单是否对得上。
 * 返回问题列表(空数组=通过)。
 */
function findUnregisteredExpertRetirements(baseline: string[], onDisk: string[], manifest: unknown): string[] {
  const problems: string[] = []
  const base = new Set(baseline)
  const disk = new Set(onDisk)
  if (base.size !== baseline.length) problems.push("基线有重复路径")
  const files = (manifest as any)?.files
  if (!Array.isArray(files)) {
    problems.push("retired-files.json 缺少 files 数组")
    return problems
  }
  const seen = new Set<string>()
  for (const e of files) {
    if (!e || typeof e !== "object") {
      problems.push("retired-files.json 有非对象条目")
      continue
    }
    const p = typeof e.path === "string" ? e.path : ""
    const sha = typeof e.sha256 === "string" ? e.sha256 : ""
    if (!isSafeRetiredPath(p)) problems.push("清理名单路径不合规(cleanup-retired.ps1 会拒绝): " + JSON.stringify(p))
    if (!/^[0-9a-fA-F]{64}$/.test(sha)) problems.push("清理名单 sha256 不是 64 位十六进制: " + JSON.stringify(p))
    if (seen.has(p)) problems.push("清理名单重复条目: " + p)
    seen.add(p)
    if (p.startsWith("experts/")) {
      if (!base.has(p)) problems.push("清理名单里的 experts/ 路径不在基线内: " + p)
      if (disk.has(p)) problems.push("清理名单里的路径当前仍在磁盘上(可能误删新文件): " + p)
    }
  }
  // 基线里曾发布过、现在磁盘上没有了(删除/改名):必须登记清理名单
  for (const p of baseline) {
    if (disk.has(p)) continue
    if (!seen.has(p)) problems.push("专家文件已删除或改名但未登记清理名单: " + p)
  }
  // 磁盘上的 experts/ 文件必须在基线内(新增/改名后的新路径必须更新基线,以后删除才能被守卫抓住)
  for (const p of onDisk) {
    if (!base.has(p)) problems.push("磁盘上的专家文件不在基线内(新增或改名后请更新基线): " + p)
  }
  return problems
}

describe("专家文档删除/改名清理守卫(3F)", () => {
  test("守卫:基线内缺失(删除/改名)的专家文件都已在 retired-files.json 登记,磁盘文件都在基线内,名单条目合法且不在磁盘", () => {
    const onDisk = walkFiles(join(ROOT, "experts")).map((p) => "experts/" + p)
    const manifest = JSON.parse(readFileSync(join(ROOT, MANIFEST_REL), "utf8"))
    // 守卫基线自身:当前 29 个文件 + 历史 system.llm 都在
    expect(SHIPPED_EXPERT_FILES.length).toBeGreaterThanOrEqual(30)
    expect(new Set(SHIPPED_EXPERT_FILES).size).toBe(SHIPPED_EXPERT_FILES.length)
    expect(SHIPPED_EXPERT_FILES).toContain("experts/neko-plugin-ops/agents/neko-tdd.md")
    expect(SHIPPED_EXPERT_FILES).toContain("experts/neko-plugin-ops/references/neko-market-patterns.md")
    expect(SHIPPED_EXPERT_FILES).toContain("experts/neko-plugin-ops/references/system.llm")
    // 守卫用的路径正则与清理脚本一致
    const cleanup = readFileSync(join(ROOT, CLEANUP_REL), "utf8")
    expect(cleanup).toContain("^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)+$")
    expect(cleanup).toContain("^[0-9a-fA-F]{64}$")
    // 真仓库断言:删除/改名专家文档却没登记清理名单时,这里会失败并列出缺失路径
    const problems = findUnregisteredExpertRetirements(SHIPPED_EXPERT_FILES, onDisk, manifest)
    expect(problems, "专家文档删除/改名未登记清理名单:\n" + problems.join("\n")).toEqual([])
  })

  test("守卫自测:合成数据下删除/改名未登记必报错,登记合法条目才通过", () => {
    const A = "experts/neko-plugin-ops/agents/a.md"
    const B = "experts/neko-plugin-ops/agents/b.md"
    const C = "experts/neko-plugin-ops/agents/c.md"
    const sha = "a".repeat(64)
    // 删除 A 未登记
    expect(findUnregisteredExpertRetirements([A, B], [B], { files: [] }).join("\n")).toContain(A)
    // A 改名为 C:旧路径 A 未登记 + 新路径 C 不在基线
    const renamed = findUnregisteredExpertRetirements([A, B], [B, C], { files: [] })
    expect(renamed.join("\n")).toContain(A)
    expect(renamed.join("\n")).toContain(C)
    // 登记合法条目后通过
    expect(findUnregisteredExpertRetirements([A, B], [B], { files: [{ path: A, sha256: sha }] })).toEqual([])
    // 坏哈希/通配/.. 路径报错
    expect(findUnregisteredExpertRetirements([A, B], [B], { files: [{ path: A, sha256: "not-a-sha" }] }).length).toBeGreaterThan(0)
    expect(findUnregisteredExpertRetirements([A, B], [B], { files: [{ path: "experts/*.md", sha256: sha }] }).join("\n")).toContain("不合规")
    expect(findUnregisteredExpertRetirements([A, B], [B], { files: [{ path: "experts/../runtime/x", sha256: sha }] }).join("\n")).toContain("不合规")
    // 名单条目不在基线内 / 仍在磁盘上 / 重复 / 缺 files
    expect(findUnregisteredExpertRetirements([A, B], [B], { files: [{ path: C, sha256: sha }] }).join("\n")).toContain("不在基线")
    expect(findUnregisteredExpertRetirements([A, B], [A, B], { files: [{ path: A, sha256: sha }] }).join("\n")).toContain("仍在磁盘")
    expect(findUnregisteredExpertRetirements([A, B], [B], { files: [{ path: A, sha256: sha }, { path: A, sha256: sha }] }).join("\n")).toContain("重复")
    expect(findUnregisteredExpertRetirements([A, B], [B], {}).join("\n")).toContain("缺少 files")
  })
})
