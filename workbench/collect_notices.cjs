// 清点 market-corpus 里第三方源码的真实许可证,生成 THIRD_PARTY_NOTICES.md 与机器可读副本 workbench/notices.json(issue #13/#8)
// 关键:不写「都是 MIT」这种没核对过的话——#8 就是嫌许可声明与事实不符。
//
// 用法:node workbench/collect_notices.cjs            # 覆盖写上面两个文件
//       node workbench/collect_notices.cjs --check   # 只比对、不写盘:与已提交的文件不一致就退 1,并指出差异从第几行开始
//
// 这个脚本是整文件覆盖写,不留手写段。所以声明里的每句话都要在这里有对应的代码:手改进
// THIRD_PARTY_NOTICES.md 的内容,下一次重跑就没了(v1.2.87 的运行时包说明与「3.1 Windows 首装的运行时包」
// 那一节此前就只存在于已提交的文件里,生成器里没有对应代码,重跑会被冲掉——issue #17/#29)。
// 版本号、提交号、文件名这类数据从登记文件读,不在这里抄第二份。
const fs = require("fs")
const path = require("path")

const ROOT = path.resolve(__dirname, "..")
const CORPUS = path.join(ROOT, "market-corpus")
const OUT = path.join(ROOT, "THIRD_PARTY_NOTICES.md")
const MACHINE = path.join(ROOT, "workbench", "notices.json")
const CHECK = process.argv.includes("--check")
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")) } catch { return null } }

// 目录列表不能直接用文件系统给的顺序:Windows 的 NTFS 按「转大写后逐码元」排,Linux 的 ext4 按目录里的散列顺序排,
// 同一段 readdirSync 在两个平台上顺序不同,生成物就对不上已提交的(--check 进了 CI 之后在 ubuntu 上红过一次)。
// 统一按 NTFS 的口径排序:已提交的两份生成物本来就是这个顺序,哪台机器重新生成结果都一样。
const byNtfs = (a, b) => {
  const ua = a.toUpperCase(), ub = b.toUpperCase()
  if (ua !== ub) return ua < ub ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}
const listDir = (dir) => fs.readdirSync(dir).sort(byNtfs)

// --check 的比较:渲染结果与已提交的文件逐字节比。只有两处例外,都是「不是内容的差异」——
//   · 末行「生成于:YYYY-MM-DD」是运行当天的日期,比它的话隔天必红,--check 就没人看了;只差日期时单独说一句,不算漂移;
//   · 已提交文件的 CRLF 先归一成 LF 再比:THIRD_PARTY_NOTICES.md 没钉 eol,Windows 上 core.autocrlf=true 的检出是 CRLF,
//     不归一的话 --check 只在 Linux 上能过(生成器自己写出去的永远是 LF;归一发生时会打出来)。
const DATE_LINE = /^生成于:\d{4}-\d{2}-\d{2}$/
const maskDate = (s) => s.split("\n").map((l) => (DATE_LINE.test(l) ? "生成于:#" : l)).join("\n")
function firstDiff(have, want) {
  const a = maskDate(have).split("\n"), b = maskDate(want).split("\n")
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return { line: i + 1, have: a[i] === undefined ? "(没有这一行)" : a[i], want: b[i] === undefined ? "(没有这一行)" : b[i] }
  }
  return null
}
/** 已提交的 file 与生成器现在的输出 want 比对;打印结论,返回是否一致。 */
function checkOne(file, want, shown) {
  let have = null
  try { have = fs.readFileSync(file, "utf8") } catch {}
  if (have === null) { console.log("✗ " + shown + ":还没有这个文件(先不带 --check 跑一次,再提交)"); return false }
  if (Buffer.from(have, "utf8").equals(Buffer.from(want, "utf8"))) { console.log("✓ " + shown + ":与生成器输出逐字节一致"); return true }
  const lf = have.replace(/\r\n/g, "\n")
  const had = (lf.split("\n").find((l) => DATE_LINE.test(l)) || "").slice(4)
  const now = (want.split("\n").find((l) => DATE_LINE.test(l)) || "").slice(4)
  if (maskDate(lf) === maskDate(want)) {
    console.log("✓ " + shown + ":与生成器输出一致" + (have === lf ? "" : "(已提交文件的行尾按 LF 归一后比)")
      + (had === now ? "" : "(只有末行「生成于」的日期不同:已提交 " + had + ",今天 " + now + ",不计入)"))
    return true
  }
  const d = firstDiff(lf, want)
  console.log("✗ " + shown + ":与生成器输出不一致,差异从第 " + d.line + " 行开始\n    已提交:" + d.have + "\n    生成器:" + d.want)
  return false
}

// _zcode 三件的许可/版本/来源以 workbench/zcode_bundle.json 登记为准(issue #17:
// 声明里要写得出 zcode.cjs 的许可名/版本/来源,不能再只说「随官方发行」;
// 登记读不到时如实写「见登记文件」,不在这里编)
const zbBundle = readJson(path.join(ROOT, "workbench", "zcode_bundle.json"))
const zbFiles = zbBundle && Array.isArray(zbBundle.files) ? zbBundle.files : []
const zbAgent = zbFiles.find((f) => f && f.path === "zcode.cjs") || null
const zbNode = zbFiles.find((f) => f && f.path === "node.exe") || null
// 随包两份许可全文的登记(role: license),license_of 指明它是哪一件的
const zbLicense = (of) => zbFiles.find((f) => f && f.role === "license" && f.license_of === of) || null
const nodeLic = zbLicense("node.exe"), agentLic = zbLicense("zcode.cjs")
const zcodeAgent = {
  version: zbBundle && zbBundle.agentVersion ? String(zbBundle.agentVersion) : "",
  license: zbAgent && zbAgent.license ? String(zbAgent.license) : "",
  repo: zbAgent && zbAgent.upstreamRepo ? String(zbAgent.upstreamRepo) : "",
}

