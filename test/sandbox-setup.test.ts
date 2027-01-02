import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  createSandboxState, killSandboxTreeSync, probeSandboxEnvSync, publicSandboxRun, readSandboxConfig, sandboxNetEnv,
  sandboxNetEnvIgnored, sandboxRepoReady, sandboxRunSnapshot, sandboxSetupDiagnostics, sandboxSetupStatus, startSandboxRun,
  startSandboxServiceOp, startSandboxSetup, stopSandboxRun,
} from "../src/studio/sandbox-runner.mjs"
import {
  planSandboxSetup, publicSetupPlan, SANDBOX_SETUP_LABELS, SANDBOX_SETUP_SKIP, SANDBOX_SETUP_TEXT, SANDBOX_SETUP_WARNINGS,
  SETUP_REPO_MAX, validateSetupInput,
} from "../src/studio/sandbox-setup.mjs"
import {
  applySandboxLine, buildSandboxSetupFixTask, createSandboxState as createEventState, judgeSandboxSetup, maskSandboxSetupText,
  SANDBOX_SETUP_LABELS as EVENTS_SETUP_LABELS,
} from "../src/studio/sandbox-events.mjs"
import { createUpdater } from "../src/studio/update.mjs"

// 一键安装部署的后端单测(纯计划 + 阶段链),不需要 Python、不联网:
//   · 纯逻辑部分直接调 sandbox-setup.mjs 的 validateSetupInput / planSandboxSetup / publicSetupPlan;
//   · 阶段链部分用 test/fixtures/sandbox-fake.mjs 当假 forge(「解释器」传 process.execPath),
//     workbench/corpus-lock.cjs 与 pin 现算;缺 forge 的用例把 workbench/pull_forge.cjs 换成桩(ok / bad / fail / hang)。
// 不修改 test/sandbox-runner.test.ts;任何真实工坊实例都不碰。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const FAKE = join(ROOT, "test", "fixtures", "sandbox-fake.mjs")
const WORKBENCH_FILES = ["pull_forge.cjs", "pull_pinned.cjs", "corpus-lock.cjs", "fetch_corpus.cjs"]
const FORGE_SRC = join("plugin-forge", "src")
const FORGE_SCRIPT = join(FORGE_SRC, "skills", "neko-plugin-sandbox", "scripts", "sandbox.py")
const FORGE_PIN = join("packs", "neko-plugin", "skill", "neko-plugin-dev", "references", "forge-pin.json")
const WIN = process.platform === "win32"
const requireCjs = createRequire(import.meta.url)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
type Rec = Record<string, any>

const tmpDirs: string[] = []
afterAll(async () => {
  for (let i = 0; i < 4; i++) {
    for (const d of tmpDirs) {
      try { rmSync(d, { recursive: true, force: true }) } catch { /* 下一轮再试 */ }
    }
    if (!tmpDirs.some((d) => existsSync(d))) return
    await sleep(250)
  }
})

// ---------------------------------------------------------------- 纯计划(不碰进程)

const PATHS = {
  workshopRoot: "C:/w", root: "C:/w/runtime/sandbox", python: "C:/w/_py/python.exe",
  script: "C:/corpus/plugin-forge/src/skills/neko-plugin-sandbox/scripts/sandbox.py",
  execPath: "C:/w/_zcode/node.exe", pullForgeScript: "C:/w/workbench/pull_forge.cjs",
  sandboxJson: "C:/w/runtime/sandbox/sandbox.json",
}
const FORGE_OK = { ok: true, reason: "", error: "", script: PATHS.script, srcDir: "C:/corpus/plugin-forge/src", srcExists: true, pullScriptExists: true }
const FORGE_MISSING = { ok: false, reason: "missing", error: "😢 还没取到 forge", script: PATHS.script, srcDir: "C:/corpus/plugin-forge/src", srcExists: false, pullScriptExists: true }
const PROBE_OK = { pythonRuns: true, pythonHasVenv: true, uvOnPath: false, venvExists: false }

function facts(over: Rec = {}): Rec {
  return {
    paths: { ...PATHS },
    mode: "cloned", configExists: false, configMode: "", configBroken: "", configRepoEmpty: false, configRepo: "",
    effectiveRepoDir: "C:/w/runtime/sandbox/repo", repoExists: false, repoIsDir: false, repoHasEntry: false,
    repoHasRequirements: false, repoHasGit: false, repoReady: false, repoOverlap: false, serviceStateExists: false,
    conflict: { modeMismatch: false, repoMismatch: false },
    tools: { gitOk: true, tarOk: true }, forge: FORGE_OK, probe: PROBE_OK, ...over,
  }
}

function configFacts(over: Rec = {}): Rec {
  return facts({
    configExists: true, configMode: "cloned", configRepo: "C:/w/runtime/sandbox/repo",
    repoExists: true, repoIsDir: true, repoHasEntry: true, repoHasRequirements: true, repoReady: true, ...over,
  })
}

function externalConfigFacts(over: Rec = {}): Rec {
  return configFacts({
    mode: "external", configMode: "external", configRepo: "C:/user/neko", effectiveRepoDir: "C:/user/neko", repoHasGit: true, ...over,
  })
}

const statesOf = (plan: Rec[]) => Object.fromEntries(plan.map((s) => [s.name, s.state]))
const stepOf = (plan: Rec[], name: string) => plan.find((s) => s.name === name)!

