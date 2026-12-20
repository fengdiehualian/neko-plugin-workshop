import { describe, expect, test } from "bun:test"
import { createPrivateKey, sign } from "node:crypto"
import { readFileSync } from "node:fs"
import { verifyUpdateManifest, planUpdateTarget, expectedSha256, cmpVersion, UPDATE_TRUST, manifestMismatch, wholeOfVolumes,
  slimInstallBlockers, SLIM_UPDATE_NAME, ENGINE_MIN_BYTES, pickReleaseAsset } from "../wb-agent-lib.mjs"

// 对应 GitHub issue #12:哈希与包同渠道 → 渠道被劫持就能一起换;
// 信任根改成内置公钥验签的清单,并要求多渠道互相印证。
const GOOD = JSON.parse(readFileSync(new URL("./fixtures/manifest-good.json", import.meta.url), "utf8"))
// 示范素材是用**独立测试钥匙**签的(issue #7):不能用生产私钥签测试内容
const TEST_PUB = readFileSync(new URL("./fixtures/test-pubkey.txt", import.meta.url), "utf8").trim()
const GOOD_SHA = JSON.parse(Buffer.from(GOOD.payload, "base64").toString("utf8")).sha256.toLowerCase()
const GOOD_VERSION = "v9.9.9"
const GOOD_ASSET = "N.E.K.O.PluginWorkshop-Setup.exe"
const GOOD_SIZE = 12345678
const okExpect = { version: GOOD_VERSION, asset: GOOD_ASSET, size: GOOD_SIZE }

const src = (o) => ({ source: "github", version: "1.2.63", notes: "", assets: [], ...o })

describe("verifyUpdateManifest:独立测试钥匙签的素材", () => {
  test("测试公钥验得过", () => {
    const r = verifyUpdateManifest(GOOD, okExpect, TEST_PUB)
    expect(r.ok).toBe(true)
    expect(r.manifest.sha256).toBe(GOOD_SHA)
  })
  test("生产公钥验不过测试素材(证明素材不是生产签名,issue #7)", () => {
    const r = verifyUpdateManifest(GOOD, okExpect)
    expect(r.ok).toBe(false)
    expect(r.fatal).toBe(true)
  })
  test("测试钥匙与生产钥匙不是同一把", () => {
    expect(TEST_PUB).not.toBe(UPDATE_TRUST.pubkey)
  })
})

describe("verifyUpdateManifest:签名与内容都要对得上本次目标(issue #3)", () => {
  test("换内容保留原签名 → fatal 拒绝", () => {
    const m = JSON.parse(Buffer.from(GOOD.payload, "base64").toString("utf8"))
    const swapped = { ...m, sha256: "f".repeat(64) }
    const r = verifyUpdateManifest({ ...GOOD, payload: Buffer.from(JSON.stringify(swapped), "utf8").toString("base64") }, okExpect, TEST_PUB)
    expect(r.ok).toBe(false)
    expect(r.fatal).toBe(true)
    expect(r.reason).toContain("签名")
  })
  test("旧版清单拿来给新版用 → 明确拒绝(防签名回滚)", () => {
    const r = verifyUpdateManifest(GOOD, { ...okExpect, version: "v9.9.10" }, TEST_PUB)
    expect(r.ok).toBe(false)
    expect(r.fatal).toBe(true)
    expect(r.reason).toContain("不一致")
  })
  test("清单资产名与本次下载的资产不符 → 拒绝", () => {
    const r = verifyUpdateManifest(GOOD, { ...okExpect, asset: "别的包.exe" }, TEST_PUB)
    expect(r.ok).toBe(false)
    expect(r.fatal).toBe(true)
    expect(r.code).toBe("")
  })
  test("清单体积与渠道声明不符 → 拒绝(只有这一种失败带 code,分卷源靠它区分「这组卷不能用」)", () => {
    const r = verifyUpdateManifest(GOOD, { ...okExpect, size: 999 }, TEST_PUB)
    expect(r.ok).toBe(false)
    expect(r.fatal).toBe(true)
    expect(r.code).toBe("size")
  })
  test("payload 被改坏(解不出 JSON)也 fatal", () => {
    const r = verifyUpdateManifest({ ...GOOD, payload: Buffer.from("不是 JSON", "utf8").toString("base64") }, okExpect, TEST_PUB)
    expect(r.ok).toBe(false)
    expect(r.fatal).toBe(true)
  })
  test("坏 base64 / 缺字段 / 换算法 都 fatal", () => {
    expect(verifyUpdateManifest({ ...GOOD, sig: "" }, okExpect, TEST_PUB).fatal).toBe(true)
    expect(verifyUpdateManifest({ ...GOOD, alg: "rsa" }, okExpect, TEST_PUB).fatal).toBe(true)
    expect(verifyUpdateManifest(null, okExpect, TEST_PUB).fatal).toBe(true)
  })
})

