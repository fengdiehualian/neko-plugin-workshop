import { afterAll, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  CONSULT_CARD_FIELDS,
  CONSULT_CARD_MAX_CHARS,
  EXPERTS_DIR,
  loadExperts,
  parseConsultCard,
  readFrontmatterName,
  validateConsultCard,
  validateExpertManifest,
} from "../src/index"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SKILL_DIR = join(ROOT, "packs", "neko-plugin", "skill", "neko-plugin-dev")
const temps: string[] = []

/** 卡片里命中禁用语时,只有同一句前面带否定词(不/别/勿/无需…)才算「提醒不要写」,不算要求 */
function cardRequires(text: string, re: RegExp): boolean {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")
  for (const m of text.matchAll(g)) {
    const idx = m.index ?? 0
    const sentence = text.slice(Math.max(0, idx - 24), idx).split(/[\n。；;！!，,：:]/).pop() || ""
    if (!/(?:不|别|勿|无需|无须|不要|不用|不得|避免|禁止)/.test(sentence)) return true
  }
  return false
}

afterAll(async () => {
  for (const d of temps) await rm(d, { recursive: true, force: true })
})

describe("experts 目录", () => {
  test("每个专家包清单自洽(路径 / 成员 / 主理人全部对得上)", async () => {
    const packs = await loadExperts()
    expect(packs.length).toBeGreaterThan(0)
    for (const p of packs) {
      expect({ pack: p.id, problems: p.problems }).toEqual({ pack: p.id, problems: [] })
    }
  })

  test("neko-plugin-ops:10 名成员、10 份 agent 文档、11 张头像", async () => {
    const packs = await loadExperts()
    const neko = packs.find((p) => p.id === "neko-plugin-ops")
    expect(neko).toBeDefined()
    expect(neko!.manifest!.name).toBe("neko-plugin-ops")
    expect(neko!.agentIds.length).toBe(10)
    expect(neko!.manifest!.members!.length).toBe(10)
    expect(neko!.manifest!.agentName).toBe("neko-plugin-ops-team-lead")
    expect(neko!.files.filter((f) => f.startsWith("avatars/"))).toHaveLength(11)
    // 参考手册随包分发
    for (const ref of ["references/neko-sources.md", "references/plugin-system-prompt-template.md"]) {
      expect(neko!.files).toContain(ref)
    }
    // 来源与许可不明的 system.llm 手册已移除,不再随包分发
    expect(neko!.files.some((f) => f.includes("system.llm"))).toBe(false)
    // 打包脚本要求清单里没有本机绝对路径
    for (const f of ["README.md", "references/neko-sources.md"]) {
      const text = await Bun.file(join(EXPERTS_DIR, "neko-plugin-ops", f)).text()
      expect(text).not.toMatch(/C:\/Users|C:\\\\Users|E:\/Users/)
    }
  })

  test("neko-plugin-ops 文档里不再残留 system.llm 引用", async () => {
    const packs = await loadExperts()
    const neko = packs.find((p) => p.id === "neko-plugin-ops")!
    for (const f of neko.files) {
      if (!/\.(md|html|json)$/.test(f)) continue
      const text = await Bun.file(join(EXPERTS_DIR, "neko-plugin-ops", f)).text()
      expect(text.includes("system.llm"), f + " 还引用 system.llm").toBe(false)
    }
  })

  test("边界:目录里没有清单时给出问题而不是崩掉", async () => {
    const root = await mkdtemp(join(tmpdir(), "wb-experts-"))
    temps.push(root)
    await Bun.write(join(root, "empty-pack", "README.md"), "# 空包\n")
    const packs = await loadExperts(root)
    expect(packs).toHaveLength(1)
    expect(packs[0].manifest).toBeNull()
    expect(packs[0].problems).toContain("缺少 .codebuddy-plugin/plugin.json")
    expect(await loadExperts(join(root, "not-exists"))).toEqual([])
  })
})

