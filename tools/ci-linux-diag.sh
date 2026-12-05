#!/bin/bash
# TEMP(2026-12-06): Linux 移植迭代期的诊断台脚本,只由 .github/workflows/linux-diag.yml 在 ubuntu runner 上执行。
# 合并回 main 之前连同那个 workflow 一起删掉。这里只做只读的环境探查与跑测试,不读凭据、不打印任何 token
# (打印子进程环境时只挑 PATH / SHELL / HOME 三项)。
# 第 2 轮(WP5):查「开窗口」三条用例在 CI 里红、而第 1 轮的探针里同样的 spawn 都正常这件事。
#   X1 把仓库的主文件和那个测试文件拷进临时目录,原样跑那三条(X1a 复现),再给拷贝里的 wb-studio.mjs 加诊断输出跑两遍:
#      X1b 选项不变,打印 PATH(process.env 与 /proc/self/environ 各一份)、Bun.which、子进程在 /proc 里的 exe/cmdline/environ 与状态;
#      X1c 把子进程的 stdio 改成管道,看子进程自己说了什么。另起三个对照子进程(env / sh / 一个现写的 #!/bin/sh 脚本)。
#   X2 对照矩阵:父进程(普通 bun 与 bun test 各一遍)用 env 选项起子 bun(PATH 指向一个只有假程序的目录),子 bun 再 spawn;
#      外加「spawn 带 env 选项时按谁的 PATH 找裸命令」三条。
# 每一行结果都带标签,便于从日志里抄结论。实验用的临时文件都放在一个临时目录里,跑完删掉。

set +x
echo "=== diag start: $(date -u +%FT%TZ) on $(uname -a) ==="
echo "bun: $(command -v bun) $(bun --version) rev $(bun --revision) | cwd: $(pwd)"
W=$(mktemp -d "${RUNNER_TEMP:-/tmp}/neko-diag-XXXXXX")
R="$W/repo"
mkdir -p "$R/test"
echo "scratch: $W"
BUN="$(command -v bun)"

cp wb-studio.mjs wb-agent-lib.mjs package.json bunfig.toml "$R/"
cp -r src "$R/src"
cp test/wb-studio-crossplatform.test.ts "$R/test/"
# 失败信息里只带输出的最后 1500 字,诊断行一多就把前面的挤掉了:只在拷贝里放宽,好把 [DIAG] 行看全
sed -i 's/\.slice(-1500)/.slice(-12000)/g' "$R/test/wb-studio-crossplatform.test.ts"
echo "scratch test: slice widened x$(grep -c 'slice(-12000)' "$R/test/wb-studio-crossplatform.test.ts")"
cp "$R/wb-studio.mjs" "$W/wb-studio.orig.mjs"

# ---------- 给拷贝里的 wb-studio.mjs 加诊断输出(精确子串替换,每处必须恰好命中一次) ----------
cat > "$W/patch-studio.cjs" <<'EOF'
const fs = require("node:fs")
const [file, variant] = process.argv.slice(2)
let s = fs.readFileSync(file, "utf8")
function rep(from, to) {
  const n = s.split(from).length - 1
  if (n !== 1) { console.log("PATCH-FAIL count=" + n + " for " + from.trim().slice(0, 70)); process.exit(1) }
  s = s.replace(from, () => to)
}
const io = variant === "B" ? '["ignore", "pipe", "pipe"]' : '"ignore"'
const pipes = (name, v) => variant === "B" ? `
    ${v}.stdout.on("data", (b) => console.log("[DIAG] ${name}: child stdout: " + String(b).trim()))
    ${v}.stderr.on("data", (b) => console.log("[DIAG] ${name}: child stderr: " + String(b).trim()))
    ${v}.on("close", (code, sig) => console.log("[DIAG] ${name}: close event code=" + code + " sig=" + sig))` : ""
const probe = (name, v) => `
    ;[200, 1000, 3000].forEach((ms) => setTimeout(() => { try {
      const st = readFileSync("/proc/" + ${v}.pid + "/status", "utf8").split("\\n").filter((l) => /^(Name|State|PPid):/.test(l)).join(" ")
      const cl = readFileSync("/proc/" + ${v}.pid + "/cmdline", "utf8").split("\\0").join(" ")
      let ex = "", en = ""
      try { ex = require("node:fs").readlinkSync("/proc/" + ${v}.pid + "/exe") } catch (e) { ex = "?" + e.code }
      try { en = readFileSync("/proc/" + ${v}.pid + "/environ", "utf8").split("\\0").filter((l) => /^PATH=/.test(l)).join("") } catch (e) { en = "?" + e.code }
      console.log("[DIAG] ${name}: +" + ms + "ms " + st + " exe=" + ex + " cmdline=" + cl + " " + en)
    } catch (e) { console.log("[DIAG] ${name}: +" + ms + "ms /proc gone: " + e.code) } }, ms))`