describe("planUpdateTarget:清单不可信时不能靠双渠道互证放行(issue #3)", () => {
  const twoChannels = [
    src({ version: "9.9.9", notes: "SHA256:`" + GOOD_SHA + "`" }),
    src({ source: "gitee", version: "9.9.9", notes: "SHA256:`" + GOOD_SHA + "`" }),
  ]
  test("两渠道一致 + 清单正常 → 放行(以清单为准)", () => {
    const p = planUpdateTarget(twoChannels, { sha: GOOD_SHA, fatal: false })
    expect(p.ok).toBe(true)
    expect(p.trustRoot).toBe("manifest")
  })
  test("两渠道一致但清单验签失败 → 必须拒装,不能退回互证放行", () => {
    const p = planUpdateTarget(twoChannels, { sha: "", fatal: true, reason: "清单签名不匹配" })
    expect(p.ok).toBe(false)
    expect(p.reason).toContain("清单不可信")
  })
  test("清单版本对不上(fatal)同样直接拒", () => {
    const p = planUpdateTarget(twoChannels, { sha: "", fatal: true, reason: "清单版本与要装的版本不一致", version: "9.9.9" })
    expect(p.ok).toBe(false)
  })
  test("兼容旧调用:直接传 sha 字符串", () => {
    expect(planUpdateTarget([src({ version: "9.9.9" })], GOOD_SHA).ok).toBe(true)
  })
})

