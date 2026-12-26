"""用 IExpress 打自解压 Setup.exe(不依赖 csc/.NET 编译器)。

背景:原 make-exe.ps1 用 csc.exe 编译 SFX 壳,新版环境里 csc 被安全策略拦;
IExpress 是 Windows 自带的自解压打包器,产物同样是一个 exe,双击即装。

打包内容(v1.2.89 起「全放进 exe」,用户 2026-12-08 定;来源与哈希登记在 win_bundle.json 与 extras_bundle.json):
    payload.zip                   工坊程序本体 + 随包 ZCode 底座
    NEKO-runtimes-win-x64.zip     工坊运行时(bun、Python、_site;build_win_runtimes.py 组装)
    engine.tar.xz                 OpenCode 引擎(build_extras.py)
    corpus.tar.xz                 市场语料 market-corpus/(build_extras.py)
    MinGit-<版本>-64-bit.zip      便携版 git(官方 zip 原样)
    install.cmd                   纯 ASCII,解压到 %LOCALAPPDATA%\\Programs\\NEKOWorkshop 并启动 start.cmd
runtime/ 与 workspace/ 不在包内,升级时保留。
安装器的规矩是「已有的不覆盖、缺的才从包里补」:程序本体每次覆盖;运行时只在缺失时解入;引擎只在缺失或明显不完整
(不到 100 MB)时解入;语料只在 market-corpus 文件夹不存在时解入——用户自己放进来的 _engine、旧版本装下的运行时、
已经取到的语料原样保留。便携版 git 是这次安装自己的工具:安装器把它的 sha256 记在 _tools\\git\\.neko-bundled 里,
以后只有包里的 git 换了才重放。
两个 .tar.xz 不交给 tar.exe:Windows 自带的 tar 没有编 xz 支持,解不了(2026-12-08 在 Windows 10 22H2 上实测,
bsdtar 3.8.4 只带 zlib)。它们由 workbench/unpack_xz.py 用运行时里的 Python 解,所以顺序是先装运行时;
引擎核过 sha256 才改成正式名字,语料解完整个目录才改名——解到一半被打断,不会留下一个看着像装好了的东西。
更新时 install.cmd 先停掉本文件夹里正在运行的工坊:只停 runtime\\studio.pid 记下的那一个进程(先核对那个
进程还在、进程名是 bun.exe、程序是从本文件夹里跑起来的,文件里记了启动时间时还要对得上),不按名字结束
电脑上所有的 bun.exe——别的项目也在用它。写法与取舍见模板里的 :stop_workshop;真跑的结果记在发版记录里
(test/install-stop.test.ts 在 Windows 上拿真进程验)。

v1.2.87 至 v1.2.88 的做法是运行时不进 Setup.exe、由安装器在新机器上联网下载(码云单个附件上限 100 MB);
v1.2.89 起按用户决定不再受这个上限约束,四样都打进 exe,新机器首装不用联网。
运行时包照旧单独发布(老版本的安装器、以及想手工修复的人还用得上),所以安装器仍然把它的出厂检查跑一遍。

安装包怎么被启动(2026-12-06 拿同配置的测试包实测,见 README「打包」一节):
  * IExpress 外壳不接受普通参数——把文件夹拖到 Setup.exe 上,只会弹「命令行选项语法错误」,install.cmd
    根本不会运行。用户双击、工坊的内置更新(start "" /wait Setup.exe)都是不带参数启动的,装到默认位置。
  * 要装到别的文件夹,只能在命令提示符里用外壳自带的  Setup.exe /C:"install.cmd D:\\某个文件夹" ;
    这个路径末尾的反斜杠会原样传进来,所以 install.cmd 开头去掉了它。
  * 双击时 install.cmd 的控制台窗口是可见的(ShowInstallProgramWindow=0 实测并不隐藏它):
    首装的解包进度、失败后的提示和 pause 都靠这个窗口给人看。
  * 大包(2026-12-08 实测):190 MiB 压不动的数据能打成一个 199 MB 的 exe,MakeCab 出包约 6 分钟,解包约 8 秒、
    逐字节一致。InsideCompressed=0 并不能让 MakeCab 跳过压缩,所以出包慢是这种打包方式的常态。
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
import time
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
# 出包成功后写在 Setup.exe 旁边的旁路构建信息(publish_release.py 用它把这份 exe 的字节与本次构建绑定起来)。
SETUP_INFO_SUFFIX = ".buildinfo.json"


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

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
  echo The program is replaced. runtime/ and workspace/ stay as they are, and so do the engine, the market
  echo corpus and the portable git that are already there - only what is missing is filled in from this package.
) else (
  echo [N.E.K.O] Installing workbench to: %DST%
  echo The package carries everything the workshop needs: no network is required.
)
if not exist "%DST%" mkdir "%DST%" >nul 2>&1

rem ---- Stop the workshop of this folder (updates only; see :stop_workshop below) ----
rem Never every bun.exe on the computer: other projects run their own bun.
if "%MODE%"=="update" call :stop_workshop

"%SystemRoot%\System32\tar.exe" -xf "%~dp0payload.zip" -C "%DST%"
if errorlevel 1 exit /b 1
if not exist "%DST%\wb-studio.mjs" exit /b 2

rem ---- Parts bundled in this package: what is there stays, what is missing is filled in ----
rem Since v1.2.89 this package carries the workshop runtime, the OpenCode engine, the market corpus and a
rem portable git. The runtime is needed to start; engine, corpus and git are optional parts (a failure there
rem is reported, the install goes on). runtime\ and workspace\ are never touched here.
set "RT_OK=1"
if exist "%DST%\_bin\bun.exe" if exist "%DST%\_py\python.exe" goto runtimes_done
call :runtimes
:runtimes_done
if not defined RT_OK exit /b 3

call :engine
call :corpus
call :git
if "%MODE%"=="update" call :retired_cleanup

start "" "%DST%\start.cmd"
exit /b 0

:retired_cleanup
rem Remove retired program files listed in workbench\retired-files.json (exact relative path + old sha256).
rem Runs in update mode only, after the payload and runtime are in place; the script never removes directories
rem and never touches user data. On mismatch or failure it keeps the file and writes retired-files.log.
if not exist "%DST%\workbench\cleanup-retired.ps1" exit /b 0
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%DST%\workbench\cleanup-retired.ps1" -Root "%DST%"
exit /b 0

:stop_workshop
rem The workshop writes its own process id and start time into runtime\studio.pid when it starts (the start time
rem in milliseconds since the Unix epoch; versions before v1.2.91 wrote the id alone). Only that one process is
rem ended, together with its children, and only while that process id still runs bun.exe from inside this folder:
rem Windows reuses process ids, so an id that now belongs to something else - a python.exe or node.exe of this
rem folder included - is left alone. When the file records a start time it must match too (within 5 seconds).
rem A workshop of a version older than v1.2.88 does not write the file yet; it is then found by the port it
rem listens on (wb-studio.config.json, 5099 by default), with the same check that it runs bun.exe from inside
rem this folder (no start time to compare). Nothing is ever matched by image name or by command line.
rem The PowerShell line must stay free of percent signs and double quotes (cmd would eat them) and must not sit
rem inside a bracketed block. It exits 0 when nothing had to be stopped or the process is gone, 1 otherwise.
set "NEKO_STOP_DST=%DST%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='SilentlyContinue'; $root=$env:NEKO_STOP_DST; $how=''; $id=0; $start=0; $f=Join-Path $root 'runtime\studio.pid'; if (Test-Path -LiteralPath $f) { $t=[string](Get-Content -LiteralPath $f -Raw); $t=$t.Trim(); if ($t -match '^([0-9]+)(\s+[0-9]+)?$') { $id=[int]$Matches[1]; if ($Matches[2]) { $start=[long]$Matches[2].Trim() }; $how='pid file' } else { Write-Output 'runtime\studio.pid does not hold a process id: ignored' } }; if ($id -eq 0) { $port=5099; $cfg=Join-Path $root 'wb-studio.config.json'; if (Test-Path -LiteralPath $cfg) { $j=Get-Content -LiteralPath $cfg -Raw | ConvertFrom-Json; if ($j.port -ge 1 -and $j.port -le 65535) { $port=[int]$j.port } }; $pat='\sTCP\s+[0-9.]+:' + $port + '\s+\S+\s+LISTENING\s+([0-9]+)\s*$'; foreach ($l in (& netstat.exe -ano -p TCP)) { if ($l -match $pat) { $id=[int]$Matches[1]; $how='port ' + $port } } }; if ($id -eq 0) { Write-Output 'The workshop of this folder is not running: nothing to stop'; exit 0 }; $p=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id); $exe=[string]$p.ExecutablePath; $nm=[string]$p.Name; $ok=$true; if ($nm -ine 'bun.exe') { $ok=$false }; if (-not $exe.ToLowerInvariant().StartsWith(($root.TrimEnd('\') + '\').ToLowerInvariant())) { $ok=$false }; if ($ok -and $start -gt 0) { $g=Get-Process -Id $id; $actual=[long]((($g.StartTime.ToUniversalTime().Ticks - 621355968000000000) / 10000)); $d=$actual - $start; if ($d -lt 0) { $d = -$d }; if ($d -gt 5000) { $ok=$false } }; if (-not $ok) { Write-Output ('Process ' + $id + ' (found by ' + $how + ') is gone, is not bun.exe, does not run from inside this folder, or its start time does not match: left alone'); exit 0 }; Write-Output ('Stopping the workshop of this folder: process ' + $id + ' (found by ' + $how + ')'); & taskkill.exe /PID $id /T /F | Out-Null; $n=0; while ($n -lt 50) { $g=Get-Process -Id $id; if (-not $g -or $g.HasExited) { break }; Start-Sleep -Milliseconds 200; $n=$n+1 }; $g=Get-Process -Id $id; if ($g -and -not $g.HasExited) { Write-Output '  [!] It is still running after 10 seconds'; exit 1 }; Write-Output '  Stopped.'; exit 0"
if errorlevel 1 echo   [!] Could not confirm that the workshop of this folder is stopped. If its window is still open, close it and double-click start.cmd.
ping -n 2 127.0.0.1 >nul
exit /b 0

:runtimes
rem The runtime (bun, Python and its libraries) is inside this package. Only an install without it needs it:
rem an existing install keeps the runtime it has, whatever version put it there.
echo [N.E.K.O] Unpacking the workshop runtime (bun and Python)...
"%SystemRoot%\System32\tar.exe" -xf "%~dp0@@RT_NAME@@" -C "%DST%"
if errorlevel 1 goto runtimes_bad
if not exist "%DST%\_bin\bun.exe" goto runtimes_missing
if not exist "%DST%\_py\python.exe" goto runtimes_missing
echo   Runtime ready.
exit /b 0

:runtimes_bad
echo   [!] The runtime inside this package could not be unpacked.
echo       Run this installer again; it unpacks it anew.

:runtimes_missing
set "RT_OK="
echo.
echo   [!] The workshop runtime is not installed: _bin\bun.exe and _py\python.exe are missing
echo       in %DST%, so the workshop cannot start yet. Fix it one of these ways:
echo         1. Run N.E.K.O.PluginWorkshop-Setup.exe again - it unpacks the runtime by itself.
echo         2. Download @@RT_NAME@@ from the release page of version @@RT_TAG@@ and extract it
echo            into the folder named above (right-click the zip, then "Extract All").
echo            gitee:  @@RT_GITEE@@
echo            github: @@RT_GITHUB@@
echo.
if not defined SILENT pause
exit /b 1

:engine
rem The OpenCode engine is inside this package. Only when it is missing or obviously incomplete - under 100 MB,
rem the size the workshop itself insists on: an engine that is already there, put there by the user or left by
rem an early full package, is left alone. engine.tar.xz is unpacked by workbench\unpack_xz.py with the Python of
rem the runtime, because the tar that comes with Windows cannot read xz. The engine only gets its final name
rem after its sha256 matched the one written into this script. The bundled ZCode base works without this engine,
rem so a failure here is reported and the install goes on.
if exist "%DST%\_engine\opencode-cli.exe" for %%A in ("%DST%\_engine\opencode-cli.exe") do if not "%%~zA"=="" if %%~zA GEQ 104857600 exit /b 0
echo [N.E.K.O] OpenCode engine: unpacking...
"%DST%\_py\python.exe" -I -B "%DST%\workbench\unpack_xz.py" engine "%~dp0@@ENGINE_NAME@@" "%DST%" "@@ENGINE_SHA256@@"
if errorlevel 1 echo   [!] The OpenCode engine could not be installed. The bundled ZCode base works without it. To retry, run this installer again.
exit /b 0

:corpus
rem The market corpus - third-party plugin sources, read locally as reference - is inside this package.
rem Only when the folder is missing is it unpacked; a corpus that is already there may be newer than this snapshot,
rem so it is kept - except plugin-forge, see :corpus_refresh below.
rem corpus.tar.xz is unpacked by workbench\unpack_xz.py into market-corpus.part first; the folder only gets its
rem real name once every file is in place. The workshop works without the corpus, so a failure is only reported.
rem After a fresh unpack the marker market-corpus\plugin-forge\.neko-bundled records which forge tree hash was laid.
if exist "%DST%\market-corpus" goto corpus_refresh
echo [N.E.K.O] Market corpus: unpacking...
"%DST%\_py\python.exe" -I -B "%DST%\workbench\unpack_xz.py" corpus "%~dp0@@CORPUS_NAME@@" "%DST%"
if errorlevel 1 goto corpus_failed
> "%DST%\market-corpus\plugin-forge\.neko-bundled" echo @@FORGE_TREE@@
exit /b 0
:corpus_failed
echo   [!] The market corpus could not be installed. The workshop works without it. To retry, run this installer again.
exit /b 0

:corpus_refresh
rem plugin-forge is not user content: the sandbox runs its sandbox.py, and it follows the pin in forge-pin.json.
rem If the marker inside market-corpus\plugin-forge does not name this package's forge tree hash (older installs wrote
rem no marker at all, and their forge may still be an older pin), replay just that one folder from the package's
rem corpus.tar.xz and update its entry in corpus.lock.json. Every other corpus folder is left untouched.
if not exist "%DST%\market-corpus\plugin-forge\.neko-bundled" goto forge_lay
findstr /X /C:"@@FORGE_TREE@@" "%DST%\market-corpus\plugin-forge\.neko-bundled" >nul 2>&1
if not errorlevel 1 exit /b 0
:forge_lay
echo [N.E.K.O] Refreshing the plugin-forge corpus...
"%DST%\_py\python.exe" -I -B "%DST%\workbench\unpack_xz.py" forge "%~dp0@@CORPUS_NAME@@" "%DST%" "@@FORGE_TREE@@"
if errorlevel 1 echo   [!] The plugin-forge corpus could not be refreshed. The workshop works without it; run this installer again to retry.
exit /b 0

:git
rem A portable git goes into _tools\git. The workshop adds it to its own PATH when it starts, after whatever the
rem user already has there: fetching forge and the sandbox source need git, and not every machine has it.
rem It is a tool of this installation, not user data. The sha256 of the zip it came from is written into a marker
rem file inside that folder, so a later install lays git down again only when it ships a different one.
if not exist "%DST%\_tools\git\.neko-bundled" goto git_lay
findstr /X /C:"@@GIT_SHA256@@" "%DST%\_tools\git\.neko-bundled" >nul 2>&1
if not errorlevel 1 exit /b 0
:git_lay
echo [N.E.K.O] Portable git: unpacking...
if not exist "%DST%\_tools\git" mkdir "%DST%\_tools\git" >nul 2>&1
"%SystemRoot%\System32\tar.exe" -xf "%~dp0@@GIT_NAME@@" -C "%DST%\_tools\git" >nul 2>&1
set "GIT_RC=%errorlevel%"
if not "%GIT_RC%"=="0" echo   [!] The bundled git could not be installed - a git command may be running. Close the workshop and run this installer again.
if not "%GIT_RC%"=="0" exit /b 0
if exist "%DST%\_tools\git\.neko-bundled" del /q "%DST%\_tools\git\.neko-bundled" >nul 2>&1
> "%DST%\_tools\git\.neko-bundled" echo @@GIT_SHA256@@
echo   Portable git ready.
exit /b 0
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
FILE2="{rt_name}"
FILE3="{engine}"
FILE4="{corpus}"
FILE5="{git}"
[SourceFiles]
SourceFiles0={work}\\
[SourceFiles0]
%FILE0%=
%FILE1%=
%FILE2%=
%FILE3%=
%FILE4%=
%FILE5%=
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
    """运行时包的出厂复核 + 安装器要用的值。

    v1.2.89 起运行时包打进了 Setup.exe(install.cmd 直接解包,不再联网下载),但它照旧单独发布:
    老版本的安装器、以及想手工修复运行时的人还用得上,所以下载地址仍然写进安装器的提示里。
    返回 {name, size, sha256, tag, urls}:name 是登记里的 bundle.name,tag 取载荷 BUILD_INFO 的 ref
    (必须就是载荷版本的那个 vX.Y.Z 标签),urls 是 [码云, GitHub] 两个下载地址。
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


