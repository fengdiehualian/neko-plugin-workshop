import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { expectedSha256, verifyUpdateIntegrity, isLocalUpdateFeed, isOtherPlatformAsset, pickReleaseAsset } from "../wb-agent-lib.mjs"

// 对应 GitHub issue #6:自动更新必须校验包完整性,且不允许被环境变量指到远端「换包」
const HEX = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90"
const OTHER = "0f1e2d3c4b5a69780f1e2d3c4b5a69780f1e2d3c4b5a69780f1e2d3c4b5a6978"

describe("expectedSha256:从源里取发布时登记的校验值", () => {
  test("GitHub 资产 digest(sha256: 前缀)优先", () => {
    expect(expectedSha256({ assets: [{ digest: "sha256:" + HEX.toUpperCase() }], notes: "" })).toBe(HEX)
  })
  test("资产 sha256 字段(feed/自制源)", () => {
    expect(expectedSha256({ assets: [{ sha256: HEX }], notes: "" })).toBe(HEX)
  })
  test("发布说明正文的「## 校验」段(大写 hex + 反引号)", () => {
    const notes = "更新内容\n\n## 校验\n\n- 大小:71,670,272 字节\n- SHA256:`" + HEX.toUpperCase() + "`\n"
    expect(expectedSha256({ source: "gitee", assets: [{ name: "setup.exe", url: "u", size: 1 }], notes })).toBe(HEX)
  })
  test("正文里的中文冒号/无 markdown 也认", () => {
    expect(expectedSha256({ assets: [], notes: "SHA256：" + HEX })).toBe(HEX)
  })
  test("没有任何校验值 → 空串(调用方据此拒装)", () => {
    expect(expectedSha256({ assets: [{ name: "x.exe", url: "u" }], notes: "本版修复若干问题" })).toBe("")
  })
  test("正文只提到 SHA256 却没有 64 位串 → 空串", () => {
    expect(expectedSha256({ assets: [], notes: "SHA256:略" })).toBe("")
  })
})

describe("verifyUpdateIntegrity:缺校验值/不一致一律不许装", () => {
  const src = { assets: [{ digest: "sha256-" + HEX }], notes: "" }
  test("一致 → ok", () => {
    expect(verifyUpdateIntegrity(src, HEX).ok).toBe(true)
  })
  test("大小写不敏感", () => {
    expect(verifyUpdateIntegrity(src, HEX.toUpperCase()).ok).toBe(true)
  })
  test("不一致 → 拒绝,并把期望/实算都写进原因", () => {
    const r = verifyUpdateIntegrity(src, OTHER)
    expect(r.ok).toBe(false)
    expect(r.reason).toContain("校验不通过")
    expect(r.reason).toContain(HEX.slice(0, 12))
    expect(r.reason).toContain(OTHER.slice(0, 12))
  })
  test("源没给校验值 → 拒绝(不是静默跳过),并引导手动安装", () => {
    const r = verifyUpdateIntegrity({ assets: [], notes: "没有校验信息" }, HEX)
    expect(r.ok).toBe(false)
    expect(r.want).toBe("")
    expect(r.reason).toContain("没有登记校验值")
    expect(r.reason).toContain("手动")
  })
  test("引导手动安装的说法按平台出:Windows 是 setup.exe 双击安装,别的平台是下载压缩包解压覆盖", () => {
    const r = verifyUpdateIntegrity({ assets: [], notes: "没有校验信息" }, HEX)
    if (process.platform === "win32") {
      expect(r.reason).toBe("更新包没有登记校验值(SHA256),为安全起见不自动安装:请到发布页手动下载 setup.exe 双击安装")
      expect(r.reason).not.toContain("解压覆盖")
    } else {
      expect(r.reason).toContain("请到发布页手动下载新的压缩包,解压覆盖到工坊文件夹")
      expect(r.reason).not.toContain("setup.exe")
      expect(r.reason).not.toContain("双击")
    }
  })
  test("本地哈希算不出/被截短 → 拒绝", () => {
    expect(verifyUpdateIntegrity(src, "").ok).toBe(false)
    expect(verifyUpdateIntegrity(src, "zz").ok).toBe(false)
    expect(verifyUpdateIntegrity(src, HEX.slice(0, 63)).ok).toBe(false)
  })
  test("多资产分卷:任一带 digest 即可", () => {
    const r = verifyUpdateIntegrity({ assets: [{ name: "a.part1" }, { name: "a.part2", sha256: HEX }] }, HEX)
    expect(r.ok).toBe(true)
  })
})

describe("isLocalUpdateFeed:WB_UPDATE_FEED 只认本机源", () => {
  test("接受 file: 与回环地址", () => {
    for (const u of ["file:///C:/tmp/feed.json", "http://127.0.0.1:5199/feed.json", "http://localhost/feed.json", "http://[::1]:8080/feed.json", "http://127.0.0.42/feed.json"]) {
      expect(isLocalUpdateFeed(u)).toBe(true)
    }
  })
  test("拒绝公网源", () => {
    for (const u of ["https://evil.example.com/feed.json", "http://8.8.8.8/feed.json", "ftp://127.0.0.1/feed.json", ""]) {
      expect(isLocalUpdateFeed(u)).toBe(false)
    }
  })
  test("拒绝 userinfo 伪装成回环(http://127.0.0.1@evil.com)", () => {
    expect(isLocalUpdateFeed("http://127.0.0.1:80@evil.com/feed.json")).toBe(false)
    expect(isLocalUpdateFeed("http://localhost.evil.com/feed.json")).toBe(false)
  })
})