// 码云单个附件有上限,v1.2.89 起的安装包放不进去:v1.2.90 起码云上放的是 Setup.exe 的分卷(.part1、.part2 …)。
// 清单记的始终是整包的资产名与字节数,所以分卷源核清单核的是「拼出来的整包」,不是第一卷。
describe("码云分卷(v1.2.90 起):清单核的是拼出来的整包;卷对不上清单只是这组卷不能用", () => {
  const part = (no: number, size: number | null) => ({ name: GOOD_ASSET + ".part" + no, url: "u" + no, size })
  // 与 wb-studio.mjs resolveReleaseSources 码云一段出来的形状一样:assets 是按卷号排好的卷,whole 是拼出来的整包
  const gitee = (sizes: Array<number | null>) => {
    const assets = sizes.map((s, i) => part(i + 1, s))
    return { source: "gitee", version: GOOD_VERSION, notes: "", assets, whole: wholeOfVolumes(assets, GOOD_ASSET), manifestUrl: "u" }
  }
  const check = (s: { whole: { name: string; size: number } }) =>
    verifyUpdateManifest(GOOD, { version: GOOD_VERSION, asset: s.whole.name, size: s.whole.size }, TEST_PUB)

  test("各卷体积之和就是清单里的整包体积 → 验得过;只有码云一个通道也靠这份清单放行", () => {
    const s = gitee([4000000, 4000000, 4345678])
    expect(s.whole).toEqual({ name: GOOD_ASSET, size: GOOD_SIZE })
    const r = check(s)
    expect(r.ok).toBe(true)
    const p = planUpdateTarget([s], { sha: r.manifest.sha256, fatal: false, reason: "" }) as { ok: boolean; trustRoot: string; channels: string[]; reason: string }
    expect(p.ok, p.reason).toBe(true)
    expect(p.trustRoot).toBe("manifest")
    expect(p.channels).toEqual(["gitee"])
    // 老写法(拿第一卷去核)正是对不上的那一种:GitHub 的清单取不到时,v1.2.89 及以前的客户端就这样去核码云上标准名的那份,
    // 所以有分卷的发行版上不能放标准名的清单(放的是老客户端不认的「分卷清单」)
    expect(verifyUpdateManifest(GOOD, { version: GOOD_VERSION, asset: s.assets[0].name, size: s.assets[0].size as number }, TEST_PUB).ok).toBe(false)
  })

  test("各卷体积之和对不上清单(残卷、多卷、传重了):drop —— 这组卷不能用,但清单结论本身是好的,别的通道照常", () => {
    const r = check(gitee([4000000, 4000000]))
    expect(r.ok).toBe(false)
    expect(r.code).toBe("size")
    const s = gitee([4000000, 4000000])
    expect(manifestMismatch(s, r)).toBe("drop")
    // studio 的做法:标成 unusable 的渠道这一趟不用;同一版本的 GitHub 通道拿着清单照常放行
    const p = planUpdateTarget([src({ version: GOOD_VERSION })], { sha: GOOD_SHA, fatal: false, reason: "" }) as { ok: boolean; reason: string }
    expect(p.ok, p.reason).toBe(true)
  })

  test("清单本身有问题(签名被改、版本不对、资产名不对):分卷源也一样 fatal,不能当成「这组卷不能用」放过", () => {
    const s = gitee([4000000, 8345678])
    const expectIt = { version: GOOD_VERSION, asset: s.whole.name, size: s.whole.size }
    const tampered = { ...GOOD, sig: Buffer.alloc(64, 7).toString("base64") }
    expect(manifestMismatch(s, verifyUpdateManifest(tampered, expectIt, TEST_PUB))).toBe("fatal")
    expect(manifestMismatch(s, verifyUpdateManifest(GOOD, { ...expectIt, version: "v9.9.10" }, TEST_PUB))).toBe("fatal")
    expect(manifestMismatch(s, verifyUpdateManifest(GOOD, { ...expectIt, asset: "别的包.exe" }, TEST_PUB))).toBe("fatal")
    expect(manifestMismatch(s, verifyUpdateManifest(GOOD, expectIt, TEST_PUB))).toBe("")
    // 单文件源没有 drop:体积对不上说明渠道声明要下的不是清单签的那一份,照旧硬拒
    const single = { source: "gitee", assets: [{ name: GOOD_ASSET, size: 999 }] }
    expect(manifestMismatch(single, verifyUpdateManifest(GOOD, { ...expectIt, size: 999 }, TEST_PUB))).toBe("fatal")
    expect(manifestMismatch(single, verifyUpdateManifest(GOOD, expectIt, TEST_PUB))).toBe("")
  })

  test("接口没报体积(码云 latest 接口的常态)、或只有一部分卷报了:整包体积记 0,清单不核体积,完整性靠拼出来的整包过 SHA256", () => {
    const none = gitee([null, null])
    expect(none.whole.size).toBe(0)
    expect(check(none).ok).toBe(true)
    expect(gitee([4000000, null]).whole.size).toBe(0)
  })

  test("带分卷的码云发行版上清单换一个名字放(老客户端不认它);与发布脚本是同一个名字", () => {
    expect(UPDATE_TRUST.volumeManifestAsset).toBe("N.E.K.O.PluginWorkshop-Manifest-volumes.json")
    expect(UPDATE_TRUST.volumeManifestAsset).not.toBe(UPDATE_TRUST.manifestAsset)
    const tls = readFileSync(new URL("../workbench/release_tls.py", import.meta.url), "utf8")
    expect(tls).toContain('VOLUMES_MANIFEST_NAME = "' + UPDATE_TRUST.volumeManifestAsset + '"')
  })
})