def extras_names(extras_dir, info):
    """打安装器前对随包三件(engine.tar.xz / corpus.tar.xz / MinGit zip)的复核,用 build_extras.verify_extras 的同一份口径:
    语料逐条对着载荷出处那个提交的 git 树核 blob 哈希(所以语料一定就是「这个提交」的语料),
    引擎与 git 的文件对着登记核哈希。任何一条不过都 sys.exit。
    返回 {"engine": 文件名, "corpus": 文件名, "git": 文件名, "engine_sha256": 登记里 opencode-cli.exe 的 sha256,
          "git_sha256": 登记里 MinGit zip 的 sha256} —— 后两个要写进 install.cmd(解包助手与 git 的标记文件各自核它)。"""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import build_extras as bx
    bundle = json.load(open(os.path.join(ROOT, *bx.REGISTRY.split("/")), encoding="utf-8"))
    ex = bx.bundle_entries(bundle)
    try:
        items = bx.tree_entries(info["commit"])
        bad = bx.verify_extras(os.path.abspath(extras_dir), bundle, items)
    except bx.BuildError as e:
        sys.exit("随包内容读不了,拒绝打 exe:%s" % e)
    if bad:
        sys.exit("随包内容没过出厂检查,拒绝打 exe(共 %d 条):\n  %s" % (len(bad), "\n  ".join(bad[:12])))
    print("随包内容出厂复核通过:%s(语料 %d 条,逐条对着提交 %s 的 git 树核过)" % (
        ", ".join(ex[k]["archive"] for k in bx.ITEMS), len(items), str(info.get("commit"))[:12]))
    engine_exe = [f for f in ex["engine"]["files"] if f["path"].endswith(".exe")]
    if len(engine_exe) != 1:
        sys.exit("extras_bundle.json 的 items.engine.files 里应当正好有一个 .exe(安装器要把它登记的 sha256 写进 install.cmd),现在是 %d 个" % len(engine_exe))
    # 语料里的 plugin-forge:安装器升级老语料时按这个树哈希判断要不要只重放它(老 market-corpus 里的 forge 可能还是
    # 上一版钉版,v1.2.89/v1.2.90 装下的就是 4bdf1ce1,而沙箱要的是钉版里的 sandbox.py)。
    # 值从仓库的钉版清单 forge-pin.json 读,并与语料锁里的 plugin-forge 条目对一遍;两边对不上拒出包。
    pin_path = os.path.join(ROOT, "packs", "neko-plugin", "skill", "neko-plugin-dev", "references", "forge-pin.json")
    lock_path = os.path.join(ROOT, "market-corpus", "corpus.lock.json")
    try:
        with open(pin_path, encoding="utf-8") as f:
            pin = json.load(f)
        with open(lock_path, encoding="utf-8") as f:
            fentry = json.load(f)["entries"]["plugin-forge"]
    except Exception as e:  # noqa: BLE001
        sys.exit("读不到 forge 钉版/语料锁(%s):%s" % (e, pin_path))
    fhash = str(pin.get("computedHash") or "")
    if (not re.fullmatch(r"[0-9a-f]{64}", fhash) or fentry.get("computedHash") != fhash
            or fentry.get("commit") != pin.get("commit")):
        sys.exit("forge 钉版(forge-pin.json)与语料锁的 plugin-forge 条目对不上(哈希 %s / 锁 %s,提交 %s / 锁 %s):"
                 "安装器会拿错树哈希去判断要不要重放 forge,拒绝出包"
                 % (fhash[:12], str(fentry.get("computedHash") or "")[:12], str(pin.get("commit") or "")[:12],
                    str(fentry.get("commit") or "")[:12]))
    return {**{k: ex[k]["archive"] for k in bx.ITEMS}, "engine_sha256": engine_exe[0]["sha256"],
            "git_sha256": ex["git"]["sha256"], "forge_tree": fhash}


