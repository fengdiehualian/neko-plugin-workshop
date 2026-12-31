import { describe, expect, test } from "bun:test"
import { maskConsultSecrets } from "../wb-agent-lib.mjs"

// 阶段 1(脱敏)测试:只复现 wb-agent-lib.mjs 脱敏规则的问题,不改生产代码。
// 1A 中文整句/中文标点误伤;1B 截断内容漏密码;1C 漏掉的键名;1D 代码判断;1E 新正则超长串耗时。
// 全部使用假密钥/假数据,不发外网。
// 1D 取舍(已确认):分不清是代码还是凭据时优先隐去;只保留已知安全表达式
// (get_token()/await get_token()/get_password()/load_secret() 等无参 get/load getter、
// os.getenv(...)/os.environ.get(...)/os.environ[...]/process.env.X)与 max_token(s)/maxToken(s),
// 其他任意函数调用形态(Abc(2024)/fetch(url)/input()/compute(x,y)/foo.bar(1))一律按值隐去。

const U = "<已隐去>"

function expectUnchanged(input: string) {
  expect(maskConsultSecrets(input), "被误伤:" + input).toBe(input)
  expect(maskConsultSecrets(input), "幂等:" + input).toBe(input)
}

function expectMaskedCases(cases: [string, string, string[]][]) {
  for (const [inp, want, secrets] of cases) {
    const out = maskConsultSecrets(inp)
    for (const s of secrets) expect(out, "明文泄漏:" + inp).not.toContain(s)
    expect(out, inp).toContain(U)
    expect(out, inp).toBe(want)
    expect(maskConsultSecrets(out), "幂等:" + inp).toBe(out)
  }
}

describe("阶段1 脱敏(1A 中文误伤)", () => {
  test("1A 失败:中文整句不被误伤,ASCII 值仍脱敏,中文/中文标点处停止且幂等", () => {
    // 值以中文开头/纯中文:整句保持原样,不能被吞成「账号密码：<已隐去>」
    for (const s of [
      "账号密码：用户输入账号后自动登录，失败要提示",
      "密码：用户输入账号后自动登录",
      "账号密码: 用户输入账号后自动登录",
      "密码: 用户输入账号后自动登录",
      "password：用户输入",
      '密码："用户输入"',
      "密码：<已隐去>",
      '密码："<已隐去>"',
    ]) {
      expectUnchanged(s)
    }
    // ASCII 前缀可隐去,遇到中文/中文标点停
    expect(maskConsultSecrets("账号密码：abc12345，失败要提示")).toBe("账号密码：<已隐去>，失败要提示")
    expect(maskConsultSecrets("密码：abc12345；失败要提示")).toBe("密码：<已隐去>；失败要提示")
    expect(maskConsultSecrets("密码：abc123用户输入")).toBe("密码：<已隐去>用户输入")
    // 全 ASCII 仍隐去
    expect(maskConsultSecrets("密码：abc12345")).toBe("密码：<已隐去>")
    expect(maskConsultSecrets("password：hunter2")).toBe("password：<已隐去>")
    expect(maskConsultSecrets('密码："abc12345"')).toBe('密码："<已隐去>"')
    // 隐去后的结果再跑一遍不变(含占位符保护)
    for (const s of [
      "账号密码：<已隐去>，失败要提示",
      "密码：<已隐去>；失败要提示",
      "密码：<已隐去>用户输入",
      "密码：<已隐去>",
      "password：<已隐去>",
      '密码："<已隐去>"',
    ]) {
      expect(maskConsultSecrets(s), "幂等:" + s).toBe(s)
    }
  })

  test("1A 守卫:ASCII 键/ASCII 冒号与既有全角冒号样例保持脱敏", () => {
    expectMaskedCases([
      ["密码：fakeFullWidthPw123", "密码：<已隐去>", ["fakeFullWidthPw123"]],
      ["password：fakeFullWidthPassword123", "password：<已隐去>", ["fakeFullWidthPassword123"]],
      ["api_key：fakeFullWidthKey123", "api_key：<已隐去>", ["fakeFullWidthKey123"]],
      ["密码: fakeChineseKeyPw123", "密码: <已隐去>", ["fakeChineseKeyPw123"]],
      ["密码=fakeChineseKeyPw456", "密码=<已隐去>", ["fakeChineseKeyPw456"]],
      ["password: mysecret123", "password: <已隐去>", ["mysecret123"]],
    ])
  })
})

