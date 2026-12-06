"""组装 Linux 首装包 N.E.K.O.PluginWorkshop-linux-x64.tar.gz(只在 Linux 上跑)。

为什么不在 Windows 上交叉拼装:_site 里的 pydantic_core / orjson / ormsgpack / psutil 是平台相关的二进制轮子,
只能在 Linux 上装;模式位、符号链接(CPython 发行包里有一千多个)也只有 POSIX 文件系统才表达得出来。
所以这个脚本按「在 GitHub Actions 的 ubuntu runner 上跑」写:下载 → 核哈希 → 解包 → 装 _site → 自己写 tar →
回读核对 → 出厂检查,任何一步不过就停手,并且不留下半成品(见 main 与 run_main 的收尾)。

产物解开后的样子(顶层只有一个目录):
    NEKOWorkshop/
        wb-studio.mjs  src/  packs/  start.sh  start.cmd  BUILD_INFO.json …   ← 更新载荷的全部文件(git archive)
        LINUX-RUNTIMES-NOTICES.md                                   ← 随附运行时的许可声明(索引 + _site 许可表,构建时生成)
        _bin/bun  _bin/LICENSE.md  _zcode/node  _zcode/LICENSE  _zcode/LICENSE-APACHE-2.0.txt
        _zcode/zcode.cjs  _zcode/provider/zcode-builtin.json
        _py/     CPython 3.11(python-build-standalone 的 install_only 版,带 venv / pip;bin/python3 等一千多个条目是符号链接)
        _site/   用随包 Python 原生装的第三方库
    不带 _engine:第一版不带 OpenCode 引擎,底座默认用随包 ZCode。

解包要用能保留符号链接的工具(`tar xzf`):用不保留符号链接的工具解出来,`_py/bin/python3` 这类条目会悄悄消失,
工坊就找不到随包 Python。所以 `_py/bin/python3` 必须是符号链接条目,build_linux.py 与 check_linux_package.py 都把它列为必查。

许可声明(发布前的硬条件):Linux 首装包是 bun、Node.js、CPython、zcode.cjs 和 _site 各包的独立再分发,许可要求随包附上声明。
包里因此有 LINUX-RUNTIMES-NOTICES.md(索引)、_bin/LICENSE.md(Bun 上游原样)、_zcode/LICENSE(Node 官方发行包原样)、
_zcode/LICENSE-APACHE-2.0.txt(zcode.cjs 的许可全文,Apache 官方原文)、
_py/lib/python3.11/LICENSE.txt(CPython 全文,随 python/ 整目录进包);_site 每个包的许可从它的 dist-info/METADATA 照实抄进声明文件,
既没有许可文件、也没有任何许可声明的包拒绝出包。BUILD_INFO.json 的 licenses 字段记这些文件的 sha256,出厂检查与离线复核都核。

关于「可复现」,说清楚它管到哪:三件运行时、zcode 两件有登记哈希,源码有提交号,条目顺序与时间固定——这些两次构建逐字节相同。
**_site 不在此列**:它是包里唯一没有哈希约束的部分(清单里不钉的 10 个随 PyPI 漂,钉了的 9 个也没有 --require-hashes)。
能做到的是「留痕」:BUILD_INFO.json 的 site 记每个包实际装到的版本,siteRecords 记各 dist-info 里 pip 生成的 RECORD 的 sha256,
离线复核据此能查出「包与它自己的 RECORD 对不上」,但查不出「与 PyPI 上的原件不同」。要真正可复现得换带哈希的锁文件,第二版再做。

用法(只在 Linux 上):
    python3 workbench/build_linux.py --ref v1.2.85 --zcode-release v1.2.84
    python3 workbench/build_linux.py --ref HEAD --zcode-release latest [--cache 目录] [--out 文件] [--keep-work]
环境变量 SOURCE_DATE_EPOCH:tar 条目与 gzip 头的 mtime(默认 0);设了它,BUILD_INFO 的 builtAt 也取这个时刻。
--zcode-release 写 latest 时从 GitHub 上最新的 release 取 Windows 安装包(releases/latest/download),这时不走下载缓存;
实际取到的是哪个 tag,从下载重定向经过的地址里认出来,记进 BUILD_INFO.json。

本文件前半部分是不碰网络的纯函数(模式位规则、口径读取、防穿越解包、写 tar、回读、出厂检查),
test/linux-package.test.ts 把它们拿出来在 Windows 上单测;后半部分是只有在 Linux 上才有意义的组装流程。
tools/check_linux_package.py 复用前半部分对成品做独立复核。
"""
import argparse
import ast
import email.parser
import gzip
import hashlib
import json
import os
import platform
import posixpath
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOP = "NEKOWorkshop"                       # 解开后唯一的顶层目录
PLATFORM = "linux-x64"
PACKAGE_NAME = "N.E.K.O.PluginWorkshop-linux-x64.tar.gz"
GENERATOR = "workbench/build_linux.py"
SETUP_NAME = "N.E.K.O.PluginWorkshop-Setup.exe"
LATEST = "latest"                         # --zcode-release 写这个值:取 GitHub 上最新的 release(releases/latest/download)
# 许可声明(发布前的硬条件):包内根目录的索引,加四份原样的许可全文。布局由主会话定;数字是最小体积
NOTICES_NAME = "LINUX-RUNTIMES-NOTICES.md"
LICENSE_PATHS = {"bun": "_bin/LICENSE.md", "node": "_zcode/LICENSE", "zcode": "_zcode/LICENSE-APACHE-2.0.txt",
                 "python": "_py/lib/python3.11/LICENSE.txt"}
LICENSE_FILES = (
    (NOTICES_NAME, 400),
    ("_bin/LICENSE.md", 10_000),                       # Bun 上游 LICENSE.md 实际 17,006 字节
    ("_zcode/LICENSE", 100_000),                       # Node 官方发行包根目录的 LICENSE 实际 156,926 字节
    ("_zcode/LICENSE-APACHE-2.0.txt", 8_000),          # Apache-2.0 全文(zcode.cjs 的许可)实际 11,358 字节
    ("_py/lib/python3.11/LICENSE.txt", 10_000),        # CPython 的 PSF-2.0 全文,实际 13,936 字节
)
# 更新载荷的白名单照 build_payload.py(见 payload_gates);首装包额外带三样随包运行时,以及运行时的许可声明(索引)
EXTRA_ALLOW = ("_bin/", "_py/", "_site/", NOTICES_NAME)
# 第一版不带、也不该出现在首装包里的东西:OpenCode 引擎、运行期与工作区(首装包必须是干净的)、第三方语料
FORBIDDEN_LINUX = ("runtime/", "workspace/", "market-corpus/", "_engine/")
# 首装包独有的必查项:_site/pydantic 是目录;_py/bin/python3 必须是符号链接条目(指向 python3.11)。
# python-build-standalone 的布局就是这样,工坊的 pythonPath 也指向它;它变成普通文件,说明打包或解包的环节丢了符号链接
# (那种环节下 _py 里另外一千多个链接也保不住),所以不认「文件也行」。
REQUIRED_DIRS = ("_site/pydantic",)
REQUIRED_LINKS = ("_py/bin/python3",)
# 首装包独有的两条必查体积:start.sh 只要不是空壳;_bin/bun 实际 79MB,小于 50MB 就是没打进去或打了残件
# (写成模块级常量是为了单测能把它调小——测试里的假 bun 只有几个字节)
START_SH_MIN = 200
BUN_MIN = 50_000_000
# _site 里不该出现的 Windows 二进制后缀(Windows 的 _site 拷过来就是这个样子,Linux 上用不了)
WIN_SUFFIXES = (".pyd", ".dll", ".exe")
# 出厂检查时要读内容的小文件:start.sh 看 shebang 与换行;BUILD_INFO.json 与 package.json 对版本;
# LINUX-RUNTIMES-NOTICES.md 核对它点名了每一件运行时、_site 许可表与包内 METADATA 逐行相同
READ_NAMES = (TOP + "/start.sh", TOP + "/BUILD_INFO.json", TOP + "/package.json", TOP + "/" + NOTICES_NAME)
# 回读/盘点时顺手读出内容的那一类:_site 里每个 dist-info 的 METADATA(抄许可表用)与 RECORD(pip 生成的文件清单,记指纹用)。
# 单个文件超过 READ_MAX 字节的不读:正常这两个文件都只有几 KB 到几百 KB
_SITE_META_RE = re.compile(r"^" + re.escape(TOP) + r"/_site/([^/]+)\.dist-info/(METADATA|RECORD)$")
READ_MAX = 8 << 20
# dist-info 里「看名字就是许可文件」的:LICENSE / LICENCE / COPYING / NOTICE / AUTHORS,可带扩展名与后缀(大小写不敏感)
_LICENSE_FILE_RE = re.compile(r"^(licen[cs]e|copying|notice|authors)([._-].*)?$", re.I)
# _py/lib/ 下「名字像共享库」的文件:lib*.so、lib*.so.1、lib*.so.1.0 这类(按文件名认,不看内容)
_LIB_SO_RE = re.compile(r"^lib.+\.so(\.[0-9]+)*$")
# 库文件名 → 上游项目。只列有把握的:拿不准的文件名不写项目、不写地址(NOTICE 里就只有文件名)。
# 这里不写任何许可名:许可全文不在本包内,NOTICE 只指路「见该项目的发布页」。
# (本机只读核对过登记的那个 Python 压缩包:_py/lib 下实际是 libpython3.11.so.1.0、libpython3.so、libtcl9.0.so、
#  libtcl9tk9.0.so、itcl4.3.8/libtcl9itcl4.3.8.so、thread3.0.6/libtcl9thread3.0.6.so;没有独立的 libssl / libcrypto / libffi / libz / libsqlite3)
_LIB_PROJECTS = (
    ("libpython", "CPython 本体(Python Software Foundation)", ""),
    ("libtcl9tk", "Tcl/Tk", "https://www.tcl.tk/"),
    ("libtcl9itcl", "Tcl 的 itcl 扩展(Incremental Tcl;随 Tcl/Tk 的库目录一起分发)", "https://www.tcl.tk/"),
    ("libtcl9thread", "Tcl 的 thread 扩展(随 Tcl/Tk 的库目录一起分发)", "https://www.tcl.tk/"),
    ("libtcl", "Tcl", "https://www.tcl.tk/"),
    ("libtk", "Tk", "https://www.tcl.tk/"),
    ("libssl", "OpenSSL", "https://openssl-library.org/"),
    ("libcrypto", "OpenSSL", "https://openssl-library.org/"),
    ("libffi", "libffi", "https://sourceware.org/libffi/"),
    ("libz", "zlib", "https://zlib.net/"),
    ("libsqlite3", "SQLite", "https://sqlite.org/"),
    ("libbz2", "bzip2", "https://sourceware.org/bzip2/"),
    ("liblzma", "xz", "https://tukaani.org/xz/"),
    ("libexpat", "Expat", "https://libexpat.github.io/"),
)
_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_BAD_CHAR = re.compile(r"[\x00-\x1f\x7f\\]")
_REQ = re.compile(r"^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?:==([0-9][A-Za-z0-9!.+]*))?$")
_IMPORT_CHECK = "import pydantic, fastapi, httpx, psutil"


class BuildError(Exception):
    """「拒绝出包」的人话。纯函数只抛它、不直接退出,main() 统一接住后 sys.exit,单测里也能接住。"""


# ---------------------------------------------------------------- 纯函数:哈希与模式位

def sha256_stream(f):
    """边读边算,55MB 的解释器与 122MB 的 node 都不往内存里整块装。返回 (十六进制哈希, 字节数)——注意顺序,哈希在前。"""
    h = hashlib.sha256()
    n = 0
    while True:
        chunk = f.read(1 << 20)
        if not chunk:
            break
        h.update(chunk)
        n += len(chunk)
    return h.hexdigest(), n


def sha256_file(path):
    """返回 (十六进制哈希, 字节数)——哈希在前。接它的时候一律写 `h, n = sha256_file(…)`(或 `sha, size = …`):
    顺序接反了不会报错,只会悄悄把字节数当成哈希用(ubuntu 首跑的冒烟日志里就印错过一次;单测按这个写法逐处核对)。
    要的是「{size, sha256}」这种字典时用下面的 file_facts(),别自己解元组。"""
    with open(path, "rb") as f:
        return sha256_stream(f)


def file_facts(path):
    """{size, sha256}:一个文件的字节数与哈希,写法与 BUILD_INFO.json、linux_bundle.json 里的登记同形。"""
    h, n = sha256_file(path)
    return {"size": n, "sha256": h}


def expected_mode(rel, kind):
    """tar 条目的模式位规则(规格钉死的;build_linux.py 写、check_linux_package.py 查,共用这一条):
       目录 0755;符号链接 0777(tar 里的惯例,解包时不起作用);普通文件一律 0644,
       只有可执行文件 0755 —— start.sh、_bin/bun、_zcode/node,以及 _py/bin/ 直接下面的普通文件。
       rel 是相对 NEKOWorkshop/ 的正斜杠路径。
       为什么不沿用压缩包/git 带来的模式位:上游是 0775 / 0664、还带 setuid 之类,包与包之间不一致,
       复核也没法用一条规则说清。按「它是谁」定模式,规则一句话说得完,谁来解包结果都一样。"""
    if kind == "dir":
        return 0o755
    if kind == "link":
        return 0o777
    parts = rel.split("/")
    if rel in ("start.sh", "_bin/bun", "_zcode/node"):
        return 0o755
    if len(parts) == 3 and parts[0] == "_py" and parts[1] == "bin":
        return 0o755
    return 0o644


def is_exec_rule(rel):
    return expected_mode(rel, "file") == 0o755


# ---------------------------------------------------------------- 纯函数:出包口径

def payload_gates(source):
    """从 build_payload.py 的源码里读出四张「出包口径」表:REQUIRED / FORBIDDEN / NOT_PACKAGED / allow_prefix。

    为什么读源码而不 import:allow_prefix 是 verify() 里的局部变量,import 拿不到;另外三张表跟着一起读,
    口径就只有一处。Linux 首装包的载荷部分必须和 Windows 更新载荷同一个口径,这里抄一份就会两边各改各的。
    读不到、或不是字面量,就报错——那说明 build_payload.py 改了结构,这里必须跟着看一眼,不许悄悄退回旧表。"""
    try:
        tree = ast.parse(source)
    except SyntaxError as e:
        raise BuildError("build_payload.py 语法读不懂:%s" % e)
    found = {}
    wanted = ("REQUIRED", "FORBIDDEN", "NOT_PACKAGED", "allow_prefix")
    for node in ast.walk(tree):
        targets = []
        if isinstance(node, ast.Assign):
            targets = [t for t in node.targets if isinstance(t, ast.Name)]
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            targets = [node.target]
        for t in targets:
            if t.id in wanted and t.id not in found:
                try:
                    found[t.id] = ast.literal_eval(node.value)
                except Exception as e:
                    raise BuildError("build_payload.py 里 %s 不是字面量(%s),读不出口径" % (t.id, e))
    missing = [k for k in wanted if k not in found]
    if missing:
        raise BuildError("build_payload.py 里找不到这些口径表:%s(改了结构?这里要跟着改)" % ", ".join(missing))
    for key in ("FORBIDDEN", "NOT_PACKAGED", "allow_prefix"):
        if not isinstance(found[key], (list, tuple)) or not all(isinstance(x, str) for x in found[key]):
            raise BuildError("build_payload.py 里 %s 不是字符串列表" % key)
    ok = isinstance(found["REQUIRED"], (list, tuple)) and all(
        isinstance(x, (list, tuple)) and len(x) == 2 and isinstance(x[0], str) and isinstance(x[1], int)
        for x in found["REQUIRED"])
    if not ok:
        raise BuildError("build_payload.py 里 REQUIRED 不是 (路径, 最小体积) 的列表")
    return found