describe("SDK 文档与模板口径(1-4)", () => {
  test("experts 不再引用不存在的 neko-plugin-sdk skill;模板改用 ctx.models.get_client()", async () => {
    const dir = join(EXPERTS_DIR, "neko-plugin-ops")
    for (const f of [
      "README.md",
      "intro.html",
      "agents/neko-plugin-dev.md",
      "agents/neko-plugin-ops-team-lead.md",
      "references/neko-sources.md",
      "references/plugin-system-prompt-template.md",
    ]) {
      const text = await Bun.file(join(dir, f)).text()
      expect(text.includes("neko-plugin-sdk"), f + " 还引用不存在的 neko-plugin-sdk skill").toBe(false)
    }
    const dev = await Bun.file(join(dir, "agents/neko-plugin-dev.md")).text()
    expect(dev, "neko-plugin-dev.md 缺 plugin.toml 四必填字段 id/name/version/entry").toContain(
      "`id` / `name` / `version` / `entry`",
    )
    const tpl = await Bun.file(join(dir, "references/plugin-system-prompt-template.md")).text()
    expect(tpl, "模板还有 ctx.models.<model>() 旧写法").not.toContain("ctx.models.<model>()")
    expect(tpl, "模板 entry-404 一行还留着 @message").not.toContain("@message")
    expect(tpl).toContain("ctx.models.get_client()")
    expect(tpl).toContain("model_usage_not_declared")
    expect(tpl).toContain("model_usage_not_bound")
  })

  test("packs 的 SDK 参考收录 ctx.models 用法与出处", () => {
    for (const ref of ["sdk-reference.md", "plugin-toml.md"]) {
      const text = readFileSync(join(SKILL_DIR, "references", ref), "utf8")
      for (const [what, needle] of [
        ["ctx.models.get_client()", "ctx.models.get_client()"],
        ["[plugin.models.summary]", "[plugin.models.summary]"],
        ["[permissions.require]", "[permissions.require]"],
        ["plugin_sdk.models:invoke", "plugin_sdk.models:invoke"],
        ["model_usage_not_declared", "model_usage_not_declared"],
        ["model_usage_not_bound", "model_usage_not_bound"],
        ["出处 docs/zh-CN/plugins/models.md", "docs/zh-CN/plugins/models.md"],
        ["出处 plugin/sdk/shared/core/models.py", "plugin/sdk/shared/core/models.py"],
      ] as const) {
        expect(text, ref + " 缺 " + what).toContain(needle)
      }
    }
  })
})

describe("validateExpertManifest(错误输入)", () => {
  const ok = {
    name: "demo",
    agents: ["./agents/lead.md"],
    agentName: "lead",
    members: [{ id: "lead", avatar: "avatars/a.jpg" }],
    teamInfo: { leadAgent: "lead", memberAgents: ["lead"] },
  }
  const files = ["agents/lead.md", "avatars/a.jpg"]
  const agentIds = ["lead"]

  test("正常清单无问题", () => {
    expect(validateExpertManifest(ok, { files, agentIds })).toEqual([])
  })

  test("引用了不存在的文档与头像", () => {
    const problems = validateExpertManifest(
      { ...ok, agents: ["./agents/ghost.md"], members: [{ id: "lead", avatar: "avatars/x.jpg" }] },
      { files, agentIds },
    )
    expect(problems.join("\n")).toContain("agents 指向的文件不存在")
    expect(problems.join("\n")).toContain("成员头像不存在")
  })

  test("未登记文档 / 成员 id 对不上 / 非对象输入", () => {
    expect(
      validateExpertManifest(ok, { files: [...files, "agents/extra.md"], agentIds }).join("\n"),
    ).toContain("未登记的文档")
    expect(
      validateExpertManifest({ ...ok, members: [{ id: "ghost" }] }, { files, agentIds }).join("\n"),
    ).toContain("members.id 找不到对应 agent 文档")
    expect(validateExpertManifest(null, { files, agentIds })).toEqual(["plugin.json 不是合法对象"])
  })
})

