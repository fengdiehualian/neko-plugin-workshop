"""组装 Windows 首装的运行时包 NEKO-runtimes-win-x64.zip(只在 Windows 上跑)。

为什么要这个包:v1.2.26 起 `_bin`(bun)、`_py`(Python)、`_site` 不再进载荷,而 start.cmd 离了 bun 起不来——
全新机器用安装包装完启动不了,只有早期完整包(v1.2.3 便携 zip、≤v1.2.15 的 Setup.exe)里才有这些文件。
这个脚本把三样从官方来源重新取回来,核过哈希、装好 _site、写好许可声明,打成一个 zip;make-setup-iexpress.py
把它的 sha256 钉进安装器。v1.2.87 至 v1.2.88:新机器首装时安装器自己联网下载、核对、解进安装目录;
**v1.2.89 起(用户 2026-12-08 定「把所有要用到的全部放进 exe」「码云先不管」):这个包原样打进 Setup.exe,首装不用联网**,
但它照旧单独发布(老版本的安装器、手工修复的人还用得上)。本文件生成的说明文字已按新做法改写;
v1.2.89 的安装器里带的仍是 v1.2.87 组装的那一份运行时包(字节不变,所以 _site 不随 PyPI 漂),它里面的说明是当时生成的。

为什么不直接并进 Setup.exe(v1.2.87 时的理由,留作来龙去脉):三样加上载荷超过 100 MB,码云发布页单个附件传不上去;而码云通道的应用内更新
必须是单文件 Setup.exe(已签名清单核对的是整包的资产名与字节数,分卷没有清单字段)。详见 win_bundle.json 的 bundle.why。
(v1.2.90 起这条限制解除了:更新客户端会认码云上的分卷、下齐拼回整包再按整包核清单,大安装包在码云上按分卷放,见 release_tls.py。)

产物解开后的样子(直接解在工坊文件夹里,和 start.cmd 同级):
    _bin/bun.exe  _bin/LICENSE.md
    _py/     CPython 3.11(python-build-standalone 的 install_only_stripped 版,python.exe 在根上,带 venv / ensurepip / pip)
    _site/   用随包 Python 原生装的第三方库
    WINDOWS-RUNTIMES-NOTICES.md   随附运行时的许可声明(索引 + _site 许可表 + _py 里随包的库文件清单,构建时生成)
    RUNTIME_INFO.json             这次装的到底是哪一版(压缩包哈希、_site 各包版本、各 dist-info 的 RECORD 指纹)
不带 _engine:运行时包只有 bun、Python 和 _site。OpenCode 引擎自 v1.2.89 起由安装器另带(build_extras.py 的 engine.tar.xz),
底座默认用随包的 ZCode。

许可声明(发布前的硬条件):运行时包是 bun、CPython 和 _site 各包的独立再分发,许可要求随包附上声明。
_site 每个包的许可从它的 dist-info/METADATA 照实抄进声明文件,既没有许可文件、也没有任何许可声明的包拒绝出包。

「可复现」管到哪:两件运行时有登记哈希,源码有登记地址;_site 不在此列(清单里不钉的 10 个随 PyPI 漂,
钉了的 9 个也没有 --require-hashes)。能做到的是留痕:RUNTIME_INFO.json 的 site 记每个包实际装到的版本,
siteRecords 记各 dist-info 里 pip 生成的 RECORD 的 sha256。

用法(只在 Windows 上):
    python -I -B workbench/build_win_runtimes.py --out build/NEKO-runtimes-win-x64.zip [--cache 目录] [--index-url 地址] [--keep-work]
环境变量 HTTPS_PROXY 之类的代理设置照常被 urllib 认(下载两件官方压缩包用);pip 用 --isolated,只认命令行。
--out 的文件名必须就是登记里的 bundle.name:安装器按这个名字到发布页下载。

本文件前半部分是不碰网络的纯函数(读登记、出厂检查、许可声明),test/win-runtimes.test.ts 拿出来在 Windows 上单测;
后半部分是只有在 Windows 上才有意义的组装流程。make-setup-iexpress.py 复用 verify_bundle 对成品再核一遍。
"""
import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import sys
import tempfile
import time
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_linux as bl  # noqa: E402  复用它的纯函数与下载(哈希、防穿越解包、_site 许可表、fetch)

BuildError = bl.BuildError
PLATFORM = "win-x64"
GENERATOR = "workbench/build_win_runtimes.py"
REGISTRY = "workbench/win_bundle.json"
NOTICES_NAME = "WINDOWS-RUNTIMES-NOTICES.md"
INFO_NAME = "RUNTIME_INFO.json"
ROLES = ("bun", "python")
# 包里只许出现这些(白名单闸,理由同 build_payload.allow_prefix):三样运行时,加声明与留痕两份文件
ALLOW = ("_bin/", "_py/", "_site/", NOTICES_NAME, INFO_NAME)
# 第一版不带、也不该出现在运行时包里的东西:OpenCode 引擎、运行期与工作区(必须干净)、第三方语料、
# 随包 ZCode(它在载荷里)、pip 装进 _site/bin 的命令行入口(shebang 指向构建机,搬走跑不起来)
FORBIDDEN = ("_engine/", "runtime/", "workspace/", "market-corpus/", "_zcode/", "_site/bin/")
# 必查表(路径, 最小字节):少了就是没装进去或装了残件。写成模块级常量是为了单测能调小——测试里的假 bun 只有几个字节
REQUIRED = (
    ("_bin/bun.exe", 50_000_000),            # 实际 86MB
    ("_bin/LICENSE.md", 10_000),             # Bun 上游 LICENSE.md 实际 17,006 字节
    ("_py/python.exe", 50_000),              # 实际 91,648 字节(工坊的 pythonPath 指向它)
    ("_py/python311.dll", 1_000_000),        # 解释器本体,实际 5,844,480 字节
    ("_py/LICENSE.txt", 10_000),             # CPython 的 PSF-2.0 全文,实际 25,066 字节
    ("_site/pydantic/__init__.py", 100),
    ("_site/pydantic_core/__init__.py", 100),
    ("_site/fastapi/__init__.py", 100),
    ("_site/httpx/__init__.py", 100),
    ("_site/psutil/__init__.py", 100),
    (NOTICES_NAME, 400),
    (INFO_NAME, 100),
)
# 各版本更新客户端挑资产用的两条正则(wb-agent-lib.mjs 的 pickReleaseAsset 与它之前的 find 写法):
# 「先挑名字命中 payload|setup|workshop 的 zip,否则挑第一个 exe」,并且跳过名字命中 linux|darwin|macos|arm64|aarch64 的。
# 运行时包的名字两组都不许命中,否则会被老客户端当成更新包去装
CLIENT_PICK_RE = re.compile(r"payload|setup|workshop", re.I)
CLIENT_SKIP_RE = re.compile(r"linux|darwin|macos|arm64|aarch64", re.I)
# pydantic_core 必须是 Windows 的二进制轮子(cp311-win_amd64 的 .pyd):装成纯 Python 回退或别的 ABI 都是坏的。
# 体积门槛写成模块级常量,单测里的假包才能调小(真的这个文件 2MB 上下)
PYDANTIC_CORE_PYD_RE = re.compile(r"^_site/pydantic_core/_pydantic_core\.cp311-win_amd64\.pyd$")
PYDANTIC_CORE_PYD_MIN = 1_000_000
# _py 里随包的库文件 → 上游项目。只列有把握的;认不出的不写项目、不写地址。
# 这里不写任何许可名:除 CPython 本体外,这些库的许可全文不在本包内,NOTICE 只指路「见该项目的发布页」。
# (本机只读核对过登记的那个 Python 压缩包:_py/DLLs 下是 libcrypto-3-x64、libffi-8、libssl-3-x64、sqlite3、
#  tcl86t、tk86t、zlib1 七个 .dll;根上还有 vcruntime140、vcruntime140_1 两个;python3.dll / python311.dll 是 CPython 本体)
WIN_DLL_PROJECTS = (
    ("libcrypto", "OpenSSL", "https://openssl-library.org/"),
    ("libssl", "OpenSSL", "https://openssl-library.org/"),
    ("libffi", "libffi", "https://sourceware.org/libffi/"),
    ("sqlite3", "SQLite", "https://sqlite.org/"),
    ("tcl86t", "Tcl", "https://www.tcl.tk/"),
    ("tk86t", "Tk", "https://www.tcl.tk/"),
    ("zlib1", "zlib", "https://zlib.net/"),
    ("vcruntime140", "Microsoft Visual C++ 运行库(随 python-build-standalone 的构建附带)", ""),
)
_HEX64 = bl._HEX64
_TAG_RE = re.compile(r"^v\d+\.\d+\.\d+$")


