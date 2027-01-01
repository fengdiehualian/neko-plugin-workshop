#!/usr/bin/env python3
"""工坊测试用的假 sandbox.py —— 「试运行沙箱」面板端到端测试的替身（一期建，二期加了 start）。

真脚本是 plugin-forge 的 skills/neko-plugin-sandbox/scripts/sandbox.py（main，db620f5），
下文写的「sandbox.py:行号」都指它。这里只实现面板会调的四个子命令：stop、plugin-add、run、start。
开关与真脚本一致：--json（写在子命令前后都行）、--root、--args、--timeout、--yes、--src；
run 的其余开关（--port、--python、--keep-days 等）照真脚本收下：--port 进 start 事件的 detail，
--python 只影响 doctor / install 事件里的解释器路径，别的用不上。start 的开关（--port、--timeout、
--python、--plugin-startup-timeout、--no-isolate-home）也照真脚本收下：只有 --timeout 进失败时那句说明。

**事件的形状照真脚本抄**：出口 _EventLog.emit、七步的先后（guard 排在 dry_load 之前）、每一条带哪些键、键的先后、
哪些键省略，都对得上 sandbox.py:1217-1237 与 1983-2221；判定逻辑（run_over_http、
_cancel_after_timeout、classify_run_failure、export_summary、_err_brief、_short、guard_risks、
guard_assessment、_guard_blind_hint）是原样照搬，所以 detail 原文、http 的键序、reason 标签都是代码算出来的，
不是手写的。只有一处是测试要求、真脚本没有的：每条事件最后多一个顶层键 `fake`（见下文）。
数值（run_id、宿主的报错原文、日志尾巴、耗时）是编的样例，不是实跑记录。
抄来的那几段来自 plugin-forge（MIT），版权与许可见文件末尾。

**做什么、不做什么**
- run：按入口 id 选剧本，往 stdout 一行一条吐事件，进程退出码等于最后一条事件的 exit_code。
  不写盘、不发请求；也不看沙箱里有没有这个插件（剧本只由入口 id 定；只有 case.marker
  另看沙箱根里的 run-fail / run-hang 两个标记，见「标记文件」）。只有 case.tree 会起一个子进程
  （给「工坊收到 SIGINT / SIGTERM 时收掉整棵进程树」的用例用）。
- plugin-add：真的把 --src 复制到 <仓库目录>/plugin/plugins/<id>/。仓库目录取 <ROOT>/config.json
  的 repo，没有这个键就是 <ROOT>/repo（sandbox.py:64-67）。只写沙箱根以内：config.json 把 repo
  指到沙箱根外面时退 2，不像真脚本那样照写。
- stop：只读、只删 <ROOT>/sandbox.json，从不查进程，更不杀进程。
- start（二期，面板「服务状态」里的启动、重启会调，面板只传 --root 和 --json）：不起宿主、不等 /health、
  不挑端口。先往沙箱根写 fake-start-called（自己的进程号），再写 sandbox.json（七个键同真脚本，sandbox.py:768-770；
  端口读 <ROOT>/fake-port 里的整数、没有就写 43117），日志路径只拼出来、不建文件。沙箱根里没有 config.json
  就退 2（真脚本是找不到 plugin/user_plugin_server.py 时退 2）；面板自己按 config.json 判、先于起进程。
- 从不联网，从不起子进程（唯一例外是 case.tree 起一个长命子进程，见剧本表）。写盘只有三处：plugin-add 的复制、
  start 写调用标记与 sandbox.json、stop 删 sandbox.json（case.tree 另写 fake-tree.json）。
- run 不写 sandbox.json（真脚本起完宿主会写）。所以面板的「停止沙箱服务」阶段，只在测试自己
  往沙箱根放了 sandbox.json 之后才会出现；放了之后，pid 不是数字就得到方案 S39 那条 fail 事件。

**run 的剧本**（入口 id → 演什么 → 退出码；括号里是方案 10.1 的编号）
  case.exit0         跑通，data.mode 是 real-import（S00）→ 0
  case.exit10        入口在宿主里报错，PLUGIN_ERROR（S10）→ 10
  case.detailecho    跟 exit10 一样退 10，但报错原文（detail）里原样带着收到的入口参数：json.dumps(args_parsed,
                    ensure_ascii=False) 的输出拼在那句报错后面（二期复现包的用例：核「报错里回显的参数值换没换掉」；
                    参数不进事件里测试专用的那个键，只进 detail）→ 10
  case.detailraw     跟 exit10 一样退 10，但报错原文里原样（不是 repr，不带引号）拼着第一个参数值：插件把多行文本的
                    参数直接放进自己的报错就是这样。forge 发事件前会把说明里的回车、换行各换成一个空格（_short），
                    事件里是压平之后的样子（二期复现包的用例：核「压平之后的参数值换没换掉」）→ 10
  case.reasonecho    跟 exit10 一样退 10，但原因标签（总结事件的 data.reason）是第一个参数值转成大写：宿主回的
                    error.code 是插件自己定的、里面拼着入口参数，forge 的 classify_run_failure 原样转成大写后当标签用
                    （sandbox.py:1392、:1407）。二期收尾的用例（总审查意见第 18 条）：核「运行历史记摘要之前
                    给原因标签过一遍换参数值」；参数只进 data.reason，不进 detail → 10
  case.reasonpart    跟 reasonecho 一样，但原因标签只是第一个参数值中间的 14 个字（插件把 error.code 定成了参数值
                    中间的一段）：留着长参数值的半截、换不掉，运行历史整条不记 → 10
  case.brief200      跟 exit10 一样退 10，但宿主回的报错很长：forge 先把它截在 200 字再加「…」（sandbox.py:1545 的
                    _err_brief），事件里的说明正好是「run 状态 failed：」加 201 个字。核「forge 截在 200 字时，结果卡、
                    失败摘要、复现包都写明后面没有了」（二期复现包的用例）→ 10
  case.exit10dry     第 5 步干装载失败：步骤事件归因 sandbox、总结事件归因 plugin；dry_load 的输出是真跑记录
                    02-demo_broken 那 6 行的原文（只换插件目录），forge 先截在 400 字再加「…」：插件目录 74 个字
                    及以上时正好 407 个字、以「…」结尾（S10b）→ 10
  case.exit11        缺依赖，DEPENDENCY_MISSING（S11）→ 11
  case.exit12        宿主不允许这个能力（S12）→ 12
  case.exit13        第 1 步 data.repo_ok=false，随后直接退 13（S13）→ 13
  case.exit13auth    建 run 被 403 拒绝，reason=auth（S13b）→ 13
  case.exit13nohost  第 6 步宿主没起来；总结事件没有 detail / data / http_status（S13c）→ 13
  case.exit14        /runs 路由不存在，404（S14）→ 14
  case.exit16        客户端超时：发过 cancel，canceled=true（S16）→ 16
  case.exit16host    宿主侧超时：canceled=false（S16b）→ 16
  case.exit20        扫到「写盘、联网」，等人确认（S20）→ 20
  case.exit20noscan  能力扫描没跑成，guard 先发 warn（S20b）→ 20
  case.exit20blind   扫到「写盘」且带盲区（blind_spot_files + not_analyzed），等人确认（确认卡列盲区）→ 20
  case.exit20partial 扫描未完成（status=partial，warnings 有 budget_exceeded，带盲区与省略数）→ 20
  case.exit20unavail 扫描不可用（status=unavailable，没有可分析的 .py）→ 20
  case.exit0blind    跑通，但 guard ok 带盲区（进度条/步详情提示盲区）→ 0
  case.ast           第 5 步是 ast-fallback（只做了静态检查）→ 0
  case.noise         跑通，中间夹两行不是 JSON 的文本、一条版本更新的 install 事件（S30、S31）→ 0
  case.only2         整条流都是更新的版本（S43）→ 0
  case.flood         7 行正常事件之后再打 2500 行噪声（S47）→ 0
  case.xss           同 exit10，但 detail 与 export.result 里带 HTML（方案 7.10 的行为守卫）→ 10
  case.privacy       跑通，export.result 里有隐私哨兵（方案 6.8 的隐私用例）→ 0
  case.marker        没有标记时同 case.privacy；沙箱根里有 run-fail 就照 case.exit10 演退 10，有 run-hang（没有 run-fail）
                    就照 case.hang 演（打完 4 行睡 60 秒）。同一个入口三种结局：二期截图探针靠它在运行历史里留下
                    「没跑通、已停止、跑通」三条同插件、同入口的记录（两次对比的两条不同入口时表上面另有一句「只作参考」）→ 0 / 10
  case.emoji         跑通，export.result 里有中文和 emoji → 0
  case.echoargs      跑通，最后一条 run 事件带 fake.args_raw（参数往返）→ 0
  case.hang          打完 4 行睡 60 秒再接着跑完（给按 PID 停止用）→ 0
  case.tree          打完 4 行（guard 之后）睡 60 秒；起一个长命子进程，把父进程与子进程的 pid 写进
                    <ROOT>/fake-tree.json（给「工坊收到 SIGINT / SIGTERM 时收掉整棵进程树」的用例）→ 0
  case.slow          打完 4 行停 3 秒再接着跑完（给「运行中」截图用）→ 0
  case.exit0hang     跟 exit0 一样跑通，但总结事件发出去之后睡 60 秒才退（停止落在这段里：结果已经是这一次的，
                    进程却是被结束的）→ 0
  case.exit20hang    不带 --yes 跟 exit20 一样退 20；带 --yes 时打完 install 那一行睡 60 秒（guard 扫描之前被停掉）→ 20 / 0
  case.empty         stdout 一行都不打，stderr 是 traceback（S36）→ 1
  case.exit10notrunning  第 6 步起来了、插件在宿主里没列出（detail 写「未列出」），run fail 不带 data（S10c）→ 10
  case.exit13notrunning  插件在宿主里登记了但没在跑：第 6 步照样 ok，第 7 步真调，宿主回 NOT_READY，
                        forge 归 sandbox（S13d）→ 13。真机上是这样的是显式写 auto_start = false 的插件
                        （或启动后崩了的）；没写 auto_start 的在第 5 步就退 10，到不了这儿
  case.realsample        跑通，repro 按真跑记录的「读得到」形状给（commit 有值、same_checkout 为 true）→ 0
  case.export12      跑通，export 里 12 条，事件里的摘要只带前 8 行、count 是 12 → 0
  case.blankline     跑通，prepare 事件之后往 stdout 夹两个空行（后端给空行也编号）→ 0
  case.break6        前 6 步都发 ok（第 6 步那条带 log_path），之后一条事件都不发、退 2，没有总结事件（S35b）。
                    二期「让 AI 帮我修」的用例：核「断在第 6 步之后」的结果卡上，任务文本里日志路径还在，
                    没被说成「这次没有宿主日志」→ 2
表里没有的入口 id 按 case.exit0 走。带 --yes 时 case.exit20、case.exit20noscan、case.exit20blind、
case.exit20partial、case.exit20unavail 改走放行，都退 0：前者 guard 是 skip（detail 带「已用 --yes 跳过确认」，
S20c）；后四个 guard 先 warn 再 skip（S20d）。

**第 6 步 detail 里的插件状态**照宿主 0.9.1 的真实形状写（真跑记录 01-demo_ok）：/plugin/status 给的是状态对象
（plugin/core/status.py:79-117），forge 原样拼进 f-string（sandbox.py:1894），所以是「插件状态={'status': 'running'}」；
run-events.md:47 的样例「插件状态=running」已经过时。插件在宿主里没列出时 forge 写「未列出」。
forge「状态不对就停在第 6 步」那一支（sandbox.py:1895）只认字符串状态 failed / error / stopped / not_loaded，
宿主 0.9.1 给的是对象、str() 之后对不上，所以真机上只有「没列出」走得到那一支；登记了但没在跑的插件会走到第 7 步，
宿主回 NOT_READY（plugin/runs/trigger_service.py:252-262），forge 的 classify_run_failure 把它归 sandbox、退 13。

**哪些插件会「登记了但没在跑」**：显式写 auto_start = false 的（dry_load.py:185-187 只把「没写」当问题，显式 false 不算，
干装载会过；真跑记录 02-demo_broken 是没写的，停在第 5 步、宿主根本没起），或启动后崩了的
（plugin/runs/trigger_service.py:320 起「process is not alive」）。所以配 case.exit13notrunning 的测试插件要显式写
auto_start = false；没写的配「干装载失败」的剧本（case.exit10dry，输出是 dry_load.py 真会打出来的原文，见 DRY_FAIL）。

**标记文件**（放在沙箱根里）
  fail-plugin-add   plugin-add 见到就退 2，并发一条 fail 事件（detail 里写明是标记让它失败的）。
  stop-noconfirm    stop 发 ok、退 0，但不删 sandbox.json（真脚本没确认退出时就是这样，
                    sandbox.py:1078-1087）。
  start-fail        start 照写 sandbox.json 之后发 fail、退 2，状态文件不删（真脚本等不到 /health 时就是这样，
                    sandbox.py:774-776）。
  start-hang        start 写完 sandbox.json 先睡 60 秒再发 ok（给时限、互斥、按 PID 停止用）。
  fake-port         里面是一个整数：start 往 sandbox.json 里写的端口；没有这个文件、或读不出整数就写 43117。
                    测试先把假的宿主服务起在一个随机端口上，再把端口写进来：面板看到的就是「在跑」。
  fake-start-called start 一被调就写（内容是它的进程号），真脚本没有这一步。测试靠它核「面板没自己调过 start」：
                    只要 start 被调过，哪怕随后退 2，这个文件也在。
  run-fail          只对 case.marker 起作用：run 见到它就照 case.exit10 演退 10（别的入口不看它）。
  run-hang          只对 case.marker 起作用：run 见到它就照 case.hang 演；沙箱根里同时有 run-fail 时先算 run-fail。

**事件里的 `fake`**（让测试能断言后端是怎么调脚本的；真脚本没有这个键，面板当不认识的字段忽略）
  fake.flags       argv 里出现过的开关名，按出现顺序，不带任何取值。
  fake.argv        去掉 --args 取值之后的 argv：那一项换成占位符，--args=… 与缩写同样处理。
  fake.PYTHONUTF8  环境变量 PYTHONUTF8 的原值；没设是 null。
  fake.<密钥类变量名>  下面 REPORT_ENV_KEYS 里的每个变量在子进程环境里的原值（没传是 null）：给「试运行路径不把父进程的
                    假 API key / token 递给子进程」的用例断言。
  fake.args_raw    只在 case.echoargs 的最后一条 run 事件上：收到的 --args 原文，没有解析。
stdout 的编码这里不兜底，和真脚本一样：没设 PYTHONUTF8 时按本机代码页输出，带 emoji 的那一行
会 UnicodeEncodeError、退 1。要 UTF-8 由调用方设环境变量。

**隐私哨兵**：case.privacy 的 export.result.data.note 是 "SB-PRIVACY-" 紧接 "SENTINEL-4f9c2e7a"。
它只出现在 stdout 上。这个脚本不往任何文件里写它；源码里也是拆开写的，免得夹具自己被扫描命中。

冒烟（ROOT 是临时目录；-B 是为了别在夹具目录里留下 __pycache__）：
  python -B sandbox.py run demo case.exit20 --root ROOT --json
  python -B sandbox.py plugin-add --root ROOT --src <插件目录> --json
  python -B sandbox.py stop --root ROOT --json
  python -B sandbox.py start --root ROOT --json
"""
from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

