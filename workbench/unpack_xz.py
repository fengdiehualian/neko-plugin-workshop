"""安装器的解包助手:把随包的 engine.tar.xz / corpus.tar.xz 解到工坊文件夹(v1.2.89 起,随载荷进包)。

为什么不用 Windows 自带的 tar.exe:它没有编 xz 支持(2026-12-08 在 Windows 10 22H2 上实测:bsdtar 3.8.4 只带 zlib,
解 tar.xz 报 unable to run program "xz -d -qq")。安装器先装运行时,运行时里的 Python 自带 lzma,所以这两个包交给它解。

用法(由 install.cmd 调用;路径都是安装器传进来的,这里不猜位置):
    python -I -B workbench/unpack_xz.py engine <engine.tar.xz> <工坊文件夹> <opencode-cli.exe 的 sha256>
    python -I -B workbench/unpack_xz.py corpus <corpus.tar.xz> <工坊文件夹>
    python -I -B workbench/unpack_xz.py forge <corpus.tar.xz> <工坊文件夹> <plugin-forge 的树哈希>

三条规矩,都是为了让「解到一半被打断」不会留下一个看着像装好了的东西:
    engine:每个文件先写成 <名字>.part,全部写完、引擎程序核过 sha256 之后才改成正式名字(改名是一步完成的)。
    corpus :先解到 <工坊文件夹>\\market-corpus.part\\,整个解完、文件数够数之后,目录才改名成 market-corpus。
    forge  :只重放 market-corpus\\plugin-forge 这一个目录(升级时发现本地这份的树哈希和随包钉版不一样才调):
             解到 market-corpus\\plugin-forge.part、按 tree_hash(plugin-forge\\src) 核过(语料锁记的是
             slug/src 这个目录的树哈希,不是 plugin-forge 根)才替换旧目录,同时把语料锁里 plugin-forge
             那一条换成包里带的那一条,并在新目录下写标记文件 .neko-bundled(内容=树哈希)。其它语料目录不动。
出错一律非零退出,只打印一行 ASCII 的说明(安装器窗口的代码页不确定);正式名字下不会留下半截文件。

退出码:0 成功;1 解包失败(该清的临时文件已清);2 用法不对。
只依赖标准库:-I 隔离模式下 import 不到别的目录,这个脚本也正该如此(它解出来的东西是要被执行的程序)。
"""
import hashlib
import json
import lzma
import os
import re
import shutil
import sys
import tarfile
import time

CHUNK = 1 << 20
ENGINE_EXE = "_engine/opencode-cli.exe"
ENGINE_PREFIX = "_engine/"
CORPUS_NAME = "market-corpus"
FORGE_NAME = "plugin-forge"
CORPUS_LOCK = "corpus.lock.json"
# plugin-forge 目录下的标记文件:装好的这份 plugin-forge 是哪一棵树(树哈希)。安装器看到它与随包钉版一样就不重放。
FORGE_MARKER = ".neko-bundled"
# 语料正常是九千多个文件;解出来不到这个数,说明包不对或者解到一半,不认
CORPUS_MIN_FILES = 1000
FORGE_MIN_FILES = 50
_HEX64 = re.compile(r"[0-9a-f]{64}")
# 树哈希口径,与 workbench/corpus-lock.cjs 的 listCorpusFiles / keepFile 逐条一致(白名单扩展名、许可说明类
# 无扩展名文件、单文件 <= 1.5MB、跳过这些目录)。改那边必须同步改这里;test/extras-bundle.test.ts 拿真的
# corpus-lock.cjs 现算一把来对。
KEEP_EXT = {".py", ".toml", ".md", ".json", ".yaml", ".yml", ".txt", ".ts", ".tsx", ".js", ".jsx", ".css", ".html", ".sql", ".sh", ".ps1"}
KEEP_NAME = {"license", "licence", "copying", "notice", "readme", "license-mit", "licence-mit", "license-apache", "unlicense"}
SKIP_DIRS = {".git", ".github", "node_modules", "__pycache__", ".venv", "dist", "build", ".vscode"}
MAX_FILE = 1500 * 1024


class UnpackError(Exception):
    pass


def say(text):
    # 只输出 ASCII:路径里有中文时,不让「打印失败」盖过真正的错误
    sys.stdout.write(str(text).encode("ascii", "backslashreplace").decode("ascii") + "\n")
    sys.stdout.flush()