# ---------------------------------------------------------------- 纯函数:读登记

def bundle_name(bundle):
    """运行时包的文件名:登记里的 bundle.name。名字要经得起两条正则(见 CLIENT_PICK_RE 上面那段注释),否则拒绝出包。"""
    b = bundle.get("bundle") if isinstance(bundle, dict) else None
    name = str((b or {}).get("name") or "")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*\.zip", name):
        raise BuildError("win_bundle.json 的 bundle.name 不是合法的 zip 文件名:%r" % name)
    if CLIENT_PICK_RE.search(name):
        raise BuildError("运行时包的名字 %r 命中了更新客户端「先挑 zip」的正则(payload|setup|workshop):"
                         "老客户端会把它当成更新包去装。换一个名字(登记里的 bundle.nameRule 写了要求)" % name)
    if CLIENT_SKIP_RE.search(name):
        raise BuildError("运行时包的名字 %r 命中了更新客户端「跳过别的平台」的正则(linux|darwin|macos|arm64|aarch64)"
                         "——这次不致命,但名字里不该带平台误读的字样" % name)
    return name


def bundle_max_bytes(bundle):
    """体积上限(字节数):码云发布页单个附件传不上去 100 MB 以上,运行时包必须留在上限之内。"""
    v = (bundle.get("bundle") or {}).get("maxBytes") if isinstance(bundle, dict) else None
    if isinstance(v, bool) or not isinstance(v, int) or v <= 0:
        raise BuildError("win_bundle.json 的 bundle.maxBytes 不是正整数:%r" % (v,))
    return v


def _fact(rec, what):
    if not isinstance(rec, dict) or isinstance(rec.get("size"), bool) or not isinstance(rec.get("size"), int) or rec["size"] <= 0 \
            or not _HEX64.match(str(rec.get("sha256", ""))):
        raise BuildError("win_bundle.json 里 %s 的 size / sha256 没写对(要有正整数字节数与 64 位十六进制哈希)" % what)
    return rec


def runtime_entries(bundle):
    """{"bun": 登记, "python": 登记}。逐项核字段齐全:地址必须是 https 且不是浮动地址,压缩包与包内文件各有一对 size/sha256。
    缺登记就不允许出包——只记哈希等于没记(哈希是谁给的、对着哪儿核验的,出问题查不到)。"""
    files = bundle.get("files") if isinstance(bundle, dict) else None
    out = {}
    for f in (files if isinstance(files, list) else []):
        if isinstance(f, dict) and f.get("path") in ("_bin/bun.exe", "_py/"):
            out["bun" if f["path"] == "_bin/bun.exe" else "python"] = f
    for key, path in (("bun", "_bin/bun.exe"), ("python", "_py/")):
        f = out.get(key)
        if f is None:
            raise BuildError("win_bundle.json 缺少 %s 的登记(path = %r)" % (key, path))
        for field in ("version", "upstream", "url", "hash_source", "archive", "member"):
            if not str(f.get(field) or "").strip():
                raise BuildError("win_bundle.json 里 %s 没有 %s,拒绝出包" % (path, field))
        if not str(f["url"]).startswith("https://") or re.search(r"/latest(?:/|$)", f["url"]):
            raise BuildError("win_bundle.json 里 %s 的 url 不是 https 地址、或是浮动地址 latest(过几天就不再是同一个文件):%s"
                             % (path, f["url"]))
        if not str(f["archive_size"]).isdigit() or int(f["archive_size"]) <= 0 or not _HEX64.match(str(f["archive_sha256"])):
            raise BuildError("win_bundle.json 里 %s 的 archive_size / archive_sha256 没写对" % path)
        _fact(f.get("probe") if key == "python" else f, "%s 的文件级登记" % path)
        lic = f.get("license")
        if not isinstance(lic, dict):
            raise BuildError("win_bundle.json 里 %s 没有 license 段(许可全文放在包里哪里、从哪来、怎么核)" % path)
        for field in ("path", "source"):
            if not str(lic.get(field) or "").strip():
                raise BuildError("win_bundle.json 里 %s 的 license 没写 %s" % (path, field))
        if not str(lic["source"]).startswith("https://"):
            raise BuildError("win_bundle.json 里 %s 的 license.source 不是 https 地址" % path)
        _fact(lic, "%s 的 license" % path)
        origin = "file" if key == "bun" else "member"
        if not str(lic.get(origin) or "").strip():
            raise BuildError("win_bundle.json 里 %s 的 license 没写 %s(许可全文从仓库里哪份文件取 / 是压缩包里的哪个成员)"
                             % (path, origin))
    return out