describe("阶段1 脱敏(1B 截断内容漏密码)", () => {
  test("1B 失败:前有已闭合敏感键时,截断的 password 值仍隐去(双引号/单引号/转义 JSON/尾反斜杠),幂等", () => {
    expectMaskedCases([
      ['{"token":"fakeTok123","password":"hunter2pa', '{"token":"<已隐去>","password":"<已隐去>', ["hunter2pa", "fakeTok123"]],
      ["{'token':'fakeTok123','password':'hunter2pa", "{'token':'<已隐去>','password':'<已隐去>", ["hunter2pa", "fakeTok123"]],
      ['{\\"token\\":\\"fakeTok123\\",\\"password\\":\\"hunter2pa', '{\\"token\\":\\"<已隐去>\\",\\"password\\":\\"<已隐去>', ["hunter2pa", "fakeTok123"]],
      ['{\\\\"token\\\\":\\\\"fakeTok123\\\\",\\\\"password\\\\":\\\\"hunter2pa', '{\\\\"token\\\\":\\\\"<已隐去>\\\\",\\\\"password\\\\":\\\\"<已隐去>', ["hunter2pa", "fakeTok123"]],
      ['{"token":"fakeTok123","password":"hunter2pa\\', '{"token":"<已隐去>","password":"<已隐去>', ["hunter2pa", "fakeTok123"]],
      ["{'token':'fakeTok123','password':'hunter2pa\\", "{'token':'<已隐去>','password':'<已隐去>", ["hunter2pa", "fakeTok123"]],
      ['token: "fakeTok123" password: "hunter2pa', 'token: "<已隐去>" password: "<已隐去>', ["hunter2pa", "fakeTok123"]],
      ["token: 'fakeTok123' password: 'hunter2pa", "token: '<已隐去>' password: '<已隐去>", ["hunter2pa", "fakeTok123"]],
    ])
  })

  test("1B 守卫:既有未闭合引号与转义截断样例保持通过", () => {
    expectMaskedCases([
      ['{\\"api_key\\":\\"fakeTruncated123', '{\\"api_key\\":\\"<已隐去>', ["fakeTruncated123"]],
      ['password: \\"hunter2', 'password: \\"<已隐去>', ["hunter2"]],
      ['token: \\"abc', 'token: \\"<已隐去>', ["abc"]],
      ['{\\\\"api_key\\\\":\\\\"fakeDouble123\\\\"}', '{\\\\"api_key\\\\":\\\\"<已隐去>\\\\"}', ["fakeDouble123"]],
      ['{"model":"x","password":"hunter2pa', '{"model":"x","password":"<已隐去>', ["hunter2pa"]],
    ])
  })
})