def check_rel(name, prefix):
    """tar 条目的名字必须是 prefix 之下的相对路径(用 / 分隔;没有空段、. 和 ..,没有反斜杠与盘符)。
    返回按 / 切开的各段(第一段就是 prefix 去掉结尾斜杠的那一段)。包是自己出的,这一道防的是「包被换过」。"""
    parts = name.split("/")
    if not name.startswith(prefix) or len(parts) < 2 or any(p in ("", ".", "..") for p in parts) or "\\" in name or ":" in name:
        raise UnpackError("unexpected entry name in the archive: %r" % name)
    return parts


def retry(fn, tries=5):
    """改名、删目录这类动作,偶尔会被刚写完就被杀毒软件扫着的文件挡一下(PermissionError):稍等再试几次。"""
    for i in range(tries):
        try:
            return fn()
        except PermissionError:
            if i == tries - 1:
                raise
            time.sleep(1)


def _chmod_and_retry(fn, path, _exc):
    # shutil.rmtree 的 onerror:只读属性删不掉时,改成可写再删一次(残留的临时文件本来就是这里写的)
    try:
        os.chmod(path, 0o700)
        fn(path)
    except OSError:
        pass


def remove_tree(path):
    if os.path.lexists(path):
        retry(lambda: shutil.rmtree(path, onerror=_chmod_and_retry))


def each_member(archive, handle):
    """顺着流读 tar.xz,每个条目调一次 handle(名字, 文件对象, 字节数)。
    读完最后一个条目后把 xz 流读到头:xz 自己的完整性校验(CRC64)记在流的末尾,不读到头它不会跑。"""
    with lzma.open(archive, "rb") as xz:
        with tarfile.open(fileobj=xz, mode="r|") as t:
            for m in t:
                if not m.isreg():
                    raise UnpackError("the archive holds something that is not a plain file: %r" % m.name)
                handle(m.name, t.extractfile(m), m.size)
        while xz.read(CHUNK):
            pass


def copy_in(f, target, size):
    """把一个条目写成 target(目录先建好),写完核字节数。"""
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, "wb") as out:
        shutil.copyfileobj(f, out, CHUNK)
    if os.path.getsize(target) != size:
        raise UnpackError("short write: %r" % target)


def unpack_engine(archive, dest, want_sha):
    """engine.tar.xz → <dest>\\_engine\\。返回装好的文件数。want_sha 是 opencode-cli.exe 应有的 sha256
    (安装器出包时从登记里填进 install.cmd 的那一个):对不上就不装——宁可不装,也不放一个来路说不清的程序。"""
    want_sha = str(want_sha or "").strip().lower()
    if not _HEX64.fullmatch(want_sha):
        raise UnpackError("the expected sha256 of opencode-cli.exe was not given: the engine is not installed unverified")
    exe_final = os.path.join(dest, *ENGINE_EXE.split("/"))
    done = []  # [(.part 文件, 正式文件, sha256)]
    try:
        def handle(name, f, size):
            final = os.path.join(dest, *check_rel(name, ENGINE_PREFIX))
            part = final + ".part"
            os.makedirs(os.path.dirname(final), exist_ok=True)
            h = hashlib.sha256()
            with open(part, "wb") as out:
                for chunk in iter(lambda: f.read(CHUNK), b""):
                    h.update(chunk)
                    out.write(chunk)
            if os.path.getsize(part) != size:
                raise UnpackError("short write: %r" % name)
            done.append((part, final, h.hexdigest()))
        each_member(archive, handle)
        got = [h for _p, final, h in done if os.path.normcase(final) == os.path.normcase(exe_final)]
        if len(done) > 8 or len(got) != 1:
            raise UnpackError("the engine archive does not hold the expected files (%d entries, opencode-cli.exe found %d times)"
                              % (len(done), len(got)))
        if got[0] != want_sha:
            raise UnpackError("opencode-cli.exe does not match the sha256 registered for this package")
        # 引擎程序最后改名:许可全文先改坏了也无所谓,正式名字下的 opencode-cli.exe 只在最后一步出现
        is_exe = lambda item: os.path.normcase(item[1]) == os.path.normcase(exe_final)  # noqa: E731
        for part, final, _h in sorted(done, key=lambda item: 1 if is_exe(item) else 0):
            retry(lambda p=part, f=final: os.replace(p, f))
    except BaseException:
        for part, _f, _h in done:
            try:
                os.remove(part)
            except OSError:
                pass
        raise
    return len(done)