describe("一键安装部署:入参校验与步骤计划(纯逻辑)", () => {
  test("validateSetupInput:只认 mode / repo;未知键忽略;拒绝非字符串、过长、NUL/换行与克隆带 repo", () => {
    expect(validateSetupInput(undefined)).toEqual({ ok: true, mode: "", repo: "" })
    expect(validateSetupInput(null)).toEqual({ ok: true, mode: "", repo: "" })
    expect(validateSetupInput({})).toEqual({ ok: true, mode: "", repo: "" })
    expect(validateSetupInput({ mode: "cloned" })).toEqual({ ok: true, mode: "cloned", repo: "" })
    expect(validateSetupInput({ mode: "external", repo: "  C:/neko  " })).toEqual({ ok: true, mode: "external", repo: "C:/neko" })
    expect(validateSetupInput({ mode: "external", repo: "   " })).toEqual({ ok: true, mode: "external", repo: "" })
    // 未知键不生效:步骤、脚本、解释器、沙箱根、--hard 这些塞进来也没用
    const ignored = validateSetupInput({ mode: "cloned", steps: ["run"], script: "evil.py", python: "evil", root: "/", hard: true, env: { A: "1" } })
    expect(ignored).toEqual({ ok: true, mode: "cloned", repo: "" })
    for (const bad of [[], "cloned", 42, true]) expect(validateSetupInput(bad).ok, JSON.stringify(bad)).toBe(false)
    for (const mode of ["EXTERNAL", "clone", 5, {}, ["external"]]) {
      const r = validateSetupInput({ mode })
      expect(r.ok, String(mode)).toBe(false)
      expect(r.code).toBe("invalid_mode")
    }
    for (const repo of [5, {}, []]) expect(validateSetupInput({ mode: "external", repo }).code).toBe("invalid_repo")
    for (const repo of ["C:/a\nb", "C:/a\rb", "C:/a\u0000b"]) expect(validateSetupInput({ mode: "external", repo }).code).toBe("invalid_repo")
    const long = "a".repeat(SETUP_REPO_MAX + 1)
    expect(validateSetupInput({ mode: "external", repo: long }).code).toBe("invalid_repo")
    expect(validateSetupInput({ mode: "external", repo: " " + "a".repeat(SETUP_REPO_MAX) + " " }).ok).toBe(true)
    expect(validateSetupInput({ mode: "cloned", repo: "C:/neko" }).code).toBe("repo_in_cloned")
    // 没写 mode 但带 repo:留给有效模式判(配置是外部模式时合法)
    expect(validateSetupInput({ repo: "C:/neko" })).toEqual({ ok: true, mode: "", repo: "C:/neko" })
  })

  test("forge missing 且目标文件夹不在:五步计划顺序固定,doctor/prepare/install 是 python 步、pull-forge 是 self 步,sync 跳过", () => {
    const r = planSandboxSetup({}, facts({ forge: FORGE_MISSING }))
    expect(r.ok).toBe(true)
    expect(r.mode).toBe("cloned")
    expect(r.repoDir).toBe("C:/w/runtime/sandbox/repo")
    expect(r.warnings).toEqual([])
    expect(r.plan.map((s: Rec) => s.name)).toEqual(["pull-forge", "doctor", "prepare", "sync", "install"])
    expect(statesOf(r.plan)).toEqual({ "pull-forge": "pending", doctor: "pending", prepare: "pending", sync: "skipped", install: "pending" })
    expect(stepOf(r.plan, "sync").skipReason).toBe(SANDBOX_SETUP_SKIP.justPrepared)
    expect(stepOf(r.plan, "pull-forge").spec).toEqual({ exec: "self", args: [PATHS.pullForgeScript], cwd: PATHS.workshopRoot, envKind: "pull-forge" })
    expect(stepOf(r.plan, "doctor").spec).toEqual({ exec: "python", args: ["doctor", "--root", PATHS.root, "--json"], cwd: PATHS.workshopRoot, envKind: "forge" })
    expect(stepOf(r.plan, "prepare").spec).toEqual({ exec: "python", args: ["prepare", "--root", PATHS.root, "--json"], cwd: PATHS.workshopRoot, envKind: "forge" })
    expect(stepOf(r.plan, "install").spec).toEqual({ exec: "python", args: ["install", "--root", PATHS.root, "--json"], cwd: PATHS.workshopRoot, envKind: "forge" })
    expect(stepOf(r.plan, "sync").spec).toBeUndefined()
    for (const s of r.plan) {
      expect(s.label).toBe(SANDBOX_SETUP_LABELS[s.name as keyof typeof SANDBOX_SETUP_LABELS])
      expect(s.startedAt).toBe(null)
      expect(s.endedAt).toBe(null)
      expect(s.exitCode).toBe(null)
    }
  })

  test("forge missing 但 srcDir 已存在 → 503 清理说明;pull_forge.cjs 缺失 → 503;其它 forge 原因原样 503 带 forge", () => {
    const exists = planSandboxSetup({}, facts({ forge: { ...FORGE_MISSING, srcExists: true } }))
    expect(exists.ok).toBe(false)
    expect(exists.status).toBe(503)
    expect(exists.code).toBe("forge_src_exists")
    expect(exists.error).toContain("C:/corpus/plugin-forge/src")
    expect(exists.error).toContain("删掉或改名")
    const noScript = planSandboxSetup({}, facts({ forge: { ...FORGE_MISSING, pullScriptExists: false } }))
    expect(noScript.status).toBe(503)
    expect(noScript.code).toBe("forge_pull_script_missing")
    expect(noScript.error).toContain(PATHS.pullForgeScript)
    for (const reason of ["mismatch", "extra_files", "conflict", "too_old", "newer", "error"]) {
      const forge = { ok: false, reason, error: `😢 forge ${reason} 的原文`, script: PATHS.script, srcDir: "x", srcExists: false, pullScriptExists: true }
      const r = planSandboxSetup({}, facts({ forge }))
      expect(r.ok, reason).toBe(false)
      expect(r.status).toBe(503)
      expect(r.error).toBe(forge.error)
      expect(r.forge).toEqual(forge)
    }
  })

  test("forge ok + 无 config:跳过 pull-forge;config 已存在 cloned:跳过 prepare、要 sync;external:prepare 与 sync 都跳过", () => {
    const fresh = planSandboxSetup({}, facts())
    expect(statesOf(fresh.plan)).toEqual({ "pull-forge": "skipped", doctor: "pending", prepare: "pending", sync: "skipped", install: "pending" })
    expect(stepOf(fresh.plan, "pull-forge").skipReason).toBe(SANDBOX_SETUP_SKIP.forgeReady)

    const cloned = planSandboxSetup({ mode: "cloned" }, configFacts())
    expect(statesOf(cloned.plan)).toEqual({ "pull-forge": "skipped", doctor: "pending", prepare: "skipped", sync: "pending", install: "pending" })
    expect(stepOf(cloned.plan, "prepare").skipReason).toBe(SANDBOX_SETUP_SKIP.hasConfig)
    expect(stepOf(cloned.plan, "sync").spec.args).toEqual(["sync", "--root", PATHS.root, "--json"])

    // 外部模式已有 config:「🧩 一键补齐环境」只发 {mode:"external"},repo 省略是合法的(用配置里登记的)
    const ext = planSandboxSetup({ mode: "external" }, externalConfigFacts())
    expect(ext.ok).toBe(true)
    expect(ext.mode).toBe("external")
    expect(ext.repoDir).toBe("C:/user/neko")
    expect(statesOf(ext.plan)).toEqual({ "pull-forge": "skipped", doctor: "pending", prepare: "skipped", sync: "skipped", install: "pending" })
    expect(stepOf(ext.plan, "sync").skipReason).toBe(SANDBOX_SETUP_SKIP.externalSync)
    // 配置是外部模式、请求没写 mode 只带同一个 repo:也算合法
    const extNoMode = planSandboxSetup({ repo: "C:/user/neko" }, externalConfigFacts())
    expect(extNoMode.ok).toBe(true)
    expect(extNoMode.mode).toBe("external")
  })

  test("外部模式新部署:prepare 带 --repo(单个 argv 元素),sync 跳过,可与自身 canonical 一致", () => {
    const repo = "C:/user/neko"
    const r = planSandboxSetup({ mode: "external", repo }, facts({
      mode: "external", effectiveRepoDir: repo, repoExists: true, repoIsDir: true, repoHasEntry: true, repoHasRequirements: true, repoReady: true, repoHasGit: true,
    }))
    expect(r.ok).toBe(true)
    expect(r.mode).toBe("external")
    expect(r.repoDir).toBe(repo)
    expect(statesOf(r.plan)).toEqual({ "pull-forge": "skipped", doctor: "pending", prepare: "pending", sync: "skipped", install: "pending" })
    expect(stepOf(r.plan, "prepare").spec.args).toEqual(["prepare", "--root", PATHS.root, "--repo", repo, "--json"])
    expect(stepOf(r.plan, "sync").skipReason).toBe(SANDBOX_SETUP_SKIP.justPrepared)
    // 配置已存在 external、请求带同一个 repo(conflict.repoMismatch=false)也放行
    const same = planSandboxSetup({ mode: "external", repo }, externalConfigFacts({ conflict: { modeMismatch: false, repoMismatch: false } }))
    expect(same.ok).toBe(true)
  })

  test("拒绝路径:config 损坏/不认识的模式/模式冲突/外部缺 repo/请求 repo 不一致/源码不完整/重叠 → 400;sandbox.json 存在 → 409", () => {
    const broken = planSandboxSetup({}, facts({ configExists: true, configBroken: "config.json 读不动:坏 JSON" }))
    expect(broken).toMatchObject({ ok: false, status: 400, code: "config_broken" })
    expect(broken.error).toContain("config.json 读不动")
    const weird = planSandboxSetup({}, facts({ configExists: true, configMode: "mirror", mode: "mirror" }))
    expect(weird).toMatchObject({ ok: false, status: 400, code: "config_mode_unknown" })
    expect(weird.error).toContain("mirror")
    const conflict = planSandboxSetup({ mode: "external" }, configFacts())
    expect(conflict).toMatchObject({ ok: false, status: 400, code: "mode_conflict" })
    expect(conflict.error).toContain("删掉沙箱文件夹")
    const mismatch = planSandboxSetup({ mode: "external", repo: "C:/other" }, externalConfigFacts({ conflict: { modeMismatch: false, repoMismatch: true } }))
    expect(mismatch).toMatchObject({ ok: false, status: 400, code: "repo_mismatch" })
    expect(mismatch.error).toContain("C:/user/neko")
    expect(mismatch.error).toContain("C:/other")
    const noRepoKey = planSandboxSetup({ mode: "external" }, externalConfigFacts({ configRepoEmpty: true, effectiveRepoDir: "" }))
    expect(noRepoKey).toMatchObject({ ok: false, status: 400, code: "config_repo_missing" })

    const reqRepo = planSandboxSetup({ mode: "external" }, facts({ mode: "external", effectiveRepoDir: "" }))
    expect(reqRepo).toMatchObject({ ok: false, status: 400, code: "repo_required" })
    const missing = planSandboxSetup({ mode: "external", repo: "C:/nope" }, facts({ mode: "external", effectiveRepoDir: "C:/nope" }))
    expect(missing).toMatchObject({ ok: false, status: 400, code: "repo_incomplete" })
    expect(missing.error).toContain("源码目录不存在")
    const notDir = planSandboxSetup({ mode: "external", repo: "C:/nope" }, facts({ mode: "external", effectiveRepoDir: "C:/nope", repoExists: true, repoIsDir: false }))
    expect(notDir).toMatchObject({ ok: false, status: 400, code: "repo_incomplete" })
    expect(notDir.error).toContain("不是文件夹")
    const incomplete = planSandboxSetup({ mode: "external", repo: "C:/nope" }, facts({ mode: "external", effectiveRepoDir: "C:/nope", repoExists: true, repoIsDir: true, repoHasEntry: true }))
    expect(incomplete).toMatchObject({ ok: false, status: 400, code: "repo_incomplete" })
    expect(incomplete.error).toContain("requirements.txt")
    expect(incomplete.error).not.toContain("plugin/user_plugin_server.py")
    const noEntry = planSandboxSetup({ mode: "external", repo: "C:/nope" }, facts({ mode: "external", effectiveRepoDir: "C:/nope", repoExists: true, repoIsDir: true, repoHasRequirements: true }))
    expect(noEntry.error).toContain("plugin/user_plugin_server.py")
    // 克隆模式已有配置但仓库不完整:提示删掉整个沙箱文件夹
    const clonedBad = planSandboxSetup({}, configFacts({ repoHasEntry: false, repoReady: false }))
    expect(clonedBad).toMatchObject({ ok: false, status: 400, code: "repo_incomplete" })
    expect(clonedBad.error).toContain("删掉整个沙箱文件夹")
    expect(clonedBad.error).toContain(PATHS.root)
    // 外部 repo 与沙箱根重叠(两种状态都拒)
    const overlap = planSandboxSetup({ mode: "external", repo: PATHS.root }, facts({ mode: "external", effectiveRepoDir: PATHS.root, repoExists: true, repoIsDir: true, repoHasEntry: true, repoHasRequirements: true, repoOverlap: true }))
    expect(overlap).toMatchObject({ ok: false, status: 400, code: "repo_overlap" })
    expect(planSandboxSetup({}, configFacts({ repoOverlap: true })).code).toBe("repo_overlap")

    // sandbox.json 存在 → 409;文案同时含服务面板停止与手动删/改名路径;forge 缺失时也先报 409
    const state = planSandboxSetup({}, facts({ forge: FORGE_MISSING, serviceStateExists: true }))
    expect(state).toMatchObject({ ok: false, status: 409, code: "service_state_present" })
    expect(state.error).toContain("⏹ 停止沙箱服务")
    expect(state.error).toContain(PATHS.sandboxJson)
    expect(state.error).toContain("删掉或改名")
    expect(state.error).toContain("如果 forge 还没取到或服务面板也停不了")
  })

  test("工具与 Python 能力预检:按将要做的步骤要 git/tar;解释器起不来即使有 uv 也 400;已有 .venv 放行", () => {
    // 取 forge 要 git+tar
    expect(planSandboxSetup({}, facts({ forge: FORGE_MISSING, tools: { gitOk: false, tarOk: true } })).code).toBe("missing_git")
    expect(planSandboxSetup({}, facts({ forge: FORGE_MISSING, tools: { gitOk: true, tarOk: false } })).code).toBe("missing_tar")
    // 克隆新部署要 git(prepare 与 sync 都算)
    expect(planSandboxSetup({}, facts({ tools: { gitOk: false, tarOk: true } })).code).toBe("missing_git")
    expect(planSandboxSetup({}, configFacts({ tools: { gitOk: false, tarOk: true } })).code).toBe("missing_git")
    // 外部新部署:repo 有 .git 才要 git;配置已存在 external 不要 git
    const extBase = { mode: "external", effectiveRepoDir: "C:/user/neko", repoExists: true, repoIsDir: true, repoHasEntry: true, repoHasRequirements: true, repoReady: true }
    expect(planSandboxSetup({ mode: "external", repo: "C:/user/neko" }, facts({ ...extBase, repoHasGit: true, tools: { gitOk: false, tarOk: false } })).code).toBe("missing_git")
    expect(planSandboxSetup({ mode: "external", repo: "C:/user/neko" }, facts({ ...extBase, repoHasGit: false, tools: { gitOk: false, tarOk: false } })).ok).toBe(true)
    expect(planSandboxSetup({ mode: "external" }, externalConfigFacts({ tools: { gitOk: false, tarOk: false } })).ok).toBe(true)
    // Python 能力:pythonRuns=false 时即使 uv 在 PATH 也 400
    const dead = planSandboxSetup({}, facts({ probe: { pythonRuns: false, pythonHasVenv: false, uvOnPath: true, venvExists: true } }))
    expect(dead).toMatchObject({ ok: false, status: 400, code: "python_unavailable" })
    expect(dead.error).toContain("工坊用的 Python 解释器起不来")
    const noCap = planSandboxSetup({}, facts({ probe: { pythonRuns: true, pythonHasVenv: false, uvOnPath: false, venvExists: false } }))
    expect(noCap).toMatchObject({ ok: false, status: 400, code: "no_install_capability" })
    expect(noCap.error).toContain("完整版的 Python(带 venv)或者 uv")
    for (const probe of [
      { pythonRuns: true, pythonHasVenv: true, uvOnPath: false, venvExists: false },
      { pythonRuns: true, pythonHasVenv: false, uvOnPath: true, venvExists: false },
      { pythonRuns: true, pythonHasVenv: false, uvOnPath: false, venvExists: true },
    ]) expect(planSandboxSetup({}, facts({ probe })).ok, JSON.stringify(probe)).toBe(true)
  })

  test("还没探测(forge/probe 为 null)时仍拦纯校验错误;所有 argv 是数组且不含被禁的开关", () => {
    expect(planSandboxSetup({}, facts({ forge: null, probe: null })).ok).toBe(true)
    expect(planSandboxSetup({}, facts({ forge: null, probe: null, serviceStateExists: true })).status).toBe(409)
    expect(planSandboxSetup({}, facts({ forge: null, probe: null, configBroken: "坏" })).status).toBe(400)
    expect(planSandboxSetup({ mode: "external" }, facts({ forge: null, probe: null, mode: "external", effectiveRepoDir: "" })).status).toBe(400)
    const ok = planSandboxSetup({}, facts({ forge: FORGE_MISSING }))
    const allSpecs = ok.plan.filter((s: Rec) => s.spec).map((s: Rec) => s.spec)
    expect(allSpecs.length).toBe(4)
    for (const spec of allSpecs) {
      expect(["python", "self"]).toContain(spec.exec)
      expect(Array.isArray(spec.args)).toBe(true)
      expect(spec.args.every((a: unknown) => typeof a === "string")).toBe(true)
      expect(spec.cwd).toBe(PATHS.workshopRoot)
      if (spec.exec === "python") {
        expect(spec.args).not.toContain(PATHS.script)
        expect(spec.args[0]).not.toContain("sandbox.py")
      } else {
        expect(spec.args).toEqual([PATHS.pullForgeScript])
      }
    }
    const text = JSON.stringify(ok.plan)
    for (const bad of ["--hard", "--force", "--insecure-pip", "--no-uv", "--python", "--py-version", "--trusted-host"]) {
      expect(text, "计划里不该出现被禁的开关:" + bad).not.toContain(bad)
    }
  })

  test("warnings 固定文案不含路径;publicSetupPlan 只留七个公开字段", () => {
    const nonAscii = planSandboxSetup({}, facts({ paths: { ...PATHS, root: "C:/用户/沙箱", sandboxJson: "C:/用户/沙箱/sandbox.json" } }))
    expect(nonAscii.ok).toBe(true)
    expect(nonAscii.warnings).toEqual([SANDBOX_SETUP_WARNINGS.nonAscii])
    expect(JSON.stringify(nonAscii.warnings)).not.toContain("C:/用户")
    expect(planSandboxSetup({}, facts()).warnings).toEqual([])
    // 父环境里有没放行的代理/证书/镜像类变量(facts.netEnvIgnored):多一条固定警告,同样不含路径
    const netOnly = planSandboxSetup({}, facts({ netEnvIgnored: true }))
    expect(netOnly.ok).toBe(true)
    expect(netOnly.warnings).toEqual([SANDBOX_SETUP_WARNINGS.netEnvIgnored])
    expect(JSON.stringify(netOnly.warnings)).not.toContain("C:/w")
    expect(JSON.stringify(netOnly.warnings)).not.toMatch(/[A-Za-z]:[\\/]/)
    // 两条都有时按固定顺序都在
    const both = planSandboxSetup({}, facts({ netEnvIgnored: true, paths: { ...PATHS, root: "C:/用户/沙箱", sandboxJson: "C:/用户/沙箱/sandbox.json" } }))
    expect(both.warnings).toEqual([SANDBOX_SETUP_WARNINGS.nonAscii, SANDBOX_SETUP_WARNINGS.netEnvIgnored])

    const plan = planSandboxSetup({}, facts({ forge: FORGE_MISSING })).plan.map((s: Rec, i: number) => ({
      ...s, detail: "不该带出去", startedAt: i === 1 ? 111 : undefined, endedAt: null, exitCode: i === 1 ? 0 : "bad",
    }))
    const pub = publicSetupPlan(plan)
    expect(pub.map((s: Rec) => s.name)).toEqual(["pull-forge", "doctor", "prepare", "sync", "install"])
    for (const s of pub) {
      expect(Object.keys(s)).toEqual(["name", "label", "state", "skipReason", "startedAt", "endedAt", "exitCode"])
      expect("spec" in s).toBe(false)
      expect("detail" in s).toBe(false)
    }
    expect(pub[1]).toMatchObject({ startedAt: 111, endedAt: null, exitCode: 0 })
    expect(pub[0]).toMatchObject({ startedAt: null, exitCode: null })
    // 不认识的 state 按 pending;非数组给空数组
    expect(publicSetupPlan([{ name: "doctor", state: "weird" }])[0].state).toBe("pending")
    expect(publicSetupPlan([{ name: "doctor", state: "weird" }])[0].label).toBe("环境检查")
    expect(publicSetupPlan(null)).toEqual([])
    expect(publicSetupPlan("x")).toEqual([])
    // 两份标签表不能走散:共享模块(页面用)与纯逻辑模块(计划用)同名同值
    expect(SANDBOX_SETUP_LABELS).toEqual(EVENTS_SETUP_LABELS)
  })
})

// ---------------------------------------------------------------- 阶段链(假 forge,不联网/不需要 Python)

function writePinFrom(shop: { workshopRoot: string }, corpusRoot: string) {
  const locklib = requireCjs(join(shop.workshopRoot, "workbench", "corpus-lock.cjs"))
  const m = locklib.treeHash(join(corpusRoot, FORGE_SRC))
  if (!m) throw new Error("假 forge 的树哈希算不出来")
  const pin = {
    schema: 2, slug: "plugin-forge", kind: "forge", source: "example/plugin-forge", ref: "main",
    commit: "0123456789abcdef0123456789abcdef01234567", version: "9.9.9",
    computedHash: m.computedHash, files: m.files, transport: "git",
  }
  mkdirSync(dirname(join(shop.workshopRoot, FORGE_PIN)), { recursive: true })
  writeFileSync(join(shop.workshopRoot, FORGE_PIN), JSON.stringify(pin, null, 2) + "\n", "utf8")
}

