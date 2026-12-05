#!/bin/bash
# TEMP(2026-12-06): Linux 移植迭代期的诊断台脚本,只由 .github/workflows/linux-diag.yml 在 ubuntu runner 上执行。
# 合并回 main 之前连同那个 workflow 一起删掉。这里只做只读的环境探查与跑测试,不读凭据、不打印任何 token。
# 第 1 轮(WP5):bun 在 Linux 上 spawn 的行为(带 #!/bin/sh 的假脚本、按 PATH 找裸命令、找不到 / 没有执行位时发什么事件、
# 退出码是几)、进程树的 /proc 形状、以及 CI 后三步(语料锁 / static_check / syntax_check)在这台机器上的结果。
# 每一行结果都带标签,便于从日志里抄结论。实验用的临时文件都放在一个临时目录里,跑完删掉。

set +x
echo "=== diag start: $(date -u +%FT%TZ) on $(uname -a) ==="
echo "bun: $(command -v bun) $(bun --version) | node: $(command -v node) $(node --version) | python: $(command -v python) $(python --version 2>&1)"
echo "cwd: $(pwd)"
W=$(mktemp -d "${RUNNER_TEMP:-/tmp}/neko-diag-XXXXXX")
D="$W/bin-fake"
E="$W/bin-empty"
mkdir -p "$D" "$E"
BUN="$(command -v bun)"
echo "scratch: $W"

echo "--- exec facts ---"
grep -E ' /tmp ' /proc/mounts || echo "/tmp is not a separate mount"
ls -ld "$W" "$D"

echo "--- fake programs (@D@ replaced with the fake PATH dir) ---"
cat > "$D/ok3" <<'EOF'
#!/bin/sh
{ echo "ran ok3: $0=$0 args=$* pid=$$"; /usr/bin/ps -o pid=,ppid=,pgid=,sid=,comm= -p $$; echo "PATH=$PATH"; } > "@D@/ok3.status" 2>&1
printf '%s\n' "$@" > "@D@/ok3.args"
exit 3
EOF
cat > "$D/noexec" <<'EOF'
#!/bin/sh
exit 0
EOF
cat > "$D/xdg-open" <<'EOF'
#!/bin/sh
printf '%s\n' "$0 | $*" >> "@D@/xdg.status"
exit 3
EOF
cat > "$D/chromium" <<'EOF'
#!/bin/sh
printf '%s\n' "$$" > "@D@/browser-pid"
printf '%s\n' "$@" > "@D@/browser-args"
exit 0
EOF
sed -i "s|@D@|$D|g" "$D/ok3" "$D/xdg-open" "$D/chromium"
chmod 0755 "$D/ok3" "$D/xdg-open" "$D/chromium"
chmod 0644 "$D/noexec"
ls -l "$D"
head -c 60 "$D/xdg-open" | od -c | head -3

cat > "$W/spawn-probe.cjs" <<'EOF'
const { spawn, spawnSync } = require("node:child_process")
const fs = require("node:fs")
const [mode, D, E] = process.argv.slice(2)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const out = (o) => process.stdout.write("PROBE " + JSON.stringify(o) + "\n")
const read = (f) => { try { return fs.readFileSync(f, "utf8") } catch { return null } }
const drop = (f) => { try { fs.rmSync(f, { force: true }) } catch {} }

function watch(label, cmd, args, opts, waitMs) {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const ev = []
    let child
    try { child = spawn(cmd, args, opts) }
    catch (e) { out({ label, thrown: String((e && e.code) || e), message: String(e && e.message) }); return resolve() }
    const mark = (n, extra) => ev.push(n + (extra ? ":" + extra : "") + "@" + (Date.now() - t0) + "ms")
    child.on("error", (e) => mark("error", (e && e.code) || e))
    child.on("spawn", () => mark("spawn"))
    child.on("exit", (c, s) => mark("exit", c + "/" + s))
    let errText = ""
    let outText = ""
    if (child.stderr) child.stderr.on("data", (b) => { errText += String(b) })
    if (child.stdout) child.stdout.on("data", (b) => { outText += String(b) })
    child.on("close", (c, s) => mark("close", c + "/" + s))
    setTimeout(() => {
      out({ label, pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode, events: ev, stdout: outText.slice(0, 240), stderr: errText.slice(0, 240) })
      try { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL") } catch {}
      resolve()
    }, waitMs)
  })
}