describe("阶段1 脱敏(1C 漏掉的键名)", () => {
  test("1C 失败:self._token/_password/_authToken/.npmrc/DBPassword/GHToken/OAuthToken 均脱敏,幂等", () => {
    expectMaskedCases([
      ['self._token = "fakeTok123"', 'self._token = "<已隐去>"', ["fakeTok123"]],
      ["self._token: fakeTok123", "self._token: <已隐去>", ["fakeTok123"]],
      ['self._password = "fakePw123"', 'self._password = "<已隐去>"', ["fakePw123"]],
      ["_password = fakePw123", "_password = <已隐去>", ["fakePw123"]],
      ["//registry.npmjs.org/:_authToken=fakeAuthTok123", "//registry.npmjs.org/:_authToken=<已隐去>", ["fakeAuthTok123"]],
      ["_authToken=fakeAuthTok123", "_authToken=<已隐去>", ["fakeAuthTok123"]],
      ["DBPassword=fakeDbPw123", "DBPassword=<已隐去>", ["fakeDbPw123"]],
      ["DBPassword: fakeDbPw123", "DBPassword: <已隐去>", ["fakeDbPw123"]],
      ["GHToken=fakeGhTok123", "GHToken=<已隐去>", ["fakeGhTok123"]],
      ["GHToken: fakeGhTok123", "GHToken: <已隐去>", ["fakeGhTok123"]],
      ["OAuthToken=fakeOAuthTok123", "OAuthToken=<已隐去>", ["fakeOAuthTok123"]],
      ["OAuthToken: fakeOAuthTok123", "OAuthToken: <已隐去>", ["fakeOAuthTok123"]],
      ['{"DBPassword":"fakeDbPw123"}', '{"DBPassword":"<已隐去>"}', ["fakeDbPw123"]],
      ['{"GHToken":"fakeGhTok123"}', '{"GHToken":"<已隐去>"}', ["fakeGhTok123"]],
      ['{"OAuthToken":"fakeOAuthTok123"}', '{"OAuthToken":"<已隐去>"}', ["fakeOAuthTok123"]],
    ])
  })

  test("1C 失败:字典写法的 Cookie/Set-Cookie 整个值隐去(含单引号与转义 JSON),幂等", () => {
    expectMaskedCases([
      ['{"Cookie": "uid=123; auth=fakeCookieAuth123"}', '{"Cookie": "<已隐去>"}', ["uid=123", "fakeCookieAuth123"]],
      ['{"cookie": "uid=123; auth=fakeCookieAuth123"}', '{"cookie": "<已隐去>"}', ["uid=123", "fakeCookieAuth123"]],
      ['{"Set-Cookie": "theme=dark; pref=fakeSetCookie123"}', '{"Set-Cookie": "<已隐去>"}', ["theme=dark", "fakeSetCookie123"]],
      ["{'Cookie': 'uid=123; auth=fakeCookieAuth123'}", "{'Cookie': '<已隐去>'}", ["uid=123", "fakeCookieAuth123"]],
      ['{\\"Cookie\\":\\"uid=123; auth=fakeCookieAuth123\\"}', '{\\"Cookie\\":\\"<已隐去>\\"}', ["uid=123", "fakeCookieAuth123"]],
      ['"Cookie": "uid=123; auth=fakeCookieAuth123"', '"Cookie": "<已隐去>"', ["uid=123", "fakeCookieAuth123"]],
    ])
  })

  test("1C 守卫:Cookie 普通文本不误伤,既有 Cookie 头与 self.token 规则保持", () => {
    for (const s of ["Cookie: 巧克力曲奇", "my cookie: 巧克力曲奇", "饼干很好吃", "set-cookie 是响应头"]) {
      expectUnchanged(s)
    }
    const out = maskConsultSecrets("Cookie: theme=dark; custom=fakeCookieGuard123")
    expect(out).toBe("Cookie: <已隐去>")
    expect(maskConsultSecrets(out), "幂等:Cookie 头").toBe(out)
    expectMaskedCases([['self.token = "fakeSelfTok123"', 'self.token = "<已隐去>"', ["fakeSelfTok123"]]])
  })
})

describe("阶段1 脱敏(1D 代码判断)", () => {
  test("1D 失败:Abc(2024)/fetch(url)/input()/compute(x,y)/foo.bar(1) 等非白名单调用按值隐去,幂等", () => {
    expectMaskedCases([
      ["password=Abc(2024)", "password=<已隐去>", ["Abc(2024)"]],
      ["password: Abc(2024)", "password: <已隐去>", ["Abc(2024)"]],
      ["password = Abc(2024)", "password = <已隐去>", ["Abc(2024)"]],
      ["token = fetch(url)", "token = <已隐去>", ["fetch(url)"]],
      ["password = input()", "password = <已隐去>", ["input()"]],
      ["password = foo.bar(1)", "password = <已隐去>", ["foo.bar(1)"]],
      ["token = myfunc()", "token = <已隐去>", ["myfunc()"]],
    ])
    // 带逗号/空格的调用形态:值里的函数名不能保留,整体幂等
    for (const s of ["secret = compute(x,y)", "secret = compute(x, y)"]) {
      const out = maskConsultSecrets(s)
      expect(out, s).not.toContain("compute(x")
      expect(out, s).toContain(U)
      expect(maskConsultSecrets(out), "幂等:" + s).toBe(out)
    }
    // 同一段里 max_token 保留,真实凭据隐去
    const mixed = maskConsultSecrets("max_token: 2048\npassword=Abc(2024)")
    expect(mixed).toContain("max_token: 2048")
    expect(mixed).not.toContain("Abc(2024)")
    expect(mixed).toContain(U)
    expect(maskConsultSecrets(mixed)).toBe(mixed)
  })

  test("1D 守卫:已知安全表达式与 max_token(s)/maxToken(s) 保持原样", () => {
    const normal = [
      "max_token: 2048",
      "max_token=2048",
      "max_token = 4096",
      '{"max_token": 2048}',
      "maxToken: 2048",
      "maxTokens: 4096",
      "max_tokens: 2048",
      "token = get_token()",
      "token: get_token()",
      'api_key = os.getenv("X")',
      "password = get_password()",
      "secret = load_secret()",
      "api_key: process.env.OPENAI_API_KEY",
      "api_key = process.env.OPENAI_API_KEY",
      'token = os.environ["OPENAI_API_KEY"]',
      "token = os.environ.get('OPENAI_API_KEY')",
      "token = await get_token()",
      "token = (await get_token())",
      "token = (get_token())",
    ]
    for (const s of normal) {
      expect(maskConsultSecrets(s), "安全表达式被误伤:" + s).toBe(s)
      expect(maskConsultSecrets(maskConsultSecrets(s)), "幂等:" + s).toBe(s)
    }
  })
})