describe("会诊卡(3-1)", () => {
  test("neko-plugin-ops:9 位参与会诊的专家都有会诊卡,四字段齐全且不超过 400 字", async () => {
    const packs = await loadExperts()
    const neko = packs.find((p) => p.id === "neko-plugin-ops")!
    expect(neko.problems).toEqual([])
    const lead = neko.manifest!.teamInfo?.leadAgent ?? neko.manifest!.agentName
    const memberIds = neko.manifest!.members!.map((m) => m.id).filter((id) => id !== lead)
    expect(memberIds).toHaveLength(9)
    expect([...memberIds].sort()).toEqual([...(neko.manifest!.teamInfo?.memberAgents || [])].sort())
    for (const id of memberIds) {
      const text = await Bun.file(join(EXPERTS_DIR, "neko-plugin-ops", "agents", id + ".md")).text()
      const card = parseConsultCard(text)
      expect(card, id + " 缺「## 会诊卡」段").not.toBeNull()
      for (const [key, label] of CONSULT_CARD_FIELDS) {
        expect(String((card as any)[key]).trim(), id + " 会诊卡缺「" + label + "」").not.toBe("")
      }
      expect(card!.chars, id + " 会诊卡超过 " + CONSULT_CARD_MAX_CHARS + " 字").toBeLessThanOrEqual(
        CONSULT_CARD_MAX_CHARS,
      )
      expect(neko.cards?.[id], id + " 的会诊卡应随 loadExperts 解析").toEqual(card)
    }
  })

  test("会诊卡「输出格式」与四段模板兼容:逐段对应结论/依据/风险/建议,不再要求 3-5 条或复制命令", async () => {
    const packs = await loadExperts()
    const neko = packs.find((p) => p.id === "neko-plugin-ops")!
    const lead = neko.manifest!.teamInfo?.leadAgent ?? neko.manifest!.agentName
    const memberIds = neko.manifest!.members!.map((m) => m.id).filter((id) => id !== lead)
    for (const id of memberIds) {
      const fmt = String(neko.cards?.[id]?.outputFormat || "")
      expect(fmt, id + " 缺输出格式").not.toBe("")
      expect(fmt, id + " 输出格式不应再要求 3-5 条(与四段模板冲突)").not.toMatch(/3-5\s*条/)
      expect(fmt, id + " 输出格式不应要求复制代码/命令(与不写代码冲突)").not.toMatch(/复制即可用|命令/)
      for (const sec of ["结论", "依据", "风险", "建议"]) {
        expect(fmt, id + " 输出格式应对齐四段模板的「" + sec + "」").toContain(sec)
      }
    }
  })

  test("9 张会诊卡不含审查报告式要求:不写「通过 / N 严重」「红 / 绿」「文件:行」、行号、测试结果与审查结论", async () => {
    const packs = await loadExperts()
    const neko = packs.find((p) => p.id === "neko-plugin-ops")!
    const lead = neko.manifest!.teamInfo?.leadAgent ?? neko.manifest!.agentName
    const memberIds = neko.manifest!.members!.map((m) => m.id).filter((id) => id !== lead)
    expect(memberIds).toHaveLength(9)
    const forbidden: Array<[string, RegExp]> = [
      ["通过 / N 严重", /通过\s*[/／]\s*N\s*严重|N\s*严重/],
      ["红 / 绿", /红\s*[-–—/／]\s*绿/],
      ["文件:行", /文件\s*[:：]\s*行/],
      ["行号", /行号/],
      ["测试结果", /测试[^\n]{0,6}结果/],
      ["审查结论", /审查结论/],
      ["严重级/严重度/发现数", /严重级|严重度|发现数/],
      ["通过/失败数", /通过\s*[/／]\s*失败/],
      ["代码证据", /代码证据/],
      ["位置(文件:行) / 位置 + 理由", /位置\s*[+＋（(]/],
    ]
    for (const id of memberIds) {
      const text = await Bun.file(join(EXPERTS_DIR, "neko-plugin-ops", "agents", id + ".md")).text()
      const card = parseConsultCard(text)
      expect(card, id + " 缺「## 会诊卡」段").not.toBeNull()
      // 只看「## 会诊卡」段(card.raw):正文里正常审查用的格式不受此限
      for (const [label, re] of forbidden) {
        expect(cardRequires(card!.raw, re), id + " 的会诊卡不应要求「" + label + "」(只检查卡片段,不误伤正文)").toBe(false)
      }
    }
  })

  test("neko-plugin-dev 会诊卡写全 plugin.toml 四必填字段 id / name / version / entry", async () => {
    const text = await Bun.file(join(EXPERTS_DIR, "neko-plugin-ops", "agents", "neko-plugin-dev.md")).text()
    const card = parseConsultCard(text)
    expect(card, "neko-plugin-dev 缺「## 会诊卡」段").not.toBeNull()
    for (const field of ["id", "name", "version", "entry"]) {
      const re = new RegExp("(^|[^A-Za-z0-9_])" + field + "([^A-Za-z0-9_]|$)")
      expect(card!.raw, "neko-plugin-dev 会诊卡缺 plugin.toml 必填字段「" + field + "」").toMatch(re)
    }
  })

  test("阶段4:neko-security 会诊卡不再要求 CWE / OWASP 编号,改成零基础用户看得懂的提醒", async () => {
    const text = await Bun.file(join(EXPERTS_DIR, "neko-plugin-ops", "agents", "neko-security.md")).text()
    const card = parseConsultCard(text)
    expect(card, "neko-security 缺「## 会诊卡」段").not.toBeNull()
    const fmt = String(card!.outputFormat || "")
    expect(fmt, "会诊卡输出格式不应再要求 CWE / OWASP 编号").not.toMatch(/CWE|OWASP/i)
    expect(card!.raw, "整张会诊卡(不只输出格式)不应再要求 CWE / OWASP 编号").not.toMatch(/CWE|OWASP/i)
    for (const sec of ["结论", "依据", "风险", "建议"]) {
      expect(fmt, "输出格式仍应对齐四段模板的「" + sec + "」").toContain(sec)
    }
    expect(fmt, "风险提醒要写成零基础用户看得懂的大白话/通俗说明").toMatch(/大白话|通俗|看得懂|听得懂|零基础/)
    expect(card!.chars, "改写后整张会诊卡仍不超过 400 字").toBeLessThanOrEqual(CONSULT_CARD_MAX_CHARS)
    // 正文(会诊卡之外)仍保留 CWE / OWASP(不误伤正文,与「只检查会诊卡段」用例同口径)
    expect(text.replace(card!.raw, ""), "正文应保留 CWE / OWASP 审查要求").toContain("CWE / OWASP")
  })

  test("只检查会诊卡段:正文里正常审查用的格式保留(不误伤正文)", async () => {
    const dir = join(EXPERTS_DIR, "neko-plugin-ops", "agents")
    const bodyCases: Array<[string, string]> = [
      ["neko-reviewer.md", "通过 / 有 N 个严重 + M 个建议"],
      ["neko-reviewer.md", "位置(文件:行)"],
      ["neko-tdd.md", "红-绿-重构"],
      ["neko-security.md", "位置(文件:行)"],
      ["neko-security.md", "CWE / OWASP"],
    ]
    for (const [file, needle] of bodyCases) {
      const text = await Bun.file(join(dir, file)).text()
      const card = parseConsultCard(text)
      expect(card, file + " 缺「## 会诊卡」段").not.toBeNull()
      const body = text.replace(card!.raw, "")
      expect(body, file + " 正文(会诊卡之外)应保留:" + needle).toContain(needle)
    }
  })

  test("解析:支持 CRLF 与子标题写法;缺段返回 null;正文不吞后面的二级标题", () => {
    const card = parseConsultCard(
      "\uFEFF---\r\nname: a\r\n---\r\n\r\n# A\r\n\r\n## 会诊卡\r\n### 职责\r\n看边界\r\n### 不管什么\r\n不写实现\r\n### 检查要点\r\n- 第一点\r\n### 输出格式\r\n结论先行\r\n\r\n## 核心能力\r\n不应进卡\r\n",
    )
    expect(card).not.toBeNull()
    expect(card!.duty).toBe("看边界")
    expect(card!.excluded).toBe("不写实现")
    expect(card!.checkpoints).toBe("- 第一点")
    expect(card!.outputFormat).toBe("结论先行")
    expect(card!.raw).not.toContain("核心能力")
    expect(parseConsultCard("# 没有会诊卡\n正文")).toBeNull()
  })

  test("校验:缺卡 / 缺字段 / 超过 400 字都会报问题", () => {
    expect(validateConsultCard(null, "x")).toEqual(["缺会诊卡:x"])
    const okCard = parseConsultCard(
      "## 会诊卡\n- **职责**：a\n- **不管什么**：b\n- **检查要点**：c\n- **输出格式**：d\n",
    )
    expect(validateConsultCard(okCard, "x")).toEqual([])
    const partial = parseConsultCard("## 会诊卡\n- **职责**：a\n- **检查要点**：c\n")
    const problems = validateConsultCard(partial, "x").join("\n")
    expect(problems).toContain("会诊卡缺「不管什么」:x")
    expect(problems).toContain("会诊卡缺「输出格式」:x")
    const long = parseConsultCard(
      "## 会诊卡\n- **职责**：" + "字".repeat(401) + "\n- **不管什么**：b\n- **检查要点**：c\n- **输出格式**：d\n",
    )
    expect(validateConsultCard(long, "x").join("\n")).toContain("会诊卡超过 400 字")
  })

  test("清单校验:主理人不要求会诊卡;缺卡的成员文档记入 problems", async () => {
    const manifest = {
      name: "demo",
      agents: ["./agents/lead.md", "./agents/a.md"],
      agentName: "lead",
      members: [{ id: "lead" }, { id: "a" }],
      teamInfo: { leadAgent: "lead", memberAgents: ["lead", "a"] },
    }
    const files = ["agents/lead.md", "agents/a.md"]
    const agentIds = ["lead", "a"]
    expect(validateExpertManifest(manifest, { files, agentIds, cards: { lead: null, a: null } })).toEqual([
      "缺会诊卡:a",
    ])
    const okCard = parseConsultCard(
      "## 会诊卡\n- **职责**：a\n- **不管什么**：b\n- **检查要点**：c\n- **输出格式**：d\n",
    )
    expect(
      validateExpertManifest(manifest, { files, agentIds, cards: { lead: null, a: okCard } }),
    ).toEqual([])

    // 真实目录:成员文档缺「## 会诊卡」时 loadExperts 记问题(缺这一段测试会报错)
    const root = await mkdtemp(join(tmpdir(), "wb-experts-card-"))
    temps.push(root)
    const dir = join(root, "demo-pack")
    await Bun.write(join(dir, ".codebuddy-plugin", "plugin.json"), JSON.stringify(manifest))
    await Bun.write(join(dir, "agents", "lead.md"), "---\nname: lead\n---\n# lead\n")
    await Bun.write(join(dir, "agents", "a.md"), "---\nname: a\n---\n# a 没有会诊卡\n")
    const packs = await loadExperts(root)
    expect(packs).toHaveLength(1)
    expect(packs[0].problems).toContain("缺会诊卡:a")
  })
})

describe("主理人文档清理与降级流程(3-5)", () => {
  test("主理人文档不再含自动装第三方工具/关闭钩子指令,写明专家会诊与无多 Agent 时的降级流程", async () => {
    const dir = join(EXPERTS_DIR, "neko-plugin-ops")
    const lead = await Bun.file(join(dir, "agents", "neko-plugin-ops-team-lead.md")).text()
    for (const bad of ["npx skills use", "marketplace add", "关闭它", "Exa", "AnySearch", "Evomap", "mem0"]) {
      expect(lead, "主理人文档还残留:" + bad).not.toContain(bad)
    }
    expect(lead).toContain("专家会诊")
    expect(lead).toContain("专家之间不互相对话")
    expect(lead).toContain("底座不支持多 Agent 时的降级流程")
    expect(lead).toContain("不伪造多角色发言")
    expect(lead).toContain("当前底座不支持多 Agent，已降级为单 Agent 专家视角会诊")
    expect(lead).toContain("单 agent 直调路由表")
    expect(lead).toContain("## 团队总原则")
    // 9 位成员的回传要求都补了 SendMessage 不可用时的降级出口
    const neko = (await loadExperts()).find((p) => p.id === "neko-plugin-ops")!
    const leadId = neko.manifest!.teamInfo?.leadAgent ?? neko.manifest!.agentName
    for (const id of neko.manifest!.members!.map((m) => m.id).filter((x) => x !== leadId)) {
      const text = await Bun.file(join(dir, "agents", id + ".md")).text()
      expect(text, id + " 的回传要求缺降级说明").toContain("SendMessage 不可用")
      expect(text, id + " 的回传要求缺降级说明").toContain("不伪造其他角色发言")
    }
  })
})

describe("readFrontmatterName", () => {
  test("带 BOM / CRLF 也能取到", () => {
    expect(readFrontmatterName("\uFEFF---\r\nname: yun-yu\r\n---\r\n正文")).toBe("yun-yu")
  })

  test("无 frontmatter 返回 null", () => {
    expect(readFrontmatterName("# 标题\nname: x")).toBeNull()
  })
})

describe("阶段4 过时说明更新(4E)", () => {
  const expertDir = join(ROOT, "experts")
  const readText = (rel: string) => Bun.file(join(expertDir, rel)).text()

  test("experts/README.md 按现状写明工坊自动加载专家包,不再写只能手动导入", async () => {
    const readme = await readText("README.md")
    const row = readme.split(/\r?\n/).find((l) => /^\|\s*`experts\/`\s*\|/.test(l)) || ""
    expect(row, "experts/README.md 缺 experts/ 表格行").not.toBe("")
    expect(row, "experts/README.md:10 还写着使用者手动导入到自己的 Agent 底座").not.toContain("使用者手动导入到自己的 Agent 底座")
    expect(row, "应写明工坊自动加载专家包").toMatch(/工坊/)
    expect(row, "应写明自动加载/自动读取/直接读取").toMatch(/自动加载|自动读取|直接读取/)
    expect(row, "应提到专家会诊开关").toMatch(/专家会诊/)
  })

  test("neko-sources.md 工作坊仓库更正为 fengdiehualian/neko-plugin-workshop,保留 MIT 与 Owner 署名", async () => {
    const src = await readText("neko-plugin-ops/references/neko-sources.md")
    expect(src, "不应再引用不存在的 addsas222/neko-plugin-workshop").not.toMatch(/addsas222/i)
    const line = src.split(/\r?\n/).find((l) => l.includes("neko-plugin-workshop")) || ""
    expect(line, "缺工作坊仓库地址行").not.toBe("")
    expect(line).toContain("https://github.com/fengdiehualian/neko-plugin-workshop")
    expect(line, "保留许可说明").toContain("MIT")
    expect(line, "保留 Owner 署名").toContain("Owner fengdiehualian")
  })

  test("intro.html 参考资料把 addsas222/neko-plugin-workshop 更正为 fengdiehualian/neko-plugin-workshop", async () => {
    const intro = await readText("neko-plugin-ops/intro.html")
    expect(intro, "不应再引用不存在的 addsas222/neko-plugin-workshop").not.toMatch(/addsas222/i)
    expect(intro).toContain("fengdiehualian/neko-plugin-workshop")
  })

  test("守卫:neko-market-patterns.md:3 的 fork 来源署名不在本次修改范围,保持原样", async () => {
    const patterns = await readText("neko-plugin-ops/references/neko-market-patterns.md")
    const line3 = patterns.split(/\r?\n/)[2] || ""
    expect(line3, "第 3 行应保留 addsas222 fork 来源署名").toContain("addsas222/neko-plugin-workshop")
    expect(line3, "第 3 行应保留 fork of fengdiehualian/neko-plugin-workshop 说明").toContain("fork of `fengdiehualian/neko-plugin-workshop`")
  })
})