# ---------------------------------------------------------------- 与真脚本同值的常量
DEFAULT_PORT = 43117            # sandbox.py:47
STATE_FILE = "sandbox.json"     # sandbox.py:51
CONFIG_FILE = "config.json"     # sandbox.py:52
RUN_EVENT_SCHEMA = "neko-sandbox/run-event@1"   # sandbox.py:1177
RUN_TERMINAL = frozenset({"succeeded", "failed", "canceled", "timeout"})    # sandbox.py:1178
RUN_STATUSES = frozenset({"queued", "running", "succeeded", "failed", "canceled",     # :1179-1180
                          "timeout", "cancel_requested"})
EXIT_ATTRIBUTION = {            # sandbox.py:1182-1188：五类归因，退出码互不相同
    "plugin": 10,       # 插件代码缺陷
    "dependency": 11,   # 依赖缺失
    "platform": 12,     # 平台限制（宿主拒绝的能力）
    "sandbox": 13,      # 沙箱或环境配置错
    "version": 14,      # 宿主接口版本不符
}
EXIT_TIMEOUT = 16       # 没跑完就收手；不是第六类归因（sandbox.py:1189）
EXIT_CONFIRM = 20       # 试运行保护要求先确认，还没执行（sandbox.py:1190）
RUN_KEEP_DAYS = 7       # sandbox.py:1192
RISKY_CAPS = {          # sandbox.py:1324-1329：标签只有这四个
    "system.fs:write": "写盘",
    "system.network:connect": "联网",
    "system.network:listen": "监听端口",
    "system.process:spawn": "起进程",
}
REQUIRED_MARK = "降级模式证明不了能不能真的 import"   # dry_load.py:49