const KINDS = [
  ["MIT", /MIT license|Permission is hereby granted, free of charge/i],
  ["Apache-2.0", /Apache License[,\s]+Version 2\.0|apache\.org\/LICENSE-2\.0/i],
  ["BSD-3-Clause", /BSD 3-Clause|Redistributions in binary form/i],
  ["BSD-2-Clause", /BSD 2-Clause|Simplified BSD/i],
  ["ISC", /Permission to use, copy, modify, and(?:\/or)? distribute this software/i],
  ["MPL-2.0", /Mozilla Public License.*?2\.0/i],
  ["LGPL", /GNU LESSER GENERAL PUBLIC LICENSE|GNU LIBRARY GENERAL PUBLIC LICENSE/i],
  ["AGPL", /GNU AFFERO GENERAL PUBLIC LICENSE/i],
  ["GPL", /GNU GENERAL PUBLIC LICENSE/i],
  ["Unlicense", /This is free and unencumbered software/i],
  ["CC0", /Creative Commons CC0|CC0 1\.0|CC0 1\.0 Universal/i],
  ["GPL-3.0", /GNU GENERAL PUBLIC LICENSE.*Version 3/is],
  ["BSL-1.0", /Boost Software License/i],
  ["Zlib", /This software is provided 'as-is'/i],
]
// 双许可等复合写法:命中多个时按出现顺序记第一个,并在依据里说明
function classify(txt) {
  for (const [name, re] of KINDS) if (re.test(txt)) return name
  return ""
}
// LICENSE 文件不止一种命名/位置,漏找就会把「有许可但没读出来」误报成「无许可」(issue #6)
const LIC_NAMES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENSE-MIT", "LICENCE", "licence", "license", "COPYING", "unlicense", "LICENSE-APACHE", "license.md", "License.txt", "LICENCE.md"]
function findLicenseFile(base) {
  for (const sub of ["", "src", "plugin"]) {
    for (const n of LIC_NAMES) {
      const p = path.join(base, sub, n)
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return { file: (sub ? sub + "/" : "") + n, txt: (() => { try { return fs.readFileSync(p, "utf8").slice(0, 8000) } catch { return "" } })() }
    }
    // 大小写不敏感的兜底扫描(Windows 目录列表大小写混着写很常见)
    try {
      const dir = path.join(base, sub)
      if (!fs.existsSync(dir)) continue
      for (const f of listDir(dir)) {
        if (/^licen[cs]e|^copying|^unlicense/i.test(f) && fs.statSync(path.join(dir, f)).isFile()) {
          return { file: (sub ? sub + "/" : "") + f, txt: (() => { try { return fs.readFileSync(path.join(dir, f), "utf8").slice(0, 8000) } catch { return "" } })() }
        }
      }
    } catch {}
  }
  return null
}
const files = listDir(CORPUS).filter((d) => fs.statSync(path.join(CORPUS, d)).isDirectory())
const rows = []
for (const slug of files) {
  const base = path.join(CORPUS, slug)
  let license = ""
  let licFile = ""
  const found = findLicenseFile(base)
  if (found) { licFile = found.file; license = classify(found.txt) }
  // plugin.toml 里的 license / author 字段也算线索
  let meta = {}
  for (const cand of ["src/plugin.toml", "plugin.toml"]) {
    const p = path.join(base, cand)
    if (fs.existsSync(p)) {
      const t = fs.readFileSync(p, "utf8")
      const g = (k) => (t.match(new RegExp('^' + k + '\\s*=\\s*"([^"]*)"', "im")) || [, ""])[1]
      meta = { licenseField: g("license"), author: g("author"), version: g("version"), homepage: g("homepage") }
      break
    }
  }
  if (!license && meta.licenseField) {
    const f = meta.licenseField.toUpperCase()
    if (/MIT/.test(f)) license = "MIT"
    else if (/APACHE/.test(f)) license = "Apache-2.0"
    else if (/AGPL/.test(f)) license = "AGPL"
    else if (/LGPL/.test(f)) license = "LGPL"
    else if (/GPL/.test(f)) license = "GPL"
    else if (/BSD/.test(f)) license = f
    else if (/ISC/.test(f)) license = "ISC"
    else if (/UNLIC/.test(f)) license = "Unlicense"
    else if (/CC0|PUBLIC/i.test(f)) license = "CC0"
  }
  // 「有 LICENSE 文件但没读出名堂」与「压根没有 LICENSE 文件」必须分开说,
  // 前者是「我们没识别出来」,后者才是「上游确实未声明」(issue #6)
  const state = license || (licFile ? "有 LICENSE 文件但未识别条款" : "未声明(仓库里没有可识别的 LICENSE)")
  rows.push({ slug, license, state, licFile, meta })
}
const tally = {}
for (const r of rows) tally[r.state] = (tally[r.state] || 0) + 1
const unknown = rows.filter((r) => r.state === "未声明(仓库里没有可识别的 LICENSE)").map((r) => r.slug)
const unread = rows.filter((r) => r.state === "有 LICENSE 文件但未识别条款").map((r) => r.slug)

