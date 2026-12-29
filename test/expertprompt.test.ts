import { describe, expect, test } from "bun:test"
import { buildWishPrompt, formatConsultCard, formatExpertBlock, maskConsultSecrets, buildConsultInput, WORKSHOP_INJECTION_TEXT, CONSULT_INPUT_TEXT_MAX, CONSULT_RECENT_MAX_CHARS, CONSULT_RECENT_MAX_MSGS, CONSULT_RECENT_MSG_MAX } from "../wb-agent-lib.mjs"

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

  test("补齐 JSON/YAML 键值写法,普通文本与普通字段不误伤,幂等", () => {
    const secrets: [string, string][] = [
      ['{"apiKey":"mysecret123"}', "mysecret123"],
      ['{"apiKey": "mysecret123"}', "mysecret123"],
      ['{"api_key": "mysecret123"}', "mysecret123"],
      ['{"password":"mysecret123"}', "mysecret123"],
      ['"access_token": "mysecret123"', "mysecret123"],
      ['"refresh_token": "mysecret123"', "mysecret123"],
      ["password: mysecret123", "mysecret123"],
      ["password:mysecret123", "mysecret123"],
      ["api_key: mysecret123", "mysecret123"],
      ["secret: mysecret123", "mysecret123"],
      ["token: mysecret123", "mysecret123"],
      ['password: "p@ss word"', "p@ss word"],
      ['db:\n  password: mysecret123\n  host: localhost', "mysecret123"],
      ['{\n  "api_key": "mysecret123",\n  "model": "fake-model"\n}', "mysecret123"],
    ]
    for (const [inp, secret] of secrets) {
      const out = maskConsultSecrets(inp)
      expect(out, inp).not.toContain(secret)
      expect(out, inp).toContain(U)
      expect(maskConsultSecrets(out), "幂等:" + inp).toBe(out)
    }
    expect(maskConsultSecrets('db:\n  password: mysecret123\n  host: localhost')).toContain("host: localhost")
    expect(maskConsultSecrets('{\n  "api_key": "mysecret123",\n  "model": "fake-model"\n}')).toContain('"model": "fake-model"')
    // 普通文本、普通字段名不能被当成密钥误伤
    const normal = [
      '{"max_tokens": 2048, "model": "fake-model"}',
      "max_tokens: 2048\nmodel: fake-model",
      "key = value",
      "my key = 3",
      "public_key = abc123",
      "primary_key = id",
      "sort_key = name",
      "public_key: abc123",
      "sort_key: name",
      "my secret plan is simple",
      "token bucket size 10",
      "做一个喝水提醒插件,定时 30 分钟",
    ]
    for (const s of normal) {
      expect(maskConsultSecrets(s), "正常文本被误伤:" + s).toBe(s)
    }
  })

  test("2A 补齐漏掉的写法:驼峰键名/转义 JSON/全角冒号/Cookie 会话键都脱敏且幂等", () => {
    const cases: [string, string[]][] = [
      // 驼峰键名:键名不再要求必须有下划线/连字符分隔
      ["appSecret: fakeAppSecret123", ["fakeAppSecret123"]],
      ["botToken: fakeBotToken123", ["fakeBotToken123"]],
      ["authToken: fakeAuthToken123", ["fakeAuthToken123"]],
      ["openaiApiKey: fakeOpenaiApiKey123", ["fakeOpenaiApiKey123"]],
      ["userPassword: fakeUserPassword123", ["fakeUserPassword123"]],
      ['{"appSecret":"fakeJsonAppSecret123"}', ["fakeJsonAppSecret123"]],
      ['{"botToken":"fakeJsonBotToken123"}', ["fakeJsonBotToken123"]],
      ['{"openaiApiKey":"fakeJsonOpenaiKey123"}', ["fakeJsonOpenaiKey123"]],
      ["appSecret=fakeEqAppSecret123", ["fakeEqAppSecret123"]],
      ["userPassword=fakeEqUserPassword123", ["fakeEqUserPassword123"]],
      // 转义 JSON:键与值的引号带反斜杠
      ['{\\"api_key\\":\\"fakeEscapedKey123\\"}', ["fakeEscapedKey123"]],
      ['\\"api_key\\":\\"fakeEscapedKey456\\"', ["fakeEscapedKey456"]],
      ['{\\"password\\":\\"fakeEscapedPw123\\"}', ["fakeEscapedPw123"]],
      ['{\\"appSecret\\":\\"fakeEscapedAppSecret123\\"}', ["fakeEscapedAppSecret123"]],
      // 全角冒号与中文键名
      ["密码：fakeFullWidthPw123", ["fakeFullWidthPw123"]],
      ["password：fakeFullWidthPassword123", ["fakeFullWidthPassword123"]],
      ["api_key：fakeFullWidthKey123", ["fakeFullWidthKey123"]],
      ["密码: fakeChineseKeyPw123", ["fakeChineseKeyPw123"]],
      ["密码=fakeChineseKeyPw456", ["fakeChineseKeyPw456"]],
      // Cookie/Set-Cookie 头整值与常见会话键
      ["Cookie: SESSDATA=fakeSessData123; bili_jct=fakeJct123", ["fakeSessData123", "fakeJct123"]],
      ["Cookie: theme=dark; custom=fakeCookiePref123", ["fakeCookiePref123"]],
      ["cookie: theme=dark; custom=fakeCookiePref456", ["fakeCookiePref456"]],
      ["Set-Cookie: sessionid=fakeSession123; Path=/", ["fakeSession123"]],
      ["Set-Cookie: theme=dark; pref=fakeSetCookie123; Path=/", ["fakeSetCookie123"]],
      ["SESSDATA=fakeSessData789", ["fakeSessData789"]],
      ["SESSDATA=fakeSessData111; bili_jct=fakeJct222", ["fakeSessData111", "fakeJct222"]],
      ["bili_jct=fakeJct333", ["fakeJct333"]],
      ["JSESSIONID=fakeJsess123", ["fakeJsess123"]],
      ["PHPSESSID=fakePhp123", ["fakePhp123"]],
      ["sessionid=fakeSession789", ["fakeSession789"]],
    ]
    for (const [inp, secrets] of cases) {
      const out = maskConsultSecrets(inp)
      for (const secret of secrets) expect(out, inp).not.toContain(secret)
      expect(out, inp).toContain(U)
      expect(maskConsultSecrets(out), "幂等:" + inp).toBe(out)
    }
    // Cookie 头只换到行尾,不吞掉后面的正常内容
    const multi = maskConsultSecrets("请求头:\nCookie: SESSDATA=fakeSessData999; bili_jct=fakeJct999\n其他: ok")
    expect(multi).not.toContain("fakeSessData999")
    expect(multi).not.toContain("fakeJct999")
    expect(multi).toContain(U)
    expect(multi).toContain("其他: ok")
    expect(maskConsultSecrets(multi)).toBe(multi)
  })

  test("2B 正常文本与代码表达式不误伤:max_token 上限/函数调用/环境变量读取保持原样", () => {
    const normal = [
      "max_token: 2048",
      "max_token=2048",
      "max_token = 4096",
      '{"max_token": 2048}',
      "token = get_token()",
      "token: get_token()",
      'api_key = os.getenv("X")',
      "password = get_password()",
      "secret = load_secret()",
      "api_key: process.env.OPENAI_API_KEY",
      "api_key = process.env.OPENAI_API_KEY",
      'token = os.environ["OPENAI_API_KEY"]',
      "token = os.environ.get('OPENAI_API_KEY')",
    ]
    for (const s of normal) {
      expect(maskConsultSecrets(s), "正常文本/代码被误伤:" + s).toBe(s)
    }
    // 上限字段保留,同一段里的真实密码仍要脱敏
    const mixed = maskConsultSecrets("max_token: 2048\npassword: mysecret123")
    expect(mixed).toContain("max_token: 2048")
    expect(mixed).not.toContain("mysecret123")
    expect(mixed).toContain(U)
    expect(maskConsultSecrets(mixed)).toBe(mixed)
  })

  test("2B 守卫:next_token 与引号字面量仍脱敏,既有敏感键值不放松", () => {
    const secrets: [string, string][] = [
      ['api_key = "fakeQuotedKey123"', "fakeQuotedKey123"],
      ["api_key = 'fakeQuotedKey456'", "fakeQuotedKey456"],
      ['token = "fakeQuotedToken123"', "fakeQuotedToken123"],
      ['password = "fakeQuotedPw123"', "fakeQuotedPw123"],
      ["next_token: fakeNextToken123", "fakeNextToken123"],
      ["next_token=fakeNextToken456", "fakeNextToken456"],
      ["next_token = fakeNextToken789", "fakeNextToken789"],
      ['{"next_token":"fakeNextTokenJson123"}', "fakeNextTokenJson123"],
      ["password: mysecret123", "mysecret123"],
      ["token: mysecret123", "mysecret123"],
      ["OPENAI_API_KEY=plain-secret", "plain-secret"],
      ["PASSWORD=plain", "plain"],
    ]
    for (const [inp, secret] of secrets) {
      const out = maskConsultSecrets(inp)
      expect(out, inp).not.toContain(secret)
      expect(out, inp).toContain(U)
      expect(maskConsultSecrets(out), "幂等:" + inp).toBe(out)
    }
  })

  test("2B 守卫:maxToken/maxTokens 等非敏感驼峰键与普通字段保持原样", () => {
    const normal = [
      "maxToken: 2048",
      "maxTokens: 4096",
      '{"maxTokens": 4096, "model": "fake-model"}',
      "publicKey: abc123",
      "sortKey: name",
      "token_count: 3",
    ]
    for (const s of normal) {
      expect(maskConsultSecrets(s), "正常驼峰/普通字段被误伤:" + s).toBe(s)
    }
    const camel = maskConsultSecrets("apiKey: fakeCamelApiKey123")
    expect(camel).not.toContain("fakeCamelApiKey123")
    expect(camel).toContain(U)
    expect(maskConsultSecrets(camel)).toBe(camel)
  })

  test("2C 超长连续字母串/引号长串耗时在线性范围,结果正确且幂等", () => {
    const cases: [string, string, boolean][] = [
      ["纯字母 100k", "a".repeat(100000), false],
      ["字母+冒号尾 100k", "a".repeat(100000) + ": 1", false],
      ["a- 重复 20k", "a-".repeat(10000), false],
      ["引号+字母 50k", '"' + "a".repeat(50000), false],
      ["token 未闭合引号+字母 50k", 'token: "' + "a".repeat(50000), true],
    ]
    const limitMs = 1000
    for (const [name, input, masked] of cases) {
      const t0 = performance.now()
      const out = maskConsultSecrets(input)
      const elapsed = performance.now() - t0
      expect(elapsed, `${name} 耗时 ${elapsed.toFixed(1)}ms 超过 ${limitMs}ms`).toBeLessThan(limitMs)
      if (masked) {
        expect(out, name).toContain(U)
        expect(out, name).not.toContain("a".repeat(64))
      } else {
        expect(out, name).toBe(input)
      }
      expect(maskConsultSecrets(out), "幂等:" + name).toBe(out)
    }
    // 短用例正确性保持不变
    expect(maskConsultSecrets("password: mysecret123")).toBe("password: <已隐去>")
    expect(maskConsultSecrets('token: "abc')).toBe('token: "<已隐去>')
  }, 60000)

  test("2A 守卫:转义 JSON 被截断/引号未闭合时不泄漏明文,双重转义也脱敏,幂等", () => {
    const cases: [string, string, string[]][] = [
      ['{\\"api_key\\":\\"fakeTruncated123', '{\\"api_key\\":\\"<已隐去>', ["fakeTruncated123"]],
      ['password: \\"hunter2', 'password: \\"<已隐去>', ["hunter2"]],
      ['token: \\"abc', 'token: \\"<已隐去>', ["abc"]],
      ['{\\\\"api_key\\\\":\\\\"fakeDouble123\\\\"}', '{\\\\"api_key\\\\":\\\\"<已隐去>\\\\"}', ["fakeDouble123"]],
    ]
    for (const [inp, want, secrets] of cases) {
      const out = maskConsultSecrets(inp)
      for (const secret of secrets) expect(out, inp).not.toContain(secret)
      expect(out, inp).toBe(want)
      expect(maskConsultSecrets(out), "幂等:" + inp).toBe(out)
    }
  })

  test("2B/2A 守卫:括号包裹的代码表达式保留,Cookie 头只对 key=value 形式整值脱敏,普通文本不误伤", () => {
    for (const s of ["token = (await get_token())", "token = (get_token())", "Cookie: 巧克力曲奇", "my cookie: 巧克力曲奇"]) {
      expect(maskConsultSecrets(s), "正常文本/代码被误伤:" + s).toBe(s)
    }
    const out = maskConsultSecrets("Cookie: theme=dark; custom=fakeCookieGuard123")
    expect(out).toBe("Cookie: <已隐去>")
    expect(maskConsultSecrets(out)).toBe(out)
  })
})