function writePullStub(shop: { workshopRoot: string }, mode: string) {
  const stub = [
    '"use strict"',
    'const fs = require("node:fs")',
    'const path = require("node:path")',
    'const lock = require(path.join(__dirname, "corpus-lock.cjs"))',
    'const shop = path.join(__dirname, "..")',
    'const corpus = process.env.NEKO_CORPUS_DIR || path.join(shop, "market-corpus")',
    'const srcRoot = path.join(shop, "fake-forge-src", "plugin-forge", "src")',
    'const dst = path.join(corpus, "plugin-forge", "src")',
    'const pinPath = path.join(shop, "packs", "neko-plugin", "skill", "neko-plugin-dev", "references", "forge-pin.json")',
    'const callsPath = path.join(shop, "pull-forge-calls.jsonl")',
    `const mode = ${JSON.stringify(mode)}`,
    'const isCheck = process.argv.includes("--check")',
    "try {",
    "  fs.appendFileSync(callsPath, JSON.stringify({ argv: process.argv.slice(2), check: isCheck, cwd: process.cwd(), execPath: process.execPath, scriptPath: process.argv[1],",
    "    env: { NEKO_CORPUS_DIR: process.env.NEKO_CORPUS_DIR || null, PYTHONPATH: process.env.PYTHONPATH || null, GITHUB_TOKEN: process.env.GITHUB_TOKEN || null,",
    "      GH_TOKEN: process.env.GH_TOKEN || null, HTTP_PROXY: process.env.HTTP_PROXY || null, PIP_CERT: process.env.PIP_CERT || null,",
    "      WB_GIT_STRICT_TLS: process.env.WB_GIT_STRICT_TLS || null, WB_GIT_SSL_BACKEND: process.env.WB_GIT_SSL_BACKEND || null } }) + \"\\n\")",
    "} catch (e) {}",
    'if (isCheck) {',
    '  if (mode === "check-fail") process.exit(1)',
    "  const m = lock.treeHash(dst)",
    "  let pin = null",
    "  try { pin = JSON.parse(fs.readFileSync(pinPath, \"utf8\")) } catch (e) {}",
    "  process.exit(m && pin && m.computedHash === pin.computedHash ? 0 : 1)",
    "}",
    'if (mode === "fail") { process.stderr.write("FAIL stub pull forge\\n"); process.exit(1) }',
    'if (mode === "hang") { setInterval(function () {}, 1000) } else {',
    "  fs.rmSync(dst, { recursive: true, force: true })",
    "  fs.mkdirSync(path.dirname(dst), { recursive: true })",
    "  fs.cpSync(srcRoot, dst, { recursive: true })",
    '  if (mode === "bad") fs.writeFileSync(path.join(dst, "skills", "neko-plugin-sandbox", "scripts", "extra.pyc"), "x")',
    "  const m = lock.treeHash(dst)",
    "  fs.mkdirSync(path.dirname(pinPath), { recursive: true })",
    "  fs.writeFileSync(pinPath, JSON.stringify({ schema: 2, slug: \"plugin-forge\", kind: \"forge\", source: \"example/plugin-forge\", ref: \"main\",",
    "    commit: \"0123456789abcdef0123456789abcdef01234567\", version: \"9.9.9\", computedHash: m.computedHash, files: m.files, transport: \"git\" }, null, 2) + \"\\n\")",
    '  process.stdout.write("stub pull forge ok\\n")',
    "}",
  ].join("\n") + "\n"
  writeFileSync(join(shop.workshopRoot, "workbench", "pull_forge.cjs"), stub, "utf8")
}

type Shop = {
  dir: string
  workshopRoot: string
  corpusRoot: string
  wsRoot: string
  root: string
  config: Rec
  env: Rec
  ctx: (extra?: Rec) => Rec
}

function makeShop(opts: { forge?: "fake" | "none"; pull?: string } = {}): Shop {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-setup-")))
  tmpDirs.push(dir)
  const workshopRoot = join(dir, "workshop")
  const corpusRoot = join(dir, "corpus")
  const wsRoot = join(dir, "workspace")
  const root = join(dir, "sandbox")
  mkdirSync(join(workshopRoot, "workbench"), { recursive: true })
  for (const f of WORKBENCH_FILES) copyFileSync(join(ROOT, "workbench", f), join(workshopRoot, "workbench", f))
  mkdirSync(wsRoot, { recursive: true })
  const fakeSource = readFileSync(FAKE, "utf8")
  // 假 forge 源(给 pull 桩拷贝用)
  const srcForPull = join(workshopRoot, "fake-forge-src", FORGE_SRC, "skills", "neko-plugin-sandbox", "scripts", "sandbox.py")
  mkdirSync(dirname(srcForPull), { recursive: true })
  writeFileSync(srcForPull, fakeSource, "utf8")
  const forge = opts.forge || "fake"
  if (forge === "fake") {
    const dst = join(corpusRoot, FORGE_SRC, "skills", "neko-plugin-sandbox", "scripts", "sandbox.py")
    mkdirSync(dirname(dst), { recursive: true })
    writeFileSync(dst, fakeSource, "utf8")
  }
  const config: Rec = { workspace: wsRoot, pythonPath: process.execPath, sandboxPython: "", sandboxRoot: root }
  // 故意塞进密钥、PYTHONPATH、代理、证书路径、pip 镜像:密钥与 PYTHONPATH 子进程必须拿不到;
  // 代理/证书/镜像这类非密钥网络配置要原样带进子进程(和用户在终端里手动跑同一批脚本时一致)
  const env: Rec = {
    ...process.env, NEKO_CORPUS_DIR: corpusRoot, PYTHONPATH: join(dir, "_site"),
    OPENAI_API_KEY: "sk-setup-secret-111", ZCODE_TOKEN: "zcode-secret-222",
    GITHUB_TOKEN: "ghp-setup-secret-333", GH_TOKEN: "gho-setup-secret-444",
    HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", ALL_PROXY: "socks5://127.0.0.1:9",
    NO_PROXY: "localhost,127.0.0.1", PIP_CERT: "C:/secret/cert.pem", PIP_INDEX_URL: "https://pypi.example.invalid/simple",
    PIP_TRUSTED_HOST: "pypi.example.invalid", GIT_SSL_CAINFO: "C:/secret/ca.pem", SSL_CERT_FILE: "C:/secret/ssl.pem",
    UV_NATIVE_TLS: "1", WB_GIT_STRICT_TLS: "1", WB_GIT_SSL_BACKEND: "openssl",
  }
  const shop: Shop = {
    dir, workshopRoot, corpusRoot, wsRoot, root, config, env,
    ctx: (extra: Rec = {}) => ({
      workshopRoot, config, env,
      tools: { gitOk: true, tarOk: true },
      probe: { pythonRuns: true, pythonHasVenv: true, uvOnPath: false, venvExists: false },
      ...extra,
    }),
  }
  if (forge === "fake") writePinFrom(shop, corpusRoot)
  else writePullStub(shop, opts.pull || "ok")
  return shop
}

function makeExternalRepo(shop: Shop, name = "neko-ext"): string {
  const repo = join(shop.dir, name)
  mkdirSync(join(repo, "plugin"), { recursive: true })
  writeFileSync(join(repo, "plugin", "user_plugin_server.py"), "# fake\n", "utf8")
  writeFileSync(join(repo, "requirements.txt"), "# fake requirements\n", "utf8")
  mkdirSync(join(repo, ".git"), { recursive: true })
  return repo
}

function makeConfigRepo(shop: Shop, mode: "cloned" | "external" = "cloned"): { repo: string; configFile: string } {
  const repo = mode === "external" ? makeExternalRepo(shop) : join(shop.root, "repo")
  if (mode === "cloned") {
    mkdirSync(join(repo, "plugin"), { recursive: true })
    writeFileSync(join(repo, "plugin", "user_plugin_server.py"), "# fake\n", "utf8")
    writeFileSync(join(repo, "requirements.txt"), "# fake requirements\n", "utf8")
    mkdirSync(join(repo, ".git"), { recursive: true })
  }
  mkdirSync(shop.root, { recursive: true })
  const configFile = join(shop.root, "config.json")
  writeFileSync(configFile, JSON.stringify({ repo, mode }), "utf8")
  return { repo, configFile }
}

function makePlugin(shop: Shop) {
  const dir = join(shop.wsRoot, "demo")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "plugin.toml"), `[plugin]\nid = "demo"\nname = "示例插件"\nversion = "1.0.0"\n`, "utf8")
  writeFileSync(join(dir, "__init__.py"), `from plugin.sdk import plugin_entry\n\n@plugin_entry(id="demo.echo", name="回声")\ndef echo(args):\n    return {"success": True}\n`, "utf8")
  return dir
}

function touch(file: string, body = "") {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body, "utf8")
}

const setup = (shop: Shop, state: Rec, input: Rec = {}, extra: Rec = {}) => startSandboxSetup(state, input, shop.ctx(extra)) as Rec

async function waitSetup(state: Rec, ms = 25000): Promise<Rec> {
  const deadline = Date.now() + ms
  while (state.setup && state.setup.alive && Date.now() < deadline) await sleep(25)
  return publicSandboxRun(state, state.setup) as Rec
}

const planStates = (run: Rec) => Object.fromEntries((run.plan || []).map((s: Rec) => [s.name, s.state]))