const lines = []
lines.push("# 第三方内容许可声明(THIRD_PARTY_NOTICES)")
lines.push("")
lines.push("本文件由 `node workbench/collect_notices.cjs` 生成,记录仓库内**第三方来源**的许可情况。")
lines.push("改内容后请重跑生成脚本,别手改数字——issue #8/#13 抱怨过「声明与事实不符」。")
lines.push("要改说法就改生成器:本文件是整文件覆盖写的,手改的内容下一次重跑就没了。提交前跑 `node workbench/collect_notices.cjs --check`,它只比对不写盘,与生成器输出不一致就退 1。")
lines.push("")
lines.push("## 0. 重要:市场语料随 Windows 安装包分发(v1.2.64 至 v1.2.88 不随包)")
lines.push("")
lines.push("`market-corpus/` 是第三方插件源码的快照。它的分发口径变过两次,如实写在这里:")
lines.push("")
lines.push("- **v1.2.64 至 v1.2.88:不随包分发。**`.gitattributes` 对 `market-corpus/**` 设了 `export-ignore`,`git archive` 产出的安装载荷不含它;")
lines.push("  需要的人在自己的机器上跑 `node workbench/fetch_corpus.cjs` 自行拉取。")
lines.push("- **v1.2.89 起:随 Windows 安装包 `N.E.K.O.PluginWorkshop-Setup.exe` 分发。**用户(项目维护者)2026-12-08 定「把所有要用到的全部放进 exe」,")
lines.push("  语料全部放进去:安装包里带一份 `corpus.tar.xz`(由 `workbench/build_extras.py` 从发版标签指向的 git 树原样取出),")
lines.push("  安装器在工坊文件夹里没有 `market-corpus` 时把它解进去,已有的语料不动。来源与完整性登记在 `workbench/extras_bundle.json`。")
lines.push("")
lines.push("这样做意味着什么,照实说:下表里「未声明」与「未识别」的那些目录,上游**没有授予再分发许可**;GPL / AGPL / LGPL 的那些带有 copyleft 条款。")
lines.push("项目维护者在知悉这一点之后仍然决定随包分发全部 " + rows.length + " 个目录。每个目录自带的 LICENSE / COPYING / NOTICE 文件原样在 `market-corpus/<目录>/` 里。")
lines.push("如果你是其中某个插件的作者、不希望它被这样分发,请提 issue,下一个版本会移除。")
lines.push("")
lines.push("语料**仍然不进 `payload.zip`**(工坊的程序更新只覆盖程序本体,不改写用户机器上的语料),`workbench/build_payload.py` 的禁含清单与")
lines.push("`workbench/check_package.ps1` 都照旧拦着它。")
lines.push("")
lines.push("> 老用户不受影响:覆盖安装只解包写入载荷里存在的文件,不会删除本机已有语料。")
lines.push("")
lines.push("## 1. 市场语料 `market-corpus/` 的许可判定")
lines.push("")
lines.push("共 **" + rows.length + " 个插件源码目录**,取自官方市场接口(2026-10-26 抓取)。")
lines.push("判定顺序:仓库里的 LICENSE/COPYING 正文(含 `src/` 层级与大小写变体)→ `plugin.toml` 的 license 字段。")
lines.push("")
lines.push("| 判定结果 | 目录数 |")
lines.push("|---|---|")
for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) lines.push("| " + k + " | " + v + " |")
lines.push("")
lines.push("两类「不是许可」的情况要分开看:")
lines.push("")
lines.push("- **有 LICENSE 文件但未识别条款(" + unread.length + " 个)**:文件在,但正文是我们没匹配上的写法。")
lines.push("  这类**不代表无许可**,需要逐个肉眼确认。")
lines.push("- **未声明(" + unknown.length + " 个)**:仓库里根本没有可识别的 LICENSE 文件。")
lines.push("  上游没有授予再分发许可,按「版权所有」对待:工坊只把它当本地阅读参考,**不复制其代码进生成物**;")
lines.push("  它随 Windows 安装包分发是 v1.2.89 起项目维护者知悉后做的决定(见第 0 节)。")
lines.push("")
if (unread.length) {
  lines.push("<details><summary>有 LICENSE 但未识别的 " + unread.length + " 个(待人工确认)</summary>")
  lines.push("")
  lines.push(unread.map((s) => "- `" + s + "`").join("\n"))
  lines.push("")
  lines.push("</details>")
  lines.push("")
}
if (unknown.length) {
  lines.push("<details><summary>无 LICENSE 文件的 " + unknown.length + " 个</summary>")
  lines.push("")
  lines.push(unknown.map((s) => "- `" + s + "`").join("\n"))
  lines.push("")
  lines.push("</details>")
  lines.push("")
}
lines.push("## 2. 逐目录明细")
lines.push("")
lines.push("| 目录 | 判定 | 依据 | plugin.toml 里写的 license |")
lines.push("|---|---|---|---|")
// 排序不用 localeCompare:它跟着系统区域设置走(ZH 与 en 的 ICU 排序规则不同),两端生成物会不一致
for (const r of rows.slice().sort((a, b) => byNtfs(a.slug, b.slug))) {
  lines.push("| `" + r.slug + "` | " + r.state + " | " + (r.licFile ? "`" + r.licFile + "`" : "无 LICENSE 文件") + " | " + (r.meta.licenseField || "—") + " |")
}
lines.push("")
lines.push("## 3. 随包分发的运行时")
lines.push("")
lines.push("工坊安装包(`payload.zip`)除本仓库源码外,只额外携带 `workbench/zcode_bundle.json` 登记的三件,以及其中两件的许可全文:")
lines.push("")
lines.push("| 条目 | 作用 | 来源与许可 | 许可全文在包里的位置 |")
lines.push("|---|---|---|---|")
// Node 的版本号与来源地址读登记。以前这里写「版本见 zcode_bundle.json 的 nodeVersion」,可那个文件是 export-ignore 的,
// 装好的包里根本查不到(issue #17);许可名也从登记读,不再拿语料表里「有没有 MIT 目录」来决定措辞
const nodeVersion = zbBundle && zbBundle.nodeVersion ? String(zbBundle.nodeVersion) : ""
const nodeUpstream = zbNode && zbNode.upstream ? String(zbNode.upstream) : ""
const nodeLicense = zbNode && zbNode.license ? String(zbNode.license) : "MIT"
const licCell = (rec, what) => rec && rec.path
  ? "`_zcode/" + rec.path + "`(" + what + (rec.upstream ? ",取自 " + rec.upstream : "") + ")"
  : "(未登记:先补 workbench/zcode_bundle.json 里 role: license 的条目)"
lines.push("| `_zcode/node.exe` | 跑 ZCode 底座的 Node 运行时 | Node.js 官方发行版二进制"
  + (nodeVersion ? "(版本 `" + nodeVersion + "`" + (nodeUpstream ? ",取自 " + nodeUpstream : "") + ")" : "(版本与来源见 workbench/zcode_bundle.json)")
  + "," + nodeLicense + " 及随附第三方许可 | "
  + licCell(nodeLic, "官方 win-x64 发行包根目录的 LICENSE" + (nodeLic && nodeLic.member ? " `" + nodeLic.member + "`" : "") + ",原样") + " |")
lines.push("| `_zcode/zcode.cjs` | ZCode CLI 主体 | "
  + (zcodeAgent.license ? "**" + zcodeAgent.license + "**(上游 " + (zcodeAgent.repo || "ZCode 官方") + ",见其仓库 LICENSE)" : "许可未登记(先补 workbench/zcode_bundle.json,别在这里编)")
  + (zcodeAgent.version ? ";版本 " + zcodeAgent.version : ";版本见登记文件")
  + ";随 ZCode 官方发行版分发(客户端内置 CLI bundle,非本仓库构建产物);工坊不修改其内容,仅随包放置 | "
  + licCell(agentLic, (agentLic && agentLic.license ? agentLic.license : zcodeAgent.license || "其") + " 许可全文,Apache 官方原文") + " |")
