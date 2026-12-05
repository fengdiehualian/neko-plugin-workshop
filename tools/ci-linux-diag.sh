#!/bin/bash
# TEMP(2026-12-06): Linux 移植迭代期的诊断台脚本,只由 .github/workflows/linux-diag.yml 在 ubuntu runner 上执行。
# 合并回 main 之前连同那个 workflow 一起删掉。这里只做只读的环境探查与跑测试,不读凭据、不打印任何 token。

echo "=== diag start: $(date -u +%FT%TZ) on $(uname -a) ==="

echo "--- which ---"
for c in xdg-open xdg-mime chromium chromium-browser google-chrome google-chrome-stable sh bash dash setsid nohup python3 node bun; do
  printf '%-22s %s\n' "$c" "$(command -v "$c" || echo '(not found)')"
done

echo "--- xdg-open facts ---"
ls -l "$(command -v xdg-open)" 2>/dev/null
echo "XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-(unset)}"
echo "DISPLAY=${DISPLAY:-(unset)} WAYLAND_DISPLAY=${WAYLAND_DISPLAY:-(unset)} DE=${XDG_CURRENT_DESKTOP:-(unset)}"
echo "xdg-mime query default x-scheme-handler/http -> $(xdg-mime query default x-scheme-handler/http 2>&1) (exit $?)"
echo "HEADLESS test: xdg-open http://127.0.0.1:9/ ->"
xdg-open http://127.0.0.1:9/ ; echo "xdg-open exit code: $?"

echo "--- sh facts ---"
ls -l /bin/sh
printf '#!/bin/sh\nexit 7\n' > /tmp/neko-diag-sh.sh
chmod 0644 /tmp/neko-diag-sh.sh
/tmp/neko-diag-sh.sh ; echo "exec without exec bit (direct) exit code: $?"
PATH=/tmp /tmp/neko-diag-sh.sh ; echo "exec without exec bit (via PATH) exit code: $?"
chmod 0755 /tmp/neko-diag-sh.sh
PATH=/tmp neko-diag-sh.sh ; echo "exec with exec bit (via PATH) exit code: $?"
rm -f /tmp/neko-diag-sh.sh

echo "--- bun facts ---"
bun --version
bun -e 'const {spawnSync}=require("child_process");const r=spawnSync("sh",["-c","printf a; exit 3"]);console.log("spawnSync status",r.status,"signal",r.signal)'
bun -e 'const {spawn}=require("child_process");const c=spawn("sh",["-c","exit 5"]);c.on("exit",(code,sig)=>console.log("exit event code",code,"signal",sig));c.on("close",(code)=>console.log("close event code",code))'
bun -e 'const {spawn}=require("child_process");const c=spawn("sh",["-c","sleep 0.2; exit 5"]);c.on("exit",(code,sig)=>console.log("delayed exit event code",code,"signal",sig))'

echo "=== diag end: $(date -u +%FT%TZ) ==="
