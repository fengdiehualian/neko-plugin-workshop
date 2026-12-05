"""复核 Linux 首装包 N.E.K.O.PluginWorkshop-linux-x64.tar.gz。离线复核在 Windows 和 Linux 上都能跑,只用标准库。

用法(-B:不在仓库的 workbench\\__pycache__ 里写字节码):
    python -I -B tools/check_linux_package.py <包.tar.gz>             # 人看的报告
    python -I -B tools/check_linux_package.py <包.tar.gz> --json      # 机器可读:stdout 只有一份 JSON,过程信息走 stderr
    python3 -I -B tools/check_linux_package.py <包.tar.gz> --smoke    # 真机冒烟,只在 Linux 上跑(见下)

解包要用能保留符号链接的工具(`tar xzf <包>`):_py/bin/python3 等一千多个条目是符号链接,用不保留符号链接的工具
(某些解压软件、解到不支持的文件系统)解出来会悄悄变成普通文件或干脆消失,工坊就找不到随包 Python。
下面的必查条目因此要求 _py/bin/python3 是符号链接条目;冒烟也是用 GNU tar 解包来验证的。

离线复核什么(与 build_linux.py 出厂检查同一份口径,但独立于构建过程再走一遍,所以能查别人出的包):
  · 条目:顶层只有 NEKOWorkshop/,名字全是正斜杠的相对路径,没有重复、没有硬链接/设备这类条目;
  · 模式位:目录 0755、符号链接 0777、普通文件 0644,只有可执行文件 0755(start.sh、_bin/bun、_zcode/node、_py/bin/*);
    uid/gid 为 0、uname/gname 为空、mtime 等于 BUILD_INFO.sourceDateEpoch;
  · 必查条目在(载荷那一份照 build_payload.py 的 REQUIRED,外加 start.sh、_bin/bun、_py/bin/python3(必须是符号链接)、_site/pydantic,
    以及许可声明那五份:LINUX-RUNTIMES-NOTICES.md、_bin/LICENSE.md、_zcode/LICENSE、_zcode/LICENSE-APACHE-2.0.txt、
    _py/lib/python3.11/LICENSE.txt);
  · 禁含条目不在(runtime/、workspace/、market-corpus/、_engine/、本机配置…),白名单之外的条目一律算问题;
  · _site 里没有 .pyd/.dll/.exe;_py、_site 里没有按时间戳校验的 .pyc(包内 mtime 是固定值,那种 .pyc 必然失效);
  · BUILD_INFO.json:字段齐全,版本等于包内 package.json,三件运行时对得上 linux_bundle.json,zcode 版本对得上 zcode_bundle.json;
  · _bin/bun、_zcode/node、_zcode/zcode.cjs(以及 _py/bin/python3.11、_zcode/provider/zcode-builtin.json、四份许可全文)的 sha256 对两份登记;
  · 许可声明:BUILD_INFO.licenses 列全五份文件且与包内文件逐份对得上;LINUX-RUNTIMES-NOTICES.md 点名了每一件运行时、写明了 zcode.cjs 的
    上游仓库与登记版本;里面的 _site 许可表与「从包内各 dist-info/METADATA 重新生成的那张」逐行相同,既没有许可文件也没有许可声明的包算问题;
    BUILD_INFO.site / siteRecords 与包内各 dist-info、RECORD 对得上(_site 没有别的哈希约束,这是它唯一的留痕);
    BUILD_INFO.pySharedLibs 与「按包内条目重新扫出来的 _py/lib 共享库清单」一致,声明文件里那张表也逐行相同。
  退出码:0 = 通过,1 = 有问题(问题在 problems 里逐条列着)。

冒烟(--smoke,给 GitHub Actions 的 ubuntu runner 用;本机没有 Linux 时跑不了):
  用 GNU tar 解到 $HOME/neko-linux-smoke/<随机>/ 下(与用户该用的 `tar xzf` 同一个工具:保留符号链接)
  → 写一份 wb-studio.config.json(随机端口、openBrowser:false、engineMode:"cli"、engineCmd:[])
  和 runtime/apis.json(假的测试号)→ ./start.sh → 最多 30 秒等 /api/health 回 200 且 workspace 指向该目录 → 底座是随包 ZCode
  → 首页是主页 → _zcode/node _zcode/zcode.cjs --version 退 0 且输出里有登记的版本 → _py/bin/python3 -c "import pydantic, fastapi, httpx, psutil" 退 0
  → _bin/bun --version → 收尾:停掉工坊进程、打印 runtime/studio.log 末尾(runtime/launcher-error.log 有内容时一并打印)、删掉冒烟目录。每一步的输出都进日志。
  为什么不解到 /tmp 或 mktemp:start.sh 有「临时目录守卫」——安装目录位于 /tmp/、/var/tmp/ 或 $TMPDIR 之下时它拒绝启动
  (对应 start.cmd 的 \\Temp\\ 守卫:防止用户在压缩包预览里直接运行),没有也不该有绕过开关。所以这里解到 $HOME 之下,
  并且开头自己先查一遍:目录落在临时目录之下就停手并说明原因(--smoke-base 可换位置),不让它表现成一句莫名其妙的 start.sh 拒绝。
  (这个文件头不是原始字符串:反斜杠要写成两个。少写一个,Python 3.12 起每次运行都会在日志里刷一行 SyntaxWarning。)
"""
import argparse
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "workbench"))
import build_linux as bl  # noqa: E402  (口径、verify_tar、inspect_tar 都在它那里:同一份规则两头用)