def linux_required(payload_required):
    """把更新载荷的必查表换算成 Linux 首装包的必查表。
    跟着 build_payload.REQUIRED 走而不是抄一份:那边每拆一个运行时模块就追加一条,这边自动跟上,
    不会出现「Windows 缺件会红、Linux 缺件没人管」。换掉的只有 node:Windows 认 _zcode/node.exe,
    Linux 认 _zcode/node(体积门槛不变,还是 50MB:小于它就是没打进去或打了残件)。
    再补上首装包独有的:start.sh、_bin/bun,以及许可声明那四份文件(LICENSE_FILES)。"""
    out = []
    for path, minimum in payload_required:
        out.append(("_zcode/node" if path == "_zcode/node.exe" else path, minimum))
    if not any(p == "_zcode/node" for p, _ in out):
        raise BuildError("build_payload.py 的 REQUIRED 里找不到 _zcode/node.exe 这一条(改名了?linux_required 要跟着改)")
    out += [("start.sh", START_SH_MIN), ("_bin/bun", BUN_MIN)]
    # 更新载荷的必查表里也有许可全文(_zcode/LICENSE 与 _zcode/LICENSE-APACHE-2.0.txt:Windows 载荷同样带,issue #17),
    # 与 LICENSE_FILES 撞了路径。同一路径只留一条、下限取较大的那个——不然缺一件会报两遍一样的话,复核报告里也列两行。
    # (两端的那两份不是同一串字节:Node 的 LICENSE 各平台发行包行尾不同,分别登记在 linux_bundle.json 与 zcode_bundle.json;
    #  首装包这一侧认的是 linux_bundle.json 的登记,见 expected_hashes)
    floors = dict(out)
    lic_paths = {path for path, _minimum in LICENSE_FILES}
    return [(p, m) for p, m in out if p not in lic_paths] \
        + [(path, max(minimum, floors.get(path, 0))) for path, minimum in LICENSE_FILES]


def linux_forbidden(payload_forbidden):
    """首装包的禁含表 = 更新载荷的禁含表 + 首装包额外禁含的四个目录,去重并保持顺序
    (market-corpus/ 两边都有,不去重的话报错里同一条会出现两次)。"""
    return tuple(dict.fromkeys(tuple(payload_forbidden) + FORBIDDEN_LINUX))


def allowed(rel, kind, allow):
    """白名单判定。rel 是相对 NEKOWorkshop/ 的路径(顶层目录本身是空串)。
    文件与符号链接:正好是名单里的那一项,或落在某个目录前缀之下。
    目录:是某个名单路径的上级(如 workbench/ 之下只有几个点名文件)、或落在目录前缀之下;
    谁的上级都不是的目录(空目录)算名单之外——build_payload 只审文件,这里连空的 runtime/ 也拦。"""
    if not rel:
        return True
    for p in allow:
        if rel == p or (p.endswith("/") and rel.startswith(p)):
            return True
        if kind == "dir" and (p.startswith(rel + "/") or (p.endswith("/") and rel.startswith(p))):
            return True
    return False


# ---------------------------------------------------------------- 纯函数:名字与解包防穿越

def check_arc_name(arc):
    """包内路径的硬性要求:正斜杠、相对路径、没有 ..、没有反斜杠和控制字符。
    tar 条目名、zip 条目名、解包目标全都先过这一道——tarfile 读回来的名字是原样的(实测 ../x、/etc/x、a\\b.txt
    都会原样交回来),不拦就会写到包外面去(CVE-2007-4559 那一类)。"""
    if not arc or arc.startswith("/") or _BAD_CHAR.search(arc) or re.match(r"^[A-Za-z]:", arc):
        raise BuildError("条目名不安全(要求相对路径、正斜杠、不含控制字符):%r" % arc)
    parts = [p for p in arc.split("/") if p not in ("", ".")]
    if not parts or ".." in parts:
        raise BuildError("条目名越界或为空:%r" % arc)
    return parts


def safe_dest(root, name):
    """把条目名换算成 root 下的绝对路径。词法上越界的在 check_arc_name 就拦了;这里再拦一次「经过已有符号链接
    越界」:目标路径的父级里若有一个链到包外的链接,realpath 会落在外面,同样拒绝。"""
    dest = os.path.join(root, *check_arc_name(name))
    real_root = os.path.realpath(root)
    real_dest = os.path.realpath(dest)
    if real_dest != real_root and not real_dest.startswith(real_root + os.sep):
        raise BuildError("条目会落到解包目录之外(多半是父目录里有指向外面的符号链接):%r" % name)
    return dest


def link_inside(arc, linkname, root=""):
    """符号链接的目标是不是「相对路径,且解析后仍在 root 之内」(root 是条目名所在命名空间里的目录,空串表示最上层)。
    只做词法解析就够:包里每一个链接都单独过这一道,链来链去也出不了 root。"""
    if not linkname or linkname.startswith("/") or _BAD_CHAR.search(linkname) or re.match(r"^[A-Za-z]:", linkname):
        return False
    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(arc), linkname))
    if not root:
        return resolved not in ("", ".") and resolved != ".." and not resolved.startswith("../")
    return resolved == root or resolved.startswith(root + "/")


def resolve_link(entries, name, limit=16):
    """顺着符号链接找它最终指向的条目名;返回 None 表示指不到东西、落到了非链接条目之外、或者绕得太深。"""
    seen = set()
    cur = name
    for _ in range(limit):
        e = entries.get(cur)
        if e is None:
            return None
        if e["kind"] != "link":
            return cur
        target = posixpath.normpath(posixpath.join(posixpath.dirname(cur), e["linkname"]))
        if target in seen:
            return None
        seen.add(target)
        cur = target
    return None


def _apply_mode(path, executable):
    if os.name == "posix":
        # 暂存目录里的模式位:带执行位的 0755、其余 0644,不继承上游的 0775/0664 与 setuid
        os.chmod(path, 0o755 if executable else 0o644)


def untar_all(tar_path, dest, strip_prefix="", only=None, dropped_exec=None):
    """把 tar 解到 dest,防路径穿越。返回解出的条目数。

    只认四种条目:目录、普通文件、符号链接;硬链接/设备/管道一律拒绝(三份运行时压缩包与 git archive 里都没有,
    出现了就不是预期的东西)。不用 extractall:各版本 Python 的 filter 参数不一致,自己逐条写最稳。

    strip_prefix:只解这个前缀之下的条目,并把它从路径里去掉(python/ → _py/);
    only:只解点名的条目(node 包里只要 bin/node 与根目录的 LICENSE);
    dropped_exec:传一个 list 进来,收「源包里带执行位、但按首装包规则不进可执行名单的文件」,给 main 打提示用。"""
    os.makedirs(dest, exist_ok=True)
    n = 0
    link_root = strip_prefix.rstrip("/")
    with tarfile.open(tar_path, "r:*", encoding="utf-8") as tar:
        for m in tar:
            check_arc_name(m.name)
            rel = m.name
            if strip_prefix:
                if not m.name.startswith(strip_prefix):
                    continue
                rel = m.name[len(strip_prefix):]
                if not rel:
                    # 恰好就是要剥掉的那一层目录本身(python/):它对应 dest 本身,不用再建
                    if m.isdir():
                        continue
                    raise BuildError("压缩包里有一个与被剥掉的目录同名的非目录条目:%s" % m.name)
            if only is not None and rel not in only:
                continue
            dest_path = safe_dest(dest, rel)
            parent = os.path.dirname(dest_path)
            if m.isdir():
                os.makedirs(dest_path, exist_ok=True)
            elif m.isfile():
                if parent:
                    os.makedirs(parent, exist_ok=True)
                with tar.extractfile(m) as src, open(dest_path, "wb") as out:
                    shutil.copyfileobj(src, out, 1 << 20)
                executable = bool(m.mode & 0o111)
                _apply_mode(dest_path, executable)
                if dropped_exec is not None and executable and not is_exec_rule(rel):
                    dropped_exec.append(rel)
            elif m.issym():
                # 链接安不安全按「它在源包里的完整路径」判,不看去掉前缀后的名字
                if not link_inside(m.name, m.linkname, link_root):
                    raise BuildError("符号链接指向包外或用了绝对路径,拒绝解包:%s -> %s" % (m.name, m.linkname))
                if parent:
                    os.makedirs(parent, exist_ok=True)
                if os.path.lexists(dest_path):
                    os.remove(dest_path)
                os.symlink(m.linkname, dest_path)
            else:
                raise BuildError("tar 里有不支持的条目类型(硬链接/设备/管道):%s(type=%r)" % (m.name, m.type))
            n += 1
    return n


def unzip_into(zip_path, dest, wanted):
    """从 zip 里取点名的成员,落到 dest 之下(防路径穿越)。wanted 是 {zip 里的成员名: 落盘的相对路径}。
    zip 用得很少(bun 官方包、Windows 安装包里的 payload.zip),所以只按「点名取」写,不做整包解压。
    返回 {成员名: 落盘字节数}。"""
    got = {}
    with zipfile.ZipFile(zip_path) as z:
        names = set(z.namelist())
        for want, rel in wanted.items():
            # 成员名只当查找的钥匙用,不会落到磁盘上;照样过一遍名字检查,脏名字的 zip 不值得信
            check_arc_name(want)
            if want not in names:
                raise BuildError("zip 里没有 %s(里面有:%s)" % (want, ", ".join(sorted(names))[:300]))
            info = z.getinfo(want)
            if info.is_dir():
                raise BuildError("zip 里的 %s 是目录,不是文件" % want)
            dest_path = safe_dest(dest, rel)
            parent = os.path.dirname(dest_path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            with z.open(info) as src, open(dest_path, "wb") as out:
                shutil.copyfileobj(src, out, 1 << 20)
            # zip 的 unix 模式位在 external_attr 的高 16 位;没记(0)就按不可执行处理
            _apply_mode(dest_path, bool((info.external_attr >> 16) & 0o111))
            got[want] = os.path.getsize(dest_path)
    return got


def prune_stale_pyc(top):
    """清掉 _py/ 与 _site/ 下「按时间戳校验」的 .pyc 所在的 __pycache__ 目录,返回 (清掉的目录数, .pyc 个数, 约多少字节)。

    为什么:mtime 统一成 SOURCE_DATE_EPOCH(规格要求,为了可复现)之后,Python 自带的 .pyc 里的记录——「生成时源文件的
    时间戳与大小」——就对不上了。Python 一读就判它过期、丢掉重编,还会试着往回写新的:留在包里没有任何用处,出厂检查也该拦。
    (本机只读核对过登记的那个 Python 压缩包:没有整套标准库缓存,只有零星 4 个 .pyc——encodings 的 3 个和
    _distutils_hack 的 1 个——都是按时间戳校验的,共 33 KB。清掉的就是这几个;换成别的版本压缩包,这条规则照样成立。)
    例外:pyc 文件头第 5 个字节是标志位的最低字节(PEP 552;实测 py_compile 生成的 UNCHECKED_HASH 是 1、CHECKED_HASH 是 3),
    最低位为 1 即 hash-based——按源码内容哈希校验,与时间戳无关、照样有效,原样保留;为 0 就是按时间戳校验。
    链接形式的 .pyc 顺着链接去读它指向的那个文件:指向有效的一样保留,断链(指不到东西)按失效算,免得清完留下断链。
    一个 __pycache__ 里全是失效的就整个目录删;只要里面还有要保留的(hash-based 的 .pyc,或混进了不是 .pyc 的条目——
    不该有),就只删其中失效的那些文件,目录与别的条目不动。出厂检查会再拦一遍:包里不许留下按时间戳校验的 .pyc。"""
    whole, part = [], []
    for base in ("_py", "_site"):
        start = os.path.join(top, base)
        if not os.path.isdir(start):
            continue
        for cur, dirs, files in os.walk(start):
            if os.path.basename(cur) != "__pycache__":
                continue
            stale, keep, n_bytes = [], False, 0
            for f in files:
                if not f.endswith(".pyc"):
                    continue
                p = os.path.join(cur, f)
                try:
                    n_bytes += os.lstat(p).st_size
                    with open(p, "rb") as fh:      # 链接会跟到它指向的文件;断链在这里抛 OSError
                        head = fh.read(8)
                except OSError:
                    head = b""
                if len(head) == 8 and head[4] & 0b1:
                    keep = True             # hash-based:与时间戳无关,有效
                else:
                    stale.append(p)
            if not stale:
                continue
            n_pyc = sum(1 for f in files if f.endswith(".pyc"))
            if keep or dirs or len(files) > n_pyc:
                part += stale                # 目录里还有要留的:只删失效的 .pyc
            else:
                whole.append((cur, len(files), n_bytes))
    dirs_n = pycs = size = 0
    for p in part:
        try:
            size += os.lstat(p).st_size
            os.remove(p)
            pycs += 1
        except OSError:
            pass
    for cur, n, n_bytes in whole:
        shutil.rmtree(cur, ignore_errors=True)
        if not os.path.lexists(cur):
            dirs_n, pycs, size = dirs_n + 1, pycs + n, size + n_bytes
    return dirs_n, pycs, size


# ---------------------------------------------------------------- 纯函数:写 tar、回读、出厂检查

def plan_tar(stage, epoch):
    """把暂存目录里的 NEKOWorkshop/ 规划成 tar 条目表:[(TarInfo, 文件在磁盘上的路径或 None)],按条目名排序。

    模式位按 expected_mode 定;属主 uid/gid 归 0、uname/gname 留空(包里不出现构建机的用户名);
    mtime 统一取 epoch。排序固定 + 时间固定,同一份暂存目录写两次得到的 tar.gz 逐字节相同。
    目录条目也自己写(python-build-standalone 的压缩包里一个目录条目都没有),排在它的内容之前。"""
    top_dir = os.path.join(stage, TOP)
    if not os.path.isdir(top_dir):
        raise BuildError("暂存目录里没有 %s/:%s" % (TOP, stage))

    def _raise(e):
        raise e
    # 顶层目录自己也要是一条目录条目(os.walk 只给出它的内容):解包的人第一眼就能看到 NEKOWorkshop/,
    # 出厂检查与复核也靠它判「顶层只有一个目录」
    items = [(TOP, top_dir)]
    for cur, dirs, files in os.walk(top_dir, followlinks=False, onerror=_raise):
        for name in dirs + files:
            fs_path = os.path.join(cur, name)
            rel = "/".join(check_arc_name(os.path.relpath(fs_path, top_dir).replace(os.sep, "/")))
            items.append((TOP + "/" + rel, fs_path))
    items.sort(key=lambda it: it[0])
    plan = []
    for arc, fs_path in items:
        if os.path.islink(fs_path):
            kind, linkname = "link", os.readlink(fs_path)
            if not link_inside(arc, linkname, TOP):
                raise BuildError("暂存目录里的符号链接指向包外,拒绝出包:%s -> %s" % (arc, linkname))
            info = tarfile.TarInfo(arc)
            info.type, info.linkname = tarfile.SYMTYPE, linkname
        elif os.path.isdir(fs_path):
            kind = "dir"
            info = tarfile.TarInfo(arc)
            info.type = tarfile.DIRTYPE
        elif os.path.isfile(fs_path):
            kind = "file"
            info = tarfile.TarInfo(arc)
            info.size = os.path.getsize(fs_path)
        else:
            raise BuildError("暂存目录里有不认识的文件类型(fifo/设备/套接字),拒绝出包:%s" % arc)
        rel = arc[len(TOP) + 1:] if arc != TOP else ""
        info.mode = expected_mode(rel, kind)
        info.uid = info.gid = 0
        info.uname = info.gname = ""
        info.mtime = epoch
        plan.append((info, fs_path if kind == "file" else None))
    return plan


def write_tar(plan, out_path, epoch):
    """按条目表写 tar.gz(PAX 格式,非 ASCII 文件名按 UTF-8 记)。
    时间在两处钉死,写两次才能逐字节相同:gzip 头里的 mtime 与每个条目的 mtime。
    tarfile 的 w:gz 会把「现在」写进 gzip 头(实测同一份内容连写两次 sha256 不同),所以自己开 GzipFile。"""
    with open(out_path, "wb") as raw:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw, compresslevel=9, mtime=epoch) as gz:
            with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT, encoding="utf-8") as tar:
                for info, fs_path in plan:
                    if fs_path is None:
                        tar.addfile(info)
                        continue
                    # 规划之后文件又被改了(不该发生):宁可停,不要把一个被截断的文件写进包
                    if os.path.getsize(fs_path) != info.size:
                        raise BuildError("文件在打包途中变了:%s(规划 %s 字节,现在 %s 字节)"
                                         % (info.name, info.size, os.path.getsize(fs_path)))
                    with open(fs_path, "rb") as f:
                        tar.addfile(info, f)