def unpack_corpus(archive, dest):
    """corpus.tar.xz → <dest>\\market-corpus\\。先解到 market-corpus.part,解完才改名;已经有了 market-corpus 就不动它。
    返回文件数。"""
    final_dir = os.path.join(dest, CORPUS_NAME)
    stage = final_dir + ".part"
    if os.path.lexists(final_dir):
        raise UnpackError("%s is already there: it is left alone" % CORPUS_NAME)
    remove_tree(stage)  # 上一次解到一半留下的
    n = 0
    try:
        os.makedirs(stage)

        def handle(name, f, size):
            # 条目名带着 market-corpus/ 这一段,临时目录本身就顶了它的名:取其下的部分
            copy_in(f, os.path.join(stage, *check_rel(name, CORPUS_NAME + "/")[1:]), size)
        each_member(archive, handle)
        n = sum(len(files) for _root, _dirs, files in os.walk(stage))
        if n < CORPUS_MIN_FILES:
            raise UnpackError("the corpus archive holds only %d files (a complete one holds several thousand)" % n)
        retry(lambda: os.rename(stage, final_dir))
    except BaseException:
        remove_tree(stage)
        raise
    return n


def tree_hash(root):
    """工坊语料锁的树哈希(tree-sha256-v0;workbench/corpus-lock.cjs 的 treeHash 同一套算法、同一份过滤口径):
    挑出算语料的文件,按相对路径(UTF-8 字节序)排序,每行「文件内容 sha256 十六进制 + 空格 + 路径 + 换行」,
    拼起来再 sha256。返回 (十六进制哈希, 文件数)。"""
    rels = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            p = os.path.join(dirpath, name)
            if os.path.islink(p) or not os.path.isfile(p):
                continue
            size = os.path.getsize(p)
            if size > MAX_FILE:
                continue
            lower = name.lower()
            ext = os.path.splitext(lower)[1]
            keep = (lower in KEEP_NAME) if ext == "" else (ext in KEEP_EXT)
            if not keep:
                continue
            rels.append(os.path.relpath(p, root).replace(os.sep, "/"))
    rels.sort(key=lambda s: s.encode("utf-8"))
    h = hashlib.sha256()
    for rel in rels:
        with open(os.path.join(root, *rel.split("/")), "rb") as f:
            line = hashlib.sha256(f.read()).hexdigest() + " " + rel + "\n"
        h.update(line.encode("utf-8"))
    return h.hexdigest(), len(rels)


def _forge_lock_json(archive_lock_bytes, corpus_dir):
    """包里带的那份 corpus.lock.json 里 plugin-forge 的那一条,与本地锁合在一起后的新锁文本。
    本地锁不存在时照包里那份整份落下(它带全部条目);存在时只换 plugin-forge 那一条,其它条目原样保留。"""
    try:
        alock = json.loads(archive_lock_bytes.decode("utf-8"))
        aentry = alock["entries"][FORGE_NAME]
    except Exception as e:  # noqa: BLE001
        raise UnpackError("the corpus lock inside the archive is unreadable: %s" % e)
    lp = os.path.join(corpus_dir, CORPUS_LOCK)
    if os.path.exists(lp):
        try:
            with open(lp, "rb") as f:
                lock = json.loads(f.read().decode("utf-8"))
        except Exception as e:  # noqa: BLE001
            raise UnpackError("the local corpus lock cannot be read: %s" % e)
        if not isinstance(lock, dict) or not isinstance(lock.get("entries"), dict):
            raise UnpackError("the local corpus lock has an unexpected shape")
        lock["entries"][FORGE_NAME] = aentry
    else:
        lock = alock
    return lp, json.dumps(lock, ensure_ascii=False, indent=2) + "\n"