# ---------------------------------------------------------------- 假脚本自己的约定
REPORT_KEY = "fake"                      # 事件里唯一多出来的顶层键，排在最后
# 试运行子进程环境里的密钥类抽样键（阶段 5）：父环境里的假 key / token 不该传到试运行子进程；没传就是 null
REPORT_ENV_KEYS = ["OPENAI_API_KEY", "ZCODE_OFFICIAL_ENDPOINT_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "NEKO_API_TOKEN"]
ARGS_REDACTED = "<--args 的值已略去>"     # argv 回报里顶替 --args 取值的占位
FAIL_PLUGIN_ADD = "fail-plugin-add"      # 沙箱根里有它：plugin-add 退 2
STOP_NOCONFIRM = "stop-noconfirm"        # 沙箱根里有它：stop 发 ok、不删 sandbox.json
START_FAIL = "start-fail"                # 沙箱根里有它：start 写完 sandbox.json 发 fail、退 2
START_HANG = "start-hang"                # 沙箱根里有它：start 写完 sandbox.json 先睡 START_HANG_SECONDS
START_HANG_SECONDS = 60                  # 同 case.hang:用例没收住时工坊退出收尾会把这棵树收掉
START_PORT_FILE = "fake-port"            # 沙箱根里有它：start 往 sandbox.json 里写这个端口
START_CALLED = "fake-start-called"       # start 一被调就写（内容是进程号）：真脚本没有这一步
RUN_FAIL = "run-fail"                    # 沙箱根里有它：case.marker 照 case.exit10 演退 10（别的入口不看它）
RUN_HANG = "run-hang"                    # 沙箱根里有它：case.marker 照 case.hang 演（没有 run-fail 时才轮到它）
PRIVACY_SENTINEL = "SB-PRIVACY-" + "SENTINEL-4f9c2e7a"
# 一键安装部署（假脚本新增的 doctor / prepare / sync / install）：
#   沙箱根里有 fail-<cmd> 就让这条子命令失败（die 退 2、事件 fail）；有 hang-<cmd> 就先睡 60 秒再继续；
#   每次调用都往 <root>/fake-setup-calls.jsonl 追加一行 {cmd, argv, cwd, env}（env 只记下面这些环境变量，不含别的）。
SETUP_CALLS_FILE = "fake-setup-calls.jsonl"
SETUP_HANG_SECONDS = 60
SETUP_ENV_KEYS = [
    "PYTHONUTF8", "PYTHONIOENCODING", "PYTHONDONTWRITEBYTECODE", "PYTHONPATH", "NEKO_CORPUS_DIR",
    "PIP_PROGRESS_BAR", "PIP_DISABLE_PIP_VERSION_CHECK", "UV_NO_PROGRESS", "GIT_TERMINAL_PROMPT",
    "WB_GIT_STRICT_TLS", "WB_GIT_SSL_BACKEND", "GITHUB_TOKEN", "GH_TOKEN", "OPENAI_API_KEY",
    "HTTP_PROXY", "HTTPS_PROXY",
]
# 「版本更新」用的版本串由常量拼出来：源码里不留第二个版本标记，
# 面板读脚本文本判版本（方案 6.1 第一道检查）时不会被它带偏
RUN_EVENT_SCHEMA_V2 = RUN_EVENT_SCHEMA[:-1] + "2"
FLOOD_LINES = 2500                       # case.flood：7 行事件之后打这么多行噪声
# case.realsample 用的样例值：2026-12-05 真跑时 forge 从 N.E.K.O 源码里读到的（APP_VERSION、SDK_VERSION、两边相同的短提交号）。
# 这些是那一次 clone 的公开事实，不是本机路径
REAL_SAMPLE = {"host_version": "0.9.1", "sdk": "0.1.0", "commit": "d6d9f83"}


# ---------------------------------------------------------------- helpers（照抄）
def load_config(root: Path) -> dict:                       # sandbox.py:55-57
    p = root / CONFIG_FILE
    return json.loads(p.read_text(encoding="utf-8")) if p.is_file() else {}


def save_config(root: Path, data: dict) -> None:           # sandbox.py:59-61（假脚本只写这里用到的两个键）
    (root / CONFIG_FILE).write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def repo_dir(root: Path) -> Path:                          # sandbox.py:64-67
    """沙箱使用的官方源码目录：优先 config 里登记的外部 checkout，否则 root/repo。"""
    cfg = load_config(root)
    return Path(cfg["repo"]) if cfg.get("repo") else (root / "repo")


def toml_section_value(text: str, section: str, key: str) -> str | None:
    """不引 3.11 才有的 toml 标准库，手读某个 [section] 下的标量值（去引号）。照抄 sandbox.py:70-93。"""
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
    """读某个 [section] 下的布尔键；None 表示没写。照抄 sandbox.py:96-105。"""
    value = toml_section_value(text, section, key)
    if value is None:
        return None
    return value.lower() in {"true", "1", "yes", "on"}


# --json 时 stdout 只能有事件行：人读日志改走 stderr（sandbox.py:109-115）
_JSON_MODE = {"on": False}


def log(msg: str) -> None:
    print(f"[sandbox] {msg}", flush=True, file=sys.stderr if _JSON_MODE["on"] else sys.stdout)


# die() 抛的是 SystemExit(码)，消息只落在 stderr；--json 下事件行要带原因，所以从这条侧信道取
_LAST_ERROR = {"msg": ""}


def die(msg: str, code: int = 2):                          # sandbox.py:120-126
    _LAST_ERROR["msg"] = msg
    print(f"[sandbox][ERROR] {msg}", file=sys.stderr, flush=True)
    raise SystemExit(code)


def load_state(root: Path) -> dict:                        # sandbox.py:129-133
    p = root / STATE_FILE
    if not p.is_file():
        die(f"未找到 {p}，请先 start")
    return json.loads(p.read_text(encoding="utf-8"))


def save_state(root: Path, data: dict) -> None:             # sandbox.py:136-137
    (root / STATE_FILE).write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")


def venv_python(root: Path) -> Path:                       # sandbox.py:213-216
    sub = "Scripts" if os.name == "nt" else "bin"
    exe = "python.exe" if os.name == "nt" else "python"
    return root / ".venv" / sub / exe


# ---------------------------------------------------------------- run（事件出口与判定逻辑，照抄）
def _utc_now() -> str:                                     # sandbox.py:1195-1196
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _short(text, n=160):                                   # sandbox.py:1199-1201
    s = str(text or "").replace("\r", " ").replace("\n", " ").strip()
    return s if len(s) <= n else s[:n] + "…"


class _EventLog:
    """--json 的事件出口。emit 照抄 sandbox.py:1217-1252，只多两处：
    schema 可以按步换（case.noise / case.only2 用），以及最后多挂一个 REPORT_KEY。"""

    def __init__(self, enabled: bool):
        self.enabled = bool(enabled)
        self.repro = None
        self.schema = RUN_EVENT_SCHEMA
        self.schema_of = {}
        self.report = {}
        self._first = True
        self.lines = []

    def emit(self, step, status, *, duration_ms=None, http_status=None, attribution=None,
             exit_code=None, log_path=None, detail=None, data=None, repro=False, extra=None):
        carry = self.repro is not None and (repro or self._first or step == "run")
        if self.enabled:
            # 键的先后就是真脚本的先后：schema / ts / step / status，可选键，data，repro
            ev = {"schema": self.schema_of.get(step, self.schema), "ts": _utc_now(),
                  "step": step, "status": status}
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
            # 真脚本没有这一个键：把这次收到的开关名与 PYTHONUTF8 交给测试断言
            report = dict(self.report)
            report.update(extra or {})
            ev[REPORT_KEY] = report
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


def _report(argv) -> dict:
    """把这次收到的 argv 记下来，供测试断言后端到底是怎么调脚本的。

    flags：出现过的开关名（带 = 的只取名字），按出现顺序，不带任何取值。
    argv：去掉 --args 取值之后的 argv。argparse 认缩写，--a、--ar、--args=… 都算 --args
    （sandbox.py:3071 的 default 写法），所以按「-- 后面是不是 args 的开头」认，取值一概不进事件。
    PYTHONUTF8：环境变量的原值，没设是 None（JSON 里是 null）。
    REPORT_ENV_KEYS 里的密钥类变量：同样记原值（没传是 None），给「试运行不把假 key / token 递给子进程」的用例断言。
    """
    flags, redacted, skip = [], [], False
    for tok in argv:
        if skip:                      # 上一个开关是 --args，这一项是它的取值
            skip = False
            redacted.append(ARGS_REDACTED)
            continue
        if not tok.startswith("--"):
            redacted.append(tok)
            continue
        name = tok.split("=", 1)[0]
        flags.append(name)
        redacted.append(tok)
        if len(name) > 2 and "args".startswith(name[2:]):
            if "=" in tok:
                redacted[-1] = name + "=" + ARGS_REDACTED
            else:
                skip = True
    return {"flags": flags, "argv": redacted, "PYTHONUTF8": os.environ.get("PYTHONUTF8"),
            **{k: os.environ.get(k) for k in REPORT_ENV_KEYS}}


def _read_const(path: Path, name: str):                    # sandbox.py:1278-1285
    """从源码里读一个字符串常量，不 import 宿主。"""
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    m = re.search(rf"(?m)^\s*{re.escape(name)}\s*=\s*[\"']([^\"']+)[\"']", text)
    return m.group(1) if m else None


def collect_repro(repo: Path, plugin_id: str, real: bool = False) -> dict:
    """复现信息。同 sandbox.py:1288-1319，只是不问 git：commit 一律 None、same_checkout 一律 False
    （假脚本不起子进程）。宿主版本与 SDK 照真脚本从源码文本里读，假沙箱里没有那两个文件，所以是 None；
    插件版本读沙箱里那份 plugin.toml，plugin-add 之后就有。
    real=True（case.realsample）：按真跑记录里「读得到」的形状给样例值 —— 插件就在宿主那个 checkout 里，
    两边 commit 相同；宿主版本、SDK 也是那一次读到的。路径仍是这个假沙箱自己的。"""
    plugin_dir = repo / "plugin" / "plugins" / plugin_id
    plugin_version = None
    if (plugin_dir / "plugin.toml").is_file():
        plugin_version = toml_section_value(
            (plugin_dir / "plugin.toml").read_text(encoding="utf-8", errors="replace"),
            "plugin", "version")
    if real:
        host_commit = plugin_commit = REAL_SAMPLE["commit"]
        host_version, sdk_version = REAL_SAMPLE["host_version"], REAL_SAMPLE["sdk"]
    else:
        host_commit = None
        plugin_commit = None
        host_version = _read_const(repo / "config" / "application.py", "APP_VERSION")
        sdk_version = _read_const(repo / "plugin" / "sdk" / "shared" / "constants.py", "SDK_VERSION")
    return {
        "host": {
            "name": "N.E.K.O",
            "version": host_version,
            "sdk": sdk_version,
            "commit": host_commit,
            "repo": str(repo),
        },
        "plugin": {
            "id": plugin_id,
            "version": plugin_version,
            "commit": plugin_commit,
            "dir": str(plugin_dir),
            "same_checkout": bool(host_commit and plugin_commit == host_commit),
        },
    }


def guard_risks(report) -> list:                           # sandbox.py:1332-1344
    """从 capability_analysis 的报告里挑出要让人先看一眼的标签（去重保序）。"""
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


# 盲区与扫描状态：照抄 sandbox.py:1347-1597（guard_assessment 与它用的几个小函数）
GUARD_BLIND_LIMIT = 20                                     # sandbox.py:1348
_BLIND_REASON_LABELS = {                                   # sandbox.py:1355-1363
    "non_python": "非 .py 文件",
    "test_source": "测试文件",
    "budget_exceeded": "超出扫描预算",
    "unreadable": "目录不可读",
    "source_unreadable": "源码不可读",
    "source_too_large": "源码过大",
    "analysis_failed": "分析失败",
}
_BLIND_DIR_NAMES = ("vendor", "node_modules", ".venv", "venv")   # sandbox.py:1364


def _blind_item_path(item) -> str:                         # sandbox.py:1367-1376
    if isinstance(item, str):
        return item.strip()
    if isinstance(item, dict):
        for key in ("path", "file", "relpath", "rel_path", "file_path", "filepath", "name", "source"):
            val = item.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return ""


def _blind_item_reason(item) -> str:                       # sandbox.py:1379-1386
    if isinstance(item, dict):
        for key in ("reason", "code"):
            val = item.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return ""


def _blind_item_omitted(item) -> int:                      # sandbox.py:1389-1395
    if isinstance(item, dict):
        n = item.get("omitted")
        if isinstance(n, int) and not isinstance(n, bool) and n > 0:
            return n
    return 0


def _blind_path_text(raw: str) -> str:                     # sandbox.py:1398-1402
    p = str(raw or "").replace("\\", "/").strip()
    while p.startswith("./"):
        p = p[2:]
    return _short(p, 200)


def _blind_label(raw: str, kind: str, reason: str = "") -> str:   # sandbox.py:1405-1422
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


def _guard_blind_list(report, key: str, limit: int = GUARD_BLIND_LIMIT) -> dict:   # sandbox.py:1425-1469
    raw = report.get(key) if isinstance(report, dict) else None
    rows = []
    notes_raw = []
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


def _scan_warning_codes(report) -> list:                   # sandbox.py:1472-1481
    raw = report.get("warnings") if isinstance(report, dict) else None
    codes = []
    if isinstance(raw, (list, tuple)):
        for item in raw:
            code = item.get("code") if isinstance(item, dict) else item
            if isinstance(code, str) and code.strip() and code.strip() not in codes:
                codes.append(code.strip())
    return codes


def _scan_status_error(report) -> str:                     # sandbox.py:1484-1501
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


def guard_assessment(report, scan_err=None):               # sandbox.py:1504-1583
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


def _guard_blind_hint(data: dict) -> str:                  # sandbox.py:1586-1596
    bs = data.get("blind_spots") if isinstance(data, dict) else None
    if not isinstance(bs, dict):
        return ""
    total = int(bs.get("blind_spot_files_count") or 0) + int(bs.get("not_analyzed_count") or 0)
    if not total:
        return ""
    labels = "、".join(bs.get("labels") or [])
    tail = f"（{labels}）" if labels else ""
    return f"；另有 {total} 个文件在盲区/未分析{tail}，扫描结论只覆盖已分析部分"


def classify_run_failure(record, *, log_tail: str = "") -> tuple:
    """把一次没成功的 run 归到五类之一，返回 (归因, 原因标签)。照抄 sandbox.py:1384-1407。"""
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


def _err_brief(body, n=200) -> str:                        # sandbox.py:1410-1416
    if isinstance(body, dict):
        detail = body.get("detail") or body.get("error") or body.get("message")
        if isinstance(detail, dict):
            detail = detail.get("detail") or detail.get("message") or detail
        return _short(f"{body.get('error_code') or ''} {detail or body}".strip(), n)
    return _short(body, n)


def export_summary(items, limit: int = 8) -> dict:         # sandbox.py:1419-1440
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
                detail="", canceled=False):                # sandbox.py:1443-1447
    return {"exit": int(exit_code), "attribution": attribution, "reason": reason,
            "http": dict(http_seen), "record": record or {}, "items": items or [],
            "detail": detail, "canceled": bool(canceled)}


