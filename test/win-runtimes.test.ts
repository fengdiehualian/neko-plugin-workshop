import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { isOtherPlatformAsset, pickReleaseAsset, SLIM_UPDATE_NAME } from "../wb-agent-lib.mjs"

// Windows 首装的运行时包 NEKO-runtimes-win-x64.zip(workbench/build_win_runtimes.py 组装)、把它钉进安装器的
// make-setup-iexpress.py,以及 start.cmd 的新守卫。
//
// 背景:v1.2.26 起安装包不带 _bin / _py / _site,而 start.cmd 离了 bun 起不来——全新机器用官方安装包装完启动不了。
// v1.2.87 / v1.2.88:运行时另出一个 zip(码云单个附件上限 100 MB,并进 Setup.exe 传不上去),安装器在新机器上缺运行时时
// 自己下载、核过钉在安装器里的 sha256 再解进安装目录;已有的安装不动它原有的运行时。
// v1.2.89 起(用户 2026-12-08 定「把所有要用到的全部放进 exe」「码云先不管」):运行时包、OpenCode 引擎、市场语料、便携版 git
// 都打进了 Setup.exe,首装不用联网;运行时包照旧单独发布。随包三件的组装与核对见 test/extras-bundle.test.ts。
//
// 这里钉三样:① 登记里的地址与哈希(钉死主会话查好的值,换版本必须连哈希一起改);② 出厂检查抓不抓得到问题
// (Python 纯函数,与 test/linux-package.test.ts 同一套做法:每条用例把一小段 Python 送给解释器,断言在 TS 这边做);
// ③ install.cmd / start.cmd 的口径(它们是批处理,CI 的 ubuntu 上跑不了:真跑的结果记在发版记录里,这里钉住的是
// 「哪一步都不许少」)。
//
// 解释器:环境变量 WB_TEST_PYTHON → PATH 上的 python3 / python,要 3.8 以上(与 build_linux.py 的下限一致)。
// 找不到时用例直接判失败;只有同时设了 WB_TEST_ALLOW_SKIP=1 才跳过(跳过不算通过)。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")

// ---------------------------------------------------------------- 解释器

function checkPython(py: string): { path: string; why: string } {
  const r = spawnSync(py, ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 3)"], { encoding: "utf8", windowsHide: true })
  if (r.status !== 0) return { path: "", why: `解释器 ${py} 跑不了,或者版本不到 3.8` }
  return { path: py, why: "" }
}

