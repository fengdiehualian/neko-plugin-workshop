import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// Linux 首装包的组装与复核:workbench/build_linux.py 与 tools/check_linux_package.py。
//
// 这两个脚本真正的流程(下载运行时、装 _site、跑随包二进制)只能在 Linux 上跑,这里测的是不依赖平台的那部分逻辑:
// 模式位规则、出包口径的读取、解包防穿越、写出来的 tar 是不是说好的样子、出厂检查与复核抓不抓得到问题。
// 单独拎出来测的理由:这些规则错了,真机上只会表现为一句「没过出厂检查」,看不出是哪一条规则错了。
//
// 被测的是 Python,测试写在 bun 里:每个用例把一小段 Python 送给解释器(走 stdin,避开 Windows 命令行的引号转义),
// 约定输出一行「##JSON## + JSON」,断言在 TS 这边做。
// 解释器:环境变量 WB_TEST_PYTHON → PATH 上的 python3 / python,要 3.8 以上(与 build_linux.py 的下限一致)。
// 找不到时用例直接判失败;只有同时设了 WB_TEST_ALLOW_SKIP=1 才跳过(跳过不算通过)。
// 要建符号链接的断言只在 POSIX 上做(Windows 上建符号链接要特权):假包里的 _py/bin/python3 在 Windows 上是一个普通文件,
// 符号链接条目的规则改用「手搓条目」的方式测。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")
const POSIX = process.platform !== "win32"

// ---------------------------------------------------------------- 解释器

function checkPython(py: string): { path: string; why: string } {
  const r = spawnSync(py, ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 3)"], { encoding: "utf8", windowsHide: true })
  if (r.status !== 0) return { path: "", why: `解释器 ${py} 跑不了,或者版本不到 3.8` }
  return { path: py, why: "" }
}

