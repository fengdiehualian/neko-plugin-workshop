"""组装「全放进安装包」的三件随包内容,给 make-setup-iexpress.py 打进 Setup.exe(v1.2.89 起)。

背景:用户 2026-12-08 定「把所有要用到的全部放进 exe」「码云先不管」。此前的做法是 Setup.exe 只装载荷,
新机器首装时由安装器联网下载运行时,OpenCode 引擎、市场语料、git 都要用户自己准备。现在三样一并带上:
    engine.tar.xz               _engine/opencode-cli.exe(早期完整包 v1.2.3 里的那一份)+ OpenCode 的 MIT 许可全文
    corpus.tar.xz               market-corpus/ 整个目录(从发版标签指向的 git 树原样取出)
    MinGit-2.56.1.2-64-bit.zip  Git for Windows 的官方便携版(原样,不重打包)
运行时(NEKO-runtimes-win-x64.zip)仍然由 build_win_runtimes.py 组装,只是从 v1.2.89 起也打进了 Setup.exe。

为什么两个源码类的包用 tar.xz、而不用安装器一直在用的 zip:Windows 自带的 tar.exe 没有编 xz 支持(2026-12-08 在
Windows 10 22H2 上实测:bsdtar 3.8.4 只带 zlib,解 tar.xz 报「unable to run program "xz -d -qq"」),但 xz 比逐文件压的
zip 小得多——引擎 53.4 MB 对 73.6 MB,语料 19.8 MB 对 33.5 MB。安装顺序是「先装运行时」,运行时里的 Python 自带 lzma,
所以这两个包由 workbench/unpack_xz.py 解(随载荷进包),zip 类的照旧交给 tar.exe。

沙箱用的 N.E.K.O 源码与 Python 依赖不在此列(合计 1 GB 以上,装好的 venv 换机器也不能用),仍在第一次用时联网准备。

来源与完整性都登记在 workbench/extras_bundle.json:引擎压缩包(下载件)与包内文件各核一次 size 与 sha256,
MinGit 的官方 zip 核 size 与 sha256,语料压缩包逐条对着标签提交的 git 核 blob 哈希。任何一项对不上、或缺登记,
就拒绝出包。make-setup-iexpress.py 打安装器前用同一份口径(verify_extras)再核一遍成品。

许可声明(发布前的硬条件):OpenCode 引擎(MIT)与 MinGit(GPL-2.0,带 Git for Windows 的例外条款)都是再分发,
许可以「随分发附带声明」为条件——引擎的许可全文随包带,MinGit 的许可全文在它自己的压缩包里;
市场语料 128 个目录的许可情况(MIT / Apache-2.0 / GPL / AGPL / LGPL / 未声明)由 collect_notices.cjs 如实写进
THIRD_PARTY_NOTICES.md,不归纳成一句「都是 MIT」。

用法:
    python -I -B workbench/build_extras.py --tag v1.2.89 --out-dir build/extras [--cache 目录]
环境变量 HTTPS_PROXY 之类的代理设置照常被 urllib 认(下载引擎来源包与 MinGit 用);git 由 GIT_BIN 或 PATH 解析。
--out-dir 里产出上面三个文件;--cache 是两个下载件(引擎来源包、MinGit 官方 zip)的缓存目录,先下到这里、核过哈希再拷进 --out-dir
(哈希对得上的不重下)。

本文件前半部分是不碰网络的函数(读登记、列 git 树、核对成品),test/extras-bundle.test.ts 拿出来在 Windows 上单测;
后半部分是组装流程。
"""
import argparse
import hashlib
import io
import json
import lzma
import os
import re
import shutil
import subprocess
import sys
import tarfile
import time
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_linux as bl  # noqa: E402  复用它的纯函数与下载(哈希、条目名检查、fetch)

BuildError = bl.BuildError
GENERATOR = "workbench/build_extras.py"
REGISTRY = "workbench/extras_bundle.json"
ITEMS = ("engine", "corpus", "git")
CORPUS_PREFIX = "market-corpus/"
ENGINE_PREFIX = "_engine/"
GIT_DEST = "_tools/git/"
# 语料 tar 用 PAX 格式:中文文件名按标准写在扩展头里(UTF-8),不靠解包工具自己猜编码
TAR_FORMAT = tarfile.PAX_FORMAT
# xz 预设 6 是速度与体积的折中(实测:184 MB 的 opencode-cli.exe → 53.4 MB,约 150 秒;语料九千多个文件 → 19.8 MB,约 110 秒)
XZ_PRESET = 6
_HEX64 = bl._HEX64
_FILE_MODES = ("100644", "100755", "120000")