function eventsOf(state: Rec): Rec[] {
  return (state.setup ? state.setup.lines : []).map((l: Rec) => {
    let ev: Rec | null = null
    try { ev = JSON.parse(l.text) } catch {}
    return { n: l.n, stage: l.stage, text: l.text, ev }
  })
}
/** 像页面那样把这次安装部署的行喂进事件状态再下结论(和页面用同一个函数) */
function setupVerdict(state: Rec): Rec {
  const st = createEventState()
  for (const l of state.setup ? state.setup.lines : []) applySandboxLine(st, l.text, l.stage, l.n)
  return judgeSandboxSetup(st, publicSandboxRun(state, state.setup))
}
const evOf = (state: Rec, step: string) => eventsOf(state).filter((x) => x.ev && x.ev.step === step).at(-1)!.ev!
const pullCalls = (shop: Shop): Rec[] => {
  const file = join(shop.workshopRoot, "pull-forge-calls.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
}
function pidAlive(pid: unknown): boolean {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false
  try { process.kill(pid as number, 0); return true } catch { return false }
}
async function waitDead(pid: unknown, ms = 6000) {
  const deadline = Date.now() + ms
  while (pidAlive(pid) && Date.now() < deadline) await sleep(30)
  return !pidAlive(pid)
}
async function settleSetup(state: Rec) {
  const op = state.setup
  if (op && op.alive) await stopSandboxRun(state, op.id).catch(() => {})
  killSandboxTreeSync(state)
  if (op && op.pid) {
    for (let i = 0; i < 60 && pidAlive(op.pid); i++) await sleep(30)
  }
}

describe("一键安装部署:阶段链(假 forge)", () => {
  test("正常链(forge 已就位、克隆新部署):pull-forge 跳过、prepare 后 sync 跳过;argv/cwd/env/日志/公开快照/plan 都对", async () => {
    const shop = makeShop()
    const state = createSandboxState()
    const logs: string[] = []
    try {
      const r = setup(shop, state, { mode: "cloned" }, { log: (m: string) => logs.push(m) })
      expect(r.ok, r.error).toBe(true)
      expect(r.op.kind).toBe("setup")
      expect(r.op.mode).toBe("cloned")
      // 返回 op 时第一步已经起起来了:doctor 是 running
      expect(planStates(r.op)).toMatchObject({ "pull-forge": "skipped", doctor: "running", prepare: "pending", sync: "skipped", install: "pending" })
      expect(r.op.plan[0].skipReason).toBe(SANDBOX_SETUP_SKIP.forgeReady)
      expect(r.op.plan.find((s: Rec) => s.name === "prepare").skipReason).toBe("")
      const run = await waitSetup(state)
      expect(run.alive).toBe(false)
      expect(run.exitCode).toBe(0)
      expect(run.stage).toBe("install")
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor", "prepare", "install"])
      expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "ok", sync: "skipped", install: "ok" })
      // 脚本真的写出了 config 与 .venv
      expect(JSON.parse(readFileSync(join(shop.root, "config.json"), "utf8"))).toEqual({ repo: join(shop.root, "repo"), mode: "cloned" })
      expect(existsSync(join(shop.root, ".venv", WIN ? "Scripts" : "bin", WIN ? "python.exe" : "python"))).toBe(true)
      // 每个 python 步的完整 argv = [python, script, ...args](脚本只出现一次);cwd 是工坊根
      const doctor = evOf(state, "doctor")
      expect(doctor.status).toBe("ok")
      expect(doctor.data.argv).toEqual(["doctor", "--root", shop.root, "--json"])
      expect(doctor.data.cwd).toBe(shop.workshopRoot)
      expect(evOf(state, "prepare").data.argv).toEqual(["prepare", "--root", shop.root, "--json"])
      expect(evOf(state, "install").data.argv).toEqual(["install", "--root", shop.root, "--json"])
      expect(evOf(state, "prepare").data.cwd).toBe(shop.workshopRoot)
      // 环境:白名单 + 关进度条/交互 + 非密钥的代理/证书/镜像(原样透传);PYTHONPATH、NEKO_CORPUS_DIR、密钥一概不传
      const env = evOf(state, "install").data.env
      expect(env).toMatchObject({
        PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1",
        PIP_PROGRESS_BAR: "off", PIP_DISABLE_PIP_VERSION_CHECK: "1", UV_NO_PROGRESS: "1", GIT_TERMINAL_PROMPT: "0",
        HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", ALL_PROXY: "socks5://127.0.0.1:9",
        NO_PROXY: "localhost,127.0.0.1", PIP_CERT: "C:/secret/cert.pem", PIP_INDEX_URL: "https://pypi.example.invalid/simple",
        PIP_TRUSTED_HOST: "pypi.example.invalid", GIT_SSL_CAINFO: "C:/secret/ca.pem", SSL_CERT_FILE: "C:/secret/ssl.pem",
        UV_NATIVE_TLS: "1",
        PYTHONPATH: null, NEKO_CORPUS_DIR: null, GITHUB_TOKEN: null, GH_TOKEN: null, OPENAI_API_KEY: null,
        WB_GIT_STRICT_TLS: null, WB_GIT_SSL_BACKEND: null,
      })
      // 密钥、PYTHONPATH 绝不出现在给子进程的环境里(上面 toMatchObject 只核了一部分键)
      for (const k of ["PYTHONPATH", "GITHUB_TOKEN", "GH_TOKEN", "OPENAI_API_KEY"]) {
        expect(env[k], k + " 不该传给子进程").toBe(null)
      }
      // 日志只有元信息:没有事件行、stderr、参数、密钥、repo 路径
      expect(logs.length).toBeGreaterThan(0)
      expect(logs.every((m) => m.startsWith("[sandbox] "))).toBe(true)
      expect(logs.some((m) => m.includes("阶段 doctor 开始") && m.endsWith("开始"))).toBe(true)
      expect(logs.some((m) => m.includes("已起 pid="))).toBe(true)
      expect(logs.some((m) => m.includes("exit=0") && m.includes("耗时="))).toBe(true)
      const allLogs = logs.join("\n")
      for (const bad of ["sk-setup-secret-111", "ghp-setup-secret-333", '"step"', '"schema"', "run-event@", "sk-setup"]) {
        expect(allLogs, "日志里不该有:" + bad).not.toContain(bad)
      }
      expect(allLogs).not.toContain(shop.root)
      // 公开快照:setup 多 mode/repoDir/warnings/plan(带 detail);不带内部字段/spec/argv
      expect(run.mode).toBe("cloned")
      expect(run.repoDir).toBe(join(shop.root, "repo"))
      expect(run.warnings).toEqual([])
      expect(run.plan).toHaveLength(5)
      expect(run.plan.find((s: Rec) => s.name === "install").detail).toContain("依赖安装完成")
      expect(run.plan.find((s: Rec) => s.name === "prepare").detail).toContain("克隆(fake)")
      const runJson = JSON.stringify(run)
      expect(runJson).not.toContain("sk-setup-secret")
      expect(runJson).not.toContain('"spec"')
      for (const k of Object.keys(run)) expect(k.startsWith("_")).toBe(false)
      // GET setup 状态:结束后 busy=false、op=null;plan 快照(公开版)不带 detail/spec
      expect(sandboxSetupStatus(state)).toEqual({ ok: true, busy: false, op: null, trialRunning: false, serviceBusy: false, setupRunning: false })
      // 轮询快照按 id 找得到 setup;未知 id 在只有 setup 记录时说「安装部署」
      const snap = sandboxRunSnapshot(state, run.id, 0)
      expect(snap.ok).toBe(true)
      expect(snap.run.kind).toBe("setup")
      expect(snap.lines.length).toBe(state.setup.lines.length)
      expect(sandboxRunSnapshot(state, "sb_nope")).toEqual({ ok: false, status: 404, error: "这次安装部署的记录已经没了" })
      expect(await stopSandboxRun(state, "sb_nope")).toMatchObject({ ok: false, status: 404, error: "这次安装部署的记录已经没了" })
      expect(state.history).toEqual([])
      // 结束之后再点一次(幂等重复点击):不 429,按现状重算计划 —— prepare 跳过、sync 补跑
      const r2 = setup(shop, state, { mode: "cloned" })
      expect(r2.ok, r2.error).toBe(true)
      expect(planStates(r2.op)).toMatchObject({ "pull-forge": "skipped", doctor: "running", prepare: "skipped", sync: "pending", install: "pending" })
      expect(r2.op.plan.find((s: Rec) => s.name === "prepare").skipReason).toBe(SANDBOX_SETUP_SKIP.hasConfig)
      const run2 = await waitSetup(state)
      expect(run2.exitCode).toBe(0)
      expect(run2.stages.map((s: Rec) => s.name)).toEqual(["doctor", "sync", "install"])
      expect(planStates(run2)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "skipped", sync: "ok", install: "ok" })
      // judge 的结论是完成
      const st = createEventState()
      for (const l of state.setup.lines) applySandboxLine(st, l.text, l.stage, l.n)
      const verdict = judgeSandboxSetup(st, publicSandboxRun(state, state.setup))
      expect(verdict.id).toBe("done")
      expect(verdict.label).toBe("部署完成")
    } finally {
      await settleSetup(state)
    }
  }, 60000)

  test("缺 forge:pull-forge 走 [process.execPath, pull_forge.cjs],env 补回 NEKO_CORPUS_DIR 与 WB_GIT_*、并透传代理/证书,不带密钥;复核默认走 --check", async () => {
    const shop = makeShop({ forge: "none", pull: "ok" })
    const state = createSandboxState()
    try {
      const r = setup(shop, state, { mode: "cloned" })
      expect(r.ok, r.error).toBe(true)
      expect(planStates(r.op)["pull-forge"]).toBe("running")
      const run = await waitSetup(state)
      expect(run.exitCode).toBe(0)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["pull-forge", "doctor", "prepare", "install"])
      expect(planStates(run)).toEqual({ "pull-forge": "ok", doctor: "ok", prepare: "ok", sync: "skipped", install: "ok" })
      // pull-forge 没有事件行:纯文本行存在,pull-forge 步的 detail 是 null
      const pullLines = state.setup.lines.filter((l: Rec) => l.stage === "pull-forge").map((l: Rec) => l.text)
      expect(pullLines.some((t: string) => t.includes("stub pull forge ok"))).toBe(true)
      expect(run.plan.find((s: Rec) => s.name === "pull-forge").detail).toBe(null)
      const calls = pullCalls(shop)
      const pull = calls.filter((c) => !c.check)
      expect(pull.length).toBe(1)
      // 完整 argv:运行时是 process.execPath,脚本就是 workbench/pull_forge.cjs(不再前置第二次脚本)
      expect(pull[0].execPath).toBe(process.execPath)
      expect(pull[0].scriptPath).toBe(join(shop.workshopRoot, "workbench", "pull_forge.cjs"))
      expect(pull[0].argv).toEqual([])
      expect(pull[0].cwd).toBe(shop.workshopRoot)
      // pull-forge 的环境:补回 NEKO_CORPUS_DIR 与 WB_GIT_*,代理/证书/镜像原样透传;密钥、PYTHONPATH 不传
      expect(pull[0].env).toEqual({
        NEKO_CORPUS_DIR: shop.corpusRoot, PYTHONPATH: null, GITHUB_TOKEN: null, GH_TOKEN: null,
        HTTP_PROXY: "http://127.0.0.1:9", PIP_CERT: "C:/secret/cert.pem", WB_GIT_STRICT_TLS: "1", WB_GIT_SSL_BACKEND: "openssl",
      })
      // 退 0 之后的复核(默认 checkSandboxForge)也看对了语料根:--check 调用带着 NEKO_CORPUS_DIR 并退 0
      const checks = calls.filter((c) => c.check)
      expect(checks.length).toBeGreaterThanOrEqual(1)
      expect(checks.every((c) => c.env.NEKO_CORPUS_DIR === shop.corpusRoot)).toBe(true)
      expect(checks.every((c) => c.env.GITHUB_TOKEN === null && c.env.GH_TOKEN === null)).toBe(true)
    } finally {
      await settleSetup(state)
    }
  }, 60000)

  test("代理/CA/镜像环境变量:父环境里有的原样带到 doctor/prepare/install 子进程,密钥仍不传;不在放行名单里的代理/证书类变量进 warnings", async () => {
    // 1) 纯函数口径:只挑非密钥网络配置,保留原键名(大小写不混);密钥、PYTHONPATH、普通变量不挑
    expect(sandboxNetEnv({
      http_proxy: "http://p:1", HTTPS_PROXY: "http://q:2", ALL_PROXY: "socks5://r:3", no_proxy: "localhost",
      PIP_CERT: "C:/ca/pip.pem", PIP_INDEX_URL: "https://mirror/simple", PIP_TRUSTED_HOST: "mirror",
      GIT_SSL_CAINFO: "C:/ca/git.pem", SSL_CERT_FILE: "C:/ca/ssl.pem", UV_NATIVE_TLS: "1",
      GITHUB_TOKEN: "ghp-secret", OPENAI_API_KEY: "sk-secret", PYTHONPATH: "leak", NEKO_CORPUS_DIR: "corpus",
    })).toEqual({
      http_proxy: "http://p:1", HTTPS_PROXY: "http://q:2", ALL_PROXY: "socks5://r:3", no_proxy: "localhost",
      PIP_CERT: "C:/ca/pip.pem", PIP_INDEX_URL: "https://mirror/simple", PIP_TRUSTED_HOST: "mirror",
      GIT_SSL_CAINFO: "C:/ca/git.pem", SSL_CERT_FILE: "C:/ca/ssl.pem", UV_NATIVE_TLS: "1",
    })
    // 放行名单里的不算被忽略;没放行的代理/证书/镜像类变量(PIP_* / UV_* / *_PROXY / *_CERT ...)要算
    expect(sandboxNetEnvIgnored({ HTTP_PROXY: "http://p", PIP_CERT: "c", GIT_SSL_CAINFO: "g", SSL_CERT_FILE: "s", UV_NATIVE_TLS: "1", PATH: "x", OPENAI_API_KEY: "sk" })).toEqual([])
    expect(sandboxNetEnvIgnored({ PIP_REQUIRE_VIRTUALENV: "1", GIT_PROXY_COMMAND: "connect", CUSTOM_CA_CERT: "x", PATH: "x" }))
      .toEqual(["CUSTOM_CA_CERT", "GIT_PROXY_COMMAND", "PIP_REQUIRE_VIRTUALENV"])
    // 父环境有无法放行的代理/证书类变量 → 进 warnings
    {
      const shop = makeShop()
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "cloned" }, { env: { ...shop.env, PIP_REQUIRE_VIRTUALENV: "1" } })
        expect(r.ok, r.error).toBe(true)
        const run = await waitSetup(state)
        expect(run.exitCode).toBe(0)
        expect(run.warnings).toEqual([SANDBOX_SETUP_WARNINGS.netEnvIgnored])
        // forge 子进程照旧拿到放行的那些
        expect(evOf(state, "doctor").data.env).toMatchObject({
          HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", PIP_CERT: "C:/secret/cert.pem",
          PIP_INDEX_URL: "https://pypi.example.invalid/simple", GIT_SSL_CAINFO: "C:/secret/ca.pem",
          OPENAI_API_KEY: null, GITHUB_TOKEN: null,
        })
      } finally {
        await settleSetup(state)
      }
    }
  }, 60000)

  test("pull-forge 失败/复核失败:退 0 但复核不 ok(bad 多文件、钩子返回不 ok、钩子抛错)都停链,后续步 not_run", async () => {
    // 1) 桩退 1:该步 fail、退出码 1、没有后续阶段
    {
      const shop = makeShop({ forge: "none", pull: "fail" })
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "cloned" })
        expect(r.ok, r.error).toBe(true)
        const run = await waitSetup(state)
        expect(run.alive).toBe(false)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["pull-forge"])
        expect(run.plan[0]).toMatchObject({ name: "pull-forge", state: "fail", exitCode: 1 })
        expect(planStates(run)).toEqual({ "pull-forge": "fail", doctor: "not_run", prepare: "not_run", sync: "skipped", install: "not_run" })
        expect(run.exitCode).toBe(1)
        expect(existsSync(join(shop.root, "config.json"))).toBe(false)
        expect(eventsOf(state).filter((x) => x.ev && x.ev.step === "doctor").length).toBe(0)
      } finally { await settleSetup(state) }
    }
    // 2) 桩退 0 并写好了 forge + pin,但多了一个核对不到的文件(extra.pyc):默认复核 checkSandboxForge 判 extra_files
    {
      const shop = makeShop({ forge: "none", pull: "bad" })
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "cloned" })
        expect(r.ok, r.error).toBe(true)
        const run = await waitSetup(state)
        expect(run.alive).toBe(false)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["pull-forge"])
        expect(run.plan[0]).toMatchObject({ name: "pull-forge", state: "fail", exitCode: 0 })
        expect(run.stageAborted).toContain("多出来的是")
        expect(run.stageAborted).toContain("extra.pyc")
        expect(planStates(run)).toEqual({ "pull-forge": "fail", doctor: "not_run", prepare: "not_run", sync: "skipped", install: "not_run" })
        expect(eventsOf(state).filter((x) => x.ev && x.ev.step === "doctor").length).toBe(0)
      } finally { await settleSetup(state) }
    }
    // 3) ctx.recheckForge 返回不 ok
    {
      const shop = makeShop({ forge: "none", pull: "ok" })
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "cloned" }, { recheckForge: () => ({ ok: false, error: "😢 复核叫它失败" }) })
        expect(r.ok, r.error).toBe(true)
        const run = await waitSetup(state)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["pull-forge"])
        expect(run.plan[0].state).toBe("fail")
        expect(run.plan[0].exitCode).toBe(0)
        expect(run.stageAborted).toBe("😢 复核叫它失败")
        expect(planStates(run)).toEqual({ "pull-forge": "fail", doctor: "not_run", prepare: "not_run", sync: "skipped", install: "not_run" })
        // 界面结论:失败压在事件 / 退出码之前(这里没有事件;退 0 也一样判失败)
        expect(judgeSandboxSetup(createEventState(), publicSandboxRun(state, state.setup)).id).toBe("failed")
      } finally { await settleSetup(state) }
    }
    // 4) ctx.recheckForge 抛错:只让这一步失败,不把异常抛出去、不留在 alive
    {
      const shop = makeShop({ forge: "none", pull: "ok" })
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "cloned" }, { recheckForge: () => { throw new Error("recheck-boom") } })
        expect(r.ok, r.error).toBe(true)
        const run = await waitSetup(state)
        expect(run.alive).toBe(false)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["pull-forge"])
        expect(run.plan[0].state).toBe("fail")
        expect(run.stageAborted).toMatch(/^复核时出错\(/)
        expect(run.stageAborted).toContain("Error")
        expect(run.stageAborted).not.toContain("recheck-boom")
        expect(planStates(run)).toEqual({ "pull-forge": "fail", doctor: "not_run", prepare: "not_run", sync: "skipped", install: "not_run" })
      } finally { await settleSetup(state) }
    }
  }, 90000)

  test("外部模式新部署:prepare 带 --repo 单个 argv 元素并在 config 里登记 external;外部已有 config 时 prepare/sync 跳过", async () => {
    {
      const shop = makeShop()
      const repo = makeExternalRepo(shop)
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "external", repo })
        expect(r.ok, r.error).toBe(true)
        expect(r.op.mode).toBe("external")
        expect(r.op.repoDir).toBe(repo)
        const run = await waitSetup(state)
        expect(run.exitCode).toBe(0)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor", "prepare", "install"])
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "ok", sync: "skipped", install: "ok" })
        // 外部新部署:prepare 刚跑过,所以 sync 的跳过理由是「刚取好源码」;外部模式固定跳过的理由在「已准备好」那一次
        expect(run.plan.find((s: Rec) => s.name === "sync").skipReason).toBe(SANDBOX_SETUP_SKIP.justPrepared)
        expect(evOf(state, "prepare").data.argv).toEqual(["prepare", "--root", shop.root, "--repo", repo, "--json"])
        expect(JSON.parse(readFileSync(join(shop.root, "config.json"), "utf8"))).toEqual({ repo, mode: "external" })
        expect(existsSync(join(repo, "plugin", "user_plugin_server.py")), "外部源码目录不被改动").toBe(true)
        expect(existsSync(join(repo, "plugin", "plugins")), "没有往外部源码目录里放东西").toBe(false)
      } finally { await settleSetup(state) }
    }
    {
      // config 已存在(外部)—— 「🧩 一键补齐环境」只发 {mode:"external"}:用配置里的 repoDir
      const shop = makeShop()
      const made = makeConfigRepo(shop, "external")
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "external" })
        expect(r.ok, r.error).toBe(true)
        expect(r.op.repoDir).toBe(made.repo)
        const run = await waitSetup(state)
        expect(run.exitCode).toBe(0)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor", "install"])
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "skipped", sync: "skipped", install: "ok" })
        expect(run.plan.find((s: Rec) => s.name === "prepare").skipReason).toBe(SANDBOX_SETUP_SKIP.hasConfig)
        expect(run.plan.find((s: Rec) => s.name === "sync").skipReason).toBe(SANDBOX_SETUP_SKIP.externalSync)
      } finally { await settleSetup(state) }
    }
  }, 90000)

  test("config 已存在 cloned 且没有 .venv(一键补齐):prepare 跳过、sync 与 install 执行;请求带 repo 或模式不符都 400", async () => {
    const shop = makeShop()
    makeConfigRepo(shop, "cloned")
    const state = createSandboxState()
    try {
      expect(existsSync(join(shop.root, ".venv"))).toBe(false)
      const r = setup(shop, state, { mode: "cloned" })
      expect(r.ok, r.error).toBe(true)
      const run = await waitSetup(state)
      expect(run.exitCode).toBe(0)
      expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor", "sync", "install"])
      expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "skipped", sync: "ok", install: "ok" })
      expect(evOf(state, "sync").data.argv).toEqual(["sync", "--root", shop.root, "--json"])
      // 请求里塞步骤/脚本/解释器/沙箱根/--hard/--insecure-pip 都没用:实际 argv 里没有
      const s2 = createSandboxState()
      const r2 = setup(shop, s2, { mode: "cloned", steps: ["sync"], script: "evil.py", python: "evil", root: "C:/evil", hard: true, insecurePip: true, noUv: true, env: { A: "1" } })
      expect(r2.ok, r2.error).toBe(true)
      const run2 = await waitSetup(s2)
      expect(run2.exitCode).toBe(0)
      const allArgv = JSON.stringify(eventsOf(s2).map((x) => x.ev && x.ev.data && x.ev.data.argv))
      for (const bad of ["--hard", "--force", "--insecure-pip", "--no-uv", "--python", "--py-version", "evil.py", "C:/evil"]) expect(allArgv).not.toContain(bad)
      // 克隆模式带 repo → 400;模式冲突 → 400;none 不建记录
      const s3 = createSandboxState()
      expect(setup(shop, s3, { mode: "cloned", repo: "C:/x" }).status).toBe(400)
      expect(setup(shop, s3, { mode: "external" }).code).toBe("mode_conflict")
      expect(s3.setup).toBe(null)
    } finally { await settleSetup(state) }
  }, 60000)

  test("校验不通过零探测、零阶段进程:删掉 pull_forge.cjs 后非法 repo/重复忙/sandbox.json 仍回 400/409/429 而不是 503", async () => {
    const shop = makeShop()
    rmSync(join(shop.workshopRoot, "workbench", "pull_forge.cjs"))
    const state = createSandboxState()
    const noStage = () => {
      expect(state.setup).toBe(null)
    }
    // 外部 repo 不存在
    const m1 = setup(shop, state, { mode: "external", repo: join(shop.dir, "no-such-repo") })
    expect(m1.status).toBe(400)
    expect(m1.code).toBe("repo_incomplete")
    noStage()
    // 外部 repo 与沙箱根重叠
    const rootRepo = join(shop.root, "plugin")
    mkdirSync(rootRepo, { recursive: true })
    writeFileSync(join(shop.root, "plugin", "user_plugin_server.py"), "# fake\n", "utf8")
    writeFileSync(join(shop.root, "requirements.txt"), "# fake\n", "utf8")
    const m2 = setup(shop, state, { mode: "external", repo: shop.root })
    expect(m2.status).toBe(400)
    expect(m2.code).toBe("repo_overlap")
    noStage()
    // 外部 repo 不完整(缺 requirements)
    const inc = join(shop.dir, "incomplete-repo")
    mkdirSync(join(inc, "plugin"), { recursive: true })
    writeFileSync(join(inc, "plugin", "user_plugin_server.py"), "# fake\n", "utf8")
    const m3 = setup(shop, state, { mode: "external", repo: inc })
    expect(m3.status).toBe(400)
    expect(m3.code).toBe("repo_incomplete")
    noStage()
    // sandbox.json 存在 → 409(不管 forge 脚本在不在)
    touch(join(shop.root, "sandbox.json"), "{}")
    const m4 = setup(shop, state, { mode: "cloned" })
    expect(m4.status).toBe(409)
    expect(m4.code).toBe("service_state_present")
    expect(m4.error).toContain(join(shop.root, "sandbox.json"))
    noStage()
    rmSync(join(shop.root, "sandbox.json"))
    // 非法 mode / repo 内容
    expect(setup(shop, state, { mode: "weird" }).status).toBe(400)
    expect(setup(shop, state, { mode: "external", repo: "a\nb" }).status).toBe(400)
    noStage()
    // 工具缺失:克隆新部署没 git → 400,没起进程(没写 config、没有 .venv)
    const noGit = setup(shop, state, { mode: "cloned" }, { tools: { gitOk: false, tarOk: true } })
    expect(noGit.status).toBe(400)
    expect(noGit.code).toBe("missing_git")
    noStage()
    expect(existsSync(join(shop.workshopRoot, "pull-forge-calls.jsonl"))).toBe(false)
    expect(existsSync(join(shop.root, "config.json"))).toBe(false)
  })

  test("缺 forge 的工具/依赖能力预检:git/tar 缺失 400;pythonRuns=false 即使有 uv 也 400;现有 .venv 放行", async () => {
    const shop = makeShop({ forge: "none", pull: "ok" })
    const state = createSandboxState()
    try {
      const noTar = setup(shop, state, { mode: "cloned" }, { tools: { gitOk: true, tarOk: false } })
      expect(noTar.status).toBe(400)
      expect(noTar.code).toBe("missing_tar")
      expect(state.setup).toBe(null)
      const noGit = setup(shop, state, { mode: "cloned" }, { tools: { gitOk: false, tarOk: true } })
      expect(noGit.status).toBe(400)
      expect(noGit.code).toBe("missing_git")
      expect(state.setup).toBe(null)
      // 探测都没跑:没有 pull 调用、也没有 doctor 的 fake-start 之类
      expect(pullCalls(shop).length).toBe(0)
      const dead = setup(shop, state, { mode: "cloned" }, { probe: { pythonRuns: false, pythonHasVenv: false, uvOnPath: true, venvExists: true } })
      expect(dead.status).toBe(400)
      expect(dead.code).toBe("python_unavailable")
      expect(state.setup).toBe(null)
      const noCap = setup(shop, state, { mode: "cloned" }, { probe: { pythonRuns: true, pythonHasVenv: false, uvOnPath: false, venvExists: false } })
      expect(noCap.status).toBe(400)
      expect(noCap.code).toBe("no_install_capability")
      expect(state.setup).toBe(null)
      expect(pullCalls(shop).length).toBe(0)
    } finally { await settleSetup(state) }
  })

  test("各步失败都立即停链:fail-doctor/prepare/sync/install;退 0 但 prepare 复核失败(config 不对)同样停链", async () => {
    // fail-doctor
    {
      const shop = makeShop()
      touch(join(shop.root, "fail-doctor"))
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "cloned" })
        expect(r.ok, r.error).toBe(true)
        const run = await waitSetup(state)
        expect(run.alive).toBe(false)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor"])
        expect(run.plan[0]).toMatchObject({ name: "pull-forge", state: "skipped" })
        expect(run.plan[1]).toMatchObject({ name: "doctor", state: "fail", exitCode: 2 })
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "fail", prepare: "not_run", sync: "skipped", install: "not_run" })
        expect(evOf(state, "doctor").detail).toContain("fail-doctor")
        expect(setupVerdict(state)).toMatchObject({ id: "failed", failedStep: "doctor", failedStepLabel: "环境检查", detail: evOf(state, "doctor").detail })
      } finally { await settleSetup(state) }
    }
    // fail-prepare
    {
      const shop = makeShop()
      touch(join(shop.root, "fail-prepare"))
      const state = createSandboxState()
      try {
        expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
        const run = await waitSetup(state)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor", "prepare"])
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "fail", sync: "skipped", install: "not_run" })
        expect(run.plan.find((s: Rec) => s.name === "prepare").exitCode).toBe(2)
        expect(evOf(state, "prepare").detail).toContain("fail-prepare")
      } finally { await settleSetup(state) }
    }
    // fail-sync(配置已在)
    {
      const shop = makeShop()
      makeConfigRepo(shop, "cloned")
      touch(join(shop.root, "fail-sync"))
      const state = createSandboxState()
      try {
        expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
        const run = await waitSetup(state)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor", "sync"])
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "skipped", sync: "fail", install: "not_run" })
        expect(run.plan.find((s: Rec) => s.name === "sync").exitCode).toBe(2)
      } finally { await settleSetup(state) }
    }
    // fail-install
    {
      const shop = makeShop()
      touch(join(shop.root, "fail-install"))
      const state = createSandboxState()
      try {
        expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
        const run = await waitSetup(state)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor", "prepare", "install"])
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "ok", sync: "skipped", install: "fail" })
        expect(run.plan.find((s: Rec) => s.name === "install").exitCode).toBe(2)
        expect(evOf(state, "install").detail).toContain("fail-install")
        expect(setupVerdict(state)).toMatchObject({ id: "failed", failedStep: "install", failedStepLabel: "装依赖" })
      } finally { await settleSetup(state) }
    }
    // prepare 退 0 但写出的 config 不对:默认复核失败,exitCode 仍是 0,后续 install 不跑
    {
      const shop = makeShop()
      touch(join(shop.root, "prepare-bad-config"))
      const state = createSandboxState()
      try {
        expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
        const run = await waitSetup(state)
        expect(run.alive).toBe(false)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor", "prepare"])
        expect(run.plan.find((s: Rec) => s.name === "prepare")).toMatchObject({ state: "fail", exitCode: 0 })
        expect(run.stageAborted).toContain("模式和这次要的不一样")
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "fail", sync: "skipped", install: "not_run" })
        const verdict = setupVerdict(state)
        expect(verdict.id).toBe("failed")
        expect(verdict.failedStep).toBe("prepare")
      } finally { await settleSetup(state) }
    }
    // prepare 退 0 但写出的 config 模式对、repoDir 不对(canonical 比对):同样复核失败、exitCode 仍是 0
    {
      const shop = makeShop()
      touch(join(shop.root, "prepare-bad-repo"))
      const state = createSandboxState()
      try {
        expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
        const run = await waitSetup(state)
        expect(run.alive).toBe(false)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor", "prepare"])
        expect(run.plan.find((s: Rec) => s.name === "prepare")).toMatchObject({ state: "fail", exitCode: 0 })
        expect(run.stageAborted).toBe("沙箱配置里登记的源码目录和这次准备的不一致。")
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "fail", sync: "skipped", install: "not_run" })
      } finally { await settleSetup(state) }
    }
    // ctx.recheckPrepare 抛错
    {
      const shop = makeShop()
      const state = createSandboxState()
      try {
        expect(setup(shop, state, { mode: "cloned" }, { recheckPrepare: () => { throw new Error("prep-boom") } }).ok).toBe(true)
        const run = await waitSetup(state)
        expect(run.alive).toBe(false)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor", "prepare"])
        expect(run.plan.find((s: Rec) => s.name === "prepare")).toMatchObject({ state: "fail", exitCode: 0 })
        expect(run.stageAborted).toMatch(/^复核时出错\(/)
        expect(run.stageAborted).not.toContain("prep-boom")
        expect(planStates(run).install).toBe("not_run")
      } finally { await settleSetup(state) }
    }
  }, 120000)

  test("超时与按 PID 停止:hang 到点才杀(pullForgeMs / doctorMs 生效,不立即超时);停止杀树、步标 cancelled、后续 not_run", async () => {
    // 1) pull-forge 挂起:ctx.timeouts.pullForgeMs=700 生效(没映射时会立即超时)
    {
      const shop = makeShop({ forge: "none", pull: "hang" })
      const state = createSandboxState()
      try {
        const t0 = Date.now()
        expect(setup(shop, state, { mode: "cloned" }, { timeouts: { pullForgeMs: 700 } }).ok).toBe(true)
        const pid = state.setup.pid as number
        expect(pidAlive(pid), "刚起时还活着").toBe(true)
        const run = await waitSetup(state)
        const elapsed = Date.now() - t0
        expect(elapsed, "不能立即超时").toBeGreaterThanOrEqual(400)
        expect(run.alive).toBe(false)
        expect(run.timedOut).toBe(true)
        expect(run.stopped).toBe(false)
        expect(run.stageAborted).toBe("取 forge等太久,工坊把它停了(超过 1 秒)")
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["pull-forge"])
        expect(run.plan[0]).toMatchObject({ name: "pull-forge", state: "fail" })
        expect(planStates(run)).toEqual({ "pull-forge": "fail", doctor: "not_run", prepare: "not_run", sync: "skipped", install: "not_run" })
        expect(await waitDead(pid)).toBe(true)
        expect(judgeSandboxSetup(createEventState(), publicSandboxRun(state, state.setup))).toMatchObject({ id: "timed_out", label: "等太久了" })
        expect(setupVerdict(state)).toMatchObject({ id: "timed_out", label: "等太久了" })
      } finally { await settleSetup(state) }
    }
    // 2) doctor 挂起(标记文件):doctorMs=600,人话原因是「环境检查等太久」
    {
      const shop = makeShop()
      touch(join(shop.root, "hang-doctor"))
      const state = createSandboxState()
      try {
        const t0 = Date.now()
        expect(setup(shop, state, { mode: "cloned" }, { timeouts: { doctorMs: 600 } }).ok).toBe(true)
        const pid = state.setup.pid as number
        const run = await waitSetup(state)
        expect(Date.now() - t0).toBeGreaterThanOrEqual(350)
        expect(run.timedOut).toBe(true)
        expect(run.stageAborted).toBe("环境检查等太久,工坊把它停了(超过 1 秒)")
        expect(run.plan[1]).toMatchObject({ name: "doctor", state: "fail" })
        expect(await waitDead(pid)).toBe(true)
      } finally { await settleSetup(state) }
    }
    // 3) 按 PID 停止:停的是 setup 当前阶段的整棵树;步标 cancelled、stopped、后续 not_run
    {
      const shop = makeShop()
      touch(join(shop.root, "hang-doctor"))
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "cloned" })
        expect(r.ok, r.error).toBe(true)
        const pid = state.setup.pid as number
        expect(pidAlive(pid)).toBe(true)
        // 进行中时 GET setup 的状态:busy=true,op 只给元信息 + 公开计划(不带 detail/spec)
        const live = sandboxSetupStatus(state)
        expect(live).toMatchObject({ ok: true, busy: true, trialRunning: false, serviceBusy: false, setupRunning: true })
        expect(live.op).toMatchObject({ id: r.op.id, kind: "setup", alive: true, mode: "cloned", pid, warnings: [] })
        expect(live.op.plan[1]).toMatchObject({ name: "doctor", state: "running" })
        for (const s of live.op.plan) expect(Object.keys(s)).toEqual(["name", "label", "state", "skipReason", "startedAt", "endedAt", "exitCode"])
        expect("repoDir" in live.op).toBe(false)
        expect("lines" in live.op).toBe(false)
        const stopped = await stopSandboxRun(state, r.op.id)
        expect(stopped).toMatchObject({ ok: true, stopped: true, pid })
        const run = await waitSetup(state)
        expect(run.alive).toBe(false)
        expect(run.stopped).toBe(true)
        expect(run.exitCode).not.toBe(0)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor"])
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "cancelled", prepare: "not_run", sync: "skipped", install: "not_run" })
        expect(await waitDead(pid)).toBe(true)
        expect(setupVerdict(state)).toMatchObject({ id: "cancelled", label: "已取消", failedStep: "doctor", failedStepLabel: "环境检查" })
        // 记录还在:再停一次回「已经结束了」
        expect(await stopSandboxRun(state, r.op.id)).toMatchObject({ ok: true, stopped: false, note: "已经结束了" })
      } finally { await settleSetup(state) }
    }
  }, 60000)

  test("起不来与异常收尾:ENOENT、ENAMETOOLONG、切行器构造抛错都不留在 alive;异常后还能再发起", async () => {
    // 1) 解释器找不到:spawnError=ENOENT
    {
      const shop = makeShop()
      const empty = join(shop.dir, "empty-path")
      mkdirSync(empty, { recursive: true })
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "cloned" }, {
          config: { ...shop.config, pythonPath: join(shop.dir, "no-such-python", "python.exe") },
          env: { ...shop.env, PATH: empty, Path: empty },
        })
        expect(r.ok, r.error).toBe(true)
        const run = await waitSetup(state)
        expect(run.alive).toBe(false)
        expect(run.spawnError).toBe("ENOENT")
        expect(run.exitCode).toBe(null)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor"])
        expect(run.plan[1]).toMatchObject({ name: "doctor", state: "fail", exitCode: null })
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "fail", prepare: "not_run", sync: "skipped", install: "not_run" })
        expect(judgeSandboxSetup(createEventState(), publicSandboxRun(state, state.setup))).toMatchObject({ id: "spawn_failed", spawn: "ENOENT", failedStep: "doctor" })
      } finally { await settleSetup(state) }
    }
    // 2) 命令行过长:spawn 当场抛出(Windows 的 32767 字符上限报 ENAMETOOLONG;类 Unix 上单个参数上限
    //    MAX_ARG_STRLEN=131072 字节,超过是 E2BIG。所以这里要和 sandbox-runner.test.ts 的同类用例一样
    //    取 ≥200,000 字符 —— 40,000 只超 Windows 的上限,在 Linux 上 spawn 会成功),同样收尾
    {
      const shop = makeShop()
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "cloned" }, { config: { ...shop.config, sandboxRoot: "x".repeat(200_000) } })
        expect(r.ok, r.error).toBe(true)
        const run = await waitSetup(state)
        expect(run.alive).toBe(false)
        expect(["ENAMETOOLONG", "E2BIG"]).toContain(run.spawnError)
        expect(run.stages.map((s: Rec) => s.name)).toEqual(["doctor"])
        expect(run.plan[1]).toMatchObject({ name: "doctor", state: "fail", exitCode: null })
        expect(planStates(run).install).toBe("not_run")
      } finally { await settleSetup(state) }
    }
    // 3) 切行器构造抛错:外层 try/catch 收尾,后续 not_run、alive 假;再次发起不 429
    {
      const shop = makeShop()
      const state = createSandboxState()
      try {
        const r = setup(shop, state, { mode: "cloned" }, { makeSplitter: () => { throw new Error("splitter-boom") } })
        expect(r.ok, r.error).toBe(true)
        const run = publicSandboxRun(state, state.setup) as Rec
        expect(run.alive).toBe(false)
        expect(run.stageAborted).toMatch(/^工坊起这一步时出错\(/)
        expect(run.stageAborted).not.toContain("splitter-boom")
        expect(run.plan[1]).toMatchObject({ name: "doctor", state: "fail" })
        expect(planStates(run)).toEqual({ "pull-forge": "skipped", doctor: "fail", prepare: "not_run", sync: "skipped", install: "not_run" })
        expect(sandboxSetupStatus(state).busy).toBe(false)
        // 再发起一次(不再注入钩子):不被 429 卡死,正常跑完
        const r2 = setup(shop, state, { mode: "cloned" })
        expect(r2.ok, r2.error).toBe(true)
        const run2 = await waitSetup(state)
        expect(run2.exitCode).toBe(0)
        expect(planStates(run2)).toEqual({ "pull-forge": "skipped", doctor: "ok", prepare: "ok", sync: "skipped", install: "ok" })
      } finally { await settleSetup(state) }
    }
  }, 60000)

  test("stderr 尾巴放大到 32768 字、overflow 记数;killSandboxTreeSync 收掉 setup;不进运行历史", async () => {
    // 1) stderr 尾巴 32768
    {
      const shop = makeShop()
      touch(join(shop.root, "big-stderr"))
      const state = createSandboxState()
      try {
        expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
        const run = await waitSetup(state)
        expect(run.exitCode).toBe(0)
        const tail = state.setup.stderrTail as string
        expect(tail.length).toBe(32768)
        // install 这一步自己也往 stderr 写了一句人话(fake 夹具);大段 stderr 被截到尾巴,开头从 甲 开始
        expect(tail.startsWith("甲")).toBe(true)
        expect(tail.includes("乙".repeat(100))).toBe(true)
        expect(tail.endsWith("[sandbox] 依赖安装完成（fake install，未联网）\n")).toBe(true)
        // 诊断的 stderrTruncated 仍按原始字数(远大于 8192)算,不按脱敏截断后的尾巴长度算
        const bdiag = sandboxSetupDiagnostics(state).diag as Rec
        expect(bdiag.stderrTail.length).toBe(8192)
        expect(bdiag.stderrTruncated).toBe(true)
      } finally { await settleSetup(state) }
    }
    // 2) 行数超过 2000:overflow/droppedLines
    {
      const shop = makeShop()
      touch(join(shop.root, "flood-doctor"))
      const state = createSandboxState()
      try {
        expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
        const run = await waitSetup(state)
        expect(run.exitCode).toBe(0)
        expect(run.overflow).toBe(true)
        expect(run.droppedLines).toBeGreaterThanOrEqual(100)
        expect(state.setup.lines.length).toBe(2000)
        // 计划的推进看退出码,不受丢行影响
        expect(planStates(run).doctor).toBe("ok")
        expect(planStates(run).install).toBe("ok")
      } finally { await settleSetup(state) }
    }
    // 3) 退出收尾:killSandboxTreeSync 收 setup 那棵树;不进历史
    {
      const shop = makeShop()
      touch(join(shop.root, "hang-doctor"))
      const state = createSandboxState()
      try {
        expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
        const pid = state.setup.pid as number
        expect(pidAlive(pid)).toBe(true)
        expect(killSandboxTreeSync(state)).toEqual([pid])
        expect(await waitDead(pid)).toBe(true)
        for (let i = 0; i < 80 && state.setup.alive; i++) await sleep(25)
        expect(state.setup.alive).toBe(false)
        expect(state.history).toEqual([])
        expect(killSandboxTreeSync(state)).toEqual([])
        expect(killSandboxTreeSync(createSandboxState())).toEqual([])
      } finally { await settleSetup(state) }
    }
  }, 60000)

  test("互斥:setup 在跑时再点 setup/试运行/启停都 429 setup_busy;试运行/启停在跑时点 setup 429 trial_running/service_busy;更新相位 429 update_running", async () => {
    const shop = makeShop()
    touch(join(shop.root, "hang-doctor"))
    makePlugin(shop)
    const state = createSandboxState()
    try {
      // update 相位 / running 先验:都是纯内存判断,不会建记录、不会起进程
      for (const upd of [{ phase: "testing" }, { phase: "applying", running: false }, { phase: "idle", running: true }, () => ({ phase: "downloading" })]) {
        const u = setup(shop, state, { mode: "cloned" }, { update: upd })
        expect(u.status, JSON.stringify(upd)).toBe(429)
        expect(u.code).toBe("update_running")
        expect(state.setup).toBe(null)
      }
      // 正常先验不过:phase idle 且 running false 放行
      const r = setup(shop, state, { mode: "cloned" }, { update: { phase: "idle", running: false } })
      expect(r.ok, r.error).toBe(true)
      const pid = state.setup.pid as number
      // setup 在跑:再点 setup → 429 setup_busy
      const again = setup(shop, state, { mode: "cloned" })
      expect(again.status).toBe(429)
      expect(again.code).toBe("setup_busy")
      expect(state.setup.id).toBe(r.op.id)
      // setup 在跑:试运行 → 429 setup_busy(校验参数、解析目标之后才看忙,所以给合法插件)
      const trial = startSandboxRun(state, { pluginRef: "ws:demo", entry: "case.ok", stages: ["run"] }, shop.ctx()) as Rec
      expect(trial.ok).toBe(false)
      expect(trial.status).toBe(429)
      expect(trial.code).toBe("setup_busy")
      expect(trial.error).toContain("沙箱正在安装部署")
      // setup 在跑:启停 → 429 setup_busy
      const svc = startSandboxServiceOp(state, "start", shop.ctx()) as Rec
      expect(svc.ok).toBe(false)
      expect(svc.status).toBe(429)
      expect(svc.code).toBe("setup_busy")
      expect(state.cur).toBe(null)
      expect(state.svc).toBe(null)
      // 收掉 setup
      await stopSandboxRun(state, r.op.id)
      await waitSetup(state)
      expect(await waitDead(pid)).toBe(true)
      expect(state.setup.alive).toBe(false)
    } finally {
      await settleSetup(state)
      killSandboxTreeSync(state)
    }
    // 试运行在跑 → setup 429 trial_running;被拒零进程
    {
      const st2 = createSandboxState()
      try {
        const tr = startSandboxRun(st2, { pluginRef: "ws:demo", entry: "case.hang", stages: ["run"] }, shop.ctx()) as Rec
        expect(tr.ok, tr.error).toBe(true)
        const blocked = setup(shop, st2, { mode: "cloned" })
        expect(blocked.status).toBe(429)
        expect(blocked.code).toBe("trial_running")
        expect(st2.setup).toBe(null)
        await stopSandboxRun(st2, tr.run.id)
      } finally {
        if (st2.cur && st2.cur.alive) await stopSandboxRun(st2, st2.cur.id)
        for (let i = 0; i < 80 && st2.cur && st2.cur.alive; i++) await sleep(25)
        killSandboxTreeSync(st2)
      }
    }
    // 启停在跑 → setup 429 service_busy
    {
      const shop2 = makeShop()
      makeConfigRepo(shop2, "cloned")
      touch(join(shop2.root, "start-hang"))
      const st3 = createSandboxState()
      try {
        const sv = startSandboxServiceOp(st3, "start", shop2.ctx()) as Rec
        expect(sv.ok, sv.error).toBe(true)
        const blocked = setup(shop2, st3, { mode: "cloned" })
        expect(blocked.status).toBe(429)
        expect(blocked.code).toBe("service_busy")
        expect(st3.setup).toBe(null)
        await stopSandboxRun(st3, sv.op.id)
      } finally {
        if (st3.svc && st3.svc.alive) await stopSandboxRun(st3, st3.svc.id)
        for (let i = 0; i < 80 && st3.svc && st3.svc.alive; i++) await sleep(25)
        killSandboxTreeSync(st3)
      }
    }
  }, 60000)

  test("部署诊断:结束后记下脱敏诊断(id 对齐、plan 的 detail 已掩、env 是预检事实、不含 spec/argv/lines 与密钥);在跑期间与下一次部署一开始就 404", async () => {
    const shop = makeShop()
    touch(join(shop.root, "fail-doctor"))
    touch(join(shop.root, "leak-stderr"))
    const state = createSandboxState()
    const logs: string[] = []
    const missing = { ok: false, status: 404, error: "没有可以取的部署诊断(只留最近一次已结束的部署;工坊重启过,或者又开始了新的一次部署就没了)" }
    const SENTINELS = ["SI_SECRET_PW", "SI_TOKEN_1", "SI_KEY_2", "sk-live-ABCdef1234567890", "abcdef1234567890", "alice"]
    try {
      // 还没部署过:404,error 说人话
      expect(sandboxSetupDiagnostics(state)).toEqual(missing)
      expect(sandboxSetupDiagnostics(null)).toEqual(missing)
      const r = setup(shop, state, { mode: "cloned" }, { log: (m: string) => logs.push(m) })
      expect(r.ok, r.error).toBe(true)
      // 在跑期间还没有诊断
      expect(sandboxSetupDiagnostics(state)).toEqual(missing)
      const run = await waitSetup(state)
      expect(run.alive).toBe(false)
      const res = sandboxSetupDiagnostics(state)
      expect(res.ok).toBe(true)
      const diag = res.diag as Rec
      expect(Object.keys(diag)).toEqual(["schema", "id", "kind", "mode", "root", "repoDir", "stage", "stageAborted", "spawnError", "stopped", "timedOut",
        "startedAt", "endedAt", "stages", "verdict", "stderrTail", "stderrTruncated", "env", "overflow", "droppedLines", "totalLines"])
      expect(diag.schema).toBe(1)
      expect(diag.kind).toBe("setup")
      expect(diag.id).toBe(run.id)
      expect(diag.mode).toBe("cloned")
      // 沙箱根、源码目录保留真实路径
      expect(diag.root).toBe(shop.root)
      expect(diag.repoDir).toBe(join(shop.root, "repo"))
      expect(diag.stage).toBe("doctor")
      expect(diag.verdict.id).toBe("failed")
      expect(diag.verdict.failedStep).toBe("doctor")
      expect(diag.verdict.failedStepLabel).toBe("环境检查")
      expect(diag.verdict.exitCode).toBe(2)
      expect(diag.verdict.procExitCode).toBe(2)
      expect(diag.verdict.status).toBe("fail")
      // 计划:五步;doctor 失败;detail 照假 forge 的 fail 事件(没有敏感内容),detailCut 是布尔
      expect(diag.verdict.plan.map((s: Rec) => s.name)).toEqual(["pull-forge", "doctor", "prepare", "sync", "install"])
      const doc = diag.verdict.plan[1]
      expect(doc.state).toBe("fail")
      expect(doc.exitCode).toBe(2)
      expect(typeof doc.detail).toBe("string")
      expect(typeof doc.detailCut).toBe("boolean")
      expect(doc.detailCut).toBe(false)
      expect(doc.detail).toBe("doctor 失败（沙箱根里有 fail-doctor 标记，是测试让它失败的）")
      for (const bad of SENTINELS) expect(doc.detail, "plan detail 不该有:" + bad).not.toContain(bad)
      expect(diag.verdict.detail).toBe(doc.detail)
      // stderr 尾巴:一行哨兵已脱敏;只有这一行,没有被截断
      expect(diag.stderrTail).toContain("<已隐去>")
      expect(diag.stderrTail).toContain("<用户>")
      expect(diag.stderrTail).not.toContain("Authorization: Bearer")
      expect(diag.stderrTruncated).toBe(false)
      expect("stderrCut" in diag).toBe(false)
      for (const bad of SENTINELS) expect(diag.stderrTail, "stderrTail 不该有:" + bad).not.toContain(bad)
      // 小 stderr(< 32768)在追加时就先脱敏再保存:state.setup.stderrTail、轮询快照和诊断拿到的都不是明文(不只在超过上限时才脱敏)
      const snap = sandboxRunSnapshot(state, run.id, 0) as Rec
      expect(snap.ok).toBe(true)
      for (const [label, tail] of [["state.setup.stderrTail", state.setup.stderrTail], ["sandboxRunSnapshot.stderrTail", snap.stderrTail], ["diag.stderrTail", diag.stderrTail]] as [string, string][]) {
        expect(tail, label + " 已脱敏").toContain("<已隐去>")
        expect(tail, label + " 已脱敏").toContain("<用户>")
        expect(tail, label + " 不含明文 Authorization").not.toContain("Authorization: Bearer")
        for (const bad of SENTINELS) expect(tail, label + " 不该有:" + bad).not.toContain(bad)
      }
      expect(snap.stderrTail).toBe(state.setup.stderrTail)
      expect(diag.stderrTail).toBe(state.setup.stderrTail)
      // 环境事实:部署开始时预检的(布尔 + 解释器路径,路径里的用户名已换)
      expect(diag.env).toEqual({
        python: maskSandboxSetupText(shop.config.pythonPath), pythonRuns: true, pythonHasVenv: true, uvOnPath: false, venvExists: false,
        gitOk: true, tarOk: true, forgeOk: true, forgeReason: "",
      })
      // 禁字段、下划线键、密钥哨兵不进诊断
      const json = JSON.stringify(diag)
      for (const bad of ['"lines"', '"spec"', '"argv"', '"_env"', '"_envPull"', '"warnings"', "sk-setup-secret", "ghp-setup-secret", "run-event@", '"schema":"neko-sandbox']) {
        expect(json, "诊断里不该有:" + bad).not.toContain(bad)
      }
      for (const k of Object.keys(diag)) expect(k.startsWith("_")).toBe(false)
      expect(JSON.stringify({ ...diag, root: "", repoDir: "", env: { ...diag.env, python: "" } }), "root / repoDir / python 之外不该有 alice").not.toContain("alice")
      // 日志里只有元信息:没有哨兵、密钥、stderr 原文
      const allLogs = logs.join("\n")
      for (const bad of [...SENTINELS, "OPENAI_API_KEY", "Authorization:"]) expect(allLogs, "日志里不该有:" + bad).not.toContain(bad)
      expect(allLogs).not.toContain(shop.root)
      // 新部署一开始就清掉上一次的诊断:在跑期间 404,结束后换成新的那一份
      rmSync(join(shop.root, "fail-doctor"))
      rmSync(join(shop.root, "leak-stderr"))
      const r2 = setup(shop, state, { mode: "cloned" })
      expect(r2.ok, r2.error).toBe(true)
      expect(sandboxSetupDiagnostics(state)).toEqual(missing)
      const run2 = await waitSetup(state)
      const res2 = sandboxSetupDiagnostics(state)
      expect(res2.ok).toBe(true)
      expect((res2.diag as Rec).id).toBe(run2.id)
      expect((res2.diag as Rec).verdict.id).toBe("done")
      expect((res2.diag as Rec).stderrTruncated).toBe(false)
    } finally { await settleSetup(state) }
  }, 60000)

  test("部署诊断:说明超过 500 字(事件里的 detail 原样超长)时,公开 run 与诊断的 plan detail 截到 500 字加「…」、detailCut=true;任务文本带「这段说明只带了开头部分（最多 500 字），后面没有了」的注意句;说明不到 500 字时 detailCut=false", async () => {
    const shop = makeShop()
    touch(join(shop.root, "fail-doctor-long"))
    const state = createSandboxState()
    try {
      const r = setup(shop, state, { mode: "cloned" })
      expect(r.ok, r.error).toBe(true)
      const run = await waitSetup(state)
      expect(run.alive).toBe(false)
      // 假 forge 发出来的 detail 原样超长(不截):前 500 字之后还有内容
      const ev = evOf(state, "doctor")
      expect(typeof ev.detail).toBe("string")
      expect(ev.detail.length).toBeGreaterThan(500)
      expect(ev.detail).toContain("TAIL_500_后面还有内容")
      const cut500 = ev.detail.slice(0, 500) + "…"
      // 公开 run(GET /api/sandbox/run 的 plan)不再静默切掉尾巴:截到 500 字加「…」,长度 501
      const docRun = run.plan.find((s: Rec) => s.name === "doctor")
      expect(docRun.detail).toBe(cut500)
      expect(docRun.detail.length).toBe(501)
      expect(docRun.detail.endsWith("…")).toBe(true)
      expect(docRun.detail).not.toContain("TAIL_500_后面还有内容")
      // 诊断(真实链路,不是合成对象):detailCut=true,verdict.detail 也截到 500 字加「…」
      const res = sandboxSetupDiagnostics(state)
      expect(res.ok).toBe(true)
      const diag = res.diag as Rec
      const doc = diag.verdict.plan.find((s: Rec) => s.name === "doctor")
      expect(doc.detail).toBe(cut500)
      expect(doc.detailCut).toBe(true)
      expect(diag.verdict.detail).toBe(cut500)
      // 任务文本(和页面一样:结论由 judgeSandboxSetup 下,diag 是诊断路由那一份):围栏之后有注意句,被截掉的尾巴不在正文里
      const judge = judgeSandboxSetup(createEventState(), run)
      expect(judge.plan.find((s: Rec) => s.name === "doctor").detail).toBe(cut500)
      const text = buildSandboxSetupFixTask(judge, diag)
      const lines = text.split("\n")
      const cutAt = lines.indexOf("注意:这段说明只带了开头部分（最多 500 字），后面没有了。")
      expect(cutAt, "说明被截到 500 字:任务文本里要有那一句注意").toBeGreaterThan(0)
      expect(lines[cutAt - 1]).toBe('"""')
      expect(lines.slice(0, cutAt).join("\n")).toContain(cut500)
      expect(text).not.toContain("TAIL_500_后面还有内容")
      // 对照:短说明(fail-doctor)时 detailCut=false、任务文本没有注意句
      rmSync(join(shop.root, "fail-doctor-long"))
      touch(join(shop.root, "fail-doctor"))
      const r2 = setup(shop, state, { mode: "cloned" })
      expect(r2.ok, r2.error).toBe(true)
      const run2 = await waitSetup(state)
      const diag2 = sandboxSetupDiagnostics(state).diag as Rec
      const doc2 = diag2.verdict.plan.find((s: Rec) => s.name === "doctor")
      expect(doc2.detailCut).toBe(false)
      expect(doc2.detail).toBe("doctor 失败（沙箱根里有 fail-doctor 标记，是测试让它失败的）")
      const text2 = buildSandboxSetupFixTask(judgeSandboxSetup(createEventState(), run2), diag2)
      expect(text2).not.toContain("注意:这段说明只带了开头部分（最多 500 字），后面没有了。")
    } finally { await settleSetup(state) }
  }, 60000)

  test("部署诊断与公开 run、任务文本:说明先脱敏再截断(假 forge 的 fail-doctor-secret / secret500 标记);卡在第 500 字处的网址 userinfo 整段换掉、detailCut=true;公开 run 保留真实用户名、诊断与任务文本换成 <用户>", async () => {
    const shop = makeShop()
    const state = createSandboxState()
    try {
      // 1) 短说明:OPENAI_API_KEY / PASSWORD / TOKEN 的 KEY=值 赋值、网址 userinfo、用户目录都换掉
      touch(join(shop.root, "fail-doctor-secret"))
      expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
      const run = await waitSetup(state)
      expect(run.alive).toBe(false)
      const ev = evOf(state, "doctor")
      // 前提:假 forge 发出来的事件里原样带着这些假密钥(脱敏是工坊这一侧做的)
      for (const raw of ["plain-openai", "p@ss word", "plain-token", "bob:SI_SECRET_PW", "C:\\Users\\alice\\x"]) expect(ev.detail, "事件原文里要有:" + raw).toContain(raw)
      const MASKED_PUBLIC = 'doctor 失败（沙箱根里有 fail-doctor-secret 标记）；OPENAI_API_KEY=<已隐去> PASSWORD="<已隐去>" TOKEN=<已隐去> https://<已隐去>@mirror.invalid/simple C:\\Users\\alice\\x'
      const MASKED_DIAG = 'doctor 失败（沙箱根里有 fail-doctor-secret 标记）；OPENAI_API_KEY=<已隐去> PASSWORD="<已隐去>" TOKEN=<已隐去> https://<已隐去>@mirror.invalid/simple C:\\Users\\<用户>\\x'
      const docRun = run.plan.find((s: Rec) => s.name === "doctor")
      // 公开 run 的 plan detail:只过密钥类脱敏,用户名照旧不换(工具契约不变)
      expect(docRun.detail).toBe(MASKED_PUBLIC)
      expect(docRun.detail).toContain("alice")
      for (const bad of ["plain-openai", "p@ss word", "plain-token", "SI_SECRET_PW", "bob:"]) expect(docRun.detail, "公开 run 不该有:" + bad).not.toContain(bad)
      const res = sandboxSetupDiagnostics(state)
      expect(res.ok).toBe(true)
      const diag = res.diag as Rec
      const doc = diag.verdict.plan.find((s: Rec) => s.name === "doctor")
      expect(doc.detail).toBe(MASKED_DIAG)
      expect(doc.detailCut).toBe(false)
      expect(diag.verdict.detail).toBe(MASKED_DIAG)
      expect(JSON.stringify(diag)).not.toContain("bob:")
      const text = buildSandboxSetupFixTask(judgeSandboxSetup(createEventState(), run), diag)
      expect(text).toContain(MASKED_DIAG)
      expect(text).not.toContain("注意:这段说明只带了开头部分（最多 500 字），后面没有了。")
      for (const bad of ["plain-openai", "p@ss word", "plain-token", "SI_SECRET_PW", "bob:", "alice"]) expect(text, "任务文本不该有:" + bad).not.toContain(bad)
      rmSync(join(shop.root, "fail-doctor-secret"))

      // 2) 长说明:网址的「用户名:密码@」卡在第 500 字处 —— 先 maskSandboxSecrets 再 clipText,整段 userinfo 在截断之前换成 <已隐去>
      touch(join(shop.root, "fail-doctor-secret500"))
      expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
      const run500 = await waitSetup(state)
      expect(run500.alive).toBe(false)
      const ev500 = evOf(state, "doctor")
      expect(ev500.detail.length).toBeGreaterThan(500)
      // 网址的 userinfo 末尾的 @(mirror 前的那个)在第 500 字之后(p@ss word 里还有个 @,所以认 @mirror)
      expect(ev500.detail.indexOf("@mirror")).toBeGreaterThan(500)
      // 对照:原样先切 500 字,只剩半截密码(URL 的 @ 在 500 之后)
      expect(ev500.detail.slice(0, 500)).toContain("bob:SI_SECRE")
      expect(ev500.detail.slice(0, 500)).not.toContain("@mirror")
      const docRun500 = run500.plan.find((s: Rec) => s.name === "doctor")
      expect(docRun500.detail.length).toBe(501)
      expect(docRun500.detail.endsWith("…")).toBe(true)
      expect(docRun500.detail).toContain('OPENAI_API_KEY=<已隐去> PASSWORD="<已隐去>"')
      expect(docRun500.detail).toContain("https://<已隐去>@mirror")
      for (const bad of ["plain-openai", "p@ss word", "SI_SECRET", "bob:", "SI_SECRE"]) expect(docRun500.detail, "公开 run 不该有:" + bad).not.toContain(bad)
      const res500 = sandboxSetupDiagnostics(state)
      expect(res500.ok).toBe(true)
      const diag500 = res500.diag as Rec
      const doc500 = diag500.verdict.plan.find((s: Rec) => s.name === "doctor")
      expect(doc500.detail).toBe(docRun500.detail)
      expect(doc500.detailCut).toBe(true)
      expect(diag500.verdict.detail).toBe(doc500.detail)
      const text500 = buildSandboxSetupFixTask(judgeSandboxSetup(createEventState(), run500), diag500)
      expect(text500).toContain("注意:这段说明只带了开头部分（最多 500 字），后面没有了。")
      expect(text500).toContain(doc500.detail)
      for (const bad of ["plain-openai", "p@ss word", "SI_SECRET", "bob:", "SI_SECRE"]) expect(text500, "任务文本不该有:" + bad).not.toContain(bad)
    } finally { await settleSetup(state) }
  }, 60000)

  test("上游截断:钉版 forge 先把事件说明截到 500 字再加「…」时(假 forge 的 fail-doctor-forgecut 标记),末尾残缺的网址凭据整段换成 <已隐去>、detailCut 按抹尾前原文仍为 true,任务文本仍提示只带了开头部分", async () => {
    const shop = makeShop()
    touch(join(shop.root, "fail-doctor-forgecut"))
    const state = createSandboxState()
    try {
      expect(setup(shop, state, { mode: "cloned" }).ok).toBe(true)
      const run = await waitSetup(state)
      expect(run.alive).toBe(false)
      const ev = evOf(state, "doctor")
      // 事件到手时就已经是 forge _short(500) 之后的形态:长度 501,以「…」结尾,网址的 userinfo 被切在半截(没有 @)
      expect(ev.detail.length).toBe(501)
      expect(ev.detail.endsWith("…")).toBe(true)
      expect(ev.detail).toContain("https://bob:SI_SECRE…")
      expect(ev.detail).not.toContain("@mirror")
      // 工坊在脱敏前认出上游截断:末尾残缺的网址凭据整段换成 <已隐去>;前面的 KEY=值 赋值照旧换掉
      const docRun = run.plan.find((s: Rec) => s.name === "doctor")
      expect(docRun.detail).toContain('OPENAI_API_KEY=<已隐去> PASSWORD="<已隐去>"')
      expect(docRun.detail.endsWith("<已隐去>")).toBe(true)
      for (const bad of ["https://bob", "SI_SECRET", "SI_SECRE", "bob:"]) expect(docRun.detail, "公开 run 不该有:" + bad).not.toContain(bad)
      expect(docRun.detail.length).toBeLessThanOrEqual(500)
      const res = sandboxSetupDiagnostics(state)
      expect(res.ok).toBe(true)
      const diag = res.diag as Rec
      const doc = diag.verdict.plan.find((s: Rec) => s.name === "doctor")
      expect(doc.detail).toBe(docRun.detail)
      expect(diag.verdict.detail).toBe(doc.detail)
      // detailCut 按抹尾前的原文算:抹掉残段、脱敏变短之后仍是 true
      expect(doc.detailCut).toBe(true)
      const text = buildSandboxSetupFixTask(judgeSandboxSetup(createEventState(), run), diag)
      expect(text).toContain(doc.detail)
      expect(text).toContain("注意:这段说明只带了开头部分（最多 500 字），后面没有了。")
      for (const bad of ["https://bob", "SI_SECRET", "SI_SECRE", "bob:"]) expect(text, "任务文本不该有:" + bad).not.toContain(bad)
    } finally { await settleSetup(state) }
  }, 60000)
})