const KENV = `require("node:fs").readFileSync("/proc/self/environ", "utf8").split("\\0").filter((l) => /^(PATH|SHELL|HOME)=/.test(l)).join(" ; ")`

rep("const boot = async () => {", `const boot = async () => {
  console.log("[DIAG] boot: js PATH=" + process.env.PATH + " | environ " + (${KENV}) + " | argv=" + JSON.stringify(process.argv) + " execArgv=" + JSON.stringify(process.execArgv) + " execPath=" + process.execPath + " bun=" + Bun.version + " cwd=" + process.cwd() + " ppid=" + process.ppid)`)

rep('    const child = spawn(exe, args, { stdio: "ignore", detached: false })', `    try { console.log("[DIAG] window: exe=" + exe + " mode=" + (statSync(exe).mode & 0o777).toString(8) + " head=" + JSON.stringify(readFileSync(exe).subarray(0, 10).toString("latin1")) + " args=" + JSON.stringify(args) + " PATH=" + process.env.PATH + " which(exe)=" + Bun.which(exe) + " which(chromium)=" + Bun.which("chromium") + " which(sh)=" + Bun.which("sh") + " which(xdg-open)=" + Bun.which("xdg-open") + " cwd=" + process.cwd()) } catch (e) { console.log("[DIAG] window: precheck failed " + e) }
    ;(() => {
      const show = (label, c) => {
        console.log("[DIAG] ctrl " + label + ": pid=" + c.pid)
        c.stdout.on("data", (b) => console.log("[DIAG] ctrl " + label + " stdout: " + String(b).split("\\n").filter((l) => /^(PATH|SHELL|HOME)=/.test(l)).join(" | ")))
        c.stderr.on("data", (b) => console.log("[DIAG] ctrl " + label + " stderr: " + String(b).trim()))
        c.on("error", (e) => console.log("[DIAG] ctrl " + label + " error " + e.code))
        c.on("exit", (code, sig) => console.log("[DIAG] ctrl " + label + " exit " + code + "/" + sig))
      }
      try { show("env", spawn("/usr/bin/env", [], { stdio: ["ignore", "pipe", "pipe"] })) } catch (e) { console.log("[DIAG] ctrl env threw " + e) }
      try { show("sh", spawn("/bin/sh", ["-c", "echo SH_OK"], { stdio: ["ignore", "pipe", "pipe"] })) } catch (e) { console.log("[DIAG] ctrl sh threw " + e) }
      try {
        const f = join(__dirname, "runtime", "diag-ctrl.sh")
        require("node:fs").writeFileSync(f, "#!/bin/sh\\necho CTRL_OK \\"$@\\"\\n", "utf8")
        require("node:fs").chmodSync(f, 0o755)
        show("script", spawn(f, ["a", "--app=x"], { stdio: ["ignore", "pipe", "pipe"] }))
      } catch (e) { console.log("[DIAG] ctrl script threw " + e) }
    })()
    const child = spawn(exe, args, { stdio: ${io}, detached: false })
    console.log("[DIAG] window: spawned pid=" + child.pid)
    child.on("error", (e) => console.log("[DIAG] window: error event code=" + e.code + " msg=" + e.message))
    child.on("exit", (code, sig) => console.log("[DIAG] window: exit event code=" + code + " sig=" + sig))
    child.on("close", (code, sig) => console.log("[DIAG] window: close event code=" + code + " sig=" + sig))${pipes("window", "child")}${probe("window", "child")}`)

rep('      : spawn("xdg-open", [url], { stdio: "ignore", shell: false })', `      : (() => { console.log("[DIAG] sysbrowser: PATH=" + process.env.PATH + " which(xdg-open)=" + Bun.which("xdg-open") + " cwd=" + process.cwd())
          const c = spawn("xdg-open", [url], { stdio: ${io}, shell: false })
          console.log("[DIAG] sysbrowser: spawned pid=" + c.pid)
          c.on("error", (e) => console.log("[DIAG] sysbrowser: error event code=" + e.code))
          c.on("exit", (code, sig) => console.log("[DIAG] sysbrowser: exit event code=" + code + " sig=" + sig))${pipes("sysbrowser", "c")}${probe("sysbrowser", "c")}
          return c })()`)

