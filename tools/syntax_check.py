"""全包语法体检:py / toml / json / mjs / sh / yml,区分「仓库自有」与「市场语料(第三方)」。

用法: python tools/syntax_check.py [--json]
退出码:自有文件存在语法错误 → 1,否则 0(语料里的旧语法只统计,不影响退出码)。
工具链:NODE_BIN / BUN_BIN / SH_BIN 可指定解释器;没配的按「未校验」记,并在结尾显式警告(不算通过)。
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tomllib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SKIP_DIRS = {".git", "node_modules", "runtime", "workspace", "_review", "_scaffold", "__pycache__", ".venv", "vendor"}
CORPUS = os.path.join(ROOT, "market-corpus")

PY = sys.executable
NODE = os.environ.get("NODE_BIN", "node")
_NODE_OK = None  # 探测一次:本机/CI 有没有可用的 node
_JS_SKIPPED = [0]  # 因为没 node 而没校验的 JS 文件数
_SH_OK = {}  # 探测一次:各个 shell 命令(sh / dash / bash)是不是真能用
_SH_SKIPPED = [0]  # 因为没有可用的 shell 而没校验的 .sh 文件数(仓库自己的 start.sh 就靠这一步把关)
_SH_USED = {}  # 各个 shell 实际查了几个 .sh,结尾给人看一眼


def iter_files():
    for cur, dirs, files in os.walk(ROOT):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for f in files:
            p = os.path.join(cur, f)
            yield p, os.path.splitext(f)[1].lower()


def check_py(path):
    try:
        src = open(path, "rb").read()
        compile(src, path, "exec")
        return None
    except SyntaxError as e:
        return f"{e.msg}(line {e.lineno})"
    except Exception as e:
        return str(e)[:120]


def check_toml(path):
    try:
        tomllib.load(open(path, "rb"))
        return None
    except Exception as e:
        return str(e)[:120]


def check_json(path):
    try:
        json.load(open(path, encoding="utf-8"))
        return None
    except Exception as e:
        return str(e)[:120]


def _run(cmd, **kw):
    """起子进程,输出一律按 UTF-8 解码(解不了的字符替换掉)。

    node / bun / sh 打印的都是 UTF-8;只写 text=True 会按系统代码页解码,中文 Windows(GBK)上遇到中文路径
    就在读取线程里抛 UnicodeDecodeError,结果里的 stdout / stderr 直接变成 None(实测:193 个 TS 全被报成
    「校验器异常」)。用 python -I 跑时 PYTHONUTF8=1 不生效(-I 忽略所有 PYTHON* 变量),所以必须在代码里写死。"""
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", **kw)


def node_missing():
    """工具链没配好时不要装作「65 个文件全坏了」:那会让人以为代码崩了。
    改成「这些 JS 本次没校验」并在末尾显式警告(CI 里装了 node,不会出现这条)。"""
    global _NODE_OK
    if _NODE_OK is None:
        try:
            r = _run([NODE, "--version"], timeout=20)
            _NODE_OK = r.returncode == 0
        except Exception:
            _NODE_OK = False
    return not _NODE_OK


def check_node(path):
    if node_missing():
        _JS_SKIPPED[0] += 1
        return None  # 跳过并在结尾汇总里警告,不算文件有问题
    try:
        r = _run([NODE, "--check", path])
    except FileNotFoundError:
        return None
    if r.returncode == 0:
        return None
    return (r.stderr or "").strip().splitlines()[-3:]


def shell_ok(cmd):
    """这个 shell 能不能用来查本仓库的脚本,结果按命令名缓存。

    「PATH 上找得到」不算数:Windows 自带的 System32\\bash.exe 是 WSL 的启动器,没装发行版时一跑就报错,
    装了也看不到 Windows 路径。所以先排掉它,再真跑一句 exit 0 才算有。"""
    if cmd not in _SH_OK:
        _SH_OK[cmd] = False
        p = shutil.which(cmd)
        win = os.environ.get("SystemRoot", r"C:\Windows")
        wsl_dirs = {os.path.normcase(os.path.join(win, d)) for d in ("System32", "SysWOW64", "Sysnative")}
        is_wsl = bool(p) and os.path.basename(p).lower() == "bash.exe" and os.path.normcase(os.path.dirname(p)) in wsl_dirs
        if p and not is_wsl:
            try:
                r = _run([cmd, "-c", "exit 0"], timeout=20)
                _SH_OK[cmd] = r.returncode == 0
            except Exception:
                pass
    return _SH_OK[cmd]


def shell_for(path):
    """这个 .sh 该用哪个 shell 查,返回命令名;一个都没有返回 None(调用方按「未校验」记)。

    按文件第一行的声明选:声明了 bash 的用 bash,其余(#!/bin/sh、没写 shebang)用 sh。
    start.sh 是 #!/bin/sh,要在 dash 这类精简 sh 上跑,bash -n 查不出 bash 专有写法;
    语料里声明 #!/usr/bin/env bash 的脚本本来就该用 bash 查,换成 sh 会凭空多报一批。
    SH_BIN 可指定 sh 那一类用哪个(与 NODE_BIN / BUN_BIN 同一体例)。"""
    kind = "sh"
    try:
        with open(path, "rb") as f:
            first = f.readline(256)
        if first.startswith(b"#!") and b"bash" in first:
            kind = "bash"
    except OSError:
        pass
    cands = ["sh", "dash", "bash"] if kind == "sh" else ["bash"]
    if kind == "sh" and os.environ.get("SH_BIN"):
        cands.insert(0, os.environ["SH_BIN"])
    for c in cands:
        if shell_ok(c):
            return c
    return None


def check_sh(path):
    sh = shell_for(path)
    if not sh:
        _SH_SKIPPED[0] += 1
        return None  # 没有能用的 POSIX shell(Windows 常见):跳过并在结尾警告,不算通过
    _SH_USED[sh] = _SH_USED.get(sh, 0) + 1
    try:
        r = _run([sh, "-n", path], timeout=60)
    except Exception as e:
        return f"{sh} -n 没跑完:{str(e)[:100]}"
    err = (r.stderr or "").strip()
    # dash / bash 的报错以「路径: 行号: …」开头;路径一长(本仓库就带着长路径)正文会被下面的截断切掉,去掉这段前缀
    if err.startswith(path + ": "):
        err = err[len(path) + 2:]
    return None if r.returncode == 0 else err[:160]


def check_yaml(path):
    """没有 PyYAML 时的结构校验:禁 TAB、缩进 2 的倍数、块标量跳过、按父级作用域查重复键。"""
    try:
        lines = open(path, encoding="utf-8").read().splitlines()
    except UnicodeDecodeError:
        return "非 UTF-8 编码"
    chain = []            # [(indent, scope_token)] 当前打开的父级
    seq = {}              # (parent_chain, indent) -> 列表序号
    seen = set()
    block_indent = None
    for no, raw in enumerate(lines, 1):
        if "	" in raw:
            return f"第 {no} 行含 TAB(YAML 不允许)"
        line = raw.split("#", 1)[0].rstrip()
        if not line.strip() or line.strip() in ("---", "..."):
            continue
        indent = len(line) - len(line.lstrip(" "))
        if block_indent is not None:
            if indent > block_indent:
                continue
            block_indent = None
        if indent % 2:
            return f"第 {no} 行缩进 {indent} 不是 2 的倍数"
        while chain and chain[-1][0] >= indent:
            chain.pop()
        body = line.strip()
        if body.startswith("-"):
            key = (tuple(t for _, t in chain), indent)
            seq[key] = seq.get(key, 0) + 1
            chain.append((indent, f"-{seq[key]}"))
            body = body[1:].strip()
            if not body:
                continue
        if ":" not in body:
            if body[:1] in "\"'[{" or " " not in body:
                continue
            return f"第 {no} 行缺少冒号: {body[:40]}"
        k, v = body.split(":", 1)
        k, v = k.strip(), v.strip()
        scope = tuple(t for _, t in chain)
        kid = (scope, indent, k)
        if kid in seen:
            return f"第 {no} 行重复的键 {k!r}(同一父级下)"
        seen.add(kid)
        if v in ("|", ">", "|-", ">-", "|+", ">+", ""):
            chain.append((indent, k))
        if v in ("|", ">", "|-", ">-", "|+", ">+"):
            block_indent = indent
        for a, b in (("[", "]"), ("{", "}")):
            if body.count(a) != body.count(b):
                return f"第 {no} 行括号不配对: {body[:40]}"
    return None


def check_tsx_batch(files):
    """把 .ts/.tsx/.jsx 一次性交给 bun 的转译器做语法校验(无需 typescript 依赖)"""
    if not files:
        return {}
    bun = os.environ.get("BUN_BIN", "bun")
    try:
        probe = _run([bun, "--version"], timeout=20)
        if probe.returncode != 0:
            raise FileNotFoundError(bun)
    except Exception:
        # 和 node 同理:工具链缺失要说成「没校验」,不能把 16 个 .ts 全报成坏文件
        _JS_SKIPPED[0] += len(files)
        return {}
    try:
        r = _run([bun, os.path.join(ROOT, "tools", "tsx_check.mjs")] + files, timeout=300)
        data = json.loads(r.stdout.strip().splitlines()[-1])
        return {b["file"]: b["error"] for b in data.get("bad", [])}
    except Exception as e:
        # bun 在但跑挂了:这确实要报,否则「转译器静默失效」没人发现
        return {f: f"TSX 校验器异常:{str(e)[:80]}" for f in files}


CHECKS = {".py": check_py, ".toml": check_toml, ".json": check_json, ".mjs": check_node,
          ".js": check_node, ".cjs": check_node, ".sh": check_sh,
          ".yml": check_yaml, ".yaml": check_yaml}


def main():
    # 输出里有 ✗ / … 这类字符,Windows 控制台默认 GBK:一旦把结果重定向到文件就会
    # UnicodeEncodeError 崩在半路(报错信息反而看不见)。强制按 UTF-8 输出,兜不住就替换成 ?。
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    own, corpus = [], []
    counts = {}
    tsx_files = []
    for path, ext in iter_files():
        if ext in (".ts", ".tsx", ".jsx"):
            tsx_files.append(path)
        fn = CHECKS.get(ext)
        if not fn:
            continue
        err = fn(path)
        rel = os.path.relpath(path, ROOT)
        bucket = corpus if path.startswith(CORPUS) else own
        counts.setdefault(ext, [0, 0])
        counts[ext][0] += 1
        if err:
            counts[ext][1] += 1
            bucket.append((rel, err))

    tsx_bad = check_tsx_batch(tsx_files)
    if tsx_files:
        counts.setdefault(".tsx", [0, 0])
        counts[".tsx"][0] = len(tsx_files)
        counts[".tsx"][1] = len(tsx_bad)
        for path, err in tsx_bad.items():
            rel = os.path.relpath(path, ROOT)
            (corpus if path.startswith(CORPUS) else own).append((rel, err))

    if a.json:
        print(json.dumps({"counts": counts, "own": own, "corpus": corpus[:80],
                          "sh_skipped": _SH_SKIPPED[0], "sh_used": _SH_USED}, ensure_ascii=False, indent=1))
    else:
        print("== 检查文件数 ==")
        for ext, (n, bad) in sorted(counts.items()):
            print(f"  {ext:6s} {n:5d} 个,失败 {bad}")
        print(f"\n== 仓库自有文件错误 ({len(own)}) ==")
        for rel, err in own:
            print(f"  ✗ {rel}\n    {err}")
        print(f"\n== 市场语料(第三方)错误 {len(corpus)} 个 ==")
        for rel, err in corpus[:15]:
            print(f"  ! {rel}  {str(err)[:90]}")
        if len(corpus) > 15:
            print(f"  … 另有 {len(corpus)-15} 个")
        if _JS_SKIPPED[0]:
            print(f"\n⚠ 工具链没配好(node / bun 不可用):{_JS_SKIPPED[0]} 个 JS/MJS/TS 文件本次「未校验」(不是通过)。"
                  f"设 NODE_BIN、BUN_BIN 或把它们加进 PATH 再跑。")
        else:
            print("\nJS/TS 语法校验:全部已校验(未出现「工具链缺失跳过」)")
        # .sh 同理:start.sh 是 #!/bin/sh,没有 shell 可用是「没校验」,不能算通过。
        # 查了的和没查的分开说:只有 dash 没有 bash 时,start.sh 查过了、声明 bash 的语料没查,两件事都要看得见。
        if _SH_USED:
            used = ", ".join(f"{k} ×{v}" for k, v in sorted(_SH_USED.items()))
            print(f"\nsh 语法校验:{sum(_SH_USED.values())} 个 .sh 已按各自声明的解释器用 -n 校验({used})")
        if _SH_SKIPPED[0]:
            print(f"\n⚠ {_SH_SKIPPED[0]} 个 .sh 文件因为没有可用的 shell 本次「未校验」(不是通过):"
                  f"#!/bin/sh 的要 sh / dash,声明 bash 的要 bash。设 SH_BIN(指到 sh / dash)或把它们加进 PATH 再跑;"
                  f"仓库自己的 start.sh 就靠这一步把关。")
    return 1 if own else 0


if __name__ == "__main__":
    sys.exit(main())