describe("一键安装部署:同步探测与状态辅助", () => {
  test("probeSandboxEnvSync:解释器起不来时 pythonRuns/pythonHasVenv 都是假;uvOnPath/venvExists 各认各的文件", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-probe-")))
    tmpDirs.push(dir)
    const root = join(dir, "sbx")
    const empty = join(dir, "bin")
    mkdirSync(empty, { recursive: true })
    const noPy = join(dir, "no-such-python", "python.exe")
    const r = probeSandboxEnvSync(noPy, root, { Path: empty, PATH: empty } as NodeJS.ProcessEnv)
    expect(r).toEqual({ pythonRuns: false, pythonHasVenv: false, uvOnPath: false, venvExists: false })
    expect(Object.keys(r)).toEqual(["pythonRuns", "pythonHasVenv", "uvOnPath", "venvExists"])
    // 放上 uv 与 .venv 解释器:uvOnPath/venvExists 认得出,解释器照样起不来
    const uvFile = join(empty, WIN ? "uv.exe" : "uv")
    writeFileSync(uvFile, "x", "utf8")
    touch(join(root, ".venv", WIN ? "Scripts" : "bin", WIN ? "python.exe" : "python"))
    const r2 = probeSandboxEnvSync(noPy, root, { Path: empty, PATH: empty } as NodeJS.ProcessEnv)
    expect(r2).toEqual({ pythonRuns: false, pythonHasVenv: false, uvOnPath: true, venvExists: true })
  })

  test("sandboxRepoReady:配置在、读得动、两个入口文件都是普通文件才算完整", () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-ready-")))
    tmpDirs.push(dir)
    const root = join(dir, "sandbox")
    expect(sandboxRepoReady(null)).toBe(false)
    expect(sandboxRepoReady({ exists: false })).toBe(false)
    touch(join(root, "config.json"), "{}")
    const cfg0 = readSandboxConfig(root)
    expect(cfg0.exists).toBe(true)
    expect(sandboxRepoReady(cfg0)).toBe(false)
    const repo = join(root, "repo")
    touch(join(repo, "plugin", "user_plugin_server.py"))
    touch(join(repo, "requirements.txt"))
    expect(sandboxRepoReady(readSandboxConfig(root))).toBe(true)
    rmSync(join(repo, "requirements.txt"))
    expect(sandboxRepoReady(readSandboxConfig(root))).toBe(false)
    writeFileSync(join(root, "config.json"), "{bad", "utf8")
    expect(sandboxRepoReady(readSandboxConfig(root))).toBe(false)
  })
})