rep('          spawn("xdg-open", [dirname(full)], { stdio: "ignore", detached: true })', `          ;(() => { console.log("[DIAG] reveal: PATH=" + process.env.PATH + " which(xdg-open)=" + Bun.which("xdg-open"))
            const c = spawn("xdg-open", [dirname(full)], { stdio: ${io}, detached: true })
            c.on("error", (e) => console.log("[DIAG] reveal: error event code=" + e.code))
            c.on("exit", (code, sig) => console.log("[DIAG] reveal: exit event code=" + code + " sig=" + sig))${pipes("reveal", "c")}${probe("reveal", "c")}
            return c })()`)

fs.writeFileSync(file, s)
console.log("PATCHED variant " + variant)
EOF

run_three() {
  # 三条用例原样跑(只换拷贝里的主文件),只留失败详情与诊断行
  timeout 200 "$BUN" test test/wb-studio-crossplatform.test.ts -t "没有执行位|退出码非 0|PATH 上有浏览器" 2>&1 \
    | grep -v '^ *(pass)' | grep -v '^\s*$' | cut -c1-900 | tail -n "$2"
  echo "$1 exit ${PIPESTATUS[0]}"
}

cd "$R"
echo "##### X1a the three tests against an UNPATCHED copy of wb-studio.mjs (reproduce?) #####"
run_three X1a 45
echo "##### X1b patched studio, variant A: same stdio, plus diagnostics #####"
"$BUN" "$W/patch-studio.cjs" "$R/wb-studio.mjs" A
run_three X1b 340
echo "##### X1c patched studio, variant B: child stdio piped so the child's own words are visible #####"
cp "$W/wb-studio.orig.mjs" "$R/wb-studio.mjs"
"$BUN" "$W/patch-studio.cjs" "$R/wb-studio.mjs" B
run_three X1c 340
cp "$W/wb-studio.orig.mjs" "$R/wb-studio.mjs"