def run_over_http(*, port: int, plugin_id: str, entry: str, run_args=None, timeout: float = 60.0,
                  http, now, sleep, poll: float = 0.5, cancel_wait: float = 5.0):
    """POST /runs → 轮询 GET /runs/{id} → GET /runs/{id}/export；超时就 cancel 再收手。

    逻辑照抄 sandbox.py:1450-1545，与真脚本只差一处：http / now / sleep 没有默认值，必须显式传入。
    真脚本默认打 127.0.0.1；这里从结构上就发不出请求。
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
                          cancel_wait=5.0):                # sandbox.py:1548-1570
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


# ---------------------------------------------------------------- 替身：宿主与时钟
def _fake_clock():
    """替身时钟：只在替身 sleep 里往前走。run_over_http 的轮询与超时于是瞬间走完，
    走的还是真脚本那套判断（到点 → POST cancel → 再等 cancel_wait 秒）。"""
    t = [1000.0]
    return (lambda: t[0]), (lambda s: t.__setitem__(0, t[0] + s))


def _scripted_http(plan):
    """替身宿主：按 (方法, 路径) 回放 [(状态码, 返回体), …]，取完重复最后一条；没登记的一律 404。
    形状同 sandbox.py:2139-2187 的自检假宿主，只是不起服务、不发请求。"""
    idx = {}

    def http(port, method, path, payload=None, timeout=10.0):
        key = (method, path.split("?")[0])
        seq = plan.get(key)
        if not seq:
            return 404, {"detail": "Not Found"}
        i = idx.get(key, 0)
        idx[key] = i + 1
        return seq[min(i, len(seq) - 1)]
    return http


# 宿主的 RunRecord（同 sandbox.py:2211-2213 的自检夹具）。事件只读得到 status / error / run_id。
def _record(status, run_id="run_demo_0001", error=None):
    rec = {"run_id": run_id, "plugin_id": "demo_plugin", "entry_id": "hello",
           "status": status, "created_at": 0.0, "updated_at": 0.0, "result_refs": ["e1"]}
    if error is not None:
        rec["error"] = error
    return rec


def _json_item(payload, label="trigger_response"):         # 同 sandbox.py:2214-2216
    return {"export_item_id": "e1", "run_id": "run_demo_0001", "type": "json",
            "category": "system", "created_at": 0.0, "label": label, "json": payload}


def _text_item(text, label="stdout"):
    return {"export_item_id": "e1", "run_id": "run_demo_0001", "type": "text",
            "category": "system", "created_at": 0.0, "label": label, "text": text}


CREATE_OK = (200, {"run_id": "run_demo_0001", "status": "queued"})


def _plan(create=CREATE_OK, record=None, export=None, cancel=None):
    """一份回放剧本：建 run → 轮询 → 取 export（→ 超时后的 cancel）。没给的那一步由替身宿主回 404。"""
    plan = {}
    if create is not None:
        plan[("POST", "/runs")] = [create]
    if record is not None:
        plan[("GET", "/runs/run_demo_0001")] = list(record)
    if export is not None:
        plan[("GET", "/runs/run_demo_0001/export")] = [export]
    if cancel is not None:
        plan[("POST", "/runs/run_demo_0001/cancel")] = [cancel]
    return plan


def _ok_with(result):
    """跑通：建 run → running → succeeded，export 里一条 trigger_response。"""
    return _plan(record=[(200, _record("running")), (200, _record("succeeded"))],
                 export=(200, {"items": [_json_item(result)], "next_after": None}))


def _plan_export_many(n, result):
    """跑通，但 export 里有 n 条（第一条是 trigger_response，其余是 stdout 段）：
    事件里的摘要有上限（sandbox.py:1423 最多 8 行），count 才是真实条数。"""
    items = [_json_item(result)] + [_text_item(f"第 {i} 段输出", label=f"stdout-{i}") for i in range(1, n)]
    return _plan(record=[(200, _record("running")), (200, _record("succeeded"))],
                 export=(200, {"items": items, "next_after": None}))


def _entry_error(code, message):
    """入口在宿主里失败：建 run 成功、终态 failed，export 里带回同一个错误（sandbox.py:2240-2248）。"""
    err = {"code": code, "message": message}
    return _plan(record=[(200, _record("failed", error=err))],
                 export=(200, {"items": [_json_item({"success": False, "error": err})],
                               "next_after": None}))


def _not_ready(args):
    """已登记但没在跑（宿主 0.9.1，plugin/runs/trigger_service.py:248-262）：POST /runs 照样建 run，终态 failed、
    错误码 NOT_READY（plugin/runs/manager.py:753-796）；export 里那条 trigger_response 就是宿主的失败应答
    （plugin/core/responses.py:64-143）。forge 的 classify_run_failure 把 NOT_READY 归 sandbox，所以退 13。"""
    hint = {"hint": f"Start the plugin via POST /plugin/{args.plugin}/start", "running_plugins": []}
    message = f"Plugin '{args.plugin}' is registered but not running"
    envelope = {"success": False, "code": 503, "data": None, "message": "",
                "error": {"code": "NOT_READY", "message": message, "details": hint, "retriable": True},
                "time": "2026-12-05T15:49:17.066577Z", "trace_id": "00000000-0000-4000-8000-000000000001"}
    return _plan(record=[(200, _record("failed", error={"code": "NOT_READY", "message": message, "details": hint}))],
                 export=(200, {"items": [_json_item(envelope)], "next_after": None}))


# dry_load 的 stdout 样子（dry_load.py:471-494 的 _print）；{plugin_dir} 用的时候换成真路径
_DRY_LINES = ["dry_load：插件目录 {plugin_dir}",
              "清单：id=demo_ok entry=plugin.plugins.demo_ok:DemoOkPlugin type=plugin auto_start=true"]
DRY_OK = "\n".join([_DRY_LINES[0], "模式：real-import", _DRY_LINES[1],
                    "真装载输出尾巴：FORGE-RESULT {\"module_file\": \"\", \"symbol_found\": true, "
                    "\"symbol_type\": \"type\", \"is_class\": true}", "结论：通过"])
DRY_AST = "\n".join([_DRY_LINES[0],
                     "模式：ast-fallback（%s）｜降级原因：%s"
                     % (REQUIRED_MARK, "FORGE-HOST-UNAVAILABLE ModuleNotFoundError No module named 'plugin'"),
                     _DRY_LINES[1], "结论：降级通过"])
# 末 6 行进 detail，forge 先截在 400 字再加「…」（sandbox.py:1838-1839）。这 6 行是真跑记录 02-demo_broken 的原文
# （两条问题见 dry_load.py:186-187、:226），只用 {plugin_dir} 换插件目录：去掉路径是 327 个字，真跑的插件目录 97 个字、
# 合计 424，被截后正好 407 个字，截在第二个问题的「plugin.plugins.demo_bro…」。和真 forge 一样，截不截看插件目录够不够长：
# 不足 74 个字（合计不超过 400）就不截、detail 是全文 —— 所以端到端用例 24 用很长的目录名保证一定被截。
# 这里不能出现 ModuleNotFoundError，否则退出码是 11 不是 10。
DRY_FAIL = "\n".join([_DRY_LINES[0],
                      "模式：ast-fallback（%s）" % REQUIRED_MARK,
                      "清单：id=demo_broken entry=plugin.plugins.demo_broken:GhostPlugin type=plugin auto_start=None",
                      "  [问题] 没写 [plugin_runtime] auto_start：上游按 false 处理（plugin/core/registry.py:1293），"
                      "插件会被注册但不会 autostart",
                      "  [问题] 入口符号 GhostPlugin 不在 plugin.plugins.demo_broken 的顶层定义里",
                      "结论：发现问题 2 处"])

# 宿主没起来时服务日志的末段；只有最后一行进 detail（sandbox.py:1882-1887）。
HOST_DEAD_LOG = "\n".join([
    "INFO:     Will watch for changes in this directory",
    "INFO:     Uvicorn running on http://127.0.0.1:43117 (Press CTRL+C to quit)",
    "Traceback (most recent call last):",
    '  File ".../plugin/user_plugin_server.py", line 81, in <module>',
    "    from plugin.core.host import build_plugin_server_app",
    "ImportError: cannot import name 'build_plugin_server_app' from 'plugin.core.host'",
])

# 扫描报告里声明了写盘、代码里联网（同 sandbox.py:2315-2320 的自检）→ 标签「写盘」「联网」。
# 新 forge 只有 status=completed 才算扫完了（partial / unavailable / 缺失都按「扫不了」处理）。
RISK_REPORT = {"status": "completed", "warnings": [], "permissions": {
    "system.fs:write": {"declared": "user"},
    "system.network:connect": {"findings": [{"file": "__init__.py", "line": 12}]},
}, "blind_spot_files": [], "not_analyzed": [], "files_analyzed": 3}
SCAN_OK = ({"status": "completed", "warnings": [], "permissions": {},
            "blind_spot_files": [], "not_analyzed": [], "files_analyzed": 3}, None)
# 带盲区的报告（case.exit20blind / case.exit0blind）：vendor/、非 .py 文件、测试文件、盲区文件各列出来
BLIND_NOT_ANALYZED = [
    {"type": "dir", "file": "vendor/lib", "reason": "vendor"},
    {"type": "file", "file": "assets/logo.png", "reason": "non_python"},
    {"type": "file", "file": "tests/test_x.py", "reason": "test_source"},
]
BLIND_FILES = [{"file": "main.py", "count": 2, "types": ["dynamic_import"], "high_risk": True}]
BLIND_REPORT = {"status": "completed", "warnings": [],
                "permissions": {"system.fs:write": {"declared": "user"}},
                "blind_spot_files": BLIND_FILES, "not_analyzed": BLIND_NOT_ANALYZED,
                "files_analyzed": 3}
BLIND_OK_REPORT = {"status": "completed", "warnings": [], "permissions": {},
                   "blind_spot_files": BLIND_FILES, "not_analyzed": BLIND_NOT_ANALYZED,
                   "files_analyzed": 3}
# 扫描未完成（status=partial）：预算耗尽 + 有省略行（omitted: 5），已扫描部分发现「联网」
PARTIAL_REPORT = {"status": "partial",
                  "warnings": [{"code": "budget_exceeded"}, {"code": "source_too_large"}],
                  "permissions": {"system.network:connect": {"findings": [{"file": "__init__.py", "line": 3}]}},
                  "blind_spot_files": [],
                  "not_analyzed": [{"file": "vendor/lib", "reason": "vendor"},
                                   {"reason": "non_python", "file": None, "omitted": 5}],
                  "files_analyzed": 2}
# 扫描不可用（status=unavailable）：没有可分析的 .py 源码
UNAVAILABLE_REPORT = {"status": "unavailable", "warnings": [], "permissions": {},
                      "blind_spot_files": [], "not_analyzed": [], "files_analyzed": 0}

# 行为守卫用（方案 7.10）：宿主的报错原文里带 HTML，面板必须当纯文本显示。
# 一行以内、不到 200 字：_err_brief 会把 \r \n 压成空格、把超出的部分截掉。
XSS_TEXT = ("<img src=x onerror=alert(1)> <b>加粗</b>"
            "</pre><script>window.__sbXss=1</script>")

_S00 = {"plan": _ok_with({"success": True, "data": {"echo": 1}})}


def _case(**over):
    """以跑通（S00）为底，按入口 id 覆盖几项。"""
    case = dict(_S00)
    case.update(over)
    return case


# 入口 id → 剧本。事件不是手写的：cmd_run 那套照抄的流程按这几项算出来。
CASES = {
    "case.exit0": _case(),                                             # S00
    "case.exit10": _case(plan=_entry_error("PLUGIN_ERROR", "boom")),   # S10
    # 二期复现包的用例:报错原文里回显这次收到的入口参数(插件把参数打印进自己的报错,是常有的事)
    "case.detailecho": _case(plan=_entry_error("PLUGIN_ERROR", "boom"), detail_echo=True),
    # 报错原文里原样拼着第一个参数值（多行文本，不带引号）
    "case.detailraw": _case(plan=_entry_error("PLUGIN_ERROR", "boom"), detail_raw=True),
    # 原因标签里带着这次收到的入口参数(宿主回的 error.code 是插件自己定的,forge 转成大写后当标签用):运行历史记摘要之前要过换参数值。
    # reason_echo="part" 的那个:标签只是参数值中间的一段(换不掉的半截)
    "case.reasonecho": _case(plan=_entry_error("PLUGIN_ERROR", "boom"), reason_echo="whole"),
    "case.reasonpart": _case(plan=_entry_error("PLUGIN_ERROR", "boom"), reason_echo="part"),
    # 宿主回的报错很长：forge 先把它截在 200 字再加「…」（sandbox.py:1545 的 _err_brief），事件里的说明正好是「run 状态 failed：」加 201 个字
    "case.brief200": _case(plan=_entry_error("PLUGIN_ERROR", "宿主回的报错很长。" * 40)),
    "case.exit10dry": _case(dry_rc=1, dry_out=DRY_FAIL),               # S10b
    "case.exit11": _case(plan=_entry_error("DEPENDENCY_MISSING", "No module named 'numpy'")),   # S11
    "case.exit12": _case(plan=_entry_error(                             # S12
        "PLUGIN_PERMISSION_DENIED", "plugin 'demo_plugin' has no permission 'system.fs:write'")),
    "case.exit13": _case(repo_ok=False),                               # S13
    "case.exit13auth": _case(plan=_plan(create=(403, {                 # S13b
        "error_code": "csrf_validation_failed", "csrf_failure": "origin",
        "detail": "Request could not be verified"}))),
    "case.exit13nohost": _case(host_log_tail=HOST_DEAD_LOG),           # S13c
    "case.exit10notrunning": _case(plugin_state=None),                 # S10c:服务起来了,插件在宿主里没列出
    "case.exit13notrunning": _case(plugin_state={"status": "stopped"}, plan=_not_ready),   # S13d:登记了但没在跑,宿主回 NOT_READY
    "case.realsample": _case(real_repro=True),                         # repro 是真跑记录里「读得到」的形状
    "case.export12": _case(plan=_plan_export_many(12, {"success": True, "data": {"echo": 1}})),   # export 12 条,摘要只带 8 行
    "case.blankline": _case(raw={"prepare": ["", ""]}),                # stdout 里夹空行:后端给空行也编号
    "case.exit14": _case(plan=_plan(create=(404, {"detail": "Not Found"}))),   # S14
    "case.exit16": _case(plan=_plan(record=[(200, _record("running"))],          # S16
                                    cancel=(200, _record("cancel_requested")))),
    "case.exit16host": _case(plan=_plan(                                # S16b
        record=[(200, _record("timeout", error={"code": "TIMEOUT",
                                                "message": "entry 'hello' did not finish within 30s"}))],
        export=(200, {"items": [_text_item("处理到第 3 步，还没返回")], "next_after": None}))),
    "case.exit20": _case(scan=(RISK_REPORT, None)),                    # S20
    "case.exit20noscan": _case(scan=(None,                             # S20b
        "能力扫描退出码 1：ModuleNotFoundError No module named 'plugin'")),
    "case.exit20blind": _case(scan=(BLIND_REPORT, None)),              # 有风险 + 有盲区,等人确认
    "case.exit20partial": _case(scan=(PARTIAL_REPORT, None)),          # status=partial,扫描未完成
    "case.exit20unavail": _case(scan=(UNAVAILABLE_REPORT, None)),      # status=unavailable,扫描不可用
    "case.exit0blind": _case(scan=(BLIND_OK_REPORT, None)),            # 跑通,guard ok 但有盲区
    "case.ast": _case(dry_out=DRY_AST),
    "case.noise": _case(schema_of={"install": RUN_EVENT_SCHEMA_V2},    # S30 + S31
                        raw={"prepare": ["Cloning into 'x'..."], "install": ["{not json"]}),
    "case.only2": _case(schema=RUN_EVENT_SCHEMA_V2),                   # S43
    "case.flood": _case(flood=FLOOD_LINES),                            # S47
    "case.xss": _case(plan=_entry_error("PLUGIN_ERROR", XSS_TEXT)),
    "case.privacy": _case(plan=_ok_with({"success": True, "data": {"note": PRIVACY_SENTINEL}})),
    # 二期截图探针用(tools/probes/sandbox-shot.mjs):同一个入口按沙箱根里的 run-fail / run-hang 选结局,挑法在 cmd_run 里。
    # 没有标记时同 case.privacy(跑通,export.result 里有隐私哨兵):复现包的截图核「export 不进包」才有东西可核
    "case.marker": _case(plan=_ok_with({"success": True, "data": {"note": PRIVACY_SENTINEL}})),
    "case.emoji": _case(plan=_ok_with({"success": True, "data": {"text": "你好，世界 🌍", "mood": "🐱"}})),
    "case.echoargs": _case(echo_args=True),
    # guard 排在 dry_load 之前（新 forge）：停在 guard 扫描之前就是打完 guard 之前那一行（install）睡
    "case.hang": _case(pause=("guard", 60.0)),
    # 阶段 5:起一个长命子进程（照 forge 起宿主那样是父进程的子进程），把两个 pid 写进 fake-tree.json 后挂着；
    # 给「工坊收到 SIGINT / SIGTERM 时收掉整棵进程树」的用例
    "case.tree": _case(pause=("guard", 60.0), tree=True),
    "case.slow": _case(pause=("guard", 3.0)),
    # 总结事件发出去了、进程不马上退:面板的「停止」落在这段里时,结果卡是这一次的结果,进程却是被结束的
    "case.exit0hang": _case(pause_final=60.0),
    # 带 --yes 才停,而且停在 guard 扫描之前:确认之后重跑的那一次被停掉,扫描结果还是上一轮确认时列的那些
    "case.exit20hang": _case(scan=(RISK_REPORT, None), pause_yes=("install", 60.0)),
    "case.empty": _case(crash=True),                                   # S36
    # 前 6 步都发 ok(第 6 步那条带 log_path),之后一条事件都不发、退 2,没有总结事件(S35b):事件流没走完
    "case.break6": _case(break_after_start=True),
}
# 表里没有的入口 id 一律按它走
DEFAULT_CASE = "case.exit0"


# ---------------------------------------------------------------- commands
def resolve_plugin_entry(plugins_dir, pid):
    """返回 (真实条目名, 冲突说明)。同 sandbox.py:497-527，去掉了自检用的注入接缝。"""
    try:
        listed = os.listdir(plugins_dir)
    except OSError:
        return pid, None
    for name in listed:
        if name != pid and name.lower() == pid.lower():
            have = os.path.join(plugins_dir, name)
            want = os.path.join(plugins_dir, pid)
            if not os.path.isdir(want):
                continue
            try:
                folded = os.path.samefile(have, want)
            except OSError:
                # 探测不动就按折叠算：宁可拒装，也不许把别人的工作内容删掉
                folded = True
            if folded:
                return name, ("目录里已有「%s」，与请求的「%s」只差大小写；"
                              "这台机器的文件系统把它们当同一个目录" % (name, pid))
    return pid, None


def _refuse_outside(root: Path, target: Path) -> None:
    """假脚本只写沙箱根以内。config.json 的 repo 指到外面时真脚本会照写（外部模式），
    这里拒绝：不替测试往别的地方复制。"""
    a = os.path.normcase(os.path.realpath(root))
    b = os.path.normcase(os.path.realpath(target))
    if a != b and not b.startswith(a.rstrip(os.sep) + os.sep):
        die(f"{target} 在沙箱根 {root} 之外：假脚本只写沙箱根以内，"
            f"不往 config.json 登记的外部目录复制")


def _setup_env_report() -> dict:
    return {k: os.environ.get(k) for k in SETUP_ENV_KEYS}


def _setup_record_call(root: Path, cmd: str) -> None:
    """把这次调用的 argv / cwd / 抽样环境追加到 <root>/fake-setup-calls.jsonl，给用例断言后端到底怎么调脚本的。"""
    try:
        root.mkdir(parents=True, exist_ok=True)
        rec = {"cmd": cmd, "argv": list(sys.argv[1:]), "cwd": os.getcwd(), "env": _setup_env_report()}
        with (root / SETUP_CALLS_FILE).open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except OSError:
        pass


def _setup_hang(root: Path, cmd: str) -> None:
    if (root / f"hang-{cmd}").is_file():
        log(f"{cmd} 挂着（沙箱根里有 hang-{cmd} 标记）")
        time.sleep(SETUP_HANG_SECONDS)


def _setup_fail(root: Path, cmd: str) -> None:
    if (root / f"fail-{cmd}-long").is_file():
        # 说明超过 500 字:emit 照 forge 的 _short(detail, 500) 截在 500 字 +「…」,后面的内容事件里就没有了
        # (前 500 字之后还有「TAIL_500_后面还有内容」;给「说明被截到 500 字」的注意句用)
        die(f"{cmd} 失败（沙箱根里有 fail-{cmd}-long 标记，是测试让它失败的）；" + "长" * 600 + " TAIL_500_后面还有内容")
    if (root / f"fail-{cmd}").is_file():
        die(f"{cmd} 失败（沙箱根里有 fail-{cmd} 标记，是测试让它失败的）")


def cmd_doctor(args):
    """演 doctor：打印检查表（--json 时改走 stderr），写调用记录；fail-doctor 退 2，hang-doctor 先睡 60 秒。"""
    root = Path(args.root).expanduser().resolve() if args.root else None
    if root is not None:
        _setup_record_call(root, "doctor")
        _setup_hang(root, "doctor")
    print(f"  [OK ] python: {sys.version.split()[0]}")
    print("  [OK ] git: fake-git")
    print("  [WARN] uv（可选，官方推荐）: 未安装，将回退 pip")
    if root is not None:
        _setup_fail(root, "doctor")


def cmd_prepare(args):
    """演 prepare：外部模式写 {repo, mode:external}；克隆模式建一份假仓库（plugin/user_plugin_server.py、requirements.txt、.git）再写 config.json。"""
    root = Path(args.root).expanduser().resolve()
    _setup_record_call(root, "prepare")
    root.mkdir(parents=True, exist_ok=True)
    for d in ("state", "logs", "plugins"):
        (root / d).mkdir(exist_ok=True)
    _setup_hang(root, "prepare")
    _setup_fail(root, "prepare")
    entry_rel = Path("plugin") / "user_plugin_server.py"
    if args.repo:
        repo = Path(args.repo).expanduser().resolve()
        if not (repo / entry_rel).is_file():
            die(f"{repo} 下没有 {entry_rel}，不是 N.E.K.O 源码目录")
        save_config(root, {"repo": str(repo), "mode": "external"})
        log(f"已挂载外部源码: {repo}")
        log(f"当前 HEAD: fake（假脚本不执行 git）")
        return
    repo = root / "repo"
    if (repo / entry_rel).is_file():
        save_config(root, {"repo": str(repo), "mode": "cloned"})
        log(f"仓库已存在，跳过克隆: {repo}")
        return
    if repo.exists():
        die(f"{repo} 已存在但不是有效仓库，请先清理")
    (repo / "plugin").mkdir(parents=True, exist_ok=True)
    (repo / entry_rel).write_text("# fake N.E.K.O user_plugin_server.py\n", encoding="utf-8")
    (repo / "requirements.txt").write_text("# fake requirements (no network)\n", encoding="utf-8")
    (repo / ".git").mkdir(exist_ok=True)
    save_config(root, {"repo": str(repo), "mode": "cloned"})
    log(f"克隆(fake) {repo}")
    log(f"沙箱根目录: {root}")


def cmd_sync(args):
    """演 sync：只校验 .git 与 requirements，不执行 git；--hard 照收、写进调用记录，不执行。"""
    root = Path(args.root).expanduser().resolve()
    _setup_record_call(root, "sync")
    repo = repo_dir(root)
    if not (repo / ".git").is_dir():
        die(f"{repo} 不是 git 仓库，无法同步（用 --repo 指向有效 checkout）")
    _setup_hang(root, "sync")
    _setup_fail(root, "sync")
    log(f"已是最新（fake sync：--hard={'1' if args.hard else '0'}，不执行 git）")


def cmd_install(args):
    """演 install：校验 config 与 requirements，建一个 .venv 解释器占位文件；不联网、不执行 pip/uv。"""
    root = Path(args.root).expanduser().resolve()
    _setup_record_call(root, "install")
    repo = repo_dir(root)
    if not (repo / "requirements.txt").is_file():
        die("仓库不完整，先 prepare")
    _setup_hang(root, "install")
    _setup_fail(root, "install")
    py = venv_python(root)
    py.parent.mkdir(parents=True, exist_ok=True)
    py.write_text("fake venv python\n", encoding="utf-8")
    log("依赖安装完成（fake install，未联网）")


def cmd_plugin_add(args):
    """真的把 --src 复制进沙箱。同 sandbox.py:419-468，少了软链那一支（--link 照收，但一律复制）。"""
    root = Path(args.root).expanduser().resolve()
    src = Path(args.src).expanduser().resolve()
    if (root / FAIL_PLUGIN_ADD).is_file():
        die(f"{src} 下没有 plugin.toml，不是合法插件目录"
            f"（沙箱根里有 {FAIL_PLUGIN_ADD} 标记，是测试让它失败的）")
    repo = repo_dir(root)
    _refuse_outside(root, repo)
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
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(src, dest, ignore=shutil.ignore_patterns(".git", "__pycache__", "*.pyc"))
    log(f"已复制 {src} -> {dest}")
    log(f"插件 id = {pid}")

    # 没写 [plugin_runtime] auto_start 时上游默认 false：插件会被扫描到，但永远不会 autostart。
    auto_start = toml_section_flag(text, "plugin_runtime", "auto_start")
    if auto_start:
        log("[OK] plugin.toml 声明 [plugin_runtime] auto_start = true，会随服务 autostart")
    elif auto_start is None:
        log("[WARN] plugin.toml 没有 [plugin_runtime] auto_start，上游默认按 false 处理 —— "
            "插件会被注册但不会被 autostart；要验 autostart 就在插件里显式写 auto_start = true")
    else:
        log("[WARN] plugin.toml 显式写了 [plugin_runtime] auto_start = false —— "
            "插件会被注册但不会被 autostart；只能走 /plugin/<id>/start 手动拉起")


def cmd_start(args):
    """演 start 的结局，但不起宿主、不等 /health、不挑端口（二期，面板「服务状态」的启动、重启会调）。

    先后照真脚本的 cmd_start（sandbox.py:748-780）：
      1. 往沙箱根写 START_CALLED（自己的进程号）。真脚本没有这一步：测试靠它核「面板没自己调过 start」。
      2. 没有 config.json 就 die（真脚本是找不到 plugin/user_plugin_server.py 时 die，「先 prepare」）。
         面板自己按 config.json 判、先于起进程，这里只是兜底。
      3. 写 sandbox.json，七个键同真脚本（sandbox.py:768-770）：pid 写自己的，端口读 START_PORT_FILE 里的整数、
         读不出就写 DEFAULT_PORT（真脚本是挑一个空着的端口），日志路径只拼出来、不建文件。
      4. 沙箱根里有 START_FAIL：演「等不到 /health」——状态文件照写、die 退 2、状态文件不删（sandbox.py:774-776）。
         有 START_HANG：先睡 START_HANG_SECONDS 再发 ok（给时限、互斥、按 PID 停止用）。其余直接发 ok。
    """
    root = Path(args.root).expanduser().resolve()
    (root / START_CALLED).write_text(str(os.getpid()), encoding="utf-8")
    repo = repo_dir(root)
    if not (root / CONFIG_FILE).is_file():
        die(f"找不到 {repo / 'plugin' / 'user_plugin_server.py'}，先 prepare")
    port = DEFAULT_PORT
    port_file = root / START_PORT_FILE
    if port_file.is_file():
        try:
            port = int(port_file.read_text(encoding="utf-8").strip())
        except ValueError:
            port = DEFAULT_PORT
    log_file = root / "logs" / f"server-{time.strftime('%Y%m%d-%H%M%S')}.log"
    log(f"启动插件服务器  port={port}  log={log_file}")
    save_state(root, {"pid": os.getpid(), "port": port, "root": str(root),
                      "repo": str(repo), "log": str(log_file), "mode": "start",
                      "started_at": time.strftime("%Y-%m-%d %H:%M:%S")})
    if (root / START_FAIL).is_file():
        die(f"{args.timeout}s 内 /health 未就绪，见 {log_file}")
    if (root / START_HANG).is_file():
        time.sleep(START_HANG_SECONDS)
    log(f"就绪  http://127.0.0.1:{port}/health")
    log(f"pid={os.getpid()}（用 stop 停止）")


def cmd_stop(args):
    """演 stop 的几种结局，但从不查进程、从不杀进程。

    读状态文件、校验 pid 照抄 sandbox.py:1047-1063，坏 pid 的报错原文就是方案 S39 那条 detail。
    过了校验，真脚本会去读进程命令行再动手；这里只有两种结局：
      - 沙箱根里有 stop-noconfirm：发 ok、退 0、状态文件留着。真脚本没确认退出时就是这样
        （sandbox.py:1078-1087：只往 stderr 写一句，照样退 0）。
      - 其余：按「进程已不存在」走（sandbox.py:1088-1090），只清状态文件。
    """
    root = Path(args.root).expanduser().resolve()
    st = load_state(root)
    pid = st.get("pid")
    if not pid:
        die("状态文件里没有 pid")
    if isinstance(pid, bool) or not isinstance(pid, (int, str)):
        die("状态文件里的 pid 类型不对（%r）。先核对端口归属，再手工删 %s" % (pid, STATE_FILE))
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        die("状态文件里的 pid 不是数字（%r）。先核对端口归属，再手工删 %s" % (pid, STATE_FILE))
    if pid <= 0:
        die("状态文件里的 pid 不合法（%d）。先核对端口归属，再手工删 %s" % (pid, STATE_FILE))
    state_file = root / STATE_FILE
    if (root / STOP_NOCONFIRM).is_file():
        nxt = ("POSIX 带 --force 重跑会补发 SIGKILL；Windows 的 taskkill 已经是强杀，"
               "重跑只是再发一次同样的命令，得去系统里查这个 pid 为什么不退"
               if os.name != "nt" else
               "Windows 这条腿已经是 taskkill /T /F；它还不退就去看该 pid 的归属，"
               "--force 在这边不改变行为")
        log(f"pid={pid} 没确认退出（它可能抓住了 SIGTERM 又没收尾，也可能不归本机用户）。"
            "状态文件留着，端口大概率还被它占着。" + nxt)
        return None
    state_file.unlink(missing_ok=True)
    log(f"pid={pid} 的进程已不存在（服务已退出或中途崩了），只清理状态文件")


def cmd_run(args):
    """按入口 id 选剧本，把七步事件演一遍。骨架照抄 sandbox.py:1731-1948，
    每一步「真去做」的那一下换成剧本；发事件的语句原样不动。"""
    root = Path(args.root).expanduser().resolve()
    repo = repo_dir(root)
    py = Path(args.python).expanduser() if args.python else venv_python(root)
    if not py.is_file():
        py = Path(sys.executable)
    _JSON_MODE["on"] = bool(args.json)
    ev = _EventLog(_JSON_MODE["on"])
    ev.report = _report(sys.argv[1:])
    case = CASES.get(args.entry, CASES[DEFAULT_CASE])
    if args.entry == "case.marker":
        # case.marker：结局另看沙箱根里的两个标记（见文件头「标记文件」），先算 run-fail
        if (root / RUN_FAIL).is_file():
            case = _case(plan=_entry_error("PLUGIN_ERROR", "boom"))
        elif (root / RUN_HANG).is_file():
            case = _case(pause=("guard", 60.0))
    ev.schema = case.get("schema", RUN_EVENT_SCHEMA)
    ev.schema_of = case.get("schema_of", {})
    if case.get("crash"):
        # 对应 sandbox.py 没接住的 Python 异常：traceback 进 stderr、退 1、stdout 一行都没有
        raise RuntimeError("case.empty：模拟 sandbox.py 里没被接住的异常")
    ev.repro = collect_repro(repo, args.plugin, case.get("real_repro", False))
    if case.get("tree"):
        # 阶段 5：起一个长命子进程（假沙箱不起真宿主，只起一个子进程），父进程与子进程的 pid 写进 <ROOT>/fake-tree.json
        tree_child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(25)"],
                                      stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        (root / "fake-tree.json").write_text(
            json.dumps({"parent": os.getpid(), "child": tree_child.pid}), encoding="utf-8")
    t_all = time.monotonic()

    def after(name):
        """一步的事件发完之后：停一会儿（「运行中」画面、按 PID 停止），或往 stdout 夹脏行。
        pause_yes 只在带 --yes 时生效（case.exit20hang：确认之后重跑、扫描之前被停掉）。"""
        pause = case.get("pause_yes") if args.yes else case.get("pause")
        if pause and pause[0] == name:
            time.sleep(pause[1])
        if ev.enabled:
            for line in case.get("raw", {}).get(name, []):
                print(line, flush=True)

    def step(name, fn, *, attribution="sandbox", detail=""):
        """跑一步、发一条事件；die() 的退出码照原样往上抛，事件里带归因。照抄 sandbox.py:1748-1766。"""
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
        after(name)
        return out

    # 1) doctor。git / uv / 解释器照实查（同 sandbox.py:1769-1779）；repo_ok 由剧本定——
    #    假沙箱里没有 N.E.K.O 源码，照实查永远是 False，每个剧本都会停在这一步。
    def _doctor():
        return {"python": sys.version.split()[0],
                "python_ok": sys.version_info >= (3, 10),
                "git": shutil.which("git"),
                "uv": shutil.which("uv"),
                "interpreter": str(py),
                "venv": py != Path(sys.executable),
                "repo": str(repo),
                "repo_ok": case.get("repo_ok", True)}

    doctor = step("doctor", _doctor)
    if not doctor.get("repo_ok"):
        ev.emit("run", "fail", attribution="sandbox", exit_code=EXIT_ATTRIBUTION["sandbox"],
                detail=f"{repo} 下没有 plugin/user_plugin_server.py，先 prepare",
                duration_ms=(time.monotonic() - t_all) * 1000)
        return EXIT_ATTRIBUTION["sandbox"]

    plugin_dir = repo / "plugin" / "plugins" / args.plugin

    # 2) prepare。真脚本在这里建 runs / runwork 目录、确认插件在位，不在位就退 13
    #    （sandbox.py:1790-1803）。假脚本不写盘、不查在不在，所以这一步只会过。
    def _prepare():
        return {"plugin_dir": str(plugin_dir), "runs_dir": str(root / "runs")}

    step("prepare", _prepare)

    # 3) install。真脚本用目标解释器 import fastapi, uvicorn（sandbox.py:1805-1823）；
    #    这里不起子进程，这一步只会过。
    def _install():
        return {"interpreter": str(py)}

    step("install", _install, attribution="dependency")

    # 4) guard —— 能力扫描 + 试运行保护。排在 dry_load 之前（sandbox.py:2080-2113）；
    #    这里报告与失败原因由剧本给。发事件的语句原样照抄。
    report, scan_err = case.get("scan", SCAN_OK)
    risks, guard_data = guard_assessment(report, scan_err)
    if not guard_data["scanned"]:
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
    after("guard")

    # 5) dry_load。真脚本起子进程跑 dry_load.py 并 capture 它的 stdout（sandbox.py:2115-2138）；
    #    这里 stdout 是剧本给的文本，挑模式行、判依赖、取末 6 行的代码原样照抄。只在 guard 放行之后跑。
    def _dry():
        out = case.get("dry_out", DRY_OK).replace("{plugin_dir}", str(plugin_dir))
        if not case.get("dry_rc"):
            mode = next((ln for ln in out.splitlines() if "模式" in ln), "")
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

    # 6) start。真脚本复用在跑的服务或新起一个，再查插件状态（sandbox.py:2140-2168）。
    #    假沙箱里没有在跑的宿主，也不起：端口直接用 --port，日志路径只是拼出来的串、不建文件；
    #    host_log_tail 有内容就是「宿主没起来」。发事件的语句原样照抄。
    t_start = time.monotonic()
    log_path = str(root / "logs" / f"server-{time.strftime('%Y%m%d-%H%M%S')}.log")
    host_tail = case.get("host_log_tail", "")
    port = None if host_tail else args.port
    if port is None:
        attribution = "dependency" if ("ModuleNotFoundError" in host_tail or "No module named" in host_tail) else "sandbox"
        ev.emit("start", "fail", duration_ms=(time.monotonic() - t_start) * 1000,
                attribution=attribution,
                exit_code=EXIT_ATTRIBUTION[attribution], log_path=log_path,
                detail="宿主没起来：" + _short(host_tail.splitlines()[-1] if host_tail else "无日志", 200))
        ev.emit("run", "fail", attribution=attribution, exit_code=EXIT_ATTRIBUTION[attribution],
                log_path=log_path, duration_ms=(time.monotonic() - t_all) * 1000)
        return EXIT_ATTRIBUTION[attribution]
    # 默认是宿主 0.9.1 的形状：状态对象，str() 之后是 "{'status': 'running'}"（见文件头「第 6 步 detail 里的插件状态」）
    state = case.get("plugin_state", {"status": "running"})
    fresh = True
    ev.emit("start", "ok", duration_ms=(time.monotonic() - t_start) * 1000,
            http_status=200, log_path=log_path,
            detail=f"port={port} {'新起' if fresh else '复用'} · 插件状态={state or '未列出'}")
    after("start")
    if case.get("break_after_start"):
        # case.break6：第 6 步发完就断。沙箱服务已经起来，日志路径在第 6 步那条事件上；后面没有第 7 步、没有总结事件，
        # 进程退 2（面板判「事件流没走完」）。第 6 步之后的收尾都不演
        return 2
    # 真脚本在这之后查插件在宿主里的状态（sandbox.py:1891-1903）：没列出、或状态是字符串 failed / error / stopped / not_loaded
    # 才算不在跑 —— run fail、不带 data。宿主 0.9.1 给的是状态对象，str() 之后不在那几个字符串里，
    # 所以真机上只有「没列出」走得到这一支。发事件的语句原样照抄；真脚本这时看宿主日志末段，有 ModuleNotFoundError
    # 归「依赖缺失」（11），否则归「插件代码」（10）—— 假脚本没有宿主日志，按后者。
    if state is None or str(state).lower() in {"failed", "error", "stopped", "not_loaded"}:
        attribution = "plugin"
        ev.emit("run", "fail", attribution=attribution, exit_code=EXIT_ATTRIBUTION[attribution],
                log_path=log_path, http_status=200,
                detail=f"插件 {args.plugin} 在宿主里的状态是 {state or '未列出'}，入口调不通。"
                       f"先看 /plugin/status 与日志（坑 #6/#7）",
                duration_ms=(time.monotonic() - t_all) * 1000)
        return EXIT_ATTRIBUTION[attribution]

    # 7) run。HTTP 全走替身，时钟是只走不等的替身钟。真脚本在这之后还会看宿主日志末段、
    #    把「插件代码缺陷」改判成「依赖缺失」（sandbox.py:1910-1918）；假脚本没有日志，那一段不演。
    t0 = time.monotonic()
    now, nap = _fake_clock()
    plan = case.get("plan", {})
    out = run_over_http(port=port, plugin_id=args.plugin, entry=args.entry,
                        run_args=args.args_parsed, timeout=args.timeout,
                        http=_scripted_http(plan(args) if callable(plan) else plan), now=now, sleep=nap)
    dur = (time.monotonic() - t0) * 1000
    summary = export_summary(out.get("items"))
    run_id = (out.get("record") or {}).get("run_id") or f"no-run-{int(time.time())}"
    # 真脚本在这里往 <ROOT>/runs/<run_id>/ 写 meta / record / export（sandbox.py:1921-1937）；
    # 假脚本不写盘——隐私用例要扫整个实例目录，哨兵串只能出现在 stdout 上。
    art = root / "runs" / run_id
    extra = {"args_raw": args.args_json} if case.get("echo_args") else None
    detail = out.get("detail") or out.get("reason")
    if case.get("detail_echo"):
        # case.detailecho：插件把自己的 args 字典打印进了报错。按 json.dumps 的默认写法（逗号和冒号后面各一个空格）
        detail = f"{detail}:入口收到 {json.dumps(args.args_parsed, ensure_ascii=False)}"
    elif case.get("detail_raw"):
        # case.detailraw：插件把第一个参数值原样（不带引号）拼进了报错。下面的 emit 照 forge 的 _short(detail, 500)
        # 把回车、换行各换成一个空格，事件里带着的是压平之后的样子
        first = next(iter(args.args_parsed.values()), None)
        if first is not None:
            detail = f"{detail}:收到原文 {first}"
    # case.reasonecho / case.reasonpart：宿主回的 error.code 里拼着入口参数，forge 的 classify_run_failure 转成大写后当原因标签用
    # （sandbox.py:1392）。前者是整个参数值，后者只是参数值中间的 14 个字
    reason = out.get("reason")
    mode = case.get("reason_echo")
    if mode:
        first = next(iter(args.args_parsed.values()), None)
        if first is not None:
            reason = str(first)[10:24] if mode == "part" else str(first)
            reason = reason.upper()
    ev.emit("run", "ok" if out["exit"] == 0 else "fail",
            duration_ms=dur, http_status=out["http"].get("export") or out["http"].get("create"),
            attribution=out.get("attribution"), exit_code=out["exit"], log_path=log_path,
            detail=detail,
            data={"run_id": run_id, "status": (out.get("record") or {}).get("status"),
                  "reason": reason, "http": out["http"], "export": summary,
                  "artifact_dir": str(art), "canceled": out.get("canceled", False),
                  "risks": risks,
                  "scanned": guard_data["scanned"],
                  "scan_status": guard_data["scan_status"],
                  "scan_error": guard_data["scan_error"],
                  "scan_warnings": guard_data["scan_warnings"],
                  "blind_spot_files": guard_data["blind_spot_files"],
                  "not_analyzed": guard_data["not_analyzed"],
                  "files_analyzed": guard_data["files_analyzed"],
                  "blind_spots": guard_data["blind_spots"]}, extra=extra)
    if ev.enabled:
        for i in range(case.get("flood", 0)):
            print(f"noise {i + 1}/{case['flood']}", flush=True)
    if case.get("pause_final"):
        # 总结事件已经发出去了,进程还不退:真脚本是收尾慢,这里是故意等
        time.sleep(case["pause_final"])
    return out["exit"]


# ---------------------------------------------------------------- main
def _run_with_events(name, fn, args):
    """给非 run 的子命令补一条 --json 事件：一命令一行，形状与 run 的步骤事件一致。照抄 sandbox.py:2950-2979。"""
    if not getattr(args, "json", False):
        return fn(args)
    _JSON_MODE["on"] = True
    ev = _EventLog(True)
    ev.report = _report(sys.argv[1:])
    root = getattr(args, "root", None)
    if root:
        try:
            ev.repro = collect_repro(repo_dir(Path(root).expanduser().resolve()), "")
        except OSError:
            ev.repro = None
    _LAST_ERROR["msg"] = ""
    t0 = time.monotonic()
    # 命令自己的打印改走 stderr，stdout 只留事件行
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
    ap = argparse.ArgumentParser(description="N.E.K.O 插件运行时沙箱（工坊测试用的假脚本）")
    ap.add_argument("--json", action="store_true", default=False,
                    help="每一步输出一行 JSON 事件（工坊前端对接用；子命令后也能写）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    def j(p):
        """子命令上也接受 --json，且不覆盖全局那个（SUPPRESS 才不打架）。同 sandbox.py:2992-2996。"""
        p.add_argument("--json", action="store_true", default=argparse.SUPPRESS,
                       help="每一步输出一行 JSON 事件")
        return p

    # 子命令与开关同 sandbox.py:3025-3029、3045-3055、3061-3065、3067-3089（删掉了假脚本用不到的那几个子命令）
    a = j(sub.add_parser("plugin-add", help="把待测插件放进沙箱"))
    a.add_argument("--root", required=True)
    a.add_argument("--src", required=True)
    a.add_argument("--link", action="store_true", help="真脚本是软链而非复制（仅类 Unix）；假脚本一律复制")
    a.set_defaults(func=cmd_plugin_add)

    s = j(sub.add_parser("start", help="启动插件服务器并等待 /health（假脚本只写 sandbox.json，不起宿主）"))
    s.add_argument("--root", required=True)
    s.add_argument("--port", type=int, default=DEFAULT_PORT,
                   help="真脚本是指定端口；假脚本读 <ROOT>/fake-port，带上只是不报错")
    s.add_argument("--timeout", type=int, default=300, help="等待 /health 就绪的秒数；只进失败时那句说明")
    s.add_argument("--plugin-startup-timeout", type=float, default=60.0, help="假脚本用不上")
    s.add_argument("--python", default=None, help="假脚本用不上")
    s.add_argument("--no-isolate-home", dest="isolate_home", action="store_false", default=True,
                   help="假脚本用不上")
    s.set_defaults(func=cmd_start)

    x = j(sub.add_parser("stop", help="停止沙箱服务（假脚本只清 sandbox.json，不碰进程）"))
    x.add_argument("--root", required=True)
    x.add_argument("--force", action="store_true",
                   help="真脚本是「读不到 pid 命令行时也照杀」；假脚本不查也不杀，带上只是不报错")
    x.set_defaults(func=cmd_stop)

    # 一键安装部署（二期）：四个子命令的开关同 sandbox.py:2998-3023
    d = j(sub.add_parser("doctor", help="检查环境前置条件（假脚本只打印检查表并写调用记录）"))
    d.add_argument("--root", default=None)
    d.add_argument("--port", type=int, default=DEFAULT_PORT)
    d.set_defaults(func=cmd_doctor)

    p = j(sub.add_parser("prepare", help="挂载已有源码或克隆官方仓库（假脚本建成假仓库并写 config.json）"))
    p.add_argument("--root", required=True)
    p.add_argument("--repo", default=None, help="已有的 N.E.K.O 源码目录（假脚本只核对入口文件）")
    p.set_defaults(func=cmd_prepare)

    y = j(sub.add_parser("sync", help="拉取官方最新源码（假脚本不执行 git）"))
    y.add_argument("--root", required=True)
    y.add_argument("--hard", action="store_true", help="照收并写进调用记录，假脚本不执行")
    y.set_defaults(func=cmd_sync)

    ins = j(sub.add_parser("install", help="安装依赖到沙箱 venv（假脚本只建 .venv 占位文件）"))
    ins.add_argument("--root", required=True)
    ins.add_argument("--python", default=None, help="假脚本用不上，照收")
    ins.add_argument("--no-uv", action="store_true", help="假脚本用不上，照收")
    ins.add_argument("--insecure-pip", dest="insecure_pip", action="store_true", help="假脚本用不上，照收")
    ins.add_argument("--py-version", default="3.11", help="假脚本用不上，照收")
    ins.set_defaults(func=cmd_install)

    rn = j(sub.add_parser("run", help="按入口 id 选剧本，回放一次入口调用"))
    rn.add_argument("plugin", help="插件 id（= plugin.toml 的 [plugin].id）；不影响剧本")
    rn.add_argument("entry", help="入口 id，决定剧本：case.exit0、case.exit20、case.hang …见文件头")
    rn.add_argument("--root", required=True)
    rn.add_argument("--args", dest="args_json", default=None,
                    help="入口参数，JSON 对象（默认 {}）")
    rn.add_argument("--timeout", type=float, default=60.0,
                    help="客户端等 run 到终态的秒数（默认 60）；到点先 POST cancel 再退出")
    rn.add_argument("--port", type=int, default=DEFAULT_PORT, help="没在跑时新起服务的端口")
    rn.add_argument("--python", default=None, help="指定解释器（默认 <root>/.venv）；只影响事件里的路径")
    rn.add_argument("--start-timeout", type=float, default=300.0,
                    help="新起宿主时等 /health 的秒数（假脚本用不上）")
    rn.add_argument("--plugin-startup-timeout", type=float, default=60.0,
                    help="透传 NEKO_PLUGIN_STARTUP_TIMEOUT（假脚本用不上）")
    rn.add_argument("--no-isolate-home", dest="no_isolate_home", action="store_true",
                    help="不重定向 HOME（假脚本用不上）")
    rn.add_argument("--yes", action="store_true",
                    help="试运行保护已确认：入口涉及写盘/联网/起进程时也照跑")
    rn.add_argument("--keep", action="store_true", help="本次 run 的产物不参与清理（假脚本不写产物）")
    rn.add_argument("--keep-days", type=float, default=RUN_KEEP_DAYS,
                    help="产物保留天数（假脚本不写产物）")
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


# 抄自 sandbox.py 的那几段逻辑来自 plugin-forge（github.com/HorizonCloudy/plugin-forge，MIT）：
#   Copyright (c) 2026 云朵 (HorizonCloudy)
#   Permission is hereby granted, free of charge, to any person obtaining a copy of this software
#   and associated documentation files (the "Software"), to deal in the Software without
#   restriction, including without limitation the rights to use, copy, modify, merge, publish,
#   distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
#   Software is furnished to do so, subject to the following conditions:
#   The above copyright notice and this permission notice shall be included in all copies or
#   substantial portions of the Software.
#   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
#   BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
#   NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
#   DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
#   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

if __name__ == "__main__":
    # 同 sandbox.py:3109-3113：只把整数当退出码，事件流最后一条的 exit_code 就是进程退出码
    _rc = main()
    sys.exit(_rc if isinstance(_rc, int) else 0)