def unpack_forge(archive, dest, want_hash):
    """只重放 <dest>\\market-corpus\\plugin-forge(升级时本地那份树哈希与随包钉版对不上才调;别的语料目录不动)。
    先解到 market-corpus\\plugin-forge.part,按树哈希核过才替换旧目录、写标记文件 .neko-bundled(内容=树哈希),
    并把语料锁里 plugin-forge 那一条换成包里带的那一条。返回装好的文件数。"""
    want_hash = str(want_hash or "").strip().lower()
    if not _HEX64.fullmatch(want_hash):
        raise UnpackError("the expected tree hash of plugin-forge was not given: it is not replayed unverified")
    corpus_dir = os.path.join(dest, CORPUS_NAME)
    final_dir = os.path.join(corpus_dir, FORGE_NAME)
    stage = final_dir + ".part"
    prefix = CORPUS_NAME + "/" + FORGE_NAME + "/"
    lock_name = CORPUS_NAME + "/" + CORPUS_LOCK
    archive_lock = []
    lock_tmp = ""
    remove_tree(stage)
    n = 0
    try:
        os.makedirs(stage)

        def handle(name, f, size):
            nonlocal n
            if name.startswith(prefix):
                copy_in(f, os.path.join(stage, *check_rel(name, prefix)[2:]), size)
                n += 1
            elif name == lock_name:
                archive_lock.append(f.read())
        each_member(archive, handle)
        if n < FORGE_MIN_FILES:
            raise UnpackError("the corpus archive holds only %d plugin-forge files (a complete one holds dozens)" % n)
        # 语料锁的树哈希算的是 <slug>/src(forge-pin.json 的 corpus_root = market-corpus/plugin-forge/src);
        # plugin-forge 根目录下的标记文件不在里面。
        src_dir = os.path.join(stage, "src")
        if not os.path.isdir(src_dir):
            raise UnpackError("the plugin-forge archive has no src directory: the tree hash cannot be checked")
        got, files = tree_hash(src_dir)
        if got != want_hash:
            raise UnpackError("plugin-forge tree hash mismatch after unpacking: got %s.. files=%d, want %s.."
                              % (got[:12], files, want_hash[:12]))
        if not archive_lock:
            raise UnpackError("the corpus lock (market-corpus/%s) is missing in the archive: plugin-forge can not be refreshed unverified" % CORPUS_LOCK)
        lock_path, lock_text = _forge_lock_json(archive_lock[0], corpus_dir)
        lock_tmp = lock_path + ".part"
        with open(lock_tmp, "w", encoding="utf-8", newline="\n") as f:
            f.write(lock_text)
        # 核过的 .part 才换正式名字:先清旧目录,再改名(同磁盘内 rename 一步完成)
        remove_tree(final_dir)
        retry(lambda: os.rename(stage, final_dir))
        # 标记文件必须写 CRLF:install.cmd 用 `findstr /X /C:"<hash>"` 整行匹配,Windows 的 findstr /X
        # 对 LF-only 文件匹配失败(rc=1),会每次安装都误判标记不符并重放 forge。首次解包由 install.cmd 的
        # `> file echo hash` 写盘(也是 CRLF),这里保持一致。
        with open(os.path.join(final_dir, FORGE_MARKER), "w", encoding="ascii", newline="\r\n") as mf:
            mf.write(want_hash + "\n")
        retry(lambda: os.replace(lock_tmp, lock_path))
        lock_tmp = ""
    except BaseException:
        remove_tree(stage)
        if lock_tmp:
            try:
                os.remove(lock_tmp)
            except OSError:
                pass
        raise
    return n


def main(argv):
    try:
        if len(argv) == 4 and argv[0] == "engine":
            unpack_engine(argv[1], argv[2], argv[3])
            say("[N.E.K.O] engine ready: _engine\\opencode-cli.exe (%s bytes, sha256 verified)"
                % format(os.path.getsize(os.path.join(argv[2], *ENGINE_EXE.split("/"))), ","))
        elif len(argv) == 3 and argv[0] == "corpus":
            say("[N.E.K.O] market corpus ready: %s files" % format(unpack_corpus(argv[1], argv[2]), ","))
        elif len(argv) == 4 and argv[0] == "forge":
            say("[N.E.K.O] plugin-forge ready: %s files (tree sha256 verified)" % format(unpack_forge(argv[1], argv[2], argv[3]), ","))
        else:
            say("usage: unpack_xz.py engine <engine.tar.xz> <folder> <sha256 of opencode-cli.exe>\n"
                "       unpack_xz.py corpus <corpus.tar.xz> <folder>\n"
                "       unpack_xz.py forge <corpus.tar.xz> <folder> <tree sha256 of plugin-forge>")
            return 2
    except UnpackError as e:
        say("  [!] " + str(e))
        return 1
    except (lzma.LZMAError, tarfile.TarError, EOFError, OSError) as e:
        say("  [!] cannot unpack: %s: %s" % (type(e).__name__, e))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
