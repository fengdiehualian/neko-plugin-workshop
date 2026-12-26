import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { expectedSha256, verifyUpdateIntegrity, isLocalUpdateFeed, isOtherPlatformAsset, pickReleaseAsset, planUpdateTarget,
  volumeSet, wholeOfVolumes, concatFiles, freeDiskBytes, volumeMergeSpaceProblem, manifestMismatch, SETUP_EXE_NAME,
  SLIM_UPDATE_NAME } from "../wb-agent-lib.mjs"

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

// 纵深防御:资产里的校验值只认这次真的会下载的那一份,挑法和 resolveReleaseSources 是同一套(pickReleaseAsset)。
// studio 的两个通道传进来的资产列表本来就只有选中的那一个(GitHub 只留 pickReleaseAsset 选中的;码云是选中的那一个,
// 或者没有单文件时的分卷),所以这不是现在的故障点;防的是「哪天有人把整份资产列表原样传进来」—— Linux 的包带着校验值
// 排在前面时,不能拿它的哈希去和签名清单比。下面 (a)(b)(c) 是调用处的三种真实形状:新结果必须与改之前逐字相同,不更严也不更松
describe("expectedSha256:资产里的校验值只认这次真的会下载的那一份", () => {
  type Src = { source?: string; version?: string; notes: string; assets: Array<{ name?: string; url?: string; size?: number; digest?: string; sha256?: string }> }
  /** 改之前的写法(按顺序取第一个带校验值的资产,再退回正文),留在用例里当对照 */
  const before = (src: Src | null) => {
    for (const a of (src && src.assets) || []) {
      for (const raw of [a && a.digest, a && a.sha256]) {
        const m = String(raw || "").match(/([0-9a-f]{64})/i)
        if (m) return m[1].toLowerCase()
      }
    }
    const m = String((src && src.notes) || "").match(/SHA256[^0-9a-f]{0,16}([0-9a-f]{64})/i)
    return m ? m[1].toLowerCase() : ""
  }
  const setup = (digest: string) => ({ name: "N.E.K.O.PluginWorkshop-Setup.exe", url: "u", size: 71670272, digest })
  /** 发布说明里的「## 校验」段(大写 hex + 反引号),和真实发布一个样子 */
  const NOTES = "更新内容\n\n## 校验\n\n- 大小:71,670,272 字节\n- SHA256:`" + HEX.toUpperCase() + "`\n"

  test("(a) 资产带 digest(GitHub 通道的形状):核对用的就是它的 digest;和签名清单对不上照样拒", () => {
    const src: Src = { source: "github", version: "1.3.0", assets: [setup("sha256:" + HEX)], notes: NOTES.replace(HEX.toUpperCase(), OTHER) }
    expect(expectedSha256(src)).toBe(HEX)
    expect(expectedSha256(src)).toBe(before(src))
    expect(verifyUpdateIntegrity(src, HEX).ok).toBe(true)
    expect(verifyUpdateIntegrity(src, OTHER).ok).toBe(false)
    const two = [src, { ...src, source: "gitee" }]
    expect(planUpdateTarget(two, { sha: HEX }).ok).toBe(true)
    expect(planUpdateTarget(two, { sha: OTHER }).ok).toBe(false)
  })

  test("(b) 资产不带 digest(码云通道的形状)、正文里有 SHA256:退回正文的「## 校验」段;分卷也一样", () => {
    const src: Src = { source: "gitee", version: "1.3.0", assets: [setup("")], notes: NOTES }
    expect(expectedSha256(src)).toBe(HEX)
    expect(expectedSha256(src)).toBe(before(src))
    expect(verifyUpdateIntegrity(src, HEX).ok).toBe(true)
    expect(verifyUpdateIntegrity(src, OTHER).ok).toBe(false)
    const parts: Src = { source: "gitee", version: "1.3.0", notes: NOTES, assets: [
      { name: "N.E.K.O.PluginWorkshop-Setup.exe.part1", url: "u", size: 1, digest: "" },
      { name: "N.E.K.O.PluginWorkshop-Setup.exe.part2", url: "u", size: 1, digest: "" },
    ] }
    expect(expectedSha256(parts)).toBe(HEX)
    expect(expectedSha256(parts)).toBe(before(parts))
  })

  test("(c) 资产不带 digest、正文里也没有:给空串 → 有签名清单就按清单核对,没有就拒装(不是静默跳过)", () => {
    const src: Src = { source: "gitee", version: "1.3.0", assets: [setup("")], notes: "本版修复若干问题" }
    expect(expectedSha256(src)).toBe("")
    expect(expectedSha256(src)).toBe(before(src))
    // 有验签过的清单:按清单的哈希核对下载下来的包
    expect(verifyUpdateIntegrity(src, HEX, HEX).ok).toBe(true)
    expect(verifyUpdateIntegrity(src, OTHER, HEX).ok).toBe(false)
    const two = [src, { ...src, source: "github" }]
    const withManifest = planUpdateTarget(two, { sha: HEX }) as { ok: boolean; sha: string; trustRoot: string }
    expect(withManifest.ok).toBe(true)
    expect(withManifest.sha).toBe(HEX)
    expect(withManifest.trustRoot).toBe("manifest")
    // 没有清单:单渠道直接拒;两个渠道说法一致可以走到下载,但下完拿不到校验值,照样不装
    expect(planUpdateTarget([src], {}).ok).toBe(false)
    const noManifest = planUpdateTarget(two, {}) as { ok: boolean; sha: string; trustRoot: string }
    expect(noManifest.ok).toBe(true)
    expect(noManifest.sha).toBe("")
    const refuse = verifyUpdateIntegrity(src, HEX, noManifest.sha)
    expect(refuse.ok).toBe(false)
    expect(refuse.reason).toContain("没有登记校验值")
  })

  test("防的是这种形状:整份资产列表原样传进来,Linux 的 tar.gz 带着校验值排在最前面 —— 取的仍是 Setup.exe 的", () => {
    const assets = [
      { name: "N.E.K.O.PluginWorkshop-1.3.0-linux-x64.tar.gz", url: "u", size: 1, digest: "sha256:" + OTHER },
      { name: "N.E.K.O.PluginWorkshop-Setup-1.3.0.exe", url: "u", size: 1, digest: "sha256:" + HEX },
    ]
    expect(expectedSha256({ assets, notes: "" })).toBe(HEX)
    expect(before({ assets, notes: "" })).toBe(OTHER) // 改之前拿的是排在前面的 Linux 包的哈希
    const sources: Src[] = [
      { source: "github", version: "1.3.0", notes: "", assets },
      { source: "gitee", version: "1.3.0", notes: "", assets },
    ]
    const p = planUpdateTarget(sources, { sha: HEX }) as { ok: boolean; sha: string; channels: string[]; reason: string }
    expect(p.ok, p.reason).toBe(true)
    expect(p.sha).toBe(HEX)
    expect(p.channels).toEqual(["github", "gitee"])
  })

  test("v1.2.94:瘦身源(首资产是 N.E.K.O.Workbench-Update.zip)不回退正文;发布页上多了瘦身包,老挑法仍选 Setup.exe", () => {
    const slim = { name: SLIM_UPDATE_NAME, url: "u", size: 41000000, digest: "" }
    expect(expectedSha256({ source: "gitee", version: "1.4.0", assets: [slim], notes: NOTES })).toBe("")
    expect(expectedSha256({ source: "github", version: "1.4.0", assets: [{ ...slim, digest: "sha256:" + OTHER }], notes: NOTES })).toBe(OTHER)
    // 老挑法(v1.2.84–v1.2.93 原样)与 pickReleaseAsset 都不选瘦身包
    const assets = [slim, { name: SETUP_EXE_NAME, url: "u", size: 1, digest: "sha256:" + HEX }]
    const oldPick = (xs: typeof assets) => xs.find((a) => /\.zip$/i.test(a.name) && /payload|setup|workshop/i.test(a.name)) || xs.find((a) => /\.exe$/i.test(a.name))
    expect(oldPick(assets)?.name).toBe(SETUP_EXE_NAME)
    expect(pickReleaseAsset(assets)?.name).toBe(SETUP_EXE_NAME)
    expect(oldPick([slim])).toBeUndefined()
    expect(pickReleaseAsset([slim])).toBeUndefined()
  })

  test("挑不出目标资产时(分卷、没有名字的自制源)照老规矩:本平台的资产里谁带校验值用谁;只有别的平台的资产带校验值就不认它", () => {
    expect(expectedSha256({ assets: [{ name: "a.part1" }, { name: "a.part2", sha256: HEX }], notes: "" })).toBe(HEX)
    expect(expectedSha256({ assets: [{ digest: "sha256:" + HEX }], notes: "" })).toBe(HEX)
    const linuxOnly = [{ name: "N.E.K.O.PluginWorkshop-1.3.0-linux-x64.tar.gz", url: "u", size: 1, digest: "sha256:" + OTHER }]
    expect(expectedSha256({ assets: linuxOnly, notes: NOTES })).toBe(HEX)
    expect(expectedSha256({ assets: linuxOnly, notes: "没有校验信息" })).toBe("")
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
  test("源没给校验值 → 拒绝(不是静默跳过),拒绝原因按平台出", () => {
    const r = verifyUpdateIntegrity({ assets: [], notes: "没有校验信息" }, HEX)
    expect(r.ok).toBe(false)
    expect(r.want).toBe("")
    expect(r.reason).toContain("没有登记校验值")
    if (process.platform === "win32") {
      expect(r.reason).toContain("手动")
    } else {
      expect(r.reason).toContain("暂停更新")
      expect(r.reason).toContain("无需下载或安装更新")
      expect(r.reason).not.toContain("手动下载")
      expect(r.reason).not.toContain("请到发布页")
    }
  })
  test("拒绝原因按平台出:Windows 引导到发布页下载 setup.exe 双击安装;别的平台(Linux 版已暂停更新)只告知暂停更新、不引导下载", () => {
    const r = verifyUpdateIntegrity({ assets: [], notes: "没有校验信息" }, HEX)
    if (process.platform === "win32") {
      expect(r.reason).toBe("更新包没有登记校验值(SHA256),为安全起见不自动安装:请到发布页手动下载 setup.exe 双击安装")
      expect(r.reason).not.toContain("解压覆盖")
    } else {
      expect(r.reason).toBe("更新包没有登记校验值(SHA256),为安全起见不自动安装;Linux 版已暂停更新,当前版本可以照常使用,无需下载或安装更新")
      expect(r.reason).toContain("Linux 版已暂停更新")
      expect(r.reason).toContain("无需下载或安装更新")
      expect(r.reason).not.toContain("请到发布页")
      expect(r.reason).not.toContain("解压覆盖")
      expect(r.reason).not.toContain("setup.exe")
      expect(r.reason).not.toContain("双击")
      expect(r.reason).not.toContain("手动下载")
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
  test("拒绝以 127. 开头的公网域名(只有纯 IPv4 的 127/8 才是回环)", () => {
    for (const u of [
      "http://127.evil.com/feed.json",
      "http://127.0.0.1.evil.com/feed.json",
      "https://127.0.1.2.3.nip.io/feed.json",
      "http://127.evil.com:5199/feed.json",
      "http://127.0.0.1.nip.io/feed.json",
      "http://127.0.0.256/feed.json",
    ]) {
      expect(isLocalUpdateFeed(u), u).toBe(false)
    }
    // 边界:127/8 里的合法点分四段仍接受
    for (const u of ["http://127.0.0.1/feed.json", "http://127.255.255.254:8080/feed.json"]) {
      expect(isLocalUpdateFeed(u), u).toBe(true)
    }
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
    // 拆分 #23:更新逻辑搬到了 src/studio/update.mjs
    const src = readFileSync(join(ROOT, "src", "studio", "update.mjs"), "utf8")
    const resolve = src.slice(src.indexOf("async function resolveReleaseSources"), src.indexOf("async function manifestTrust"))
    expect(resolve.length, "resolveReleaseSources 不见了").toBeGreaterThan(0)
    expect(resolve).toContain("const asset = pickReleaseAsset(j.assets || [])")
    expect(resolve).toContain("!isOtherPlatformAsset(a.name)")
    expect(resolve).toContain("const single = pickReleaseAsset(assets)")
    // 「zip 优先」的老写法不许再在 studio 里留一份(留了就等于绕过了过滤);挑法只在 pickReleaseAsset 里
    expect(resolve).not.toContain("/payload|setup|workshop/i.test(a.name)")
  })
})

// 码云单个附件有上限(100 MB),v1.2.89 起的安装包放不进去:v1.2.90 起码云上放 Setup.exe 的分卷(.part1、.part2 …),
// 客户端下齐、按卷号拼回整包,再拿签名清单核对。卷名的写法与安装器插件认的是同一个(插件靠它从码云分卷首装)。
describe("码云分卷(v1.2.90 起):认卷、拼包", () => {
  const NAME = "N.E.K.O.PluginWorkshop-Setup.exe"
  const part = (no: number, size: number | null = null) => ({ name: NAME + ".part" + no, url: "u" + no, size })
  const names = (vols: ReturnType<typeof volumeSet>) => (vols || []).map((a) => a.name)

  test("卷号从 1 起连续才算一组:按卷号排好返回,接口给的顺序乱、卷号是两位数也排得对", () => {
    expect(SETUP_EXE_NAME).toBe(NAME)
    expect(names(volumeSet([part(3), part(1), part(2)], NAME))).toEqual([1, 2, 3].map((n) => NAME + ".part" + n))
    // 按数值排,不是按字符串排(part10 排在 part9 后面);十二卷打乱了给
    const twelve = Array.from({ length: 12 }, (_, i) => part(i + 1)).reverse()
    expect(names(volumeSet(twelve, NAME))).toEqual(Array.from({ length: 12 }, (_, i) => NAME + ".part" + (i + 1)))
    // 乱序给进来时,体积也跟着各自的卷走
    expect(volumeSet([part(2, 20), part(1, 10)], NAME)?.map((a) => a.size)).toEqual([10, 20])
  })

  test("少一卷、跳号、不从 1 起、多出一卷、重名(part1 与 part01)、只有一卷:都认不出(null)", () => {
    expect(volumeSet([part(1), part(3)], NAME)).toBeNull()
    expect(volumeSet([part(2), part(3)], NAME)).toBeNull()
    expect(volumeSet([part(1), part(2), part(4)], NAME)).toBeNull()
    expect(volumeSet([part(0), part(1), part(2)], NAME)).toBeNull()
    expect(volumeSet([{ name: NAME + ".part01" }, part(1), part(2)], NAME)).toBeNull()
    expect(volumeSet([part(1), part(1)], NAME)).toBeNull()
    expect(volumeSet([part(1)], NAME)).toBeNull()
    expect(volumeSet([], NAME)).toBeNull()
    expect(volumeSet(undefined, NAME)).toBeNull()
    expect(volumeSet([part(1), part(2)], "")).toBeNull()
  })

  test("只认这个整包名的卷:整包自己、别的包的分卷、名字前面多东西的、卷号后面还有字的,都不算", () => {
    const others = [
      { name: NAME, url: "u" }, { name: "NEKO-runtimes-win-x64.zip.part1", url: "u" }, { name: "NEKO-runtimes-win-x64.zip.part2", url: "u" },
      { name: "x" + NAME + ".part1", url: "u" }, { name: NAME + ".part1.bak", url: "u" }, { name: NAME + ".part1 ", url: "u" },
      { name: NAME + ".Part2", url: "u" }, { name: NAME + ".part", url: "u" }, { name: undefined, url: "u" }, null,
    ]
    expect(volumeSet(others, NAME)).toBeNull()
    // 混在一堆别的资产里也挑得出来
    expect(names(volumeSet([{ name: NAME + "-Manifest-volumes.json" }, part(2), { name: NAME }, part(1)], NAME))).toEqual([NAME + ".part1", NAME + ".part2"])
  })

  test("wholeOfVolumes:各卷体积都有就合计;有一卷没报体积(码云 latest 的常态)合计就不可信,记 0", () => {
    expect(wholeOfVolumes([part(1, 30), part(2, 20), part(3, 10)], NAME)).toEqual({ name: NAME, size: 60 })
    expect(wholeOfVolumes([part(1, 30), part(2, null)], NAME)).toEqual({ name: NAME, size: 0 })
    expect(wholeOfVolumes([part(1, 30), part(2, 0)], NAME).size).toBe(0)
    expect(wholeOfVolumes([], NAME).size).toBe(0)
    expect(wholeOfVolumes(undefined, NAME).size).toBe(0)
  })

  test("concatFiles:按顺序拼回去,字节与 SHA256 都等于原文件(空卷也在内)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "neko_vols_"))
    try {
      const whole = Buffer.concat([Buffer.from("MZ"), Buffer.from({ length: 300000 }, (_, i) => (i * 7 + 3) % 256)])
      const cuts = [0, 123456, 123456, 300002] // 第二卷是空的
      const parts = []
      for (let i = 0; i < 3; i++) {
        const p = join(dir, "p" + i)
        writeFileSync(p, whole.subarray(cuts[i], cuts[i + 1]))
        parts.push(p)
      }
      const out = join(dir, "whole.bin")
      await concatFiles(parts, out)
      const got = readFileSync(out)
      expect(got.equals(whole)).toBe(true)
      expect(createHash("sha256").update(got).digest("hex")).toBe(createHash("sha256").update(whole).digest("hex"))
      // 顺序反了拼出来的就不是原文件(所以进候选前必须按卷号排好)
      const wrong = join(dir, "wrong.bin")
      await concatFiles([parts[2], parts[1], parts[0]], wrong)
      expect(readFileSync(wrong).equals(whole)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })

  test("concatFiles:目标不可写(写流异步 error)时 Promise 拒绝,不挂起;源读不到也拒绝", async () => {
    const dir = mkdtempSync(join(tmpdir(), "neko_vols_err_"))
    try {
      const p = join(dir, "p0")
      writeFileSync(p, "MZdata")
      // 目标是已存在的目录:createWriteStream 异步发 error(Windows EPERM/EISDIR,POSIX EISDIR)
      const targetDir = join(dir, "outdir")
      mkdirSync(targetDir)
      let err: unknown = null
      try { await concatFiles([p], targetDir) } catch (e) { err = e }
      expect(err, "写流报错必须让 concatFiles 拒绝").toBeTruthy()
      let err2: unknown = null
      try { await concatFiles([join(dir, "no-such-part")], join(dir, "out.bin")) } catch (e) { err2 = e }
      expect(err2, "源读不到也要拒绝").toBeTruthy()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 30000)

  test("freeDiskBytes / volumeMergeSpaceProblem:合并前按 2 倍包体检查空间(约 460MB + 解包),不够给人话,查不出来不拦", () => {
    expect(freeDiskBytes(tmpdir())).toBeGreaterThan(0)
    expect(freeDiskBytes(tmpdir(), {})).toBe(-1)
    expect(freeDiskBytes(tmpdir(), { statfsSync: () => { throw new Error("no statfs") } })).toBe(-1)
    expect(freeDiskBytes("/", { statfsSync: () => ({ bavail: 1000, bsize: 4096, bfree: 50 }) })).toBe(4096000)
    expect(freeDiskBytes("/", { statfsSync: () => ({ bfree: 10, frsize: 512 }) })).toBe(5120)
    const MB = 1024 * 1024
    expect(volumeMergeSpaceProblem(230 * MB, 460 * MB)).toBe("")
    const bad = volumeMergeSpaceProblem(230 * MB, 460 * MB - 1)
    expect(bad).toContain("磁盘空间不足")
    expect(bad).toContain("460.0 MB")
    expect(bad).toContain("清理磁盘")
    expect(volumeMergeSpaceProblem(0, 0)).toBe("")
    expect(volumeMergeSpaceProblem(100, -1)).toBe("")
  })

  test("manifestMismatch:没问题时给空串;没有结论可看也一样(调用方只在核不上时才问它)", () => {
    expect(manifestMismatch({}, { ok: true })).toBe("")
    expect(manifestMismatch({ whole: { name: NAME } }, { ok: true, code: "size" })).toBe("")
    expect(manifestMismatch({ whole: { name: NAME } }, null)).toBe("")
    expect(manifestMismatch({ whole: { name: NAME } }, { ok: false, fatal: true, code: "size" })).toBe("drop")
  })

  test("studio 侧接上了(源码断言,wb-studio.mjs 不能 import):认卷、找分卷清单、按整包核清单、对不上就不用这个通道、拼接", () => {
    const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
    // 拆分 #23:更新逻辑搬到了 src/studio/update.mjs
    const src = readFileSync(join(ROOT, "src", "studio", "update.mjs"), "utf8")
    const between = (a: string, b: string) => src.slice(src.indexOf(a), src.indexOf(b))
    const resolve = between("async function resolveReleaseSources", "async function manifestTrust")
    expect(resolve.length).toBeGreaterThan(0)
    expect(resolve).toContain("const single = pickReleaseAsset(assets)")
    // 整包放得下用整包;放不下认 Setup.exe 的分卷;老写法(把 .partN 原样当候选、不核是不是连续的一组)不许再回来
    expect(resolve).toContain("const vols = single ? null : volumeSet(all, SETUP_EXE_NAME)")
    expect(resolve).toContain("const list = single ? [single] : vols || []")
    expect(resolve).toContain("whole: wholeOfVolumes(list, SETUP_EXE_NAME)")
    expect(resolve).toContain("a.name === UPDATE_TRUST.volumeManifestAsset")
    expect(resolve).not.toMatch(/\.part\(\\d\+\)\/\)\[1\]/)
    // v1.2.94:程序更新包(瘦身包)按精确名单独成 slim 轨道,清单对码云也认分卷清单名(带分卷的发行版上没有标准名清单)
    expect(resolve).toContain("UPDATE_TRUST.slimAsset || SLIM_UPDATE_NAME")
    expect(resolve).toContain('track: "slim"')
    expect(resolve).toContain("whole: { name: a.name, size: Number(a.size) || 0 }")
    expect(resolve).toContain("const slimMan = all.find((a) => a.name === UPDATE_TRUST.manifestAsset)")
    expect(resolve).toContain("all.find((a) => a.name === UPDATE_TRUST.volumeManifestAsset)")
    expect(resolve).toContain('track: "full"')
    const trust = between("async function manifestTrust", "function localExtrasProbe()")
    expect(trust).toContain("const whole = s.whole || (s.assets || [])[0] || {}")
    expect(trust).toContain('if (manifestMismatch(s, r) === "drop") s.unusable = r.reason')
    // 两条轨道分别汇总(不能把 slim/full 混在同一组里取首个 ok)
    expect(trust).toContain('const track = s.track === "slim" ? "slim" : "full"')
    expect(trust).toContain("tracks[track]")
    expect(trust).toContain("extras: r.manifest.extras")
    const check = between("async function checkUpdate", "function updateTotalBytes")
    expect(check).toContain("const usable = chosenSources")
    expect(check).toContain("const plan = planUpdateTarget(usable, trust)")
    expect(check).toContain("updateState.sources = usable")
    expect(check).toContain("slimInstallBlockers({ extras: slimTrust.extras }, localExtrasProbe())")
    expect(check).toContain("fullTrust.fatal")
    expect(check).toContain("slimTrust.fatal")
    expect(check).toContain("updateTracks = {")
    expect(check).not.toContain("只在 GitHub 发布")
    // slim 候选带 track/whole 形状(体积对不上时 manifestMismatch 才能按轨道 drop)
    expect(resolve).toContain("const slimSource = (source, version, notes, a, manifestUrl, inlineManifest) => ({")
    expect(check).toContain("s.track === \"slim\" && !s.unusable")
    const download = between("async function downloadFrom", "async function resumePendingUpdate")
    expect(download).toContain("await concatFiles(parts, exe)")
    expect(download).toContain("declared += await downloadOne(a.url, p, false)")
    // 合并前按 2 倍包体检查剩余空间(不够就抛,排在 concatFiles 之前)
    expect(download).toContain("volumeMergeSpaceProblem(updateState.total || declared, freeDiskBytes(UPDATE_DIR))")
    expect(download.indexOf("volumeMergeSpaceProblem")).toBeLessThan(download.indexOf("await concatFiles(parts, exe)"))
    // downloadOne 的写流挂了 error 监听,写失败会让 Promise 拒绝而不是挂起/崩掉
    const one = between("async function downloadOne", "async function probeSourceSpeed")
    expect(one).toContain('out.on("error"')
    expect(one).toContain("outFailed")
    expect(one).toContain("waitDrain()")
    expect(one).toContain("out.end((err)")
    // K22:失效 HTTP_PROXY 下下载也要像 fetchJSON / probeSourceSpeed 一样换 proxy:'' 重试,
    // 首次 fetch 放 try/catch + 连接/响应头超时(AbortController),取消信号贯穿读循环
    expect(one).toContain('for (const opt of [{}, { proxy: "" }])')
    expect(one).toContain("new AbortController()")
    expect(one).toContain("clearTimeout(headTimer)")
    expect(one).toContain("catch (e)")
    expect(one).toContain("下载连接超时")
    expect(one).toContain('new Error("已取消下载")')
    expect(one).toContain("cancelSignal.addEventListener")
    expect(one).toContain("if (!r.ok || !r.body)")
    // 新的首 fetch 必须在 try 里(旧代码是裸 await fetch,代理拒绝直接抛出去、不会走 proxy:'' 重试)
    const fetchAt = one.indexOf("await fetch(")
    const tryAt = one.indexOf("try {")
    expect(tryAt).toBeGreaterThan(0)
    expect(tryAt).toBeLessThan(fetchAt)
    // 安装链没起来时要接住那个 error 事件(不接的话工坊带着未捕获异常退出;分卷演练里撞到过)
    const apply = between("function scheduleApply(filePath, kind", "async function runUpdate()")
    expect(apply).toContain('child.on("error"')
    expect(apply).toContain("[wb-studio] 安装链没有启动:")
    // v1.2.94:瘦身包失败回退完整安装包 —— 只换用已验签清单的 full 顶层字段,并重置 trustSize/total/received
    const run = between("async function runUpdate()", "// 断点续装的武装")
    expect(run).toContain('updateTracks.chosen === "slim"')
    expect(run).toContain("const fullTracks = await manifestTrust(fullCands, target)")
    expect(run).toContain("const fullTrust = fullTracks.full")
    expect(run).toContain("updateState.trustSha = String(fullTrust.sha")
    expect(run).toContain("updateState.trustSize = Number(fullTrust.size")
    expect(run).toContain("updateState.received = 0")
    expect(run).toContain('updateState.kind = "exe"')
    expect(src).not.toContain("mergeParts")
  })
})
