# N.E.K.O. 插件工坊 (Plugin Workshop)

让完全不会编程的人,用一句话生成 N.E.K.O.(猫娘计划)插件的 AI 工坊。

对猫娘说「帮我做一个每 10 分钟提醒我喝水的插件」,它会自动写代码、检查、打包,
产出可直接导入 N.E.K.O. 使用的 `.neko-plugin` 文件——全程无需接触代码。

![demo](https://img.shields.io/badge/AI-opencode--cli-blue) ![python](https://img.shields.io/badge/plugin--runtime-Python%203.11-blue)

## 功能特性

- **一句话生成插件**:内置 3 个模板(打招呼/定时提醒/笔记存储),Agent 自动选型、写码、跑官方 check、打包
- **自动修复循环**:check/build 失败输出结构化 issue,Agent 读错误自动修,循环到达标
- **多会话管理**:新建/切换/重命名/归档,记忆互相独立,实时落盘
- **思考过程可见**:任务进行中实时流式显示 Agent 推理,完成后折叠可回看
- **Token 统计**:每条回复与整会话的用量(输入/输出/思考分开计)
- **上下文容量环**:底栏环状指示当前用量/窗口大小,绿→橙→红随占用变色;每套 API 可单独设窗口(留空跟随全局默认)
- **上下文自动压缩**:占用达窗口 75% 时自动把较早对话压成摘要(优先模型润色,失败退回规则摘要),摘要注入下一轮提示词并重置引擎会话,长对话不断片;侧边栏另有「🗜 压缩上下文」可手动触发
- **模型无响应自动重试**:看门狗判无响应 / 等待超时 / 零输出 / 连接断开时自动重试(默认 2 次,退避 3s→6s);只在「还没有任何产出」时重试,密钥错、额度不足、手动停止不重试;重试前会按需重启被毒化的引擎
- **改动文件列表**:每轮回复的改动合并成一张可滚动列表(不再铺一排气泡),点文件名直接在资源管理器里选中该文件;只允许定位工作区内文件
- **长期记忆**:设置 → 🧠 记忆,写下你的个性化设计偏好(配色、命名、交互习惯等),每轮任务自动注入提示词,新开对话也照做;存 `runtime/user-memory.json`,升级安装包不丢,可随时关闭或删除
- **8 种 API 协议**:OpenAI 兼容 / Anthropic / Gemini / OpenRouter / Groq / Mistral / xAI / OpenAI 官方,切换 2 秒生效
- **四套主题**:樱花粉 / 天空蓝 / 纯净白 / 暗夜黑
- **Build/Plan 模式**:Plan 只出方案不动文件(引擎原生强制)
- **内置窗口**:Edge/Chrome App 模式独立窗口,关窗即安全退出
- **看门狗自愈**:模型接口卡死 4 分钟自动止损;引擎异常自动重启;残留锁自动清理
- **严格校验开关**:设置 → 外观 → 严格校验,warning 一律视为失败,插件必须修到零警告才打包
- **试运行沙箱**:设置里最后一个页签「🐾 试运行沙箱」,挑一个工作区插件和入口,真的放进沙箱跑一次,看它跑不跑得通:七步进度(环境检查、目录与插件在位、依赖检查、试运行保护扫描、干装载、启动沙箱服务、真调入口)、退出码翻译成「谁能修」、原始事件流可复制。第一次用可以点面板上的「🚀 一键安装部署」(只差装依赖的运行环境时是「🧩 一键补齐环境」)让工坊按顺序自动做五步:取 forge → 环境检查 → 取源码 → 同步源码 → 装依赖(已经就位的步骤自动跳过);也可以照面板里列出的几条整行命令在命令行里手动跑,两条路都要联网。一键部署开始前先选克隆模式(默认,下载 N.E.K.O 源码进沙箱)或外部模式(填自己的 N.E.K.O 源码目录完整路径;工坊不改源码文件,但装依赖会在那个目录里执行,也不会同步你的源码目录),已有沙箱配置时不能换模式(要先自己删掉沙箱文件夹);进行中显示每一步状态和当前阶段,可随时「⏹ 按 PID 停止」,失败、取消或超时会停下(失败和超时显示原因,取消显示停在哪一步),可点「重试」(已就位的步骤自动跳过,环境检查和装依赖会再跑一遍;不自动删沙箱文件夹,已下载的源码和装了一半的环境会留在里面);每一步有最长等待时间(取 forge 15 分钟、环境检查 2 分钟、取源码 30 分钟、同步源码 15 分钟、装依赖 45 分钟);一键部署只由你点按钮并确认后触发,沙箱文件夹里有 sandbox.json(可能还有沙箱服务在跑)时点一键会被拒绝(先停沙箱服务,或确认没有沙箱进程后删掉那个文件),forge 对不上、多出文件、版本不对,以及沙箱配置读不动、模式不认识、源码目录不完整时不给按钮或按钮是灰的,缺少 git/tar/Python 能力时按钮是灰的(鼠标停上去有原因),按钮用不了时可以照面板的手动命令准备。入口代码会写文件、联网或启动别的程序时,forge 的试运行保护会先停下来(在干装载之前扫描,确认前不导入、不执行插件代码),要你逐项勾选确认后才执行;能力扫描失败或未完成时也会先拦下确认,vendor/、js、ts、vue 这类脚本文件等没分析到的部分(盲区)会列出来,扫描结论只覆盖已分析部分;沙箱不是权限隔离(插件以用户权限运行,只试运行信得过的插件);试运行、启动和停止沙箱服务、一键安装部署都只由你在面板上点按钮触发,哈基米(Agent)不自己跑(OpenCode 内置引擎下工坊会拦它;默认随包的 ZCode 和 CLI 底座下拦不住,只有规则文字在约束)。面板还记运行历史(只在内存里,最多 50 条,工坊重启就没有了)和两次对比;参数框旁可以存参数预设(按「插件 + 入口」存几套,连参数值一起原样存在 runtime 里,参数里别放密码);没跑通的结果卡上有「📋 复制失败摘要」「复制复现包」(先出预览),工作区插件和已关联外部插件还有「让 AI 帮我修」(先出预览,由你放进输入框、自己发送);一键安装部署没成功(结论是「没成功」「安装脚本没起来」「等太久了」)时,结果卡上还有「🛠 让 AI 帮我修（部署）」(同样先出预览,预览里写明这段话会进入对话记录、发给模型服务商,不会自动发送;点「放进输入框(不发送)」才进输入框;正文是结果卡上的模式、失败步骤、退出码和每一步的状态,加上部署结束时记下的脱敏诊断:沙箱文件夹和源码目录的真实路径、每一步的说明最多 500 字(超过的只带前 500 字并注明)、stderr 末尾最多 8192 字、部署开始时的环境预检;能认出来的密钥类内容换成 <已隐去>,说明、stderr 和环境预检里用户文件夹下的用户名换成 <用户>(环境预检里解释器那一行也换),沙箱文件夹和源码目录两行保留真实路径、不能往公开的地方贴;诊断只在内存里留最近一次已结束的部署,下一次部署一开始就清掉,读它要 token;工坊没有附上入口参数值(部署没有)、原始事件行和插件返回的数据);面板下方的「🔁 服务状态」显示沙箱服务现在在不在(工坊读沙箱文件夹里的 sandbox.json、按端口探出来的,不是事件,不自动刷新);同一块里的启动、停止、重启沙箱服务三个按钮,同样只由你点了才执行(除了你点「▶ 开始试运行」时试运行自己会动沙箱服务之外,工坊不会背着你启动或停止它)。试运行、启停沙箱服务、一键安装部署不能同时进行,进行中也不能更新工坊(更新进行中也不能一键部署)。沙箱不能放在带中文的路径下(Windows 用户名是中文的见下面「技术要点」)。
- **下载外部插件包** 在「📂 已有插件」卡片核对修改时间和大小后点「⬇ 下载」。工坊只列出插件目录旁的 `<目录名>.neko-plugin`（`wb-plugin verify` 的默认产物）和目录内的 `dist/<插件ID>.neko-plugin`。其他自定义输出位置不显示，下载时不会重新打包。
- **已有插件原位关联**:手头已有写了一半的 N.E.K.O. 插件目录(含 plugin.toml)时不用搬进 workspace,点左侧边栏底部的「📂 已有插件」(或输入框下方「📂 已有插件」胶囊),粘贴绝对路径或点「浏览…」调系统目录选择窗口,再点「关联目录」即可原位关联,不改写原目录文件。卡片上可「💬 带入对话」(只填入输入框、不自动发送)、「🩺 体检 check」(只读运行 neko_plugin_cli check;结果只在当前页面内存里,刷新页面后要重新体检,结果卡最多列前 12 条、带入对话带前 8 条)、「🐾 去试运行」(克隆模式下自动选中并先复制副本进沙箱,不改原目录;外部模式不列出、不自动复制,需按面板给的整行命令手动放入)、「✕ 取消关联」(只移除工坊记录 runtime/projects.json,绝不删除磁盘上的任何文件)。

## 仓库结构

```
├── cli.mjs               # wb-plugin CLI(scaffold/verify)
├── mcp.mjs               # MCP 服务(stdio:wb_scaffold/wb_verify/wb_install_skill)
├── wb-studio.mjs         # 网页服务(对话 UI/多会话/设置/归档/主题)
├── wb-agent-lib.mjs      # 无人值守 Agent 驱动(v1/v2 引擎双协议)
├── src/index.ts          # 生成→check→build 闭环内核 + 错误解析器
├── src/studio/           # 网页服务拆出来的运行期模块(配置、工具、页面模板、内置更新、试运行沙箱的事件解析与进程管理、一键安装部署、已有插件目录关联)
├── packs/                # 模板 + 插件规范 skill(官方文档快照 + 市场写法分析;页数由脚本运行时数,不写死)
├── experts/              # 配套专家会诊(WorkBuddy/CodeBuddy 专家包,可导入自己的 Agent 底座)
├── market-corpus/        # 官方市场插件源码 + 本机补采(Agent 的学习语料;数量运行 `node workbench/corpus_stats.cjs`)
├── test/                 # 单元测试(bun test)
├── workbench/            # 打包与清点工具(build_payload.py 出载荷、build_win_runtimes.py 出首装的运行时包、make-setup-iexpress.py 打 IExpress 安装器)
└── 使用说明.txt           # 面向小白的完整说明
```

入口文件只有一份,就在仓库根目录(与便携包布局一致);`workbench/` 只放打包工具。

## Agent 的知识体系(让它写出市场上架水准的插件)

1. **官方规范写死**:规则编号唯一来源是 `packs/neko-plugin/rules.json` 的 `x_hard_rules`(条数与末号以该文件为准,别在文档里抄数字);
   `SKILL.md` 的铁律与 `AGENTS.md` 的摘要都按同一套 R 号引用,外加官方文档快照。文档里没有的 API 一律不用
2. **市场统计分析**:`references/market-patterns.md`——官方在架那批可读源码的能力使用率(份数与百分比都以该文件里的表为准,这里不抄数字)与四大惯用法
3. **全量插件卡片**:`references/market-catalog.md`——全部在架插件的功能/接口/能力/源码索引
4. **语料库**:`market-corpus/` 全部源码,按功能找同类直接读

## 配套专家会诊(可选)

`experts/` 下是可直接导入 Agent 底座的专家包,和 `packs/`(工坊自动挂载的生成规范)分工不同:
一个决定「怎么写出合规插件」,一个决定「谁来带你写」。

- **neko-plugin-ops**——工坊里的「专家会诊」:1 名主理人 + 9 名专家
  (插件开发 / TDD / 架构 / 极简 / 审查 / 技能运营 / 规划 / 可靠性 / 安全),
  覆盖「从零做插件 → 修跑不起来 → 极简重构 → skill 沉淀审计」四条链路。
  依据与 `packs/neko-plugin` 同源的插件规范,另附主理人文档里的「团队总原则」执行纪律。

安装:把 `experts/neko-plugin-ops` 打成 zip,在 WorkBuddy「专家中心 → 导入专家包」选择即可;
细节见 `experts/README.md`。清单自洽性与会诊卡校验由 `test/experts.test.ts` 兜住
(`bun test test/experts.test.ts`)。

## 快速开始(面向开发者)

前置:N.E.K.O. 源码(check/build 依赖)、Node/bun 运行时、一套 OpenAI 兼容(或其它支持协议)的模型服务。

```bash
bun install && bun test        # 单元测试(在仓库根目录执行;用例数以命令输出为准)
bun cli.mjs scaffold neko-plugin reminder \
  --out C:/projects --neko C:/path/to/N.E.K.O \
  --PLUGIN_ID my_reminder --PLUGIN_NAME 提醒 --CLASS_NAME MyReminder
bun wb-studio.mjs              # 启动网页工坊(127.0.0.1:5099)
```

### 五道门禁(改坏了必须当场拦住)

| 门禁 | 命令 | 抓什么 |
|---|---|---|
| 单元测试 | `bun test` | 提示词拼装、底座参数/输出解析、重试与熔断判定、规则编号与文档口径一致性、更新包校验判定、外发写判定 |
| 静态交叉检查 | `python tools/static_check.py` | 页面元素 id、前端 fetch 有没有对应路由、HTML 标签/面板嵌套(更新页签隐形那类 bug) |
| 语法门禁 | `python tools/syntax_check.py` | py/json/toml/mjs/sh/yml 语法 + TSX 批量转译 |
| 插件规范符合性 | `python tools/plugin_conformance.py test/fixtures/conformance_plugin`(CI 另渲染三个模板后一起检查) | C1–C14:清单必填/入口类/SDK 范围/tests/发布工作流/i18n/UI/卫生等 |
| 页面体检 | `node tools/check-page.mjs --mutate` | 真 Chrome 真点击(用例数以命令输出为准;未配置时的首配页另有一组):更新弹窗进度与 SHA256 校验标记、外发写确认卡能否点拒绝、专家会诊卡片、引导页「探测可用模型」按钮、403 token 失效自愈 reload… |

单元测试、静态交叉检查、语法门禁与插件规范符合性在 GitHub Actions 里跑(`.github/workflows/ci.yml`,issue #9 要求给门禁一个落点;
issue #29 起 ubuntu 与 Windows 两个 runner 各跑一遍,Windows 那份在检出前先关掉 git 的换行转换);
页面体检要起本地实例,发版前手跑。安全相关的端到端复验(引擎随机密码、确认队列、更新包校验)
用 `node tools/verify-security.cjs`,对**隔离实例**跑,绝不碰用户真实安装实例。
历史上的临时排查脚本(截图、CDP、市场语料抓取等)统一放在 `tools/probes/`,不进 CI、不被 `bun test` 收集。

发布为绿色一键包(源码 + ZCode 底座 + 自解压安装器),v1.2.89 起分四步(都在 Windows 的发版机上跑):

```powershell
python -I -B workbench/build_win_runtimes.py --out build/NEKO-runtimes-win-x64.zip   # 运行时包:bun + Python + _site(来源与哈希登记在 workbench/win_bundle.json);运行时没变就沿用上一版发布的那一份
python -I -B workbench/build_extras.py --tag vX.Y.Z --out-dir build/extras            # 随包三件:OpenCode 引擎、市场语料、便携版 git(workbench/extras_bundle.json)
python workbench/build_payload.py --tag vX.Y.Z --out build\payload.zip --update-out build\N.E.K.O.Workbench-Update.zip   # 组装载荷与程序更新包(同一份字节,只含程序本体,缺件当场报错)
python workbench/make-setup-iexpress.py --zip build/payload.zip --runtimes build/NEKO-runtimes-win-x64.zip --extras build/extras --out build/N.E.K.O.PluginWorkshop-Setup.exe
python workbench/publish_release.py --notes workbench/notes-vX.Y.Z.md --exe build/N.E.K.O.PluginWorkshop-Setup.exe --update-zip build/N.E.K.O.Workbench-Update.zip
```

v1.2.89 起(用户 2026-12-08 定「把所有要用到的全部放进 exe」「码云先不管」)`Setup.exe` 里带着全部五样:载荷、运行时包、OpenCode 引擎、市场语料、
便携版 git,**新机器首装不用联网**,安装包因此有 230 MB 上下(v1.2.88 是 40 MB)。安装器的规矩是「已有的不覆盖、缺的才从包里补」:程序本体每次覆盖;
运行时只在缺失时解入;引擎只在缺失或明显不完整(不到 100 MB)时解入;语料只在 `market-corpus` 不存在时解入;便携版 git 只有包里的换了才重放
(安装器把它的 sha256 记在 `_tools\git\.neko-bundled`)。老用户更新时已有的运行时、引擎、语料原样保留。

v1.2.26 起安装包不带 `_bin`(bun)、`_py`(Python)、`_site`,`start.cmd` 离了 bun 起不来,所以 v1.2.87 之前新机器用官方安装包装完启动不了。
v1.2.87 / v1.2.88 的做法是安装器发现缺运行时(新机器)就到发布页下载运行时包(先码云、再 GitHub),核过钉在安装器里的 SHA256 再解进安装目录;
v1.2.89 起运行时包直接打进了 `Setup.exe`。运行时包 `NEKO-runtimes-win-x64.zip` 照旧单独发布(那两个老版本的安装器要用它,手工修复也用得上),
所以发布页上两个文件仍然一起发。运行时包的名字不能撞上更新客户端挑资产的正则,原因写在 `workbench/win_bundle.json` 的 `bundle` 段里,
`test/win-runtimes.test.ts` 钉着这些口径。

安装包超过码云单个附件 100 MB 的上限,所以码云发布页上它是**分卷**放的(v1.2.90 起;用户 2026-12-09 定「大小问题走分卷压缩」):
`N.E.K.O.PluginWorkshop-Setup.exe.part1`、`.part2`、`.part3`,按字节顺序切开,拼回去就是 GitHub 上那个整包(每卷不超过 95 MB,
卷数取整后均分;切法只有 `workbench/release_tls.py` 的 `volume_plan` 一处,发布与发布后核对共用)。卷名的写法与安装器插件认的是同一个,插件从码云分卷首装照常可用。
更新客户端(`wb-agent-lib.mjs` 的 `volumeSet`)只认卷号从 1 起连续的一组分卷,下齐、按卷号拼回整包,再拿签名清单里的 SHA256 核对拼出来的整包——
清单记的始终是整包的资产名与字节数。两个发布页都访问得到时谁快走谁,走码云就是下分卷(拼接时临时多占一份安装包的空间,拼完即删);
只能访问码云的用户从 v1.2.90 起在工坊里照常能自动更新。
**有分卷的码云发行版上,签名清单换一个文件名放**(`N.E.K.O.PluginWorkshop-Manifest-volumes.json`,内容与标准名的那份一字不差)。
v1.2.89 及以前的客户端会把 `.partN` 当候选,拿第一卷去核标准名的清单,核不上就判「清单不可信」,连 GitHub 通道一起拒掉;
它平时先核 GitHub 那份、验过就不再看码云这份,要到「GitHub 的清单取不到」时才会撞上——而那种网络下正是码云该顶用的时候。
老客户端不认这个新名字,所以同一个码云发行版上分卷与标准名的清单不能并存(`publish_release.py` 按这个规矩放,`check_release_state.py` 逐卷下回核对并查这一条)。
只能访问码云、工坊还是 v1.2.89 或更早的用户要先手动更新一次到 v1.2.90(码云发布页的说明里写了怎么把分卷拼回去),之后就能在工坊里更新。
发版前拿 v1.2.84 / v1.2.87 / v1.2.88 / v1.2.89 四个版本的**真实更新代码**对着这个布局演练过(能访问两个发布页的照常更新、能从码云下分卷;只通码云的被挡;GitHub 的清单取不到时按双渠道互证放行),做法和结论记在 `workbench/notes-1.2.90.md`。
工坊的内置更新从 v1.2.94 起**瘦身**:发布页上多放一个程序更新包 `N.E.K.O.Workbench-Update.zip`(约 40 MB,只含程序本体,
与 `Setup.exe` 内嵌的 `payload.zip` 逐字节相同:源码 + `_zcode` 三件 + 两份许可 + 图标 + `unpack_xz.py` + `BUILD_INFO.json`,
不含 runtime/ workspace/ 配置/ 引擎/ 语料/ 便携 git)。新客户端在运行环境对得上(运行时齐全、引擎不小于 100 MB、语料在、
便携 git 与 plugin-forge 标记与签名清单 `slim.extras` 一致)时优先下这个整包(码云上也是整包附件、不分卷),用 `tar.exe -xf`
覆盖程序文件,不碰 `runtime/`、`workspace/`、`wb-studio.config.json`;首次安装、老客户端和需要补随包三件/刷新 plugin-forge 时
仍走 230 MB 上下的 `Setup.exe`(GitHub 整包 / 码云分卷)。瘦身包的名字不命中已发布老客户端挑绿色包的正则
`/payload|setup|workshop/i`(也不命中平台正则),老客户端看不到它、仍按原规则选 `Setup.exe` 或分卷。
签名清单的 `slim` 项(资产名/体积/SHA256 与三项运行环境登记)与顶层 Setup.exe 字段一起被 ed25519 签名;不传 `--update-zip` 时
清单字节与以前完全一致,老客户端忽略多出的 `slim` 键。清单里没有 `slim` 项或渠道上的瘦身包对不上时,新客户端只让瘦身轨道不可用、
回退同一张签名清单顶层的完整包;签名错/版本不符/清单结构坏仍整体拒装。发布说明正文里仍只有 `Setup.exe` 的唯一 SHA256,
`publish_release.py` 会拒绝 notes 文件里出现任何 64 位十六进制串。引擎与语料两个 `.tar.xz` 由 `workbench/unpack_xz.py` 用运行时里的 Python 解(Windows 自带的 tar 解不了 xz),
所以安装顺序是先装运行时。语料 129 个目录的许可情况逐个列在 `THIRD_PARTY_NOTICES.md`(其中 84 个没有可识别的许可证文件),分发它是用户在知悉后定的。

(旧 `make-exe.ps1` 依赖 csc.exe,新版环境里被安全策略拦,已改用 Windows 自带的 IExpress 打 SFX。
IExpress 外壳不接受普通参数:把文件夹拖到 `Setup.exe` 上只会报「命令行选项语法错误」,什么都不会装;工坊的内置更新
和用户双击一样不带参数运行,装到 `%LOCALAPPDATA%\Programs\NEKOWorkshop`。要指定安装位置只能在命令提示符里
`N.E.K.O.PluginWorkshop-Setup.exe /C:"install.cmd D:\某个文件夹"`——2026-12-06 用同配置的测试包实测。)

### 签名清单与私钥(发布链路)

自更新的信任根是一张 ed25519 签名清单 `N.E.K.O.PluginWorkshop-Manifest.json`:`workbench/update_sign.cjs` 签,
`workbench/publish_release.py` 随安装包一起传到两端;客户端用 `wb-agent-lib.mjs` 里内置的公钥(`UPDATE_TRUST.pubkey`)验签,
验不过就拒绝自动安装。安装包的文件名必须是 `N.E.K.O.PluginWorkshop-Setup.exe`——上传名、清单里的资产名、客户端挑资产认的都是它,
`publish_release.py` 和 `update_sign.cjs` 遇到别的名字直接拒绝、退出码 2。

发布端自己的核对也都用这把内置公钥,不拿发布机本地的 `.pub` 自圆其说:`publish_release.py` 签完清单、上传之前,会核清单里的
哈希、体积、资产名与手里的安装包一致(以及 `slim` 项与瘦身包、仓库里的 `extras_bundle.json` / `forge-pin.json` / `corpus.lock.json`
登记一致),并用内置公钥验一遍签;发完再跑 `python -I workbench/check_release_state.py --update-zip build\N.E.K.O.Workbench-Update.zip`
(需要 node),它会把两端的资产下回来核:清单都在、都验得过签,清单里的哈希和体积等于那一端的安装包(有本地安装包时也等于本地的),
瘦身包精确名唯一、没有瘦身分卷、体积/SHA 与清单 `slim` 项和本地基准一致。哪一条没过都单独列一行,并以退出码 1 结束。
发布后发现瘦身包有问题时,从两端发布页删掉 `N.E.K.O.Workbench-Update.zip` 即可:新客户端看不到它就会回退同一张签名清单顶层的
`Setup.exe`(整包或分卷),老客户端不受影响,不用重签清单,也不要移动已发布的 tag。

#### 安装包本身的 Authenticode 签名

上面说的是自更新清单的签名;安装包 `N.E.K.O.PluginWorkshop-Setup.exe` 自己没有 Authenticode 签名,所以 Windows 会提示
未知发布者。不花钱的办法是 SignPath Foundation 给开源项目提供的免费签名——条件、怎么接、我们现在还差什么,
见 `workbench/code-signing-signpath.md`(目前只是方案:没有申请,发布流程没有改)。

#### 签名私钥泄露处置

私钥在发布机的 `%USERPROFILE%\.neko-workshop\update-sign-ed25519`,仓库里没有。怀疑它泄露时:

1. `node workbench/update_sign.cjs keygen --force` 生成新钥匙;
2. 把新公钥(`node workbench/update_sign.cjs pubkey` 的输出)填进 `wb-agent-lib.mjs` 的 `UPDATE_TRUST.pubkey`;
3. 发一个带新公钥的版本:改完内置公钥再打包、发布。`update_sign.cjs sign` 和 `publish_release.py` 都会拿内置公钥验新签的清单,
   内置公钥没改过去时清单签不出来、也发不出去;发完跑一遍 `python -I workbench/check_release_state.py`,确认两端的清单都验得过。

**这之后仍然存在的风险,要说清楚**:客户端里只有一把公钥,清单上也没有 key id,**没有轮换或撤销机制**。
在装上带新公钥的版本之前,老客户端仍然信任旧钥匙,旧钥匙无法吊销——拿到旧私钥的人照样能签出老客户端认可的清单,
只要能往任何一个发布渠道塞进一个版本号更高的发行版,老客户端就会当它是真的。
另外,带新公钥的那个版本是用新钥匙签的,老客户端验不过它的清单,会拒绝自动安装这一次更新:
要在更新说明里写明请用户手动下载安装一次,之后的版本恢复自动更新。

所以私钥只放在发布机上,不与别的凭据放在一起。脚本按 `0o600` 写私钥,但 Windows 上 `0o600` / `chmod` 只能切只读位,
拦不住同一台机器上的别的用户,实际靠的是用户目录的 ACL。

## Linux 版

**Linux 版暂停更新**:从 v1.2.91 起不再随版本发布新的 Linux 首装包;下面这些只给已经在用 Linux 版的用户参考。

Linux 版和 Windows 版是同一份代码、同一个版本号,发布页里的资产是 `N.E.K.O.PluginWorkshop-linux-x64.tar.gz`
(只支持 x86_64,需要有图形桌面)。

1. **解压到正式文件夹**:压缩包解开后只有一个 `NEKOWorkshop/` 文件夹,放在主目录、桌面都可以。
   不要在压缩包里直接运行,也不要放在 `/tmp` 这类临时目录——启动脚本检测到会拒绝运行并提示
   (临时目录重启后会被清空,配置和做好的插件会跟着丢)。
2. **启动**:打开终端,先进入下载目录,解压,再进入解压出来的文件夹运行 `./start.sh`
   (第一行按你自己的下载目录改,英文系统一般是 `~/Downloads`;用文件管理器右键「解压到此处」也可以):

   ```bash
   cd ~/下载
   tar -xzf N.E.K.O.PluginWorkshop-linux-x64.tar.gz
   cd NEKOWorkshop
   ./start.sh
   ```

   `start.sh` 相当于 Windows 版的 `start.cmd`(包里两个都有,Linux 上不用 `start.cmd`):把工坊放到后台拉起,
   脚本随即返回。装了 Chrome / Chromium / Edge / Brave 时会打开工坊窗口;没有这类浏览器时改用系统浏览器,
   这时工坊在后台运行,关掉浏览器标签页不会退出(怎么退出见下面的「限制」)。工坊已经在运行时再运行一次,
   不会再起第二个,只会重新打开窗口(个别没有锁文件可循的情况改为直接给出地址)。
   没弹出窗口就用浏览器访问 `http://127.0.0.1:5099`。
3. **首次配置**:和 Windows 版一样,首配页选服务商、填 API 密钥。

提示 `Permission denied` 是解压时丢了可执行标记:在 `NEKOWorkshop` 文件夹里打开终端,运行一次
`chmod +x start.sh _bin/bun _zcode/node _py/bin/*` 再启动。

**启动不了时这样排查**:

1. 打开 `runtime/studio.log`,看最后几行:每次启动会记一行「studio 启动 pid=…」,退出时记「studio 退出 code=…」
   (不是 0 就是异常退出),程序的报错也写在里面。
2. 再看 `runtime/launcher-error.log`:工坊启动过程中崩掉的话,报错堆栈记在这个文件里。
3. 还看不出问题:在 `NEKOWorkshop` 文件夹里直接运行 `_bin/bun wb-studio.mjs`,程序的输出会直接显示在终端里。
4. 看不懂就把上面这些文件的最后几行截图反馈,比「窗口没出来」有用得多。

### Linux 第一版的限制

- **已暂停更新**:Linux 版已暂停更新,不再随版本发布新的 Linux 安装包,也不再自动安装;当前版本可以照常使用,无需下载或安装更新。
  「检查更新」照常能提示有新版本。`runtime/`、`workspace/` 和 `wb-studio.config.json` 不要删,配置、对话和做好的插件都在里面。
- **怎么退出工坊**:开着工坊窗口(Chrome / Chromium / Edge / Brave)时,关掉窗口就退出。没有这类浏览器、
  用系统浏览器打开的(比如只装了 Firefox 的系统,Ubuntu / Debian / Fedora 默认就是这样):工坊一直在后台运行,
  关掉浏览器标签页、关掉启动它的终端窗口都不会退出;要退出,先等手头的任务做完,再在终端里运行
  `pkill -f wb-studio.mjs`。
- **不带 OpenCode 引擎、市场语料和便携版 git**:v1.2.89 的「全放进 exe」目前只做了 Windows 安装包;Linux 首装包里没有 `_engine/`、
  `market-corpus/`、`_tools/git/`,底座默认是随包 ZCode。要用 OpenCode 底座得自备 Linux 版引擎,并在设置里填它的路径;取 forge 这类要 git 的步骤,电脑上得装着 git。
- **试运行沙箱同样不能放在含中文的路径下**:请把工坊文件夹放在名字不含中文等非英文字符的路径里(技术文档里叫「非 ASCII 字符」);实在挪不了,就照下面「技术要点」说的,用 `wb-studio.config.json` 的 `sandboxRoot` 把沙箱单独指到一个纯英文路径。
- 没有 deb / rpm / AppImage 安装包,也不支持 arm64。

## 技术要点

- **引擎**:opencode(opencode-cli.exe 编译版,Basic 认证 /api/* v2 协议),数据目录锁定包内 runtime\
- **无人值守驱动**:SSE 事件流自动应答权限/提问、断线重连、无进展看门狗(240s)、限流自动重试
- **全局作用域**:Agent 可操作任意目录。「不碰系统目录、批量删除和格式化先确认」是写给 Agent 的规则,靠它自觉遵守,工坊没有机制保证(删除、格式化类命令不会弹确认);由工坊拦截、逐次确认的只有外发写(`git push`、`gh` 的写操作、`npm publish`、带数据的 HTTP 请求等;OpenCode 内置引擎下生效)
- **隐私**:API 密钥与会话数据只存本机 runtime 目录,升级安装自动保留;「📂 已有插件」关联的外部插件目录只读(读 plugin.toml、扫描 .py 入口、只读运行 `neko_plugin_cli check`),不改写原目录,关联清单存 `runtime/projects.json`(只记白名单字段,文件上限 64 KB、最多 100 条)
- **试运行沙箱·位置与解释器**:沙箱根在 `runtime/sandbox`(配置键 `sandboxRoot`,升级保留、不进安装包),forge 脚本用哪个 Python 由 `sandboxPython` 指定(留空退回 `pythonPath`)。沙箱根不能含中文等非英文字符(技术文档里叫非 ASCII 字符):装好的运行环境在这种路径下起不来,面板暂时不会提示这个原因(一键安装部署的结果卡上会带一句固定警告)。这一版界面上改不了它的位置;Windows 用户名含中文的用户可以在工坊文件夹里新建 `wb-studio.config.json`,写 `{"sandboxRoot": "C:/neko-sandbox"}`(纯英文路径)后重启工坊——这是按代码核对的办法(`loadConfig` 与默认值合并),还没在中文用户名的电脑上实测。
- **试运行沙箱·事件行**:试运行的事件行里带有 export,只在内存里从后端交给页面:不落盘、不进日志。
- **运行历史**:一次试运行结束时,后端把这次存下的行解析一遍,只提取白名单字段(时间、结论、退出码、七步状态这些;参数只留键名、没有参数值,没有 export、说明文字)记一条运行历史。原因标签是宿主回的原值,记之前过一遍换参数值:里面和这次参数值相同的片段换成占位,认得出是长参数值的半截时整个原因标签不记、只记一句占位(插件只把参数的一小段拼进去的,工坊认不出来)。运行历史同样只在内存里(最多 50 条),工坊重启就没有了。
- **复现包与「让 AI 帮我修」**:复现包(结果卡上「复制复现包」给的那段文字)只在页面里现算,不落盘、不进日志,只进剪贴板;「让 AI 帮我修」的任务文本(工作区插件和已关联外部插件的、退出码 10、11、14 或事件流没走完的结果卡上点它,先出预览,点「放进输入框(不发送)」才进聊天输入框,不自动发送)同样只在页面里现算,不落盘、不进日志、不进运行历史,在你按发送之前不进会话记录。两段文字和结果卡上的「复制失败摘要」都整段过一遍 `maskSandboxSecrets`(密钥类内容,含大写 KEY=值 赋值,换成 <已隐去>;复现包与失败摘要再过一遍用户名替换,任务文本里的用户名照旧不换)。路径里的用户名复现包会换成占位,「让 AI 帮我修」的任务文本不换(哈基米要照真路径去读日志),已关联外部插件的任务文本还带上本机已关联目录的完整路径(同样不替换),所以它不能往公开的地方贴。部署版的「让 AI 帮我修（部署）」同样只在页面里现算(共享模块的 `buildSandboxSetupFixTask`),不落盘、不进日志、不进运行历史;它多带一份部署结束时记在内存里的脱敏诊断(只留最近一次已结束的部署,下一次部署一开始就清掉;读它的 `GET /api/sandbox/setup/diagnostics` 要 token),说明、stderr 和环境预检里能认出来的密钥类内容换成 <已隐去>、用户文件夹下的用户名换成 <用户>(环境预检里解释器那一行也换),沙箱文件夹和源码目录两行保留真实路径,同样不能往公开的地方贴。
- **参数预设**:按「插件 + 入口」存的几套参数,连参数值一起原样(不加密,即明文)落在 `runtime/sandbox-presets.json`,读它的接口要 token;由 `src/studio/sandbox-presets.mjs` 读、存、删,参数值不进日志、不进运行历史。
- **Agent 不自己跑试运行脚本**:Agent 自己发起的 `sandbox.py run`(或带 `--yes`)会被判定层按命令文本判、常见写法直接拒绝并提示去面板点按钮(改名、包装脚本、拼变量的写法它认不出来;OpenCode 内置引擎下生效;CLI / ZCode 底座收不到权限事件,那两种底座下只有规则文字在约束)。
- **服务状态**:面板下方那一块(沙箱服务现在在不在)由 `src/studio/sandbox-service.mjs` 现读 `<沙箱根>/sandbox.json`、用 `node:http` 按端口探宿主的三条只读路由(`/health`、`/plugins`、`/plugin/status`)和进程号得来——这些都不是事件,页面上逐行标着出处;每次请求现读、现探,不缓存、不落盘、不进日志,宿主的应答里只取插件 id 和状态;读它的接口和 `status` 同一待遇(不要 token),只看不动。
- **沙箱服务的启停**:只由面板按钮触发(`POST /api/sandbox/service`,要 token;除了你点「▶ 开始试运行」时试运行自己会停止、按需启动沙箱服务之外,工坊不会自己执行。哈基米自己发起的 `sandbox.py start` / `stop`,判定层现在不拦,只有规则文字在约束),和试运行互斥——试运行进行中不能启停,启停进行中也不能试运行、不能更新工坊;它执行的是 forge 的 `sandbox.py start --json` / `stop --json`,事件行和 stderr 同样只在内存里交给页面,不落盘、不进日志,也不进运行历史(运行历史只收试运行);启动会让沙箱里 auto_start = true 的插件跟着跑起来,这一步不经过试运行保护的扫描,所以按钮点了会先问你一句。
- **一键安装部署**:面板上的「🚀 一键安装部署」/「🧩 一键补齐环境」对应 `POST /api/sandbox/setup`(要 token,走全局写门禁;请求体只认 `{mode, repo}` 两个键,步骤、脚本、解释器、沙箱根、`--json` 等参数都由后端定);状态用 `GET /api/sandbox/setup`(不要 token、只读内存、不调探测、不写盘,页面刷新后靠它接上进行中的部署)。五步先后固定:取 forge(`workbench/pull_forge.cjs`)、环境检查、取源码、同步源码、装依赖(`sandbox.py doctor/prepare/sync/install --root <沙箱根> --json`);已经就位的步骤自动跳过(forge 可用跳过取 forge,已有 `config.json` 跳过取源码,外部模式跳过同步源码,这次刚取好源码跳过同步源码)。规划是纯逻辑(`src/studio/sandbox-setup.mjs`,零 import、不碰文件系统、无状态),阶段链与复核在 `sandbox-runner.mjs` 的 `startSandboxSetup`(取完 forge 再核对一遍 forge,取完源码复核 `config.json` 的 mode/repoDir 与源码完整性;任一步非 0 退出、超时、被停止或复核失败就停链,后续步骤记「未执行」;取源码前的只读校验和工具检查不过时不 spawn 任何进程)。子进程用白名单环境:不传 `GITHUB_TOKEN`/`GH_TOKEN`、`PYTHONPATH` 与各种密钥;非密钥的代理/CA/镜像配置(`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`、`PIP_CERT`、`PIP_INDEX_URL`、`PIP_TRUSTED_HOST`、`GIT_SSL_CAINFO`、`SSL_CERT_FILE`、`UV_NATIVE_TLS` 等)按父环境原样透传,没在放行名单里的代理/证书/镜像类变量会记进 `warnings`(`pull-forge` 另透传 `NEKO_CORPUS_DIR`、`WB_GIT_STRICT_TLS`、`WB_GIT_SSL_BACKEND`,forge 各步关掉进度条与交互提示)。互斥:试运行、启停沙箱服务、一键安装部署彼此互斥(429,code 如 `setup_busy`),更新进行中(含断点续装检查)也不能开始一键部署,一键部署进行中 `POST /api/update` 的 `start` 回 429、更新安装链与断点续装也不退出工坊。记录只在内存(`state.setup`,下一次部署整体替换),不进运行历史、不落盘、不写 `studio.log`;事件行与 stderr 同样只在内存里,只经要 token 的 `GET /api/sandbox/run` 下发。一次部署结束(成功、失败、超时、取消、起不来都算)时,再把这一次的脱敏诊断记到内存里的 `state.setupDiag`(只留最近一次已结束的部署,下一次部署一开始就清掉,工坊重启即无;不落盘、不进日志、不进运行历史),读它的是要 token 的 `GET /api/sandbox/setup/diagnostics`(没有诊断时 404):`sandbox-events.mjs` 的 `buildSandboxSetupDiagnostics` 按白名单脱敏截断——能认出来的密钥类内容与网址里的「用户名:密码@」换成 <已隐去>(`maskSandboxSecrets`:网址 userinfo、带 token/key/api_key/sig 等参数的网址、Bearer、Authorization 头、x-api-key 类头或赋值、sk-/ghp_ 等形态的密钥、大写环境变量式的 KEY=值 赋值(形如 OPENAI_API_KEY=…/PASSWORD=…/TOKEN=…/AWS_SECRET_ACCESS_KEY=… 这类大写敏感名,值支持成对引号,空值不认)、PEM 私钥块;userinfo 算到 authority 里最后一个 @,密码含未编码的 @、邮箱式用户名也整段换掉)、说明、stderr 与环境预检里用户文件夹下的用户名换成 <用户>(`maskSandboxSetupText`;环境预检里解释器路径也换),每步说明最多 500 字(runner 的 `setupStepDetail` 先在脱敏前认上游是不是已经截过(钉版 forge 会先把事件说明截到 500 字再补「…」,原始说明 501 字等且以「…」结尾),是的话把末尾残缺的凭据片段(含 ://、=、:、sk-、ghp_、Bearer 等特征或未闭合引号)整段换成 <已隐去>;再用 `maskSandboxSecrets` 脱敏、用 `clipText` 截到 500 字:超过的留前 500 字再加「…」;工坊这一侧先脱敏再截断,原说明卡在第 500 字处的网址凭据不会切成半截;未闭合引号的截断值(如 PASSWORD="p@ss wor…)也换成 <已隐去>;`detailCut` 按抹掉残段之前的原文判断(超过 500 字或被上游截断过),抹完也保持 true,经诊断传给任务文本)、stderr 在追加时就先 `maskSandboxSetupText` 脱敏再留最后 32768 字,诊断里再过一遍、只留最后 8192 字(是否截断按原始字数 `stderrRawLength` 判断,超过记 `stderrTruncated: true`),沙箱文件夹和源码目录两行保留真实路径;部署没成功时结果卡上的「🛠 让 AI 帮我修（部署）」由页面用 `buildSandboxSetupFixTask` 现算任务文本(拼文本时从输入来的字符串再兜一遍 `maskSandboxSecrets`,每步说明、stderr 等自由文本再过一遍 `maskSandboxSetupText`;说明被截过(含上游截断)就紧跟一句「注意:这段说明只带了开头部分（最多 500 字），后面没有了。」),先出预览,点「放进输入框(不发送)」才进输入框。取消走 `POST /api/sandbox/stop {runId}` 杀掉当前阶段的进程树;不自动删改沙箱文件夹或已存在的 forge 目录;沙箱路径或外部源码路径含非 ASCII 字符时、或父环境里有没放行的代理/证书/镜像类变量时,计划带固定警告;每步时限:取 forge 15 分钟、环境检查 2 分钟、取源码 30 分钟、同步源码 15 分钟、装依赖 45 分钟。
- **已有插件原位关联**:`GET /api/projects` 与 `POST /api/projects/link`、`/unlink`、`/pick-dir`、`/check` 由 `src/studio/projects.mjs` 支撑,清单文件路径 `runtime/projects.json` 由 `wb-studio.mjs` 传入,模块不存可变单例;清单只存白名单字段(slug / linkId / dir / addedAt),文件上限 64 KB、最多 100 条,写盘走「写 .tmp → 改名 → 回读核对」;不向外部插件目录写入任何文件,取消关联只改这份清单;关联按真实目录去重(Windows 忽略大小写),`ext:<slug>` 的参数预设按持久 `linkId` 隔离;体检只读跑 `neko_plugin_cli check`,不改原目录;体检结果只在当次响应返回、服务端不落盘(raw 截到 8000 字符),页面存在内存里(刷新即失),结果卡最多显示前 12 条、带入对话只带前 8 条且目前没有截断提示(总数 errors/warnings 照常返回)。

## 相关链接

- N.E.K.O. 主程序:https://github.com/Project-N-E-K-O/N.E.K.O
- 配套安装器插件(装进 N.E.K.O. 后说「安装工作台」即可一键安装本工坊):https://github.com/fengdiehualian/n.e.k.o_plugin_workbench_installer
- 插件开发文档:https://project-neko.online/zh-CN/plugins/
- 插件市场:https://market.project-neko.cn

## License

MIT

## 任意 Agent 底座(本实例新增)

工坊的大脑不再绑定 opencode 引擎,三种方式按需选:

1. **CLI 底座**(wb-studio.config.json):
   ```json
   "engineMode": "cli",
   "engineCmd": ["claude", "-p", "{text}"]
   ```
   或 `"enginePreset": "claude"`(内置 claude/codex/omp/opencode 预设)。
   `{text}` 替换为整段任务;cwd=工作区;自动注入 `WB_PROJECTS_DIR`/`WB_NEKO_REPO`;
   底座会经 PATH/PATHEXT 定位,`.cmd/.bat` shim 自动解析回真实解释器(npm 安装的
   claude/codex/omp 即属此类),不经 shell、无转义/注入面;无法解析出 exe 的底座请用
   `{textFile}` 占位(任务文本经 UTF-8 临时文件传递,用后即删),或用 `{stdin}` 占位经管道输入(claude/codex print 模式原生支持);
   模型凭据由底座自理,无需再填 API Key;停止按钮=连子进程整树清理。

2. **MCP 底座**:`bun mcp.mjs`(stdio),工具 `wb_scaffold` / `wb_verify`(支持 strict)/ `wb_install_skill`。注册(Claude Code 示例):`claude mcp add neko-plugin-workshop -- bun <仓库路径>/mcp.mjs`;Codex/omp 等在 mcpServers 配置 command=bun、args=[<mcp.mjs 路径>]。

3. **技能包分发**:`wb_install_skill` 把 neko-plugin-dev 规范装进 claude/codex/opencode/omp/自定义底座。

### ZCode 底座(v1.2.36 起,界面内切换)

[ZCode](https://github.com/zai-org/ZCode) 可直接当工坊的大脑,和内置 opencode 引擎并列:

- 安装 ZCode 命令行版(`zcode` 在 PATH 里,或安装后在设置里填绝对路径)
- 工坊 设置 → 🧩 底座 → 选 **ZCode** → 保存,下一个任务即由 ZCode 执行,无需重启
- 调用契约:`zcode --prompt <任务书> --cwd <工作区> --mode yolo --output-format json [--resume <会话>]`
- 模型与密钥用的是工坊「🔌 API」页里**当前启用的那套**:每次发任务前,工坊按它现场生成 `runtime/zcode-provider.json`,经环境变量 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 交给 ZCode(接口类型固定写成 `openai-chat-completions`,服务地址、密钥、模型名取自那套 API);在工坊里换一套启用即可,不用另外配置 ZCode。新装的工坊默认就是 ZCode 底座,所以「首次配置」页照常要填
- 会话续接走 `--resume`(工坊按会话存 `zcodeSessionId`,压缩上下文时一并重置)
- 停止按钮 = 连子进程整树 taskkill;产物/改动文件沿用同一套扫描

切换只影响「谁来干活」,会话列表、上下文自动压缩、产物下载、错误解释等上层能力两种底座共用。

verify/scaffold 命令行支持 `--python <解释器>`(或环境变量 `WB_PYTHON`)与 `--strict`
(warning 一律视为失败:NEKO 原生 `-s` + 残余 warning 兜底判负,不过 build)。