# ---------------------------------------------------------------- 纯函数:读登记

def _need(rec, field, what):
    if not str(rec.get(field) or "").strip():
        raise BuildError("extras_bundle.json 里 %s 没有 %s,拒绝出包" % (what, field))
    return rec[field]


def _fact(rec, what):
    if not isinstance(rec, dict) or isinstance(rec.get("size"), bool) or not isinstance(rec.get("size"), int) or rec["size"] <= 0 \
            or not _HEX64.match(str(rec.get("sha256", ""))):
        raise BuildError("extras_bundle.json 里 %s 的 size / sha256 没写对(要有正整数字节数与 64 位十六进制哈希)" % what)
    return rec


def _https(url, what):
    if not str(url).startswith("https://") or re.search(r"/latest(?:/|$)", str(url)):
        raise BuildError("extras_bundle.json 里 %s 不是 https 地址、或是浮动地址 latest(过几天就不再是同一个文件):%s" % (what, url))
    return url


def bundle_entries(bundle):
    """{"engine": …, "corpus": …, "git": …}:逐项核字段齐全。缺登记就不允许出包——只记哈希等于没记
    (哈希是谁给的、对着哪儿核验的,出问题查不到)。"""
    items = bundle.get("items") if isinstance(bundle, dict) else None
    out = {}
    for key in ITEMS:
        rec = items.get(key) if isinstance(items, dict) else None
        if not isinstance(rec, dict):
            raise BuildError("extras_bundle.json 缺少 items.%s 的登记" % key)
        archive = _need(rec, "archive", "items." + key)
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", archive):
            raise BuildError("extras_bundle.json 里 items.%s.archive 不是合法的文件名:%r" % (key, archive))
        out[key] = rec
    # 引擎:来源压缩包与包内文件各有一对 size / sha256;许可全文从仓库里哪份文件取、上游地址在哪,都要写
    eng = out["engine"]
    if not eng["archive"].endswith(".tar.xz"):
        raise BuildError("items.engine.archive 必须是 .tar.xz:%r" % eng["archive"])
    src = eng.get("source")
    if not isinstance(src, dict):
        raise BuildError("items.engine 没有 source 段(引擎从哪个发布包的哪个成员来)")
    for field in ("upstream", "url", "hash_source", "archive", "member"):
        _need(src, field, "items.engine.source")
    _https(src["url"], "items.engine.source.url")
    if not str(src["archive_size"]).isdigit() or int(src["archive_size"]) <= 0 or not _HEX64.match(str(src["archive_sha256"])):
        raise BuildError("extras_bundle.json 里 items.engine.source 的 archive_size / archive_sha256 没写对")
    files = eng.get("files")
    if not isinstance(files, list) or not files:
        raise BuildError("items.engine.files 没写(包内每个文件都要有 path / size / sha256)")
    for f in files:
        if not isinstance(f, dict) or not str(f.get("path") or "").startswith(ENGINE_PREFIX):
            raise BuildError("items.engine.files 里有条目的 path 不是 _engine/ 开头:%r" % (f,))
        _fact(f, "items.engine.files[%s]" % f.get("path"))
        if f["path"].endswith(".exe"):
            continue
        _need(f, "file", "items.engine.files[%s](许可全文)" % f["path"])
        _https(_need(f, "source", "items.engine.files[%s](许可全文)" % f["path"]), "items.engine.files[%s].source" % f["path"])
    # 语料:前缀固定(工坊按 <工坊文件夹>/market-corpus 找它)
    cor = out["corpus"]
    if not cor["archive"].endswith(".tar.xz") or cor.get("prefix") != CORPUS_PREFIX:
        raise BuildError("items.corpus 要是 .tar.xz,且 prefix 必须是 %r:%r / %r" % (CORPUS_PREFIX, cor["archive"], cor.get("prefix")))
    # git:官方 zip 的地址与哈希;解到 _tools/git/
    g = out["git"]
    if not g["archive"].endswith(".zip") or g.get("dest") != GIT_DEST:
        raise BuildError("items.git 要是 .zip,且 dest 必须是 %r:%r / %r" % (GIT_DEST, g["archive"], g.get("dest")))
    for field in ("version", "upstream", "url", "hash_source", "license"):
        _need(g, field, "items.git")
    _https(g["url"], "items.git.url")
    _fact(g, "items.git")
    return out


