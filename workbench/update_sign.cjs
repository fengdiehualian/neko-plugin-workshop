#!/usr/bin/env node
// 自更新信任根(issue #12):给「版本 + 资产名 + 体积 + SHA256」这张清单做 ed25519 签名。
//
// 为什么需要它:哈希值原先取自同一条发布渠道的 release 正文——渠道被劫持(token 泄露、
// 镜像被抢注)时,攻击者可以把包和哈希一起换掉,校验等于摆设;而且客户端在 GitHub/码云之间
// 「取版本号最高的源」,被劫持的一端只要报一个更高的版本就能胜出。
// 签名把信任根从渠道挪到本地内置公钥:包是谁发的,不再由渠道说了算。
//
// 用法:
//   node workbench/update_sign.cjs keygen [--force]      # 首次:生成密钥对(私钥只留发布机;--force 换新钥匙)
//   node workbench/update_sign.cjs sign --exe <路径> --version v1.2.64 --out build/N.E.K.O.PluginWorkshop-Manifest.json
//        [--update-zip build/N.E.K.O.Workbench-Update.zip --forge-tree <64hex> --git-sha256 <64hex> --engine-sha256 <64hex>
//         --commit <40hex> --exe <N.E.K.O.PluginWorkshop-Setup.exe>]
//   node workbench/update_sign.cjs verify --manifest <路径> [--pub <公钥文件>]
//   node workbench/update_sign.cjs pubkey                 # 打印要嵌进 wb-agent-lib.mjs 的公钥
// sign 的 --exe 文件名必须是 N.E.K.O.PluginWorkshop-Setup.exe(清单里的资产名、上传名、客户端认的都是它),不是就拒签。
// v1.2.94 起 sign 还可选地同时签「程序更新包」(N.E.K.O.Workbench-Update.zip):--update-zip 必须精确叫这个名字、
// 以 PK 开头、体积小于 Setup.exe,包内 BUILD_INFO.json 的版本/标签/提交必须与 --version/--commit 对得上;
// 三项运行环境登记必须是 64 位十六进制(统一按小写签进清单,与安装器写进标记文件的值同形)。不传 --update-zip 时
// canonical() 输出的字节与以前完全一致,老客户端忽略多出的 slim 键。
//
// 验签用哪把公钥(issue #27):默认用**客户端内置**的那把 —— wb-agent-lib.mjs 里 UPDATE_TRUST.pubkey,
// 每次从那一行现读,不在这里抄第二份(抄的那份换钥匙时就会忘)。发布机本地的 .pub 只在显式给 --pub 时才用。
// sign 写盘前也先拿内置公钥自验:发布机的钥匙与内置公钥不是一对时,清单发出去所有客户端都会拒签,那就不写。
// 退出码:0 通过;2 参数不对 / 文件名不对 / 清单格式不对 / 验签不过;1 其它出错(读不到私钥、读不到公钥的出处)。
//
// 私钥位置:%USERPROFILE%\.neko-workshop\update-sign-ed25519(PEM)。
// 文件权限:脚本按 0o600 写私钥,但 Windows 上 0o600 / chmod 只能切「只读」位,拦不住同一台机器上的别的用户,
// 实际靠的是这个用户目录的 ACL。所以私钥只放在发布机上,不与别的凭据放在一起;泄露后的处置见 README「签名私钥泄露处置」。
// 私钥丢了 = 无法再签新包,自动更新会退回「拒绝自动安装、提示手动下载」;请务必自行备份。
const fs = require("fs")
const path = require("path")
const os = require("os")
const crypto = require("crypto")

