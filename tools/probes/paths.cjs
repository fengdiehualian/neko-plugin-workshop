// 探针与自检脚本的路径解析(issue #13:别再写死 C:\Users\Administrator\...)。
// 约定:环境变量优先,其次按 %USERPROFILE% 推导,最后才退回本机已知路径。
// 全部脚本从这里取路径,换机器只需要设几个环境变量(或什么都不设,用推导值)。
const fs = require("fs")
const os = require("os")
const path = require("path")

const HOME = os.homedir()

function firstExisting(list) {
  for (const p of list) if (p && fs.existsSync(p)) return p
  return ""
}
// 工坊安装实例(带 _zcode/_engine 的那份):打包与底座素材的来源
function installDir() {
  return (
    process.env.NEKO_INSTALL_DIR ||
    firstExisting([
      path.join(process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local"), "Programs", "NEKOWorkshop"),
      path.join(HOME, "AppData", "Local", "Programs", "NEKOWorkshop"),
    ])
  )
}
// 隔离测试实例(UI 自检与安全复验的对象,绝不是用户真实实例)
function testDir() {
  return (
    process.env.WB_TEST_DIR ||
    firstExisting([path.join(HOME, "dev", "_wb_test"), path.join(HOME, "_wb_test")]) ||
    path.join(HOME, "dev", "_wb_test")
  )
}
function feedDir() {
  return (
    process.env.WB_FEED_DIR ||
    firstExisting([path.join(HOME, "dev", "_wb_feed"), path.join(HOME, "_wb_feed")]) ||
    path.join(HOME, "dev", "_wb_feed")
  )
}
function gitExe() {
  return (
    process.env.GIT_BIN ||
    firstExisting([
      path.join(HOME, "dev", "tools", "PortableGit", "1.3.0", "cmd", "git.exe"),
      path.join(HOME, ".workbuddy", "binaries", "PortableGit", "versions", "1.3.0", "cmd", "git.exe"),
      "C:\\Program Files\\Git\\cmd\\git.exe",
    ]) ||
    "git"
  )
}
function bunExe() {
  const inst = installDir()
  return (
    process.env.BUN_BIN ||
    firstExisting([
      inst && path.join(inst, "_bin", "bun.exe"),
      path.join(HOME, ".bun", "bin", "bun.exe"),
    ]) ||
    "bun"
  )
}
function nodeExe() {
  return (
    process.env.NODE_BIN ||
    firstExisting([
      path.join(HOME, "dev", "tools", "node24", "node-v24.14.0-win-x64", "node.exe"),
      process.execPath,
    ]) ||
    "node"
  )
}
function zcodeDir() {
  const inst = installDir()
  return process.env.NEKO_ZCODE_DIR || (inst ? path.join(inst, "_zcode") : "")
}
// 脚本自己所在的仓库根(不用到处 __dirname/../..)
const REPO = path.resolve(__dirname, "..", "..")


// 临时目录(截图/解包/演练都用它,别写死 C:\Users\<某人>\AppData\Local\Temp)
function tmpDir() {
  return process.env.NEKO_TMP_DIR || path.join(os.tmpdir() || path.join(HOME, "AppData", "Local", "Temp"), "")
}
// 真实安装实例的 runtime(只有排查「装好的工坊」时才用;绝不往里面写业务数据)
function installRuntimeDir() {
  const inst = installDir()
  return inst ? path.join(inst, "runtime") : ""
}
// 本机市场语料(仓库内 market-corpus;历史探针曾指向已删除的 dev/market-plugins)
function corpusDir() {
  return (
    process.env.NEKO_CORPUS_DIR ||
    firstExisting([path.join(REPO, "market-corpus"), path.join(HOME, "dev", "market-plugins")]) ||
    path.join(REPO, "market-corpus")
  )
}

// 真实工坊的默认端口(用户安装实例,见 src/studio/config.mjs):探针/自检的目标绝不允许指向它
const REAL_PORT = 5099
// 隔离测试实例(_wb_test,与 tools/verify-security.cjs 的 5199 同一份)的默认地址:探针默认只打这里
const TEST_URL = "http://127.0.0.1:5199"
function testUrl() {
  return process.env.WB_TEST_URL || TEST_URL
}
// 目标地址守卫(参照 tools/probes/sandbox-shot.mjs 的 assertNotReal):拒绝 5099 真实实例与非回环地址。
// 违反时抛错,调用方用 guardTarget() 或 catch 后退出,保证在起浏览器/发请求之前就停住。
function assertNotRealTarget(raw, what = "目标") {
  let u
  try { u = new URL(String(raw)) } catch { throw new Error(`${what}不是合法 URL: ${raw}`) }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`${what}必须是 http/https 地址: ${raw}`)
  const port = Number(u.port || (u.protocol === "https:" ? 443 : 80))
  if (port === REAL_PORT) {
    throw new Error(`${what} ${raw} 指向真实工坊端口 ${REAL_PORT}(用户真实安装实例),拒绝执行;请改用隔离实例(默认 ${TEST_URL},或用 --url 显式指定隔离实例)`)
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
    throw new Error(`${what} ${raw} 不是本机回环地址,拒绝执行(只允许隔离实例 ${TEST_URL})`)
  }
  return u
}
// 从命令行取目标:--url <地址> 优先,其次第一个 http(s) 位置参数,都没有就落到隔离实例默认地址
function urlFromArgv(argv = process.argv.slice(2)) {
  const i = argv.indexOf("--url")
  if (i >= 0) {
    const v = argv[i + 1]
    if (!v || v.startsWith("--")) throw new Error("--url 需要给出隔离实例地址")
    return v
  }
  return argv.find((a) => /^https?:\/\//i.test(a)) || testUrl()
}
// 解析并校验目标(去掉尾斜杠);校验不过抛错
function targetUrl(argv = process.argv.slice(2)) {
  const raw = urlFromArgv(argv)
  assertNotRealTarget(raw, "目标")
  return raw.replace(/\/+$/, "")
}
// 探针入口直接用:校验不过打印原因并以退出码 2 中止(不碰真实实例)
function guardTarget(argv = process.argv.slice(2)) {
  try { return targetUrl(argv) } catch (e) {
    console.error("[target-guard] " + ((e && e.message) || e))
    process.exit(2)
  }
}

module.exports = {
  REPO, HOME, installDir, testDir, feedDir, gitExe, bunExe, nodeExe, zcodeDir, firstExisting, tmpDir, installRuntimeDir, corpusDir,
  REAL_PORT, TEST_URL, testUrl, assertNotRealTarget, urlFromArgv, targetUrl, guardTarget,
}
