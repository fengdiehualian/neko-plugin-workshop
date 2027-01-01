#!/usr/bin/env python3
"""N.E.K.O 插件运行时沙箱 —— 隔离启动官方插件服务器，用于验证插件真实行为。

设计依据（全部来自 Project-N-E-K-O/N.E.K.O 源码 @ 645da54，2026-11-07 复核，非推测）：
  - 入口：plugin/user_plugin_server.py（uvicorn，standalone 时 manage_lifecycle=True，
    即由它自己扫描 plugin/plugins/ 并 autostart）。autostart 由该参数决定，
    与 NEKO_PLUGIN_HOSTED_BY_AGENT 无关（该变量在 http_app.py 已无读取点）
  - 端口：环境变量 NEKO_USER_PLUGIN_SERVER_PORT，默认取 config.USER_PLUGIN_SERVER_PORT
    （config/network.py:211 = 48916）；standalone 入口被占用时仍会自行向后找并回写
  - 健康检查：GET /health -> {"status": "ok", "time": <iso>}
  - 插件源目录：plugin/plugins/<plugin_id>/，含 plugin.toml（[plugin] id / version）
  - autostart 还需 [plugin_runtime] auto_start = true（省略默认 false），
    且该 id 不在 plugin_autostart_pending.json 的待审批集合里

用法：
  python sandbox.py doctor
  python sandbox.py prepare  --root D:/neko-sandbox
  python sandbox.py install  --root D:/neko-sandbox
  python sandbox.py plugin-add --root D:/neko-sandbox --src D:/path/to/plugin
  python sandbox.py start    --root D:/neko-sandbox
  python sandbox.py status   --root D:/neko-sandbox
  python sandbox.py stop     --root D:/neko-sandbox
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request  # forge-declared: SEC-4 理由=健康探测用 urllib，只打 127.0.0.1 出处=AUDIT.md#sec-declared 复审=2026-12-15
from pathlib import Path

REPO_URL = "https://github.com/Project-N-E-K-O/N.E.K.O.git"
# 这两个 -c 只对 Windows 的 schannel 后端有意义。别的平台的 git 会在 http_init() 里直接
# die（fatal: Unsupported SSL backend 'schannel'），clone 和 fetch 全部失败，所以按平台给。
GIT_HTTP_OPTS = (["-c", "http.sslBackend=schannel",
                  "-c", "http.schannelCheckRevoke=false"]
                 if os.name == "nt" else [])
# 刻意不等于上游默认端口（config/network.py:211 USER_PLUGIN_SERVER_PORT=48916）：
# 沙箱要和用户正在跑的 N.E.K.O 并存，撞默认端口只会白等 /health。
DEFAULT_PORT = 43117
# 上游 plugin/settings.py:768-769 对 NEKO_PLUGIN_STARTUP_TIMEOUT > 300 直接 raise ValueError，
# 服务会在 import 阶段就崩，报错离「超时配置写大了」很远。这里按上游上限夹紧。
UPSTREAM_STARTUP_TIMEOUT_MAX = 300.0
STATE_FILE = "sandbox.json"
CONFIG_FILE = "config.json"


def load_config(root: Path) -> dict:
    p = root / CONFIG_FILE
    return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else {}


def save_config(root: Path, data: dict) -> None:
    (root / CONFIG_FILE).write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


def repo_dir(root: Path) -> Path:
    """沙箱使用的官方源码目录：优先 config 里登记的外部 checkout，否则 root/repo。"""
    cfg = load_config(root)
    return Path(cfg["repo"]) if cfg.get("repo") else (root / "repo")


def toml_section_value(text: str, section: str, key: str) -> str | None:
    """不依赖 tomllib（3.11+）地读某个 [section] 下的标量值（去引号）。

    存在的理由：早先按「行首是 id」解析插件 id，会误命中 `[plugin.ui]` 或别的段里以 id 开头的键，
    于是把插件复制到错误的目录名下 —— 表现为「服务起来了、/plugins 里没有它」，极难排查。
    """
    current = ""
    for raw in text.splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            current = line[1:-1].strip()
            continue
        if current != section or "=" not in line:
            continue
        k, v = line.split("=", 1)
        if k.strip() != key:
            continue
        value = v.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        return value
    return None


def toml_section_flag(text: str, section: str, key: str) -> bool | None:
    """读某个 [section] 下的布尔键。

    返回 True/False 表示读到了；None 表示该键没写（上游对 auto_start 的语义是「省略=false」，
    但调用方要能区分「显式 false」和「根本没写」，所以不回落到 False）。
    """
    value = toml_section_value(text, section, key)
    if value is None:
        return None
    return value.lower() in {"true", "1", "yes", "on"}


# ---------------------------------------------------------------- helpers
# --json 时 stdout 只能有事件行：人读日志（环境变量清理、WARN 之类）改走 stderr，
# 否则前端按行解析 JSON 会在第一行就崩。
_JSON_MODE = {"on": False}


def log(msg: str) -> None:
    print(f"[sandbox] {msg}", flush=True, file=sys.stderr if _JSON_MODE["on"] else sys.stdout)


# die() 抛的是 SystemExit(码)，消息只落在 stderr。--json 模式下事件行要带原因，
# 所以从这条侧信道取最后一条；它只在同一进程内有效，不写盘、不跨调用。
_LAST_ERROR = {"msg": ""}


def die(msg: str, code: int = 2):
    _LAST_ERROR["msg"] = msg
    print(f"[sandbox][ERROR] {msg}", file=sys.stderr, flush=True)
    raise SystemExit(code)


def load_state(root: Path) -> dict:
    p = root / STATE_FILE
    if not p.is_file():
        die(f"未找到 {p}，请先 start")
    return json.loads(p.read_text(encoding="utf-8"))


def save_state(root: Path, data: dict) -> None:
    (root / STATE_FILE).write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


def port_free(host: str, port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((host, port))
            return True
        except OSError:
            return False


def pick_port(host: str, want: int, tries: int = 40) -> int:
    for p in range(want, want + tries):
        if port_free(host, p):
            return p
    die(f"{host} 上 {want}–{want + tries - 1} 全部被占用")


# 本机代理（HTTP_PROXY=127.0.0.1:xxxx）会把 127.0.0.1 也当外网转发，
# 导致服务明明在跑却报 WinError 10061。探活必须显式绕过代理。
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # forge-declared: SEC-4 理由=本地回环探测绕过系统代理 出处=AUDIT.md#sec-declared 复审=2026-12-15


def http_get(port: int, path: str, timeout: float = 5.0):
    url = f"http://127.0.0.1:{port}{path}"
    req = urllib.request.Request(url, headers={"Accept": "application/json"})  # forge-declared: SEC-4 理由=只读拉取 GitHub API 出处=AUDIT.md#sec-declared 复审=2026-12-15
    try:
        with _NO_PROXY_OPENER.open(req, timeout=timeout) as r:
            body = r.read().decode("utf-8", "replace")
            try:
                return r.status, json.loads(body)
            except json.JSONDecodeError:
                return r.status, body[:400]
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")[:400]
    except Exception as e:  # noqa: BLE001
        return None, f"{type(e).__name__}: {e}"


def http_json(port: int, method: str, path: str, payload=None, timeout: float = 10.0):
    """向 127.0.0.1 上的沙箱宿主发一条 JSON 请求，返回 (状态码, 解析后的体)。

    与 http_get 一样显式绕过代理：本机代理会把 127.0.0.1 也当外网转发。
    状态码为 None 表示没连上（连接被拒 / 超时），此时第二项是异常摘要。

    刻意**不**发 Origin / Referer / Sec-Fetch-*：宿主的
    `require_plugin_page_mutation_access` 对「无 Origin 的本机调用」走兼容通路，
    带了 Origin 反而要 CSRF token（见 profile-neko.md §7）。
    """
    url = f"http://127.0.0.1:{int(port)}{path}"
    data = None
    headers = {"Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)  # forge-declared: SEC-4 理由=向本机 127.0.0.1 沙箱宿主发 /runs 请求 出处=AUDIT.md#sec-declared 复审=2026-12-15
    try:
        with _NO_PROXY_OPENER.open(req, timeout=timeout) as r:  # forge-declared: SEC-4 理由=向本机 127.0.0.1 沙箱宿主发 /runs 请求 出处=AUDIT.md#sec-declared 复审=2026-12-15
            raw = r.read().decode("utf-8", "replace")
            return r.status, _maybe_json(raw)
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        return e.code, _maybe_json(raw)
    except Exception as e:  # noqa: BLE001
        return None, f"{type(e).__name__}: {e}"


def _maybe_json(text: str):
    try:
        return json.loads(text)
    except (ValueError, TypeError):
        return text[:400]


def venv_python(root: Path) -> Path:
    sub = "Scripts" if os.name == "nt" else "bin"
    exe = "python.exe" if os.name == "nt" else "python"
    return root / ".venv" / sub / exe


# ---------------------------------------------------------------- commands
def cmd_doctor(args):
    checks = []

    def add(name, ok, detail=""):
        checks.append((name, ok, detail))

    py_ok = sys.version_info >= (3, 10)
    add("python", py_ok, sys.version.split()[0])
    add("git", bool(shutil.which("git")), shutil.which("git") or "未找到")
    uv = shutil.which("uv")
    add("uv（可选，官方推荐）", uv is not None, uv or "未安装，将回退 pip")
    root = Path(args.root).expanduser().resolve() if args.root else None
    if root:
        free = shutil.disk_usage(root.anchor or root).free / 2**30
        add("磁盘可用", free > 8, f"{free:.1f} GiB（依赖较重，建议 ≥8 GiB）")
    add("端口", port_free("127.0.0.1", args.port), f"127.0.0.1:{args.port}")

    for name, ok, detail in checks:
        print(f"  [{'OK ' if ok else 'WARN'}] {name}: {detail}")
    if not py_ok:                      # 位置耦合曾在这里：checks[0] 一换位就查错项
        die("Python 版本不足（需 ≥3.10）")


def cmd_prepare(args):
    root = Path(args.root).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    for d in ("state", "logs", "plugins"):
        (root / d).mkdir(exist_ok=True)

    entry_rel = Path("plugin") / "user_plugin_server.py"

    # 模式 A：直接挂载已有的官方 checkout（推荐——用户自己维护、随时 pull）
    if args.repo:
        repo = Path(args.repo).expanduser().resolve()
        if not (repo / entry_rel).is_file():
            die(f"{repo} 下没有 {entry_rel}，不是 N.E.K.O 源码目录")
        save_config(root, {"repo": str(repo), "mode": "external"})
        log(f"已挂载外部源码: {repo}")
        log("提示：该目录不受沙箱管理，运行前用 `sandbox.py sync` 拉最新")
        if (repo / ".git").is_dir():
            head = subprocess.run(["git", "-C", str(repo), "rev-parse", "--short", "HEAD"],
                                  capture_output=True, text=True).stdout.strip()
            log(f"当前 HEAD: {head}")
        return

    # 模式 B：沙箱内自建仓库
    repo = root / "repo"
    if (repo / entry_rel).is_file():
        save_config(root, {"repo": str(repo), "mode": "cloned"})
        log(f"仓库已存在，跳过克隆: {repo}")
    else:
        if repo.exists():
            die(f"{repo} 已存在但不是有效仓库，请先清理")
        # 克隆源固定为官方仓库。想挂 fork 或钉版本：自己 clone 到任意目录，再用 --repo 指过来；
        # sync 读的是那个仓库自己的 origin，所以 fork 一样能跟。
        log(f"克隆 {REPO_URL} → {repo}")
        rc = subprocess.call(["git", *GIT_HTTP_OPTS, "clone", "--depth", "1",
                              REPO_URL, str(repo)])
        if rc != 0:
            die("克隆失败（代理/网络）。可先用别的方式取到源码，再用 --repo 指向它")
        save_config(root, {"repo": str(repo), "mode": "cloned"})

    log(f"沙箱根目录: {root}")
    log(f"  仓库  : {repo}")
    log(f"  状态  : {root / 'state'}（HOME 重定向至此，避免污染真实 ~/.neko）")
    log(f"  日志  : {root / 'logs'}")


def _git(repo: Path, *args: str) -> list[str]:
    """Windows 上 schannel 的证书吊销检查会挡住部分镜像源，这里统一关掉。"""
    return ["git", "-C", str(repo), *GIT_HTTP_OPTS, *args]


def cmd_sync(args):
    """拉取官方最新源码。官方迭代快，运行前应同步一次。"""
    root = Path(args.root).expanduser().resolve()
    repo = repo_dir(root)
    if not (repo / ".git").is_dir():
        die(f"{repo} 不是 git 仓库，无法同步（用 --repo 指向有效 checkout）")

    def run(*a: str) -> int:
        return subprocess.call(_git(repo, *a))

    def head():
        return subprocess.run(_git(repo, "rev-parse", "--short", "HEAD"),
                              capture_output=True, text=True).stdout.strip()

    before = head()
    branch = subprocess.run(_git(repo, "rev-parse", "--abbrev-ref", "HEAD"),
                            capture_output=True, text=True).stdout.strip() or "main"
    remote = subprocess.run(_git(repo, "remote", "get-url", "origin"),
                            capture_output=True, text=True).stdout.strip()
    log(f"同步 {repo}（分支 {branch}，当前 {before}）")
    if remote:
        log(f"  remote: {remote}")

    if run("fetch", "--all", "--prune") != 0:
        die("git fetch 失败（代理/网络）。源码保持原样，未做改动")  # forge-declared: SEC-4 理由=git fetch 官方仓库到沙箱 出处=AUDIT.md#sec-declared 复审=2026-12-15

    rc = run("reset", "--hard", f"origin/{branch}") if args.hard else run("pull", "--ff-only")
    if rc != 0:
        die("同步失败：本地有未提交改动或分叉。确认后用 sync --hard 覆盖")

    after = head()
    if before == after:
        log(f"已是最新（{after}）")
    else:
        cnt = subprocess.run(_git(repo, "rev-list", "--count", f"{before}..{after}"),
                             capture_output=True, text=True).stdout.strip()
        log(f"已更新 {before} → {after}（{cnt} 个提交）")
    dirty = subprocess.run(_git(repo, "status", "--porcelain"),
                           capture_output=True, text=True).stdout.strip()
    if dirty:
        log("注意：工作区有未提交改动，沙箱将按当前文件内容运行")


def _uv_env():
    """uv 环境：走 Windows 证书库（等价 truststore），避免代理根证书导致的 SSL 失败。"""
    env = os.environ.copy()
    # UV_SYSTEM_CERTS 是新名，UV_NATIVE_TLS 是旧名（0.13 起弃用），两个都给
    env["UV_SYSTEM_CERTS"] = "1"
    env["UV_NATIVE_TLS"] = "1"
    # 跨盘符（C: -> E:）硬链接会失败，强制拷贝
    env["UV_LINK_MODE"] = "copy"
    env.setdefault("UV_HTTP_TIMEOUT", "120")
    return env


def _uv(*argv, cwd=None):
    return subprocess.call(["uv", *argv], cwd=cwd, env=_uv_env())


def cmd_install(args):
    root = Path(args.root).expanduser().resolve()
    repo = repo_dir(root)
    if not (repo / "requirements.txt").is_file():
        die("仓库不完整，先 prepare")

    py = venv_python(root)
    mode = load_config(root).get("mode", "cloned")
    where = "沙箱 venv（不动用户源码目录）" if mode == "external" else "仓库内 venv"
    uv_ok = bool(shutil.which("uv")) and not args.no_uv

    # 1) 建环境：uv 优先（自动带 pip），回退标准库 venv
    if not py.is_file():
        if uv_ok:
            log(f"创建沙箱 venv（uv --python {args.py_version} --seed）: {root / '.venv'}")
            rc = _uv("venv", "--python", args.python or args.py_version,
                     "--seed", str(root / ".venv"))
            if rc != 0:
                log("uv venv 失败，回退 python -m venv")
                uv_ok = False
        if not py.is_file():
            interp = args.python or sys.executable
            log(f"创建沙箱 venv（解释器 {interp}）: {root / '.venv'}")
            if subprocess.call([interp, "-m", "venv", str(root / ".venv")]) != 0:
                die("venv 创建失败")
    if not py.is_file():
        die(f"venv 创建后仍找不到 {py}")

    if subprocess.call([str(py), "-m", "pip", "--version"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) != 0:
        log("venv 内无 pip，执行 ensurepip")
        subprocess.call([str(py), "-m", "ensurepip", "--upgrade"])

    req = repo / "requirements.txt"
    log(f"安装依赖到{where}：{req}")

    # 2) 安装：uv 优先。cwd=repo 是必须的——requirements 第 3 行是 `-e .`
    if uv_ok:
        log("使用 uv 安装（并行解析 + 预编译轮子，避免源码编译）")
        rc = _uv("pip", "install", "--python", str(py), "-r", str(req), cwd=str(repo))
        if rc == 0:
            log("依赖安装完成（uv）")
            return
        log("uv 安装失败，回退 pip")

    log("使用 pip 安装（较慢；含源码构建的包会拖很久）")
    subprocess.call([str(py), "-m", "pip", "-q", "--disable-pip-version-check",
                     "install", "--upgrade", "pip"])
    rc = subprocess.call([str(py), "-m", "pip", "install",
                          "--disable-pip-version-check", "-r", str(req)], cwd=str(repo))
    if rc != 0:
        if not args.insecure_pip:
            die("依赖安装失败（多为代理根证书导致的 SSL 校验失败）。这里不静默关校验：\n"
                "  首选修证书链，或给 pip / uv 指定 CA（PIP_CERT、UV_NATIVE_TLS）；\n"
                "  确认这台机器可以接受不校验 TLS 的下载后，再显式加 --insecure-pip 重跑。")
        log("警告：--insecure-pip 已指定，对 PyPI 关闭 TLS 校验重试一次（中间人风险自负）")
        rc = subprocess.call([str(py), "-m", "pip", "install",
                              "--disable-pip-version-check",
                              "--trusted-host", "pypi.org",
                              "--trusted-host", "files.pythonhosted.org",
                              "--trusted-host", "pypi.python.org",
                              "-r", str(req)], cwd=str(repo))
    if rc != 0:
        die("依赖安装失败，见上方输出")
    log("依赖安装完成（pip）")


def cmd_plugin_add(args):
    root = Path(args.root).expanduser().resolve()
    src = Path(args.src).expanduser().resolve()
    repo = repo_dir(root)
    if not (src / "plugin.toml").is_file():
        die(f"{src} 下没有 plugin.toml，不是合法插件目录")

    text = (src / "plugin.toml").read_text(encoding="utf-8", errors="replace")
    pid = toml_section_value(text, "plugin", "id")
    if not pid:
        die("plugin.toml 里没解析到 [plugin] id")
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", pid):
        die(f"plugin.toml 的 [plugin] id「{pid}」不合法：只允许 ^[A-Za-z_][A-Za-z0-9_]*$"
            "（与上游 generator.py 同规则），拒绝以防 rmtree 删到 plugins 之外")

    plugins_dir = repo / "plugin" / "plugins"
    real_name, clash = resolve_plugin_entry(plugins_dir, pid)
    if clash:
        # 不查这一步，rmtree 会删掉另一个插件的工作内容，而且两条命令都退 0
        die(f"{clash}。装进去会先删同名目录，等于抹掉另一个插件。"
            "改插件 id（或先 plugin-rm 掉那个），别指望大小写当命名空间")
    dest = plugins_dir / pid
    if args.link and os.name != "nt":
        if dest.is_symlink() or is_reparse_point(dest):
            remove_link(dest)
        dest.symlink_to(src, target_is_directory=True)
        log(f"已软链 {src} -> {dest}")
    else:
        # 先软链装、再不带 --link 重装时，dest 是符号链接：rmtree 会直接报错。
        # 与上面 --link 分支同款处理，cmd_plugin_rm 也是这样判的。
        if dest.is_symlink() or is_reparse_point(dest):
            remove_link(dest)
        elif dest.exists():
            shutil.rmtree(dest)
        shutil.copytree(src, dest, ignore=shutil.ignore_patterns(".git", "__pycache__", "*.pyc"))
        log(f"已复制 {src} -> {dest}")
    log(f"插件 id = {pid}")

    # 上游 core/registry.py:1290-1296 —— 没写 [plugin_runtime] auto_start 时默认 false，
    # 于是插件会被扫描到、出现在 /plugins 里，但永远不会 autostart。
    # 这是「服务起来了、插件没跑」最隐蔽的一种成因，在这里提前说清楚。
    auto_start = toml_section_flag(text, "plugin_runtime", "auto_start")
    if auto_start:
        log("[OK] plugin.toml 声明 [plugin_runtime] auto_start = true，会随服务 autostart")
    elif auto_start is None:
        log("[WARN] plugin.toml 没有 [plugin_runtime] auto_start，上游默认按 false 处理 —— "
            "插件会被注册但不会被 autostart；要验 autostart 就在插件里显式写 auto_start = true")
    else:
        log("[WARN] plugin.toml 显式写了 [plugin_runtime] auto_start = false —— "
            "插件会被注册但不会被 autostart；只能走 /plugin/<id>/start 手动拉起")


REPARSE_ATTR = 0x400          # FILE_ATTRIBUTE_REPARSE_POINT


def is_reparse_point(target):
    """junction / 符号链接一类的再解析点。

    Windows 的 junction 不是 symlink：`Path.is_symlink()` 对它回 False，
    而 `shutil.rmtree` 按 `os.path.islink`（对它回 True）拒绝执行——两头不一致，
    于是 add 崩、rm 谎报「不存在」。用 lstat 的属性判，一次判准。
    """
    try:
        st = os.lstat(str(target))
    except OSError:
        return False
    return bool(getattr(st, "st_file_attributes", 0) & REPARSE_ATTR)


def remove_link(target):
    """摘掉链接本身，不碰它指向的内容。目录型链接（junction、目录软链）要 rmdir。"""
    try:
        os.unlink(str(target))
        return
    except (IsADirectoryError, PermissionError):
        os.rmdir(str(target))      # junction 与目录软链：unlink 抛，rmdir 才摘得掉


def resolve_plugin_entry(plugins_dir, pid, _isdir=None, _samefile=None):
    """返回 (真实条目名, 冲突说明)。

    大小写不敏感的文件系统上，`DEMO_PLUGIN` 与 `demo_plugin` 是同一个目录，
    而插件 id 在清单里是两个插件：那时必须报冲突，否则装进去会先 rmtree 掉别人的内容。
    大小写敏感的文件系统（Linux，CI 用的那台）上它们是两个合法目录，报冲突就是误杀
    ——2026-11-17 run 44115796508 实测红在这里。所以命中「只差大小写」以后还要再问两句：
    请求的那个名字在这台机器上真的存在吗，两个写法指向的是同一个目录吗。
    _isdir / _samefile 是注入接缝：本机与 CI 各只覆盖一条腿，另一条靠夹具走。
    """
    try:
        listed = os.listdir(plugins_dir)
    except OSError:
        return pid, None
    isdir = _isdir or os.path.isdir
    samefile = _samefile or os.path.samefile
    for name in listed:
        if name != pid and name.lower() == pid.lower():
            have = os.path.join(plugins_dir, name)
            want = os.path.join(plugins_dir, pid)
            if not isdir(want):
                continue
            try:
                folded = samefile(have, want)
            except OSError:
                # 探测不动就按折叠算：宁可拒装，也不许把别人的工作内容删掉
                folded = True
            if folded:
                return name, ("目录里已有「%s」，与请求的「%s」只差大小写；"
                              "这台机器的文件系统把它们当同一个目录" % (name, pid))
    return pid, None


def classify_plugin_path(target):
    """判断 plugins/<id> 的安装形态。悬空软链必须先认出来。

    旧版先问 is_dir()：源目录被删后，悬空软链的 is_dir() 是 False，命令报「不存在」，
    后面那条 is_symlink() 分支永远走不到，软链清不掉。
    """
    if target.is_symlink() or is_reparse_point(target):
        return "symlink"
    if target.is_dir():
        return "tree"
    return "absent"


def cmd_plugin_rm(args):
    """撤掉 plugin-add 放进 checkout 的插件目录，保持你的 git 工作区干净。"""
    root = Path(args.root).expanduser().resolve()
    repo = repo_dir(root)
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", args.id):
        die(f"--id「{args.id}」不合法：只允许 ^[A-Za-z_][A-Za-z0-9_]*$，"
            "拒绝以防 rmtree 删到 plugins 之外")
    plugins_dir = repo / "plugin" / "plugins"
    real_name, clash = resolve_plugin_entry(plugins_dir, args.id)
    if clash:
        die(f"{clash}。要删的是那一个的话，请用目录里的真名「{real_name}」再来一次；"
            "大小写不是插件的命名空间")
    target = plugins_dir / args.id
    kind = classify_plugin_path(target)
    if kind == "absent":
        die(f"{target} 不存在")
    if args.dry_run:
        log(f"[dry-run] 将删除 {target}（{kind}）")
        return
    if kind == "symlink":
        remove_link(target)      # 链接本体；rmtree 会拒绝，junction 还得靠 rmdir
        log(f"已删除链接 {target}")
        return
    shutil.rmtree(target)
    log(f"已删除 {target}")
    dirty = subprocess.run(["git", "-C", str(repo), "status", "--porcelain", "plugin/plugins"],
                           capture_output=True, text=True).stdout.strip()
    log("plugin/plugins 现状：" + (dirty.replace("\n", " | ") if dirty else "干净"))


# 宿主环境里的凭据不该进被测第三方插件的进程。按名字形状删，不按名字白名单加：
# 缺一个必需变量会让沙箱以一个看不出关联的错误崩掉，而漏删只影响纵深防御的一层。
# 2026-11-15 扩充：COOKIE / AUTH / SESSION / BEARER / JWT / DSN / SSHKEY / LICEN[CS]E 这类名字以前会被放过。
# 代价是 SSH_AUTH_SOCK 会被命中，所以把它写进 KEEP_EXACT 显式保留，靠 git over SSH 的插件不受影响。
# 按词边界判，所以 LICENSES、LICENSING 不被删；粘连的 LICEN[CS]E（MYLICENCE）仍不删，那是已知残留。
# 粘连的 KEY（PRIVATEKEY、MASTERKEY、SESSIONKEY）2026-11-15 起照删：词表里补了 KEY。
# 代价是 KEYBOARD / KEYMAP 这类键盘变量也会被命中，所以显式写进 KEEP_EXACT 保住。
# 注意 SESSION 一类会被剔掉：插件若靠 SESSION_ID / WT_SESSION 做会话关联，在沙箱里读不到，
# 要关联就把值当参数显式传，别依赖环境继承。
SECRET_ENV_RE = re.compile(
    r"(?i)(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|KEY|APIKEY|CREDENTIAL|CREDENTIALS"
    r"|COOKIE|AUTH|AUTHORIZATION|SESSION|BEARER|JWT|DSN|SSHKEY|KEYCHAIN|LICEN[CS]E)($|_)")
# PWD 单独放行：shell 的当前目录变量，删了会让插件里的相对路径调试摸不着头脑。
# 但 MYSQL_PWD / DB_PWD 这类「前缀 + PWD」是真口令，照删。
# SSH_AUTH_SOCK 是 ssh-agent 的 socket 路径，不是口令本身；删了 git+ssh 就找不到 agent。
KEEP_EXACT = {"PWD", "SSH_AUTH_SOCK", "KEYBOARD", "KEYMAP"}
# 上面按分隔符切词，会漏两类真实写法：粘连名（PGPASSWORD、MYCOOKIE）与口令在值里（DATABASE_URL）。
# KEY 单独说：PRIVATEKEY、MASTERKEY、SIGNINGKEY 这类粘连写法以前漏，现在按子串删。
SECRET_ENV_SUB = ("PASSWORD", "PASSWD", "SECRET", "TOKEN", "CREDENTIAL", "APIKEY",
                  "COOKIE", "BEARER", "JWT", "SSHKEY", "KEYCHAIN", "KEY")
URL_CRED_RE = re.compile(r"://[^/\s:@]*:(?![\"\'<$])([^\s@\"\'<>{}$]{8,})@")
# 连接串不一定长成 URL：`Server=x;Password=...` 这种也得删。值里只认标记名，不认短占位串。
CONN_SECRET_RE = re.compile(
    r"(?i)(password|passwd|pwd|secret|token|accesstoken|apikey)\s*[=:]\s*(?![\"\'<$])([^\s;,\"']{6,})")
# 整段私钥直接躺在值里时，名字可以长得很无辜（DEPLOY_BLOB、X）。PEM 头就是凭据证据。
PEM_PRIV_RE = re.compile(r"(?i)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")


def env_is_secret(name, value):
    """名字形状或值形状像凭据就删。宁可多删一个可选变量，也不把宿主 token 交给第三方插件。"""
    n = (name or "").upper()
    if n in KEEP_EXACT:
        return False
    if SECRET_ENV_RE.search(n):
        return True
    if any(s in n for s in SECRET_ENV_SUB):
        return True
    v = value or ""
    return bool(PEM_PRIV_RE.search(v) or URL_CRED_RE.search(v) or CONN_SECRET_RE.search(v))


def _server_env(root, args, *, quiet=False):
    """构造隔离后的服务环境。LOCALAPPDATA 才是 Windows 上 N.E.K.O 的数据根。

    ``quiet`` 只压掉「删了哪些变量」那一行：run 一次会构造三份环境（预检/扫描/起服务），
    刷三遍同样的提示只是噪音。真删的动作不变。
    """
    env = os.environ.copy()
    dropped = [k for k, v in env.items() if env_is_secret(k, v)]
    for k in dropped:
        env.pop(k, None)
    if not quiet:
        log("已从沙箱环境删除 %d 个凭据形状变量（%s）" %
            (len(dropped), ", ".join(sorted(dropped)[:6]) + ("…" if len(dropped) > 6 else "")))
    env["NEKO_USER_PLUGIN_SERVER_PORT"] = str(args.port_resolved)
    # 兜底：即便有人从外部环境带进 NEKO_PLUGIN_HOSTED_BY_AGENT 也清掉。注意这一条现在已经
    # 不是 autostart 的开关了——上游 http_app.py 的 startup 段只看 build_plugin_server_app(manage_lifecycle=)
    # 参数，而 user_plugin_server.py:81 硬编码 manage_lifecycle=True。留着清理是为了不往宿主日志里
    # 注入一个「嵌入式」的假身份，避免误导排障。
    env.pop("NEKO_PLUGIN_HOSTED_BY_AGENT", None)
    if args.isolate_home:
        # 只改 HOME/USERPROFILE 没用——N.E.K.O 在 Windows 上取 LOCALAPPDATA 作为数据根
        # （utils/config_manager/storage_roots.py）。不改就会读到用户真实的
        # %LOCALAPPDATA%\N.E.K.O，把用户已装的插件全部拉进来 autostart。
        state = root / "state"
        home = state / "home"
        local = state / "LocalAppData"
        appdata = state / "AppData"
        tmp = state / "Temp"
        for d in (home, local, appdata, tmp):
            d.mkdir(parents=True, exist_ok=True)
        env["HOME"] = str(home)
        env["USERPROFILE"] = str(home)
        env["LOCALAPPDATA"] = str(local)
        env["APPDATA"] = str(appdata)
        env["TEMP"] = str(tmp)
        env["TMP"] = str(tmp)
        # PLUGIN_CONFIG_ROOT 上游已标 legacy（env 仍生效，新代码用 PLUGIN_CONFIG_ROOTS /
        # USER_PLUGIN_CONFIG_ROOT）。这里当双保险继续钉死，行为不变。
        env["PLUGIN_CONFIG_ROOT"] = str(local / "N.E.K.O" / ".neko-plugin-installations" / "plugins")
    env.setdefault("PYTHONUTF8", "1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    # 上游默认 10s 对冷 venv 太短，首次 import 重依赖会超时判 failed。
    # 但上游 plugin/settings.py:766-769 对 >300 直接 raise ValueError，服务会在 import 阶段就崩，
    # 报错和「超时配大了」毫无关系。这里对最终生效值夹紧（含外部环境带进来的值）。
    want = args.plugin_startup_timeout
    try:
        inherited = float(env["NEKO_PLUGIN_STARTUP_TIMEOUT"])
        if inherited != args.plugin_startup_timeout:
            log(f"[WARN] 环境里已有 NEKO_PLUGIN_STARTUP_TIMEOUT={inherited:g}，"
                f"它优先于命令行的 {args.plugin_startup_timeout:g}（上游只读环境变量）")
            want = inherited
    except (KeyError, ValueError):
        pass
    if want > UPSTREAM_STARTUP_TIMEOUT_MAX:
        log(f"[WARN] NEKO_PLUGIN_STARTUP_TIMEOUT={want:g} 超过上游上限 "
            f"{UPSTREAM_STARTUP_TIMEOUT_MAX:g}s（plugin/settings.py:768 会 raise ValueError），已夹紧")
        want = UPSTREAM_STARTUP_TIMEOUT_MAX
    env["NEKO_PLUGIN_STARTUP_TIMEOUT"] = str(want)
    return env


def _wait_health(proc, port, log_file, timeout, fh=None):
    deadline = time.time() + timeout
    status = None
    while time.time() < deadline:
        if proc is not None and proc.poll() is not None:
            if fh:
                fh.close()
            tail = "\n".join(log_file.read_text(encoding="utf-8", errors="replace").splitlines()[-25:])
            die(f"服务进程提前退出（code={proc.returncode}）\n{tail}")
        status, body = http_get(port, "/health", timeout=2)
        if status == 200:
            return status
        time.sleep(1.0)
    return status


def server_workdir(root: Path) -> Path:
    """宿主进程的工作目录：<ROOT>/runwork/server。

    「跑插件」时 cwd 落在仓库里，插件一句相对路径 `open("x.txt")` 就写进源码树，
    把 checkout 弄脏（`git status` 里多出文件，下一次 sync 还可能冲突）。
    宿主自己的路径全靠 `Path(__file__)` 推导（`plugin/user_plugin_server.py` 的 _PROJECT_ROOT），
    不看 cwd，所以换到临时目录是安全的。
    """
    d = root / "runwork" / "server"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _launch_server(root: Path, repo: Path, py: Path, env, out, *, detached: bool):
    """起宿主进程：`python -I` + 临时 cwd。

    `-I` 是隔离开关：忽略 PYTHONPATH / PYTHONHOME、不加载用户 site-packages（venv 的
    site-packages 仍在）。standalone 入口在 import 期就把仓库根与 plugin 包根插进
    sys.path（`user_plugin_server.py` 的 `_prepend_sys_path`），所以 -I 不会把导入弄坏。
    """
    flags = 0
    if detached and os.name == "nt":
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    return subprocess.Popen([str(py), "-I", str(repo / "plugin" / "user_plugin_server.py")],
                            cwd=str(server_workdir(root)), env=env,
                            stdout=out, stderr=subprocess.STDOUT,
                            creationflags=flags, close_fds=True)


def cmd_serve(args):
    """前台运行（供受管后台任务使用，进程随任务生命周期）。"""
    root = Path(args.root).expanduser().resolve()
    repo = repo_dir(root)
    entry = repo / "plugin" / "user_plugin_server.py"
    if not entry.is_file():
        die("找不到 plugin/user_plugin_server.py，先 prepare")
    py = Path(args.python).expanduser() if args.python else venv_python(root)
    if not py.is_file():
        py = Path(sys.executable)
    args.port_resolved = pick_port("127.0.0.1", args.port)
    env = _server_env(root, args)
    log_file = root / "logs" / f"server-{time.strftime('%Y%m%d-%H%M%S')}.log"
    log(f"前台服务  port={args.port_resolved}  log={log_file}")
    log("就绪后可用 status 检查；结束用 stop 或终止本任务")
    fh = open(log_file, "w", encoding="utf-8", errors="replace")
    # 不用 os.execve：Windows 上直接 SIGSEGV。用子进程前台等待，
    # 进程与本任务同生命周期——由受管后台任务托管，TaskStop 会连树一起收。
    proc = _launch_server(root, repo, py, env, fh, detached=False)
    save_state(root, {"pid": proc.pid, "port": args.port_resolved, "root": str(root),
                      "repo": str(repo), "log": str(log_file), "mode": "serve",
                      "started_at": time.strftime("%Y-%m-%d %H:%M:%S")})
    rc = proc.wait()
    fh.close()
    log(f"服务已退出（code={rc}）")
    raise SystemExit(rc)


def cmd_start(args):
    root = Path(args.root).expanduser().resolve()
    repo = repo_dir(root)
    entry = repo / "plugin" / "user_plugin_server.py"
    if not entry.is_file():
        die("找不到 plugin/user_plugin_server.py，先 prepare")

    py = Path(args.python).expanduser() if args.python else venv_python(root)
    if not py.is_file():
        py = Path(sys.executable)
        log(f"未找到沙箱 venv，回退当前解释器: {py}")

    args.port_resolved = pick_port("127.0.0.1", args.port)
    port = args.port_resolved
    env = _server_env(root, args)

    log_file = root / "logs" / f"server-{time.strftime('%Y%m%d-%H%M%S')}.log"
    log(f"启动插件服务器  port={port}  log={log_file}")
    fh = open(log_file, "w", encoding="utf-8", errors="replace")
    proc = _launch_server(root, repo, py, env, fh, detached=True)
    save_state(root, {"pid": proc.pid, "port": port, "root": str(root),
                      "repo": str(repo), "log": str(log_file), "mode": "start",
                      "started_at": time.strftime("%Y-%m-%d %H:%M:%S")})

    status = _wait_health(proc, port, log_file, args.timeout, fh)
    fh.close()
    if status != 200:
        proc.terminate()
        die(f"{args.timeout}s 内 /health 未就绪，见 {log_file}")
    log(f"就绪  http://127.0.0.1:{port}/health")
    log(f"pid={proc.pid}（用 stop 停止）")
    if os.name == "nt":
        log("提示：若本环境用 job object 回收进程树，服务会随命令结束一起终止；此时改用 serve + 后台任务")


_PS_QUERY = ('if ($null -eq ($p = Get-CimInstance Win32_Process -Filter "ProcessId=%d")) '
             "{ '##GONE##' } elseif ([string]::IsNullOrWhiteSpace($p.CommandLine)) "
             "{ '##NOLINE##' } else { $p.CommandLine }")


def _pid_cmdline(pid):
    """读 pid 的命令行，返回 (cmd 或 None, 进程还在不在)。

    读不到的两种情形必须分开（A571 第 2 条）。旧版都算「读不到」，于是服务崩了以后
    stop 也要 --force 才清得掉状态文件：
    - 进程已不存在：cmd=None, alive=False。
    - 进程还在但命令行拿不到（PowerShell 缺失、被挡、超时、权限不足）：cmd=None, alive=True。
    macOS 没有 /proc，所以非 Windows 分支要有 ps 兜底。旧版只读 /proc，判定恒为 None，
    修好之后的拒绝逻辑因此让 macOS 上每一次 stop 都要 --force。
    pid 先过 int() 再拼进 PowerShell 与 ps 的参数，不是命令注入面。
    """
    if os.name == "nt":
        try:
            r = subprocess.run(["powershell", "-NoProfile", "-Command", _PS_QUERY % int(pid)],
                               capture_output=True, timeout=20)
        except Exception:
            return None, True
        if r.returncode != 0:
            return None, True
        cmd = r.stdout.decode("utf-8", "replace").strip()
        if cmd == "##GONE##":
            return None, False
        if cmd == "##NOLINE##":
            return None, True
        return (cmd or None), True
    return _posix_cmdline(int(pid), _read_proc_cmdline, _run_ps)


def _read_proc_cmdline(pid):
    with open("/proc/%s/cmdline" % pid, "rb") as f:  # forge-declared: SEC-1 理由=读 /proc 的 pid 命令行 出处=AUDIT.md#sec-declared 复审=2026-12-15
        return f.read()


def _run_ps(pid):
    """返回 (返回码, stdout 字节)。ps 的 -o command= 不带表头，整行就是命令行。"""
    r = subprocess.run(["ps", "-p", str(pid), "-o", "command="],
                       capture_output=True, timeout=20)
    return r.returncode, r.stdout


def _posix_cmdline(pid, read_proc, run_ps):
    """先读 /proc，读不到再用 ps 分辨。两个取数动作由调用方注入，自检才能演 macOS。

    报告 A571 第 2 条说的就是这个分支：旧版只读 /proc，而 macOS 根本没有 /proc，
    于是判定永远是「读不到」，修好之后的拒绝逻辑反倒让每次 stop 都要 --force。
    「读不到 /proc」不等于「进程不存在」，必须再问一次 ps 才能分账。
    """
    try:
        raw = read_proc(pid)
    except Exception:
        raw = None            # FileNotFoundError（没有 /proc）与权限错误都走到这里，再问 ps
    if raw and raw.strip():
        return raw.decode("utf-8", "replace").replace(chr(0), " "), True
    try:
        code, out = run_ps(pid)
    except Exception:
        return None, True     # 连 ps 都跑不了（没装、被挡、超时）：按「读不到但进程可能还在」
    if code != 0 or not out.strip():
        return None, False    # ps 明确说这个 pid 不存在
    return out.decode("utf-8", "replace").strip(), True


def norm_path(s):
    """比较用的路径归一化：反斜杠换正斜杠，再统一小写。

    Windows 的命令行里两种分隔符混着写，比字符串时不能按原样比。
    """
    return str(s).replace(chr(92), "/").lower()


def pid_verdict(cmd, repo=None):
    """True = 命令行里有**沙箱自己的** user_plugin_server.py；False = 确认不是；None = 读不到。

    机器重启后 pid 会被复用，只看 sandbox.json 的 pid 会误杀无关进程。
    光认脚本名还不够：用户本机真跑的 N.E.K.O 也是同一个脚本名，pid 复用时会把用户的
    真服务当沙箱进程杀掉（外部审 A791 第 2 组，本会话实测坐实）。
    登记里有 repo 路径时，命令行必须同时含该路径。老登记没有 repo 字段才退回只认脚本名，
    并在调用处由状态文件补齐——退回是有条件的，不是默认放宽。
    """
    if not cmd:
        return None
    if "user_plugin_server.py" not in cmd:
        return False
    if repo:
        return norm_path(str(repo)) in norm_path(cmd)
    return True


def stop_action(verdict, alive, force):
    """cmd_stop 的四种走向。判定与执行分开，判定才能在 CI 里跑满全部组合。

    kill   = 动手杀：命令行确认是沙箱服务，或读不到但用户明确 --force。
    gone   = pid 已不存在：没有进程可杀，直接清状态文件，不要 --force。
    reuse  = pid 属于别人：不杀，只清状态。--force 也不越这条——force 的意思是
             「读不到命令行也要杀」，不是「确认是别人的进程还照杀」。
    refuse = 命令行读不到、进程还在：停下，让用户核对端口归属后带 --force 重跑。
             旧版在这里 fail-open，伪造 pid 照样被 taskkill。
    """
    if not alive:
        return "gone"
    if verdict is False:
        return "reuse"
    if verdict is True:
        return "kill"
    return "kill" if force else "refuse"


KILL_WAIT = 3.0        # stop 发完信号后等多久算「真的停了」
WAIT_STEPS = (0.2,) * 16          # POSIX：读 /proc 几乎免费，格子可以密
NT_WAIT_STEPS = (0.4, 1.0, 2.0)   # Windows：一次探测要起一个 PowerShell，密格子纯属白等


def _state_from_stat(text):
    """从 /proc/<pid>/stat 里取进程状态那一个字符。

    第二个字段是括号包住的命令名，名字里能带空格也能带括号，所以只能按最后一个 ") " 切。
    Z = 已退出、父进程还没回收。它还占着 pid 目录，ps 也还列得出来，但对「服务停没停」
    这个问句就是停了。不认这一条，SIGTERM 成功之后仍会读成「还活着」。
    """
    tail = text.rsplit(") ", 1)
    if len(tail) < 2:
        return None
    parts = tail[1].split()
    if not parts:
        return None
    state = parts[0]
    # 状态只有一个字母（R S D Z T X）。形状不对就返回 None，让调用方退回 ps，
    # 不要拿一个解析不出来的字段当结论。
    return state if len(state) == 1 and state.isalpha() else None


def _alive_from_state(state):
    """把进程状态字符翻成「还在不在」。None = 认不出来，交给下一条判据。

    Z 是僵尸：进程已经退出，只剩父进程没回收。它不占端口也不占内存，
    对「服务停没停」这个问句就是停了。不认这一条，SIGTERM 成功后仍会读成还活着，
    stop 会白等三轮再谎报「没退」。2026-11-16 在 WSL Debian 上实测到的形状。
    """
    if state is None:
        return None
    return state != "Z"


def _pid_really_alive(pid, nt_probe=None, read_stat=None, run_ps=None, on_nt=None,
                      proc_tree=None):
    """进程还在不在，僵尸算「不在」。四个口子可注入，自检才能在 CI 与本机都跑满分支。

    2026-11-17 加接缝（与 _posix_cmdline、_wait_gone 同一口径）：这是 stop 路径上最后一个
    没有用例的探针，而它本月改过两次（Z 态、稀疏格子）。on_nt 让自检能在 ubuntu 上验 Windows
    那一支，也能在 Windows 上验 /proc 那一支；不传就按真实平台走。

    proc_tree 表示「这台机器有没有 /proc 这棵树」。macOS 没有，那里的
    FileNotFoundError 说的是操作系统，不是进程，不能当成「已经回收」（A734 的 N2）。
    """
    pid = int(pid)
    if (os.name == "nt" if on_nt is None else on_nt):
        return (nt_probe or (lambda p: _pid_cmdline(p)[1]))(pid)

    def _stat(p):
        with open("/proc/%d/stat" % p, encoding="utf-8", errors="replace") as f:  # forge-declared: SEC-1 理由=读 /proc 的 pid 状态 出处=AUDIT.md#sec-declared 复审=2026-12-15
            return f.read()

    def _ps(p):
        r = subprocess.run(["ps", "-o", "state=", "-p", str(p)],
                           capture_output=True, timeout=20)
        return r.returncode, r.stdout

    read_stat = read_stat or _stat
    run_ps = run_ps or _ps
    proc_tree = proc_tree or (lambda: os.path.isdir("/proc"))
    try:
        verdict = _alive_from_state(_state_from_stat(read_stat(pid)))
        if verdict is not None:
            return verdict
    except FileNotFoundError:
        if proc_tree():
            return False        # 有 /proc 的机器上，这个 pid 的条目没了 = 已经回收
    except OSError:
        return True             # 读不动就当作还在：宁可多说一次「没停」，不可谎报已停
    try:
        rc, out = run_ps(pid)
    except Exception:
        return True
    out = out.decode("utf-8", "replace").strip()
    if rc != 0 or not out:
        return False
    verdict = _alive_from_state(out[0].upper())   # ps 会给 "S"、"Z"、"S+"、"Z+" 这类
    return True if verdict is None else verdict


def _wait_gone(pid, timeout, probe=None, nap=None, steps=None):
    """等进程真的消失。True = 确认停了。probe、nap、steps 可注入，自检才能不真睡觉。

    steps 是每次探测之间的等待秒表。Windows 的探测要起一个 PowerShell，一次约 0.9 秒，
    拿 0.2 秒的格子轮询等于白等十几秒；taskkill /F 又是同步强杀，一次确认就够。
    POSIX 的探测读 /proc，成本近乎零，才用密格子。
    """
    if probe is None:
        probe = _pid_really_alive
    if nap is None:
        nap = time.sleep
    grid = list(steps or WAIT_STEPS)
    waited, i, alive = 0.0, 0, probe(pid)
    while alive and waited < timeout:
        step = grid[i % len(grid)]
        nap(min(step, timeout - waited))
        waited += step
        i += 1
        alive = probe(pid)
    return not alive


def _kill_pid(pid, force=False, nt=None, kill=None, call=None, wait=None):
    """停下来，并回报有没有确认停掉。

    两条腿的语义不同，必须分开写：
    - Windows：`taskkill /T /F` 一次收整棵进程树，`--force` 不改变行为（本来就是强杀）。
    - POSIX：只给这一个 pid 发 SIGTERM，**不收子进程**。插件服务自己拉起来的插件进程
      要靠它自己的收尾逻辑退出。抓住 SIGTERM 又挂住不退的，旧版照样打印「已停止」，
      读的人会以为端口空出来了；现在等 KILL_WAIT 秒确认，只有明确 --force 才升级到 SIGKILL。

    nt / kill / call / wait 都是注入点：CI 跑在 Linux 上，以前 Windows 那条腿与四个异常分支
    一次都没被执行过（终检 sweep 第 7 条），PermissionError 分支写了却不咬。
    """
    is_nt = (os.name == "nt") if nt is None else nt
    wait = wait or _wait_gone
    if is_nt:
        try:
            (call or subprocess.call)(["taskkill", "/PID", str(pid), "/T", "/F"],
                                      stdout=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL)
        except OSError as e:
            # taskkill 起不来时既不能谎报「已停止」，也不能把 traceback 冒到 cmd_stop。
            # 上一轮的写法是 except Exception: return True——那是把假绿写进异常处理里。
            log(f"pid={pid} 停不掉：taskkill 起不来（{type(e).__name__}: {str(e)[:80]}）")
            return False
        return wait(pid, KILL_WAIT, steps=NT_WAIT_STEPS)
    do_kill = kill or os.kill
    try:
        do_kill(pid, 15)
    except ProcessLookupError:
        return True
    except PermissionError:
        # 进程在，但不归这个用户。杀不动，更不能说「已停」。
        log(f"pid={pid} 不归本机用户，SIGTERM 发不出去（PermissionError）")
        return False
    if wait(pid, KILL_WAIT):
        return True
    if not force:
        return False
    try:
        do_kill(pid, 9)
    except ProcessLookupError:
        return True
    except PermissionError:
        log(f"pid={pid} 连 SIGKILL 都发不出去（PermissionError），不是沙箱能停的东西")
        return False
    return wait(pid, KILL_WAIT)

def cmd_stop(args):
    root = Path(args.root).expanduser().resolve()
    st = load_state(root)
    pid = st.get("pid")
    if not pid:
        die("状态文件里没有 pid")
    # 状态文件是磁盘上的旧 JSON，可能被手改过或被别的版本写过。
    # 非数字的 pid 以前一路走到 "%d" 格式化里抛 ValueError，整轮 stop 没有一句人话。
    # float 也拒：int(1.5) 会静默截成 1，然后拿 pid=1 去问操作系统，那不是任何人想要的行为。
    if isinstance(pid, bool) or not isinstance(pid, (int, str)):
        die("状态文件里的 pid 类型不对（%r）。先核对端口归属，再手工删 %s" % (pid, STATE_FILE))
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        die("状态文件里的 pid 不是数字（%r）。先核对端口归属，再手工删 %s" % (pid, STATE_FILE))
    if pid <= 0:
        die("状态文件里的 pid 不合法（%d）。先核对端口归属，再手工删 %s" % (pid, STATE_FILE))
    cmd, alive = _pid_cmdline(pid)
    verdict = pid_verdict(cmd, st.get("repo"))
    action = stop_action(verdict, alive, args.force)
    if action == "refuse":
        die("读不到 pid=%s 的命令行（PowerShell 缺失、被挡、超时），而该进程还在，"
            "拒绝杀进程：重启后 pid 会被复用，开枪会动到宿主的进程。"
            "先核对端口归属，确认是沙箱服务再带 --force 重跑。" % pid)
    state_file = root / STATE_FILE
    if action == "kill":
        if verdict is None:
            log("读不到 pid 的命令行，按 --force 的明确要求停止")
        if _kill_pid(pid, args.force):
            state_file.unlink(missing_ok=True)
            log(f"已停止 pid={pid}")
        else:
            # 那句话以前对两个平台都讲「重跑会补发 SIGKILL」：Windows 的 taskkill 本来就带 /F，
            # --force 在 Windows 不改变任何行为，照着提示做的人只会白跑一次（终检 sweep 第 4 条）。
            nxt = ("POSIX 带 --force 重跑会补发 SIGKILL；Windows 的 taskkill 已经是强杀，"
                   "重跑只是再发一次同样的命令，得去系统里查这个 pid 为什么不退"
                   if os.name != "nt" else
                   "Windows 这条腿已经是 taskkill /T /F；它还不退就去看该 pid 的归属，"
                   "--force 在这边不改变行为")
            log(f"pid={pid} 没确认退出（它可能抓住了 SIGTERM 又没收尾，也可能不归本机用户）。"
                "状态文件留着，端口大概率还被它占着。" + nxt)
    elif action == "gone":
        state_file.unlink(missing_ok=True)
        log(f"pid={pid} 的进程已不存在（服务已退出或中途崩了），只清理状态文件")
    else:
        state_file.unlink(missing_ok=True)
        log(f"pid={pid} 的命令行里没有 user_plugin_server.py，判定为 pid 复用，"
            "不杀该进程；状态文件已清理。若沙箱服务仍在，请手工核对端口后处理")


def _plugin_rows(payload):
    """把 /plugins 或 /plugin/status 的返回统一成 [(plugin_id, 状态摘要)]。

    /plugins        -> {"plugins": [ {...}, ... ], "message": str}   （query_service.py:887-890）
    /plugin/status  -> {"plugins": { "<id>": {...} }, "time": iso}   （query_service.py:833-836）
    这两种形状一个是 list、一个是 dict，早先的版本只处理了 list，导致 /plugin/status 一条都打不出来。
    """
    rows = []
    if not isinstance(payload, dict):
        return rows
    plugins = payload.get("plugins")
    if isinstance(plugins, list):
        for it in plugins:
            if isinstance(it, dict):
                pid = it.get("plugin_id") or it.get("id") or "?"
                pst = it.get("status") or it.get("state") or it.get("runtime_load_state") or "?"
                rows.append((str(pid), str(pst)))
    elif isinstance(plugins, dict):
        for pid, it in plugins.items():
            if isinstance(it, dict):
                pst = (it.get("status") or it.get("state")
                       or it.get("runtime_load_state") or "?")
            else:
                pst = it if isinstance(it, str) else "?"
            rows.append((str(pid), str(pst)))
    return rows


# 上游实际路由（plugin/server/routes/ 下的 @router.get）：
#   /plugins          plugins.py:42    插件列表
#   /plugin/status    plugins.py:35    逐插件运行状态（验证 autostart 用这条最直接）
#   /plugin/messages  messages.py:22   消息队列
# 早先这里探的是 /runs 和 /messages —— 两个 GET 都不能当探活路由：GET /runs（集合）405，
# 集合只有 POST（runs.py:35）；单个 run 虽有 GET /runs/{run_id}（runs.py:44），但要先有 run_id。
# /messages 根本没这个路径，会 404。看的人会以为是插件的问题。
# 每行的第二个字段是上游返回体里放列表的键。三条都实测过：
# /plugins 是 {plugins, message}，/plugin/status 是 {plugins, time}，/plugin/messages 是
# {messages, count, time}。计数只按这个键取，不再猜 items/data 这类不存在的外形。
STATUS_ROUTES = (
    ("/plugins", "plugins"),
    ("/plugin/status", "plugins"),
    ("/plugin/messages", "messages"),
)


def cmd_status(args):
    """打印运行状态。插件列表从 /plugins 与 /plugin/status 解析，失败也照实打印。"""
    root = Path(args.root).expanduser().resolve()
    st = load_state(root)
    if not st:
        die(f"未找到 {root / STATE_FILE}，请先 start 或 serve")

    port = st.get("port")
    code, body = http_get(port, "/health", timeout=3)
    info = {"sandbox": st, "health_http": code, "health_body": body}
    if code != 200:
        print()
        log("[提示] 服务无响应，可能已退出；用 stop 清理后重启")
    print(json.dumps(info, ensure_ascii=False, indent=2))

    for path, label in STATUS_ROUTES:
        c, b = http_get(port, path, timeout=5)
        n = "?"
        if isinstance(b, (list, dict)):
            items = b if isinstance(b, list) else (b.get(label) or [])
            n = len(items) if isinstance(items, (list, dict)) else "?"
        print(f"  {path} -> HTTP {c}  items={n}")
        for pid, pst in _plugin_rows(b)[:20]:
            print(f"      - {pid:<24} {pst}")


# ---------------------------------------------------------------- run（Run Protocol）
# 契约来源：plugin/server/routes/runs.py（读于 870bc5c，2026-12-02）
#   POST /runs                {plugin_id, entry_id, args} → {run_id, status, run_token?, expires_at?}
#   GET  /runs/{run_id}       → RunRecord（status ∈ queued/running/succeeded/failed/canceled/
#                               timeout/cancel_requested）
#   GET  /runs/{run_id}/export?after=&limit= → {items: [...], next_after}
#   POST /runs/{run_id}/cancel {reason}      → RunRecord
# 鉴权：三条变更路由走 mutation_router（PluginPageMutationGuardedRoute）。无 Origin 的本机调用
# 走兼容通路，不需要 X-CSRF-Token；带上 Origin 反而要 token。
RUN_EVENT_SCHEMA = "neko-sandbox/run-event@1"
RUN_TERMINAL = frozenset({"succeeded", "failed", "canceled", "timeout"})
RUN_STATUSES = frozenset({"queued", "running", "succeeded", "failed", "canceled",
                          "timeout", "cancel_requested"})
# 五类归因，退出码互不相同；前端按码分流，不靠读字符串。
EXIT_ATTRIBUTION = {
    "plugin": 10,       # 插件代码缺陷
    "dependency": 11,   # 依赖缺失
    "platform": 12,     # 平台限制（宿主拒绝的能力）
    "sandbox": 13,      # 沙箱或环境配置错
    "version": 14,      # 宿主接口版本不符
}
EXIT_TIMEOUT = 16       # 没跑完就收手（客户端超时后已 cancel，或宿主侧取消）；不是第六类归因
EXIT_CONFIRM = 20       # 试运行保护要求先确认（还没执行）
RUN_MARKER = "sandbox-run.json"
RUN_KEEP_DAYS = 7


def _utc_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _short(text, n=160):
    s = str(text or "").replace("\r", " ").replace("\n", " ").strip()
    return s if len(s) <= n else s[:n] + "…"


class _EventLog:
    """--json 的事件出口：一次一步，一行一个 JSON，不带任何 UI。

    第一条事件与 run 事件带 repro（宿主版本 / 插件版本 / 两边 commit），其余事件省略，
    免得每行都重复同一段。人读模式下同样一行，前缀 [sandbox]，不打 JSON。
    """

    def __init__(self, enabled: bool):
        self.enabled = bool(enabled)
        self.repro = None
        self._first = True
        self.lines = []

    def emit(self, step, status, *, duration_ms=None, http_status=None, attribution=None,
             exit_code=None, log_path=None, detail=None, data=None, repro=False):
        carry = self.repro is not None and (repro or self._first or step == "run")
        if self.enabled:
            ev = {"schema": RUN_EVENT_SCHEMA, "ts": _utc_now(), "step": step, "status": status}
            if duration_ms is not None:
                ev["duration_ms"] = int(duration_ms)
            if http_status is not None:
                ev["http_status"] = int(http_status)
            if attribution:
                ev["attribution"] = attribution
            if exit_code is not None:
                ev["exit_code"] = int(exit_code)
            if log_path:
                ev["log_path"] = str(log_path)
            if detail:
                ev["detail"] = _short(detail, 500)
            if data is not None:
                ev["data"] = data
            if carry:
                ev["repro"] = self.repro
            line = json.dumps(ev, ensure_ascii=False)
            self.lines.append(line)
            print(line, flush=True)
        else:
            bits = [step, status]
            if detail:
                bits.append(_short(detail, 200))
            if attribution:
                bits.append(f"归因={attribution}")
            if exit_code is not None:
                bits.append(f"exit={exit_code}")
            if log_path and status in ("ok", "fail"):
                bits.append(str(log_path))
            log(" · ".join(bits))
        self._first = False


def _git_short(path: Path):
    """取某个目录所属仓库的 commit 短哈希；不是 git 仓库或没有 git 就返回 None。"""
    if not path or not path.is_dir():
        return None
    if not (path / ".git").exists() and not _git_toplevel(path):
        return None
    try:
        r = subprocess.run(["git", "-C", str(path), "rev-parse", "--short", "HEAD"],
                           capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return None
    return (r.stdout or "").strip() or None


def _git_toplevel(path: Path):
    try:
        r = subprocess.run(["git", "-C", str(path), "rev-parse", "--show-toplevel"],
                           capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return None
    return (r.stdout or "").strip() or None


def _read_const(path: Path, name: str):
    """从源码里读一个字符串常量，不 import 宿主（import 会拉起整条依赖链）。"""
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    m = re.search(rf"(?m)^\s*{re.escape(name)}\s*=\s*[\"']([^\"']+)[\"']", text)
    return m.group(1) if m else None


def collect_repro(repo: Path, plugin_id: str) -> dict:
    """复现信息：宿主版本 / SDK / commit，插件版本 / commit。

    版本从源码文本里读（`config/application.py: APP_VERSION`、`plugin/sdk/shared/constants.py:
    SDK_VERSION`、插件的 `plugin.toml: [plugin].version`）。读不到就写 None 并给 reason，
    不猜一个数字。
    """
    plugin_dir = repo / "plugin" / "plugins" / plugin_id
    plugin_version = None
    if (plugin_dir / "plugin.toml").is_file():
        plugin_version = toml_section_value(
            (plugin_dir / "plugin.toml").read_text(encoding="utf-8", errors="replace"),
            "plugin", "version")
    host_commit = _git_short(repo)
    plugin_commit = _git_short(plugin_dir) if plugin_dir.is_dir() else None
    return {
        "host": {
            "name": "N.E.K.O",
            "version": _read_const(repo / "config" / "application.py", "APP_VERSION"),
            "sdk": _read_const(repo / "plugin" / "sdk" / "shared" / "constants.py", "SDK_VERSION"),
            "commit": host_commit,
            "repo": str(repo),
        },
        "plugin": {
            "id": plugin_id,
            "version": plugin_version,
            "commit": plugin_commit,
            "dir": str(plugin_dir),
            # 插件目录与宿主仓库同属一个 checkout 时，两边 commit 相同是事实，不是 bug
            "same_checkout": bool(host_commit and plugin_commit == host_commit),
        },
    }


# 入口会真执行插件代码。这三类能力一旦出现在入口代码里，先让人看一眼再放行。
# 权限 id 来自宿主 plugin/sdk/shared/permissions/catalog.py（读于 870bc5c，2026-12-02）。
RISKY_CAPS = {
    "system.fs:write": "写盘",
    "system.network:connect": "联网",
    "system.network:listen": "监听端口",
    "system.process:spawn": "起进程",
}


def guard_risks(report) -> list:
    """从 capability_analysis 的报告里挑出风险面，返回人类可读的标签（去重保序）。"""
    if not isinstance(report, dict):
        return []
    perms = report.get("permissions")
    found = set()
    if isinstance(perms, dict):
        for pid, item in perms.items():
            if pid in RISKY_CAPS and isinstance(item, dict):
                # declared-only 也算：作者自己声明了要用，就该让人看见
                if item.get("declared") or item.get("findings"):
                    found.add(RISKY_CAPS[pid])
    return [RISKY_CAPS[k] for k in RISKY_CAPS if RISKY_CAPS[k] in found]


# 盲区列表最多保留多少条给前端展示；截断前的总数另给 count，是否截断另给 truncated。
GUARD_BLIND_LIMIT = 20


# 宿主 capability_analysis 的 not_analyzed / warnings reason → 可读标签。
# reason 来自宿主 plugin/core/capability_analysis.py：_skipped_parts（vendor/skipped_dir/
# non_python/test_source/budget_exceeded/unreadable）与读取警告（source_too_large/
# source_unreadable/analysis_failed）。
_BLIND_REASON_LABELS = {
    "non_python": "非 .py 文件",
    "test_source": "测试文件",
    "budget_exceeded": "超出扫描预算",
    "unreadable": "目录不可读",
    "source_unreadable": "源码不可读",
    "source_too_large": "源码过大",
    "analysis_failed": "分析失败",
}
_BLIND_DIR_NAMES = ("vendor", "node_modules", ".venv", "venv")


def _blind_item_path(item) -> str:
    """从 capability_analysis 的盲区条目里取路径：条目可能是字符串，也可能是带 file/path 的 dict。"""
    if isinstance(item, str):
        return item.strip()
    if isinstance(item, dict):
        for key in ("path", "file", "relpath", "rel_path", "file_path", "filepath", "name", "source"):
            val = item.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return ""


def _blind_item_reason(item) -> str:
    """条目的原因：宿主 not_analyzed 行带 reason（vendor/skipped_dir/non_python/test_source/…）。"""
    if isinstance(item, dict):
        for key in ("reason", "code"):
            val = item.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return ""


def _blind_item_omitted(item) -> int:
    """宿主每类盲区最多列 20 条，超出时追加一行 {reason, file: null, omitted: N}。"""
    if isinstance(item, dict):
        n = item.get("omitted")
        if isinstance(n, int) and not isinstance(n, bool) and n > 0:
            return n
    return 0


def _blind_path_text(raw: str) -> str:
    p = str(raw or "").replace("\\", "/").strip()
    while p.startswith("./"):
        p = p[2:]
    return _short(p, 200)


def _blind_label(raw: str, kind: str, reason: str = "") -> str:
    """盲区条目的可读标签：优先按宿主 reason，其次按路径（vendor/、node_modules/、.venv/、venv/、非 .py 文件）。"""
    p = str(raw or "").replace("\\", "/")
    parts = [x for x in p.split("/") if x]
    r = str(reason or "").strip()
    if r == "vendor":
        return "vendor/"
    if r == "skipped_dir":
        return (parts[-1] + "/") if parts else "跳过的目录"
    if r in _BLIND_REASON_LABELS:
        return _BLIND_REASON_LABELS[r]
    for name in _BLIND_DIR_NAMES:
        if name in parts:
            return name + "/"
    ext = os.path.splitext(parts[-1])[1].lower() if parts else ""
    if ext and ext not in (".py", ".pyi"):
        return "非 .py 文件"
    return "盲区文件" if kind == "blind_spot_files" else "未分析文件"


def _guard_blind_list(report, key: str, limit: int = GUARD_BLIND_LIMIT) -> dict:
    """把一个盲区列表（blind_spot_files / not_analyzed）整理成截断后的条目 + 总数 + 标签。

    宿主条目形状：blind_spot_files 为 {file, count, types, high_risk}；not_analyzed 为
    {type, file, line, reason}。每类盲区超过 20 条时宿主追加 {reason, file: null, omitted: N}，
    budget_exceeded/unreadable 也是 file=None 行。没有路径的行不放进 items（items 只列真实
    路径），但 omitted 计入截断前总数并置 truncated=True，原因/省略数保留在 notes 里。
    """
    raw = report.get(key) if isinstance(report, dict) else None
    rows = []       # [(path, reason)]
    notes_raw = []  # [(reason, omitted)]
    if isinstance(raw, (list, tuple)):
        for item in raw:
            p = _blind_item_path(item)
            if p:
                rows.append((p, _blind_item_reason(item)))
                continue
            n = _blind_item_omitted(item)
            r = _blind_item_reason(item)
            if n or r:
                notes_raw.append((r, n))
    elif isinstance(raw, dict):
        for p in raw:
            if isinstance(p, str) and p.strip():
                rows.append((p.strip(), ""))
    items = [{"path": _blind_path_text(p), "label": _blind_label(p, key, r),
              "reason": r or None} for p, r in rows[:limit]]
    labels = []
    for p, r in rows:
        lb = _blind_label(p, key, r)
        if lb not in labels and len(labels) < 12:
            labels.append(lb)
    omitted = 0
    notes = []
    for r, n in notes_raw[:limit]:
        omitted += n
        lb = _blind_label("", key, r)
        if lb not in labels and len(labels) < 12:
            labels.append(lb)
        notes.append({"list": key, "reason": r or None, "label": lb, "omitted": n})
    for _r, n in notes_raw[limit:]:
        omitted += n
    return {"items": items, "count": len(rows) + omitted,
            "truncated": len(rows) > limit or omitted > 0,
            "omitted": omitted, "notes": notes, "labels": labels}


def _scan_warning_codes(report) -> list:
    """宿主报告 warnings 里的告警码（budget_exceeded / source_too_large / …），去重保序。"""
    raw = report.get("warnings") if isinstance(report, dict) else None
    codes = []
    if isinstance(raw, (list, tuple)):
        for item in raw:
            code = item.get("code") if isinstance(item, dict) else item
            if isinstance(code, str) and code.strip() and code.strip() not in codes:
                codes.append(code.strip())
    return codes


def _scan_status_error(report) -> str:
    """报告 status 不是 completed 时给出降级原因；completed 返回空串。

    宿主 analyze_capabilities 的 status 只有 completed / partial / unavailable：
    partial 表示预算耗尽或有文件没读成，unavailable 表示没有可分析的 .py 源码。
    这两种都不能当作「扫完了、没风险」放行。
    """
    raw = report.get("status") if isinstance(report, dict) else None
    status = raw.strip() if isinstance(raw, str) and raw.strip() else ""
    if status == "completed":
        return ""
    codes = _scan_warning_codes(report)
    tail = ("：" + "、".join(codes)) if codes else ""
    if status == "partial":
        return f"能力扫描未完成（status=partial，部分内容未分析{tail}）"
    if status == "unavailable":
        return f"能力扫描不可用（status=unavailable，没有可分析的 .py 文件{tail}）"
    return f"能力扫描报告 status 不是 completed（status={status or '缺失'}{tail}）"


def guard_assessment(report, scan_err=None):
    """把能力扫描结果整理成 guard 事件 data：风险标签 + 没分析到的盲区。

    只有 report 是 dict、status == "completed" 且 scan_err 为空才算 scanned=True。
    扫描失败（scan_err 非空、report 不是 dict，或 status 为 partial/unavailable/缺失）
    绝不当作「无风险」：scanned=False，scan_error 写明原因，调用方必须要求 --yes。
    返回 (risks, data)；data 的形状对所有 guard 分支（ok/warn/confirm_required/skip）一致。
    """
    limit = GUARD_BLIND_LIMIT
    has_report = isinstance(report, dict)
    scan_status = None
    warnings = []
    if has_report:
        raw_status = report.get("status")
        scan_status = raw_status.strip() if isinstance(raw_status, str) and raw_status.strip() else None
        warnings = _scan_warning_codes(report)
    if scan_err:
        error = str(scan_err)
    elif not has_report:
        error = "能力扫描没有返回报告"
    else:
        error = _scan_status_error(report)
    scanned = has_report and not error
    if has_report:
        risks = guard_risks(report)
        bsf = _guard_blind_list(report, "blind_spot_files", limit)
        na = _guard_blind_list(report, "not_analyzed", limit)
        fa = report.get("files_analyzed")
        files_analyzed = fa if isinstance(fa, int) and not isinstance(fa, bool) else None
        labels = []
        for lb in bsf["labels"] + na["labels"]:
            if lb not in labels:
                labels.append(lb)
        notes = (bsf["notes"] + na["notes"])[:limit]
        data = {
            "risks": risks,
            "scanned": scanned,
            "scan_status": scan_status,
            "scan_error": None if scanned else error,
            "scan_warnings": warnings,
            "blind_spot_files": bsf["items"],
            "not_analyzed": na["items"],
            "files_analyzed": files_analyzed,
            "blind_spots": {
                "available": True,
                "limit": limit,
                "blind_spot_files_count": bsf["count"],
                "blind_spot_files_truncated": bsf["truncated"],
                "blind_spot_files_omitted": bsf["omitted"],
                "not_analyzed_count": na["count"],
                "not_analyzed_truncated": na["truncated"],
                "not_analyzed_omitted": na["omitted"],
                "labels": labels,
                "notes": notes,
            },
        }
        return risks, data
    data = {
        "risks": [],
        "scanned": False,
        "scan_status": None,
        "scan_error": error,
        "scan_warnings": [],
        "blind_spot_files": [],
        "not_analyzed": [],
        "files_analyzed": None,
        "blind_spots": {
            "available": False,
            "limit": limit,
            "blind_spot_files_count": 0,
            "blind_spot_files_truncated": False,
            "blind_spot_files_omitted": 0,
            "not_analyzed_count": 0,
            "not_analyzed_truncated": False,
            "not_analyzed_omitted": 0,
            "labels": [],
            "notes": [],
        },
    }
    return [], data


def _guard_blind_hint(data: dict) -> str:
    """guard ok 的说明尾巴：有盲区时明说结论只覆盖已分析部分。"""
    bs = data.get("blind_spots") if isinstance(data, dict) else None
    if not isinstance(bs, dict):
        return ""
    total = int(bs.get("blind_spot_files_count") or 0) + int(bs.get("not_analyzed_count") or 0)
    if not total:
        return ""
    labels = "、".join(bs.get("labels") or [])
    tail = f"（{labels}）" if labels else ""
    return f"；另有 {total} 个文件在盲区/未分析{tail}，扫描结论只覆盖已分析部分"


_SCAN_CODE = (
    "import json,sys\n"
    "sys.path.insert(0, sys.argv[1])\n"
    "from pathlib import Path\n"
    "from plugin.core.capability_analysis import analyze_capabilities\n"
    "rep = analyze_capabilities(Path(sys.argv[2]))\n"
    "print(json.dumps({k: rep.get(k) for k in "
    "('status','warnings','permissions','blind_spot_files','not_analyzed','files_analyzed')},"
    " ensure_ascii=False))\n"
)


def scan_capabilities(root: Path, repo: Path, py: Path, plugin_dir: Path, timeout: float = 120.0):
    """用宿主自己的 capability_analysis 扫插件（子进程：python -I + 临时 cwd + 超时强杀）。

    返回 (report 或 None, 失败原因)。导入失败不算「无风险」——调用方要按「扫不了」处理。
    """
    env = _server_env(root, argparse.Namespace(port_resolved=1, isolate_home=True,
                                               plugin_startup_timeout=60.0), quiet=True)
    try:
        r = subprocess.run([str(py), "-I", "-c", _SCAN_CODE, str(repo), str(plugin_dir)],
                           cwd=str(server_workdir(root)), env=env, capture_output=True,
                           timeout=timeout)
    except subprocess.TimeoutExpired:
        return None, f"能力扫描超过 {timeout:g}s，已强杀"
    except OSError as e:
        return None, f"能力扫描起不来：{type(e).__name__}: {e}"
    out = (r.stdout or b"").decode("utf-8", "replace").strip()
    if r.returncode != 0 or not out:
        err = (r.stderr or b"").decode("utf-8", "replace").strip().splitlines()
        return None, f"能力扫描退出码 {r.returncode}：{(err[-1] if err else '无输出')}"
    try:
        return json.loads(out.splitlines()[-1]), None
    except (ValueError, IndexError):
        return None, "能力扫描的输出不是 JSON"


def classify_run_failure(record, *, log_tail: str = "") -> tuple:
    """把一次没成功的 run 归到五类之一，返回 (归因, 原因标签)。

    只认宿主真实返回的 error.code / message，以及服务日志末段；认不出来时归「插件代码缺陷」
    ——那是最常见的一类，且不会被误表扬成「环境问题」。
    """
    rec = record if isinstance(record, dict) else {}
    err = rec.get("error") if isinstance(rec.get("error"), dict) else {}
    code = str(err.get("code") or "").upper()
    msg = str(err.get("message") or "")
    status = str(rec.get("status") or "")
    if status == "canceled" or code in {"CANCELED", "CANCELLED", "CANCELLED_BY_USER"}:
        return "plugin", "canceled"
    if code in {"TIMEOUT", "DEADLINE_EXCEEDED", "OPERATION_TIMEOUT"}:
        return "plugin", "host_timeout"
    if code == "DEPENDENCY_MISSING" or "ModuleNotFoundError" in msg or "ModuleNotFoundError" in log_tail:
        return "dependency", code or "import_error"
    if code in {"PLUGIN_PERMISSION_DENIED", "NOT_IMPLEMENTED", "FORBIDDEN"}:
        return "platform", code
    if code in {"PLUGIN_NOT_RUNNING", "PLUGIN_CRASHED", "NOT_READY"}:
        return "sandbox", code
    if code in {"PLUGIN_NOT_FOUND", "NOT_FOUND", "VALIDATION_ERROR", "INVALID_RESPONSE"}:
        return "plugin", code
    return "plugin", code or "plugin_error"


def _err_brief(body, n=200) -> str:
    if isinstance(body, dict):
        detail = body.get("detail") or body.get("error") or body.get("message")
        if isinstance(detail, dict):
            detail = detail.get("detail") or detail.get("message") or detail
        return _short(f"{body.get('error_code') or ''} {detail or body}".strip(), n)
    return _short(body, n)


def export_summary(items, limit: int = 8) -> dict:
    """给前端看的 export 摘要：条数、标签、以及 trigger_response 的正文（截断）。"""
    rows = []
    result = None
    for it in (items or [])[:limit]:
        if not isinstance(it, dict):
            continue
        row = {k: it.get(k) for k in ("export_item_id", "type", "category", "label")}
        payload = it.get("json") if isinstance(it.get("json"), dict) else None
        if payload is not None:
            row["json_keys"] = sorted(payload.keys())[:12]
            if it.get("label") == "trigger_response" or result is None:
                result = payload
        if it.get("text"):
            row["text_len"] = len(it["text"])
        rows.append(row)
    summary = {"count": len(items or []), "items": rows}
    if result is not None:
        raw = json.dumps(result, ensure_ascii=False)
        summary["result"] = result if len(raw) <= 2000 else {"truncated": True, "preview": raw[:2000]}
        summary["result_truncated"] = len(raw) > 2000
    return summary


def _run_result(exit_code, attribution, reason, http_seen, *, record=None, items=None,
                detail="", canceled=False):
    return {"exit": int(exit_code), "attribution": attribution, "reason": reason,
            "http": dict(http_seen), "record": record or {}, "items": items or [],
            "detail": detail, "canceled": bool(canceled)}


def run_over_http(*, port: int, plugin_id: str, entry: str, run_args=None, timeout: float = 60.0,
                  poll: float = 0.5, now=time.monotonic, sleep=time.sleep, http=http_json,
                  cancel_wait: float = 5.0):
    """POST /runs → 轮询 GET /runs/{id} → GET /runs/{id}/export；超时就 cancel 再收手。

    返回 dict（exit / attribution / reason / http / record / items / detail / canceled）。
    只打 127.0.0.1（http 默认就是本地回环）。每一步的 HTTP 状态都留在 http 里，
    事件行要原样带给前端。
    """
    http_seen = {}
    t0 = now()
    status, body = http(port, "POST", "/runs",
                        {"plugin_id": plugin_id, "entry_id": entry,
                         "args": dict(run_args or {})},
                        timeout=max(5.0, min(30.0, float(timeout))))
    http_seen["create"] = status
    if status is None:
        return _run_result(EXIT_ATTRIBUTION["sandbox"], "sandbox", "host_unreachable",
                           http_seen, detail=f"连不上宿主：{body}")
    if status in (401, 403):
        # 403 是 CSRF/origin 拒绝。本脚本不发 Origin，走到这里说明宿主策略被改过，
        # 或者中间有代理塞了头——归环境配置错，不归插件。
        return _run_result(EXIT_ATTRIBUTION["sandbox"], "sandbox", "auth", http_seen,
                           detail=f"HTTP {status}：{_err_brief(body)}")
    if status in (404, 405):
        return _run_result(EXIT_ATTRIBUTION["version"], "version", "runs_route_missing",
                           http_seen, detail=f"HTTP {status}：POST /runs 不存在或不允许")
    if status == 422:
        return _run_result(EXIT_ATTRIBUTION["version"], "version", "schema_mismatch",
                           http_seen, detail=f"HTTP 422：请求体与宿主字段对不上（{_err_brief(body)}）")
    if status != 200:
        return _run_result(EXIT_ATTRIBUTION["sandbox"], "sandbox", f"create_http_{status}",
                           http_seen, detail=f"HTTP {status}：{_err_brief(body)}")
    run_id = body.get("run_id") if isinstance(body, dict) else None
    if not run_id:
        return _run_result(EXIT_ATTRIBUTION["version"], "version", "run_id_missing",
                           http_seen, detail=f"创建 run 的返回里没有 run_id：{_short(body)}")

    deadline = t0 + float(timeout)
    record = {}
    errors = 0
    while True:
        st, rec = http(port, "GET", f"/runs/{run_id}",
                       timeout=max(2.0, min(10.0, float(timeout))))
        http_seen["get"] = st
        if st == 404:
            return _run_result(EXIT_ATTRIBUTION["version"], "version", "run_route_missing",
                               http_seen, record=record,
                               detail="run 刚创建就查不到；GET /runs/{run_id} 路由或字段与预期不符")
        if st == 200 and isinstance(rec, dict):
            errors = 0
            record = rec
            state = str(rec.get("status") or "")
            if state not in RUN_STATUSES:
                return _run_result(EXIT_ATTRIBUTION["version"], "version", "unknown_status",
                                   http_seen, record=record,
                                   detail=f"未识别的 run 状态：{_short(state)}")
            if state in RUN_TERMINAL:
                break
        elif st is not None and st >= 500:
            errors += 1
            if errors >= 3:
                return _run_result(EXIT_ATTRIBUTION["sandbox"], "sandbox", f"get_http_{st}",
                                   http_seen, record=record,
                                   detail=f"连查 3 次都是 HTTP {st}：{_err_brief(rec)}")
        if now() >= deadline:
            return _cancel_after_timeout(port, run_id, timeout, http, http_seen, record,
                                         now=now, sleep=sleep, cancel_wait=cancel_wait)
        sleep(poll)

    item_status, items_body = http(port, "GET", f"/runs/{run_id}/export?limit=200",
                                   timeout=max(5.0, min(30.0, float(timeout))))
    http_seen["export"] = item_status
    items = items_body.get("items") if isinstance(items_body, dict) else None
    if item_status in (404, 405):
        return _run_result(EXIT_ATTRIBUTION["version"], "version", "export_route_missing",
                           http_seen, record=record,
                           detail=f"HTTP {item_status}：GET /runs/{{id}}/export 不存在或不允许")
    if item_status != 200 or not isinstance(items, list):
        return _run_result(EXIT_ATTRIBUTION["sandbox"], "sandbox",
                           f"export_http_{item_status}", http_seen, record=record,
                           detail=f"取 export 失败：{_err_brief(items_body)}")

    state = str(record.get("status") or "")
    if state == "succeeded":
        return _run_result(0, None, "succeeded", http_seen, record=record, items=items)
    if state in ("canceled", "timeout"):
        # 宿主侧取消/超时：不是我们掐的，也不算插件代码错。16 只表示「没跑完」。
        attribution, reason = classify_run_failure(record)
        return _run_result(EXIT_TIMEOUT, attribution, reason, http_seen, record=record,
                           items=items, canceled=(state == "canceled"),
                           detail=f"run 状态 {state}：{_err_brief(record.get('error'))}")
    attribution, reason = classify_run_failure(record, log_tail="")
    return _run_result(EXIT_ATTRIBUTION[attribution], attribution, reason, http_seen,
                       record=record, items=items,
                       detail=f"run 状态 {state}：{_err_brief(record.get('error'))}")


def _cancel_after_timeout(port, run_id, timeout, http, http_seen, record, *, now, sleep,
                          cancel_wait=5.0):
    """客户端超时：POST cancel，再给宿主 5s 收尾，然后退出（不再等它）。"""
    st, body = http(port, "POST", f"/runs/{run_id}/cancel",
                    {"reason": f"sandbox run --timeout {timeout:g}s"},
                    timeout=max(5.0, min(30.0, float(timeout))))
    http_seen["cancel"] = st
    if st in (404, 405):
        return _run_result(EXIT_ATTRIBUTION["version"], "version", "cancel_route_missing",
                           http_seen, record=record, canceled=True,
                           detail=f"HTTP {st}：POST /runs/{{id}}/cancel 不存在或不允许")
    final = record
    deadline = now() + float(cancel_wait)
    while now() < deadline:
        s2, b2 = http(port, "GET", f"/runs/{run_id}", timeout=5.0)
        http_seen["get"] = s2
        if s2 == 200 and isinstance(b2, dict) and str(b2.get("status")) in RUN_TERMINAL:
            final = b2
            break
        sleep(0.2)
    return _run_result(EXIT_TIMEOUT, "plugin", "client_timeout", http_seen, record=final,
                       canceled=True,
                       detail=f"{timeout:g}s 内未到终态，已请求取消（HTTP {st}）")


def write_run_artifacts(root: Path, run_id: str, payload: dict) -> Path:
    """一次 run 一个目录：<ROOT>/runs/<run_id>/，放 meta / record / export。

    落在这里而不是工坊目录：沙箱根可以整个删掉，产物不该混进别人的工作区。
    目录里写一个 marker，清理时只认带 marker 的一级子目录。
    """
    base = root / "runs"
    base.mkdir(parents=True, exist_ok=True)
    d = base / run_id
    d.mkdir(parents=True, exist_ok=True)
    marker = d / RUN_MARKER
    if not marker.is_file():
        marker.write_text(json.dumps({"schema": RUN_EVENT_SCHEMA,
                                      "created_at": time.time(),
                                      "keep": False}, ensure_ascii=False), encoding="utf-8")
    (d / "meta.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                                 encoding="utf-8")
    if isinstance(payload.get("record"), dict):
        (d / "record.json").write_text(json.dumps(payload["record"], ensure_ascii=False, indent=2),
                                       encoding="utf-8")
    if isinstance(payload.get("items"), list):
        (d / "export.json").write_text(json.dumps(payload["items"], ensure_ascii=False, indent=2),
                                       encoding="utf-8")
    return d


def cleanup_run_dirs(root: Path, keep_days: float = RUN_KEEP_DAYS, *, keep: str | None = None,
                     now: float | None = None) -> list:
    """删掉 <ROOT>/runs 下超过保留期、且带 marker 的一级子目录。

    三条防线，缺一不可：只看一级子目录、只删带 marker 的、路径必须仍在该 base 之下。
    清理永远不碰 `runs` 之外的东西；`--keep` 指定的这次 run 不动。
    """
    base = root / "runs"
    removed = []
    if not base.is_dir():
        return removed
    cur = time.time() if now is None else float(now)
    cutoff = cur - max(0.0, float(keep_days)) * 86400
    base_res = base.resolve()
    for child in sorted(base.iterdir()):
        if not child.is_dir() or child.name == keep:
            continue
        try:
            if child.resolve().parent != base_res:
                continue
            marker = child / RUN_MARKER
            if not marker.is_file():
                continue
            meta = json.loads(marker.read_text(encoding="utf-8"))
            if meta.get("keep"):
                continue
            created = float(meta.get("created_at") or child.stat().st_mtime)
        except (OSError, ValueError, TypeError):
            continue
        if created >= cutoff:
            continue
        try:
            shutil.rmtree(child)
            removed.append(child.name)
        except OSError as e:
            log(f"[WARN] 清理 {child.name} 失败：{type(e).__name__}: {e}")
    return removed


def _health(port: int, timeout: float = 3.0):
    code, body = http_get(port, "/health", timeout=timeout)
    return code


def _ensure_server(root: Path, repo: Path, py: Path, *, port: int, timeout: float,
                   plugin_startup_timeout: float, isolate_home: bool = True):
    """复用已经在跑的服务，没有就起一个。返回 (port, log_path, 是否新起)。"""
    st = None
    state_file = root / STATE_FILE
    if state_file.is_file():
        try:
            st = json.loads(state_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            st = None
    if st and st.get("port") and _health(int(st["port"])) == 200:
        return int(st["port"]), st.get("log"), False

    # 上一次的服务可能已经崩了，端口也许被别人占了；先挑一个空的，别硬顶。
    want_port = pick_port("127.0.0.1", port)
    args = argparse.Namespace(port_resolved=want_port, isolate_home=isolate_home,
                              plugin_startup_timeout=plugin_startup_timeout)
    env = _server_env(root, args)
    log_file = root / "logs" / f"server-{time.strftime('%Y%m%d-%H%M%S')}.log"
    log_file.parent.mkdir(parents=True, exist_ok=True)
    fh = open(log_file, "w", encoding="utf-8", errors="replace")
    proc = _launch_server(root, repo, py, env, fh, detached=True)
    save_state(root, {"pid": proc.pid, "port": want_port, "root": str(root), "repo": str(repo),
                      "log": str(log_file), "mode": "start",
                      "started_at": time.strftime("%Y-%m-%d %H:%M:%S")})
    status = _wait_health_soft(proc, want_port, log_file, timeout)
    fh.close()
    if status != 200:
        # 起不来就收掉，别留一个占着端口的半死进程；状态文件也删掉，
        # 否则下一次 stop/status 会拿一个已经没用的 pid 说事。
        try:
            if os.name == "nt":
                subprocess.call(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                proc.terminate()
        except OSError:
            pass
        try:
            (root / STATE_FILE).unlink(missing_ok=True)
        except OSError:
            pass
        return None, str(log_file), True
    return want_port, str(log_file), True


def _wait_health_soft(proc, port, log_file, timeout):
    """等 /health，但不在没起来时直接 die —— run 要把失败归因写进事件。

    进程已经退出时立刻返回：早先只在循环开头查一次 poll()，而连接被拒的那次
    http_get 要等到超时，于是「宿主秒退」也要白等两三秒才归因。
    """
    deadline = time.time() + timeout
    status = None
    while time.time() < deadline:
        if proc is not None and proc.poll() is not None:
            return None
        status, _ = http_get(port, "/health", timeout=1.5)
        if status == 200:
            return 200
        if proc is not None and proc.poll() is not None:
            return None
        time.sleep(0.5)
    return status


def _log_tail(path, n=40) -> str:
    if not path:
        return ""
    try:
        lines = Path(path).read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return ""
    return "\n".join(lines[-n:])


def _plugin_state(port: int, plugin_id: str):
    """查 /plugin/status（dict）与 /plugins（list）两处，返回插件状态字符串或 None。"""
    for path in ("/plugin/status", "/plugins"):
        code, body = http_get(port, path, timeout=5)
        if code != 200:
            continue
        for pid, state in _plugin_rows(body):
            if pid == plugin_id:
                return state
    return None


def cmd_run(args):
    """真调一次入口：能力扫描/试运行保护 → dry_load → 起宿主 → POST /runs → 轮询 → export。

    默认开启「试运行保护」：入口代码涉及写盘 / 联网 / 起进程时，先只报告不动手
    （exit 20），前端亮红字确认后带 --yes 再来。它防手滑，防不了故意绕过——
    所以对外只说「试运行保护」，不说「安全」。

    试运行保护排在 dry_load 之前：dry_load 的真装载会执行插件顶层代码，确认之前
    一行插件代码都不能导入/执行；能力扫描只用宿主的 capability_analysis 做静态分析。
    """
    root = Path(args.root).expanduser().resolve()
    repo = repo_dir(root)
    py = Path(args.python).expanduser() if args.python else venv_python(root)
    if not py.is_file():
        py = Path(sys.executable)
    _JSON_MODE["on"] = bool(getattr(args, "json", False))
    ev = _EventLog(_JSON_MODE["on"])
    ev.repro = collect_repro(repo, args.plugin)
    t_all = time.monotonic()

    def step(name, fn, *, attribution="sandbox", detail=""):
        """跑一步、发一条事件；die() 的退出码照原样往上抛，事件里带归因。

        不吞 SystemExit：每一步的退出码就是整条命令的退出码，前端只看最后一条 run 事件。
        """
        _LAST_ERROR["msg"] = ""
        t0 = time.monotonic()
        try:
            out = fn()
        except SystemExit as e:
            code = int(e.code or 0)
            who = attribution
            ev.emit(name, "fail", duration_ms=(time.monotonic() - t0) * 1000,
                    attribution=who, exit_code=code,
                    detail=_LAST_ERROR["msg"] or detail)
            raise
        ev.emit(name, "ok", duration_ms=(time.monotonic() - t0) * 1000,
                attribution=None, detail=detail, data=out if isinstance(out, dict) else None)
        return out

    # 1) doctor —— 环境不全就别谈「插件跑不起来」
    def _doctor():
        checks = {}
        checks["python"] = sys.version.split()[0]
        checks["python_ok"] = sys.version_info >= (3, 10)
        checks["git"] = shutil.which("git")
        checks["uv"] = shutil.which("uv")
        checks["interpreter"] = str(py)
        checks["venv"] = py != Path(sys.executable)
        checks["repo"] = str(repo)
        checks["repo_ok"] = (repo / "plugin" / "user_plugin_server.py").is_file()
        return checks

    doctor = step("doctor", _doctor)
    if not doctor.get("repo_ok"):
        ev.emit("run", "fail", attribution="sandbox", exit_code=EXIT_ATTRIBUTION["sandbox"],
                detail=f"{repo} 下没有 plugin/user_plugin_server.py，先 prepare",
                duration_ms=(time.monotonic() - t_all) * 1000)
        return EXIT_ATTRIBUTION["sandbox"]

    plugin_dir = repo / "plugin" / "plugins" / args.plugin

    # 2) prepare —— 本次 run 的目录与插件在位
    def _prepare():
        (root / "runs").mkdir(parents=True, exist_ok=True)
        server_workdir(root)
        if not (plugin_dir / "plugin.toml").is_file():
            die(f"{plugin_dir} 不在位或没有 plugin.toml，先 plugin-add --src <插件目录>", 13)
        return {"plugin_dir": str(plugin_dir), "runs_dir": str(root / "runs")}

    try:
        step("prepare", _prepare)
    except SystemExit as e:
        ev.emit("run", "fail", attribution="sandbox", exit_code=int(e.code or 13),
                detail=_LAST_ERROR["msg"], duration_ms=(time.monotonic() - t_all) * 1000)
        return int(e.code or 13)

    # 3) install —— 宿主依赖是否真的装进了这个解释器
    def _install():
        r = subprocess.run([str(py), "-I", "-c", "import fastapi, uvicorn"],
                           cwd=str(server_workdir(root)), capture_output=True, timeout=120,
                           env=_server_env(root, argparse.Namespace(
                               port_resolved=1, isolate_home=True,
                               plugin_startup_timeout=60.0), quiet=True))
        if r.returncode != 0:
            tail = (r.stderr or b"").decode("utf-8", "replace").strip().splitlines()
            die(f"{py} 里 import fastapi/uvicorn 失败：{tail[-1] if tail else r.returncode}；"
                f"先跑 install", 11)
        return {"interpreter": str(py)}

    try:
        step("install", _install, attribution="dependency")
    except SystemExit as e:
        ev.emit("run", "fail", attribution="dependency", exit_code=int(e.code or 11),
                detail=_LAST_ERROR["msg"], duration_ms=(time.monotonic() - t_all) * 1000)
        return int(e.code or 11)

    # 4) guard —— 能力扫描 + 试运行保护。必须排在 dry_load 之前：dry_load 的真装载会
    #    import 插件（顶层代码立刻执行），确认之前一行插件代码都不能跑。
    #    scan_capabilities 只用宿主的 capability_analysis 做静态分析，不 import 插件。
    report, scan_err = scan_capabilities(root, repo, py, plugin_dir)
    risks, guard_data = guard_assessment(report, scan_err)
    if not guard_data["scanned"]:
        # 扫描失败 / status 为 partial、unavailable / 报告缺失：都不能当作「没风险」。
        reason = guard_data["scan_error"]
        risk_hint = ("；已扫描部分涉及：" + "、".join(guard_data["risks"])) if guard_data["risks"] else ""
        hint = "；未分析到的内容见 data" if guard_data["blind_spots"]["available"] else "；盲区未知"
        ev.emit("guard", "warn", attribution="sandbox", data=guard_data,
                detail=f"能力扫描没跑完：{reason}。按「扫不了」处理，不能当作没有风险{risk_hint}{hint}")
        if not args.yes:
            ev.emit("run", "confirm_required", attribution="sandbox", exit_code=EXIT_CONFIRM,
                    detail="试运行保护：能力扫描不可用或未完成，先确认再执行",
                    data=guard_data,
                    duration_ms=(time.monotonic() - t_all) * 1000)
            return EXIT_CONFIRM
        ev.emit("guard", "skip", data=guard_data,
                detail="已用 --yes 跳过确认（能力扫描没跑完，风险未知，不等于没有风险）")
    elif risks and not args.yes:
        ev.emit("guard", "confirm_required", detail="入口涉及：" + "、".join(risks),
                data=guard_data)
        ev.emit("run", "confirm_required", attribution=None, exit_code=EXIT_CONFIRM,
                detail="试运行保护：入口涉及 " + "、".join(risks) + "，确认后带 --yes 重跑",
                data=guard_data,
                duration_ms=(time.monotonic() - t_all) * 1000)
        return EXIT_CONFIRM
    elif risks and args.yes:
        ev.emit("guard", "skip", data=guard_data,
                detail="入口涉及：" + "、".join(risks) + "（已用 --yes 跳过确认）")
    else:
        ev.emit("guard", "ok", data=guard_data,
                detail="未发现写盘/联网/起进程" + _guard_blind_hint(guard_data))

    # 5) dry_load —— 装载不起来就没有「调入口」这回事（只在 guard 放行之后跑）
    dry_script = Path(__file__).resolve().parent / "dry_load.py"

    def _dry():
        if not dry_script.is_file():
            die(f"找不到 {dry_script}", 13)
        r = subprocess.run([sys.executable, str(dry_script), str(plugin_dir), "--root", str(root)],
                           capture_output=True, timeout=300)
        out = (r.stdout or b"").decode("utf-8", "replace")
        mode = next((ln for ln in out.splitlines() if "模式" in ln), "")
        if r.returncode == 0:
            return {"mode": _short(mode, 120)}
        dep = "ModuleNotFoundError" in out or "No module named" in out
        tail = " | ".join(out.strip().splitlines()[-6:])
        die("干装载失败：" + _short(tail, 400), EXIT_ATTRIBUTION["dependency" if dep else "plugin"])

    try:
        step("dry_load", _dry)
    except SystemExit as e:
        code = int(e.code or EXIT_ATTRIBUTION["plugin"])
        who = "dependency" if code == EXIT_ATTRIBUTION["dependency"] else "plugin"
        ev.emit("run", "fail", attribution=who, exit_code=code, detail=_LAST_ERROR["msg"],
                duration_ms=(time.monotonic() - t_all) * 1000)
        return code

    # 6) start —— 复用已在跑的服务，没有就起一个
    t_start = time.monotonic()
    port, log_path, fresh = _ensure_server(
        root, repo, py, port=args.port, timeout=args.start_timeout,
        plugin_startup_timeout=args.plugin_startup_timeout,
        isolate_home=not args.no_isolate_home)
    if port is None:
        tail = _log_tail(log_path)
        attribution = "dependency" if ("ModuleNotFoundError" in tail or "No module named" in tail) else "sandbox"
        ev.emit("start", "fail", duration_ms=(time.monotonic() - t_start) * 1000,
                attribution=attribution,
                exit_code=EXIT_ATTRIBUTION[attribution], log_path=log_path,
                detail="宿主没起来：" + _short(tail.splitlines()[-1] if tail else "无日志", 200))
        ev.emit("run", "fail", attribution=attribution, exit_code=EXIT_ATTRIBUTION[attribution],
                log_path=log_path, duration_ms=(time.monotonic() - t_all) * 1000)
        return EXIT_ATTRIBUTION[attribution]
    state = _plugin_state(port, args.plugin)
    ev.emit("start", "ok", duration_ms=(time.monotonic() - t_start) * 1000,
            http_status=200, log_path=log_path,
            detail=f"port={port} {'新起' if fresh else '复用'} · 插件状态={state or '未列出'}")
    if state is None or str(state).lower() in {"failed", "error", "stopped", "not_loaded"}:
        tail = _log_tail(log_path)
        attribution = "dependency" if ("ModuleNotFoundError" in tail or "No module named" in tail) else "plugin"
        ev.emit("run", "fail", attribution=attribution, exit_code=EXIT_ATTRIBUTION[attribution],
                log_path=log_path, http_status=200,
                detail=f"插件 {args.plugin} 在宿主里的状态是 {state or '未列出'}，入口调不通。"
                       f"先看 /plugin/status 与日志（坑 #6/#7）",
                duration_ms=(time.monotonic() - t_all) * 1000)
        return EXIT_ATTRIBUTION[attribution]

    # 7) run —— 真调
    t0 = time.monotonic()
    out = run_over_http(port=port, plugin_id=args.plugin, entry=args.entry,
                        run_args=args.args_parsed, timeout=args.timeout)
    dur = (time.monotonic() - t0) * 1000
    tail = _log_tail(log_path)
    # 宿主返回的 error.code 有时只说 PLUGIN_ERROR，真正的 ModuleNotFoundError 只在日志里。
    # 只看「插件代码缺陷」这一类要不要改判，别的归因（版本/鉴权/环境）不动。
    if out["exit"] not in (0, EXIT_TIMEOUT) and out.get("attribution") == "plugin":
        who, why = classify_run_failure(out.get("record"), log_tail=tail)
        if who != "plugin":
            out["attribution"] = who
            out["exit"] = EXIT_ATTRIBUTION[who]
            out["reason"] = why
    summary = export_summary(out.get("items"))
    run_id = (out.get("record") or {}).get("run_id") or f"no-run-{int(time.time())}"
    art = write_run_artifacts(root, str(run_id), {
        "schema": RUN_EVENT_SCHEMA, "created_at": _utc_now(),
        "request": {"plugin_id": args.plugin, "entry_id": args.entry,
                    "args": args.args_parsed, "timeout": args.timeout},
        "repro": ev.repro, "http": out.get("http"), "record": out.get("record"),
        "items": out.get("items"), "exit": out["exit"], "reason": out.get("reason"),
        "attribution": out.get("attribution"), "detail": out.get("detail"),
    })
    if args.keep:
        try:
            (art / RUN_MARKER).write_text(json.dumps(
                {"schema": RUN_EVENT_SCHEMA, "created_at": time.time(), "keep": True},
                ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass
    else:
        removed = cleanup_run_dirs(root, args.keep_days, keep=str(run_id))
        if removed:
            log(f"清理了 {len(removed)} 个超过 {args.keep_days:g} 天的 run 目录")
    ev.emit("run", "ok" if out["exit"] == 0 else "fail",
            duration_ms=dur, http_status=out["http"].get("export") or out["http"].get("create"),
            attribution=out.get("attribution"), exit_code=out["exit"], log_path=log_path,
            detail=out.get("detail") or out.get("reason"),
            data={"run_id": run_id, "status": (out.get("record") or {}).get("status"),
                  "reason": out.get("reason"), "http": out["http"], "export": summary,
                  "artifact_dir": str(art), "canceled": out.get("canceled", False),
                  "risks": risks,
                  "scanned": guard_data["scanned"],
                  "scan_status": guard_data["scan_status"],
                  "scan_error": guard_data["scan_error"],
                  "scan_warnings": guard_data["scan_warnings"],
                  "blind_spot_files": guard_data["blind_spot_files"],
                  "not_analyzed": guard_data["not_analyzed"],
                  "files_analyzed": guard_data["files_analyzed"],
                  "blind_spots": guard_data["blind_spots"]})
    return out["exit"]


# ---------------------------------------------------------------- main
def _symlink_cases(bad):
    """检查 classify_plugin_path 对四种安装形态的判断，返回实际跑掉的用例数。

    悬空软链是外部深审 A472 第 6 条：旧代码先问 is_dir()，悬空链接被当成「不存在」，
    清不掉。造不了符号链接的机器（Windows 无权限）跳过并说明，不算失败。
    """
    import tempfile
    td = Path(tempfile.mkdtemp(prefix="sb-symlink-"))
    n = 0
    try:
        (td / "gone").symlink_to(td / "missing")
        (td / "lnk").symlink_to(td, target_is_directory=True)
        (td / "tree").mkdir()
        cases = [("symlink", td / "gone"), ("symlink", td / "lnk"),
                 ("tree", td / "tree"), ("absent", td / "nothing")]
        for want, path in cases:
            got = classify_plugin_path(path)
            n += 1
            if got != want:
                bad.append("安装形态 %s 判成 %s（%s）" % (want, got, path.name))
    except OSError as e:
        print("  SKIP: 这台机器造不了符号链接（%s），形态判断 %d 例未跑" % (type(e).__name__, n))
    finally:
        shutil.rmtree(td, ignore_errors=True)
    return n


def _casefold_cases(bad):
    """大小写折叠平台上，add/rm 不许拿另一个插件的目录当自己的。

    判据来自终检工单 W01：旧行为是两条命令都退 0，而真装着的插件被 rmtree 掉。
    文件系统不区分大小写时用探测得到（造一个目录，再用另一种大小写问它在不在），
    不靠 os.name 猜——Wine、某些网络盘与 CI 容器的行为都不一样。
    """
    import contextlib
    import io
    import json
    import tempfile
    n = 0
    td = Path(tempfile.mkdtemp(prefix="sb-case-"))
    try:
        plugins = td / "repo" / "plugin" / "plugins"
        plugins.mkdir(parents=True)
        (plugins / "demo_plugin").mkdir()
        (plugins / "demo_plugin" / "work.txt").write_text("A 的工作内容\n", encoding="utf-8")
        folded = (plugins / "DEMO_PLUGIN").exists()
        n += 1
        name, clash = resolve_plugin_entry(str(plugins), "DEMO_PLUGIN")
        if folded:
            if not clash or name != "demo_plugin":
                bad.append("折叠文件系统上没认出大小写冲突：%r / %r" % (name, clash))
        elif clash:
            bad.append("大小写敏感的文件系统上却报了冲突：%r" % (clash,))
        # 另一条腿用注入的探针走：CI 在 Linux 上、本机在 Windows 上，
        # 真机各自只能覆盖一半，剩下的靠这三条夹具补齐
        n += 1
        nf = resolve_plugin_entry(str(plugins), "DEMO_PLUGIN", _isdir=lambda p: False)
        if nf != ("DEMO_PLUGIN", None):
            bad.append("模拟大小写敏感文件系统时报了冲突：%r" % (nf,))
        n += 1
        df = resolve_plugin_entry(str(plugins), "DEMO_PLUGIN", _isdir=lambda p: True,
                                  _samefile=lambda a, b: False)
        if df != ("DEMO_PLUGIN", None):
            bad.append("两种写法指向不同目录时报了冲突：%r" % (df,))
        n += 1
        def _boom(a, b):
            raise OSError(2, "samefile 探测不动")
        ef = resolve_plugin_entry(str(plugins), "DEMO_PLUGIN", _isdir=lambda p: True,
                                  _samefile=_boom)
        if ef[1] is None:
            bad.append("samefile 探测不动时不该放行（宁可拒装也不许删别人的内容）：%r" % (ef,))
        # 真装上 A，再用另一种大小写装 B：必须拒绝，且 A 的内容不能少
        src_a = td / "src_a"
        src_a.mkdir()
        (src_a / "plugin.toml").write_text('[plugin]\nid = "demo_plugin"\n'
                                           '[plugin_runtime]\nauto_start = true\n',
                                           encoding="utf-8")
        (src_a / "aaa_secret_work.py").write_text("A 的活\n", encoding="utf-8")
        root = td / "root"
        (root / "repo").mkdir(parents=True)
        (root / "repo" / "plugin" / "plugins").mkdir(parents=True)
        cfg = root / CONFIG_FILE
        cfg.write_text(json.dumps({"repo": str(root / "repo")}), encoding="utf-8")
        rc = 0
        with contextlib.redirect_stdout(io.StringIO()):
            cmd_plugin_add(argparse.Namespace(root=str(root), src=str(src_a), link=False))
        if folded:
            src_b = td / "src_b"
            src_b.mkdir()
            (src_b / "plugin.toml").write_text('[plugin]\nid = "DEMO_PLUGIN"\n',
                                               encoding="utf-8")
            (src_b / "bbb_other.py").write_text("B 的活\n", encoding="utf-8")
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                try:
                    cmd_plugin_add(argparse.Namespace(root=str(root), src=str(src_b),
                                                     link=False))
                except SystemExit as e:
                    rc = e.code or 0
            n += 1
            if rc == 0:
                bad.append("大小写不同的第二个 id 被当成重装，没拒绝（这才是 W01 的原形状）")
            n += 1
            if not (root / "repo" / "plugin" / "plugins" / "demo_plugin"
                    / "aaa_secret_work.py").exists():
                bad.append("拒绝之前已经把 A 的内容删了——这才是要害")
            # rm 同理：用另一种大小写要删，必须拒绝而不是删掉装着的那个
            buf2 = io.StringIO()
            with contextlib.redirect_stdout(buf2):
                try:
                    cmd_plugin_rm(argparse.Namespace(root=str(root), id="DEMO_PLUGIN",
                                                     dry_run=False))
                except SystemExit as e:
                    rc2 = e.code or 0
            n += 1
            if rc2 == 0 and not (root / "repo" / "plugin" / "plugins"
                                 / "demo_plugin").exists():
                bad.append("rm 按另一种大小写把装着的插件删了，还退 0")
    except OSError as e:
        print("  SKIP: 大小写用例没跑成（%s）" % type(e).__name__)
    finally:
        shutil.rmtree(td, ignore_errors=True)
    return n


def _junction_cases(bad):
    """联接点（junction）不是软链：形态要认出来，还要摘得掉，含悬空的那种。

    判据来自终检工单 W02：旧代码 Path.is_symlink() 对 junction 回 False，
    于是 classify 判成 tree，rmtree 按 os.path.islink 拒绝执行 → traceback；
    悬空 junction 的 exists() 也是 False，被当成「不存在」，插件树里永远留个脏条目。
    """
    import contextlib
    import io
    import tempfile
    n = 0
    if os.name != "nt":
        print("  SKIP: junction 是 Windows 的东西，本机器造不了，形态用例未跑")
        return n
    td = Path(tempfile.mkdtemp(prefix="sb-junc-"))
    try:
        tgt = td / "target"
        tgt.mkdir()
        (tgt / "keep.txt").write_text("内容\n", encoding="utf-8")
        link = td / "dev_plugin"
        r = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(tgt)],
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
        if not os.path.lexists(str(link)):
            print("  SKIP: 这台机器造不出 junction（mklink 回 %s）" % r.returncode)
            return n
        n += 1
        if is_reparse_point(link):
            pass
        else:
            bad.append("junction 没被 is_reparse_point 认出来")
        n += 1
        if classify_plugin_path(link) != "symlink":
            bad.append("junction 的形态判成 %s，应当按链接处理" % classify_plugin_path(link))
        n += 1
        remove_link(link)
        if os.path.lexists(str(link)):
            bad.append("remove_link 没摘掉 junction")
        if not tgt.is_dir():
            bad.append("摘 junction 把目标内容一起删了")
        # 悬空 junction：目标先删掉
        link2 = td / "dangling_plugin"
        tgt2 = td / "target2"
        tgt2.mkdir()
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link2), str(tgt2)],
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
        shutil.rmtree(tgt2)
        if os.path.lexists(str(link2)):
            n += 1
            kind2 = classify_plugin_path(link2)
            if kind2 != "symlink":
                bad.append("悬空 junction 判成 %s（旧行为是 absent，于是永远清不掉）" % kind2)
            n += 1
            remove_link(link2)
            if os.path.lexists(str(link2)):
                bad.append("悬空 junction 摘不掉")
    except OSError as e:
        print("  SKIP: junction 用例没跑成（%s）" % type(e).__name__)
    finally:
        shutil.rmtree(td, ignore_errors=True)
    return n


def _mock_runs_host(plan):
    """起一个只回放脚本的 loopback HTTP 服务，演宿主的 /runs 面（不 import 宿主）。

    plan: {(method, path): [(status, body), ...]}，按调用顺序取，取完重复最后一条。
    返回 (server, calls)；端口由系统分配（bind 0），不会和真实宿主撞。
    """
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    calls = []
    idx = {}

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.0"

        def log_message(self, *a):  # 自检不要访问日志
            return

        def _send(self, status, body):
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _play(self, method):
            length = int(self.headers.get("Content-Length") or 0)
            payload = self.rfile.read(length) if length else b""
            calls.append((method, self.path, payload))
            path = self.path.split("?")[0]
            seq = plan.get((method, path))
            if not seq:
                self._send(404, {"detail": "Not Found"})
                return
            i = idx.get((method, path), 0)
            idx[(method, path)] = i + 1
            status, body = seq[min(i, len(seq) - 1)]
            self._send(status, body)

        def do_GET(self):
            self._play("GET")

        def do_POST(self):
            self._play("POST")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, calls


def _run_cases(bad):
    """run 的 HTTP 层回归：成功 / 入口报错 / 超时取消 / 鉴权错 / 版本不符（工单 W20）。

    全部走真实的 loopback 请求，不 mock urllib：代理绕过、头、状态码解析都在测到的范围内。
    """
    import contextlib
    import io
    import tempfile
    n = 0

    def drive(plan, **kw):
        srv, calls = _mock_runs_host(plan)
        try:
            out = run_over_http(port=srv.server_address[1], plugin_id="demo_plugin",
                                entry="hello", run_args={"x": 1}, poll=0.01,
                                cancel_wait=0.2, **kw)
        finally:
            srv.shutdown()
            srv.server_close()
        return out, calls

    record = {"run_id": "run-1", "plugin_id": "demo_plugin", "entry_id": "hello",
              "status": "succeeded", "created_at": 0.0, "updated_at": 0.0,
              "result_refs": ["e1"]}
    export_ok = {"items": [{"export_item_id": "e1", "run_id": "run-1", "type": "json",
                            "category": "system", "created_at": 0.0, "label": "trigger_response",
                            "json": {"success": True, "data": {"echo": 1}}}], "next_after": None}

    # ① 成功
    out, calls = drive({
        ("POST", "/runs"): [(200, {"run_id": "run-1", "status": "queued"})],
        ("GET", "/runs/run-1"): [(200, dict(record, status="running")), (200, record)],
        ("GET", "/runs/run-1/export"): [(200, export_ok)],
    })
    n += 1
    if out["exit"] != 0 or out["attribution"] is not None:
        bad.append("run 成功用例退出码/归因不对：%r" % (out,))
    n += 1
    if export_summary(out["items"]).get("count") != 1:
        bad.append("run 成功用例没把 export 带回来")
    n += 1
    if len(calls) != 4 or calls[0][0] != "POST":
        bad.append("run 成功用例的调用序列不对：%r" % ([(c[0], c[1]) for c in calls],))
    n += 1
    sent = json.loads(calls[0][2].decode("utf-8")) if calls and calls[0][2] else {}
    if sent.get("plugin_id") != "demo_plugin" or sent.get("entry_id") != "hello" \
            or sent.get("args") != {"x": 1}:
        bad.append("POST /runs 的请求体字段不对：%r" % (sent,))

    # ② 入口报错：宿主 200 建 run，终态 failed
    failed = dict(record, status="failed", result_refs=["e1"],
                  error={"code": "PLUGIN_ERROR", "message": "boom"})
    out, _ = drive({
        ("POST", "/runs"): [(200, {"run_id": "run-1", "status": "queued"})],
        ("GET", "/runs/run-1"): [(200, failed)],
        ("GET", "/runs/run-1/export"): [(200, {"items": [
            {"export_item_id": "e1", "type": "json", "category": "system",
             "created_at": 0.0, "label": "trigger_response",
             "json": {"success": False, "error": {"code": "PLUGIN_ERROR", "message": "boom"}}}]})],
    })
    n += 1
    if out["exit"] != 10 or out["attribution"] != "plugin":
        bad.append("入口报错应归「插件代码缺陷」(10)，实得 %r" % (out["exit"],))
    n += 1
    if "boom" not in str(out.get("detail") or ""):
        bad.append("入口报错没把宿主的错误信息带出来：%r" % (out.get("detail"),))

    # ③ 超时：一直 running，必须 POST cancel 再走
    out, calls = drive({
        ("POST", "/runs"): [(200, {"run_id": "run-1", "status": "queued"})],
        ("GET", "/runs/run-1"): [(200, dict(record, status="running"))],
        ("POST", "/runs/run-1/cancel"): [(200, dict(record, status="cancel_requested"))],
    }, timeout=0.15)
    n += 1
    if out["exit"] != 16 or not out["canceled"]:
        bad.append("超时用例应退 %d 且 canceled=True，实得 %r / %r"
                   % (EXIT_TIMEOUT, out["exit"], out["canceled"]))
    n += 1
    if not any(c[0] == "POST" and c[1].endswith("/cancel") for c in calls):
        bad.append("超时用例没有发 cancel：%r" % ([(c[0], c[1]) for c in calls],))

    # ④ 鉴权错：宿主 403（CSRF/origin 拒绝）→ 环境配置错，不是插件问题
    out, _ = drive({
        ("POST", "/runs"): [(403, {"error_code": "csrf_validation_failed",
                                   "csrf_failure": "origin",
                                   "detail": "Request could not be verified"})],
    })
    n += 1
    if out["exit"] != 13 or out["reason"] != "auth":
        bad.append("鉴权错用例应归环境(13)/auth，实得 %r/%r" % (out["exit"], out["reason"]))

    # ⑤ 版本不符：状态路由起得来，但 POST /runs 是 404
    out, _ = drive({
        ("POST", "/runs"): [(404, {"detail": "Not Found"})],
    })
    n += 1
    if out["exit"] != 14 or out["reason"] != "runs_route_missing":
        bad.append("版本不符（/runs 404）应归 14，实得 %r/%r" % (out["exit"], out["reason"]))
    # ⑤b 字段对不上：返回了没见过的状态字符串
    out, _ = drive({
        ("POST", "/runs"): [(200, {"run_id": "run-1", "status": "queued"})],
        ("GET", "/runs/run-1"): [(200, {"run_id": "run-1", "status": "sideways"})],
    })
    n += 1
    if out["exit"] != 14:
        bad.append("未识别的 run 状态应归版本不符(14)，实得 %r" % (out["exit"],))

    # ⑥ 五类归因本身：依赖缺失 / 平台限制 / 认不出来时的兜底
    for rec, want, label in (
        ({"status": "failed", "error": {"code": "DEPENDENCY_MISSING"}}, "dependency", "依赖缺失"),
        ({"status": "failed", "error": {"code": "PLUGIN_PERMISSION_DENIED"}}, "platform", "平台限制"),
        ({"status": "failed", "error": {"code": "SOMETHING_NEW"}}, "plugin", "未知错误码"),
        ({"status": "failed", "error": {}}, "plugin", "空错误"),
    ):
        n += 1
        got = classify_run_failure(rec)[0]
        if got != want:
            bad.append("%s 应归 %s，实得 %s" % (label, want, got))
    n += 1
    if classify_run_failure({"status": "failed", "error": {"code": "INTERNAL"}},
                            log_tail="ModuleNotFoundError: No module named 'numpy'")[0] != "dependency":
        bad.append("日志里有 ModuleNotFoundError 时没改判成依赖缺失")

    # ⑦ 试运行保护：写盘/联网/起进程才亮红字，声明过的也算
    n += 1
    risks = guard_risks({"permissions": {
        "system.fs:write": {"declared": "user"},
        "system.network:connect": {"findings": [{"file": "a.py", "line": 1}]},
        "system.fs:read": {"declared": "user"},
    }})
    if risks != ["写盘", "联网"]:
        bad.append("guard_risks 挑错了风险面：%r" % (risks,))
    n += 1
    if guard_risks(None) != [] or guard_risks({"permissions": {"system.process:spawn": {}}}) != []:
        bad.append("guard_risks 对「无报告」「只声明未使用」不该报风险")

    # ⑧ 产物目录与 7 天清理：只删自己建的那一级
    td = Path(tempfile.mkdtemp(prefix="sb-runs-"))
    try:
        base = td / "runs"
        base.mkdir()
        old = base / "old-run"
        old.mkdir()
        (old / RUN_MARKER).write_text(json.dumps({"created_at": time.time() - 9 * 86400}),
                                      encoding="utf-8")
        (old / "export.json").write_text("{}", encoding="utf-8")
        fresh = base / "fresh-run"
        fresh.mkdir()
        (fresh / RUN_MARKER).write_text(json.dumps({"created_at": time.time()}), encoding="utf-8")
        bare = base / "no-marker"
        bare.mkdir()
        (bare / "keep.txt").write_text("x", encoding="utf-8")
        kept = base / "keep-run"
        kept.mkdir()
        (kept / RUN_MARKER).write_text(json.dumps({"created_at": time.time() - 9 * 86400,
                                                   "keep": True}), encoding="utf-8")
        outside = td / "outside"
        outside.mkdir()
        (outside / RUN_MARKER).write_text(json.dumps({"created_at": 0}), encoding="utf-8")
        removed = cleanup_run_dirs(td, 7)
        n += 1
        if removed != ["old-run"]:
            bad.append("清理只该删 old-run，实删 %r" % (removed,))
        n += 1
        if old.exists() or not (fresh.exists() and bare.exists() and kept.exists()):
            bad.append("清理把不该删的删了（fresh=%s bare=%s keep=%s）"
                       % (fresh.exists(), bare.exists(), kept.exists()))
        n += 1
        if not outside.exists():
            bad.append("清理动到了 runs 之外的目录")
        # 保留天数设 0 时，--keep 指定的这次 run 仍不许删
        removed2 = cleanup_run_dirs(td, 0, keep="fresh-run")
        n += 1
        if removed2 or not fresh.exists():
            bad.append("--keep 指定的 run 被清理了：removed=%r fresh=%s"
                       % (removed2, fresh.exists()))
    finally:
        shutil.rmtree(td, ignore_errors=True)

    # ⑨ 事件形状：第一条与 run 事件带 repro，中间不带；一条一行
    ev = _EventLog(True)
    ev.repro = {"host": {"version": "0.0.0"}, "plugin": {"version": "1.0.0"}}
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        ev.emit("doctor", "ok")
        ev.emit("start", "ok")
        ev.emit("run", "ok", exit_code=0)
    lines = [json.loads(x) for x in buf.getvalue().strip().splitlines() if x.strip()]
    n += 1
    if len(lines) != 3 or any(ln.get("schema") != RUN_EVENT_SCHEMA for ln in lines):
        bad.append("事件行数或 schema 不对：%r" % (lines,))
    n += 1
    if "repro" not in lines[0] or "repro" in lines[1] or "repro" not in lines[2]:
        bad.append("repro 只该出现在第一条与 run 事件上：%r"
                   % (["repro" in ln for ln in lines],))
    return n


def _guard_cases(bad):
    """试运行保护（guard）回归：盲区字段形状 + 扫描失败语义 + guard 排在 dry_load 之前。

    「确认前不导入插件」用假插件目录里的 marker 文件验证：dry_load 被调用时才写 marker
    （真实 dry_load 的真装载会执行插件顶层代码）；confirm_required 之后 marker 不存在。
    """
    import contextlib
    import io
    import tempfile
    n = 0

    # ① 盲区整理：vendor/ 与非 .py 文件、路径/标签/计数/截断上限
    many_bsf = ["vendor/lib/a.py", "vendor/lib/data.json", "main.py", "docs/readme.md"] + \
               ["vendor/pkg_%02d/mod.py" % i for i in range(20)]
    many_na = ["assets/logo.png", "vendor/tools/helper.py", "notes.txt"] + \
              ["static/f_%02d.bin" % i for i in range(18)]
    report = {
        "status": "completed",
        "permissions": {"system.fs:write": {"declared": "require", "findings": []}},
        "blind_spot_files": many_bsf,
        "not_analyzed": many_na,
        "files_analyzed": 7,
    }
    risks, data = guard_assessment(report)
    n += 1
    if risks != ["写盘"] or data.get("scanned") is not True:
        bad.append("guard_assessment 风险/扫描标记不对：%r / %r" % (risks, data.get("scanned")))
    n += 1
    if len(data.get("blind_spot_files") or []) != GUARD_BLIND_LIMIT \
            or len(data.get("not_analyzed") or []) != GUARD_BLIND_LIMIT:
        bad.append("guard 盲区列表没有按上限 %d 截断：%d / %d"
                   % (GUARD_BLIND_LIMIT, len(data.get("blind_spot_files") or []),
                      len(data.get("not_analyzed") or [])))
    bs = data.get("blind_spots") or {}
    n += 1
    if (bs.get("limit") != GUARD_BLIND_LIMIT or bs.get("blind_spot_files_count") != len(many_bsf)
            or bs.get("not_analyzed_count") != len(many_na)
            or bs.get("blind_spot_files_truncated") is not True
            or bs.get("not_analyzed_truncated") is not True
            or bs.get("available") is not True or data.get("files_analyzed") != 7):
        bad.append("guard 盲区计数/截断标记不对：%r" % (bs,))
    paths_bsf = [x.get("path") for x in data.get("blind_spot_files") or [] if isinstance(x, dict)]
    paths_na = [x.get("path") for x in data.get("not_analyzed") or [] if isinstance(x, dict)]
    labels = set(bs.get("labels") or [])
    n += 1
    if "vendor/lib/a.py" not in paths_bsf or "assets/logo.png" not in paths_na \
            or "vendor/" not in labels or "非 .py 文件" not in labels:
        bad.append("guard 盲区缺路径或标签：%r / %r / %r" % (paths_bsf[:4], paths_na[:4], sorted(labels)))
    n += 1
    if any(not x.get("label") for x in (data.get("blind_spot_files") or [])
           + (data.get("not_analyzed") or [])):
        bad.append("guard 盲区条目有缺 label 的")

    # ①b 宿主真实条目形状：blind_spot_files 为 {file,count,types,high_risk}，
    #    not_analyzed 为 {type,file,line,reason} 与 {reason,file:null,omitted:N}；
    #    嵌套 vendor / .venv / venv / node_modules / test_source 的标签要按 reason/路径判对。
    small_na = [
        {"type": "not_analyzed", "file": "vendor", "line": None, "reason": "vendor"},
        {"type": "not_analyzed", "file": "sub/vendor", "line": None, "reason": "vendor"},
        {"type": "not_analyzed", "file": ".venv", "line": None, "reason": "skipped_dir"},
        {"type": "not_analyzed", "file": "venv", "line": None, "reason": "skipped_dir"},
        {"type": "not_analyzed", "file": "sub/node_modules", "line": None, "reason": "skipped_dir"},
        {"type": "not_analyzed", "file": "tests/test_a.py", "line": None, "reason": "test_source"},
        {"type": "not_analyzed", "file": "assets/logo.png", "line": None, "reason": "non_python"},
    ]
    small = {"status": "completed", "permissions": {}, "blind_spot_files": [], "not_analyzed": small_na,
             "files_analyzed": 2}
    _sr, sdata = guard_assessment(small)
    want_labels = ["vendor/", "vendor/", ".venv/", "venv/", "node_modules/", "测试文件", "非 .py 文件"]
    got_labels = [x.get("label") for x in sdata.get("not_analyzed") or []]
    n += 1
    if got_labels != want_labels:
        bad.append("宿主真实形状的 not_analyzed 标签不对：%r != %r" % (got_labels, want_labels))
    n += 1
    if any(x.get("reason") is None for x in sdata.get("not_analyzed") or []):
        bad.append("宿主真实形状的 not_analyzed 条目丢了 reason：%r" % (sdata.get("not_analyzed"),))

    host_bsf = [
        {"file": "main.py", "count": 2, "types": {"dynamic_import": 2}, "high_risk": True},
        {"file": "sub/vendor/helper.py", "count": 1, "types": {"code_exec": 1}, "high_risk": True},
    ]
    host_na = [
        {"type": "not_analyzed", "file": "src/view_%02d.tsx" % i, "line": None, "reason": "non_python"}
        for i in range(20)
    ] + [
        {"type": "not_analyzed", "file": None, "line": None, "reason": "non_python", "omitted": 5},
        {"type": "not_analyzed", "file": "sub/vendor", "line": None, "reason": "vendor"},
        {"type": "not_analyzed", "file": ".venv", "line": None, "reason": "skipped_dir"},
        {"type": "not_analyzed", "file": "tests/test_a.py", "line": None, "reason": "test_source"},
    ]
    host = {"status": "completed", "permissions": {}, "blind_spot_files": host_bsf,
            "not_analyzed": host_na, "files_analyzed": 12}
    _hr, hdata = guard_assessment(host)
    hbs = hdata.get("blind_spots") or {}
    n += 1
    hbsf_items = hdata.get("blind_spot_files") or []
    if len(hbsf_items) != 2 or [x.get("path") for x in hbsf_items] != ["main.py", "sub/vendor/helper.py"] \
            or [x.get("label") for x in hbsf_items] != ["盲区文件", "vendor/"]:
        bad.append("宿主形状的 blind_spot_files 整理不对：%r" % (hbsf_items,))
    n += 1
    # 20 条 .tsx + sub/vendor + .venv + test_source = 23 条路径 + 5 条省略 = 28
    if (len(hdata.get("not_analyzed") or []) != GUARD_BLIND_LIMIT
            or hbs.get("not_analyzed_count") != 28 or hbs.get("not_analyzed_truncated") is not True
            or hbs.get("not_analyzed_omitted") != 5
            or hbs.get("blind_spot_files_count") != 2
            or hbs.get("blind_spot_files_truncated") is not False
            or hbs.get("blind_spot_files_omitted") != 0):
        bad.append("宿主形状的 omitted 计数/截断标记不对：%r" % (hbs,))
    n += 1
    hnotes = hbs.get("notes") or []
    if {"list": "not_analyzed", "reason": "non_python", "label": "非 .py 文件", "omitted": 5} not in hnotes:
        bad.append("宿主形状的 omitted 行没保留原因/省略数：%r" % (hnotes,))
    n += 1
    if not {"vendor/", ".venv/", "非 .py 文件", "测试文件"} <= set(hbs.get("labels") or []):
        bad.append("宿主形状的盲区标签缺失：%r" % (sorted(hbs.get("labels") or []),))

    # ② 扫描失败：绝不当成无风险
    risks2, data2 = guard_assessment(None, "能力扫描退出码 1：boom")
    n += 1
    if risks2 != [] or data2.get("scanned") is not False \
            or data2.get("scan_error") != "能力扫描退出码 1：boom" \
            or data2.get("blind_spot_files") != [] or data2.get("not_analyzed") != [] \
            or data2.get("files_analyzed") is not None \
            or (data2.get("blind_spots") or {}).get("available") is not False:
        bad.append("扫描失败时 guard data 形状不对：%r" % (data2,))

    # ②b 宿主 status=partial / unavailable / 缺失：都不能算 scanned=True，必须按降级处理
    partial_rep = {"status": "partial", "permissions": {}, "warnings": [{"code": "budget_exceeded"}],
                   "blind_spot_files": [],
                   "not_analyzed": [{"type": "not_analyzed", "file": None, "line": None,
                                     "reason": "budget_exceeded"}],
                   "files_analyzed": 500}
    rp, dp = guard_assessment(partial_rep)
    dps = dp.get("blind_spots") or {}
    n += 1
    if rp != [] or dp.get("scanned") is not False or dp.get("scan_status") != "partial" \
            or "partial" not in str(dp.get("scan_error") or "") \
            or "budget_exceeded" not in str(dp.get("scan_error") or "") \
            or dp.get("scan_warnings") != ["budget_exceeded"] \
            or dp.get("files_analyzed") != 500 or dps.get("available") is not True \
            or "超出扫描预算" not in (dps.get("labels") or []) \
            or not any(x.get("reason") == "budget_exceeded" for x in (dps.get("notes") or [])):
        bad.append("status=partial 没按降级处理：%r / %r" % (dp.get("scanned"), dp,))
    unavail_rep = {"status": "unavailable", "permissions": {}, "not_analyzed": [], "files_analyzed": 0}
    ru, du = guard_assessment(unavail_rep)
    n += 1
    if ru != [] or du.get("scanned") is not False or du.get("scan_status") != "unavailable" \
            or "unavailable" not in str(du.get("scan_error") or "") \
            or (du.get("blind_spots") or {}).get("available") is not True:
        bad.append("status=unavailable 没按降级处理：%r / %r" % (du.get("scanned"), du,))
    rm, dm = guard_assessment({"permissions": {}, "files_analyzed": 1})
    n += 1
    if rm != [] or dm.get("scanned") is not False or dm.get("scan_status") is not None \
            or "status" not in str(dm.get("scan_error") or ""):
        bad.append("缺 status 的报告没按降级处理：%r / %r" % (dm.get("scanned"), dm,))
    n += 1
    if "'status'" not in _SCAN_CODE or "'warnings'" not in _SCAN_CODE:
        bad.append("_SCAN_CODE 没把宿主 status/warnings 带回来，guard 看不到降级原因与告警码")

    # ③ cmd_run 顺序：guard 在 dry_load 之前；确认前不跑 dry_load
    root = Path(tempfile.mkdtemp(prefix="sb-guard-"))
    real_subprocess = subprocess
    saved = {}
    saved_json = _JSON_MODE["on"]
    try:
        repo = root / "repo"
        plugin_dir = repo / "plugin" / "plugins" / "demo_plugin"
        plugin_dir.mkdir(parents=True)
        (repo / "plugin" / "user_plugin_server.py").write_text("", encoding="utf-8")
        (plugin_dir / "plugin.toml").write_text('[plugin]\nid = "demo_plugin"\n', encoding="utf-8")
        marker = plugin_dir / "marker.txt"
        state = {"scan_marker": [], "dry_marker": [], "scan": (report, None)}

        def fake_scan(root_, repo_, py_, plugin_dir_, timeout=120.0):
            state["scan_marker"].append(marker.exists())
            return state["scan"]

        class _FakeSp:
            def __getattr__(self, name):
                return getattr(real_subprocess, name)

            def run(self, cmd, *a, **kw):
                if isinstance(cmd, (list, tuple)):
                    if any("import fastapi, uvicorn" in str(x) for x in cmd):
                        return real_subprocess.CompletedProcess(cmd, 0, b"", b"")
                    if any(str(x).endswith("dry_load.py") for x in cmd):
                        state["dry_marker"].append(marker.exists())
                        marker.write_text("imported", encoding="utf-8")
                        return real_subprocess.CompletedProcess(
                            cmd, 0, "模式：real-import\n".encode("utf-8"), b"")
                return real_subprocess.run(cmd, *a, **kw)

        def fake_ensure(*a, **kw):
            return 43117, str(root / "logs" / "fake.log"), True

        def fake_http(**kw):
            return {"exit": 0, "attribution": None, "reason": "succeeded",
                    "http": {"create": 200, "get": 200, "export": 200, "cancel": None},
                    "record": {"run_id": "run-guard-1", "status": "succeeded"},
                    "items": [], "detail": "", "canceled": False}

        for name, val in (("scan_capabilities", fake_scan), ("_ensure_server", fake_ensure),
                          ("_plugin_state", lambda *a, **k: "running"),
                          ("run_over_http", fake_http), ("subprocess", _FakeSp())):
            saved[name] = globals()[name]
            globals()[name] = val

        def _mk(yes):
            return argparse.Namespace(
                root=str(root), plugin="demo_plugin", entry="hello", json=True,
                args_json=None, args_parsed={}, timeout=5.0, port=43117, python=None,
                start_timeout=1.0, plugin_startup_timeout=10.0, no_isolate_home=False,
                yes=yes, keep=False, keep_days=7.0)

        def _go(yes):
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cmd_run(_mk(yes))
            evs = [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]
            return rc, evs

        # 不带 --yes：扫描到写盘 → guard confirm_required + run confirm_required(20)，不跑 dry_load
        rc, evs = _go(False)
        steps = [e.get("step") for e in evs]
        n += 1
        if rc != EXIT_CONFIRM or steps != ["doctor", "prepare", "install", "guard", "run"]:
            bad.append("未确认时应退 20 且不跑 dry_load/start：rc=%r steps=%r" % (rc, steps))
        n += 1
        if marker.exists() or state["dry_marker"] or state["scan_marker"] != [False]:
            bad.append("确认之前插件顶层代码被导入了（marker=%s dry=%r scan=%r）"
                       % (marker.exists(), state["dry_marker"], state["scan_marker"]))
        g = next((e for e in evs if e.get("step") == "guard"), {})
        n += 1
        if g.get("status") != "confirm_required" or (g.get("data") or {}).get("risks") != ["写盘"] \
                or (g.get("data") or {}).get("blind_spots", {}).get("blind_spot_files_count") != len(many_bsf):
            bad.append("guard confirm_required 事件的 risks/盲区不对：%r" % (g,))
        n += 1
        run_ev = evs[-1] if evs else {}
        if run_ev.get("step") != "run" or run_ev.get("status") != "confirm_required" \
                or run_ev.get("exit_code") != EXIT_CONFIRM \
                or (run_ev.get("data") or {}).get("scanned") is not True:
            bad.append("确认路径的总结 run 事件不对：%r" % (run_ev,))

        # 带 --yes：guard skip → dry_load → start → run ok；dry_load 调用时 marker 还不存在
        rc2, evs2 = _go(True)
        steps2 = [e.get("step") for e in evs2]
        n += 1
        if rc2 != 0 or steps2 != ["doctor", "prepare", "install", "guard", "dry_load", "start", "run"]:
            bad.append("带 --yes 的步骤顺序不对：rc=%r steps=%r" % (rc2, steps2))
        n += 1
        if "guard" not in steps2 or "dry_load" not in steps2 \
                or steps2.index("guard") >= steps2.index("dry_load"):
            bad.append("guard 没排在 dry_load 之前：%r" % (steps2,))
        n += 1
        if not marker.exists() or state["dry_marker"] != [False]:
            bad.append("带 --yes 时 dry_load 应在 guard 放行后执行插件顶层代码：marker=%s dry=%r"
                       % (marker.exists(), state["dry_marker"]))
        g2 = next((e for e in evs2 if e.get("step") == "guard"), {})
        n += 1
        if g2.get("status") != "skip" or "已用 --yes 跳过确认" not in str(g2.get("detail") or ""):
            bad.append("带 --yes 跳过风险确认时 guard 应发 skip 并写明 --yes：%r" % (g2,))
        n += 1
        d2 = (evs2[-1] if evs2 else {}).get("data") or {}
        if d2.get("scanned") is not True or "blind_spots" not in d2 or "blind_spot_files" not in d2:
            bad.append("最终 run 事件 data 缺盲区/扫描字段：%r" % (sorted(d2.keys()),))

        # 扫描失败：不带 --yes 退 20；带 --yes 保留 scanned:false 警示后继续；都不出现 guard ok/未发现
        marker.unlink(missing_ok=True)
        state["dry_marker"].clear()
        state["scan_marker"].clear()
        state["scan"] = (None, "能力扫描退出码 1：boom")
        rc3, evs3 = _go(False)
        g3 = [e for e in evs3 if e.get("step") == "guard"]
        n += 1
        if rc3 != EXIT_CONFIRM or any(e.get("step") in ("dry_load", "start") for e in evs3) \
                or marker.exists():
            bad.append("扫描失败不带 --yes 应退 20 且不跑 dry_load/start：rc=%r steps=%r marker=%s"
                       % (rc3, [e.get("step") for e in evs3], marker.exists()))
        n += 1
        if len(g3) != 1 or g3[0].get("status") != "warn" \
                or (g3[0].get("data") or {}).get("scanned") is not False \
                or "boom" not in str((g3[0].get("data") or {}).get("scan_error") or ""):
            bad.append("扫描失败的 guard warn 事件不对：%r" % (g3,))
        rc4, evs4 = _go(True)
        g4 = [e for e in evs4 if e.get("step") == "guard"]
        n += 1
        if rc4 != 0 or [e.get("status") for e in g4] != ["warn", "skip"] \
                or any((e.get("data") or {}).get("scanned") is not False for e in g4) \
                or any(e.get("status") == "ok" for e in g4) \
                or any("未发现" in str(e.get("detail") or "") for e in g4) \
                or not marker.exists():
            bad.append("扫描失败带 --yes 的 guard 事件/后续流程不对：rc=%r guard=%r marker=%s"
                       % (rc4, [(e.get("status"), e.get("detail")) for e in g4], marker.exists()))

        # status=partial：同样按扫描未完成处理，绝不当成「未发现」放行
        marker.unlink(missing_ok=True)
        state["dry_marker"].clear()
        state["scan_marker"].clear()
        state["scan"] = (partial_rep, None)
        rc5, evs5 = _go(False)
        g5 = [e for e in evs5 if e.get("step") == "guard"]
        n += 1
        if rc5 != EXIT_CONFIRM or any(e.get("step") in ("dry_load", "start") for e in evs5) \
                or marker.exists() or len(g5) != 1 or g5[0].get("status") != "warn" \
                or (g5[0].get("data") or {}).get("scanned") is not False \
                or (g5[0].get("data") or {}).get("scan_status") != "partial" \
                or "未发现" in json.dumps(g5, ensure_ascii=False):
            bad.append("status=partial 不带 --yes 应退 20 且发 warn：rc=%r steps=%r guard=%r"
                       % (rc5, [e.get("step") for e in evs5], [(e.get("status"), e.get("detail")) for e in g5]))
        rc6, evs6 = _go(True)
        g6 = [e for e in evs6 if e.get("step") == "guard"]
        n += 1
        if rc6 != 0 or [e.get("status") for e in g6] != ["warn", "skip"] \
                or any((e.get("data") or {}).get("scanned") is not False for e in g6) \
                or any((e.get("data") or {}).get("scan_status") != "partial" for e in g6) \
                or any(e.get("status") == "ok" for e in g6) \
                or any("未发现" in str(e.get("detail") or "") for e in g6) \
                or not marker.exists():
            bad.append("status=partial 带 --yes 的 guard 事件/后续流程不对：rc=%r guard=%r marker=%s"
                       % (rc6, [(e.get("status"), e.get("detail")) for e in g6], marker.exists()))
    except Exception as e:
        bad.append("guard 顺序用例没跑成：%s: %s" % (type(e).__name__, e))
    finally:
        globals().update(saved)
        _JSON_MODE["on"] = saved_json
        shutil.rmtree(root, ignore_errors=True)
    return n


def _self_test():
    """环境变量过滤、插件 id 校验与安装形态判断的回归自检（CI 跑，见 sync-check.yml）。"""
    keep = ["PATH", "SYSTEMROOT", "HOME", "LOCALAPPDATA", "APPDATA", "TEMP", "COMSPEC",
            "SSH_AUTH_SOCK", "GIT_SSL_CAINFO", "PYTHONUTF8", "NEKO_USER_PLUGIN_SERVER_PORT",
            "NEKO_PLUGIN_STARTUP_TIMEOUT", "PWD", "SESSIONNAME", "OAUTH_SCOPE", "AUTHOR_NAME",
            "CONNECTION_POOL", "LICENSES", "LICENSING", "KEYBOARD", "KEYMAP"]
    drop = ["MYSQL_PWD", "DB_PWD", "GITHUB_TOKEN", "ANTHROPIC_API_KEY",
            "AWS_SECRET_ACCESS_KEY", "OPENAI_APIKEY",
            "MY_SECRET", "SESSION_TOKEN_X", "DB_PASS", "PGPASSWORD", "ADMIN_PASSWORD",
            "DATABASE_URL", "db_credential",
            # 2026-11-15 补：这些名字以前会被放过（外部审 A472 之后的讨论）
            "COOKIE", "SESSION_COOKIE", "AUTH", "AUTHORIZATION", "SESSION_ID", "WT_SESSION",
            "BEARER", "JWT", "MYCOOKIE", "SSHKEY", "KEYCHAIN_PASSWORD", "CONN_STR", "REDIS_URL",
            "LICENCE", "LICENSE", "OPEN_LICENSE_DIR",
            # 2026-11-15 补：粘连 KEY 以前只靠词边界正则，PRIVATEKEY 一类整批漏
            "SESSIONKEY", "PRIVATEKEY", "TLS_PRIVATEKEY", "ENCRYPTIONKEY",
            "SIGNINGKEY", "MASTERKEY", "DEPLOY_BLOB"]
    vals = {"DATABASE_URL": "postgres://u:sup3rs3cr3tpw@db/x", "db_credential": "x",  # forge-declared: SEC-2 理由=自检夹具的假口令形状 出处=AUDIT.md#sec-declared 复审=2026-12-15
            "CONN_STR": "Server=db.internal;Password=Sup3rS3cret!;Database=app",  # forge-declared: SEC-2 理由=自检夹具的假口令形状 出处=AUDIT.md#sec-declared 复审=2026-12-15
            "REDIS_URL": "redis://:r3d1spassw0rd@cache:6379/0",  # forge-declared: SEC-2 理由=自检夹具的假口令形状 出处=AUDIT.md#sec-declared 复审=2026-12-15
            "AUTH": "Basic YWxpZGVjOjEyMzQ1Njc4", "SESSION_ID": "abcd1234efgh5678ijkl",
            # PEM 头拆写：本文件会被自己扫，整串会把自己否决（A472 第 4 条口径）
            "DEPLOY_BLOB": "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADAN\n-----END " + "PRIVATE KEY-----"}
    bad = []
    for k in keep:
        if env_is_secret(k, vals.get(k, "")):
            bad.append("运行变量被误删: " + k)
    for k in drop:
        if not env_is_secret(k, vals.get(k, "abcdefghijkl12")):
            bad.append("凭据形状没被删: " + k)
    bad_ids = ("../../x", ".git", "a/b", "abs:C", "", "1abc")
    good_ids = ("my_plugin", "GalgamePlugin", "a1")
    for bad_id in bad_ids:
        if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", bad_id):
            bad.append("id 校验放过了 " + repr(bad_id))
    for good_id in good_ids:
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", good_id):
            bad.append("id 校验误杀 " + good_id)
    # 2026-11-16 补（A571 第 2 条）：stop 判定的全组合。判定与执行分开以后，才能在 CI 里
    # 跑满 verdict(3) × alive(2) × force(2) = 12 组。旧表只有 6 组，而且没有 alive 这一维，
    # 所以「进程已不存在」与「命令行读不到」两种情形混在一起，macOS 全红也没人发现。
    stop_cases = [
        (True, True, False, "kill"), (True, True, True, "kill"),
        (True, False, False, "gone"), (True, False, True, "gone"),
        (False, True, False, "reuse"), (False, True, True, "reuse"),
        (False, False, False, "gone"), (False, False, True, "gone"),
        (None, True, False, "refuse"), (None, True, True, "kill"),
        (None, False, False, "gone"), (None, False, True, "gone"),
    ]
    for verdict, alive, force, want in stop_cases:
        got = stop_action(verdict, alive, force)
        if got != want:
            bad.append("stop 判定 verdict=%s alive=%s force=%s 得到 %s 期望 %s"
                       % (verdict, alive, force, got, want))
    # 命令行 → 判定：读不到是 None（要 --force 或按 gone 处理），身份不符才是 False
    SANDBOX_REPO = "/srv/sandbox/repo"
    verdict_cases = (
        (None, None, None), ("", None, None),
        ("/usr/bin/python3 /srv/user_plugin_server.py", None, True),
        ("C:" + chr(92) + "Windows" + chr(92) + "explorer.exe", None, False),
        # 关键一条：用户本机真 N.E.K.O 的同名服务，repo 不符就是 False
        ("/usr/bin/python3 /opt/neko/plugin/user_plugin_server.py", SANDBOX_REPO, False),
        # 沙箱自己的那条才算 True
        (SANDBOX_REPO + "/plugin/user_plugin_server.py --port 43117", SANDBOX_REPO, True),
        # 老登记没有 repo 字段时退回只认脚本名，但仍是沙箱自己的路径
        ("/srv/user_plugin_server.py", "", True),
    )
    for cmd, repo_of_case, want in verdict_cases:
        got = pid_verdict(cmd, repo_of_case)
        if got is not want:
            bad.append("pid_verdict(%r) 得到 %s 期望 %s" % (cmd, got, want))
    # 2026-11-16 补（A571 第 2 条）：POSIX 分支的平台形状。macOS 没有 /proc，旧版只读 /proc，
    # 于是判定恒为「读不到」。这里用注入的取数函数演三种平台，Windows 上也能跑这一条。
    ZERO = b"\0"

    def _no_proc(pid):
        raise FileNotFoundError(2, "No such file or directory")

    def _no_ps(pid):
        raise OSError("ps 不可用")
    posix_cases = [
        (lambda pid: b"/usr/bin/python3" + ZERO + b"/srv/user_plugin_server.py" + ZERO,
         None, True, True),                                        # Linux：/proc 读到了
        (_no_proc, lambda pid: (0, b"/usr/bin/python3 /srv/user_plugin_server.py"),
         True, True),                                             # macOS：没有 /proc，退回 ps
        (_no_proc, lambda pid: (1, b""), None, False),            # ps 明确说这个 pid 不存在
        (_no_proc, lambda pid: (0, b"/usr/sbin/cron -n"), False, True),  # 进程在，但不是沙箱服务
    ]
    for read_proc, run_ps, want_verdict, want_alive in posix_cases:
        cmd, alive = _posix_cmdline(4321, read_proc, run_ps)
        if pid_verdict(cmd) is not want_verdict or alive is not want_alive:
            bad.append("POSIX 分支：verdict=%s alive=%s 期望 verdict=%s alive=%s（cmd=%r）"
                       % (pid_verdict(cmd), alive, want_verdict, want_alive, cmd))
    # 连 ps 都跑不了（没装、被挡、超时）：算「读不到但进程可能还在」，不能算「已不存在」
    no_ps_cases = [(_no_proc, _no_ps)]
    _np_read, _np_ps = no_ps_cases[0]
    cmd, alive = _posix_cmdline(4321, _np_read, _np_ps)
    if pid_verdict(cmd) is not None or alive is not True:
        bad.append("ps 跑不了时应为「读不到但进程可能还在」，实得 verdict=%s alive=%s"
                   % (pid_verdict(cmd), alive))
    # 2026-11-16 补（Linux/WSL 实测发现的缺口）：stop 不许在进程没退的情况下说「已停止」。
    # 状态字符解析要有用例：命令名里带括号与空格是 /proc/<pid>/stat 的常见形状。
    stat_cases = [
        ("242 (python3) S 1 242 242 0 -1 4202752 1 1", "S"),
        ("242 (python3) Z 1 242 242 0 -1 4202752 1 1", "Z"),
        ("242 (my prog (x)) Z 1 242 242 0", "Z"),
        ("242 (weird) 1 2 3", None),
        ("", None),
    ]
    for text, want in stat_cases:
        got = _state_from_stat(text)
        if got != want:
            bad.append("_state_from_stat(%r) 得到 %s 期望 %s" % (text[:28], got, want))
    # 状态字符到「还在不在」的翻译。Z 算不在，是 2026-11-16 WSL 实测钉下来的口径。
    alive_cases = [(None, None), ("Z", False), ("S", True), ("R", True), ("D", True), ("T", True)]
    for state, want in alive_cases:
        got = _alive_from_state(state)
        if got is not want:
            bad.append("_alive_from_state(%s) 得到 %s 期望 %s" % (state, got, want))
    # _kill_pid 的两条腿与四个异常分支。CI 在 ubuntu 上跑，以前整支一次都没执行过：
    # 上一轮加的两个 PermissionError 分支就是这么写进去却没验证的（终检 sweep 第 7 条）。
    # 现在四个注入点（nt / kill / call / wait）全演一遍，Windows 腿在 Linux 上也能判。
    kill_cases = [
        (True, [], False, True, True, "Windows：taskkill 收整树，wait 确认即算停"),
        (True, [], False, False, False, "Windows：taskkill 发了却没确认，不能说已停"),
        (False, [None], False, True, True, "POSIX：SIGTERM 后退了"),
        (False, [None], False, False, False, "POSIX：抓住 SIGTERM 又没带 --force"),
        (False, [None, None], True, False, False, "POSIX：--force 补发 SIGKILL 后仍没确认"),
        (False, [ProcessLookupError()], False, False, True, "pid 已经先没了 = 已停"),
        (False, [PermissionError()], False, False, False, "不归本机用户 = 不许说已停"),
        (False, [None, PermissionError()], True, False, False, "SIGKILL 也发不出去 = 不许说已停"),
    ]
    # taskkill 起不来：必须回 False。既不许谎报「已停」，也不许把 OSError 冒到 cmd_stop
    def _boom(a, **kw):
        raise OSError(2, "No such file or directory: taskkill")

    try:
        got_bad = _kill_pid(242, force=False, nt=True, kill=lambda p, s: None,
                            call=_boom, wait=lambda p, timeout, **kw: True)
        if got_bad is not False:
            bad.append("taskkill 起不来时返回 %s，应当 False（谎报「已停止」就是从这里进来的）"
                       % got_bad)
    except OSError:
        bad.append("taskkill 起不来时把异常冒到调用方了")
    kill_extra_n = 1
    for k_nt, k_sigs, k_force, k_wait, k_want, k_note in kill_cases:
        it = iter(k_sigs)
        sent = []

        def _kill(pid, sig, _it=it, _sent=sent):
            _sent.append(sig)
            r = next(_it, None)
            if isinstance(r, Exception):
                raise r
            return r

        calls = []
        seen_kwargs = []

        def _wait(p, timeout, **kw):
            seen_kwargs.append((p, timeout, kw))
            return k_wait

        got_k = _kill_pid(242, force=k_force, nt=k_nt, kill=_kill,
                          call=lambda a, **kw: calls.append(a), wait=_wait)
        if got_k is not k_want:
            bad.append("%s：_kill_pid 得到 %s 期望 %s" % (k_note, got_k, k_want))
        if k_nt and (not calls or "/T" not in calls[0] or "/F" not in calls[0]):
            bad.append("%s：taskkill 没收整树参数：%s" % (k_note, calls))
        if not k_nt and k_force and sent and sent[-1] != 9:
            bad.append("--force 那条应补发 SIGKILL(9)，实发 %s" % sent)
        if k_nt and sent:
            bad.append("Windows 那条不该走 os.kill，实发 %s" % sent)
        # M1：没带 --force 却升级 SIGKILL，等于击毙想收尾的插件——文档立的规矩
        if not k_force and 9 in sent:
            bad.append("%s：没带 --force 也发了 SIGKILL(9)" % k_note)
        # M2：Windows 的稀疏格子必须原样传下去，丢了 steps 就套上 POSIX 的密格子
        if k_nt:
            if not seen_kwargs:
                bad.append("%s：Windows 腿没调 wait" % k_note)
            elif seen_kwargs[0][2].get("steps") != NT_WAIT_STEPS:
                bad.append("%s：Windows 腿丢了 steps=%s，实得 %r"
                           % (k_note, NT_WAIT_STEPS, seen_kwargs[0][2]))
        elif seen_kwargs and seen_kwargs[0][2].get("steps") is not None:
            bad.append("%s：POSIX 腿不该带 steps（用默认密格子），实得 %r"
                       % (k_note, seen_kwargs[0][2]))
        if seen_kwargs and seen_kwargs[0][1] != KILL_WAIT:
            bad.append("%s：确认超时没传 KILL_WAIT，实得 %s" % (k_note, seen_kwargs[0][1]))
    wg_n = 0
    seen = []

    def _probe_gone_third(p):
        seen.append(p)
        return len(seen) < 3          # 前两次还在，第三次没了

    if not _wait_gone(7, 1.0, probe=_probe_gone_third, nap=lambda s: None):
        bad.append("第三次探测就没了，_wait_gone 却报没停")
    wg_n += 1
    if _wait_gone(7, 0.6, probe=lambda p: True, nap=lambda s: None):
        bad.append("一直活着的进程，_wait_gone 报成已停")
    wg_n += 1
    nap_calls = []
    _wait_gone(7, 0.6, probe=lambda p: True, nap=lambda s: nap_calls.append(s))
    wg_n += 1
    if len(nap_calls) != 3:
        bad.append("timeout 0.6 应该睡 3 次 0.2，实得 %d 次" % len(nap_calls))
    # Windows 的格子必须稀：一次探测要起一个 PowerShell，密格子等于白等十几秒
    nt_calls = []
    _wait_gone(7, KILL_WAIT, probe=lambda p: nt_calls.append(p) or True,
               nap=lambda s: None, steps=NT_WAIT_STEPS)
    wg_n += 1
    if len(nt_calls) > 5:
        bad.append("Windows 的探测格子太密：跑了 %d 次 PowerShell 形状的探测" % len(nt_calls))
    # A464 第 13 条欠的三组用例：toml 读段、_plugin_rows、超时夹紧。本轮全补上。
    # 第一组钉的是「别按行首是 id 就认」这个老坑：[plugin.ui] 的键不能替 [plugin] 回答。
    x_tomls = [
        ('[plugin]\nid = "demo"\n', "plugin", "id", "demo"),
        ("[plugin]\nid = 'sq'\n", "plugin", "id", "sq"),
        ('[plugin]\nid = "demo"  # 尾巴注释\n', "plugin", "id", "demo"),
        ('[other]\nid = "wrong"\n[plugin]\nid = "right"\n', "plugin", "id", "right"),
        ('[plugin]\nid = "x"\n[plugin.ui]\nid_panel = "p"\n', "plugin.ui", "id", None),
        ('[plugin]\nid = "x"\n[plugin.ui]\nid_panel = "p"\n', "plugin", "id_panel", None),
        ('[plugin_runtime]\nauto_start = true\n', "plugin_runtime", "auto_start", "true"),
        ('[plugin_runtime]\nauto_start = false\n', "plugin_runtime", "auto_start", "false"),
        ('[plugin]\nversion = "1"\n', "plugin", "id", None),
    ]
    for x_txt, x_sec, x_key, x_want in x_tomls:
        x_got = toml_section_value(x_txt, x_sec, x_key)
        if x_got != x_want:
            bad.append("toml_section_value(%s.%s) 期望 %r，得到 %r" % (x_sec, x_key, x_want, x_got))
    x_flags = [("[plugin_runtime]\nauto_start = true\n", True),
               ("[plugin_runtime]\nauto_start = True\n", True),
               ("[plugin_runtime]\nauto_start = 1\n", True),
               ("[plugin_runtime]\nauto_start = false\n", False),
               ("[plugin_runtime]\nauto_start = 0\n", False),
               ('[plugin]\nid = "x"\n', None)]      # 没写要回 None，调用方要分得开「显式 false」
    for x_txt, x_wf in x_flags:
        x_gf = toml_section_flag(x_txt, "plugin_runtime", "auto_start")
        if x_gf != x_wf:
            bad.append("auto_start 形状 %r 期望 flag=%r，得到 %r" % (x_txt.strip(), x_wf, x_gf))
    # 第二组用真机抓回来的两种外形：/plugins 是 list，/plugin/status 是以 id 为键的 dict
    x_rows = [
        ({"plugins": [{"plugin_id": "a", "status": "running"}], "message": ""},
         [("a", "running")]),
        ({"plugins": {"b": {"status": "stopped"}}, "time": "t"}, [("b", "stopped")]),
        ({"plugins": {"c": {"runtime_load_state": "failed"}}}, [("c", "failed")]),
        ({"plugins": [{"id": "d", "state": "running"}]}, [("d", "running")]),
        ({"plugins": {"e": "plain string"}}, [("e", "plain string")]),
        ({"plugins": [{}]}, [("?", "?")]),
        ({"plugins": None}, []),
        ([], []),
        ("不是 dict", []),
    ]
    for x_payload, x_wr in x_rows:
        x_gr = _plugin_rows(x_payload)
        if x_gr != x_wr:
            bad.append("_plugin_rows(%r) 期望 %r，得到 %r" % (x_payload, x_wr, x_gr))
    # 第三组：上游 plugin/settings.py:768 对 >300 直接 raise，服务在 import 阶段就崩。
    x_env0 = os.environ.get("NEKO_PLUGIN_STARTUP_TIMEOUT")
    x_hosted0 = os.environ.get("NEKO_PLUGIN_HOSTED_BY_AGENT")
    os.environ["NEKO_PLUGIN_HOSTED_BY_AGENT"] = "1"   # 不带进来就验不出「清掉」这一步
    import tempfile                      # 模块层不引 tempfile，只有自检用得到（与 _symlink_cases 同一口径）
    x_root = Path(tempfile.mkdtemp(prefix="sb-env-"))
    x_n = 0
    try:
        x_a = argparse.Namespace(plugin_startup_timeout=360.0, port_resolved=43117,
                                 isolate_home=True)
        x_e = _server_env(x_root, x_a)
        if float(x_e["NEKO_PLUGIN_STARTUP_TIMEOUT"]) != 300.0:
            bad.append("360 应夹到 300，实得 %s" % x_e["NEKO_PLUGIN_STARTUP_TIMEOUT"])
        x_n += 1
        if not (x_root / "state" / "LocalAppData").is_dir():
            bad.append("isolate_home=True 没建出 LocalAppData 数据根")
        x_n += 1
        if x_e.get("NEKO_PLUGIN_HOSTED_BY_AGENT") is not None:
            bad.append("NEKO_PLUGIN_HOSTED_BY_AGENT 没被清掉")
        x_n += 1
        for x_in, x_want2 in (("45", 45.0), ("600", 300.0), ("abc", 300.0)):
            os.environ["NEKO_PLUGIN_STARTUP_TIMEOUT"] = x_in
            x_g2 = float(_server_env(x_root, x_a)["NEKO_PLUGIN_STARTUP_TIMEOUT"])
            if x_g2 != x_want2:
                bad.append("环境带进 %s 时应生效 %g，实得 %g" % (x_in, x_want2, x_g2))
            x_n += 1
    finally:
        if x_hosted0 is None:
            os.environ.pop("NEKO_PLUGIN_HOSTED_BY_AGENT", None)
        else:
            os.environ["NEKO_PLUGIN_HOSTED_BY_AGENT"] = x_hosted0
        if x_env0 is None:
            os.environ.pop("NEKO_PLUGIN_STARTUP_TIMEOUT", None)
        else:
            os.environ["NEKO_PLUGIN_STARTUP_TIMEOUT"] = x_env0
        shutil.rmtree(x_root, ignore_errors=True)
    # _wait_health 三例：就绪要立刻返回，服务提前退要把日志尾巴与退出码带出来。
    # 本轮真机跑的是 serve 那条路，start 这条以前只有读证。取数函数在这里临时替换，
    # 不改动 _wait_health 本身，跑完在 finally 里换回来。
    hw_root = Path(tempfile.mkdtemp(prefix="sb-wait-"))
    hw_log = hw_root / "server.log"
    hw_log.write_text("\n".join("第%d行" % i for i in range(1, 41)), encoding="utf-8")
    _real_get = globals()["http_get"]

    class _Exited(object):
        returncode = 1

        def poll(self):
            return 1

    try:
        hw_n = 0
        globals()["http_get"] = lambda port, path, timeout=2: (200, '{"status": "ok"}')
        if _wait_health(None, 1, hw_log, 5) != 200:
            bad.append("服务就绪时 _wait_health 没返回 200")
        hw_n += 1
        globals()["http_get"] = lambda port, path, timeout=2: (503, "")
        if _wait_health(None, 1, hw_log, 0) is not None:
            bad.append("timeout=0 应一次都不探，直接返回 None")
        hw_n += 1
        hw_exit = None
        import contextlib
        import io
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            try:
                _wait_health(_Exited(), 1, hw_log, 30)
            except SystemExit as e:
                hw_exit = (e.code, buf.getvalue())
        hw_n += 1
        if hw_exit is None:
            bad.append("服务提前退出时 _wait_health 没停手")
        elif "第40行" not in hw_exit[1] or "code=1" not in hw_exit[1]:
            bad.append("提前退出的诊断没带出日志尾巴与退出码：%r" % (hw_exit[1][-120:],))
        elif hw_exit[0] == 0:
            bad.append("提前退出要走 die，退出码不该是 0")
        hw_n += 1
    finally:
        globals()["http_get"] = _real_get
        shutil.rmtree(hw_root, ignore_errors=True)
    # 2026-11-17 补：_pid_really_alive 是 stop 路径上最后一个没用例的探针，本月改过两次。
    # 三条分支（nt、/proc、ps）都靠注入演，Windows 与 ubuntu 上跑同一组断言。
    ra_n = 0
    HAS_PROC = lambda: True
    NO_PROC = lambda: False
    ra_cases = [
        (lambda p: "242 (python3) S 1 242 242 0 -1 42 1 1", None, True),     # 正常睡眠 = 还在
        (lambda p: "242 (python3) Z 1 242 242 0 -1 42 1 1", None, False),    # 僵尸 = 已退
        (lambda p: "242 (python3) D 1 242 242 0 -1 42 1 1", None, True),     # 不可中断 IO 仍算在
        (lambda p: (_ for _ in ()).throw(FileNotFoundError()), None, False),  # /proc 整目录没了
        (lambda p: (_ for _ in ()).throw(PermissionError()), None, True),     # 读不动就当作还在
        ("242 broken-stat-line", lambda p: (0, b"S"), True),                  # stat 解析不出→退回 ps
        ("242 broken-stat-line", lambda p: (0, b"Z"), False),
        ("242 broken-stat-line", lambda p: (0, b"Z+"), False),
        ("242 broken-stat-line", lambda p: (0, b"S+"), True),
        ("242 broken-stat-line", lambda p: (1, b""), False),                  # ps 说没有这个 pid
        ("242 broken-stat-line", lambda p: (0, b""), False),
        ("242 broken-stat-line",
         lambda p: (_ for _ in ()).throw(OSError("ps 没了")), True),          # ps 跑不了，不判已退
    ]
    for stat_src, ps_src, want_ra in ra_cases:
        ra_n += 1
        ra = stat_src if callable(stat_src) else (lambda p, _t=stat_src: _t)
        got_ra = _pid_really_alive(242, read_stat=ra, run_ps=ps_src, on_nt=False,
                                   proc_tree=HAS_PROC)
        if got_ra is not want_ra:
            bad.append("_pid_really_alive(stat=%r, ps=%r) 期望 %r，得到 %r"
                       % (stat_src if isinstance(stat_src, str) else "callable", ps_src,
                          want_ra, got_ra))
    # A734 的 N2：macOS 没有 /proc。旧实现把 FileNotFoundError 当「已回收」，
    # stop 于是刚发完 SIGTERM 就报「已停止」，被抓住的服务其实还在。
    ra_mac = [
        ("242 (python3) Z 1 2 3 0 -1 4 1 1", lambda p: (0, b"Z\n"), False),
        ("242 (python3) S 1 2 3 0 -1 4 1 1", lambda p: (0, b"S\n"), True),
    ]
    for stat_src, ps_src, want_mac in ra_mac:
        ra_n += 1
        got_mac = _pid_really_alive(242, read_stat=lambda p: (_ for _ in ()).throw(FileNotFoundError()),
                                    run_ps=ps_src, on_nt=False, proc_tree=NO_PROC)
        if got_mac is not want_mac:
            bad.append("macOS 那支（ps 给 %r）期望 %r，得到 %r"
                       % (ps_src(0), want_mac, got_mac))
    ra_n += 1
    if _pid_really_alive(242, read_stat=lambda p: (_ for _ in ()).throw(FileNotFoundError()),
                         run_ps=lambda p: (1, b""), on_nt=False, proc_tree=NO_PROC) is not False:
        bad.append("没有 /proc 且 ps 也说没有这个 pid 时，应当判已退出")

    # nt 那一支同样用注入演，两边平台都能验（on_nt=True 时不碰 PowerShell）
    ra_n += 1
    if _pid_really_alive(242, on_nt=True, nt_probe=lambda p: False) is not False:
        bad.append("nt 分支没把 nt_probe 的 False 传出来")
    ra_n += 1
    if _pid_really_alive(242, on_nt=True, nt_probe=lambda p: True) is not True:
        bad.append("nt 分支没把 nt_probe 的 True 传出来")

    # 状态文件里的 pid 不是数字时，cmd_stop 要说人话，不许抛 ValueError 让整轮 stop 消失。
    stop_root = Path(tempfile.mkdtemp(prefix="sb-badpid-"))
    try:
        for bad_pid in ("abc", 0, -7, {"n": 1}, 1.5, True):
            ra_n += 1
            (stop_root / STATE_FILE).write_text(json.dumps(
                {"pid": bad_pid, "port": 43117, "root": str(stop_root),
                 "mode": "start"}), encoding="utf-8")
            cap = io.StringIO()
            code = None
            with contextlib.redirect_stderr(cap):
                try:
                    cmd_stop(argparse.Namespace(root=str(stop_root), force=False))
                except SystemExit as e:
                    code = e.code
            msg = cap.getvalue()
            if code == 0 or "pid" not in msg:
                bad.append("坏 pid %r 没被人话拦住（退出码 %r，消息 %r）" % (bad_pid, code, msg[:80]))
            if not (stop_root / STATE_FILE).exists():
                bad.append("坏 pid %r 那一步不该顺手删掉状态文件" % (bad_pid,))
    finally:
        shutil.rmtree(stop_root, ignore_errors=True)
    # 例数全部实算（A734 的 O3）：以前这里写死 9 / 4 / 1 / 4 / 5，
    # 加一例会忘改一处，报出来的「164 项」就成了假证据。
    # _server_env 的删凭据循环：以前用例只问 env_is_secret 这个名字形状判得对不对，
    # 「真从子进程环境里删掉了没有」这一环没人核过（终检 sweep 第 6 条）。
    x_root2 = Path(tempfile.mkdtemp(prefix="sb-scrub-"))
    scrub_drop = ["ZZ_TEST_GITHUB_TOKEN", "ZZ_TEST_API_KEY", "ZZ_TEST_SECRET",
                  # PWD 词根命中，_LIKE 后缀挡不住：名字里有 PWD 就该删（旧用例把它放 keep，
                  # 是一条永远不成立的死断言——工单 W03）
                  "ZZ_TEST_PWD_LIKE", "ZZ_TEST_PWD"]
    scrub_keep = ["SSH_AUTH_SOCK", "PATH", "SYSTEMROOT", "PWD"]
    saved = {}
    try:
        for k in scrub_keep + scrub_drop:
            saved[k] = os.environ.get(k)
            os.environ[k] = "Sup3rS3cretValue" if k in scrub_drop else "keep-me"
        ns_env = argparse.Namespace(plugin_startup_timeout=60.0, port_resolved=43117,
                                    isolate_home=True)
        host_before = dict(os.environ)
        se_env = _server_env(x_root2, ns_env)
        # _server_env 改的是副本，不是宿主。这一条断言钉住 .copy()：
        # 去掉它，上面的删凭据断言照样绿，而调用方自己的环境已经被掏空。
        n_before = len(host_before)
        if dict(os.environ) != host_before:
            bad.append("_server_env 就地改了宿主的 os.environ（少了 %d 项、变了 %d 项）"
                       % (n_before - len(os.environ),
                          sum(1 for k, v in os.environ.items() if host_before.get(k) != v)))
        x_n += 1
        for k in scrub_drop:
            x_n += 1
            if k in se_env:
                bad.append("_server_env 没删掉凭据形状变量 " + k)
        for k in scrub_keep:
            x_n += 1
            if k not in se_env:
                bad.append("_server_env 把该留的运行变量删了：" + k)
        # 删了哪些要报出来：不报的话，「删了 0 个」与「这段根本没执行」看着一样
        x_n += 1
        cap_buf = io.StringIO()
        with contextlib.redirect_stdout(cap_buf):
            _server_env(x_root2, ns_env)
        if "已从沙箱环境删除" not in cap_buf.getvalue():
            bad.append("_server_env 没报告删了哪些变量")
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(x_root2, ignore_errors=True)

    # plugin-add / plugin-rm 的真实文件动作。这两个函数会往被挂载的 checkout 里写，
    # 以前只有读证没有用例（终检 sweep 第 12 条）。全程在临时目录里跑。
    pa_n = 0
    pa_root = Path(tempfile.mkdtemp(prefix="sb-plug-"))
    try:
        repo = pa_root / "repo"
        (repo / "plugin" / "plugins").mkdir(parents=True)
        src = pa_root / "src"
        src.mkdir()
        (src / "main.py").write_text("print(1)\n", encoding="utf-8")
        (src / ".git").mkdir()                      # 该被 ignore_patterns 挡掉
        (src / ".git" / "junk").write_text("x", encoding="utf-8")
        ns = argparse.Namespace(root=str(pa_root), src=str(src), link=False)

        def _cap(fn, *a):
            buf = io.StringIO()
            code = 0
            with contextlib.redirect_stdout(buf):
                try:
                    fn(*a)
                except SystemExit as e:
                    code = e.code or 0
            return code, buf.getvalue()

        # 没写 auto_start：要复制成功，并且明确警告「不会被 autostart」
        (src / "plugin.toml").write_text('[plugin]\nid = "demo_plugin"\nversion = "1"\n',
                                         encoding="utf-8")
        rc, out = _cap(cmd_plugin_add, ns)
        pa_n += 1
        dest = repo / "plugin" / "plugins" / "demo_plugin"
        if rc != 0 or not (dest / "main.py").is_file():
            bad.append("plugin-add 没把插件复制进去（rc=%s，%s）" % (rc, out[-120:]))
        pa_n += 1
        if (dest / ".git").exists():
            bad.append("plugin-add 把 .git 也复制进别人的 checkout 了")
        pa_n += 1
        if "auto_start" not in out:
            bad.append("plugin-add 没报告 auto_start 缺失")
        # 重装：dest 已存在时要能替换，不许 rmtree 抛
        rc2, out2 = _cap(cmd_plugin_add, ns)
        pa_n += 1
        if rc2 != 0 or not (dest / "main.py").is_file():
            bad.append("plugin-add 重装失败（rc=%s，%s）" % (rc2, out2[-120:]))
        # 非法 id：必须拒绝，否则 rmtree 会删到 plugins 之外
        (src / "plugin.toml").write_text('[plugin]\nid = "../evil"\n', encoding="utf-8")  # forge-declared: SEC-1 理由=自检夹具里的越界 id 出处=AUDIT.md#sec-declared 复审=2026-12-15
        rc3, out3 = _cap(cmd_plugin_add, ns)
        pa_n += 1
        if rc3 == 0:
            bad.append("非法插件 id「../evil」没被拦住")
        if (pa_root / "evil").exists() or (repo / "plugin" / "evil").exists():
            bad.append("非法 id 那一步真写出了目录，越界了")
        # plugin.toml 缺失
        (src / "plugin.toml").unlink()
        rc4, _o4 = _cap(cmd_plugin_add, ns)
        pa_n += 1
        if rc4 == 0:
            bad.append("src 下没有 plugin.toml 时 plugin-add 没拒绝")
        # plugin-rm：dry-run 不许动手，正式删要删干净
        (src / "plugin.toml").write_text('[plugin]\nid = "demo_plugin"\n', encoding="utf-8")
        _cap(cmd_plugin_add, ns)
        pa_n += 1
        rc5, out5 = _cap(cmd_plugin_rm, argparse.Namespace(root=str(pa_root), id="demo_plugin",
                                                           dry_run=True))
        if not (dest / "main.py").is_file():
            bad.append("plugin-rm --dry-run 把目录删了：%s" % out5[-120:])
        pa_n += 1
        rc6, out6 = _cap(cmd_plugin_rm, argparse.Namespace(root=str(pa_root), id="demo_plugin",
                                                           dry_run=False))
        if dest.exists():
            bad.append("plugin-rm 没删掉插件目录（rc=%s，%s）" % (rc6, out6[-120:]))
        pa_n += 1
        rc7, _o7 = _cap(cmd_plugin_rm, argparse.Namespace(root=str(pa_root), id="gone_plugin",
                                                          dry_run=False))
        if rc7 == 0:
            bad.append("删一个不存在的插件 id 应该报错，不该静默成功")
        pa_n += 1
        rc8, _o8 = _cap(cmd_plugin_rm, argparse.Namespace(root=str(pa_root), id="../../etc",
                                                          dry_run=False))
        if rc8 == 0:
            bad.append("plugin-rm 的 --id 没做同样校验，可以指到 plugins 之外")
    except OSError as e:
        bad.append("plugin-add/rm 用例没跑成：" + type(e).__name__)
    finally:
        shutil.rmtree(pa_root, ignore_errors=True)
    cf_n = _casefold_cases(bad)
    jc_n = _junction_cases(bad)
    run_n = _run_cases(bad)
    guard_n = _guard_cases(bad)
    total = cf_n + jc_n + run_n + guard_n + (len(keep) + len(drop) + len(bad_ids) + len(good_ids) + len(stop_cases)
             + len(verdict_cases) + len(posix_cases) + len(no_ps_cases)
             + len(stat_cases) + len(alive_cases) + wg_n + len(x_tomls) + len(x_flags)
             + len(x_rows) + x_n + hw_n + ra_n + len(kill_cases) + kill_extra_n
             + pa_n) + _symlink_cases(bad)
    print("SANDBOX SELF-TEST: %s（%d 项）" % ("PASS" if not bad else "FAIL", total))
    for m in bad:
        print("  FAIL:", m)
    return 0 if not bad else 1


def _run_with_events(name, fn, args):
    """给非 run 的子命令补一条 --json 事件：一命令一行，形状与 run 的步骤事件一致。

    只在 --json 下生效；人读模式保持原样，不多打一行。
    """
    if not getattr(args, "json", False):
        return fn(args)
    _JSON_MODE["on"] = True
    ev = _EventLog(True)
    root = getattr(args, "root", None)
    if root:
        try:
            ev.repro = collect_repro(repo_dir(Path(root).expanduser().resolve()), "")
        except OSError:
            ev.repro = None
    _LAST_ERROR["msg"] = ""
    t0 = time.monotonic()
    # 命令自己的打印（doctor 的检查表、status 的 JSON）改走 stderr，
    # stdout 只留事件行——前端按行解析不会被半截文本打断。
    import contextlib
    try:
        with contextlib.redirect_stdout(sys.stderr):
            out = fn(args)
    except SystemExit as e:
        code = int(e.code or 0)
        ev.emit(name, "ok" if code == 0 else "fail", duration_ms=(time.monotonic() - t0) * 1000,
                exit_code=code, detail=_LAST_ERROR["msg"])
        raise
    ev.emit(name, "ok", duration_ms=(time.monotonic() - t0) * 1000, exit_code=0)
    return out


def main():
    ap = argparse.ArgumentParser(description="N.E.K.O 插件运行时沙箱")
    ap.add_argument("--self-test", action="store_true",
                   help="内置自检（CI 用），不需要 --root")
    ap.add_argument("--json", action="store_true", default=False,
                   help="每一步输出一行 JSON 事件（工坊前端对接用；子命令后也能写）")
    if "--self-test" in sys.argv:
        return _self_test()
    sub = ap.add_subparsers(dest="cmd", required=True)

    def j(p):
        """子命令上也接受 --json，且不覆盖全局那个（SUPPRESS 才不打架）。"""
        p.add_argument("--json", action="store_true", default=argparse.SUPPRESS,
                       help="每一步输出一行 JSON 事件")
        return p

    d = j(sub.add_parser("doctor", help="检查环境前置条件"))
    d.add_argument("--root", default=None)
    d.add_argument("--port", type=int, default=DEFAULT_PORT)
    d.set_defaults(func=cmd_doctor)

    p = j(sub.add_parser("prepare", help="挂载已有源码或克隆官方仓库，并建隔离目录"))
    p.add_argument("--root", required=True)
    p.add_argument("--repo", default=None, help="已有的 N.E.K.O 源码目录（推荐，免克隆）；fork 与钉版本也走这条路")
    p.set_defaults(func=cmd_prepare)

    y = j(sub.add_parser("sync", help="拉取官方最新源码（官方迭代快，跑前先同步）"))
    y.add_argument("--root", required=True)
    y.add_argument("--hard", action="store_true", help="本地有改动时强制对齐 origin（会丢改动）")
    y.set_defaults(func=cmd_sync)

    i = j(sub.add_parser("install", help="安装依赖到沙箱 venv"))
    i.add_argument("--root", required=True)
    i.add_argument("--python", default=None,
                   help="建 venv 用的解释器路径。给了就用它。没给时 uv 走 --py-version（默认 3.11），"
                        "pip 走当前解释器")
    i.add_argument("--no-uv", action="store_true", help="禁用 uv，强制用 pip（排障用）")
    i.add_argument("--insecure-pip", dest="insecure_pip", action="store_true",
                   help="pip 首次失败后允许用 --trusted-host 关闭 TLS 校验重试（有中间人风险，"
                        "默认不允许）")
    i.add_argument("--py-version", default="3.11", help="uv 建 venv 时的 Python 版本（默认 3.11）")
    i.set_defaults(func=cmd_install)

    a = j(sub.add_parser("plugin-add", help="把待测插件放进沙箱"))
    a.add_argument("--root", required=True)
    a.add_argument("--src", required=True)
    a.add_argument("--link", action="store_true", help="软链而非复制（仅类 Unix）")
    a.set_defaults(func=cmd_plugin_add)

    r = j(sub.add_parser("plugin-rm", help="移除 plugin-add 放进源码目录的插件"))
    r.add_argument("--root", required=True)
    r.add_argument("--id", required=True, help="插件 id（= plugin.toml 里的 name）")
    r.add_argument("--dry-run", action="store_true")
    r.set_defaults(func=cmd_plugin_rm)

    v = j(sub.add_parser("serve", help="前台运行服务（配合受管后台任务，进程常驻）"))
    v.add_argument("--root", required=True)
    v.add_argument("--port", type=int, default=DEFAULT_PORT)
    v.add_argument("--python", default=None)
    v.add_argument("--plugin-startup-timeout", type=float, default=60.0)
    v.add_argument("--no-isolate-home", dest="isolate_home", action="store_false", default=True)
    v.set_defaults(func=cmd_serve)

    s = j(sub.add_parser("start", help="启动插件服务器并等待 /health"))
    s.add_argument("--root", required=True)
    s.add_argument("--port", type=int, default=DEFAULT_PORT)
    s.add_argument("--timeout", type=int, default=300, help="等待 /health 就绪的秒数（首启较慢）")
    s.add_argument("--plugin-startup-timeout", type=float, default=60.0,
                   help="单个插件启动就绪的等待秒数，透传 NEKO_PLUGIN_STARTUP_TIMEOUT（默认 60，上游默认 10 对冷 venv 太短；"
                        f"上游对 >{UPSTREAM_STARTUP_TIMEOUT_MAX:g} 直接 ValueError，本脚本会夹紧）")
    s.add_argument("--python", default=None, help="指定解释器（默认 <root>/.venv）")
    s.add_argument("--no-isolate-home", dest="isolate_home", action="store_false", default=True,
                   help="不重定向 HOME（默认重定向到 <root>/state/home）")
    s.set_defaults(func=cmd_start)

    t = j(sub.add_parser("status", help="查看运行状态与基础路由"))
    t.add_argument("--root", required=True)
    t.set_defaults(func=cmd_status)

    x = j(sub.add_parser("stop", help="停止沙箱服务"))
    x.add_argument("--root", required=True)
    x.add_argument("--force", action="store_true",
                   help="读不到 pid 命令行时也照杀。只在确认 pid 仍属于沙箱服务后用")
    x.set_defaults(func=cmd_stop)

    rn = j(sub.add_parser("run", help="真调一次入口：POST /runs → 轮询 → export"))
    rn.add_argument("plugin", help="插件 id（= plugin.toml 的 [plugin].id，也是目录名）")
    rn.add_argument("entry", help="入口 id（@plugin_entry(id=...) 里的那个）")
    rn.add_argument("--root", required=True)
    rn.add_argument("--args", dest="args_json", default=None,
                    help="入口参数，JSON 对象（默认 {}）")
    rn.add_argument("--timeout", type=float, default=60.0,
                    help="客户端等 run 到终态的秒数（默认 60）；到点先 POST cancel 再退出")
    rn.add_argument("--port", type=int, default=DEFAULT_PORT, help="没在跑时新起服务的端口")
    rn.add_argument("--python", default=None, help="指定解释器（默认 <root>/.venv）")
    rn.add_argument("--start-timeout", type=float, default=300.0,
                    help="新起宿主时等 /health 的秒数（默认 300，首启较慢）")
    rn.add_argument("--plugin-startup-timeout", type=float, default=60.0,
                    help="透传 NEKO_PLUGIN_STARTUP_TIMEOUT（默认 60；上游 >300 直接 ValueError）")
    rn.add_argument("--no-isolate-home", dest="no_isolate_home", action="store_true",
                    help="不重定向 HOME（默认重定向；会读到真实 %%LOCALAPPDATA%%\\N.E.K.O）")
    rn.add_argument("--yes", action="store_true",
                    help="试运行保护已确认：入口涉及写盘/联网/起进程时也照跑")
    rn.add_argument("--keep", action="store_true",
                    help="本次 run 的产物不参与 7 天清理")
    rn.add_argument("--keep-days", type=float, default=RUN_KEEP_DAYS,
                    help=f"产物保留天数（默认 {RUN_KEEP_DAYS}）；到点只删 <root>/runs 下自己建的那级")
    rn.set_defaults(func=cmd_run)

    args = ap.parse_args()
    if getattr(args, "cmd", "") == "run":
        raw = getattr(args, "args_json", None)
        if raw:
            try:
                parsed = json.loads(raw)
            except ValueError as e:
                die(f"--args 不是合法 JSON：{e}")
            if not isinstance(parsed, dict):
                die("--args 必须是 JSON 对象，例如 --args '{\"x\": 1}'")
            args.args_parsed = parsed
        else:
            args.args_parsed = {}
        # run 自己按步骤发事件，不再套一层（否则会多出一条同名的 run 事件）
        return cmd_run(args)
    return _run_with_events(args.cmd, getattr(args, "func"), args)


if __name__ == "__main__":
    # 丢掉返回值会让 CI 的「Sandbox self-test」这一步永远不会红（A472 的反向对照抓到）。
    # 只把整数当退出码：命令路径里 cmd_* 若返回非零值，不该被当成失败码。
    _rc = main()
    sys.exit(_rc if isinstance(_rc, int) else 0)
