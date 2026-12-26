import { describe, expect, test } from "bun:test"
import { buildWishPrompt, formatConsultCard, formatExpertBlock, maskConsultSecrets, buildConsultInput, WORKSHOP_INJECTION_TEXT, CONSULT_INPUT_TEXT_MAX, CONSULT_RECENT_MAX_CHARS, CONSULT_RECENT_MAX_MSGS } from "../wb-agent-lib.mjs"

describe("formatConsultCard(会诊卡进入专家提示词 3-1)", () => {
  const card = {
    duty: "插件实现与排障",
    excluded: "不写测试设计",
    checkpoints: "plugin.toml 四必填;入口不 404",
    outputFormat: "结论先行,3-5 条要点",
    raw: "",
    chars: 40,
  }

  test("四字段都进入会诊提示词片段", () => {
    const s = formatConsultCard(card)
    expect(s).toContain("【会诊卡】")
    expect(s).toContain("职责:插件实现与排障")
    expect(s).toContain("不管什么:不写测试设计")
    expect(s).toContain("检查要点:plugin.toml 四必填;入口不 404")
    expect(s).toContain("输出格式:结论先行,3-5 条要点")
  })

  test("缺卡时明确写「缺会诊卡」而不是空串", () => {
    expect(formatConsultCard(null)).toContain("缺会诊卡")
    expect(formatConsultCard(undefined)).toContain("缺会诊卡")
    expect(formatConsultCard({})).toContain("缺会诊卡")
  })

  test("缺个别字段时标 (缺),超长按上限截断并留痕", () => {
    const partial = formatConsultCard({ ...card, excluded: "" })
    expect(partial).toContain("不管什么:(缺)")
    const s = formatConsultCard({ ...card, checkpoints: "检".repeat(800) }, 120)
    expect(s.length).toBeLessThanOrEqual(120)
    expect(s).toContain("已截断")
  })
})

const pack = (over: Record<string, unknown> = {}) => ({
  id: "neko-plugin-ops",
  dir: "x",
  files: [],
  agentIds: ["a", "b"],
  problems: [],
  manifest: {
    name: "neko-plugin-ops",
    displayName: { zh: "NEKO 插件运维专家会诊" },
    displayDescription: { zh: "统筹插件开发与自动运维" },
    agentName: "lead",
    teamInfo: { leadAgent: "lead", memberAgents: ["a"] },
    members: [
      { id: "lead", displayName: { zh: "云朵" }, profession: { zh: "主理人" } },
      { id: "a", displayName: { zh: "云测" }, profession: { zh: "测试工程师" } },
      { id: "b", displayName: { zh: "云安" } },
    ],
    ...over,
  },
})

describe("formatExpertBlock(专家会诊提示块)", () => {
  test("正常包:标题/成员/主理人不进名单/纪律附后", () => {
    const s = formatExpertBlock(pack(), "## 团队总原则\n1. 先结论")
    expect(s).toContain("【专家会诊模式(已启用)】")
    expect(s).toContain("NEKO 插件运维专家会诊")
    expect(s).toContain("云测(测试工程师)")
    expect(s).toContain("云安") // 无 profession 也能列
    expect(s).not.toContain("云朵") // 主理人不重复出现在成员列表
    expect(s).toContain("团队总原则")
    expect(s.indexOf("【专家会诊模式")).toBeLessThan(s.indexOf("团队总原则"))
    expect(s).not.toContain("专家团")
  })

  test("坏输入一律空串:无包/无清单/清单有问题", () => {
    expect(formatExpertBlock(null as any)).toBe("")
    expect(formatExpertBlock({ manifest: null } as any)).toBe("")
    expect(formatExpertBlock({ manifest: {}, problems: ["缺 plugin.json"] } as any)).toBe("")
  })

  test("清单字段缺失有兜底:名字回落 id、成员空也成形", () => {
    const s = formatExpertBlock({ id: "bare", problems: [], manifest: { name: "bare", members: [] } } as any)
    expect(s).toContain("bare")
    expect(s).toContain("(见包内清单)")
  })

  test("超预算会截断并留痕", () => {
    const s = formatExpertBlock(pack(), "纪".repeat(5000), 300)
    expect(s.length).toBeLessThanOrEqual(360)
    expect(s).toContain("已截断")
  })

  test("单独关闭的成员从名单剔除", () => {
    const s = formatExpertBlock(pack(), "", 2200, ["a"])
    expect(s).not.toContain("云测")
    expect(s).toContain("云安")
    expect(s).toContain("成员:")
  })

  test("全部成员关闭时给出明确说明而不是空名单", () => {
    const s = formatExpertBlock(pack(), "", 2200, ["a", "b"])
    expect(s).toContain("均已单独关闭")
    expect(s).not.toContain("云测")
    expect(s).not.toContain("云安")
  })
})