// Linux 版:同一个 release 以后会同时放 Windows 与 Linux 的包。客户端「zip 优先」,名字里带 workshop 的
// Linux zip 要是被选中,签名清单里的资产名就对不上 → 判「清单不可信」→ 现有 Windows 用户反而更新不了。
describe("pickReleaseAsset:别的平台/架构的包一律不选(资产选择加平台过滤)", () => {
  const asset = (name: string) => ({ name, url: "u", size: 1 })
  const FOREIGN = [
    "N.E.K.O.PluginWorkshop-linux-x64.tar.gz", "N.E.K.O.PluginWorkshop-payload-linux-x64.zip",
    "N.E.K.O.PluginWorkshop-darwin.zip", "Setup-macOS.zip", "payload-arm64.exe", "payload-aarch64.zip", "FOO-LINUX.zip",
  ]

  test("名字里带 linux / darwin / macos / arm64 / aarch64(不分大小写)的都算别的平台的包", () => {
    for (const n of FOREIGN) expect(isOtherPlatformAsset(n), "应判为别的平台:" + n).toBe(true)
    // arm64 的其它写法(arm64x)也算:正则认的是字样,不做分词
    expect(isOtherPlatformAsset("workshop-arm64x-setup.exe")).toBe(true)
    for (const n of ["N.E.K.O.PluginWorkshop-Setup.exe", "N.E.K.O.PluginWorkshop-payload.zip", "N.E.K.O.PluginWorkshop-Manifest.json",
      "payload.zip.part1"]) expect(isOtherPlatformAsset(n), "不该判为别的平台:" + n).toBe(false)
    for (const n of [undefined, null, "", 0]) expect(isOtherPlatformAsset(n)).toBe(false)
  })

  test("现状不变:优先绿色包 zip(名字含 payload/setup/workshop),没有 zip 再用自解压 exe", () => {
    expect(pickReleaseAsset([asset("N.E.K.O.PluginWorkshop-Setup.exe"), asset("N.E.K.O.PluginWorkshop-Manifest.json")])?.name)
      .toBe("N.E.K.O.PluginWorkshop-Setup.exe")
    expect(pickReleaseAsset([asset("N.E.K.O.PluginWorkshop-Setup.exe"), asset("N.E.K.O.PluginWorkshop-payload.zip")])?.name)
      .toBe("N.E.K.O.PluginWorkshop-payload.zip")
    expect(pickReleaseAsset([asset("N.E.K.O.PluginWorkshop-Setup.exe"), asset("whatever-setup.zip")])?.name).toBe("whatever-setup.zip")
    // 普通的 zip 不算更新包;清单也不是
    expect(pickReleaseAsset([asset("N.E.K.O.PluginWorkshop-Manifest.json"), asset("SourceCode.zip")])).toBeUndefined()
  })

  test("名字里带 workshop 的 Linux zip 排在最前面也不选它,照常选 Setup.exe", () => {
    const assets = [asset("N.E.K.O.PluginWorkshop-linux-x64.zip"), asset("N.E.K.O.PluginWorkshop-Setup.exe"), asset("N.E.K.O.PluginWorkshop-Manifest.json")]
    expect(pickReleaseAsset(assets)?.name).toBe("N.E.K.O.PluginWorkshop-Setup.exe")
    // 绿色包在:仍按「zip 优先」选 Windows 的那份,不选排在更前面的 Linux zip
    const both = [asset("N.E.K.O.PluginWorkshop-linux-x64.zip"), asset("N.E.K.O.PluginWorkshop-payload.zip")]
    expect(pickReleaseAsset(both)?.name).toBe("N.E.K.O.PluginWorkshop-payload.zip")
  })

  test("只有别的平台的包(exe 也一样)就一个都不选;空输入也是 undefined", () => {
    expect(pickReleaseAsset([asset("N.E.K.O.PluginWorkshop-linux-x64.tar.gz"), asset("N.E.K.O.PluginWorkshop-Setup-linux-arm64.exe")])).toBeUndefined()
    expect(pickReleaseAsset([asset("N.E.K.O.PluginWorkshop-Setup-darwin.exe")])).toBeUndefined()
    expect(pickReleaseAsset([])).toBeUndefined()
    expect(pickReleaseAsset(undefined)).toBeUndefined()
  })

  test("studio 侧两个通道都接上了:GitHub 走 pickReleaseAsset,码云的候选先过 isOtherPlatformAsset(源码断言,wb-studio.mjs 不能 import)", () => {
    const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
    const src = readFileSync(join(ROOT, "wb-studio.mjs"), "utf8")
    const resolve = src.slice(src.indexOf("async function resolveReleaseSources"), src.indexOf("async function manifestTrust"))
    expect(resolve.length, "resolveReleaseSources 不见了").toBeGreaterThan(0)
    expect(resolve).toContain("const asset = pickReleaseAsset(j.assets || [])")
    expect(resolve).toContain("!isOtherPlatformAsset(a.name)")
    expect(resolve).toContain("const single = pickReleaseAsset(assets)")
    // 「zip 优先」的老写法不许再在 studio 里留一份(留了就等于绕过了过滤);挑法只在 pickReleaseAsset 里
    expect(resolve).not.toContain("/payload|setup|workshop/i.test(a.name)")
  })
})