def plan_entries(plan, hash_names=(), read_names=(), read_match=None):
    """把条目表盘点成与 inspect_tar 同形的 (条目表, 哈希, 小文件内容)。
    出厂检查可以先在暂存目录上跑一遍(便宜、报错早),写完 tar 再对成品跑一遍(这才是真正出厂的那一份)。
    hash_names:点名算 sha256 的文件;read_names:点名读出内容的;read_match:再按名字挑一类小文件读出内容
    (出厂检查用 site_meta_match 读 _site 各 dist-info 的 METADATA 与 RECORD;只有 8MB 以内的才读)。"""
    entries, hashes, blobs = {}, {}, {}
    for info, fs_path in plan:
        kind = "dir" if info.isdir() else "link" if info.issym() else "file"
        entries[info.name] = {"name": info.name, "type": info.type, "kind": kind, "mode": info.mode,
                              "size": info.size, "uid": info.uid, "gid": info.gid, "uname": info.uname,
                              "gname": info.gname, "mtime": info.mtime, "linkname": info.linkname, "duplicate": False}
        pick = read_match is not None and info.size <= READ_MAX and read_match(info.name)
        if kind == "file" and (info.name in hash_names or info.name in read_names or pick):
            with open(fs_path, "rb") as f:
                if info.name in read_names or pick:
                    data = f.read()
                    blobs[info.name] = data
                    hashes[info.name] = {"size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
                else:
                    h, n = sha256_stream(f)
                    hashes[info.name] = {"size": n, "sha256": h}
        if kind == "file" and info.name.endswith(".pyc"):
            # .pyc 文件头的标志位(第 5 个字节):出厂检查用它认出「按时间戳校验」的那种(mtime 归一后必然失效)
            with open(fs_path, "rb") as f:
                head = f.read(8)
            if len(head) == 8:
                entries[info.name]["pyc_flags"] = head[4]
    return entries, hashes, blobs


def inspect_tar(tar_path, hash_names=(), read_names=(), read_match=None):
    """回读一个 tar(.gz),把每个条目的「身份」记成字典;顺带算点名文件的 sha256、读几个小文件
    (hash_names / read_names / read_match 的含义同 plan_entries)。
    单遍流式:gz 不方便往回 seek,点名文件走到时顺手算掉。第四个返回值是全局 pax 头(git archive 会留)。"""
    entries, hashes, blobs = {}, {}, {}
    with tarfile.open(tar_path, "r:*", encoding="utf-8") as tar:
        for m in tar:
            kind = "dir" if m.isdir() else "link" if m.issym() else "file" if m.isfile() else "other"
            typ = m.type.decode("ascii", "replace") if isinstance(m.type, bytes) else str(m.type)
            entries[m.name] = {"name": m.name, "type": typ, "kind": kind, "mode": m.mode, "size": m.size,
                               "uid": m.uid, "gid": m.gid, "uname": m.uname or "", "gname": m.gname or "",
                               "mtime": m.mtime, "linkname": m.linkname, "duplicate": m.name in entries}
            pick = read_match is not None and m.size <= READ_MAX and read_match(m.name)
            if kind == "file" and (m.name in hash_names or m.name in read_names or pick):
                with tar.extractfile(m) as f:
                    if m.name in read_names or pick:
                        data = f.read()
                        blobs[m.name] = data
                        hashes[m.name] = {"size": len(data), "sha256": hashlib.sha256(data).hexdigest()}
                    else:
                        h, n = sha256_stream(f)
                        hashes[m.name] = {"size": n, "sha256": h}
            if kind == "file" and m.name.endswith(".pyc"):
                with tar.extractfile(m) as f:
                    head = f.read(8)
                if len(head) == 8:
                    entries[m.name]["pyc_flags"] = head[4]
        pax = dict(tar.pax_headers or {})
    return entries, hashes, blobs, pax


def compare_plan(plan, entries):
    """回读出来的条目表与规划逐项对:名字、类型、大小、链接目标。写出去的就是规划的那些,不多不少。"""
    bad = []
    if len(entries) != len(plan):
        bad.append("条目数不对:规划 %d 个,回读到 %d 个" % (len(plan), len(entries)))
    for info, _fs_path in plan:
        e = entries.get(info.name)
        if e is None:
            bad.append("回读时少了条目:%s" % info.name)
            continue
        kind = "dir" if info.isdir() else "link" if info.issym() else "file"
        if e["kind"] != kind:
            bad.append("回读时类型变了:%s 规划 %s,回读到 %s" % (info.name, kind, e["kind"]))
        elif kind == "file" and e["size"] != info.size:
            bad.append("回读时大小变了:%s 规划 %s,回读到 %s" % (info.name, info.size, e["size"]))
        elif kind == "link" and e["linkname"] != info.linkname:
            bad.append("回读时链接目标变了:%s 规划 %r,回读到 %r" % (info.name, info.linkname, e["linkname"]))
    return bad


def verify_tar(entries, hashes, blobs, *, allow, required, forbidden, not_packaged, epoch, expect):
    """出厂检查。entries / hashes / blobs 来自 plan_entries()(暂存目录)或 inspect_tar()(成品);其余是口径。
    返回人话的问题列表,空表 = 通过。build_linux.py 出包前调它,tools/check_linux_package.py 对成品再调一遍:
    同一份口径,两头都拦。

    查什么:
      条目名安全、顶层只有 NEKOWorkshop/、没有重复与不支持的类型;
      模式位符合 expected_mode;uid/gid 为 0、uname/gname 为空、mtime 等于 epoch(None 表示不查);
      符号链接都是包内相对链接、且指得到东西;
      必查条目在、体积够(_py/bin/python3 必须是符号链接条目);禁含条目不在;白名单之外的条目一律拒;_site 里没有 Windows 二进制;
      _py、_site 里没有按时间戳校验的 .pyc(mtime 统一成固定值后它必然失效;hash-based 的不算);
      点名的文件 size 与 sha256 对得上登记(含三份许可全文);
      start.sh 是 LF 的 #!/bin/sh(带 CR 的 shebang 在 Linux 上直接「bad interpreter」)。
    许可声明的内容(BUILD_INFO.licenses、声明文件与 _site 许可表)另由 verify_notice 查,调用方把两份结果合起来。"""
    bad = []
    top = entries.get(TOP)
    if top is None:
        bad.append("缺少顶层目录条目 %s/" % TOP)
    elif top["kind"] != "dir":
        bad.append("顶层条目 %s 不是目录(是 %s)" % (TOP, top["kind"]))
    for name in sorted(entries):
        e = entries[name]
        try:
            check_arc_name(name)
        except BuildError as ex:
            bad.append(str(ex))
            continue
        if name.split("/", 1)[0] != TOP:
            bad.append("顶层只能有 %s/,却出现了:%s" % (TOP, name))
            continue
        # 报错里一律写相对 NEKOWorkshop/ 的路径:和模式位、白名单那几句同一个口径,看日志的人不用在两种写法间换算
        rel = name[len(TOP) + 1:] if name != TOP else ""
        shown = rel or TOP
        kind = e["kind"]
        if e.get("duplicate"):
            bad.append("重复的条目:%s" % shown)
        if kind == "other":
            bad.append("不支持的条目类型(硬链接/设备/管道):%s" % shown)
            continue
        if rel:
            want = expected_mode(rel, kind)
            if e["mode"] & 0o7777 != want:
                bad.append("模式位不对:%s 是 %04o,应为 %04o" % (rel, e["mode"] & 0o7777, want))
            if kind == "link":
                if not link_inside(name, e["linkname"], TOP):
                    bad.append("符号链接指向包外或用了绝对路径:%s -> %s" % (rel, e["linkname"]))
                elif resolve_link(entries, name) is None:
                    bad.append("符号链接指不到包里的任何条目:%s -> %s" % (rel, e["linkname"]))
            hit = [f for f in forbidden if rel == f.rstrip("/") or rel.startswith(f)]
            if hit:
                bad.append("禁含条目出现:%s(%s)" % (rel, ", ".join(hit)))
            elif rel in not_packaged:
                bad.append("本机配置文件进包了:%s" % rel)
            elif not allowed(rel, kind, allow):
                bad.append("白名单之外的%s:%s" % ("空目录或目录条目" if kind == "dir" else "条目", rel))
            if kind != "dir" and rel.startswith("_site/") and rel.lower().endswith(WIN_SUFFIXES):
                bad.append("_site 里出现了 Windows 二进制(Linux 上用不了,多半是把 Windows 的 _site 拷进来了):%s" % rel)
            if kind == "file" and rel.endswith(".pyc") and rel.startswith(("_py/", "_site/")) and e.get("pyc_flags") is not None \
                    and not e["pyc_flags"] & 0b1:
                bad.append("按时间戳校验的 .pyc 进了包:mtime 统一成固定值后它必然失效(Python 读了也得重编),"
                           "装包前该清掉(见 prune_stale_pyc):%s" % rel)
        if e["uid"] != 0 or e["gid"] != 0 or e["uname"] or e["gname"]:
            bad.append("属主没归零:%s uid=%s gid=%s uname=%r gname=%r" % (shown, e["uid"], e["gid"], e["uname"], e["gname"]))
        if epoch is not None and e["mtime"] != epoch:
            bad.append("mtime 不统一:%s 是 %s,应为 %s" % (shown, e["mtime"], epoch))
    for path, minimum in required:
        e = entries.get(TOP + "/" + path)
        if e is None:
            bad.append("缺必查条目:%s" % path)
        elif e["kind"] != "file":
            bad.append("必查条目不是普通文件:%s(是 %s)" % (path, e["kind"]))
        elif e["size"] < minimum:
            bad.append("必查条目体积异常:%s 只有 %s 字节(应不少于 %s)" % (path, e["size"], minimum))
    for path in REQUIRED_LINKS:
        e = entries.get(TOP + "/" + path)
        if e is None:
            bad.append("缺必查条目:%s" % path)
        elif e["kind"] != "link":
            bad.append("必查条目不是符号链接:%s(是 %s;解包必须用能保留符号链接的工具,如 tar xzf)" % (path, e["kind"]))
    for path in REQUIRED_DIRS:
        e = entries.get(TOP + "/" + path)
        if e is None:
            bad.append("缺必查目录:%s" % path)
        elif e["kind"] != "dir":
            bad.append("必查目录不是目录:%s(是 %s)" % (path, e["kind"]))
    for arc, want in sorted(expect.items()):
        got = hashes.get(arc)
        if got is None:
            bad.append("算不出哈希(条目不在包里,或不是普通文件):%s" % want["label_path"])
        elif got["size"] != want["size"] or got["sha256"] != want["sha256"]:
            bad.append("哈希与登记不符:%s(登记在 %s)\n    期望 %s(%s 字节)\n    实算 %s(%s 字节)"
                       % (want["label_path"], want["label"], want["sha256"][:24] + "…", format(want["size"], ","),
                          got["sha256"][:24] + "…", format(got["size"], ",")))
    sh = blobs.get(TOP + "/start.sh")
    if sh is not None:
        if not sh.startswith(b"#!/bin/sh\n"):
            bad.append("start.sh 不是以「#!/bin/sh」加 LF 开头(实际开头 %r)" % sh[:24])
        if b"\r" in sh:
            bad.append("start.sh 里有 CR(必须是 LF 换行,否则 Linux 上报 bad interpreter)")
    return bad


# ---------------------------------------------------------------- 纯函数:许可声明

def site_meta_match(name):
    """回读/盘点时要不要读这个条目的内容:_site/<包>.dist-info/METADATA 或 RECORD 才读。"""
    return _SITE_META_RE.match(name) is not None


def parse_dist_metadata(text):
    """解析 *.dist-info/METADATA 的文件头(RFC 822 风格;正文里的长描述不读)。一律照实取,不推断:
    expression 是 License-Expression 的原文,license 是 License 字段的原文(长文本会折成一行并在调用处注明),
    classifiers 是所有 `Classifier: License …` 的原文,license_files 是 License-File 各行(相对 dist-info 目录的路径)。
    没有的字段就是空串 / 空表——调用方据此判断「这个包有没有许可声明」。"""
    try:
        msg = email.parser.HeaderParser().parsestr(text)
    except Exception as e:
        raise BuildError("METADATA 的文件头读不懂:%s" % e)

    def one(key):
        return " ".join(str(msg.get(key) or "").split())
    return {
        "name": one("Name"),
        "version": one("Version"),
        "expression": one("License-Expression"),
        "license": str(msg.get("License") or "").strip(),
        "classifiers": [str(c).strip() for c in (msg.get_all("Classifier") or []) if str(c).strip().lower().startswith("license")],
        "license_files": [str(x).strip() for x in (msg.get_all("License-File") or []) if str(x).strip()],
    }


def license_statement(md):
    """把 METADATA 里的许可声明照实拼成一段:有哪个字段写哪个字段,标上出处;不替它归纳成「MIT」之类。
    一个都没有时返回空串(调用方据此拒绝出包)。"""
    parts = []
    if md["expression"]:
        parts.append("License-Expression: " + md["expression"])
    if md["license"]:
        # 多行折成一行(空白归一,字不改);超过 96 个字符的(老式 METADATA 会把整篇许可全文塞进这个字段)只留开头并注明全文在哪
        text = " ".join(md["license"].split())
        if len(text) > 96:
            text = text[:96] + "…(长文本,共 %d 字符,全文见 METADATA 的 License 字段)" % len(text)
        parts.append("License: " + text)
    parts += ["Classifier: " + c for c in md["classifiers"]]
    return "; ".join(parts)


def dist_license_files(dist, names, md):
    """dist-info 里随附的许可文件。names 是包里这个 dist-info 之下的条目(相对 NEKOWorkshop/,如
    _site/x-1.0.dist-info/licenses/LICENSE)。认两种:文件名本身就是 LICENSE / LICENCE / COPYING / NOTICE / AUTHORS
    (可带扩展名与后缀),或者 METADATA 的 License-File 点了名(新旧两种轮子布局都照顾到)。"""
    prefix = "_site/" + dist + "/"
    declared = set(md["license_files"])
    out = []
    for n in names:
        if not n.startswith(prefix):
            continue
        rest = n[len(prefix):]
        if _LICENSE_FILE_RE.match(rest.rsplit("/", 1)[-1]) or rest in declared:
            out.append(n)
    return sorted(set(out))


def license_row(dist, md, license_files):
    """许可表的一行。dist 是 dist-info 目录名(如 pydantic-2.13.5.dist-info);ok = 有许可文件或有许可声明。"""
    dir_name, _sep, dir_version = dist[:-len(".dist-info")].rpartition("-")
    statement = license_statement(md)
    return {"dist": dist, "dir_name": dir_name, "dir_version": dir_version,
            "name": md["name"] or dir_name, "version": md["version"] or dir_version,
            "statement": statement, "license_files": sorted(license_files), "ok": bool(license_files) or bool(statement)}


def _cell(text):
    """Markdown 表格单元:折成一行,竖线转义;空的写「(无)」。"""
    return " ".join(str(text).split()).replace("|", "\\|") or "(无)"


def site_table_lines(rows):
    """_site 许可表(Markdown):表头两行,加每个包一行。构建时写进声明文件,复核时按包内 METADATA 重算后逐行比对。"""
    out = ["| 发行包 | 版本 | 许可声明(METADATA 原文) | 许可文件 |", "| --- | --- | --- | --- |"]
    for r in rows:
        # 许可文件写成相对各自 dist-info 目录的路径(licenses/LICENSE 这种样子)
        files = ", ".join("`%s`" % p[len("_site/%s/" % r["dist"]):] for p in r["license_files"])
        out.append("| %s | %s | %s | %s |" % (_cell(r["name"]), _cell(r["version"]), _cell(r["statement"]), _cell(files)))
    return out


def site_rows_from_package(entries, blobs):
    """复核那一侧:从回读到的条目表与 METADATA 内容里重算 _site 许可表(与构建时用的是同一套函数)。"""
    rows = []
    for arc in sorted(blobs):
        m = _SITE_META_RE.match(arc)
        if not m or m.group(2) != "METADATA":
            continue
        dist = m.group(1) + ".dist-info"
        md = parse_dist_metadata(blobs[arc].decode("utf-8", "replace"))
        prefix = TOP + "/_site/" + dist + "/"
        names = [n[len(TOP) + 1:] for n, e in entries.items() if n.startswith(prefix) and e["kind"] == "file"]
        rows.append(license_row(dist, md, dist_license_files(dist, names, md)))
    return sorted(rows, key=lambda r: r["name"].lower())


def site_license_rows(top):
    """装完 _site 之后逐个 dist-info 读 METADATA,生成许可表,并给 pip 生成的 RECORD 留指纹。返回 (rows, records):
    records 是 {发行名: {"record": 包内路径, "size": 字节数, "sha256": …}},键与 site_versions 的写法一致(取自目录名)。
    三种情况拒绝出包:
      · dist-info 里没有 METADATA 或 RECORD——不是 pip 正常装出来的样子;
      · METADATA 里读不出 Name / Version;
      · 既没有许可文件、也没有任何许可声明(License-Expression / License / License 分类器都是空的)。
    最后一条与仓库对语料「许可未声明的不打包」是同一个口径:不知道人家是什么许可,就不能替人再分发。"""
    site_dir = os.path.join(top, "_site")
    rows, records = [], {}
    for dist in sorted(os.listdir(site_dir)):
        if not dist.endswith(".dist-info"):
            continue
        d = os.path.join(site_dir, dist)
        if not os.path.isdir(d):
            raise BuildError("_site/%s 不是目录" % dist)
        for must in ("METADATA", "RECORD"):
            if not os.path.isfile(os.path.join(d, must)):
                raise BuildError("_site/%s 里没有 %s:不是 pip 正常装出来的样子,拒绝出包" % (dist, must))
        with open(os.path.join(d, "METADATA"), "rb") as f:
            md = parse_dist_metadata(f.read().decode("utf-8", "replace"))
        if not md["name"] or not md["version"]:
            raise BuildError("_site/%s/METADATA 里读不出 Name / Version,拒绝出包" % dist)
        names = []
        for cur, _dirs, files in os.walk(d):
            names += [os.path.relpath(os.path.join(cur, fn), top).replace(os.sep, "/") for fn in files]
        row = license_row(dist, md, dist_license_files(dist, names, md))
        if not row["ok"]:
            raise BuildError("_site/%s 既没有许可文件、也没有任何许可声明(License-Expression / License / License 分类器都是空的):"
                             "不知道它是什么许可就不能再分发,拒绝出包" % dist)
        h, n = sha256_file(os.path.join(d, "RECORD"))
        records[row["dir_name"]] = {"record": "_site/%s/RECORD" % dist, "size": n, "sha256": h}
        rows.append(row)
    return sorted(rows, key=lambda r: r["name"].lower()), records


def zcode_license_info(zb):
    """zcode.cjs 的许可信息,照 zcode_bundle.json 的登记抄(上游仓库、许可名、许可全文的地址、版本)。"""
    files = zb.get("files") if isinstance(zb, dict) else None
    f = {}
    if isinstance(files, list):
        f = next((x for x in files if isinstance(x, dict) and x.get("path") == "zcode.cjs"), {})
    return {"license": str(f.get("license") or "(登记里没写)"),
            "repo": str(f.get("upstreamRepo") or "(登记里没写)"),
            "source": str(f.get("licenseSource") or "(登记里没写)"),
            "agent_version": str(zb.get("agentVersion") or "(登记里没写)") if isinstance(zb, dict) else "(登记里没写)"}


def zcode_license_file(bundle):
    """linux_bundle.json 的 zcode 段里登记的那份 Apache-2.0 全文:zcode.cjs 是 Apache-2.0,要求随分发附上许可全文。
    官方的 Windows 包里没有,所以随仓库带一份 Apache 官方的原文(workbench/licenses/Apache-2.0.txt),构建时核过哈希放进包里。
    返回 {path, file, source, size, sha256};登记不全就拒绝出包(与三件运行时的 license 块同一个口径)。"""
    z = bundle.get("zcode") if isinstance(bundle, dict) else None
    rec = z.get("licenseFile") if isinstance(z, dict) else None
    if not isinstance(rec, dict):
        raise BuildError("linux_bundle.json 的 zcode 段没有登记 licenseFile(zcode.cjs 的 Apache-2.0 全文随包放在哪、怎么核):不允许出包")
    for field in ("path", "file", "source", "size", "sha256"):
        if rec.get(field) in (None, ""):
            raise BuildError("linux_bundle.json 里 zcode 的 licenseFile 没写 %s(许可全文从哪来、怎么核)" % field)
    if rec["path"] != LICENSE_PATHS["zcode"]:
        raise BuildError("linux_bundle.json 里 zcode 的 licenseFile.path 是 %r,包内布局定的是 %r" % (rec["path"], LICENSE_PATHS["zcode"]))
    if not str(rec["source"]).startswith("https://"):
        raise BuildError("linux_bundle.json 里 zcode 的 licenseFile.source 不是 https 地址")
    if isinstance(rec["size"], bool) or not isinstance(rec["size"], int) or rec["size"] <= 0 \
            or not _HEX64.match(str(rec["sha256"])):
        raise BuildError("linux_bundle.json 里 zcode 的 licenseFile.size / licenseFile.sha256 没写对")
    return rec


def lib_project(basename):
    """共享库文件名对应的上游项目:(项目, 发布页)。认不出的返回 ("", "")——NOTICE 里就只写文件名。"""
    for prefix, project, homepage in _LIB_PROJECTS:
        if basename.startswith(prefix):
            return project, homepage
    return "", ""


def _lib_rows(paths, sizes):
    rows = []
    for arc in sorted(paths):
        base = arc.rsplit("/", 1)[-1]
        project, homepage = lib_project(base)
        rows.append({"path": arc, "size": sizes[arc], "project": project, "homepage": homepage})
    return rows


def py_shared_libs(top):
    """构建那一侧:扫暂存目录的 _py/lib/,列出名字像共享库的普通文件(lib*.so*;符号链接不算,它指向的那个文件才算)。
    返回 [{path, size, project, homepage}],path 相对 NEKOWorkshop/。清单进 LINUX-RUNTIMES-NOTICES.md 与 BUILD_INFO.json。
    只写查得到的事实:文件在不在是扫出来的;项目名只来自 _LIB_PROJECTS 那张有把握的对照表;许可名一个都不写。"""
    lib_dir = os.path.join(top, "_py", "lib")
    paths, sizes = [], {}
    for cur, _dirs, files in os.walk(lib_dir):
        for fn in files:
            p = os.path.join(cur, fn)
            if _LIB_SO_RE.match(fn) and os.path.isfile(p) and not os.path.islink(p):
                arc = os.path.relpath(p, top).replace(os.sep, "/")
                paths.append(arc)
                sizes[arc] = os.path.getsize(p)
    return _lib_rows(paths, sizes)


def py_shared_libs_from_package(entries):
    """复核那一侧:从回读到的条目表里按同一条规则再列一遍(与 py_shared_libs 同一个 _lib_rows)。"""
    prefix = TOP + "/_py/lib/"
    paths = [n[len(TOP) + 1:] for n, e in entries.items() if n.startswith(prefix) and e["kind"] == "file"
             and _LIB_SO_RE.match(n.rsplit("/", 1)[-1])]
    return _lib_rows(paths, {n[len(TOP) + 1:]: entries[n]["size"] for n in entries if n.startswith(prefix)})


def py_libs_table_lines(rows):
    """NOTICE 里「_py/lib 下名字像共享库的文件」那张表(Markdown)。复核时按包内条目重算后逐行比对。"""
    out = ["| 包内文件 | 对应的上游项目 | 许可全文 |", "| --- | --- | --- |"]
    for r in rows:
        if not r["project"]:
            project, where = "(对应哪个项目没有把握,只列文件名)", "许可全文不在本包内"
        elif r["path"].startswith("_py/lib/libpython"):
            project, where = r["project"], "就是 CPython 本体:PSF-2.0,全文在 `_py/lib/python3.11/LICENSE.txt`"
        else:
            where = "许可全文不在本包内,见该项目的发布页" + (":%s" % r["homepage"] if r["homepage"] else "")
            project = r["project"]
        out.append("| `%s` | %s | %s |" % (r["path"], project, where))
    return out


def notices_markdown(version, commit, bun, node, python, zcode, site_rows, py_libs=None):
    """包内 LINUX-RUNTIMES-NOTICES.md 的全文(纯函数:同样的输入得到同样的文本)。
    bun / node / python 是 linux_bundle.json 里的三条登记;zcode 是 zcode_license_info() 的结果加上
    license_file(随包的 Apache-2.0 全文在包里的路径)与 license_source(它的来源地址);py_libs 是 py_shared_libs() 扫出来的清单。
    措辞照主会话定的口径:只说每一件「是什么、什么许可、许可全文在包里哪里」,许可名称照登记抄,这里不做法律判断;
    _py/lib 那一段只写扫得出来的事实,不凭记忆写任何许可名。"""
    lic = zcode
    py_libs = py_libs or []
    lines = [
        "# Linux 首装包:随附运行时的许可声明",
        "",
        "N.E.K.O 插件工坊的 Linux 首装包在工坊自身的文件之外,还带着下面几件第三方运行时,按它们各自的许可原样分发。",
        "本文件说明每一件是什么、适用什么许可、许可全文在包里的哪里。工坊自身的许可见同目录的 `LICENSE`,",
        "工坊内置的其它第三方组件见同目录的 `THIRD_PARTY_NOTICES.md`。",
        "",
        "本文件由 `workbench/build_linux.py` 在组装时生成,对应版本 %s(提交 %s);各许可文件的 sha256 记在同目录"
        " `BUILD_INFO.json` 的 `licenses` 字段里。" % (version, commit[:12]),
        "",
        "## 运行时",
        "",
        "| 包内路径 | 是什么 | 许可 | 许可全文 |",
        "| --- | --- | --- | --- |",
        "| `_bin/bun` | Bun 官方发行版(bun-v%s,%s 构建) | Bun 本身 MIT;静态链接的 JavaScriptCore / WebKit 为 LGPL-2 等 |"
        " 以上游 `LICENSE.md` 为准,原样随包:`_bin/LICENSE.md` |" % (bun["version"], bun.get("flavor") or "baseline"),
        "| `_zcode/node` | Node.js 官方 linux-x64 发行版(%s;与 `workbench/zcode_bundle.json` 的 nodeVersion 一致) | MIT"
        "(含其内嵌第三方组件的各自许可) | 官方发行包根目录的 LICENSE,原样随包:`_zcode/LICENSE` |" % node["version"],
        "| `_zcode/zcode.cjs`、`_zcode/provider/zcode-builtin.json` | ZCode 智能体底座(版本 %s,取自 `workbench/zcode_bundle.json` 的登记),"
        "及其内置的 provider 清单 | zcode.cjs 是 %s;上游仓库 %s | zcode.cjs 的许可全文随包:`%s`"
        "(%s 许可全文,原样,取自 %s);provider 清单是本仓库生成的 |"
        % (lic["agent_version"], lic["license"], lic["repo"], lic.get("license_file") or "(登记里没写)",
           lic["license"], lic.get("license_source") or ""),
        "| `_py/` | CPython %s(python-build-standalone 构建) | PSF-2.0 | `_py/lib/python3.11/LICENSE.txt` |" % python["version"],
        "| `_site/` | 用随包 Python 安装的第三方 Python 库 | 各包不同,见下表 | 各包的 `*.dist-info` 目录(许可见其 dist-info) |",
        "",
        "## `_py/` 里随包的其它库文件",
        "",
        "CPython 本体的许可是 PSF-2.0,全文在 `_py/lib/python3.11/LICENSE.txt`;这份构建由 python-build-standalone 提供"
        "(https://github.com/astral-sh/python-build-standalone),它自己的发布包同样只带 CPython 的许可全文。",
        "",
        "下表是组装时扫描 `_py/lib/` 得到的:名字像共享库的普通文件(`lib*.so*`),以扫出来的为准。对应的上游项目只列有把握的;"
        "这些库的许可全文不在本包内,请到各项目的发布页查看。除下表所列,`_py/lib/` 下没有其它名字像共享库的文件;"
        "静态链接进可执行文件或扩展模块里的组件不是单独的文件,这张表看不出来。",
        "",
    ]
    lines += py_libs_table_lines(py_libs)
    lines += [
        "",
        "`_py/` 里随包的 pip、setuptools 自带各自的许可(在 `_py/lib/python3.11/site-packages/` 下各自的 dist-info 里)。",
        "",
        "## `_site` 里的包",
        "",
        "下表在组装时从各 `*.dist-info/METADATA` 照实抄出,不归纳、不推断:「许可声明」一栏是 METADATA 里的原文,",
        "依次列出 `License-Expression`、`License` 字段与 `Classifier: License …`(哪个有写哪个);",
        "「许可文件」是包里随附的许可文本(路径相对各自的 dist-info 目录)。",
        "",
    ]
    lines += site_table_lines(site_rows)
    lines += [
        "",
        "实际装到的版本同时记在 `BUILD_INFO.json` 的 `site` 字段;各 dist-info 里 pip 生成的 `RECORD`(该包每个文件的清单与 sha256)"
        "记在 `siteRecords` 字段;上面 `_py/lib/` 那张表的清单记在 `pySharedLibs` 字段。",
        "",
    ]
    return "\n".join(lines)


def verify_notice(entries, hashes, blobs, info, rows=None, zb=None):
    """许可声明这一块的出厂检查(构建与离线复核共用同一份代码)。返回人话的问题列表,空表 = 通过。
    调用前要用 read_match=site_meta_match 把 _site 各 dist-info 的 METADATA 与 RECORD 读进 blobs / hashes。
    查什么:
      ① BUILD_INFO.licenses 列全五份文件(索引 + 四份许可全文),每一份在包里都是普通文件,size 与 sha256 对得上;
      ② LINUX-RUNTIMES-NOTICES.md 点名了每一件运行时与每一份许可全文的位置,写明了 zcode.cjs 的上游仓库与登记版本、
         CPython / python-build-standalone 那一段该有的几句话;
      ③ 包里每个 _site/*.dist-info 都有 METADATA、RECORD;既没有许可文件也没有许可声明的包算问题;
      ④ 声明文件里的 _site 表与「从包内 METADATA 重新生成的那张」逐行相同(防手改,防装完之后 _site 又被动过);
      ⑤ BUILD_INFO.site 里每个包的版本与 dist-info 目录名一致,siteRecords 里每个 RECORD 的 size / sha256 与包内文件对得上;
      ⑥ BUILD_INFO.pySharedLibs(_py/lib 下名字像共享库的文件)与按包内条目重新扫出来的一致,声明文件里那张表也逐行相同。
    zb 传进来时,zcode.cjs 的上游仓库与版本按 zcode_bundle.json 的登记再核一遍。"""
    if not isinstance(info, dict):
        return []
    bad = []
    licenses = info.get("licenses")
    listed = {}
    if not isinstance(licenses, list) or not licenses:
        bad.append("BUILD_INFO.json 的 licenses 不是一个非空列表(随附运行时的许可声明要逐份登记路径与 sha256)")
        licenses = []
    for rec in licenses:
        if not isinstance(rec, dict) or not isinstance(rec.get("path"), str) or not _HEX64.match(str(rec.get("sha256", ""))) \
                or isinstance(rec.get("size"), bool) or not isinstance(rec.get("size"), int):
            bad.append("BUILD_INFO.json 的 licenses 里有写得不全的条目(要有 path / size / sha256):%r" % (rec,))
            continue
        arc = TOP + "/" + rec["path"]
        e, got = entries.get(arc), hashes.get(arc)
        if e is None:
            bad.append("BUILD_INFO 的 licenses 登记了包里没有的文件:%s" % rec["path"])
        elif e["kind"] != "file":
            bad.append("licenses 登记的 %s 不是普通文件(是 %s)" % (rec["path"], e["kind"]))
        elif got is None or got["size"] != rec["size"] or got["sha256"] != rec["sha256"]:
            bad.append("licenses 里的 %s 与包内文件对不上(登记 %s 字节 %s…,包内 %s)"
                       % (rec["path"], format(rec["size"], ","), rec["sha256"][:16],
                          ("%s 字节 %s…" % (format(got["size"], ","), got["sha256"][:16])) if got else "算不出哈希"))
        listed[rec["path"]] = rec
    for path, _minimum in LICENSE_FILES:
        if path not in listed:
            bad.append("BUILD_INFO 的 licenses 里缺 %s" % path)
    text = blobs.get(TOP + "/" + NOTICES_NAME)
    if text is not None:
        text = text.decode("utf-8", "replace")
        tokens = ["_bin/bun", "_bin/LICENSE.md", "_zcode/node", "_zcode/LICENSE", "_zcode/LICENSE-APACHE-2.0.txt", "_zcode/zcode.cjs",
                  "_py/", "_py/lib/python3.11/LICENSE.txt", "_site/", "workbench/zcode_bundle.json", "https://github.com/astral-sh/python-build-standalone",
                  "CPython 本体的许可是 PSF-2.0", "许可全文不在本包内"]
        if isinstance(zb, dict):
            zi = zcode_license_info(zb)
            tokens += [zi["repo"], zi["agent_version"]]
        for token in tokens:
            if token not in text:
                bad.append("许可声明 %s 里没有提到 %s" % (NOTICES_NAME, token))
    # ⑥ _py/lib 下名字像共享库的文件:登记、声明文件里的表、包内条目,三者一致
    libs = py_shared_libs_from_package(entries)
    rec_libs = info.get("pySharedLibs")
    if not isinstance(rec_libs, list):
        bad.append("BUILD_INFO.json 的 pySharedLibs 不是一个列表(_py/lib 下名字像共享库的文件清单)")
        rec_libs = []
    got_libs = {r["path"]: r for r in rec_libs if isinstance(r, dict) and isinstance(r.get("path"), str)}
    for path in sorted(set(r["path"] for r in libs) | set(got_libs)):
        want = next((r for r in libs if r["path"] == path), None)
        got = got_libs.get(path)
        if want is None:
            bad.append("BUILD_INFO 的 pySharedLibs 里登记了包里没有的文件:%s" % path)
        elif got is None:
            bad.append("BUILD_INFO 的 pySharedLibs 里缺 %s" % path)
        elif got.get("size") != want["size"] or got.get("project") != want["project"] or got.get("homepage") != want["homepage"]:
            bad.append("BUILD_INFO 的 pySharedLibs 里 %s 与包内文件对不上(体积,或对应的上游项目)" % path)
    if text is not None:
        for line in py_libs_table_lines(libs):
            if line not in text:
                bad.append("许可声明里 _py/lib 那张表与包内文件对不上:%s" % line.split("|")[1].strip())
    if rows is None:
        rows = site_rows_from_package(entries, blobs)
    if not rows:
        bad.append("包里没有 _site/*.dist-info/METADATA:_site 不是 pip 正常装出来的样子")
    site = info.get("site") if isinstance(info.get("site"), dict) else {}
    records = info.get("siteRecords")
    if rows and not isinstance(records, dict):
        bad.append("BUILD_INFO.json 的 siteRecords 不是一个对象")
        records = {}
    records = records if isinstance(records, dict) else {}
    for r in rows:
        dist_name, ver = r["dir_name"], r["dir_version"]
        if not r["ok"]:
            bad.append("_site/%s 既没有许可文件、也没有任何许可声明" % r["dist"])
        if site.get(dist_name) != ver:
            bad.append("BUILD_INFO 的 site 里没有 %s %s(或版本对不上):%r" % (dist_name, ver, site.get(dist_name)))
        rec_arc = TOP + "/_site/%s/RECORD" % r["dist"]
        rec, got = records.get(dist_name), hashes.get(rec_arc)
        if entries.get(rec_arc) is None:
            bad.append("_site/%s 里没有 pip 生成的 RECORD" % r["dist"])
        elif not isinstance(rec, dict) or got is None or rec.get("sha256") != got["sha256"] or rec.get("size") != got["size"]:
            bad.append("BUILD_INFO 的 siteRecords 里 %s 的 RECORD 与包内文件对不上" % dist_name)
        for line in site_table_lines([r]):
            if text is not None and line not in text:
                bad.append("许可声明里的 _site 表与包内 METADATA 对不上:%s" % r["dist"])
    return bad


# ---------------------------------------------------------------- 纯函数:登记文件与 BUILD_INFO

def runtime_entries(bundle):
    """把 linux_bundle.json 整理成 {"bun": 条目, "node": 条目, "python": 条目},顺手核对登记写没写全。
    没有来源登记 = 不知道这个运行时是哪来的、该是哪个哈希 → 不允许出包(与 build_payload.add_zcode 同一个口径)。"""
    files = bundle.get("files") if isinstance(bundle, dict) else None
    if not isinstance(files, list):
        raise BuildError("linux_bundle.json 里没有 files 列表")
    by_path = {}
    for f in files:
        if isinstance(f, dict):
            by_path[f.get("path")] = f
    out = {}
    for key, path in (("bun", "_bin/bun"), ("node", "_zcode/node"), ("python", "_py/")):
        f = by_path.get(path)
        if f is None:
            raise BuildError("linux_bundle.json 缺少 %s 的登记(path 应为 %s)" % (key, path))
        for field in ("version", "url", "hash_source", "archive", "member"):
            if not str(f.get(field) or "").strip():
                raise BuildError("linux_bundle.json 里 %s 没写 %s(只记哈希等于没记:出问题查不到来源)" % (path, field))
        if not str(f.get("url", "")).startswith("https://"):
            raise BuildError("linux_bundle.json 里 %s 的 url 不是 https 地址" % path)
        if re.search(r"/latest[/?.]|/latest$", str(f.get("url", ""))):
            raise BuildError("linux_bundle.json 里 %s 的 url 是浮动地址 latest,过几天就不是同一个文件了" % path)
        if not isinstance(f.get("archive_size"), int) or f["archive_size"] <= 0 \
                or not _HEX64.match(str(f.get("archive_sha256", ""))):
            raise BuildError("linux_bundle.json 里 %s 的 archive_size / archive_sha256 没写对" % path)
        probe = f.get("probe") if key == "python" else f
        if not isinstance(probe, dict):
            raise BuildError("linux_bundle.json 里 %s 缺 probe(解包后用来当指纹的那个文件)" % path)
        if not str(probe.get("path") or path).strip():
            raise BuildError("linux_bundle.json 里 %s 的 probe 没写 path" % path)
        if not isinstance(probe.get("size"), int) or probe["size"] <= 0 \
                or not _HEX64.match(str(probe.get("sha256", ""))):
            raise BuildError("linux_bundle.json 里 %s 的 size / sha256(包内那个文件本身的)没写对" % path)
        # 许可全文的登记(发布前的硬条件):包里放在哪(布局是定死的)、从哪来(bun 是仓库里的文件,node/Python 是压缩包里的成员)、怎么核
        lic = f.get("license")
        if not isinstance(lic, dict):
            raise BuildError("linux_bundle.json 里 %s 没有登记 license(随包的许可全文从哪来、怎么核):不允许出包" % path)
        origin = "file" if key == "bun" else "member"
        for field in ("path", origin, "source", "size", "sha256"):
            if lic.get(field) in (None, ""):
                raise BuildError("linux_bundle.json 里 %s 的 license 没写 %s(许可全文从哪来、怎么核)" % (path, field))
        if lic["path"] != LICENSE_PATHS[key]:
            raise BuildError("linux_bundle.json 里 %s 的 license.path 是 %r,包内布局定的是 %r" % (path, lic["path"], LICENSE_PATHS[key]))
        if not str(lic["source"]).startswith("https://"):
            raise BuildError("linux_bundle.json 里 %s 的 license.source 不是 https 地址" % path)
        if isinstance(lic["size"], bool) or not isinstance(lic["size"], int) or lic["size"] <= 0 \
                or not _HEX64.match(str(lic["sha256"])):
            raise BuildError("linux_bundle.json 里 %s 的 license.size / license.sha256 没写对" % path)
        out[key] = f
    return out


def expected_hashes(bundle, zb):
    """成品里必须逐字节对上登记的那几个文件:{包内路径: {size, sha256, label, label_path}}。
    bun / node / Python 解释器及其三份许可全文对 linux_bundle.json;zcode.cjs 与 provider 清单对 zcode_bundle.json——「两份登记」。"""
    out = {}
    for key, f in runtime_entries(bundle).items():
        probe = f["probe"] if key == "python" else f
        path = probe["path"]
        out[TOP + "/" + path] = {"size": probe["size"], "sha256": probe["sha256"],
                                 "label": "linux_bundle.json", "label_path": path}
        lic = f["license"]
        out[TOP + "/" + lic["path"]] = {"size": lic["size"], "sha256": lic["sha256"],
                                        "label": "linux_bundle.json(license)", "label_path": lic["path"]}
    for rel, rec in zcode_want(zb).items():
        out[TOP + "/_zcode/" + rel] = {"size": rec["size"], "sha256": rec["sha256"],
                                       "label": "zcode_bundle.json", "label_path": "_zcode/" + rel}
    zf = zcode_license_file(bundle)
    out[TOP + "/" + zf["path"]] = {"size": zf["size"], "sha256": zf["sha256"],
                                   "label": "linux_bundle.json(zcode 的 licenseFile)", "label_path": zf["path"]}
    return out


def zcode_want(zb):
    """zcode_bundle.json 里 zcode.cjs 与 provider/zcode-builtin.json 两条登记:{相对 _zcode/ 的路径: {size, sha256}}。"""
    files = zb.get("files") if isinstance(zb, dict) else None
    if not isinstance(files, list):
        raise BuildError("zcode_bundle.json 里没有 files 列表")
    by_path = {}
    for f in files:
        if isinstance(f, dict):
            by_path[f.get("path")] = f
    out = {}
    for rel in ("zcode.cjs", "provider/zcode-builtin.json"):
        f = by_path.get(rel)
        if f is None:
            raise BuildError("zcode_bundle.json 缺少 %s 的登记" % rel)
        for field in ("upstream", "hash_source"):
            if not str(f.get(field) or "").strip():
                raise BuildError("zcode_bundle.json 里 %s 没有 upstream/hash_source,拒绝出包" % rel)
        if not isinstance(f.get("size"), int) or not _HEX64.match(str(f.get("sha256", ""))):
            raise BuildError("zcode_bundle.json 里 %s 的 size / sha256 没写对" % rel)
        out[rel] = {"size": f["size"], "sha256": f["sha256"]}
    return out


def parse_requirements(text):
    """解析 requirements-linux.txt:[(名字, 钉死的版本或 None)]。
    只认「名字==版本」或光写「名字」:范围(>=、~=)在这里等于没钉,直接报错。"""
    out, seen = [], set()
    for no, raw in enumerate(text.splitlines(), 1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        m = _REQ.match(line)
        if not m:
            raise BuildError("requirements-linux.txt 第 %d 行不是「名字==版本」或「名字」:%r" % (no, line))
        if m.group(1).lower() in seen:
            raise BuildError("requirements-linux.txt 里 %s 出现了两次" % m.group(1))
        seen.add(m.group(1).lower())
        out.append((m.group(1), m.group(2)))
    if not out:
        raise BuildError("requirements-linux.txt 是空的")
    return out


def norm_dist(name):
    """发行包名的规范形(PEP 503):annotated_doc / annotated-doc / annotated.doc 是同一个包。"""
    return re.sub(r"[-_.]+", "-", name).lower()


def site_versions(site_dir):
    """_site 里实际装到的版本:读 *.dist-info 目录名,返回 {发行名: 版本}(键保留 dist-info 里的写法)。"""
    out = {}
    for name in sorted(os.listdir(site_dir)):
        if not name.endswith(".dist-info"):
            continue
        dist, sep, ver = name[:-len(".dist-info")].rpartition("-")
        if not sep or not dist or not ver:
            raise BuildError("看不懂 _site 里的 dist-info 目录名:%s" % name)
        out[dist] = ver
    return out


def build_info_doc(ref, commit, version, built_at, epoch, runtimes, site, zcode, licenses, site_records, py_libs):
    """包内 BUILD_INFO.json:下游(复核脚本、发布说明、排查问题的人)据此证明「这个包是哪个提交、带的是哪一版运行时」。
    runtimes 里每件都是 {version, archive, size, sha256(压缩包), file, fileSize, fileSha256(包内那个文件)}:
    两个哈希是两个对象,各记各的,与 zcode_bundle.json 的做法一致。
    site 是 {发行名: 实际装到的版本};site_records 是 {发行名: {record, size, sha256}}——_site 没有别的哈希约束,
    这两样是它唯一的留痕(见文件头的「可复现」一段)。licenses 是 [{path, size, sha256, what, source}],记许可声明那几份文件。
    py_libs 是 py_shared_libs() 扫出来的清单(_py/lib 下名字像共享库的文件),记在 pySharedLibs。"""
    return {
        "ref": ref, "commit": commit, "version": version, "platform": PLATFORM,
        "builtAt": built_at, "generator": GENERATOR, "sourceDateEpoch": epoch,
        "runtimes": runtimes, "site": site, "siteRecords": site_records, "zcode": zcode, "licenses": licenses,
        "pySharedLibs": py_libs,
    }


def runtime_record(entry, file_path, file_size, file_sha256, reported):
    rec = {"version": entry["version"], "archive": entry["archive"], "size": entry["archive_size"],
           "sha256": entry["archive_sha256"], "file": file_path, "fileSize": file_size, "fileSha256": file_sha256}
    if entry.get("flavor"):
        rec["flavor"] = entry["flavor"]
    if reported and reported != entry["version"]:
        rec["reported"] = reported
    return rec


def build_info_problems(info, bundle, zb, package_version):
    """BUILD_INFO.json 的字段是否齐全、与两份登记是否一致、版本是否等于包内 package.json。返回问题列表。"""
    if not isinstance(info, dict):
        return ["BUILD_INFO.json 不是一个 JSON 对象"]
    bad = ["BUILD_INFO.json 缺字段:%s" % k for k in ("ref", "commit", "version", "platform", "builtAt", "generator", "runtimes", "site",
                                                    "siteRecords", "licenses", "pySharedLibs")
           if k not in info]
    if bad:
        return bad
    if not str(info.get("ref") or "").strip():
        bad.append("BUILD_INFO.json 的 ref 是空的")
    if not re.fullmatch(r"[0-9a-f]{40}", str(info.get("commit") or "")):
        bad.append("BUILD_INFO.json 的 commit 不是 40 位提交号:%r" % (info.get("commit"),))
    if not re.fullmatch(r"\d+\.\d+\.\d+", str(info.get("version") or "")):
        bad.append("BUILD_INFO.json 的 version 不是 X.Y.Z:%r" % (info.get("version"),))
    if info.get("platform") != PLATFORM:
        bad.append("BUILD_INFO.json 的 platform 是 %r,应为 %r" % (info.get("platform"), PLATFORM))
    if not str(info.get("builtAt") or "").strip():
        bad.append("BUILD_INFO.json 的 builtAt 是空的")
    if info.get("generator") != GENERATOR:
        bad.append("BUILD_INFO.json 的 generator 是 %r,应为 %r(不是 build_linux.py 出的包?)" % (info.get("generator"), GENERATOR))
    epoch = info.get("sourceDateEpoch")
    if isinstance(epoch, bool) or not isinstance(epoch, int) or epoch < 0:
        bad.append("BUILD_INFO.json 的 sourceDateEpoch 不是非负整数:%r" % (epoch,))
    site = info.get("site")
    if not isinstance(site, dict) or not site or not all(isinstance(k, str) and isinstance(v, str) for k, v in site.items()):
        bad.append("BUILD_INFO.json 的 site 不是「包名 → 实际版本」的非空映射")
    if package_version is not None and info.get("version") != package_version:
        bad.append("BUILD_INFO.json 的版本 %r 与包内 package.json 的 %r 不一致" % (info.get("version"), package_version))
    runtimes = info.get("runtimes")
    if not isinstance(runtimes, dict):
        bad.append("BUILD_INFO.json 的 runtimes 不是一个对象")
        return bad
    try:
        entries = runtime_entries(bundle)
    except BuildError as e:
        bad.append(str(e))
        return bad
    for key, entry in entries.items():
        rec = runtimes.get(key)
        if not isinstance(rec, dict):
            bad.append("BUILD_INFO.json 的 runtimes 里缺 %s" % key)
            continue
        for field in ("version", "sha256", "fileSha256"):
            if not isinstance(rec.get(field), str) or not rec[field]:
                bad.append("BUILD_INFO.json 的 runtimes.%s 缺 %s" % (key, field))
        if rec.get("version") != entry["version"]:
            bad.append("BUILD_INFO.json 的 %s 版本 %r 与 linux_bundle.json 的 %r 不一致" % (key, rec.get("version"), entry["version"]))
        if rec.get("sha256") != entry["archive_sha256"] or rec.get("size") != entry["archive_size"]:
            bad.append("BUILD_INFO.json 的 %s 压缩包 size/sha256 与 linux_bundle.json 对不上" % key)
        probe = entry["probe"] if key == "python" else entry
        if rec.get("fileSha256") != probe["sha256"] or rec.get("fileSize") != probe["size"]:
            bad.append("BUILD_INFO.json 的 %s 文件级 size/sha256 与 linux_bundle.json 对不上" % key)
    zcode = info.get("zcode")
    try:
        zcode_want(zb)
    except BuildError as e:
        bad.append(str(e))
    if not isinstance(zcode, dict):
        bad.append("BUILD_INFO.json 的 zcode 不是一个对象")
    else:
        if zcode.get("agentVersion") != str(zb.get("agentVersion") or ""):
            bad.append("BUILD_INFO.json 的 zcode.agentVersion %r 与 zcode_bundle.json 的 %r 不一致" % (zcode.get("agentVersion"), zb.get("agentVersion")))
        if zcode.get("nodeVersion") != str(zb.get("nodeVersion") or ""):
            bad.append("BUILD_INFO.json 的 zcode.nodeVersion %r 与 zcode_bundle.json 的 %r 不一致" % (zcode.get("nodeVersion"), zb.get("nodeVersion")))
    return bad


# ---------------------------------------------------------------- 以下是组装流程:只在 Linux 上有意义

def git_exe():
    """git 可执行文件在哪:环境变量 GIT_BIN 优先,其次 PATH 上的 git;都没有返回空串(调用方据此报「找不到 git」)。"""
    return os.environ.get("GIT_BIN") or shutil.which("git") or ""


def git(args):
    """在仓库根目录跑一条只读的 git 命令,返回 (退出码, stdout, stderr)。跑不起来按 BuildError 处理,不抛出零散的系统异常。"""
    exe = git_exe()
    if not exe:
        raise BuildError("找不到 git:PATH 上没有,环境变量 GIT_BIN 也没设(ubuntu runner 自带 git)")
    try:
        r = subprocess.run([exe] + args, cwd=ROOT, capture_output=True, timeout=600)
    except (OSError, subprocess.SubprocessError) as e:
        raise BuildError("git %s 跑不起来(%s):%s" % (" ".join(args[:2]), exe, e))
    return r.returncode, r.stdout.decode("utf-8", "replace").strip(), r.stderr.decode("utf-8", "replace").strip()


def resolve_ref(ref):
    """把引用解析成提交号;解析不了就停手(理由同 build_payload.resolve_ref:别拿旧的产物凑数)。"""
    rc, out, err = git(["rev-parse", "--verify", ref + "^{commit}"])
    if rc != 0 or not re.fullmatch(r"[0-9a-f]{40}", out):
        head = git(["rev-parse", "HEAD"])[1]
        raise BuildError("引用 %r 解析不到提交:%s\n  当前 HEAD 是 %s。要打当前提交用 --ref HEAD;发版若要用 tag,先 git tag 再构建。"
                         % (ref, (err or out)[:200], (head[:12] or "(拿不到)")))
    return out


def tar_global_comment(path):
    """git archive 出的 tar 第一个条目是 pax_global_header,comment 就是提交号(git get-tar-commit-id 读的也是它)。
    拿它对一遍「源码确实是解析到的那个提交」——本机用 git 实测:comment == rev-parse HEAD。"""
    with tarfile.open(path, "r:*", encoding="utf-8") as tar:
        for _ in tar:
            break
        return str((tar.pax_headers or {}).get("comment") or "")


def setup_url(repo, release, asset):
    """Windows 安装包的下载地址。release 写 latest 时走 releases/latest/download/(GitHub 重定向到最新那个 release 的同名资产);
    其余一律当成 tag。asset 来自 linux_bundle.json、release 来自 --zcode-release,这两个按路径段转义,只落在各自的路径段里;
    repo 是登记里的 "所有者/仓库名",原样放在主机名之后。"""
    if release == LATEST:
        return "https://github.com/%s/releases/latest/download/%s" % (repo, urllib.parse.quote(asset, safe=""))
    return "https://github.com/%s/releases/download/%s/%s" % (
        repo, urllib.parse.quote(release, safe=""), urllib.parse.quote(asset, safe=""))


def tag_from_url(urls):
    """从下载重定向经过的地址里认出 tag:形如 …/releases/download/<tag>/<资产> 的那一站。认不出返回空串。
    urls 可以是一个地址,也可以是一串地址(重定向经过的每一站,按先后顺序),取第一个认得出的。
    为什么不看「最终地址」:GitHub 取 release 资产至少两跳——先到 github.com/<仓库>/releases/download/<tag>/<资产>,
    再到 objects.githubusercontent.com 上的存储地址;最终地址里没有 tag,tag 只在中间那一跳里。"""
    if isinstance(urls, str) or urls is None:
        urls = [urls]
    for url in urls:
        m = re.search(r"/releases/download/([^/?#]+)/", str(url or ""))
        if m:
            return urllib.parse.unquote(m.group(1))
    return ""


class _Hops(urllib.request.HTTPRedirectHandler):
    """下载时记下重定向经过的每一站(浮动地址 latest 实际落到哪个 tag,要从这些站里认,见 tag_from_url)。
    只做记录,重定向规则照 urllib 原样(证书校验、跳数上限、循环检测都没动)。"""

    def __init__(self):
        urllib.request.HTTPRedirectHandler.__init__(self)
        self.hops = []

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Location 可能是相对地址:按当前这一跳的地址补全(GitHub 的第一跳返回的就是相对地址)
        self.hops.append(urllib.parse.urljoin(req.full_url, newurl))
        return urllib.request.HTTPRedirectHandler.redirect_request(self, req, fp, code, msg, headers, newurl)


def _download(url, part):
    req = urllib.request.Request(url, headers={"User-Agent": "neko-workshop-linux-build"})
    hops = _Hops()
    opener = urllib.request.build_opener(hops)
    # 证书照常校验,这里没有降级开关(issue #11 的口径)。下载件都有登记的 sha256 兜底,
    # 但「错了能被哈希发现」不等于「可以先不校验证书」。
    total = 0
    with opener.open(req, timeout=120) as r, open(part, "wb") as out:
        final_url = r.geturl()
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            out.write(chunk)
            total += len(chunk)
    return total, {"final_url": final_url, "hops": list(hops.hops)}


def file_matches(path, want_sha256, want_size=None):
    try:
        if want_size and os.path.getsize(path) != want_size:
            return False
        return sha256_file(path)[0] == want_sha256
    except OSError:
        return False


def fetch(url, dest, want_sha256=None, want_size=None, tries=3, reuse=True, info=None):
    """下载 url 到 dest。已有文件先核哈希:对得上就复用(--cache 的意义),对不上就删掉重下。
    先写 .part、核完再改名:半截文件不会被下一次当成「已经下好了」。
    重试只给网络抖动;下完了大小或哈希还不对,重试也没用,当场停手。
    reuse=False:已有的文件不问三七二十一删掉重下(浮动地址 latest 用:昨天的「最新」今天就不是了)。
    info:传一个 dict 进来,收下本次下载重定向经过的每一站(键 hops,按先后顺序)与最终地址(键 final_url),
    调用方据此认出 latest 实际落到哪个 tag(要看 hops,不是 final_url:理由见 tag_from_url)。"""
    name = os.path.basename(dest)
    if os.path.exists(dest):
        if not reuse:
            print("  浮动地址,不走缓存:删掉已有的 %s 重新下载" % name)
            os.remove(dest)
        elif not want_sha256:
            print("  复用缓存:%s(%s 字节;没有登记哈希,靠之后取出的文件逐个核对)" % (name, format(os.path.getsize(dest), ",")))
            return dest
        elif file_matches(dest, want_sha256, want_size):
            print("  复用缓存:%s(%s 字节,sha256 与登记一致)" % (name, format(os.path.getsize(dest), ",")))
            return dest
        else:
            print("  缓存里的 %s 与登记对不上,删掉重下" % name)
            os.remove(dest)
    part = dest + ".part"
    if os.path.exists(part):
        os.remove(part)
    last = ""
    for attempt in range(1, tries + 1):
        t0 = time.time()
        try:
            print("  下载 %s ← %s" % (name, url))
            total, where = _download(url, part)
        except urllib.error.HTTPError as e:
            # 4xx 是「地址不对」(tag 写错、release 里没有这个资产):重试多少次都一样,当场说清楚
            if os.path.exists(part):
                os.remove(part)
            if 400 <= e.code < 500:
                raise BuildError("下载 %s 被拒绝:HTTP %s\n  %s\n  多半是地址里的 tag 或资产名不对(release 还没发?),核对后重跑。"
                                 % (name, e.code, url))
            last = "%s %s" % (e.__class__.__name__, e)
            print("  第 %d 次没成功:%s" % (attempt, last[:300]))
            time.sleep(5 * attempt)
            continue
        except (urllib.error.URLError, OSError, ValueError) as e:
            last = "%s %s" % (e.__class__.__name__, e)
            print("  第 %d 次没成功:%s" % (attempt, last[:300]))
            if os.path.exists(part):
                os.remove(part)
            time.sleep(5 * attempt)
            continue
        if want_size and total != want_size:
            raise BuildError("下载到的 %s 是 %s 字节,登记是 %s 字节:来源不对(地址指向的文件换了?),拒绝继续。"
                             % (name, format(total, ","), format(want_size, ",")))
        h = sha256_file(part)[0]
        if want_sha256 and h != want_sha256:
            raise BuildError("下载到的 %s sha256 与登记不符!\n    期望 %s\n    实算 %s\n来源不对或文件被改动,拒绝继续。"
                             % (name, want_sha256, h))
        print("  %s:%s 字节,sha256=%s…%s(第 %d 次尝试,%.1f 秒)"
              % (name, format(total, ","), h[:16], " ✓ 与登记一致" if want_sha256 else "", attempt, time.time() - t0))
        os.replace(part, dest)
        if info is not None:
            info.update(where)
        return dest
    raise BuildError("%s 下载失败(试了 %d 次):%s\n  先确认能访问 %s;或把文件手工放进 --cache 目录再重跑。"
                     % (name, tries, last[:300], urllib.parse.urlsplit(url).netloc))


def load_json(path, what):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        raise BuildError("读不了%s(%s):%s" % (what, path, e))


def run_capture(cmd, cwd=None, env=None, timeout=300):
    r = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, timeout=timeout)
    return r.returncode, r.stdout.decode("utf-8", "replace"), r.stderr.decode("utf-8", "replace")


def last_line(text):
    """输出里最后一个非空行(没有就给空串)。"""
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    return lines[-1] if lines else ""


def run_logged(cmd, cwd=None, env=None, timeout=3600):
    """跑子进程,输出原样进日志(每一步的输出都要留在日志里)。返回退出码。"""
    sys.stdout.flush()
    return subprocess.run(cmd, cwd=cwd, env=env, timeout=timeout).returncode


def take_zcode_from_setup(setup_exe, top, want, release, asset, work, cwd):
    """从 Windows 安装包(Setup.exe)里取 zcode 两件,并逐项核对 zcode_bundle.json 的登记。
    解不出来就把内部结构原样打印出来再停手——不绕路去别处拿 zcode.cjs,那两端就不再逐字节相同了。
    先 `cabextract -l` 只列清单不解包:清单进日志(安装包的内部结构是排障时最先要看的),连清单都列不出来就停手。"""
    cab_dir = os.path.join(work, "cab")
    os.makedirs(cab_dir, exist_ok=True)
    # ① 只列清单。列不出来(不是自解压包、文件损坏、cabextract 本身有问题)就地停手,输出留在日志里
    rc_l, out_l, err_l = run_capture(["cabextract", "-l", setup_exe], cwd=cwd, timeout=600)
    print("  $ cabextract -l %s" % os.path.basename(setup_exe))
    listing_lines = (out_l + "\n" + err_l).strip().splitlines()
    for line in listing_lines[:60]:
        print("    " + line)
    if rc_l != 0:
        raise BuildError("cabextract 连 %s 里的清单都列不出来(退出码 %s):多半不是 IExpress 自解压包,或文件损坏。"
                         "\n  先确认 --zcode-release 指向的 release 里有这个资产;输出见上。" % (SETUP_NAME, rc_l))
    if not any(".zip" in line.lower() for line in out_l.splitlines()):
        raise BuildError("cabextract 列出的 %s 内容里没有任何 zip(清单见上):安装包的打包方式变了吗?"
                         "不绕路,这里停下,人工看一眼再改脚本。" % SETUP_NAME)
    # ② 解包
    rc, out, err = run_capture(["cabextract", "-d", cab_dir, setup_exe], cwd=cwd, timeout=900)
    print("  $ cabextract -d <临时目录> %s" % os.path.basename(setup_exe))
    for line in (out + "\n" + err).strip().splitlines()[:40]:
        print("    " + line)
    if rc != 0:
        raise BuildError("cabextract 解不开 %s(退出码 %s):\n%s\n  清单列得出来却解不开:先确认 --zcode-release 指向的 release 里有这个资产。"
                         % (SETUP_NAME, rc, (err or out)[-600:]))
    listing = []
    for cur, _dirs, files in os.walk(cab_dir):
        for f in files:
            p = os.path.join(cur, f)
            listing.append((os.path.relpath(p, cab_dir).replace(os.sep, "/"), os.path.getsize(p)))
    listing.sort()
    print("  Setup.exe 里解出 %d 个文件:" % len(listing))
    for rel, size in listing[:30]:
        print("    %-50s %s 字节" % (rel, format(size, ",")))
    needed = ["_zcode/" + rel for rel in want]
    exact = [os.path.join(cab_dir, rel) for rel, _size in listing if rel.lower() == "payload.zip"]
    others = [os.path.join(cab_dir, rel) for rel, _size in listing if rel.lower().endswith(".zip") and rel.lower() != "payload.zip"]
    chosen = None
    for cand in exact + others:
        try:
            with zipfile.ZipFile(cand) as z:
                names = set(z.namelist())
        except Exception:
            continue
        if all(n in names for n in needed):
            chosen = cand
            if cand not in exact:
                print("  ! 没有叫 payload.zip 的文件,改用 %s(里面确有要取的两个条目)" % os.path.basename(cand))
            break
    if chosen is None:
        raise BuildError("Setup.exe 里找不到含 _zcode/zcode.cjs 的 payload.zip。内部结构见上面(%d 个文件);"
                         "安装包的打包方式变了吗?不绕路:这里停下,人工看一眼再改脚本。" % len(listing))
    win_info = None
    try:
        with zipfile.ZipFile(chosen) as z:
            if "BUILD_INFO.json" in z.namelist():
                win_info = json.loads(z.read("BUILD_INFO.json").decode("utf-8"))
    except Exception as e:
        print("  (Windows 载荷里的 BUILD_INFO.json 读不了,不影响取件:%s)" % e)
    unzip_into(chosen, top, {n: n for n in needed})
    for rel in sorted(want):
        src = os.path.join(top, "_zcode", *rel.split("/"))
        h, n = sha256_file(src)
        rec = want[rel]
        if n != rec["size"] or h != rec["sha256"]:
            raise BuildError("从 Setup.exe 里取出的 _zcode/%s 与 zcode_bundle.json 的登记不符!\n    期望 %s(%s 字节)\n    实算 %s(%s 字节)\n"
                             "同一个 release 里不该出现这种情况:要么登记过期,要么拿错了包。"
                             % (rel, rec["sha256"][:24] + "…", format(rec["size"], ","), h[:24] + "…", format(n, ",")))
        print("  _zcode/%s %s 字节,sha256 与登记一致 ✓" % (rel, format(n, ",")))
    return {"release": release, "asset": asset, "setupSize": os.path.getsize(setup_exe),
            "setupSha256": sha256_file(setup_exe)[0], "payloadBuildInfo": win_info}


def check_fact(label, path, probe):
    """包内某个文件与登记的文件级 size/sha256 对一遍,返回 (字节数, 哈希)。"""
    h, n = sha256_file(path)
    if n != probe["size"] or h != probe["sha256"]:
        raise BuildError("包内的 %s 与 linux_bundle.json 的登记不符!\n    期望 %s(%s 字节)\n    实算 %s(%s 字节)\n"
                         "压缩包的 sha256 刚核对过,解出来的文件却对不上:要么登记里的文件级哈希写错了,要么取错了条目。"
                         % (label, probe["sha256"][:24] + "…", format(probe["size"], ","), h[:24] + "…", format(n, ",")))
    print("  %s %s 字节,sha256 与登记一致 ✓" % (label, format(n, ",")))
    return n, h


def install_site(top, requirements, index_url, cwd):
    """用随包的 Python 在 runner 上原生安装 _site。pip 不在就如实报告并停手,不换别的解释器——
    换了就等于 _site 不是「随包 Python 装的」,字节码口径、轮子标签都可能对不上。返回 _site 目录。"""
    py = os.path.join(top, "_py", "bin", "python3")
    site_dir = os.path.join(top, "_site")
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONNOUSERSITE="1")
    rc, out, err = run_capture([py, "-m", "pip", "--version"], cwd=cwd, env=env, timeout=120)
    if rc != 0:
        raise BuildError("随包 Python 里没有可用的 pip(退出码 %s):%s\n  Python 发行包换了?先确认它带 pip;不要改用系统解释器。"
                         % (rc, (err or out)[-300:]))
    print("  随包 pip:%s" % out.strip())
    # --isolated:环境变量与用户配置里的 pip 设置一概不认,只认这条命令行,每次构建行为一样
    opts = ["--isolated", "--no-compile", "--disable-pip-version-check"]
    # --no-compile-cache 是规格里写明的命令,但随包的 pip 不一定有它:本机只读核对过登记的那个 Python 压缩包,自带的 pip 是 26.3,
    # 它的源码里没有这个选项(对 pip/_internal 下 161 个源码文件全文扫描,零命中)——照字面写,这一步会直接报 no such option 退出。
    # 所以先问一句 help:认识就带上;不认识就略过并说一声(已经 --no-compile 不生成字节码,本来也没有编译缓存可用)
    rc_h, help_out, _e = run_capture([py, "-m", "pip", "install", "--help"], cwd=cwd, env=env, timeout=120)
    if rc_h == 0 and "--no-compile-cache" in help_out:
        opts.insert(2, "--no-compile-cache")
    else:
        print("  提示:这版 pip 的帮助里没有 --no-compile-cache,不带它(--no-compile 仍然在)")
    # 索引地址里可能带着凭据(https://用户:令牌@…):自己打印时一律不写它(pip 自己的输出会把口令打码)
    shown = opts + (["--index-url <已隐藏>"] if index_url else [])
    print("  $ _py/bin/python3 -m pip install %s --target _site --requirement %s"
          % (" ".join(shown), os.path.basename(requirements)))
    cmd = [py, "-m", "pip", "install"] + opts + ["--target", site_dir, "--requirement", requirements]
    if index_url:
        cmd += ["--index-url", index_url]
    if run_logged(cmd, cwd=cwd, env=env) != 0:
        raise BuildError("pip 安装 _site 失败(输出见上)。先看是不是某个包没有 linux 轮子、或索引暂时不可达。")
    # pip 会把包自带的命令行入口(httpx 之类)装到 <target>/bin/,文件开头的 shebang 写的是构建机暂存目录的绝对路径
    # (#!/tmp/neko_linux_…/NEKOWorkshop/_py/bin/python3)——搬到用户机器上就是一行跑不起来的脚本,而工坊只用 import。
    # 所以装完把 _site/bin 整个收掉,并把收掉了什么打进日志。里面若出现子目录或符号链接,就不是 pip 的入口,原样保留。
    bin_dir = os.path.join(site_dir, "bin")
    if os.path.isdir(bin_dir):
        names = sorted(os.listdir(bin_dir))
        plain = [x for x in names if os.path.isfile(os.path.join(bin_dir, x)) and not os.path.islink(os.path.join(bin_dir, x))]
        if plain and len(plain) == len(names):
            shutil.rmtree(bin_dir)
            print("  已移除 pip 装进 _site/bin 的命令行入口(%s):shebang 指向构建机的临时目录,搬走后跑不起来;工坊只 import,不用它们"
                  % ", ".join(names))
        else:
            print("  提示:_site/bin 里有不是普通文件的条目(%s),不是 pip 的命令行入口,原样保留" % ", ".join(names))
    return site_dir