describe("阶段1 脱敏(1E 新正则超长串耗时)", () => {
  test("1E 超长连续字母/引号/键名/中文串耗时在线性范围,新规则结果正确且幂等", () => {
    const cases: [string, string, boolean][] = [
      ["a. 重复 20k", "a.".repeat(20000), false],
      ["a._ 重复 20k", "a._".repeat(20000), false],
      ["下划线 50k", "_".repeat(50000), false],
      ["大写 A 100k", "A".repeat(100000), false],
      ["A. 重复 20k", "A.".repeat(20000), false],
      ["_token 重复 10k", "_token ".repeat(10000), false],
      ["DBPassword=abc 重复 5k", "DBPassword=abc ".repeat(5000), true],
      ["5000 个闭合 token + 截断 password", '{"token":"abc",'.repeat(5000) + '"password":"hunter2pa', true],
      ["token 未闭合双引号+50k", 'token: "' + "a".repeat(50000), true],
      ["token 未闭合单引号+50k", "token: '" + "a".repeat(50000), true],
      ["token 未闭合转义引号+50k", 'token: \\"' + "a".repeat(50000), true],
      ['"a" 重复 20k', '"a"'.repeat(20000), false],
      ["密码：+中文 100k", "密码：" + "中".repeat(100000), false],
      ["密码：abc123+中文 100k", "密码：abc123" + "中".repeat(100000), true],
      ["账号密码：+用户输入 20k", "账号密码：" + "用户输入".repeat(20000), false],
      ["password=+A 100k", "password=" + "A".repeat(100000), true],
      ["password=+a( 重复 50k", "password=" + "a(".repeat(50000), true],
      ["Cookie JSON 长值", '{"Cookie":"a=b; ' + "x".repeat(50000) + '"}', true],
      ["Cookie 头长值", "Cookie: " + "a=b; ".repeat(10000), true],
    ]
    const limitMs = 1000
    for (const [name, input, masked] of cases) {
      const t0 = performance.now()
      const out = maskConsultSecrets(input)
      const elapsed = performance.now() - t0
      expect(elapsed, `${name} 耗时 ${elapsed.toFixed(1)}ms 超过 ${limitMs}ms`).toBeLessThan(limitMs)
      // 超长串只断言布尔结果,失败时不打印几十万字符
      if (masked) {
        expect(out.includes(U), name + " 未隐去").toBe(true)
        expect(out === input, name + " 应被隐去却原样返回").toBe(false)
      } else {
        expect(out === input, name + " 被误伤").toBe(true)
      }
      expect(maskConsultSecrets(out) === out, "幂等:" + name).toBe(true)
    }
    // 超长串上不仅耗时可接受,新规则也要给出正确结果、不误伤中文
    const trunc = maskConsultSecrets('{"token":"abc",'.repeat(5000) + '"password":"hunter2pa')
    expect(trunc.includes("hunter2pa"), "超长截断漏密码").toBe(false)
    expect(trunc.endsWith('"password":"<已隐去>'), "超长截断占位不对").toBe(true)
    const cnLong = "中".repeat(100000)
    expect(maskConsultSecrets("密码：" + cnLong) === "密码：" + cnLong, "中文长串被误伤").toBe(true)
    expect(maskConsultSecrets("密码：abc123" + cnLong) === "密码：<已隐去>" + cnLong, "中文长串 ASCII 前缀未隐去或未在中文处停止").toBe(true)
    const acctLong = "账号密码：" + "用户输入".repeat(20000)
    expect(maskConsultSecrets(acctLong) === acctLong, "账号密码中文长串被误伤").toBe(true)
    expect(maskConsultSecrets("DBPassword=abc ".repeat(5000)).includes("=abc"), "DBPassword 长串漏脱敏").toBe(false)
    expect(maskConsultSecrets("password=" + "A".repeat(100000)) === "password=<已隐去>", "password 超长 ASCII 值").toBe(true)
    expect(maskConsultSecrets("password=" + "a(".repeat(50000)) === "password=<已隐去>", "password=a( 长串应隐去").toBe(true)
    expect(maskConsultSecrets('{"Cookie":"a=b; ' + "x".repeat(50000) + '"}') === '{"Cookie":"<已隐去>"}', "Cookie JSON 长串应整值隐去").toBe(true)
    expect(maskConsultSecrets("Cookie: " + "a=b; ".repeat(10000)) === "Cookie: <已隐去>", "Cookie 头长串应整值隐去").toBe(true)
    for (const longTail of ['token: "' + "a".repeat(50000), "token: '" + "a".repeat(50000), 'token: \\"' + "a".repeat(50000)]) {
      expect(maskConsultSecrets(longTail).includes("a".repeat(64)), "未闭合引号长串漏明文").toBe(false)
    }
  }, 60000)
})

