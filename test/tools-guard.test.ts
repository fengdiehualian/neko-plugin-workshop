import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// 门禁/探针脚本的安全护栏(KnownIssue K10 / K29 / K47):
//   K10 tools/check-page.mjs 默认只跑只读用例,写实例的页面用例统一收进 --mutate;
//       目标端口 5099(真实安装实例)一律拒绝(退出码 2),头部不再给出 5099 用法示例;
//   K29 tools/probes 的探针默认打隔离实例(5199,paths.cjs),不把 5099 写死成目标,并像 sandbox-shot.mjs 一样拒绝 5099;
//   K47 「API 行显示上下文 chip」缺 .ctxchip 时必须 fail,不能两个分支都是 pass。
//
// 全部只做静态断言 + 进程级守卫断言(不联网、不起浏览器)。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")
const requireCjs = createRequire(import.meta.url)
const P = requireCjs(join(ROOT, "tools", "probes", "paths.cjs")) as {
  REAL_PORT: number
  TEST_URL: string
  testUrl(): string
  assertNotRealTarget(raw: string, what?: string): URL
  urlFromArgv(argv?: string[]): string
  targetUrl(argv?: string[]): string
  guardTarget(argv?: string[]): string
}
const checkPageSrc = read("tools/check-page.mjs")
const PROBE_DIR = join(ROOT, "tools", "probes")

function runScript(scriptRel: string, args: string[]) {
  const r = spawnSync(process.execPath, [join(ROOT, scriptRel), ...args], { cwd: ROOT, encoding: "utf8", timeout: 30_000 })
  return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || "") }
}

// ---------------------------------------------------------------- K29:paths.cjs 守卫