lines.push("| `_zcode/provider/zcode-builtin.json` | 工坊内置 provider 清单 | 本仓库生成,随本仓库许可 | —(本仓库自己的文件) |")
lines.push("")
// 下面两段(v1.2.87 起的运行时包、3.1 Windows 首装的运行时包)此前只手写在已提交的 THIRD_PARTY_NOTICES.md 里,
// 这里的对应代码还是「仅支持覆盖升级 / 首次安装请使用完整便携包」的旧说法,重跑就把手写的冲掉了(issue #17/#29)。
// 文字照手写的搬进来;包名、版本、文件名从登记读,不抄第二份。v1.2.87 / v1.2.26 是历史版本号,写在这里是对的。
// Windows 首装运行时包的登记:版本、构建变体、许可全文在包里的位置都以它为准
const wbBundle = readJson(path.join(ROOT, "workbench", "win_bundle.json"))
const wbByPath = (p) => wbBundle && Array.isArray(wbBundle.files) ? (wbBundle.files.find((f) => f && f.path === p) || null) : null
const wbBun = wbByPath("_bin/bun.exe"), wbPy = wbByPath("_py/")
const wbBunLic = wbBun && wbBun.license ? wbBun.license : null, wbPyLic = wbPy && wbPy.license ? wbPy.license : null
// 包名是 v1.2.87 那次发布定下的历史事实:登记读不到时也还是这个名字(win_bundle.json 的 nameRule 写明它不许改)
const wbName = wbBundle && wbBundle.bundle && wbBundle.bundle.name ? String(wbBundle.bundle.name) : "NEKO-runtimes-win-x64.zip"
// 留痕文件(RUNTIME_INFO.json)的名字定在组装脚本里,登记文件没有记:从源码读那一行常量
const wrSrc = (() => { try { return fs.readFileSync(path.join(ROOT, "workbench", "build_win_runtimes.py"), "utf8") } catch { return "" } })()
const wrInfoName = (/^INFO_NAME = "([^"]+)"/m.exec(wrSrc) || [])[1] || ""
lines.push("`_engine`(OpenCode 编译版)在 v1.2.88 及以前从来不进安装包,v1.2.89 起随 Windows 安装包另带(见 3.3)。`_bin`、`_py`、`_site` 自 v1.2.26 起不进 `payload.zip`(issue #30 拍板:`start.cmd` 留包、依赖目录不进包,")
lines.push("check_package 必查与 NOTICES 两条口径就此对齐)——但 `start.cmd` 离了 bun 起不来,所以 **v1.2.87 之前官方安装包只能给老用户升级,新机器装完启动不了**。")
lines.push("v1.2.87 起这三样另成一个运行时包 `" + wbName + "`,放在同一个发布页:安装器发现缺运行时(新机器)时自己下载它,")
lines.push("核过钉在安装器里的 SHA256 再解进安装目录;已有的安装不动它原有的运行时。包内 `start.cmd` 是启动入口,只要求随包的 bun、node 与主程序在,不再要求引擎。")
lines.push("v1.2.89 起安装器不再联网下载:运行时包原样打进了 `Setup.exe`,新机器首装不用联网(见 3.3)。")
lines.push("")
lines.push("### 3.1 Windows 首装的运行时包 `" + wbName + "`")
lines.push("")
lines.push("由 `workbench/build_win_runtimes.py` 在 Windows 上组装;下载地址、版本与 sha256 都登记在 `workbench/win_bundle.json`,工坊不修改它们的内容,只随包放置。")
lines.push("(v1.2.87 至 v1.2.88 不并进 `Setup.exe` 的原因:合计超过 100 MB,码云发布页单个附件传不上去,而码云通道的应用内更新必须是单文件;")
lines.push("v1.2.89 起按用户决定并进了 `Setup.exe`,它因此超过 100 MB:码云发布页上那一版没有放安装包,v1.2.90 起那边按分卷放,运行时包与清单照旧。)")
lines.push("")
lines.push("| 条目 | 来源与许可 | 许可全文在包里的位置 |")
lines.push("|---|---|---|")
const verOf = (rec) => rec && rec.version ? "`" + String(rec.version) + "`" : "(版本见登记文件)"
// 登记读不到时不拿写死的旧值顶上:如实说「见登记的哪个字段」
const tick = (s, fallback) => (s ? "`" + s + "`" : fallback)
// Python 构建变体的名字(install_only_stripped)写在登记 variant 字段的开头;CPython 的主版本号取版本串的前两段
const wbPyVariant = wbPy && wbPy.variant ? (/^[a-z0-9_]+/.exec(String(wbPy.variant)) || [""])[0] : ""
const wbPyMajor = wbPy && wbPy.version ? String(wbPy.version).split(/[.+]/).slice(0, 2).join(".") : ""
const wbReq = tick(wbBundle && wbBundle.site && wbBundle.site.requirements, "workbench/win_bundle.json 的 site.requirements 所指的清单")
const wbNotices = tick(wbBundle && wbBundle.notices && wbBundle.notices.path, "workbench/win_bundle.json 的 notices.path 所指的文件")
const wbInfo = tick(wrInfoName, "workbench/build_win_runtimes.py 的 INFO_NAME 常量所指的文件")
lines.push("| `" + (wbBun ? wbBun.path : "_bin/bun.exe") + "` | Bun 官方发行版二进制(版本 " + verOf(wbBun)
  + (wbBun && wbBun.flavor ? "," + String(wbBun.flavor) + " 构建" : "") + ")。Bun 本身是 MIT;它静态链接的 JavaScriptCore / WebKit 是 LGPL-2,连同静态链接的其它库,许可以 Bun 上游的 LICENSE.md 为准 | "
  + tick(wbBunLic && wbBunLic.path, "(Bun 的许可全文在包里的位置见登记的 license.path)") + "(Bun 上游 LICENSE.md 原样) |")
lines.push("| `" + (wbPy ? wbPy.path : "_py/") + "` | CPython " + (wbPyMajor || "3.11") + "(python-build-standalone 项目的构建,版本 " + verOf(wbPy)
  + (wbPyVariant ? "," + wbPyVariant : "") + "),PSF License 2.0 及随附的第三方许可 | "
  + tick(wbPyLic && wbPyLic.path, "(CPython 的许可全文在包里的位置见登记的 license.path)") + " |")
lines.push("| `_site/` | 按 " + wbReq + "(两端共用的清单)用随包 Python 原生安装的第三方 Python 包,各包的许可见各自的 dist-info | 包根目录的 " + wbNotices + "(索引与 `_site` 许可表,构建时生成) |")
lines.push("")
lines.push("`_py/` 里随包的其它库文件(OpenSSL、libffi、SQLite、Tcl/Tk、zlib 的 `.dll` 与 MSVC 运行库)列在 " + wbNotices + " 的表里,")
lines.push("与 " + wbInfo + " 的 `pySharedLibs` 字段;这些库的许可全文不在本包内,见各项目的发布页。运行时包**不带 `_engine`**(引擎自 v1.2.89 起由安装器另带,见 3.3)。")
lines.push("")
// Linux 首装包是另一回事:为了「解压即用」,它把 bun / node / Python 运行时和 _site 也打了进去。
// 上面「从不进安装包」说的是 Windows 的安装包,这里不分开声明的话,声明就与事实不符(#8/#13 的老问题)。
// 版本以 workbench/linux_bundle.json 的登记为准(与 zcode_bundle.json 同一体例);登记读不到就如实写「见登记文件」,不在这里编。
const lbBundle = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, "workbench", "linux_bundle.json"), "utf8")) } catch { return null }
})()
const lbVersion = (p) => {
  const f = lbBundle && Array.isArray(lbBundle.files) ? lbBundle.files.find((x) => x && x.path === p) : null
  return f && f.version ? String(f.version) : ""
}
const lbBun = lbVersion("_bin/bun")
const lbNode = lbVersion("_zcode/node")
const lbPython = lbVersion("_py/")
const lbNodeSame = Boolean(lbNode && zbBundle && zbBundle.nodeVersion && lbNode === String(zbBundle.nodeVersion))
lines.push("### 3.2 Linux 首装包额外随带的运行时")
lines.push("")
lines.push("上面「不进 `payload.zip`」说的是 Windows 的更新载荷。Linux 首装包 `N.E.K.O.PluginWorkshop-linux-x64.tar.gz`(由 `workbench/build_linux.py` 在 Linux 上组装)为了让用户解压后直接能用,**另外随包携带**下表的运行时;")
lines.push("它们不进 Windows 的 `payload.zip`。下载地址、版本与 sha256 都登记在 `workbench/linux_bundle.json`;工坊不修改它们的内容,只随包放置。")
lines.push("")
lines.push("| 条目 | 来源与许可 | 许可全文在包里的位置 |")
lines.push("|---|---|---|")
lines.push("| `_bin/bun` | Bun 官方发行版二进制" + (lbBun ? "(版本 `" + lbBun + "`)" : "(版本见登记文件)")
  + "。Bun 本身是 MIT;它静态链接的 JavaScriptCore / WebKit 是 LGPL-2,连同静态链接的其它库,许可以 Bun 上游的 LICENSE.md 为准 | `_bin/LICENSE.md`(Bun 上游 LICENSE.md 原样) |")