BUNDLE = os.path.join(ROOT, "workbench", "linux_bundle.json")
ZCODE_BUNDLE = os.path.join(ROOT, "workbench", "zcode_bundle.json")
PAYLOAD_GATES = os.path.join(ROOT, "workbench", "build_payload.py")
SMOKE_IMPORT = "import pydantic, fastapi, httpx, psutil"
SMOKE_WAIT_SEC = 30
# 单次 HTTP 探测的超时。正常情况下 /api/health 立刻就回;但没用 cli 引擎模式时它要先探一次引擎(最多 3 秒),
# start.cmd 那边实测过「活着但要 3.4 秒才回」。给 8 秒,免得把慢当死;总共等多久由 SMOKE_WAIT_SEC 管,与它无关。
SMOKE_HTTP_TIMEOUT = 8


# ---------------------------------------------------------------- 两个入口共用的小件

def package_facts(tar_path):
    """一个包文件的身份:{path(绝对路径), size(字节数), sha256}。离线复核的结果与冒烟开头那一行用的都是这一份。
    别自己写 `_, sha = bl.sha256_file(…)`:sha256_file 返回的是 (哈希, 字节数),接反了不报错,只会悄悄把字节数当成哈希
    (ubuntu 首跑的冒烟日志里「sha256=」那一栏印的就是字节数)。"""
    return dict({"path": os.path.abspath(tar_path)}, **bl.file_facts(tar_path))


def smoke_object_line(facts):
    """冒烟开头那一行(人看的):路径、字节数、sha256。与离线复核报告第一段、SHA256SUMS-linux.txt 里的是同一个哈希,便于对着看。"""
    return "冒烟对象:%s(%s 字节,sha256=%s)" % (facts["path"], format(facts["size"], ","), facts["sha256"])


# ---------------------------------------------------------------- 离线复核

def check(tar_path, bundle, zb, payload_source):
    """复核一个成品 tar.gz,返回结果字典(ok / problems / …)。不打印、不退出,便于单测与 --json。"""
    res = {"ok": False, "package": None, "counts": None, "modes": None, "executables": [], "links": None,
           "required": [], "hashes": {}, "licenses": [], "site_licenses": [], "py_shared_libs": [], "build_info": None, "problems": []}
    bad = res["problems"]
    try:
        gates = bl.payload_gates(payload_source)
        expect = bl.expected_hashes(bundle, zb)
        required = bl.linux_required(gates["REQUIRED"])
        runtimes = bl.runtime_entries(bundle)
    except bl.BuildError as e:
        bad.append(str(e))
        return res
    if runtimes["node"]["version"] != str(zb.get("nodeVersion") or ""):
        bad.append("linux_bundle.json 里 node 的版本 %r 与 zcode_bundle.json 的 nodeVersion %r 不一致(同一份 zcode.cjs 两端该跑同一个 Node)"
                   % (runtimes["node"]["version"], zb.get("nodeVersion")))
    if not os.path.isfile(tar_path):
        bad.append("找不到这个文件:%s" % tar_path)
        return res
    res["package"] = package_facts(tar_path)
    # site_meta_match:_site 各 dist-info 的 METADATA 与 RECORD 顺手读出来(许可表与 RECORD 指纹要核)
    try:
        entries, hashes, blobs, _pax = bl.inspect_tar(tar_path, expect, bl.READ_NAMES, bl.site_meta_match)
    except Exception as e:
        bad.append("读不了这个包(不是 tar.gz,或者损坏了):%s %s" % (e.__class__.__name__, e))
        return res
    if not entries:
        bad.append("包里一个条目都没有")
        return res

    # 盘点:数量、模式位分布、可执行文件、符号链接
    kinds = [e["kind"] for e in entries.values()]
    res["counts"] = {"entries": len(entries), "files": kinds.count("file"), "dirs": kinds.count("dir"),
                     "links": kinds.count("link"), "other": kinds.count("other")}
    modes = {}
    for e in entries.values():
        key = "%04o" % (e["mode"] & 0o7777)
        modes[key] = modes.get(key, 0) + 1
    res["modes"] = dict(sorted(modes.items()))
    res["executables"] = sorted(e["name"][len(bl.TOP) + 1:] for e in entries.values()
                                if e["kind"] == "file" and e["mode"] & 0o7777 == 0o755)
    links = [e for e in entries.values() if e["kind"] == "link"]
    res["links"] = {
        "count": len(links),
        "absolute_or_outside": sorted(e["name"] for e in links if not bl.link_inside(e["name"], e["linkname"], bl.TOP)),
        "dangling": sorted(e["name"] for e in links if bl.link_inside(e["name"], e["linkname"], bl.TOP)
                           and bl.resolve_link(entries, e["name"]) is None),
    }

    # BUILD_INFO.json 与 package.json
    pkg_version = None
    blob = blobs.get(bl.TOP + "/package.json")
    if blob is None:
        bad.append("包内没有 package.json(或它不是普通文件)")
    else:
        try:
            pkg_version = str(json.loads(blob.decode("utf-8"))["version"])
        except Exception as e:
            bad.append("包内 package.json 读不出版本号:%s" % e)
    info = None
    blob = blobs.get(bl.TOP + "/BUILD_INFO.json")
    if blob is None:
        bad.append("包内没有 BUILD_INFO.json(或它不是普通文件):包来路不明")
    else:
        try:
            info = json.loads(blob.decode("utf-8"))
        except Exception as e:
            bad.append("包内 BUILD_INFO.json 不是合法 JSON:%s" % e)
    if info is not None:
        res["build_info"] = info
        bad += bl.build_info_problems(info, bundle, zb, pkg_version)
        # 许可声明:BUILD_INFO.licenses、声明文件本身、_site 许可表与 RECORD 指纹(与构建时同一个 verify_notice)
        rows = bl.site_rows_from_package(entries, blobs)
        res["site_licenses"] = rows
        res["py_shared_libs"] = bl.py_shared_libs_from_package(entries)
        bad += bl.verify_notice(entries, hashes, blobs, info, rows, zb)
    epoch = info.get("sourceDateEpoch") if isinstance(info, dict) else None
    if isinstance(epoch, bool) or not isinstance(epoch, int):
        epoch = None

    # 出厂检查的那一份口径(与 build_linux.py 共用 verify_tar)
    bad += bl.verify_tar(entries, hashes, blobs,
                         allow=tuple(gates["allow_prefix"]) + bl.EXTRA_ALLOW, required=required,
                         forbidden=bl.linux_forbidden(gates["FORBIDDEN"]),
                         not_packaged=tuple(gates["NOT_PACKAGED"]), epoch=epoch, expect=expect)

    # 给人看的逐项结果:必查条目、哈希、许可声明
    for path, minimum in required:
        e = entries.get(bl.TOP + "/" + path)
        if e is None:
            res["required"].append({"path": path, "ok": False, "status": "不在包里"})
        else:
            res["required"].append({"path": path,
                                    "ok": e["kind"] == "file" and e["size"] >= minimum
                                    and e["mode"] & 0o7777 == bl.expected_mode(path, e["kind"]),
                                    "status": "%s %04o %s 字节" % ("文件" if e["kind"] == "file" else e["kind"], e["mode"] & 0o7777,
                                                                  format(e["size"], ","))})
    for path in bl.REQUIRED_LINKS + bl.REQUIRED_DIRS:
        e = entries.get(bl.TOP + "/" + path)
        need_link = path in bl.REQUIRED_LINKS
        res["required"].append({"path": path, "ok": e is not None and (not need_link or e["kind"] == "link"),
                                "status": ("不在包里" if e is None else
                                           "符号链接 -> %s" % e["linkname"] if e["kind"] == "link" else
                                           "%s(应为符号链接)" % e["kind"] if need_link else "%s" % e["kind"])})
    for arc, want in sorted(expect.items(), key=lambda kv: kv[1]["label_path"]):
        got = hashes.get(arc)
        res["hashes"][want["label_path"]] = {
            "registry": want["label"], "expected": want["sha256"], "size": want["size"],
            "actual": got["sha256"] if got else None,
            "ok": bool(got and got["sha256"] == want["sha256"] and got["size"] == want["size"]),
        }
    listed = {}
    if isinstance(info, dict) and isinstance(info.get("licenses"), list):
        listed = {r.get("path"): r for r in info["licenses"] if isinstance(r, dict)}
    for path, _minimum in bl.LICENSE_FILES:
        e, rec, got = entries.get(bl.TOP + "/" + path), listed.get(path), hashes.get(bl.TOP + "/" + path)
        in_pkg = e is not None and e["kind"] == "file"
        res["licenses"].append({"path": path, "in_package": in_pkg, "in_build_info": rec is not None,
                                "ok": bool(in_pkg and rec and got and got["sha256"] == rec.get("sha256")
                                           and got["size"] == rec.get("size"))})
    res["ok"] = not bad
    return res