def version_output_ok(want, output):
    """zcode.cjs --version 的输出里有没有登记的版本串。
    不要求「恰好等于」:这个值当初是在 Windows 上取的,同一份 zcode.cjs 在 Linux 上可能在版本号前后多打几行
    (提示缺原生依赖、迁移配置目录之类)。只要求登记的版本串出现在输出里;出现了就算过,原文照样留在日志里。
    「包含」按整段版本号算:前面不能紧挨着数字或点(10.16.5 不算含 0.16.5),后面不能紧挨着数字或「.数字」(0.16.50 不算)。"""
    if not want:
        return False
    return re.search(r"(?<![0-9.])" + re.escape(want) + r"(?![0-9]|\.[0-9])", str(output or "")) is not None


def probe_runtimes(top, entries, zb, cwd):
    """在 runner 上把三件随包运行时(外加 zcode.cjs)各跑一次 --version,和登记对一遍:
    哈希只证明「文件没变」,这里证明「它在 Linux 上真的能跑、版本就是登记的那一版」。
    bun / node / Python 的版本只认 stdout 的最后一行(与 collect_zcode.cjs 的取法一致):stderr 上的警告不算版本。
    zcode 那一条只要求输出里包含登记的版本串(version_output_ok),输出原文进日志。
    返回 {名字: 它自己报的版本},给 BUILD_INFO 留档(zcode 记登记值,不记多行的原文)。"""
    py = os.path.join(top, "_py", "bin", "python3")
    node = os.path.join(top, "_zcode", "node")
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONNOUSERSITE="1")
    checks = [
        ("bun", [os.path.join(top, "_bin", "bun"), "--version"], entries["bun"]["version"]),
        ("node", [node, "--version"], entries["node"]["version"]),
        ("python", [py, "--version"], "Python " + entries["python"]["version"].split("+")[0]),
        ("zcode", [node, os.path.join(top, "_zcode", "zcode.cjs"), "--version"], str(zb.get("agentVersion") or "")),
    ]
    got = {}
    for key, cmd, want in checks:
        rc, out, err = run_capture(cmd, cwd=cwd, env=env, timeout=180)
        if key == "zcode":
            raw = (out + ("\n" + err if err.strip() else "")).strip()
            print("  zcode   --version 的输出(原样):%s" % (raw[:2000].replace("\n", "\n         ") or "(无输出)"))
            if rc != 0 or not version_output_ok(want, raw):
                raise BuildError("随包 zcode 在这台机器上跑不起来,或 --version 的输出里找不到登记的版本 %r(退出码 %s)。原文见上。\n"
                                 "  输出与登记对不上时不要改哈希核对:先看是不是 zcode.cjs 在 Linux 上缺外部依赖,或版本号换了写法。"
                                 % (want, rc))
            got[key] = want
            continue
        actual = last_line(out)
        if rc != 0 or actual != want:
            raise BuildError("随包 %s 在这台机器上跑不起来,或版本与登记不符:登记 %r,实际 %r(退出码 %s)\n  stdout:%s\n  stderr:%s\n"
                             % (key, want, actual or "(无输出)", rc, out.strip()[-300:], err.strip()[-300:]))
        print("  %-7s --version → %s ✓(与登记一致)" % (key, actual))
        got[key] = actual
    return got