function resolvePython(): { path: string; why: string } {
  const envPy = String(process.env.WB_TEST_PYTHON || "").trim()
  if (envPy) {
    try {
      readFileSync(envPy)
    } catch {
      return { path: "", why: `WB_TEST_PYTHON 指的文件不在:${envPy}` }
    }
    return checkPython(envPy)
  }
  for (const name of ["python3", "python"]) {
    const probe = spawnSync(name, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8", windowsHide: true })
    const found = probe.status === 0 ? String(probe.stdout || "").trim() : ""
    if (!found) continue
    const r = checkPython(found)
    if (r.path) return r
  }
  return { path: "", why: "没找到 Python:环境变量 WB_TEST_PYTHON 没设,PATH 上也没有 python3 / python" }
}

const PY = resolvePython()
const pyTest = !PY.path && process.env.WB_TEST_ALLOW_SKIP === "1" ? test.skip : test
const PY_ARGS = ["-I", "-B"]              // -B 不写字节码:不在仓库的 workbench/__pycache__ 里留 .pyc
// 每段 Python 里的临时目录都建在这一个文件夹里,整个文件跑完一起删(写法与理由见 test/extras-bundle.test.ts)
const PY_TMP = PY.path ? mkdtempSync(join(tmpdir(), "neko_winrt_")) : ""
const PY_ENV = { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1",
  ...(PY_TMP ? { TMPDIR: PY_TMP, TEMP: PY_TMP, TMP: PY_TMP } : {}) }
afterAll(() => { if (PY_TMP) rmSync(PY_TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

// 前置:导入两个脚本、搭一棵最小的「合格」运行时包目录与配套的登记假件。文件都很小,
// 两条体积门槛在测试里调小(真实值见脚本)。
const PRELUDE = String.raw`
import sys, os, json, hashlib, tempfile, shutil, importlib.util
ROOT_DIR = sys.argv[1]
sys.path.insert(0, os.path.join(ROOT_DIR, "workbench"))
import build_linux as bl
import build_win_runtimes as wr
_spec = importlib.util.spec_from_file_location("mksi", os.path.join(ROOT_DIR, "workbench", "make-setup-iexpress.py"))
mk = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mk)
def emit(obj):
    print("##JSON##" + json.dumps(obj, ensure_ascii=True, default=str))
def boom(fn, *a, **k):
    """跑一个「应该拒绝」的调用,返回它的人话;没拒绝就返回空串。"""
    try:
        fn(*a, **k)
        return ""
    except (bl.BuildError, SystemExit) as e:
        return str(getattr(e, "code", None) or e)
wr.REQUIRED = tuple((p, 1) for p, _m in wr.REQUIRED)
wr.PYDANTIC_CORE_PYD_MIN = 10
NAME = "NEKO-runtimes-win-x64.zip"
PYD_META = ("Metadata-Version: 2.4\nName: pydantic\nVersion: 2.13.5\nLicense-Expression: MIT\nLicense-File: LICENSE\n\nlong description\n")
def put(top, rel, data):
    p = os.path.join(top, *rel.split("/"))
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode("utf-8"))
    return p
def fact(top, rel):
    with open(os.path.join(top, *rel.split("/")), "rb") as f:
        b = f.read()
    return {"size": len(b), "sha256": hashlib.sha256(b).hexdigest()}
def make_tree(root):
    top = os.path.join(root, "rt")
    put(top, "_bin/bun.exe", b"BUN!" * 50)
    put(top, "_bin/LICENSE.md", b"# Bun LICENSE (fake)\n" + b"L" * 40)
    put(top, "_py/python.exe", b"PY!")
    put(top, "_py/python311.dll", b"DLL!" * 100)
    put(top, "_py/LICENSE.txt", b"PSF LICENSE (fake)\n" + b"L" * 40)
    put(top, "_py/DLLs/libssl-3-x64.dll", b"fake ssl")
    put(top, "_py/DLLs/_socket.pyd", b"fake extension module")     # 扩展模块不算库文件
    put(top, "_py/vcruntime140_1.dll", b"fake crt")
    for pkg in ("pydantic", "pydantic_core", "fastapi", "httpx", "psutil"):
        put(top, "_site/" + pkg + "/__init__.py", b"# package\n")
    put(top, "_site/pydantic_core/_pydantic_core.cp311-win_amd64.pyd", b"\0" * 64)
    d = "_site/pydantic-2.13.5.dist-info/"
    put(top, d + "METADATA", PYD_META)
    put(top, d + "RECORD", "pydantic/__init__.py,sha256=AAAA,0\n")
    put(top, d + "licenses/LICENSE", "MIT License (fake)\n")
    return top
def registry(top, name=NAME, max_bytes=100000000):
    def entry(path, version, archive, digest, member, *extra):
        d = {"path": path, "role": "runtime", "version": version, "upstream": "https://example.invalid/up",
             "url": "https://example.invalid/" + archive, "hash_source": "unit test", "archive": archive,
             "archive_size": 10, "archive_sha256": digest, "member": member}
        for x in extra:
            d.update(x)
        return d
    bun = entry("_bin/bun.exe", "1.4.2", "bun.zip", "a" * 64, "pkg/bun.exe", fact(top, "_bin/bun.exe"),
                {"flavor": "baseline",
                 "license": dict({"path": "_bin/LICENSE.md", "file": "workbench/licenses/bun-LICENSE.md",
                                  "source": "https://example.invalid/bun/LICENSE.md"}, **fact(top, "_bin/LICENSE.md"))})
    py = entry("_py/", "3.11.18+20261201", "python.tar.gz", "c" * 64, "python/",
               {"probe": dict({"path": "_py/python311.dll"}, **fact(top, "_py/python311.dll")),
                "license": dict({"path": "_py/LICENSE.txt", "member": "python/LICENSE.txt", "source": "https://example.invalid/python.tar.gz"},
                                **fact(top, "_py/LICENSE.txt"))})
    return {"platform": "win-x64", "bundle": {"name": name, "maxBytes": max_bytes}, "files": [bun, py],
            "site": {"requirements": "workbench/requirements-linux.txt"}}
def write_info(top, bundle, site_override=None):
    rows, records = bl.site_license_rows(top)
    put(top, wr.NOTICES_NAME, wr.notices_markdown(bundle["bundle"]["name"], bundle["files"][0], bundle["files"][1], rows, wr.py_shared_libs(top)))
    def lic(rel, what):
        return dict({"path": rel, "what": what, "source": "unit test"}, **fact(top, rel))
    rt = {}
    for f in bundle["files"]:
        key = "python" if f["path"] == "_py/" else "bun"
        probe = wr.probe_of(key, f)
        ft = fact(top, probe["path"])
        rt[key] = wr.runtime_record(f, probe["path"], ft["size"], ft["sha256"], f["version"])
    site = dict(site_override) if site_override else bl.site_versions(os.path.join(top, "_site"))
    info = wr.runtime_info_doc(bundle["bundle"]["name"], "2024-01-01T00:00:00+0000", rt, site, records,
        [lic(wr.NOTICES_NAME, "index"), lic("_bin/LICENSE.md", "bun"), lic("_py/LICENSE.txt", "cpython")],
        wr.py_shared_libs(top), "workbench/requirements-linux.txt", {"dirs": 0, "pycs": 0, "bytes": 0})
    put(top, wr.INFO_NAME, json.dumps(info, ensure_ascii=False, indent=1) + "\n")
def case(edit=None, req=None, site_override=None, max_bytes=100000000, after=None):
    """一棵合格包 + 逐项改动 → 出厂检查的问题列表。edit 在写 zip 之前改目录,after 在之后改登记。"""
    work = tempfile.mkdtemp(prefix="neko_winrt_t_")
    try:
        top = make_tree(work)
        bundle = registry(top, NAME, max_bytes)
        write_info(top, bundle, site_override)
        if edit:
            edit(top)
        if after:
            after(bundle)
        zp = os.path.join(work, NAME)
        wr.write_zip(wr.plan_files(top), zp)
        return wr.verify_bundle(zp, bundle, req)
    finally:
        shutil.rmtree(work, ignore_errors=True)
`

/** 跑一段 Python,取回它 emit() 的那个对象。Python 那边炸了,stderr(traceback)直接进报错信息。 */
function py(code: string): any {
  if (!PY.path) throw new Error("要跑这段 Python,先给它一个解释器:" + PY.why + "(设 WB_TEST_PYTHON,或把 python3 / python 加进 PATH)")
  const r = spawnSync(PY.path, [...PY_ARGS, "-", ROOT], {
    input: PRELUDE + "\n" + code, encoding: "utf8", env: PY_ENV, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  })
  const line = (r.stdout || "").split(/\r?\n/).filter((l) => l.startsWith("##JSON##")).pop()
  if (r.status !== 0 || !line) {
    throw new Error(`Python 片段没跑成(退出码 ${r.status}):\n${(r.stderr || "").slice(-2500)}\n${(r.stdout || "").slice(-800)}`)
  }
  return JSON.parse(line.slice("##JSON##".length))
}

const NAME = "NEKO-runtimes-win-x64.zip"
const joined = (v: unknown) => (v as string[]).join("\n")
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// ---------------------------------------------------------------- 不需要 Python 的:登记文件与源码口径

describe("来源登记 workbench/win_bundle.json(钉死主会话查好的地址与哈希)", () => {
  const bundle = JSON.parse(read("workbench/win_bundle.json"))
  const byPath = Object.fromEntries((bundle.files as any[]).map((f) => [f.path, f])) as Record<string, any>
  test("bun 1.4.2 的 Windows x64 baseline 版:地址、体积、压缩包哈希、包内文件哈希", () => {
    const bun = byPath["_bin/bun.exe"]
    expect(bun.version).toBe("1.4.2")
    expect(bun.flavor, "必须是 baseline 版(兼容没有 AVX2 的老 CPU),不是普通版").toBe("baseline")
    expect(bun.url).toBe("https://github.com/oven-sh/bun/releases/download/bun-v1.4.2/bun-windows-x64-baseline.zip")
    expect(bun.archive_size).toBe(39807490)
    expect(bun.archive_sha256).toBe("78c221c2376f79731ccf4e4af0b3bb46d81fefa3296c5abee09ad8a1b21e68c6")
    expect(bun.member, "压缩包内部路径(本机只读列出过条目)").toBe("bun-windows-x64-baseline/bun.exe")
    // 与 v1.2.3 便携包带出来的 bun.exe 逐字节相同:老安装与新装的是同一个 bun
    expect(bun.size).toBe(86096984)
    expect(bun.sha256).toBe("15277c59ccd6c6c20f8dc9716c2b59c1776320d606b6a8658f70be8799519ca4")
  })
  test("Python:python-build-standalone 20261201 版的 install_only_stripped 包(与 Linux 首装包同一个 CPython 3.11.18)", () => {
    const p = byPath["_py/"]
    expect(p.version).toBe("3.11.18+20261201")
    expect(p.url).toBe("https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.11.18%2B20261201-x86_64-pc-windows-msvc-install_only_stripped.tar.gz")
    expect(p.archive_size).toBe(25494767)
    expect(p.archive_sha256).toBe("2d16757ea05436136798e235dd87ba3f92fc8691d77c9898e6746f26379430c3")
    expect(p.member).toBe("python/")
    expect(p.probe.path, "整个 python/ 目录没有单个文件可核,用解释器本体当指纹").toBe("_py/python311.dll")
    expect(p.probe.size).toBe(5844480)
    expect(p.probe.sha256).toBe("4e4b954839b7f284d408dcbf449e966f9152add6af9292d0e704a786d6fb9a9f")
    const linux = JSON.parse(read("workbench/linux_bundle.json"))
    expect((linux.files as any[]).find((f) => f.path === "_py/").version, "两端同一个 CPython 版本").toBe(p.version)
  })
  test("两件都有来源出处、https 地址、没有浮动地址;许可全文的位置与哈希都登记了", () => {
    for (const f of bundle.files as any[]) {
      for (const field of ["version", "upstream", "url", "hash_source", "archive", "member", "archive_sha256", "archive_size"]) {
        expect(f[field], `${f.path} 缺 ${field}(只记哈希等于没记)`).toBeTruthy()
      }
      expect(f.url).toMatch(/^https:\/\//)
      expect(f.url, "浮动地址过几天就不再是同一个文件").not.toMatch(/\/latest(?:\/|$)/)
      expect(f.archive_sha256).toMatch(/^[0-9a-f]{64}$/)
      const probe = f.probe || f
      expect(probe.sha256, `${f.path} 的文件级哈希`).toMatch(/^[0-9a-f]{64}$/)
      expect(probe.sha256, "压缩包的哈希与包内文件的哈希是两个对象,不该相等").not.toBe(f.archive_sha256)
      expect(probe.size).toBeGreaterThan(1_000_000)
      expect(f.license.path).toMatch(/^_(bin|py)\//)
      expect(f.license.source).toMatch(/^https:\/\//)
      expect(f.license.size).toBeGreaterThan(10_000)
      expect(f.license.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(bundle.platform).toBe("win-x64")
    const bun = byPath["_bin/bun.exe"].license
    expect([bun.path, bun.file]).toEqual(["_bin/LICENSE.md", "workbench/licenses/bun-LICENSE.md"])
    expect(bun.source).toBe("https://raw.githubusercontent.com/oven-sh/bun/main/LICENSE.md")
    // 仓库里那一份要真的在、真的对得上登记(登记的是 LF 字节;检出若被换成 CRLF,先归一再比)
    const file = readFileSync(join(ROOT, bun.file))
    const lf = Buffer.from(file.toString("latin1").replace(/\r\n/g, "\n"), "latin1")
    expect(createHash("sha256").update(lf).digest("hex"), "与登记的 sha256 不一致").toBe(bun.sha256)
    expect(bun.sha256).toBe("6754170e072ba56411f9e1dbad7d2ab803326a5e9a9b92e625bda1fa311a7f7e")
    const p = byPath["_py/"].license
    expect([p.path, p.member, p.size, p.sha256]).toEqual(["_py/LICENSE.txt", "python/LICENSE.txt", 25066, "886a0ead2d89030ee62dbff52b04e47ab91998341295bb9c56fb952b4e081c7a"])
    expect(bundle.site.requirements, "_site 的清单两端共用一份").toBe("workbench/requirements-linux.txt")
    expect(bundle.notices.path).toBe("WINDOWS-RUNTIMES-NOTICES.md")
  })
  test("运行时包的名字不许撞上任何已发布客户端挑资产的正则;体积上限在码云的 100 MB 之内", () => {
    expect(bundle.bundle.name).toBe(NAME)
    expect(NAME).not.toMatch(/payload|setup|workshop/i)
    expect(isOtherPlatformAsset(NAME)).toBe(false)
    expect(bundle.bundle.maxBytes).toBe(100_000_000)
  })
  test("用更新客户端真正的挑法验一遍:发布页上多了运行时包,挑中的仍是 Setup.exe", () => {
    const setup = { name: "N.E.K.O.PluginWorkshop-Setup.exe", browser_download_url: "https://example.invalid/setup.exe", size: 40_000_000 }
    const rt = { name: NAME, browser_download_url: "https://example.invalid/" + NAME, size: 64_702_501 }
    const manifest = { name: "N.E.K.O.PluginWorkshop-Manifest.json" }
    expect(pickReleaseAsset([setup, rt, manifest])?.name, "exe 在前").toBe(setup.name)
    expect(pickReleaseAsset([rt, manifest, setup])?.name, "运行时包排在最前也不许被选中(zip 优先只认 payload|setup|workshop)").toBe(setup.name)
    // ≤v1.2.84 的老客户端(v1.2.60 / v1.2.84 的 wb-studio.mjs 原样)
    const oldPick = (assets: { name: string }[]) =>
      assets.find((a) => /\.zip$/i.test(a.name) && /payload|setup|workshop/i.test(a.name)) || assets.find((a) => /\.exe$/i.test(a.name))
    expect(oldPick([rt, manifest, setup])?.name).toBe(setup.name)
    // 有绿色包 zip 的老发布页:老规矩不变
    expect(oldPick([{ name: "payload.zip" }, setup])?.name).toBe("payload.zip")
    expect(pickReleaseAsset([{ name: "payload.zip" }, rt, setup])?.name).toBe("payload.zip")
  })
  test("v1.2.94 程序更新包的名字也不许撞上老客户端挑资产的正则:老客户端仍选 Setup.exe/分卷,新客户端按精确名才认它", () => {
    expect(SLIM_UPDATE_NAME).toBe("N.E.K.O.Workbench-Update.zip")
    expect(SLIM_UPDATE_NAME).not.toMatch(/payload|setup|workshop/i)
    expect(isOtherPlatformAsset(SLIM_UPDATE_NAME)).toBe(false)
    const setup = { name: "N.E.K.O.PluginWorkshop-Setup.exe", browser_download_url: "https://example.invalid/setup.exe", size: 40_000_000 }
    const slim = { name: SLIM_UPDATE_NAME, browser_download_url: "https://example.invalid/" + SLIM_UPDATE_NAME, size: 41_000_000 }
    const manifest = { name: "N.E.K.O.PluginWorkshop-Manifest.json" }
    // ≤v1.2.84 的老客户端(v1.2.84 的 wb-studio.mjs 原样)与 v1.2.87–v1.2.93 的 pickReleaseAsset
    const oldPick = (assets: { name: string }[]) =>
      assets.find((a) => /\.zip$/i.test(a.name) && /payload|setup|workshop/i.test(a.name)) || assets.find((a) => /\.exe$/i.test(a.name))
    for (const order of [[slim, manifest, setup], [setup, manifest, slim], [slim, setup]]) {
      expect(oldPick(order)?.name, "老客户端必须仍选 Setup.exe").toBe(setup.name)
      expect(pickReleaseAsset(order)?.name, "pickReleaseAsset 保持旧口径").toBe(setup.name)
    }
    expect(oldPick([slim, manifest])).toBeUndefined()
    expect(pickReleaseAsset([slim, manifest])).toBeUndefined()
  })
})

describe("打包口径:新文件该不该进包", () => {
  const attrs = read(".gitattributes")
  test("组装脚本与来源登记只在发版机上用,各有一行 export-ignore", () => {
    for (const f of ["workbench/build_win_runtimes.py", "workbench/win_bundle.json",
                     // v1.2.89 起随包三件(引擎、语料、便携版 git)的组装脚本与登记
                     "workbench/build_extras.py", "workbench/extras_bundle.json"]) {
      expect(new RegExp("^" + escapeRe(f) + "\\s+export-ignore\\s*$", "m").test(attrs), ".gitattributes 缺:" + f).toBe(true)
    }
  })
  test("运行时三件仍然不进更新载荷 payload.zip(它们走运行时包 / 安装包,老用户更新时不必重下)", () => {
    const bp = read("workbench/build_payload.py")
    const allow = bp.slice(bp.indexOf("allow_prefix = ("), bp.indexOf("# 目录条目"))
    expect(allow).not.toMatch(/"_bin\/"/)
    expect(allow).not.toMatch(/"_py\/"/)
    expect(allow).not.toMatch(/"_site\/"/)
    expect(bp, "必查表里不该出现 _bin/bun.exe(载荷里没有它,写了就永远出不了包)").not.toContain('("_bin/bun.exe"')
  })
  test("v1.2.89 起随安装包走的引擎、语料、便携版 git 不进程序更新包(自更新只覆盖程序本体,不改写用户机器上的这三样);解包助手随载荷进包", () => {
    const bp = read("workbench/build_payload.py")
    const allow = bp.slice(bp.indexOf("allow_prefix = ("), bp.indexOf("# 目录条目"))
    for (const p of ['"_engine/', '"market-corpus/', '"_tools/', '"_tools/git/']) {
      expect(allow, "载荷白名单里不该出现 " + p).not.toContain(p)
    }
    expect(bp, "语料照旧在禁含清单里(它另成 corpus.tar.xz 走安装包)").toContain('"market-corpus/", "tools/probes/",')
    // 语料仍然 export-ignore:payload.zip 与 corpus.tar.xz 两条路分开,前者永远是「只有程序」
    expect(attrs).toMatch(/^market-corpus\/\*\* export-ignore\s*$/m)
    // 解包助手:白名单里有它、必查表里有它(缺了首装就没有引擎和语料)
    expect(allow).toContain('"workbench/unpack_xz.py",')
    expect(bp).toContain('("workbench/unpack_xz.py", 4_000),')
  })
})

describe("安装器 make-setup-iexpress.py:运行时包与随包三件是必填、先复核,再把文件名和哈希填进 install.cmd", () => {
  const src = read("workbench/make-setup-iexpress.py")
  const tpl = src.slice(src.indexOf('INSTALL_TEMPLATE = r"""'), src.indexOf("\nSED = "))
  const at = (s: string) => {
    const i = tpl.indexOf(s)
    expect(i, "install.cmd 的模板里找不到:" + s).toBeGreaterThanOrEqual(0)
    return i
  }
  test("模板取得出来(取法变了下面的断言就是空转)", () => {
    expect(tpl.length).toBeGreaterThan(2000)
    expect(tpl).toContain("@echo off")
  })
  test("--runtimes 与 --extras 必填:运行时包和随包三件没经复核的安装器,不许出厂", () => {
    expect(src).toMatch(/add_argument\("--runtimes", required=True/)
    expect(src).toMatch(/add_argument\("--extras", required=True/)
    expect(src).toMatch(/info = assert_fresh\(a\.zip\)/)
    expect(src).toMatch(/source = runtime_source\(a\.runtimes, info\)/)
    expect(src).toMatch(/extras = extras_names\(a\.extras, info\)/)
    expect(src).toMatch(/cmd_text = install_cmd\(source, extras\)/)
    expect(src).toContain('f.write(cmd_text)')
    // 五个文件都进 IExpress 的工作目录:install.cmd、载荷、运行时包、引擎、语料、git
    for (const key of ['extras["rt"]', 'extras[key]']) expect(src).toContain(key)
  })
  test("install.cmd 的步骤顺序:更新时先停本文件夹里的工坊 → 解载荷 → 缺运行时才从包里解 → 齐了才解引擎、语料、git → 启动;运行时没装上就退出码 3、不启动", () => {
    expect(at('if "%MODE%"=="update" call :stop_workshop')).toBeLessThan(at('tar.exe" -xf "%~dp0payload.zip" -C "%DST%"'))
    expect(at('tar.exe" -xf "%~dp0payload.zip"')).toBeLessThan(at("call :runtimes"))
    expect(at("call :runtimes")).toBeLessThan(at("if not defined RT_OK exit /b 3"))
    expect(at("if not defined RT_OK exit /b 3")).toBeLessThan(at("call :engine"))
    expect(at("call :engine")).toBeLessThan(at("call :corpus"))
    expect(at("call :corpus")).toBeLessThan(at("call :git"))
    expect(at("call :git")).toBeLessThan(at('start "" "%DST%\\start.cmd"'))
    // 已有的安装不重放运行时
    expect(tpl).toContain('if exist "%DST%\\_bin\\bun.exe" if exist "%DST%\\_py\\python.exe" goto runtimes_done')
    // v1.2.89 起运行时包就在安装包里:不再联网下载,不再有 certutil 核哈希与下载用的临时名
    expect(tpl).not.toContain("certutil")
    expect(tpl).not.toContain("neko-runtime-")
    expect(tpl).not.toMatch(/bitsadmin|curl|powershell.*(Download|Invoke-WebRequest)/)
    // 永不删目录、永不碰用户的 runtime\ 与 workspace\(注释里提到它不算,看的是路径用法)
    expect(tpl).not.toMatch(/rmdir|rd \/s/)
    expect(tpl).not.toMatch(new RegExp("%DST%\\\\(runtime|workspace)(\\\\|\")"))
    // 运行时没装上时的提示:先叫人重跑安装器,再给运行时包的两个地址(老版本的安装器与手工修复还用得上它)
    // (按「单独一行的标签」找子程序,不按子串找:正文里还有 call :engine 这样的调用)
    const tplLines = tpl.split(/\r?\n/)
    const miss = tplLines.slice(tplLines.indexOf(":runtimes_missing"), tplLines.indexOf(":engine")).join("\n")
    expect(miss).toContain("Run N.E.K.O.PluginWorkshop-Setup.exe again - it unpacks the runtime by itself.")
    expect(miss).toContain("@@RT_NAME@@")
    expect(miss).toContain("gitee:  @@RT_GITEE@@")
    expect(miss).toContain("github: @@RT_GITHUB@@")
    // 目标目录带结尾反斜杠时 tar -C 会把 \\" 当转义引号:先去掉
    expect(tpl).toContain('if "%DST:~-1%"=="\\" set "DST=%DST:~0,-1%"')
  })
  test("随包三件的规矩:已有的不覆盖、缺的才补;xz 包交给解包助手(系统自带的 tar 解不了 xz);任何一件失败都只报告、不停安装", () => {
    const lines = tpl.split(/\r?\n/)
    /** 子程序正文:从标签行到下一个标签行(end 传 null 表示到模板末尾——:git 里面还有一个 :git_lay) */
    const sub = (label: string, end: string | null = "") => {
      const i = lines.findIndex((l) => l === ":" + label)
      expect(i, "install.cmd 的模板里找不到子程序 " + label).toBeGreaterThanOrEqual(0)
      const j = end === null ? -1 : lines.findIndex((l, k) => k > i && /^:[A-Za-z_]+$/.test(l))
      return lines.slice(i, j < 0 ? undefined : j).join("\n")
    }
    // ---- 引擎:在且够大(≥ 100 MB,工坊自己启动时的那道线)就不动;缺失或不完整才解,解之前核 sha256(由解包助手做)
    const engine = sub("engine").split("\n").filter((l) => !/^rem\b/.test(l)).join("\n")
    expect(engine).toContain('if exist "%DST%\\_engine\\opencode-cli.exe" for %%A in ("%DST%\\_engine\\opencode-cli.exe") do if not "%%~zA"=="" if %%~zA GEQ 104857600 exit /b 0')
    expect(engine.indexOf("GEQ 104857600 exit /b 0"), "先看在不在、够不够大,才轮到解包").toBeLessThan(engine.indexOf("unpack_xz.py"))
    expect(engine).toContain('"%DST%\\_py\\python.exe" -I -B "%DST%\\workbench\\unpack_xz.py" engine "%~dp0@@ENGINE_NAME@@" "%DST%" "@@ENGINE_SHA256@@"')
    expect(engine).toContain("if errorlevel 1 echo   [!] The OpenCode engine could not be installed. The bundled ZCode base works without it. To retry, run this installer again.")
    expect(engine.trimEnd().endsWith("exit /b 0")).toBe(true)
    // ---- 语料:整份语料只在 market-corpus 不存在时解(老安装可能已有更新的一份);但 plugin-forge 跟钉版走:
    //      标记文件里的树哈希与随包钉版不同(老安装没有标记)就只重放这一个目录,锁里只换 forge 条目
    const corpus = sub("corpus").split("\n").filter((l) => !/^rem\b/.test(l)).join("\n")
    expect(corpus.indexOf('if exist "%DST%\\market-corpus" goto corpus_refresh')).toBeLessThan(corpus.indexOf("unpack_xz.py"))
    expect(corpus).toContain('"%DST%\\_py\\python.exe" -I -B "%DST%\\workbench\\unpack_xz.py" corpus "%~dp0@@CORPUS_NAME@@" "%DST%"')
    expect(corpus).toContain("if errorlevel 1 goto corpus_failed")
    expect(corpus).toContain('> "%DST%\\market-corpus\\plugin-forge\\.neko-bundled" echo @@FORGE_TREE@@')
    expect(corpus.indexOf("if errorlevel 1 goto corpus_failed")).toBeLessThan(corpus.indexOf('> "%DST%\\market-corpus\\plugin-forge\\.neko-bundled"'))
    const corpusFailed = lines.slice(lines.indexOf(":corpus_failed"), lines.indexOf(":corpus_refresh")).join("\n")
    expect(corpusFailed).toContain("echo   [!] The market corpus could not be installed. The workshop works without it. To retry, run this installer again.")
    const refresh = lines.slice(lines.indexOf(":corpus_refresh"), lines.indexOf(":git")).filter((l) => !/^rem\b/.test(l)).join("\n")
    expect(refresh.indexOf('if not exist "%DST%\\market-corpus\\plugin-forge\\.neko-bundled" goto forge_lay')).toBeLessThan(refresh.indexOf('findstr /X /C:"@@FORGE_TREE@@"'))
    expect(refresh).toContain('findstr /X /C:"@@FORGE_TREE@@" "%DST%\\market-corpus\\plugin-forge\\.neko-bundled" >nul 2>&1')
    expect(refresh.indexOf('findstr /X /C:"@@FORGE_TREE@@"')).toBeLessThan(refresh.indexOf("if not errorlevel 1 exit /b 0"))
    expect(refresh.indexOf("if not errorlevel 1 exit /b 0")).toBeLessThan(refresh.indexOf(":forge_lay"))
    expect(refresh).toContain('"%DST%\\_py\\python.exe" -I -B "%DST%\\workbench\\unpack_xz.py" forge "%~dp0@@CORPUS_NAME@@" "%DST%" "@@FORGE_TREE@@"')
    expect(refresh).toContain("if errorlevel 1 echo   [!] The plugin-forge corpus could not be refreshed. The workshop works without it; run this installer again to retry.")
    expect(refresh.trimEnd().endsWith("exit /b 0")).toBe(true)
    // ---- 便携 git:按 sha256 记在标记文件里,包里的 git 换了才重放;标记只在解包成功之后写
    const git = sub("git", null)
    expect(git.indexOf('if not exist "%DST%\\_tools\\git\\.neko-bundled" goto git_lay')).toBeLessThan(git.indexOf("findstr /X /C:\"@@GIT_SHA256@@\""))
    expect(git).toContain('if not errorlevel 1 exit /b 0')
    expect(git).toContain('"%SystemRoot%\\System32\\tar.exe" -xf "%~dp0@@GIT_NAME@@" -C "%DST%\\_tools\\git"')
    expect(git.indexOf('set "GIT_RC=%errorlevel%"')).toBeLessThan(git.indexOf('echo @@GIT_SHA256@@'))
    expect(git).toContain('if not "%GIT_RC%"=="0" exit /b 0')
    expect(git).toContain('> "%DST%\\_tools\\git\\.neko-bundled" echo @@GIT_SHA256@@')
    // ---- 两个 .tar.xz 不交给 tar.exe(Windows 自带的 tar 没有编 xz 支持,2026-12-08 实测);
    //      交给 tar.exe 的只有载荷、运行时包和官方 zip 原样的 git
    const tarLines = lines.filter((l) => l.includes("tar.exe"))
    expect(tarLines.length).toBe(3)
    expect(tarLines.filter((l) => l.includes(".tar.xz")).length).toBe(0)
    // 顺序:引擎与语料在运行时之后(解包助手用的是运行时里的 Python);:git_lay 是 :git 里面的一个标签
    expect(lines.indexOf(":runtimes")).toBeLessThan(lines.indexOf(":engine"))
    expect(lines.indexOf(":engine")).toBeLessThan(lines.indexOf(":corpus"))
    expect(lines.indexOf(":corpus")).toBeLessThan(lines.indexOf(":git"))
    // 解包助手随载荷进包:build_payload.py 的白名单与必查表里都有它
    const bp = read("workbench/build_payload.py")
    expect(bp).toContain('"workbench/unpack_xz.py",')
    expect(bp).toContain('("workbench/unpack_xz.py", 4_000),')
  })
  test("两个发布页的仓库与工坊自己更新用的那两个一致;下载顺序是码云在前、GitHub 在后", () => {
    // 拆分 #23:GH_REPO/GITEE_REPO 搬到了 src/studio/update.mjs
    const studio = read("src/studio/update.mjs")
    expect(studio).toContain('const GH_REPO = "fengdiehualian/neko-plugin-workshop"')
    expect(studio).toContain('const GITEE_REPO = "maple-butterfly-flower-love/neko-plugin-workshop"')
    expect(src).toContain('GH_REPO = "fengdiehualian/neko-plugin-workshop"')
    expect(src).toContain('GITEE_REPO = "maple-butterfly-flower-love/neko-plugin-workshop"')
    expect(read("workbench/build_win_runtimes.py")).toMatch(/for host in \("gitee\.com\/" \+ gitee_repo, "github\.com\/" \+ gh_repo\)/)
  })
  test("安装包不接受普通参数:说明里不许再写「把文件夹拖到安装包上」,装到别处走外壳的 /C:", () => {
    // 2026-12-06 用同配置的 IExpress 测试包实测:拖文件夹上去只会弹「命令行选项语法错误」,install.cmd 根本不运行;
    // Setup.exe /C:"install.cmd D:某个文件夹" 才能把安装位置传进去(末尾的反斜杠原样传进来,所以模板开头去掉了它)
    for (const rel of ["使用说明.txt", "README.md"]) {
      const doc = read(rel)
      expect(doc, rel + " 里又出现了把文件夹拖到安装包上的说法").not.toContain("把目标文件夹拖到安装包上")
      expect(doc, rel + " 要写明装到别处的办法").toContain('/C:"install.cmd D:')
    }
    expect(read("使用说明.txt")).toContain("不接受普通参数")
    expect(src).toContain("IExpress 外壳不接受普通参数")
    // 工坊自己的内置更新也是不带参数启动安装器的(scheduleApply 拆分 #23 起在 src/studio/update.mjs);
    // K04:直接调用安装器拿退出码(不再用拿不到退出码的 `cmd /c start "" /wait`),失败写日志、保住 pending.json
    const studioUpdate = read("src/studio/update.mjs")
    expect(studioUpdate).not.toContain('cmd.exe" /c start "" /wait "${filePath}"')
    expect(studioUpdate).toContain('`"${filePath}"`')
    expect(studioUpdate).toContain('if not "%APPLY_RC%"=="0" goto apply_failed')
  })
})

describe("start.cmd:不再强制 OpenCode 引擎,改查真正起不来就缺的那些", () => {
  const buf = readFileSync(join(ROOT, "start.cmd"))
  const src = buf.toString("latin1")
  test("纯 ASCII、不带 BOM", () => {
    expect(buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false)
    expect(buf.every((b) => b < 128), "中文 Windows 会把无 BOM 的 UTF-8 批处理当 GBK 解析").toBe(true)
  })
  test("引擎不再是启动条件(v1.2.89 起安装器会在缺失时放进去,但它不是启动条件;底座默认是随包 ZCode)", () => {
    expect(src).not.toMatch(/if not exist "%~dp0_engine/)
    expect(src).not.toContain("goto :noengine")
    expect(src).not.toContain("Engine file missing")
    // 运行时 v1.2.89 起就在安装包里:缺了的提示不再叫人「联网后」重跑
    expect(src).toContain("by itself (no network needed since v1.2.89).")
    expect(src).not.toContain("while online")
  })
  test("改查 bun / node / 主程序,缺了说清是哪一个;bun 在却跑不起来也拦", () => {
    expect(src).toContain('if not exist "%~dp0_bin\\bun.exe" set "MISSING=_bin\\bun.exe"')
    expect(src).toContain('if not exist "%~dp0_zcode\\node.exe" set "MISSING=_zcode\\node.exe"')
    expect(src).toContain('if not exist "%~dp0wb-studio.mjs" set "MISSING=wb-studio.mjs"')
    expect(src).toContain("if defined MISSING goto :noruntime")
    expect(src).toContain('"%~dp0_bin\\bun.exe" --version >nul 2>&1')
    expect(src).toContain("if errorlevel 1 goto :bunbroken")
    expect(src.indexOf('"%~dp0_bin\\bun.exe" --version')).toBeLessThan(src.indexOf(":main"))
    expect(src).toContain("Workshop file missing: %MISSING%")
  })
  test("临时目录守卫换了写法:旧的那一行永远匹配不上(findstr 把结尾的反斜杠加引号当转义引号)", () => {
    // 只看代码:守卫的注释里引用了旧的那一行,拿它当反例
    const code = src.split("\n").filter((l) => !/^\s*rem\b/i.test(l)).join("\n")
    expect(code).not.toContain("findstr /I /C:")
    expect(code).toContain('set "HERE_NOTEMP=%HERE:\\Temp\\=%"')
    expect(code).toContain('if /I not "%HERE%"=="%HERE_NOTEMP%" goto :badlocation')
    expect(code.indexOf("HERE_NOTEMP")).toBeLessThan(code.indexOf("goto :main"))
  })
  test("拉起方式、PATH 与 PYTHONPATH 照旧", () => {
    expect(src).toContain('set "PATH=%~dp0_py;%PATH%"')
    expect(src).toContain('set "PYTHONPATH=%~dp0_site"')
    expect(src).toContain('start /min "" "%~dp0_bin\\bun.exe" "%~dp0wb-studio.mjs"')
  })
  test("行尾全文件一致、不混用(开发机检出是 CRLF,CI 的 ubuntu 是 LF;批处理里混用会出怪错)", () => {
    const crlf = (src.match(/\r\n/g) || []).length
    const bareLf = (src.match(/(?<!\r)\n/g) || []).length
    expect(crlf === 0 || bareLf === 0, `CRLF=${crlf} 个,裸 LF=${bareLf} 个,只能有其中一种`).toBe(true)
  })
  test("锁分支:工坊活着就只开东西并退出 0——锁里的浏览器可用就开应用窗口,空锁或浏览器不在了就改用系统默认浏览器;都不删锁、不再起一个", () => {
    // 这一行是批处理里嵌的一行式 PowerShell。以前锁是空的(工坊退回了系统浏览器)时它什么都不开、悄悄退出:
    // 用户第二次双击 start.cmd 就「没反应」。实测记在发版记录里,这里钉住写法
    const line = src.split(/\r?\n/).find((l) => l.includes("powershell -NoProfile -Command"))
    expect(line, "找不到那一行 PowerShell").toBeTruthy()
    // 活着的分支一律 exit 0:删锁、再起一个(errorlevel 1 那一支)只在探不到服务时才走。
    // 开系统浏览器包在 try 里:就算这台机器调不起默认浏览器,也不许被当成「过期锁」
    expect(line).toContain("}else{try{Start-Process $base}catch{}};exit 0};exit 1")
    // 端口和浏览器资料目录都从实际安装目录(%~dp0)与工坊读的同一份配置来:不再写死 5099 或默认安装路径
    expect(line).toContain("$root='%~dp0'")
    expect(line).not.toContain("LOCALAPPDATA")
    expect(line).not.toContain("Programs\\\\NEKOWorkshop")
    expect(line).toContain("$port=5099")
    expect(line).toContain("Join-Path $root 'wb-studio.config.json'")
    // 端口校验只看类型与纯数字串:PowerShell 的 -ge/-le 是松散比较,JSON 布尔 true 会被当成端口 1,
    // 字符串 '8000' 会被判非法回退 5099(而 Bun 的 http server 能监听字符串端口)
    expect(line).toContain("$p=$j.port")
    expect(line).toContain("$p -is [bool]")
    expect(line).toContain("$p -is [string]")
    expect(line).toContain("$p -is [int]")
    expect(line).toContain("$s -match '^[0-9]{1,5}$'")
    expect(line).toContain("$n -ge 1 -and $n -le 65535")
    expect(line).not.toContain("$j.port -ge 1")
    expect(line).toContain("$base='http://127.0.0.1:'+$port")
    expect(line).toContain("Invoke-WebRequest -Uri ($base+'/api/health')")
    // 探活超时 5 秒,与 start.sh 对齐:/api/health 自己要先探引擎(最多 3 秒),实测活着也要 3.4 秒才回,2 秒会误判成死锁
    expect(line).toContain("-UseBasicParsing -TimeoutSec 5")
    expect(line).not.toContain("-TimeoutSec 2")
    expect(src).toContain("rem The probe timeout is 5s, same as start.sh, not 2s")
    expect(line).not.toContain("'http://127.0.0.1:5099")
    expect(line).toContain("Join-Path $root 'runtime\\studio.lock'")
    // 这一行嵌在批处理的括号块里:里面不许再有字面双引号 —— cmd 不认 \" 当转义,成对的 \" 会把 cmd 的引号
    // 状态翻掉,括号块里的括号就提前闭合(2026-12-19 实测 start.cmd 报 "was unexpected at this time")。
    // 路径两边要的双引号改用 PowerShell 的 [char]34。
    expect(line).not.toContain('\\"')
    // 整行只有外层 -Command "..." 的一对双引号,内部一律用单引号(否则 cmd 的引号状态会被翻掉)
    expect((line.match(/"/g) || []).length, "这一行只能有外层那一对双引号").toBe(2)
    expect(line).toContain("$q=[char]34")
    expect(line).toContain("$prof='--user-data-dir='+$q+$root+'\\runtime\\edge-profile'+$q")
    expect(line).toContain("$app='--app='+$base")
    // 浏览器路径:有内容、去掉首尾空白后文件还在,才算可用;否则按空串处理(与 start.sh 对空串、失效路径的做法一致)
    expect(line).toContain("$exe='';if($c){$c=$c.Trim();if($c -and (Test-Path $c)){$exe=$c}};if($exe){")
    // 可用:照旧带 --app 参数开窗口;资料目录用按实际安装目录算出来的 $prof,地址用 $base
    expect(line).toContain("Start-Process $exe -ArgumentList $prof,$app,'--window-size=1200,860','--no-first-run'")
    // 过期锁的处理原样:只有 errorlevel 1 才删锁、往下拉起
    expect(src).toContain("if errorlevel 1 (")
    expect(src).toContain("rem stale lock: studio dead, clear and start a fresh one")
    expect(src.indexOf("catch{}};exit 0};exit 1")).toBeLessThan(src.indexOf('del /q "%~dp0runtime\\studio.lock"'))
  })
})

describe("工坊自己:Windows 上引擎不在时的引导要说「重新运行安装器即可补上」(v1.2.89 起安装包自带引擎)", () => {
  const src = read("wb-studio.mjs")
  const ensure = src.slice(src.indexOf("async function ensureEngine()"), src.indexOf("/** 停掉自己拉起的引擎"))
  test("找不到引擎:先说明 v1.2.89 起安装包自带、重新运行安装器即可补上、默认底座不靠它;自备的那一份照样可以放进 _engine 或填 engineExe", () => {
    expect(ensure).toContain("找不到引擎程序 _engine\\\\opencode-cli.exe。常见原因:")
    expect(ensure).toContain("①安装时没装上——v1.2.89 起安装包自带 OpenCode 引擎,重新运行一次 N.E.K.O.PluginWorkshop-Setup.exe 即可补上")
    expect(ensure).toContain("(默认用随包的 ZCode 底座,没有它也能用)")
    expect(ensure).toContain("wb-studio.config.json 的 engineExe 里填它的路径")
    expect(ensure, "Windows 分支不许再说「安装包不带引擎」").not.toContain("①安装包不带")
    expect(ensure).not.toContain("Windows:引擎随包")
    // 起进程时文件不在的那一句(ENOENT)也是同一个口径
    expect(ensure).toContain("引擎程序不存在 _engine\\\\opencode-cli.exe:v1.2.89 起安装包自带它,重新运行一次 N.E.K.O.PluginWorkshop-Setup.exe 即可补上")
  })
})

// ---------------------------------------------------------------- 需要 Python 的:纯函数

describe("出厂检查 verify_bundle:合格的包放行,每一种毛病都抓得到", () => {
  pyTest("合成包:合格 → 没有问题;逐种改动 → 各自的人话", () => {
    const r = py(String.raw`
cases = {}
cases["good"] = case()
cases["req_ok"] = case(req="pydantic==2.13.5\n")
cases["req_pinned_wrong"] = case(req="pydantic==1.0\n")
cases["req_missing"] = case(req="orjson\n")
cases["no_bun"] = case(edit=lambda t: os.remove(os.path.join(t, "_bin", "bun.exe")))
cases["bun_swapped"] = case(edit=lambda t: put(t, "_bin/bun.exe", b"OTHER!"))
cases["tiny_bun"] = case(edit=lambda t: put(t, "_bin/bun.exe", b""))
cases["dll_swapped"] = case(edit=lambda t: put(t, "_py/python311.dll", b"nope"))
cases["license_swapped"] = case(edit=lambda t: put(t, "_bin/LICENSE.md", b"x" * 30))
cases["engine"] = case(edit=lambda t: put(t, "_engine/opencode-cli.exe", b"e"))
cases["stray"] = case(edit=lambda t: put(t, "foo.txt", b"x"))
cases["site_bin"] = case(edit=lambda t: put(t, "_site/bin/httpx.exe", b"x"))
cases["site_so"] = case(edit=lambda t: put(t, "_site/pydantic_core/_pydantic_core.so", b"\x7fELF"))
cases["stale_pyc"] = case(edit=lambda t: put(t, "_py/Lib/__pycache__/x.cpython-311.pyc", b"\0\0\0\0\0\0\0\0"))
cases["hash_pyc"] = case(edit=lambda t: put(t, "_py/Lib/__pycache__/y.cpython-311.pyc", b"\0\0\0\0\x03\0\0\0"))
cases["no_notices"] = case(edit=lambda t: os.remove(os.path.join(t, wr.NOTICES_NAME)))
def drop_row(t):
    p = os.path.join(t, wr.NOTICES_NAME)
    put(t, wr.NOTICES_NAME, open(p, encoding="utf-8").read().replace("| pydantic | 2.13.5 |", "| pydanticx | 2.13.5 |"))
cases["notices_row_removed"] = case(edit=drop_row)
cases["no_pyd"] = case(edit=lambda t: os.remove(os.path.join(t, "_site", "pydantic_core", "_pydantic_core.cp311-win_amd64.pyd")))
cases["pure_pyd"] = case(edit=lambda t: put(t, "_site/pydantic_core/_pydantic_core.cp311-win_amd64.pyd", b"\0" * 4))
def unlicensed(t):
    put(t, "_site/nolic-1.0.dist-info/METADATA", "Metadata-Version: 2.1\nName: nolic\nVersion: 1.0\n\n")
    put(t, "_site/nolic-1.0.dist-info/RECORD", "nolic/__init__.py,sha256=AAAA,0\n")
    put(t, "_site/nolic/__init__.py", b"")
cases["unlicensed"] = case(edit=unlicensed)
cases["no_record"] = case(edit=lambda t: os.remove(os.path.join(t, "_site", "pydantic-2.13.5.dist-info", "RECORD")))
cases["site_mismatch"] = case(site_override={"pydantic": "9.9.9"})
cases["record_tampered"] = case(edit=lambda t: put(t, "_site/pydantic-2.13.5.dist-info/RECORD", "pydantic/__init__.py,sha256=BBBB,0\n"))
cases["no_info"] = case(edit=lambda t: os.remove(os.path.join(t, wr.INFO_NAME)))
cases["extra_dll"] = case(edit=lambda t: put(t, "_py/DLLs/sqlite3.dll", b"late"))
cases["oversize"] = case(max_bytes=1000)
cases["wrong_name"] = case(after=lambda b: b["bundle"].__setitem__("name", "x.zip"))
emit({k: "\n".join(v) for k, v in cases.items()})
`)
    expect(r.good, "合格的包不该有问题:" + r.good).toBe("")
    expect(r.req_ok).toBe("")
    expect(r.req_pinned_wrong).toContain("清单钉的是 pydantic==1.0,实际装到的是 2.13.5")
    expect(r.req_missing).toContain("清单要的 orjson 没有记进 site")
    expect(r.no_bun).toContain("缺必查条目:_bin/bun.exe")
    expect(r.bun_swapped).toContain("哈希与登记不符:_bin/bun.exe(登记在 win_bundle.json)")
    expect(r.tiny_bun).toContain("必查条目体积异常:_bin/bun.exe")
    expect(r.dll_swapped).toContain("哈希与登记不符:_py/python311.dll(登记在 win_bundle.json(probe))")
    expect(r.license_swapped).toContain("哈希与登记不符:_bin/LICENSE.md(登记在 win_bundle.json(license))")
    expect(r.engine).toContain("禁含条目出现:_engine/opencode-cli.exe(_engine/)")
    expect(r.stray).toContain("白名单之外的条目:foo.txt")
    expect(r.site_bin).toContain("禁含条目出现:_site/bin/httpx.exe(_site/bin/)")
    expect(r.site_so).toContain("_site 里出现了 Linux 的 .so")
    expect(r.stale_pyc).toContain("按时间戳校验的 .pyc 进了包")
    expect(r.hash_pyc, "hash-based 的 .pyc 与时间戳无关,不拦").toBe("")
    expect(r.no_notices).toContain("缺必查条目:WINDOWS-RUNTIMES-NOTICES.md")
    expect(r.notices_row_removed).toContain("许可声明里缺这一行")
    expect(r.no_pyd).toContain("没有 Windows 的二进制轮子")
    expect(r.pure_pyd).toContain("没有 Windows 的二进制轮子")
    expect(r.unlicensed).toContain("_site/nolic-1.0.dist-info 既没有许可文件、也没有任何许可声明")
    expect(r.no_record).toContain("_site/pydantic-2.13.5.dist-info 里没有 RECORD")
    expect(r.site_mismatch).toContain("RUNTIME_INFO.json 的 site 与包内的 dist-info 对不上")
    expect(r.record_tampered).toContain("siteRecords 里 pydantic 的 RECORD 与包内文件对不上")
    expect(r.no_info).toContain("RUNTIME_INFO.json 不是一个 JSON 对象")
    expect(r.extra_dll).toContain("pySharedLibs 与按包内文件重新扫出来的不一致")
    expect(r.oversize).toContain("超过上限 1,000 字节")
    expect(r.wrong_name).toContain("文件名是 NEKO-runtimes-win-x64.zip,登记的名字是 x.zip")
  }, 120_000)

  pyTest("读登记:名字撞上客户端正则、地址浮动、字段缺失、哈希写错,都拒绝出包", () => {
    const r = py(String.raw`
top = make_tree(tempfile.mkdtemp(prefix="neko_winrt_t_"))
good = registry(top)
out = {}
out["real_registry"] = sorted(wr.runtime_entries(json.load(open(os.path.join(ROOT_DIR, "workbench", "win_bundle.json"), encoding="utf-8"))).keys())
out["real_name"] = wr.bundle_name(json.load(open(os.path.join(ROOT_DIR, "workbench", "win_bundle.json"), encoding="utf-8")))
for i, n in enumerate(["NEKO-runtimes-payload.zip", "NEKO-setup-tools.zip", "x-workshop.zip", "NEKO-linux-arm64.zip", "no-extension", ""]):
    b = json.loads(json.dumps(good))
    b["bundle"]["name"] = n
    out["name_%d" % i] = boom(wr.bundle_name, b)
def without(key):
    b = json.loads(json.dumps(good))
    del b["files"][0][key]
    return boom(wr.runtime_entries, b)
out["no_url"] = without("url")
out["no_hash_source"] = without("hash_source")
b = json.loads(json.dumps(good)); b["files"][0]["url"] = "https://example.invalid/releases/latest/download/bun.zip"
out["floating"] = boom(wr.runtime_entries, b)
b = json.loads(json.dumps(good)); b["files"][0]["url"] = "http://example.invalid/bun.zip"
out["not_https"] = boom(wr.runtime_entries, b)
b = json.loads(json.dumps(good)); b["files"][0]["archive_sha256"] = "zz"
out["bad_sha"] = boom(wr.runtime_entries, b)
b = json.loads(json.dumps(good)); b["files"][0]["license"] = {"path": "_bin/LICENSE.md"}
out["license_thin"] = boom(wr.runtime_entries, b)
b = json.loads(json.dumps(good)); b["bundle"]["maxBytes"] = "100MB"
out["max_text"] = boom(wr.bundle_max_bytes, b)
emit(out)
`)
    expect(r.real_registry).toEqual(["bun", "python"])
    expect(r.real_name).toBe(NAME)
    for (const k of ["name_0", "name_1", "name_2", "name_3", "name_4", "name_5", "no_url", "no_hash_source", "floating", "not_https", "bad_sha", "license_thin", "max_text"]) {
      expect(r[k], k + " 该拒绝出包").not.toBe("")
    }
    expect(r.name_0).toContain("payload|setup|workshop")
    expect(r.no_url).toContain("没有 url")
    expect(r.floating).toContain("浮动地址 latest")
  }, 60_000)

  pyTest("发布页地址与 install.cmd:码云在前 GitHub 在后;tag 不是 vX.Y.Z 就拒绝;填完不留占位符、能编成 ASCII;随包三件的名字、两个 sha256 与 forge 的树哈希都填了进去", () => {
    const r = py(String.raw`
out = {}
urls = wr.release_urls("v1.2.86", NAME, mk.GH_REPO, mk.GITEE_REPO)
out["urls"] = urls
out["bad_tag"] = boom(wr.release_urls, "latest", NAME, "o/r", "o/r")
source = {"name": NAME, "size": 64702501, "sha256": "ab" * 32, "tag": "v1.2.86", "urls": urls}
extras = {"engine": "engine.tar.xz", "corpus": "corpus.tar.xz", "git": "MinGit-2.56.1.2-64-bit.zip",
          "engine_sha256": "cd" * 32, "git_sha256": "ef" * 32, "forge_tree": "12" * 32}
text = mk.install_cmd(source, extras)
out["ascii"] = text.encode("ascii").decode("ascii") == text
out["left"] = "@@" in text
lines = text.split("\n")
out["engine_line"] = [l for l in lines if "unpack_xz.py\" engine " in l]
out["corpus_line"] = [l for l in lines if "unpack_xz.py\" corpus " in l]
out["forge_line"] = [l for l in lines if "unpack_xz.py\" forge " in l]
out["cd_lines"] = [l for l in lines if "cd" * 32 in l]
out["ef_lines"] = [l for l in lines if "ef" * 32 in l]
out["forge_lines"] = [l for l in lines if "12" * 32 in l]
out["rt_line"] = [l for l in lines if "tar.exe" in l and NAME in l]
out["download_code"] = [l for l in lines if l.startswith("call :fetch") or "certutil" in l]
out["gitee_line"] = [l for l in lines if "gitee:" in l and l.startswith("echo")]
out["github_line"] = [l for l in lines if "github:" in l and l.startswith("echo")]
out["stop_line"] = [l for l in lines if l.startswith("powershell -NoProfile")]
out["by_name"] = [l for l in lines if "/IM " in l or "IMAGENAME eq bun.exe" in l]
out["crlf"] = "\r" in mk.INSTALL_TEMPLATE
out["template_ascii"] = mk.INSTALL_TEMPLATE.encode("ascii").decode("ascii") == mk.INSTALL_TEMPLATE
emit(out)
`)
    expect(r.urls).toEqual([
      "https://gitee.com/maple-butterfly-flower-love/neko-plugin-workshop/releases/download/v1.2.86/" + NAME,
      "https://github.com/fengdiehualian/neko-plugin-workshop/releases/download/v1.2.86/" + NAME,
    ])
    expect(r.bad_tag).toContain("必须是 vX.Y.Z")
    expect(r.ascii).toBe(true)
    expect(r.left, "占位符没填完").toBe(false)
    expect(r.engine_line).toEqual(['"%DST%\\_py\\python.exe" -I -B "%DST%\\workbench\\unpack_xz.py" engine "%~dp0engine.tar.xz" "%DST%" "' + "cd".repeat(32) + '"'])
    expect(r.corpus_line).toEqual(['"%DST%\\_py\\python.exe" -I -B "%DST%\\workbench\\unpack_xz.py" corpus "%~dp0corpus.tar.xz" "%DST%"'])
    expect(r.forge_line).toEqual(['"%DST%\\_py\\python.exe" -I -B "%DST%\\workbench\\unpack_xz.py" forge "%~dp0corpus.tar.xz" "%DST%" "' + "12".repeat(32) + '"'])
    expect(r.cd_lines.length, "引擎的 sha256 只出现在解包助手那一行的参数里").toBe(1)
    expect(r.ef_lines.length, "git 的 sha256 出现两次:核对标记文件、写标记文件").toBe(2)
    expect(r.ef_lines[0]).toBe('findstr /X /C:"' + "ef".repeat(32) + '" "%DST%\\_tools\\git\\.neko-bundled" >nul 2>&1')
    expect(r.ef_lines[1]).toBe('> "%DST%\\_tools\\git\\.neko-bundled" echo ' + "ef".repeat(32))
    expect(r.forge_lines.length, "forge 的树哈希出现三次:核对标记文件、写标记文件、重放时传给解包助手").toBe(3)
    expect(r.forge_lines).toContain('findstr /X /C:"' + "12".repeat(32) + '" "%DST%\\market-corpus\\plugin-forge\\.neko-bundled" >nul 2>&1')
    expect(r.forge_lines).toContain('> "%DST%\\market-corpus\\plugin-forge\\.neko-bundled" echo ' + "12".repeat(32))
    expect(r.rt_line).toEqual(['"%SystemRoot%\\System32\\tar.exe" -xf "%~dp0' + NAME + '" -C "%DST%"'])
    // v1.2.89 起不再联网下载:没有 :fetch、没有 certutil
    expect(r.download_code).toEqual([])
    expect(r.gitee_line.length).toBe(1)
    expect(r.gitee_line[0]).toMatch(new RegExp("^echo\\s+gitee:\\s+" + escapeRe(r.urls[0]) + "$"))
    expect(r.github_line.length).toBe(1)
    expect(r.github_line[0]).toMatch(new RegExp("^echo\\s+github:\\s+" + escapeRe(r.urls[1]) + "$"))
    expect(r.crlf).toBe(false)
    expect(r.template_ascii).toBe(true)
    // 填完占位符之后,停工坊的那一行原样在(它不含占位符),按名字结束 bun.exe 的旧写法一行都不剩
    const tpl = read("workbench/make-setup-iexpress.py")
    const stopLine = tpl.slice(tpl.indexOf('INSTALL_TEMPLATE = r"""'), tpl.indexOf("\nSED = ")).split("\n").find((l) => l.startsWith("powershell -NoProfile"))
    expect(stopLine).toBeTruthy()
    expect(r.stop_line).toEqual([stopLine])
    expect(r.by_name).toEqual([])
  }, 60_000)

  pyTest("打安装器前对运行时包的复核:名字、出厂检查、tag 与版本,任何一样不对都不许打;install.cmd 少了下载地址或随包件的哈希也不许出", () => {
    const r = py(String.raw`
work = tempfile.mkdtemp(prefix="neko_winrt_t_")
top = make_tree(work)
bundle = registry(top)
write_info(top, bundle)
zp = os.path.join(work, NAME)
wr.write_zip(wr.plan_files(top), zp)
out = {}
ok = {"ref": "v1.2.86", "version": "1.2.86"}
out["dev_build"] = boom(mk.runtime_source, zp, {"ref": "HEAD", "version": "1.2.86"})
out["tag_version_mismatch"] = boom(mk.runtime_source, zp, {"ref": "v9.9.9", "version": "1.2.86"})
out["no_file"] = boom(mk.runtime_source, os.path.join(work, "nope.zip"), ok)
other = os.path.join(work, "other-name.zip")
shutil.copyfile(zp, other)
out["wrong_name"] = boom(mk.runtime_source, other, ok)
out["fake_vs_real_registry"] = boom(mk.runtime_source, zp, ok)
full = {"engine": "engine.tar.xz", "corpus": "corpus.tar.xz", "git": "g.zip", "engine_sha256": "cd" * 32, "git_sha256": "ef" * 32, "forge_tree": "12" * 32}
out["one_url"] = boom(mk.install_cmd, {"name": NAME, "size": 1, "sha256": "ab" * 32, "tag": "v1.2.86", "urls": ["https://example.invalid/a"]}, full)
out["no_extras"] = boom(mk.install_cmd, {"name": NAME, "size": 1, "sha256": "ab" * 32, "tag": "v1.2.86", "urls": ["https://example.invalid/a", "https://example.invalid/b"]})
out["no_engine_sha"] = boom(mk.install_cmd, {"name": NAME, "size": 1, "sha256": "ab" * 32, "tag": "v1.2.86", "urls": ["https://a.invalid/", "https://b.invalid/"]}, {k: v for k, v in full.items() if k != "engine_sha256"})
out["no_forge_tree"] = boom(mk.install_cmd, {"name": NAME, "size": 1, "sha256": "ab" * 32, "tag": "v1.2.86", "urls": ["https://a.invalid/", "https://b.invalid/"]}, {k: v for k, v in full.items() if k != "forge_tree"})
emit(out)
`)
    expect(r.dev_build).toContain("不是 vX.Y.Z 的版本标签")
    expect(r.tag_version_mismatch).toContain("标签与版本号对不上")
    expect(r.no_file).toContain("找不到运行时包")
    expect(r.wrong_name).toContain("文件名是 other-name.zip,登记的是 " + NAME)
    // 合成的假包对着真登记核不过(哈希对不上):这正是「来路不明的运行时包不许经安装器发出去」
    expect(r.fake_vs_real_registry).toContain("没过出厂检查")
    expect(r.one_url, "只给一个下载地址:说清楚缺什么,不许带着 IndexError 崩").toContain("至少两个下载地址")
    // v1.2.89 起随包三件的名字与哈希也是 install.cmd 的一部分:没给、缺哈希,都说清楚是缺哪个,不许带着 AttributeError 崩
    expect(r.no_extras).toContain("缺少 engine:")
    expect(r.no_engine_sha).toContain("缺少 engine_sha256")
    expect(r.no_forge_tree, "v1.2.91 起 forge 的树哈希也要填进 install.cmd").toContain("缺少 forge_tree")
  }, 60_000)

  pyTest("_py 里的库文件清单:认得出项目才写,扩展模块与 CPython 本体不算", () => {
    const r = py(String.raw`
top = make_tree(tempfile.mkdtemp(prefix="neko_winrt_t_"))
rows = wr.py_shared_libs(top)
emit({"rows": [[x["path"], x["project"], x["homepage"]] for x in rows],
      "project": [wr.win_dll_project(n) for n in ["libcrypto-3-x64.dll", "zlib1.dll", "vcruntime140.dll", "mystery9.dll"]],
      "table": wr.py_libs_table_lines(rows)})
`)
    expect(r.rows).toEqual([
      ["_py/DLLs/libssl-3-x64.dll", "OpenSSL", "https://openssl-library.org/"],
      ["_py/vcruntime140_1.dll", "Microsoft Visual C++ 运行库(随 python-build-standalone 的构建附带)", ""],
    ])
    expect(r.project[0][0]).toBe("OpenSSL")
    expect(r.project[1]).toEqual(["zlib", "https://zlib.net/"])
    expect(r.project[2][0]).toContain("Microsoft Visual C++")
    expect(r.project[3], "认不出的不写项目、不写地址").toEqual(["", ""])
    expect(r.table[0]).toBe("| 包内文件 | 对应的上游项目 | 许可全文 |")
    expect(r.table.join("\n")).toContain("许可全文不在本包内,见该项目的发布页:https://openssl-library.org/")
    expect(r.table.join("\n")).not.toMatch(/MIT|BSD|Apache|PSF/)
  }, 60_000)
})