lines.push("| `_zcode/node` | Node.js 官方 linux-x64 发行版" + (lbNode ? "(版本 `" + lbNode + "`" + (lbNodeSame ? ",与上表 `_zcode/node.exe` 同版本" : "") + ")" : "(与上表 `_zcode/node.exe` 同版本,版本见登记文件)")
  + ",MIT 及随附第三方许可 | `_zcode/LICENSE`(Node 官方发行包根目录的 LICENSE 原样) |")
lines.push("| `_py/` | CPython 3.11(python-build-standalone 项目的构建" + (lbPython ? ",版本 `" + lbPython + "`" : "") + "),PSF License 2.0 及随附的第三方许可 | `_py/lib/python3.11/LICENSE.txt` |")
lines.push("| `_site/` | 按 `workbench/requirements-linux.txt` 用随包 Python 原生安装的第三方 Python 包,各包的许可见各自的 dist-info | 包根目录的 `LINUX-RUNTIMES-NOTICES.md`(索引与 `_site` 许可表,构建时生成) |")
lines.push("")
// 两份许可全文两端都带、放在同名位置(issue #17 把 Windows 这一侧补齐了)。是不是同一串字节,对着两份登记比了再说:
// Node 的 LICENSE 各平台发行包行尾不同(Windows 包是 CRLF),不能想当然写成「同一份」
const lbNodeLic = lbBundle && Array.isArray(lbBundle.files) ? ((lbBundle.files.find((x) => x && x.path === "_zcode/node") || {}).license || null) : null
const lbApache = lbBundle && lbBundle.zcode && lbBundle.zcode.licenseFile ? lbBundle.zcode.licenseFile : null
const sameBytes = (a, b) => Boolean(a && b && a.sha256 && a.sha256 === b.sha256 && a.size === b.size)
lines.push("`_zcode/zcode.cjs` 与 `_zcode/provider/zcode-builtin.json` 两端逐字节相同(从已发布的 Windows 安装包里原样取出,登记见 `workbench/zcode_bundle.json`)。")
lines.push("两份许可全文两端都带、放在同名位置:`_zcode/LICENSE` "
  + (sameBytes(lbNodeLic, nodeLic) ? "两端是同一串字节" : "两端不是同一串字节(各取自本平台官方发行包根目录,哈希分别登记在 `linux_bundle.json` 与 `zcode_bundle.json`)") + ";")
lines.push("`_zcode/LICENSE-APACHE-2.0.txt` "
  + (sameBytes(lbApache, agentLic) ? "两端是同一串字节(仓库里的 `" + (lbApache.file || agentLic.file) + "`)" : "两端不是同一串字节(哈希分别登记在 `linux_bundle.json` 与 `zcode_bundle.json`)") + "。")
lines.push("Linux 首装包**不带 `_engine`**,也不带市场语料与便携版 git(v1.2.89 的「全放进 exe」目前只做了 Windows 安装包)。")
lines.push("")
// v1.2.89 起 Windows 安装包另带的三件(用户 2026-12-08 定「把所有要用到的全部放进 exe」)。来源、版本与 sha256 以
// workbench/extras_bundle.json 的登记为准(与 zcode_bundle.json 同一体例);登记读不到就如实写「见登记文件」,不在这里编
const exBundle = readJson(path.join(ROOT, "workbench", "extras_bundle.json"))
const exItems = exBundle && exBundle.items && typeof exBundle.items === "object" ? exBundle.items : {}
const exGit = exItems.git || null, exEngine = exItems.engine || null
const exEngineSrc = exEngine && exEngine.source ? exEngine.source : null
const exEngineFiles = exEngine && Array.isArray(exEngine.files) ? exEngine.files : []
const exEngineExe = exEngineFiles.find((f) => f && f.path === "_engine/opencode-cli.exe") || null
const exEngineLic = exEngineFiles.find((f) => f && f.path === "_engine/LICENSE-OpenCode.txt") || null
const exShort = (h) => (h ? "`" + String(h).slice(0, 12) + "…`" : "(哈希见登记文件)")
lines.push("### 3.3 v1.2.89 起 Windows 安装包 `N.E.K.O.PluginWorkshop-Setup.exe` 另带的三件")
lines.push("")
lines.push("用户(项目维护者)2026-12-08 定「把所有要用到的全部放进 exe」「码云先不管」。v1.2.89 起 `Setup.exe` 里除了载荷和 3.1 的运行时包,还带下表三件。")
lines.push("它们不进 `payload.zip`(工坊的自更新只覆盖程序本体),由安装器在工坊文件夹里缺什么补什么,用户已有的原样保留;")
lines.push("来源、版本与 sha256 登记在 `workbench/extras_bundle.json`,组装脚本是 `workbench/build_extras.py`(出包前后各核一遍,任何一项对不上就不出包);工坊不修改它们的内容,只随包放置。")
lines.push("")
lines.push("| 条目 | 来源与许可 | 许可全文在包里的位置 |")
lines.push("|---|---|---|")
lines.push("| `_engine/opencode-cli.exe` | OpenCode 编译版"
  + (exEngineExe && exEngineExe.builtWith ? "(用 " + String(exEngineExe.builtWith) + " 编译的单文件程序)" : "")
  + (exEngineSrc ? ",取自本项目 " + String(exEngineSrc.upstream || "早期版本") + " 发布的 `" + String(exEngineSrc.archive || "?") + "` 里的 `"
    + String(exEngineSrc.member || "?") + "`(sha256 " + exShort(exEngineExe && exEngineExe.sha256) + ")" : "(来源见登记文件)")
  + ",**MIT**。它的上游仓库地址与 OpenCode 版本号在本项目里没有登记过,如实写在这里;编译它的 Bun 本身也是 MIT | "
  + (exEngineLic ? "`_engine/LICENSE-OpenCode.txt`(OpenCode 上游仓库的 MIT 全文原样,取自 " + String(exEngineLic.source || "其仓库") + ")" : "(未登记:先补 workbench/extras_bundle.json 里许可全文的条目)") + " |")