async function inner() {
  const url = "http://127.0.0.1:1"
  out({ label: "env", PATH: process.env.PATH, execPath: process.execPath, version: process.version })
  for (const f of ["ok3.status", "ok3.args", "xdg.status", "browser-pid", "browser-args"]) drop(D + "/" + f)

  await watch("E1 ok3(0755) stdio=ignore", D + "/ok3", ["--app=" + url], { stdio: "ignore", detached: false }, 1500)
  out({ label: "E1 files", status: read(D + "/ok3.status"), args: read(D + "/ok3.args") })
  drop(D + "/ok3.status"); drop(D + "/ok3.args")

  await watch("E2 ok3(0755) stdio=pipes", D + "/ok3", ["--app=" + url], { stdio: ["ignore", "pipe", "pipe"] }, 1500)
  out({ label: "E2 files", status: read(D + "/ok3.status"), args: read(D + "/ok3.args") })
  drop(D + "/ok3.status"); drop(D + "/ok3.args")

  await watch("E3 noexec(0644) stdio=ignore", D + "/noexec", [], { stdio: "ignore", detached: false }, 3000)
  await watch("E4 noexec(0644) stdio=pipes", D + "/noexec", [], { stdio: ["ignore", "pipe", "pipe"] }, 1500)

  await watch("E5 bare xdg-open stdio=ignore shell=false", "xdg-open", [url], { stdio: "ignore", shell: false }, 2000)
  out({ label: "E5 files", xdg: read(D + "/xdg.status") })
  drop(D + "/xdg.status")

  await watch("E6 bare xdg-open stdio=pipes", "xdg-open", [url], { stdio: ["ignore", "pipe", "pipe"] }, 2000)
  out({ label: "E6 files", xdg: read(D + "/xdg.status") })
  drop(D + "/xdg.status")

  const t0 = Date.now()
  const ev = []
  const c = spawn("xdg-open", [D], { stdio: "ignore", detached: true })
  c.on("error", (e) => ev.push("error:" + ((e && e.code) || e) + "@" + (Date.now() - t0) + "ms"))
  c.on("exit", (code, sig) => ev.push("exit:" + code + "/" + sig + "@" + (Date.now() - t0) + "ms"))
  c.unref()
  await sleep(2000)
  out({ label: "E7 bare xdg-open detached+unref (the /api/reveal way)", events: ev, exitCode: c.exitCode, signalCode: c.signalCode, xdg: read(D + "/xdg.status") })
  drop(D + "/xdg.status")

  await watch("E8 fake chromium(0755) stdio=ignore", D + "/chromium", ["--app=" + url], { stdio: "ignore", detached: false }, 1500)
  out({ label: "E8 files", pid: read(D + "/browser-pid"), args: read(D + "/browser-args") })

  await watch("E9 control: sh -c 'exit 5' stdio=ignore", "sh", ["-c", "exit 5"], { stdio: "ignore" }, 1500)
  await watch("E10 /bin/sh <ok3> stdio=ignore (interpreter by abs path)", "/bin/sh", [D + "/ok3"], { stdio: "ignore" }, 1500)
}

function outer() {
  const forced = process.env.PROBE_PATH || ""
  const r = spawnSync(process.execPath, [__filename, "inner", D, E], { env: { ...process.env, PATH: forced }, encoding: "utf8" })
  process.stdout.write(r.stdout || "")
  process.stderr.write(r.stderr || "")
  out({ label: "outer", forced, status: r.status })
}

if (mode === "inner") inner().then(() => process.exit(0), (e) => { out({ label: "inner failed", error: String(e && e.stack || e) }); process.exit(1) })
else if (mode === "outer") outer()
else { out({ label: "usage", usage: "spawn-probe.cjs inner|outer <fakePath> <emptyPath>" }); process.exit(2) }
EOF