def render(res):
    """把 check() 的结果写成人看的报告(每行一个字符串)。"""
    p = res.get("package") or {}
    out = ["== Linux 首装包复核 =="]
    out.append("包:%s" % p.get("path", "(没读到)"))
    if p:
        out.append("    %s 字节  sha256=%s" % (format(p["size"], ","), p["sha256"]))
    c = res.get("counts")
    if c:
        out.append("条目:%s(文件 %s / 目录 %s / 符号链接 %s / 其它 %s)" % (
            format(c["entries"], ","), format(c["files"], ","), format(c["dirs"], ","), format(c["links"], ","), c["other"]))
    if res.get("modes") is not None:
        out.append("模式位:" + "、".join("%s × %s" % (k, format(v, ",")) for k, v in res["modes"].items()))
    ex = res.get("executables") or []
    if res.get("counts"):
        out.append("可执行文件(%d 个):%s" % (len(ex), ", ".join(ex) if ex else "(无)"))
    lk = res.get("links")
    if lk and res.get("counts"):
        out.append("符号链接 %d 条:指向包外或绝对路径 %d 条,指不到东西 %d 条" % (
            lk["count"], len(lk["absolute_or_outside"]), len(lk["dangling"])))
    req = res.get("required") or []
    if req:
        out.append("必查条目 %d 项,在位 %d 项:" % (len(req), sum(1 for r in req if r["ok"])))
        for r in req:
            out.append("    %s %-32s %s" % ("✓" if r["ok"] else "✗", r["path"], r["status"]))
    hs = res.get("hashes") or {}
    if hs:
        out.append("哈希对登记:")
        for path, r in hs.items():
            out.append("    %s %-36s %s  期望 %s…  实算 %s" % (
                "✓" if r["ok"] else "✗", path, r["registry"], r["expected"][:16],
                (r["actual"][:16] + "…") if r["actual"] else "(算不出)"))
    info = res.get("build_info")
    if isinstance(info, dict):
        rt = info.get("runtimes") if isinstance(info.get("runtimes"), dict) else {}
        out.append("BUILD_INFO.json:ref=%s commit=%s version=%s platform=%s builtAt=%s generator=%s" % (
            info.get("ref"), info.get("commit"), info.get("version"), info.get("platform"), info.get("builtAt"), info.get("generator")))
        out.append("    sourceDateEpoch=%s" % (info.get("sourceDateEpoch"),))
        for key in ("bun", "node", "python"):
            rec = rt.get(key) if isinstance(rt.get(key), dict) else {}
            out.append("    %-6s 版本 %-18s 压缩包 %s 字节 sha256=%s…  包内文件 %s sha256=%s…" % (
                key, rec.get("version", "(缺)"), format(rec.get("size", 0), ","), str(rec.get("sha256", ""))[:16],
                rec.get("file", "(缺)"), str(rec.get("fileSha256", ""))[:16]))
        zc = info.get("zcode") if isinstance(info.get("zcode"), dict) else {}
        frm = zc.get("from") if isinstance(zc.get("from"), dict) else {}
        out.append("    zcode   %s(node %s;取自 release %s 的 %s)" % (
            zc.get("agentVersion", "(缺)"), zc.get("nodeVersion", "(缺)"), frm.get("release", "(缺)"), frm.get("asset", "(缺)")))
        site = info.get("site") if isinstance(info.get("site"), dict) else {}
        out.append("    _site   %d 个包:%s" % (len(site), ", ".join("%s %s" % kv for kv in sorted(site.items()))))
        lic = [r.get("path") for r in (info.get("licenses") if isinstance(info.get("licenses"), list) else []) if isinstance(r, dict)]
        out.append("    许可声明(BUILD_INFO.licenses 登记了 %d 份):%s" % (len(lic), ", ".join(str(x) for x in lic) or "(缺)"))
    elif res.get("counts"):
        out.append("BUILD_INFO.json:读不到(见下面的问题)")
    lc = res.get("licenses") or []
    if lc and res.get("counts"):
        out.append("许可声明文件 %d 份,核对通过 %d 份:%s" % (
            len(lc), sum(1 for x in lc if x["ok"]), ", ".join(("✓ " if x["ok"] else "✗ ") + x["path"] for x in lc)))
    rows = res.get("site_licenses") or []
    if rows:
        out.append("_site 许可表(从包内各 dist-info/METADATA 照实抄,%d 个包;与 LINUX-RUNTIMES-NOTICES.md 逐行比对):" % len(rows))
        for r in rows:
            out.append("    %-30s %-12s %s%s" % (r["name"], r["version"], r["statement"] or "(没有任何许可声明)",
                                                 "" if r["ok"] else "  !! 既没有许可文件、也没有许可声明"))
    libs = res.get("py_shared_libs") or []
    if libs:
        out.append("_py/lib 下名字像共享库的文件 %d 个(许可全文不在本包内;清单记在 BUILD_INFO.pySharedLibs):" % len(libs))
        for r in libs:
            out.append("    %-52s %s" % (r["path"], r["project"] or "(对应哪个项目没有把握,只列文件名)"))
    problems = res.get("problems") or []
    scope = [x for x in problems if any(k in x for k in ("禁含条目", "本机配置文件", "白名单之外", "Windows 二进制"))]
    if res.get("counts"):
        out.append("禁含条目与白名单(runtime/ workspace/ market-corpus/ _engine/、本机配置、名单外条目、_site 里的 Windows 二进制):%s"
                   % ("未发现问题" if not scope else "%d 条问题,见下" % len(scope)))
    out.append("问题(%d 条):" % len(problems))
    for x in problems:
        out.append("  - %s" % x)
    out.append("结论:" + ("通过" if res.get("ok") else "不通过"))
    return out