// 追加:阶段 1 遗留问题 1-4 的失败复现测试(只改测试,不改生产代码)。
// 1F 中文引号/括号包裹的密码;1G 大小写混写键名;1H 转义引号结尾反斜杠;1I 正则回溯耗时。
function expectMaskedTwiceCases(cases: [string, string, string[]][]) {
  for (const [inp, want, secrets] of cases) {
    const once = maskConsultSecrets(inp)
    for (const s of secrets) expect(once, "明文泄漏:" + inp).not.toContain(s)
    expect(once, inp).toBe(want)
    const twice = maskConsultSecrets(once)
    expect(twice, "两次脱敏结果:" + inp).toBe(once)
    expect(twice, "两次脱敏应等于期望:" + inp).toBe(want)
  }
}

describe("阶段1 脱敏(1F 问题1 中文引号/括号包裹的密码)", () => {
  test("1F 失败:中文引号/括号包裹的 ASCII 密码隐去内部并保留外层符号,幂等", () => {
    const cases: [string, string, string[]][] = [
      ["密码：“Abc123456”", "密码：“<已隐去>”", ["Abc123456"]],
      ["password：“hunter2”", "password：“<已隐去>”", ["hunter2"]],
    ]
    for (const [open, close] of [
      ["「", "」"],
      ["『", "』"],
      ["【", "】"],
      ["《", "》"],
      ["（", "）"],
      ["‘", "’"],
    ]) {
      cases.push([`密码：${open}Abc123456${close}`, `密码：${open}<已隐去>${close}`, ["Abc123456"]])
      cases.push([`password：${open}hunter2${close}`, `password：${open}<已隐去>${close}`, ["hunter2"]])
    }
    expectMaskedTwiceCases(cases)
  })

  test("1F 守卫:中文说明、已是占位符的包裹值与 Abc！2024 已知限制保持现状", () => {
    for (const s of [
      "密码：请到设置页修改",
      "密码：“请到设置页修改”",
      "密码：「请到设置页修改」",
      "password：请到设置页修改",
      "password：“请到设置页修改”",
      "密码：“<已隐去>”",
      "密码：「<已隐去>」",
      "password：“<已隐去>”",
    ]) {
      expectUnchanged(s)
    }
    // 已知限制(已定取舍):值中间夹全角字符时只隐去前半段 ASCII,后半截保留,不误伤后续中文
    expect(maskConsultSecrets("密码：Abc！2024")).toBe("密码：<已隐去>！2024")
    expect(maskConsultSecrets("密码：<已隐去>！2024")).toBe("密码：<已隐去>！2024")
  })
})