# ---------------------------------------------------------------- 纯函数:git 树与语料 zip

def git_blob_sha1(data):
    """一段字节作为 git blob 时的哈希(就是 git ls-tree 里记的那个):sha1("blob <字节数>\\0" + 字节)。"""
    h = hashlib.sha1(b"blob %d\0" % len(data))
    h.update(data)
    return h.hexdigest()


def parse_ls_tree(out):
    """`git ls-tree -r -z <提交> -- market-corpus` 的输出 → [(包内路径, blob 哈希, mode)],保持 git 给的顺序(已按路径排好)。
    只认普通文件与可执行文件;符号链接(120000)当普通文件存——Windows 上建不了链接,内容仍是它指向的路径;
    别的类型(子模块 gitlink 等)与不安全的条目名一律拒绝。"""
    items = []
    for rec in out.split(b"\0"):
        if not rec:
            continue
        head, _sep, path = rec.partition(b"\t")
        parts = head.decode("ascii", "replace").split(" ")
        if len(parts) != 3 or not path:
            raise BuildError("git ls-tree 的输出认不出来:%r" % rec[:120])
        mode, typ, sha = parts
        if typ != "blob" or mode not in _FILE_MODES:
            raise BuildError("语料里有不是普通文件的条目(mode %s %s):%s。子模块之类的东西不支持出包" % (mode, typ, path.decode("utf-8", "replace")))
        try:
            name = path.decode("utf-8")
        except UnicodeDecodeError:
            raise BuildError("语料里有不是 UTF-8 的文件名,不能进包:%r" % path[:80])
        bl.check_arc_name(name)
        if not name.startswith(CORPUS_PREFIX) or name.endswith("/"):
            raise BuildError("语料条目不在 %s 之下,或不是文件:%s" % (CORPUS_PREFIX, name))
        items.append((name, sha, mode))
    return items


def check_tree(items):
    """列出来的条目本身要合理:不为空、没有重复、数量在正常的量级(防止把一个空目录当成语料发出去)。"""
    if not items:
        raise BuildError("标签提交下的 %s 里一个文件都没有:语料没了?拒绝出包" % CORPUS_PREFIX)
    seen = set()
    for name, _sha, _mode in items:
        if name in seen:
            raise BuildError("语料条目重复:%s" % name)
        seen.add(name)
    if len(items) < 1000:
        raise BuildError("标签提交下的语料只有 %d 个文件(正常是九千上下):仓库状态不对,拒绝出包" % len(items))
    return items


def corpus_entry_mode(mode):
    """语料 tar 里一个条目的权限位:照 git 的 mode 给 0755 或 0644——都是可写的。
    0444 这种只读位不能要:解压工具会照它把文件设成「只读」,以后更新就覆盖不了。"""
    return 0o755 if mode == "100755" else 0o644


def verify_corpus_tar(path, items):
    """语料 tar.xz 逐条对着 git 树核:条目集合完全一致,每个条目的字节数与 git blob 哈希都对得上,权限位可写。
    顺着流读一遍,不解到磁盘。返回问题列表。"""
    bad = []
    want = {name: (sha, mode) for name, sha, mode in items}
    seen = []
    try:
        with tarfile.open(path, "r|xz") as t:
            for m in t:
                if not m.isfile():
                    bad.append("语料 tar.xz 里有不是普通文件的条目:%s" % m.name)
                    continue
                seen.append(m.name)
                w = want.get(m.name)
                if w is None:
                    continue
                if m.mode != corpus_entry_mode(w[1]):
                    bad.append("语料 tar.xz 里 %s 的权限位不对(0%o):解压工具会照它设只读属性" % (m.name, m.mode))
                h = hashlib.sha1(b"blob %d\0" % m.size)
                n = 0
                f = t.extractfile(m)
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    h.update(chunk)
                    n += len(chunk)
                if n != m.size or h.hexdigest() != w[0]:
                    bad.append("语料 tar.xz 里的 %s 与 git 树里的不是同一份内容(blob 哈希不符或长度不对)" % m.name)
    except (OSError, tarfile.TarError, lzma.LZMAError, EOFError) as e:
        bad.append("语料 tar.xz 读不了:%s" % e)
    got = set(seen)
    for extra in sorted(got - set(want))[:10]:
        bad.append("语料 tar.xz 里有 git 树里没有的条目:%s" % extra)
    missing = sorted(set(want) - got)
    for name in missing[:10]:
        bad.append("语料 tar.xz 里缺条目:%s" % name)
    if len(missing) > 10:
        bad.append("语料 tar.xz 里缺条目:共 %d 个" % len(missing))
    if len(seen) != len(got):
        bad.append("语料 tar.xz 里有重复条目")
    return bad


