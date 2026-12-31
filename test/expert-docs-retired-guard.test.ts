import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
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
 * everShipped 是 git 历史里曾经出现过的 experts/ 路径(阶段4 4D 方案1):基线里的旧路径被直接换成新路径时,
 * 历史里的旧路径仍必须登记清理名单;清理名单里的 experts/ 路径只要在基线或历史内即合法。
 * 返回问题列表(空数组=通过)。
 */
function findUnregisteredExpertRetirements(baseline: string[], onDisk: string[], manifest: unknown, everShipped: string[] = []): string[] {
  const problems: string[] = []
  const base = new Set(baseline)
  const disk = new Set(onDisk)
  const history = new Set(everShipped)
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
      if (!base.has(p) && !history.has(p)) problems.push("清理名单里的 experts/ 路径不在基线内: " + p)
      if (disk.has(p)) problems.push("清理名单里的路径当前仍在磁盘上(可能误删新文件): " + p)
    }
  }
  // 基线里曾发布过、现在磁盘上没有了(删除/改名):必须登记清理名单
  for (const p of baseline) {
    if (disk.has(p)) continue
    if (!seen.has(p)) problems.push("专家文件已删除或改名但未登记清理名单: " + p)
  }
  // git 历史里曾发布过、现在磁盘上没有了(即使基线里的旧路径被直接换成新路径):必须登记清理名单
  for (const p of history) {
    if (base.has(p) || disk.has(p)) continue
    if (!seen.has(p)) problems.push("历史曾发布的专家文件已不在磁盘上但未登记清理名单: " + p)
  }
  // 磁盘上的 experts/ 文件必须在基线内(新增/改名后的新路径必须更新基线,以后删除才能被守卫抓住)
  for (const p of onDisk) {
    if (!base.has(p)) problems.push("磁盘上的专家文件不在基线内(新增或改名后请更新基线): " + p)
  }
  return problems
}

/**
 * 从 git 历史收集 experts/ 下曾经出现过的所有路径(含已删除/改名的旧路径)。
 * 没有 .git 或浅克隆时明确抛错(需要完整 git 历史),不静默返回空数组当作通过。
 */
function collectGitHistoryExpertPaths(root: string, gitBin?: string): string[] {
  const bin = gitBin || process.env.GIT_BIN || "git"
  if (!existsSync(join(root, ".git"))) {
    throw new Error("专家文档守卫需要完整 git 历史校验曾发布路径,但 " + root + " 没有 .git(请保留完整克隆,fetch-depth: 0)")
  }
  const run = (args: string[]) => {
    const r = spawnSync(bin, args, { encoding: "utf8", windowsHide: true, timeout: 60000, maxBuffer: 64 * 1024 * 1024 })
    if (r.error) {
      throw new Error("找不到可用的 git 或执行失败(" + bin + "):" + String(r.error.message || r.error) + ";专家文档守卫需要完整 git 历史")
    }
    if (r.status !== 0) {
      throw new Error("git " + args.join(" ") + " 失败:" + String(r.stderr || r.stdout || "").trim() + "(专家文档守卫需要完整 git 历史)")
    }
    return String(r.stdout || "")
  }
  const shallow = run(["-C", root, "rev-parse", "--is-shallow-repository"]).trim()
  if (shallow === "true") {
    throw new Error("专家文档守卫需要完整 git 历史,当前是浅克隆:请设置 fetch-depth: 0 或 git fetch --unshallow")
  }
  // 只看当前检出提交(HEAD)的历史:其他分支/标签独有的路径不在当前发布线上,不能算曾发布路径(避免被别的分支污染)
  const out = run(["-C", root, "-c", "core.quotepath=false", "log", "HEAD", "--no-renames", "--pretty=format:", "--name-only", "--", "experts"])
  const paths = new Set<string>()
  for (const line of out.split(/\r?\n/)) {
    const p = line.trim()
    if (p.startsWith("experts/")) paths.add(p)
  }
  return [...paths].sort()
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

// ---------------------------------------------------------------- 阶段4(4D 方案1):用 git 历史校验「曾发布路径」

// 阶段4(4D 方案1)守卫实现必须提供下面两个能力(未实现前以下用例会失败):
// 1) collectGitHistoryExpertPaths(root, gitBin?) —— 从 git 历史收集 experts/ 下曾经出现过的所有路径。
//    root 没有 .git 或是浅克隆时必须抛错,错误信息说明需要完整 git 历史(fetch-depth: 0 / git fetch --unshallow),
//    不能静默返回空数组当作通过;找不到 git 可执行文件也要明确报错。
// 2) findUnregisteredExpertRetirements(baseline, onDisk, manifest, everShipped) —— 除现有检查外,
//    everShipped(历史曾发布路径)里当前不在磁盘上的旧路径必须登记在 workbench/retired-files.json;
//    清理名单里的 experts/ 路径只要在基线或 everShipped 内即合法(基线旧路径被直接换成新路径时,登记旧路径仍能通过)。
function resolveGit(): string {
  // 开发机工具链不在 PATH 上时可用 GIT_BIN 指过来(与 test/start-script.test.ts 同体例);
  // 本工作区自带的 mingit 仅作最后兜底候选,都没有就明确报错而不是跳过
  const candidates = [
    process.env.GIT_BIN || "",
    "git",
    join(ROOT, "..", "..", "tools", "mingit", "cmd", "git.exe"),
    join(ROOT, "..", "..", "tools", "mingit", "ucrt64", "bin", "git.exe"),
  ].filter(Boolean)
  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 20000 })
      if (r.status === 0) return bin
    } catch {}
  }
  throw new Error("找不到 git:专家文档守卫需要完整 git 历史校验曾发布路径(请设 GIT_BIN 或把 git 加入 PATH)")
}

