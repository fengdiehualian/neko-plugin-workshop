import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// v1.2.89 起「全放进安装包」的三件随包内容(用户 2026-12-08 定):OpenCode 引擎、市场语料、便携版 git。
// workbench/build_extras.py 组装它们、出包前后各核一遍;workbench/unpack_xz.py 在安装时解两个 .tar.xz。
//
// 这里钉四样:
//   ① 登记文件 workbench/extras_bundle.json 的口径(不碰网络:地址不浮动、哈希齐全、文件名合法);
//   ② build_extras.py 的核对函数抓不抓得到问题(Python 纯函数,与 test/win-runtimes.test.ts 同一套做法:
//      每条用例把一小段 Python 送给解释器,用现场合成的小归档试,断言在 TS 这边做);
//   ③ unpack_xz.py 的真跑结果(合成的小归档 + 临时目录):引擎核不过 sha256 就不装、语料解完才改名、
//      被截断或损坏的包不留半截文件、想写到文件夹外面的条目被拒;
//   ④ 哪些文件进程序更新包、哪些不进(与 build_payload.py 的白名单对齐)。
// 真实产物(184 MB 的引擎、九千多个文件的语料、官方 MinGit zip)的真跑结果记在发版记录里。
//
// 解释器:环境变量 WB_TEST_PYTHON → PATH 上的 python3 / python,要 3.8 以上,带 lzma / tarfile 模块。
// 找不到时用例直接判失败;只有同时设了 WB_TEST_ALLOW_SKIP=1 才跳过(跳过不算通过)。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")
const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex")
const locklib = createRequire(import.meta.url)(join(ROOT, "workbench", "corpus-lock.cjs"))

// ---------------------------------------------------------------- 解释器(写法同 test/win-runtimes.test.ts)

function checkPython(py: string): { path: string; why: string } {
  const r = spawnSync(py, ["-c", "import sys, lzma, tarfile; raise SystemExit(0 if sys.version_info >= (3, 8) else 3)"],
    { encoding: "utf8", windowsHide: true })
  if (r.status !== 0) return { path: "", why: `解释器 ${py} 跑不了,版本不到 3.8,或者没有 lzma / tarfile 模块` }
  return { path: py, why: "" }
}