describe("buildWishPrompt 的专家会诊注入位", () => {
  test("第六参注入:顺序在长期偏好之后、愿望之前;两种模式都生效", () => {
    const s = buildWishPrompt("做个插件", "build", 0, "", "【用户长期偏好(必须遵守)】\n1. 莫兰迪\n\n", "【专家会诊模式(已启用)】纪律正文")
    expect(s.indexOf("莫兰迪")).toBeLessThan(s.indexOf("专家会诊模式"))
    expect(s.indexOf("专家会诊模式")).toBeLessThan(s.indexOf("【用户的愿望】"))
    const p = buildWishPrompt("做个插件", "plan", 0, "", "", "【专家会诊模式(已启用)】纪律正文")
    expect(p).toContain("专家会诊模式")
    expect(p.indexOf("专家会诊模式")).toBeLessThan(p.indexOf("【用户的愿望/当前消息】"))
  })

  test("不传第六参完全不影响旧输出(兼容既有调用)", () => {
    const a = buildWishPrompt("查天气", "build", 0)
    expect(a).not.toContain("专家会诊")
    expect(a).not.toContain("专家团")
  })
})

describe("maskConsultSecrets(会诊输入脱敏 3-2)", () => {
  const U = "<已隐去>"
  test("覆盖 URL userinfo/查询参数/Bearer/Authorization/api-key/sk-/ghp_/PEM/KEY=值,普通文本不误伤,幂等", () => {
    const cases: [string, string][] = [
      ["--index-url https://u:p@mirror/simple", `--index-url https://${U}@mirror/simple`],
      ["postgres://app:DbP@ssw0rd@db.local:5432/app", `postgres://${U}@db.local:5432/app`],
      ["https://u:p@host/?token=abc", `https://${U}@host/?token=${U}`],
      ["Authorization: Bearer abcdefgh12345678", `Authorization: ${U}`],
      ["X-API-KEY: zzz", `X-API-KEY: ${U}`],
      ["OPENAI_API_KEY=plain-secret", `OPENAI_API_KEY=${U}`],
      ["PASSWORD=plain", `PASSWORD=${U}`],
      ['DB_PASSWORD="p@ss word"', `DB_PASSWORD="${U}"`],
      ["sk-live-ABCdef1234567890", U],
      ["ghp_ABCDEF0123456789ABCDEF", U],
      ["-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----", U],
    ]
    for (const [inp, want] of cases) {
      expect(maskConsultSecrets(inp), inp).toBe(want)
      expect(maskConsultSecrets(want), "幂等:" + inp).toBe(want)
    }
    expect(maskConsultSecrets("做个喝水提醒插件,定时 30 分钟")).toBe("做个喝水提醒插件,定时 30 分钟")
    expect(maskConsultSecrets("https://github.com/neko/plugin")).toBe("https://github.com/neko/plugin")
    expect(maskConsultSecrets("monkey=1 notapikey=1")).toBe("monkey=1 notapikey=1")
    expect(maskConsultSecrets(null as any)).toBeNull()
  })
})