# ---------------------------------------------------------------- 冒烟(只在 Linux 上)

def free_port(used):
    """拿一个空闲端口:让系统分配,立刻释放。used 记着本次已经发过的,避免几次冒烟撞在同一个端口上。"""
    for _ in range(10):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        finally:
            s.close()
        if port not in used:
            used.add(port)
            return port
    raise bl.BuildError("拿不到空闲端口")


def http_get(url, timeout):
    """GET 一下,返回 (状态码, 响应体字节)。连不上直接抛异常,由调用方决定要不要重试。"""
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def process_cmdline(pid):
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as f:
            return f.read().replace(b"\x00", b" ").decode("utf-8", "replace")
    except OSError:
        return ""


def studio_pids(root, run_dir):
    """找出这次冒烟起的工坊进程,只认它、不碰这台机器上别的工坊实例。
    两个来源:runtime/studio.log 里它自己记的「studio 启动 pid=」;命令行里带着本次临时目录的进程。
    最后再按 /proc 里的命令行核一遍「确实是 wb-studio.mjs」才返回,防止日志解析错或 pid 被复用。"""
    pids = set()
    try:
        with open(os.path.join(root, "runtime", "studio.log"), encoding="utf-8", errors="replace") as f:
            pids.update(int(x) for x in re.findall(r"studio 启动 pid=(\d+)", f.read()))
    except OSError:
        pass
    needle = (run_dir + os.sep).encode("utf-8")
    if os.path.isdir("/proc"):
        for entry in os.listdir("/proc"):
            if not entry.isdigit() or int(entry) == os.getpid():
                continue
            try:
                with open("/proc/%s/cmdline" % entry, "rb") as f:
                    cmd = f.read()
            except OSError:
                continue
            if needle in cmd and b"wb-studio.mjs" in cmd:
                pids.add(int(entry))
    return sorted(p for p in pids if p not in (os.getpid(), os.getppid()) and "wb-studio.mjs" in process_cmdline(p))