def import_check(top, cwd):
    """装完 _site 后,用随包 Python 把工坊要用的几个包 import 一遍(与冒烟是同一句 import)。
    import 不通说明轮子不对或依赖没装全,别等用户装上才发现。"""
    py = os.path.join(top, "_py", "bin", "python3")
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONNOUSERSITE="1", PYTHONPATH=os.path.join(top, "_site"))
    rc, out, err = run_capture([py, "-B", "-c", _IMPORT_CHECK], cwd=cwd, env=env, timeout=180)
    if rc != 0:
        raise BuildError("随包 Python import 不了 _site 里的包(%s),退出码 %s:\n%s" % (_IMPORT_CHECK, rc, err[-600:]))
    print("  %s ✓" % _IMPORT_CHECK)


def report_problems(what, problems):
    """出厂检查没过:把问题逐条打出来再停手。"""
    if not problems:
        return
    print("\n!! %s 没过出厂检查,共 %d 条问题:" % (what, len(problems)), file=sys.stderr)
    for p in problems[:40]:
        print("  - %s" % p, file=sys.stderr)
    if len(problems) > 40:
        print("  … 另有 %d 条" % (len(problems) - 40), file=sys.stderr)
    raise BuildError("%s 没过出厂检查(%d 条问题,见上),拒绝出包" % (what, len(problems)))