// v1.2.94:程序更新包(瘦身包)N.E.K.O.Workbench-Update.zip —— 清单里可选 slim 项、轨道回退与运行环境阻塞
const SLIM = SLIM_UPDATE_NAME
const SLIM_SHA = "ab".repeat(32)
const EXTRAS = { forgeTree: "12".repeat(32), gitSha256: "34".repeat(32), engineSha256: "56".repeat(32) }
const TEST_PRIV = createPrivateKey(readFileSync(new URL("./fixtures/test-sign-ed25519", import.meta.url), "utf8"))
function signDoc(payload: Record<string, unknown>): { v: number; alg: string; payload: string; sig: string } {
  const buf = Buffer.from(JSON.stringify(payload), "utf8")
  return { v: 1, alg: "ed25519", payload: buf.toString("base64"), sig: sign(null, buf, TEST_PRIV).toString("base64") }
}
const slimPayload = (o: Record<string, unknown> = {}) => {
  const top = JSON.parse(Buffer.from(GOOD.payload, "base64").toString("utf8"))
  return {
    ...top,
    slim: { asset: SLIM, size: 41000000, sha256: SLIM_SHA.toUpperCase(), extras: EXTRAS },
    ...o,
  }
}
const slimExpect = { version: GOOD_VERSION, asset: SLIM, size: 41000000 }