function resolvePython(): { path: string; why: string } {
  const envPy = String(process.env.WB_TEST_PYTHON || "").trim()
  if (envPy) {
    if (!existsSync(envPy)) return { path: "", why: `WB_TEST_PYTHON 指的文件不在:${envPy}` }
    return checkPython(envPy)
  }
  // CI 的 setup-python 两个名字都有;只有 python3 的发行版(ubuntu 桌面)也要找得到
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
const PY_ARGS = ["-I", "-B"]              // -B 不写字节码:不在仓库的 workbench/__pycache__、tools/__pycache__ 里留 .pyc
const PY_ENV = { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" }

/** 跑一段 Python,取回它 emit() 的那个对象。Python 那边炸了,stderr(traceback)直接进报错信息。 */
function py(code: string, args: string[] = []): any {
  if (!PY.path) throw new Error("要跑这段 Python,先给它一个解释器:" + PY.why + "(设 WB_TEST_PYTHON,或把 python3 / python 加进 PATH)")
  const r = spawnSync(PY.path, [...PY_ARGS, "-", ROOT, ...args], {
    input: PRELUDE + "\n" + code, encoding: "utf8", env: PY_ENV, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  })
  const line = (r.stdout || "").split(/\r?\n/).filter((l) => l.startsWith("##JSON##")).pop()
  if (r.status !== 0 || !line) {
    throw new Error(`Python 片段没跑成(退出码 ${r.status}):\n${(r.stderr || "").slice(-2500)}\n${(r.stdout || "").slice(-800)}`)
  }
  return JSON.parse(line.slice("##JSON##".length))
}

const PRELUDE = String.raw`
import sys, os, io, json, copy, stat, shutil, tarfile, zipfile, hashlib, tempfile
sys.path.insert(0, ${JSON.stringify(join(ROOT, "tools"))})
sys.path.insert(0, ${JSON.stringify(join(ROOT, "workbench"))})
import build_linux as bl
import check_linux_package as chk
ROOT = sys.argv[1]
TOP = bl.TOP
def emit(obj):
    print("##JSON##" + json.dumps(obj, ensure_ascii=True, default=str))
def boom(fn):
    """跑一个「应该拒绝」的调用,返回它的人话;没拒绝就返回空串。"""
    try:
        fn()
        return ""
    except bl.BuildError as e:
        return str(e)
`

// 一棵最小的「合格」首装包目录 + 与之配套的登记假件。文件都很小:首装包独有的两条体积门槛在测试里调小
// (BUN_MIN 实际是 50MB,假 bun 只有 4 个字节)。许可文件的门槛不调小——假许可全文直接做成够大的(见 FILES)。
const FIXTURE = String.raw`
# 两条「首装包独有」的体积门槛在测试里调小(真实值是 200 字节与 50MB;假包里都是几字节的小文件)。
# 只在构造假包的这个进程里改,命令行测试另用撑到 50MB 的假 bun。
bl.BUN_MIN = 4
bl.START_SH_MIN = 18
EPOCH = 1704067200
NOTICES_NAME = bl.NOTICES_NAME
BT = chr(96)                                   # 反引号:声明文件(Markdown)里到处是它,而它写不进这段模板字符串
PAYLOAD_SRC = '''
REQUIRED = [
    ("wb-studio.mjs", 100), ("wb-agent-lib.mjs", 50), ("src/studio/config.mjs", 20),
    ("_zcode/node.exe", 500), ("_zcode/zcode.cjs", 300), ("_zcode/provider/zcode-builtin.json", 30),
    ("BUILD_INFO.json", 10),
]
FORBIDDEN = ["market-corpus/", "test/"]
NOT_PACKAGED = ["wb-studio.config.json"]
def verify(zip_path):
    allow_prefix = ("src/", "_zcode/", "wb-studio.mjs", "wb-agent-lib.mjs", "package.json", "start.sh",
                    "start.cmd", "BUILD_INFO.json", "workbench/fetch_corpus.cjs", "使用说明.txt")
    return []
'''
FILES = {
    "wb-studio.mjs": b"x" * 100, "wb-agent-lib.mjs": b"y" * 50,
    "package.json": b'{"name":"x","version":"1.2.85"}', "start.sh": b"#!/bin/sh\necho hi\n",
    "start.cmd": b"@echo off\r\n", "src/studio/config.mjs": b"z" * 20,
    "workbench/fetch_corpus.cjs": b"// c\n", "使用说明.txt": "说明\n".encode("utf-8"),
    "_bin/bun": b"BUN!", "_zcode/node": b"NODE!" * 120, "_zcode/zcode.cjs": b"CJS" * 100,
    "_zcode/provider/zcode-builtin.json": b'{"k": 1}' * 5, "_py/bin/python3.11": b"PY!",
    "_py/lib/libpython3.11.so.1.0": b"SO", "_site/pydantic/__init__.py": b"",
    # 许可声明那四份全文:内容是假的,体积按脚本的真实门槛做够(最小依次是 10,000 / 100,000 / 8,000 / 10,000 字节)。
    # 门槛不调小,是因为命令行测试里那个进程改不了模块常量,而它用的假包就是这里这一棵。真的那几份在登记用例里另核
    "_bin/LICENSE.md": b"# Bun LICENSE (fake)\n" + b"L" * 12_000, "_zcode/LICENSE": b"Node.js LICENSE (fake)\n" + b"L" * 120_000,
    "_zcode/LICENSE-APACHE-2.0.txt": b"Apache License (fake)\n" + b"L" * 9_000,
    "_py/lib/python3.11/LICENSE.txt": b"PSF LICENSE (fake)\n" + b"L" * 12_000,
}
# _py/lib 下名字像共享库的文件:一个认得出项目(Tcl),一个认不出(认不出的在 NOTICE 里只列文件名);
# 另有一个「不像共享库」的对照(CPython 自己的扩展模块)与一个符号链接(POSIX 上才建得起来),都不该进清单
SITE_LIBS = {"_py/lib/libtcl9.0.so": b"\x7fELF fake tcl\n", "_py/lib/libmystery9.so.1.0": b"\x7fELF fake unknown\n",
             "_py/lib/lib-dynload/_tkinter.cpython-311-x86_64-linux-gnu.so": b"\x7fELF fake ext\n"}
# 假的 _site:一个 dist-info,带 METADATA(PEP 639 的写法)、RECORD 与一份许可文件
PYDANTIC_META = ("Metadata-Version: 2.4\nName: pydantic\nVersion: 2.13.5\nLicense-Expression: MIT\n"
                 "License-File: LICENSE\nClassifier: Programming Language :: Python :: 3\n\nlong description\n")
def fact(top, rel):
    with open(os.path.join(top, *rel.split("/")), "rb") as f:
        b = f.read()
    return {"size": len(b), "sha256": hashlib.sha256(b).hexdigest()}
def put(top, rel, data):
    p = os.path.join(top, *rel.split("/"))
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode("utf-8"))
    return p
def make_site(top):
    d = "_site/pydantic-2.13.5.dist-info/"
    put(top, d + "METADATA", PYDANTIC_META)
    put(top, d + "RECORD", "pydantic/__init__.py,sha256=AAAA,0\n")
    put(top, d + "licenses/LICENSE", "MIT License (fake)\n")
def make_notices(top, zb=None):
    rows, _records = bl.site_license_rows(top)
    z = zb or {"nodeVersion": "v24.14.0", "agentVersion": "0.16.5", "files": [
        {"path": "zcode.cjs", "license": "Apache-2.0", "upstreamRepo": "https://example.invalid/zcode",
         "licenseSource": "https://example.invalid/zcode/LICENSE"}]}
    zi = bl.zcode_license_info(z)
    zi["license_file"], zi["license_source"] = "_zcode/LICENSE-APACHE-2.0.txt", "https://example.invalid/Apache-2.0.txt"
    text = bl.notices_markdown("1.2.85", "ab" * 20,
                               {"version": "1.4.2", "flavor": "baseline"}, {"version": "v24.14.0"},
                               {"version": "3.11.18+20261201"}, zi, rows, bl.py_shared_libs(top))
    put(top, NOTICES_NAME, text)
def make_tree(root, link=True):
    top = os.path.join(root, TOP)
    for rel, data in FILES.items():
        put(top, rel, data)
    for rel, data in SITE_LIBS.items():
        put(top, rel, data)
    if link and os.name == "posix":
        os.symlink("python3.11", os.path.join(top, "_py", "bin", "python3"))
        os.symlink("libtcl9.0.so", os.path.join(top, "_py", "lib", "libtcl.so"))     # 符号链接不算,它指向的那个文件才算
    else:
        put(top, "_py/bin/python3", b"PY!")
    make_site(top)
    make_notices(top)
    return top
def registries(top):
    def entry(path, version, archive, digest, member, *extra):
        d = {"path": path, "role": "runtime", "version": version, "url": "https://example.invalid/" + archive,
             "hash_source": "unit test", "archive": archive, "archive_size": 10, "archive_sha256": digest,
             "member": member}
        for x in extra:
            d.update(x)
        return d
    def lic(path, origin, source):
        # 许可全文的登记:包内路径、来源地址、字节数与 sha256(按包里那个假文件算),外加「从哪来」(bun 是仓库里的 file,其余是压缩包成员 member)
        return {"license": dict({"path": path, "source": source}, **fact(top, path), **origin)}
    bun = entry("_bin/bun", "1.4.2", "bun.zip", "a" * 64, "pkg/bun", fact(top, "_bin/bun"),
                lic("_bin/LICENSE.md", {"file": "workbench/licenses/bun-LICENSE.md"}, "https://example.invalid/bun/LICENSE.md"))
    node = entry("_zcode/node", "v24.14.0", "node.tar.gz", "b" * 64, "dist/bin/node", fact(top, "_zcode/node"),
                 lic("_zcode/LICENSE", {"member": "dist/LICENSE"}, "https://example.invalid/node.tar.gz"))
    py = entry("_py/", "3.11.18+20261201", "python.tar.gz", "c" * 64, "python/",
               {"probe": dict({"path": "_py/bin/python3.11"}, **fact(top, "_py/bin/python3.11"))},
               lic("_py/lib/python3.11/LICENSE.txt", {"member": "python/lib/python3.11/LICENSE.txt"},
                   "https://example.invalid/python.tar.gz"))
    zb = {"nodeVersion": "v24.14.0", "agentVersion": "0.16.5", "files": [
        {"path": "zcode.cjs", "upstream": "test", "hash_source": "test", "license": "Apache-2.0",
         "upstreamRepo": "https://example.invalid/zcode", "licenseSource": "https://example.invalid/zcode/LICENSE",
         **fact(top, "_zcode/zcode.cjs")},
        {"path": "provider/zcode-builtin.json", "upstream": "test", "hash_source": "test",
         **fact(top, "_zcode/provider/zcode-builtin.json")}]}
    apache = dict({"path": "_zcode/LICENSE-APACHE-2.0.txt", "file": "workbench/licenses/Apache-2.0.txt",
                   "source": "https://example.invalid/Apache-2.0.txt"}, **fact(top, "_zcode/LICENSE-APACHE-2.0.txt"))
    return {"files": [bun, node, py], "zcode": {"licenseFile": apache}}, zb
def build_info(bundle, zb, top):
    rt = {}
    for f in bundle["files"]:
        probe = f.get("probe") or f
        key = {"_bin/bun": "bun", "_zcode/node": "node", "_py/": "python"}[f["path"]]
        rt[key] = {"version": f["version"], "archive": f["archive"], "size": f["archive_size"],
                   "sha256": f["archive_sha256"], "file": probe["path"], "fileSize": probe["size"],
                   "fileSha256": probe["sha256"]}
    def lic(rel):
        return dict({"path": rel, "what": "test", "source": "unit test"}, **fact(top, rel))
    _rows, records = bl.site_license_rows(top)
    # 顺序照真实的构建:索引 → bun → node → zcode.cjs 的 Apache-2.0 全文 → Python
    b_lic, n_lic, p_lic = (f["license"]["path"] for f in bundle["files"])
    licenses = [lic(NOTICES_NAME), lic(b_lic), lic(n_lic), lic(bundle["zcode"]["licenseFile"]["path"]), lic(p_lic)]
    return bl.build_info_doc("v1.2.85", "ab" * 20, "1.2.85", "2024-01-01T00:00:00+0000", EPOCH, rt,
                             bl.site_versions(os.path.join(top, "_site")),
                             {"agentVersion": zb["agentVersion"], "nodeVersion": zb["nodeVersion"]},
                             licenses, records, bl.py_shared_libs(top))
def write_info(top, info):
    with open(os.path.join(top, "BUILD_INFO.json"), "w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(info, ensure_ascii=False, indent=1) + "\n")
def gates():
    g = bl.payload_gates(PAYLOAD_SRC)
    return {"allow": tuple(g["allow_prefix"]) + bl.EXTRA_ALLOW, "required": bl.linux_required(g["REQUIRED"]),
            "forbidden": bl.linux_forbidden(g["FORBIDDEN"]), "not_packaged": tuple(g["NOT_PACKAGED"]),
            "epoch": EPOCH}
def with_python_link(plan):
    """Windows 上建不了真符号链接(要特权):_py/bin/python3 这一条手搓成符号链接条目塞进条目表。
    POSIX 上 make_tree 已经建了真链接,plan_tar 读到的本来就是符号链接条目,这里什么都不做。
    (必查条目要求它是符号链接:所以哪边都不能留一个普通文件的条目。)"""
    name = TOP + "/_py/bin/python3"
    if any(i.name == name and i.issym() for i, _p in plan):
        return plan
    plan = [(i, p) for i, p in plan if i.name != name]
    info = tarfile.TarInfo(name)
    info.type, info.linkname = tarfile.SYMTYPE, "python3.11"
    info.mode, info.size, info.mtime = 0o777, 0, EPOCH
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    return sorted(plan + [(info, None)], key=lambda it: it[0].name)
def plan_of(stage):
    return with_python_link(bl.plan_tar(stage, EPOCH))
def fake_package(work, real_limits=False):
    """一棵合格的首装包目录 + 登记假件 + 打好的 tar.gz。
    real_limits:假 bun 撑到 50MB、假 start.sh 撑过 200 字节(稀疏/填充,不占多少磁盘)——
    给「不经上面那几行调小、按脚本真实门槛」的命令行测试用。"""
    stage = os.path.join(work, "stage")
    top = make_tree(stage)
    if real_limits:
        with open(os.path.join(top, "_bin", "bun"), "wb") as f:
            f.seek(50_000_000 - 1)
            f.write(b"\0")
        with open(os.path.join(top, "start.sh"), "wb") as f:
            f.write(b"#!/bin/sh\n# " + b"x" * 240 + b"\necho hi\n")
    bundle, zb = registries(top)
    write_info(top, build_info(bundle, zb, top))
    plan = plan_of(stage)
    tar = os.path.join(work, "pkg.tar.gz")
    bl.write_tar(plan, tar, EPOCH)
    kw = gates()
    kw["expect"] = bl.expected_hashes(bundle, zb)
    return stage, top, bundle, zb, plan, tar, kw
def dir_entry(name):
    return {"name": name, "type": "5", "kind": "dir", "mode": 0o755, "size": 0, "uid": 0, "gid": 0,
            "uname": "", "gname": "", "mtime": EPOCH, "linkname": "", "duplicate": False}
def file_entry(name, size=5):
    return dict(dir_entry(name), type="0", kind="file", mode=0o644, size=size)
`

const X755 = 0o755, X644 = 0o644, X777 = 0o777
const P = (rel: string) => "NEKOWorkshop/" + rel
const NOTICES = "LINUX-RUNTIMES-NOTICES.md"
const joined = (v: unknown) => (v as string[]).join("\n")

// ---------------------------------------------------------------- 不需要 Python 的:登记文件与 workflow

describe("来源登记 workbench/linux_bundle.json(钉死主会话查好的地址与哈希)", () => {
  const bundle = JSON.parse(read("workbench/linux_bundle.json"))
  const byPath = Object.fromEntries((bundle.files as any[]).map((f) => [f.path, f])) as Record<string, any>
  test("bun 1.4.2 的 baseline 版:地址、体积、压缩包哈希与主会话给的一致", () => {
    const bun = byPath["_bin/bun"]
    expect(bun.version).toBe("1.4.2")
    expect(bun.flavor, "必须是 baseline 版(兼容没有 AVX2 的老 CPU),不是普通版").toBe("baseline")
    expect(bun.url).toBe("https://github.com/oven-sh/bun/releases/download/bun-v1.4.2/bun-linux-x64-baseline.zip")
    expect(bun.archive_size).toBe(36646949)
    expect(bun.archive_sha256).toBe("c678040f14fe0440eb839d37cbd0ce4c051a32da72806ac97de6a6aab6bf728f")
    expect(bun.member, "压缩包内部路径(本机只读列出过条目)").toBe("bun-linux-x64-baseline/bun")
  })
  test("node v24.14.0:官方地址与 SHASUMS256.txt 里那一行的哈希", () => {
    const node = byPath["_zcode/node"]
    expect(node.version).toBe("v24.14.0")
    expect(node.url).toBe("https://nodejs.org/dist/v24.14.0/node-v24.14.0-linux-x64.tar.gz")
    expect(node.archive_sha256).toBe("dbf5b8665dec15e59e6359a517fefb47b23fdb9152d8def975b9bca3dfc6d355")
    expect(node.hash_source).toBe("https://nodejs.org/dist/v24.14.0/SHASUMS256.txt")
    expect(node.member).toBe("node-v24.14.0-linux-x64/bin/node")
  })
  test("Python:python-build-standalone 20261201 版的 install_only 包", () => {
    const py = byPath["_py/"]
    expect(py.version).toBe("3.11.18+20261201")
    expect(py.url).toBe("https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.11.18%2B20261201-x86_64-unknown-linux-gnu-install_only.tar.gz")
    expect(py.archive_size).toBe(49285206)
    expect(py.archive_sha256).toBe("5d3be3d499b5b68b95f06e310a1d79fddaad5012b0b657f292e649bda355b749")
    expect(py.member).toBe("python/")
    expect(py.probe.path, "整个 python/ 目录没有单个文件可核,用解释器本身当指纹").toBe("_py/bin/python3.11")
  })
  test("三件都有文件级 size/sha256、https 地址与哈希出处;没有浮动地址", () => {
    for (const f of bundle.files as any[]) {
      for (const field of ["version", "url", "hash_source", "archive", "member", "archive_sha256", "archive_size"]) {
        expect(f[field], `${f.path} 缺 ${field}(只记哈希等于没记)`).toBeTruthy()
      }
      expect(f.url).toMatch(/^https:\/\//)
      expect(f.url, "浮动地址过几天就不再是同一个文件").not.toMatch(/latest/)
      expect(f.archive_sha256).toMatch(/^[0-9a-f]{64}$/)
      const probe = f.probe || f
      expect(probe.sha256, `${f.path} 的文件级哈希`).toMatch(/^[0-9a-f]{64}$/)
      expect(probe.size).toBeGreaterThan(1_000_000)
    }
    expect(bundle.platform).toBe("linux-x64")
  })
  test("zcode 两件写明从哪个 Windows 安装包里取、对哪份登记", () => {
    expect(bundle.zcode.asset).toBe("N.E.K.O.PluginWorkshop-Setup.exe")
    expect(bundle.zcode.repo, "与 publish_release.py 的 GH 一致").toBe("fengdiehualian/neko-plugin-workshop")
    expect(bundle.zcode.registry).toBe("workbench/zcode_bundle.json")
  })
  test("许可声明(发布前的硬条件):bun 的上游 LICENSE.md 入库并登记哈希与来源;node / Python 的许可全文登记为压缩包成员", () => {
    const bun = byPath["_bin/bun"].license, node = byPath["_zcode/node"].license, py = byPath["_py/"].license
    // 布局由主会话定,三份全文在包里的路径是定死的
    expect([bun.path, node.path, py.path]).toEqual(["_bin/LICENSE.md", "_zcode/LICENSE", "_py/lib/python3.11/LICENSE.txt"])
    expect(bun.file).toBe("workbench/licenses/bun-LICENSE.md")
    expect(bun.source).toBe("https://raw.githubusercontent.com/oven-sh/bun/main/LICENSE.md")
    expect(bun.size).toBe(17006)
    expect(bun.sha256).toMatch(/^[0-9a-f]{64}$/)
    // 仓库里那一份要真的在、真的对得上登记。登记的是上游原文的 LF 字节;构建在 Linux 上跑,读到的就是仓库里的那一份。
    // Windows 上 core.autocrlf=true 可能把检出的文本换成 CRLF:所以有 CR 时先归一成 LF 再比(归一后仍不对,才是真的不对)
    const file = readFileSync(join(ROOT, bun.file))
    const lf = Buffer.from(file.toString("latin1").replace(/\r\n/g, "\n"), "latin1")
    expect(file.length).toBe(bun.size + (file.length - lf.length))
    expect(createHash("sha256").update(lf).digest("hex"), "与登记的 sha256 不一致").toBe(bun.sha256)
    expect(lf.toString("latin1").slice(0, 23), "是 Bun 的 LICENSE.md,不是别的文件").toBe("Bun itself is MIT-licen")
    expect(lf.toString("latin1"), "LGPL 要求的重链接说明就在这份文件里,必须原样带").toContain("LGPL")
    for (const [name, lic, member] of [["node", node, "node-v24.14.0-linux-x64/LICENSE"], ["python", py, "python/lib/python3.11/LICENSE.txt"]] as const) {
      expect(lic.member, name + " 的许可全文是压缩包里的成员").toBe(member)
      expect(lic.size).toBeGreaterThan(10_000)
      expect(lic.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(lic.source).toMatch(/^https:\/\//)
    }
    expect(node.size).toBe(156926)
    expect(py.size).toBe(13936)
    expect(bundle.notices.path).toBe("LINUX-RUNTIMES-NOTICES.md")
  })
  test("zcode.cjs 的 Apache-2.0 全文随包:官方原文入库并登记哈希与来源,放进 _zcode/LICENSE-APACHE-2.0.txt", () => {
    const ap = bundle.zcode.licenseFile
    expect(ap.path).toBe("_zcode/LICENSE-APACHE-2.0.txt")
    expect(ap.file).toBe("workbench/licenses/Apache-2.0.txt")
    expect(ap.source).toBe("https://www.apache.org/licenses/LICENSE-2.0.txt")
    expect(ap.size).toBe(11358)
    expect(ap.sha256).toBe("cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30")
    const file = readFileSync(join(ROOT, ap.file))
    // 同上:登记的是 LF 字节;检出若被换成 CRLF,先归一再比
    const lf = Buffer.from(file.toString("latin1").replace(/\r\n/g, "\n"), "latin1")
    expect(file.length).toBe(ap.size + (file.length - lf.length))
    expect(createHash("sha256").update(lf).digest("hex"), "与登记的 sha256 不一致").toBe(ap.sha256)
    expect(lf.toString("latin1"), "是 Apache-2.0 的原文").toContain("Apache License")
    expect(lf.toString("latin1"), "是 Apache-2.0 的原文(第 2 版)").toContain("Version 2.0, January 2004")
    // 声明文件里 zcode.cjs 那一行要写的两样东西在 zcode_bundle.json 里都登记着(不凭记忆写)
    const zb = JSON.parse(read("workbench/zcode_bundle.json"))
    const zc = (zb.files as any[]).find((f) => f.path === "zcode.cjs")
    expect(zc.license).toBe("Apache-2.0")
    expect(zc.upstreamRepo).toBe("https://github.com/zai-org/ZCode")
    expect(zb.agentVersion).toBeTruthy()
  })
})

describe("版本清单 workbench/requirements-linux.txt", () => {
  const lines = read("workbench/requirements-linux.txt").split(/\r?\n/)
    .map((l) => l.split("#", 1)[0].trim()).filter(Boolean)
  const pinned: Record<string, string> = {}
  const plain: string[] = []
  for (const l of lines) {
    const m = l.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?:==(\S+))?$/)
    expect(m, "只允许「名字==版本」或光写「名字」:" + l).not.toBeNull()
    if (m![2]) pinned[m![1]] = m![2]
    else plain.push(m![1])
  }
  test("钉死的 9 个与 Windows 实例里的版本一致", () => {
    expect(pinned).toEqual({
      "annotated-doc": "0.0.5", "certifi": "2026.7.22", "fastapi": "0.141.1", "h11": "0.16.0",
      "httpcore": "1.0.9", "httpx": "0.28.1", "ormsgpack": "1.12.2", "packaging": "26.3", "pydantic": "2.13.5",
    })
  })
  test("不钉的 10 个正是规格列出的那些;zmq 第一版不带", () => {
    expect([...plain].sort()).toEqual([
      "annotated-types", "anyio", "idna", "orjson", "psutil", "pydantic-core",
      "sniffio", "starlette", "typing-extensions", "typing-inspection",
    ])
    expect(lines.some((l) => /zmq/i.test(l)), "zmq 在 Windows 实例里版本号是 0.0.0、来路不明").toBe(false)
  })
  test("首行声明 UTF-8:注释是中文,pip 按本地编码解会乱码", () => {
    expect(read("workbench/requirements-linux.txt").split(/\r?\n/)[0]).toContain("coding: utf-8")
  })
})

describe("workflow .github/workflows/linux-package.yml", () => {
  const yml = read(".github/workflows/linux-package.yml")
  /** run: | 块里的每一行(这些内容会原样交给 shell) */
  const runBlockLines = (): string[] => {
    const out: string[] = []
    let keyIndent = -1
    for (const raw of yml.split(/\r?\n/)) {
      const indent = raw.length - raw.trimStart().length
      if (keyIndent >= 0) {
        if (raw.trim() === "" || indent > keyIndent) { out.push(raw); continue }
        keyIndent = -1
      }
      if (/^\s*run:\s*\|/.test(raw)) keyIndent = indent
    }
    return out
  }
  test("触发入口只有手动触发(发版用):推分支、推标签都不自动跑;权限只给读", () => {
    // 2026-12-06 迭代期临时加过「推到 linux-pkg 分支就自动跑」(功能分支上点不到手动触发),合并回 main 之前已删掉。
    // 不做成推标签自动跑:包里的 zcode 两件取自已发布的 Windows 安装包,要等发布完成之后再触发
    expect(yml).toMatch(/^on:\s*\n\s+workflow_dispatch:/m)
    expect(yml).not.toMatch(/^\s*(push|pull_request|schedule):/m)
    expect(yml).not.toMatch(/linux-pkg/)
    expect(yml).toMatch(/\n\s+ref:\s*\n/)
    expect(yml).toMatch(/^permissions:\s*\n\s+contents: read\s*$/m)
  })
  test("zcode_release 的默认值是 latest(不写死某个版本);ref 留空时取触发的那个提交", () => {
    // 评审 M1:写死 v1.2.84 的话,它还没发的那几天按默认值跑就是白等一轮 404;之后它也不是「最新」
    expect(yml).toMatch(/zcode_release:\s*\n(?:\s+[^\n]*\n)*?\s+default: "latest"/)
    expect(yml).not.toMatch(/default:\s*"v\d+\.\d+\.\d+"/)
    expect(yml).toMatch(/ref:\s*\n(?:\s+[^\n]*\n)*?\s+default: ""/)
    expect(yml).toMatch(/PKG_REF:\s*\$\{\{ inputs\.ref \|\| github\.sha \}\}/)
    expect(yml).toMatch(/ZCODE_RELEASE:\s*\$\{\{ inputs\.zcode_release \|\| 'latest' \}\}/)
    expect(yml).toMatch(/ref:\s*\$\{\{ inputs\.ref \|\| github\.sha \}\}/)
  })
  test("步骤齐全:取源码 → cabextract → 组装 → 复核 → 冒烟 → SHA256SUMS-linux.txt → 上传", () => {
    // 只在 steps: 之后找:文件头部的注释里也提到了这些名字,不能拿注释当步骤
    const steps = yml.slice(yml.indexOf("steps:"))
    for (const s of ["actions/checkout@v4", "apt-get install -y cabextract", "workbench/build_linux.py",
                     "tools/check_linux_package.py", "--smoke", "sha256sum", "actions/upload-artifact@v4", "SHA256SUMS-linux.txt"]) {
      expect(steps, "缺:" + s).toContain(s)
    }
    const at = (s: string) => steps.indexOf(s)
    expect(at("apt-get install -y cabextract")).toBeGreaterThanOrEqual(0)
    expect(at("apt-get install -y cabextract")).toBeLessThan(at("workbench/build_linux.py"))
    expect(at("workbench/build_linux.py")).toBeLessThan(at("tools/check_linux_package.py"))
    expect(at("tools/check_linux_package.py")).toBeLessThan(at("--smoke"))
    expect(at("--smoke")).toBeLessThan(at("sha256sum"))
    expect(at("sha256sum")).toBeLessThan(at("actions/upload-artifact@v4"))
    expect(yml).toMatch(/runs-on:\s*ubuntu-latest/)
    // 校验和文件直接叫发布时的资产名(评审 L1):发布流程不必再手工改名
    expect(yml).toMatch(/SUMS_NAME:\s*SHA256SUMS-linux\.txt/)
    expect(yml).not.toMatch(/^\s*[^\n]*\sSHA256SUMS\s*$/m)   // 不再有一个光叫 SHA256SUMS 的东西
  })
  test("产物上传:成功时 artifact 名不变;复核或冒烟一红也传一份排障用,名字带 FAILED(评审 M7)", () => {
    const block = (name: string) => {
      const m = yml.match(new RegExp("if: (\\w+)\\(\\)\\s*\\n\\s+uses: actions/upload-artifact@v4\\s*\\n\\s+with:\\s*\\n\\s+name: " + name + "\\s*\\n([\\s\\S]*?)(?=\\n\\s+- name:|$)"))
      return m ? { cond: m[1], body: m[2] } : null
    }
    const ok = block("N\\.E\\.K\\.O\\.PluginWorkshop-linux-x64"), bad = block("N\\.E\\.K\\.O\\.PluginWorkshop-linux-x64-FAILED")
    expect(ok, "成功时的上传步骤").not.toBeNull()
    expect(ok!.cond).toBe("success")
    for (const p of ["build/N.E.K.O.PluginWorkshop-linux-x64.tar.gz", "build/SHA256SUMS-linux.txt", "build/linux-package-check.json"]) {
      expect(ok!.body, "成功的 artifact 里要有:" + p).toContain(p)
    }
    expect(ok!.body).toContain("if-no-files-found: error")
    expect(bad, "失败时的上传步骤").not.toBeNull()
    expect(bad!.cond).toBe("failure")
    for (const p of ["build/N.E.K.O.PluginWorkshop-linux-x64.tar.gz", "build/linux-package-check.json"]) {
      expect(bad!.body, "排障用的 artifact 里要有:" + p).toContain(p)
    }
    expect(bad!.body, "组装本身失败时没有 tar.gz,这一步不该再把 job 拖红").toContain("if-no-files-found: ignore")
  })
  test("显式 bash(带 pipefail,管道里前面的失败不会被盖掉);输入经 env 传,不内插进命令行;不留令牌", () => {
    expect(yml).toMatch(/^\s+shell: bash\s*$/m)
    // 触发这次运行的提交号、手动填的输入都是外部文本:拼进 shell 命令就是把注入面留给能触发它的人
    expect(runBlockLines().filter((l) => l.includes("${{")), "run: 块里直接内插了 ${{ }}").toEqual([])
    expect(yml).toMatch(/--ref "\$PKG_REF"/)
    expect(yml).toMatch(/--zcode-release "\$ZCODE_RELEASE"/)
    expect(yml).toMatch(/persist-credentials:\s*false/)
  })
})

describe("打包口径:WP3 的文件该不该进安装包", () => {
  const attrs = read(".gitattributes")
  test("tools/、test/、.github/ 整目录都是开发件,已有的两行口径把它们挡在外面(前导 / 锚定仓库根,不误伤 packs 下的 .github)", () => {
    for (const line of ["/tools export-ignore", "/tools/** export-ignore", "/test export-ignore", "/test/** export-ignore",
                        "/.github export-ignore", "/.github/** export-ignore"]) {
      expect(attrs.includes(line), ".gitattributes 缺排除行:" + line).toBe(true)
    }
  })
  test("workbench/ 下新增的三个发布工具要各有一行 export-ignore", () => {
    // workbench/ 不是整目录排除:只有逐个点名的那十几个文件不导出。这几行缺了,git archive 就会把发布工具
    // 带进载荷——Windows 那边 build_payload.py 的白名单闸、Linux 这边 build_linux.py 的白名单闸都会拒出包。
    // .gitattributes 归 WP2 改(WP3 不动它);这条用例红着,就是提醒还差这几行。
    const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const missing = ["workbench/build_linux.py", "workbench/linux_bundle.json", "workbench/requirements-linux.txt"]
      .filter((f) => !new RegExp("^" + escapeRe(f) + "\\s+export-ignore\\s*$", "m").test(attrs))
    expect(missing, ".gitattributes 缺这几行 export-ignore(请 WP2 补上):" + missing.join("、")).toEqual([])
    // bun 的许可全文与 Apache-2.0 全文随仓库带一份(官方包里没有):它们同样不能进载荷,否则两个出包脚本都拒出。
    // 要一行就把整个目录挡住的写法(workbench/licenses 或 workbench/licenses/,或目录与 /** 两行里的任一行):
    // 只点到其中一个文件不够—— licenses/ 下有两个文件;只写 dir/** 也不算(目录条目本身还会导出)
    expect(attrs, ".gitattributes 缺 export-ignore:workbench/licenses/(两份许可全文随仓库带,不进载荷;请 WP2 补上)")
      .toMatch(/^(workbench\/licenses\/?|workbench\/licenses\/\*\*)\s+export-ignore\s*$/m)
  })
  test("两个脚本不关证书校验、不把 token 拼进 URL、不写死本机路径", () => {
    for (const f of ["workbench/build_linux.py", "tools/check_linux_package.py"]) {
      const src = read(f).split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n")
      expect(src, f + " 关了证书校验").not.toMatch(/CERT_NONE|verify_mode\s*=\s*ssl|_create_unverified_context|sslVerify\s*=\s*false|InsecureRequest/)
      expect(src, f + " 把 token 拼进了 URL").not.toMatch(/access_token\s*=|\?token=/)
      expect(src, f + " 写死了本机路径").not.toMatch(/[Cc]:[\\/]{1,2}[Uu]sers[\\/]{1,2}[A-Za-z0-9_.-]+/)
    }
  })
  test("cabextract 先列清单再解包;复核脚本的用法与说明写明「解包要用 tar xzf」(评审 low)", () => {
    const build = read("workbench/build_linux.py")
    const at = (s: string) => build.indexOf(s)
    expect(at('["cabextract", "-l", setup_exe]'), "要先 cabextract -l").toBeGreaterThanOrEqual(0)
    expect(at('["cabextract", "-l", setup_exe]')).toBeLessThan(at('["cabextract", "-d", cab_dir, setup_exe]'))
    const check = read("tools/check_linux_package.py")
    expect(check).toContain("python -I -B tools/check_linux_package.py")
    expect(check, "解包必须用能保留符号链接的工具,文档里要写明").toContain("tar xzf")
    expect(build).toContain("tar xzf")
  })
})

// ---------------------------------------------------------------- 需要 Python 的:纯函数

describe("出包口径:从 build_payload.py 读四张表", () => {
  pyTest("真实的 build_payload.py:四张表都读得出,Linux 的必查表跟着它走", () => {
    const r = py(String.raw`
g = bl.payload_gates(open(os.path.join(ROOT, "workbench", "build_payload.py"), encoding="utf-8").read())
emit({"required": [list(x) for x in g["REQUIRED"]], "allow": list(g["allow_prefix"]),
      "forbidden": list(g["FORBIDDEN"]), "not_packaged": list(g["NOT_PACKAGED"]),
      "linux_required": [list(x) for x in bl.linux_required(g["REQUIRED"])]})
`)
    const req = new Map(r.required as [string, number][])
    expect(req.get("wb-studio.mjs"), "主入口的体积门槛(小于就是缺件或残件)").toBeGreaterThanOrEqual(100_000)
    expect(r.forbidden).toContain("market-corpus/")
    expect(r.not_packaged).toContain("wb-studio.config.json")
    for (const p of ["src/", "_zcode/", "wb-studio.mjs", "wb-agent-lib.mjs", "BUILD_INFO.json", "workbench/pull_skill_docs.cjs"]) {
      expect(r.allow, "白名单缺:" + p).toContain(p)
    }
    const lreq = new Map(r.linux_required as [string, number][])
    expect(lreq.get("_zcode/node"), "Linux 认 _zcode/node,体积门槛沿用 node.exe 的").toBe(req.get("_zcode/node.exe"))
    expect(lreq.has("_zcode/node.exe")).toBe(false)
    expect(lreq.get("start.sh")).toBe(200)
    expect(lreq.get("_bin/bun")).toBe(50_000_000)
  }, 60_000)

  pyTest("更新载荷的必查表里也有两份许可全文(issue #17):Linux 的必查表同一路径只留一条,下限取较大的那个", () => {
    const r = py(String.raw`
g = bl.payload_gates(open(os.path.join(ROOT, "workbench", "build_payload.py"), encoding="utf-8").read())
emit({"real": [list(x) for x in bl.linux_required(g["REQUIRED"])],
      # 载荷那边给的下限一个更大、一个更小:都该取较大的那个
      "synth": [list(x) for x in bl.linux_required([("_zcode/node.exe", 50_000_000), ("_zcode/LICENSE", 5_000_000), ("_zcode/LICENSE-APACHE-2.0.txt", 1)])]})
`)
    const count = (req: [string, number][], p: string) => req.filter(([x]) => x === p).length
    for (const p of ["_zcode/LICENSE", "_zcode/LICENSE-APACHE-2.0.txt"]) {
      // 两个来源都列了它(更新载荷的 REQUIRED 与首装包的 LICENSE_FILES):只该出现一次,不然缺一件会报两遍一样的话
      expect(count(r.real as [string, number][], p), p + " 在 Linux 的必查表里该恰好一条").toBe(1)
    }
    const syn = new Map(r.synth as [string, number][])
    expect(syn.get("_zcode/LICENSE"), "载荷那边给的下限更大就取大的").toBe(5_000_000)
    expect(syn.get("_zcode/LICENSE-APACHE-2.0.txt"), "LICENSE_FILES 的下限更大就取大的").toBe(8_000)
    expect(count(r.synth as [string, number][], "_zcode/LICENSE"), "合成的那棵也只留一条").toBe(1)
  }, 60_000)

  pyTest("合成的 build_payload 源码:白名单在模块级、带类型标注、放在函数里都读得到;读不懂就报错,不退回旧表", () => {
    const r = py(String.raw`
head = "FORBIDDEN = []\nNOT_PACKAGED = []\n"
g1 = bl.payload_gates(head + "allow_prefix = ('x/',)\nREQUIRED = [('a', 1)]\n")
g2 = bl.payload_gates(head + "allow_prefix: tuple = ('y/',)\nREQUIRED = [('a', 1)]\n")
g3 = bl.payload_gates(head + "REQUIRED = [('a', 1)]\ndef verify(z):\n    allow_prefix = ('z/',)\n    return []\n")
errs = {
  "computed": boom(lambda: bl.payload_gates(head + "REQUIRED = [('a', 1)]\nallow_prefix = tuple(x for x in ['a'])\n")),
  "missing": boom(lambda: bl.payload_gates(head + "allow_prefix = ()\n")),
  "shape": boom(lambda: bl.payload_gates("REQUIRED = ['a']\n" + head + "allow_prefix = ()\n")),
  "syntax": boom(lambda: bl.payload_gates("REQUIRED = [(\n")),
  "no_node": boom(lambda: bl.linux_required([("wb-studio.mjs", 1)])),
}
emit({"module_level": list(g1["allow_prefix"]), "annotated": list(g2["allow_prefix"]), "in_function": list(g3["allow_prefix"]),
      "required": list(g2["REQUIRED"]), "errs": errs})
`)
    expect(r.module_level).toEqual(["x/"])
    expect(r.annotated).toEqual(["y/"])
    expect(r.in_function).toEqual(["z/"])
    expect(r.required).toEqual([["a", 1]])
    expect(r.errs.computed).toContain("不是字面量")
    expect(r.errs.missing).toContain("找不到这些口径表:REQUIRED")
    expect(r.errs.shape).toContain("REQUIRED 不是")
    expect(r.errs.syntax).toContain("语法读不懂")
    expect(r.errs.no_node).toContain("找不到 _zcode/node.exe")
  }, 60_000)

  pyTest("白名单判定:文件按名字或目录前缀;目录要是名单路径的上级;空目录算名单之外", () => {
    const r = py(String.raw`
allow = ("src/", "_zcode/", "wb-studio.mjs", "workbench/fetch_corpus.cjs", "start.sh")
rows = [("wb-studio.mjs", "file"), ("wb-studio.mjsx", "file"), ("src", "dir"), ("src/studio", "dir"),
        ("src/a.mjs", "file"), ("srcfoo", "file"), ("srcfoo", "dir"), ("workbench", "dir"),
        ("workbench/other.py", "file"), ("workbench/fetch_corpus.cjs", "file"), ("", "dir"),
        ("_zcode/provider", "dir"), ("_zcode/provider/zcode-builtin.json", "file"), ("runtime", "dir"), ("start.sh", "link")]
emit([bl.allowed(rel, kind, allow) for rel, kind in rows])
`)
    // 与上面 rows 逐项对应
    expect(r).toEqual([true, false, true, true, true, false, false, true, false, true, true, true, true, false, true])
  }, 60_000)
})

describe("模式位与名字的安全规则", () => {
  pyTest("expected_mode:目录 0755、符号链接 0777、普通文件 0644,只有可执行文件 0755", () => {
    const r = py(String.raw`
rows = [("start.sh", "file"), ("start.cmd", "file"), ("_bin/bun", "file"), ("_bin/bun-old", "file"),
        ("_zcode/node", "file"), ("_zcode/zcode.cjs", "file"), ("_zcode/provider/zcode-builtin.json", "file"),
        ("_py/bin/python3.11", "file"), ("_py/bin/pip3", "file"), ("_py/bin/nested/x", "file"),
        ("_py/lib/libpython3.11.so.1.0", "file"), ("_py/lib/python3.11/base64.py", "file"),
        ("_site/pydantic_core/_pydantic_core.so", "file"), ("_py/bin", "dir"), ("src/studio", "dir"), ("", "dir"),
        ("_py/bin/python3", "link"), ("x", "link")]
emit({rel + "|" + kind: bl.expected_mode(rel, kind) for rel, kind in rows})
`)
    const want: Record<string, number> = {
      "start.sh|file": X755, "start.cmd|file": X644, "_bin/bun|file": X755, "_bin/bun-old|file": X644,
      "_zcode/node|file": X755, "_zcode/zcode.cjs|file": X644, "_zcode/provider/zcode-builtin.json|file": X644,
      "_py/bin/python3.11|file": X755, "_py/bin/pip3|file": X755, "_py/bin/nested/x|file": X644,
      "_py/lib/libpython3.11.so.1.0|file": X644, "_py/lib/python3.11/base64.py|file": X644,
      "_site/pydantic_core/_pydantic_core.so|file": X644, "_py/bin|dir": X755, "src/studio|dir": X755, "|dir": X755,
      "_py/bin/python3|link": X777, "x|link": X777,
    }
    expect(r).toEqual(want)
  }, 60_000)

  pyTest("条目名:相对、正斜杠、没有 ..;符号链接:相对且留在根目录内;顺着链接能落到真实条目", () => {
    const r = py(String.raw`
names_ok = ["a", "a/b", "a//b", "./a", "a/./b", "a/", "NEKOWorkshop/_py/bin/python3.11", "NEKOWorkshop/使用说明.txt"]
names_bad = ["", "/abs", "../x", "a/../b", "a\\b", "C:/x", "a\x00b", "a\nb", "..", "."]
links = [("top/bin/python3", "python3.11", "top"), ("top/bin/python3", "/usr/bin/python3", "top"),
         ("top/bin/x", "../../etc", "top"), ("top/a/b", "../c", "top"), ("top/a/b", "../../../top/c", "top"),
         ("top/link", "target", "top"), ("link", "target", ""), ("a/b", "../../x", ""), ("a/b", "c", ""),
         ("python/bin/y", "../../outside", "python")]
def entry(name, kind, link=""):
    return {"name": name, "type": "2" if kind == "link" else "0", "kind": kind, "mode": 0o644, "size": 1, "uid": 0,
            "gid": 0, "uname": "", "gname": "", "mtime": 0, "linkname": link, "duplicate": False}
entries = {"NEKOWorkshop/a/b": entry("NEKOWorkshop/a/b", "link", "c"),
           "NEKOWorkshop/a/c": entry("NEKOWorkshop/a/c", "link", "d"),
           "NEKOWorkshop/a/d": entry("NEKOWorkshop/a/d", "file"),
           "NEKOWorkshop/a/up": entry("NEKOWorkshop/a/up", "link", "../a/d"),
           "NEKOWorkshop/a/loop": entry("NEKOWorkshop/a/loop", "link", "loop2"),
           "NEKOWorkshop/a/loop2": entry("NEKOWorkshop/a/loop2", "link", "loop")}
emit({
  "ok": {n: bool(bl.check_arc_name(n)) for n in names_ok},
  "bad": {n: boom(lambda n=n: bl.check_arc_name(n)) for n in names_bad},
  "links": [bl.link_inside(a, l, root) for a, l, root in links],
  "resolve": {"chain": bl.resolve_link(entries, "NEKOWorkshop/a/b"),
              "up": bl.resolve_link(entries, "NEKOWorkshop/a/up"),
              "loop": bl.resolve_link(entries, "NEKOWorkshop/a/loop"),
              "dangling": bl.resolve_link(entries, "NEKOWorkshop/a/none")},
})
`)
    for (const n of Object.keys(r.ok)) expect(r.ok[n], "应当接受:" + JSON.stringify(n)).toBe(true)
    for (const n of Object.keys(r.bad)) expect(r.bad[n], "应当拒绝:" + JSON.stringify(n)).not.toBe("")
    expect(r.bad["/abs"]).toContain("不安全")
    expect(r.bad["../x"]).toContain("越界")
    expect(r.bad["a\\b"]).toContain("不安全")
    expect(r.bad["C:/x"]).toContain("不安全")
    expect(r.links).toEqual([true, false, false, true, false, true, true, false, true, false])
    expect(r.resolve.chain, "顺着两级链接落到真实文件").toBe("NEKOWorkshop/a/d")
    expect(r.resolve.up, "带 .. 的相对链接,解析后仍在包内").toBe("NEKOWorkshop/a/d")
    expect(r.resolve.loop, "自己绕自己的链接").toBeNull()
    expect(r.resolve.dangling).toBeNull()
  }, 60_000)
})

describe("冒烟目录:start.sh 的临时目录守卫", () => {
  pyTest("落在 /tmp、/var/tmp 或 $TMPDIR 之下要判出来(连符号链接过去的、恰好等于根的都算);$HOME 之下的默认位置不算", () => {
    // 「$TMPDIR 之下」的正负例必须放在固定临时根(/tmp、/var/tmp)之外,否则什么都没验到:
    // ubuntu 上 tempfile 就在 /tmp 里,「从 .. 出去的同级目录」(/tmp/别的)仍落在固定根之下,判出来是 True 才对——
    // 拿它当负例是夹具放错了地方,不是函数错了(ubuntu 首跑红的正是这一条;Windows 上 tempfile 在 %TEMP% 下,碰巧没露出来)。
    // 所以 POSIX 上这个根建在 $HOME 下(冒烟自己也解到那里),Windows 上仍用 %TEMP%;并让用例自己核对「这个根不在固定临时根之下」。
    const r = py(String.raw`
posix = os.name == "posix"
base = os.path.expanduser("~") if posix else None
tmp = tempfile.mkdtemp(prefix="neko_tmpdir_", dir=base)
root_link, link = "", ""
try:
    inside = os.path.join(tmp, "run-1")
    os.makedirs(inside)
    os.makedirs(os.path.join(tmp, "sub"))
    if posix:
        link = os.path.join(tmp, "via-link")            # 指进 tmp 里的一个链接:经它进去的路径也算在 tmp 之下
        os.symlink(inside, link)
        root_link = tmp + "-link"                       # 根自己是个链接:按它指向的真实目录算
        os.symlink(tmp, root_link)
    emit({
        "root": tmp,
        "fixed": [chk.under_temp(p) for p in ("/tmp", "/tmp/x", "/var/tmp/y",
                                             "/home/runner/work/_temp/neko-smoke/run-1",
                                             "/home/runner/neko-linux-smoke/run-1", "/tmpdir-lookalike/x")],
        "tmpdir": [chk.under_temp(p, t) for p, t in ((inside, tmp), (tmp, tmp + "/"),
                                                     (os.path.join(tmp, "..", "other"), tmp), (tmp + "x", tmp))],
        "tmpdir_more": [chk.under_temp(os.path.join(inside, "a", "b"), tmp),          # 更深一级
                        chk.under_temp(inside, os.path.join(tmp, "sub", ".."))],     # 根自己带着 ..:先归一再比
        # 夹具自检:不传 $TMPDIR 时这个根不算临时目录。若夹具又落回 /tmp 之下,上面两个正例就成了空验,这里先红
        "root_not_temp": chk.under_temp(tmp),
        "no_tmpdir": chk.under_temp("/opt/data"),
        "via_link": chk.under_temp(link, tmp) if posix else "skipped",
        "via_link_root": chk.under_temp(inside, root_link) if posix else "skipped",
        "dotdot_in_tmp": chk.under_temp("/tmp/a/../b") if posix else "skipped",      # 归一后是 /tmp/b:仍在 /tmp 之下
        "home_default": not chk.under_temp(os.path.join(os.path.expanduser("~"), "neko-linux-smoke"), os.environ.get("TMPDIR")),
    })
finally:
    shutil.rmtree(tmp, ignore_errors=True)
    if root_link and os.path.lexists(root_link):
        os.remove(root_link)
`)
    expect(r.root_not_temp, "夹具自检:这个根不在固定临时根之下,否则 $TMPDIR 的正例是空验的").toBe(false)
    expect(r.fixed).toEqual([true, true, true, false, false, false])
    expect(r.tmpdir, "$TMPDIR 之下(含恰好等于它)算;只共前缀名字的不算;从 .. 出去的同级目录不算").toEqual([true, true, false, false])
    expect(r.tmpdir_more, "更深一级算;根自己带 .. 也先归一再比").toEqual([true, true])
    expect(r.no_tmpdir).toBe(false)
    if (POSIX) {
      expect(r.via_link, "符号链接到临时目录里的路径也算").toBe(true)
      expect(r.via_link_root, "根本身是个符号链接:按它指向的真实目录算").toBe(true)
      expect(r.dotdot_in_tmp, "/tmp/a/../b 归一后是 /tmp/b,仍在 /tmp 之下:要判出来").toBe(true)
    } else {
      expect(r.via_link).toBe("skipped")
      expect(r.via_link_root).toBe("skipped")
      expect(r.dotdot_in_tmp).toBe("skipped")
    }
    expect(r.home_default, "默认的 $HOME/neko-linux-smoke 不能被判成临时目录").toBe(true)
  }, 60_000)
})

describe("冒烟(--smoke)里两个平台上都能验的部分", () => {
  pyTest("冒烟开头那一行与结果 JSON 里的 sha256 是真的哈希,不是字节数(ubuntu 首跑的日志里「sha256=」那一栏印的是字节数)", () => {
    const r = py(String.raw`
work = tempfile.mkdtemp(prefix="neko_smoke_")
try:
    p = os.path.join(work, "pkg.tar.gz")
    data = b"not really a tar.gz, just known bytes: " + bytes(range(256)) * 61
    with open(p, "wb") as f:
        f.write(data)
    facts = chk.package_facts(p)
    emit({"path": p, "facts": facts, "line": chk.smoke_object_line(facts),
          "sha256": hashlib.sha256(data).hexdigest(), "size": len(data),
          "stream_order": list(bl.sha256_stream(io.BytesIO(data))), "file_order": list(bl.sha256_file(p)),
          "file_facts": bl.file_facts(p)})
finally:
    shutil.rmtree(work, ignore_errors=True)
`)
    // bl.sha256_stream / sha256_file 返回 (哈希, 字节数),哈希在前:下面一切都以这一对顺序为前提,先钉住
    expect(r.stream_order).toEqual([r.sha256, r.size])
    expect(r.file_order).toEqual([r.sha256, r.size])
    expect(r.file_facts).toEqual({ size: r.size, sha256: r.sha256 })
    expect(r.facts).toEqual({ path: r.path, size: r.size, sha256: r.sha256 })
    expect(r.facts.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(r.facts.sha256, "接反了就会把字节数当成哈希").not.toBe(String(r.facts.size))
    expect(r.line).toBe("冒烟对象:" + r.path + "(" + Number(r.size).toLocaleString("en-US") + " 字节,sha256=" + r.sha256 + ")")
    expect(r.line, "那一栏不许再是字节数").not.toContain("sha256=" + r.size)
  }, 60_000)

  pyTest("两个脚本里每一处接 sha256_file() 的返回值都是「哈希在前、字节数在后」,冒烟只经 package_facts() 取哈希;文件里没有无效的反斜杠转义(Python 3.12 起每次运行都会刷一行 SyntaxWarning)", () => {
    const r = py(String.raw`
import ast, warnings
out = {"unpack": [], "escapes": [], "smoke_calls": None}
for rel in ("workbench/build_linux.py", "tools/check_linux_package.py"):
    path = os.path.join(ROOT, *rel.split("/"))
    with open(path, "rb") as f:
        src = f.read()
    text = src.decode("utf-8")
    with warnings.catch_warnings(record=True) as ws:
        warnings.simplefilter("always")
        compile(text, rel, "exec")            # 只编译,不执行、不写 .pyc:无效转义在这里报(3.11 及以前是 DeprecationWarning,之后是 SyntaxWarning)
    out["escapes"] += [rel + ": " + str(w.message) for w in ws
                       if issubclass(w.category, SyntaxWarning) or "invalid escape" in str(w.message).lower()]
    tree = ast.parse(text)
    for node in ast.walk(tree):
        # a, b = sha256_file(…):a 必须是「哈希名」,b 必须是「字节数名」(接反了不会报错,只会悄悄把字节数当哈希用)
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Call) and not node.value.keywords \
                and len(node.targets) == 1 and isinstance(node.targets[0], ast.Tuple) \
                and all(isinstance(e, ast.Name) for e in node.targets[0].elts):
            fn = node.value.func
            if (fn.attr if isinstance(fn, ast.Attribute) else getattr(fn, "id", "")) == "sha256_file":
                out["unpack"].append([rel, node.lineno, [e.id for e in node.targets[0].elts]])
        if isinstance(node, ast.FunctionDef) and node.name == "smoke":
            calls = {(n.func.attr if isinstance(n.func, ast.Attribute) else getattr(n.func, "id", ""))
                     for n in ast.walk(node) if isinstance(n, ast.Call)}
            out["smoke_calls"] = {"package_facts": "package_facts" in calls, "smoke_object_line": "smoke_object_line" in calls,
                                  "sha256_file": "sha256_file" in calls}
emit(out)
`)
    const HASH = ["h", "sha", "digest"], SIZE = ["n", "size"]
    expect(r.unpack.length, "两个脚本里这种解元组的地方本来有 6 处;一条都找不到说明这条用例自己失效了").toBeGreaterThanOrEqual(6)
    for (const [file, line, names] of r.unpack as [string, number, string[]][]) {
      expect(names, file + ":" + line).toHaveLength(2)
      expect(HASH, file + ":" + line + " 接 sha256_file() 的返回值,第一个名字应是哈希名(h / sha / digest),现在是「" + names[0] + "」:接反了?").toContain(names[0])
      expect(SIZE, file + ":" + line + " 的第二个名字应是字节数名(n / size),现在是「" + names[1] + "」").toContain(names[1])
    }
    expect(r.escapes, "文件里有无效的反斜杠转义(非原始字符串里的 \\T 之类)").toEqual([])
    expect(r.smoke_calls, "smoke() 只经 package_facts() 取身份、经 smoke_object_line() 打印,不自己解 sha256_file() 的元组")
      .toEqual({ package_facts: true, smoke_object_line: true, sha256_file: false })
  }, 60_000)
})

// ---------------------------------------------------------------- 需要 Python 的:解包防穿越、写 tar、出厂检查、复核

describe("解包防穿越(tar 与 zip)", () => {
  pyTest("良性包正常解出;越界的条目名、指向包外的链接、硬链接、管道一律拒绝,包外不落任何文件", () => {
    const r = py(String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_ext_")
posix = os.name == "posix"
def mk(name, members):
    p = os.path.join(work, name)
    with tarfile.open(p, "w", format=tarfile.GNU_FORMAT) as t:
        for kind, nm, data, mode, link in members:
            ti = tarfile.TarInfo(nm)
            ti.mode, ti.uid, ti.gid, ti.uname, ti.gname = mode, 1000, 1000, "runner", "runner"
            if kind == "dir":
                ti.type = tarfile.DIRTYPE
            elif kind == "file":
                ti.size = len(data)
                t.addfile(ti, io.BytesIO(data))
                continue
            elif kind == "link":
                ti.type = tarfile.SYMTYPE
                ti.linkname = link
            elif kind == "hard":
                ti.type = tarfile.LNKTYPE
                ti.linkname = link
            elif kind == "fifo":
                ti.type = tarfile.FIFOTYPE
            t.addfile(ti)
    return p
def try_untar(tar, dest, **kw):
    try:
        return bl.untar_all(tar, dest, **kw), ""
    except bl.BuildError as e:
        return None, str(e)
out = {}
try:
    members = [("file", "python/bin/python3.11", b"ELF", 0o775, ""), ("file", "python/lib/x.py", b"print(1)", 0o664, ""),
               ("dir", "python/share", b"", 0o755, "")]
    if posix:
        members.append(("link", "python/bin/python3", b"", 0o777, "python3.11"))
    d = os.path.join(work, "good_out")
    n, err = try_untar(mk("good.tar", members), d, strip_prefix="python/")
    exe, plain, lnk = os.path.join(d, "bin", "python3.11"), os.path.join(d, "lib", "x.py"), os.path.join(d, "bin", "python3")
    out["good"] = {"n": n, "err": err, "dirs": sorted(os.listdir(d)),
                   "content": open(exe, "rb").read() == b"ELF" and open(plain, "rb").read() == b"print(1)",
                   "mode_exe": oct(stat.S_IMODE(os.stat(exe).st_mode)) if posix else "n/a",
                   "mode_plain": oct(stat.S_IMODE(os.stat(plain).st_mode)) if posix else "n/a",
                   "link": (os.path.islink(lnk) and os.path.exists(lnk)
                            and os.path.basename(os.path.realpath(lnk)) == "python3.11") if posix else "skipped"}
    bad = {}
    for i, nm in enumerate(["../evil.txt", "/evil-abs.txt", "a/../../evil.txt", "C:/evil.txt", "a\\evil.txt", ".."]):
        d = os.path.join(work, "bad%d_out" % i)
        os.makedirs(d)
        bad[nm] = {"err": try_untar(mk("bad%d.tar" % i, [("file", nm, b"x", 0o644, "")]), d)[1], "left": os.listdir(d)}
    out["bad_names"] = bad
    lk = {}
    for i, (nm, target, prefix, inside) in enumerate([
            ("python/bin/x", "/etc/passwd", "python/", False),
            ("python/bin/y", "../../outside", "python/", False),
            ("x", "../outside", "", False),
            ("top/z", "../outside", "", True)]):
        if inside and not posix:
            continue
        d = os.path.join(work, "link%d_out" % i)
        n, err = try_untar(mk("link%d.tar" % i, [("link", nm, b"", 0o777, target)]), d, strip_prefix=prefix)
        lk[nm + " -> " + target] = {"err": err, "n": n, "left": os.listdir(d)}
    out["links"] = lk
    out["hard"] = try_untar(mk("hard.tar", [("file", "python/a", b"A", 0o644, ""),
                                            ("hard", "python/b", b"", 0o644, "python/a")]),
                            os.path.join(work, "hard_out"), strip_prefix="python/")[1]
    out["fifo"] = try_untar(mk("fifo.tar", [("fifo", "python/pipe", b"", 0o644, "")]),
                            os.path.join(work, "fifo_out"), strip_prefix="python/")[1]
    if posix:
        outside = os.path.join(work, "outside")
        os.makedirs(outside)
        d = os.path.join(work, "thru_out")
        os.makedirs(d)
        os.symlink(outside, os.path.join(d, "escape"))
        out["thru"] = {"err": try_untar(mk("thru.tar", [("file", "escape/evil.txt", b"x", 0o644, "")]), d)[1],
                       "leaked": os.path.exists(os.path.join(outside, "evil.txt"))}
    zp = os.path.join(work, "z.zip")
    with zipfile.ZipFile(zp, "w") as z:
        zi = zipfile.ZipInfo("pkg/bun")
        zi.external_attr = 0o755 << 16
        z.writestr(zi, b"BUN")
        zi = zipfile.ZipInfo("pkg/plain.txt")
        zi.external_attr = 0o644 << 16
        z.writestr(zi, b"p")
        z.writestr("../evil.txt", b"e")
    d = os.path.join(work, "zip_out")
    got = bl.unzip_into(zp, d, {"pkg/bun": "_bin/bun", "pkg/plain.txt": "plain.txt"})
    out["zip"] = {"got": got, "content": open(os.path.join(d, "_bin", "bun"), "rb").read() == b"BUN",
                  "mode": oct(stat.S_IMODE(os.stat(os.path.join(d, "_bin", "bun")).st_mode)) if posix else "n/a",
                  "missing": boom(lambda: bl.unzip_into(zp, d, {"nope/x": "x"})),
                  "traversal": boom(lambda: bl.unzip_into(zp, os.path.join(work, "zip_bad"), {"../evil.txt": "e.txt"})),
                  "bad_dest": boom(lambda: bl.unzip_into(zp, os.path.join(work, "zip_bad2"), {"pkg/bun": "a\\b.txt"}))}
    out["evil_anywhere"] = sorted(f for c, _ds, fs in os.walk(work) for f in fs if "evil" in f.lower())
finally:
    shutil.rmtree(work, ignore_errors=True)
emit(out)
`)
    const good = r.good
    expect(good.err).toBe("")
    expect(good.n, "解出的条目数(Windows 上不建符号链接)").toBe(POSIX ? 4 : 3)
    expect(good.dirs).toEqual(["bin", "lib", "share"])
    expect(good.content).toBe(true)
    if (POSIX) {
      expect(good.mode_exe, "上游的 0775 归成 0755,不带 setuid/组写位").toBe("0o755")
      expect(good.mode_plain, "上游的 0664 归成 0644").toBe("0o644")
      expect(good.link, "相对符号链接原样保留").toBe(true)
    }
    for (const [name, v] of Object.entries(r.bad_names as Record<string, { err: string; left: string[] }>)) {
      expect(v.err, "应当拒绝:" + name).not.toBe("")
      expect(v.left, "拒绝 " + name + " 之后不该留下任何东西").toEqual([])
    }
    const lk = r.links as Record<string, { err: string; left: string[] }>
    expect(lk["python/bin/x -> /etc/passwd"].err).toContain("符号链接指向包外或用了绝对路径")
    expect(lk["python/bin/y -> ../../outside"].err, "解析后落到了 python/ 之外").toContain("符号链接指向包外")
    expect(lk["x -> ../outside"].err).toContain("符号链接指向包外")
    for (const v of Object.values(lk)) if (v.err) expect(v.left).toEqual([])
    if (POSIX) {
      expect(lk["top/z -> ../outside"].err, "解析后仍在解包根目录之内(outside),应当允许").toBe("")
      expect(lk["top/z -> ../outside"].left).toEqual(["top"])
      expect(r.thru.err).toContain("解包目录之外")
      expect(r.thru.leaked, "不能顺着已有符号链接写到外面").toBe(false)
    }
    expect(r.hard).toContain("不支持的条目类型")
    expect(r.fifo).toContain("不支持的条目类型")
    expect(r.zip.got).toEqual({ "pkg/bun": 3, "pkg/plain.txt": 1 })
    expect(r.zip.content).toBe(true)
    expect(r.zip.missing).toContain("zip 里没有 nope/x")
    expect(r.zip.traversal, "落盘路径由调用方给,同样要过防穿越").toContain("越界")
    expect(r.zip.bad_dest).toContain("不安全")
    expect(r.evil_anywhere, "解包目录之外不该落任何文件").toEqual([])
  }, 120_000)
})

describe("随包 Python 的字节码缓存:mtime 统一成固定值之后", () => {
  pyTest("按时间戳校验的 .pyc 必然失效:prune_stale_pyc 清掉它们、hash-based 的保留;漏网的在暂存目录与回读的 tar 里都被出厂检查点名", () => {
    const r = py(FIXTURE + String.raw`
import py_compile
work = tempfile.mkdtemp(prefix="neko_linux_pyc_")
try:
    stage, top, bundle, zb, plan, tar, kw = fake_package(work)
    L = "_py/lib/python3.11"
    def put(rel, data):
        p = os.path.join(top, *rel.split("/"))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "wb") as f:
            f.write(data)
        return p
    def there(rel):
        return os.path.lexists(os.path.join(top, *rel.split("/")))
    # .pyc 文件头:4 字节魔数 + 4 字节标志(小端,PEP 552)。标志 0 = 按时间戳校验;最低位为 1 = hash-based,
    # 次低位为 1 = 仍核对源码哈希。所以 1 是 UNCHECKED_HASH、3 是 CHECKED_HASH(下面用真 py_compile 生成的两种印证)
    ts = b"\xa7\x0d\x0d\x0a" + (0).to_bytes(4, "little") + b"\0" * 8
    hb1 = b"\xa7\x0d\x0d\x0a" + (1).to_bytes(4, "little") + b"\0" * 8      # hash-based,不核对源码
    hb3 = b"\xa7\x0d\x0d\x0a" + (3).to_bytes(4, "little") + b"\0" * 8      # hash-based,仍核对源码哈希
    put(L + "/sub/__pycache__/os.cpython-311.pyc", ts)
    put(L + "/sub/__pycache__/os.cpython-311.opt-1.pyc", ts)
    put(L + "/json.py", b"")
    put(L + "/__pycache__/json.cpython-311.pyc", hb1)
    put(L + "/__pycache__/json.cpython-311.opt-1.pyc", ts)        # 目录里有 hash-based 的:目录保留,只删失效的那一个
    put(L + "/idlelib/__pycache__/x.cpython-311.pyc", hb3)
    put(L + "/encodings/__pycache__/ascii.cpython-311.pyc", b"\xa7\x0d")   # 残件:算失效
    put("_py/lib/not_a_cache_dir/y.cpython-311.pyc", ts)          # 不叫 __pycache__:prune 不动,留给出厂检查拦
    put("_site/pydantic/__pycache__/version.cpython-311.pyc", ts)
    put("_site/pydantic/__pycache__/README.txt", b"keep")         # 混了别的文件:只删失效的 .pyc
    put("_site/other/__pycache__/a.cpython-311.pyc", ts)
    # 真的用 py_compile 生成三种:默认是按时间戳校验;两种 hash-based 都与时间无关
    py_compile.compile(put(L + "/realpkg/realmod.py", b"value = 1\n"), doraise=True)
    py_compile.compile(put(L + "/hashpkg/hashmod.py", b"value = 2\n"), doraise=True,
                       invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)
    py_compile.compile(put(L + "/chkpkg/chkmod.py", b"value = 3\n"), doraise=True,
                       invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH)
    tag = sys.implementation.cache_tag
    real_pyc = L + "/realpkg/__pycache__/realmod.%s.pyc" % tag
    hash_pyc = L + "/hashpkg/__pycache__/hashmod.%s.pyc" % tag
    chk_pyc = L + "/chkpkg/__pycache__/chkmod.%s.pyc" % tag
    pre = [there(real_pyc), there(hash_pyc), there(chk_pyc)]
    counts = list(bl.prune_stale_pyc(top))
    kw = gates()
    kw["expect"] = bl.expected_hashes(bundle, zb)
    def split(ps):
        return [p for p in ps if ".pyc" in p], [p for p in ps if ".pyc" not in p]
    plan = plan_of(stage)
    e1, h1, b1 = bl.plan_entries(plan, kw["expect"], bl.READ_NAMES)
    flagged, others = split(bl.verify_tar(e1, h1, b1, **kw))
    t = os.path.join(work, "pyc.tar.gz")
    bl.write_tar(plan, t, EPOCH)
    e2, h2, b2, _ = bl.inspect_tar(t, kw["expect"], bl.READ_NAMES)
    flagged2, others2 = split(bl.verify_tar(e2, h2, b2, **kw))
    res = chk.check(t, bundle, zb, PAYLOAD_SRC)
    stray_kept = there("_py/lib/not_a_cache_dir/y.cpython-311.pyc")
    # 删掉漏网的那一个 → 零问题
    os.remove(os.path.join(top, "_py", "lib", "not_a_cache_dir", "y.cpython-311.pyc"))
    e3, h3, b3 = bl.plan_entries(plan_of(stage), kw["expect"], bl.READ_NAMES)
    emit({
        "pre": pre, "counts": counts,
        "os_gone": not there(L + "/sub/__pycache__"),
        "json_kept": [there(L + "/__pycache__/json.cpython-311.pyc"), there(L + "/__pycache__/json.cpython-311.opt-1.pyc")],
        "idle_kept": there(L + "/idlelib/__pycache__/x.cpython-311.pyc"),
        "enc_gone": not there(L + "/encodings/__pycache__"),
        "stray_kept": stray_kept,
        "site": [there("_site/pydantic/__pycache__/README.txt"), there("_site/pydantic/__pycache__/version.cpython-311.pyc"),
                 there("_site/other/__pycache__")],
        "real": [there(real_pyc), there(hash_pyc), there(chk_pyc)],
        "flags": [e1.get(TOP + "/" + L + "/__pycache__/json.cpython-311.pyc", {}).get("pyc_flags"),
                  e2.get(TOP + "/" + hash_pyc, {}).get("pyc_flags"), e2.get(TOP + "/" + chk_pyc, {}).get("pyc_flags")],
        "flagged": flagged, "others": others, "flagged2": flagged2, "others2": others2,
        "check_ok": res["ok"], "check_pyc": [p for p in res["problems"] if ".pyc" in p],
        "clean": bl.verify_tar(e3, h3, b3, **kw),
        "twice": list(bl.prune_stale_pyc(top)),
    })
finally:
    shutil.rmtree(work, ignore_errors=True)
`)
    expect(r.pre, "py_compile 真的生成了三个 .pyc").toEqual([true, true, true])
    expect(r.real, "真 py_compile 的默认模式按时间戳校验 → 清掉;两种 hash-based(UNCHECKED / CHECKED)→ 保留").toEqual([false, true, true])
    expect(r.os_gone, "全是按时间戳校验的 __pycache__ 整个目录清掉").toBe(true)
    expect(r.json_kept, "目录里有 hash-based 的 .pyc:目录保留、hash-based 的留下,旁边失效的那一个单独删掉").toEqual([true, false])
    expect(r.idle_kept).toBe(true)
    expect(r.enc_gone, "残件(不足 8 字节)算失效").toBe(true)
    expect(r.stray_kept, "不叫 __pycache__ 的目录 prune 不动").toBe(true)
    expect(r.site, "_site 里同样处理;混了别的文件的目录只删失效的 .pyc").toEqual([true, false, false])
    expect(r.counts.slice(0, 2), "4 个整目录(sub、encodings、realpkg、_site/other,共 5 个 .pyc)+ 单删 2 个(json.opt-1、_site 的 version)= 7").toEqual([4, 7])
    expect(r.counts[2] > 0).toBe(true)
    expect(r.flags, "暂存目录与回读的 tar 都记下了 .pyc 的标志位(真 py_compile 实测:UNCHECKED_HASH 是 1、CHECKED_HASH 是 3)").toEqual([1, 1, 3])
    expect(r.others).toEqual([])
    expect(r.others2).toEqual([])
    expect(r.flagged.length, "漏网的那一个被点名,且只点名它").toBe(1)
    expect(joined(r.flagged)).toContain("按时间戳校验的 .pyc 进了包")
    expect(joined(r.flagged)).toContain("not_a_cache_dir/y.cpython-311.pyc")
    expect(r.flagged2.length).toBe(1)
    expect(joined(r.flagged2)).toContain("not_a_cache_dir/y.cpython-311.pyc")
    expect(r.check_ok, "离线复核 check() 也认得出").toBe(false)
    expect(joined(r.check_pyc)).toContain("按时间戳校验的 .pyc 进了包")
    expect(r.clean, "删掉漏网的之后:零问题(保留下来的 hash-based 不算问题)").toEqual([])
    expect(r.twice, "再清一遍没有可清的").toEqual([0, 0, 0])
  }, 120_000)
})

describe("自己写 tar:模式位、属主、时间、可复现", () => {
  pyTest("按规则写、回读逐项对得上;同一份目录写两次逐字节相同", () => {
    const r = py(FIXTURE + String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_tar_")
try:
    stage, top, bundle, zb, plan, tar, kw = fake_package(work)
    again = os.path.join(work, "again.tar.gz")
    bl.write_tar(plan, again, EPOCH)
    names = [i.name for i, _ in plan]
    entries, hashes, blobs, pax = bl.inspect_tar(tar, set(kw["expect"]), bl.READ_NAMES)
    def digest(p):
        with open(p, "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()
    emit({
        "deterministic": digest(tar) == digest(again),
        "names": names, "sorted": names == sorted(names),
        "mode": {e["name"]: e["mode"] for e in entries.values()},
        "owner": sorted({(e["uid"], e["gid"], e["uname"], e["gname"]) for e in entries.values()}),
        "mtimes": sorted({e["mtime"] for e in entries.values()}),
        "compare": bl.compare_plan(plan, entries),
        "hashed": sorted(hashes),
        "start_sh": blobs.get(TOP + "/start.sh", b"").decode(),
    })
finally:
    shutil.rmtree(work, ignore_errors=True)
`)
    expect(r.names[0], "顶层目录排最前").toBe("NEKOWorkshop")
    expect(r.sorted).toBe(true)
    expect(r.names).toContain("NEKOWorkshop/使用说明.txt")
    expect(r.deterministic, "gzip 头与条目的 mtime 都钉死了,两次写出必须逐字节相同").toBe(true)
    expect(r.owner).toEqual([[0, 0, "", ""]])
    expect(r.mtimes).toEqual([1704067200])
    expect(r.compare).toEqual([])
    const mode = r.mode as Record<string, number>
    for (const n of ["NEKOWorkshop", "NEKOWorkshop/_py/bin", "NEKOWorkshop/_zcode/provider"]) expect(mode[n], n).toBe(X755)
    for (const rel of ["start.sh", "_bin/bun", "_zcode/node", "_py/bin/python3.11"]) expect(mode[P(rel)], rel + " 应可执行").toBe(X755)
    for (const rel of ["start.cmd", "wb-studio.mjs", "package.json", "_zcode/zcode.cjs", "_py/lib/libpython3.11.so.1.0", "使用说明.txt"]) {
      expect(mode[P(rel)], rel + " 应是普通文件").toBe(X644)
    }
    expect(mode[P("_py/bin/python3")], "符号链接条目 0777(Windows 上是手搓进条目表的链接,POSIX 上是真链接)").toBe(X777)
    expect(r.hashed, "点名的 9 个文件(三件运行时 + 四份许可全文 + zcode 两件)加 4 个小文件都算了哈希").toHaveLength(13)
    expect(r.start_sh).toBe("#!/bin/sh\necho hi\n")
  }, 120_000)

  pyTest("回读逐项对(compare_plan):真的在比——少一条、多一条、大小/类型/链接目标变了都要变红(评审 M5)", () => {
    // 评审把 compare_plan 改成「永远返回空」时,原来那条用例照样全过:它只有「合格包返回空」这一个正例。
    // 这里给每一种差异一个反例;并把 compare_plan 换成恒空,下面 7 条断言立刻全红。
    const r = py(FIXTURE + String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_cp_")
try:
    stage, top, bundle, zb, plan, tar, kw = fake_package(work)
    entries, _h, _b, _ = bl.inspect_tar(tar)
    def case(label, fn):
        en = copy.deepcopy(entries)
        fn(en)
        return label, bl.compare_plan(plan, en)
    T = TOP
    cases = [
        case("drop", lambda en: en.pop(T + "/_bin/bun")),
        case("extra", lambda en: en.__setitem__(T + "/extra.txt", file_entry(T + "/extra.txt"))),
        case("size", lambda en: en[T + "/wb-studio.mjs"].__setitem__("size", 99)),
        case("kind", lambda en: en[T + "/start.cmd"].__setitem__("kind", "link")),
        case("dir_kind", lambda en: en[T + "/_bin"].__setitem__("kind", "file")),
        case("link_target", lambda en: en[T + "/_py/bin/python3"].__setitem__("linkname", "python3.12")),
        case("link_to_file", lambda en: en[T + "/_py/bin/python3"].__setitem__("kind", "file")),
        # 这几样不归 compare_plan 管(verify_tar 会独立查):不该在这里报
        case("mode_only", lambda en: en[T + "/_bin/bun"].__setitem__("mode", 0o600)),
        case("mtime_only", lambda en: en[T + "/_bin/bun"].__setitem__("mtime", 5)),
        case("uid_only", lambda en: en[T + "/_bin/bun"].__setitem__("uid", 1000)),
    ]
    # 自证:把 compare_plan 换成恒空,「drop」这个反例就抓不到了——说明这条用例确实盯着它的返回值
    real = bl.compare_plan
    bl.compare_plan = lambda plan, entries: []
    blind = case("drop", lambda en: en.pop(T + "/_bin/bun"))[1]
    bl.compare_plan = real
    emit({"good": bl.compare_plan(plan, entries), "n": len(plan), "cases": dict(cases), "blind": blind})
finally:
    shutil.rmtree(work, ignore_errors=True)
`)
    expect(r.good).toEqual([])
    const c = r.cases as Record<string, string[]>
    expect(joined(c.drop)).toContain("回读时少了条目:" + P("_bin/bun"))
    expect(joined(c.drop)).toContain("条目数不对:规划 " + r.n + " 个,回读到 " + (Number(r.n) - 1) + " 个")
    expect(joined(c.extra)).toContain("条目数不对:规划 " + r.n + " 个,回读到 " + (Number(r.n) + 1) + " 个")
    expect(joined(c.size)).toContain("回读时大小变了:" + P("wb-studio.mjs") + " 规划 100,回读到 99")
    expect(joined(c.kind)).toContain("回读时类型变了:" + P("start.cmd") + " 规划 file,回读到 link")
    expect(joined(c.dir_kind)).toContain("回读时类型变了:" + P("_bin") + " 规划 dir,回读到 file")
    expect(joined(c.link_target)).toContain("回读时链接目标变了:" + P("_py/bin/python3") + " 规划 'python3.11',回读到 'python3.12'")
    expect(joined(c.link_to_file)).toContain("回读时类型变了:" + P("_py/bin/python3") + " 规划 link,回读到 file")
    for (const k of ["drop", "extra", "size", "kind", "dir_kind", "link_target", "link_to_file"]) {
      expect((c[k] as string[]).length, k + " 没报出来").toBeGreaterThan(0)
    }
    expect(r.blind, "compare_plan 被换成恒空时反例就抓不到:这条用例靠的就是它的返回值").toEqual([])
    expect(c.mode_only, "模式位归 verify_tar 管").toEqual([])
    expect(c.mtime_only, "时间归 verify_tar 管").toEqual([])
    expect(c.uid_only, "属主归 verify_tar 管").toEqual([])
  }, 120_000)

  pyTest("符号链接条目(手搓,Windows 上也能测):包内相对链接通过;模式位、绝对路径、指向包外、指不到东西都被拦", () => {
    const r = py(FIXTURE + String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_ln_")
try:
    plan = [x for x in fake_package(work)[4] if x[0].name != TOP + "/_py/bin/python3"]
    def link(target, mode=0o777):
        ti = tarfile.TarInfo(TOP + "/_py/bin/python3")
        ti.type, ti.linkname = tarfile.SYMTYPE, target
        ti.mode, ti.size, ti.mtime = mode, 0, EPOCH
        ti.uid = ti.gid = 0
        ti.uname = ti.gname = ""
        return (ti, None)
    def run(extra):
        tar = os.path.join(work, "ln.tar.gz")
        bl.write_tar(plan + [extra], tar, EPOCH)
        entries, hashes, blobs, _ = bl.inspect_tar(tar)
        kw = gates()
        return bl.verify_tar(entries, hashes, blobs, allow=kw["allow"], required=kw["required"],
                             forbidden=kw["forbidden"], not_packaged=kw["not_packaged"], epoch=EPOCH, expect={})
    # 链接在 _py/bin/ 下:要「出包」得往上走三级(过了 NEKOWorkshop/ 才算出去);只往上走一级是包内一个不存在的名字
    out = {"ok": run(link("python3.11")),
           "mode": run(link("python3.11", 0o644)),
           "abs": run(link("/usr/bin/python3")),
           "outside": run(link("../../../etc/passwd")),
           "dangling": run(link("nope")),
           "inside_missing": run(link("../python3.11"))}
finally:
    shutil.rmtree(work, ignore_errors=True)
emit(out)
`)
    expect(r.ok, "相对链接指向包内真实文件:零问题").toEqual([])
    expect(joined(r.mode)).toContain("模式位不对:_py/bin/python3 是 0644,应为 0777")
    expect(joined(r.abs)).toContain("符号链接指向包外或用了绝对路径:_py/bin/python3 -> /usr/bin/python3")
    expect(joined(r.outside)).toContain("符号链接指向包外或用了绝对路径:_py/bin/python3 -> ../../../etc/passwd")
    expect(joined(r.dangling)).toContain("符号链接指不到包里的任何条目:_py/bin/python3 -> nope")
    expect(joined(r.inside_missing), "还在包内、只是目标不存在:算「指不到」,不算「指向包外」")
      .toContain("符号链接指不到包里的任何条目:_py/bin/python3 -> ../python3.11")
  }, 120_000)
})

describe("出厂检查 verify_tar", () => {
  pyTest("合格的包零问题;每一种毛病都有一句点名的话", () => {
    const r = py(FIXTURE + String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_vt_")
try:
    stage, top, bundle, zb, plan, tar, kw = fake_package(work)
    entries, hashes, blobs, _ = bl.inspect_tar(tar, set(kw["expect"]), bl.READ_NAMES)
    def run(en, ha, bb):
        return bl.verify_tar(en, ha, bb, allow=kw["allow"], required=kw["required"], forbidden=kw["forbidden"],
                             not_packaged=kw["not_packaged"], epoch=EPOCH, expect=kw["expect"])
    def case(label, fn):
        en, ha, bb = copy.deepcopy(entries), copy.deepcopy(hashes), copy.deepcopy(blobs)
        fn(en, ha, bb)
        return label, run(en, ha, bb)
    def edit(name, key, value):
        return lambda en, ha, bb: en[name].__setitem__(key, value)
    T = TOP
    cases = [
        case("exec_bit_lost", edit(T + "/start.sh", "mode", 0o644)),
        case("file_too_exec", edit(T + "/_zcode/zcode.cjs", "mode", 0o755)),
        case("dir_mode", edit(T + "/_py/bin", "mode", 0o700)),
        case("link_mode", lambda en, ha, bb: en[T + "/_py/bin/python3"].update(kind="link", linkname="python3.11", mode=0o644)),
        case("missing_required", lambda en, ha, bb: en.pop(T + "/wb-agent-lib.mjs")),
        case("too_small", edit(T + "/_zcode/zcode.cjs", "size", 3)),
        case("no_site_pydantic", lambda en, ha, bb: en.pop(T + "/_site/pydantic")),
        case("no_python3", lambda en, ha, bb: en.pop(T + "/_py/bin/python3")),
        case("python3_as_file", lambda en, ha, bb: en.__setitem__(T + "/_py/bin/python3", file_entry(T + "/_py/bin/python3", 3))),
        case("no_notices", lambda en, ha, bb: en.pop(T + "/LINUX-RUNTIMES-NOTICES.md")),
        case("no_bun_license", lambda en, ha, bb: en.pop(T + "/_bin/LICENSE.md")),
        case("notices_too_small", edit(T + "/LINUX-RUNTIMES-NOTICES.md", "size", 2)),
        case("forbidden_dir", lambda en, ha, bb: en.__setitem__(T + "/runtime", dir_entry(T + "/runtime"))),
        case("forbidden_engine", lambda en, ha, bb: en.__setitem__(T + "/_engine/opencode-cli", file_entry(T + "/_engine/opencode-cli"))),
        case("forbidden_corpus", lambda en, ha, bb: en.__setitem__(T + "/market-corpus/x/README.md", file_entry(T + "/market-corpus/x/README.md"))),
        case("outside_file", lambda en, ha, bb: en.__setitem__(T + "/notes.md", file_entry(T + "/notes.md"))),
        case("outside_dir", lambda en, ha, bb: en.__setitem__(T + "/foo", dir_entry(T + "/foo"))),
        case("config_file", lambda en, ha, bb: en.__setitem__(T + "/wb-studio.config.json", file_entry(T + "/wb-studio.config.json"))),
        case("site_windows_binary", lambda en, ha, bb: en.__setitem__(T + "/_site/pydantic_core/_pydantic_core.pyd", file_entry(T + "/_site/pydantic_core/_pydantic_core.pyd"))),
        case("uid", edit(T + "/_bin/bun", "uid", 1001)),
        case("uname", edit(T + "/_bin/bun", "uname", "runner")),
        case("mtime", edit(T + "/_bin/bun", "mtime", EPOCH + 5)),
        case("hash_mismatch", lambda en, ha, bb: ha[T + "/_bin/bun"].__setitem__("sha256", "0" * 64)),
        case("hash_size", lambda en, ha, bb: ha[T + "/_zcode/node"].__setitem__("size", 4)),
        case("hash_missing", lambda en, ha, bb: ha.pop(T + "/_zcode/zcode.cjs")),
        case("traversal", lambda en, ha, bb: en.__setitem__("../evil", file_entry("../evil"))),
        case("absolute", lambda en, ha, bb: en.__setitem__("/etc/passwd", file_entry("/etc/passwd"))),
        case("backslash", lambda en, ha, bb: en.__setitem__(T + "/a\\b", file_entry(T + "/a\\b"))),
        case("other_top", lambda en, ha, bb: en.__setitem__("other/x", file_entry("other/x"))),
        case("duplicate", lambda en, ha, bb: en[T + "/_bin/bun"].__setitem__("duplicate", True)),
        case("hardlink", lambda en, ha, bb: en[T + "/_bin/bun"].update(kind="other")),
        case("no_top", lambda en, ha, bb: en.pop(T)),
        case("start_crlf", lambda en, ha, bb: bb.__setitem__(T + "/start.sh", b"#!/bin/sh\r\necho hi\r\n")),
        case("start_bash", lambda en, ha, bb: bb.__setitem__(T + "/start.sh", b"#!/bin/bash\n")),
    ]
    emit({"good": run(entries, hashes, blobs), "cases": dict(cases), "n": len(cases)})
finally:
    shutil.rmtree(work, ignore_errors=True)
`)
    expect(r.good, "合格的包不该有任何问题").toEqual([])
    const c = r.cases as Record<string, string>
    const want: [string, string][] = [
      ["exec_bit_lost", "模式位不对:start.sh 是 0644,应为 0755"],
      ["file_too_exec", "模式位不对:_zcode/zcode.cjs 是 0755,应为 0644"],
      ["dir_mode", "模式位不对:_py/bin 是 0700,应为 0755"],
      ["link_mode", "模式位不对:_py/bin/python3 是 0644,应为 0777"],
      ["missing_required", "缺必查条目:wb-agent-lib.mjs"],
      ["too_small", "必查条目体积异常:_zcode/zcode.cjs 只有 3 字节(应不少于 300)"],
      ["no_site_pydantic", "缺必查目录:_site/pydantic"],
      ["no_python3", "缺必查条目:_py/bin/python3"],
      ["python3_as_file", "必查条目不是符号链接:_py/bin/python3(是 file"],
      ["no_notices", "缺必查条目:LINUX-RUNTIMES-NOTICES.md"],
      ["no_bun_license", "缺必查条目:_bin/LICENSE.md"],
      ["notices_too_small", "必查条目体积异常:LINUX-RUNTIMES-NOTICES.md 只有 2 字节(应不少于 400)"],
      ["forbidden_dir", "禁含条目出现:runtime(runtime/)"],
      ["forbidden_engine", "禁含条目出现:_engine/opencode-cli(_engine/)"],
      ["forbidden_corpus", "禁含条目出现:market-corpus/x/README.md(market-corpus/)"],
      ["outside_file", "白名单之外的条目:notes.md"],
      ["outside_dir", "白名单之外的空目录或目录条目:foo"],
      ["config_file", "本机配置文件进包了:wb-studio.config.json"],
      ["site_windows_binary", "_site 里出现了 Windows 二进制"],
      ["uid", "属主没归零:_bin/bun uid=1001"],
      ["uname", "属主没归零:_bin/bun uid=0 gid=0 uname='runner'"],
      ["mtime", "mtime 不统一:_bin/bun 是 1704067205,应为 1704067200"],
      ["hash_mismatch", "哈希与登记不符:_bin/bun(登记在 linux_bundle.json)"],
      ["hash_size", "哈希与登记不符:_zcode/node(登记在 linux_bundle.json)"],
      ["hash_missing", "算不出哈希(条目不在包里,或不是普通文件):_zcode/zcode.cjs"],
      ["traversal", "条目名越界或为空:'../evil'"],
      ["absolute", "条目名不安全"],
      ["backslash", "条目名不安全"],
      ["other_top", "顶层只能有 NEKOWorkshop/,却出现了:other/x"],
      ["duplicate", "重复的条目:_bin/bun"],
      ["hardlink", "不支持的条目类型(硬链接/设备/管道):_bin/bun"],
      ["no_top", "缺少顶层目录条目 NEKOWorkshop/"],
      ["start_crlf", "start.sh 里有 CR(必须是 LF 换行,否则 Linux 上报 bad interpreter)"],
      ["start_bash", "start.sh 不是以「#!/bin/sh」加 LF 开头"],
    ]
    // 一个变体可能报出不止一句(比如缺件时链接也跟着指不到),所以按「拼起来包含这句」断言
    for (const [k, text] of want) expect(joined(c[k]), k + " 没报出对应的问题:" + joined(c[k])).toContain(text)
    expect(r.n).toBe(want.length)
  }, 120_000)
})

// ---------------------------------------------------------------- 需要 Python 的:许可声明(发布前的硬条件)

describe("许可声明:_site 的「包 → 版本 → 许可」表从 METADATA 照实抄", () => {
  pyTest("License-Expression / License / License 分类器有哪个写哪个,不归纳成「MIT」;许可文件按名字或 License-File 认;长描述不读", () => {
    const r = py(FIXTURE + String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_lic_")
try:
    top = os.path.join(work, TOP)
    os.makedirs(os.path.join(top, "_site"))
    def md(name, ver, extra=""):
        # 文件头之后空一行才是长描述:里面故意写一行长得像文件头的,不能被当成文件头读进来
        return "Metadata-Version: 2.4\nName: %s\nVersion: %s\n%s\n\nlong description\nLicense: FAKE-IN-BODY\n" % (name, ver, extra)
    def dist(d, meta, files=(), record=True):
        d = "_site/" + d + ".dist-info/"
        put(top, d + "METADATA", meta)
        if record:
            put(top, d + "RECORD", "x.py,sha256=AAAA,1\n")
        for rel, data in files:
            put(top, d + rel, data)
    delta_meta = md("delta", "4.0", "License: " + "x" * 300 + "\n  continued on the next header line\n")
    dist("alpha-1.0", md("alpha", "1.0", "License-Expression: MIT OR Apache-2.0\nLicense-File: LICENSE\nLicense-File: licenses/NOTICE.txt\n"
                                      "Classifier: Programming Language :: Python :: 3\n"),
         [("licenses/LICENSE", b"MIT"), ("licenses/NOTICE.txt", b"notice"), ("licenses/other.txt", b"not a license file")])
    dist("beta-2.0", md("beta", "2.0", "License: BSD-3-Clause\nClassifier: License :: OSI Approved :: BSD License\n"
                                      "Classifier: Programming Language :: Python :: 3\n"), [("LICENSE.rst", b"BSD")])
    dist("Gamma-3.0", md("Gamma", "3.0", "Classifier: License :: OSI Approved :: MIT License\n"))
    dist("delta-4.0", delta_meta)
    dist("eps-5.0", md("eps", "5.0", "License-Expression: MPL-2.0"), [("LICENSE", b"MPL")])
    rows, records = bl.site_license_rows(top)
    out = {"rows": rows, "records": records, "table": bl.site_table_lines(rows), "order": [x["dir_name"] for x in rows]}
    folded = bl.parse_dist_metadata("Name: f\nVersion: 1\nLicense: first line\n  second line\n")
    out["folded"] = {"license": folded["license"], "statement": bl.license_statement(folded)}
    out["delta_len"] = len(" ".join(bl.parse_dist_metadata(delta_meta)["license"].split()))
    # 既没有许可文件、也没有任何许可声明 → 拒绝出包(不知道人家是什么许可,就不能替人再分发)
    dist("zeta-0.1", md("zeta", "0.1"))
    out["unlicensed"] = boom(lambda: bl.site_license_rows(top))
    shutil.rmtree(os.path.join(top, "_site", "zeta-0.1.dist-info"))
    # 缺 RECORD / METADATA、读不出 Name:都不是 pip 正常装出来的样子
    dist("aa-0.2", md("aa", "0.2", "License-Expression: MIT"), record=False)
    out["norecord"] = boom(lambda: bl.site_license_rows(top))
    put(top, "_site/aa-0.2.dist-info/RECORD", "")
    os.remove(os.path.join(top, "_site", "aa-0.2.dist-info", "METADATA"))
    out["nometadata"] = boom(lambda: bl.site_license_rows(top))
    put(top, "_site/aa-0.2.dist-info/METADATA", "Metadata-Version: 2.4\nVersion: 0.2\nLicense-Expression: MIT\n")
    out["noname"] = boom(lambda: bl.site_license_rows(top))
    shutil.rmtree(os.path.join(top, "_site", "aa-0.2.dist-info"))
    put(top, "_site/notdir-0.3.dist-info", "I am a file")
    out["notdir"] = boom(lambda: bl.site_license_rows(top))
    os.remove(os.path.join(top, "_site", "notdir-0.3.dist-info"))
    put(top, "_site/plainpkg/__init__.py", b"")          # 不带 dist-info 的普通目录:不归这张表管
    out["plain_dir_ok"] = len(bl.site_license_rows(top)[0])
    out["meta_match"] = {n: bool(bl.site_meta_match(n)) for n in (
        TOP + "/_site/pydantic-2.13.5.dist-info/METADATA", TOP + "/_site/pydantic-2.13.5.dist-info/RECORD",
        TOP + "/_site/pydantic-2.13.5.dist-info/licenses/LICENSE", TOP + "/_py/lib/python3.11/METADATA")}
finally:
    shutil.rmtree(work, ignore_errors=True)
emit(out)
`)
    const rows = r.rows as any[]
    expect(r.order, "按包名排序(不分大小写)").toEqual(["alpha", "beta", "delta", "eps", "Gamma"])
    const by = Object.fromEntries(rows.map((x) => [x.dist, x])) as Record<string, any>
    expect(by["alpha-1.0.dist-info"], "PEP 639 的写法;License-File 点了名的两个才算,同目录里别的文件不算").toMatchObject({
      dir_name: "alpha", dir_version: "1.0", name: "alpha", version: "1.0",
      statement: "License-Expression: MIT OR Apache-2.0",
      license_files: ["_site/alpha-1.0.dist-info/licenses/LICENSE", "_site/alpha-1.0.dist-info/licenses/NOTICE.txt"], ok: true,
    })
    expect(by["beta-2.0.dist-info"].statement).toBe("License: BSD-3-Clause; Classifier: License :: OSI Approved :: BSD License")
    expect(by["beta-2.0.dist-info"].license_files, "文件名本身就是 LICENSE 的:按名字认(带扩展名也认)").toEqual(["_site/beta-2.0.dist-info/LICENSE.rst"])
    expect(by["Gamma-3.0.dist-info"].statement).toBe("Classifier: License :: OSI Approved :: MIT License")
    expect(by["Gamma-3.0.dist-info"].license_files, "只有分类器、没有许可文件:也算有声明,照实写「无」").toEqual([])
    expect(by["Gamma-3.0.dist-info"].ok).toBe(true)
    expect(by["delta-4.0.dist-info"].statement, "300 多字符的 License 字段:折成一行后只留开头,并注明全文在哪")
      .toBe("License: " + "x".repeat(96) + "…(长文本,共 " + r.delta_len + " 字符,全文见 METADATA 的 License 字段)")
    expect(r.delta_len).toBe(334)
    expect(by["eps-5.0.dist-info"]).toMatchObject({ statement: "License-Expression: MPL-2.0", license_files: ["_site/eps-5.0.dist-info/LICENSE"] })
    expect(r.folded.license).toBe("first line\n  second line")
    expect(r.folded.statement, "折成两行的短 License:合成一行、字不改,不标「长文本」").toBe("License: first line second line")
    const records = r.records as Record<string, any>
    // records 按目录名的顺序插入(大写在前),顺序本身没有意义:只比有哪些键
    expect(Object.keys(records).sort()).toEqual(["Gamma", "alpha", "beta", "delta", "eps"])
    expect(records.alpha.record).toBe("_site/alpha-1.0.dist-info/RECORD")
    expect(records.alpha.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(records.alpha.size).toBe("x.py,sha256=AAAA,1\n".length)
    const t = r.table as string[]
    expect(t.slice(0, 2)).toEqual(["| 发行包 | 版本 | 许可声明(METADATA 原文) | 许可文件 |", "| --- | --- | --- | --- |"])
    expect(t).toHaveLength(7)
    expect(t).toContain("| alpha | 1.0 | License-Expression: MIT OR Apache-2.0 | `licenses/LICENSE`, `licenses/NOTICE.txt` |")
    expect(t).toContain("| beta | 2.0 | License: BSD-3-Clause; Classifier: License :: OSI Approved :: BSD License | `LICENSE.rst` |")
    expect(t).toContain("| Gamma | 3.0 | Classifier: License :: OSI Approved :: MIT License | (无) |")
    expect(r.unlicensed).toContain("_site/zeta-0.1.dist-info 既没有许可文件、也没有任何许可声明")
    expect(r.norecord).toContain("_site/aa-0.2.dist-info 里没有 RECORD")
    expect(r.nometadata).toContain("_site/aa-0.2.dist-info 里没有 METADATA")
    expect(r.noname).toContain("_site/aa-0.2.dist-info/METADATA 里读不出 Name / Version")
    expect(r.notdir).toContain("_site/notdir-0.3.dist-info 不是目录")
    expect(r.plain_dir_ok).toBe(5)
    expect(Object.values(r.meta_match as Record<string, boolean>), "回读时只多读 _site 下各 dist-info 的 METADATA 与 RECORD")
      .toEqual([true, true, false, false])
  }, 120_000)

  pyTest("LINUX-RUNTIMES-NOTICES.md 的全文:每件运行时一行、_py/lib 那张表只写扫得出来的事实、_site 表照实抄;同样的输入得到同样的文本", () => {
    const r = py(FIXTURE + String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_nm_")
try:
    top = make_tree(work)
    rows, _records = bl.site_license_rows(top)
    zb = {"nodeVersion": "v24.14.0", "agentVersion": "0.16.5", "files": [
        {"path": "zcode.cjs", "license": "Apache-2.0", "upstreamRepo": "https://example.invalid/zcode",
         "licenseSource": "https://example.invalid/zcode/LICENSE"}]}
    zi = bl.zcode_license_info(zb)
    zi["license_file"], zi["license_source"] = "_zcode/LICENSE-APACHE-2.0.txt", "https://www.apache.org/licenses/LICENSE-2.0.txt"
    bun, node, python = {"version": "1.4.2", "flavor": "baseline"}, {"version": "v24.14.0"}, {"version": "3.11.18+20261201"}
    libs = bl.py_shared_libs(top)
    text = bl.notices_markdown("1.2.85", "ab" * 20, bun, node, python, zi, rows, libs)
    again = bl.notices_markdown("1.2.85", "ab" * 20, bun, node, python, zi, rows, libs)
    rt = text.split("## 运行时\n", 1)[1].split("\n## ", 1)[0]
    libs_rows, site_rows = bl.py_libs_table_lines(libs), bl.site_table_lines(rows)
    out = {
        "same": text == again, "lf_only": "\r" not in text, "ends_nl": text.endswith("\n"),
        "runtime_rows": [l for l in rt.split("\n") if l.startswith("| " + BT)],
        "libs_rows": libs_rows, "libs_in_text": all(l in text for l in libs_rows),
        "site_rows": site_rows, "site_in_text": all(l in text for l in site_rows),
        "says_pbs": ("CPython 本体的许可是 PSF-2.0,全文在 " + BT + "_py/lib/python3.11/LICENSE.txt" + BT +
                     ";这份构建由 python-build-standalone 提供(https://github.com/astral-sh/python-build-standalone),"
                     "它自己的发布包同样只带 CPython 的许可全文。") in text,
        "says_version": "对应版本 1.2.85(提交 abababababab)" in text,
        "says_build_info": ("同目录 " + BT + "BUILD_INFO.json" + BT + " 的 " + BT + "licenses" + BT + " 字段里。") in text,
        "lib_names": {n: list(bl.lib_project(n)) for n in (
            "libpython3.11.so.1.0", "libpython3.so", "libtcl9.0.so", "libtcl9tk9.0.so", "libtcl9itcl4.3.8.so",
            "libtcl9thread3.0.6.so", "libtk9.0.so", "libssl.so.3", "libcrypto.so.3", "libffi.so.8", "libz.so.1",
            "libsqlite3.so.0", "libbz2.so.1.0", "liblzma.so.5", "libexpat.so.1", "libmystery.so", "_tkinter.so")},
        "so_match": {n: bool(bl._LIB_SO_RE.match(n)) for n in ("libtcl9.0.so", "libmystery9.so.1.0", "_tkinter.cpython-311.so",
                                                               "lib-dynload", "libfoo.txt", "lib.so")},
        "zb_empty": bl.zcode_license_info(None), "zb_bare": bl.zcode_license_info({"agentVersion": "0.1.0"}),
    }
finally:
    shutil.rmtree(work, ignore_errors=True)
emit(out)
`)
    expect(r.same, "纯函数:同样的输入得到同样的文本").toBe(true)
    expect(r.lf_only, "声明文件只用 LF").toBe(true)
    expect(r.ends_nl).toBe(true)
    expect(r.runtime_rows).toEqual([
      "| `_bin/bun` | Bun 官方发行版(bun-v1.4.2,baseline 构建) | Bun 本身 MIT;静态链接的 JavaScriptCore / WebKit 为 LGPL-2 等 | 以上游 `LICENSE.md` 为准,原样随包:`_bin/LICENSE.md` |",
      "| `_zcode/node` | Node.js 官方 linux-x64 发行版(v24.14.0;与 `workbench/zcode_bundle.json` 的 nodeVersion 一致) | MIT(含其内嵌第三方组件的各自许可) | 官方发行包根目录的 LICENSE,原样随包:`_zcode/LICENSE` |",
      "| `_zcode/zcode.cjs`、`_zcode/provider/zcode-builtin.json` | ZCode 智能体底座(版本 0.16.5,取自 `workbench/zcode_bundle.json` 的登记),及其内置的 provider 清单 | zcode.cjs 是 Apache-2.0;上游仓库 https://example.invalid/zcode | zcode.cjs 的许可全文随包:`_zcode/LICENSE-APACHE-2.0.txt`(Apache-2.0 许可全文,原样,取自 https://www.apache.org/licenses/LICENSE-2.0.txt);provider 清单是本仓库生成的 |",
      "| `_py/` | CPython 3.11.18+20261201(python-build-standalone 构建) | PSF-2.0 | `_py/lib/python3.11/LICENSE.txt` |",
      "| `_site/` | 用随包 Python 安装的第三方 Python 库 | 各包不同,见下表 | 各包的 `*.dist-info` 目录(许可见其 dist-info) |",
    ])
    // _py/lib 那张表:包内文件 → 对应的上游项目 → 许可全文不在本包内。除了 CPython 本体,一个许可名都不写(不凭记忆写)
    expect(r.libs_rows).toEqual([
      "| 包内文件 | 对应的上游项目 | 许可全文 |",
      "| --- | --- | --- |",
      "| `_py/lib/libmystery9.so.1.0` | (对应哪个项目没有把握,只列文件名) | 许可全文不在本包内 |",
      "| `_py/lib/libpython3.11.so.1.0` | CPython 本体(Python Software Foundation) | 就是 CPython 本体:PSF-2.0,全文在 `_py/lib/python3.11/LICENSE.txt` |",
      "| `_py/lib/libtcl9.0.so` | Tcl | 许可全文不在本包内,见该项目的发布页:https://www.tcl.tk/ |",
    ])
    expect(r.libs_in_text).toBe(true)
    expect(r.site_rows).toEqual(["| 发行包 | 版本 | 许可声明(METADATA 原文) | 许可文件 |", "| --- | --- | --- | --- |",
      "| pydantic | 2.13.5 | License-Expression: MIT | `licenses/LICENSE` |"])
    expect(r.site_in_text).toBe(true)
    expect(r.says_pbs, "主会话定的那句话要原样在").toBe(true)
    expect(r.says_version, "版本与提交号(前 12 位)要写到").toBe(true)
    expect(r.says_build_info, "要指出各许可文件的 sha256 记在 BUILD_INFO.json 的 licenses 字段").toBe(true)
    // 文件名 → 上游项目:只列有把握的;拿不准的只写文件名。前七个是登记的那个 Python 压缩包里实际有的
    const names = r.lib_names as Record<string, string[]>
    const tcl = "https://www.tcl.tk/"
    expect(names).toEqual({
      "libpython3.11.so.1.0": ["CPython 本体(Python Software Foundation)", ""], "libpython3.so": ["CPython 本体(Python Software Foundation)", ""],
      "libtcl9.0.so": ["Tcl", tcl], "libtcl9tk9.0.so": ["Tcl/Tk", tcl],
      "libtcl9itcl4.3.8.so": ["Tcl 的 itcl 扩展(Incremental Tcl;随 Tcl/Tk 的库目录一起分发)", tcl],
      "libtcl9thread3.0.6.so": ["Tcl 的 thread 扩展(随 Tcl/Tk 的库目录一起分发)", tcl], "libtk9.0.so": ["Tk", tcl],
      "libssl.so.3": ["OpenSSL", "https://openssl-library.org/"], "libcrypto.so.3": ["OpenSSL", "https://openssl-library.org/"],
      "libffi.so.8": ["libffi", "https://sourceware.org/libffi/"], "libz.so.1": ["zlib", "https://zlib.net/"],
      "libsqlite3.so.0": ["SQLite", "https://sqlite.org/"], "libbz2.so.1.0": ["bzip2", "https://sourceware.org/bzip2/"],
      "liblzma.so.5": ["xz", "https://tukaani.org/xz/"], "libexpat.so.1": ["Expat", "https://libexpat.github.io/"],
      "libmystery.so": ["", ""], "_tkinter.so": ["", ""],
    })
    for (const v of Object.values(names)) expect(v[0], "每个项目名后面都只跟一个发布页(或者空),没有许可名").not.toMatch(/MIT|BSD|LGPL|GPL|Apache|PSF/)
    expect(r.so_match, "名字像共享库 = lib*.so、lib*.so.1、lib*.so.1.0;扩展模块与目录不算").toEqual(
      { "libtcl9.0.so": true, "libmystery9.so.1.0": true, "_tkinter.cpython-311.so": false, "lib-dynload": false, "libfoo.txt": false, "lib.so": false })
    expect(r.zb_empty).toEqual({ license: "(登记里没写)", repo: "(登记里没写)", source: "(登记里没写)", agent_version: "(登记里没写)" })
    expect(r.zb_bare, "登记里没写的就写「没写」,不替它补一个").toEqual({ license: "(登记里没写)", repo: "(登记里没写)", source: "(登记里没写)", agent_version: "0.1.0" })
  }, 120_000)

  pyTest("verify_notice(构建与复核共用同一份代码):合格的包零问题;登记、声明文件、_site 的 METADATA / RECORD、_py/lib 清单被动过都点得出名", () => {
    const r = py(FIXTURE + String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_vn_")
try:
    stage, top, bundle, zb, plan, tar, kw = fake_package(work)
    en, ha, bb, _ = bl.inspect_tar(tar, set(kw["expect"]), bl.READ_NAMES, bl.site_meta_match)
    info = json.loads(bb[TOP + "/BUILD_INFO.json"].decode("utf-8"))
    N = TOP + "/" + NOTICES_NAME
    D = TOP + "/_site/pydantic-2.13.5.dist-info/"
    def case(label, fn):
        e2, h2, b2, i2 = copy.deepcopy(en), copy.deepcopy(ha), copy.deepcopy(bb), copy.deepcopy(info)
        fn(e2, h2, b2, i2)
        return label, bl.verify_notice(e2, h2, b2, i2, None, zb)
    def drop(arc):
        return lambda e, h, b, i: (e.pop(arc), h.pop(arc, None), b.pop(arc, None))
    cases = [
        # ① BUILD_INFO.licenses:五份,逐份对 size 与 sha256
        case("lic_sha", lambda e, h, b, i: i["licenses"][1].__setitem__("sha256", "0" * 64)),
        case("lic_size", lambda e, h, b, i: i["licenses"][2].__setitem__("size", 3)),
        case("lic_missing", lambda e, h, b, i: i.__setitem__("licenses", [x for x in i["licenses"] if x["path"] != "_zcode/LICENSE"])),
        case("apache_missing", lambda e, h, b, i: i.__setitem__("licenses", [x for x in i["licenses"] if x["path"] != "_zcode/LICENSE-APACHE-2.0.txt"])),
        case("notices_missing", lambda e, h, b, i: i.__setitem__("licenses", [x for x in i["licenses"] if x["path"] != NOTICES_NAME])),
        case("lic_not_list", lambda e, h, b, i: i.__setitem__("licenses", {})),
        case("lic_ghost", lambda e, h, b, i: i["licenses"].append({"path": "nope/LICENSE.txt", "size": 3, "sha256": "1" * 64})),
        case("lic_half", lambda e, h, b, i: i["licenses"].append({"path": "_bin/LICENSE.md"})),
        # ② 声明文件里该点名的
        case("tok_apache", lambda e, h, b, i: b.__setitem__(N, b[N].replace(b"_zcode/LICENSE-APACHE-2.0.txt", b""))),
        case("tok_repo", lambda e, h, b, i: b.__setitem__(N, b[N].replace(b"https://example.invalid/zcode", b"elsewhere"))),
        case("tok_version", lambda e, h, b, i: b.__setitem__(N, b[N].replace(b"0.16.5", b"0.16.4"))),
        case("tok_pbs", lambda e, h, b, i: b.__setitem__(N, b[N].replace("python-build-standalone".encode(), b"pbs"))),
        case("tok_psf", lambda e, h, b, i: b.__setitem__(N, b[N].replace("CPython 本体的许可是 PSF-2.0".encode(), b""))),
        case("tok_where", lambda e, h, b, i: b.__setitem__(N, b[N].replace("许可全文不在本包内".encode(), b""))),
        # ③④ _site:表与 METADATA 逐行相同;RECORD 在、指纹对得上
        case("site_row_edited", lambda e, h, b, i: b.__setitem__(N, b[N].replace(b"License-Expression: MIT", b"License-Expression: GPL-9.9"))),
        case("record_sha", lambda e, h, b, i: i["siteRecords"]["pydantic"].__setitem__("sha256", "0" * 64)),
        case("record_missing", drop(D + "RECORD")),
        case("record_not_list", lambda e, h, b, i: i.__setitem__("siteRecords", [])),
        case("site_missing", lambda e, h, b, i: i.__setitem__("site", {})),
        case("site_version", lambda e, h, b, i: i["site"].__setitem__("pydantic", "2.12.0")),
        case("unlicensed", lambda e, h, b, i: (b.__setitem__(D + "METADATA", b"Metadata-Version: 2.4\nName: pydantic\nVersion: 2.13.5\n\n"),
                                              drop(D + "licenses/LICENSE")(e, h, b, i))),
        case("no_metadata", drop(D + "METADATA")),
        # ⑥ _py/lib 的清单:登记、声明文件里的表、包内条目,三者一致
        case("libs_missing", lambda e, h, b, i: i.__setitem__("pySharedLibs", [])),
        case("libs_extra", lambda e, h, b, i: i["pySharedLibs"].append({"path": "_py/lib/libnope.so", "size": 3, "project": "", "homepage": ""})),
        case("libs_size", lambda e, h, b, i: i["pySharedLibs"][0].__setitem__("size", 99)),
        case("libs_project", lambda e, h, b, i: i["pySharedLibs"][1].__setitem__("project", "OpenSSL")),
        case("libs_table", lambda e, h, b, i: b.__setitem__(N, b[N].replace(b"| Tcl |", b"| Tk |"))),
        case("libs_not_list", lambda e, h, b, i: i.__setitem__("pySharedLibs", "none")),
    ]
    emit({"good": bl.verify_notice(en, ha, bb, info, None, zb), "n": len(cases), "cases": dict(cases),
          "build_side": bl.verify_notice(en, ha, bb, info, bl.site_license_rows(top)[0], zb),   # 构建第 ⑧ 步的调用方式
          "no_zb": bl.verify_notice(en, ha, bb, info, None),                                  # 不给 zb:不核上游仓库与版本
          "not_dict": bl.verify_notice(en, ha, bb, "not a dict", None, zb),                    # BUILD_INFO 本身有问题归别处报
          "same_rows": bl.site_rows_from_package(en, bb) == bl.site_license_rows(top)[0],
          "same_libs": bl.py_shared_libs(top) == bl.py_shared_libs_from_package(en)})
finally:
    shutil.rmtree(work, ignore_errors=True)
`)
    expect(r.good, joined(r.good)).toEqual([])
    expect(r.build_side).toEqual([])
    expect(r.no_zb).toEqual([])
    expect(r.not_dict, "BUILD_INFO 不是一个对象:由 build_info_problems 报,这里不重复").toEqual([])
    expect(r.same_rows, "复核那一侧从回读的条目表重算的 _site 表,与构建时从暂存目录读出来的一样").toBe(true)
    expect(r.same_libs, "_py/lib 的清单:扫暂存目录与按回读的条目表重列,结果一样(符号链接两边都不算)").toBe(true)
    const c = r.cases as Record<string, string[]>
    const want: [string, string][] = [
      ["lic_sha", "licenses 里的 _bin/LICENSE.md 与包内文件对不上"],
      ["lic_size", "licenses 里的 _zcode/LICENSE 与包内文件对不上"],
      ["lic_missing", "BUILD_INFO 的 licenses 里缺 _zcode/LICENSE"],
      ["apache_missing", "BUILD_INFO 的 licenses 里缺 _zcode/LICENSE-APACHE-2.0.txt"],
      ["notices_missing", "BUILD_INFO 的 licenses 里缺 LINUX-RUNTIMES-NOTICES.md"],
      ["lic_not_list", "BUILD_INFO.json 的 licenses 不是一个非空列表"],
      ["lic_ghost", "BUILD_INFO 的 licenses 登记了包里没有的文件:nope/LICENSE.txt"],
      ["lic_half", "BUILD_INFO.json 的 licenses 里有写得不全的条目"],
      ["tok_apache", "许可声明 LINUX-RUNTIMES-NOTICES.md 里没有提到 _zcode/LICENSE-APACHE-2.0.txt"],
      ["tok_repo", "里没有提到 https://example.invalid/zcode"],
      ["tok_version", "里没有提到 0.16.5"],
      ["tok_pbs", "里没有提到 https://github.com/astral-sh/python-build-standalone"],
      ["tok_psf", "里没有提到 CPython 本体的许可是 PSF-2.0"],
      ["tok_where", "里没有提到 许可全文不在本包内"],
      ["site_row_edited", "许可声明里的 _site 表与包内 METADATA 对不上:pydantic-2.13.5.dist-info"],
      ["record_sha", "BUILD_INFO 的 siteRecords 里 pydantic 的 RECORD 与包内文件对不上"],
      ["record_missing", "_site/pydantic-2.13.5.dist-info 里没有 pip 生成的 RECORD"],
      ["record_not_list", "BUILD_INFO.json 的 siteRecords 不是一个对象"],
      ["site_missing", "BUILD_INFO 的 site 里没有 pydantic 2.13.5"],
      ["site_version", "(或版本对不上):'2.12.0'"],
      ["unlicensed", "_site/pydantic-2.13.5.dist-info 既没有许可文件、也没有任何许可声明"],
      ["no_metadata", "包里没有 _site/*.dist-info/METADATA"],
      ["libs_missing", "BUILD_INFO 的 pySharedLibs 里缺 _py/lib/libmystery9.so.1.0"],
      ["libs_extra", "BUILD_INFO 的 pySharedLibs 里登记了包里没有的文件:_py/lib/libnope.so"],
      ["libs_size", "BUILD_INFO 的 pySharedLibs 里 _py/lib/libmystery9.so.1.0 与包内文件对不上"],
      ["libs_project", "BUILD_INFO 的 pySharedLibs 里 _py/lib/libpython3.11.so.1.0 与包内文件对不上"],
      ["libs_table", "许可声明里 _py/lib 那张表与包内文件对不上:`_py/lib/libtcl9.0.so`"],
      ["libs_not_list", "BUILD_INFO.json 的 pySharedLibs 不是一个列表"],
    ]
    for (const [k, text] of want) expect(joined(c[k]), k + " 没报出对应的问题:" + joined(c[k])).toContain(text)
    expect(r.n, "上面每个变体都要有断言").toBe(want.length)
    for (const [k, v] of Object.entries(c)) expect(v.length, k + " 应当报出问题").toBeGreaterThan(0)
  }, 180_000)
})

// ---------------------------------------------------------------- 需要 Python 的:latest、重定向与版本输出

describe("latest 与 zcode.cjs 的版本输出(评审 M1 / M2)", () => {
  pyTest("setup_url:latest 走 releases/latest/download,其余一律当 tag;资产名与 tag 按路径段转义", () => {
    const r = py(String.raw`
emit({
    "latest": bl.setup_url("o/r", "latest", "N.E.K.O.PluginWorkshop-Setup.exe"),
    "tag": bl.setup_url("o/r", "v1.2.84", "N.E.K.O.PluginWorkshop-Setup.exe"),
    "weird_tag": bl.setup_url("o/r", "v1 x/y?z", "a b.exe"),
    "repo": bl.setup_url("o r", "v1", "x.exe"),
    "tag_arg": bl.setup_url("o/r", "LATEST", "x.exe"),
})
`)
    expect(r.latest).toBe("https://github.com/o/r/releases/latest/download/N.E.K.O.PluginWorkshop-Setup.exe")
    expect(r.tag).toBe("https://github.com/o/r/releases/download/v1.2.84/N.E.K.O.PluginWorkshop-Setup.exe")
    expect(r.weird_tag, "tag 来自命令行:空格、斜杠、问号都转义,只能落在自己那个路径段里")
      .toBe("https://github.com/o/r/releases/download/v1%20x%2Fy%3Fz/a%20b.exe")
    expect(r.repo, "repo 是登记里的「所有者/仓库名」,原样放在主机名之后(不是外部文本)").toBe("https://github.com/o r/releases/download/v1/x.exe")
    expect(r.tag_arg, "只认小写的 latest 这个词,别的都当 tag").toBe("https://github.com/o/r/releases/download/LATEST/x.exe")
  }, 60_000)

  pyTest("tag_from_url:从重定向经过的地址里认 tag;只看最终地址是认不出的(对象存储上的地址里没有 tag)", () => {
    const r = py(String.raw`
hop = "https://github.com/o/r/releases/download/v1.2.9/N.E.K.O.PluginWorkshop-Setup.exe"
cdn = "https://objects.githubusercontent.com/repos/o/r/releases/1/assets/2?X-Amz-Algorithm=AWS4-HMAC-SHA256"
emit({
    "one": bl.tag_from_url(hop), "chain": bl.tag_from_url([hop, cdn]), "final_only": bl.tag_from_url([cdn]),
    "request_url": bl.tag_from_url("https://github.com/o/r/releases/latest/download/N.E.K.O.PluginWorkshop-Setup.exe"),
    "none": [bl.tag_from_url(""), bl.tag_from_url(None), bl.tag_from_url([])],
    "encoded": bl.tag_from_url("https://github.com/o/r/releases/download/v1%2B2/Setup.exe"),
    "query": bl.tag_from_url("https://github.com/o/r/releases/download/v1.2.84/Setup.exe?download=1"),
})
`)
    expect(r.one).toBe("v1.2.9")
    expect(r.chain).toBe("v1.2.9")
    expect(r.final_only, "GitHub 取 release 资产至少两跳,最终地址在对象存储上:这里没有 tag").toBe("")
    expect(r.request_url, "请求用的浮动地址 latest 本身也认不出").toBe("")
    expect(r.none).toEqual(["", "", ""])
    expect(r.encoded).toBe("v1+2")
    expect(r.query).toBe("v1.2.84")
  }, 60_000)

  pyTest("_Hops:在 urllib 真实的重定向链上,每一站都被记下来(相对的 Location 补全成绝对地址,User-Agent 跟着走);全程不发请求", () => {
    const r = py(String.raw`
import urllib.request
h = bl._Hops()
opener = urllib.request.build_opener(h)
opened = []
opener.open = lambda new, timeout=None: opened.append((new, timeout)) or new     # 把「发请求」换成「记下来」:这个用例不碰网络
start = urllib.request.Request("https://github.com/o/r/releases/latest/download/N.E.K.O.PluginWorkshop-Setup.exe",
                               headers={"User-Agent": "neko-workshop-linux-build"})
body = lambda: io.BytesIO(b"")                                          # urllib 的 http_error_302 会把传进去的响应体读掉并关上:每一跳给一个新的
start.timeout = 120                                                      # 真实流程里这一项由 OpenerDirector.open 设在请求上
second = h.http_error_302(start, body(), 302, "Found",
                          {"location": "/o/r/releases/download/v1.2.9/N.E.K.O.PluginWorkshop-Setup.exe"})
second.timeout = 120
third = h.http_error_302(second, body(), 302, "Found",
                         {"location": "https://objects.githubusercontent.com/repos/o/r/releases/1/assets/2?X-Amz-Algorithm=x"})
emit({"hops": h.hops, "tag": bl.tag_from_url(h.hops), "final": third.full_url, "tag_from_final": bl.tag_from_url(third.full_url),
      "ua": [q.get_header("User-agent") for q, _t in opened], "timeouts": [t for _q, t in opened], "opened_n": len(opened)})
`)
    expect(r.hops).toEqual([
      "https://github.com/o/r/releases/download/v1.2.9/N.E.K.O.PluginWorkshop-Setup.exe",
      "https://objects.githubusercontent.com/repos/o/r/releases/1/assets/2?X-Amz-Algorithm=x",
    ])
    expect(r.tag).toBe("v1.2.9")
    expect(r.final, "最终地址在对象存储上").toBe("https://objects.githubusercontent.com/repos/o/r/releases/1/assets/2?X-Amz-Algorithm=x")
    expect(r.tag_from_final, "只看最终地址就认不出 tag——这正是不能只存 final_url 的原因").toBe("")
    expect(r.opened_n, "每一跳都真的走到了 open()(这里被换成了记录)").toBe(2)
    expect(r.timeouts, "超时值跟着重定向走").toEqual([120, 120])
    expect(r.ua, "重定向后的请求仍带着 User-Agent(GitHub 的接口要它)").toEqual(["neko-workshop-linux-build", "neko-workshop-linux-build"])
  }, 60_000)

  pyTest("version_output_ok:输出里包含登记的版本串就算过;10.16.5、0.16.50 这种「看着像」的不算", () => {
    const r = py(String.raw`
ver = "0.16.5"
emit({
    "ok": {s: bl.version_output_ok(ver, s) for s in (
        "0.16.5", "  0.16.5  \n", "warn: 缺原生依赖\n0.16.5\n", "ZCode 0.16.5", "0.16.5 (build 12)", "0.16.5-beta", "v0.16.5")},
    "bad": {s: bl.version_output_ok(ver, s) for s in (
        "", "0.16.50", "10.16.5", "0.16.4", "0.16", "0.16.5.1", "0.16.50-beta", "None")},
    "no_want": [bl.version_output_ok("", "1.0"), bl.version_output_ok(None, "1.0")],
    "none": bl.version_output_ok(ver, None), "obj": bl.version_output_ok(ver, {"x": 1}),
})
`)
    for (const v of Object.values(r.ok as Record<string, boolean>)) expect(v, "应当算过").toBe(true)
    for (const [k, v] of Object.entries(r.bad as Record<string, boolean>)) expect(v, "不应当算过:" + k).toBe(false)
    expect(r.no_want, "登记里没有版本号:不放行").toEqual([false, false])
    expect(r.none).toBe(false)
    expect(r.obj).toBe(false)
  }, 60_000)
})

describe("登记文件与 BUILD_INFO", () => {
  pyTest("登记写全才放行:少一件、地址不是 https、没有哈希出处、哈希不是 64 位、缺 probe 都拒绝", () => {
    const r = py(FIXTURE + String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_reg_")
try:
    stage, top, bundle, zb, plan, tar, kw = fake_package(work)
    def rb(label, fn):
        b, z = copy.deepcopy(bundle), copy.deepcopy(zb)
        fn(b, z)
        return label, boom(lambda: bl.expected_hashes(b, z))
    cases = [
        rb("no_bun", lambda b, z: b.__setitem__("files", [f for f in b["files"] if f["path"] != "_bin/bun"])),
        rb("http", lambda b, z: b["files"][0].__setitem__("url", "http://example.invalid/bun.zip")),
        rb("latest", lambda b, z: b["files"][0].__setitem__("url", "https://example.invalid/latest/bun.zip")),
        rb("no_hash_source", lambda b, z: b["files"][0].__setitem__("hash_source", "")),
        rb("bad_sha", lambda b, z: b["files"][0].__setitem__("archive_sha256", "zz")),
        rb("bad_file_sha", lambda b, z: b["files"][1].__setitem__("sha256", "nothex")),
        rb("no_probe", lambda b, z: b["files"][2].pop("probe")),
        rb("zcode_no_upstream", lambda b, z: z["files"][0].__setitem__("upstream", "")),
        rb("zcode_missing", lambda b, z: z.__setitem__("files", [f for f in z["files"] if f["path"] != "zcode.cjs"])),
        # 许可全文的登记(发布前的硬条件):少哪一样都不行
        rb("no_license", lambda b, z: b["files"][0].pop("license")),
        rb("license_wrong_path", lambda b, z: b["files"][0]["license"].__setitem__("path", "_bin/LICENSE.txt")),
        rb("license_no_file", lambda b, z: b["files"][0]["license"].pop("file")),
        rb("license_no_member", lambda b, z: b["files"][1]["license"].pop("member")),
        rb("license_http", lambda b, z: b["files"][2]["license"].__setitem__("source", "http://example.invalid/x")),
        rb("license_bad_sha", lambda b, z: b["files"][0]["license"].__setitem__("sha256", "nothex")),
        rb("no_apache", lambda b, z: b["zcode"].pop("licenseFile")),
        rb("apache_no_file", lambda b, z: b["zcode"]["licenseFile"].pop("file")),
        rb("apache_wrong_path", lambda b, z: b["zcode"]["licenseFile"].__setitem__("path", "_zcode/LICENSE-Apache.txt")),
    ]
    emit({"keys": sorted(bl.expected_hashes(bundle, zb)), "cases": dict(cases)})
finally:
    shutil.rmtree(work, ignore_errors=True)
`)
    expect(r.keys).toEqual([
      P("_bin/bun"), P("_bin/LICENSE.md"), P("_py/bin/python3.11"), P("_py/lib/python3.11/LICENSE.txt"), P("_zcode/LICENSE"),
      P("_zcode/LICENSE-APACHE-2.0.txt"), P("_zcode/node"), P("_zcode/provider/zcode-builtin.json"), P("_zcode/zcode.cjs"),
    ].sort())
    const c = r.cases as Record<string, string>
    expect(c.no_bun).toContain("缺少 bun 的登记")
    expect(c.http).toContain("不是 https 地址")
    expect(c.latest).toContain("浮动地址 latest")
    expect(c.no_hash_source).toContain("没写 hash_source")
    expect(c.bad_sha).toContain("archive_size / archive_sha256 没写对")
    expect(c.bad_file_sha).toContain("size / sha256(包内那个文件本身的)没写对")
    expect(c.no_probe).toContain("缺 probe")
    expect(c.zcode_no_upstream).toContain("没有 upstream/hash_source")
    expect(c.zcode_missing).toContain("缺少 zcode.cjs 的登记")
    expect(c.no_license).toContain("没有登记 license")
    expect(c.license_wrong_path).toContain("license.path 是 '_bin/LICENSE.txt'")
    expect(c.license_no_file).toContain("license 没写 file")
    expect(c.license_no_member).toContain("license 没写 member")
    expect(c.license_http).toContain("license.source 不是 https 地址")
    expect(c.license_bad_sha).toContain("license.size / license.sha256 没写对")
    expect(c.no_apache).toContain("没有登记 licenseFile")
    expect(c.apache_no_file).toContain("licenseFile 没写 file")
    expect(c.apache_wrong_path).toContain("licenseFile.path 是 '_zcode/LICENSE-Apache.txt'")
  }, 120_000)

  pyTest("BUILD_INFO:字段齐全且与两份登记、包内版本一致才通过", () => {
    const r = py(FIXTURE + String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_bi_")
try:
    stage, top, bundle, zb, plan, tar, kw = fake_package(work)
    info = build_info(bundle, zb, top)
    def mut(label, fn, ver="1.2.85"):
        x = copy.deepcopy(info)
        fn(x)
        return label, bl.build_info_problems(x, bundle, zb, ver)
    cases = [
        mut("version_vs_package", lambda x: None, "1.2.84"),
        mut("platform", lambda x: x.__setitem__("platform", "win32-x64")),
        mut("commit", lambda x: x.__setitem__("commit", "abc")),
        mut("generator", lambda x: x.__setitem__("generator", "workbench/build_payload.py")),
        mut("epoch", lambda x: x.__setitem__("sourceDateEpoch", -1)),
        mut("site", lambda x: x.__setitem__("site", {})),
        mut("no_python", lambda x: x["runtimes"].pop("python")),
        mut("bun_archive", lambda x: x["runtimes"]["bun"].__setitem__("sha256", "0" * 64)),
        mut("python_file", lambda x: x["runtimes"]["python"].__setitem__("fileSha256", "0" * 64)),
        mut("node_version", lambda x: x["runtimes"]["node"].__setitem__("version", "v22.0.0")),
        mut("agent", lambda x: x["zcode"].__setitem__("agentVersion", "0.0.1")),
        mut("no_site_key", lambda x: x.pop("site")),
        mut("no_site_records_key", lambda x: x.pop("siteRecords")),
        mut("no_licenses_key", lambda x: x.pop("licenses")),
        mut("no_py_libs_key", lambda x: x.pop("pySharedLibs")),
    ]
    emit({"good": bl.build_info_problems(info, bundle, zb, "1.2.85"), "cases": dict(cases), "n": len(cases),
          "not_dict": bl.build_info_problems([1, 2], bundle, zb, None),
          "missing": bl.build_info_problems({"ref": "x"}, bundle, zb, None),
          "has": {k: info[k] is not None for k in ("licenses", "siteRecords")}})
finally:
    shutil.rmtree(work, ignore_errors=True)
`)
    expect(r.good).toEqual([])
    const c = r.cases as Record<string, string[]>
    expect(joined(c.version_vs_package)).toContain("与包内 package.json 的 '1.2.84' 不一致")
    expect(joined(c.platform)).toContain("platform 是 'win32-x64'")
    expect(joined(c.commit)).toContain("40 位提交号")
    expect(joined(c.generator)).toContain("不是 build_linux.py 出的包")
    expect(joined(c.epoch)).toContain("sourceDateEpoch 不是非负整数")
    expect(joined(c.site)).toContain("site 不是")
    expect(joined(c.no_python)).toContain("runtimes 里缺 python")
    expect(joined(c.bun_archive)).toContain("bun 压缩包 size/sha256")
    expect(joined(c.python_file)).toContain("python 文件级 size/sha256")
    expect(joined(c.node_version)).toContain("node 版本 'v22.0.0'")
    expect(joined(c.agent)).toContain("zcode.agentVersion '0.0.1'")
    expect(joined(c.no_site_key)).toContain("缺字段:site")
    expect(joined(c.no_site_records_key)).toContain("缺字段:siteRecords")
    expect(joined(c.no_licenses_key)).toContain("缺字段:licenses")
    expect(joined(c.no_py_libs_key)).toContain("缺字段:pySharedLibs")
    expect(r.n).toBe(15)
    expect(r.not_dict).toEqual(["BUILD_INFO.json 不是一个 JSON 对象"])
    expect(joined(r.missing)).toContain("缺字段:commit")
    expect(r.missing.join()).toContain("缺字段:licenses")
    expect(r.has, "合格的 BUILD_INFO 里要有 licenses 与 siteRecords").toEqual({ licenses: true, siteRecords: true })
  }, 120_000)

  pyTest("requirements-linux.txt 解析:真实清单读得出;范围写法与重复项要报错;_site 的 dist-info 读得出", () => {
    const r = py(String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_req_")
try:
    with open(os.path.join(ROOT, "workbench", "requirements-linux.txt"), encoding="utf-8") as f:
        req = bl.parse_requirements(f.read())
    sd = os.path.join(work, "site")
    for d in ("pydantic-2.13.5.dist-info", "pydantic_core-2.41.5.dist-info", "annotated_doc-0.0.5.dist-info", "pydantic"):
        os.makedirs(os.path.join(sd, d))
    weird = os.path.join(work, "weird")
    os.makedirs(os.path.join(weird, "justsuffix.dist-info"))
    out = {"req": [list(x) for x in req], "n": len(req),
           "range": boom(lambda: bl.parse_requirements("x>=1\n")),
           "space": boom(lambda: bl.parse_requirements("x == 1\n")),
           "dup": boom(lambda: bl.parse_requirements("x\nX\n")),
           "empty": boom(lambda: bl.parse_requirements("# 只有注释\n")),
           "site": bl.site_versions(sd),
           "weird": boom(lambda: bl.site_versions(weird)),
           "norm": [bl.norm_dist(n) for n in ("annotated_doc", "annotated-doc", "annotated.doc", "pydantic_core")]}
finally:
    shutil.rmtree(work, ignore_errors=True)
emit(out)
`)
    const req = new Map(r.req as [string, string | null][])
    expect(req.get("pydantic")).toBe("2.13.5")
    expect(req.get("orjson")).toBeNull()
    expect(r.n).toBe(19)
    expect(r.range, "范围等于没钉").toContain("第 1 行不是")
    expect(r.space).toContain("第 1 行不是")
    expect(r.dup).toContain("出现了两次")
    expect(r.empty).toContain("是空的")
    expect(r.site).toEqual({ annotated_doc: "0.0.5", pydantic: "2.13.5", pydantic_core: "2.41.5" })
    expect(r.weird, "不是「名字-版本.dist-info」的目录要报错,不能悄悄跳过").toContain("看不懂 _site 里的 dist-info 目录名")
    expect(r.norm).toEqual(["annotated-doc", "annotated-doc", "annotated-doc", "pydantic-core"])
  }, 60_000)
})

describe("复核 check():对成品走一遍", () => {
  pyTest("合格的包 ok=true、问题清单为空;每种变体都查得出对应的那句话", () => {
    const r = py(FIXTURE + String.raw`
work = tempfile.mkdtemp(prefix="neko_linux_chk_")
try:
    stage, top, bundle, zb, plan, tar, kw = fake_package(work)
    res = chk.check(tar, bundle, zb, PAYLOAD_SRC)
    out = {"ok": res["ok"], "problems": res["problems"], "counts": res["counts"], "modes": res["modes"],
           "executables": res["executables"], "links": res["links"],
           "hashes_ok": {k: v["ok"] for k, v in res["hashes"].items()},
           "required_bad": [x["path"] for x in res["required"] if not x["ok"]],
           "render_last": chk.render(res)[-1],
           "link_names": sorted(n[len(TOP) + 1:] for n, e in bl.inspect_tar(tar)[0].items() if e["kind"] == "link")}
    def variant(plan_fn=None, tree_fn=None):
        w2 = tempfile.mkdtemp(dir=work)
        stage, top, bundle, zb, plan, _tar, kw = fake_package(w2)
        if tree_fn:
            tree_fn(top, bundle, zb)
            plan = plan_of(stage)
        if plan_fn:
            for info, _p in plan:
                plan_fn(info)
        t2 = os.path.join(w2, "pkg.tar.gz")
        bl.write_tar(plan, t2, EPOCH)
        r2 = chk.check(t2, bundle, zb, PAYLOAD_SRC)
        return [r2["problems"], r2["ok"]]
    def drop_build_info(top, bundle, zb):
        os.remove(os.path.join(top, "BUILD_INFO.json"))
    def old_version(top, bundle, zb):
        info = build_info(bundle, zb, top)
        info["version"] = "1.2.84"
        write_info(top, info)
    def runtime_leak(top, bundle, zb):
        os.makedirs(os.path.join(top, "runtime"))
        with open(os.path.join(top, "runtime", "studio.log"), "w") as f:
            f.write("x")
    def swap_bun(top, bundle, zb):
        with open(os.path.join(top, "_bin", "bun"), "wb") as f:
            f.write(b"OTHER BUN!")     # 登记是按原来的内容算的:内容换了,哈希就对不上
    def start_crlf(top, bundle, zb):
        with open(os.path.join(top, "start.sh"), "wb") as f:
            f.write(b"#!/bin/sh\r\n")
    def license_swapped(top, bundle, zb):
        with open(os.path.join(top, "_bin", "LICENSE.md"), "wb") as f:
            f.write(b"OTHER LICENSE")        # 登记是按原来的内容算的:内容换了,哈希就对不上
    def apache_swapped(top, bundle, zb):
        with open(os.path.join(top, "_zcode", "LICENSE-APACHE-2.0.txt"), "wb") as f:
            f.write(b"NOT THE APACHE LICENSE")
    def notices_edited(top, bundle, zb):
        # 构建之后有人动了声明文件:BUILD_INFO.licenses 里记的 sha256 就对不上了
        with open(os.path.join(top, NOTICES_NAME), "ab") as f:
            f.write("\n被人改过的一行\n".encode("utf-8"))
    def unlicensed_pkg(top, bundle, zb):
        # 包里多了一个既没有许可文件、也没有任何许可声明的 dist-info
        d = os.path.join(top, "_site", "nolicense-1.0.dist-info")
        os.makedirs(d)
        put(top, "_site/nolicense-1.0.dist-info/METADATA", "Metadata-Version: 2.1\nName: nolicense\nVersion: 1.0\n\n")
        put(top, "_site/nolicense-1.0.dist-info/RECORD", "nolicense/__init__.py,sha256=AAAA,0\n")
        put(top, "_site/nolicense/__init__.py", b"")
    def extra_shared_lib(top, bundle, zb):
        # 包里多了一个名字像共享库的文件:BUILD_INFO.pySharedLibs 与声明文件里的表都会对不上
        put(top, "_py/lib/libsecret1.so", b"\x7fELF sneaked in")
    out["variants"] = {
        "start_not_exec": variant(plan_fn=lambda i: setattr(i, "mode", 0o644) if i.name.endswith("/start.sh") else None),
        "no_build_info": variant(tree_fn=drop_build_info),
        "old_version": variant(tree_fn=old_version),
        "runtime_leak": variant(tree_fn=runtime_leak),
        "bun_swapped": variant(tree_fn=swap_bun),
        "start_crlf": variant(tree_fn=start_crlf),
        "license_swapped": variant(tree_fn=license_swapped),
        "apache_swapped": variant(tree_fn=apache_swapped),
        "notices_edited": variant(tree_fn=notices_edited),
        "unlicensed_pkg": variant(tree_fn=unlicensed_pkg),
        "extra_shared_lib": variant(tree_fn=extra_shared_lib),
    }
    # _py/bin/python3 变成普通文件条目(用不保留符号链接的工具解出来就是这个样子):条目表层面的变体,各平台都做
    w3 = tempfile.mkdtemp(dir=work)
    _s, top3, b3, z3, plan3, _t, _k = fake_package(w3)
    real = os.path.join(top3, "_py", "bin", "python3.11")      # 3 个字节的假解释器:拿它的内容当「普通文件的 python3」
    file_ti = tarfile.TarInfo(TOP + "/_py/bin/python3")
    file_ti.size, file_ti.mode, file_ti.mtime = os.path.getsize(real), 0o755, EPOCH
    file_ti.uid = file_ti.gid = 0
    file_ti.uname = file_ti.gname = ""
    plan3 = sorted([(i, p) for i, p in plan3 if i.name != TOP + "/_py/bin/python3"] + [(file_ti, real)], key=lambda it: it[0].name)
    t3 = os.path.join(w3, "file.tar.gz")
    bl.write_tar(plan3, t3, EPOCH)
    r3 = chk.check(t3, b3, z3, PAYLOAD_SRC)
    out["variants"]["python3_as_file"] = [r3["problems"], r3["ok"]]
    # 真符号链接才能做的变体(POSIX):把夹具里那条 _py/lib/libtcl.so 改成指向一个不存在的名字 → check() 要把它列进 dangling 并点名
    if os.name == "posix":
        w4 = tempfile.mkdtemp(dir=work)
        _s, top4, b4, z4, plan4, _t, _k = fake_package(w4)
        os.remove(os.path.join(top4, "_py", "lib", "libtcl.so"))
        os.symlink("libnope.so", os.path.join(top4, "_py", "lib", "libtcl.so"))
        t4 = os.path.join(w4, "dangling.tar.gz")
        bl.write_tar(plan_of(_s), t4, EPOCH)
        r4 = chk.check(t4, b4, z4, PAYLOAD_SRC)
        out["dangling"] = {"names": r4["links"]["dangling"], "ok": r4["ok"], "problems": r4["problems"]}
    else:
        out["dangling"] = "skipped"
    out["good_licenses"] = res["licenses"]
    out["good_rows"] = res["site_licenses"]
    out["good_libs"] = res["py_shared_libs"]
finally:
    shutil.rmtree(work, ignore_errors=True)
emit(out)
`)
    expect(r.ok, joined(r.problems)).toBe(true)
    expect(r.problems).toEqual([])
    expect(r.counts.entries).toBeGreaterThan(20)
    expect(r.counts.other).toBe(0)
    // 符号链接条目:名字与条数都要对上。POSIX 上夹具真建了两条——python3 → python3.11(必查的那一条),与 _py/lib/libtcl.so → libtcl9.0.so
    // (用来验「共享库清单只算普通文件,不算符号链接」);Windows 上建不了符号链接,只有手搓进条目表的 python3 一条。
    // ubuntu 首跑时这里写死了 1:条数跟着平台走,但每个平台上是几条、叫什么名字,都写死
    const linkNames = POSIX ? ["_py/bin/python3", "_py/lib/libtcl.so"] : ["_py/bin/python3"]
    expect(r.link_names, "tar 里实际的符号链接条目").toEqual(linkNames)
    expect(r.counts.links, "check() 数出来的符号链接条数,要与 tar 里实际的逐条对得上").toBe(linkNames.length)
    expect(r.links.absolute_or_outside, "没有指向包外或绝对路径的链接").toEqual([])
    expect(r.links.dangling, "没有指不到东西的链接").toEqual([])
    if (POSIX) {
      expect(r.dangling.names).toEqual([P("_py/lib/libtcl.so")])
      expect(r.dangling.ok).toBe(false)
      expect(joined(r.dangling.problems)).toContain("符号链接指不到包里的任何条目:_py/lib/libtcl.so -> libnope.so")
    } else {
      expect(r.dangling).toBe("skipped")
    }
    expect(r.required_bad).toEqual([])
    expect(Object.values(r.hashes_ok as Record<string, boolean>).every(Boolean)).toBe(true)
    expect(Object.keys(r.hashes_ok), "三件运行时 + 四份许可全文 + zcode 两件").toHaveLength(9)
    for (const rel of ["_bin/bun", "_zcode/node", "start.sh", "_py/bin/python3.11"]) expect(r.executables, rel).toContain(rel)
    expect(r.executables).not.toContain("_zcode/zcode.cjs")
    expect(r.render_last).toBe("结论:通过")
    const v = r.variants as Record<string, [string[], boolean]>
    expect(joined(v.start_not_exec)).toContain("模式位不对:start.sh 是 0644,应为 0755")
    expect(joined(v.no_build_info)).toContain("包内没有 BUILD_INFO.json")
    expect(joined(v.old_version)).toContain("与包内 package.json 的 '1.2.85' 不一致")
    expect(joined(v.runtime_leak)).toContain("禁含条目出现:runtime/studio.log(runtime/)")
    expect(joined(v.bun_swapped)).toContain("哈希与登记不符:_bin/bun(登记在 linux_bundle.json)")
    expect(joined(v.start_crlf)).toContain("start.sh 不是以「#!/bin/sh」加 LF 开头")
    // 许可声明(发布前的硬条件):每一种被动过的情况都要点得出名
    expect(joined(v.license_swapped)).toContain("哈希与登记不符:_bin/LICENSE.md(登记在 linux_bundle.json(license))")
    expect(joined(v.apache_swapped)).toContain("哈希与登记不符:_zcode/LICENSE-APACHE-2.0.txt")
    expect(joined(v.notices_edited)).toContain("licenses 里的 LINUX-RUNTIMES-NOTICES.md 与包内文件对不上")
    expect(joined(v.unlicensed_pkg)).toContain("_site/nolicense-1.0.dist-info 既没有许可文件、也没有任何许可声明")
    expect(joined(v.extra_shared_lib)).toContain("BUILD_INFO 的 pySharedLibs 里缺 _py/lib/libsecret1.so")
    expect(joined(v.extra_shared_lib)).toContain("许可声明里 _py/lib 那张表与包内文件对不上")
    expect(joined(v.python3_as_file)).toContain("必查条目不是符号链接:_py/bin/python3(是 file")
    for (const [label, [probs, ok]] of Object.entries(v)) expect(ok, label + " 应当不通过:" + joined(probs)).toBe(false)
    // 合格的包:五份许可文件逐份核对通过;_site 许可表照实抄了 METADATA;_py/lib 的清单只认得出该认的
    const gl = r.good_licenses as { path: string; ok: boolean }[]
    expect(gl.map((x) => x.path)).toEqual([NOTICES, "_bin/LICENSE.md", "_zcode/LICENSE", "_zcode/LICENSE-APACHE-2.0.txt", "_py/lib/python3.11/LICENSE.txt"])
    expect(gl.every((x) => x.ok), JSON.stringify(gl)).toBe(true)
    const rows = r.good_rows as { name: string; version: string; statement: string; license_files: string[] }[]
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ name: "pydantic", version: "2.13.5", statement: "License-Expression: MIT" })
    expect(rows[0].license_files).toEqual(["_site/pydantic-2.13.5.dist-info/licenses/LICENSE"])
    const libs = r.good_libs as { path: string; size: number; project: string; homepage: string }[]
    expect(libs.map((x) => [x.path, x.project, x.homepage]), "只收 _py/lib 下 lib*.so* 的普通文件:扩展模块不算;认不出的只写文件名").toEqual([
      ["_py/lib/libmystery9.so.1.0", "", ""],
      ["_py/lib/libpython3.11.so.1.0", "CPython 本体(Python Software Foundation)", ""],
      ["_py/lib/libtcl9.0.so", "Tcl", "https://www.tcl.tk/"],
    ])
    expect(libs.map((x) => x.size)).toEqual([18, 2, 14])
  }, 180_000)

  pyTest("命令行真的能用:--json 时 stdout 只有 JSON、报告走 stderr;人看的模式打印结论;有问题时退出码 1", () => {
    if (!PY.path) throw new Error(PY.why)
    const dir = mkdtempSync(join(tmpdir(), "neko-linux-cli-"))
    try {
      // 命令行进程里没有「把门槛调小」这一说:假 bun 与假 start.sh 按脚本真实的门槛撑够体积
      const made = py(FIXTURE + String.raw`
work = sys.argv[2]
stage, top, bundle, zb, plan, tar, kw = fake_package(work, real_limits=True)
def dump(name, data):
    with open(os.path.join(work, name), "w", encoding="utf-8", newline="\n") as f:
        f.write(data if isinstance(data, str) else json.dumps(data))
dump("bundle.json", bundle)
dump("zb.json", zb)
dump("payload_src.py", PAYLOAD_SRC)
dump("narrow.py", PAYLOAD_SRC.replace('"start.sh",', ""))       # 白名单里没有 start.sh 的旧口径
emit({"dir": work})
`, [dir])
      const common = [...PY_ARGS, join(ROOT, "tools", "check_linux_package.py"), join(made.dir, "pkg.tar.gz"),
        "--bundle", join(made.dir, "bundle.json"), "--zcode-bundle", join(made.dir, "zb.json")]
      const runCli = (extra: string[]) => spawnSync(PY.path, [...common, ...extra], { encoding: "utf8", env: PY_ENV, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })

      const pass = runCli(["--payload-gates", join(made.dir, "payload_src.py"), "--json"])
      expect(pass.status, pass.stderr).toBe(0)
      const parsed = JSON.parse(pass.stdout)
      expect(parsed.ok, JSON.stringify(parsed.problems)).toBe(true)
      expect(parsed.package.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(parsed.hashes["_bin/bun"].ok).toBe(true)
      expect(pass.stderr, "--json 时人看的报告走 stderr").toContain("结论:通过")

      const human = runCli(["--payload-gates", join(made.dir, "payload_src.py")])
      expect(human.status).toBe(0)
      for (const s of ["== Linux 首装包复核 ==", "结论:通过", "✓ _bin/bun", "0755", "BUILD_INFO.json:ref=v1.2.85", "_site   1 个包:pydantic 2.13.5"]) {
        expect(human.stdout, "人看的报告缺:" + s).toContain(s)
      }

      const narrow = runCli(["--payload-gates", join(made.dir, "narrow.py"), "--json"])
      expect(narrow.status, "白名单里没有 start.sh 的口径下,带着 start.sh 的包要判不通过").toBe(1)
      expect(JSON.parse(narrow.stdout).problems.join()).toContain("白名单之外的条目:start.sh")

      const missing = spawnSync(PY.path, [...PY_ARGS, join(ROOT, "tools", "check_linux_package.py"), join(made.dir, "nope.tar.gz"), "--json"],
        { encoding: "utf8", env: PY_ENV, windowsHide: true })
      expect(missing.status).toBe(1)
      expect(JSON.parse(missing.stdout).ok).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 240_000)
})