def run_main(a, out, lap):
    """组装流程本体。所有会「拒绝出包」的失败都抛 BuildError,由 main() 统一收尾。"""
    # 时间戳:命令行 > 环境变量 > 0。显式给了时间(命令行或环境变量),builtAt 也取这个时刻,包才可复现
    raw = a.source_date_epoch if a.source_date_epoch is not None else os.environ.get("SOURCE_DATE_EPOCH", "0")
    try:
        epoch = int(str(raw).strip())
        if epoch < 0:
            raise ValueError
    except ValueError:
        raise BuildError("SOURCE_DATE_EPOCH(或 --source-date-epoch)不是非负整数:%r" % (raw,))
    if a.source_date_epoch is not None or os.environ.get("SOURCE_DATE_EPOCH"):
        built_at = time.strftime("%Y-%m-%dT%H:%M:%S+0000", time.gmtime(epoch))
    else:
        built_at = time.strftime("%Y-%m-%dT%H:%M:%S%z")

    # 第一件事:删旧产物与上一次的半成品。失败后宁可没有包(下一步会明确报「文件不存在」),
    # 也不能有一个上一版的包被误用(与 build_payload 同一条教训)
    if os.path.exists(out):
        print("先删除旧产物(避免本轮失败后被误用):%s" % out)
        os.remove(out)
    if os.path.exists(out + ".tmp"):
        os.remove(out + ".tmp")
    os.makedirs(os.path.dirname(out), exist_ok=True)

    bundle = load_json(os.path.join(ROOT, "workbench", "linux_bundle.json"), "来源登记 linux_bundle.json")
    zb = load_json(os.path.join(ROOT, "workbench", "zcode_bundle.json"), "来源登记 zcode_bundle.json")
    entries = runtime_entries(bundle)
    want = zcode_want(zb)
    expect = expected_hashes(bundle, zb)
    with open(os.path.join(ROOT, "workbench", "build_payload.py"), encoding="utf-8") as f:
        gates = payload_gates(f.read())
    required = linux_required(gates["REQUIRED"])
    allow = tuple(gates["allow_prefix"]) + EXTRA_ALLOW
    forbidden = linux_forbidden(gates["FORBIDDEN"])
    not_packaged = tuple(gates["NOT_PACKAGED"])
    req_path = os.path.join(ROOT, "workbench", "requirements-linux.txt")
    with open(req_path, encoding="utf-8") as f:
        reqs = parse_requirements(f.read())
    if not re.fullmatch(r"[A-Za-z0-9._+-]+", a.zcode_release):
        raise BuildError("--zcode-release 只能是一个 tag 名(如 v1.2.84)或 latest(取 GitHub 上最新的 release),得到 %r" % a.zcode_release)
    zcfg = bundle.get("zcode") if isinstance(bundle.get("zcode"), dict) else {}
    if not str(zcfg.get("repo") or "").strip():
        raise BuildError("linux_bundle.json 的 zcode 段没写 repo(Windows 安装包所在的 GitHub 仓库)")

    commit = resolve_ref(a.ref)
    lap("打包出处:%s = %s" % (a.ref, commit))
    if a.work:
        os.makedirs(a.work, exist_ok=True)
    work = tempfile.mkdtemp(prefix="neko_linux_", dir=a.work or None)
    stage = os.path.join(work, "stage")
    top = os.path.join(stage, TOP)
    os.makedirs(top)
    # 子进程(pip、随包运行时、zcode.cjs)的当前目录统一指到这里:谁要往当前目录落文件,也落不到仓库检出里
    # (只有 git 命令要在仓库里跑,git() 自己指定了 cwd)
    scratch = os.path.join(work, "cwd")
    os.makedirs(scratch)
    os.makedirs(a.cache, exist_ok=True)
    try:
        # ① 源码:git archive(不联网;export-ignore 已把语料、测试、发布脚本挡在外面)
        src_tar = os.path.join(work, "src.tar")
        rc, o, e = git(["archive", "--format=tar", "-o", src_tar, commit])
        if rc != 0 or not os.path.isfile(src_tar):
            raise BuildError("git archive 失败:%s" % (e or o)[:400])
        mark = tar_global_comment(src_tar)
        if mark != commit:
            raise BuildError("git archive 出来的 tar 不属于 %s(全局 pax 头里的 comment 是 %r)" % (commit, mark or "(没有)"))
        dropped = []
        n_src = untar_all(src_tar, top, dropped_exec=dropped)
        if dropped:
            # 只是提示:git 里带可执行位、但不在首装包可执行名单里的文件,进包时按 0644 写(规则见 expected_mode)
            print("  提示:git 里带可执行位、但不在首装包可执行名单里的文件(进包按 0644 写):%s" % ", ".join(dropped[:20]))
        try:
            with open(os.path.join(top, "package.json"), encoding="utf-8") as f:
                version = str(json.load(f)["version"])
        except Exception as e:
            raise BuildError("载荷里读不到 package.json 的版本号:%s" % e)
        lap("① 源码 %d 条(_site 等运行时之外的全部文件),版本 v%s" % (n_src, version))

        # ② 三个运行时压缩包:下载 → 核对 sha256 与体积
        arcs = {}
        for key in ("bun", "node", "python"):
            entry = entries[key]
            arcs[key] = fetch(entry["url"], os.path.join(a.cache, entry["archive"]),
                              entry["archive_sha256"], entry["archive_size"])
        lap("② bun / node / Python 三个压缩包就位,sha256 与体积都对过登记")

        # ③ 解包(防路径穿越),解出来再核一遍文件级哈希。三份许可全文也在这一步就位,同样对着登记核 size 与 sha256:
        #    node 的 LICENSE 从同一个压缩包里多取一个成员;Python 的 LICENSE.txt 随 python/ 整目录进包;
        #    bun 的压缩包里只有一个可执行文件、没有许可,从仓库里登记的那一份原样复制进来
        unzip_into(arcs["bun"], top, {entries["bun"]["member"]: "_bin/bun"})
        node_tmp = os.path.join(work, "node")
        n_lic = entries["node"]["license"]
        untar_all(arcs["node"], node_tmp, only={entries["node"]["member"], n_lic["member"]})
        os.makedirs(os.path.join(top, "_zcode"), exist_ok=True)
        os.replace(os.path.join(node_tmp, *entries["node"]["member"].split("/")), os.path.join(top, "_zcode", "node"))
        os.replace(os.path.join(node_tmp, *n_lic["member"].split("/")), os.path.join(top, *n_lic["path"].split("/")))
        n_py = untar_all(arcs["python"], os.path.join(top, "_py"), strip_prefix=entries["python"]["member"])
        for key in ("bun", "node", "python"):
            probe = entries[key]["probe"] if key == "python" else entries[key]
            check_fact(probe["path"], os.path.join(top, *probe["path"].split("/")), probe)
        b_lic = entries["bun"]["license"]
        src_license = os.path.join(ROOT, *b_lic["file"].split("/"))
        if not os.path.isfile(src_license):
            raise BuildError("仓库里找不到 %s(linux_bundle.json 里 bun 的 license.file 指向它):Bun 的压缩包里没有许可文件,"
                             "只能随仓库带一份。" % b_lic["file"])
        print("  复制 %s → %s(上游 %s)" % (b_lic["file"], b_lic["path"], b_lic["source"]))
        shutil.copyfile(src_license, os.path.join(top, *b_lic["path"].split("/")))
        # zcode.cjs 是 Apache-2.0:许可全文要求随分发附带,而官方 Windows 包里没有。随仓库带一份 Apache 官方的原文
        a_lic = zcode_license_file(bundle)
        src_apache = os.path.join(ROOT, *a_lic["file"].split("/"))
        if not os.path.isfile(src_apache):
            raise BuildError("仓库里找不到 %s(linux_bundle.json 里 zcode 的 licenseFile.file 指向它):zcode.cjs 的 Apache-2.0 全文只能随仓库带一份。"
                             % a_lic["file"])
        print("  复制 %s → %s(来源 %s)" % (a_lic["file"], a_lic["path"], a_lic["source"]))
        shutil.copyfile(src_apache, os.path.join(top, *a_lic["path"].split("/")))
        check_fact(a_lic["path"], os.path.join(top, *a_lic["path"].split("/")), a_lic)
        for key in ("bun", "node", "python"):
            lic = entries[key]["license"]
            check_fact(lic["path"], os.path.join(top, *lic["path"].split("/")), lic)
        lap("③ 解包完成:Python %d 条(含符号链接;整个目录装到 _py/),四份许可全文也就位并对过登记" % n_py)

        # ④ zcode 两件:从已发布的 Windows 安装包里取
        asset = str(zcfg.get("asset") or SETUP_NAME)
        if a.zcode_setup:
            setup = os.path.abspath(a.zcode_setup)
            if not os.path.isfile(setup):
                raise BuildError("--zcode-setup 指的文件不存在:%s" % setup)
            release_tag = a.zcode_release
        else:
            # latest 是浮动地址:不走缓存(昨天的「最新」今天就不是了),并从重定向经过的地址里认出它实际是哪个 tag
            # (看的是中途那一跳 github.com/<仓库>/releases/download/<tag>/<资产>,不是最终地址:最终地址是对象存储上的,没有 tag)
            is_latest = a.zcode_release == LATEST
            dl = {}
            setup = fetch(setup_url(zcfg["repo"], a.zcode_release, asset),
                          os.path.join(a.cache, "%s-%s" % (asset, a.zcode_release)), reuse=not is_latest, info=dl)
            release_tag = (tag_from_url(dl.get("hops")) if is_latest else "") or a.zcode_release
            if is_latest and release_tag == LATEST:
                raise BuildError("--zcode-release 是 latest,但从下载重定向经过的地址里认不出 tag(经过的地址:%s):"
                                 "BUILD_INFO 没法记「取自哪个 release」,停手;要继续就显式写 --zcode-release <tag>"
                                 % ", ".join(dl.get("hops") or [])[:600])
        with open(setup, "rb") as f:
            if f.read(2) != b"MZ":
                raise BuildError("%s 不是 Windows 可执行文件(开头不是 MZ):多半是 release 里没有这个资产,拿到的是错误页。"
                                 % os.path.basename(setup))
        zsource = take_zcode_from_setup(setup, top, want, release_tag, asset, work, scratch)
        zsource["requested"] = a.zcode_release
        lap("④ zcode 两件取自 %s 的 Windows 安装包(请求的是 %s),sha256 与 zcode_bundle.json 一致" % (release_tag, a.zcode_release))

        # ⑤ _site:随包 Python 原生安装
        site_dir = install_site(top, req_path, a.pip_index_url, scratch)
        site = site_versions(site_dir)
        installed = {norm_dist(k): v for k, v in site.items()}
        for name, pinned in reqs:
            key = norm_dist(name)
            if key not in installed:
                raise BuildError("requirements-linux.txt 要的 %s 没有装进 _site(pip 说成功了,却找不到它的 dist-info)" % name)
            if pinned and installed[key] != pinned:
                raise BuildError("requirements-linux.txt 钉的是 %s==%s,实际装到的是 %s" % (name, pinned, installed[key]))
        lap("⑤ _site 装好,共 %d 个包:%s" % (len(site), ", ".join("%s %s" % (k, v) for k, v in sorted(site.items()))))

        # ⑥ 随包运行时真的能在 Linux 上跑,版本就是登记的那一版
        got = probe_runtimes(top, entries, zb, scratch)
        import_check(top, scratch)
        lap("⑥ 随包 bun / node / Python / zcode.cjs 各跑了一次 --version,与登记一致;%s 通过" % _IMPORT_CHECK)

        # ⑦ 许可声明 + BUILD_INFO.json
        #    索引文件要等 _site 装完才写得出来(里面的 _site 许可表从各 dist-info/METADATA 照实抄;_py/lib 那张表是扫出来的);
        #    它自己也是被登记的许可文件之一,所以先写它、算好 sha256,再写 BUILD_INFO.json
        site_rows, site_records = site_license_rows(top)
        py_libs = py_shared_libs(top)
        z_info = zcode_license_info(zb)
        z_info["license_file"], z_info["license_source"] = a_lic["path"], a_lic["source"]
        notices = notices_markdown(version, commit, entries["bun"], entries["node"], entries["python"],
                                   z_info, site_rows, py_libs)
        with open(os.path.join(top, NOTICES_NAME), "w", encoding="utf-8", newline="\n") as f:
            f.write(notices)

        def lic_rec(rel, what, source):
            h, n = sha256_file(os.path.join(top, *rel.split("/")))
            return {"path": rel, "size": n, "sha256": h, "what": what, "source": source}

        p_lic = entries["python"]["license"]
        licenses = [
            lic_rec(NOTICES_NAME, "Linux 首装包随附运行时的许可声明(索引,含 _site 许可表与 _py/lib 的共享库清单)",
                    "构建时由 workbench/build_linux.py 生成"),
            lic_rec(b_lic["path"], "Bun 上游的 LICENSE.md,原样", b_lic["source"]),
            lic_rec(n_lic["path"], "Node.js 官方发行包根目录的 LICENSE,原样",
                    "%s 里的 %s" % (entries["node"]["url"], n_lic["member"])),
            lic_rec(a_lic["path"], "Apache-2.0 许可全文(zcode.cjs 的许可),Apache 官方原文", a_lic["source"]),
            lic_rec(p_lic["path"], "CPython 的许可全文(PSF-2.0)", "%s 里的 %s" % (entries["python"]["url"], p_lic["member"])),
        ]
        facts = {}
        for key in ("bun", "node", "python"):
            probe = entries[key]["probe"] if key == "python" else entries[key]
            facts[key] = sha256_file(os.path.join(top, *probe["path"].split("/")))
        runtimes = {
            key: runtime_record(entries[key], (entries[key]["probe"] if key == "python" else entries[key])["path"],
                                facts[key][1], facts[key][0], got[key])
            for key in ("bun", "node", "python")
        }
        zcode = {"agentVersion": got["zcode"], "nodeVersion": got["node"],
                 "registry": "workbench/zcode_bundle.json", "from": zsource}
        info = build_info_doc(a.ref, commit, version, built_at, epoch, runtimes, site, zcode, licenses, site_records, py_libs)
        with open(os.path.join(top, "BUILD_INFO.json"), "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(info, ensure_ascii=False, indent=1) + "\n")
        lap("⑦ 许可声明就位:%s(索引 + _site 许可表 %d 行 + _py/lib 共享库 %d 个)、%s、%s、%s、%s,五份都记进了 BUILD_INFO.json 的 licenses;"
            "site 记 %d 个包的实际版本、siteRecords 记各自的 RECORD(ref=%s commit=%s version=%s)"
            % (NOTICES_NAME, len(site_rows), len(py_libs), b_lic["path"], n_lic["path"], a_lic["path"], p_lic["path"],
               len(site), a.ref, commit[:12], version))

        # mtime 统一之后,Python 自带的「按时间戳校验」的 .pyc 必然失效:清掉(原因见 prune_stale_pyc),出厂检查也会拦
        d_pyc, n_pyc, b_pyc = prune_stale_pyc(top)
        if d_pyc or n_pyc:
            print("  清掉 %d 个 __pycache__ 目录、共 %d 个 .pyc(%.1f MB):mtime 统一成固定值后它们必然失效,留着没有任何用处"
                  % (d_pyc, n_pyc, b_pyc / 1048576))

        # ⑧ 规划条目 → 先在暂存目录上过一遍出厂检查(便宜、报错早)。许可声明那一块由 verify_notice 查,与 verify_tar 的结果合在一起
        plan = plan_tar(stage, epoch)
        tree_entries, tree_hashes, tree_blobs = plan_entries(plan, expect, READ_NAMES, site_meta_match)
        report_problems("暂存目录", verify_tar(tree_entries, tree_hashes, tree_blobs, allow=allow, required=required,
                                               forbidden=forbidden, not_packaged=not_packaged, epoch=epoch, expect=expect)
                        + verify_notice(tree_entries, tree_hashes, tree_blobs, info, site_rows, zb))
        n_files = sum(1 for i, _p in plan if i.isfile())
        n_links = sum(1 for i, _p in plan if i.issym())
        total = sum(i.size for i, _p in plan if i.isfile())
        lap("⑧ 暂存目录过出厂检查:%d 个条目(文件 %d / 符号链接 %d),未压缩共 %s 字节"
            % (len(plan), n_files, n_links, format(total, ",")))

        # ⑨ 写 tar.gz → 回读 → 再过一遍出厂检查(这才是真正出厂的那一份)→ 才改名成正式产物
        tmp_out = out + ".tmp"
        write_tar(plan, tmp_out, epoch)
        lap("⑨ tar.gz 写完:%s 字节" % format(os.path.getsize(tmp_out), ","))
        tar_entries, tar_hashes, tar_blobs, _pax = inspect_tar(tmp_out, expect, READ_NAMES, site_meta_match)
        problems = compare_plan(plan, tar_entries)
        problems += verify_tar(tar_entries, tar_hashes, tar_blobs, allow=allow, required=required,
                               forbidden=forbidden, not_packaged=not_packaged, epoch=epoch, expect=expect)
        problems += verify_notice(tar_entries, tar_hashes, tar_blobs, info, None, zb)
        report_problems("成品", problems)
        os.replace(tmp_out, out)
        exe = sorted(i.name[len(TOP) + 1:] for i, _p in plan if i.isfile() and i.mode == 0o755)
        print("  回读核对通过:模式位全部符合规则(可执行文件 %d 个:%s),uid/gid 为 0、uname/gname 为空,mtime=%d,"
              "名字全是正斜杠、顶层只有 %s/" % (len(exe), ", ".join(exe), epoch, TOP))
        h, n = sha256_file(out)
        print("  产物:%s\n        %s 字节\n        sha256=%s" % (out, format(n, ","), h))
        print("  解包请用能保留符号链接的工具:tar xzf %s(_py/bin/python3 等 %d 个条目是符号链接)" % (os.path.basename(out), n_links))
    finally:
        if a.keep_work:
            print("暂存目录保留在:%s" % work)
        else:
            shutil.rmtree(work, ignore_errors=True)


def main():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    t0 = time.time()

    def lap(msg):
        print("[%6.1fs] %s" % (time.time() - t0, msg))
        sys.stdout.flush()

    ap = argparse.ArgumentParser(
        description="组装 Linux 首装包(只在 Linux 上跑):下载运行时并核哈希 → 解包 → 装 _site → 写许可声明 → 写 tar → 回读 → 出厂检查",
        epilog="例:python3 workbench/build_linux.py --ref v1.2.85 --zcode-release v1.2.84\n"
               "    python3 workbench/build_linux.py --zcode-release latest(取 GitHub 上最新的 release;--ref 默认 HEAD)\n"
               "    环境变量 SOURCE_DATE_EPOCH 设了的话,tar 与 gzip 的 mtime、BUILD_INFO 的 builtAt 都取它(默认 mtime=0)",
        formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--ref", default="HEAD", help="要打包的 git 引用(默认 HEAD;发版时给 tag)")
    ap.add_argument("--zcode-release", default=LATEST,
                    help="从哪个已发布的 release 的 Windows 安装包里取 zcode 两件:tag 名(如 v1.2.84),或 latest = GitHub 上最新的 release(默认)")
    ap.add_argument("--zcode-setup", default="", help="本地已有的 Setup.exe(给了就不下载;重跑或排障用)")
    ap.add_argument("--cache", default=os.path.join(ROOT, "build", "_linux_cache"),
                    help="下载缓存目录,哈希与登记一致的直接复用(默认 build/_linux_cache)")
    ap.add_argument("--out", default=os.path.join(ROOT, "build", PACKAGE_NAME), help="输出文件")
    ap.add_argument("--source-date-epoch", dest="source_date_epoch", default=None,
                    help="tar 条目与 gzip 头的 mtime(默认读环境变量 SOURCE_DATE_EPOCH,再默认 0)")
    ap.add_argument("--pip-index-url", dest="pip_index_url", default="", help="pip 的索引地址(默认 PyPI 官方)")
    ap.add_argument("--work", default="", help="暂存目录的父目录(默认系统临时目录)")
    ap.add_argument("--keep-work", action="store_true", help="保留暂存目录(排障用)")
    a = ap.parse_args()

    if not sys.platform.startswith("linux"):
        sys.exit("这个脚本只在 Linux 上跑(当前是 %s):_site 要装 Linux 的二进制轮子,模式位与符号链接也要 POSIX 文件系统。"
                 "请在 GitHub Actions 的 ubuntu runner 上跑;Windows 上只跑单测 test/linux-package.test.ts。" % sys.platform)
    if platform.machine().lower() not in ("x86_64", "amd64"):
        sys.exit("这个包是 linux-x64 的,当前机器是 %s;arm64 第一版不做。" % platform.machine())
    if sys.version_info < (3, 8):
        sys.exit("需要 Python 3.8 以上(当前 %s)" % sys.version.split()[0])
    missing = [t for t in ("git", "cabextract") if not (git_exe() if t == "git" else shutil.which(t))]
    if missing:
        sys.exit("找不到这些工具:%s(ubuntu 上 sudo apt-get install -y git cabextract;git 也可以用环境变量 GIT_BIN 指定)"
                 % ", ".join(missing))

    out = os.path.abspath(a.out)

    def drop_tmp():
        # 半成品一并删掉:不留一个「看起来像包」的东西在磁盘上
        if os.path.exists(out + ".tmp"):
            os.remove(out + ".tmp")

    try:
        run_main(a, out, lap)
    except BuildError as e:
        drop_tmp()
        print("\n!! 拒绝出包:%s" % e, file=sys.stderr)
        return 1
    except Exception:
        # 没预料到的错误(OSError、压缩包结构突变……):traceback 原文留在日志里,同样不留半成品
        drop_tmp()
        traceback.print_exc()
        print("\n!! 组装过程中出现了没有预料到的错误(上面的 traceback 是原文),这次没有出包。", file=sys.stderr)
        return 1
    print("\nOK %s  %s 字节" % (out, format(os.path.getsize(out), ",")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