describe("更新断点续装与一键安装部署互斥(createUpdater 的 canExit)", () => {
  test.skipIf(!WIN)("canExit=false 时启动后不碰 pending.json、不写安装脚本;不传 canExit 视为可以退出(哈希不符只清 runtime/update);快照末尾多 running", async () => {
    const pending = JSON.stringify({ version: "9.9.9", sha: "00".repeat(32), kind: "zip", verified: true, writtenAt: Date.now(), attempts: 0 })
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-canexit-")))
    tmpDirs.push(dir)
    const upd = join(dir, "runtime", "update")
    mkdirSync(upd, { recursive: true })
    writeFileSync(join(upd, "payload.zip"), "PK\u0003\u0004fake", "latin1")
    writeFileSync(join(upd, "pending.json"), pending, "utf8")
    const u = createUpdater({ rootDir: dir, appVersion: "1.0.0", stopEngine: () => {}, closeServer: () => {}, canExit: () => false })
    expect(Object.keys(u.snapshot()).at(-1)).toBe("running")
    expect(u.snapshot().running).toBe(false)
    u.armResumeOnce()
    await sleep(3300)
    expect(existsSync(join(upd, "pending.json")), "沙箱正在安装部署时 pending.json 原样留着").toBe(true)
    expect(existsSync(join(upd, "payload.zip"))).toBe(true)
    expect(existsSync(join(upd, "apply-update.cmd")), "不该写出安装脚本").toBe(false)
    expect(u.snapshot().phase).toBe("idle")
    expect(u.snapshot().running).toBe(false)
    // 不传 canExit(既有调用方):视为能退出 —— 同样的坏 sha 会被清掉(不触发安装链)
    const dir2 = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-canexit2-")))
    tmpDirs.push(dir2)
    const upd2 = join(dir2, "runtime", "update")
    mkdirSync(upd2, { recursive: true })
    writeFileSync(join(upd2, "payload.zip"), "PK\u0003\u0004fake", "latin1")
    writeFileSync(join(upd2, "pending.json"), pending, "utf8")
    const u2 = createUpdater({ rootDir: dir2, appVersion: "1.0.0", stopEngine: () => {}, closeServer: () => {} })
    u2.armResumeOnce()
    for (let i = 0; i < 60 && existsSync(upd2); i++) await sleep(100)
    expect(existsSync(upd2)).toBe(false)
  }, 20000)

  test.skipIf(!WIN)("canExit 返回原因字符串(试运行进行中):run() 统一入口被挡、相位不动;断点续装暂停不清 pending;原因清掉后不再暂停", async () => {
    const pending = JSON.stringify({ version: "9.9.9", sha: "00".repeat(32), kind: "zip", verified: true, writtenAt: Date.now(), attempts: 0 })
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-canexit-trial-")))
    tmpDirs.push(dir)
    const upd = join(dir, "runtime", "update")
    mkdirSync(upd, { recursive: true })
    writeFileSync(join(upd, "payload.zip"), "PK\u0003\u0004fake", "latin1")
    writeFileSync(join(upd, "pending.json"), pending, "utf8")
    let reason = "沙箱正在试运行"
    const u = createUpdater({ rootDir: dir, appVersion: "1.0.0", stopEngine: () => {}, closeServer: () => {}, canExit: () => reason })
    // 统一入口 run():试运行进行中直接返回快照,相位保持 idle、不联网、不落盘
    const snap = await u.run()
    expect(snap.phase).toBe("idle")
    expect(snap.running).toBe(false)
    expect(existsSync(join(upd, "pending.json"))).toBe(true)
    expect(existsSync(join(upd, "apply-update.cmd"))).toBe(false)
    // 断点续装:canExit 给出原因 → 暂停、不清 pending.json、不写安装脚本
    u.armResumeOnce()
    await sleep(3300)
    expect(existsSync(join(upd, "pending.json")), "试运行进行中 pending.json 原样留着").toBe(true)
    expect(existsSync(join(upd, "payload.zip"))).toBe(true)
    expect(existsSync(join(upd, "apply-update.cmd")), "不该写出安装脚本").toBe(false)
    expect(u.snapshot().phase).toBe("idle")
    expect(u.snapshot().running).toBe(false)
    // 试运行停掉(canExit 不再给原因):同一份 pending 照常续跑(哈希不符只清 runtime/update,不安装、不出网)
    reason = ""
    const u2 = createUpdater({ rootDir: dir, appVersion: "1.0.0", stopEngine: () => {}, closeServer: () => {}, canExit: () => reason || true })
    u2.armResumeOnce()
    for (let i = 0; i < 60 && existsSync(upd); i++) await sleep(100)
    expect(existsSync(upd), "不再暂停:续装流程把不匹配的残留清掉了").toBe(false)
  }, 20000)

  test.skipIf(!WIN)("阶段 1:canExit 返回沙箱服务启停原因时 run() 统一入口被挡、相位不动;断点续装暂停不清 pending、不写安装脚本、不退出", async () => {
    const pending = JSON.stringify({ version: "9.9.9", sha: "00".repeat(32), kind: "zip", verified: true, writtenAt: Date.now(), attempts: 0 })
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-canexit-svc-")))
    tmpDirs.push(dir)
    const upd = join(dir, "runtime", "update")
    mkdirSync(upd, { recursive: true })
    writeFileSync(join(upd, "payload.zip"), "PK\u0003\u0004fake", "latin1")
    writeFileSync(join(upd, "pending.json"), pending, "utf8")
    let reason = "沙箱服务正在启动或停止"
    const u = createUpdater({ rootDir: dir, appVersion: "1.0.0", stopEngine: () => {}, closeServer: () => {}, canExit: () => reason })
    // run():启停进行中直接返回快照,相位保持 idle、不联网、不落盘、不退出
    const snap = await u.run()
    expect(snap.phase).toBe("idle")
    expect(snap.running).toBe(false)
    expect(Object.keys(snap).at(-1)).toBe("running")
    expect(existsSync(join(upd, "pending.json"))).toBe(true)
    expect(existsSync(join(upd, "apply-update.cmd"))).toBe(false)
    // 断点续装:canExit 给出启停原因 → 暂停、不清 pending.json、不写安装脚本
    u.armResumeOnce()
    await sleep(3300)
    expect(existsSync(join(upd, "pending.json")), "启停进行中 pending.json 原样留着").toBe(true)
    expect(existsSync(join(upd, "payload.zip"))).toBe(true)
    expect(existsSync(join(upd, "apply-update.cmd")), "不该写出安装脚本").toBe(false)
    expect(u.snapshot().phase).toBe("idle")
    expect(u.snapshot().running).toBe(false)
    // 启停结束(canExit 不再给原因):同一份 pending 照常续跑(哈希不符只清 runtime/update,不安装、不出网)
    reason = ""
    const u2 = createUpdater({ rootDir: dir, appVersion: "1.0.0", stopEngine: () => {}, closeServer: () => {}, canExit: () => reason || true })
    u2.armResumeOnce()
    for (let i = 0; i < 60 && existsSync(upd); i++) await sleep(100)
    expect(existsSync(upd), "不再暂停:续装流程把不匹配的残留清掉了").toBe(false)
  }, 20000)
})