# ---------- X2 对照矩阵 ----------
cat > "$R/test/child-probe.cjs" <<'EOF'
const { spawn, spawnSync } = require("node:child_process")
const fs = require("node:fs")
const [bin, dir] = process.argv.slice(2)
const kenv = () => fs.readFileSync("/proc/self/environ", "utf8").split("\0").filter((l) => /^PATH=/.test(l)).join("")
console.log("CHILD js PATH=" + process.env.PATH + " | environ " + kenv() + " | which(xdg-open)=" + Bun.which("xdg-open") + " cwd=" + process.cwd() + " ppid=" + process.ppid)
// A. 照三条用例的起法
const six = ["--user-data-dir=" + dir + "/runtime/edge-profile", "--app=http://127.0.0.1:1", "--window-size=1200,860", "--no-first-run", "--no-default-browser-check", "--disable-features=Translate,msSmartScreenPrompt"]
const a = spawn(bin + "/chromium", six, { stdio: "ignore", detached: false })
a.on("error", (e) => console.log("CHILD chromium error " + e.code))
a.on("exit", (c, s) => console.log("CHILD chromium exit " + c + "/" + s))
a.on("close", (c, s) => console.log("CHILD chromium close " + c + "/" + s))
const n = spawn(bin + "/chromium-noexec", six, { stdio: "ignore", detached: false })
n.on("error", (e) => console.log("CHILD noexec error " + e.code))
n.on("exit", (c, s) => console.log("CHILD noexec exit " + c + "/" + s))
const b = spawn("xdg-open", ["http://127.0.0.1:1"], { stdio: "ignore", shell: false })
b.on("error", (e) => console.log("CHILD xdg error " + e.code))
b.on("exit", (c, s) => console.log("CHILD xdg exit " + c + "/" + s))
// B. 候选修法对照:八种起法各起一个独立的 #!/bin/sh 假脚本(各写自己的 ran-<名>),2 秒后看哪些真跑了
const forms = [
  ["a_plain", (f) => spawn(f, ["x"], { stdio: "ignore", detached: false })],
  ["b_env_process", (f) => spawn(f, ["x"], { stdio: "ignore", detached: false, env: process.env })],
  ["c_env_copy", (f) => spawn(f, ["x"], { stdio: "ignore", detached: false, env: { ...process.env } })],
  ["d_Bun_spawn", (f) => Bun.spawn([f, "x"], { stdout: "ignore", stderr: "ignore" })],
  ["e_sh_script", (f) => spawn("/bin/sh", [f, "x"], { stdio: "ignore", detached: false })],
  ["f_spawnSync", (f) => spawnSync(f, ["x"], { stdio: "ignore" })],
  ["g_no_detached", (f) => spawn(f, ["x"], { stdio: "ignore" })],
  ["h_no_args", (f) => spawn(f, [], { stdio: "ignore", detached: false })],
]
for (const [name, mk] of forms) {
  const f = bin + "/form-" + name
  fs.writeFileSync(f, "#!/bin/sh\nprintf ran > \"" + dir + "/ran-" + name + "\"\nexit 0\n", "utf8")
  fs.chmodSync(f, 0o755)
  try {
    const c = mk(f)
    if (c && typeof c.on === "function") c.on("error", (e) => console.log("CHILD form " + name + " error " + e.code))
  } catch (e) { console.log("CHILD form " + name + " threw " + (e.code || e.message)) }
}
setTimeout(() => {
  console.log("CHILD RAN=" + fs.readdirSync(dir).filter((x) => x.startsWith("ran-")).sort().join(","))
  process.exit(0)
}, 2200)
EOF
cat > "$R/test/child-probe.mjs" <<'EOF'
#!/usr/bin/env bun
import { spawn } from "node:child_process"
import fs from "node:fs"
const [bin, dir] = process.argv.slice(2)
const kenv = () => fs.readFileSync("/proc/self/environ", "utf8").split("\0").filter((l) => /^PATH=/.test(l)).join("")
console.log("CHILD js PATH=" + process.env.PATH + " | environ " + kenv() + " | which(xdg-open)=" + Bun.which("xdg-open") + " cwd=" + process.cwd() + " ppid=" + process.ppid)
const six = ["--user-data-dir=" + dir + "/runtime/edge-profile", "--app=http://127.0.0.1:1", "--window-size=1200,860", "--no-first-run", "--no-default-browser-check", "--disable-features=Translate,msSmartScreenPrompt"]
const a = spawn(bin + "/chromium", six, { stdio: "ignore", detached: false })
a.on("error", (e) => console.log("CHILD chromium error " + e.code))
a.on("exit", (c, s) => console.log("CHILD chromium exit " + c + "/" + s))
const b = spawn("xdg-open", ["http://127.0.0.1:1"], { stdio: "ignore", shell: false })
b.on("error", (e) => console.log("CHILD xdg error " + e.code))
b.on("exit", (c, s) => console.log("CHILD xdg exit " + c + "/" + s))
setTimeout(() => process.exit(0), 2500)
EOF
cat > "$R/test/matrix.cjs" <<'EOF'
const { spawn, spawnSync } = require("node:child_process")
const fs = require("node:fs")
const path = require("node:path")
function makeBin(dir) {
  const bin = path.join(dir, "fake-bin")
  fs.mkdirSync(bin, { recursive: true })
  const body = (name) => `#!/bin/sh\nprintf '%s\\n' "$$" > "${path.join(dir, name + "-pid")}"\nprintf '%s\\n' "$@" > "${path.join(dir, name + "-args")}"\nexit 0\n`
  fs.writeFileSync(path.join(bin, "chromium"), body("chromium"))
  fs.chmodSync(path.join(bin, "chromium"), 0o755)
  fs.writeFileSync(path.join(bin, "chromium-noexec"), "#!/bin/sh\nexit 0\n")
  fs.chmodSync(path.join(bin, "chromium-noexec"), 0o644)
  fs.writeFileSync(path.join(bin, "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${path.join(dir, "xdg.log")}"\nexit 3\n`)
  fs.chmodSync(path.join(bin, "xdg-open"), 0o755)
  return bin
}
function collect(args, opts, ms) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, opts)
    let out = ""
    p.stdout.on("data", (b) => { out += String(b) })
    p.stderr.on("data", (b) => { out += String(b) })
    p.on("error", (e) => { out += "PARENT-ERROR " + e.code })
    p.on("close", (code, sig) => { out += "PARENT-CLOSE " + code + "/" + sig; resolve(out) })
    setTimeout(() => { try { p.kill("SIGKILL") } catch {} resolve(out + " PARENT-TIMEOUT") }, ms).unref()
  })
}
const FILES = ["chromium-pid", "chromium-args", "xdg.log"]
const clean = (dir) => { for (const f of FILES) fs.rmSync(path.join(dir, f), { force: true }); for (const f of fs.readdirSync(dir)) if (f.startsWith("ran-")) fs.rmSync(path.join(dir, f), { force: true }) }
const fileState = (dir) => FILES.map((f) => f + "=" + fs.existsSync(path.join(dir, f))).join(" ") + " | ran=" + fs.readdirSync(dir).filter((f) => f.startsWith("ran-")).length
async function runAll(root, tag) {
  const dir = fs.mkdtempSync(path.join(root, "wbstudio-xplat-"))
  const bin = makeBin(dir)
  const cases = [
    ["R1 cjs child, spawnSync, no cwd", "child-probe.cjs", false, true],
    ["R2 cjs child, async spawn, cwd=dir", "child-probe.cjs", true, false],
    ["R3 mjs child (shebang + ESM), async spawn, cwd=dir", "child-probe.mjs", true, false],
  ]
  for (const [label, script, cwd, sync] of cases) {
    clean(dir)
    const opts = { env: { ...process.env, PATH: bin }, stdio: ["ignore", "pipe", "pipe"] }
    if (cwd) opts.cwd = dir
    let out
    if (sync) { const r = spawnSync(process.execPath, [path.join(__dirname, script), bin, dir], { ...opts, encoding: "utf8" }); out = String(r.stdout) + String(r.stderr) }
    else out = await collect([path.join(__dirname, script), bin, dir], opts, 5000)
    console.log("MATRIX " + JSON.stringify({ tag, label, out: out.replace(/\n/g, " | ").trim(), files: fileState(dir) }))
  }
  // 父进程自己 PATH 是全的:spawn 带 env 选项时,裸命令按谁的 PATH 找?(假 xdg-open 记参数、退 3;真的在受限 PATH 下退 2)
  const envs = [["P1 env={...process.env, PATH:bin}", { ...process.env, PATH: bin }], ["P2 env={PATH:bin}", { PATH: bin }], ["P3 env={} (no PATH)", {}]]
  for (const [label, envObj] of envs) {
    clean(dir)
    const out = await new Promise((resolve) => {
      const c = spawn("xdg-open", ["http://127.0.0.1:1"], { env: envObj, stdio: ["ignore", "pipe", "pipe"] })
      let o = ""
      c.stdout.on("data", (b) => { o += String(b) })
      c.stderr.on("data", (b) => { o += String(b) })
      c.on("error", (e) => { o += "ERROR " + e.code + " " })
      const t = setTimeout(() => { try { c.kill("SIGKILL") } catch {} resolve(o + " TIMEOUT") }, 5000)
      c.on("close", (code, sig) => { clearTimeout(t); resolve(o + " close=" + code + "/" + sig) })
    })
    console.log("MATRIX " + JSON.stringify({ tag, label, out: out.replace(/\n/g, " | ").trim(), "xdg.log": fs.existsSync(path.join(dir, "xdg.log")) }))
  }
}
module.exports = { runAll }
if (require.main === module) runAll(process.argv[2] || "/tmp", process.argv[3] || "plain").then(() => process.exit(0))
EOF
cat > "$R/test/zz-probe.test.ts" <<'EOF'
import { test } from "bun:test"
// @ts-ignore cjs
import { runAll } from "./matrix.cjs"
test("child-probe matrix under bun test", async () => {
  await runAll("/tmp", "buntest /tmp")
  await runAll(process.env.RUNNER_TEMP || "/tmp", "buntest RUNNER_TEMP")
}, 180000)
EOF
echo "##### X2 child-probe matrix: plain bun as the parent #####"
"$BUN" test/matrix.cjs /tmp "plain /tmp" 2>&1 | cut -c1-1100
"$BUN" test/matrix.cjs "${RUNNER_TEMP:-/tmp}" "plain RUNNER_TEMP" 2>&1 | cut -c1-1100
echo "##### X2 child-probe matrix: bun test as the parent #####"
timeout 200 "$BUN" test test/zz-probe.test.ts 2>&1 | grep -v '^ *(pass)' | cut -c1-1100 | tail -n 24
echo "X2 exit ${PIPESTATUS[0]}"

cd /
rm -rf "$W"
echo "=== diag end: $(date -u +%FT%TZ) (scratch removed: $([ -e "$W" ] && echo no || echo yes)) ==="