describe("tools/probes/paths.cjs:隔离实例默认地址 + 5099 真实实例拒绝 (K29)", () => {
  test("常量:真实端口 5099、隔默认地址 5199 是两回事", () => {
    expect(P.REAL_PORT).toBe(5099)
    expect(P.TEST_URL).toBe("http://127.0.0.1:5199")
    expect(P.testUrl()).toBe("http://127.0.0.1:5199")
  })

  test("assertNotRealTarget:5099(127.0.0.1 / localhost / [::1] / 带路径)一律拒绝", () => {
    for (const bad of [
      "http://127.0.0.1:5099",
      "http://127.0.0.1:5099/",
      "http://localhost:5099",
      "http://[::1]:5099/",
      "http://127.0.0.1:5099/some/path",
    ]) {
      expect(() => P.assertNotRealTarget(bad), bad).toThrow(/5099/)
      expect(() => P.assertNotRealTarget(bad), bad).toThrow(/拒绝执行/)
    }
  })

  test("assertNotRealTarget:隔离实例地址放行,非回环 / 非 http 一律拒绝", () => {
    expect(P.assertNotRealTarget("http://127.0.0.1:5199").port).toBe("5199")
    expect(P.assertNotRealTarget("http://localhost:5199").port).toBe("5199")
    for (const bad of ["http://203.0.113.9:5199", "https://example.com", "file:///tmp/x", "not a url"]) {
      expect(() => P.assertNotRealTarget(bad), bad).toThrow()
    }
  })

  test("targetUrl:默认落在隔离实例;支持 --url 与位置参数;--url 5099 / 缺值都抛错", () => {
    const old = process.env.WB_TEST_URL
    try {
      delete process.env.WB_TEST_URL
      expect(P.targetUrl([])).toBe("http://127.0.0.1:5199")
      expect(P.targetUrl(["--url", "http://127.0.0.1:5299/"])).toBe("http://127.0.0.1:5299")
      expect(P.targetUrl(["http://localhost:5299/"])).toBe("http://localhost:5299")
      expect(() => P.targetUrl(["--url", "http://127.0.0.1:5099"])).toThrow(/5099/)
      expect(() => P.targetUrl(["http://127.0.0.1:5099"])).toThrow(/5099/)
      expect(() => P.targetUrl(["--url"])).toThrow(/--url/)
      process.env.WB_TEST_URL = "http://127.0.0.1:5399"
      expect(P.targetUrl([])).toBe("http://127.0.0.1:5399")
    } finally {
      if (old === undefined) delete process.env.WB_TEST_URL
      else process.env.WB_TEST_URL = old
    }
  })

  test("guardTarget:不合法目标打印原因并以退出码 2 中止(调用方在起浏览器之前就停住)", () => {
    const paths = join(ROOT, "tools", "probes", "paths.cjs")
    const r = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(paths)}).guardTarget(${JSON.stringify(["--url", "http://127.0.0.1:5099"])})`], {
      cwd: ROOT, encoding: "utf8", timeout: 20_000,
    })
    expect(r.status).toBe(2)
    expect(String(r.stderr || "")).toContain("[target-guard]")
    expect(String(r.stderr || "")).toContain("5099")
  })
})

// ---------------------------------------------------------------- K29:探针静态规则

describe("tools/probes/*.mjs:不把 5099 写死为目标,开浏览器的探针必须走 guardTarget (K29)", () => {
  const probeFiles = readdirSync(PROBE_DIR).filter((n) => n.endsWith(".mjs")).sort()
  const sources = probeFiles.map((n) => ({ name: n, src: readFileSync(join(PROBE_DIR, n), "utf8") }))
  // sandbox-shot.mjs 是守卫的样板(REAL_PORT=5099 + assertNotReal 拒绝):它自己管自己,不适用「不得出现 5099」的写法
  const guardedBySample = new Set(["sandbox-shot.mjs"])
  const targets = sources.filter((f) => !guardedBySample.has(f.name))

  test("任何探针的代码里都不再把 127.0.0.1:5099 / localhost:5099 写成目标地址", () => {
    const bad: string[] = []
    for (const { name, src } of targets) {
      src.split(/\r?\n/).forEach((line, i) => {
        if (/(?:127\.0\.0\.1|localhost|\[::1\]):5099\b/.test(line)) bad.push(`${name}:${i + 1}  ${line.trim().slice(0, 90)}`)
      })
    }
    expect(bad, "写死了真实实例端口 5099:\n  " + bad.join("\n  ")).toEqual([])
  })

  test("打开工坊页面的探针(json/new)都必须用 paths.cjs 的 guardTarget 校验目标", () => {
    const uiProbes = sources.filter((f) => f.src.includes("json/new?") && !guardedBySample.has(f.name))
    expect(uiProbes.length, "没扫到任何打开页面的探针,路径或判据写错了").toBeGreaterThanOrEqual(10)
    const bad = uiProbes.filter((f) => !/guardTarget\s*\(/.test(f.src) || !f.src.includes("paths.cjs")).map((f) => f.name)
    expect(bad, "这些探针没走 paths.cjs 的 guardTarget:" + bad.join(", ")).toEqual([])
    // 四支已知会写实例的探针里,K29 点名的四支要在头部写清「写副作用/会写(隔离)实例」
    for (const name of ["renametest.mjs", "eventprobe.mjs", "uitest-scenario.mjs", "livethink-test.mjs"]) {
      const f = sources.find((x) => x.name === name)
      expect(f, "缺探针 " + name).toBeDefined()
      expect(f!.src, name + " 头部没写清写副作用").toMatch(/写副作用[\s\S]{0,120}(隔离|任务|会话)/)
      expect(f!.src, name + " 没说明会拒绝 5099").toContain("5099")
    }
  })

  test("四支 K29 探针对着 5099 真跑时,在起浏览器之前就以退出码 2 拒绝", () => {
    const cases: [string, string[]][] = [
      ["tools/probes/renametest.mjs", ["--url", "http://127.0.0.1:5099"]],
      ["tools/probes/eventprobe.mjs", ["http://127.0.0.1:5099"]],
      ["tools/probes/uitest-scenario.mjs", ["--url", "http://localhost:5099"]],
      ["tools/probes/livethink-test.mjs", ["http://127.0.0.1:5099"]],
    ]
    for (const [script, args] of cases) {
      const r = runScript(script, args)
      expect(r.status, script + " 没以退出码 2 拒绝 5099").toBe(2)
      expect(r.stderr, script + " 没说明拒绝原因").toContain("[target-guard]")
      expect(r.stderr, script + " 的拒绝信息里没提 5099").toContain("5099")
    }
  })
})

// ---------------------------------------------------------------- K10:check-page.mjs

describe("tools/check-page.mjs:拒绝 5099 + 写实例用例收进 --mutate (K10)", () => {
  test("头部用法不再给出 5099 示例,并写明目标保护与写副作用(含 --mutate 语义)", () => {
    const header = checkPageSrc.slice(0, checkPageSrc.indexOf("import {"))
    expect(header, "头部还留着 --url http://127.0.0.1:5099 这种用法示例").not.toContain("--url http://127.0.0.1:5099")
    expect(header).toContain("默认 http://127.0.0.1:5199")
    expect(header).toContain("--mutate")
    expect(header).toContain("写副作用")
    expect(header, "头部没写清 5099 会被拒绝").toMatch(/5099[\s\S]{0,80}拒绝|拒绝[\s\S]{0,80}5099/)
  })

  test("源码里有 REAL_PORT = 5099 与目标守卫(参照 sandbox-shot 的 assertNotReal)", () => {
    expect(checkPageSrc).toMatch(/const REAL_PORT = 5099\b/)
    expect(checkPageSrc).toContain("function assertTargetIsIsolated")
    expect(checkPageSrc).toMatch(/assertTargetIsIsolated\(rawTarget\)/)
    expect(checkPageSrc).toMatch(/const MUTATE = argv\.includes\("--mutate"\)/)
  })

  test("页面侧会写实例的用例统一由 --mutate 控制(ALLOW_WRITE),默认跳过并标记 skip", () => {
    expect(checkPageSrc).toContain("const ALLOW_WRITE = ${MUTATE};")
    expect(checkPageSrc).toContain("const skipWrite = (name) => R.push({ name, ok: true, skip: true, detail: '未加 --mutate(会写实例),跳过' });")
    const skips = checkPageSrc.match(/skipWrite\('/g) || []
    expect(skips.length, "挂到 --mutate 下的写实例用例太少(至少 10 段)").toBeGreaterThanOrEqual(10)
    // 已知会写实例的每一段都要有对应的 skipWrite 标注
    for (const what of [
      "长期记忆 页签/添加/删除(写实例)",
      "底座切换/切回/竞态回归(写实例)",
      "重试页签 保存/恢复默认 + 手动压缩(写实例)",
      "专家会诊开关/调用来源/成员开关(写实例)",
      "字体与字号 切换/缩放/还原(写实例)",
      "新对话按钮 → 新建会话(写实例)",
      "上下文快捷/API 增删改(写实例)",
      "侧边栏 归档/取消归档/重命名/删除(写实例)",
      "侧边栏会话搜索框(写实例)",
      "思考强度滑杆/档位/落库(写实例)",
    ]) {
      expect(checkPageSrc, "写实例用例没挂到 --mutate:" + what).toContain(`skipWrite('${what}')`)
    }
    // 5b 服务端段也归同一个开关
    expect(checkPageSrc).toContain("if (MUTATE) {")
  })

  test("专家会诊页签探针:取真实专家的 .chip.memb/.memapi 并断言主理人无控件、统称专家会诊", () => {
    expect(checkPageSrc).toContain("$$('#expertList .chip.memb')")
    expect(checkPageSrc).toContain("$$('#expertList .memapi')")
    expect(checkPageSrc).toContain('[data-mem="neko-plugin-ops-team-lead"]')
    expect(checkPageSrc).toContain("意见由主 Agent 汇总")
    expect(checkPageSrc).toContain('POST /api/experts 主理人成员拦截')
    expect(checkPageSrc).not.toContain("专家团")
  })

  test("对 5099 真跑(带/不带 --mutate、--url 或位置参数)都直接退出 2,连不上都不试", () => {
    for (const args of [
      ["--url", "http://127.0.0.1:5099"],
      ["--url", "http://127.0.0.1:5099", "--mutate"],
      ["--url", "http://localhost:5099/", "--mutate"],
      ["--url", "http://[::1]:5099"],
      ["http://127.0.0.1:5099"],
    ]) {
      const r = runScript("tools/check-page.mjs", args)
      expect(r.status, JSON.stringify(args) + " 应以 2 退出").toBe(2)
      expect(r.stderr, JSON.stringify(args) + " 应说明拒绝 5099").toContain("5099")
      expect(r.stderr).toContain("拒绝执行")
    }
  })

  test("非隔离目标与坏参数同样拒绝:非回环地址 2、--url 缺值 2", () => {
    for (const args of [["--url", "http://203.0.113.9:5199"], ["--url"]]) {
      const r = runScript("tools/check-page.mjs", args)
      expect(r.status, JSON.stringify(args)).toBe(2)
      expect(r.stderr).toContain("✗")
    }
  })
})

// ---------------------------------------------------------------- K47:ctxchip 检查必须有 fail 分支

describe("tools/check-page.mjs:「API 行显示上下文 chip」缺 chip 必须 fail (K47)", () => {
  /** 从 check-page.mjs 的页面模板里抠出 19) 的 ctxchip 判定块(只含 $$ / pass / fail,不碰 DOM 之外的任何东西)。 */
  function ctxChipBlock(): string {
    const anchor = checkPageSrc.indexOf("const rows = $$('.apirow');")
    expect(anchor, "找不到 19) ctxchip 判定块(结构变了?)").toBeGreaterThanOrEqual(0)
    const start = checkPageSrc.lastIndexOf("{", anchor)
    let depth = 0
    let end = -1
    for (let i = start; i < checkPageSrc.length; i++) {
      const c = checkPageSrc[i]
      if (c === "{") depth++
      else if (c === "}") { depth--; if (depth === 0) { end = i + 1; break } }
    }
    expect(end, "ctxchip 判定块花括号不配对").toBeGreaterThan(start)
    const block = checkPageSrc.slice(start, end)
    expect(block, "判定块里混进了模板插值,不能直接执行").not.toContain("${")
    return block
  }

  type Row = { an: boolean; chip: string | null; text?: string }
  const fakeRow = (r: Row) => ({
    textContent: r.text || "",
    querySelector(sel: string) {
      if (sel === ".an") return r.an ? {} : null
      if (sel === ".ctxchip") return r.chip === null ? null : { textContent: r.chip }
      return null
    },
  })
  function judge(rows: Row[]) {
    const out: { ok: boolean; name: string; detail: string }[] = []
    const pass = (name: string, detail = "") => out.push({ ok: true, name, detail })
    const fail = (name: string, detail = "") => out.push({ ok: false, name, detail })
    const $$ = (sel: string) => (sel === ".apirow" ? rows.map(fakeRow) : [])
    new Function("$$", "pass", "fail", ctxChipBlock())($$, pass, fail)
    expect(out.length, "判定块应恰好产出一条结论").toBe(1)
    expect(out[0].name).toBe("API 行显示上下文 chip")
    return out[0]
  }

  test("源码里不再出现「缺 chip 也 pass」的双 pass 写法", () => {
    expect(checkPageSrc).not.toMatch(/ctxChip\s*\?\s*pass\('API 行显示上下文 chip'[^;]*:\s*pass\('API 行显示上下文 chip'[^;]*\)/)
  })

  test("只有占位行(没有配置 API)→ pass + 跳过", () => {
    const r = judge([{ an: false, chip: null, text: "还没有配置,在下方添加第一套 API" }])
    expect(r.ok).toBe(true)
    expect(r.detail).toContain("跳过")
  })

  test("真实 API 行带 .ctxchip → pass,detail 是 chip 文本", () => {
    const r = judge([{ an: true, chip: "🧠 跟随全局 128K", text: "x · http://127.0.0.1:9/v1 · mock" }])
    expect(r.ok).toBe(true)
    expect(r.detail).toContain("🧠 跟随全局 128K")
  })

  test("有真实 API 行却缺 .ctxchip(功能回归)→ 必须 fail", () => {
    const r = judge([{ an: true, chip: null, text: "x · http://127.0.0.1:9/v1 · mock" }])
    expect(r.ok).toBe(false)
    expect(r.detail).toContain(".ctxchip")
  })

  test("多条 API 行里有一条缺 chip / chip 文本为空 → fail;列表一行都没有 → fail;无 .an 也无占位文案 → fail", () => {
    const oneMissing = judge([
      { an: true, chip: "🧠 64K", text: "a" },
      { an: true, chip: null, text: "b" },
    ])
    expect(oneMissing.ok).toBe(false)
    expect(oneMissing.detail).toContain("1 条")
    const emptyChip = judge([{ an: true, chip: "   ", text: "a" }])
    expect(emptyChip.ok).toBe(false)
    const none = judge([])
    expect(none.ok).toBe(false)
    const broken = judge([{ an: false, chip: null, text: "完全看不懂的行" }])
    expect(broken.ok).toBe(false)
  })
})

// ---------------------------------------------------------------- K46:package.json 门禁脚本

describe("package.json 门禁脚本与文档/CI 对齐 (K46)", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
  test("check:plugin 带上检查目录(合规夹具,与 README 一致),不再空参", () => {
    const cmd = String(pkg.scripts["check:plugin"] || "")
    expect(cmd).toMatch(/^python3?\s+tools\/plugin_conformance\.py\s+/)
    expect(cmd).toContain("test/fixtures/conformance_plugin")
  })
  test("check:page 与 README 的页面体检命令一致:带 --mutate(--mutate 语义见 check-page 头部:只对隔离实例)", () => {
    const cmd = String(pkg.scripts["check:page"] || "")
    expect(cmd).toBe("node tools/check-page.mjs --mutate")
  })
})