def install_cmd(source, extras=None):
    """把运行时包与随包三件的文件名(和两个 sha256)填进 install.cmd 的模板。填完还不许留 @@…@@,并且必须能编成 ASCII。
    source 是 runtime_source() 的结果:至少两个下载地址(码云、GitHub),只用在「运行时没装上」的提示里;
    extras 是 extras_names() 的结果。"""
    if not isinstance(source.get("urls"), list) or len(source["urls"]) < 2:
        sys.exit("install.cmd 需要至少两个下载地址(码云、GitHub 各一个),得到:%r" % (source.get("urls"),))
    extras = extras if isinstance(extras, dict) else {}
    for key in ("engine", "corpus", "git", "engine_sha256", "git_sha256", "forge_tree"):
        if not str(extras.get(key) or "").strip():
            sys.exit("install.cmd 缺少 %s:随包内容的文件名与哈希要写进安装脚本,拒绝出 install.cmd" % key)
    text = INSTALL_TEMPLATE
    for token, value in (("@@RT_NAME@@", source["name"]), ("@@RT_TAG@@", source["tag"]),
                         ("@@RT_GITEE@@", source["urls"][0]), ("@@RT_GITHUB@@", source["urls"][1]),
                         ("@@ENGINE_NAME@@", extras["engine"]), ("@@CORPUS_NAME@@", extras["corpus"]),
                         ("@@GIT_NAME@@", extras["git"]), ("@@ENGINE_SHA256@@", extras["engine_sha256"]),
                         ("@@GIT_SHA256@@", extras["git_sha256"]), ("@@FORGE_TREE@@", extras["forge_tree"])):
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