def stop_server(root, run_dir, port, log):
    """收尾:先 SIGTERM 整个进程组(start.sh 用 setsid 起的,工坊是组长),10 秒不退再 SIGKILL。返回一句结果。"""
    pids = studio_pids(root, run_dir)
    if not pids:
        log("    没有还在跑的工坊进程(它可能已经自己退了——对照上面的健康检查看)")
        return "无残留进程"

    def sig(p, s):
        try:
            if os.getpgid(p) == p:
                os.killpg(p, s)        # 它自己是组长(start.sh 用 setsid 起的):连同它拉起来的子进程一起
            else:
                os.kill(p, s)          # 不是组长就只发给它自己:绝不对别人的进程组下手
        except OSError:
            pass
    log("    工坊进程 pid=%s,发 SIGTERM" % pids)
    for p in pids:
        sig(p, signal.SIGTERM)
    deadline = time.time() + 10
    while time.time() < deadline and studio_pids(root, run_dir):
        time.sleep(0.3)
    left = studio_pids(root, run_dir)
    if left:
        log("    10 秒后仍在(pid=%s),改发 SIGKILL" % left)
        for p in left:
            sig(p, signal.SIGKILL)
        time.sleep(1.0)
    left = studio_pids(root, run_dir)
    if left:
        raise bl.BuildError("SIGKILL 之后工坊进程还在:pid=%s(端口 %d 可能还占着)" % (left, port))
    return "已停掉 pid=%s" % pids


def tail_file(path, log, limit=40):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
    except OSError as e:
        log("    (读不到 %s:%s)" % (path, e.strerror or e))
        return
    if len(lines) > limit:
        log("    … 前 %d 行略 …" % (len(lines) - limit))
    for line in lines[-limit:]:
        log("    " + line[:240])


def under_temp(path, tmpdir=None):
    """这个目录是不是落在「临时目录」之下:/tmp/、/var/tmp/,或者 tmpdir(调用时传 $TMPDIR)。
    冒烟不能把包解到这种地方:start.sh 的临时目录守卫会在那里拒绝启动(守卫是 start.sh 的事,这里只是提前说清楚原因)。
    两边都先取 realpath:符号链接过去的临时目录也算临时目录。"""
    real = os.path.realpath(path)
    roots = ["/tmp", "/var/tmp"]
    if tmpdir:
        roots.append(tmpdir.rstrip(os.sep) or os.sep)
    for root in roots:
        rroot = os.path.realpath(root)
        rroot = rroot.rstrip(os.sep)
        if real == rroot or real.startswith(rroot + os.sep):
            return True
    return False