describe("阶段1 脱敏(1G 问题2 大小写混写键名)", () => {
  test("1G 失败:APIkey/DBpassword/BOTtoken/QQtoken/APPsecret 等混写键名均脱敏,幂等", () => {
    expectMaskedTwiceCases([
      ['{"APIkey":"abc123def"}', '{"APIkey":"<已隐去>"}', ["abc123def"]],
      ["APIkey：abc123def", "APIkey：<已隐去>", ["abc123def"]],
      ["DBpassword: abc123def", "DBpassword: <已隐去>", ["abc123def"]],
      ["BOTtoken: abc123def", "BOTtoken: <已隐去>", ["abc123def"]],
      ["QQtoken: abc123def", "QQtoken: <已隐去>", ["abc123def"]],
      ["APPsecret: abc123def", "APPsecret: <已隐去>", ["abc123def"]],
      ['{"DBpassword":"abc123def"}', '{"DBpassword":"<已隐去>"}', ["abc123def"]],
      ['{"BOTtoken":"abc123def"}', '{"BOTtoken":"<已隐去>"}', ["abc123def"]],
      ['{"QQtoken":"abc123def"}', '{"QQtoken":"<已隐去>"}', ["abc123def"]],
      ['{"APPsecret":"abc123def"}', '{"APPsecret":"<已隐去>"}', ["abc123def"]],
    ])
  })

  test("1G 守卫:既有混写敏感键不退化,monkey/tokenizer/max_tokens/token_count 不误伤", () => {
    expectMaskedCases([
      ["DBPassword=fakeDbPw123", "DBPassword=<已隐去>", ["fakeDbPw123"]],
      ['{"DBPassword":"fakeDbPw123"}', '{"DBPassword":"<已隐去>"}', ["fakeDbPw123"]],
      ["GHToken=fakeGhTok123", "GHToken=<已隐去>", ["fakeGhTok123"]],
      ['{"GHToken":"fakeGhTok123"}', '{"GHToken":"<已隐去>"}', ["fakeGhTok123"]],
      ["OAuthToken=fakeOAuthTok123", "OAuthToken=<已隐去>", ["fakeOAuthTok123"]],
      ['{"OAuthToken":"fakeOAuthTok123"}', '{"OAuthToken":"<已隐去>"}', ["fakeOAuthTok123"]],
      ['self._token = "fakeTok123"', 'self._token = "<已隐去>"', ["fakeTok123"]],
      ["_authToken=fakeAuthTok123", "_authToken=<已隐去>", ["fakeAuthTok123"]],
    ])
    for (const s of [
      "monkey: abc123def",
      "monkey = abc123def",
      '{"monkey":"abc123def"}',
      "tokenizer: abc123def",
      '{"tokenizer":"abc123def"}',
      "max_tokens: 2048",
      "max_tokens=2048",
      '{"max_tokens": 2048}',
      "maxToken: 2048",
      "maxTokens: 4096",
      "token_count: 123",
      "token_count = 123",
      '{"token_count": 123}',
    ]) {
      expectUnchanged(s)
    }
  })

  test("1G 守卫(复核回归):全大写非敏感键后紧跟敏感 k=v 不被整段吞掉,仍脱敏且幂等", () => {
    expectMaskedTwiceCases([
      ["MYTOKEN: password=abc123", "MYTOKEN: password=<已隐去>", ["abc123"]],
      ["MYTOKEN=password=abc123", "MYTOKEN=password=<已隐去>", ["abc123"]],
      ['{"MYTOKEN":"password: abc123"}', '{"MYTOKEN":"password: <已隐去>"}', ["abc123"]],
      ['MYTOKEN: "token=abc123"', 'MYTOKEN: "token=<已隐去>"', ["abc123"]],
      ["DBPASSWORD: password=abc123", "DBPASSWORD: password=<已隐去>", ["abc123"]],
      ["USERPASSWORD: token=abc123", "USERPASSWORD: token=<已隐去>", ["abc123"]],
      ["MYSECRET: api_key=abc123", "MYSECRET: api_key=<已隐去>", ["abc123"]],
      ["XAPIKEY: password=abc123", "XAPIKEY: password=<已隐去>", ["abc123"]],
    ])
  })

  test("1G 守卫(复核回归2):全大写前缀+驼峰关键字的非敏感键后紧跟敏感 k=v 不被整段吞掉,仍脱敏且幂等", () => {
    expectMaskedTwiceCases([
      ["MYapiKey: password=abc123", "MYapiKey: password=<已隐去>", ["abc123"]],
      ["OPENAIapiKey: token=abc123", "OPENAIapiKey: token=<已隐去>", ["abc123"]],
      ['{"MYapiKey":"password=abc123"}', '{"MYapiKey":"password=<已隐去>"}', ["abc123"]],
      ['{"OPENAIapiKey":"token=abc123"}', '{"OPENAIapiKey":"token=<已隐去>"}', ["abc123"]],
      ['MYapiKey: "password: abc123"', 'MYapiKey: "password: <已隐去>"', ["abc123"]],
      ["MYapiKey=password=abc123", "MYapiKey=password=<已隐去>", ["abc123"]],
      ["MYapiKey：password=abc123", "MYapiKey：password=<已隐去>", ["abc123"]],
      ["MAXtoken: password=abc123", "MAXtoken: password=<已隐去>", ["abc123"]],
      ["DBapiKey: token=abc123", "DBapiKey: token=<已隐去>", ["abc123"]],
      ["MYsessionId: password=abc123", "MYsessionId: password=<已隐去>", ["abc123"]],
      ["APIprivateKey: password=abc123", "APIprivateKey: password=<已隐去>", ["abc123"]],
      ["MYaccessKey: token=abc123", "MYaccessKey: token=<已隐去>", ["abc123"]],
      ["MYsessData: token=abc123", "MYsessData: token=<已隐去>", ["abc123"]],
      ["XapiKey: token=abc123", "XapiKey: token=<已隐去>", ["abc123"]],
      ["GITHUBapiKey: token=abc123", "GITHUBapiKey: token=<已隐去>", ["abc123"]],
      ["MAXsessionId: password=abc123", "MAXsessionId: password=<已隐去>", ["abc123"]],
    ])
  })
})