def _read_ico(path):
    """读 .ico(只认 PNG 压缩条目——图标文件是 make_icon 出的,7 张全是 PNG)。返回(各张图的字节, 目录项)。"""
    import struct
    raw = open(path, "rb").read()
    if len(raw) < 6 or raw[:4] != b"\x00\x00\x01\x00":
        raise SystemExit("不是 .ico 文件:%s" % path)
    n = struct.unpack_from("<H", raw, 4)[0]
    images, entries = [], []
    for i in range(n):
        w, h, cc, res, planes, bpp, size, off = struct.unpack_from("<BBBBHHII", raw, 6 + 16 * i)
        if off + size > len(raw):
            raise SystemExit("icon.ico 的第 %d 张图越界" % i)
        images.append(raw[off:off + size])
        entries.append((w, h, cc, res, planes, bpp, size))
    return images, entries


def apply_exe_icon(exe_path, ico_path):
    """把 exe 的图标资源换成 ico_path 里的那组图(Windows 资源更新 API;沿用 exe 原有的图标组 id 与语言)。

    2026-12-19 起发布的 Setup.exe 都用仓库根目录的 icon.ico(用户给的猫娘图,多尺寸 ico)当文件图标:
    IExpress 自己只能给 wextract 的默认图标(RT_GROUP_ICON id 3000,语言 1033,13 张 RT_ICON 1..13),
    SED 里没有换图标的开关,所以出包后用 BeginUpdateResourceW/UpdateResourceW 改写 .rsrc 里的图标资源。
    只动图标;内嵌的 CAB(CABINET 资源)逐字节不变——2026-12-19 拿 v1.2.90 的 Setup.exe 实测:资源更新后
    文件 229,741,056 → 229,909,504 字节,内嵌 CAB 的 sha256 与原来一致,再用 sim_allinone.py fresh
    --setup-exe 真装了一遍(exit 0、workshop up、引擎/语料/便携 git 全对)。"""
    import ctypes
    from ctypes import wintypes
    RT_ICON, RT_GROUP_ICON = 3, 14
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    ENUMNAMEPROC = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ssize_t)
    ENUMLANGPROC = ctypes.WINFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint16, ctypes.c_ssize_t)
    k32.LoadLibraryExW.restype = ctypes.c_void_p
    k32.LoadLibraryExW.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p, wintypes.DWORD]
    k32.FreeLibrary.argtypes = [ctypes.c_void_p]
    k32.EnumResourceNamesW.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ENUMNAMEPROC, ctypes.c_ssize_t]
    k32.EnumResourceLanguagesW.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ENUMLANGPROC, ctypes.c_ssize_t]
    k32.BeginUpdateResourceW.restype = ctypes.c_void_p
    k32.BeginUpdateResourceW.argtypes = [wintypes.LPCWSTR, wintypes.BOOL]
    k32.UpdateResourceW.restype = wintypes.BOOL
    k32.UpdateResourceW.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, wintypes.WORD, ctypes.c_void_p, wintypes.DWORD]
    k32.EndUpdateResourceW.restype = wintypes.BOOL
    k32.EndUpdateResourceW.argtypes = [ctypes.c_void_p, wintypes.BOOL]
    import struct
    images, entries = _read_ico(ico_path)
    n = len(images)

    def name_of(p):
        if p is None:
            return None
        return p if p < 0x10000 else ctypes.wstring_at(p)

    # 先只读一遍 exe 现有的图标组 / 图标 id / 语言
    h = k32.LoadLibraryExW(exe_path, None, 2)
    if not h:
        raise SystemExit("读不了 %s 的资源:%d" % (exe_path, ctypes.get_last_error()))
    groups, icons, langs = [], [], []
    try:
        def cb_g(hm, t, nm, lp):
            groups.append(name_of(nm))
            return 1
        k32.EnumResourceNamesW(h, ctypes.c_void_p(RT_GROUP_ICON), ENUMNAMEPROC(cb_g), 0)
        if groups:
            def cb_l(hm, t, nm, lang, lp):
                langs.append(lang)
                return 1
            k32.EnumResourceLanguagesW(h, ctypes.c_void_p(RT_GROUP_ICON), ctypes.c_void_p(groups[0]), ENUMLANGPROC(cb_l), 0)

        def cb_i(hm, t, nm, lp):
            icons.append(name_of(nm))
            return 1
        k32.EnumResourceNamesW(h, ctypes.c_void_p(RT_ICON), ENUMNAMEPROC(cb_i), 0)
    finally:
        k32.FreeLibrary(h)
    lang = langs[0] if langs else 1033
    gid = groups[0] if groups else 1
    nums = sorted(x for x in icons if isinstance(x, int))
    ids = nums[:n]
    nxt = 1
    while len(ids) < n:
        while nxt in ids or nxt in nums:
            nxt += 1
        ids.append(nxt)
    ids.sort()
    grp = struct.pack("<HHH", 0, 1, n)
    for (w, hh, cc, res, planes, bpp, size), nid in zip(entries, ids):
        grp += struct.pack("<BBBBHHIH", w, hh, cc, res, planes, bpp, size, nid)
    hu = k32.BeginUpdateResourceW(exe_path, False)
    if not hu:
        raise SystemExit("BeginUpdateResource 失败:%d" % ctypes.get_last_error())
    try:
        for nid, img in zip(ids, images):
            buf = ctypes.create_string_buffer(img, len(img))
            if not k32.UpdateResourceW(hu, ctypes.c_void_p(RT_ICON), ctypes.c_void_p(nid), lang, ctypes.cast(buf, ctypes.c_void_p), len(img)):
                raise SystemExit("更新 RT_ICON %d 失败:%d" % (nid, ctypes.get_last_error()))
        for nid in nums:
            if nid not in ids:
                if not k32.UpdateResourceW(hu, ctypes.c_void_p(RT_ICON), ctypes.c_void_p(nid), lang, None, 0):
                    raise SystemExit("删除旧 RT_ICON %d 失败:%d" % (nid, ctypes.get_last_error()))
        gbuf = ctypes.create_string_buffer(grp, len(grp))
        if not k32.UpdateResourceW(hu, ctypes.c_void_p(RT_GROUP_ICON), ctypes.c_void_p(gid), lang, ctypes.cast(gbuf, ctypes.c_void_p), len(grp)):
            raise SystemExit("更新 RT_GROUP_ICON 失败:%d" % ctypes.get_last_error())
        for og in groups[1:]:
            k32.UpdateResourceW(hu, ctypes.c_void_p(RT_GROUP_ICON), ctypes.c_void_p(og), lang, None, 0)
    except BaseException:
        k32.EndUpdateResourceW(hu, True)
        raise
    if not k32.EndUpdateResourceW(hu, False):
        raise SystemExit("EndUpdateResource 失败:%d" % ctypes.get_last_error())
    print("Setup.exe 图标已换成 %s(组 %s,%d 张,语言 %d)" % (os.path.basename(ico_path), gid, n, lang))