echo "##### S1a spawn probe: initial PATH = normal #####"
timeout 90 "$BUN" "$W/spawn-probe.cjs" inner "$D" "$E"
echo "S1a exit $?"
echo "##### S1b spawn probe: initial PATH = fake dir (has fake xdg-open / chromium) #####"
PATH="$D" timeout 90 "$BUN" "$W/spawn-probe.cjs" inner "$D" "$E"
echo "S1b exit $?"
echo "##### S1c spawn probe: initial PATH = empty dir #####"
PATH="$E" timeout 90 "$BUN" "$W/spawn-probe.cjs" inner "$D" "$E"
echo "S1c exit $?"
echo "##### S1d spawn probe: parent bun spawns the probe with env PATH = fake dir (the way the tests start the studio) #####"
PROBE_PATH="$D" timeout 90 "$BUN" "$W/spawn-probe.cjs" outer "$D" "$E"
echo "S1d exit $?"
echo "##### S1e spawn probe: parent bun spawns the probe with env PATH = empty dir #####"
PROBE_PATH="$E" timeout 90 "$BUN" "$W/spawn-probe.cjs" outer "$D" "$E"
echo "S1e exit $?"

echo "--- S2 the real /usr/bin/xdg-open under different PATH values ---"
/usr/bin/xdg-open http://127.0.0.1:9/ ; echo "real xdg-open, normal PATH: exit $?"
PATH="$E" /usr/bin/xdg-open http://127.0.0.1:9/ ; echo "real xdg-open, PATH=empty dir: exit $?"
PATH="$D" /usr/bin/xdg-open http://127.0.0.1:9/ ; echo "real xdg-open, PATH=fake dir: exit $?"

echo "--- S3 shape of a detached stage process with a detached grandchild in /proc (like case.tree) ---"
cat > "$W/tree-probe.cjs" <<'EOF'
const { spawn } = require("node:child_process")
const stage = spawn(process.execPath, ["-e", `
  const { spawn } = require("node:child_process")
  const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" })
  g.unref()
  require("node:fs").writeFileSync(process.argv[2], JSON.stringify({ parent: process.pid, grand: g.pid }))
  setTimeout(() => {}, 60000)
`, process.argv[2]], { detached: true, stdio: "ignore" })
stage.unref()
setTimeout(() => {}, 120000)
EOF
"$BUN" "$W/tree-probe.cjs" "$W/tree.json" &
TREE_PROBE=$!
for i in $(seq 1 60); do [ -f "$W/tree.json" ] && break; sleep 0.1; done
cat "$W/tree.json"; echo
P=$(sed -E 's/.*"parent":([0-9]+).*/\1/' "$W/tree.json")
G=$(sed -E 's/.*"grand":([0-9]+).*/\1/' "$W/tree.json")
/usr/bin/ps -o pid=,ppid=,pgid=,sid=,stat=,comm= -p "$P,$G"
echo "self ppid: $(awk '{print "ppid=" $4 " pgrp=" $5 " sid=" $6}' /proc/$$/stat 2>/dev/null)"
echo "stat field check (pid of this shell, fields 4/5/22 expected 1): $(cut -d' ' -f4,5 /proc/$$/stat)"
kill -9 "$G" "$P" 2>/dev/null
kill -9 "$TREE_PROBE" 2>/dev/null
wait 2>/dev/null
echo "tree procs cleaned"

echo "--- S4 CI step: corpus lock (offline) ---"
node workbench/fetch_corpus.cjs --locked --verify-only 2>&1 | tail -n 25
echo "S4 corpus-lock exit ${PIPESTATUS[0]}"

echo "--- S5 CI step: static_check ---"
python tools/static_check.py 2>&1 | tail -n 40
echo "S5 static_check exit ${PIPESTATUS[0]}"

echo "--- S6 CI step: syntax_check ---"
python tools/syntax_check.py 2>&1 | tail -n 60
echo "S6 syntax_check exit ${PIPESTATUS[0]}"

rm -rf "$W"
echo "=== diag end: $(date -u +%FT%TZ) (scratch removed: $([ -e "$W" ] && echo no || echo yes)) ==="