describe("buildConsultInput(会诊输入 3-2)", () => {
  test("本轮需求先脱敏再截断:截断边界上的密钥不漏半截", () => {
    const fit = "需".repeat(1400) + " https://bob:SI_SECRET_PW@mirror.invalid/simple " + "尾".repeat(200)
    const r = buildConsultInput({ text: fit })
    expect(r.text.length).toBeLessThanOrEqual(CONSULT_INPUT_TEXT_MAX)
    expect(r.text).not.toContain("bob:")
    expect(r.text).not.toContain("SI_SECRET")
    expect(r.text).toContain("https://<已隐去>@")
    // 凭据正好跨在截断边界上:占位可能被截断,但用户名/密码片段绝不能露出来
    const edge = "需".repeat(1490) + " https://bob:SI_SECRET_PW@mirror.invalid/simple " + "尾".repeat(200)
    const re = buildConsultInput({ text: edge })
    expect(re.text.length).toBe(CONSULT_INPUT_TEXT_MAX)
    expect(re.text).not.toContain("bob:")
    expect(re.text).not.toContain("SI_SECRET")
    expect(buildConsultInput({ text: "a".repeat(2000) }).text.length).toBe(CONSULT_INPUT_TEXT_MAX)
  })

  test("最近上文:排除 notice 与空 content,按角色拼行,先脱敏再截断,条数与总字数受限", () => {
    const recent = [
      { role: "user", content: "帮我做个提醒插件" },
      { role: "assistant", content: "notice 里的内容不该带上", notice: "compact" },
      { role: "assistant", content: "好的,密钥是 sk-live-ABCDEF123456 和 OPENAI_API_KEY=plain-secret" },
      { role: "user", content: "   " },
      { role: "assistant", content: "空 content 也不该带上" },
      { role: "user", content: "https://u:p@host/x Authorization: Bearer abcdefgh12345678" },
    ]
    const r = buildConsultInput({ text: "继续", recent })
    expect(r.recent).toContain("用户:帮我做个提醒插件")
    expect(r.recent).toContain("助手:好的")
    expect(r.recent).toContain("https://<已隐去>@host/x")
    expect(r.recent).not.toContain("sk-live-ABCDEF123456")
    expect(r.recent).not.toContain("plain-secret")
    expect(r.recent).not.toContain("abcdefgh12345678")
    expect(r.recent).not.toContain("notice 里的内容")
    const many = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "第" + i + "条" + "长".repeat(800) }))
    const big = buildConsultInput({ text: "x", recent: many })
    expect(big.recent.length).toBeLessThanOrEqual(CONSULT_RECENT_MAX_CHARS)
    expect(big.recent).not.toContain("第0条")
    expect(big.recent).toContain("第19条")
    expect(big.recent.split("\n").length).toBeLessThanOrEqual(CONSULT_RECENT_MAX_MSGS)
  })

  test("无上文/空输入兼容;支持自定义 limits 与位置参数", () => {
    expect(buildConsultInput({ text: "做个插件" }).recent).toBe("")
    expect(buildConsultInput({ text: "做个插件" }).text).toBe("做个插件")
    const r = buildConsultInput({ text: "x".repeat(50), recent: [{ role: "user", content: "y".repeat(50) }], limits: { text: 10, recentChars: 8, msgChars: 20 } })
    expect(r.text.length).toBe(10)
    expect(r.recent.length).toBeLessThanOrEqual(8)
    expect(buildConsultInput("a".repeat(30), [], { text: 5 }).text.length).toBe(5)
  })
})

describe("WORKSHOP_INJECTION_TEXT(工坊专用注入 3-4)", () => {
  test("含意见仅供参考/工坊规则优先/本轮不套用 forge 门禁/大白话;可走 formatExpertBlock 附在块后", () => {
    expect(WORKSHOP_INJECTION_TEXT).toContain("意见仅供参考")
    expect(WORKSHOP_INJECTION_TEXT).toContain("工坊规则优先")
    expect(WORKSHOP_INJECTION_TEXT).toContain("不套用 forge 门禁")
    expect(WORKSHOP_INJECTION_TEXT).toContain("不套用 forge 的编制和门禁")
    expect(WORKSHOP_INJECTION_TEXT).toContain("大白话")
    expect(WORKSHOP_INJECTION_TEXT.length).toBeLessThan(400)
    expect(WORKSHOP_INJECTION_TEXT).not.toContain("专家团")
    const s = formatExpertBlock(pack(), WORKSHOP_INJECTION_TEXT)
    expect(s).toContain("【专家会诊模式(已启用)】")
    expect(s).toContain("意见仅供参考")
    expect(s.indexOf("【专家会诊模式(已启用)】")).toBeLessThan(s.indexOf("意见仅供参考"))
    expect(s).not.toContain("专家团")
  })
})
