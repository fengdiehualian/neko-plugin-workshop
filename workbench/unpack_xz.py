"""安装器的解包助手:把随包的 engine.tar.xz / corpus.tar.xz 解到工坊文件夹(v1.2.89 起,随载荷进包)。

为什么不用 Windows 自带的 tar.exe:它没有编 xz 支持(2026-12-08 在 Windows 10 22H2 上实测:bsdtar 3.8.4 只带 zlib,
解 tar.xz 报 unable to run program "xz -d -qq")。安装器先装运行时,运行时里的 Python 自带 lzma,所以这两个包交给它解。

用法(由 install.cmd 调用;路径都是安装器传进来的,这里不猜位置):
    python -I -B workbench/unpack_xz.py engine <engine.tar.xz> <工坊文件夹> <opencode-cli.exe 的 sha256>
    python -I -B workbench/unpack_xz.py corpus <corpus.tar.xz> <工坊文件夹>

两条规矩,都是为了让「解到一半被打断」不会留下一个看着像装好了的东西:
    engine:每个文件先写成 <名字>.part,全部写完、引擎程序核过 sha256 之后才改成正式名字(改名是一步完成的)。
    corpus :先解到 <工坊文件夹>\\market-corpus.part\\,整个解完、文件数够数之后,目录才改名成 market-corpus。
出错一律非零退出,只打印一行 ASCII 的说明(安装器窗口的代码页不确定);正式名字下不会留下半截文件。

退出码:0 成功;1 解包失败(该清的临时文件已清);2 用法不对。
只依赖标准库:-I 隔离模式下 import 不到别的目录,这个脚本也正该如此(它解出来的东西是要被执行的程序)。
"""
import hashlib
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
# 语料正常是九千多个文件;解出来不到这个数,说明包不对或者解到一半,不认
CORPUS_MIN_FILES = 1000
_HEX64 = re.compile(r"[0-9a-f]{64}")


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


def main(argv):
    try:
        if len(argv) == 4 and argv[0] == "engine":
            unpack_engine(argv[1], argv[2], argv[3])
            say("[N.E.K.O] engine ready: _engine\\opencode-cli.exe (%s bytes, sha256 verified)"
                % format(os.path.getsize(os.path.join(argv[2], *ENGINE_EXE.split("/"))), ","))
        elif len(argv) == 3 and argv[0] == "corpus":
            say("[N.E.K.O] market corpus ready: %s files" % format(unpack_corpus(argv[1], argv[2]), ","))
        else:
            say("usage: unpack_xz.py engine <engine.tar.xz> <folder> <sha256 of opencode-cli.exe>\n"
                "       unpack_xz.py corpus <corpus.tar.xz> <folder>")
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