def probe_of(key, entry):
    """包内用来当指纹的那个文件:bun 是它自己,Python 是 probe 指的 python311.dll。"""
    return entry["probe"] if key == "python" else entry


def expected_files(entries):
    """出厂检查要逐个核 size / sha256 的包内文件:[(包内路径, {size, sha256}, 登记在哪)]。"""
    out = []
    for key in ROLES:
        p = probe_of(key, entries[key])
        out.append((p["path"], {"size": p["size"], "sha256": p["sha256"]},
                    "win_bundle.json" + ("(probe)" if key == "python" else "")))
        lic = entries[key]["license"]
        out.append((lic["path"], {"size": lic["size"], "sha256": lic["sha256"]}, "win_bundle.json(license)"))
    return out


def release_urls(tag, name, gh_repo, gitee_repo):
    """运行时包在两个发布页上的下载地址:码云在前(工坊的用户主要在国内,码云直连快),GitHub 在后(前一个拉不动时的回退)。"""
    if not _TAG_RE.match(str(tag or "")):
        raise BuildError("发布页地址里的 tag 必须是 vX.Y.Z,得到 %r" % (tag,))
    return ["https://%s/releases/download/%s/%s" % (host, tag, name)
            for host in ("gitee.com/" + gitee_repo, "github.com/" + gh_repo)]


# ---------------------------------------------------------------- 纯函数:_py 里随包的库文件

def win_dll_project(basename):
    """_py 里一个库文件名对应的上游项目:(项目, 发布页)。认不出的返回 ("", "")。"""
    for prefix, project, homepage in WIN_DLL_PROJECTS:
        if basename.startswith(prefix):
            return project, homepage
    return "", ""


def _lib_rows(paths, sizes):
    rows = []
    for p in sorted(paths):
        project, homepage = win_dll_project(p.rsplit("/", 1)[-1])
        rows.append({"path": p, "size": sizes[p], "project": project, "homepage": homepage})
    return rows


def _is_py_lib(arc):
    return arc.startswith("_py/") and arc.lower().endswith(".dll") and not arc.rsplit("/", 1)[-1].lower().startswith("python")


def py_shared_libs(top):
    """构建那一侧:扫暂存目录的 _py/,列出除 CPython 本体(python*.dll)之外的所有 .dll。"""
    paths, sizes = [], {}
    for cur, _dirs, files in os.walk(os.path.join(top, "_py")):
        for fn in files:
            arc = os.path.relpath(os.path.join(cur, fn), top).replace(os.sep, "/")
            if _is_py_lib(arc):
                paths.append(arc)
                sizes[arc] = os.path.getsize(os.path.join(cur, fn))
    return _lib_rows(paths, sizes)


def py_shared_libs_from_names(sizes):
    """复核那一侧:从回读到的条目表里按同一条规则再列一遍。sizes 是 {包内路径: 字节数}。"""
    return _lib_rows([a for a in sizes if _is_py_lib(a)], sizes)


def py_libs_table_lines(rows):
    """NOTICE 里「_py 下随包的库文件」那张表(Markdown)。复核时按包内条目重算后逐行比对。"""
    out = ["| 包内文件 | 对应的上游项目 | 许可全文 |", "| --- | --- | --- |"]
    for r in rows:
        if not r["project"]:
            project, where = "(对应哪个项目没有把握,只列文件名)", "许可全文不在本包内"
        else:
            project = r["project"]
            where = "许可全文不在本包内,见该项目的发布页" + (":%s" % r["homepage"] if r["homepage"] else "")
        out.append("| `%s` | %s | %s |" % (r["path"], project, where))
    return out


# ---------------------------------------------------------------- 纯函数:许可声明与 RUNTIME_INFO

def notices_markdown(name, bun, python, site_rows, py_libs):
    """包内 WINDOWS-RUNTIMES-NOTICES.md 的全文(纯函数:同样的输入得到同样的文本)。
    措辞照 Linux 首装包那份的口径:只说每一件「是什么、什么许可、许可全文在包里哪里」,许可名称照登记抄,这里不做法律判断;
    _py 那一段只写扫得出来的事实,不凭记忆写任何许可名。"""
    b_lic, p_lic = bun["license"], python["license"]
    lines = [
        "# Windows 运行时包:随附运行时的许可声明",
        "",
        "N.E.K.O 插件工坊的 Windows 安装包带着 `%s`,解进工坊文件夹(v1.2.87 至 v1.2.88 是在新机器首次安装时从发布页取回)。" % name,
        "它在工坊自身的文件之外,还带着下面几件第三方运行时,按它们各自的许可原样分发。",
        "本文件说明每一件是什么、适用什么许可、许可全文在包里的哪里。工坊自身的许可见工坊文件夹里的 `LICENSE`,",
        "工坊内置的其它第三方组件见工坊文件夹里的 `THIRD_PARTY_NOTICES.md`。",
        "",
        "本文件由 `workbench/build_win_runtimes.py` 在组装时生成;各许可文件的 sha256 记在同目录 `RUNTIME_INFO.json`"
        " 的 `licenses` 字段里。`_engine`(OpenCode 引擎)不在这个运行时包里:v1.2.89 起它由安装器另带,底座默认用随包的 ZCode。",
        "",
        "## 运行时",
        "",
        "| 包内路径 | 是什么 | 许可 | 许可全文 |",
        "| --- | --- | --- | --- |",
        "| `_bin/bun.exe` | Bun 官方发行版(bun-v%s,%s 构建) | Bun 本身 MIT;静态链接的 JavaScriptCore / WebKit 为 LGPL-2 等 |"
        " 以上游 `LICENSE.md` 为准,原样随包:`%s` |" % (bun["version"], bun.get("flavor") or "baseline", b_lic["path"]),
        "| `_py/` | CPython %s(python-build-standalone 构建) | PSF-2.0 | `%s` |" % (python["version"], p_lic["path"]),
        "| `_site/` | 用随包 Python 安装的第三方 Python 库 | 各包不同,见下表 | 各包的 `*.dist-info` 目录(许可见其 dist-info) |",
        "",
        "## `_py/` 里随包的其它库文件",
        "",
        "CPython 本体的许可是 PSF-2.0,全文在 `%s`;这份构建由 python-build-standalone 提供" % p_lic["path"],
        "(https://github.com/astral-sh/python-build-standalone),它自己的发布包同样只带 CPython 的许可全文。",
        "",
        "下表是组装时扫描 `_py/` 得到的:除 CPython 本体(`python*.dll`)之外的所有 `.dll`,以扫出来的为准,扩展模块(`.pyd`)不算。",
        "对应的上游项目只列有把握的;这些库的许可全文不在本包内,请到各项目的发布页查看。除下表所列,`_py/` 下没有别的 `.dll`;",
        "静态链接进可执行文件或扩展模块里的组件不是单独的文件,这张表看不出来。",
        "",
    ]
    lines += py_libs_table_lines(py_libs)
    lines += [
        "",
        "`_py/` 里随包的 pip、setuptools 自带各自的许可(在 `_py/Lib/site-packages/` 下各自的 dist-info 里)。",
        "",
        "## `_site` 里的包",
        "",
        "下表在组装时从各 `*.dist-info/METADATA` 照实抄出,不归纳、不推断:「许可声明」一栏是 METADATA 里的原文,",
        "依次列出 `License-Expression`、`License` 字段与 `Classifier: License …`(哪个有写哪个);",
        "「许可文件」是包里随附的许可文本(路径相对各自的 dist-info 目录)。",
        "",
    ]
    lines += bl.site_table_lines(site_rows)
    lines += [
        "",
        "实际装到的版本同时记在 `RUNTIME_INFO.json` 的 `site` 字段;各 dist-info 里 pip 生成的 `RECORD`(该包每个文件的清单与 sha256)"
        "记在 `siteRecords` 字段;上面 `_py/` 那张表的清单记在 `pySharedLibs` 字段。",
        "",
    ]
    return "\n".join(lines)


