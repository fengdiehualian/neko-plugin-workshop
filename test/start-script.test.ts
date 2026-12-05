import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// Linux 版的启动脚本。分两层:
//   ① 文件口径(任何平台都查):存在、#!/bin/sh、LF、git 里记着可执行位;
//   ② 真把脚本跑一遍(只在 Linux 上跑,CI 的 ubuntu runner 就是;别的系统自动跳过——那边没有 /bin/sh、setsid、
//      xdg-open 这一套,跑通了也不说明问题):用假的随包运行时和会记下调用的桩,核对 start.cmd 复刻过来的每条行为。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCRIPT = join(ROOT, "start.sh")
const read = (p: string) => readFileSync(p, "utf8")
// 只认 Linux:macOS 也有 /bin/sh,但它的 /tmp 是指向 /private/tmp 的链接,下面「解在 /tmp 下」那条在那边不成立
const LINUX = process.platform === "linux"

// 工具链不在 PATH 上的开发机用 GIT_BIN / SH_BIN 指过来(与 tools/syntax_check.py 的 SH_BIN 同一体例);
// 一个都没有时那几条按「跳过」处理,不能装作通过。
const firstThatWorks = (cands: string[], args: string[]) => {
  for (const bin of cands.filter(Boolean)) {
    const r = spawnSync(bin, args, { encoding: "utf8", timeout: 20000 })
    if (r.status === 0) return bin
  }
  return ""
}
const GIT = firstThatWorks([process.env.GIT_BIN || "", "git"], ["--version"])
const SH = firstThatWorks([process.env.SH_BIN || "", "sh", "dash"], ["-c", "exit 0"])
/** 跑脚本用的 sh,解析成绝对路径。spawn 是按「传给子进程的那份 PATH」找可执行文件的:没设 SH_BIN 时 SH 只是命令名
 *  ("sh"),而「PATH 上没有 xdg-open」那条用例给脚本换了一份很窄的 PATH,连 sh 都不在里面,进程根本起不来
 *  (第一次 ubuntu CI 就红在这里:Executable not found in $PATH: "sh")。SH_BIN 给的本来就是路径,原样用。
 *  找法照 spawn 的来:逐个 PATH 目录,Windows 上再按 PATHEXT 补扩展名。 */
const SH_PATH = (() => {
  if (!SH || SH.includes("/")) return SH
  const exts = process.platform === "win32" ? ["", ...(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";")] : [""]
  for (const d of (process.env.PATH || "").split(delimiter)) {
    for (const ext of exts) {
      try {
        if (d && statSync(join(d, SH + ext)).isFile()) return join(d, SH + ext)
      } catch {}
    }
  }
  return SH
})()