describe("阶段 1:更新安装被沙箱占用挡住(scheduleApply)", () => {
  test.skipIf(!WIN)("被挡时不悄悄回 idle:快照转 error 并说明占用者与下一步;已校验通过的包重试直接复用不重下;包坏了重新下载并明确说明;running 仍是最后一个键", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-apply-block-")))
    tmpDirs.push(dir)
    const payload = Buffer.concat([Buffer.from("MZ"), Buffer.from("fake setup payload for stage1 " + "x".repeat(64))])
    const sha = createHash("sha256").update(payload).digest("hex")
    const assetName = "N.E.K.O.PluginWorkshop-Setup.exe"
    const feedUrl = "http://127.0.0.1:9/feed.json"
    const payloadUrl = "http://127.0.0.1:9/" + assetName
    let payloadFetches = 0
    const feed = {
      version: "9.9.9", notes: "stage1 fake feed",
      assets: [{ name: assetName, url: payloadUrl, size: payload.length, digest: sha }],
    }
    const release = {
      tag_name: "v9.9.9", body: "stage1 fake release",
      assets: [{ name: assetName, browser_download_url: payloadUrl, size: payload.length, digest: sha }],
    }
    // 假更新源:只替换进程内的 fetch(全是回环/假地址,不连真实更新服务器)
    const realFetch = globalThis.fetch
    ;(globalThis as any).fetch = async (input: any) => {
      const url = String(typeof input === "string" ? input : (input && input.url) || "")
      if (url === feedUrl) return new Response(JSON.stringify(feed), { status: 200, headers: { "content-type": "application/json" } })
      if (url === payloadUrl) {
        payloadFetches++
        return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } })
      }
      if (url.includes("api.github.com")) return new Response(JSON.stringify(release), { status: 200, headers: { "content-type": "application/json" } })
      return new Response("not found", { status: 404 })
    }
    const oldFeed = process.env.WB_UPDATE_FEED
    process.env.WB_UPDATE_FEED = feedUrl
    try {
      // 进门放行、到 scheduleApply 时沙箱已经被占用(第 1 次 leaveBlock 放行,第 2 次返回原因;重试同理)
      let calls = 0
      const reason = "沙箱正在试运行"
      const u = createUpdater({
        rootDir: dir, appVersion: "1.0.0", stopEngine: () => {}, closeServer: () => {},
        canExit: () => (++calls % 2 === 1 ? true : reason),
      })
      const snap1 = await u.run()
      expect(Object.keys(snap1).at(-1), "running 必须留在最后一个键").toBe("running")
      expect(u.snapshot().running, "run() 结束后 running 复位").toBe(false)
      expect(snap1.phase, "被挡不能悄悄回 idle").toBe("error")
      expect(snap1.error).toContain(reason)
      expect(snap1.error, "error 文案要说明下一步怎么做").toMatch(/等它结束|结束后|稍后|重试/)
      expect(snap1.verified, "包已下载且校验通过").toBe(true)
      expect(payloadFetches).toBe(1)
      const exePath = join(dir, "runtime", "update", "setup.exe")
      expect(existsSync(exePath)).toBe(true)
      expect(existsSync(join(dir, "runtime", "update", "apply-update.cmd")), "被挡时不写安装脚本、不退出").toBe(false)

      // 第二次 run():包还在且哈希对得上 → 直接复用,不重新下载;到 scheduleApply 仍被挡(不真起安装链)
      const snap2 = await u.run()
      expect(payloadFetches, "校验通过的包重试直接复用,不重新下载").toBe(1)
      expect(Object.keys(snap2).at(-1)).toBe("running")
      expect(snap2.phase).toBe("error")
      expect(snap2.error).toContain(reason)

      // 包被弄坏(不可复用):下一次重试必须重新下载,并在快照里明确说明要重新下载
      writeFileSync(exePath, Buffer.from("MZ-tampered"))
      const snap3 = await u.run()
      expect(payloadFetches, "包不可复用时必须重新下载").toBe(2)
      expect(Object.keys(snap3).at(-1)).toBe("running")
      expect(snap3.phase).toBe("error")
      // 去掉「不用重新下载 / 无需重新下载」这类复用说明之后，仍要有「重新下载」的明确提示
      const s3 = JSON.stringify(snap3).replace(/(?:不[用需]|无需)重新下载/g, "")
      expect(s3, "不可复用时快照要明确说明重新下载").toMatch(/重新下载/)
    } finally {
      globalThis.fetch = realFetch
      if (oldFeed === undefined) delete process.env.WB_UPDATE_FEED
      else process.env.WB_UPDATE_FEED = oldFeed
    }
  }, 60000)
})