def runtime_record(entry, file_path, file_size, file_sha256, reported):
    rec = {"version": entry["version"], "archive": entry["archive"], "size": int(entry["archive_size"]),
           "sha256": entry["archive_sha256"], "file": file_path, "fileSize": file_size, "fileSha256": file_sha256}
    if entry.get("flavor"):
        rec["flavor"] = entry["flavor"]
    if reported and reported != entry["version"]:
        rec["reported"] = reported
    return rec


def runtime_info_doc(name, built_at, runtimes, site, site_records, licenses, py_libs, requirements, pruned):
    """包内 RUNTIME_INFO.json:下游(安装器、排查问题的人)据此证明「装的是哪一版运行时」。
    runtimes 里每件都是 {version, archive, size, sha256(压缩包), file, fileSize, fileSha256(包内那个文件)}:
    两个哈希是两个对象,各记各的,与 zcode_bundle.json / linux_bundle.json 的做法一致。"""
    return {"generator": GENERATOR, "platform": PLATFORM, "bundle": name, "builtAt": built_at,
            "runtimes": runtimes, "site": site, "siteRecords": site_records, "licenses": licenses,
            "pySharedLibs": py_libs, "requirements": requirements, "prunedPyc": pruned}


def info_problems(info, entries, requirements_text=None):
    """RUNTIME_INFO.json 的字段是否齐全、与登记是否一致(不碰包内文件,只看这份文档本身)。返回问题列表。"""
    if not isinstance(info, dict):
        return ["RUNTIME_INFO.json 不是一个 JSON 对象(或没有这个文件)"]
    bad = ["RUNTIME_INFO.json 缺字段:%s" % k for k in ("generator", "platform", "builtAt", "bundle", "runtimes", "site",
                                                   "siteRecords", "licenses", "pySharedLibs", "requirements")
           if k not in info]
    if bad:
        return bad
    if info.get("generator") != GENERATOR:
        bad.append("RUNTIME_INFO.json 的 generator 是 %r,应为 %r(不是 build_win_runtimes.py 出的包?)" % (info.get("generator"), GENERATOR))
    if info.get("platform") != PLATFORM:
        bad.append("RUNTIME_INFO.json 的 platform 是 %r,应为 %r" % (info.get("platform"), PLATFORM))
    if not str(info.get("builtAt") or "").strip():
        bad.append("RUNTIME_INFO.json 的 builtAt 是空的")
    site = info.get("site")
    if not isinstance(site, dict) or not site or not all(isinstance(k, str) and isinstance(v, str) for k, v in site.items()):
        bad.append("RUNTIME_INFO.json 的 site 不是「包名 → 实际版本」的非空映射")
    records = info.get("siteRecords")
    if not isinstance(records, dict):
        bad.append("RUNTIME_INFO.json 的 siteRecords 不是一个对象")
    licenses = info.get("licenses")
    if not isinstance(licenses, list) or not licenses:
        bad.append("RUNTIME_INFO.json 的 licenses 不是一个非空列表(随附运行时的许可声明要逐份登记路径与 sha256)")
    elif not any(isinstance(r, dict) and r.get("path") == NOTICES_NAME for r in licenses):
        bad.append("RUNTIME_INFO.json 的 licenses 里没有 %s" % NOTICES_NAME)
    if not isinstance(info.get("pySharedLibs"), list):
        bad.append("RUNTIME_INFO.json 的 pySharedLibs 不是一个列表")
    if not isinstance(info.get("requirements"), str) or not info["requirements"].endswith(".txt"):
        bad.append("RUNTIME_INFO.json 的 requirements 不是清单文件名")
    runtimes = info.get("runtimes")
    if not isinstance(runtimes, dict):
        bad.append("RUNTIME_INFO.json 的 runtimes 不是一个对象")
        return bad
    for key in ROLES:
        entry = entries[key]
        probe = probe_of(key, entry)
        rec = runtimes.get(key)
        if not isinstance(rec, dict):
            bad.append("RUNTIME_INFO.json 的 runtimes 里缺 %s" % key)
            continue
        if rec.get("version") != entry["version"]:
            bad.append("RUNTIME_INFO.json 的 %s 版本 %r 与 win_bundle.json 的 %r 不一致" % (key, rec.get("version"), entry["version"]))
        if rec.get("sha256") != entry["archive_sha256"] or rec.get("size") != int(entry["archive_size"]):
            bad.append("RUNTIME_INFO.json 的 %s 压缩包 size/sha256 与 win_bundle.json 对不上" % key)
        if rec.get("fileSha256") != probe["sha256"] or rec.get("fileSize") != probe["size"]:
            bad.append("RUNTIME_INFO.json 的 %s 文件级 size/sha256 与 win_bundle.json 对不上" % key)
    if isinstance(site, dict) and site and requirements_text is not None:
        try:
            reqs = bl.parse_requirements(requirements_text)
        except BuildError as e:
            bad.append(str(e))
            reqs = []
        installed = {bl.norm_dist(k): v for k, v in site.items()}
        for name_, pinned in reqs:
            got = installed.get(bl.norm_dist(name_))
            if got is None:
                bad.append("清单要的 %s 没有记进 site(pip 说成功了,却找不到它的 dist-info)" % name_)
            elif pinned and got != pinned:
                bad.append("清单钉的是 %s==%s,实际装到的是 %s" % (name_, pinned, got))
    return bad