describe("程序更新包(slim)清单轨道(v1.2.94)", () => {
  test("常量只有一处字面量,四处引用同一个名字;名字不命中老客户端挑绿色包/平台的正则", () => {
    expect(SLIM).toBe("N.E.K.O.Workbench-Update.zip")
    expect(UPDATE_TRUST.slimAsset).toBe(SLIM)
    expect(SLIM).not.toMatch(/payload|setup|workshop/i)
    expect(SLIM).not.toMatch(/linux|darwin|macos|arm64|aarch64/i)
    const tls = readFileSync(new URL("../workbench/release_tls.py", import.meta.url), "utf8")
    expect(tls).toContain('SLIM_UPDATE_NAME = "' + SLIM + '"')
    const signer = readFileSync(new URL("../workbench/update_sign.cjs", import.meta.url), "utf8")
    expect(signer).toContain('const SLIM_NAME = "' + SLIM + '"')
    const pub = readFileSync(new URL("../workbench/publish_release.py", import.meta.url), "utf8")
    const chk = readFileSync(new URL("../workbench/check_release_state.py", import.meta.url), "utf8")
    expect(pub).toContain("SLIM_UPDATE_NAME")
    expect(chk).toContain("SLIM_UPDATE_NAME")
    // 老挑法(已发布客户端原样)看到 slim 资产也仍选 Setup.exe
    const assets = [{ name: SLIM }, { name: GOOD_ASSET }]
    expect(pickReleaseAsset(assets)?.name).toBe(GOOD_ASSET)
    expect(pickReleaseAsset([{ name: SLIM }])).toBeUndefined()
  })
  test("请求 slim 时验签通过并把 slim.size/sha256 提升为返回 manifest 的顶层字段;顶层 full 仍照常可用", () => {
    const doc = signDoc(slimPayload())
    const r = verifyUpdateManifest(doc, slimExpect, TEST_PUB)
    expect(r.ok, r.reason).toBe(true)
    expect(r.fatal).toBe(false)
    expect(r.manifest.sha256).toBe(SLIM_SHA)
    expect(r.manifest.size).toBe(41000000)
    expect(r.manifest.track).toBe("slim")
    expect(r.manifest.extras).toEqual(EXTRAS)
    // extras 大写也接受并归一成小写(安装器写进 .neko-bundled 的是小写)
    const up = verifyUpdateManifest(signDoc(slimPayload({ slim: { asset: SLIM, size: 41000000, sha256: SLIM_SHA, extras: {
      forgeTree: EXTRAS.forgeTree.toUpperCase(), gitSha256: EXTRAS.gitSha256.toUpperCase(), engineSha256: EXTRAS.engineSha256.toUpperCase() } } })), slimExpect, TEST_PUB)
    expect(up.ok, up.reason).toBe(true)
    expect(up.manifest.extras).toEqual(EXTRAS)
    // 同一张清单核顶层 Setup.exe 仍是完整包的那一份
    const full = verifyUpdateManifest(doc, okExpect, TEST_PUB)
    expect(full.ok).toBe(true)
    expect(full.manifest.sha256).toBe(GOOD_SHA)
    expect(full.manifest.size).toBe(GOOD_SIZE)
  })
  test("清单没有 slim 声明 / slim 资产名对不上:只是这条 slim 轨道不可用(fatal=false, code=slim-unavailable)→ 回退 full", () => {
    const noSlim = verifyUpdateManifest(GOOD, slimExpect, TEST_PUB)
    expect(noSlim.ok).toBe(false)
    expect(noSlim.fatal).toBe(false)
    expect(noSlim.code).toBe("slim-unavailable")
    expect(manifestMismatch({ track: "slim", whole: { name: SLIM, size: 41000000 } }, noSlim)).toBe("drop")
    const wrongName = signDoc(slimPayload({ slim: { asset: "N.E.K.O.PluginWorkshop-Setup.zip", size: 41000000, sha256: SLIM_SHA, extras: EXTRAS } }))
    const r = verifyUpdateManifest(wrongName, slimExpect, TEST_PUB)
    expect(r.ok).toBe(false)
    expect(r.fatal).toBe(false)
    expect(r.code).toBe("slim-unavailable")
    expect(manifestMismatch({ track: "slim", whole: { name: SLIM, size: 41000000 } }, r)).toBe("drop")
    // 顶层 full 轨道仍然验得过(那张签名清单本身是合法的)
    expect(verifyUpdateManifest(GOOD, okExpect, TEST_PUB).ok).toBe(true)
  })
  test("slim 体积与渠道声明不符:code=size,fatal —— 对 slim 轨道(drop)只弃用这条轨道,不把整个更新拒掉", () => {
    const r = verifyUpdateManifest(signDoc(slimPayload()), { ...slimExpect, size: 999 }, TEST_PUB)
    expect(r.ok).toBe(false)
    expect(r.fatal).toBe(true)
    expect(r.code).toBe("size")
    expect(manifestMismatch({ track: "slim", whole: { name: SLIM, size: 999 } }, r)).toBe("drop")
    // 同样的 code=size 对没有 whole 的普通单文件源仍硬拒
    expect(manifestMismatch({ source: "gitee", assets: [{ name: GOOD_ASSET, size: 999 }] }, r)).toBe("fatal")
  })
  test("slim 签名坏/版本不符/结构坏(缺 extras、哈希不合法、体积不合法)仍是 fatal,不能靠回退绕过", () => {
    const doc = signDoc(slimPayload())
    const tampered = { ...doc, sig: Buffer.alloc(64, 7).toString("base64") }
    const rt = verifyUpdateManifest(tampered, slimExpect, TEST_PUB)
    expect(rt.fatal).toBe(true)
    expect(manifestMismatch({ track: "slim", whole: { name: SLIM, size: 41000000 } }, rt)).toBe("fatal")
    expect(verifyUpdateManifest(doc, { ...slimExpect, version: "v9.9.10" }, TEST_PUB).fatal).toBe(true)
    for (const bad of [
      { asset: SLIM, size: 41000000, sha256: SLIM_SHA, extras: { forgeTree: EXTRAS.forgeTree, gitSha256: EXTRAS.gitSha256 } },
      { asset: SLIM, size: 41000000, sha256: "xyz", extras: EXTRAS },
      { asset: SLIM, size: 0, sha256: SLIM_SHA, extras: EXTRAS },
      { asset: SLIM, size: 41000000, sha256: SLIM_SHA, extras: { ...EXTRAS, engineSha256: "zz" } },
    ]) {
      const r = verifyUpdateManifest(signDoc(slimPayload({ slim: bad })), { ...slimExpect, size: bad.size || 1 }, TEST_PUB)
      expect(r.ok).toBe(false)
      expect(r.fatal).toBe(true)
      expect(manifestMismatch({ track: "slim", whole: { name: SLIM, size: bad.size || 1 } }, r)).toBe("fatal")
    }
  })
  test("expectedSha256:瘦身源只认资产自带的 digest/sha256,绝不回退发布正文里的 Setup.exe 哈希", () => {
    const notes = "更新内容\n\n## 校验\n\n- SHA256:`" + GOOD_SHA.toUpperCase() + "`\n"
    expect(expectedSha256({ source: "gitee", assets: [{ name: SLIM, url: "u", size: 41000000, digest: "" }], notes })).toBe("")
    expect(expectedSha256({ source: "github", assets: [{ name: SLIM, url: "u", size: 41000000, digest: "sha256:" + SLIM_SHA }], notes })).toBe(SLIM_SHA)
    // 普通源照旧回退正文
    expect(expectedSha256({ source: "gitee", assets: [{ name: GOOD_ASSET, url: "u", size: 1 }], notes })).toBe(GOOD_SHA)
  })
  test("slimInstallBlockers:运行环境逐项核对(引擎门槛与 install.cmd 相同 104857600;标记 trim 后不分大小写比较)", () => {
    expect(ENGINE_MIN_BYTES).toBe(104857600)
    const slim = { extras: EXTRAS }
    const good = { bun: true, py: true, engineBytes: ENGINE_MIN_BYTES, corpus: true,
      gitMarker: EXTRAS.gitSha256.toUpperCase() + "\r\n", forgeMarker: EXTRAS.forgeTree + "\n" }
    expect(slimInstallBlockers(slim, good)).toEqual([])
    expect(slimInstallBlockers(slim, { ...good, engineBytes: ENGINE_MIN_BYTES - 1 }).join(";")).toContain("OpenCode 引擎")
    expect(slimInstallBlockers(slim, { ...good, bun: false }).join(";")).toContain("运行时")
    expect(slimInstallBlockers(slim, { ...good, py: false }).join(";")).toContain("运行时")
    expect(slimInstallBlockers(slim, { ...good, corpus: false }).join(";")).toContain("市场语料")
    expect(slimInstallBlockers(slim, { ...good, gitMarker: "00".repeat(32) }).join(";")).toContain("随包 git")
    expect(slimInstallBlockers(slim, { ...good, gitMarker: "" }).join(";")).toContain("随包 git")
    expect(slimInstallBlockers(slim, { ...good, forgeMarker: "00".repeat(32) }).join(";")).toContain("plugin-forge")
    expect(slimInstallBlockers(slim, { ...good, forgeMarker: "" }).join(";")).toContain("plugin-forge")
    expect(slimInstallBlockers({}, good).join(";")).toContain("slim.extras")
  })
})

describe("cmpVersion 语义(studio 与 lib 共用一份)", () => {
  test("数字段逐位比,缺位当 0", () => {
    expect(cmpVersion("1.2.64", "1.2.63")).toBe(1)
    expect(cmpVersion("1.10.0", "1.9.9")).toBe(1)
    expect(cmpVersion("v2.0", "2.0.0")).toBe(0)
    expect(cmpVersion("", "0.0.1")).toBe(-1)
  })
})