lines.push("| `market-corpus/` | 第三方插件源码快照(" + rows.length + " 个目录,在 `corpus.tar.xz` 里),许可逐目录不同:见第 0 至 2 节 | 各目录自带的 LICENSE / COPYING / NOTICE |")
lines.push("| `_tools/git/` | Git for Windows 的官方便携版 MinGit(版本 " + (exGit && exGit.version ? "`" + String(exGit.version) + "`" : "见登记文件")
  + ",官方 zip `" + (exGit && exGit.archive ? String(exGit.archive) : "?") + "` 原样,不重打包,sha256 " + exShort(exGit && exGit.sha256) + ");**GPL-2.0**(带 Git for Windows 的例外条款)。"
  + "它自带的第三方组件(curl、OpenSSL、zlib 等)各按其许可 | `_tools/git/LICENSE.txt`(根目录);各组件的许可全文在 `_tools/git/` 下的 `share/licenses/` 目录里 |")
lines.push("")
lines.push("运行时包 `NEKO-runtimes-win-x64.zip` 从 v1.2.87 起用的是同一份组装产物(v1.2.89 没有重新组装,里面的文件逐字节不变),")
lines.push("所以它附带的 `WINDOWS-RUNTIMES-NOTICES.md` 还是 v1.2.87 生成的那一份,开头有两句是 v1.2.89 之前的做法:「安装包在新机器上首次安装时,会从发布页取回 `NEKO-runtimes-win-x64.zip`」")
lines.push("和「`_engine`(OpenCode 引擎)不在包里:安装包从来不带它」。以本节为准:v1.2.89 起安装包里就带着运行时包和 OpenCode 引擎。")
lines.push("生成器 `workbench/build_win_runtimes.py` 里的说法已经改过,下一次重新组装运行时包时这两句会跟着更新。")
lines.push("")
let vendored = null
lines.push("## 4. 仓库里的第三方文本与副本(逐条实测)")
lines.push("")
{
  // deep-dive(neko-plugin-dev 深度专题)走「钉版 + 按需拉取」:仓库里不存正文,
  // 钉版清单是 references/neko-plugin-dev-pin.json —— 署名段必须**无条件输出**,
  // 不能因为本机没拉过目录就让声明丢掉这一节(issue #16 的教训:声明与事实不符)。
  const pinPath = path.join(ROOT, "packs/neko-plugin/skill/neko-plugin-dev/references/neko-plugin-dev-pin.json")
  if (fs.existsSync(pinPath)) {
    let pin = null
    try { pin = JSON.parse(fs.readFileSync(pinPath, "utf8")) } catch {}
    if (pin && pin.source) {
      lines.push("### deep-dive(neko-plugin-dev 深度专题):钉版 + 按需拉取,仓库不存正文")
      lines.push("")
      lines.push("- 上游仓库:" + pin.source + "(MIT;版权人见其 LICENSE。PR #14 评审后按「文档出库」口径落地)")
      lines.push("- 钉版:版本 `" + (pin.version || "?") + "` / commit `" + (pin.commit || "?") + "`;`archive_sha256` `" + (pin.archive_sha256 || "?") + "`;树哈希 `computedHash` `" + (pin.computedHash || "?") + "`")
      lines.push("- 拉取入口:`node workbench/pull_skill_docs.cjs`(以本钉版为准);**正文不随安装包分发**,装机版按需自取")
      lines.push("")
    }
  }
}
lines.push("")
lines.push("以前这一段最容易被含混过去:把 `references/**` 整片说成「本仓库文档」。这里按实测分开写。")
lines.push("")
{
  const crypto = require("crypto")
  const sha = (p) => { try { return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex") } catch { return "" } }
  const SKILL = path.join(ROOT, "packs/neko-plugin/skill/neko-plugin-dev/references")
  // (a) market-examples:与 market-corpus 逐字节相同的第三方副本
  const ME = path.join(SKILL, "market-examples")
  let meLines = []
  if (fs.existsSync(ME)) {
    for (const slug of listDir(ME).filter((d) => fs.statSync(path.join(ME, d)).isDirectory())) {
      const src = path.join(ME, slug)
      const files = []
      const walk = (d, rel) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => byNtfs(a.name, b.name))) {
          if (e.isDirectory()) { walk(path.join(d, e.name), rel ? rel + "/" + e.name : e.name); continue }
          files.push([rel ? rel + "/" + e.name : e.name, sha(path.join(d, e.name))])
        }
      }
      walk(src, "")
      const row = rows.find((r) => r.slug === slug)
      meLines.push([slug, files.length, (row && row.license) || "未声明(没有可识别的 LICENSE)"])
      lines.push("- `market-examples/" + slug + "`:" + files.length + " 个文件,"
        + "与 `market-corpus/" + slug + "` 逐字节相同,许可判定:**" + ((row && row.license) || "未声明") + "**"
        + (row && row.file ? "(依据 `" + row.file + "`)" : "(仓库里没有 LICENSE 文件)"))
    }
    lines.push("")
    lines.push("处理方式:这三份是语料里三个「许可未声明」目录的同内容副本,**不进 `payload.zip`**:`market-examples` 与 `market-examples/**` 都设了 `export-ignore`,")
    lines.push("`build_payload.py` 的 FORBIDDEN 与 `check_package.ps1` 的禁含清单同样拦住它;开发仓里仍保留(要读源码时它是现成的精读范例)。")
    lines.push("装机版读 `market-corpus/<目录>/src`:v1.2.89 起 Windows 安装器自带语料,没有的话用本机 `node workbench/fetch_corpus.cjs` 取回。")
  } else {
    lines.push("- `market-examples/` 不在工作区(新克隆未取语料),本段只作说明。")
  }
  lines.push("")
  // (a2) rbb:同样是钉版 + 按需拉取,正文不在仓库里。署名段也不能因目录缺失而消失。
  const RBB_PIN = path.join(SKILL, "rbb-pin.json")
  if (fs.existsSync(RBB_PIN)) {
    let pin = null
    try { pin = JSON.parse(fs.readFileSync(RBB_PIN, "utf8")) } catch {}
    if (pin && pin.source) {
      lines.push("### `reuse_before_build`(先搜后建,`" + pin.source + "`)")
      lines.push("")
      lines.push("- 上游:`" + pin.source + "`,**MIT**,版权人 `1-dcjiang`(上游 `src/LICENSE`)。2026-11-25 核对(钉版升 0.3.23 后复核,许可未变)。")
      lines.push("- 引用范围:" + (pin.files || "?") + " 个文件(插件源码、`skills/reuse-before-build/` 正典与 references/scripts)。")
      lines.push("- **正文不进本仓库**:上游 commit `" + (pin.commit || "?") + "`(版本 `" + (pin.version || "?") + "`)钉在")
      lines.push("  `market-corpus/corpus.lock.json` 的 `" + (pin.slug || "reuse_before_build") + "` 条目(`vendored:false`,只记 source / 完整 SHA / 树哈希),")
      lines.push("  用时 `" + (pin.pull || "node workbench/pull_rbb.cjs") + "` 拉到 `" + (pin.corpus_root || "market-corpus/reuse_before_build/src") + "`。钉版详情见")
      lines.push("  `packs/neko-plugin/skill/neko-plugin-dev/references/rbb-pin.json`。")
      lines.push("- 分发口径:**不随包分发**。正文不在仓库里,所以既不进 `payload.zip`,也不在 v1.2.89 起随 Windows 安装包分发的 `corpus.tar.xz` 里(那一份是从 git 树里取的);")
      lines.push("  `build_payload.py` 经 `git archive` 生成的载荷不含这份源码,但 `make-exe.ps1 -Stage` 按工作树压缩,不遵守 `export-ignore`——若 `$Stage` 里已有拉取的正文,")
      lines.push("  先删除 `market-corpus/reuse_before_build` 再打包,或改用 `build_payload.py`。")
      lines.push("  引用方若要把正文随包带上,必须自行补上游 MIT 全文与版权声明。")
      lines.push("- 与第 5 节的关系:这批是上游版权文本,不属于「本仓库生成物」,不适用本仓库 MIT。")
      lines.push("")
    }
  }
  // (a3) plugin-forge:照 rbb 那一段的写法,钉版信息读 forge-pin.json(issue #51:声明里要写得出完整提交号,
  // 与「为什么锁提交、不锁标签」)。此前这里只有第 2 节通用表里的一行,提交号在声明里零命中。
  // 与 rbb 有一处必须如实区分:rbb 的正文根本不在仓库里;forge 的语料在开发仓库里(git 跟踪),所以从 v1.2.89 起在随 Windows 安装包
  // 分发的 corpus.tar.xz 里(不进 payload.zip 这一点没变)。
  // 许可与版权人从本机语料的 src/LICENSE 现读(读不到就如实说没读到),不凭记忆写。
  let forge = null
  try { forge = JSON.parse(fs.readFileSync(path.join(SKILL, "forge-pin.json"), "utf8")) } catch {}
  if (forge && forge.source) {
    const forgeRow = rows.find((r) => r.slug === forge.slug)
    const forgeDir = path.join(CORPUS, String(forge.slug || ""))
    const forgeLic = (() => { try { return fs.readFileSync(path.join(forgeDir, "src", "LICENSE"), "utf8") } catch { return "" } })()
    // 版权人取 LICENSE 里的版权行,去掉「Copyright (c) 年份」
    const forgeOwner = (/^Copyright\s*(?:\(c\))?\s*\d{4}\s*(.+?)\s*$/im.exec(forgeLic) || [])[1] || ""
    const forgeHasNotice = (() => { try { return fs.statSync(path.join(forgeDir, "src", "NOTICE")).isFile() } catch { return false } })()
    const forgeRef = String(forge.ref || ""), forgeCommit = String(forge.commit || ""), forgeVersion = String(forge.version || "")
    // 现状:ref 写的是分支名 main。改钉成标签或提交号之后,「为什么锁提交、不锁标签」那一条就不成立了,要跟着改这段文字
    const onBranch = forgeRef === "main"
    lines.push("### `" + forge.slug + "`(插件制造专家团,`" + forge.source + "`)")
    lines.push("")
    lines.push("- 上游:`" + forge.source + "`,**" + (forgeRow && forgeRow.license ? forgeRow.license : "许可判定见第 2 节") + "**"
      + (forgeLic
        ? "(依据本机语料的 `src/LICENSE`,每次生成时现读" + (forgeOwner ? ";版权人 `" + forgeOwner + "`" : "") + ")"
          + (forgeHasNotice ? "。另有一份 `NOTICE`,是署名与设计致谢,自己写明不附加许可条件" : "")
        : "(本机没有这份语料,`src/LICENSE` 没读到;判定见第 2 节)") + "。")
    if (forge.fork_of) {
      lines.push("- **fork 来源**:`" + forge.source + "` 是 N.E.K.O 插件工坊维护者的 fork,**" + (forge.fork_note || "经原作者同意 fork")
        + "**;原上游 `" + forge.fork_of + "` 已归档(只读)。版权声明与许可全文(`src/LICENSE`、`src/NOTICE`)原样保留;"
        + "fork 在归档时的 main 之后还有自己的提交,本仓库钉的是 fork main 上的提交(commit、`archive_sha256`、`computedHash` 见下一条),不再与上游归档时的 main 相同。")
    }
    lines.push("- **正文在开发仓库里**:v1.2.64 至 v1.2.88 不进安装包,v1.2.89 起随 Windows 安装包分发(见第 0 节)。上游 `" + forgeRef + "` 上的完整提交 `" + forgeCommit + "`(版本 `" + forgeVersion
      + "`,照上游的 `" + String(forge.version_source || "?") + "`);`archive_sha256` `" + String(forge.archive_sha256 || "?")
      + "`;树哈希 `computedHash` `" + String(forge.computedHash || "?") + "`;共 " + String(forge.files || "?") + " 个文件,落盘在 `"
      + String(forge.corpus_root || "?") + "`。")
    lines.push(onBranch
      ? "- **为什么锁提交、不锁标签**(issue #51):工坊的试运行面板要调 forge 的 `sandbox.py run` 子命令,它在 `v" + forgeVersion
        + "` 标签之后才加进 `" + forgeRef + "`,标签指向的提交里还没有。所以 `ref` 如实写 `" + forgeRef + "`、不写成标签;上游发了含 `run` 的标签就切回标签。"
      : "- 钉的是 `" + forgeRef + "` 上的这个提交(`ref` 不是分支名,没有「锁提交、不锁标签」这回事)。")
    lines.push("- 拉取与核对:`" + String(forge.pull || "node workbench/pull_forge.cjs") + "`。钉版记了两处:`market-corpus/corpus.lock.json` 的 `"
      + forge.slug + "` 条目与 `packs/neko-plugin/skill/neko-plugin-dev/references/forge-pin.json`,两处不一致由 `test/forge-wire.test.ts` 拦。")
    lines.push("- 分发口径:**v1.2.89 起随 Windows 安装包分发**——在 `corpus.tar.xz` 里,与整个语料一起;上游的 MIT 全文与版权声明(连同其 `NOTICE`)都在语料目录里原样带上。")
    lines.push("  它**不进 `payload.zip`**:语料在开发仓库里(git 跟踪),`market-corpus/**` 仍是 `export-ignore`,`build_payload.py` 经 `git archive` 生成的载荷不含它,")
    lines.push("  `FORBIDDEN` 与 `check_package.ps1` 的禁含清单同样拦着。`make-exe.ps1 -Stage` 按工作树压缩,不遵守 `export-ignore`——那条路不要带着 `market-corpus` 出包。")
    lines.push("- 与第 5 节的关系:这批是上游版权文本,不属于「本仓库生成物」,不适用本仓库 MIT。")
    lines.push("")
  }
  // (b) experts/neko-plugin-ops:README 自陈吸收自两个 MIT agent 集
  const EX = path.join(ROOT, "experts/neko-plugin-ops")
  if (fs.existsSync(EX)) {
    const files = []
    for (const sub of ["references", "agents"]) {
      const d = path.join(EX, sub)
      if (!fs.existsSync(d)) continue
      for (const f of fs.readdirSync(d).sort()) {
        if (fs.statSync(path.join(d, f)).isFile()) files.push([sub + "/" + f, sha(path.join(d, f))])
      }
    }
    lines.push("### `experts/neko-plugin-ops/`(专家团文本)")
    lines.push("")
    lines.push("该团 `README.md` 自陈:多名成员的能力**吸收自**开源 agent 集合")
    lines.push("[msitarzewski/agency-agents](https://github.com/msitarzewski/agency-agents) 与其中文版")
    lines.push("[jnMetaCode/agency-agents-zh](https://github.com/jnMetaCode/agency-agents-zh)。")
    lines.push("两个上游 2026-11-16 实测**均存在、均为 MIT**(GitHub API license=MIT)。")
    lines.push("所以这里是「按 MIT 分发并保留上游署名」,不是「本仓库原创」;逐文件的对应关系尚未建立,")
    lines.push("下表先把现状哈希钉住,日后改动或补映射时能看出差异。")
    lines.push("")
    lines.push("| 文件 | 字节 | SHA-256(现算) |")
    lines.push("|---|---|---|")
    for (const [rel, h] of files) {
      const p = path.join(EX, ...rel.split("/"))
      lines.push("| `experts/neko-plugin-ops/" + rel + "` | " + fs.statSync(p).size + " | `" + h + "` |")
    }
    lines.push("")
    vendored = {
      market_examples: meLines.map(([slug, n, lic]) => ({ slug, files: n, license: lic })),
      experts: {
        upstreams: ["https://github.com/msitarzewski/agency-agents", "https://github.com/jnMetaCode/agency-agents-zh"],
        upstream_license: "MIT(2026-11-16 实测)",
        files: files.map(([rel, h]) => ({ path: rel, sha256: h })),
      },
    }
  }
}
lines.push("")
lines.push("## 5. 本仓库生成物")
lines.push("")
lines.push("工坊生成的插件脚手架(`packs/neko-plugin/templates/**`)与本仓库自写的官方文档快照")
lines.push("(`packs/neko-plugin/skill/neko-plugin-dev/references/**`,**不含第 4 节所列的第三方副本与派生文本**)按本仓库 MIT 许可分发。")
lines.push("references 下的官方文档属于 N.E.K.O. 项目文档,由工作台同步而来,引用时以文档站为准(见 `SKILL.md` 的「唯一事实来源」条目)。")
lines.push("")
lines.push("第 4 节那两类不归在这里:`market-examples/**` 是第三方市场插件的逐字节副本(许可未声明,已不进包),")
lines.push("`experts/neko-plugin-ops` 的提示词文本吸收自两个 MIT 上游(保留上游署名,不是本仓库原创)。")
lines.push("")
lines.push("**不存在的说法**:本文件不声称「forge / 其他仓库反向引用本工程」,也不声称市场语料「改写自」本仓库任何代码——")
lines.push("此前评审意见指出这类表述与事实不符(issue #8),现在明细以上面第 2 节的实测判定为准。")
lines.push("")
lines.push("## 6. 本仓库的 MIT 全文")
lines.push("")
// 版权行从仓库 LICENSE 里读,别写 <年份> <持有人> 这种空模板:
// 空模板会让人以为「还没填」,而且和 LICENSE 里的真实声明不一致(issue #6)
let licHead = ""
try {
  licHead = fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8")
} catch {}
const copyrightLine = (licHead.match(/^Copyright.*$/im) || [""])[0]
lines.push("```")
if (copyrightLine) {
  lines.push(licHead.trim())
} else {
  lines.push("(读不到仓库根 LICENSE,请补上;MIT 全文应出现在 LICENSE 里,不该在这里重复一份空模板)")
}
lines.push("```")
lines.push("")
lines.push("生成于:" + new Date().toISOString().slice(0, 10))
const text = lines.join("\n") + "\n"