describe("start.sh(Linux 启动脚本):文件口径", () => {
  test("存在、以 #!/bin/sh 开头、是不带 BOM 的合法 UTF-8", () => {
    const buf = readFileSync(SCRIPT)
    expect(buf.length).toBeGreaterThan(500)
    expect(buf.subarray(0, 10).toString("latin1"), "解释器必须是 /bin/sh:Debian/Ubuntu 上它是 dash,写了 bash 就得装 bash").toBe("#!/bin/sh\n")
    expect(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), "带 BOM 的话第一行就成了 <BOM>#!/bin/sh,内核认不出解释器").toBe(false)
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(buf)).not.toThrow()
  })

  test("换行是 LF、不含 \\r(带 CRLF 的 #!/bin/sh 脚本在 Linux 上直接跑不起来)", () => {
    // 语法门禁的 sh -n 查不出简单的 CRLF 脚本(\r 被当成普通字符),所以按字节钉在这里
    expect(readFileSync(SCRIPT).includes(0x0d)).toBe(false)
    expect(read(".gitattributes"), "没有 text eol=lf 的话,Windows 上 core.autocrlf=true 的机器检出/出包会变成 CRLF").toMatch(/^start\.sh text eol=lf$/m)
  })

  test.skipIf(!GIT)("git 里记的可执行位是 100755(tar 包靠它带上 +x)", () => {
    const r = spawnSync(GIT, ["ls-files", "-s", "start.sh"], { cwd: ROOT, encoding: "utf8" })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout.trim()).toMatch(/^100755 [0-9a-f]{40} 0\tstart\.sh$/)
  })

  test.skipIf(!LINUX)("工作区里的文件本身带可执行位", () => {
    expect(statSync(SCRIPT).mode & 0o111).not.toBe(0)
  })

  test.skipIf(!SH)("sh -n 过得了(用 sh 这一族的解释器查,bash -n 查不出 bash 专有写法)", () => {
    const r = spawnSync(SH, ["-n", SCRIPT], { encoding: "utf8" })
    expect([r.status, r.stderr]).toEqual([0, ""])
  })

  test("规格点名的几样都在(读不了 sh 的机器上也先钉住口径)", () => {
    const src = read(SCRIPT)
    const code = src.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n") // 只看代码,注释里举的例子不算
    // PATH 前置随包 Python、PYTHONPATH 指向 _site;Python 一律 UTF-8
    expect(code).toContain('"$ROOT/_py/bin:$PATH"')
    expect(code).toContain('PYTHONPATH="$ROOT/_site"')
    for (const k of ["PYTHONUTF8=1", "PYTHONIOENCODING=utf-8"]) expect(code).toContain(k)
    // 读配置、探活都用随包的 bun,不依赖 curl / python(_py/bin/python3 在这里只是查一下可执行位的文件路径)
    expect(code.split('"$ROOT/_py/bin/python3"').join("")).not.toMatch(/\b(curl|wget|python3?)\b/)
    expect(code).toContain('"$BUN" -e "$READ_PORT_JS"')
    expect(code).toContain('"$BUN" -e "$PROBE_JS"')
    // 探活只连回环地址:这一条命令上把两种大小写的 no_proxy 都指到 127.0.0.1(bun 的 fetch 连本机也会走 http_proxy)。
    // 钉住是「紧接着探活那一条命令」的前缀赋值:只影响这一次调用,不动用户自己的设置
    expect(code).toMatch(/^ {2}NO_PROXY=127\.0\.0\.1,localhost no_proxy=127\.0\.0\.1,localhost \\\n {4}WB_PROBE_URL="\$URL\/api\/health" WB_PROBE_MS=5000 "\$BUN" -e "\$PROBE_JS" >\/dev\/null 2>&1$/m)
    // 环境里的 CDPATH 不许干扰取安装目录
    expect(code).toMatch(/^unset CDPATH$/m)
    // 锁分支:有浏览器路径就开 app 窗口,参数照规格;没有就在后台 xdg-open、输出丢掉、不等它
    for (const k of ['--user-data-dir="$ROOT/runtime/edge-profile"', '--app="$URL"', "--window-size=1200,860", "--no-first-run"]) {
      expect(code, "缺 " + k).toContain(k)
    }
    expect(code).toContain('( exec $LAUNCH xdg-open "$1" </dev/null >/dev/null 2>&1 ) &')
    // 后台拉起:setsid / nohup,以安装目录为当前目录;错误输出追加到 runtime/launcher-error.log,标准输出丢掉
    expect(code).toContain("command -v setsid")
    expect(code).toContain("command -v nohup")
    expect(code).toMatch(/^cd -- "\$ROOT"/m)
    expect(code).toContain('"$ROOT/runtime/launcher-error.log"')
    expect(code).toContain('mkdir -p -- "$ROOT/runtime"')
    expect(code).toContain('( exec $LAUNCH "$BUN" "$STUDIO" </dev/null >/dev/null 2>>"$ERRLOG" ) &')
    // 守卫:临时目录;随包 bun、node 缺了就拒绝(不再强制要求 OpenCode 引擎);
    // 可执行位的补救办法要带上随包 Python(整包一起丢标记时它也跑不了)
    expect(code).toContain("/tmp/*|/var/tmp/*")
    expect(code).toContain('[ -f "$BUN" ]')
    expect(code).toContain('[ -f "$NODE" ]')
    expect(code).toContain("chmod +x start.sh _bin/bun _zcode/node _py/bin/*")
    expect(code).not.toContain("_engine")
  })
})

// ---------------------------------------------------------------- 真跑一遍(POSIX sh)
// 假的随包 bun:--version 走个过场;-e 里「读端口」那段交给真 bun;「探活」那段看 NEKO_TEST_PROBE:
//   real            交给真 bun 去真的 fetch(用例里配一个真的本地服务)
//   dead / alive    不联网,直接按「没人听」/「活着」回答,并把探的是哪个地址、带了什么 no_proxy 记下来
// 默认 dead:没有任何一条用例会去碰 5099(那可能是谁本机真在用的工坊)。
// 其余参数当作「拉起工坊」,把现场记进文件。
const FAKE_BUN = `#!/bin/sh
case "$1" in
  --version) echo fake-bun; exit 0 ;;
  -e)
    if [ "$NEKO_TEST_PROBE" != "real" ] && [ -n "$WB_PROBE_URL" ]; then
      echo "probe=$WB_PROBE_URL no_proxy=\${no_proxy:-} NO_PROXY=\${NO_PROXY:-}" >> "$NEKO_TEST_PROBES"
      [ "$NEKO_TEST_PROBE" = "alive" ] && exit 0
      exit 1
    fi
    exec "$NEKO_TEST_BUN" "$@" ;;
esac
[ -z "\${NEKO_TEST_STDERR:-}" ] || echo "$NEKO_TEST_STDERR" >&2
{ echo "cwd=$PWD"; for a in "$@"; do echo "arg=$a"; done
  echo "--- env"
  env | LC_ALL=C sort | grep -E '^(PATH|PYTHONPATH|PYTHONUTF8|PYTHONIOENCODING|LANG|LC_ALL|LC_CTYPE)=' || true
  echo "END"
} > "$NEKO_TEST_LAUNCH"
`
// 桩:把「谁被调用、带了什么参数」记进文件。setsid / nohup 记完原样转交(系统里有没有真货都不影响断言)。
const RECORD = `{ echo "CALL $(basename "$0")"; for a in "$@"; do echo "  $a"; done; } >> "$NEKO_TEST_STUBS"`
const STUB_PASS = `#!/bin/sh
${RECORD}
exec "$@"
`
// xdg-open 桩:往标准输出、错误输出各喊一句(脚本必须把它们丢掉,不许漏到终端上);NEKO_TEST_XDG_SLOW 是几就睡几秒
// (模拟没有窗口管理器的桌面:它在后台一直占到浏览器退出);睡不了(系统里没有 sleep)要记下来,免得用例空转着变绿;
// 最后故意用非 0 退出——脚本在后台起它,看不到退出码,地址必须照样给到人。
const STUB_XDG = `#!/bin/sh
${RECORD}
echo "XDG-STDOUT-NOISE"
echo "XDG-STDERR-NOISE" >&2
[ -z "\${NEKO_TEST_XDG_SLOW:-}" ] || { sleep "$NEKO_TEST_XDG_SLOW" || echo "SLEEP-FAILED" >> "$NEKO_TEST_STUBS"; }
echo "DONE" >> "$NEKO_TEST_STUBS"
exit 3
`
const STUB_BROWSER = `#!/bin/sh
${RECORD}
echo "DONE" >> "$NEKO_TEST_STUBS"
`