# ---------------------------------------------------------------- 纯函数:出厂检查

def _sha256_member(z, info):
    h = hashlib.sha256()
    with z.open(info) as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def verify_bundle(zip_path, bundle, requirements_text=None, name=None):
    """出厂检查。build_win_runtimes.py 出包前调它,make-setup-iexpress.py 打安装器前对成品再调一遍:同一份口径,两头都拦。
    name 是「应该叫什么」:默认取 zip_path 的文件名;出包前核对的是还没改名的 .tmp,由调用方把登记的名字递进来。
    返回人话的问题列表,空表 = 通过。查什么:
      条目名安全、没有重复、全是文件(不写目录条目);白名单之外的条目一律拒;禁含条目不在;
      必查条目在、体积够;pydantic_core 是 Windows 的二进制轮子;
      _py、_site 里没有按时间戳校验的 .pyc(清掉理由见 prune_stale_pyc),也没有 Linux 的 .so;
      登记了哈希的四个文件(bun.exe、python311.dll、两份许可全文)size 与 sha256 对得上;
      RUNTIME_INFO.json 字段齐全、与登记一致、_site 版本与清单对得上;它登记的每个 dist-info 的 RECORD、每份许可文件都与包内文件对得上;
      许可声明里的 _site 表与「从包内 METADATA 重新生成的那张」逐行相同,每个 _site/*.dist-info 都有 METADATA、RECORD,
      既没有许可文件也没有许可声明的包算问题;_py 的库文件清单与声明文件里那张表、RUNTIME_INFO 三者一致;
      整包不超过码云单个附件的上限。"""
    bad = []
    max_bytes = bundle_max_bytes(bundle)
    entries = runtime_entries(bundle)
    actual = name or os.path.basename(zip_path)
    if actual != bundle_name(bundle):
        bad.append("文件名是 %s,登记的名字是 %s(安装器按登记的名字到发布页下载)" % (actual, bundle_name(bundle)))
    total = os.path.getsize(zip_path)
    if total > max_bytes:
        bad.append("整包 %s 字节,超过上限 %s 字节(码云发布页单个附件传不上去)" % (format(total, ","), format(max_bytes, ",")))
    with zipfile.ZipFile(zip_path) as z:
        infos = z.infolist()
        seen = {}
        for i in infos:
            arc = i.filename
            try:
                bl.check_arc_name(arc)
            except BuildError as e:
                bad.append(str(e))
                continue
            if arc in seen:
                bad.append("重复的条目:%s" % arc)
            seen[arc] = i
            if any(ord(c) > 127 for c in arc):
                bad.append("条目名含非 ASCII 字符(解压工具各不相同,名字只用 ASCII 最稳):%s" % arc)
            if i.is_dir():
                bad.append("目录条目不该出现(只写文件,目录由解压工具自己建):%s/" % arc)
            hit = [f for f in FORBIDDEN if arc.startswith(f)]
            if hit:
                bad.append("禁含条目出现:%s(%s)" % (arc, ", ".join(hit)))
            elif not arc.startswith(ALLOW):
                bad.append("白名单之外的条目:%s" % arc)
            if arc.endswith(".so") and arc.startswith("_site/"):
                bad.append("_site 里出现了 Linux 的 .so(Windows 上用不了,多半是把 Linux 的 _site 拷进来了):%s" % arc)
            if arc.endswith(".pyc") and arc.startswith(("_py/", "_site/")):
                with z.open(i) as f:
                    head = f.read(8)
                if len(head) == 8 and not head[4] & 0b1:
                    bad.append("按时间戳校验的 .pyc 进了包(解到用户机器上必然失效,Python 读了也得重编),装包前该清掉(见 prune_stale_pyc):%s" % arc)
        sizes = {a: i.file_size for a, i in seen.items()}
        for path, minimum in REQUIRED:
            if path not in seen:
                bad.append("缺必查条目:%s" % path)
            elif sizes[path] < minimum:
                bad.append("必查条目体积异常:%s 只有 %s 字节(应不少于 %s)" % (path, format(sizes[path], ","), format(minimum, ",")))
        if not any(PYDANTIC_CORE_PYD_RE.match(a) and sizes[a] >= PYDANTIC_CORE_PYD_MIN for a in seen):
            bad.append("_site/pydantic_core 里没有 Windows 的二进制轮子 _pydantic_core.cp311-win_amd64.pyd(应不小于 1MB):"
                       "装成了纯 Python 回退或别的 ABI,工坊一 import 就报错")
        hashes = {}
        for path, want, label in expected_files(entries):
            i = seen.get(path)
            if i is None:
                bad.append("算不出哈希(条目不在包里,或不是普通文件):%s" % path)
                continue
            got = {"size": i.file_size, "sha256": _sha256_member(z, i)}
            hashes[path] = got
            if got["size"] != want["size"] or got["sha256"] != want["sha256"]:
                bad.append("哈希与登记不符:%s(登记在 %s)\n    期望 %s(%s 字节)\n    实算 %s(%s 字节)"
                           % (path, label, want["sha256"][:24] + "…", format(want["size"], ","),
                              got["sha256"][:24] + "…", format(got["size"], ",")))
        # _site 的许可表:与复核脚本是同一套函数(build_linux 里的),只是条目表换成按包内名字现搭的
        top_entries = {bl.TOP + "/" + a: {"kind": "file"} for a in seen}
        blobs = {}
        for a, i in seen.items():
            if bl.site_meta_match(bl.TOP + "/" + a):
                if i.file_size > bl.READ_MAX:
                    bad.append("_site 的元数据文件大得不正常(超过 %d 字节):%s" % (bl.READ_MAX, a))
                    continue
                blobs[bl.TOP + "/" + a] = z.read(i)
        for a in seen:
            m = bl._SITE_META_RE.match(bl.TOP + "/" + a)
            if m and m.group(2) == "METADATA":
                dist = m.group(1) + ".dist-info"
                for must in ("METADATA", "RECORD"):
                    if "_site/%s/%s" % (dist, must) not in seen:
                        bad.append("_site/%s 里没有 %s:不是 pip 正常装出来的样子" % (dist, must))
        rows = bl.site_rows_from_package(top_entries, blobs)
        for r in rows:
            if not r["ok"]:
                bad.append("_site/%s 既没有许可文件、也没有任何许可声明:不知道它是什么许可就不能再分发" % r["dist"])
        notices = z.read(seen[NOTICES_NAME]).decode("utf-8", "replace") if NOTICES_NAME in seen else ""
        for line in bl.site_table_lines(rows) + py_libs_table_lines(py_shared_libs_from_names(sizes)):
            if line not in notices:
                bad.append("许可声明里缺这一行(与包内文件对不上):%s" % line[:120])
        # 声明文件要点名每一件运行时、以及每一份许可全文在包里的位置(python311.dll 只是用来核哈希的指纹,不算)
        for path, _want, label in expected_files(entries):
            if "(probe)" not in label and ("`%s`" % path) not in notices:
                bad.append("许可声明没有点名 %s(运行时与许可全文在包里的位置要写明)" % path)
        info = None
        try:
            info = json.loads(z.read(seen[INFO_NAME]).decode("utf-8")) if INFO_NAME in seen else None
        except Exception as e:
            bad.append("RUNTIME_INFO.json 读不了:%s" % e)
        bad += info_problems(info, entries, requirements_text)
        if isinstance(info, dict) and isinstance(rows, list):
            site = info.get("site") if isinstance(info.get("site"), dict) else {}
            want_site = sorted("%s-%s.dist-info" % (r["dir_name"], r["version"]) for r in rows)
            got_site = sorted("%s-%s.dist-info" % (k, v) for k, v in site.items())
            if rows and got_site != want_site:
                bad.append("RUNTIME_INFO.json 的 site 与包内的 dist-info 对不上:记录 %s,包内 %s" % (got_site[:4], want_site[:4]))
            records = info.get("siteRecords") if isinstance(info.get("siteRecords"), dict) else {}
            for key, rec in records.items():
                i = seen.get(str(rec.get("record") or "")) if isinstance(rec, dict) else None
                if i is None:
                    bad.append("RUNTIME_INFO.json 的 siteRecords 里 %s 的 RECORD 不在包里:%r" % (key, rec))
                    continue
                got = {"size": i.file_size, "sha256": _sha256_member(z, i)}
                if got["size"] != rec.get("size") or got["sha256"] != rec.get("sha256"):
                    bad.append("RUNTIME_INFO.json 的 siteRecords 里 %s 的 RECORD 与包内文件对不上" % key)
            for rec in (info.get("licenses") if isinstance(info.get("licenses"), list) else []):
                if not isinstance(rec, dict) or not isinstance(rec.get("path"), str) or not _HEX64.match(str(rec.get("sha256", ""))) \
                        or isinstance(rec.get("size"), bool) or not isinstance(rec.get("size"), int):
                    bad.append("RUNTIME_INFO.json 的 licenses 里有写得不全的条目(要有 path / size / sha256):%r" % (rec,))
                    continue
                i = seen.get(rec["path"])
                if i is None:
                    bad.append("RUNTIME_INFO.json 的 licenses 登记了包里没有的文件:%s" % rec["path"])
                    continue
                got = {"size": i.file_size, "sha256": _sha256_member(z, i)}
                if got["size"] != rec["size"] or got["sha256"] != rec["sha256"]:
                    bad.append("RUNTIME_INFO.json 的 licenses 里 %s 与包内文件对不上" % rec["path"])
                if rec["path"] not in hashes:
                    hashes[rec["path"]] = got
            want_libs = py_shared_libs_from_names(sizes)
            got_libs = info.get("pySharedLibs") if isinstance(info.get("pySharedLibs"), list) else None
            if got_libs != want_libs:
                bad.append("RUNTIME_INFO.json 的 pySharedLibs 与按包内文件重新扫出来的不一致")
    return bad


