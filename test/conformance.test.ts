import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// 「plugin_conformance 进 CI」的落点测试。
// 钉四样:
//   ① .github/workflows/ci.yml 在 ubuntu + windows 两个 runner 上都真的跑 plugin_conformance:
//      先渲染三个模板到 _scaffold/<模板名>,再连同仓库自带的合规夹具 test/fixtures/conformance_plugin 一起检查;
//      该步骤不能带 if:/continue-on-error/||/exit 0 之类会把退出码吞掉的写法;
//   ② 夹具本身是合规的最小插件(结构断言不需要 Python);
//   ③ 夹具过 plugin_conformance --json(error 为空,除 C14 缺 .git 的 warning 外没有别的 warning);
//   ④ 反向用例:夹具缺 plugin.toml / tests/test_*.py 时脚本退出 1 并报 C1 / C7——锁住「有 error 就退出 1」的 CI 拦人语义;
//   ⑤ 三个模板渲染产物同样过 plugin_conformance(走 CI 同一条 tools/render-template.mjs 脚本)。
//
// 解释器:环境变量 WB_TEST_PYTHON → PATH 上的 python3 / python,要 3.11 以上(带 tomllib)。
// 找不到时只有需要 Python 的用例失败;同时设了 WB_TEST_ALLOW_SKIP=1 才跳过(跳过不算通过)。
// 不需要 Python 的 CI 断言与夹具结构断言始终运行,不受解释器影响。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")
const FIXTURE_REL = "test/fixtures/conformance_plugin"
const FIXTURE = join(ROOT, "test", "fixtures", "conformance_plugin")
const TEMPLATES = ["hello_world", "notes", "reminder"]

// ---------------------------------------------------------------- 解释器(写法同 test/extras-bundle.test.ts)

function checkPython(py: string): { path: string; why: string } {
  const r = spawnSync(py, ["-c", "import sys, tomllib; raise SystemExit(0 if sys.version_info >= (3, 11) else 3)"],
    { encoding: "utf8", windowsHide: true })
  if (r.status !== 0) return { path: "", why: `解释器 ${py} 跑不了,版本不到 3.11,或者没有 tomllib 模块` }
  return { path: py, why: "" }
}