def verify_engine_tar(path, entry):
    """engine.tar.xz 对着登记核:条目正好是登记的那几个文件,每个的 size 与 sha256 都对得上。返回问题列表。"""
    bad = []
    want = {f["path"]: f for f in entry["files"]}
    try:
        with tarfile.open(path, "r:xz") as t:
            members = t.getmembers()
            names = [m.name for m in members if m.isfile()]
            for p in sorted(set(names) ^ set(want)):
                bad.append("engine.tar.xz 的条目与登记对不上:%s" % p)
            for m in members:
                if not m.isfile():
                    bad.append("engine.tar.xz 里有不是普通文件的条目:%s" % m.name)
                f = want.get(m.name)
                if f is None or not m.isfile():
                    continue
                if (m.mode & 0o200) == 0:
                    bad.append("engine.tar.xz 里 %s 不可写(0%o):解压工具会照它设只读属性" % (m.name, m.mode))
                src = t.extractfile(m)
                h, n = bl.sha256_stream(src)
                if n != f["size"] or h != f["sha256"]:
                    bad.append("engine.tar.xz 里的 %s 哈希与登记不符!\n    期望 %s(%s 字节)\n    实算 %s(%s 字节)"
                               % (m.name, f["sha256"][:24] + "…", format(f["size"], ","), h[:24] + "…", format(n, ",")))
    except (OSError, tarfile.TarError, lzma.LZMAError, EOFError) as e:
        bad.append("engine.tar.xz 读不了:%s" % e)
    return bad


def verify_extras(dir_path, bundle, items):
    """出厂检查(build_extras.py 出包后调它,make-setup-iexpress.py 打安装器前对成品再调一遍:同一份口径,两头都拦)。
    dir_path 里应当有登记的三个文件;items 是标签提交下 market-corpus/ 的条目表(tree_entries)。返回问题列表,空表 = 通过。"""
    ex = bundle_entries(bundle)
    bad = []
    paths = {k: os.path.join(dir_path, ex[k]["archive"]) for k in ITEMS}
    for k in ITEMS:
        if not os.path.isfile(paths[k]):
            bad.append("缺少 %s(应与载荷放在一起出包:%s)" % (ex[k]["archive"], paths[k]))
    if bad:
        return bad
    bad += verify_engine_tar(paths["engine"], ex["engine"])
    bad += verify_corpus_tar(paths["corpus"], check_tree(items))
    h, n = bl.sha256_file(paths["git"])
    if n != ex["git"]["size"] or h != ex["git"]["sha256"]:
        bad.append("%s 与登记不符!\n    期望 %s(%s 字节)\n    实算 %s(%s 字节)"
                   % (ex["git"]["archive"], ex["git"]["sha256"][:24] + "…", format(ex["git"]["size"], ","), h[:24] + "…", format(n, ",")))
    return bad


# ---------------------------------------------------------------- 以下是组装流程