def main():
    _utf8(sys.stdout)
    _utf8(sys.stderr)
    ap = argparse.ArgumentParser()
    ap.add_argument("--zip", required=True, help="payload.zip(工作台文件,已排除 runtime/ workspace/)")
    ap.add_argument("--runtimes", required=True, help="NEKO-runtimes-win-x64.zip(随包的工坊运行时,先在这里复核;文件原样打进安装包)")
    ap.add_argument("--extras", required=True, help="build_extras.py 的产出目录(engine.tar.xz、corpus.tar.xz、MinGit 的官方 zip,先在这里复核再打进安装包)")
    ap.add_argument("--out", required=True,
                    help="输出 Setup.exe 路径。文件名要用 N.E.K.O.PluginWorkshop-Setup.exe:上传名、签名清单里的资产名和"
                         "客户端认的都是这个精确名,叫别的名字的包到发布那一步会被拒(本地试验包不受影响)")
    ap.add_argument("--keep", action="store_true", help="保留临时打包目录")
    a = ap.parse_args()

    out = os.path.abspath(a.out)
    sidecar = out + SETUP_INFO_SUFFIX
    tmp_out = out + ".building.exe"
    # 开工第一件事:删掉上一版产物(含旁路构建信息与可能的半成品)。之后任何一道闸(assert_fresh / runtime_source /
    # extras_names / install_cmd)、IExpress 或换图标步骤失败,磁盘上都不会留着上一版 Setup.exe 被当成新包发出去。
    for stale in (out, sidecar, tmp_out):
        if os.path.exists(stale):
            try:
                os.remove(stale)
            except OSError as e:
                raise SystemExit("删不掉旧产物 %s:%s(被占用就先关掉正在读它的程序再重跑)" % (stale, e))

    info = assert_fresh(a.zip)
    source = runtime_source(a.runtimes, info)
    extras = extras_names(a.extras, info)
    extras["rt"] = source["name"]
    cmd_text = install_cmd(source, extras)

    work = tempfile.mkdtemp(prefix="neko_sfx_")
    shutil.copyfile(a.zip, os.path.join(work, "payload.zip"))
    shutil.copyfile(os.path.abspath(a.runtimes), os.path.join(work, extras["rt"]))
    for key in ("engine", "corpus", "git"):
        shutil.copyfile(os.path.join(os.path.abspath(a.extras), extras[key]), os.path.join(work, extras[key]))
    with open(os.path.join(work, "install.cmd"), "w", encoding="ascii", newline="\r\n") as f:
        f.write(cmd_text)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    sed_path = os.path.join(work, "build.sed")
    # 先打到临时名,全套步骤(含换图标)都成功后才 os.replace 成正式名:失败绝不在 --out 留下产物
    with open(sed_path, "w", encoding="utf-8", newline="\r\n") as f:
        f.write(SED.format(out=tmp_out, work=work.rstrip("\\"), rt_name=extras["rt"], engine=extras["engine"],
                           corpus=extras["corpus"], git=extras["git"]))

    # 2026-12-19 起 Setup.exe 用仓库根目录的 icon.ico 当文件图标(IExpress 自己只能给 wextract 的默认图标)
    icon_path = os.path.join(ROOT, "icon.ico")
    if not os.path.isfile(icon_path):
        shutil.rmtree(work, ignore_errors=True)
        raise SystemExit("找不到仓库根目录的 icon.ico(出包必需件;没有它 Setup.exe 就没有工坊自己的图标)")
    iexpress = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "iexpress.exe")
    # /N 不弹 UI,/Q 静默;必须屏蔽 MSYS 的路径转换,否则 /N 会被当成 N:\
    env = dict(os.environ, MSYS2_ARG_CONV_EXCL="*")
    try:
        r = subprocess.run([iexpress, "/N", "/Q", sed_path], env=env, capture_output=True, text=True)
        if r.returncode != 0 or not os.path.isfile(tmp_out):
            raise SystemExit(f"IExpress 失败: rc={r.returncode} {r.stderr[:200]}")
        apply_exe_icon(tmp_out, icon_path)
        os.replace(tmp_out, out)
    except BaseException:
        try:
            if os.path.exists(tmp_out):
                os.remove(tmp_out)
        except OSError:
            pass
        raise
    # 旁路构建信息(Setup.exe 旁边):记录这份 exe 的 sha256/体积、version/ref/commit 与打进 exe 的 payload.zip
    # 的 sha256。publish_release.py 核对它与手里这份 exe、update-zip(同一份 payload 字节)一致才允许发布。
    doc = {
        "generator": "workbench/make-setup-iexpress.py",
        "version": info.get("version"),
        "ref": info.get("ref"),
        "commit": info.get("commit"),
        "builtAt": info.get("builtAt"),
        "packedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "setupSha256": _sha256_file(out),
        "setupSize": os.path.getsize(out),
        "payloadSha256": _sha256_file(a.zip),
        "payloadSize": os.path.getsize(a.zip),
        "runtime": {"name": source["name"], "size": source["size"], "sha256": source["sha256"]},
        "extras": {"engine": extras["engine"], "corpus": extras["corpus"], "git": extras["git"],
                   "engineSha256": extras["engine_sha256"], "gitSha256": extras["git_sha256"],
                   "forgeTree": extras["forge_tree"]},
    }
    sidecar_tmp = sidecar + ".part"
    try:
        with open(sidecar_tmp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(sidecar_tmp, sidecar)
    except BaseException:
        try:
            if os.path.exists(sidecar_tmp):
                os.remove(sidecar_tmp)
        except OSError:
            pass
        raise
    print(f"OK {out}  {os.path.getsize(out):,} 字节")
    print("旁路构建信息:", sidecar)
    print("安装包里带着:载荷、%s(%s 字节,sha256 %s…)与随包三件 %s / %s / %s;新机器首装不用联网" % (
        source["name"], format(source["size"], ","), source["sha256"][:16], extras["engine"], extras["corpus"], extras["git"]))
    print("运行时包仍单独发布(老版本安装器与手工修复用):%s" % " , ".join(source["urls"]))
    if os.path.basename(out) != SETUP_NAME:
        # 只提醒不拦(本地试验包可以叫别的名字):发布链路的 publish_release.py / update_sign.cjs 只认上面这个精确名,
        # 现在不说,到了发布那一步才被拒(issue #27)
        print(f"注意:输出文件名是 {os.path.basename(out)},不是 {SETUP_NAME} —— 这样的包不能直接发布"
              f"(上传名、签名清单里的资产名和客户端认的都是后者);要发布请用 --out build/{SETUP_NAME} 重新出包")
    if not a.keep:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