def smoke(tar_path, bundle, zb, log=print, keep=False, base_dir=""):
    """真机冒烟。返回 {"ok": …, "steps": [{step, ok, detail|error, seconds}]}。任何一步失败就不再往下走,收尾一定执行。
    base_dir:解包目录的父目录(默认 $HOME/neko-linux-smoke)。"""
    if not sys.platform.startswith("linux"):
        raise bl.BuildError("--smoke 只能在 Linux 上跑(当前 %s):它要真的执行 start.sh 与三个随包二进制。" % sys.platform)
    for tool in ("tar",):
        if not shutil.which(tool):
            raise bl.BuildError("找不到 %s(冒烟要用它解包,与用户解压的方式一致)" % tool)

    steps = []
    used_ports = set()

    class Stop(Exception):
        pass

    def step(name, fn):
        t = time.time()
        n = len(steps) + 1
        try:
            detail = fn() or ""
        except Exception as e:
            steps.append({"step": name, "ok": False, "error": str(e), "seconds": round(time.time() - t, 1)})
            log("[冒烟 %02d] 失败  %s:%s" % (n, name, e))
            raise Stop()
        steps.append({"step": name, "ok": True, "detail": detail, "seconds": round(time.time() - t, 1)})
        log("[冒烟 %02d] 通过  %s%s(%.1f 秒)" % (n, name, " — " + detail if detail else "", time.time() - t))

    # 冒烟对象的身份只在这一处算:开头那一行给人看,结果 JSON 里的 package 给机器看,两处必须是同一个真哈希
    # (冒烟流程里没有任何一步拿它去比对:包的完整性与登记核对是离线复核的事,那一步在同一次运行里先于冒烟跑)
    tar_path = os.path.abspath(tar_path)
    facts = package_facts(tar_path)
    log(smoke_object_line(facts))
    home = os.environ.get("HOME") or os.path.expanduser("~")
    base = os.path.realpath(base_dir or os.path.join(home, "neko-linux-smoke"))
    # start.sh 的临时目录守卫:安装在 /tmp/、/var/tmp/、$TMPDIR 之下时它拒绝启动(没有也不该有绕过开关)。
    # 所以冒烟目录默认放 $HOME 下;真落到了临时目录里,就在这里停手说清楚,不让人对着一句 start.sh 的拒绝猜原因。
    if under_temp(base, os.environ.get("TMPDIR")):
        raise bl.BuildError("冒烟目录 %s 落在临时目录之下,start.sh 的临时目录守卫会在那里拒绝启动。"
                            "换一个位置重来:--smoke-base <目录>(例如 $HOME 之下的某个目录)。" % base)
    created_base = not os.path.isdir(base)      # 父目录是不是本次冒烟新建的:是的话收尾时顺手收走,不在人家主目录里留空壳
    os.makedirs(base, exist_ok=True)
    # realpath:之后按「命令行里带着这个目录」找进程,路径必须与进程实际拿到的一字不差
    run_dir = os.path.realpath(tempfile.mkdtemp(prefix="run-", dir=base))
    root = os.path.join(run_dir, bl.TOP)
    state = {"port": None}
    log("冒烟目录:%s(故意不放临时目录:start.sh 对 /tmp、/var/tmp、$TMPDIR 之下的安装目录有守卫)" % run_dir)

    def s_extract():
        r = subprocess.run(["tar", "-xzf", tar_path, "-C", run_dir, "--no-same-owner"],
                           capture_output=True, text=True, timeout=600)
        if r.returncode != 0:
            raise bl.BuildError("tar 解包失败:%s" % (r.stderr or "").strip()[-300:])
        if not os.path.isdir(root):
            raise bl.BuildError("解开后没有 %s/ 目录" % bl.TOP)
        n = sum(len(files) for _c, _d, files in os.walk(root))
        return "GNU tar 解出 %d 个文件与符号链接" % n

    def s_exec_bits():
        lost = [p for p in ("start.sh", "_bin/bun", "_zcode/node", "_py/bin/python3")
                if not os.access(os.path.join(root, *p.split("/")), os.X_OK)]
        if lost:
            raise bl.BuildError("解出来后不可执行(模式位在解包这一步就丢了):%s" % ", ".join(lost))
        link = os.path.join(root, "_py", "bin", "python3")
        # _py/bin/python3 解出来必须还是符号链接:这是「解包工具保留了符号链接」最直接的证据(_py 里另外一千多个链接同理)。
        # 用户那边同理——解包要用 tar xzf,用不保留符号链接的工具解出来工坊就找不到随包 Python
        if not os.path.islink(link):
            raise bl.BuildError("_py/bin/python3 解出来不是符号链接:要么这个包的条目本身不对,要么解包工具没保留符号链接"
                                "(必须用 tar xzf 这类能保留符号链接的工具)")
        real = os.path.realpath(link)
        if not os.path.isfile(real):
            raise bl.BuildError("_py/bin/python3 这个符号链接指不到解释器(resolve 到 %r)" % real)
        n_links = sum(1 for cur, _dirs, fs in os.walk(root) for f in fs if os.path.islink(os.path.join(cur, f)))
        return ("start.sh、_bin/bun、_zcode/node、_py/bin/python3 都可执行;python3 是符号链接 → %s;"
                "解出来的符号链接共 %d 条(GNU tar 都保留了)" % (os.path.relpath(real, root), n_links))

    def s_config():
        port = free_port(used_ports)
        state["port"] = port
        cfg = {"port": port, "openBrowser": False, "openMode": "browser", "engineMode": "cli", "engineCmd": [],
               "workspace": "./workspace", "timeoutSec": 120}
        with open(os.path.join(root, "wb-studio.config.json"), "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(cfg, ensure_ascii=False, indent=2) + "\n")
        # 假的测试号:baseURL 指向本机一个不存在的端口,工坊启动时不会、也没法对外发任何请求
        apis = {"enabledId": "smoke", "items": [{"id": "smoke", "name": "冒烟测试(假号)", "baseURL": "http://127.0.0.1:9/v1",
                                                 "apiKey": "sk-smoke-not-a-real-key", "modelID": "smoke-model", "protocol": "openai"}]}
        os.makedirs(os.path.join(root, "runtime"), exist_ok=True)
        with open(os.path.join(root, "runtime", "apis.json"), "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(apis, ensure_ascii=False, indent=2) + "\n")
        return "端口 %d;不开窗口、不启引擎;apis.json 里是假号" % port

    def s_start():
        sh = os.path.join(root, "start.sh")
        if not os.access(sh, os.X_OK):
            raise bl.BuildError("start.sh 不可执行")
        r = subprocess.run(["./start.sh"], cwd=root, capture_output=True, text=True, timeout=120)
        out = (r.stdout + r.stderr).strip()
        if out:
            log("    start.sh 的输出:\n    " + out.replace("\n", "\n    ")[:2000])
        if r.returncode != 0:
            raise bl.BuildError("start.sh 退出码 %s(输出见上)" % r.returncode)
        return "退出码 0"

    def s_health():
        url = "http://127.0.0.1:%d/api/health" % state["port"]
        want_ws = os.path.realpath(os.path.join(root, "workspace"))
        deadline = time.time() + SMOKE_WAIT_SEC
        health, last = None, ""
        while time.time() < deadline:
            # 单次超时不让它越过总期限:说好「最多等 N 秒」就是 N 秒(最后一次探测最多再拖 1 秒)
            left = deadline - time.time()
            if left <= 0:
                break
            try:
                status, body = http_get(url, timeout=max(1.0, min(SMOKE_HTTP_TIMEOUT, left)))
                if status == 200:
                    h = json.loads(body.decode("utf-8"))
                    ws = os.path.realpath(str(h.get("workspace") or "")) if h.get("workspace") else ""
                    if ws == want_ws:
                        health = h
                        break
                    last = "health 的 workspace 是 %r,不是 %r" % (h.get("workspace"), want_ws)
                else:
                    last = "HTTP %s" % status
            except Exception as e:
                last = "%s %s" % (e.__class__.__name__, str(e)[:80])
            time.sleep(0.5)
        if health is None:
            raise bl.BuildError("%d 秒内没等到本实例的 /api/health(最后一次:%s)" % (SMOKE_WAIT_SEC, last))
        # ready 瞬间能回话 ≠ 之后还活着(单测里 v1.2.79 的教训):隔 5 秒再查一次
        time.sleep(5)
        status, _body = http_get(url, timeout=SMOKE_HTTP_TIMEOUT)
        if status != 200:
            raise bl.BuildError("5 秒后 /api/health 不再是 200(HTTP %s)" % status)
        s_health.health = health
        return "200,workspace=%s;5 秒后复查仍是 200" % health.get("workspace")

    def s_backend():
        h = getattr(s_health, "health", None) or {}
        if h.get("backend") != "zcode" or not h.get("zcode"):
            raise bl.BuildError("底座不是随包 ZCode:/api/health 说 backend=%r zcode=%r(随包的 _zcode/node 与 zcode.cjs 没被认出来?)"
                                % (h.get("backend"), h.get("zcode")))
        return "backend=zcode, zcode=true"

    def s_home():
        status, body = http_get("http://127.0.0.1:%d/" % state["port"], timeout=5)
        m = re.search(rb"<title>(.*?)</title>", body)
        title = m.group(1).decode("utf-8", "replace") if m else "(没有 title)"
        # 页面里注入了本机 token,内容不打印,只看标题
        if status != 200 or "首次配置" in title or "插件工坊" not in title:
            raise bl.BuildError("首页不对:HTTP %s,title=%r(应为主页;出现「首次配置」说明 runtime/apis.json 没被认出来)" % (status, title))
        return "HTTP 200,title=%s" % title

    def s_node_zcode():
        r = subprocess.run([os.path.join(root, "_zcode", "node"), os.path.join(root, "_zcode", "zcode.cjs"), "--version"],
                           cwd=root, capture_output=True, text=True, timeout=120)
        # 输出原样进日志(多打几行也不藏);判过只看「里面有没有登记的版本串」(bl.version_output_ok),
        # 不要求恰好等于——同一份 zcode.cjs 在 Linux 上可能在版本号前后多打几行(评审 M2)
        raw = (r.stdout + ("\n" + r.stderr if r.stderr.strip() else "")).strip()
        log("    zcode.cjs --version 的输出(原样):\n    " + (raw[:1500].replace("\n", "\n    ") or "(无输出)"))
        if r.returncode != 0:
            raise bl.BuildError("退出码 %s(原文见上)" % r.returncode)
        want = str(zb.get("agentVersion") or "")
        if not bl.version_output_ok(want, raw):
            raise bl.BuildError("退出码 0,但输出里找不到登记的版本 %r(原文见上)" % want)
        return "退出码 0,输出里有登记的版本 %s" % want

    def s_python_import():
        env = dict(os.environ, PYTHONPATH=os.path.join(root, "_site"))
        py = os.path.join(root, "_py", "bin", "python3")
        r = subprocess.run([py, "-c", SMOKE_IMPORT], cwd=root, env=env, capture_output=True, text=True, timeout=180)
        if (r.stderr or "").strip():
            # 通过也得让人看见它在错误输出上写了什么(告警之类只走 stderr,不看就等于被吞了)
            log("    python -c \"import …\" 的 stderr(原样):\n    " + r.stderr.strip()[-1500:].replace("\n", "\n    "))
        if r.returncode != 0:
            raise bl.BuildError("退出码 %s:%s" % (r.returncode, (r.stderr or "").strip()[-400:]))
        r2 = subprocess.run([py, "-c", "import sys, pydantic, fastapi, httpx, psutil; "
                                         "print('Python', sys.version.split()[0], '| pydantic', pydantic.VERSION, "
                                         "'| fastapi', fastapi.__version__, '| httpx', httpx.__version__, "
                                         "'| psutil', psutil.__version__)"],
                            cwd=root, env=env, capture_output=True, text=True, timeout=180)
        if (r2.stderr or "").strip():
            log("    打印版本那次的 stderr(原样):\n    " + r2.stderr.strip()[-1500:].replace("\n", "\n    "))
        return "退出码 0;%s" % (r2.stdout.strip() or SMOKE_IMPORT)

    def s_bun():
        r = subprocess.run([os.path.join(root, "_bin", "bun"), "--version"], cwd=root, capture_output=True, text=True, timeout=120)
        got = r.stdout.strip()
        want = bl.runtime_entries(bundle)["bun"]["version"]
        if r.returncode != 0 or got != want:
            raise bl.BuildError("退出码 %s,输出 %r,登记的是 %r" % (r.returncode, got or r.stderr.strip()[-200:], want))
        return got

    def s_cleanup():
        # 几件事都要做完(停进程、打日志、删目录、确认端口没人应答),所以不中途抛:问题攒起来最后一起报,先发生的排前面
        trouble, result = [], ""
        try:
            result = stop_server(root, run_dir, state["port"], log)
        except Exception as e:
            trouble.append(str(e))
        log("    runtime/studio.log 末尾:")
        tail_file(os.path.join(root, "runtime", "studio.log"), log)
        # start.sh 把工坊的错误输出(没接住的异常、崩溃时的堆栈)追加到 launcher-error.log:有内容就原样打出来,不留在被删掉的目录里
        err_log = os.path.join(root, "runtime", "launcher-error.log")
        try:
            err_size = os.path.getsize(err_log)
        except OSError:
            err_size = None
        if not err_size:
            log("    runtime/launcher-error.log:%s" % ("是空的(工坊没往错误输出写东西)" if err_size == 0 else "(没有这个文件)"))
        else:
            log("    runtime/launcher-error.log 有 %s 字节,末尾:" % format(err_size, ","))
            tail_file(err_log, log)
        if keep:
            log("    冒烟目录保留:%s" % run_dir)
            tail = "冒烟目录保留在 %s" % run_dir
        else:
            shutil.rmtree(run_dir, ignore_errors=True)
            if os.path.exists(run_dir):
                trouble.append("冒烟目录删不掉:%s" % run_dir)
                tail = "冒烟目录没删干净"
            else:
                tail = "冒烟目录已删"
                if created_base:
                    try:
                        os.rmdir(base)      # 只能删空目录:里面还有别的 run-*(并行冒烟、上次没删干净)就不是我们的,不动
                    except OSError:
                        pass
        if state["port"]:
            try:
                http_get("http://127.0.0.1:%d/api/health" % state["port"], timeout=SMOKE_HTTP_TIMEOUT)
                trouble.append("进程停了之后端口 %d 还有人应答" % state["port"])
            except (urllib.error.URLError, OSError):
                pass
        if trouble:
            raise bl.BuildError(";".join(trouble))
        return "%s;%s" % (result, tail)

    try:
        step("GNU tar 解包", s_extract)
        step("解包后可执行位与符号链接都在", s_exec_bits)
        step("写冒烟配置(随机端口、不开窗口、不启引擎、假号)", s_config)
        step("./start.sh", s_start)
        step("等 /api/health 回 200 且 workspace 指向本目录(最多 %d 秒)" % SMOKE_WAIT_SEC, s_health)
        step("底座是随包 ZCode", s_backend)
        step("首页是主页而不是首配引导页", s_home)
        step('_zcode/node _zcode/zcode.cjs --version 退 0 且输出里有登记的版本', s_node_zcode)
        step('_py/bin/python3 -c "%s" 退 0' % SMOKE_IMPORT, s_python_import)
        step("_bin/bun --version", s_bun)
    except Stop:
        pass
    finally:
        # 收尾不算在「通过/失败」的主线上,但它自己失败要记下来(端口被占着、目录删不掉)
        t = time.time()
        try:
            detail = s_cleanup()
            steps.append({"step": "收尾:停进程、打印日志、清理目录", "ok": True, "detail": detail, "seconds": round(time.time() - t, 1)})
            log("[冒烟 收尾] %s" % detail)
        except Exception as e:
            steps.append({"step": "收尾:停进程、打印日志、清理目录", "ok": False, "error": str(e), "seconds": round(time.time() - t, 1)})
            log("[冒烟 收尾] 失败:%s" % e)
    return {"ok": all(s["ok"] for s in steps), "package": facts, "dir": run_dir if keep else None,
            "steps": steps}


# ---------------------------------------------------------------- 入口

def _load(path, what):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        raise bl.BuildError("读不了%s(%s):%s" % (what, path, e))


def main():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser(
        description="复核 Linux 首装包(离线、跨平台、只用标准库);加 --smoke 则在 Linux 上真机冒烟",
        formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("package", help="要复核的 N.E.K.O.PluginWorkshop-linux-x64.tar.gz")
    ap.add_argument("--json", action="store_true", help="stdout 只输出一份 JSON(人看的报告同时走 stderr)")
    ap.add_argument("--smoke", action="store_true",
                    help="真机冒烟(只在 Linux 上跑):解包 → ./start.sh → /api/health → 三件随包运行时 → 收尾杀进程")
    ap.add_argument("--bundle", default=BUNDLE, help="linux_bundle.json 的路径(默认用仓库里的)")
    ap.add_argument("--zcode-bundle", default=ZCODE_BUNDLE, dest="zcode_bundle", help="zcode_bundle.json 的路径(默认用仓库里的)")
    ap.add_argument("--payload-gates", default=PAYLOAD_GATES, dest="payload_gates",
                    help="build_payload.py 的路径(白名单等口径从它的源码里读;默认用仓库里的)")
    ap.add_argument("--keep-smoke-dir", action="store_true", dest="keep_smoke_dir", help="冒烟后保留解包目录(排障用)")
    ap.add_argument("--smoke-base", default="", dest="smoke_base",
                    help="冒烟时解包目录的父目录(默认 $HOME/neko-linux-smoke;不能落在 /tmp、/var/tmp、$TMPDIR 之下)")
    a = ap.parse_args()
    say = (lambda *x: print(*x, file=sys.stderr, flush=True)) if a.json else print
    try:
        bundle = _load(a.bundle, "来源登记 linux_bundle.json")
        zb = _load(a.zcode_bundle, "来源登记 zcode_bundle.json")
        try:
            with open(a.payload_gates, encoding="utf-8") as f:
                payload_source = f.read()
        except Exception as e:
            raise bl.BuildError("读不了 build_payload.py(%s):%s" % (a.payload_gates, e))
        if a.smoke:
            res = smoke(a.package, bundle, zb, log=say, keep=a.keep_smoke_dir, base_dir=a.smoke_base)
            if a.json:
                print(json.dumps(res, ensure_ascii=False, indent=1))
            else:
                say("SMOKE_DONE " + ("OK" if res["ok"] else "FAILED"))
            return 0 if res["ok"] else 1
        res = check(a.package, bundle, zb, payload_source)
        if a.json:
            # stdout 只有 JSON(给人看的报告走 stderr):日志里两种都有,`| tee` 落盘的是纯 JSON
            print(json.dumps(res, ensure_ascii=False, indent=1))
            for line in render(res):
                say(line)
        else:
            for line in render(res):
                say(line)
        return 0 if res["ok"] else 1
    except bl.BuildError as e:
        if a.json:
            print(json.dumps({"ok": False, "problems": [str(e)]}, ensure_ascii=False, indent=1))
        say("!! %s" % e)
        return 1


if __name__ == "__main__":
    sys.exit(main())
