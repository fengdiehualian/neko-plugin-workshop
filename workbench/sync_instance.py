"""把刚构建好的 payload 覆盖同步到本机安装实例(升级口径与安装器一致)。

规矩:
- runtime\\ 与 workspace\\ 绝不参与(payload 里本来就没有,同步时也不碰):用户的 API 配置、会话、记忆都在 runtime 下;
- 先停实例(运行中的 bun.exe 会锁文件),再解包覆盖,再带窗口重新启动;
- 解包后核对关键文件与版本,确认新代码真的在跑,再谈「已同步」。

用法:python -I workbench/sync_instance.py [--exe build/N.E.K.O.PluginWorkshop-Setup.exe]
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile

INST = os.path.join(os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "Programs", "NEKOWorkshop")
PY = sys.executable
DEFAULT_PORT = 5099


def _read_text(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def _pid_from_file(inst):
    """runtime/studio.pid 的内容:'<pid>' 或 '<pid> <启动时间毫秒>'。返回 (pid 字符串, 启动时间字符串);
    文件不在/内容不是进程号返回 ("","")。"""
    txt = _read_text(os.path.join(inst, "runtime", "studio.pid")).strip()
    m = re.match(r"^([0-9]+)(?:\s+([0-9]+))?$", txt)
    if not m:
        return "", ""
    return m.group(1), m.group(2) or ""


def _config_port(inst):
    """目标安装目录配置的端口(wb-studio.config.json 的 port,有效 1..65535),没有/非法就 5099。"""
    try:
        j = json.loads(_read_text(os.path.join(inst, "wb-studio.config.json")) or "{}")
        p = j.get("port") if isinstance(j, dict) else None
        if isinstance(p, bool):
            p = None
        if isinstance(p, str) and p.strip().isdigit():
            p = int(p.strip())
        if isinstance(p, (int, float)) and not isinstance(p, bool) and 1 <= int(p) <= 65535:
            return int(p)
    except Exception:
        pass
    return DEFAULT_PORT


def _port_owner_pid(port, netstat_text):
    """从 netstat -ano 输出里取本机监听 port 的进程号;没有返回 0。"""
    pat = re.compile(r"\sTCP\s+\S+:%d\s+\S+\s+LISTENING\s+(\d+)\s*$" % int(port))
    for line in (netstat_text or "").splitlines():
        m = pat.search(line)
        if m and int(m.group(1)) > 4:
            return int(m.group(1))
    return 0


def _netstat_owner(port):
    try:
        out = subprocess.run(["netstat", "-ano"], capture_output=True, text=True, encoding="latin1").stdout
    except Exception:
        return 0
    return _port_owner_pid(port, out or "")


def _process_info(pid):
    """查进程的 (镜像名, 可执行文件路径, 启动时间 Unix 毫秒或 0);查不到返回 ("", "", 0)。
    用 CIM,与安装器 install.cmd :stop_workshop 同一口径。"""
    ps = ("[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;"
          "$p=Get-CimInstance Win32_Process -Filter 'ProcessId=%d';"
          "if($p){$ms=0;try{$g=Get-Process -Id %d;$ms=[long](($g.StartTime.ToUniversalTime().Ticks-621355968000000000)/10000)}catch{};"
          "[Console]::Out.WriteLine(([string]$p.Name)+'|'+([string]$p.ExecutablePath)+'|'+[string]$ms)}" % (int(pid), int(pid)))
    try:
        r = subprocess.run(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
                           capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
    except Exception:
        return "", "", 0
    for line in (r.stdout or "").splitlines():
        parts = line.strip().split("|")
        if len(parts) >= 2 and parts[0]:
            try:
                ms = int(parts[2]) if len(parts) > 2 and parts[2].strip().isdigit() else 0
            except Exception:
                ms = 0
            return parts[0], parts[1], ms
    return "", "", 0


def _taskkill(pid):
    subprocess.run(["taskkill", "/PID", str(int(pid)), "/T", "/F"], capture_output=True)


def _verify_workshop_process(inst, pid, start_ms=""):
    """只认目标安装目录自己的工坊:进程名必须是 bun.exe,可执行文件路径必须在 inst 目录之内;
    pid 文件里记了启动时间(毫秒)时还要相差不超过 5 秒。返回 (ok, 原因)。"""
    name, exe, actual_ms = _process_info(pid)
    if not name and not exe:
        return False, "进程不存在或查不到进程信息"
    if name.lower() != "bun.exe":
        return False, "进程名是 %s,不是 bun.exe" % (name or "?")
    root = os.path.normcase(os.path.abspath(inst).rstrip("\\/") + os.sep)
    if not exe or not os.path.normcase(os.path.abspath(exe)).startswith(root):
        return False, "可执行文件不在目标安装目录内(%s)" % exe
    if start_ms:
        try:
            want = int(start_ms)
        except Exception:
            want = 0
        if want > 0 and actual_ms > 0 and abs(actual_ms - want) > 5000:
            return False, "启动时间对不上(记录 %s,实际 %s)" % (want, actual_ms)
    return True, ""


def kill_instance(inst=None):
    """只停目标安装目录(默认 INST)自己的工坊进程(与安装器 :stop_workshop 同一口径):
    优先读 runtime/studio.pid(带启动时间就核对启动时间差 <=5 秒);没有 pid 文件时按该目录配置的端口
    (wb-studio.config.json,默认 5099)找监听者,但无论哪条路都必须先核对进程名是 bun.exe、可执行文件
    位于该安装目录之内才 taskkill。绝不按端口盲杀:别的安装实例、真实例或占用端口的无关程序一律不动。"""
    inst = inst or INST
    pid_s, start_ms = _pid_from_file(inst)
    how = "pid 文件"
    if not pid_s:
        port = _config_port(inst)
        owner = _netstat_owner(port)
        pid_s = str(owner) if owner else ""
        how = "端口 %s" % port
    if not pid_s:
        print("  没有找到本安装目录(%s)的工坊进程,无需停止" % inst)
        return False
    pid = int(pid_s)
    ok, why = _verify_workshop_process(inst, pid, start_ms)
    if not ok:
        print("  跳过 pid %s(来源:%s):%s" % (pid, how, why))
        return False
    _taskkill(pid)
    print("  已停 pid %s(来源:%s)" % (pid, how))
    return True


def main():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--zip", default=os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "build", "payload.zip"))
    a = ap.parse_args()
    if not os.path.isfile(a.zip):
        sys.exit("找不到载荷:%s" % a.zip)

    with zipfile.ZipFile(a.zip) as z:
        names = z.namelist()
        bad = [n for n in names if n.startswith("runtime/") or n.startswith("workspace/")]
        if bad:
            sys.exit("载荷里不该含 runtime/ workspace(会覆盖用户数据),拒绝同步:%s" % bad[:5])
        for must in ("wb-studio.mjs", "wb-agent-lib.mjs", "package.json", "_zcode/node.exe"):
            if must not in names:
                sys.exit("载荷缺关键条目:%s" % must)
    print("载荷自检通过(%d 条,不含 runtime/workspace)" % len(names))

    kill_instance()
    lock = os.path.join(INST, "runtime", "studio.lock")
    if os.path.exists(lock):
        os.remove(lock)
    tar = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "tar.exe")
    r = subprocess.run([tar, "-xf", a.zip, "-C", INST], capture_output=True, text=True, encoding="latin1")
    if r.returncode != 0:
        sys.exit("解包覆盖失败:%s" % (r.stderr or r.stdout).strip()[:300])
    print("已覆盖到", INST)

    ver = ""
    try:
        import json
        ver = json.load(open(os.path.join(INST, "package.json"), encoding="utf-8")).get("version", "")
    except Exception as e:
        print("读版本失败:", e)
    studio = os.path.join(INST, "wb-studio.mjs")
    lib = os.path.join(INST, "wb-agent-lib.mjs")
    # 拆分 #23 后页面模板在 src/studio/pages/、更新在 src/studio/update.mjs:标记核对要连 src/studio 下的模块一起读
    studio_src = open(studio, encoding="utf-8").read()
    lib_src = open(lib, encoding="utf-8").read()
    studio_mods_dir = os.path.join(INST, "src", "studio")
    mod_src = ""
    for cur, _dirs, files in os.walk(studio_mods_dir):
        for f in sorted(files):
            if f.endswith(".mjs"):
                mod_src += open(os.path.join(cur, f), encoding="utf-8").read()
    update_path = os.path.join(studio_mods_dir, "update.mjs")
    update_src = open(update_path, encoding="utf-8").read() if os.path.isfile(update_path) else ""
    txt = studio_src + lib_src + mod_src
    markers = {
        # 本轮(issue #1-#7)装上去必须能看到这些
        "外发写确认队列": "/api/approvals" in txt,
        "引擎权限一律先问": '"*": "ask"' in txt or '"*":"ask"' in txt,
        "更新包 SHA256 校验": "verifyUpdateIntegrity" in txt,
        "清单验签(信任根)": "verifyUpdateManifest" in txt and "UPDATE_TRUST" in txt,
        "清单核对版本/资产/体积": "与要装的版本" in txt,
        "引擎随机密码": "engine-auth.json" in txt,
        "老配置启动自愈": "upgradeEnginePermission" in txt,
        "底座页门禁说明": "gateNote" in txt,
        "更新状态在模块作用域": "const updateState = {" in update_src and "const srv = createServer" in studio_src,
        # 已有半成品插件目录原位关联(Issue #55 / PR #56):路由在 wb-studio.mjs,模块在 src/studio/projects.mjs
        "已有插件原位关联": "/api/projects/link" in studio_src and "inspectLinkedProjects" in mod_src,
    }
    print("实例内代码标记:", markers)
    if not all(markers.values()) or not ver:
        sys.exit("同步后校验未通过,先别启动:%s v%s" % (INST, ver))

    # 带窗口重新启动:会话后台任务会回收进程树,必须用 schtasks 一次性任务拉起
    launcher = os.path.join(INST, "start.cmd")
    if not os.path.isfile(launcher):
        sys.exit("安装实例里没有 start.cmd,无法这样拉起:%s" % launcher)
    sch = subprocess.run(
        ["schtasks", "/Create", "/TN", "neko_workshop_reopen", "/TR", launcher, "/SC", "ONCE", "/ST", "00:00", "/F"],
        capture_output=True, text=True, encoding="latin1")
    print(sch.stdout.strip() or sch.stderr.strip())
    subprocess.run(["schtasks", "/Run", "/TN", "neko_workshop_reopen"], capture_output=True, text=True, encoding="latin1")
    print("同步完成:v%s → 已请求带窗口重启(NEKOWorkshop)" % ver)
    return 0


if __name__ == "__main__":
    sys.exit(main())