describe("阶段1 脱敏(1H 问题3 转义引号结尾反斜杠)", () => {
  test("1H 失败:双引号/单引号转义分支结尾补回原来的反斜杠,幂等", () => {
    expectMaskedCases([
      ['密码：\\"abc\\"', '密码：\\"<已隐去>\\"', ["abc"]],
      ['password：\\"abc\\"', 'password：\\"<已隐去>\\"', ["abc"]],
      ["密码：\\'abc\\'", "密码：\\'<已隐去>\\'", ["abc"]],
      ["password：\\'abc\\'", "password：\\'<已隐去>\\'", ["abc"]],
    ])
  })
})

describe("阶段1 脱敏(1I 问题4 正则回溯耗时)", () => {
  test("1I 失败:password= 后接 5 万个 ( 耗时在线性范围,输出正确且幂等", () => {
    const input = "password=" + "(".repeat(50000)
    const limitMs = 2000
    const t0 = performance.now()
    const out = maskConsultSecrets(input)
    const elapsed = performance.now() - t0
    expect(elapsed, `5 万个 ( 耗时 ${elapsed.toFixed(1)}ms 超过 ${limitMs}ms`).toBeLessThan(limitMs)
    expect(out).toBe("password=<已隐去>")
    expect(maskConsultSecrets(out), "幂等:5 万个 (").toBe(out)
  }, 30000)

  test("1I 守卫:原有放行的安全表达式照旧放行,非白名单调用仍隐去", () => {
    for (const s of [
      "token = get_token()",
      "token = (get_token())",
      "token = ((get_token()))",
      "token = await get_token()",
      "token = (await get_token())",
      "token = ((await get_token()))",
      "token = (await (get_token()))",
      "password = (get_password())",
      "secret = (load_secret())",
      'api_key = (os.getenv("X"))',
      "token = (os.environ.get('OPENAI_API_KEY'))",
      "token = (os.environ['OPENAI_API_KEY'])",
      "api_key = (process.env.OPENAI_API_KEY)",
      'token = ((os.getenv("X")))',
    ]) {
      expectUnchanged(s)
    }
    expectMaskedCases([
      ["password = (Abc(2024))", "password = <已隐去>", ["Abc(2024)"]],
      ["password = ((fetch(url)))", "password = <已隐去>", ["fetch(url)"]],
      ["token = ((input()))", "token = <已隐去>", ["input()"]],
    ])
  })

  test("1I 守卫(复核性能常数):长全大写串+敏感关键字+值耗时在线性范围,输出正确且幂等", () => {
    const input = "A".repeat(100000) + "token=x"
    const want = "A".repeat(100000) + "token=<已隐去>"
    const limitMs = 1000
    const t0 = performance.now()
    const out = maskConsultSecrets(input)
    const elapsed = performance.now() - t0
    expect(elapsed, `10 万个 A + token=x 耗时 ${elapsed.toFixed(1)}ms 超过 ${limitMs}ms`).toBeLessThan(limitMs)
    expect(out).toBe(want)
    expect(maskConsultSecrets(out), "幂等:长全大写串+token").toBe(out)
  }, 30000)
})