# ---------------------------------------------------------------- 以下是组装流程:只在 Windows 上有意义

def lf_bytes(path):
    """读仓库里的一份许可全文。登记的是上游原文的 LF 字节;Windows 上 core.autocrlf=true 可能把检出换成 CRLF,
    所以有 CR 时先归一成 LF 再核(与单测同一做法)。"""
    with open(path, "rb") as f:
        data = f.read()
    return data.replace(b"\r\n", b"\n")


def install_site(top, requirements, index_url, cwd):
    """用随包 Python 在这台机器上原生安装 _site(口径同 build_linux.install_site,解释器换成 _py\\python.exe)。"""
    py = os.path.join(top, "_py", "python.exe")
    site_dir = os.path.join(top, "_site")
    # 不写字节码要靠 -B,不能只靠环境变量:下面带着 -I 跑,而 -I 隐含 -E(PYTHON* 环境变量一概不认)。
    # 第一次实跑就是这样写出了 493 个新的 .pyc,被出厂检查拦下
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONNOUSERSITE="1")
    rc, out, err = bl.run_capture([py, "-I", "-B", "-m", "pip", "--version"], cwd=cwd, env=env, timeout=120)
    if rc != 0:
        raise BuildError("随包 Python 里没有可用的 pip(退出码 %s):%s\n  Python 发行包换了?先确认它带 pip;不要改用别的解释器。"
                         % (rc, (err or out)[-300:]))
    print("  随包 pip:%s" % out.strip())
    opts = ["--isolated", "--no-compile", "--disable-pip-version-check"]
    cmd = [py, "-I", "-B", "-m", "pip", "install"] + opts + ["--target", site_dir, "--requirement", requirements]
    if index_url:
        # 索引地址里可能带着凭据(https://用户:令牌@…):打印时一律不写它(pip 自己的输出会把口令打码)
        cmd += ["--index-url", index_url]
    print("  $ _py\\python.exe -m pip install %s --target _site --requirement %s%s"
          % (" ".join(opts), os.path.basename(requirements), " --index-url <已隐藏>" if index_url else ""))
    if bl.run_logged(cmd, cwd=cwd, env=env) != 0:
        raise BuildError("pip 安装 _site 失败(输出见上)。先看是不是某个包没有 Windows 轮子、或索引暂时不可达。")
    bin_dir = os.path.join(site_dir, "bin")
    if os.path.isdir(bin_dir):
        names = sorted(os.listdir(bin_dir))
        plain = [x for x in names if os.path.isfile(os.path.join(bin_dir, x))]
        if plain and len(plain) == len(names):
            shutil.rmtree(bin_dir)
            print("  已移除 pip 装进 _site/bin 的命令行入口(%s):shebang 指向构建机的临时目录,搬走后跑不起来;工坊只 import,不用它们"
                  % ", ".join(names))
    return site_dir