def _git_env():
    return dict(os.environ, GIT_CONFIG_NOSYSTEM="1", GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never")


def _git_exe():
    exe = bl.git_exe()
    if not exe:
        raise BuildError("找不到 git:PATH 上没有,环境变量 GIT_BIN 也没设(列标签提交下的语料要用)")
    return exe


def tree_entries(commit):
    """标签提交下 market-corpus/ 的全部条目:[(包内路径, blob 哈希, mode)]。为什么不用 git archive:
    .gitattributes 对 market-corpus 设了 export-ignore,git archive 取不到它。"""
    r = subprocess.run([_git_exe(), "ls-tree", "-r", "-z", commit, "--", CORPUS_PREFIX.rstrip("/")],
                       cwd=ROOT, capture_output=True, env=_git_env(), timeout=600)
    if r.returncode != 0:
        raise BuildError("git ls-tree 失败:%s" % r.stderr.decode("utf-8", "replace")[:300])
    return check_tree(parse_ls_tree(r.stdout))


def read_blobs(shas):
    """按顺序产出每个 blob 的字节:起一个 `git cat-file --batch`,问一个、读一个回答
    (不把整批问题先写进管道,免得两头都堵住)。"""
    p = subprocess.Popen([_git_exe(), "cat-file", "--batch"], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, env=_git_env())
    try:
        for sha in shas:
            p.stdin.write(sha.encode("ascii") + b"\n")
            p.stdin.flush()
            head = p.stdout.readline()
            parts = head.split()
            if len(parts) != 3 or parts[1] != b"blob":
                raise BuildError("git cat-file 的回答认不出来:%r(%s)" % (head[:80], p.stderr.read(300).decode("utf-8", "replace")))
            size = int(parts[2])
            data = p.stdout.read(size)
            p.stdout.read(1)
            if len(data) != size:
                raise BuildError("git cat-file 给的 blob 不完整(要 %d 字节,得到 %d)" % (size, len(data)))
            yield data
        p.stdin.close()
        if p.wait(timeout=120) != 0:
            raise BuildError("git cat-file --batch 退出码 %s:%s" % (p.returncode, p.stderr.read(300).decode("utf-8", "replace")))
    finally:
        if p.poll() is None:
            p.kill()
            p.wait(timeout=30)


def _tar_info(name, mode, size):
    """tar 里的一个普通文件条目:时间戳 0、属主为空、权限位可写。不写目录条目(解包时按路径自己建)。"""
    ti = tarfile.TarInfo(name)
    ti.size = size
    ti.mtime = 0
    ti.mode = mode
    ti.uid = ti.gid = 0
    ti.uname = ti.gname = ""
    return ti


def write_corpus_tar(items, out_path):
    """语料 tar.xz:条目顺序、时间戳、权限位都是固定的(同一个提交出同一个包)。顺着流写,不占内存;
    写之前再核一遍每个 blob 的哈希。"""
    tmp = out_path + ".tmp"
    t0 = time.time()
    total = 0
    with lzma.open(tmp, "wb", preset=XZ_PRESET) as xz:
        with tarfile.open(fileobj=xz, mode="w|", format=TAR_FORMAT) as t:
            for (name, sha, mode), data in zip(items, read_blobs([s for _n, s, _m in items])):
                if git_blob_sha1(data) != sha:
                    raise BuildError("从 git 读出来的 %s 与 ls-tree 记的哈希不符(仓库对象库坏了?)" % name)
                t.addfile(_tar_info(name, corpus_entry_mode(mode), len(data)), io.BytesIO(data))
                total += len(data)
    os.replace(tmp, out_path)
    longest = max(items, key=lambda it: len(it[0]))[0]
    print("② corpus.tar.xz 写完:%d 条,解开后 %s 字节,压成 %s 字节,%.1f 秒;最长的路径 %d 个字符(%s)" % (
        len(items), format(total, ","), format(os.path.getsize(out_path), ","), time.time() - t0, len(longest), longest))


def write_engine_tar(members, out_path):
    """engine.tar.xz:members 是 [(包内路径, 字节)]。不写目录条目;时间戳 0、属主为空,条目都是可写的。
    名字全是 ASCII,用 GNU 格式就够了。"""
    tmp = out_path + ".tmp"
    t0 = time.time()
    with lzma.open(tmp, "wb", preset=XZ_PRESET) as xz:
        with tarfile.open(fileobj=xz, mode="w", format=tarfile.GNU_FORMAT) as t:
            for name, data in members:
                t.addfile(_tar_info(name, 0o755 if name.endswith(".exe") else 0o644, len(data)), io.BytesIO(data))
    os.replace(tmp, out_path)
    print("③ engine.tar.xz 写完:%d 条,%s 字节,%.0f 秒" % (len(members), format(os.path.getsize(out_path), ","), time.time() - t0))


def run_main(a, out_dir):
    """组装流程本体。所有会「拒绝出包」的失败都抛 BuildError,由 main() 统一收尾。"""
    commit = bl.resolve_ref(a.tag)
    bundle = bl.load_json(os.path.join(ROOT, *REGISTRY.split("/")), "来源登记 extras_bundle.json")
    ex = bundle_entries(bundle)
    os.makedirs(out_dir, exist_ok=True)
    os.makedirs(a.cache, exist_ok=True)
    # 第一件事:删旧产物(连半截的 .tmp)。失败后宁可没有包,也不能有一个上一版的包被误用
    for k in ITEMS:
        for old in (os.path.join(out_dir, ex[k]["archive"]), os.path.join(out_dir, ex[k]["archive"]) + ".tmp"):
            if os.path.exists(old):
                print("先删除旧产物(避免本轮失败后被误用):%s" % old)
                os.remove(old)

    # ① 引擎:来源发布包(缓存)→ 核对压缩包 → 取出成员核文件级哈希 → 许可全文从仓库里取并核登记
    src = ex["engine"]["source"]
    arc = bl.fetch(src["url"], os.path.join(a.cache, src["archive"]), src["archive_sha256"], src["archive_size"])
    members = []
    with zipfile.ZipFile(arc) as z:
        names = set(z.namelist())
        for f in ex["engine"]["files"]:
            if f["path"].endswith(".exe"):
                if src["member"] not in names:
                    raise BuildError("%s 里没有 %s(登记的 member):%s" % (src["archive"], src["member"], arc))
                data = z.read(src["member"])
                if len(data) != f["size"] or hashlib.sha256(data).hexdigest() != f["sha256"]:
                    raise BuildError("%s 里的 %s 与登记不符!\n    期望 %s(%s 字节)\n    实算 %s(%s 字节)" % (
                        src["archive"], src["member"], f["sha256"][:24] + "…", format(f["size"], ","),
                        hashlib.sha256(data).hexdigest()[:24] + "…", format(len(data), ",")))
                members.append((f["path"], data))
            else:
                with open(os.path.join(ROOT, *f["file"].split("/")), "rb") as lf:
                    data = lf.read()
                if len(data) != f["size"] or hashlib.sha256(data).hexdigest() != f["sha256"]:
                    raise BuildError("仓库里的 %s 与登记不符(许可全文要逐字节核对;被改动,或行尾被转换?):%s"
                                     % (f["file"], f["path"]))
                members.append((f["path"], data))
    print("① 引擎来源包 %s sha256 与体积对过登记;opencode-cli.exe 与许可全文的文件级哈希也对过" % src["archive"])

    # ② 语料:从标签提交的 git 树里逐个读出来
    items = tree_entries(commit)
    write_corpus_tar(items, os.path.join(out_dir, ex["corpus"]["archive"]))

    # ③ 引擎
    write_engine_tar(members, os.path.join(out_dir, ex["engine"]["archive"]))

    # ④ MinGit:官方 zip 原样。先下到缓存目录、核过 size 与 sha256,再拷进产物目录
    # (下载件一律走 --cache:同一个文件下一次发版还用得上;产物目录每次重建)
    g = ex["git"]
    cached = bl.fetch(g["url"], os.path.join(a.cache, g["archive"]), g["sha256"], g["size"])
    shutil.copyfile(cached, os.path.join(out_dir, g["archive"]))
    print("④ %s 就位(官方 zip 原样,v%s)" % (g["archive"], g["version"]))

    # ⑤ 回读核对(这才是真正出厂的那一份)
    bad = verify_extras(out_dir, bundle, items)
    bl.report_problems("随包内容(engine.tar.xz / corpus.tar.xz / %s)" % g["archive"], bad)
    facts = {}
    for k in ITEMS:
        h, n = bl.sha256_file(os.path.join(out_dir, ex[k]["archive"]))
        facts[k] = {"archive": ex[k]["archive"], "size": n, "sha256": h}
        print("%-7s %-32s %12s 字节  sha256 %s" % (k, ex[k]["archive"], format(n, ","), h[:24] + "…"))
    print("出厂检查通过(登记哈希、语料逐条对 git 树、条目与权限位)")
    return facts


def main():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--tag", default="HEAD", help="要打包的 git 引用(语料从这个提交的 git 树里取;默认 HEAD)")
    ap.add_argument("--out-dir", default=os.path.join(ROOT, "build", "extras"), help="产出目录(三个文件写在这里)")
    ap.add_argument("--cache", default=os.path.join(os.environ.get("LOCALAPPDATA", ""), "neko-release", "cache", "win-x64")
                    if os.name == "nt" else os.path.join(os.path.expanduser("~"), ".cache", "neko-release", "win-x64"),
                    help="两个下载件(引擎来源包、MinGit 官方 zip)的缓存目录:先下到这里、核过哈希再拷进产物目录(哈希对得上的不重下)")
    a = ap.parse_args()
    try:
        run_main(a, os.path.abspath(a.out_dir))
    except BuildError as e:
        print("\n拒绝出包:%s" % e, file=sys.stderr)
        return 2
    except Exception:
        import traceback
        traceback.print_exc()
        print("\n组装过程中出现未预料的异常(堆栈见上),拒绝出包。", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
