#!/bin/sh
# N.E.K.O. 插件工坊启动脚本(Linux 版;Windows 版是同目录的 start.cmd)
#
# 行为照着 start.cmd 复刻,只把 Windows 的做法换成 Linux 的:
#   1. 保证 UTF-8(start.cmd 靠 chcp 65001)
#   2. 随包 Python 所在目录前置到 PATH,PYTHONPATH 指向 _site
#   3. 守卫:在临时目录/压缩包预览里运行、随包运行时缺失 → 说清原因再退出
#   4. 工坊已经在运行(先探活)→ 不再起第二个服务:有锁文件就开一个窗口,没有就把地址给人;
#      锁文件在但工坊没活着 → 清掉死锁,接着往下走
#   5. 以安装目录为当前目录,把工坊放到后台拉起,脚本立即返回;它的错误输出追加到 runtime/launcher-error.log
#
# 只用 POSIX sh 的写法(不依赖 bash):Debian/Ubuntu 的 /bin/sh 是 dash,所以开头必须是 #!/bin/sh、
# 换行必须是 LF。安装路径里有空格、有中文都要能用:取值一律加引号。

# ---------- 出错提示 ----------
# start.cmd 出错后用 pause 让窗口停住;这里在终端里运行时同样等一下回车,免得提示一闪而过。
# 不是终端(桌面环境里直接运行)就不等,免得卡在那里。
die() {
  printf '\n  ============================================================\n' >&2
  printf '  %s\n' "$1" >&2
  printf '  ============================================================\n\n' >&2
  if [ -t 0 ] && [ -t 1 ] && [ -t 2 ]; then
    printf '  按回车键关闭…'
    read -r answer
  fi
  exit 1
}