// 夹具不能放在系统临时目录里:start.sh 有「临时目录守卫」,解在 /tmp 下的安装会被拒。放家目录下,用完删掉。
const HOME = homedir()
const homeIsTemp = /^\/(var\/)?tmp(\/|$)/.test(HOME)
const tmpUsable = LINUX && (() => {
  try { const d = mkdtempSync("/tmp/neko-startsh-probe-"); rmSync(d, { recursive: true, force: true }); return true } catch { return false }
})()
// 只在 Linux 上跑:脚本按 /bin/sh、setsid、xdg-open 这些 Linux 的东西写,别处跑通了也不说明问题
const canRun = LINUX && Boolean(SH) && !homeIsTemp
let BASE = ""
let ELSEWHERE = ""
// 一条用例里要把脚本真跑好几遍的,超时放宽:bun test 默认 5 秒,机器慢一点(每遍要起两次 bun)三遍就贴着线了
const SLOW = 30000

type Fixture = {
  root: string; stub: string; launch: string; stubs: string; probes: string; lock: string; errlog: string
  env: (extra?: Record<string, string>) => Record<string, string>
}

/** 一个假的安装目录(照首装包的布局:带 _py/bin/python3) + 记录调用的桩 */
function fixture(name: string, base = BASE): Fixture {
  const root = join(base, name)
  rmSync(root, { recursive: true, force: true })
  for (const d of ["_bin", "_zcode", "runtime", "stubbin", "_py/bin"]) mkdirSync(join(root, d), { recursive: true })
  copyFileSync(SCRIPT, join(root, "start.sh"))
  chmodSync(join(root, "start.sh"), 0o755) // 不依赖检出时仓库里这个文件带不带可执行位
  writeFileSync(join(root, "_bin", "bun"), FAKE_BUN, { mode: 0o755 })
  writeFileSync(join(root, "_zcode", "node"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  writeFileSync(join(root, "_py", "bin", "python3"), "#!/bin/sh\necho fake-python\n", { mode: 0o755 })
  writeFileSync(join(root, "wb-studio.mjs"), "// fake\n")
  const stub = join(root, "stubbin")
  for (const [n, body] of [["setsid", STUB_PASS], ["nohup", STUB_PASS], ["xdg-open", STUB_XDG]] as const) {
    writeFileSync(join(stub, n), body, { mode: 0o755 })
  }
  writeFileSync(join(root, "fake-browser"), STUB_BROWSER, { mode: 0o755 })
  const launch = join(root, "launch.log")
  const stubs = join(root, "stub.log")
  const probes = join(root, "probe.log")
  // 环境是受控的:不继承 LANG / LC_*(locale 那几条要从不设开始试),PATH 最前面是桩目录
  const env = (extra: Record<string, string> = {}) => ({
    PATH: [stub, process.env.PATH || ""].filter(Boolean).join(delimiter),
    HOME,
    NEKO_TEST_BUN: process.execPath,
    NEKO_TEST_LAUNCH: launch,
    NEKO_TEST_STUBS: stubs,
    NEKO_TEST_PROBES: probes,
    NEKO_TEST_PROBE: "dead",
    ...extra,
  })
  return { root, stub, launch, stubs, probes, lock: join(root, "runtime", "studio.lock"), errlog: join(root, "runtime", "launcher-error.log"), env }
}

/** 让探活那段 JS 交给真 bun 去真的 fetch(用例里要自己起一个真的本地服务) */
const REAL = { NEKO_TEST_PROBE: "real" }

/** 同一个夹具再跑一遍之前把上一轮的记录清掉:runSh 靠记录里的结束标记判断「后台的拉起写完了」,旧标记会让它不等 */
const clearRecords = (fx: Fixture) => { for (const p of [fx.launch, fx.stubs, fx.probes]) rmSync(p, { force: true }) }

/** 给「PATH 上没有 xdg-open」的场景准备一个只放了系统自带命令链接的目录。缺的命令原名返回。 */
function linkSystemTools(dir: string, names: string[]) {
  mkdirSync(dir, { recursive: true })
  const missing: string[] = []
  for (const n of names) {
    const src = ["/usr/bin", "/bin"].map((d) => join(d, n)).find((p) => existsSync(p))
    if (src) symlinkSync(src, join(dir, n))
    else missing.push(n)
  }
  return missing
}

type Run = { rc: number | null; out: string; err: string; ms: number; launched: string; stubs: string; probes: string }
type RunOpts = { env?: Record<string, string>; waitMs?: number; bin?: string; argv?: string[]; cwd?: string }

/** 跑一遍 start.sh(默认从别的目录、用绝对路径、经 sh 调起;bin / argv / cwd 可以换调用方式)。
 *  后台拉起是异步的,waitMs > 0 时等记录写完(END / DONE 标记)再读。
 *  ms 是到脚本退出、输出管道关闭为止用的时间——后台的 xdg-open 没结束,它也该退。 */
function runSh(fx: Fixture, opts: RunOpts = {}): Promise<Run> {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const child = spawn(opts.bin || SH_PATH, opts.argv || [join(fx.root, "start.sh")], { cwd: opts.cwd || ELSEWHERE, env: fx.env(opts.env), stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    child.stdout.on("data", (d) => { out += d })
    child.stderr.on("data", (d) => { err += d })
    const text = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "")
    const done = async (rc: number | null, ms: number) => {
      const t1 = Date.now()
      while (rc === 0 && Date.now() - t1 < (opts.waitMs ?? 0) && !text(fx.launch).includes("\nEND\n") && !text(fx.stubs).includes("\nDONE\n")) {
        await new Promise((r) => setTimeout(r, 40))
      }
      resolve({ rc, out, err, ms, launched: text(fx.launch), stubs: text(fx.stubs), probes: text(fx.probes) })
    }
    child.on("error", (e) => { err += String(e); void done(-1, Date.now() - t0) })
    child.on("close", (code) => { void done(code, Date.now() - t0) })
  })
}

/** 一个此刻没人监听的端口(起一下就关)。 */
const freePort = async () => {
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") })
  const port = srv.port
  srv.stop(true)
  await Bun.sleep(200)
  return port
}
const envLine = (launched: string, name: string) => launched.split("\n").find((l) => l.startsWith(name + "=")) || ""

// 脚本里那段探活 JS,原样拿出来单独跑(http_proxy 那条用例要用它自检前提)
const PROBE_JS = /PROBE_JS='([\s\S]*?)'\n\nstudio_alive\(\) \{/.exec(read(SCRIPT))?.[1] || ""
/** 用真 bun 把探活 JS 跑一次,返回退出码(0 = 活着);null = 没跑完或超时。 */
function probeOnce(url: string, extra: Record<string, string>): number | null {
  const r = spawnSync(process.execPath, ["-e", PROBE_JS], {
    env: { PATH: process.env.PATH || "", HOME, WB_PROBE_URL: url, WB_PROBE_MS: "3000", ...extra },
    encoding: "utf8", timeout: 20000,
  })
  return r.status
}
/** 自检结果:不带 no_proxy、环境里有够不着的 http_proxy 时,这个 bun 的探活退出码。null = 还没测 */
let bareProbeViaProxy: number | null = null

describe.skipIf(!canRun)("start.sh 真跑一遍(假的随包运行时 + 记录调用的桩;目录名故意带空格和中文)", () => {
  beforeAll(async () => {
    BASE = realpathSync(mkdtempSync(join(HOME, ".neko start.sh 测试-"))) // 物理路径:start.sh 自己也是按物理路径算的
    ELSEWHERE = join(BASE, "elsewhere 另一处")
    mkdirSync(ELSEWHERE)
    // 先弄清这台机器上的 bun 认不认 http_proxy(认:探活必须设 no_proxy;不认:设了也无妨)
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") })
    try {
      bareProbeViaProxy = probeOnce(`http://127.0.0.1:${srv.port}/api/health`, { http_proxy: `http://127.0.0.1:${await freePort()}` })
    } finally {
      srv.stop(true)
    }
  })
  afterAll(() => { rmSync(BASE, { recursive: true, force: true }) })

  test("没有锁:以安装目录为当前目录、用 setsid + nohup 把工坊放到后台,环境照 start.cmd 的口径带齐", async () => {
    const fx = fixture("正常启动")
    const r = await runSh(fx, { waitMs: 4000 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(r.out).toContain("http://127.0.0.1:5099")
    expect(r.launched).toContain("cwd=" + fx.root + "\n")
    expect(r.launched).toContain("arg=" + join(fx.root, "wb-studio.mjs") + "\n")
    expect(envLine(r.launched, "PATH"), "PATH 最前面是随包 Python").toBe("PATH=" + join(fx.root, "_py/bin") + ":" + [fx.stub, process.env.PATH || ""].filter(Boolean).join(delimiter))
    expect(envLine(r.launched, "PYTHONPATH")).toBe("PYTHONPATH=" + join(fx.root, "_site"))
    expect(envLine(r.launched, "PYTHONUTF8")).toBe("PYTHONUTF8=1")
    expect(envLine(r.launched, "PYTHONIOENCODING")).toBe("PYTHONIOENCODING=utf-8")
    expect(r.stubs).toContain("CALL setsid\n")
    expect(r.stubs).toContain("CALL nohup\n")
    expect(r.stubs).toContain("  " + join(fx.root, "wb-studio.mjs") + "\n")
    // 拉起之前先探了一次活(这里按「没人听」回答);探活那一次调用带了两种大小写的 no_proxy
    expect(r.probes).toBe("probe=http://127.0.0.1:5099/api/health no_proxy=127.0.0.1,localhost NO_PROXY=127.0.0.1,localhost\n")
    // 工坊的错误输出有地方落:runtime/launcher-error.log 建出来了,启动提示里点了它的名
    expect(existsSync(fx.errlog)).toBe(true)
    expect(read(fx.errlog)).toBe("")
    expect(r.out).toContain("runtime/launcher-error.log")
  })

  test("配置读不出来(JSON 坏了)就用 5099;系统里没有 setsid / nohup 也能拉起", async () => {
    const fx = fixture("配置坏了")
    writeFileSync(join(fx.root, "wb-studio.config.json"), "{oops")
    rmSync(join(fx.stub, "setsid"))
    rmSync(join(fx.stub, "nohup"))
    const r = await runSh(fx, { waitMs: 4000 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(r.out).toContain("http://127.0.0.1:5099")
    expect(r.probes).toContain("probe=http://127.0.0.1:5099/api/health ")
    expect(r.launched).toContain("arg=" + join(fx.root, "wb-studio.mjs") + "\n")
    expect(r.stubs).toBe("")
  })

  test("locale:一个都没设 → 补上 UTF-8;LANG=C → 只补字符处理这一类;LC_ALL 压着 → 改 LC_ALL", async () => {
    const a = fixture("locale 没设")
    let r = await runSh(a, { waitMs: 4000 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(envLine(r.launched, "LANG"), "一个 locale 都没设时 LANG 也会补上").toMatch(/^LANG=.*[Uu][Tt][Ff]-?8$/)
    expect(envLine(r.launched, "LC_CTYPE") + envLine(r.launched, "LC_ALL")).toMatch(/[Uu][Tt][Ff]-?8/)

    const b = fixture("locale LANG=C")
    r = await runSh(b, { env: { LANG: "C" }, waitMs: 4000 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(envLine(r.launched, "LANG"), "用户原来的 LANG 不动").toBe("LANG=C")
    expect(envLine(r.launched, "LC_CTYPE") + envLine(r.launched, "LC_ALL")).toMatch(/[Uu][Tt][Ff]-?8/)

    const c = fixture("locale LC_ALL=C")
    r = await runSh(c, { env: { LANG: "C", LC_ALL: "C" }, waitMs: 4000 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(envLine(r.launched, "LC_ALL"), "LC_ALL 压过其它变量,只能改它").toMatch(/^LC_ALL=.*[Uu][Tt][Ff]-?8$/)
    expect(envLine(r.launched, "LANG")).toBe("LANG=C")
  }, SLOW)

  test("工坊活着 + 锁为空:在后台用系统浏览器打开「配置里的端口」,脚本不等它就返回;不再起第二个服务", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (req) => new Response("x", { status: req.url.endsWith("/api/health") ? 200 : 404 }),
    })
    const url = "http://127.0.0.1:" + srv.port
    try {
      const fx = fixture("活着 锁为空")
      writeFileSync(join(fx.root, "wb-studio.config.json"), JSON.stringify({ port: srv.port }))
      writeFileSync(fx.lock, "")
      // 桩睡 4 秒才退:脚本必须在那之前就返回(真机器上,没有窗口管理器的桌面 xdg-open 会一直占到浏览器退出)
      const r = await runSh(fx, { env: { ...REAL, NEKO_TEST_XDG_SLOW: "4" }, waitMs: 9000 })
      expect([r.rc, r.err]).toEqual([0, ""])
      expect(r.ms, "xdg-open 还没退出,脚本就该返回了").toBeLessThan(2500)
      const call = "  xdg-open\n  " + url + "\n"
      expect(r.stubs).toBe("CALL setsid\n  nohup\n" + call + "CALL nohup\n" + call + "CALL xdg-open\n  " + url + "\nDONE\n")
      expect(r.stubs, "桩没睡成(这台机器上没有 sleep?),这一条等于没验").not.toContain("SLEEP-FAILED")
      expect(r.out).toContain("工坊已经在运行")
      expect(r.out).toContain(url)
      expect(r.out, "xdg-open 的输出不许漏到终端上").not.toContain("XDG-STDOUT-NOISE")
      expect(r.launched).toBe("")
      expect(existsSync(fx.lock), "活着的工坊的锁不动").toBe(true)
    } finally {
      srv.stop(true)
    }
  }, SLOW)

  test("工坊活着 + 锁里有浏览器:按规格的四个参数开 app 窗口(路径带空格中文也完整)", async () => {
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") })
    try {
      const fx = fixture("活着 锁里是浏览器")
      writeFileSync(join(fx.root, "wb-studio.config.json"), JSON.stringify({ port: srv.port }))
      writeFileSync(fx.lock, join(fx.root, "fake-browser") + "\n")
      const r = await runSh(fx, { env: REAL, waitMs: 4000 })
      expect([r.rc, r.err]).toEqual([0, ""])
      const args = "  --user-data-dir=" + join(fx.root, "runtime", "edge-profile") +
        "\n  --app=http://127.0.0.1:" + srv.port + "\n  --window-size=1200,860\n  --no-first-run\n"
      expect(r.stubs).toContain("CALL setsid\n")
      expect(r.stubs).toContain("CALL nohup\n")
      expect(r.stubs).toContain("CALL fake-browser\n" + args + "DONE\n")
      expect(r.stubs).not.toContain("xdg-open")
      expect(r.launched).toBe("")
    } finally {
      srv.stop(true)
    }
  })

  test("工坊活着 + 锁里的浏览器不在了 / 只记了命令名:前者退回系统浏览器,后者到 PATH 上找", async () => {
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") })
    const url = "http://127.0.0.1:" + srv.port
    try {
      const a = fixture("活着 浏览器不在")
      writeFileSync(join(a.root, "wb-studio.config.json"), JSON.stringify({ port: srv.port }))
      writeFileSync(a.lock, join(a.root, "no-such-browser") + "\n")
      let r = await runSh(a, { env: REAL, waitMs: 4000 })
      expect([r.rc, r.err]).toEqual([0, ""])
      expect(r.stubs).toContain("CALL xdg-open\n  " + url + "\nDONE\n")
      expect(r.out).toContain(url)

      const b = fixture("活着 只记命令名")
      writeFileSync(join(b.stub, "chromium"), STUB_BROWSER, { mode: 0o755 })
      writeFileSync(join(b.root, "wb-studio.config.json"), JSON.stringify({ port: srv.port }))
      writeFileSync(b.lock, "chromium")
      r = await runSh(b, { env: REAL, waitMs: 4000 })
      expect([r.rc, r.err]).toEqual([0, ""])
      expect(r.stubs).toContain("CALL chromium\n  --user-data-dir=" + join(b.root, "runtime", "edge-profile") + "\n  --app=" + url + "\n")
      expect(r.stubs).not.toContain("xdg-open")
    } finally {
      srv.stop(true)
    }
  }, SLOW)

  test("PATH 上没有 xdg-open:把地址给人,不算错,也不去起第二个服务", async () => {
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") })
    const url = "http://127.0.0.1:" + srv.port
    try {
      // PATH 里只留桩目录和脚本在这条路上用到的命令(cat)的链接:系统里装没装 xdg-open 都不影响这条
      const fx = fixture("没有 xdg-open")
      rmSync(join(fx.stub, "xdg-open"))
      const sysbin = join(fx.root, "sysbin")
      const missing = linkSystemTools(sysbin, ["cat"])
      writeFileSync(join(fx.root, "wb-studio.config.json"), JSON.stringify({ port: srv.port }))
      writeFileSync(fx.lock, "")
      const r = await runSh(fx, { env: { ...REAL, PATH: [fx.stub, sysbin].join(delimiter) }, waitMs: 800 })
      if (missing.length) {
        console.log("  (这台机器上连 " + missing.join("、") + " 都没有,这条没法验)")
        return
      }
      expect([r.rc, r.err]).toEqual([0, ""])
      expect(r.out).toContain("没法自动打开浏览器")
      expect(r.out).toContain(url)
      expect(r.stubs).toBe("")
      expect(r.launched).toBe("")
      expect(existsSync(fx.lock)).toBe(true)
    } finally {
      srv.stop(true)
    }
  })

  test("没有锁文件但工坊活着:照实说「工坊已在运行」并给地址,不拉起、不开窗口", async () => {
    // 再拉起一个只会在 boot() 里发现已有活实例后悄悄退出,窗口不会开——所以提示里不能说「窗口会自动打开」
    const fx = fixture("没锁但活着")
    const r = await runSh(fx, { env: { NEKO_TEST_PROBE: "alive" }, waitMs: 800 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(r.out).toContain("工坊已在运行,请在浏览器打开:http://127.0.0.1:5099")
    expect(r.out).not.toContain("窗口会自动打开")
    expect(r.launched).toBe("")
    expect(r.stubs).toBe("")
    expect(existsSync(fx.lock)).toBe(false)
  })

  test("工坊没在运行:清掉死锁,接着拉起", async () => {
    const dead = await freePort()
    const fx = fixture("死锁")
    writeFileSync(join(fx.root, "wb-studio.config.json"), JSON.stringify({ port: dead }))
    writeFileSync(fx.lock, "/no/such/browser\n")
    const r = await runSh(fx, { env: REAL, waitMs: 4000 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(existsSync(fx.lock)).toBe(false)
    expect(r.out).toContain("http://127.0.0.1:" + dead)
    expect(r.launched).toContain("arg=" + join(fx.root, "wb-studio.mjs") + "\n")
    expect(r.stubs).not.toContain("fake-browser")
    expect(r.stubs).not.toContain("xdg-open")
  })

  test("探活回的不是 200(404 / 500):当作没活着——清掉死锁,照常拉起", async () => {
    for (const status of [404, 500]) {
      const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x", { status }) })
      try {
        const fx = fixture("回 " + status)
        writeFileSync(join(fx.root, "wb-studio.config.json"), JSON.stringify({ port: srv.port }))
        writeFileSync(fx.lock, "/no/such/browser\n")
        const r = await runSh(fx, { env: REAL, waitMs: 4000 })
        expect([r.rc, r.err], "回 " + status).toEqual([0, ""])
        expect(existsSync(fx.lock), "回 " + status + ":锁不保留").toBe(false)
        expect(r.out).toContain("http://127.0.0.1:" + srv.port)
        expect(r.launched).toContain("arg=" + join(fx.root, "wb-studio.mjs") + "\n")
        expect(r.stubs).not.toContain("xdg-open")
      } finally {
        srv.stop(true)
      }
    }
  }, SLOW)

  test("怎么调用都找得到安装目录:./start.sh、sh start.sh、直接执行、从上一级目录用相对路径", async () => {
    const fx = fixture("调用 方式")
    const studioArg = "arg=" + join(fx.root, "wb-studio.mjs") + "\n"
    const cwdLine = "cwd=" + fx.root + "\n"
    const ways: [string, RunOpts][] = [
      ["sh ./start.sh(在安装目录里)", { argv: ["./start.sh"], cwd: fx.root }],
      ["sh start.sh(只写文件名)", { argv: ["start.sh"], cwd: fx.root }],
      ["./start.sh(直接执行:靠文件自己的 #!/bin/sh 和可执行位)", { bin: join(fx.root, "start.sh"), argv: [], cwd: fx.root }],
      ["sh <目录>/start.sh(在上一级目录里,相对路径)", { argv: [join("调用 方式", "start.sh")], cwd: BASE }],
    ]
    for (const [how, opts] of ways) {
      clearRecords(fx)
      const r = await runSh(fx, { ...opts, waitMs: 4000 })
      expect([r.rc, r.err], how).toEqual([0, ""])
      expect(r.launched, how).toContain(cwdLine)
      expect(r.launched, how).toContain(studioArg)
    }
  }, SLOW)

  test("环境里设了 CDPATH 也不会把安装目录算错", async () => {
    // cd 遇到开头不是 ./ ../ 的相对路径会去 CDPATH 里找,找到还把目录打到标准输出:ROOT 就成了两行。
    // 不先 unset 的话,这一条会在「找不到随包的 bun」上失败
    const fx = fixture("CDPATH 场景")
    const r = await runSh(fx, { argv: [join("CDPATH 场景", "start.sh")], cwd: BASE, env: { CDPATH: "." }, waitMs: 4000 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(r.launched).toContain("cwd=" + fx.root + "\n")
    expect(r.launched).toContain("arg=" + join(fx.root, "wb-studio.mjs") + "\n")
  })

  test("环境里有 http_proxy(指向够不着的代理):探活照样直连回环地址,活着的工坊不会被当成没活着", async () => {
    const srv = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (req) => new Response("x", { status: req.url.endsWith("/api/health") ? 200 : 404 }),
    })
    const url = "http://127.0.0.1:" + srv.port
    const proxy = "http://127.0.0.1:" + (await freePort()) // 没人听的端口
    try {
      const fx = fixture("活着 走代理")
      writeFileSync(join(fx.root, "wb-studio.config.json"), JSON.stringify({ port: srv.port }))
      writeFileSync(fx.lock, "")
      const r = await runSh(fx, { env: { ...REAL, http_proxy: proxy, HTTP_PROXY: proxy }, waitMs: 4000 })
      expect([r.rc, r.err]).toEqual([0, ""])
      expect(r.out).toContain("工坊已经在运行")
      expect(r.out).toContain(url)
      expect(r.stubs).toContain("CALL xdg-open\n  " + url + "\n")
      expect(r.launched, "当成没活着的话会删锁、再拉起一个").toBe("")
      expect(existsSync(fx.lock), "活着的工坊的锁不能被删").toBe(true)
    } finally {
      srv.stop(true)
    }
  }, SLOW)

  test("前提自检:同一个 bun,不带 no_proxy 时这段探活 JS 经够不着的 http_proxy 确实连不上回环地址", async () => {
    if (bareProbeViaProxy === 0) {
      console.log("  (这台机器上的 bun 不认 http_proxy:M-1 的前提在这里不成立,上一条照样是保险)")
      return
    }
    expect(bareProbeViaProxy, "探活 JS 在 http_proxy 下应当失败,否则 no_proxy 那一行就没有依据了").not.toBe(0)
  })

  test.skipIf(process.getuid?.() === 0)("死锁删不掉(没写权限):说清原因退出,不往下拉起(root 下 rm 不会失败,跳过)", async () => {
    const dead = await freePort()
    const fx = fixture("锁删不掉")
    const runtime = join(fx.root, "runtime")
    writeFileSync(join(fx.root, "wb-studio.config.json"), JSON.stringify({ port: dead }))
    writeFileSync(fx.lock, "")
    chmodSync(runtime, 0o555)
    let r: Run
    try {
      r = await runSh(fx, { env: REAL })
    } finally {
      chmodSync(runtime, 0o755)
    }
    expect(r.rc).toBe(1)
    expect(r.err).toContain("删不掉")
    expect(r.launched).toBe("")
    expect(existsSync(fx.lock)).toBe(true)
  })

  test("工坊的错误输出追加到 runtime/launcher-error.log(runtime 不在就建),标准输出照旧丢掉", async () => {
    const fx = fixture("错误日志")
    rmSync(join(fx.root, "runtime"), { recursive: true }) // 刚解压出来的包里没有 runtime/
    let r = await runSh(fx, { env: { NEKO_TEST_STDERR: "NEKO-STDERR 第一次的崩溃堆栈" }, waitMs: 4000 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(existsSync(fx.errlog), "runtime/ 不在时要建得出来").toBe(true)
    expect(read(fx.errlog)).toContain("NEKO-STDERR 第一次的崩溃堆栈")
    expect(read(fx.errlog), "标准输出不进这个文件").not.toContain("cwd=")
    expect(r.err, "错误输出不漏到终端上").not.toContain("NEKO-STDERR")
    // 再启动一次:追加,不是覆盖(上一次崩溃的现场要留着)
    clearRecords(fx)
    r = await runSh(fx, { env: { NEKO_TEST_STDERR: "NEKO-STDERR 第二次的崩溃堆栈" }, waitMs: 4000 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(read(fx.errlog)).toContain("NEKO-STDERR 第一次的崩溃堆栈")
    expect(read(fx.errlog)).toContain("NEKO-STDERR 第二次的崩溃堆栈")
  }, SLOW)

  test.skipIf(process.getuid?.() === 0)("runtime 写不进去(没写权限):说清原因退出,不拉起(root 下不受权限限制,跳过)", async () => {
    const fx = fixture("runtime 写不进去")
    const runtime = join(fx.root, "runtime")
    chmodSync(runtime, 0o555)
    let r: Run
    try {
      r = await runSh(fx)
    } finally {
      chmodSync(runtime, 0o755)
    }
    expect(r.rc).toBe(1)
    expect(r.err).toContain("写不进去")
    expect(r.err).toContain(join(fx.root, "runtime"))
    expect(r.launched).toBe("")
  })

  test("守卫:缺 bun / 缺 node / 缺主程序 → 说清原因退出,什么都不拉起", async () => {
    const cases: [string, string][] = [["_bin/bun", "_bin/bun"], ["_zcode/node", "_zcode/node"], ["wb-studio.mjs", "wb-studio.mjs"]]
    for (const [rel, words] of cases) {
      const fx = fixture("缺 " + rel.replace(/\//g, " "))
      rmSync(join(fx.root, rel))
      const r = await runSh(fx)
      expect(r.rc, rel + ":" + r.err).toBe(1)
      expect(r.err, rel).toContain(words)
      expect(r.launched, rel + " 缺了不该拉起").toBe("")
    }
  }, SLOW)

  test("守卫:bun 没有可执行位 → 给出 chmod 办法;bun 一跑就退 → 带上退出码", async () => {
    const a = fixture("bun 不可执行")
    chmodSync(join(a.root, "_bin", "bun"), 0o644)
    let r = await runSh(a)
    expect(r.rc).toBe(1)
    expect(r.err).toContain("chmod +x start.sh _bin/bun _zcode/node _py/bin/*")
    expect(r.launched).toBe("")

    const b = fixture("bun 跑不起来")
    writeFileSync(join(b.root, "_bin", "bun"), "#!/bin/sh\necho 'bun: cannot run (fake)' >&2\nexit 126\n", { mode: 0o755 })
    r = await runSh(b)
    expect(r.rc).toBe(1)
    expect(r.err).toContain("退出码 126")
    expect(r.launched).toBe("")
  }, SLOW)

  test("守卫:随包的 Python 没有可执行位 → 给出同一条 chmod 办法;它不在时不在这里拦", async () => {
    const a = fixture("Python 不可执行")
    chmodSync(join(a.root, "_py", "bin", "python3"), 0o644)
    let r = await runSh(a)
    expect(r.rc).toBe(1)
    expect(r.err).toContain("_py/bin/python3")
    expect(r.err).toContain("chmod +x start.sh _bin/bun _zcode/node _py/bin/*")
    expect(r.launched).toBe("")

    const b = fixture("没有随包 Python")
    rmSync(join(b.root, "_py", "bin", "python3"))
    r = await runSh(b, { waitMs: 4000 })
    expect([r.rc, r.err]).toEqual([0, ""])
    expect(r.launched).toContain("arg=" + join(b.root, "wb-studio.mjs") + "\n")
  }, SLOW)

  test.skipIf(!tmpUsable)("守卫:解在 /tmp 下 → 拒绝并提示解压到正式文件夹", async () => {
    const base = mkdtempSync("/tmp/neko-startsh-")
    try {
      const fx = fixture("临时目录", base)
      const r = await runSh(fx)
      expect(r.rc).toBe(1)
      expect(r.err).toContain("临时文件夹")
      expect(r.err).toContain("解压")
      expect(r.launched).toBe("")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test("守卫:安装目录在 $TMPDIR 下也算临时目录", async () => {
    const fx = fixture("TMPDIR")
    const r = await runSh(fx, { env: { TMPDIR: BASE } })
    expect(r.rc).toBe(1)
    expect(r.err).toContain("临时文件夹")
    expect(r.launched).toBe("")
  })
})
