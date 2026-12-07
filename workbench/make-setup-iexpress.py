"""用 IExpress 打自解压 Setup.exe(不依赖 csc/.NET 编译器)。

背景:原 make-exe.ps1 用 csc.exe 编译 SFX 壳,新版环境里 csc 被安全策略拦;
IExpress 是 Windows 自带的自解压打包器,产物同样是一个 exe,双击即装。

打包内容 = payload.zip + install.cmd(纯 ASCII,解压到 %LOCALAPPDATA%\\Programs\\NEKOWorkshop
并启动 start.cmd;runtime/ 与 workspace/ 不在包内,升级时保留)。
更新时 install.cmd 先停掉本文件夹里正在运行的工坊:只停 runtime\\studio.pid 记下的那一个进程(先核对那个
进程还在、程序是从本文件夹里跑起来的),不按名字结束电脑上所有的 bun.exe——别的项目也在用它。写法与取舍
见模板里的 :stop_workshop;真跑的结果记在发版记录里(test/install-stop.test.ts 在 Windows 上拿真进程验)。

新机器首装还缺运行时(v1.2.26 起不进安装包的 _bin / _py / _site,没有它们 start.cmd 起不来):
运行时另出一个 NEKO-runtimes-win-x64.zip(workbench/build_win_runtimes.py 组装,放在同一个发布页)。
这里把它的 size 与 sha256 核一遍出厂检查后写进 install.cmd——新机器上安装器自己下载这个 zip,
算出来的 SHA256 对得上才解进安装目录;已有的安装不动它原有的运行时。
所以 --runtimes 是必填:不带它的安装器在新机器上装完启动不了,不许出厂。

用法:
    python workbench/make-setup-iexpress.py --zip build/payload.zip --runtimes build/NEKO-runtimes-win-x64.zip \\
        --out build/N.E.K.O.PluginWorkshop-Setup.exe

发布页地址由载荷里 BUILD_INFO.json 的 ref(发版时就是 vX.Y.Z 的标签)拼出来:ref 不是版本标签的
开发构建没有可下载的运行时包,拒绝打安装器。

安装包怎么被启动(2026-12-06 拿同配置的测试包实测,见 README「打包」一节):
  * IExpress 外壳不接受普通参数——把文件夹拖到 Setup.exe 上,只会弹「命令行选项语法错误」,install.cmd
    根本不会运行。用户双击、工坊的内置更新(start "" /wait Setup.exe)都是不带参数启动的,装到默认位置。
  * 要装到别的文件夹,只能在命令提示符里用外壳自带的  Setup.exe /C:"install.cmd D:\某个文件夹" ;
    这个路径末尾的反斜杠会原样传进来,所以 install.cmd 开头去掉了它。
  * 双击时 install.cmd 的控制台窗口是可见的(ShowInstallProgramWindow=0 实测并不隐藏它):首装的下载
    进度、失败后的提示和 pause 都靠这个窗口给人看。
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
# 两个发布页的仓库,与 wb-studio.mjs 的 GH_REPO / GITEE_REPO、publish_release.py 的 GH 一致
GH_REPO = "fengdiehualian/neko-plugin-workshop"
GITEE_REPO = "maple-butterfly-flower-love/neko-plugin-workshop"
TAG_RE = re.compile(r"^v\d+\.\d+\.\d+$")
# 安装包对外的精确名:发布脚本的上传名、签名清单里的资产名、客户端挑资产认的都是它(issue #27)。
# --out 不强制(本地试验包可以叫别的名字),但名字不是它时出完包要提醒一句,免得拿去发布才被拒。
SETUP_NAME = "N.E.K.O.PluginWorkshop-Setup.exe"

# install.cmd 的模板。@@…@@ 是构建时填进去的值(install_cmd);写盘时必须能编成 ASCII(中文 Windows 会把
# 无 BOM 的 UTF-8 .ps1/.cmd 当 GBK 解析,所以这里一个非 ASCII 字符都不许有)。
INSTALL_TEMPLATE = r"""@echo off
setlocal
set "DST=%LOCALAPPDATA%\Programs\NEKOWorkshop"
set "SILENT="
if /I "%~1"=="--silent" set "SILENT=1"
if /I "%~1"=="--silent" goto run
if "%~1"=="" goto run
set "DST=%~1"
:run
rem A destination typed with a trailing backslash ("D:\Apps\") breaks tar's -C below:
rem "...Apps\"" reads as an escaped quote and tar cannot chdir into it. Drop that backslash.
if "%DST:~-1%"=="\" set "DST=%DST:~0,-1%"
rem ASCII-only: this file is written with encoding="ascii" (no CJK).
set "MODE=install"
if exist "%DST%\wb-studio.mjs" set "MODE=update"
if "%MODE%"=="update" (
  echo [N.E.K.O] Updating workbench at: %DST%
  echo Keeping runtime/ and workspace/ untouched - keys, sessions, memories and plugin projects stay.
) else (
  echo [N.E.K.O] Installing workbench to: %DST%
)
if not exist "%DST%" mkdir "%DST%" >nul 2>&1

rem ---- Stop the workshop of this folder (updates only; see :stop_workshop below) ----
rem Never every bun.exe on the computer: other projects run their own bun.
if "%MODE%"=="update" call :stop_workshop

"%SystemRoot%\System32\tar.exe" -xf "%~dp0payload.zip" -C "%DST%"
if errorlevel 1 exit /b 1
if not exist "%DST%\wb-studio.mjs" exit /b 2

rem ---- Runtime for a first install ----
rem The workshop cannot start without its own bun and Python (_bin, _py, _site). They are not in
rem payload.zip: an existing install keeps what it has; a new one downloads them once from the
rem same release page (NEKO-runtimes-win-x64.zip) and checks the file against the SHA256 written
rem into this installer. _engine, runtime\ and workspace\ are never touched here.
set "RT_OK=1"
if exist "%DST%\_bin\bun.exe" if exist "%DST%\_py\python.exe" goto runtimes_done
call :runtimes
:runtimes_done
if not defined RT_OK exit /b 3

start "" "%DST%\start.cmd"
exit /b 0

:stop_workshop
rem The workshop writes its own process id into runtime\studio.pid when it starts. Only that one process is
rem ended, together with its children, and only while that process id still runs a program from inside this
rem folder: Windows reuses process ids, so an id that now belongs to something else is left alone.
rem A workshop of a version older than v1.2.88 does not write the file yet; it is then found by the port it
rem listens on (wb-studio.config.json, 5099 by default), with the same check that it runs from inside this
rem folder. Nothing is ever matched by image name or by command line.
rem The PowerShell line must stay free of percent signs and double quotes (cmd would eat them) and must not sit
rem inside a bracketed block. It exits 0 when nothing had to be stopped or the process is gone, 1 otherwise.
set "NEKO_STOP_DST=%DST%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='SilentlyContinue'; $root=$env:NEKO_STOP_DST; $how=''; $id=0; $f=Join-Path $root 'runtime\studio.pid'; if (Test-Path -LiteralPath $f) { $t=[string](Get-Content -LiteralPath $f -Raw); $t=$t.Trim(); if ($t -match '^[0-9]+$') { $id=[int]$t; $how='pid file' } else { Write-Output 'runtime\studio.pid does not hold a process id: ignored' } }; if ($id -eq 0) { $port=5099; $cfg=Join-Path $root 'wb-studio.config.json'; if (Test-Path -LiteralPath $cfg) { $j=Get-Content -LiteralPath $cfg -Raw | ConvertFrom-Json; if ($j.port -ge 1 -and $j.port -le 65535) { $port=[int]$j.port } }; $pat='\sTCP\s+[0-9.]+:' + $port + '\s+\S+\s+LISTENING\s+([0-9]+)\s*$'; foreach ($l in (& netstat.exe -ano -p TCP)) { if ($l -match $pat) { $id=[int]$Matches[1]; $how='port ' + $port } } }; if ($id -eq 0) { Write-Output 'The workshop of this folder is not running: nothing to stop'; exit 0 }; $p=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id); $exe=[string]$p.ExecutablePath; if (-not $exe.ToLowerInvariant().StartsWith(($root.TrimEnd('\') + '\').ToLowerInvariant())) { Write-Output ('Process ' + $id + ' (found by ' + $how + ') is gone or does not run from inside this folder: left alone'); exit 0 }; Write-Output ('Stopping the workshop of this folder: process ' + $id + ' (found by ' + $how + ')'); & taskkill.exe /PID $id /T /F | Out-Null; $n=0; while ($n -lt 50) { $g=Get-Process -Id $id; if (-not $g -or $g.HasExited) { break }; Start-Sleep -Milliseconds 200; $n=$n+1 }; $g=Get-Process -Id $id; if ($g -and -not $g.HasExited) { Write-Output '  [!] It is still running after 10 seconds'; exit 1 }; Write-Output '  Stopped.'; exit 0"
if errorlevel 1 echo   [!] Could not confirm that the workshop of this folder is stopped. If its window is still open, close it and double-click start.cmd.
ping -n 2 127.0.0.1 >nul
exit /b 0

:runtimes
set "RT=%TEMP%\neko-runtime-@@RT_SHORT@@.zip"
del /q "%RT%" >nul 2>&1
echo [N.E.K.O] First install: the runtime package is needed once - about @@RT_MB@@ MB.
@@RT_FETCH@@
echo   [!] Could not download the runtime package. Is this computer online?
goto runtimes_missing

:runtimes_got
"%SystemRoot%\System32\certutil.exe" -hashfile "%RT%" SHA256 | "%SystemRoot%\System32\findstr.exe" /I /C:"@@RT_SHA256@@" >nul
if errorlevel 1 goto runtimes_bad
echo   SHA256 OK. Extracting the runtime...
"%SystemRoot%\System32\tar.exe" -xf "%RT%" -C "%DST%"
if errorlevel 1 goto runtimes_bad
del /q "%RT%" >nul 2>&1
if not exist "%DST%\_bin\bun.exe" goto runtimes_missing
if not exist "%DST%\_py\python.exe" goto runtimes_missing
echo   Runtime ready.
exit /b 0

:runtimes_bad
del /q "%RT%" >nul 2>&1
echo   [!] The downloaded runtime package did not pass the SHA256 check, or could not be extracted.
echo       Run this installer again: it downloads the package anew.

:runtimes_missing
set "RT_OK="
echo.
echo   [!] The workshop runtime is not installed: _bin\bun.exe and _py\python.exe are missing
echo       in %DST%, so the workshop cannot start yet. Fix it one of these ways:
echo         1. Run N.E.K.O.PluginWorkshop-Setup.exe again while online - it downloads the
echo            runtime package by itself.
echo         2. Download @@RT_NAME@@ from the release page of version @@RT_TAG@@ and extract it
echo            into the folder named above (right-click the zip, then "Extract All").
echo            gitee:  @@RT_GITEE@@
echo            github: @@RT_GITHUB@@
echo.
if not defined SILENT pause
exit /b 1

:fetch
rem curl ships with Windows 10 1803 and later. Resume on retry; give up when slower than 20 KB/s
rem for 40 seconds; never run longer than 30 minutes.
echo   Downloading from:
echo   %~1
"%SystemRoot%\System32\curl.exe" -L -f -S --retry 4 --retry-delay 3 -C - --connect-timeout 20 --speed-limit 20000 --speed-time 40 -m 1800 -o "%RT%" %1
exit /b %errorlevel%
"""

SED = """[Version]
Class=IEXPRESS
SEDVersion=3
[Options]
PackagePurpose=InstallApp
ShowInstallProgramWindow=0
HideExtractAnimation=1
UseLongFileName=1
InsideCompressed=1
CAB_FixedSize=0
CAB_ResvCodeSigning=0
RebootMode=N
InstallPrompt=
DisplayLicense=
FinishMessage=
TargetName={out}
FriendlyName=N.E.K.O. Plugin Workshop
AppLaunched=install.cmd
PostInstallCmd=<None>
AdminQuietInstCmd=
UserQuietInstCmd=
SourceFiles=SourceFiles
[Strings]
FILE0="install.cmd"
FILE1="payload.zip"
[SourceFiles]
SourceFiles0={work}\\
[SourceFiles0]
%FILE0%=
%FILE1%=
"""


def _utf8(out):
    try:
        out.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    except Exception:
        pass


def assert_fresh(zip_path):
    """打 exe 前核对载荷出处:包内 BUILD_INFO.json 的 commit 必须等于当前 HEAD,版本必须等于 package.json。

    为什么必须有这道:本轮实测 `--tag` 写了个还不存在的 tag,build_payload 报错退出,
    但磁盘上留着**上一版**的 payload.zip——直接往下打 exe 就会把旧代码当新版发出去,而且全程没有异常。
    安装包是对外分发的东西,这一步宁可拒绝干活,也不许"大概是新的吧"。"""
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from release_tls import resolve_git
    try:
        with zipfile.ZipFile(zip_path) as z:
            info = json.loads(z.read("BUILD_INFO.json").decode("utf-8"))
    except KeyError:
        sys.exit("载荷里没有 BUILD_INFO.json——它不是 build_payload.py 出的包(或是旧版产物),拒绝打 exe")
    except Exception as e:
        sys.exit("读不到载荷里的 BUILD_INFO.json:%s" % e)
    git = resolve_git()
    if not git:
        # 以前这里会拿 ["", "rev-parse", "HEAD"] 去起进程,留下一屏 FileNotFoundError 的 traceback(issue #27 同类:说清楚就行)
        sys.exit("找不到 git(设 GIT_BIN 或把 git 加进 PATH),拿不到当前 HEAD,无法证明载荷是新的")
    r = subprocess.run([git, "rev-parse", "HEAD"], cwd=root, capture_output=True, text=True, encoding="latin1")
    head = (r.stdout or "").strip()
    if not head:
        sys.exit("拿不到当前 HEAD(%s),无法证明载荷是新的" % (r.stderr or "").strip()[:120])
    if info.get("commit") != head:
        sys.exit(
            "载荷出处对不上,拒绝打 exe:\n  包内 commit = %s(ref %s,建于 %s)\n  当前 HEAD  = %s\n"
            "  重跑 python -I workbench/build_payload.py --tag HEAD" % (
                str(info.get("commit"))[:12], info.get("ref"), info.get("builtAt"), head[:12])
        )
    want = json.load(open(os.path.join(root, "package.json"), encoding="utf-8"))["version"]
    if info.get("version") != want:
        sys.exit("载荷里的版本 v%s 与 package.json 的 v%s 不一致,拒绝打 exe(先重跑 build_payload)" % (info.get("version"), want))
    print("载荷出处核对通过:%s = %s(v%s)" % (info.get("ref"), str(info.get("commit"))[:12], info.get("version")))
    return info


def runtime_source(runtimes_path, info, repo=ROOT):
    """运行时包的出厂复核 + 安装器要钉进去的值。

    返回 {name, size, sha256, tag, urls}:name 是登记里的 bundle.name(安装器按它到发布页下载),
    tag 取载荷 BUILD_INFO 的 ref(必须就是载荷版本的那个 vX.Y.Z 标签),urls 是 [码云, GitHub] 两个下载地址。
    任何一项不满足都 sys.exit:带病或来路不明的运行时包,不许经安装器发到用户机器上。"""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import build_win_runtimes as wr
    import build_linux as bl
    path = os.path.abspath(runtimes_path)
    if not os.path.isfile(path):
        sys.exit("找不到运行时包:%s\n  先组装:python -I -B workbench/build_win_runtimes.py --out build/NEKO-runtimes-win-x64.zip" % path)
    # 先核便宜的两样:发布页地址由载荷的 ref 拼出来,它必须就是载荷版本的那个 vX.Y.Z 标签
    tag = str(info.get("ref") or "")
    if not TAG_RE.match(tag):
        sys.exit("载荷 BUILD_INFO 的 ref 是 %r,不是 vX.Y.Z 的版本标签:开发构建没有可下载的运行时包,"
                 "装到新机器上起不来。发版请先打标签,再用 --tag <标签> 组载荷。" % tag)
    if tag != "v" + str(info.get("version") or ""):
        sys.exit("载荷的 ref 是 %s,版本却是 v%s:标签与版本号对不上,发布页地址会是错的,拒绝打 exe" % (tag, info.get("version")))
    # 再核运行时包本身:名字、出厂检查(与组装时同一份口径)
    try:
        bundle = bl.load_json(os.path.join(repo, *wr.REGISTRY.split("/")), "来源登记 win_bundle.json")
        name = wr.bundle_name(bundle)
        if os.path.basename(path) != name:
            sys.exit("运行时包的文件名是 %s,登记的是 %s:安装器按登记的名字到发布页下载,拒绝打 exe"
                     % (os.path.basename(path), name))
        with open(os.path.join(repo, *str(bundle["site"]["requirements"]).split("/")), encoding="utf-8") as f:
            requirements_text = f.read()
        bad = wr.verify_bundle(path, bundle, requirements_text)
    except bl.BuildError as e:
        sys.exit("读不懂来源登记 win_bundle.json:%s" % e)
    if bad:
        sys.exit("运行时包没过出厂检查,拒绝打 exe(共 %d 条):\n  %s" % (len(bad), "\n  ".join(bad[:12])))
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    size = os.path.getsize(path)
    print("运行时包出厂复核通过:%s %s 字节 sha256 %s…" % (name, format(size, ","), h.hexdigest()[:16]))
    return {"name": name, "size": size, "sha256": h.hexdigest(), "tag": tag,
            "urls": wr.release_urls(tag, name, GH_REPO, GITEE_REPO)}


def install_cmd(source):
    """把运行时包的值填进 install.cmd 的模板。填完还不许留 @@…@@,并且必须能编成 ASCII。
    source 是 runtime_source() 的结果:至少两个下载地址(码云、GitHub,按尝试顺序)。"""
    if not isinstance(source.get("urls"), list) or len(source["urls"]) < 2:
        sys.exit("install.cmd 需要至少两个下载地址(码云、GitHub 各一个),得到:%r" % (source.get("urls"),))
    text = INSTALL_TEMPLATE
    # 下载顺序照 source["urls"]:码云在前,前一个拉不动再走下一个(每条成功就跳去校验)
    fetch = "\n".join('call :fetch "%s" && goto runtimes_got' % u for u in source["urls"])
    for token, value in (("@@RT_SHORT@@", source["sha256"][:12]), ("@@RT_MB@@", str(round(source["size"] / 1_000_000))),
                         ("@@RT_FETCH@@", fetch), ("@@RT_SHA256@@", source["sha256"]), ("@@RT_NAME@@", source["name"]),
                         ("@@RT_TAG@@", source["tag"]), ("@@RT_GITEE@@", source["urls"][0]), ("@@RT_GITHUB@@", source["urls"][1])):
        text = text.replace(token, value)
    left = sorted(set(re.findall(r"@@[A-Z_]+@@", text)))
    if left:
        sys.exit("install.cmd 的模板里还有没填的占位符:%s" % ", ".join(left))
    try:
        text.encode("ascii")
    except UnicodeEncodeError as e:
        sys.exit("install.cmd 里出现了非 ASCII 字符(中文 Windows 会把它当 GBK 解析):%s" % e)
    if "\r" in text:
        sys.exit("install.cmd 的模板不该带 CR(写盘时统一成 CRLF)")
    return text


def main():
    _utf8(sys.stdout)
    _utf8(sys.stderr)
    ap = argparse.ArgumentParser()
    ap.add_argument("--zip", required=True, help="payload.zip(工作台文件,已排除 runtime/ workspace/)")
    ap.add_argument("--runtimes", required=True, help="NEKO-runtimes-win-x64.zip(新机器首装时安装器要下载的运行时包,先在这里复核并钉入 sha256)")
    ap.add_argument("--out", required=True,
                    help="输出 Setup.exe 路径。文件名要用 N.E.K.O.PluginWorkshop-Setup.exe:上传名、签名清单里的资产名和"
                         "客户端认的都是这个精确名,叫别的名字的包到发布那一步会被拒(本地试验包不受影响)")
    ap.add_argument("--keep", action="store_true", help="保留临时打包目录")
    a = ap.parse_args()

    info = assert_fresh(a.zip)
    source = runtime_source(a.runtimes, info)
    cmd_text = install_cmd(source)

    work = tempfile.mkdtemp(prefix="neko_sfx_")
    shutil.copyfile(a.zip, os.path.join(work, "payload.zip"))
    with open(os.path.join(work, "install.cmd"), "w", encoding="ascii", newline="\r\n") as f:
        f.write(cmd_text)
    out = os.path.abspath(a.out)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    sed_path = os.path.join(work, "build.sed")
    with open(sed_path, "w", encoding="utf-8", newline="\r\n") as f:
        f.write(SED.format(out=out, work=work.rstrip("\\")))

    iexpress = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "iexpress.exe")
    # /N 不弹 UI,/Q 静默;必须屏蔽 MSYS 的路径转换,否则 /N 会被当成 N:\
    env = dict(os.environ, MSYS2_ARG_CONV_EXCL="*")
    r = subprocess.run([iexpress, "/N", "/Q", sed_path], env=env, capture_output=True, text=True)
    if r.returncode != 0 or not os.path.isfile(out):
        raise SystemExit(f"IExpress 失败: rc={r.returncode} {r.stderr[:200]}")
    print(f"OK {out}  {os.path.getsize(out):,} 字节")
    print("安装器首装时会下载:%s(%s 字节,sha256 %s…),下载地址:%s"
          % (source["name"], format(source["size"], ","), source["sha256"][:16], " , ".join(source["urls"])))
    if os.path.basename(out) != SETUP_NAME:
        # 只提醒不拦(本地试验包可以叫别的名字):发布链路的 publish_release.py / update_sign.cjs 只认上面这个精确名,
        # 现在不说,到了发布那一步才被拒(issue #27)
        print(f"注意:输出文件名是 {os.path.basename(out)},不是 {SETUP_NAME} —— 这样的包不能直接发布"
              f"(上传名、签名清单里的资产名和客户端认的都是后者);要发布请用 --out build/{SETUP_NAME} 重新出包")
    if not a.keep:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