# ---------- 安装目录 ----------
# 环境里设了 CDPATH 时,cd 会拿它去找相对路径,找到别的目录还把那个目录打到标准输出——下面算 ROOT 就成了两行
# (sh NEKOWorkshop/start.sh 这种写法会中)。本脚本只按自己所在的位置找目录,用不到 CDPATH:去掉。
unset CDPATH
# 按脚本所在目录找(不按当前目录):从别的目录运行也要找得到 _bin/、wb-studio.mjs。
# 去掉最后一段用参数展开,不调 dirname:外部命令缺了也不会悄悄算错目录。
# pwd -P 取物理路径:安装目录本身是符号链接时,守卫和锁文件都按真实位置算。
case "$0" in
  */*) self_dir="${0%/*}" ;;
  *) self_dir="." ;;                      # 只写了文件名(sh start.sh):就在当前目录
esac
[ -n "$self_dir" ] || self_dir="/"        # $0 是 /start.sh 时去掉最后一段剩空串
ROOT=$(cd -P -- "$self_dir" 2>/dev/null && pwd -P) || die "[!] 找不到启动脚本所在的目录。
      请进入解压出来的 NEKOWorkshop 文件夹,在里面运行 ./start.sh(或 sh start.sh)。"

BUN="$ROOT/_bin/bun"
NODE="$ROOT/_zcode/node"
STUDIO="$ROOT/wb-studio.mjs"
CONFIG="$ROOT/wb-studio.config.json"
LOCK="$ROOT/runtime/studio.lock"
ERRLOG="$ROOT/runtime/launcher-error.log"

# ---------- UTF-8 ----------
# start.cmd 靠 chcp 65001 把控制台切成 UTF-8;Linux 上对应的是 locale。桌面发行版默认就是 *.UTF-8,
# 什么都不用动;只有环境里一个 locale 都没设(从桌面启动器、最小化环境里跑时常见)或者设的不是
# UTF-8 时才补一个——否则 ls 这类工具会把中文文件名打印成转义串,Agent 读到的就是乱的。
utf8_locale_name() {
  # locale 名字里带 UTF-8 / utf8(C.UTF-8、zh_CN.UTF-8、en_US.utf8 这类写法)
  case "$1" in
    *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*) return 0 ;;
  esac
  return 1
}

utf8_locale_usable() {
  # $1 这个 locale 系统里真有、真是 UTF-8 才算:老发行版没有 C.UTF-8,硬设了每个子 shell 都会刷
  # setlocale 警告。没有 locale 命令的系统(Alpine 这类)只看名字。
  if command -v locale >/dev/null 2>&1; then
    [ "$(LC_ALL="$1" locale charmap 2>/dev/null)" = "UTF-8" ]
  else
    utf8_locale_name "$1"
  fi
}

utf8_now() {
  # 现在生效的是不是 UTF-8:先看变量名(LC_ALL 压过 LC_CTYPE,LC_CTYPE 压过 LANG);
  # 有 locale 命令再以它报告的字符集为准——名字里带 UTF-8 但系统没装这个 locale 也不算(SSH 过来时常见)。
  utf8_locale_name "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" || return 1
  if command -v locale >/dev/null 2>&1; then
    [ "$(locale charmap 2>/dev/null)" = "UTF-8" ]
  fi
}

if ! utf8_now; then
  utf8_pick=""
  for utf8_try in C.UTF-8 en_US.UTF-8 en_US.utf8; do
    if utf8_locale_usable "$utf8_try"; then utf8_pick="$utf8_try"; break; fi
  done
  if [ -n "$utf8_pick" ]; then
    if [ -n "${LC_ALL:-}" ]; then
      LC_ALL="$utf8_pick"; export LC_ALL        # LC_ALL 压过其它所有变量:设了它就只能改它
    else
      LC_CTYPE="$utf8_pick"; export LC_CTYPE    # 只动字符处理这一类,提示语言仍按用户原来的 LANG
    fi
    if [ -z "${LANG:-}" ]; then LANG="$utf8_pick"; export LANG; fi
  else
    printf '提示:系统里没有可用的 UTF-8 locale,中文文件名或输出可能乱码(不影响启动)。\n'
  fi
fi
# Python 不看 locale,只认这两个变量(不设时中文输出会乱,见 src/studio/sandbox-runner.mjs 的 sandboxChildEnv)
export PYTHONUTF8=1
export PYTHONIOENCODING=utf-8

# ---------- 随包 Python(与 start.cmd 一致) ----------
PATH="$ROOT/_py/bin:$PATH"
export PATH
PYTHONPATH="$ROOT/_site"
export PYTHONPATH

# ---------- 守卫 1:临时目录 ----------
# 对应 start.cmd 的「\Temp\」那一条:在压缩包里直接双击时,压缩软件只把几个小文件放到临时目录,
# 上百 MB 的随包运行时并不在里面。Linux 的压缩软件预览/在线解压落在 /tmp、/var/tmp 或 $TMPDIR 下。
# 临时目录重启后还会被清空,工坊的配置和作品会跟着丢,所以正式使用也不能放在那里。
in_temp_dir() {
  case "$ROOT/" in
    /tmp/*|/var/tmp/*) return 0 ;;
  esac
  t="${TMPDIR:-}"
  t="${t%/}"
  if [ -n "$t" ]; then
    case "$ROOT/" in
      "$t"/*) return 0 ;;
    esac
  fi
  return 1
}

if in_temp_dir; then
  die "[!] 现在是在临时文件夹里运行工坊:$ROOT
      压缩软件的预览、在线解压只会放出几个小文件,随包的运行时并不在里面;
      临时文件夹重启后还会被清空,工坊的配置和做好的插件会跟着丢。
      请先把整个压缩包解压到一个正式的文件夹(主目录、桌面都可以),
      再进入解压出来的 NEKOWorkshop 文件夹,运行 ./start.sh"
fi

# ---------- 守卫 2:随包运行时 ----------
# Linux 版不带 OpenCode 引擎(底座默认是随包 ZCode),所以不像 start.cmd 那样强制要求引擎,
# 改查 bun(拉起工坊、读配置、探活都靠它)和 node(ZCode 底座的运行时)。
[ -f "$BUN" ] || die "[!] 找不到随包的 bun:_bin/bun
      常见原因:
      ① 在压缩包里直接运行了(压缩软件只临时放出几个小文件)——
         请先把整个压缩包解压到一个正式的文件夹,再运行里面的 ./start.sh;
      ② 压缩包没解压完整——重新解压一次。"
[ -f "$NODE" ] || die "[!] 找不到随包的 node:_zcode/node
      工坊的任务靠它运行随包的 ZCode 底座。多半是压缩包没解压完整:请重新解压一次;
      还是没有,说明下载的包本身不完整,请重新下载。"
[ -f "$STUDIO" ] || die "[!] 找不到工坊主程序 wb-studio.mjs
      多半是压缩包没解压完整:请重新解压一次。"

# 可执行位:用某些工具解压、或者放在 U 盘和 Windows 分区上时,可执行标记会丢(没有它 bun 起不来)。
# 随包 Python 的解释器(_py/bin/python3)一并查:它在却没有可执行位时工坊能起来,但要等到插件检查、打包、
# 试运行用到 Python 时才报错,离补救的办法太远。它不在不在这里拦(有没有、能不能用由工坊自己查)。
for f in "$BUN" "$NODE" "$ROOT/_py/bin/python3"; do
  [ -f "$f" ] || continue
  [ -x "$f" ] || die "[!] 随包的程序没有可执行权限:$f
      用某些工具解压,或者放在 U 盘、Windows 分区上时,可执行标记会丢。
      请在工坊文件夹里打开终端,运行一次:
        chmod +x start.sh _bin/bun _zcode/node _py/bin/*
      然后再运行 ./start.sh。"
done

# bun 真能跑才往下走:-x 只说明标记在;磁盘不允许运行程序(Permission denied)或者解压出残件时一跑就退。
# 不吞它的报错,让上面那几行原文显示出来。
"$BUN" --version >/dev/null; rc=$?
[ "$rc" -eq 0 ] || die "[!] 随包的 bun 在这台机器上跑不起来:_bin/bun(退出码 $rc)
      如果上面有一行 Permission denied:这块磁盘不允许运行程序(U 盘、Windows 分区常见)——
      把工坊文件夹整个移到主目录这类正式位置再试;
      其它情况多半是压缩包没解压完整:请重新解压一次;仍然不行,把这行退出码连同上面的报错一起反馈。"

# ---------- 端口(读 wb-studio.config.json) ----------
# 读配置和探活都用随包的 bun:系统里不一定有 curl、python,有也不一定版本对得上。
# start.cmd 把 5099 写死了;这里读配置里的 port,读不到(文件不在、JSON 坏、端口写得不像话)就用 5099——
# 和工坊自己加载配置时的默认值一致。
READ_PORT_JS='let port = 5099;
try {
  const cfg = JSON.parse((await import("node:fs")).readFileSync(process.env.WB_CONFIG_FILE, "utf8"));
  // 只认数字和数字串:布尔、null、对象这些经 Number() 也会变成数字(true → 1),工坊那边却起不来
  const n = typeof cfg.port === "number" || typeof cfg.port === "string" ? Number(cfg.port) : NaN;
  if (Number.isInteger(n) && n >= 1 && n <= 65535) port = n;
} catch {}
process.stdout.write(String(port));'

port=$(WB_CONFIG_FILE="$CONFIG" "$BUN" -e "$READ_PORT_JS" 2>/dev/null) || port=""
case "$port" in
  ''|*[!0-9]*|??????*) port=5099 ;;   # 空、不是数字、超过 5 位
esac
[ "$port" -ge 1 ] && [ "$port" -le 65535 ] || port=5099
URL="http://127.0.0.1:$port"

# 探活超时给 5 秒,不是 start.cmd 的 2 秒,别随手改回去:工坊的 /api/health 自己要先探一次引擎
# (最多 3 秒)才应答;实测「活着、但要 3.4 秒才回」在 2 秒下会被误判成死的——脚本接着删锁、再起一个,
# 结果谁也开不了窗口。服务真没在时连接立刻被拒(实测 36 毫秒就返回),这 5 秒不会白等。
# 结尾的兜底定时器保证探测一定能退出,脚本不会挂在这里。
PROBE_JS='const url = process.env.WB_PROBE_URL;
const ms = Number(process.env.WB_PROBE_MS) || 5000;
const bail = setTimeout(() => process.exit(1), ms + 3000);  // 兜底:fetch 自己不回来时也一定要退
if (bail.unref) bail.unref();
try {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
  process.exit(res.ok ? 0 : 1);
} catch {
  process.exit(1);
}'

studio_alive() {
  # 探活只连本机回环,必须直连。bun 的 fetch 认 http_proxy / HTTP_PROXY(大小写都认),连 127.0.0.1 也交给代理;
  # 代理够不着本机端口时(客户端没开、或者是远程代理),活着的工坊会被判成没活着。所以只对这一条命令
  # 把 no_proxy 指到回环地址上(两种大小写都设),不动用户自己的全局设置。
  NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost \
    WB_PROBE_URL="$URL/api/health" WB_PROBE_MS=5000 "$BUN" -e "$PROBE_JS" >/dev/null 2>&1
}

# ---------- 后台拉起用的前缀 ----------
# setsid 让进程离开当前终端的会话(终端关了它也不受影响);nohup 再加一道忽略挂断信号。
# 两个都是 Linux 的标配,真没有就只靠 & 放到后台。
LAUNCH=""
command -v setsid >/dev/null 2>&1 && LAUNCH="setsid"
command -v nohup >/dev/null 2>&1 && LAUNCH="${LAUNCH:+$LAUNCH }nohup"

open_url() {
  # 放到后台、输出全部丢掉、不等它:没有窗口管理器的桌面上(i3、sway 这类)xdg-open 多半直接在前台把浏览器
  # 拉起来,要等浏览器退出它才返回,脚本跟着卡住。放到后台以后成没成不知道,所以调用的一方总会把地址再给人。
  ( exec $LAUNCH xdg-open "$1" </dev/null >/dev/null 2>&1 ) &
}

open_window() {
  # 锁文件里存的是工坊上次开窗口用的浏览器(wb-studio.mjs 写的;当时找不到浏览器就是空的)
  browser=$(cat "$LOCK" 2>/dev/null) || browser=""
  case "$browser" in
    '') usable= ;;                                   # 空的:退回系统浏览器
    */*) [ -x "$browser" ] && usable=1 || usable= ;;  # 路径:文件还在才用
    *) command -v "$browser" >/dev/null 2>&1 && usable=1 || usable= ;;   # 只记了命令名:到 PATH 上找
  esac
  if [ -n "$usable" ]; then
    ( exec $LAUNCH "$browser" --user-data-dir="$ROOT/runtime/edge-profile" --app="$URL" --window-size=1200,860 --no-first-run </dev/null >/dev/null 2>&1 ) &
    printf '%s\n' "工坊已经在运行,正在打开窗口…" "窗口没出现的话,用浏览器打开:$URL"
  elif command -v xdg-open >/dev/null 2>&1; then
    open_url "$URL"
    printf '%s\n' "工坊已经在运行,正在用系统浏览器打开…" "没打开的话,用浏览器打开:$URL"
  else
    printf '%s\n' "工坊已经在运行。系统里没有 xdg-open,没法自动打开浏览器,请用浏览器打开:$URL"
  fi
}