const KEY_DIR = process.env.NEKO_SIGN_DIR || path.join(os.homedir(), ".neko-workshop")
const PRIV = path.join(KEY_DIR, "update-sign-ed25519")
const PUB = path.join(KEY_DIR, "update-sign-ed25519.pub")
const NAME = "N.E.K.O.PluginWorkshop-Setup.exe"
const MANIFEST_NAME = "N.E.K.O.PluginWorkshop-Manifest.json"
// 程序更新包(瘦身包,v1.2.94 起):与 release_tls.SLIM_UPDATE_NAME / wb-agent-lib.mjs UPDATE_TRUST.slimAsset 同一个名字
const SLIM_NAME = "N.E.K.O.Workbench-Update.zip"
const HEX64 = /^[0-9a-f]{64}$/i
const HEX40 = /^[0-9a-f]{40}$/i
// 客户端内置公钥的出处:wb-agent-lib.mjs 里的 export const UPDATE_TRUST = { … pubkey: "<base64>" … }
const TRUST_LIB = path.join(__dirname, "..", "wb-agent-lib.mjs")

function arg(name, d = "") {
  const i = process.argv.indexOf("--" + name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d
}
function needDir() {
  fs.mkdirSync(KEY_DIR, { recursive: true })
}
function keygen() {
  if (fs.existsSync(PRIV) && !process.argv.includes("--force")) {
    console.log("私钥已存在,不覆盖:" + PRIV +
      "(要换钥匙请加 --force:新公钥得先写进 wb-agent-lib.mjs 的 UPDATE_TRUST.pubkey 并发一个版本,客户端才认)")
    console.log("公钥:" + pubkeySpki())
    return 0
  }
  needDir()
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
  fs.writeFileSync(PRIV, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 })
  fs.writeFileSync(PUB, publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 })
  // Windows 上这一句只能切「只读」位(见文件头注释);真正把别的用户挡在外面的是用户目录的 ACL
  try { fs.chmodSync(PRIV, 0o600) } catch {}
  console.log("已生成密钥对")
  console.log("  私钥(仅此一份,请自行备份):" + PRIV)
  console.log("  公钥(要写进 wb-agent-lib.mjs):" + pubkeySpki())
  console.log("  把上面这串 base64 填到 wb-agent-lib.mjs 里 UPDATE_TRUST 的 pubkey,再跑 verify 自检")
  // 与客户端内置的那把对一下(issue #27):换了钥匙忘了改内置公钥,是最容易漏的一步
  let built = ""
  try { built = builtinPubkey() } catch {}
  if (!built) console.log("  (读不到 wb-agent-lib.mjs,没法与客户端内置公钥比对)")
  else if (built === pubkeySpki()) console.log("  客户端内置公钥与这把钥匙一致")
  else console.log("  !! 客户端内置公钥(wb-agent-lib.mjs 的 UPDATE_TRUST.pubkey)现在还是另一把:" +
    "不改过去,新签的清单所有客户端都会拒签")
  return 0
}
function pubkeySpki() {
  if (!fs.existsSync(PUB)) throw new Error("没有公钥,先跑 keygen:" + PUB)
  return fs.readFileSync(PUB, "utf8")
    .replace(/-----[^-]+-----/g, "")
    .replace(/\s+/g, "")
}
function privKey() {
  if (!fs.existsSync(PRIV)) throw new Error("没有私钥,先跑 keygen:" + PRIV)
  return crypto.createPrivateKey(fs.readFileSync(PRIV, "utf8"))
}
// 客户端内置公钥(wb-agent-lib.mjs 的 UPDATE_TRUST.pubkey):客户端验签认的就是这一把,所以发布端自验也得用它。
// issue #27:以前 verify 拿发布机本地的 .pub 自验 —— 换过钥匙忘了改内置公钥时,自验照样过,
// 而清单发出去所有客户端都会拒签。这里按文本把那一行读出来(它是 ESM,require 不了;也不去 import,
// 那会把它顶层的东西全执行一遍),不再抄第二份字面量。
function builtinPubkey() {
  let src
  try { src = fs.readFileSync(TRUST_LIB, "utf8") }
  catch (e) { throw new Error("读不到客户端信任根的出处 wb-agent-lib.mjs:" + msg(e)) }
  const block = src.match(/\nexport const UPDATE_TRUST\s*=\s*\{([^}]*)\}/)
  const m = block && block[1].match(/\bpubkey\s*:\s*["']([A-Za-z0-9+/=]+)["']/)
  if (!m) throw new Error("wb-agent-lib.mjs 的 UPDATE_TRUST 里找不到 pubkey(客户端的信任根被改坏了?)")
  return m[1]
}
function msg(e) {
  return e && e.message ? e.message : String(e)
}
// 验签用哪把公钥:不给 pubFile 就是客户端内置的那把;给了本地公钥文件(PEM)才用那把(换钥匙演练、单测)。
function trustKey(pubFile) {
  if (pubFile) return crypto.createPublicKey(fs.readFileSync(pubFile, "utf8"))
  const key = crypto.createPublicKey({ key: Buffer.from(builtinPubkey(), "base64"), format: "der", type: "spki" })
  if (key.asymmetricKeyType !== "ed25519") throw new Error("客户端内置的公钥不是 ed25519:" + key.asymmetricKeyType)
  return key
}
// 验一份清单的签名:0 = 通过;2 = 格式不对 / 验签不过;1 = 拿不到验签公钥。原因打在 stderr。
// 与客户端(wb-agent-lib.mjs verifyUpdateManifest)同一口径:验的是 payload 解 base64 之后的**那段字节**。
function checkDoc(doc, pubFile) {
  const fail = (why, rc) => { console.error(why); return rc }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || doc.alg !== "ed25519" || !doc.payload || !doc.sig) {
    return fail("清单格式不对(要 { v, alg: \"ed25519\", payload, sig })", 2)
  }
  const whose = pubFile ? "指定公钥 " + pubFile + " " : "客户端内置公钥(wb-agent-lib.mjs 的 UPDATE_TRUST.pubkey)"
  let key
  try { key = trustKey(pubFile) }
  catch (e) { return fail("拿不到验签公钥:" + msg(e), 1) }
  let ok = false
  try {
    ok = crypto.verify(null, Buffer.from(String(doc.payload), "base64"), key, Buffer.from(String(doc.sig), "base64"))
  } catch (e) { return fail("验签不可用:" + msg(e), 1) }
  if (!ok) {
    return fail("验签失败:签名与" + whose + "不匹配(清单被改过,或者签它的钥匙不是客户端认的那把 —— " +
      "换过钥匙要同步改内置公钥)", 2)
  }
  return 0
}
// 规范载荷:字段顺序固定,签的是这段**原始字节**,客户端解 base64 后原样验签,
// 规范载荷:字段顺序固定,签的是这段**原始字节**,客户端解 base64 后原样验签,
// 不做二次序列化(序列化风格不同就会验不过——这类坑没必要踩)
function canonical(manifest) {
  const obj = {
    v: 1,
    version: manifest.version,
    asset: manifest.asset,
    size: manifest.size,
    sha256: manifest.sha256,
    publishedAt: manifest.publishedAt,
    // 构建来源提交(签名覆盖,可信):release 的 tag 指向哪个提交不由我们控制,
    // 而「这个二进制是哪份源码构建的」必须有记录(实测就出现过 tag 与构建提交不一致的情况)
    sourceCommit: manifest.sourceCommit || "",
  }
  // v1.2.94:程序更新包(瘦身包)的可选声明。只在这里按固定顺序追加;没有 slim 时上面的对象与以前逐字节相同。
  if (manifest.slim) {
    const s = manifest.slim
    const ex = s.extras || {}
    obj.slim = {
      asset: s.asset,
      size: s.size,
      sha256: s.sha256,
      extras: { forgeTree: ex.forgeTree, gitSha256: ex.gitSha256, engineSha256: ex.engineSha256 },
    }
  }
  return Buffer.from(JSON.stringify(obj), "utf8")
}
// 从 zip 字节里读一个条目(只给 BUILD_INFO.json 用;支持 stored / deflate,解析中央目录,不引第三方依赖)
function readZipEntry(buf, want) {
  const { inflateRawSync } = require("zlib")
  // End of Central Directory:从末尾往前找签名 0x06054b50
  let eocd = -1
  const min = Math.max(0, buf.length - 65557)
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error("不是有效的 zip(EOCD 找不到)")
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new Error("zip 中央目录损坏")
    const method = buf.readUInt16LE(off + 10)
    const csize = buf.readUInt32LE(off + 20)
    const usize = buf.readUInt32LE(off + 24)
    const nlen = buf.readUInt16LE(off + 28)
    const xlen = buf.readUInt16LE(off + 30)
    const clen = buf.readUInt16LE(off + 32)
    const lho = buf.readUInt32LE(off + 42)
    const name = buf.toString("utf8", off + 46, off + 46 + nlen)
    off += 46 + nlen + xlen + clen
    if (name !== want) continue
    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) throw new Error("zip 本地文件头损坏")
    const lnlen = buf.readUInt16LE(lho + 26)
    const lxlen = buf.readUInt16LE(lho + 28)
    const start = lho + 30 + lnlen + lxlen
    const comp = buf.subarray(start, start + csize)
    if (method === 0) return Buffer.from(comp)
    if (method === 8) return inflateRawSync(comp)
    throw new Error("zip 条目的压缩方式不支持:" + method)
  }
  return null
}
function normVer(v) { return String(v || "").replace(/^v/i, "") }
// 校验 slim 声明的形状(与客户端 verifyUpdateManifest 的 slim 分支同一口径);返回问题列表
function slimProblems(slim) {
  const bad = []
  if (!slim || typeof slim !== "object" || Array.isArray(slim)) return ["slim 不是一个对象"]
  if (typeof slim.asset !== "string" || !slim.asset) bad.push("slim.asset 缺失")
  if (!Number.isInteger(slim.size) || slim.size <= 0) bad.push("slim.size 不合法")
  if (!HEX64.test(String(slim.sha256 || ""))) bad.push("slim.sha256 不是 64 位十六进制")
  const ex = slim.extras
  if (!ex || typeof ex !== "object" || Array.isArray(ex)) bad.push("slim.extras 缺失")
  else for (const k of ["forgeTree", "gitSha256", "engineSha256"]) {
    if (!HEX64.test(String(ex[k] || ""))) bad.push("slim.extras." + k + " 不是 64 位十六进制")
  }
  return bad
}
// 取当前 HEAD(或 --commit 指定的 ref)的完整提交号
function resolveCommit(given) {
  if (given) return given
  try {
    const { execFileSync } = require("child_process")
    const GIT = process.env.GIT_BIN ||
      [require("path").join(require("os").homedir(), ".workbuddy", "binaries", "PortableGit", "versions", "1.3.0", "cmd", "git.exe"),
       "C:\\Program Files\\Git\\cmd\\git.exe"].find((p) => require("fs").existsSync(p)) || "git"
    return execFileSync(GIT, ["rev-parse", "HEAD"],
      { cwd: path.join(__dirname, ".."), encoding: "utf8", timeout: 30000 }).trim()
  } catch { return "" }
}
// opts.drillAsset 只给演练用(tools/verify-security.cjs 拿假包签素材,走 drill-sign 子命令),资产名按它写;
// 正式发布走 sign,没有这个口子。
function sign(opts) {
  const drill = String((opts && opts.drillAsset) || "")
  const exe = arg("exe", path.join(__dirname, "..", "build", NAME))
  const version = arg("version")
  if (!version) { console.error("要 --version vX.Y.Z"); return 2 }
  // issue #27:清单里的资产名取自文件名,而发布脚本上传用的是固定名 NAME,客户端挑资产也只认这个精确名。
  // 文件名对不上时以前照样签、照样返回 0 —— 清单发出去所有客户端都会拒装,发布脚本还报成功。这里直接拒签。
  if (!drill && path.basename(exe) !== NAME) {
    console.error("安装包文件名不对:" + path.basename(exe) + "\n" +
      "  清单里的资产名取自文件名,而上传名与客户端认的都是 " + NAME + ";\n" +
      "  请先把安装包出成这个名字(make-setup-iexpress.py --out build\\" + NAME + ")再签")
    return 2
  }
  const updateZip = String(arg("update-zip", "")).trim()
  const commitArg = String(arg("commit", "")).trim()
  // v1.2.94:程序更新包(瘦身包)同样只认精确名;名字不对发出去会被老客户端误选/被新客户端忽略
  if (updateZip && path.basename(updateZip) !== SLIM_NAME) {
    console.error("程序更新包文件名不对:" + path.basename(updateZip) + "\n" +
      "  客户端只认精确名 " + SLIM_NAME + ";请用 build_payload.py --update-out build\\" + SLIM_NAME + " 出包")
    return 2
  }
  if (!fs.existsSync(exe)) { console.error("安装包不存在:" + exe); return 2 }
  const blob = fs.readFileSync(exe)
  let slim = null
  if (updateZip) {
    if (!fs.existsSync(updateZip)) { console.error("程序更新包不存在:" + updateZip); return 2 }
    const ublob = fs.readFileSync(updateZip)
    if (ublob.length < 2 || ublob[0] !== 0x50 || ublob[1] !== 0x4b) {
      console.error("程序更新包不是 zip(缺 PK 头):" + updateZip); return 2
    }
    if (!(ublob.length < blob.length)) {
      console.error("程序更新包(" + ublob.length + " 字节)应小于安装包(" + blob.length + " 字节)——它只含程序本体"); return 2
    }
    const forge = String(arg("forge-tree", "")).trim().toLowerCase()
    const gitSha = String(arg("git-sha256", "")).trim().toLowerCase()
    const engine = String(arg("engine-sha256", "")).trim().toLowerCase()
    if (!HEX64.test(forge) || !HEX64.test(gitSha) || !HEX64.test(engine)) {
      console.error("--update-zip 需要三项运行环境登记:--forge-tree / --git-sha256 / --engine-sha256(各 64 位十六进制)\n" +
        "  它们是客户端判断「本机运行时/引擎/语料/便携 git 是否对得上、能不能走瘦身包」的依据,缺一不签")
      return 2
    }
    if (!HEX40.test(commitArg)) {
      console.error("--update-zip 需要 --commit <40 位提交号>:要把瘦身包 BUILD_INFO 的出处与清单的 sourceCommit 钉在同一个提交上")
      return 2
    }
    let info
    try {
      const raw = readZipEntry(ublob, "BUILD_INFO.json")
      if (!raw) throw new Error("包里没有 BUILD_INFO.json")
      info = JSON.parse(raw.toString("utf8"))
    } catch (e) {
      console.error("读不到程序更新包里的 BUILD_INFO.json:" + msg(e)); return 2
    }
    if (normVer(info.version) !== normVer(version) || String(info.ref || "") !== String(version)) {
      console.error("程序更新包 BUILD_INFO 与 --version 对不上:包内 version=" + info.version + " ref=" + info.ref + ",要签的是 " + version)
      return 2
    }
    if (String(info.commit || "") !== commitArg) {
      console.error("程序更新包 BUILD_INFO.commit(" + String(info.commit || "").slice(0, 12) + ")与 --commit(" + commitArg.slice(0, 12) + ")不一致")
      return 2
    }
    slim = {
      asset: SLIM_NAME,
      size: ublob.length,
      sha256: crypto.createHash("sha256").update(ublob).digest("hex").toUpperCase(),
      // 安装器写进 _tools\git\.neko-bundled / market-corpus\plugin-forge\.neko-bundled 的是小写哈希,这里统一小写
      extras: { forgeTree: forge, gitSha256: gitSha, engineSha256: engine },
    }
  }
  const manifest = {
    v: 1,
    version,
    asset: drill || NAME,
    size: blob.length,
    sha256: crypto.createHash("sha256").update(blob).digest("hex").toUpperCase(),
    publishedAt: new Date().toISOString(),
    sourceCommit: resolveCommit(commitArg),
  }
  if (slim) manifest.slim = slim
  const payload = canonical(manifest)
  const sig = crypto.sign(null, payload, privKey())
  const doc = { v: 1, alg: "ed25519", payload: payload.toString("base64"), sig: sig.toString("base64") }
  const out = arg("out", path.join(__dirname, "..", "build", MANIFEST_NAME))
  const pubFile = arg("pub")
  // 写盘前先用客户端内置公钥自验(issue #27):发布机的钥匙与内置公钥不是一对时,这张清单发出去没人认,
  // 不能把它写出来当「签好了」。验不过就不写清单、非 0 退出。
  const rc = checkDoc(doc, pubFile)
  if (rc) {
    console.error("  签出来的清单过不了上面的验签,没有写出:" + out)
    return rc
  }
  if (drill && drill !== NAME) {
    console.log("⚠ 演练清单:资产名按 --asset 写成 " + drill + ",正式发布的客户端会拒装(这份素材不要拿去发布)")
  }
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(doc, null, 2), "utf8")
  console.log("清单已签名:" + out)
  console.log("  " + manifest.version + " " + manifest.asset + " " + manifest.size.toLocaleString() + " 字节 " + manifest.sha256.slice(0, 16) + "…")
  if (slim) {
    console.log("  slim: " + slim.asset + " " + slim.size.toLocaleString() + " 字节 " + slim.sha256.slice(0, 16) + "…" +
      " extras forge=" + slim.extras.forgeTree.slice(0, 12) + "… git=" + slim.extras.gitSha256.slice(0, 12) + "… engine=" + slim.extras.engineSha256.slice(0, 12) + "…")
  }
  console.log("  自验通过(" + (pubFile ? "指定公钥 " + pubFile : "客户端内置公钥") + ")")
  return 0
}
function verifyFile(file, pubFile) {
  if (!file) { console.error("要 --manifest <清单路径>"); return 2 }
  let doc
  try { doc = JSON.parse(fs.readFileSync(file, "utf8")) }
  catch (e) { console.error("读不到清单 " + file + ":" + msg(e)); return 2 }
  const rc = checkDoc(doc, pubFile)
  if (rc) return rc
  let m = null
  try { m = JSON.parse(Buffer.from(doc.payload, "base64").toString("utf8")) } catch {}
  console.log("验签通过(" + (pubFile ? "指定公钥 " + pubFile : "客户端内置公钥") + "):" + JSON.stringify(m === null ? doc.payload : m))
  // 签名只证明「是谁签的」,不证明「签的东西能装」:资产名不是客户端认的精确名时提醒一句。
  // 这里不改变退出码(演练素材本来就叫别的名字);正式发布的清单由 publish_release.py 断言资产名。
  if (m && m.asset !== NAME) console.log("⚠ 清单里的资产名是 " + m.asset + ",客户端只认 " + NAME + "(正式发布的清单这样写会被拒装)")
  // v1.2.94:slim 项(程序更新包)是可选的;有就必须形状合法,资产名不对只告警(正式发布由 publish_release.py / 核对脚本断言)
  if (m && m.slim !== undefined) {
    const bad = slimProblems(m.slim)
    if (bad.length) {
      console.error("清单里的 slim 项不合法:" + bad.join(";"))
      return 2
    }
    const s = m.slim
    const ex = s.extras
    console.log("  slim: " + s.asset + " " + Number(s.size).toLocaleString() + " 字节 " + String(s.sha256).slice(0, 16) + "…" +
      " extras forge=" + ex.forgeTree.slice(0, 12) + "… git=" + ex.gitSha256.slice(0, 12) + "… engine=" + ex.engineSha256.slice(0, 12) + "…")
    if (s.asset !== SLIM_NAME) console.log("⚠ 清单里的 slim 资产名是 " + s.asset + ",客户端只认 " + SLIM_NAME + "(正式发布的清单这样写会被核对脚本点出来)")
  }
  return 0
}
function main() {
  const cmd = process.argv[2] || ""
  try {
    if (cmd === "keygen") return keygen()
    if (cmd === "demo") return demo()
    if (cmd === "pubkey") { console.log(pubkeySpki()); return 0 }
    if (cmd === "sign") return sign()
    // 演练专用(tools/verify-security.cjs 给假包签素材):资产名按 --asset 写,不拦文件名。正式发布不要用。
    if (cmd === "drill-sign") return sign({ drillAsset: arg("asset") })
    if (cmd === "verify") return verifyFile(arg("manifest"), arg("pub"))
    if (cmd === "manifest-name") { console.log(MANIFEST_NAME); return 0 }
  } catch (e) {
    console.error("出错:" + msg(e))
    return 1
  }
  console.log("用法:keygen [--force] | demo | pubkey | sign --exe <安装包> --version vX.Y.Z [--out f] [--commit sha] [--update-zip slim.zip --forge-tree h --git-sha256 h --engine-sha256 h] | verify --manifest f [--pub f]")
  return 0
}