function resolvePython(): { path: string; why: string } {
  const envPy = String(process.env.WB_TEST_PYTHON || "").trim()
  if (envPy) {
    if (!existsSync(envPy)) return { path: "", why: `WB_TEST_PYTHON 指的文件不在:${envPy}` }
    return checkPython(envPy)
  }
  for (const name of ["python3", "python"]) {
    // ENOENT 时 status 为 null、stdout 为 null:跳过这个名字继续试下一个
    const probe = spawnSync(name, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8", windowsHide: true })
    const found = probe.status === 0 ? String(probe.stdout || "").trim() : ""
    if (!found) continue
    const r = checkPython(found)
    if (r.path) return r
  }
  return { path: "", why: "没找到 Python ≥3.11(需要 tomllib):环境变量 WB_TEST_PYTHON 没设,PATH 上也没有 python3 / python" }
}

const PY = resolvePython()
const pyTest = !PY.path && process.env.WB_TEST_ALLOW_SKIP === "1" ? test.skip : test
const PY_ENV = { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" }

type ConformanceItem = { dir: string; errors: [string, string][]; warnings: [string, string][] }

/** 跑 tools/plugin_conformance.py --json(与 CI 同一条脚本;只多一个 --json 方便断言) */
function conformance(dirs: string[]) {
  if (!PY.path) throw new Error("要跑 plugin_conformance.py,先给它 Python ≥3.11:" + PY.why + "(设 WB_TEST_PYTHON,或把 python3 / python 加进 PATH)")
  const r = spawnSync(PY.path, ["-B", join(ROOT, "tools", "plugin_conformance.py"), "--json", ...dirs], {
    cwd: ROOT, encoding: "utf8", env: PY_ENV, windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
  })
  const stdout = String(r.stdout || "")
  const stderr = String(r.stderr || "")
  let data: ConformanceItem[] | null = null
  try { data = JSON.parse(stdout) } catch {}
  return { status: r.status, stdout, stderr, data }
}

const errCodes = (item: ConformanceItem) => (item.errors || []).map((e) => e[0])
const warnCodes = (item: ConformanceItem) => (item.warnings || []).map((w) => w[0])

// ---------------------------------------------------------------- .github/workflows/ci.yml(不需要 Python)

type Step = { name: string; lines: string[] }
type Job = { id: string; lines: string[]; steps: Step[] }

/** 把单个 job 里的 `steps:` 按 `- name:` / `- uses:` 切块(注释行不算步骤内容) */
function splitSteps(lines: string[]): Step[] {
  const at = lines.findIndex((l) => /^ {4}steps:\s*(#.*)?$/.test(l))
  if (at < 0) return []
  const steps: Step[] = []
  let cur: Step | null = null
  for (const raw of lines.slice(at + 1)) {
    const trimmed = raw.trim()
    const indent = raw.length - raw.trimStart().length
    if (/^ {6}- /.test(raw)) {
      const m = raw.match(/^ {6}- name:\s*(.*)$/)
      cur = { name: m ? m[1].trim() : "", lines: [raw] }
      steps.push(cur)
      continue
    }
    if (cur) {
      if (trimmed === "" || trimmed.startsWith("#")) { cur.lines.push(raw); continue }
      if (indent <= 6) break
      cur.lines.push(raw)
    } else if (trimmed !== "" && !trimmed.startsWith("#") && indent <= 4) {
      break
    }
  }
  return steps
}

/**
 * 按顶层 `jobs:` → 缩进 2 的 job 名切出每个 job 的块,再切出各自的 steps。
 * 不取「文件里第一个 steps:」:否则把渲染/conformance 挪进另一个(甚至 ubuntu-only、排在 gates 前的)job 也能蒙混过关。
 */
function parseJobs(yml: string): Job[] {
  const lines = yml.split("\n")
  const start = lines.findIndex((l) => /^jobs:\s*(#.*)?$/.test(l))
  if (start < 0) return []
  const jobs: Job[] = []
  let cur: Job | null = null
  for (let i = start + 1; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (trimmed === "" || trimmed.startsWith("#")) { if (cur) cur.lines.push(raw); continue }
    const indent = raw.length - raw.trimStart().length
    if (indent === 0) break
    if (indent === 2 && /^ {2}[A-Za-z0-9_-]+:\s*(#.*)?$/.test(raw)) {
      cur = { id: raw.trim().replace(/:.*$/, ""), lines: [], steps: [] }
      jobs.push(cur)
      continue
    }
    if (cur) cur.lines.push(raw)
  }
  for (const j of jobs) j.steps = splitSteps(j.lines)
  return jobs
}
const codeOf = (s: Step) => s.lines.filter((l) => !/^\s*#/.test(l)).join("\n")
const jobCode = (j: Job) => j.lines.filter((l) => !/^\s*#/.test(l)).join("\n")

describe("CI 门禁:.github/workflows/ci.yml 在 ubuntu 与 windows 上都跑 plugin_conformance", () => {
  const yml = read(".github/workflows/ci.yml").replace(/\r\n/g, "\n")
  const jobs = parseJobs(yml)
  // 两个 runner 跑同一组 steps 的矩阵 job(即 gates job):必须同时声明 ubuntu-latest 与 windows-latest 矩阵
  const gateJobs = jobs.filter((j) => {
    const body = jobCode(j)
    return /matrix:\s*(\n|$)/.test(body) && /runs-on:\s*\$\{\{\s*matrix\.os\s*\}\}/.test(body) &&
      /ubuntu-latest/.test(body) && /windows-latest/.test(body)
  })
  const gate: Job | undefined = gateJobs[0]
  const steps = gate ? gate.steps : []
  const renderSteps = steps.filter((s) => /tools\/render-template\.mjs/.test(codeOf(s)))
  const confSteps = steps.filter((s) => /tools\/plugin_conformance\.py/.test(codeOf(s)))
  const setupPySteps = steps.filter((s) => /actions\/setup-python@/.test(codeOf(s)))

  test("ci.yml 里有且只有一个同时覆盖 ubuntu-latest 与 windows-latest 的矩阵 job,步骤都在这个 job 里且无 job 级 if/continue-on-error 或 exclude", () => {
    expect(jobs.length, "ci.yml 没解析出 jobs").toBeGreaterThanOrEqual(1)
    expect(gateJobs.length, "应该恰好有一个跑 [ubuntu-latest, windows-latest] 矩阵的 job").toBe(1)
    if (!gate) return
    const body = jobCode(gate)
    expect(body).toMatch(/os:\s*\[\s*ubuntu-latest\s*,\s*windows-latest\s*\]/)
    expect(body).toMatch(/runs-on:\s*\$\{\{\s*matrix\.os\s*\}\}/)
    // 矩阵 exclude 不能把两个 runner 之一踢掉
    const exclAt = gate.lines.findIndex((l) => /^\s+exclude:/.test(l) && !/^\s*#/.test(l))
    let excluded = ""
    if (exclAt >= 0) {
      excluded += gate.lines[exclAt] + "\n"
      const exIndent = gate.lines[exclAt].length - gate.lines[exclAt].trimStart().length
      for (let i = exclAt + 1; i < gate.lines.length; i++) {
        const raw = gate.lines[i]
        const t = raw.trim()
        if (t === "" || t.startsWith("#")) { excluded += raw + "\n"; continue }
        if (raw.length - raw.trimStart().length <= exIndent) break
        excluded += raw + "\n"
      }
    }
    expect(excluded, "matrix exclude 排除了 ubuntu-latest / windows-latest,门禁就不会在两个 runner 都跑").not.toMatch(/ubuntu-latest|windows-latest/)
    // job 级 if / continue-on-error 同样会让门禁在某个 runner 不跑、或失败了不算数
    expect(body, "gates job 带了 job 级 if: 条件").not.toMatch(/^ {4}if:/m)
    expect(body, "gates job 设了 job 级 continue-on-error").not.toMatch(/^ {4}continue-on-error:/m)
    expect(steps.length, "gates job 的 steps 没解析出来").toBeGreaterThan(5)
    expect(renderSteps.length, "gates job 里应该有且只有一个渲染模板的步骤").toBe(1)
    expect(confSteps.length, "gates job 里应该有且只有一个 plugin_conformance 步骤").toBe(1)
    if (!renderSteps.length || !confSteps.length) return
    for (const [label, s] of [["渲染模板步骤", renderSteps[0]], ["plugin_conformance 步骤", confSteps[0]]] as const) {
      const sb = codeOf(s)
      expect(sb, label + " 带了 if: 条件,某个 runner 上会不跑").not.toMatch(/^\s*if:/m)
      expect(sb, label + " 设了 continue-on-error,失败也拦不住").not.toMatch(/continue-on-error/)
      expect(sb, label + " 吞掉了退出码(|| / exit 0)").not.toMatch(/\|\||\bexit\s+0\b/)
    }
  })

  test("渲染步骤先跑,三个模板都渲染;conformance 步骤同时检查三个模板产物与合规夹具", () => {
    expect(renderSteps.length, "gates job 里应该有且只有一个渲染模板的步骤").toBe(1)
    expect(confSteps.length, "gates job 里应该有且只有一个 plugin_conformance 步骤").toBe(1)
    if (!renderSteps.length || !confSteps.length) return
    const render = codeOf(renderSteps[0])
    for (const tpl of TEMPLATES) {
      expect(render, "渲染步骤缺模板:" + tpl).toMatch(new RegExp("render-template\\.mjs\\s+" + tpl + "(?:\\s|$)", "m"))
    }
    const conf = codeOf(confSteps[0])
    expect(conf).toMatch(/python\s+tools\/plugin_conformance\.py/)
    for (const target of [FIXTURE_REL, "_scaffold/hello_world", "_scaffold/notes", "_scaffold/reminder"]) {
      expect(conf, "conformance 步骤缺检查目标:" + target).toContain(target)
    }
    expect(conf, "目标必须作为参数传给 plugin_conformance.py").toMatch(
      /python\s+tools\/plugin_conformance\.py\s+[^\n]*_scaffold\/hello_world[^\n]*_scaffold\/notes[^\n]*_scaffold\/reminder[^\n]*test\/fixtures\/conformance_plugin/)
  })

  test("setup-python 排在渲染与 conformance 之前,版本 ≥3.11(plugin_conformance.py 要 tomllib)", () => {
    expect(gate, "ci.yml 里找不到同时覆盖 ubuntu-latest 与 windows-latest 的矩阵 job").toBeDefined()
    expect(setupPySteps.length, "gates job 里应该有一个 actions/setup-python 步骤").toBe(1)
    if (!gate || !setupPySteps.length) return
    const setupPy = codeOf(setupPySteps[0])
    const m = setupPy.match(/python-version:\s*["']?(\d+)\.(\d+)/)
    expect(m, "setup-python 步骤里没写 python-version").not.toBeNull()
    const major = Number(m![1]), minor = Number(m![2])
    expect(major > 3 || (major === 3 && minor >= 11),
      `plugin_conformance.py 需要 Python ≥3.11(tomllib),setup-python 现在是 ${major}.${minor}`).toBe(true)
    const atSetup = steps.indexOf(setupPySteps[0])
    const atRender = steps.indexOf(renderSteps[0])
    const atConf = steps.indexOf(confSteps[0])
    expect(renderSteps.length, "gates job 里没找到渲染模板的步骤").toBe(1)
    expect(confSteps.length, "gates job 里没找到 plugin_conformance 步骤").toBe(1)
    if (!renderSteps.length || !confSteps.length) return
    expect(atSetup, "setup-python 必须在渲染之前").toBeLessThan(atRender)
    expect(atRender, "必须先渲染模板再跑 conformance").toBeLessThan(atConf)
  })
})

// ---------------------------------------------------------------- 夹具结构(不需要 Python)

describe("夹具 test/fixtures/conformance_plugin:最小合规插件的结构", () => {
  const files = [
    "plugin.toml",
    "__init__.py",
    "tests/test_smoke.py",
    "ruff.toml",
    ".github/workflows/verify.yml",
    ".github/workflows/release.yml",
  ]
  test("目录名等于插件 id,六个合规文件齐全,UTF-8 无 BOM,没有嵌套 .git", () => {
    expect(basename(FIXTURE)).toBe("conformance_plugin")
    for (const rel of files) {
      const p = join(FIXTURE, ...rel.split("/"))
      expect(existsSync(p), "夹具缺文件:" + rel).toBe(true)
      const buf = readFileSync(p)
      expect(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, rel + " 带 BOM(tomllib 解析会失败)").toBe(false)
      expect(buf.toString("utf8").trim().length, rel + " 是空文件").toBeGreaterThan(0)
    }
    expect(existsSync(join(FIXTURE, ".git")), "夹具里不该有 .git(嵌套仓库进不了版本库)").toBe(false)
    const manifest = readFileSync(join(FIXTURE, "plugin.toml"), "utf8")
    expect(manifest).toContain('id = "conformance_plugin"')
    expect(manifest).toContain('entry = "plugin.plugins.conformance_plugin:ConformancePlugin"')
    const init = readFileSync(join(FIXTURE, "__init__.py"), "utf8")
    expect(init).toContain("@neko_plugin")
    expect(init).toContain("class ConformancePlugin(NekoPluginBase)")
    expect(init).toContain("@plugin_entry(")
    expect(init).toMatch(/async def ping\(self, \*\*_\)/)
  })
  test("夹具的 .py 不含 TODO/FIXME/XXX 占位与 time.sleep(,不会给 C13 添 warning", () => {
    for (const rel of ["__init__.py", "tests/test_smoke.py"]) {
      const src = readFileSync(join(FIXTURE, ...rel.split("/")), "utf8")
      expect(src, rel + " 含 TODO/FIXME/XXX").not.toMatch(/\b(TODO|FIXME|XXX)\b/)
      expect(src, rel + " 用了 time.sleep(").not.toContain("time.sleep(")
    }
  })
})

// ---------------------------------------------------------------- plugin_conformance.py 真跑(需要 Python ≥3.11)

describe("plugin_conformance.py 真跑:夹具与模板产物通过,缺关键文件时退出 1", () => {
  pyTest("仓库夹具 test/fixtures/conformance_plugin 通过(error 为空,除 C14 缺 .git 的 warning 外无别的 warning)", () => {
    const r = conformance([FIXTURE])
    expect(r.status, `退出码应为 0:\n${r.stdout}\n${r.stderr}`).toBe(0)
    expect(r.data, `--json 输出解析失败:\n${r.stdout}\n${r.stderr}`).not.toBeNull()
    expect(r.data!.length).toBe(1)
    const item = r.data![0]
    expect(item.errors, "夹具不该有 error:" + JSON.stringify(item.errors)).toEqual([])
    expect(warnCodes(item).filter((c) => c !== "C14"), "夹具除 C14 外不该有 warning:" + JSON.stringify(item.warnings)).toEqual([])
    expect(warnCodes(item), "夹具没有 .git,应恰好有一条 C14 warning").toEqual(["C14"])
  }, 60_000)

  pyTest("反向用例:夹具缺 plugin.toml 报 C1 退出 1,缺 tests/test_*.py 报 C7 退出 1(CI 步骤才能真拦人)", () => {
    const work = mkdtempSync(join(tmpdir(), "neko_conf_neg_"))
    try {
      // 临时副本的目录名保持 conformance_plugin,避免 C2 的目录名不一致 warning 干扰
      const noManifest = join(work, "no_manifest", "conformance_plugin")
      mkdirSync(dirname(noManifest), { recursive: true })
      cpSync(FIXTURE, noManifest, { recursive: true })
      rmSync(join(noManifest, "plugin.toml"))
      const a = conformance([noManifest])
      expect(a.status, `缺 plugin.toml 应退出 1:\n${a.stdout}\n${a.stderr}`).toBe(1)
      expect(a.data, `--json 输出解析失败:\n${a.stdout}\n${a.stderr}`).not.toBeNull()
      expect(errCodes(a.data![0]), "缺 plugin.toml 应只报 C1:" + JSON.stringify(a.data![0].errors)).toEqual(["C1"])

      const noTests = join(work, "no_tests", "conformance_plugin")
      mkdirSync(dirname(noTests), { recursive: true })
      cpSync(FIXTURE, noTests, { recursive: true })
      rmSync(join(noTests, "tests", "test_smoke.py"))
      const b = conformance([noTests])
      expect(b.status, `缺 tests/test_*.py 应退出 1:\n${b.stdout}\n${b.stderr}`).toBe(1)
      expect(b.data, `--json 输出解析失败:\n${b.stdout}\n${b.stderr}`).not.toBeNull()
      expect(errCodes(b.data![0]), "缺 tests/test_*.py 应只报 C7:" + JSON.stringify(b.data![0].errors)).toEqual(["C7"])
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 60_000)

  pyTest("三个模板用 tools/render-template.mjs(CI 同一条脚本)渲染后一起过 plugin_conformance", () => {
    const work = mkdtempSync(join(tmpdir(), "neko_conf_tpl_"))
    try {
      const dirs: string[] = []
      for (const tpl of TEMPLATES) {
        const out = join(work, tpl)
        const r = spawnSync(process.execPath, [join(ROOT, "tools", "render-template.mjs"), tpl, out], {
          cwd: ROOT, encoding: "utf8", env: PY_ENV, windowsHide: true, timeout: 60_000,
        })
        expect(r.status, `渲染 ${tpl} 失败:\n${r.stdout}\n${r.stderr}`).toBe(0)
        expect(existsSync(join(out, "plugin.toml")), `${tpl} 渲染后缺 plugin.toml`).toBe(true)
        dirs.push(out)
      }
      const r = conformance(dirs)
      expect(r.status, `模板产物应通过 plugin_conformance:\n${r.stdout}\n${r.stderr}`).toBe(0)
      expect(r.data, `--json 输出解析失败:\n${r.stdout}\n${r.stderr}`).not.toBeNull()
      expect(r.data!.length).toBe(TEMPLATES.length)
      for (let i = 0; i < TEMPLATES.length; i++) {
        const item = r.data![i]
        expect(item.errors, `${TEMPLATES[i]} 不该有 error:` + JSON.stringify(item.errors)).toEqual([])
        expect(warnCodes(item).filter((c) => c !== "C14"), `${TEMPLATES[i]} 除 C14 外不该有 warning:` + JSON.stringify(item.warnings)).toEqual([])
      }
    } finally {
      rmSync(work, { recursive: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 120_000)
})

// ---------------------------------------------------------------- 门禁脚本可运行性(K46)

describe("package.json 的 check:plugin 可运行 + 无参数不再 return 2 (K46)", () => {
  test("check:plugin 带上了要检查的目录(合规夹具),与 README 的写法一致", () => {
    const pkg = JSON.parse(read("package.json"))
    const parts = String(pkg.scripts["check:plugin"] || "").trim().split(/\s+/)
    expect(parts[0], "check:plugin 应该用 python 跑").toMatch(/^python3?$/)
    expect(parts[1]).toBe("tools/plugin_conformance.py")
    expect(parts.slice(2), "check:plugin 没带插件目录,脚本会打印用法并 return 2").toContain(FIXTURE_REL)
  })

  pyTest("按 package.json 的 check:plugin 命令真跑一遍:退出码 0,检查到合规夹具", () => {
    const pkg = JSON.parse(read("package.json"))
    const parts = String(pkg.scripts["check:plugin"] || "").trim().split(/\s+/)
    const r = spawnSync(PY.path, ["-B", ...parts.slice(1)], {
      cwd: ROOT, encoding: "utf8", env: PY_ENV, windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
    })
    expect(r.status, `check:plugin 应退出 0:\n${r.stdout}\n${r.stderr}`).toBe(0)
    expect(String(r.stdout || "")).toContain("conformance_plugin")
  }, 60_000)

  pyTest("无参数运行 plugin_conformance.py 不再以 2 结束:默认检查约定目录(至少含合规夹具,无 error)", () => {
    const r = conformance([])
    expect(r.status, `无参数不该被当成用法错误(exit 2):\n${r.stdout}\n${r.stderr}`).not.toBe(2)
    expect(r.data, `--json 输出解析失败:\n${r.stdout}\n${r.stderr}`).not.toBeNull()
    const item = r.data!.find((x) => x.dir.replace(/\\/g, "/").endsWith(FIXTURE_REL))
    expect(item, "默认目标里没有仓库自带夹具 " + FIXTURE_REL + ":" + JSON.stringify(r.data!.map((x) => x.dir))).toBeDefined()
    expect(item!.errors, "夹具不该有 error:" + JSON.stringify(item!.errors)).toEqual([])
  }, 60_000)
})