# ---------- 工坊是不是已经在运行 ----------
# 先探一次活,再看锁文件。不等到锁文件存在才探:没有锁、工坊却活着的情况也是有的(配置里 openBrowser:false、
# 锁写不上、上一次的锁被误删),这时再去拉起,新进程探到已有活实例会直接退出,什么窗口都不会开。
# 没人听的时候连接立刻被拒,这一次探活只多几十毫秒。
# 与 start.cmd 一致的部分:锁文件在、工坊还活着 → 只开一个窗口,不再起第二个服务;
# 没活着 → 锁是上次异常退出留下的,清掉,接着往下走。
# (重复启动的兜底在工坊自己那边:boot() 发现端口上已有活实例会直接退出。)
if studio_alive; then
  if [ -f "$LOCK" ]; then
    open_window
  else
    printf '%s\n' "工坊已在运行,请在浏览器打开:$URL"
  fi
  exit 0
fi
if [ -f "$LOCK" ]; then
  rm -f "$LOCK" 2>/dev/null || die "[!] 工坊没在运行,但上次留下的锁文件删不掉:runtime/studio.lock
      多半是工坊文件夹没有写权限。请把工坊文件夹放到你有写权限的位置(比如主目录),
      或者手动删掉 runtime/studio.lock 后再运行。"
