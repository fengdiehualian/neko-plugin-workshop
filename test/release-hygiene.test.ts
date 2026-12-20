import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"
import { UPDATE_TRUST } from "../wb-agent-lib.mjs"

// 对应 GitHub issue #11 / #13:凭据与 TLS 的口径、以及「别把本机路径写死进脚本」。
// 这类问题光改一次不算修完——下次有人顺手加个 `?access_token=` 或 `C:\Users\...` 就又回去了,
// 所以把它钉成测试(扫描范围就是会被审阅/复跑的那几个目录)。
// issue #27(签名清单闭环)的用例在文件后半:那部分要起真的 node / python 进程。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")

const RELEASE_FILES = ["workbench/publish_release.py", "workbench/check_release_state.py", "workbench/release_tls.py", "workbench/build_payload.py", "tools/probes/push-both.cjs", "tools/probes/restart-instance.cjs"]

describe("发布链路卫生(issue #11):凭据不进 URL、校验不默认关", () => {
  test("URL 里不出现 access_token(请求头才是唯一形态)", () => {
    const bad: string[] = []
    for (const f of RELEASE_FILES) {
      const src = read(f)
      src.split(/\r?\n/).forEach((l, i) => {
        if (!/access_token\s*=/.test(l)) return
        // multipart 表单字段 name="access_token" 是码云上传附件的正规写法(值进 body 不进 URL/日志)
        if (/Content-Disposition/.test(l) || /name=\\?"access_token\\?"/.test(l)) return
        bad.push(`${f}:${i + 1}  ${l.trim().slice(0, 90)}`)
      })
    }
    expect(bad, "token 被拼进 URL(会进访问日志/代理日志/截图):\n  " + bad.join("\n  ")).toEqual([])
  })
  test("TLS 校验只能被显式环境变量关掉,默认一律校验", () => {
    const offenders: string[] = []
    for (const f of RELEASE_FILES) {
      // 只查代码行:注释里写「以前这里是 CERT_NONE」是记录,不是违规(第一版测试把它误判成 offenders)
      const src = read(f).split(/\r?\n/).filter((l) => !/^\s*#|^\s*\/\/|^\s*"""/.test(l)).join("\n")
      if (/GIT_SSL_NO_VERIFY\s*=\s*["']?1/.test(src) && !/NEKO_INSECURE/.test(src)) offenders.push(f + ":无条件设 GIT_SSL_NO_VERIFY")
      if (/CERT_NONE/.test(src) && !/NEKO_INSECURE/.test(src)) offenders.push(f + ":CERT_NONE 没有环境变量开关")
      if (/verify_mode\s*=\s*ssl\.CERT_NONE/.test(src) && !/NEKO_INSECURE/.test(src)) offenders.push(f + ":证书校验默认关")
      if (/-c\s+http\.sslVerify=false/.test(src) && !/NEKO_INSECURE_GIT/.test(src)) offenders.push(f + ":git 关 sslVerify")
    }
    expect(offenders, "出现「默认不校验证书」的写法:\n  " + offenders.join("\n  ")).toEqual([])
    // 反过来也要真留着逃生阀(有些机器就是这么工作的),不能一删了之
    expect(read("workbench/release_tls.py")).toMatch(/NEKO_INSECURE_TLS/)
    expect(read("workbench/publish_release.py")).toMatch(/tag_is_free/)
  })
  test("tag 比较用 peeled 提交(注解 tag 的 ls-remote 第一列是 tag 对象)", () => {
    const src = read("tools/probes/push-both.cjs")
    expect(src, "没问 refs/tags/X^{} 就会把「一致」读成分叉").toMatch(/refs\/tags\/" \+ tag \+ "\^\{\}/)
  })
})

describe("脚本可换机器跑(issue #13):不写死本机路径", () => {
  // 允许写回退路径的只有这两个「路径解析器」本身
  const ALLOW = ["tools/probes/paths.cjs", "workbench/release_tls.py"]
  const files: string[] = []
  const walk = (rel: string) => {
    for (const name of readdirSync(join(ROOT, rel))) {
      const p = join(ROOT, rel, name)
      const r = rel + "/" + name
      if (statSync(p).isDirectory()) { if (name !== "__pycache__") walk(r); continue }
      if (/\.(cjs|mjs|js|py|ts|ps1)$/.test(name)) files.push(r)
    }
  }
  for (const d of ["tools", "workbench"]) walk(d)
  test("tools/ 与 workbench/ 里不许出现 C:\\Users\\<某人> 这类绝对家目录", () => {
    const hard: string[] = []
    for (const f of files) {
      if (ALLOW.includes(f)) continue
      const src = readFileSync(join(ROOT, f), "utf8")
      src.split(/\r?\n/).forEach((l, i) => {
        const m = l.match(/[Cc]:[\\/]{1,2}[Uu]sers[\\/]{1,2}[A-Za-z0-9_.-]+/)
        if (!m) return
        // 注释里举反例、或明确写着「本机已知位置兜底」的说明行,不算硬编码
        if (/^\s*(\/\/|#|\*)/.test(l) || /\bREADME\b/.test(l)) return
        hard.push(`${f}:${i + 1}  ${l.trim().slice(0, 80)}`)
      })
    }
    expect(hard, "写死了本机路径(换机器就废):\n  " + hard.join("\n  ")).toEqual([])
  })
  test("打包口径是「默认排除 + 白名单」(issue #30/#18 拍板)", () => {
    const attrs = read(".gitattributes")
    // 开发件必须排除:test/(夹具里有签名测试钥匙)、CI 配置、纯探针。
    // 都带前导 / 锚定仓库根:K09 不带 / 的 `.github` 会连 packs/neko-plugin/templates/*/.github 一起排除
    for (const line of ["/test export-ignore", "/test/** export-ignore",
                        "/.github export-ignore", "/.github/** export-ignore",
                        ".coderabbit.yaml export-ignore", "bunfig.toml export-ignore",
                        "tools/check-page.mjs export-ignore",
                        "workbench/release_tls.py export-ignore",
                        "workbench/zcode_bundle.json export-ignore",
                        "workbench/notices.json export-ignore",
                        // Linux 首装包的组装件只在构建机上用;不排除会进 git archive,白名单闸当场拒出 Windows 载荷
                        "workbench/build_linux.py export-ignore",
                        "workbench/linux_bundle.json export-ignore",
                        "workbench/requirements-linux.txt export-ignore",
                        // 组装 Linux 首装包时读的许可全文:目录本身与目录内容两行都写,只写 /** 时 git archive 照样导出
                        "workbench/licenses export-ignore",
                        "workbench/licenses/** export-ignore"]) {
      expect(attrs.includes(line), ".gitattributes 缺排除行:" + line).toBe(true)
    }
    // build_payload 必须有白名单闸:名单外条目直接拒出包,而不是靠逐个枚举禁含
    const bp = read("workbench/build_payload.py")
    expect(bp, "build_payload 缺 allow_prefix 白名单闸").toMatch(/allow_prefix = \(/)
    expect(bp, "白名单必须包含运行时入口").toMatch(/"wb-studio\.mjs"/)
    expect(bp, "白名单必须包含 src/studio 拆分模块").toContain('"src/",')
    expect(bp, "白名单必须包含运行时库").toContain('"wb-agent-lib.mjs"')
    expect(bp, "白名单必须包含按需拉取器").toContain('"workbench/pull_skill_docs.cjs"')
    expect(bp, "白名单必须包含 rbb 按需拉取器").toContain('"workbench/pull_rbb.cjs"')
    expect(bp, "白名单必须包含本机语料统计器").toContain('"workbench/corpus_stats.cjs"')
    // 启动脚本两端各一份、更新载荷共用:少登一个,那一端的包里就没有启动入口
    expect(bp, "白名单必须包含启动脚本 start.cmd 与 start.sh").toContain('"start.cmd", "start.sh"')
    // check_package 的禁含与 build_payload 同步(两端都要拦)
    const cp = read("workbench/check_package.ps1")
    expect(cp).toMatch(/\$forbidden\s*=\s*@\([^)]*"test\//)
  })
  test("K09:.github/test/tools 的 export-ignore 锚定仓库根,模板里的 .github/workflows 不被排除;git archive 必含两个工作流模板", () => {
    const attrs = read(".gitattributes")
    for (const line of ["/.github export-ignore", "/.github/** export-ignore", "/test export-ignore", "/test/** export-ignore",
                        "/tools export-ignore", "/tools/** export-ignore"]) {
      expect(attrs.includes(line), ".gitattributes 缺锚定行:" + line).toBe(true)
    }
    expect(attrs, "不许再有不带 / 的 .github/test/tools 排除行(会匹配任意层级同名目录)").not.toMatch(/^(\.github|test|tools)(\/\*\*)? export-ignore\s*$/m)
    for (const tpl of ["hello_world", "notes", "reminder"]) for (const f of ["verify.yml.tpl", "release.yml.tpl"]) {
      expect(existsSync(join(ROOT, "packs", "neko-plugin", "templates", tpl, ".github", "workflows", f)), `缺模板工作流 ${tpl}/${f}`).toBe(true)
    }
    const git = process.env.GIT_BIN || "git"
    if (spawnSync(git, ["--version"], { encoding: "utf8", windowsHide: true }).status !== 0) {
      console.warn("[release-hygiene] 跳过 git check-attr/archive 断言:找不到 git(GIT_BIN 或 PATH)")
      return
    }
    for (const rel of [
      "packs/neko-plugin/templates/hello_world/.github",
      "packs/neko-plugin/templates/hello_world/.github/workflows/verify.yml.tpl",
      "packs/neko-plugin/templates/notes/.github",
      "packs/neko-plugin/templates/notes/.github/workflows/release.yml.tpl",
      "packs/neko-plugin/templates/reminder/.github",
      "packs/neko-plugin/templates/reminder/.github/workflows/verify.yml.tpl",
    ]) {
      const ca = spawnSync(git, ["check-attr", "export-ignore", "--", rel], { cwd: ROOT, encoding: "utf8", windowsHide: true })
      expect(ca.stdout, "模板里的 .github 被 export-ignore 了:" + rel).toContain("export-ignore: unspecified")
    }
    for (const rel of [".github", ".github/workflows/ci.yml", "test/x", "tools/check-page.mjs"]) {
      const ca = spawnSync(git, ["check-attr", "export-ignore", "--", rel], { cwd: ROOT, encoding: "utf8", windowsHide: true })
      expect(ca.stdout, "开发件该被排除:" + rel).toContain("export-ignore: set")
    }
    const arch = spawnSync(git, ["archive", "--worktree-attributes", "--format=tar", "HEAD", "packs/neko-plugin/templates/hello_world"],
      { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 })
    expect(arch.status, String(arch.stderr)).toBe(0)
    const tarText = arch.stdout?.toString("latin1") || ""
    expect(tarText, "git archive 漏了 verify.yml.tpl").toContain(".github/workflows/verify.yml.tpl")
    expect(tarText, "git archive 漏了 release.yml.tpl").toContain(".github/workflows/release.yml.tpl")
  }, 60000)
  test("_zcode 的 node 来源要钉在具体版本目录,不能用 latest-vXX.x", () => {
    const zb = JSON.parse(read("workbench/zcode_bundle.json"))
    const items = JSON.stringify(zb)
    expect(items, "浮动地址:latest 一移动,登记里的校验和就无法复核(issue #13 第 3 点)").not.toMatch(/latest-v\d+\.x/)
    const nodeUp = JSON.stringify(zb).match(/https:\/\/nodejs\.org\/dist\/[^"]+/g) || []
    expect(nodeUp.length, "登记里找不到 nodejs.org 地址").toBeGreaterThan(0)
    for (const u of nodeUp) expect(u, "node 来源必须带具体版本号: " + u).toMatch(/\/dist\/v\d+\.\d+\.\d+\//)
  })
  test("图标(2026-12-19 起):icon.ico 随载荷走、Setup.exe 出包换图标、两个页面带 favicon", () => {
    const bp = read("workbench/build_payload.py")
    expect(bp, "白名单缺 icon.ico").toContain('"icon.ico"')
    expect(bp, "REQUIRED 缺 icon.ico").toMatch(/REQUIRED\s*=\s*\[[\s\S]*\("icon\.ico",\s*100_000\)/)
    expect(read("workbench/check_package.ps1"), "check_package 的必查表缺 icon.ico").toContain('"icon.ico"')
    const mk = read("workbench/make-setup-iexpress.py")
    expect(mk, "make-setup 没把 icon.ico 换进 Setup.exe").toContain("apply_exe_icon(tmp_out, icon_path)")
    expect(existsSync(join(ROOT, "icon.ico")), "仓库根目录没有 icon.ico").toBe(true)
    const ws = read("wb-studio.mjs")
    // 拆分 #23:两个页面的模板在 src/studio/pages/ 下;服务端占位符替换仍在 wb-studio.mjs
    const pages = read("src/studio/pages/setup-page.mjs") + "\n" + read("src/studio/pages/main-page.mjs")
    expect(pages.match(/<link rel="icon" type="image\/png" href="__WB_FAVICON__">/g)?.length, "两个页面都要有 favicon link").toBe(2)
    expect(ws).toContain('.split("__WB_FAVICON__").join(PAGE_FAVICON)')
  })
})

// ================================================================ issue #27:签名清单闭环
// 发布链路的四个缺口(check_release_state 会崩、发布后不核签名清单、签名资产名可能对不上、文档不实)光改一次不算修完。
// 这里拿真进程钉住:node 跑 workbench/update_sign.cjs,Python 以 -I 跑 check_release_state.py / publish_release.py 的真代码
// (做法同 test/win-runtimes.test.ts:每条用例把一小段 Python 送给解释器,断言在 TS 这边做)。
//   · 钥匙全是临时目录里现生成的测试钥匙:子进程的 NEKO_SIGN_DIR 一律指过去,发布机上那把真钥匙一个字节都不读;
//   · 两端响应用临时目录里的文件冒充(file://),Python 那边的 opener 只挂了 FileHandler,不联网;凭据函数换成假的。
const NAME = "N.E.K.O.PluginWorkshop-Setup.exe"
const MANIFEST_NAME = "N.E.K.O.PluginWorkshop-Manifest.json"
const SLIM_NAME = "N.E.K.O.Workbench-Update.zip"
const SIGNER = join(ROOT, "workbench", "update_sign.cjs")
const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex")
const b64pub = (pem: string) => pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")

// ---------------------------------------------------------------- 解释器:NODE_BIN → PATH 上的 node;WB_TEST_PYTHON → PATH 上的 python
function onPath(cmd: string, args: string[]) {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, timeout: 20000 })
  return r.status === 0 ? String(r.stdout || "").trim() : ""
}
function resolveNode(): { path: string; why: string } {
  const envNode = String(process.env.NODE_BIN || "").trim()
  if (envNode) {
    if (!existsSync(envNode)) return { path: "", why: `NODE_BIN 指的文件不在:${envNode}` }
    const exePath = onPath(envNode, ["-p", "process.execPath"])
    return exePath ? { path: exePath, why: "" } : { path: "", why: `NODE_BIN 指的 node 跑不了:${envNode}` }
  }
  const exePath = onPath("node", ["-p", "process.execPath"])
  return exePath ? { path: exePath, why: "" } : { path: "", why: "没找到 node:NODE_BIN 没设,PATH 上也没有 node" }
}
function checkPython(py: string): { path: string; why: string } {
  const r = spawnSync(py, ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 3)"], { encoding: "utf8", windowsHide: true })
  return r.status === 0 ? { path: py, why: "" } : { path: "", why: `解释器 ${py} 跑不了,或者版本不到 3.8` }
}
function resolvePython(): { path: string; why: string } {
  const envPy = String(process.env.WB_TEST_PYTHON || "").trim()
  if (envPy) {
    if (!existsSync(envPy)) return { path: "", why: `WB_TEST_PYTHON 指的文件不在:${envPy}` }
    return checkPython(envPy)
  }
  for (const name of ["python3", "python"]) {
    const found = onPath(name, ["-c", "import sys; print(sys.executable)"])
    if (!found) continue
    const r = checkPython(found)
    if (r.path) return r
  }
  return { path: "", why: "没找到 Python:WB_TEST_PYTHON 没设,PATH 上也没有 python3 / python" }
}
const NODE = resolveNode()
const PY = resolvePython()
const TOOLS = `要跑这段用例,先给它解释器:node(${NODE.why});Python(${PY.why})(设 NODE_BIN / WB_TEST_PYTHON,或把它们加进 PATH)`
// 找不到解释器:用例直接判失败;只有同时设了 WB_TEST_ALLOW_SKIP=1 才跳过(跳过不算通过)
const rt = (!NODE.path || !PY.path) && process.env.WB_TEST_ALLOW_SKIP === "1" ? test.skip : test
const T = 90_000 // 每条用例要起几次 node / python 进程,默认的 5 秒不够

const WORK27 = mkdtempSync(join(tmpdir(), "neko_rel27_"))
afterAll(() => { try { rmSync(WORK27, { recursive: true, force: true }) } catch {} })

type Keys = { a: string; b: string; pubA: string; pubB: string }
let keys27: Keys | null = null
/** 两把现生成的测试钥匙(临时目录)。私钥文件只让 update_sign.cjs 自己读,测试这边不读、不打印。 */
function keys(): Keys {
  if (!keys27) {
    const make = (name: string) => {
      const dir = join(WORK27, "keys-" + name)
      mkdirSync(dir, { recursive: true })
      const r = signer(dir, "keygen", [])
      if (r.status !== 0) throw new Error("keygen 没跑成:" + (r.stderr || r.stdout))
      return dir
    }
    const a = make("a")
    const b = make("b")
    keys27 = { a, b, pubA: join(a, "update-sign-ed25519.pub"), pubB: join(b, "update-sign-ed25519.pub") }
  }
  return keys27
}
/** 跑一份 update_sign.cjs(script 默认是仓库里那份)。钥匙目录一律是临时目录,不看 NEKO_SIGN_DIR 原本的值。 */
function signer(signDir: string, cmd: string, args: string[], script = SIGNER) {
  if (!NODE.path) throw new Error(TOOLS)
  return spawnSync(NODE.path, [script, cmd, ...args], {
    encoding: "utf8", windowsHide: true, timeout: 60000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, NEKO_SIGN_DIR: signDir },
  })
}
/** 假安装包:文件名必须是精确名(sign 只认它)。 */
function fakeSetup(dir: string, fill = 9): string {
  mkdirSync(dir, { recursive: true })
  const p = join(dir, NAME)
  writeFileSync(p, Buffer.concat([Buffer.from("MZ"), Buffer.alloc(3000, fill)]))
  return p
}
/** 从仓库登记实算三项运行环境哈希(与 publish_release.repo_extras 同一口径)。 */
function repoExtras(): { forgeTree: string; gitSha256: string; engineSha256: string } {
  const ex = JSON.parse(read("workbench/extras_bundle.json"))
  const engineExe = ex.items.engine.files.filter((f: any) => String(f.path).endsWith(".exe"))
  const pin = JSON.parse(read("packs/neko-plugin/skill/neko-plugin-dev/references/forge-pin.json"))
  return {
    forgeTree: String(pin.computedHash).toLowerCase(),
    gitSha256: String(ex.items.git.sha256).toLowerCase(),
    engineSha256: String(engineExe[0].sha256).toLowerCase(),
  }
}
/** 假程序更新包:真 zip,只含 BUILD_INFO.json(可选再塞一个大填充条目调体积);默认 ~300 字节。 */
function fakeSlim(dir: string, o: { version?: string; ref?: string; commit?: string; pad?: number; name?: string } = {}): string {
  if (!PY.path) throw new Error(TOOLS)
  mkdirSync(dir, { recursive: true })
  const p = join(dir, o.name ?? SLIM_NAME)
  const sp = join(WORK27, "make_slim_zip.py")
  if (!existsSync(sp)) {
    writeFileSync(sp, [
      "import sys, zipfile, json, os",
      "out, ver, ref, commit, pad = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5])",
      "info = {'ref': ref, 'commit': commit, 'version': ver, 'builtAt': '2026-12-20T00:00:00+0000', 'generator': 'workbench/build_payload.py'}",
      "with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:",
      "    z.writestr('BUILD_INFO.json', json.dumps(info, ensure_ascii=False, indent=1) + '\\n')",
      "    if pad > 0: z.writestr('pad.bin', os.urandom(pad))",
    ].join("\n"), "utf8")
  }
  const r = spawnSync(PY.path, ["-I", "-B", "-X", "utf8", sp, p, o.version ?? "1.2.87", o.ref ?? "v1.2.87", o.commit ?? COMMIT, String(o.pad ?? 0)], {
    encoding: "utf8", windowsHide: true, timeout: 60000,
  })
  if (r.status !== 0) throw new Error("fakeSlim 没跑成:" + r.stderr + r.stdout)
  return p
}
/** 用测试钥匙签一份清单;签不出来就让用例失败并带上脚本的报错。--pub 让自验用测试公钥(默认的内置公钥是生产钥匙的)。 */
function signOk(keyDir: string, pub: string, exe: string, out: string, o: { version?: string; extra?: string[]; cmd?: string } = {}): Buffer {
  const cmd = o.cmd ?? "sign"
  const r = signer(keyDir, cmd, ["--exe", exe, "--version", o.version ?? "v1.2.87", "--commit", COMMIT, "--out", out, "--pub", pub, ...(o.extra ?? [])])
  if (r.status !== 0) throw new Error(`${cmd} 没跑成(退出码 ${r.status}):${r.stderr}${r.stdout}`)
  return readFileSync(out)
}
const claims = (manifest: Buffer) =>
  JSON.parse(Buffer.from(JSON.parse(manifest.toString("utf8")).payload, "base64").toString("utf8"))
const notes = (sha: string) => "更新内容\n\n## 校验\n\n- SHA256:`" + sha.toUpperCase() + "`\n"

type Asset = { name: string; browser_download_url: string; size?: number; digest?: string }
type Scene = { dir: string; exe: string; exeSha: string; manifest: Buffer; gh: { tag_name: string; body: string; assets: Asset[] }; gt: { id: number; tag: string; body: string }; gtAtt: Asset[] }
/**
 * 一个「两端响应」场景:目录里放 gh.json(GitHub latest)、gt.json(码云 latest)、gt_att.json(码云的附件列表,latest 接口不内联),
 * 资产与清单都按 file:// 指到目录里的文件。edit 可以改接口 JSON、换掉清单,做出各种坏情况。
 */
function scene(name: string, edit?: (s: Scene) => void): Scene {
  const K = keys()
  const dir = join(WORK27, "scene-" + name)
  rmSync(dir, { recursive: true, force: true })
  const exe = fakeSetup(dir)
  const exeSha = sha256(readFileSync(exe))
  const manifest = signOk(K.a, K.pubA, exe, join(dir, "manifest.json"))
  const url = (p: string) => pathToFileURL(p).href
  const s: Scene = {
    dir, exe, exeSha, manifest,
    gh: {
      tag_name: "v1.2.87", body: notes(exeSha),
      assets: [
        { name: NAME, size: readFileSync(exe).length, digest: "sha256:" + exeSha, browser_download_url: url(exe) },
        { name: MANIFEST_NAME, size: manifest.length, browser_download_url: url(join(dir, "manifest.json")) },
      ],
    },
    gt: { id: 7, tag: "v1.2.87", body: notes(exeSha) },
    gtAtt: [
      { name: MANIFEST_NAME, browser_download_url: url(join(dir, "manifest.json")) },
      { name: NAME, browser_download_url: url(exe) },
    ],
  }
  if (edit) edit(s)
  writeFileSync(join(dir, "gh.json"), JSON.stringify(s.gh))
  writeFileSync(join(dir, "gt.json"), JSON.stringify(s.gt))
  writeFileSync(join(dir, "gt_att.json"), JSON.stringify(s.gtAtt))
  return s
}
/** 把场景里那份好清单的签名改坏,另存一份,返回它的 file:// 地址。 */
function tamperedManifest(s: Scene, file: string): string {
  const doc = JSON.parse(s.manifest.toString("utf8"))
  const p = join(s.dir, file)
  writeFileSync(p, JSON.stringify({ ...doc, sig: Buffer.alloc(64, 120).toString("base64") }, null, 2))
  return pathToFileURL(p).href
}

const VOLUMES_MANIFEST_NAME = "N.E.K.O.PluginWorkshop-Manifest-volumes.json"
const PY_ARGS = ["-I", "-B"] // -B 不写字节码:不在仓库的 workbench/__pycache__ 里留 .pyc
const PY_ENV = () => ({ ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1", NODE_BIN: NODE.path, NEKO_SIGN_DIR: keys().a })
/** 与 release_tls.volume_plan 同一个切法(测试里把卷上限调成 1000 字节,3 KB 的假安装包正好切出四卷)。 */
function planLike(total: number, vmax: number): Array<[number, number, number]> {
  if (total <= vmax) return []
  const per = Math.ceil(total / Math.ceil(total / vmax))
  return Array.from({ length: Math.ceil(total / per) }, (_, i) => [i + 1, i * per, Math.min(per, total - i * per)])
}
/** 把场景里的卷上限调成 1000 字节(真安装包是 230 MB,假安装包只有 3 KB,不调小切不出卷来)。 */
const SMALL_VOLUMES = "import release_tls as _t\n_t.VOLUME_MAX = 1000\n"
/** 码云上是分卷的场景(v1.2.90 起安装包超过单个附件上限时码云就这么放):假安装包按切法切成几卷放进场景目录,
 *  附件列表换成「分卷清单 + 各卷」。edit 可以再改出缺卷、多卷、被换过内容的卷。 */
function volumeScene(name: string, edit?: (s: Scene, plan: Array<[number, number, number]>) => void): Scene {
  return scene(name, (x) => {
    const blob = readFileSync(x.exe)
    const plan = planLike(blob.length, 1000)
    x.gtAtt = [{ name: VOLUMES_MANIFEST_NAME, browser_download_url: pathToFileURL(join(x.dir, "manifest.json")).href }]
    for (const [no, off, ln] of plan) {
      const p = join(x.dir, "vol" + no)
      writeFileSync(p, blob.subarray(off, off + ln))
      x.gtAtt.push({ name: NAME + ".part" + no, size: ln, browser_download_url: pathToFileURL(p).href })
    }
    if (edit) edit(x, plan)
  })
}
type SlimScene = Scene & { slim: string; slimBytes: Buffer; slimSha: string }
/** v1.2.94:两端都带程序更新包 + 含 slim 项的签名清单;本地也有同一份瘦身包基准。 */
function slimScene(name: string, edit?: (s: SlimScene) => void): SlimScene {
  const K = keys()
  const dir = join(WORK27, "scene-" + name)
  rmSync(dir, { recursive: true, force: true })
  const exe = fakeSetup(dir)
  const exeSha = sha256(readFileSync(exe))
  const extras = repoExtras()
  const slim = fakeSlim(join(dir, "slim"), { version: "1.2.87", ref: "v1.2.87", commit: COMMIT })
  const slimBytes = readFileSync(slim)
  const slimSha = sha256(slimBytes)
  const manifest = signOk(K.a, K.pubA, exe, join(dir, "manifest.json"), {
    extra: ["--update-zip", slim, "--forge-tree", extras.forgeTree, "--git-sha256", extras.gitSha256, "--engine-sha256", extras.engineSha256],
  })
  const url = (p: string) => pathToFileURL(p).href
  const s: SlimScene = {
    dir, exe, exeSha, manifest, slim, slimBytes, slimSha,
    gh: {
      tag_name: "v1.2.87", body: notes(exeSha),
      assets: [
        { name: NAME, size: readFileSync(exe).length, digest: "sha256:" + exeSha, browser_download_url: url(exe) },
        { name: SLIM_NAME, size: slimBytes.length, digest: "sha256:" + slimSha, browser_download_url: url(slim) },
        { name: MANIFEST_NAME, size: manifest.length, browser_download_url: url(join(dir, "manifest.json")) },
      ],
    },
    gt: { id: 7, tag: "v1.2.87", body: notes(exeSha) },
    gtAtt: [
      { name: MANIFEST_NAME, browser_download_url: url(join(dir, "manifest.json")) },
      { name: NAME, browser_download_url: url(exe) },
      { name: SLIM_NAME, browser_download_url: url(slim) },
    ],
  }
  if (edit) edit(s)
  writeFileSync(join(dir, "gh.json"), JSON.stringify(s.gh))
  writeFileSync(join(dir, "gt.json"), JSON.stringify(s.gt))
  writeFileSync(join(dir, "gt_att.json"), JSON.stringify(s.gtAtt))
  return s
}
/** 从 python 的输出里取回它 print("##JSON##…") 的那个对象;没带回来就把 stderr 摊开报错。 */
function emitted(r: { status: number | null; stdout?: string; stderr?: string }): any {
  const line = String(r.stdout || "").split(/\r?\n/).filter((l) => l.startsWith("##JSON##")).pop()
  if (!line) throw new Error(`Python 片段没跑成(退出码 ${r.status}):\n${String(r.stderr || "").slice(-2500)}\n${String(r.stdout || "").slice(-1500)}`)
  return JSON.parse(line.slice("##JSON##".length))
}

// 跑的是 check_release_state.py 的真代码:只换掉三样东西 —— opener(只认 file://)、凭据函数、接口地址到场景文件的映射。
// get / hash_url / fetch_bytes / check_manifest / verify_manifest 都是真的;清单是测试钥匙签的,所以验签公钥指到测试公钥
// (PUB_FILE;正式核对留空 = 客户端内置公钥)。main() 若抛异常,原样再抛:traceback 留在 stderr,正是用例要查的东西。
const CHECK_PRELUDE = String.raw`
import sys, os, io, json, base64, contextlib, importlib.util, urllib.request
ROOT_DIR, SCEN = sys.argv[1], sys.argv[2]
FAKE = json.loads(base64.b64decode(sys.argv[3]).decode("utf-8"))
sys.path.insert(0, os.path.join(ROOT_DIR, "workbench"))
_spec = importlib.util.spec_from_file_location("crs", os.path.join(ROOT_DIR, "workbench", "check_release_state.py"))
crs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(crs)
_files = urllib.request.OpenerDirector()
_files.add_handler(urllib.request.FileHandler())
crs.OPENER = _files                              # 只认 file://:打不开任何网络地址
crs.cred = lambda host: "fake-token"             # 不去真实的凭据库取东西
crs.PUB_FILE = FAKE["pub"]                       # 测试公钥;正式核对留空 = 客户端内置公钥
_real_get = crs.get
def _fake_get(url, headers=None):
    if "api.github.com" in url: name = "gh.json"
    elif url.endswith("/releases/latest"): name = "gt.json"
    elif "/attach_files" in url: name = "gt_att.json"
    else: name = ""
    p = os.path.join(SCEN, name)
    if not name or not os.path.isfile(p):
        return None, "请求失败:测试里没有这个地址 " + url[-40:]
    return _real_get("file:" + urllib.request.pathname2url(p), headers)
crs.get = _fake_get
if FAKE["pre"]: exec(FAKE["pre"])                # 个别用例的额外替换,写在那条用例里
sys.argv = ["check_release_state.py", "--expect", "v1.2.87"] + FAKE["argv"]
_buf, _err = io.StringIO(), io.StringIO()
_rc = None
try:
    with contextlib.redirect_stdout(_buf), contextlib.redirect_stderr(_err):
        try:
            _rc = crs.main()
        except SystemExit as e:
            _rc = e.code
finally:
    print("##JSON##" + json.dumps({"rc": _rc, "out": _buf.getvalue(), "err": _err.getvalue()}, ensure_ascii=True))
`
function runCheck(s: Scene, fake: { argv: string[]; pub?: string; pre?: string }): { rc: number; out: string; err: string } {
  if (!PY.path) throw new Error(TOOLS)
  const r = spawnSync(PY.path, [...PY_ARGS, "-", ROOT, s.dir, Buffer.from(JSON.stringify({ argv: fake.argv, pub: fake.pub ?? keys().pubA, pre: fake.pre ?? "" })).toString("base64")], {
    input: CHECK_PRELUDE, encoding: "utf8", env: PY_ENV(), windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 180000,
  })
  const res = emitted(r)
  return { rc: res.rc, out: String(res.out || ""), err: String(res.err || "") }
}
const count = (text: string, needle: string) => text.split(needle).length - 1

describe("发布收尾核对 check_release_state.py(issue #27):签名清单进闭环", () => {
  rt("码云附件非空但没有同名 exe:记「附件精确名」失败、退出码 1,不再抛 IndexError", () => {
    // 065c75b 的版本在这个场景下直接 IndexError:清单传上去了、exe 没传,脚本崩在那条失败之后
    const s = scene("gitee-no-exe", (x) => { x.gtAtt = x.gtAtt.filter((a) => a.name !== NAME) })
    const r = runCheck(s, { argv: ["--exe", s.exe] })
    expect(r.err, "stderr 里不该有 Traceback").not.toContain("Traceback")
    expect(r.rc).toBe(1)
    expect(r.out).toContain("✗ 附件精确名")
    expect(r.out).toContain("结论: 有 1 项不一致")
  }, T)
  rt("码云分卷(v1.2.90 起):卷名卷数与切法一致、每卷下回就是本地那一段、清单按「分卷清单」的名字找 → 退出码 0", () => {
    const s = volumeScene("gitee-volumes")
    const r = runCheck(s, { argv: ["--exe", s.exe], pre: SMALL_VOLUMES })
    expect(r.err, "stderr 里不该有 Traceback").not.toContain("Traceback")
    expect(r.out).not.toContain("✗")
    const gitee = r.out.slice(r.out.indexOf("== Gitee =="))
    for (const tag of ["✓ 分卷齐全", "✓ 分卷体积", "✓ 分卷本体", "✓ 清单验签", "✓ 清单 SHA256", "✓ 清单体积"]) expect(gitee, tag).toContain(tag)
    expect(gitee).toContain("拼回 " + readFileSync(s.exe).length.toLocaleString("en-US") + " 字节")
    expect(gitee).toContain("分卷下回实算")
    expect(gitee).not.toContain("附件精确名") // 整包不在码云上是常态,不再报「附件精确名」
    expect(r.out).toContain("结论: 双端与本地一致")
    expect(r.rc).toBe(0)
  }, T)
  rt("码云缺一卷(传到一半、传丢了一卷):「分卷齐全」失败、退出码 1,点明应有几卷", () => {
    const s = volumeScene("gitee-vol-missing", (x) => { x.gtAtt = x.gtAtt.filter((a) => a.name !== NAME + ".part2") })
    const r = runCheck(s, { argv: ["--exe", s.exe], pre: SMALL_VOLUMES })
    expect(r.err, "stderr 里不该有 Traceback").not.toContain("Traceback")
    expect(r.out).toContain("✗ 分卷齐全")
    expect(r.out).toContain("应为 4 卷")
    expect(r.rc).toBe(1)
  }, T)
  rt("多出一卷(上一次留下的旧卷)、某一卷被换过:失败,写出是哪一卷、和本地哪一段不一致", () => {
    const extra = volumeScene("gitee-vol-extra", (x) => { x.gtAtt.push({ ...x.gtAtt[x.gtAtt.length - 1], name: NAME + ".part5" }) })
    const r1 = runCheck(extra, { argv: ["--exe", extra.exe], pre: SMALL_VOLUMES })
    expect(r1.out).toContain("✗ 分卷齐全")
    expect(r1.out).toContain("应为 4 卷")
    expect(r1.rc).toBe(1)
    const s = volumeScene("gitee-vol-tampered", (x) => {
      // 第 3 卷的内容被改了一个字节(镜像被换包、传坏了):卷名卷数都对,只有下回来逐字节比才看得出来
      const p = join(x.dir, "vol3")
      const b = readFileSync(p)
      b[b.length - 5] ^= 0x5a
      writeFileSync(p, b)
    })
    const r = runCheck(s, { argv: ["--exe", s.exe], pre: SMALL_VOLUMES })
    expect(r.err, "stderr 里不该有 Traceback").not.toContain("Traceback")
    expect(r.out).toContain("✓ 分卷齐全")
    expect(r.out).toContain("✗ 分卷本体")
    expect(r.out).toContain(NAME + ".part3")
    expect(r.out).toContain("不一致")
    expect(r.rc).toBe(1)
  }, T)
  rt("有分卷的码云发行版上还放着标准名的清单:「清单与分卷并存」失败 —— GitHub 那份清单取不到时,v1.2.89 及以前的客户端拿第一卷去核它会整体拒装", () => {
    const s = volumeScene("gitee-vol-clash", (x) => {
      x.gtAtt.push({ name: MANIFEST_NAME, browser_download_url: pathToFileURL(join(x.dir, "manifest.json")).href })
    })
    const r = runCheck(s, { argv: ["--exe", s.exe], pre: SMALL_VOLUMES })
    expect(r.out).toContain("✗ 清单与分卷并存")
    expect(r.out).toContain(MANIFEST_NAME)
    expect(r.rc).toBe(1)
  }, T)
  rt("带分卷的发行版上没有「分卷清单」(只放了标准名那份也一样算没有):「清单精确名」失败,点明客户端找的是哪个名字", () => {
    const s = volumeScene("gitee-vol-nomanifest", (x) => { x.gtAtt[0].name = MANIFEST_NAME })
    const r = runCheck(s, { argv: ["--exe", s.exe], pre: SMALL_VOLUMES })
    expect(r.out).toContain("✗ 清单精确名")
    expect(r.out).toContain("客户端按 " + VOLUMES_MANIFEST_NAME + " 这个精确名找")
    expect(r.out).toContain("名字相近但不是精确名的 ['" + MANIFEST_NAME + "']")
    expect(r.rc).toBe(1)
  }, T)
  rt("安装包超过分卷上限、码云上却没放分卷(只传了清单):「分卷齐全」失败,不再算「按设计只在 GitHub」", () => {
    const s = scene("gitee-no-volumes", (x) => { x.gtAtt = x.gtAtt.filter((a) => a.name !== NAME) })
    const r = runCheck(s, { argv: ["--exe", s.exe], pre: SMALL_VOLUMES })
    expect(r.out).toContain("✗ 分卷齐全")
    expect(r.out).not.toContain("按设计")
    expect(r.rc).toBe(1)
  }, T)
  rt("--no-asset:分卷不下回,只核卷名卷数(接口报了体积也核);退出码 0", () => {
    const s = volumeScene("gitee-vol-noasset")
    const r = runCheck(s, { argv: ["--exe", s.exe, "--no-asset"], pre: SMALL_VOLUMES })
    const gitee = r.out.slice(r.out.indexOf("== Gitee =="))
    expect(gitee).toContain("✓ 分卷齐全")
    expect(gitee).toContain("✓ 分卷体积")
    expect(gitee).toContain("--no-asset:没有下回核对")
    expect(gitee).not.toContain("分卷下回实算")
    expect(r.rc).toBe(0)
  }, T)
  rt("release_tls 的切法:卷数取整后均分、只有最后一卷短一点、拼起来正好是整包;每卷比码云的上限小;卷名与客户端、安装器插件认的是同一个写法", () => {
    if (!PY.path) throw new Error(TOOLS)
    // 断言放在 Python 那边(切法对不对它自己知道),这里只收结论
    const code = `
import json, sys
sys.path.insert(0, sys.argv[1])
import release_tls as t
def inv(total, vmax=None):
    p = t.volume_plan(total, vmax)
    off = 0
    for no, o, ln in p:
        assert o == off and ln > 0, (total, vmax, p)
        assert vmax is None or ln <= vmax, (total, vmax, p)
        off = o + ln
    assert off == (total if p else 0), (total, vmax, p)
    return p
big = inv(229736448)
print("##JSON##" + json.dumps({
    "real": [len(big), big[0][2], big[-1][2]],
    "edge": [inv(t.VOLUME_MAX), [x[2] for x in inv(t.VOLUME_MAX + 1)], [x[2] for x in inv(3 * t.VOLUME_MAX + 1)]],
    "ok": all(inv(n, 1000) is not None for n in range(0, 20000)) and all(inv(n) is not None for n in range(0, 5000, 7)),
    "max": [t.VOLUME_MAX, t.GITEE_ATTACHMENT_MAX, t.VOLUME_MAX < t.GITEE_ATTACHMENT_MAX, t.VOLUME_MAX < 100000000],
    "names": [t.volume_name("N.E.K.O.PluginWorkshop-Setup.exe", 3),
              t.volume_no("N.E.K.O.PluginWorkshop-Setup.exe.part12", "N.E.K.O.PluginWorkshop-Setup.exe"),
              t.volume_no("N.E.K.O.PluginWorkshop-Setup.exe", "N.E.K.O.PluginWorkshop-Setup.exe"),
              t.volume_no("x.part1", "N.E.K.O.PluginWorkshop-Setup.exe")],
}))
`
    const r = spawnSync(PY.path, [...PY_ARGS, "-X", "utf8", "-c", code, join(ROOT, "workbench")], {
      encoding: "utf8", windowsHide: true, timeout: 120000, env: PY_ENV(), maxBuffer: 16 * 1024 * 1024,
    })
    const res = emitted(r)
    expect(res.real, "v1.2.89 的安装包:三卷、均分").toEqual([3, 76578816, 76578816])
    expect(res.edge[0]).toEqual([])
    expect(res.edge[1]).toEqual([49807361, 49807360])
    expect(res.edge[2].length).toBe(4)
    expect(res.ok).toBe(true)
    expect(res.max).toEqual([95 * 1024 * 1024, 100 * 1024 * 1024, true, true])
    expect(res.names).toEqual(["N.E.K.O.PluginWorkshop-Setup.exe.part3", 12, 0, 0])
  }, T)
  rt("一端没有清单:退出码 1,点明是哪一端、客户端按哪个精确名找;另一端照常通过", () => {
    const s = scene("gitee-no-manifest", (x) => { x.gtAtt = x.gtAtt.filter((a) => a.name !== MANIFEST_NAME) })
    const r = runCheck(s, { argv: ["--exe", s.exe] })
    const [gh, gitee] = r.out.split("== Gitee ==")
    expect(r.rc).toBe(1)
    expect(gitee).toContain("✗ 清单精确名")
    expect(gitee).toContain(MANIFEST_NAME)
    expect(gh).toContain("✓ 清单验签")
  }, T)
  rt("清单名字相近但不对(传成了 Manifest.json):同样算缺,并把那个名字点出来", () => {
    const s = scene("gitee-wrong-name", (x) => { x.gtAtt = x.gtAtt.map((a) => (a.name === MANIFEST_NAME ? { ...a, name: "Manifest.json" } : a)) })
    const r = runCheck(s, { argv: ["--exe", s.exe] })
    expect(r.rc).toBe(1)
    expect(r.out).toContain("✗ 清单精确名")
    expect(r.out).toContain("名字相近但不是精确名的 ['Manifest.json']")
  }, T)
  rt("清单签名是坏的:退出码 1,点明哪一端验不过;另一端照常通过", () => {
    const s = scene("gh-bad-sig", (x) => { x.gh.assets[1].browser_download_url = tamperedManifest(x, "manifest-gh.json") })
    const r = runCheck(s, { argv: ["--exe", s.exe] })
    const [gh, gitee] = r.out.split("== Gitee ==")
    expect(r.rc).toBe(1)
    expect(gh).toContain("✗ 清单验签")
    expect(gh).toContain("验签失败")
    expect(gitee).toContain("✓ 清单验签")
  }, T)
  rt("清单哈希与那一端的 exe 不等:退出码 1,写出清单值与实算值(签名是真的也不行)", () => {
    const K = keys()
    const s = scene("gt-other-exe", (x) => {
      // 清单是给「另一份包」签的,渠道上放的那份却不是它(换包 / 传错文件)
      const other = fakeSetup(join(x.dir, "other"), 1)
      const m = join(x.dir, "manifest-gt.json")
      signOk(K.a, K.pubA, other, m)
      x.gtAtt[0].browser_download_url = pathToFileURL(m).href
    })
    const r = runCheck(s, { argv: ["--exe", s.exe] })
    expect(r.rc).toBe(1)
    expect(r.out).toContain("✗ 清单 SHA256")
    expect(r.out).toMatch(/下回实算 ≠ /)
    expect(count(r.out, "✓ 清单验签"), "签名本身是真的:两端的清单都该验得过").toBe(2)
  }, T)
  rt("给了本地 exe 就要等于本地的:线上一致、本地是另一份 → 两端各记一条,退出码 1", () => {
    const s = scene("local-differs", (x) => { fakeSetup(join(x.dir, "local"), 1) })
    const r = runCheck(s, { argv: ["--exe", join(s.dir, "local", NAME)] })
    expect(r.rc).toBe(1)
    expect(count(r.out, "✗ 清单 SHA256")).toBe(2)
    expect(r.out).toMatch(/本地 exe ≠ /)
  }, T)
  rt("清单资产名 / 版本不是客户端认的那两个:退出码 1,各点一条", () => {
    const K = keys()
    const s = scene("claims", (x) => {
      // 资产名:正式的 sign 不肯签别的名字,所以用演练通道造一份;版本:给 v1.2.86 签的旧清单拿来充数
      const drill = join(x.dir, "manifest-gh.json")
      signOk(K.a, K.pubA, x.exe, drill, { cmd: "drill-sign", extra: ["--asset", "Setup.exe"] })
      x.gh.assets[1].browser_download_url = pathToFileURL(drill).href
      const old = join(x.dir, "manifest-gt.json")
      signOk(K.a, K.pubA, x.exe, old, { version: "v1.2.86" })
      x.gtAtt[0].browser_download_url = pathToFileURL(old).href
    })
    const r = runCheck(s, { argv: ["--exe", s.exe] })
    expect(r.rc).toBe(1)
    expect(count(r.out, "✗ 清单资产名")).toBe(1)
    expect(count(r.out, "✗ 清单版本")).toBe(1)
  }, T)
  rt("验签工具不可用(找不到 node):按「验不过」处理、退出码 1,不放行", () => {
    const s = scene("no-node")
    const r = runCheck(s, { argv: ["--exe", s.exe], pre: 'import release_tls\nrelease_tls.resolve_node = lambda: ""\n' })
    expect(r.rc).toBe(1)
    expect(count(r.out, "✗ 清单验签")).toBe(2)
    expect(r.out).toContain("找不到 node")
  }, T)
  rt("一处可比的 exe 证据都没有(--no-asset、没本地 exe、码云接口不给摘要):明说「无从核对」并算失败", () => {
    const s = scene("nothing-to-compare")
    const r = runCheck(s, { argv: ["--no-asset"] })
    const gitee = r.out.slice(r.out.indexOf("== Gitee =="))
    expect(r.rc).toBe(1)
    expect(gitee).toContain("✓ 清单验签")
    expect(count(gitee, "无从核对")).toBe(2)
  }, T)
  rt("两端都对:退出码 0,每端「验签 / 资产名 / 版本 / SHA256 / 体积」各占一行", () => {
    const s = scene("all-good")
    const r = runCheck(s, { argv: ["--exe", s.exe] })
    expect(r.out).not.toContain("✗")
    expect(r.rc).toBe(0)
    for (const tag of ["✓ 清单验签", "✓ 清单资产名", "✓ 清单版本", "✓ 清单 SHA256", "✓ 清单体积"]) expect(count(r.out, tag), tag).toBe(2)
    expect(r.out).toContain("结论: 双端与本地一致")
  }, T)
  rt("码云的清单条目只给 url、没有 browser_download_url:也下得回来(与客户端找清单地址同一个取法)", () => {
    const s = scene("gitee-url-only", (x) => {
      x.gtAtt = x.gtAtt.map((a) => (a.name === MANIFEST_NAME ? ({ name: a.name, url: a.browser_download_url } as Asset) : a))
    })
    const r = runCheck(s, { argv: ["--exe", s.exe] })
    expect(r.rc).toBe(0)
    expect(count(r.out, "✓ 清单验签")).toBe(2)
  }, T)
  // ---------------- v1.2.94:程序更新包(瘦身包)核对 ----------------
  rt("程序更新包(瘦身包):两端精确名唯一、签名清单 slim 项齐全、体积/SHA 与本地基准一致 → 退出码 0", () => {
    const s = slimScene("slim-good")
    const r = runCheck(s, { argv: ["--exe", s.exe, "--update-zip", s.slim] })
    expect(r.err, "stderr 里不该有 Traceback").not.toContain("Traceback")
    expect(r.rc, r.out).toBe(0)
    expect(r.out).not.toContain("✗")
    for (const tag of ["✓ 瘦身包精确名", "✓ 清单 slim 资产名", "✓ 清单 slim 结构", "✓ 瘦身包 SHA256", "✓ 瘦身包体积"]) {
      expect(count(r.out, tag), tag).toBe(2)
    }
    expect(r.out).toContain("结论: 双端与本地一致")
  }, T)
  rt("程序更新包:一端缺瘦身包 → 「瘦身包精确名」失败;多出瘦身分卷 → 「瘦身包分卷」失败;退出码 1", () => {
    const missing = slimScene("slim-missing", (x) => { x.gtAtt = x.gtAtt.filter((a) => a.name !== SLIM_NAME) })
    const r1 = runCheck(missing, { argv: ["--exe", missing.exe, "--update-zip", missing.slim] })
    expect(r1.err).not.toContain("Traceback")
    expect(r1.out).toContain("✗ 瘦身包精确名")
    expect(r1.rc).toBe(1)
    const split = slimScene("slim-split", (x) => {
      x.gtAtt.push({ name: SLIM_NAME + ".part1", browser_download_url: pathToFileURL(x.slim).href })
    })
    const r2 = runCheck(split, { argv: ["--exe", split.exe, "--update-zip", split.slim] })
    expect(r2.out).toContain("✗ 瘦身包分卷")
    expect(r2.rc).toBe(1)
  }, T)
  rt("程序更新包被换过(同体积不同字节):「瘦身包 SHA256」失败并写出清单值与下回实算,退出码 1", () => {
    const s = slimScene("slim-swapped", (x) => {
      const p = join(x.dir, "slim-swapped.zip")
      const b = Buffer.from(readFileSync(x.slim))
      b[b.length - 3] ^= 0x5a
      writeFileSync(p, b)
      x.gh.assets[1].browser_download_url = pathToFileURL(p).href
      // 接口 digest 仍是旧的也不是新文件实算;下面靠下回实算抓出差异
    })
    const r = runCheck(s, { argv: ["--exe", s.exe, "--update-zip", s.slim] })
    expect(r.err).not.toContain("Traceback")
    expect(r.out).toContain("✗ 瘦身包 SHA256")
    expect(r.out).toMatch(/下回实算 ≠ /)
    expect(r.rc).toBe(1)
  }, T)
  rt("程序更新包 --no-asset:给了本地基准可核;没给本地基准且码云无摘要 → 记「无从核对」算失败(不静默放过)", () => {
    const s = slimScene("slim-noasset")
    const r1 = runCheck(s, { argv: ["--exe", s.exe, "--update-zip", s.slim, "--no-asset"] })
    expect(r1.err).not.toContain("Traceback")
    expect(r1.rc, r1.out).toBe(0)
    expect(count(r1.out, "✓ 瘦身包 SHA256")).toBe(2)
    const r2 = runCheck(s, { argv: ["--exe", s.exe, "--update-zip", join(s.dir, "no-such-slim.zip"), "--no-asset"] })
    expect(r2.rc).toBe(1)
    const gitee = r2.out.slice(r2.out.indexOf("== Gitee =="))
    expect(count(gitee, "无从核对")).toBe(2)
    const gh = r2.out.slice(r2.out.indexOf("== GitHub =="), r2.out.indexOf("== Gitee =="))
    expect(gh).not.toContain("无从核对")
  }, T)
  rt("渠道有瘦身包但签名清单没有 slim 项:两端「清单 slim 项」失败,退出码 1", () => {
    const slim = fakeSlim(join(WORK27, "slim-undeclared-file"), { version: "1.2.87", ref: "v1.2.87", commit: COMMIT })
    const s = scene("slim-undeclared", (x) => {
      x.gh.assets.push({ name: SLIM_NAME, size: readFileSync(slim).length, browser_download_url: pathToFileURL(slim).href })
      x.gtAtt.push({ name: SLIM_NAME, browser_download_url: pathToFileURL(slim).href })
    })
    const r = runCheck(s, { argv: ["--exe", s.exe] })
    expect(r.rc).toBe(1)
    expect(count(r.out, "✗ 清单 slim 项")).toBe(2)
  }, T)
})

// publish_release.py 的 manifest_problems():上传前那道「清单说得对不对、客户端认不认」的闸。
// 真的发布流程要走网络,这里只跑这个函数(它只读文件、起 node 验签)。
const PUBLISH_PRELUDE = String.raw`
import sys, os, json, base64, importlib.util
ROOT_DIR, WORK = sys.argv[1], sys.argv[2]
IN = json.loads(base64.b64decode(sys.argv[3]).decode("utf-8"))
sys.path.insert(0, os.path.join(ROOT_DIR, "workbench"))
_spec = importlib.util.spec_from_file_location("pubrel", os.path.join(ROOT_DIR, "workbench", "publish_release.py"))
pr = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pr)
with open(IN["exe"], "rb") as f:
    blob = f.read()
with open(IN["drill_exe"], "rb") as f:
    drill_blob = f.read()
def problems(mpath, what, version="v1.2.87", pub=IN["pub"]):
    return pr.manifest_problems(mpath, what, version, pub)
def problems_slim(mpath, what, slim, pub=IN["pub"], extras=None):
    return pr.manifest_problems(mpath, what, "v1.2.87", pub, slim_blob=slim, extras=extras)
with open(IN["slim"], "rb") as f:
    slim_blob = f.read()
with open(IN["slim_other"], "rb") as f:
    slim_other = f.read()
mixed = dict(IN["extras"]); mixed["forgeTree"] = "0" * 64
print("##JSON##" + json.dumps({
    "good": problems(IN["good"], blob),
    "other_exe": problems(IN["good"], b"another package"),
    "tampered": problems(IN["tampered"], blob),
    "wrong_asset": problems(IN["drill"], drill_blob),
    "wrong_version": problems(IN["good"], blob, "v1.2.88"),
    "wrong_key": problems(IN["good"], blob, "v1.2.87", ""),
    "unreadable": problems(os.path.join(WORK, "no-such-manifest.json"), blob),
    "slim_good": problems_slim(IN["good_slim"], blob, slim_blob),
    "slim_missing_decl": problems_slim(IN["good"], blob, slim_blob),
    "slim_missing_blob": pr.manifest_problems(IN["good_slim"], blob, "v1.2.87", IN["pub"]),
    "slim_other_blob": problems_slim(IN["good_slim"], blob, slim_other),
    "slim_bad_extras": problems_slim(IN["good_slim"], blob, slim_blob, extras=mixed),
    "repo_extras": pr.repo_extras(ROOT_DIR),
}, ensure_ascii=True))
`

// publish_release.py 的 main() 整个真跑一遍,传输层换成进程内的假的:每一条 HTTP 请求按地址记进 state,上传的字节留着自己拼。
// 签名用的是测试钥匙(sign 那一次补上 --pub,让它自验得过;清单核对也拿测试公钥真验,不放水)。vmax 大于 0 时把卷上限调小。
const PUBLISH_MAIN_PRELUDE = String.raw`
import sys, os, io, json, base64, re, hashlib, contextlib, importlib.util, subprocess, shutil
ROOT_DIR, WORK = sys.argv[1], sys.argv[2]
IN = json.loads(base64.b64decode(sys.argv[3]).decode("utf-8"))
sys.path.insert(0, os.path.join(ROOT_DIR, "workbench"))
import release_tls as tls
if IN["vmax"] > 0:
    tls.VOLUME_MAX = IN["vmax"]
_spec = importlib.util.spec_from_file_location("pubrel", os.path.join(ROOT_DIR, "workbench", "publish_release.py"))
p = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(p)
# 脚本把签出来的清单写在 <仓库>/build/ 下:把它眼里的「仓库」换成临时目录里的一份(只放它要用的几个文件),
# 测试就不去动真仓库的 build/;v1.2.94 起还要放运行环境登记(sign 的 extras 与 manifest_problems 核对都要读)
rd = os.path.join(WORK, "repo")
os.makedirs(os.path.join(rd, "workbench"))
os.makedirs(os.path.join(rd, "packs", "neko-plugin", "skill", "neko-plugin-dev", "references"))
os.makedirs(os.path.join(rd, "market-corpus"))
shutil.copy(os.path.join(ROOT_DIR, "package.json"), rd)
shutil.copy(os.path.join(ROOT_DIR, "workbench", "update_sign.cjs"), os.path.join(rd, "workbench"))
shutil.copy(os.path.join(ROOT_DIR, "workbench", "extras_bundle.json"), os.path.join(rd, "workbench"))
shutil.copy(os.path.join(ROOT_DIR, "packs", "neko-plugin", "skill", "neko-plugin-dev", "references", "forge-pin.json"),
            os.path.join(rd, "packs", "neko-plugin", "skill", "neko-plugin-dev", "references"))
shutil.copy(os.path.join(ROOT_DIR, "market-corpus", "corpus.lock.json"), os.path.join(rd, "market-corpus"))
p.REPO_DIR = rd
with open(IN["exe"], "rb") as f:
    BLOB = f.read()
with open(IN["slim"], "rb") as f:
    SLIM_BLOB = f.read()
NAME, MANIFEST, VOLUMES_MANIFEST = p.NAME, "N.E.K.O.PluginWorkshop-Manifest.json", tls.VOLUMES_MANIFEST_NAME
SLIM = p.SLIM_UPDATE_NAME
state = {"gh_release": None, "gh_assets": [], "gt_release": None, "gt_assets": [], "next_id": 100, "gh_fail": 0, "gt_fail": 0}

def multipart_file(raw):
    head = raw[:400].decode("latin1")
    name = re.search(r'filename="([^"]+)"', head).group(1)
    boundary = re.search(r"--(----neko[0-9a-f]+)", head).group(1)
    start = raw.index(b"\r\n\r\n", raw.index(b'filename="')) + 4
    end = raw.index(("\r\n--" + boundary + "--").encode("latin1"), start)
    return name, raw[start:end]

def fake_call(url, data=None, method="GET", ctype="application/json", raw=None, headers=None, timeout=900):
    # K26:按场景注入头几次建 release 的 502(模拟抖动),用来验「重试成功不误报失败」
    if method == "POST" and url.endswith("/releases"):
        key = "gh_fail" if "api.github.com" in url else ("gt_fail" if "gitee.com" in url else "")
        if key and state.get(key, 0) > 0:
            state[key] -= 1
            return 502, "Bad Gateway (mock)"
    if "api.github.com" in url or "uploads.github.com" in url:
        if method == "POST" and url.endswith("/releases"):
            state["gh_release"] = {"id": 11}
            return 201, dict(state["gh_release"])
        if "/releases/tags/" in url:
            return (200, dict(state["gh_release"])) if state["gh_release"] else (404, "Not Found")
        if method == "PATCH":
            return 200, dict(state["gh_release"])
        if url.endswith("/assets") and method == "GET":
            return 200, [dict(a) for a in state["gh_assets"]]
        if "uploads.github.com" in url and method == "POST":
            name = url.split("name=")[1]
            aid = state["next_id"]; state["next_id"] += 1
            state["gh_assets"] = [a for a in state["gh_assets"] if a["name"] != name]
            state["gh_assets"].append({"id": aid, "name": name, "state": "uploaded", "size": len(raw), "blob": raw, "url": url})
            return 201, {"id": aid, "name": name, "state": "uploaded", "size": len(raw)}
        if method == "DELETE":
            if "/releases/assets/" in url:
                aid = int(url.rsplit("/", 1)[1])
                state.setdefault("gh_del", []).append(aid)
                state["gh_assets"] = [a for a in state["gh_assets"] if a.get("id") != aid]
            return 204, ""
        return 404, "Not Found"
    if "gitee.com" in url:
        if method == "POST" and url.endswith("/releases"):
            state["gt_release"] = {"id": 7}
            return 201, dict(state["gt_release"])
        if "/releases/tags/" in url:
            return (200, dict(state["gt_release"])) if state["gt_release"] else (200, "null")
        if method == "PATCH":
            return 200, dict(state["gt_release"])
        if url.endswith("/attach_files") and method == "GET":
            return 200, [dict(a) for a in state["gt_assets"]]
        if url.endswith("/attach_files") and method == "POST":
            name, content = multipart_file(raw)
            state["gt_assets"].append({"id": state["next_id"], "name": name, "size": len(content), "blob": content})
            state["next_id"] += 1
            return 201, {"id": state["next_id"], "name": name}
        if "/attach_files/" in url and method == "DELETE":
            aid = int(url.rsplit("/", 1)[1])
            state["gt_assets"] = [a for a in state["gt_assets"] if a["id"] != aid]
            return 204, ""
        return 404, "Not Found"
    raise AssertionError("unexpected url " + url)

class FakeGit:
    def __init__(self, stdout="", stderr="", returncode=0):
        self.stdout, self.stderr, self.returncode = stdout, stderr, returncode

TAG_NAME = "v" + json.load(open(os.path.join(ROOT_DIR, "package.json"), encoding="utf-8"))["version"]
LOCAL_SHA = "0" * 40
gh_git = {"remote_tags": {"gitee": False, "origin": False}, "remote_sha": {}, "fail_push": 0, "fail_ls": False, "ignore_push": False, "pushes": []}

def fake_git_tls(args, cwd=None, timeout=0):
    if args and args[0] == "ls-remote":
        remote = args[1]
        if gh_git["fail_ls"]:
            return FakeGit("", "fatal: unable to access remote", 128)
        sha = gh_git.get("remote_sha", {}).get(remote)
        if sha:
            return FakeGit(sha + "\trefs/tags/" + TAG_NAME + "\n")
        if gh_git["remote_tags"].get(remote):
            return FakeGit(LOCAL_SHA + "\trefs/tags/" + TAG_NAME + "\n")
        return FakeGit("")
    if args and args[0] == "push":
        gh_git["pushes"].append(list(args))
        remote = args[2] if (len(args) > 2 and args[1] == "--force") else args[1]
        if gh_git["fail_push"] > 0:
            gh_git["fail_push"] -= 1
            return FakeGit("", "fatal: could not push", 1)
        if remote in gh_git["remote_tags"] and not gh_git["ignore_push"]:
            gh_git["remote_tags"][remote] = True
        return FakeGit("", "pushed", 0)
    return FakeGit()

p.call = fake_call
p.cred = lambda host: "fake-token"
p.git_nocred = lambda args, cwd=None: FakeGit("0" * 40 if args and args[0] == "rev-parse" else "")
p.git_tls_run = fake_git_tls
p.resolve_git = lambda: "git"
p.resolve_node = lambda: IN["node"]
_real_run = subprocess.run
def run_with_pub(cmd, *a, **kw):
    if isinstance(cmd, list) and cmd and "sign" in cmd:
        cmd = list(cmd) + ["--pub", IN["pub"]]
    return _real_run(cmd, *a, **kw)
p.subprocess.run = run_with_pub
p.time.sleep = lambda seconds: None   # 脚本失败后的重试间隔:这里不等,让它失败得快一点
_real_verify = p.verify_manifest
p.verify_manifest = lambda mpath, repo_dir, pub_file="": _real_verify(mpath, repo_dir, pub_file or IN["pub"])

def run_once():
    sys.argv = ["publish_release.py", "--exe", IN["exe"], "--notes", IN["notes"], "--update-zip", IN["slim"]]
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = p.main()
    return rc, buf.getvalue()

def snapshot():
    def claims_ok(rows, name):
        for a in rows:
            if a["name"] == name:
                m = tls.manifest_claims(a["blob"])
                ex = m.get("slim") or {}
                return (m["sha256"].upper() == hashlib.sha256(BLOB).hexdigest().upper() and m["size"] == len(BLOB)
                        and ex.get("asset") == SLIM and ex.get("size") == len(SLIM_BLOB)
                        and str(ex.get("sha256") or "").upper() == hashlib.sha256(SLIM_BLOB).hexdigest().upper()
                        and isinstance(ex.get("extras"), dict)
                        and all(len(str(ex["extras"].get(k) or "")) == 64 for k in ("forgeTree", "gitSha256", "engineSha256")))
        return False
    whole = [a["blob"] == BLOB for a in state["gh_assets"] + state["gt_assets"] if a["name"] == NAME]
    slim_whole = [a["blob"] == SLIM_BLOB for a in state["gh_assets"] + state["gt_assets"] if a["name"] == SLIM]
    merged = b"".join(a["blob"] for a in state["gt_assets"] if tls.volume_no(a["name"], NAME))
    return {"gh": sorted(a["name"] for a in state["gh_assets"]),
            "gt": [a["name"] for a in state["gt_assets"]],
            "volumes": [a["size"] for a in state["gt_assets"] if tls.volume_no(a["name"], NAME)],
            "slim_sizes": [a["size"] for a in state["gh_assets"] + state["gt_assets"] if a["name"] == SLIM],
            "merged_is_installer": (merged == BLOB) if merged else None,
            "whole_ok": all(whole) if whole else None,
            "slim_ok": len(slim_whole) == 2 and all(slim_whole),
            "gh_manifest_ok": claims_ok(state["gh_assets"], MANIFEST),
            "gt_manifest_ok": claims_ok(state["gt_assets"], MANIFEST) or claims_ok(state["gt_assets"], VOLUMES_MANIFEST)}

rc1, out1 = run_once()
first = snapshot()
rc2, out2 = run_once()
rerun = snapshot()

# BUILD_INFO.commit 与本地 tag 提交对不上:在 tag 解析后、任何远端 ls-remote/push/上传/签名之前拒发(退出码 2)
_row_snap = lambda rows: [(a.get("name"), a.get("size"), len(a.get("blob") or b"")) for a in rows]
_gh_before = _row_snap(state["gh_assets"])
_gt_before = _row_snap(state["gt_assets"])
_buf_out, _buf_err = io.StringIO(), io.StringIO()
_rc_bad = None
sys.argv = ["publish_release.py", "--exe", IN["exe"], "--notes", IN["notes"], "--update-zip", IN["slim_bad"]]
try:
    with contextlib.redirect_stdout(_buf_out), contextlib.redirect_stderr(_buf_err):
        _rc_bad = p.main()
except SystemExit as e:
    _rc_bad = e.code
bad_commit = {"rc": _rc_bad, "said": (_buf_err.getvalue() + _buf_out.getvalue())[-400:],
              "untouched": _row_snap(state["gh_assets"]) == _gh_before and _row_snap(state["gt_assets"]) == _gt_before}

def seed_and_run(asset):
    state["gh_assets"] = [dict(asset)]
    state["gh_del"] = []
    rc, out = run_once()
    rows = [a for a in state["gh_assets"] if a.get("name") == NAME]
    row = rows[0] if rows else {}
    return {"rc": rc, "out": out[:600], "deleted": list(state["gh_del"]), "count": len(rows),
            "asset_state": row.get("state"), "asset_size": row.get("size"), "whole_ok": row.get("blob") == BLOB}

# 同名资产 state 不是 uploaded(上传中断留下的 starter):删掉重传
stale_state = seed_and_run({"id": 900, "name": NAME, "state": "starter", "size": len(BLOB), "blob": b"stale"})
# 同名资产 state=uploaded 但 size 与本地不同(旧包/半截):删掉重传
stale_size = seed_and_run({"id": 901, "name": NAME, "state": "uploaded", "size": len(BLOB) - 1, "blob": b"stale"})
# 同名资产 state=uploaded 且 size 一致:不删、不重传
good_same = seed_and_run({"id": 902, "name": NAME, "state": "uploaded", "size": len(BLOB), "blob": BLOB})

def reset_env(remote_tags=None, fail_push=0, fail_ls=False, ignore_push=False, remote_sha=None):
    gh_git["remote_tags"] = dict(remote_tags or {"gitee": False, "origin": False})
    gh_git["remote_sha"] = dict(remote_sha or {})
    gh_git["fail_push"] = fail_push
    gh_git["fail_ls"] = fail_ls
    gh_git["ignore_push"] = ignore_push
    gh_git["pushes"] = []
    state["gh_release"] = None; state["gt_release"] = None
    state["gh_assets"] = []; state["gt_assets"] = []
    state["gh_fail"] = 0; state["gt_fail"] = 0

def run_main(extra=None):
    sys.argv = ["publish_release.py", "--exe", IN["exe"], "--notes", IN["notes"], "--update-zip", IN["slim"]] + list(extra or [])
    buf, ebuf = io.StringIO(), io.StringIO()
    rc = None
    try:
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(ebuf):
            rc = p.main()
    except SystemExit as e:
        rc = e.code
    return rc, buf.getvalue(), ebuf.getvalue()

def tag_snap(rc, out, err):
    return {"rc": rc, "out": (out + err)[-900:], "pushes": len(gh_git["pushes"]),
            "gh_release": state["gh_release"], "gt_release": state["gt_release"],
            "gh_assets": len(state["gh_assets"]), "gt_assets": len(state["gt_assets"])}

# K08:tag 推不上去(普通推送 4 次重试都用尽)必须 return 1 且不建 release / 不传资产
reset_env(remote_tags={"gitee": False, "origin": False}, fail_push=4)
tag_push_fail = tag_snap(*run_main())
# K08:ls-remote 失败是「远端状态未知」,不能当远端没这个 tag 继续推/建 release
reset_env(fail_ls=True)
tag_ls_fail = tag_snap(*run_main())
# K08:推送返回 0 但回读远端 tag 不指向 local_sha → 拒绝继续
reset_env(ignore_push=True)
tag_readback = tag_snap(*run_main())
# K08:--allow-tag-move 强推失败同样拦住,不建 release
reset_env(remote_tags={"gitee": True, "origin": True}, remote_sha={"gitee": "1" * 40}, fail_push=100)
tag_move_fail = tag_snap(*run_main(["--allow-tag-move"]))

# K26:GitHub / Gitee 第一次建 release 都 502、重试成功 → 返回 0,不出现「发布未全部完成」
reset_env(remote_tags={"gitee": True, "origin": True})
state["gh_fail"] = 1; state["gt_fail"] = 1
_rc, _out, _err = run_main()
retry_then_ok = {"rc": _rc, "out": _out[-1600:], "incomplete": "发布未全部完成" in _out, "done": "双端发布完成" in _out,
                 "gh_retried": "GitHub 第 1 次没成功" in _out, "gt_retried": "Gitee 第 1 次没成功" in _out}
# K26:重试全部用尽(GitHub 6 次都 502)→ 仍记失败并返回 1
reset_env(remote_tags={"gitee": True, "origin": True})
state["gh_fail"] = 99
_rc2, _out2, _err2 = run_main()
retry_exhausted = {"rc": _rc2, "out": _out2[-1600:], "incomplete": "发布未全部完成" in _out2}

print("##JSON##" + json.dumps({"rc": [rc1, rc2], "first": first, "rerun": rerun,
                              "stale_state": stale_state, "stale_size": stale_size, "good_same": good_same,
                              "bad_commit": bad_commit,
                              "tag_push_fail": tag_push_fail, "tag_ls_fail": tag_ls_fail,
                              "tag_readback": tag_readback, "tag_move_fail": tag_move_fail,
                              "retry_then_ok": retry_then_ok, "retry_exhausted": retry_exhausted,
                              "out": out1[-700:] + " || " + out2[-500:]}, ensure_ascii=True))
`

/** 跑一遍 PUBLISH_MAIN_PRELUDE:dir 里放一份假安装包和一份更新说明,vmax 是调小后的卷上限(0 = 不调)。 */
function runPublishMain(dir: string, vmax: number): Record<string, any> {
  if (!PY.path) throw new Error(TOOLS)
  const K = keys()
  rmSync(dir, { recursive: true, force: true })
  const exe = fakeSetup(dir)
  const notes = join(dir, "notes.md")
  writeFileSync(notes, "release notes for the main() dry run\n", "utf8")
  const ver = JSON.parse(read("package.json")).version
  const slim = fakeSlim(dir, { version: ver, ref: "v" + ver, commit: "0".repeat(40) })
  const slimBad = fakeSlim(join(dir, "bad-commit"), { version: ver, ref: "v" + ver, commit: "f".repeat(40) })
  // K27:make-setup-iexpress.py 出包时写在 Setup.exe 旁的旁路构建信息(这次是手写的等价物)
  writeSetupSidecar(exe, { version: ver, ref: "v" + ver, commit: "0".repeat(40), payloadFile: slim })
  const r = spawnSync(PY.path, [...PY_ARGS, "-X", "utf8", "-", ROOT, dir, Buffer.from(JSON.stringify({ exe, notes, slim, slim_bad: slimBad, vmax, node: NODE.path, pub: K.pubA })).toString("base64")], {
    input: PUBLISH_MAIN_PRELUDE, encoding: "utf8", env: PY_ENV(), windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 180000,
  })
  return emitted(r) as { rc: number[]; first: any; rerun: any; out: string; bad_commit: any }
}

/** 手写一份 make-setup-iexpress.py 风格的旁路构建信息(exe + ".buildinfo.json"),给 publish_release.py 的闸用。 */
function writeSetupSidecar(exe: string, o: { version: string; ref: string; commit: string; payloadFile: string; setupSha256?: string; setupSize?: number; payloadSha256?: string }): string {
  const exeBytes = readFileSync(exe)
  const payload = readFileSync(o.payloadFile)
  const p = exe + ".buildinfo.json"
  writeFileSync(p, JSON.stringify({
    generator: "workbench/make-setup-iexpress.py",
    version: o.version, ref: o.ref, commit: o.commit,
    setupSha256: o.setupSha256 ?? sha256(exeBytes),
    setupSize: o.setupSize ?? exeBytes.length,
    payloadSha256: o.payloadSha256 ?? sha256(payload),
    payloadSize: payload.length,
  }, null, 2) + "\n", "utf8")
  return p
}

/** 只测 publish_release.py 碰 git/网络之前的前置闸:收窄 PATH 并把 GIT_BIN 指到不存在的位置。 */
function runPublishOffline(args: string[]) {
  if (!PY.path) throw new Error(TOOLS)
  const emptyPath = join(WORK27, "empty-path-offline")
  mkdirSync(emptyPath, { recursive: true })
  return spawnSync(PY.path, ["-I", "-B", "-X", "utf8", join(ROOT, "workbench", "publish_release.py"), ...args], {
    encoding: "utf8", windowsHide: true, timeout: 60000,
    env: { ...PY_ENV(), GIT_BIN: join(WORK27, "no-git-here"), PATH: emptyPath },
  })
}

describe("发布脚本 publish_release.py(issue #27):资产名与清单断言", () => {
  function runPublish(args: string[]) {
    if (!PY.path) throw new Error(TOOLS)
    // 真正的发布流程从这里往后要推 tag、建发行版。这些用例只测前几道断言,所以把 PATH 收成一个空目录、
    // GIT_BIN 指到不存在的位置:就算哪天断言被人删了,脚本也只会停在「找不到 git」,碰不到仓库和网络。
    const emptyPath = join(WORK27, "empty-path")
    mkdirSync(emptyPath, { recursive: true })
    return spawnSync(PY.path, ["-I", "-B", "-X", "utf8", join(ROOT, "workbench", "publish_release.py"), ...args], {
      encoding: "utf8", windowsHide: true, timeout: 60000,
      // -X utf8:只让这一次运行的输出是 UTF-8(脚本本身的输出编码不变,包装脚本看到的还是老样子)
      env: { ...PY_ENV(), GIT_BIN: join(WORK27, "no-git-here"), PATH: emptyPath },
    })
  }
  rt("--exe 的文件名不是精确名:退出码 2、说清楚原因、不带 Traceback", () => {
    const dir = join(WORK27, "publish-wrong-name")
    mkdirSync(dir, { recursive: true })
    const exe = join(dir, "Setup.exe")
    writeFileSync(exe, Buffer.alloc(64, 1))
    const r = runPublish(["--exe", exe, "--notes", join(dir, "notes.md"), "--update-zip", join(dir, SLIM_NAME)])
    expect(r.stderr).not.toContain("Traceback")
    expect(r.status).toBe(2)
    expect(r.stderr).toContain(NAME)
    expect(r.stderr).toContain("Setup.exe")
  }, T)
  rt("--update-zip 文件名不对 / 缺失 / 不是 zip / 体积不小于安装包 / BUILD_INFO 不对:退出码 2,不碰 git 与网络", () => {
    const dir = join(WORK27, "publish-slim-gates")
    mkdirSync(dir, { recursive: true })
    const exe = fakeSetup(dir)
    const notes = join(dir, "notes.md")
    writeFileSync(notes, "notes without any hash\n", "utf8")
    // 缺 --update-zip(argparse 退出码 2)
    const missingArg = runPublish(["--exe", exe, "--notes", notes])
    expect(missingArg.stderr).not.toContain("Traceback")
    expect(missingArg.status).toBe(2)
    // 文件名不对
    const wrongName = runPublish(["--exe", exe, "--notes", notes, "--update-zip", join(dir, "payload.zip")])
    expect(wrongName.stderr).not.toContain("Traceback")
    expect(wrongName.status).toBe(2)
    expect(wrongName.stderr).toContain(SLIM_NAME)
    // 不是 zip(缺 PK 头)
    const notZip = join(dir, SLIM_NAME)
    writeFileSync(notZip, Buffer.alloc(128, 1))
    const r2 = runPublish(["--exe", exe, "--notes", notes, "--update-zip", notZip])
    expect(r2.status).toBe(2)
    expect(r2.stderr).toContain("PK")
    // BUILD_INFO 版本/标签不对
    const ver = JSON.parse(read("package.json")).version
    const wrongVer = fakeSlim(join(dir, "wrong-ver"), { version: "1.0.0", ref: "v1.0.0", commit: "0".repeat(40) })
    const r3 = runPublish(["--exe", exe, "--notes", notes, "--update-zip", wrongVer])
    expect(r3.status).toBe(2)
    expect(r3.stderr).toContain("BUILD_INFO")
    // 瘦身包不应大于/等于安装包
    const fatSlim = fakeSlim(join(dir, "fat"), { version: ver, ref: "v" + ver, commit: "0".repeat(40), pad: 6000 })
    const r4 = runPublish(["--exe", exe, "--notes", notes, "--update-zip", fatSlim])
    expect(r4.status).toBe(2)
    expect(r4.stderr).toContain("应小于安装包")
  }, T)
  rt("更新说明里出现 64 位十六进制串(比如把瘦身包哈希写进 notes):直接拒发,退出码 2(老客户端会把它当 Setup.exe 的哈希)", () => {
    const dir = join(WORK27, "publish-notes-hex")
    mkdirSync(dir, { recursive: true })
    const exe = fakeSetup(dir)
    const badNotes = join(dir, "notes-hex.md")
    writeFileSync(badNotes, "更新内容\n\n程序更新包 SHA256:" + "ab".repeat(32) + "\n", "utf8")
    const r = runPublish(["--exe", exe, "--notes", badNotes, "--update-zip", join(dir, SLIM_NAME)])
    expect(r.stderr).not.toContain("Traceback")
    expect(r.status).toBe(2)
    expect(r.stderr).toContain("64 位十六进制")
    expect(r.stderr).toContain("notes")
  }, T)
  rt("--exe 名字对,但安装包读不到 / 更新说明读不到或不是 UTF-8:明确报错、退出码 2", () => {
    const dir = join(WORK27, "publish-missing-input")
    const exe = fakeSetup(dir)
    // 0xD6D0 0xCEC4 是「中文」两个字的 GBK 编码:记事本默认存成「ANSI」就是这种文件
    const gbkNotes = join(dir, "notes-gbk.md")
    writeFileSync(gbkNotes, Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]))
    const slimArg = join(dir, SLIM_NAME)
    for (const [args, why] of [
      [["--exe", join(dir, "missing", NAME), "--notes", gbkNotes, "--update-zip", slimArg], "安装包读不到"],
      [["--exe", exe, "--notes", join(dir, "nope.md"), "--update-zip", slimArg], "更新说明读不到"],
      [["--exe", exe, "--notes", gbkNotes, "--update-zip", slimArg], "更新说明不是 UTF-8"],
      [["--exe", exe, "--notes", gbkNotes, "--update-zip", join(dir, "missing-slim.zip")], "程序更新包文件名不对"],
    ] as const) {
      const r = runPublish([...args])
      expect(r.stderr, why).not.toContain("Traceback")
      expect(r.status, why + ":" + r.stderr).toBe(2)
    }
  }, T)
  rt("manifest_problems():签对的清单没有问题;签错文件 / 被改过 / 资产名或版本不对 / 钥匙不对,逐条报出来", () => {
    const K = keys()
    const dir = join(WORK27, "publish-problems")
    const exe = fakeSetup(dir)
    const good = join(dir, "good.json")
    const goodBytes = signOk(K.a, K.pubA, exe, good)
    const tampered = join(dir, "tampered.json")
    writeFileSync(tampered, JSON.stringify({ ...JSON.parse(goodBytes.toString("utf8")), sig: Buffer.alloc(64, 120).toString("base64") }))
    const drillExe = join(dir, "Setup.exe")
    writeFileSync(drillExe, Buffer.alloc(64, 1))
    const drill = join(dir, "drill.json")
    signOk(K.a, K.pubA, drillExe, drill, { cmd: "drill-sign", extra: ["--asset", "Setup.exe"] })
    // v1.2.94:带 slim 项的清单与瘦身包基准
    const extras = repoExtras()
    const slim = fakeSlim(join(dir, "slim"), { pad: 0 })
    const slimOther = fakeSlim(join(dir, "slim-other"), { pad: 120 })
    const goodSlim = join(dir, "good-slim.json")
    signOk(K.a, K.pubA, exe, goodSlim, { extra: ["--update-zip", slim, "--forge-tree", extras.forgeTree, "--git-sha256", extras.gitSha256, "--engine-sha256", extras.engineSha256] })
    const r = spawnSync(PY.path, [...PY_ARGS, "-", ROOT, WORK27, Buffer.from(JSON.stringify({
      exe, good, tampered, drill, drill_exe: drillExe, pub: K.pubA, extra: undefined,
      good_slim: goodSlim, slim, slim_other: slimOther, extras,
    })).toString("base64")], {
      input: PUBLISH_PRELUDE, encoding: "utf8", env: PY_ENV(), windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 120000,
    })
    const got: Record<string, any> = emitted(r)
    expect(got.good, "签对的清单却被挑出问题").toEqual([])
    expect(got.other_exe.map((x: string) => x.split(" ")[0])).toEqual(["SHA256", "体积是"])
    expect(got.tampered.join(" ")).toContain("验签不过")
    expect(got.wrong_asset.join(" ")).toContain("资产名是 Setup.exe")
    expect(got.wrong_version.join(" ")).toContain("版本是 v1.2.87,应为 v1.2.88")
    // 不给测试公钥就是拿仓库里真正的客户端内置公钥验:测试钥匙签的清单必须过不了(发布机的钥匙与内置公钥不是一对时的情形)
    expect(got.wrong_key.join(" ")).toContain("客户端内置公钥验签不过")
    expect(got.unreadable.join(" ")).toContain("读不出来")
    // v1.2.94:slim 项核对(瘦身包基准、仓库登记实算 extras)
    expect(got.slim_good, "签对的 slim 清单却被挑出问题").toEqual([])
    expect(got.slim_missing_decl.join(" ")).toContain("缺少程序更新包(slim)项")
    expect(got.slim_missing_blob.join(" ")).toContain("没有给出瘦身包基准")
    expect(got.slim_other_blob.join(" ")).toContain("slim SHA256")
    expect(got.slim_other_blob.join(" ")).toContain("slim 体积")
    expect(got.slim_bad_extras.join(" ")).toContain("slim.extras.forgeTree 与仓库登记实算值不一致")
    expect(got.repo_extras).toEqual(extras)
  }, T)
  // main() 以前完全没有真跑过的用例:只测它的前几道断言和 manifest_problems()。v1.2.90 给码云加分卷上传时就因此漏了一个
  // 局部变量与外层重名的错(建发行版那一步直接抛异常)。这里把网络、git、凭据全换成进程内的假的,真跑 main() 两遍
  // (第二遍是「发行版已存在」的重跑),只看它到底往两端传了什么。
  rt("main() 真跑(假的传输层):安装包超过卷上限 → GitHub 整包 + 标准名清单;码云是连续的几卷 + 分卷清单,拼回去就是整包;重跑结果相同", () => {
    const r = runPublishMain(join(WORK27, "publish-main-volumes"), 1000)
    const { first, rerun } = r
    expect(r.rc, r.out).toEqual([0, 0])
    expect(first.gh).toEqual([MANIFEST_NAME, NAME, SLIM_NAME])
    expect(first.gt).toEqual([NAME + ".part1", NAME + ".part2", NAME + ".part3", NAME + ".part4", SLIM_NAME, VOLUMES_MANIFEST_NAME])
    // 3 KB 的假安装包按 1000 字节的卷上限:4 卷,只有最后一卷短
    expect(first.volumes).toEqual([751, 751, 751, 749])
    expect(first.merged_is_installer).toBe(true)
    expect(first.slim_ok, "两端上传的程序更新包与本地字节一致(码云分卷布局下也整包上传)").toBe(true)
    expect(first.slim_sizes.length).toBe(2)
    expect(first.slim_sizes[0]).toBe(first.slim_sizes[1])
    expect(first.gh_manifest_ok, "GitHub 上的清单说的就是这份 exe 与瘦身包").toBe(true)
    expect(first.gt_manifest_ok, "码云上的分卷清单与标准名的那份一字不差").toBe(true)
    expect(rerun).toEqual(first)
    // BUILD_INFO.commit 与 tag 提交对不上:退出码 2,且还没碰任何上传/远端
    expect(r.bad_commit.rc).toBe(2)
    expect(r.bad_commit.said).toContain("BUILD_INFO.commit")
    expect(r.bad_commit.untouched).toBe(true)
  }, T)
  rt("main() 真跑(假的传输层):安装包装得下 → 两端都是整包 + 程序更新包 + 标准名清单,码云上没有分卷、也没有分卷清单", () => {
    const r = runPublishMain(join(WORK27, "publish-main-single"), 0)
    expect(r.rc, r.out).toEqual([0, 0])
    expect(r.first.gh).toEqual([MANIFEST_NAME, NAME, SLIM_NAME])
    expect(r.first.gt).toEqual([NAME, SLIM_NAME, MANIFEST_NAME])
    expect(r.first.whole_ok, "两端上传的字节就是本地这份 exe").toBe(true)
    expect(r.first.slim_ok, "两端上传的程序更新包就是本地这份字节").toBe(true)
    expect(r.first.merged_is_installer).toBeNull()
    expect(r.first.gh_manifest_ok && r.first.gt_manifest_ok).toBe(true)
    expect(r.rerun).toEqual(r.first)
    // GitHub 同名资产:state 不是 uploaded 或 size 对不上 → 删掉重传;都在且一致 → 跳过
    expect(r.stale_state.rc, r.stale_state.out).toBe(0)
    expect(r.stale_state.deleted, "state=starter 的同名资产该被删掉").toEqual([900])
    expect(r.stale_state.count).toBe(1)
    expect(r.stale_state.asset_state).toBe("uploaded")
    expect(r.stale_state.asset_size).toBeGreaterThan(0)
    expect(r.stale_state.whole_ok, "重传的是本地这份字节").toBe(true)
    expect(r.stale_state.out).toContain("先删再传")
    expect(r.stale_size.rc, r.stale_size.out).toBe(0)
    expect(r.stale_size.deleted, "size 对不上的同名资产该被删掉").toEqual([901])
    expect(r.stale_size.asset_state).toBe("uploaded")
    expect(r.stale_size.whole_ok).toBe(true)
    expect(r.good_same.rc, r.good_same.out).toBe(0)
    expect(r.good_same.deleted, "state=uploaded 且 size 一致的资产不删").toEqual([])
    expect(r.good_same.count).toBe(1)
    expect(r.good_same.out).toContain("GitHub 资产已存在(state=uploaded")
  }, T)
})

describe("发布脚本 publish_release.py(K08/K26/K27):tag 推送失败/重试误报/Setup.exe 出身核对", () => {
  rt("K08/K26:main() 真跑:tag 推不上去、ls-remote 失败、回读不一致、强推失败都返回 1 且不建 release;首次 502 重试成功不误报失败", () => {
    const r = runPublishMain(join(WORK27, "publish-main-tag-gates"), 0)
    // K08:普通推送 4 次都失败(gitee):拦住建 release/传资产
    expect(r.tag_push_fail.rc, r.tag_push_fail.out).toBe(1)
    expect(r.tag_push_fail.gh_release, "tag 没推上去时不许建 GitHub release(否则会按默认分支 HEAD 建 tag)").toBeNull()
    expect(r.tag_push_fail.gt_release, "tag 没推上去时不许建 Gitee 发行版").toBeNull()
    expect(r.tag_push_fail.gh_assets + r.tag_push_fail.gt_assets).toBe(0)
    expect(r.tag_push_fail.pushes, "gitee 4 次失败 + origin 1 次成功").toBe(5)
    expect(r.tag_push_fail.out).toContain("tag 没有在两端正确就位")
    // K08:ls-remote 失败 → 远端状态未知,不推也不建 release
    expect(r.tag_ls_fail.rc).toBe(1)
    expect(r.tag_ls_fail.pushes, "ls-remote 失败不能当成远端没 tag 去推").toBe(0)
    expect(r.tag_ls_fail.gh_release).toBeNull()
    expect(r.tag_ls_fail.gt_release).toBeNull()
    expect(r.tag_ls_fail.out).toContain("ls-remote 失败")
    // K08:推送返回 0 但回读远端不指向 local_sha → 拦住
    expect(r.tag_readback.rc).toBe(1)
    expect(r.tag_readback.gh_release).toBeNull()
    expect(r.tag_readback.gt_release).toBeNull()
    expect(r.tag_readback.out).toContain("回读不一致")
    // K08:--allow-tag-move 强推失败同样拦住
    expect(r.tag_move_fail.rc).toBe(1)
    expect(r.tag_move_fail.gh_release).toBeNull()
    expect(r.tag_move_fail.gt_release).toBeNull()
    expect(r.tag_move_fail.out).toContain("强推失败")
    // K26:第一次建 release 502、第二次成功 → 返回 0、不出现「发布未全部完成」、正常报完成
    expect(r.retry_then_ok.rc, r.retry_then_ok.out).toBe(0)
    expect(r.retry_then_ok.gh_retried).toBe(true)
    expect(r.retry_then_ok.gt_retried).toBe(true)
    expect(r.retry_then_ok.incomplete, "重试成功的旧错误不该再被报成失败").toBe(false)
    expect(r.retry_then_ok.done).toBe(true)
    expect(r.retry_then_ok.out).not.toContain("发布未全部完成")
    // K26:重试全部用尽 → 仍记失败并返回 1
    expect(r.retry_exhausted.rc).toBe(1)
    expect(r.retry_exhausted.incomplete).toBe(true)
    expect(r.retry_exhausted.out).toContain("github:建 release 失败")
  }, T)

  rt("K27:publish_release.py 校验 Setup.exe 旁路构建信息:缺失/字节不符/版本不符/提交不符/载荷不符一律退出码 2", () => {
    const dir = join(WORK27, "publish-setup-sidecar")
    mkdirSync(dir, { recursive: true })
    const exe = fakeSetup(dir)
    const notes = join(dir, "notes.md")
    writeFileSync(notes, "release notes for sidecar gates\n", "utf8")
    const ver = JSON.parse(read("package.json")).version
    const slim = fakeSlim(join(dir, "slim"), { version: ver, ref: "v" + ver, commit: "0".repeat(40) })
    const args = ["--exe", exe, "--notes", notes, "--update-zip", slim]
    const sidecar = exe + ".buildinfo.json"
    // 缺旁路信息 → 拒发
    rmSync(sidecar, { force: true })
    let r = runPublishOffline(args)
    expect(r.status, r.stderr).toBe(2)
    expect(r.stderr).toContain("旁路构建信息")
    expect(r.stderr).not.toContain("没有 git")
    // 旧 Setup.exe(旁路记录的 sha256 与手里这份字节对不上)→ 拒发
    writeSetupSidecar(exe, { version: ver, ref: "v" + ver, commit: "0".repeat(40), payloadFile: slim, setupSha256: "0".repeat(64) })
    r = runPublishOffline(args)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain("旁路构建信息对不上")
    // 版本/标签对不上
    writeSetupSidecar(exe, { version: "0.0.0", ref: "v0.0.0", commit: "0".repeat(40), payloadFile: slim })
    r = runPublishOffline(args)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain("安装包的构建信息与本次发布对不上")
    // 与 update-zip 的 BUILD_INFO.commit 不是同一次构建
    writeSetupSidecar(exe, { version: ver, ref: "v" + ver, commit: "f".repeat(40), payloadFile: slim })
    r = runPublishOffline(args)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain("不是同一次构建")
    // 载荷不是同一份字节(Setup.exe 里打的是旧 payload)
    writeSetupSidecar(exe, { version: ver, ref: "v" + ver, commit: "0".repeat(40), payloadFile: slim, payloadSha256: "0".repeat(64) })
    r = runPublishOffline(args)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain("载荷与程序更新包不是同一份字节")
    // 全部对得上:过本地全部前置闸(打出「发布 vX.Y.Z」那一行),没有一条旁路错误拦它
    writeSetupSidecar(exe, { version: ver, ref: "v" + ver, commit: "0".repeat(40), payloadFile: slim })
    r = runPublishOffline(args)
    const all = String(r.stdout || "") + String(r.stderr || "")
    expect(all, "旁路构建信息全部对得上时不该被这些闸拦住").toContain(`发布 v${ver}`)
    expect(all).not.toContain("旁路构建信息")
    expect(all).not.toContain("安装包的构建信息与本次发布对不上")
    expect(all).not.toContain("不是同一次构建")
    expect(all).not.toContain("载荷与程序更新包不是同一份字节")
  }, T)

  rt("K27:make-setup-iexpress.py 开工先删旧 --out/旁路信息;闸门失败后磁盘上不留上一版 Setup.exe", () => {
    const src = read("workbench/make-setup-iexpress.py")
    expect(src).toContain("SETUP_INFO_SUFFIX")
    expect(src).toContain('tmp_out = out + ".building.exe"')
    expect(src).toContain("os.replace(tmp_out, out)")
    expect(src).toContain("apply_exe_icon(tmp_out, icon_path)")
    expect(src.indexOf("for stale in (out, sidecar, tmp_out):"), "删旧产物必须在 assert_fresh 之前").toBeLessThan(src.indexOf("info = assert_fresh(a.zip)"))
    expect(src).toContain('"payloadSha256"')
    expect(src).toContain('"setupSha256"')
    expect(src).toContain("os.replace(sidecar_tmp, sidecar)")
    const dir = join(WORK27, "make-setup-stale")
    mkdirSync(dir, { recursive: true })
    const out = join(dir, NAME)
    const sidecar = out + ".buildinfo.json"
    writeFileSync(out, Buffer.from("OLD SETUP EXE"), "latin1")
    writeFileSync(sidecar, JSON.stringify({ version: "0.0.0" }), "utf8")
    // 非 zip 的载荷:assert_fresh 第一道闸就失败;旧 --out 与旁路信息必须已被删掉
    const badZip = join(dir, "payload.zip")
    writeFileSync(badZip, "this is not a zip file", "utf8")
    const r = spawnSync(PY.path, [...PY_ARGS, join(ROOT, "workbench", "make-setup-iexpress.py"),
      "--zip", badZip, "--runtimes", join(dir, "no-runtimes.zip"), "--extras", join(dir, "no-extras"), "--out", out], {
      encoding: "utf8", windowsHide: true, timeout: 60000,
    })
    expect(r.status, r.stdout + r.stderr).not.toBe(0)
    expect(existsSync(out), "闸门失败后旧 Setup.exe 还在(会被当新包发布)").toBe(false)
    expect(existsSync(sidecar), "闸门失败后旧旁路构建信息还在").toBe(false)
  }, 60000)
})

/** 把 update_sign.cjs 原样拷进临时目录,旁边放一份只换了 pubkey 的 wb-agent-lib.mjs
 *  (那一块里其余的注释与字段原样保留:脚本要能从真实形状里把 pubkey 读出来)。返回拷贝的路径。 */
function trustTree(name: string, pubkeyB64: string): string {
  const dir = join(WORK27, name)
  mkdirSync(join(dir, "workbench"), { recursive: true })
  copyFileSync(SIGNER, join(dir, "workbench", "update_sign.cjs"))
  const lib = readFileSync(join(ROOT, "wb-agent-lib.mjs"), "utf8")
  const block = lib.match(/\nexport const UPDATE_TRUST\s*=\s*\{[^}]*\}/)?.[0]
  if (!block) throw new Error("wb-agent-lib.mjs 里找不到 UPDATE_TRUST 那一块")
  const at = lib.indexOf(block)
  const swapped = block.replace(/pubkey:\s*"[^"]+"/, `pubkey: "${pubkeyB64}"`)
  expect(swapped, "内置公钥没换掉").not.toBe(block)
  writeFileSync(join(dir, "wb-agent-lib.mjs"), lib.slice(0, at) + swapped + lib.slice(at + block.length))
  return join(dir, "workbench", "update_sign.cjs")
}

describe("签名工具 update_sign.cjs(issue #27)", () => {
  rt("sign:文件名不对 → 退出码 2、说清楚原因、不写清单", () => {
    const K = keys()
    const dir = join(WORK27, "sign-wrong-name")
    mkdirSync(dir, { recursive: true })
    const exe = join(dir, "Setup.exe")
    writeFileSync(exe, Buffer.alloc(64, 1))
    const out = join(dir, "manifest.json")
    const r = signer(K.a, "sign", ["--exe", exe, "--version", "v1.2.87", "--commit", COMMIT, "--out", out, "--pub", K.pubA])
    expect(r.status).toBe(2)
    expect(r.stderr).toContain("文件名不对")
    expect(r.stderr).toContain(NAME)
    expect(existsSync(out), "拒签了却还写出了清单").toBe(false)
  }, T)
  rt("sign:文件名对 → 清单里的 asset / size / sha256 就是这份文件的,退出码 0", () => {
    const K = keys()
    const dir = join(WORK27, "sign-ok")
    const exe = fakeSetup(dir)
    const m = claims(signOk(K.a, K.pubA, exe, join(dir, "manifest.json")))
    const bytes = readFileSync(exe)
    expect(m.asset).toBe(NAME)
    expect(m.size).toBe(bytes.length)
    expect(m.sha256).toBe(sha256(bytes).toUpperCase())
  }, T)
  rt("verify 默认用客户端内置公钥:本地 .pub 对得上也不算数,要 --pub 才用它", () => {
    const K = keys()
    const dir = join(WORK27, "verify-default")
    const exe = fakeSetup(dir)
    const m = join(dir, "manifest.json")
    const bytes = signOk(K.a, K.pubA, exe, m)
    // 仓库里的内置公钥是生产钥匙的,测试钥匙签的清单必须验不过 —— 哪怕钥匙目录里的 .pub 正是签它的那把
    const d = signer(K.a, "verify", ["--manifest", m])
    expect(d.status).not.toBe(0)
    expect(d.stderr).toContain("客户端内置公钥")
    expect(signer(K.a, "verify", ["--manifest", m, "--pub", K.pubA]).status).toBe(0)
    // 清单被改过(换签名 / 换正文)、换一把公钥、不给 --manifest:都不过
    const doc = JSON.parse(bytes.toString("utf8"))
    const swapped = Buffer.from(JSON.stringify({ ...claims(bytes), sha256: "f".repeat(64) }), "utf8").toString("base64")
    writeFileSync(join(dir, "bad-sig.json"), JSON.stringify({ ...doc, sig: Buffer.alloc(64, 120).toString("base64") }))
    writeFileSync(join(dir, "bad-payload.json"), JSON.stringify({ ...doc, payload: swapped }))
    for (const args of [
      ["--manifest", join(dir, "bad-sig.json"), "--pub", K.pubA],
      ["--manifest", join(dir, "bad-payload.json"), "--pub", K.pubA],
      ["--manifest", m, "--pub", K.pubB],
    ]) expect(signer(K.a, "verify", args).status, args.join(" ")).not.toBe(0)
    expect(signer(K.a, "verify", []).status, "没给 --manifest").not.toBe(0)
    expect(signer(K.a, "verify", ["--manifest", join(dir, "no-such.json")]).status, "清单文件不存在").not.toBe(0)
  }, T)
  rt("换过钥匙没改内置公钥(issue 的场景):sign 自验不过、不写清单;把内置公钥改过去才过", () => {
    const K = keys()
    const exe = fakeSetup(join(WORK27, "rotate"))
    const args = (out: string) => ["--exe", exe, "--version", "v1.2.87", "--commit", COMMIT, "--out", out]
    const treeOf = (name: string, pubPem: string) => trustTree(name, b64pub(readFileSync(pubPem, "utf8")))
    // 内置公钥 = 钥匙 A:拿 A 签,不给 --pub 也自验通过;verify 不带 --pub 也过
    const libA = treeOf("trust-a", K.pubA)
    const outA = join(WORK27, "rotate", "manifest-a.json")
    const a = signer(K.a, "sign", args(outA), libA)
    expect(a.status, a.stderr).toBe(0)
    expect(signer(K.a, "verify", ["--manifest", outA], libA).status).toBe(0)
    // 换了钥匙(B),内置公钥还是 A:钥匙目录里的 .pub 与私钥明明成对,自验照样不过,清单不写出
    const outB = join(WORK27, "rotate", "manifest-b.json")
    const b = signer(K.b, "sign", args(outB), libA)
    expect(b.status).toBe(2)
    expect(b.stderr).toContain("客户端内置公钥")
    expect(existsSync(outB)).toBe(false)
    // 把内置公钥改成 B:B 的清单验得过、B 签得过;A 签的老清单验不过
    const libB = treeOf("trust-b", K.pubB)
    const mB = join(WORK27, "rotate", "manifest-b-pub.json")
    signOk(K.b, K.pubB, exe, mB) // 先用 --pub B 自验,把 B 的清单造出来
    expect(signer(K.b, "verify", ["--manifest", mB], libB).status).toBe(0)
    expect(signer(K.a, "verify", ["--manifest", outA], libB).status).toBe(2)
    expect(signer(K.b, "sign", args(join(WORK27, "rotate", "manifest-b.json")), libB).status).toBe(0)
  }, T)
  rt("drill-sign:演练素材可以写别的资产名(sign 自己没有这个口子),并提醒不能拿去发布", () => {
    const K = keys()
    const dir = join(WORK27, "drill")
    mkdirSync(dir, { recursive: true })
    const zip = join(dir, "fake.zip")
    writeFileSync(zip, Buffer.alloc(64, 1))
    const out = join(dir, "manifest.json")
    const r = signer(K.a, "drill-sign", ["--asset", "fake.zip", "--exe", zip, "--version", "9.9.9", "--commit", COMMIT, "--out", out, "--pub", K.pubA])
    expect(r.status, r.stderr).toBe(0)
    expect(claims(readFileSync(out)).asset).toBe("fake.zip")
    expect(r.stdout).toContain("不要拿去发布")
    // 演练通道不放松正式的 sign:同一个假包走 sign 照样被拒
    expect(signer(K.a, "sign", ["--exe", zip, "--version", "9.9.9", "--commit", COMMIT, "--out", join(dir, "no.json"), "--pub", K.pubA]).status).toBe(2)
    expect(existsSync(join(dir, "no.json"))).toBe(false)
  }, T)
  rt("v1.2.94 sign --update-zip:同一张清单带上 slim 项(资产名/体积/SHA256/extras 小写),verify 也打印 slim;不传时 canonical 字节与以前完全一致", () => {
    const K = keys()
    const dir = join(WORK27, "sign-slim")
    mkdirSync(dir, { recursive: true })
    const exe = fakeSetup(dir)
    const slim = fakeSlim(dir, { version: "v1.2.87" })
    const extras = repoExtras()
    const mpath = join(dir, "manifest.json")
    // extras 故意传大写:清单里统一按小写签(与安装器写进 .neko-bundled 的小写哈希同形)
    const m = claims(signOk(K.a, K.pubA, exe, mpath, {
      extra: ["--update-zip", slim, "--forge-tree", extras.forgeTree.toUpperCase(), "--git-sha256", extras.gitSha256.toUpperCase(), "--engine-sha256", extras.engineSha256.toUpperCase()],
    }))
    const slimBytes = readFileSync(slim)
    expect(m.asset).toBe(NAME)
    expect(m.slim).toEqual({ asset: SLIM_NAME, size: slimBytes.length, sha256: sha256(slimBytes).toUpperCase(), extras })
    const v = signer(K.a, "verify", ["--manifest", mpath, "--pub", K.pubA])
    expect(v.status, v.stderr).toBe(0)
    expect(v.stdout).toContain("slim: " + SLIM_NAME)
    // canonical:没有 slim 时与旧字段顺序逐字节相同;有 slim 时固定在最后
    const req = createRequire(import.meta.url)
    const mod = req(SIGNER)
    const noSlim = { version: "v1.2.87", asset: NAME, size: 1, sha256: "a".repeat(64), publishedAt: "2026-01-01T00:00:00.000Z", sourceCommit: COMMIT }
    expect(mod.canonical(noSlim).toString("utf8")).toBe(JSON.stringify({
      v: 1, version: "v1.2.87", asset: NAME, size: 1, sha256: "a".repeat(64), publishedAt: "2026-01-01T00:00:00.000Z", sourceCommit: COMMIT,
    }))
    const withSlim = mod.canonical({ ...noSlim, slim: m.slim }).toString("utf8")
    expect(JSON.parse(withSlim)).toEqual({ ...JSON.parse(mod.canonical(noSlim).toString("utf8")), slim: m.slim })
    expect(withSlim.endsWith("}")).toBe(true)
  }, T)
  rt("v1.2.94 sign --update-zip 拒签:文件名不对 / 不是 zip / 体积不小于安装包 / 缺 extras / BUILD_INFO 与版本/提交对不上 → 退出码 2,不写清单", () => {
    const K = keys()
    const dir = join(WORK27, "sign-slim-bad")
    mkdirSync(dir, { recursive: true })
    const exe = fakeSetup(dir)
    const extras = repoExtras()
    const out = join(dir, "out.json")
    const goodSlim = fakeSlim(dir, { version: "v1.2.87" })
    const base = ["--exe", exe, "--version", "v1.2.87", "--commit", COMMIT, "--out", out, "--pub", K.pubA]
    const allExtras = ["--forge-tree", extras.forgeTree, "--git-sha256", extras.gitSha256, "--engine-sha256", extras.engineSha256]
    const notZip = join(dir, "notzip", SLIM_NAME)
    mkdirSync(dirname(notZip), { recursive: true })
    writeFileSync(notZip, Buffer.from("not a zip at all"))
    const cases: Array<[string[], string]> = [
      [["--update-zip", join(dir, "payload.zip"), ...allExtras], "文件名不对"],
      [["--update-zip", fakeSlim(join(dir, "wrongname"), { version: "v1.2.87", name: "payload.zip" }), ...allExtras], "文件名不对"],
      [["--update-zip", notZip, ...allExtras], "PK"],
      [["--update-zip", fakeSlim(join(dir, "fat"), { version: "v1.2.87", pad: 6000 }), ...allExtras], "应小于安装包"],
      [["--update-zip", goodSlim, "--forge-tree", extras.forgeTree], "forge-tree"],
      [["--update-zip", goodSlim, "--forge-tree", "nothex", "--git-sha256", extras.gitSha256, "--engine-sha256", extras.engineSha256], "forge-tree"],
      [["--update-zip", fakeSlim(join(dir, "ver"), { version: "1.0.0", ref: "v1.0.0" }), ...allExtras], "BUILD_INFO"],
      [["--update-zip", fakeSlim(join(dir, "commit"), { version: "v1.2.87", commit: "f".repeat(40) }), ...allExtras], "BUILD_INFO.commit"],
    ]
    for (const [extraArgs, why] of cases) {
      if (existsSync(out)) rmSync(out)
      const r = signer(K.a, "sign", [...base, ...extraArgs])
      expect(r.status, why + ":" + r.stderr).toBe(2)
      expect(r.stderr, why).toContain(why)
      expect(existsSync(out), why + " 拒签了却写出清单").toBe(false)
    }
  }, T)
})

describe("文档与口径(issue #27)", () => {
  const signSrc = read("workbench/update_sign.cjs")
  test("update_sign.cjs 不再把自己写成 update_sign.mjs,也不再声称私钥「权限仅当前用户」", () => {
    expect(signSrc).not.toContain("update_sign.mjs")
    expect(signSrc).not.toContain("权限仅当前用户")
    expect(signSrc).not.toContain("UPDATE_TRUST_PUBKEY")
    expect(signSrc).toContain("UPDATE_TRUST.pubkey")
  })
  test("验签公钥只有一个出处:不再抄一份内置公钥的字面量,verify 的默认钥匙也不是本地的 .pub", () => {
    expect(signSrc).not.toContain(UPDATE_TRUST.pubkey)
    expect(signSrc).toContain('path.join(__dirname, "..", "wb-agent-lib.mjs")')
    expect(signSrc).toContain('verifyFile(arg("manifest"), arg("pub"))')
    expect(signSrc).toContain("if (!drill && path.basename(exe) !== NAME)")
  })
  test("README 有「签名私钥泄露处置」,如实写:没有撤销机制、老客户端仍信旧钥匙、Windows 上靠 ACL", () => {
    const md = read("README.md")
    const start = md.indexOf("#### 签名私钥泄露处置")
    expect(start, "README 里没有这一小节").toBeGreaterThan(0)
    const end = md.indexOf("\n## ", start)
    const section = md.slice(start, end < 0 ? undefined : end)
    for (const s of ["keygen --force", "UPDATE_TRUST.pubkey", "没有轮换或撤销机制", "旧钥匙无法吊销",
                     "不与别的凭据放在一起", "0o600", "ACL", "check_release_state.py"]) {
      expect(section, "泄露处置里缺:" + s).toContain(s)
    }
    // 不夸大:没有的撤销机制不能写成有
    expect(section).not.toMatch(/(支持|提供|内置)[^。\n]{0,12}(吊销|撤销)(列表|机制|功能)/)
  })
  test("清单资产名与安装包精确名:三个脚本说的和客户端是同一个", () => {
    expect(UPDATE_TRUST.manifestAsset).toBe(MANIFEST_NAME)
    for (const f of ["workbench/update_sign.cjs", "workbench/publish_release.py", "workbench/check_release_state.py"]) {
      expect(read(f), f + " 里的清单资产名与客户端不一致").toContain(`"${MANIFEST_NAME}"`)
      expect(read(f), f + " 里的安装包名与别处不一致").toContain(`"${NAME}"`)
    }
  })
  test("check_release_state.py 不再对码云附件取 [0];两端都核清单", () => {
    const src = read("workbench/check_release_state.py")
    expect(src).not.toMatch(/== NAME\]\[0\]/)
    expect(src).toContain('check_manifest("GitHub"')
    expect(src).toContain('check_manifest("Gitee"')
  })
  test("码云分卷的口径只有一份:切法、卷名、上限、分卷清单的名字都在 release_tls.py,发布与核对两个脚本都从那里取", () => {
    const tls = read("workbench/release_tls.py")
    expect(tls).toContain("GITEE_ATTACHMENT_MAX = 100 * 1024 * 1024")
    expect(tls).toContain("VOLUME_MAX = 95 * 1024 * 1024")
    expect(tls).toContain('VOLUMES_MANIFEST_NAME = "' + VOLUMES_MANIFEST_NAME + '"')
    for (const f of ["workbench/publish_release.py", "workbench/check_release_state.py"]) {
      const src = read(f)
      expect(src, f + " 没从 release_tls 取切法").toMatch(/from release_tls import .*volume_plan/)
      // 上限不许再各写一份(两处各写一遍,迟早一个改了另一个没改)
      expect(src, f).not.toMatch(/^GITEE_ATTACHMENT_MAX = /m)
      expect(src, f).not.toMatch(/^VOLUME_MAX = /m)
    }
    const crs = read("workbench/check_release_state.py")
    expect(crs).toContain("fails += check_volumes(rows, plan, f.read(), a.no_asset, ev)")
    expect(crs).toContain("name=VOLUMES_MANIFEST_NAME if vols else MANIFEST_NAME")
    expect(crs).toContain("forbidden=(MANIFEST_NAME,) if vols else ()")
  })
  test("publish_release.py:用法示例是精确名;文件名断言排在碰 git / 凭据 / 网络之前;签完先核对再上传", () => {
    const src = read("workbench/publish_release.py")
    expect(src).not.toContain("path\\to\\Setup.exe")
    expect(src).toContain("--exe path\\to\\" + NAME)
    expect(src, "对空的 git 输出取最后一行的写法会崩").not.toMatch(/splitlines\(\)\[-1\]/)
    const body = src.slice(src.indexOf("a = ap.parse_args()"))
    const at = (s: string) => {
      const i = body.indexOf(s)
      expect(i, "publish_release.py 里找不到:" + s).toBeGreaterThan(0)
      return i
    }
    const gate = at("if got_name != NAME:")
    for (const later of ["with open(a.exe", "cred(", "git_nocred(", "uploads.github.com"]) expect(gate, "文件名断言要排在 " + later + " 之前").toBeLessThan(at(later))
    // v1.2.94:--update-zip 的纯本地前置闸(文件名/PK/BUILD_INFO 版本标签/不分卷/notes 十六进制)也都在碰 git 之前
    for (const g of ["if got_slim_name != SLIM_UPDATE_NAME:", "if len(slim_blob) < 2 or slim_blob[:2] != b\"PK\":",
                     "binfo = read_zip_build_info(a.update_zip)", "if volume_plan(len(slim_blob)):", "if HEX_ANY_RE.search(notes):"]) {
      expect(at(g), "程序更新包前置闸找不到:" + g).toBeGreaterThan(gate)
      expect(at(g), "前置闸要排在 git_nocred/凭据之前:" + g).toBeLessThan(at("git_nocred("))
      expect(at(g), "前置闸要排在凭据之前:" + g).toBeLessThan(at("cred("))
    }
    // tag 解析后、任何远端操作/签名之前要核程序更新包 BUILD_INFO.commit == 本地 tag 提交
    expect(at('if str(binfo.get("commit") or "") != local_sha:')).toBeGreaterThan(at('local_sha = git_nocred(["rev-parse", tag]'))
    expect(at('if str(binfo.get("commit") or "") != local_sha:')).toBeLessThan(at('for remote in ("gitee", "origin"):'))
    // 清单的核对(manifest_problems)必须排在清单上传之前
    expect(at("bad = manifest_problems(mpath, blob, tag, slim_blob=slim_blob, extras=extras)")).toBeLessThan(at("releases/{rid}/assets?name={MANIFEST_NAME}"))
    // 签清单时同时签 slim 项、提交钉在本地 tag 提交上、三项运行环境登记一并传入
    expect(src).toContain('"--update-zip", a.update_zip, "--version", tag, "--commit", local_sha,')
    expect(src).toContain('"--forge-tree", extras["forgeTree"], "--git-sha256", extras["gitSha256"],')
    expect(src).toContain('"--engine-sha256", extras["engineSha256"], "--out", mpath]')
    // 码云分卷(v1.2.90 起):装得下传整包,装不下按切法切成几卷传(先清掉同一个整包名下的旧卷);
    // 带分卷的发行版上,码云的清单换「分卷清单」的名字放(标准名的那份一并删掉:老客户端会因此整体拒装)
    expect(at("plan = volume_plan(len(blob))")).toBeLessThan(at('if any(x.get("name") == NAME for x in have):'))
    expect(src).toContain("if volume_no(x.get(\"name\"), NAME):")
    expect(src).toContain("vname = volume_name(NAME, no)")
    expect(src).toContain("gname = VOLUMES_MANIFEST_NAME if volume_plan(len(blob)) else MANIFEST_NAME")
    expect(src).toContain("if x.get(\"name\") in (MANIFEST_NAME, VOLUMES_MANIFEST_NAME):")
    // 传 GitHub 的那一次要给够时间(整次发送的总预算,不是「多久没动静」)
    expect(src).toContain("EXE_UPLOAD_TIMEOUT = 7200")
    expect(src).toMatch(/ctype="application\/octet-stream", headers=H, timeout=EXE_UPLOAD_TIMEOUT\)/)
    // v1.2.94:Program update package uploaded on both mirrors (GitHub asset + Gitee whole attachment in both layouts)
    expect(src).toContain("return gh_upload_asset(SLIM_UPDATE_NAME, slim_blob)")
    expect(src).toContain("if x.get(\"name\") == SLIM_UPDATE_NAME or volume_no(x.get(\"name\"), SLIM_UPDATE_NAME):")
    expect(src).toContain("multipart(tok, SLIM_UPDATE_NAME, slim_blob)")
    expect(src).toContain("VOLUMES_MANIFEST_NAME, SLIM_UPDATE_NAME)")
  })
  test("v1.2.94 程序更新包的名字只有一个口径:客户端、签名工具、发布/核对脚本、release_tls 说的是同一个", () => {
    expect(UPDATE_TRUST.slimAsset).toBe(SLIM_NAME)
    expect(read("workbench/release_tls.py")).toContain('SLIM_UPDATE_NAME = "' + SLIM_NAME + '"')
    expect(read("workbench/update_sign.cjs")).toContain('const SLIM_NAME = "' + SLIM_NAME + '"')
    for (const f of ["workbench/publish_release.py", "workbench/check_release_state.py"]) {
      expect(read(f), f + " 没引用 release_tls.SLIM_UPDATE_NAME").toContain("SLIM_UPDATE_NAME")
    }
    expect(read("workbench/check_release_state.py")).toContain("SLIM_NAME = SLIM_UPDATE_NAME")
    // notes-1.2.94.md 不许含 64 位十六进制串(老客户端会把它当 Setup.exe 的哈希)
    const notes94 = read("workbench/notes-1.2.94.md")
    expect(notes94).not.toMatch(/[0-9a-fA-F]{64}/)
    expect(read("package.json")).toContain('"version": "1.2.94"')
    // build_payload --update-out:在 verify 全绿后才原样复制,并先删旧产物
    const bp = read("workbench/build_payload.py")
    expect(bp).toContain('ap.add_argument("--update-out"')
    expect(bp).toContain("shutil.copyfile(a.out, upd)")
    expect(bp.indexOf("shutil.copyfile(a.out, upd)")).toBeGreaterThan(bp.indexOf("count, missing, small, leaked, clobber, outside = verify(a.out)"))
  })
  test("make-setup-iexpress.py 的 --out 帮助与出包提醒都点明精确名;verify-security.cjs 的演练走 drill-sign", () => {
    const mk = read("workbench/make-setup-iexpress.py")
    expect(mk).toMatch(/"--out", required=True,\s*help="输出 Setup\.exe 路径。文件名要用 N\.E\.K\.O\.PluginWorkshop-Setup\.exe/)
    expect(mk).toContain("if os.path.basename(out) != SETUP_NAME:")
    const drill = read("tools/verify-security.cjs")
    expect(drill).toContain('"drill-sign", "--asset", DRILL_ASSET')
    expect(drill, "演练拿假包走正式的 sign 会被文件名断言拒掉").not.toContain('[SIGNER, "sign"')
  })
})