def probe_runtimes(top, entries, cwd):
    """在这台机器上把两件随包运行时各跑一次 --version,和登记对一遍:哈希只证明「文件没变」,这里证明「它真的能跑、
    版本就是登记的那一版」。返回 {名字: 它自己报的版本}。版本只认 stdout 的最后一行(与 collect_zcode.cjs 的取法一致)。"""
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONNOUSERSITE="1")
    checks = [
        ("bun", [os.path.join(top, "_bin", "bun.exe"), "--version"], entries["bun"]["version"]),
        ("python", [os.path.join(top, "_py", "python.exe"), "--version"], "Python " + entries["python"]["version"].split("+")[0]),
    ]
    got = {}
    for key, cmd, want in checks:
        rc, out, err = bl.run_capture(cmd, cwd=cwd, env=env, timeout=180)
        actual = bl.last_line(out)
        if rc != 0 or actual != want:
            raise BuildError("随包 %s 在这台机器上跑不起来,或版本与登记不符:登记 %r,实际 %r(退出码 %s)\n  stdout:%s\n  stderr:%s\n"
                             % (key, want, actual or "(无输出)", rc, out.strip()[-300:], err.strip()[-300:]))
        print("  %-6s --version → %s ✓(与登记一致)" % (key, actual))
        got[key] = actual
    return got


def import_check(top, cwd):
    """装完 _site 后,用随包 Python 把工坊要用的几个包 import 一遍(与 start.cmd 同一份环境:PYTHONPATH 指到 _site)。
    不带 -I:isolated 会忽略 PYTHONPATH,那就不是工坊启动时的样子了。"""
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONNOUSERSITE="1", PYTHONPATH=os.path.join(top, "_site"))
    rc, out, err = bl.run_capture([os.path.join(top, "_py", "python.exe"), "-B", "-c", bl._IMPORT_CHECK], cwd=cwd, env=env, timeout=180)
    if rc != 0:
        raise BuildError("随包 Python import 不了 _site 里的包(%s),退出码 %s:\n%s" % (bl._IMPORT_CHECK, rc, err[-600:]))
    print("  %s ✓" % bl._IMPORT_CHECK)


def plan_files(top):
    """暂存目录里的全部文件:[(包内路径, 磁盘路径)],按包内路径排序。只收文件,不写目录条目。"""
    items = []
    for cur, _dirs, files in os.walk(top):
        for fn in files:
            p = os.path.join(cur, fn)
            arc = os.path.relpath(p, top).replace(os.sep, "/")
            bl.check_arc_name(arc)
            items.append((arc, p))
    items.sort()
    return items


def write_zip(items, out_path):
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        for arc, p in items:
            z.write(p, arc)