fi

# ---------- 拉起工坊 ----------
cd -- "$ROOT" || die "[!] 进不了工坊文件夹:$ROOT"
# 工坊写到错误输出的内容(没接住的异常、崩溃时的堆栈)追加到 runtime/launcher-error.log,标准输出照旧丢掉。
# 工坊自己的 console.* 会写进 runtime/studio.log,但进程崩掉时 bun 打到错误输出的堆栈只有这里留得下
# (start.cmd 那边最小化的控制台窗口还能看到,这里没有控制台)。工坊没往错误输出写东西时这个文件就是空的,可以随时删。
# 文件夹不在就建;建不出来、写不进去就停在这里:runtime 写不了的工坊起来也存不了配置和对话,
# 与其让它起来以后再出错,不如现在把话说明白。
if ! mkdir -p -- "$ROOT/runtime" 2>/dev/null || ! ( true >> "$ERRLOG" ) 2>/dev/null; then
  die "[!] 工坊文件夹里的 runtime 文件夹建不出来、或者写不进去:$ROOT/runtime
      多半是工坊文件夹没有写权限(比如解压时用了管理员权限,或者放在只读的磁盘上)。
      请把工坊文件夹整个移到你有写权限的位置(比如主目录),或者自己建好 runtime 文件夹后再运行。"
fi
# 放到后台、离开当前终端,脚本立即返回(对应 start.cmd 的 start /min)。
printf '%s\n' "工坊正在后台启动,窗口会自动打开。" "没有自动打开的话,用浏览器访问:$URL" "一直没有反应:看 runtime/studio.log、runtime/launcher-error.log 里的报错,或者在工坊文件夹里运行  _bin/bun wb-studio.mjs  直接看输出。"
( exec $LAUNCH "$BUN" "$STUDIO" </dev/null >/dev/null 2>>"$ERRLOG" ) &
exit 0