function resolvePython(): { path: string; why: string } {
  const envPy = String(process.env.WB_TEST_PYTHON || "").trim()
  if (envPy) {
    if (!existsSync(envPy)) return { path: "", why: `WB_TEST_PYTHON 指的文件不在:${envPy}` }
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
// 每段 Python 里的临时目录都建在这一个文件夹里,整个文件跑完一起删。以前各段各建各的、没人删,系统临时目录里
// 每跑一次就多出一百多个 neko_extras_t_ 文件夹(每个上千个小文件)。tempfile 先看 TMPDIR,再看 TEMP、TMP,三个都指过去
const PY_TMP = PY.path ? mkdtempSync(join(tmpdir(), "neko_extras_")) : ""
const PY_ENV = { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1",
  ...(PY_TMP ? { TMPDIR: PY_TMP, TEMP: PY_TMP, TMP: PY_TMP } : {}) }
afterAll(() => { if (PY_TMP) rmSync(PY_TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

const PRELUDE = String.raw`
import sys, os, json, hashlib, tempfile, shutil, io, lzma, tarfile, subprocess
ROOT_DIR = sys.argv[1]
sys.path.insert(0, os.path.join(ROOT_DIR, "workbench"))
import build_linux as bl
import build_extras as bx
HELPER = os.path.join(ROOT_DIR, "workbench", "unpack_xz.py")
EXE = b"MZ" + b"\0" * 1000
LIC = b"MIT License (fake)\n"
def emit(obj):
    print("##JSON##" + json.dumps(obj, ensure_ascii=True, default=str))
def boom(fn, *a, **k):
    """跑一个「应该拒绝」的调用,返回它的人话;没拒绝就返回空串。"""
    try:
        fn(*a, **k)
        return ""
    except (bl.BuildError, SystemExit) as e:
        return str(getattr(e, "code", None) or e)
def sha256(b):
    return hashlib.sha256(b).hexdigest()
def put(root, rel, data):
    p = os.path.join(root, *rel.split("/"))
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode("utf-8"))
    return p
def xz_tar(path, members, mode="w", dirs=()):
    """members: [(名字, 字节, 权限位)] → 一个 tar.xz(PAX 格式,与 build_extras.py 一样);dirs 是目录条目的名字"""
    with lzma.open(path, "wb", preset=1) as xz:
        with tarfile.open(fileobj=xz, mode=mode, format=tarfile.PAX_FORMAT) as t:
            for name in dirs:
                ti = tarfile.TarInfo(name)
                ti.type = tarfile.DIRTYPE
                ti.mode = 0o755
                t.addfile(ti)
            for name, data, perm in members:
                ti = tarfile.TarInfo(name)
                ti.size = len(data)
                ti.mtime = 0
                ti.mode = perm
                ti.uid = ti.gid = 0
                ti.uname = ti.gname = ""
                t.addfile(ti, io.BytesIO(data))
    return path
def tree(root):
    """目录里全部文件的相对路径(用 / 分隔),排序"""
    got = []
    for r, _d, files in os.walk(root):
        for f in files:
            got.append(os.path.relpath(os.path.join(r, f), root).replace(os.sep, "/"))
    return sorted(got)
def fresh(name):
    """一个空的「工坊文件夹」(只有 workbench/ 一个占位文件,方便看目录里多了什么)"""
    d = os.path.join(tempfile.mkdtemp(prefix="neko_extras_t_"), name)
    put(d, "workbench/placeholder.txt", "x")
    return d
def run_helper(*args):
    """真跑 unpack_xz.py:返回 [退出码, 输出]。"""
    r = subprocess.run([sys.executable, "-I", "-B", HELPER] + list(args), capture_output=True, text=True, encoding="utf-8", errors="replace")
    return [r.returncode, (r.stdout + r.stderr).strip()]
ENGINE = lambda work: xz_tar(os.path.join(work, "engine.tar.xz"),
                             [("_engine/opencode-cli.exe", EXE, 0o755), ("_engine/LICENSE-OpenCode.txt", LIC, 0o644)])
CORPUS = lambda work, n=1001: xz_tar(os.path.join(work, "corpus.tar.xz"),
                                     [("market-corpus/p/%04d.md" % i, ("x%d" % i).encode(), 0o644) for i in range(n)]
                                     + [("market-corpus/p/\u8bf4\u660e.md", "\u4e2d\u6587".encode("utf-8"), 0o644)], mode="w|")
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

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// ---------------------------------------------------------------- 不需要 Python 的:登记文件与打包口径

describe("登记 workbench/extras_bundle.json:v1.2.89 起随安装包走的三件", () => {
  const bundle = JSON.parse(read("workbench/extras_bundle.json"))
  const items = bundle.items || {}
  test("三件齐全,格式各按各的:引擎与语料是 tar.xz(整体压得小,由随包 Python 解),git 是官方 zip 原样", () => {
    expect(Object.keys(items).sort()).toEqual(["corpus", "engine", "git"])
    expect(items.engine.archive).toBe("engine.tar.xz")
    expect(items.corpus.archive).toBe("corpus.tar.xz")
    expect(items.corpus.prefix).toBe("market-corpus/")
    expect(items.git.archive).toMatch(/^MinGit-\d+\.\d+\.\d+(?:\.\d+)?-64-bit\.zip$/)
    expect(items.git.dest).toBe("_tools/git/")
    expect(bundle.platform).toBe("win-x64")
  })
  test("引擎:来源包的地址不浮动、哈希齐全;包内每个文件有 size 与 sha256;许可全文登记的就是仓库里那份", () => {
    const src = items.engine.source
    expect(src.url).toMatch(/^https:\/\/github\.com\/fengdiehualian\/neko-plugin-workshop\/releases\/download\/v\d+\.\d+\.\d+\//)
    expect(src.url).not.toMatch(/\/latest(\/|$)/)
    expect(src.archive_sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(src.archive_size).toBeGreaterThan(0)
    expect(src.member).toBe("_engine/opencode-cli.exe")
    expect(items.engine.files.length).toBeGreaterThanOrEqual(2)
    const exe = items.engine.files.find((f: any) => f.path === "_engine/opencode-cli.exe")
    expect(exe.sha256).toMatch(/^[0-9a-f]{64}$/)
    // 「体积 ≥ 100MB」是工坊启动时对 Windows 引擎的那道线,登记的这一份必须过得了
    expect(exe.size).toBeGreaterThan(100 * 1024 * 1024)
    for (const f of items.engine.files) {
      expect(f.path.startsWith("_engine/")).toBe(true)
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/)
      if (!f.path.endsWith(".exe")) {
        expect(f.file, f.path + " 的许可全文要指向仓库里的文件").toMatch(/^workbench\/licenses\//)
        expect(existsSync(join(ROOT, ...f.file.split("/"))), "仓库里没有 " + f.file).toBe(true)
        const buf = readFileSync(join(ROOT, ...f.file.split("/")))
        expect(buf.length, f.path + " 登记的字节数与仓库里的文件不符").toBe(f.size)
        expect(sha256(buf), f.path + " 登记的 sha256 与仓库里的文件不符").toBe(f.sha256)
      }
    }
  })
  test("git:官方地址不浮动、哈希齐全、许可是 GPL-2.0 带例外条款", () => {
    const g = items.git
    expect(g.upstream).toMatch(/^https:\/\/github\.com\/git-for-windows\/git\/releases\/tag\/v\d[^/]*$/)
    expect(g.url).toMatch(/^https:\/\/github\.com\/git-for-windows\/git\/releases\/download\/v\d[^/]*\/MinGit-/)
    expect(g.url).not.toMatch(/\/latest(\/|$)/)
    expect(g.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(g.size).toBeGreaterThan(0)
    expect(g.license).toMatch(/GPL-2\.0/)
    expect(String(g.hash_source || "").length).toBeGreaterThan(5)
    expect(g.url.endsWith("/" + g.archive)).toBe(true)
  })
  test("语料的许可情况如实登记:逐目录不同,写明用户是在知悉后决定全放的;目录数与声明生成器清点的一致", () => {
    expect(items.corpus.license).toMatch(/没有可识别的许可证文件 \d+/)
    for (const name of ["GPL", "AGPL", "LGPL", "Apache-2.0", "MIT"]) expect(items.corpus.license).toContain(name)
    expect(items.corpus.license).toContain("用户 2026-12-08 知悉这一点后仍然决定全部放进去")
    const m = read("THIRD_PARTY_NOTICES.md").match(/共 \*\*(\d+) 个插件源码目录\*\*/)
    expect(m, "声明里找不到目录数").not.toBeNull()
    expect(items.corpus.license).toContain("共 " + m![1] + " 个目录")
    const notices = JSON.parse(read("workbench/notices.json"))
    expect(notices.total).toBe(Number(m![1]))
  })
  test("组装脚本与登记只在发版机上用(export-ignore);解包助手随载荷进包(不 export-ignore、在白名单与必查表里)", () => {
    const attrs = read(".gitattributes")
    for (const f of ["workbench/build_extras.py", "workbench/extras_bundle.json", "workbench/licenses", "workbench/licenses/**"]) {
      expect(new RegExp("^" + escapeRe(f) + "\\s+export-ignore\\s*$", "m").test(attrs), ".gitattributes 缺:" + f).toBe(true)
    }
    expect(attrs).not.toMatch(/^workbench\/unpack_xz\.py\s+export-ignore\s*$/m)
    const bp = read("workbench/build_payload.py")
    expect(bp).toContain('"workbench/unpack_xz.py",')
    expect(bp).toContain('("workbench/unpack_xz.py", 4_000),')
    // 组装脚本、登记、许可全文的来源文件都不进载荷(白名单里没有它们)
    const allow = bp.slice(bp.indexOf("allow_prefix = ("), bp.indexOf("# 目录条目"))
    for (const p of ["build_extras.py", "extras_bundle.json", "workbench/licenses", '"_engine/', '"_tools/', '"market-corpus/']) {
      expect(allow, "载荷白名单里不该出现 " + p).not.toContain(p)
    }
  })
  test("解包助手只依赖标准库,输出只走一个 ASCII 化的出口;用法与 install.cmd 调它的那几行一致", () => {
    const src = read("workbench/unpack_xz.py")
    const imports = [...src.matchAll(/^(?:import|from)\s+([A-Za-z_][\w.]*)/gm)].map((m) => m[1].split(".")[0])
    for (const name of imports) expect(["hashlib", "json", "lzma", "os", "re", "shutil", "sys", "tarfile", "time"]).toContain(name)
    expect(src).toContain('str(text).encode("ascii", "backslashreplace")')
    // 打印只经 say():别处不许直接 print / write 到标准输出
    expect(src).not.toMatch(/^\s*print\(/m)
    expect((src.match(/sys\.stdout\.write\(/g) || []).length).toBe(1)
    expect(src).toContain("unpack_xz.py engine <engine.tar.xz> <folder> <sha256 of opencode-cli.exe>")
    expect(src).toContain("unpack_xz.py corpus <corpus.tar.xz> <folder>")
    expect(src).toContain("unpack_xz.py forge <corpus.tar.xz> <folder> <tree sha256 of plugin-forge>")
    const mk = read("workbench/make-setup-iexpress.py")
    expect(mk).toContain('"%DST%\\workbench\\unpack_xz.py" engine "%~dp0@@ENGINE_NAME@@" "%DST%" "@@ENGINE_SHA256@@"')
    expect(mk).toContain('"%DST%\\workbench\\unpack_xz.py" corpus "%~dp0@@CORPUS_NAME@@" "%DST%"')
    expect(mk).toContain('"%DST%\\workbench\\unpack_xz.py" forge "%~dp0@@CORPUS_NAME@@" "%DST%" "@@FORGE_TREE@@"')
  })
})

// ---------------------------------------------------------------- build_extras.py 的核对函数(合成的小归档)

describe("build_extras.py:读登记、列 git 树、核对成品", () => {
  pyTest("读登记:三件齐全才放行;缺件、格式不对、地址浮动、哈希写错、许可全文没有出处,都拒绝出包", () => {
    const r = py(String.raw`
def good():
    return {"items": {
        "engine": {"archive": "engine.tar.xz",
                   "source": {"upstream": "https://example.invalid/u", "url": "https://example.invalid/r/download/v1/a.zip",
                              "hash_source": "t", "archive": "a.zip", "archive_size": 10, "archive_sha256": "a" * 64, "member": "_engine/opencode-cli.exe"},
                   "files": [{"path": "_engine/opencode-cli.exe", "size": 10, "sha256": "b" * 64},
                             {"path": "_engine/LICENSE-OpenCode.txt", "file": "workbench/licenses/x.txt",
                              "source": "https://example.invalid/LICENSE", "size": 5, "sha256": "c" * 64}]},
        "corpus": {"archive": "corpus.tar.xz", "prefix": "market-corpus/"},
        "git": {"archive": "MinGit-1-64-bit.zip", "dest": "_tools/git/", "version": "1", "upstream": "https://example.invalid/g",
                "url": "https://example.invalid/g.zip", "hash_source": "t", "license": "GPL-2.0", "size": 10, "sha256": "d" * 64}}}
def edit(fn):
    b = good()
    fn(b)
    return boom(bx.bundle_entries, b)
def drop(b, key):
    del b["items"][key]
out = {}
out["ok"] = sorted(bx.bundle_entries(good()).keys())
out["no_engine"] = edit(lambda b: drop(b, "engine"))
out["no_corpus"] = edit(lambda b: drop(b, "corpus"))
out["no_git"] = edit(lambda b: drop(b, "git"))
out["bad_archive_name"] = edit(lambda b: b["items"]["git"].update(archive="../x.zip"))
out["engine_zip"] = edit(lambda b: b["items"]["engine"].update(archive="engine.zip"))
out["corpus_zip"] = edit(lambda b: b["items"]["corpus"].update(archive="corpus.zip"))
out["corpus_prefix"] = edit(lambda b: b["items"]["corpus"].update(prefix="corpus/"))
out["git_dest"] = edit(lambda b: b["items"]["git"].update(dest="git/"))
out["git_tar"] = edit(lambda b: b["items"]["git"].update(archive="git.tar.xz"))
out["no_source"] = edit(lambda b: b["items"]["engine"].pop("source"))
out["floating"] = edit(lambda b: b["items"]["engine"]["source"].update(url="https://example.invalid/releases/latest/download/a.zip"))
out["http"] = edit(lambda b: b["items"]["git"].update(url="http://example.invalid/g.zip"))
out["bad_sha"] = edit(lambda b: b["items"]["git"].update(sha256="zz"))
out["size_text"] = edit(lambda b: b["items"]["git"].update(size="10"))
out["no_license_source"] = edit(lambda b: b["items"]["engine"]["files"][1].pop("source"))
out["file_outside"] = edit(lambda b: b["items"]["engine"]["files"][1].update(path="LICENSE.txt"))
out["no_files"] = edit(lambda b: b["items"]["engine"].update(files=[]))
out["git_no_version"] = edit(lambda b: b["items"]["git"].pop("version"))
out["git_no_license"] = edit(lambda b: b["items"]["git"].pop("license"))
out["not_dict"] = boom(bx.bundle_entries, [])
emit(out)
`)
    expect(r.ok).toEqual(["corpus", "engine", "git"])
    for (const k of ["no_engine", "no_corpus", "no_git", "bad_archive_name", "engine_zip", "corpus_zip", "corpus_prefix", "git_dest", "git_tar",
                     "no_source", "floating", "http", "bad_sha", "size_text", "no_license_source", "file_outside", "no_files", "git_no_version",
                     "git_no_license", "not_dict"]) {
      expect(r[k], k + " 该拒绝出包").not.toBe("")
    }
    expect(r.no_engine).toContain("缺少 items.engine")
    expect(r.corpus_zip).toContain("要是 .tar.xz")
    expect(r.floating).toContain("浮动地址 latest")
    expect(r.size_text).toContain("size / sha256 没写对")
  }, 60_000)

  pyTest("列 git 树:只认普通文件、可执行文件与符号链接,保持 git 给的顺序;子模块、不安全的条目名、不是 UTF-8 的名字、空树或数量太少都拒绝", () => {
    const r = py(String.raw`
a, b = b"alpha\n", b"beta\n"
h = lambda d: hashlib.sha1(b"blob %d\0" % len(d) + d).hexdigest()
rec = lambda mode, typ, sha, name: ("%s %s %s\t%s" % (mode, typ, sha, name)).encode("utf-8") + b"\0"
out = {}
out["blob_a"], out["blob_b"] = h(a), h(b)
ok = rec("100644", "blob", h(a), "market-corpus/p/README.md") + rec("100755", "blob", h(b), "market-corpus/p/run.sh")
out["ok"] = bx.parse_ls_tree(ok)
out["symlink"] = bx.parse_ls_tree(rec("120000", "blob", h(b"target"), "market-corpus/p/link"))
out["gitlink"] = boom(bx.parse_ls_tree, rec("160000", "commit", "1" * 40, "market-corpus/p/sub"))
out["outside"] = boom(bx.parse_ls_tree, rec("100644", "blob", h(a), "src/x.md"))
out["dotdot"] = boom(bx.parse_ls_tree, rec("100644", "blob", h(a), "market-corpus/../x.md"))
out["backslash"] = boom(bx.parse_ls_tree, rec("100644", "blob", h(a), "market-corpus\\x.md"))
out["not_utf8"] = boom(bx.parse_ls_tree, ("100644 blob %s\tmarket-corpus/p/\xff\xfe.md" % h(a)).encode("latin1") + b"\0")
out["garbage"] = boom(bx.parse_ls_tree, b"what is this\0")
out["empty"] = boom(bx.check_tree, [])
out["few"] = boom(bx.check_tree, [("market-corpus/p/%d" % i, "0" * 40, "100644") for i in range(999)])
out["dup"] = boom(bx.check_tree, [("market-corpus/p/a", "0" * 40, "100644")] * 1000)
out["many"] = len(bx.check_tree([("market-corpus/p/%d" % i, "0" * 40, "100644") for i in range(1000)]))
out["blob_sha"] = bx.git_blob_sha1(b"hello\n")
out["mode"] = [bx.corpus_entry_mode("100755"), bx.corpus_entry_mode("100644"), bx.corpus_entry_mode("120000")]
emit(out)
`)
    expect(r.blob_sha).toBe("ce013625030ba8dba906f756967f9e9ca394464a")   // git hash-object 对 "hello\n" 的值
    expect(r.ok).toEqual([["market-corpus/p/README.md", r.blob_a, "100644"], ["market-corpus/p/run.sh", r.blob_b, "100755"]])
    expect(r.symlink[0][0]).toBe("market-corpus/p/link")
    for (const k of ["gitlink", "outside", "dotdot", "backslash", "not_utf8", "garbage", "empty", "few", "dup"]) {
      expect(r[k], k + " 该拒绝").not.toBe("")
    }
    expect(r.gitlink).toContain("不支持出包")
    expect(r.few).toContain("只有 999 个文件")
    expect(r.many).toBe(1000)
    expect(r.mode).toEqual([0o755, 0o644, 0o644])
  }, 60_000)

  pyTest("核对语料 tar.xz:逐条对 git 树;内容被改、缺条目、多条目、只读权限位、被截断、根本不是归档都抓得到;中文文件名按 PAX 头原样对得上", () => {
    const r = py(String.raw`
work = tempfile.mkdtemp(prefix="neko_extras_t_")
members = [("market-corpus/p/%03d.md" % i, ("file %d\n" % i).encode(), 0o644) for i in range(3)]
items = [(n, bx.git_blob_sha1(d), "100644") for n, d, _m in members]
P = lambda name: os.path.join(work, name)
out = {}
out["good"] = bx.verify_corpus_tar(xz_tar(P("good.tar.xz"), members), items)
out["stream_written"] = bx.verify_corpus_tar(xz_tar(P("stream.tar.xz"), members, mode="w|"), items)
out["tampered"] = bx.verify_corpus_tar(xz_tar(P("t.tar.xz"), [members[0], (members[1][0], b"tampered\n", 0o644), members[2]]), items)
out["missing"] = bx.verify_corpus_tar(xz_tar(P("m.tar.xz"), members[:2]), items)
out["extra"] = bx.verify_corpus_tar(xz_tar(P("e.tar.xz"), members + [("market-corpus/p/extra.md", b"x\n", 0o644)]), items)
out["readonly"] = bx.verify_corpus_tar(xz_tar(P("r.tar.xz"), [(n, d, 0o444) for n, d, _m in members]), items)
out["dir_entry"] = bx.verify_corpus_tar(xz_tar(P("d.tar.xz"), members, dirs=["market-corpus", "market-corpus/p"]), items)
out["dup_entry"] = bx.verify_corpus_tar(xz_tar(P("u.tar.xz"), members + [members[0]]), items)
raw = open(P("good.tar.xz"), "rb").read()
out["truncated"] = bx.verify_corpus_tar(put(work, "trunc.tar.xz", raw[: len(raw) // 2]), items)
bad = bytearray(raw); bad[len(bad) // 2] ^= 0x5A
out["corrupt"] = bx.verify_corpus_tar(put(work, "corrupt.tar.xz", bytes(bad)), items)
out["garbage"] = bx.verify_corpus_tar(put(work, "g.bin", b"nope"), items)
out["absent"] = bx.verify_corpus_tar(P("not-there.tar.xz"), items)
cn = "\u8bf4\u660e.md"
out["cjk"] = bx.verify_corpus_tar(xz_tar(P("cn.tar.xz"), [("market-corpus/p/" + cn, "\u4e2d\u6587".encode("utf-8"), 0o644)]),
                                  [("market-corpus/p/" + cn, bx.git_blob_sha1("\u4e2d\u6587".encode("utf-8")), "100644")])
out["tree_mismatch"] = bx.verify_corpus_tar(P("good.tar.xz"), [(items[0][0], "0" * 40, "100644")] + items[1:])
emit(out)
`)
    expect(r.good).toEqual([])
    expect(r.stream_written).toEqual([])
    expect(r.cjk).toEqual([])
    expect(r.dir_entry, "组装脚本不写目录条目:成品里出现目录条目就是与组装口径不符,每个目录条目报一条").toEqual([
      "语料 tar.xz 里有不是普通文件的条目:market-corpus", "语料 tar.xz 里有不是普通文件的条目:market-corpus/p"])
    for (const k of ["tampered", "missing", "extra", "readonly", "dup_entry", "truncated", "corrupt", "garbage", "absent", "tree_mismatch"]) {
      expect(r[k].length, k + " 该报出问题:" + JSON.stringify(r[k])).toBeGreaterThan(0)
    }
    expect(r.tampered.join("\n")).toContain("market-corpus/p/001.md 与 git 树里的不是同一份内容")
    expect(r.missing.join("\n")).toContain("缺条目:market-corpus/p/002.md")
    expect(r.extra.join("\n")).toContain("有 git 树里没有的条目:market-corpus/p/extra.md")
    expect(r.readonly.join("\n")).toContain("权限位不对(0444)")
    expect(r.dup_entry.join("\n")).toContain("重复条目")
    expect(r.truncated.join("\n")).toContain("读不了")
    expect(r.corrupt.join("\n")).toContain("读不了")
    expect(r.tree_mismatch.join("\n")).toContain("不是同一份内容")
  }, 120_000)

  pyTest("核对 engine.tar.xz 与整套成品:条目、字节数、sha256、权限位逐项对登记;git 的 zip 对 size 与 sha256;语料太少、文件缺失都拦", () => {
    const r = py(String.raw`
work = tempfile.mkdtemp(prefix="neko_extras_t_")
P = lambda name: os.path.join(work, name)
entry = {"files": [{"path": "_engine/opencode-cli.exe", "size": len(EXE), "sha256": sha256(EXE)},
                   {"path": "_engine/LICENSE-OpenCode.txt", "file": "workbench/licenses/x.txt", "source": "https://e.invalid/LICENSE",
                    "size": len(LIC), "sha256": sha256(LIC)}]}
eng = xz_tar(P("engine.tar.xz"), [("_engine/opencode-cli.exe", EXE, 0o755), ("_engine/LICENSE-OpenCode.txt", LIC, 0o644)])
out = {}
out["ok"] = bx.verify_engine_tar(eng, entry)
out["hash"] = bx.verify_engine_tar(eng, {"files": [dict(entry["files"][0], sha256="0" * 64), entry["files"][1]]})
out["size"] = bx.verify_engine_tar(eng, {"files": [dict(entry["files"][0], size=len(EXE) + 1), entry["files"][1]]})
out["member"] = bx.verify_engine_tar(eng, {"files": [entry["files"][0]]})
out["readonly"] = bx.verify_engine_tar(xz_tar(P("ro.tar.xz"), [("_engine/opencode-cli.exe", EXE, 0o555), ("_engine/LICENSE-OpenCode.txt", LIC, 0o644)]), entry)
out["dir_entry"] = bx.verify_engine_tar(xz_tar(P("de.tar.xz"), [("_engine/opencode-cli.exe", EXE, 0o755), ("_engine/LICENSE-OpenCode.txt", LIC, 0o644)], dirs=["_engine"]), entry)
# 整套成品:1000 条语料(出厂检查的下限)、引擎、一个合成的 git zip
members = [("market-corpus/p/%04d.md" % i, ("x%d" % i).encode(), 0o644) for i in range(1000)]
items = [(n, bx.git_blob_sha1(d), "100644") for n, d, _m in members]
zip_bytes = b"PK\x05\x06" + b"\0" * 30
bundle = {"items": {
    "engine": {"archive": "engine.tar.xz", "source": {"upstream": "https://e.invalid/u", "url": "https://e.invalid/v/a.zip", "hash_source": "t",
               "archive": "a.zip", "archive_size": 1, "archive_sha256": "a" * 64, "member": "_engine/opencode-cli.exe"}, "files": entry["files"]},
    "corpus": {"archive": "corpus.tar.xz", "prefix": "market-corpus/"},
    "git": {"archive": "MinGit-1-64-bit.zip", "dest": "_tools/git/", "version": "1", "upstream": "https://e.invalid/g", "url": "https://e.invalid/g.zip",
            "hash_source": "t", "license": "GPL-2.0", "size": len(zip_bytes), "sha256": sha256(zip_bytes)}}}
d = P("out"); os.makedirs(d)
xz_tar(os.path.join(d, "corpus.tar.xz"), members)
shutil.copyfile(eng, os.path.join(d, "engine.tar.xz"))
put(d, "MinGit-1-64-bit.zip", zip_bytes)
out["all_ok"] = bx.verify_extras(d, bundle, items)
out["few"] = boom(bx.verify_extras, d, bundle, items[:3])
out["git_hash"] = bx.verify_extras(d, {**bundle, "items": {**bundle["items"], "git": dict(bundle["items"]["git"], sha256="0" * 64)}}, items)
empty = P("empty"); os.makedirs(empty)
out["absent"] = bx.verify_extras(empty, bundle, items)
emit(out)
`)
    expect(r.ok).toEqual([])
    expect(r.dir_entry, "目录条目 _engine 本身不算文件,只报一次;两个文件都要对得上").toEqual(["engine.tar.xz 里有不是普通文件的条目:_engine"])
    for (const k of ["hash", "size", "member", "readonly"]) expect(r[k].length, k + " 该报出问题").toBeGreaterThan(0)
    expect(r.hash.join("\n")).toContain("哈希与登记不符")
    expect(r.member.join("\n")).toContain("条目与登记对不上:_engine/LICENSE-OpenCode.txt")
    expect(r.readonly.join("\n")).toContain("不可写")
    expect(r.all_ok).toEqual([])
    expect(r.few, "语料太少不是「问题列表」,是直接拒绝:整个目录树不对劲").toContain("只有 3 个文件")
    expect(r.git_hash.join("\n")).toContain("MinGit-1-64-bit.zip 与登记不符")
    expect(r.absent.length, "三件都缺:三条").toBe(3)
  }, 120_000)
})

// ---------------------------------------------------------------- unpack_xz.py 的真跑结果(合成的小归档 + 临时目录)

describe("unpack_xz.py 真跑:引擎核过 sha256 才改成正式名字;语料解完才改名;出错不留半截文件", () => {
  pyTest("引擎:文件先写成 .part,核过登记的 sha256 才改名;哈希不符、没给哈希、包被截断都不装,临时文件清掉;只打印 ASCII", () => {
    const r = py(String.raw`
work = tempfile.mkdtemp(prefix="neko_extras_t_")
src = os.path.join(work, "src"); os.makedirs(src)
eng = ENGINE(src)
out = {}
d = fresh("ok")
out["ok"] = run_helper("engine", eng, d, sha256(EXE))
out["ok_tree"] = tree(d)
out["ok_sha"] = sha256(open(os.path.join(d, "_engine/opencode-cli.exe"), "rb").read()) == sha256(EXE)
out["ok_ascii"] = all(ord(c) < 128 for c in out["ok"][1])
d = fresh("wrong")
out["wrong"] = run_helper("engine", eng, d, "0" * 64)
out["wrong_tree"] = tree(d)
d = fresh("nosha")
out["nosha"] = run_helper("engine", eng, d)
out["short_sha"] = run_helper("engine", eng, fresh("short"), "abcd")
d = fresh("trunc")
raw = open(eng, "rb").read()
out["trunc"] = run_helper("engine", put(work, "tr/engine.tar.xz", raw[: len(raw) // 3]), d, sha256(EXE))
out["trunc_tree"] = tree(d)
d = fresh("absent")
out["absent"] = run_helper("engine", os.path.join(work, "nope.tar.xz"), d, sha256(EXE))
out["usage"] = run_helper()
out["usage2"] = run_helper("corpus", eng)
emit(out)
`)
    expect(r.ok[0]).toBe(0)
    expect(r.ok[1]).toContain("engine ready: _engine\\opencode-cli.exe (1,002 bytes, sha256 verified)")
    expect(r.ok_ascii, "输出必须是 ASCII").toBe(true)
    expect(r.ok_tree).toEqual(["_engine/LICENSE-OpenCode.txt", "_engine/opencode-cli.exe", "workbench/placeholder.txt"])
    expect(r.ok_sha).toBe(true)
    expect(r.wrong[0]).toBe(1)
    expect(r.wrong[1]).toContain("does not match the sha256 registered for this package")
    expect(r.wrong_tree, "哈希不符:正式名字下一个文件都不留,.part 也清掉").toEqual(["workbench/placeholder.txt"])
    expect(r.nosha[0], "没给哈希:连参数个数都不对,按用法错处理").toBe(2)
    expect(r.short_sha[0], "哈希不是 64 位十六进制:拒绝安装未经验证的引擎").toBe(1)
    expect(r.short_sha[1]).toContain("the engine is not installed unverified")
    expect(r.trunc[0]).toBe(1)
    expect(r.trunc_tree).toEqual(["workbench/placeholder.txt"])
    expect(r.absent[0]).toBe(1)
    expect(r.usage[0]).toBe(2)
    expect(r.usage2[0]).toBe(2)
  }, 120_000)

  pyTest("语料:解到 market-corpus.part,全解完、文件数够数才改名成 market-corpus;已有了就不动;条目名想跑到文件夹外面、数量太少、包被截断都拒绝并清干净", () => {
    const r = py(String.raw`
work = tempfile.mkdtemp(prefix="neko_extras_t_")
src = os.path.join(work, "src"); os.makedirs(src)
corpus = CORPUS(src)
out = {}
d = fresh("ok")
out["ok"] = run_helper("corpus", corpus, d)
files = tree(d)
out["ok_count"] = len([f for f in files if f.startswith("market-corpus/")])
out["ok_no_part"] = not os.path.exists(os.path.join(d, "market-corpus.part"))
out["ok_sample"] = open(os.path.join(d, "market-corpus/p/0007.md"), "rb").read() == b"x7"
out["ok_cjk"] = os.path.isfile(os.path.join(d, "market-corpus/p/\u8bf4\u660e.md"))
out["again"] = run_helper("corpus", corpus, d)
out["again_count"] = len([f for f in tree(d) if f.startswith("market-corpus/")])
# 工坊文件夹里已经有 market-corpus(哪怕是个空目录):不碰
d = fresh("existing"); os.makedirs(os.path.join(d, "market-corpus"))
put(d, "market-corpus/mine.txt", "keep me")
out["existing"] = run_helper("corpus", corpus, d)
out["existing_tree"] = tree(d)
# 上一次解到一半留下的 market-corpus.part:先清掉再解
d = fresh("stale"); put(d, "market-corpus.part/leftover/junk.txt", "junk")
out["stale"] = run_helper("corpus", corpus, d)
out["stale_ok"] = os.path.isfile(os.path.join(d, "market-corpus/p/0007.md")) and not os.path.exists(os.path.join(d, "market-corpus.part/junk"))
# 条目名想跑到文件夹外面 / 绝对路径:拒绝,一个文件都不落地
for i, name in enumerate(["market-corpus/../escaped.txt", "market-corpus/C:/abs.txt", "market-corpus/..\\up.txt", "/abs/root.txt", "market-corpus//double.txt"]):
    d = fresh("escape%d" % i)
    evil = xz_tar(os.path.join(src, "evil%d.tar.xz" % i), [("market-corpus/ok.txt", b"ok\n", 0o644), (name, b"evil\n", 0o644)])
    rc, text = run_helper("corpus", evil, d)
    out["escape%d" % i] = [rc, tree(d), os.path.exists(os.path.join(os.path.dirname(d), "escaped.txt"))]
out["escape_msg"] = run_helper("corpus", os.path.join(src, "evil0.tar.xz"), fresh("escape-msg"))[1]
# 数量太少(不到 1000 个):不是完整的语料,不认
d = fresh("few")
out["few"] = run_helper("corpus", CORPUS(src, 10), d)
out["few_tree"] = tree(d)
# 被截断 / 字节损坏:失败,不留 market-corpus 也不留 .part
d = fresh("trunc")
raw = open(corpus, "rb").read()
out["trunc"] = run_helper("corpus", put(work, "tr/corpus.tar.xz", raw[: int(len(raw) * 0.6)]), d)
out["trunc_tree"] = tree(d)
d = fresh("corrupt")
bad = bytearray(raw); bad[len(bad) // 2] ^= 0x5A
out["corrupt"] = run_helper("corpus", put(work, "co/corpus.tar.xz", bytes(bad)), d)
out["corrupt_tree"] = tree(d)
emit(out)
`)
    expect(r.ok[0]).toBe(0)
    expect(r.ok[1]).toContain("market corpus ready: 1,002 files")
    expect(r.ok_count).toBe(1002)
    expect(r.ok_no_part, "解完临时目录就不在了").toBe(true)
    expect(r.ok_sample).toBe(true)
    expect(r.ok_cjk, "中文文件名按原样落地").toBe(true)
    expect(r.again[0]).toBe(1)
    expect(r.again[1]).toContain("market-corpus is already there: it is left alone")
    expect(r.again_count).toBe(1002)
    expect(r.existing[0]).toBe(1)
    expect(r.existing_tree).toEqual(["market-corpus/mine.txt", "workbench/placeholder.txt"])
    expect(r.stale[0]).toBe(0)
    expect(r.stale_ok, "上一次解到一半的残留被替换").toBe(true)
    for (let i = 0; i < 5; i++) {
      expect(r["escape" + i][0], "escape" + i).toBe(1)
      expect(r["escape" + i][1], "escape" + i + " 一个文件都不落地").toEqual(["workbench/placeholder.txt"])
      expect(r["escape" + i][2], "escape" + i + " 文件夹外面没有多出文件").toBe(false)
    }
    expect(r.escape_msg).toContain("unexpected entry name in the archive")
    expect(r.few[0]).toBe(1)
    expect(r.few[1]).toContain("holds only 11 files")
    expect(r.few_tree).toEqual(["workbench/placeholder.txt"])
    expect(r.trunc[0]).toBe(1)
    expect(r.trunc_tree).toEqual(["workbench/placeholder.txt"])
    expect(r.corrupt[0]).toBe(1)
    expect(r.corrupt[1]).toContain("Corrupt input data")
    expect(r.corrupt_tree).toEqual(["workbench/placeholder.txt"])
  }, 180_000)

  pyTest("升级:老语料里的 plugin-forge 与随包钉版不同时,只重放这一个目录、更新 corpus.lock 里的 forge 条目;别的语料目录与锁里别的条目原样不动;核不过就不动旧的", () => {
    const r = py(String.raw`
work = tempfile.mkdtemp(prefix="neko_extras_t_")
src = os.path.join(work, "src"); os.makedirs(src)
def lock_bytes(fe):
    return json.dumps({"schema": 2, "entries": {"plugin-forge": fe, "p": {"files": 1000, "vendored": True}}}, ensure_ascii=False, indent=2).encode("utf-8")
old_fe = {"commit": "1" * 40, "computedHash": "a" * 64, "files": 1}
old_members = [("market-corpus/p/%04d.md" % i, b"old", 0o644) for i in range(1000)] + [
    ("market-corpus/other/keep.txt", b"keep me\n", 0o644),
    ("market-corpus/plugin-forge/src/old.py", b"old\n", 0o644),
    ("market-corpus/corpus.lock.json", lock_bytes(old_fe), 0o644)]
old = xz_tar(os.path.join(src, "old.tar.xz"), old_members, mode="w|")
forge_files = {"new_%02d.py" % i: ("new %d\n" % i).encode() for i in range(60)}
forge_files["README"] = b"plugin-forge\n"
forge_files["docs/\u8bf4\u660e.md"] = b"cjk\n"
h = hashlib.sha256()
for rel in sorted(forge_files, key=lambda s: s.encode("utf-8")):
    h.update((sha256(forge_files[rel]) + " " + rel + "\n").encode("utf-8"))
new_hash = h.hexdigest()
new_fe = {"commit": "2" * 40, "computedHash": new_hash, "files": len(forge_files)}
new_members = ([("market-corpus/p/%04d.md" % i, b"new", 0o644) for i in range(1000)] + [
    ("market-corpus/other/keep.txt", b"CHANGED\n", 0o644),
    ("market-corpus/corpus.lock.json", lock_bytes(new_fe), 0o644)]
    + [("market-corpus/plugin-forge/src/" + k, v, 0o644) for k, v in sorted(forge_files.items())])
new = xz_tar(os.path.join(src, "new.tar.xz"), new_members, mode="w|")
out = {"new_hash": new_hash, "new_fe": new_fe}
# 老安装:普通解语料(不写标记文件,和老安装器装出来的一样),再把本地锁里别的条目改成比包里「新」的样子
d = fresh("upgrade")
out["lay"] = run_helper("corpus", old, d)
lp = os.path.join(d, "market-corpus/corpus.lock.json")
lock = json.load(open(lp, encoding="utf-8"))
lock["entries"]["p"]["files"] = 9999
lock["entries"]["local-extra"] = {"files": 1}
open(lp, "w", encoding="utf-8").write(json.dumps(lock, ensure_ascii=False, indent=2) + "\n")
out["up"] = run_helper("forge", new, d, new_hash)
marker_path = os.path.join(d, "market-corpus/plugin-forge/.neko-bundled")
out["marker"] = open(marker_path, encoding="ascii").read()
out["marker_raw_hex"] = open(marker_path, "rb").read().hex()
# K28:install.cmd 用 findstr /X 整行匹配标记文件;Windows 的 findstr /X 对 LF-only 文件匹配失败
out["marker_findstr_rc"] = None
if sys.platform == "win32":
    out["marker_findstr_rc"] = subprocess.run(["findstr", "/X", "/C:" + new_hash, os.path.normpath(marker_path)], capture_output=True).returncode
    lf_path = os.path.join(d, "lf-only-marker.txt")
    with open(lf_path, "wb") as f:
        f.write((new_hash + "\n").encode("ascii"))
    out["lf_findstr_rc"] = subprocess.run(["findstr", "/X", "/C:" + new_hash, lf_path], capture_output=True).returncode
    os.remove(lf_path)
out["forge_files"] = tree(os.path.join(d, "market-corpus/plugin-forge"))
out["other_keep"] = open(os.path.join(d, "market-corpus/other/keep.txt"), encoding="utf-8").read()
out["p_sample"] = open(os.path.join(d, "market-corpus/p/0000.md"), encoding="utf-8").read()
lock2 = json.load(open(lp, encoding="utf-8"))
out["lock_forge"] = lock2["entries"]["plugin-forge"]
out["lock_p"] = lock2["entries"]["p"]
out["lock_extra"] = lock2["entries"].get("local-extra")
out["lock_entries"] = sorted(lock2["entries"].keys())
out["no_part"] = not os.path.exists(os.path.join(d, "market-corpus/plugin-forge.part"))
out["no_lock_part"] = not os.path.exists(lp + ".part")
import unpack_xz as ux
out["rehash"] = list(ux.tree_hash(os.path.join(d, "market-corpus/plugin-forge/src")))
# 树哈希对不上:旧目录、旧锁、没有标记,一个都不动
d2 = fresh("bad")
run_helper("corpus", old, d2)
out["bad"] = run_helper("forge", new, d2, "0" * 64)
out["bad_forge"] = tree(os.path.join(d2, "market-corpus/plugin-forge"))
out["bad_marker"] = os.path.exists(os.path.join(d2, "market-corpus/plugin-forge/.neko-bundled"))
out["bad_lock"] = json.load(open(os.path.join(d2, "market-corpus/corpus.lock.json"), encoding="utf-8"))["entries"]["plugin-forge"]
out["bad_no_part"] = not os.path.exists(os.path.join(d2, "market-corpus/plugin-forge.part"))
out["short"] = run_helper("forge", new, d2, "abc")
# 本地锁是坏的:拒绝,旧目录保持
d3 = fresh("badlock")
run_helper("corpus", old, d3)
put(d3, "market-corpus/corpus.lock.json", "{not json")
out["badlock"] = run_helper("forge", new, d3, new_hash)
out["badlock_forge"] = tree(os.path.join(d3, "market-corpus/plugin-forge"))
# 包里没有 corpus.lock.json:拒绝(没有锁可更新,不能让沙箱继续报冲突)
nolock_members = [m for m in new_members if not m[0].endswith("corpus.lock.json")]
nolock = xz_tar(os.path.join(src, "nolock.tar.xz"), nolock_members, mode="w|")
d4 = fresh("nolock")
run_helper("corpus", old, d4)
out["nolock"] = run_helper("forge", nolock, d4, new_hash)
out["nolock_forge"] = tree(os.path.join(d4, "market-corpus/plugin-forge"))
emit(out)
`)
    expect(r.lay[0]).toBe(0)
    expect(r.up[0], r.up[1]).toBe(0)
    expect(r.up[1]).toContain("plugin-forge ready: 62 files (tree sha256 verified)")
    expect(r.marker.trim(), "新目录下写标记文件,内容是树哈希").toBe(r.new_hash)
    // K28:标记文件必须是 CRLF(install.cmd 的 findstr /X 整行匹配才认);LF-only 的会匹配失败导致每次安装都重放 forge
    expect(r.marker_raw_hex, "标记文件应以 CRLF 结尾").toBe(Buffer.from(r.new_hash + "\r\n", "ascii").toString("hex"))
    if (r.marker_findstr_rc !== null) {
      expect(r.marker_findstr_rc, "findstr /X 应能匹配 forge 写出的标记文件").toBe(0)
      expect(r.lf_findstr_rc, "前提:Windows findstr /X 对 LF-only 文件返回非 0").not.toBe(0)
    }
    expect(r.forge_files).toContain(".neko-bundled")
    expect(r.forge_files).toContain("src/new_59.py")
    expect(r.forge_files).toContain("src/docs/说明.md")
    expect(r.forge_files).not.toContain("src/old.py")
    expect(r.other_keep, "别的语料目录原样不动(即使新包里的那份内容不同)").toBe("keep me\n")
    expect(r.p_sample).toBe("old")
    expect(r.lock_forge).toEqual(r.new_fe)
    expect(r.lock_p.files, "锁里别的条目保留本地那份").toBe(9999)
    expect(r.lock_extra).toEqual({ files: 1 })
    expect(r.lock_entries).toEqual(["local-extra", "p", "plugin-forge"])
    expect(r.no_part).toBe(true)
    expect(r.no_lock_part, "锁的临时文件不留在语料目录里").toBe(true)
    expect(r.rehash, "标记文件不算进树哈希").toEqual([r.new_hash, 62])
    expect(r.bad[0]).toBe(1)
    expect(r.bad[1]).toContain("tree hash mismatch after unpacking")
    expect(r.bad_forge).toEqual(["src/old.py"])
    expect(r.bad_marker).toBe(false)
    expect(r.bad_lock).toEqual({ commit: "1".repeat(40), computedHash: "a".repeat(64), files: 1 })
    expect(r.bad_no_part).toBe(true)
    expect(r.short[0]).toBe(1)
    expect(r.short[1]).toContain("tree hash of plugin-forge was not given")
    expect(r.badlock[0]).toBe(1)
    expect(r.badlock[1]).toContain("local corpus lock cannot be read")
    expect(r.badlock_forge).toEqual(["src/old.py"])
    expect(r.nolock[0]).toBe(1)
    expect(r.nolock[1]).toContain("corpus lock (market-corpus/corpus.lock.json) is missing")
    expect(r.nolock_forge).toEqual(["src/old.py"])
  }, 180_000)

  pyTest("tree_hash 与 corpus-lock.cjs 的 treeHash 同一口径:忽略标记文件、跳过目录与超限文件;扩展名大小写、无扩展名的许可文件、中文路径都对得上", () => {
    const dir = mkdtempSync(join(tmpdir(), "neko_forge_hash_"))
    try {
      const files: Record<string, string | Buffer> = {
        "src/a.py": "print(1)\n",
        "src/B.MD": "upper ext\n",
        "README": "readme\n",
        "license-mit": "mit\n",
        "LICENSE": "lic\n",
        ".gitignore": "ignored ext\n",
        "node_modules/x.js": "skip dir\n",
        ".github/ci.yml": "skip dir\n",
        "dist/b.js": "skip dir\n",
        "docs/说明.md": "中文\n",
        "src/x.tsx": "tsx\n",
        "src/big.txt": Buffer.alloc(1500 * 1024 + 1, 0x61),
        "src/exact.txt": Buffer.alloc(1500 * 1024, 0x62),
        ".neko-bundled": "a".repeat(64) + "\n",
      }
      for (const [rel, body] of Object.entries(files)) {
        const p = join(dir, ...rel.split("/"))
        mkdirSync(dirname(p), { recursive: true })
        writeFileSync(p, body)
      }
      const want = locklib.treeHash(dir)
      const r = py(`import unpack_xz as ux\nemit(dict(zip(("hash", "files"), ux.tree_hash(${JSON.stringify(dir)}))))`)
      expect(r.files).toBe(8)
      expect(r.files).toBe(want.files)
      expect(r.hash).toBe(want.computedHash)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)
})