def run_main(a, out):
    """组装流程本体。所有会「拒绝出包」的失败都抛 BuildError,由 main() 统一收尾。"""
    if os.name != "nt" or platform.machine() not in ("AMD64", "x86_64"):
        raise BuildError("这个脚本只在 64 位 Windows 上跑:_site 里的 pydantic_core / orjson / ormsgpack / psutil 是 Windows 的二进制轮子,"
                         "只能在 Windows 上装(%s / %s)" % (os.name, platform.machine()))
    # 第一件事:删旧产物。失败后宁可没有包(下一步会明确报「文件不存在」),也不能有一个上一版的包被误用
    if os.path.exists(out):
        print("先删除旧产物(避免本轮失败后被误用):%s" % out)
        os.remove(out)
    if os.path.exists(out + ".tmp"):
        os.remove(out + ".tmp")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    bundle = bl.load_json(os.path.join(ROOT, *REGISTRY.split("/")), "来源登记 win_bundle.json")
    name = bundle_name(bundle)
    if os.path.basename(out) != name:
        raise BuildError("--out 的文件名必须是 %s(登记里的 bundle.name):安装器按这个名字到发布页下载,得到的是 %s"
                         % (name, os.path.basename(out)))
    entries = runtime_entries(bundle)
    req_rel = str((bundle.get("site") or {}).get("requirements") or "")
    if not req_rel.endswith(".txt"):
        raise BuildError("win_bundle.json 的 site.requirements 没写清单文件:%r" % req_rel)
    req_path = os.path.join(ROOT, *req_rel.split("/"))
    with open(req_path, encoding="utf-8") as f:
        requirements_text = f.read()
    reqs = bl.parse_requirements(requirements_text)
    if not isinstance(a.index_url, str) or (a.index_url and not a.index_url.startswith("https://")):
        raise BuildError("--index-url 只接受 https 地址")
    built_at = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    work = tempfile.mkdtemp(prefix="neko_winrt_")
    top = os.path.join(work, "top")
    # 子进程(pip、随包运行时)的当前目录统一指到这里:谁要往当前目录落文件,也落不到仓库检出里
    scratch = os.path.join(work, "cwd")
    os.makedirs(top)
    os.makedirs(scratch)
    os.makedirs(a.cache, exist_ok=True)
    try:
        # ① 两个运行时压缩包:下载 → 核对 sha256 与体积
        arcs = {}
        for key in ROLES:
            e = entries[key]
            arcs[key] = bl.fetch(e["url"], os.path.join(a.cache, e["archive"]), e["archive_sha256"], e["archive_size"])
        print("① bun / Python 两个压缩包就位,sha256 与体积都对过登记")

        # ② 解包(防路径穿越),解出来再核一遍文件级哈希。两份许可全文也在这一步就位,同样对着登记核 size 与 sha256:
        #    Python 的 LICENSE.txt 随 python/ 整目录进包;bun 的 zip 里只有可执行文件、没有许可,从仓库里登记的那一份原样复制进来
        bl.unzip_into(arcs["bun"], top, {entries["bun"]["member"]: "_bin/bun.exe"})
        n_py = bl.untar_all(arcs["python"], os.path.join(top, "_py"), strip_prefix="python/")
        # 压缩包里没有目录条目:空的 Scripts 目录被记成了一个 0 字节的「文件」。不留一个叫 Scripts 的空文件
        scripts = os.path.join(top, "_py", "Scripts")
        if os.path.isfile(scripts) and os.path.getsize(scripts) == 0:
            os.remove(scripts)
        dirs_n, pycs, pyc_bytes = bl.prune_stale_pyc(top)
        print("  清掉失效的 .pyc 缓存:%d 个目录 / %d 个文件,约 %.1f MB(头里记的是构建机上源文件的时间,到用户机器上必然重编)"
              % (dirs_n, pycs, pyc_bytes / 1048576))
        b_lic = entries["bun"]["license"]
        src_license = os.path.join(ROOT, *b_lic["file"].split("/"))
        if not os.path.isfile(src_license):
            raise BuildError("仓库里找不到 %s(win_bundle.json 里 bun 的 license.file 指向它):Bun 的压缩包里没有许可文件,"
                             "只能随仓库带一份。" % b_lic["file"])
        with open(os.path.join(top, *b_lic["path"].split("/")), "wb") as f:
            f.write(lf_bytes(src_license))
        print("  复制 %s → %s(上游 %s)" % (b_lic["file"], b_lic["path"], b_lic["source"]))
        for key in ROLES:
            probe = probe_of(key, entries[key])
            bl.check_fact(probe["path"], os.path.join(top, *probe["path"].split("/")), probe)
            lic = entries[key]["license"]
            bl.check_fact(lic["path"], os.path.join(top, *lic["path"].split("/")), lic)
        print("② 解包完成:Python %d 条(整个目录装到 _py/),两份许可全文也就位并对过登记" % n_py)

        # ③ _site:随包 Python 原生安装
        site_dir = install_site(top, req_path, a.index_url, scratch)
        site = bl.site_versions(site_dir)
        installed = {bl.norm_dist(k): v for k, v in site.items()}
        for name_, pinned in reqs:
            key = bl.norm_dist(name_)
            if key not in installed:
                raise BuildError("%s 要的 %s 没有装进 _site(pip 说成功了,却找不到它的 dist-info)" % (req_rel, name_))
            if pinned and installed[key] != pinned:
                raise BuildError("%s 钉的是 %s==%s,实际装到的是 %s" % (req_rel, name_, pinned, installed[key]))
        print("③ _site 装好,共 %d 个包:%s" % (len(site), ", ".join("%s %s" % (k, v) for k, v in sorted(site.items()))))

        # ④ 随包运行时真的能跑,版本就是登记的那一版;_site 能 import
        got = probe_runtimes(top, entries, scratch)
        import_check(top, scratch)
        print("④ 随包 bun / Python 各跑了一次 --version,与登记一致;%s 通过" % bl._IMPORT_CHECK)

        # ⑤ 许可声明 + RUNTIME_INFO.json。声明文件要等 _site 装完才写得出来;它自己也是被登记的许可文件之一,
        #    所以先写它、算好 sha256,再写 RUNTIME_INFO.json
        site_rows, site_records = bl.site_license_rows(top)
        py_libs = py_shared_libs(top)
        notices = notices_markdown(name, entries["bun"], entries["python"], site_rows, py_libs)
        with open(os.path.join(top, NOTICES_NAME), "w", encoding="utf-8", newline="\n") as f:
            f.write(notices)

        def lic_rec(rel, what, source):
            h, n = bl.sha256_file(os.path.join(top, *rel.split("/")))
            return {"path": rel, "size": n, "sha256": h, "what": what, "source": source}

        p_lic = entries["python"]["license"]
        licenses = [
            lic_rec(NOTICES_NAME, "Windows 运行时包随附运行时的许可声明(索引,含 _site 许可表与 _py 的库文件清单)",
                    "构建时由 workbench/build_win_runtimes.py 生成"),
            lic_rec(b_lic["path"], "Bun 上游的 LICENSE.md,原样", b_lic["source"]),
            lic_rec(p_lic["path"], "CPython 的许可全文(PSF-2.0)", "%s 里的 %s" % (entries["python"]["url"], p_lic["member"])),
        ]
        runtimes = {}
        for key in ROLES:
            probe = probe_of(key, entries[key])
            h, n = bl.sha256_file(os.path.join(top, *probe["path"].split("/")))
            runtimes[key] = runtime_record(entries[key], probe["path"], n, h, got[key])
        info = runtime_info_doc(name, built_at, runtimes, site, site_records, licenses, py_libs, req_rel,
                                {"dirs": dirs_n, "pycs": pycs, "bytes": pyc_bytes})
        with open(os.path.join(top, INFO_NAME), "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(info, ensure_ascii=False, indent=1) + "\n")

        # ⑥ 写 zip → 回读核对(这才是真正出厂的那一份)。打包前再把 .pyc 清一遍:上面每一步都带着 -B,
        #    但真要漏写了一个,留进包里也是必然失效的缓存(出厂检查会再拦一遍)
        dirs_n2, pycs2, pyc_bytes2 = bl.prune_stale_pyc(top)
        if pycs2:
            print("  打包前又清掉 %d 个 .pyc(%.1f MB):上面有哪一步没带 -B,值得回头看一眼" % (pycs2, pyc_bytes2 / 1048576))
        items = plan_files(top)
        non_ascii = [arc for arc, _p in items if any(ord(c) > 127 for c in arc)]
        if non_ascii:
            raise BuildError("暂存目录里有非 ASCII 文件名,不能进包(解压工具各不相同,名字只用 ASCII 最稳):%s" % non_ascii[:5])
        tmp = out + ".tmp"
        t0 = time.time()
        write_zip(items, tmp)
        print("⑤ 写出 %s:%d 条,%.1f 秒" % (name, len(items), time.time() - t0))
        bad = verify_bundle(tmp, bundle, requirements_text, name)
        bl.report_problems("运行时包 " + name, bad)
        os.replace(tmp, out)
        h, n = bl.sha256_file(out)
        print("出厂检查通过(白名单、必查条目、登记哈希、许可声明、RUNTIME_INFO、体积上限 %s 字节)"
              % format(bundle_max_bytes(bundle), ","))
        return {"size": n, "sha256": h, "entries": len(items)}
    finally:
        if a.keep_work:
            print("保留暂存目录:%s" % work)
        else:
            shutil.rmtree(work, ignore_errors=True)


def main():
    for s in (sys.stdout, sys.stderr):
        try:
            # 输出重定向进日志时按行刷:子进程的输出与本脚本的报错才按真实先后交错在一起
            s.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(ROOT, "build", "NEKO-runtimes-win-x64.zip"), help="产出路径(文件名必须就是登记的 bundle.name)")
    ap.add_argument("--cache", default=os.path.join(os.environ.get("LOCALAPPDATA", tempfile.gettempdir()), "neko-release", "cache", "win-x64"),
                    help="两个官方压缩包的缓存目录(哈希对得上的不重下)")
    ap.add_argument("--index-url", default="", help="pip 的索引地址(默认 PyPI 官方;可指向镜像)")
    ap.add_argument("--keep-work", action="store_true", help="保留临时暂存目录")
    a = ap.parse_args()
    out = os.path.abspath(a.out)
    try:
        facts = run_main(a, out)
    except BuildError as e:
        print("\n拒绝出包:%s" % e, file=sys.stderr)
        return 2
    except Exception:
        import traceback
        traceback.print_exc()
        print("\n组装过程中出现未预料的异常(堆栈见上),拒绝出包。", file=sys.stderr)
        return 2
    print("NEKO-RUNTIMES %s  %s 字节  sha256 %s" % (out, format(facts["size"], ","), facts["sha256"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