// 签一份「示范清单」当单测素材。
// 关键(issue #7):绝不能用生产私钥签测试素材 ——
// 那会造出一条「签名完全合法、但内容与任何真实发布都无关」的清单(9.9.9 / 假哈希),
// 一旦被拿出去配合别的渠道展示,就是误导性的「我们签过这一版」。
// 所以测试素材用一把独立、公开的测试钥匙,与生产钥匙完全隔离。
function testKeyPair() {
  const dir = path.join(__dirname, "..", "test", "fixtures")
  fs.mkdirSync(dir, { recursive: true })
  const pf = path.join(dir, "test-sign-ed25519")
  if (!fs.existsSync(pf)) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
    fs.writeFileSync(pf, privateKey.export({ type: "pkcs8", format: "pem" }), "utf8")
    fs.writeFileSync(pf + ".pub", publicKey.export({ type: "spki", format: "pem" }), "utf8")
  }
  return {
    priv: crypto.createPrivateKey(fs.readFileSync(pf, "utf8")),
    pub: fs.readFileSync(pf + ".pub", "utf8").replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""),
  }
}
function demo() {
  const { priv, pub } = testKeyPair()
  const dir = path.join(__dirname, "..", "test", "fixtures")
  const manifest = {
    v: 1,
    version: "v9.9.9",
    asset: NAME,
    size: 12345678,
    sha256: crypto.createHash("sha256").update("neko-demo-payload").digest("hex").toUpperCase(),
    publishedAt: "2026-11-15T00:00:00.000Z",
  }
  const payload = canonical(manifest)
  const sig = crypto.sign(null, payload, priv)
  const doc = { v: 1, alg: "ed25519", payload: payload.toString("base64"), sig: sig.toString("base64") }
  const out = arg("out", path.join(dir, "manifest-good.json"))
  fs.writeFileSync(out, JSON.stringify(doc, null, 2) + "\n", "utf8")
  fs.writeFileSync(path.join(dir, "test-pubkey.txt"), pub + "\n", "utf8")
  // 自验用测试公钥,不用生产公钥
  const ok = crypto.verify(null, payload, crypto.createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" }), sig)
  console.log("示范清单已签名(独立测试钥匙,不碰生产私钥):", out, ok ? "自验通过" : "自验失败")
  console.log("  测试公钥(单测要用这把):" + pub.slice(0, 24) + "…")
  console.log("  生产公钥(未参与本次签名):" + pubkeySpki().slice(0, 24) + "…")
  console.log("  ⚠ 用生产公钥验这份素材必须失败 —— 这正是「测试素材不是生产签名」的证明")
  try {
    const okProd = crypto.verify(null, payload,
      crypto.createPublicKey({ key: Buffer.from(pubkeySpki(), "base64"), format: "der", type: "spki" }), sig)
    console.log("  用生产公钥验这份测试素材:", okProd ? "居然通过了(不对,请检查钥匙)" : "失败(符合预期)")
  } catch {}
  return ok ? 0 : 1
}
if (require.main === module) process.exit(main())
module.exports = { canonical, sign, verifyFile, testKeyPair, readZipEntry, slimProblems, SLIM_NAME }