describe("专家文档守卫(阶段4 4D 方案1:git 历史校验曾发布路径)", () => {
  test("守卫(方案1):git 历史里曾发布过的 experts/ 文件,不在磁盘上的必须登记 retired-files.json", () => {
    const git = resolveGit()
    const history = collectGitHistoryExpertPaths(ROOT, git)
    expect(history, "git 历史应包含阶段1已删除的 system.llm").toContain("experts/neko-plugin-ops/references/system.llm")
    expect(history, "git 历史应包含当前在盘文件").toContain("experts/neko-plugin-ops/agents/neko-tdd.md")
    const onDisk = walkFiles(join(ROOT, "experts")).map((p) => "experts/" + p)
    const manifest = JSON.parse(readFileSync(join(ROOT, MANIFEST_REL), "utf8"))
    const problems = findUnregisteredExpertRetirements(SHIPPED_EXPERT_FILES, onDisk, manifest, history)
    expect(problems, "git 历史里曾发布的旧路径未登记清理名单:\n" + problems.join("\n")).toEqual([])
  })

  test("守卫(方案1):把基线里的旧路径直接换成新路径,git 历史仍能拦住未登记的旧路径", () => {
    const A = "experts/neko-plugin-ops/agents/a.md"
    const A2 = "experts/neko-plugin-ops/agents/a-v2.md"
    const B = "experts/neko-plugin-ops/agents/b.md"
    const sha = "a".repeat(64)
    const history = [A, A2, B]
    // 误改场景:文件 A 改名为 A2,同时把基线里的旧路径 A 直接换成新路径 A2,retired-files.json 未登记 A
    const replacedBaseline = [A2, B]
    const onDisk = [A2, B]
    const problems = findUnregisteredExpertRetirements(replacedBaseline, onDisk, { files: [] }, history)
    expect(problems.join("\n"), "基线被替换后,旧路径 A 仍应被 git 历史拦住").toContain(A)
    // 把旧路径 A 登记进清理名单后应通过(即使它已不在当前基线里,但历史里确实发布过)
    expect(findUnregisteredExpertRetirements(replacedBaseline, onDisk, { files: [{ path: A, sha256: sha }] }, history)).toEqual([])
  })

  test("守卫(方案1):无 .git 或浅克隆时明确失败并提示需要完整 git 历史(不静默跳过)", () => {
    const git = resolveGit()
    const plain = mkdtempSync(join(tmpdir(), "expert-guard-nogit-"))
    const src = mkdtempSync(join(tmpdir(), "expert-guard-src-"))
    const shallow = mkdtempSync(join(tmpdir(), "expert-guard-shallow-"))
    const full = mkdtempSync(join(tmpdir(), "expert-guard-full-"))
    const run = (args: string[], cwd: string) => {
      const r = spawnSync(git, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30000 })
      if (r.status !== 0) throw new Error("git " + args.join(" ") + " 失败:" + String(r.stderr || r.stdout || r.error))
      return r
    }
    try {
      // 无 .git:明确失败并提示需要完整 git 历史,不能静默返回空列表
      expect(() => collectGitHistoryExpertPaths(plain, git)).toThrow(/\.git|完整 git 历史|fetch-depth/)

      // 合成小仓库:提交 1 新增 experts/a.md;提交 2 改名为 experts/a-v2.md
      run(["init"], src)
      mkdirSync(join(src, "experts"), { recursive: true })
      writeFileSync(join(src, "experts", "a.md"), "a\n", "utf8")
      run(["add", "."], src)
      run(["-c", "user.name=guard-test", "-c", "user.email=guard-test@example.invalid", "commit", "-m", "add a"], src)
      run(["mv", "experts/a.md", "experts/a-v2.md"], src)
      run(["-c", "user.name=guard-test", "-c", "user.email=guard-test@example.invalid", "commit", "-m", "rename a"], src)

      const url = "file:///" + src.replace(/\\/g, "/")
      // 完整克隆:历史里能看到改名前的旧路径 a.md,且能据此拦住被替换掉的基线旧路径
      run(["clone", "--quiet", url, full], tmpdir())
      const history = collectGitHistoryExpertPaths(full, git)
      expect(history, "完整克隆的历史里应包含改名前的旧路径").toContain("experts/a.md")
      expect(history).toContain("experts/a-v2.md")
      const problems = findUnregisteredExpertRetirements(["experts/a-v2.md"], ["experts/a-v2.md"], { files: [] }, history)
      expect(problems.join("\n"), "真实 git 历史 + 被替换的基线也要拦住旧路径").toContain("experts/a.md")

      // 浅克隆(--depth 1):历史不完整,必须明确失败而不是当作通过
      run(["clone", "--quiet", "--depth", "1", url, shallow], tmpdir())
      expect(() => collectGitHistoryExpertPaths(shallow, git)).toThrow(/浅克隆|完整 git 历史|fetch-depth/)
    } finally {
      for (const d of [plain, src, shallow, full]) rmSync(d, { recursive: true, force: true })
    }
  }, 60000)

  test("守卫(方案1,阶段2-E):只看 HEAD 历史,其他分支的删除/改名不污染;基线旧路径被换成新路径仍被拦住", () => {
    const git = resolveGit()
    const src = mkdtempSync(join(tmpdir(), "expert-guard-head-src-"))
    const full = mkdtempSync(join(tmpdir(), "expert-guard-head-full-"))
    const run = (args: string[], cwd: string) => {
      const r = spawnSync(git, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30000 })
      if (r.status !== 0) throw new Error("git " + args.join(" ") + " 失败:" + String(r.stderr || r.stdout || r.error))
      return r
    }
    try {
      // HEAD 分支:提交 1 新增 experts/a.md;提交 2 改名为 experts/a-v2.md
      run(["init"], src)
      mkdirSync(join(src, "experts"), { recursive: true })
      writeFileSync(join(src, "experts", "a.md"), "a\n", "utf8")
      run(["add", "."], src)
      run(["-c", "user.name=guard-test", "-c", "user.email=guard-test@example.invalid", "commit", "-m", "add a"], src)
      const headBranch = run(["rev-parse", "--abbrev-ref", "HEAD"], src).stdout.trim()
      run(["mv", "experts/a.md", "experts/a-v2.md"], src)
      run(["-c", "user.name=guard-test", "-c", "user.email=guard-test@example.invalid", "commit", "-m", "rename a"], src)
      // 另一分支:曾提交 experts/ghost.md,但不在当前检出分支(HEAD)的历史里
      run(["checkout", "-b", "other"], src)
      writeFileSync(join(src, "experts", "ghost.md"), "ghost\n", "utf8")
      run(["add", "."], src)
      run(["-c", "user.name=guard-test", "-c", "user.email=guard-test@example.invalid", "commit", "-m", "ghost on other"], src)
      run(["checkout", headBranch], src)

      const url = "file:///" + src.replace(/\\/g, "/")
      run(["clone", "--quiet", url, full], tmpdir())
      const history = collectGitHistoryExpertPaths(full, git)
      expect(history, "HEAD 历史里改名前的旧路径应被收集").toContain("experts/a.md")
      expect(history).toContain("experts/a-v2.md")
      expect(history, "其他分支独有的路径不在当前检出历史里,不应算曾发布路径").not.toContain("experts/ghost.md")
      // 防绕过效果仍在:基线里的旧路径被直接换成新路径,HEAD 历史仍能拦住旧路径
      const problems = findUnregisteredExpertRetirements(["experts/a-v2.md"], ["experts/a-v2.md"], { files: [] }, history)
      expect(problems.join("\n"), "真实 git 历史 + 被替换的基线也要拦住旧路径").toContain("experts/a.md")
      expect(problems.join("\n"), "其他分支独有的路径不应触发未登记报错").not.toContain("experts/ghost.md")
    } finally {
      for (const d of [src, full]) rmSync(d, { recursive: true, force: true })
    }
  }, 60000)

  test("守卫(方案1):CI 检出完整 git 历史(actions/checkout fetch-depth: 0)", () => {
    const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8")
    const lines = ci.split(/\r?\n/)
    const starts = lines.map((l, i) => (l.includes("actions/checkout@") ? i : -1)).filter((i) => i >= 0)
    expect(starts.length, "ci.yml 里找不到 actions/checkout").toBeGreaterThan(0)
    for (const start of starts) {
      const block: string[] = [lines[start]]
      for (let i = start + 1; i < lines.length; i++) {
        if (/^\s*-\s+(name:|uses:)/.test(lines[i])) break
        block.push(lines[i])
      }
      const text = block.join("\n")
      expect(text, "专家文档守卫依赖完整 git 历史,checkout 必须设 fetch-depth: 0").toMatch(/^\s*with:\s*$/m)
      expect(text, "checkout 的 fetch-depth 必须是 0(完整历史)").toMatch(/^\s*fetch-depth:\s*0\s*$/m)
    }
  })
})