describe("buildConsultInput(会诊输入 3-2)", () => {
  test("本轮需求先脱敏再截断:头尾都保留、中间标明省略,截断边界上的密钥不漏半截", () => {
    // 长 Python 报错:异常只在末尾,头尾都要保留,中间标明省略
    const pyMid = Array.from({ length: 80 }, (_, i) => `  File "fake_pad_${i}.py", line ${i + 1}\n`).join("")
    const py = "Traceback (most recent call last):\n" + pyMid + "\nModuleNotFoundError: No module named 'fake_missing_module'"
    const r = buildConsultInput({ text: py })
    expect(r.text.length).toBeLessThanOrEqual(CONSULT_INPUT_TEXT_MAX)
    expect(r.text.length).toBeGreaterThan(CONSULT_INPUT_TEXT_MAX * 0.8)
    expect(r.text).toContain("Traceback (most recent call last):")
    expect(r.text).toContain("ModuleNotFoundError: No module named 'fake_missing_module'")
    expect(r.text).toContain("省略")
    const omitAt = r.text.search(/省略/)
    expect(r.text.indexOf("Traceback (most recent call last):")).toBeLessThan(omitAt)
    expect(omitAt).toBeLessThan(r.text.indexOf("ModuleNotFoundError"))

    // 先脱敏再截断:头尾的凭据都变成占位,明文不露
    const fit = "Traceback (most recent call last):\n https://alice:HEAD_SECRET_PW@mirror.invalid/simple\n" +
      "需".repeat(1400) +
      "\n https://bob:TAIL_SECRET_PW@mirror.invalid/simple\nModuleNotFoundError: No module named 'fake_tail_pkg'"
    const r2 = buildConsultInput({ text: fit })
    expect(r2.text.length).toBeLessThanOrEqual(CONSULT_INPUT_TEXT_MAX)
    expect(r2.text).toContain("https://<已隐去>@mirror.invalid/simple")
    expect(r2.text).toContain("ModuleNotFoundError: No module named 'fake_tail_pkg'")
    expect(r2.text).not.toContain("alice:")
    expect(r2.text).not.toContain("HEAD_SECRET_PW")
    expect(r2.text).not.toContain("bob:")
    expect(r2.text).not.toContain("TAIL_SECRET_PW")

    // 凭据跨在头部截断边界上:先脱敏再截断,不能露出半截密码
    const headEdge = "需".repeat(700) + " https://bob:" + "SI_SECRET_PW".repeat(80) + "@mirror.invalid/simple" + "尾".repeat(600)
    const rhe = buildConsultInput({ text: headEdge })
    expect(rhe.text.length).toBeLessThanOrEqual(CONSULT_INPUT_TEXT_MAX)
    expect(rhe.text).not.toContain("bob:")
    expect(rhe.text).not.toContain("SI_SECRET")
    expect(rhe.text).toContain("https://<已隐去>@mirror.invalid/simple")

    // 凭据跨在尾部截断边界上:如果先截断再脱敏,尾部会漏出半截密码
    const tailEdge = "需".repeat(1200) + " https://bob:" + "SI_SECRET_PW".repeat(80) + "@mirror.invalid/simple" + "尾".repeat(300)
    const rte = buildConsultInput({ text: tailEdge })
    expect(rte.text.length).toBeLessThanOrEqual(CONSULT_INPUT_TEXT_MAX)
    expect(rte.text).not.toContain("bob:")
    expect(rte.text).not.toContain("SI_SECRET")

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

  test("长最近上文与单条消息同样保留头尾并标明省略,先脱敏再截断", () => {
    const longRecent = "RECENT_HEAD_SENTINEL " + "中".repeat(4000) + " RECENT_TAIL_SENTINEL"
    const r = buildConsultInput({ text: "继续", recent: longRecent })
    expect(r.recent.length).toBeLessThanOrEqual(CONSULT_RECENT_MAX_CHARS)
    expect(r.recent).toContain("RECENT_HEAD_SENTINEL")
    expect(r.recent).toContain("RECENT_TAIL_SENTINEL")
    expect(r.recent).toContain("省略")
    const r2 = buildConsultInput({ text: "继续", recent: [{ role: "user", content: "MSG_HEAD_SENTINEL " + "中".repeat(1200) + " MSG_TAIL_SENTINEL" }], limits: { msgChars: 200 } })
    const line = r2.recent.split("\n").find((l) => l.startsWith("用户:")) || ""
    expect(line).toContain("MSG_HEAD_SENTINEL")
    expect(line).toContain("MSG_TAIL_SENTINEL")
    expect(line).toContain("省略")
    expect(line.length - "用户:".length).toBeLessThanOrEqual(200)
    const tailSecret = "x".repeat(100) + " https://bob:RECENT_SECRET_PW@mirror.invalid/simple " + "尾".repeat(4000)
    const r3 = buildConsultInput({ text: "继续", recent: tailSecret })
    expect(r3.recent.length).toBeLessThanOrEqual(CONSULT_RECENT_MAX_CHARS)
    expect(r3.recent).not.toContain("RECENT_SECRET_PW")
    expect(r3.recent).not.toContain("bob:")
    expect(r3.recent).toContain("https://<已隐去>@mirror.invalid/simple")
  })

  test("上一轮失败只有 error 没有 content:脱敏后的 error 摘要进入最近上文,notice/空消息仍排除", () => {
    const recent = [
      { role: "user", content: "帮我做个提醒插件" },
      { role: "assistant", content: "", error: '服务返回错误(HTTP 401) → {"api_key": "fake-secret-abc"}' },
      { role: "assistant", content: "", rawError: "raw failure: password: fake-raw-secret" },
      { role: "assistant", content: "", error: "" },
      { role: "user", content: "   " },
      { role: "assistant", content: "", notice: "retry", error: "notice 不该进上文" },
    ]
    const r = buildConsultInput({ text: "继续", recent })
    expect(r.recent).toContain("用户:帮我做个提醒插件")
    expect(r.recent).toContain("上一轮失败")
    expect(r.recent).toContain("HTTP 401")
    expect(r.recent).toContain("raw failure")
    expect(r.recent).toContain("<已隐去>")
    expect(r.recent).not.toContain("fake-secret-abc")
    expect(r.recent).not.toContain("fake-raw-secret")
    expect(r.recent).not.toContain("notice 不该进上文")
    expect(r.recent.split("\n").filter((l) => l.startsWith("助手:")).length).toBe(2)
    const longErr = '{"api_key":"fake-long-start"} ' + "e".repeat(1000) + ' password: fake-long-end'
    const r2 = buildConsultInput({ text: "继续", recent: [{ role: "assistant", content: "", error: longErr }] })
    expect(r2.recent).not.toContain("fake-long-start")
    expect(r2.recent).not.toContain("fake-long-end")
    expect(r2.recent).toContain("<已隐去>")
    expect(r2.recent.length).toBeLessThanOrEqual(CONSULT_RECENT_MSG_MAX + 20)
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
  test("含意见仅供参考/工坊规则优先/本轮不套用 forge 门禁/大白话;可走 formatExpertBlock 附在块后;不含已删除的「专家会诊宪法」残留", () => {
    expect(WORKSHOP_INJECTION_TEXT).toContain("意见仅供参考")
    expect(WORKSHOP_INJECTION_TEXT).toContain("工坊规则优先")
    expect(WORKSHOP_INJECTION_TEXT).not.toContain("专家会诊宪法")
    expect(WORKSHOP_INJECTION_TEXT).toContain("不套用 forge 门禁")
    expect(WORKSHOP_INJECTION_TEXT).toContain("不套用 forge 的编制和门禁")
    expect(WORKSHOP_INJECTION_TEXT).toContain("大白话")
    expect(WORKSHOP_INJECTION_TEXT.length).toBeLessThan(400)
    expect(WORKSHOP_INJECTION_TEXT).not.toContain("专家团")
    const s = formatExpertBlock(pack(), WORKSHOP_INJECTION_TEXT)
    expect(s).toContain("【专家会诊模式(已启用)】")
    expect(s).toContain("意见仅供参考")
    expect(s).not.toContain("专家会诊宪法")
    expect(s.indexOf("【专家会诊模式(已启用)】")).toBeLessThan(s.indexOf("意见仅供参考"))
    expect(s).not.toContain("专家团")
  })
})