// 明细表也存一份机器可读版,给测试用;_zcode 随包三件的许可/版本/来源一并镜像进来
// (来源同为 zcode_bundle.json,声明文档与机器可读副本不会各说各话)。
// 随包的两份许可全文另记在 licenseTexts(issue #17):上面「许可全文在包里的位置」那一列读的就是这几条登记
const zcodeSection = zbBundle && Array.isArray(zbBundle.files)
  ? {
      nodeVersion: zbBundle.nodeVersion || "",
      agentVersion: zbBundle.agentVersion || "",
      files: zbBundle.files.filter((f) => !(f && f.role === "license")).map((f) => ({
        path: f.path, license: f.license || (f.role === "runtime" ? "MIT" : f.role === "provider" ? "本仓库 MIT" : ""),
        upstreamRepo: f.upstreamRepo || (f.role === "runtime" ? f.upstream : ""),
        source: f.upstream || "",
      })),
      licenseTexts: zbBundle.files.filter((f) => f && f.role === "license").map((f) => ({
        path: "_zcode/" + f.path, of: f.license_of || "", license: f.license || "",
        size: f.size || 0, sha256: f.sha256 || "", source: f.upstream || "",
      })),
    }
  : null
const machine = JSON.stringify({ total: rows.length, tally, unknown, rows: rows.map((r) => ({ slug: r.slug, license: r.license, file: r.licFile, field: r.meta.licenseField || "" })), vendored, zcode: zcodeSection }, null, 1) + "\n"
console.log("目录总数:" + rows.length)
console.log("许可分布:" + JSON.stringify(tally))
console.log("未声明清单(前 20):" + unknown.slice(0, 20).join(", "))
if (CHECK) {
  // 只比对、不写盘:声明文档与机器可读副本都要对得上(只比文档的话,副本停在旧版也能过)
  const ok = [checkOne(OUT, text, "THIRD_PARTY_NOTICES.md"), checkOne(MACHINE, machine, "workbench/notices.json")].every(Boolean)
  console.log(ok ? "--check 通过:两个文件都与生成器输出一致"
    : "--check 没过:重跑 node workbench/collect_notices.cjs 后提交(要改说法就改生成器,别手改生成物)")
  process.exit(ok ? 0 : 1)
}
fs.writeFileSync(OUT, text, "utf8")
fs.writeFileSync(MACHINE, machine, "utf8")
console.log("已写 " + OUT + " 与 workbench/notices.json")
