import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { walkMarkdown, THIRD_PARTY_DIRS } from "./refs"

// 对应 GitHub issue #8:语料数量在多处各写一套,互相打脸。
// 规则编号的一致性在 test/rules-numbering.test.ts;本文件只管「数量口径」:
// 一切以 market-corpus/ 的真实目录与索引表为准;数量由 corpus_stats.cjs 运行时统计,
// 文档不写死,避免语料增减后过时。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SKILL_DIR = join(ROOT, "packs", "neko-plugin", "skill", "neko-plugin-dev")
const read = (p: string) => readFileSync(p, "utf8")
const requireCjs = createRequire(import.meta.url)
const { computeStats } = requireCjs(join(ROOT, "workbench", "corpus_stats.cjs"))
const rules = JSON.parse(read(join(ROOT, "packs", "neko-plugin", "rules.json")))
const skill = read(join(SKILL_DIR, "SKILL.md"))
const agents = read(join(SKILL_DIR, "AGENTS.md"))
const readme = read(join(ROOT, "README.md"))
const catalog = read(join(SKILL_DIR, "references", "market-catalog.md"))
const patterns = read(join(SKILL_DIR, "references", "market-patterns.md"))

const corpusDir = join(ROOT, "market-corpus")
const allDirs = readdirSync(corpusDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
// plugin-forge(工具仓)与 neko-plugin-skill(按需文档)都借 corpus.lock 上锁,但不是市场插件:
// 它们没有 plugin.toml、也不在市场索引里,不该把「市场插件语料数」抬高一。
const lockFile = join(corpusDir, "corpus.lock.json")
const lockKinds = (() => {
  try {
    const parsed = JSON.parse(readFileSync(lockFile, "utf8"))
    return Object.fromEntries(Object.entries(parsed.entries ?? {}).map(([k, v]) => [k, (v as { kind?: string }).kind ?? "plugin"]))
  } catch { return {} as Record<string, string> }
})()
// 按需条目(vendored:false)的正文不进仓库;开发者按需拉到 market-corpus/ 后目录会出现,
// 但那时它仍是「可重拉的缓存」,不能把市场插件计数抬高一位。
const onDemand = (() => {
  try {
    const parsed = JSON.parse(readFileSync(lockFile, "utf8"))
    return new Set(Object.entries(parsed.entries ?? {})
      .filter(([, v]) => (v as { vendored?: boolean }).vendored === false)
      .map(([k]) => k))
  } catch { return new Set<string>() }
})()
// 非市场插件按锁里的 kind 判断,不写死名单:forge(工具仓)、skill(按需拉取的文档包)
// 都没有 plugin.toml、也不在市场索引里,不该把「市场插件语料数」抬高一。
// 以后再加别的工具仓/文档仓,只要 kind 不是 plugin 就自动排除。
const nonMarket = (slug: string) => {
  const kind = lockKinds[slug]
  return onDemand.has(slug) || (kind !== undefined && kind !== "plugin")
}
const corpus = allDirs.filter((s) => !nonMarket(s))
const hasToml = (slug: string) =>
  existsSync(join(corpusDir, slug, "plugin.toml")) ||
  existsSync(join(corpusDir, slug, "src", "plugin.toml")) ||
  existsSync(join(corpusDir, slug, "plugin", "plugin.toml"))
const withToml = corpus.filter(hasToml)
// 第 6 章在架索引表里的 slug(`xxx` | ...),不含文末「本机补采」那张表
const indexed = (md: string) => {
  const sec = md.split("## 6. 全量插件索引")[1] || ""
  const upto = sec.split("### 本机补采")[0]
  return [...new Set([...upto.matchAll(/^\|\s*`([a-z0-9_.-]+)`\s*\|/gmi)].map((m) => m[1]))]
}
const supplemented = [...catalog.split("### 本机补采")[1]?.split("### 附")[0]?.matchAll(/^\|\s*`([a-z0-9_.-]+)`\s*\|/gmi) || []].map((m) => m[1])

describe("打包口径:.gitattributes 的 export-ignore", () => {
  const attrs = (() => {
    try { return read(join(ROOT, ".gitattributes")) } catch { return "" }
  })()
  test("每个排除目录都同时写了「目录本身」与「目录内容」两行", () => {
    // 只写 `dir/**` 时 git archive 依旧会导出该目录下的文件(实测栽过一次)
    for (const dir of ["market-corpus", "tools/probes"]) {
      expect(attrs.includes(dir + " export-ignore"), dir + " 缺「目录本身」那一行").toBe(true)
      expect(attrs.includes(dir + "/** export-ignore"), dir + " 缺「目录内容」那一行").toBe(true)
    }
  })
  test("语料与探针明确不进安装包", () => {
    expect(attrs).toMatch(/market-corpus/)
    expect(attrs).toMatch(/tools\/probes/)
  })
  test("本机配置不进包,三处口径必须一致", () => {
    // v1.2.65 实测踩到:wb-studio.config.json 被仓库跟踪并随包覆盖,
    // 安装/升级把用户的端口、引擎口、模型、是否开浏览器全冲回开发机默认值(隔离实例当场变成 5099/4096)。
    expect(attrs.match(/^wb-studio\.config\.json\s+export-ignore\s*$/m), ".gitattributes 缺这一行").toBeTruthy()
    const bp = read(join(ROOT, "workbench", "build_payload.py"))
    expect(bp, "build_payload 没把它列入 NOT_PACKAGED,出包不会拦").toMatch(/NOT_PACKAGED\s*=\s*\[[\s\S]{0,120}"wb-studio\.config\.json"/)
    const cp = read(join(ROOT, "workbench", "check_package.ps1"))
    expect(cp, "包级复核没查这项,装完也发现不了").toMatch(/\$forbidden\s*=\s*@\([^\)]*wb-studio\.config\.json/)
  })
  test("前提核对:工作室缺配置时有默认值兜底(不然就不该 export-ignore)", () => {
    // 第 2 块拆分后,默认值与合并逻辑搬到了 src/studio/config.mjs:两处合起来看
    const sources = [
      read(join(ROOT, "wb-studio.mjs")),
      read(join(ROOT, "src", "studio", "config.mjs")),
    ].join("\n")
    expect(sources).toMatch(/defaultConfig\s*=\s*\{/)
    expect(sources, "配置合并方式变了,缺文件时可能起不来——先确认再打包").toMatch(/\{\s*\.\.\.defaultConfig,\s*\.\.\.JSON\.parse/)
  })
})

describe("语料数量:以 market-corpus 真实目录为准", () => {
  test("事实核对:目录数 = 在架索引 + 补采,且补采项不混进索引表", () => {
    const idx = indexed(catalog)
    expect(corpus.length).toBe(idx.length + supplemented.length)
    expect(idx.filter((s) => supplemented.includes(s))).toEqual([])
    for (const slug of idx) expect(corpus.includes(slug), "索引里有目录不存在:" + slug).toBe(true)
    for (const slug of supplemented) expect(corpus.includes(slug), "补采项不存在:" + slug).toBe(true)
  })
  test("文档不写死语料数量,指向运行时统计", () => {
    expect(catalog).toContain("corpus_stats.cjs")
    expect(read(join(ROOT, "README.md"))).toContain("corpus_stats.cjs")
    const s = computeStats(corpusDir)
    expect(s.dirs, "统计脚本的目录数与真实语料不一致").toBe(corpus.length)
    expect(s.withPluginToml, "统计脚本的带清单份数与真实语料不一致").toBe(withToml.length)
  })
  test("本机没有语料时统计器给出提示而不是抛 ENOENT", () => {
    const s = computeStats(join(ROOT, "__no_such_corpus__"))
    expect(s.missing).toBe(true)
    expect(s.dirs).toBe(0)
    expect(s.note).toContain("fetch_corpus.cjs")
  })

  test("语料路径是普通文件时统计器要报错,不能当成未拉取", () => {
    expect(() => computeStats(join(ROOT, "README.md"))).toThrow("不是目录")
  })

  test("README 与 SKILL 不再写历史 46 个的口径", () => {
    for (const [name, text] of [["README.md", readme], ["SKILL.md", skill], ["AGENTS.md", agents]] as const) {
      expect(text, name + " 里还留着「46 个」旧数量").not.toMatch(/46 个(官方|真实|在架|插件|市场)/)
    }
  })
  test("文档里的在架数量必须等于索引条数(references/ 递归,不只那四个文件)", () => {
    const n = indexed(catalog).length
    // references/ 下的文档同样会被模型整篇读进去,数量写错一样误导——不能只管那四个文件。
    // 递归(公共实现在 test/refs.ts)而不是点名目录:issue #19 的遗留待办就是
    // 「等 forge/、deep-dive/ 进仓再把扫描加进去」,那种写法每加一个子目录都要改一次测试。
    // 排除两类:① 第三方逐字节副本(改不了,也不该要求它符合本仓库口径);
    // ② 根目录的 catalog 与 patterns——它们各有独立断言,catalog 里的分组统计
    // 和在架插件数不是同一个量,混进来会误报。
    // 排除用完整路径比较,不用 endsWith:references/xxx/market-patterns.md 是另一个文件。
    const refDir = join(SKILL_DIR, "references")
    const skip = new Set([join(refDir, "market-catalog.md"), join(refDir, "market-patterns.md")])
    const refDocs: [string, string][] = walkMarkdown(refDir, THIRD_PARTY_DIRS)
      .filter((f) => !skip.has(f))
      .map((f) => [f.slice(ROOT.length + 1).replace(/\\/g, "/"), read(f)])
    const claims: [string, string][] = [["README.md", readme], ["SKILL.md", skill], ["AGENTS.md", agents], ["market-patterns.md", patterns], ...refDocs]
    for (const [name, text] of claims) {
      for (const m of text.matchAll(/(\d{2,3})\s*(?:个|份)\s*(?:官方|在架|真实上架|社区)?\s*插件/g)) {
        const val = Number(m[1])
        // 允许:等于索引数、等于带清单份数、或明显是别的东西(条目数/规则数等小数字)
        const ok = val === n || val === withToml.length || val < 40
        expect(ok, `${name} 写「${m[0].trim()}」,与事实(索引 ${n} / 有清单 ${withToml.length})不符`).toBe(true)
      }
    }
  })
})

// docs 修复(K31/K39)与一键安装部署:文档是手工折行的,比较时两边空白都去掉;只钉要点,不钉整段原文
describe("试运行沙箱一键安装部署与已有插件文档口径", () => {
  const manual = read(join(ROOT, "使用说明.txt"))
  const studioReadme = read(join(ROOT, "src", "studio", "README.md"))
  const squash = (s: string) => s.replace(/\s+/g, "")
  const hasAll = (text: string, parts: string[], where: string) => {
    const s = squash(text)
    for (const p of parts) expect(s, `${where} 缺:${p}`).toContain(squash(p))
  }
  test("使用说明:一键安装部署的出现条件、五步、取消/重试、与手动命令的关系和限制", () => {
    hasAll(manual, [
      "🚀 一键安装部署",
      "🧩 一键补齐环境",
      "取 forge、环境检查、取源码、同步源码、装依赖(已经就位的步骤自动跳过)",
      "它做的事和下面的手动命令是同一批脚本",
      "可以随时点「⏹ 按 PID 停止」",
      "可以点「重试」接着来(已经就位的步骤会自动跳过,环境检查和装依赖会再跑一遍)",
      "重试或者停止都不会自动删掉沙箱文件夹",
      "每一步有最长等待时间(取 forge 15 分钟、环境检查 2 分钟、取源码 30 分钟、同步源码 15 分钟、装依赖 45 分钟)",
      "只由你点按钮并在确认框里点确定才触发",
      "试运行、启停沙箱服务或更新工坊进行中时不能开始一键部署,一键部署进行中也不能试运行、启停沙箱服务或更新工坊",
      "下面的手动步骤照旧可用",
    ], "使用说明.txt")
  })
  test("K31:使用说明的 runtime 表与隐私一节覆盖已关联外部插件目录与 runtime/projects.json", () => {
    hasAll(manual, [
      "runtime\\projects.json 是「📂 已有插件」里关联的外部插件目录清单(只记 slug、linkId、目录路径和关联时间,最多 100 条、文件上限 64 KB)",
      "你在「📂 已有插件」里关联的外部插件目录:工坊会读里面的 plugin.toml、扫描 .py 里的入口,体检时只读运行 neko_plugin_cli check",
      "关联清单只记在本文件夹的 runtime\\projects.json 里,取消关联只改这份清单、不删磁盘上的文件",
    ], "使用说明.txt")
  })
  test("K39:体检摘要只在当前页面有效,结果卡前 12 条、带入对话前 8 条", () => {
    hasAll(manual, [
      "体检摘要只在当前页面里留着(工坊不保存):刷新页面或重新打开工坊页面后就没有了",
      "带入对话时问题最多带前 8 条",
      "下面最多列出前 12 条问题",
    ], "使用说明.txt")
    hasAll(readme, [
      "结果只在当前页面内存里,刷新页面后要重新体检,结果卡最多列前 12 条、带入对话带前 8 条",
      "结果卡最多显示前 12 条、带入对话只带前 8 条且目前没有截断提示",
      "关联清单存 `runtime/projects.json`",
      "一键安装部署",
      "sandbox-setup.mjs",
      "state.setup",
    ], "README.md")
  })
  test("src/studio/README 登记一键安装部署模块与打包白名单", () => {
    hasAll(studioReadme, [
      "sandbox-setup.mjs",
      "startSandboxSetup",
      "sandboxSetupStatus",
      "judgeSandboxSetup",
      "试运行沙箱的五个模块",
      "一键安装部署",
    ], "src/studio/README.md")
  })
  test("Linux 版暂停更新的文档口径:README 与使用说明的 Linux 更新段只告知暂停更新,不引导下载", () => {
    const r = readme.slice(readme.indexOf("### Linux 第一版的限制"), readme.indexOf("- **怎么退出工坊**"))
    expect(r, "README 找不到 Linux 第一版的限制一节").toContain("**已暂停更新**")
    expect(r).toContain("Linux 版已暂停更新,不再随版本发布新的 Linux 安装包,也不再自动安装;当前版本可以照常使用,无需下载或安装更新。")
    expect(r).toContain("「检查更新」照常能提示有新版本")
    expect(r).toContain("`runtime/`、`workspace/` 和 `wb-studio.config.json` 不要删")
    for (const bad of ["请到发布页下载新的压缩包", "解压覆盖", "上一级目录", ".tar.gz", "Setup.exe"]) {
      expect(r, "README 的 Linux 暂停更新段不该引导下载:" + bad).not.toContain(bad)
    }
    const sec = manual.slice(manual.indexOf("Linux 版不一样的地方:"))
    const m = sec.slice(sec.indexOf("- 更新:"), sec.indexOf("- 试运行沙箱:"))
    expect(m, "使用说明找不到 Linux 的更新一条").toContain("- 更新:Linux 版已暂停更新,不再随版本发布新的 Linux 安装包,也不再自动安装更新;当前版本可以照常使用,无需下载或安装更新。")
    expect(m).toContain("「检查更新」照常能提示有新版本")
    expect(m).toContain("runtime 和 workspace 两个文件夹不要删")
    for (const bad of ["到发布页下载新的压缩包", "解压", "上一级目录", ".tar.gz", "Setup.exe"]) {
      expect(m, "使用说明的 Linux 更新一条不该引导下载:" + bad).not.toContain(bad)
    }
    // 已有的「暂停更新」表述保留(README 的 Linux 版一开头、使用说明的 Linux 版一节开头);历史 notes 不在本测试范围
    expect(readme).toContain("**Linux 版暂停更新**:从 v1.2.91 起不再随版本发布新的 Linux 首装包")
    expect(manual).toContain("Linux 版目前暂停更新,下面这些只给已经在用 Linux 版的用户参考。")
  })
  test("部署失败后的「让 AI 帮我修（部署）」与部署诊断:三份文档都写了失败后可修、先预览(写明会发给模型服务商、不会自动发送)、放进输入框不自动发送、诊断只留内存、脱敏口径(含环境预检解释器那一行)与两行真实路径、没附上什么", () => {
    hasAll(manual, [
      "🛠 让 AI 帮我修（部署）",
      "点了先出预览(预览里写明这段话会进入对话记录、发给模型服务商,不会自动发送),再点「放进输入框(不发送)」才进输入框,不自动发送",
      "点了先出预览(预览里写明这段话会进入对话记录、发给模型服务商,不会自动发送),点「放进输入框(不发送)」才进输入框,不自动发送(输入框里按回车就会发送),发不发由你定",
      "沙箱文件夹和源码目录这两行的真实路径",
      "每一步的说明(每步最多 500 字,超过的只带前 500 字并注明)",
      "stderr 末尾(最多 8192 字)和部署开始时预检的环境事实",
      "说明、stderr 和环境预检里能认出来的密钥类内容已经换成 <已隐去>,用户文件夹下的用户名已经换成 <用户>(环境预检里解释器那一行也换)",
      "工坊没有附上入口参数值(部署没有)、原始事件行和插件返回的数据",
      "沙箱文件夹和源码目录这两行写的是真实路径(没有替换),所以这段话不能往公开的地方贴",
      "诊断只在内存里留着最近一次已结束的部署,下一次部署一开始就清掉,工坊重启就没有了",
      "刷新页面后只要工坊还留着这次诊断,结果卡和按钮照常恢复",
      "部署进行中、已经完成或者你自己点停止的卡上没有这个按钮",
      "只有你按了发送才会离开这台机器",
      "Authorization 头",
      "PRIVATE KEY----- 私钥块",
    ], "使用说明.txt")
    hasAll(readme, [
      "🛠 让 AI 帮我修（部署）",
      "GET /api/sandbox/setup/diagnostics",
      "state.setupDiag",
      "buildSandboxSetupDiagnostics",
      "buildSandboxSetupFixTask",
      "maskSandboxSecrets",
      "maskSandboxSetupText",
      "detailCut",
      "stderrTruncated",
      "沙箱文件夹和源码目录两行保留真实路径",
      "只留最近一次已结束的部署,下一次部署一开始就清掉",
      "先出预览,点「放进输入框(不发送)」才进输入框",
      "预览里写明这段话会进入对话记录、发给模型服务商,不会自动发送",
      "能认出来的密钥类内容换成 <已隐去>",
      "环境预检里解释器那一行也换",
      "环境预检里解释器路径也换",
      "工坊没有附上入口参数值(部署没有)、原始事件行和插件返回的数据",
      "Authorization 头",
      "PEM 私钥块",
      "sk-/ghp_ 等形态的密钥",
      "带 token/key/api_key/sig 等参数的网址",
    ], "README.md")
    hasAll(studioReadme, [
      "buildSandboxSetupDiagnostics",
      "buildSandboxSetupFixTask",
      "maskSandboxSecrets",
      "maskSandboxSetupText",
      "sandboxSetupDiagnostics",
      "recordSetupDiagnostics",
      "setupStepDetail",
      "clipText",
      "SANDBOX_SETUP_DIAG_STDERR_CHARS",
      "SANDBOX_SETUP_DIAG_DETAIL_CHARS",
      "SANDBOX_SETUP_FIX_TITLE",
      "GET /api/sandbox/setup/diagnostics",
      "state.setupDiag",
      "detailCut",
      "stderrTruncated",
      "沙箱文件夹和源码目录两行保留真实路径",
      "先出预览，点「放进输入框(不发送)」才进输入框",
      "环境预检里解释器路径也换",
      "能认出来的密钥类内容与网址里的「用户名:密码@」换成 <已隐去>",
    ], "src/studio/README.md")
    // 旧口径「事件行与 stderr 只经要 token 的 GET /api/sandbox/run 下发」不能是唯一渠道:两份 README 都要同时写上诊断路由(要 token)
    for (const [name, text] of [["README.md", readme], ["src/studio/README.md", studioReadme]] as const) {
      expect(squash(text), `${name} 缺 GET /api/sandbox/run`).toContain(squash("GET /api/sandbox/run"))
      expect(squash(text), `${name} 缺诊断路由`).toContain(squash("GET /api/sandbox/setup/diagnostics"))
      expect(squash(text), `${name} 的诊断路由没写要 token`).toContain(squash("要 token 的"))
    }
  })
})

// 阶段 3:盲区文案按上游实际行为 —— 能力扫描(上游 capability_analysis)实际只列 .js/.mjs/.cjs/.jsx/.ts/.tsx/.vue
// 这类脚本文件,.pyd/.dll/.exe 不会列;文档与页面说明不再写成「非 .py 文件」。
// forge 事件里的标签(夹具里的「非 .py 文件」)是 forge 的输出,照旧保留,不在这里管。
describe("试运行沙箱盲区文案按上游实际行为", () => {
  const manual = read(join(ROOT, "使用说明.txt"))
  const readme = read(join(ROOT, "README.md"))
  const studioReadme = read(join(ROOT, "src", "studio", "README.md"))
  const pageSrc = read(join(ROOT, "src", "studio", "pages", "main-page.mjs"))
  // 说明文档是手工折行的,先把空白压掉;按句号/分号切成句,找提到「没分析到」的那几句
  const blindSentences = (text: string) => text.replace(/\s+/g, "").split(/[。；;]/).filter((s) => s.includes("没分析到"))
  const checkBlindSentence = (s: string, where: string) => {
    expect(s, `${where} 不能再写「非 .py」:${s}`).not.toMatch(/非\s*\.?\s*py/i)
    expect(s, `${where} 应写明是脚本文件:${s}`).toContain("脚本")
    expect(/(^|[^a-z])(\.?[mc]?jsx?|javascript)([^a-z]|$)/i.test(s), `${where} 应提到 js 脚本文件:${s}`).toBe(true)
    expect(/(^|[^a-z])(\.?tsx?|typescript)([^a-z]|$)/i.test(s), `${where} 应提到 ts 脚本文件:${s}`).toBe(true)
    expect(/(^|[^a-z])\.?vue([^a-z]|$)/i.test(s), `${where} 应提到 vue 脚本文件:${s}`).toBe(true)
    // 上游不会列 .pyd/.dll/.exe,不能把它们写成盲区例子
    for (const bad of [".pyd", ".dll", ".exe"]) {
      expect(s.toLowerCase(), `${where} 不该把 ${bad} 当盲区例子:${s}`).not.toContain(bad)
    }
  }
  test("使用说明.txt 两处盲区说明(试运行保护词条与退出码 20 那条)都写脚本文件,不写「非 .py 文件」", () => {
    const sentences = blindSentences(manual)
    expect(sentences.length, "使用说明应有 2 处「没分析到」的盲区说明").toBe(2)
    for (const s of sentences) checkBlindSentence(s, "使用说明.txt")
  })
  test("README.md 的盲区说明写脚本文件,不写「非 .py 文件」", () => {
    const sentences = blindSentences(readme)
    expect(sentences.length, "README 应有一处「没分析到」的盲区说明").toBeGreaterThanOrEqual(1)
    for (const s of sentences) checkBlindSentence(s, "README.md")
  })
  test("README.md、使用说明.txt、src/studio/README.md 与主页源码里都不再出现「非 .py」旧说法", () => {
    for (const [name, text] of [
      ["README.md", readme],
      ["使用说明.txt", manual],
      ["src/studio/README.md", studioReadme],
      ["src/studio/pages/main-page.mjs", pageSrc],
    ] as const) {
      expect(text, `${name} 还留着「非 .py」`).not.toMatch(/非\s*\.?\s*py/i)
    }
  })
})
