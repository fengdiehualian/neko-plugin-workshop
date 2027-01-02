# src/studio —— wb-studio.mjs 的拆分目标

`wb-studio.mjs` 4400 余行、顶层 `boot()` 直接执行。这个目录是它的拆分落点(行数是 #23 拆完页面模板与内置更新、合并已有插件目录关联与一键安装部署后的现状)。

## 为什么拆

不是"为了好看"。现在这个文件的实际问题是：

- **改一处要读 5600 行**：任何改动都得先确认有没有同名变量在别处被复用；
- **没法单测**：没有 import 入口，只能整个进程起起来测（冒烟能测到的粒度就是"能启动"）；
- **拆分风险不可见**：没有对外面快照之前，搬错了只能靠手点网页发现。

## 六块的边界与依赖方向

依赖只允许**从左指向右**（外层依赖内层，内层不知道外层）：

```
CLI 入口  →  发布  →  校验  →  生成  →  契约  →  外部依赖
（进程/窗口） （update） （check） （提示词/会话） （配置/权限） （引擎/CLI）
```

| 块 | 管什么 | 现状 |
|---|---|---|
| **契约** | `defaultConfig`、`loadUserSettings`、后端选择、API token、权限升级 | **部分**：`config.mjs` 已搬默认值/读取/路径解析；settings、backend、token 未搬 |
| **生成** | 会话、提示词拼装、专家会诊注入、上下文压缩 | 未拆 |
| **校验** | `/api/test`、`neko_plugin_cli check` 调用、结构化 issues | 未拆 |
| **发布** | `update` 检查、`build_payload`、`verifyUpdateManifest` | **部分**：`update.mjs` 已搬内置更新（检查 → 下载 → 安装、断点续装），用 `createUpdater({ rootDir, appVersion, stopEngine, closeServer })` 工厂，状态封在闭包里、由主文件建的一个实例持有；`build_payload` 与发版脚本不在这个文件里 |
| **外部依赖** | 引擎（zcode / opencode / cli）、Chromium 探测、venv | 未拆 |
| **CLI 入口** | `boot()`、`openWorkshopWindow`、`studio.lock` / `studio.pid`（自己的进程号，安装器更新时只停这一个进程）、退出清理 | 未拆 |
| **纯工具**（不属于六块，先落地） | `writeJsonAtomic` / `estTokens` / `sessionTokens` / `openaiEffort` / `THINK_LEVELS` | **已搬**（`util.mjs`） |
| **页面模板**（不属于六块） | 引导页/主页 HTML 模板、favicon、服务商预设 | **已搬**（`pages/setup-page.mjs`、`pages/main-page.mjs`、`pages/favicon.mjs`、`provider-presets.mjs`；主文件只 import，路由与占位符替换仍在 `wb-studio.mjs`；`HELP_DOC` 与沙箱页面脚本随主页模板整块搬走） |
| **试运行沙箱**（不属于六块） | 设置面板最后一个页签的后端：forge 脚本发出的事件行怎么解析、怎么下结论（`sandbox-events.mjs`；试运行、启停各一套结论）；核对 forge、起进程、切行、按 PID 杀树，以及启动、停止、重启沙箱服务（`sandbox-runner.mjs`）；参数预设的读、存、删（`sandbox-presets.mjs`）；服务状态的读文件与探测（`sandbox-service.mjs`） | **已落**（新增的四个模块，不是从主文件搬的；预设、服务状态两个模块不存状态，文件路径 / 沙箱根由 `wb-studio.mjs` 传进去） |
| **一键安装部署**（不属于六块） | 试运行沙箱的「🚀 一键安装部署 / 🧩 一键补齐环境」后端：入参与计划（`sandbox-setup.mjs`：`validateSetupInput`、`planSandboxSetup`、`publicSetupPlan`，固定五步与跳过理由、固定警告/错误文案）；阶段链与预检（`sandbox-runner.mjs`：`startSandboxSetup`、`sandboxSetupStatus`、`probeSandboxEnvSync`、`sandboxPullTools`、`sandboxRepoReady`、`stageLimitMs`；白名单环境、取完 forge / 源码后的复核、异常收尾、`finishRun` 幂等、`killSandboxTreeSync` 收 setup）；结论与步骤标签（`sandbox-events.mjs`：`SANDBOX_SETUP_STEPS` / `SANDBOX_SETUP_LABELS` / `SANDBOX_SETUP_STEP_STATES`、`judgeSandboxSetup`）；部署失败后的脱敏诊断与任务文本（`sandbox-events.mjs`：`buildSandboxSetupDiagnostics`、`buildSandboxSetupFixTask`、`maskSandboxSecrets` / `maskSandboxSetupText`、`SANDBOX_SETUP_DIAG_STDERR_CHARS` / `SANDBOX_SETUP_DIAG_DETAIL_CHARS` / `SANDBOX_SETUP_FIX_TITLE`；`sandbox-runner.mjs`：`sandboxSetupDiagnostics`、`recordSetupDiagnostics`（内部，在 `finishRun` 里调用）、`setupStepDetail` 先认上游截断（脱敏前判断：原始说明 501 字等且以「…」结尾），命中时把末尾残缺的凭据片段（含 ://、=、:、sk-、ghp_、Bearer 等特征或未闭合引号）整段换成 <已隐去>，再用 `maskSandboxSecrets` 脱敏、用 `clipText` 把每步说明截到 500 字（工坊这一侧先脱敏、后截断；`detailCut` 按抹尾前原文判断，抹完也保持 true，经诊断传给任务文本）；setup 的 stderr 追加时先 `maskSandboxSetupText` 脱敏再截尾巴）；路由 `GET/POST /api/sandbox/setup`、`GET /api/sandbox/setup/diagnostics`（要 token）、与试运行/启停/更新的互斥、`update.mjs` 的 `canExit` 闸由 `wb-studio.mjs` 接入 | **已落**（`sandbox-setup.mjs` 是纯逻辑模块：零 import、零 Node 模块、不碰文件系统、无状态；`sandbox-runner.mjs` 不导出可变单例，部署记录放在 `createSandboxState()` 的 `setup`，只在内存、不进运行历史、不落盘、不写 `studio.log`，事件行与 stderr 只经要 token 的 `GET /api/sandbox/run` 下发；一次部署结束（成功、失败、超时、取消、起不来都算）时把这一次的脱敏诊断记到 `state.setupDiag`（只留最近一次已结束的部署，下一次部署一开始就清空、工坊重启即无，不落盘、不进日志、不进运行历史），只经要 token 的 `GET /api/sandbox/setup/diagnostics` 下发：能认出来的密钥类内容与网址里的「用户名:密码@」换成 <已隐去>（`maskSandboxSecrets` 含大写环境变量式的 KEY=值 赋值，如 OPENAI_API_KEY=…/PASSWORD=…/TOKEN=…，值支持成对引号、空值不认）、说明、stderr 与环境预检里用户文件夹下的用户名换成 <用户>（环境预检里解释器路径也换），每步说明最多 500 字（先认上游截断、把末尾残缺凭据换成 <已隐去>，再脱敏、后截断；`detailCut` 按抹尾前原文判断，超过 500 字或被上游截断过就记 true，抹完也保持 true）、stderr 只留最后 8192 字（是否超过按原始字数 `stderrRawLength` 判断，超过记 `stderrTruncated`），沙箱文件夹和源码目录两行保留真实路径；部署版任务文本 `buildSandboxSetupFixTask` 只在页面预览时现算（拼文本时从输入来的字符串再过一遍 `maskSandboxSecrets`，每步说明、stderr 等自由文本再过一遍 `maskSandboxSetupText`；先出预览，点「放进输入框(不发送)」才进输入框）；`GET /api/sandbox/setup` 不要 token、只读内存、不调探测、不写盘） |
| **已有插件目录关联**（不属于六块） | 原位关联本机已有半成品插件目录（Issue #55，Phase 1）：`runtime/projects.json` 白名单清单的读、写、去重与上限，按 slug 解析已关联目录，参数预设的 `ext:<slug>` → 持久 `linkId` 映射，只读体检（`neko_plugin_cli check`）与系统目录选择（`projects.mjs`）；路由 `/api/projects*` 与 `ext:` 试运行目标仍由 `wb-studio.mjs` 接入 | **已落**（新增模块，不是从主文件搬的；不存状态，清单文件路径由 `wb-studio.mjs` 传进去） |

`sandbox-events.mjs` 必须是纯逻辑：不碰 `document` / `window`，因为同一份文件原样下发给页面（`GET /api/sandbox-events.js`），页面动态 `import` 之后用的就是服务端切行器的同一套判断。`sandbox-runner.mjs` 不导出可变单例：最近一次试运行的记录与手里那张没用掉的确认许可，由 `wb-studio.mjs` 用 `createSandboxState()` 建好之后传进去；最近若干次试运行的摘要（运行历史，只有白名单字段：其中有参数的键名、没有参数值，不含事件行）也由 `wb-studio.mjs` 持有，在内存里（最多 50 条）；原因标签是宿主回的原值、不是封闭的集合，记之前由 runner 过一遍同一个模块里的 `maskSandboxReasonLabel`——和这次参数值逐字相同的片段换成占位（连 forge 转成大写的写法一起比），认得出是长参数值的半截时整个原因标签不记（记的是 `SANDBOX_HISTORY_REASON_HELD` 那一句占位）；插件只把参数的一小段拼进标签的，工坊认不出来；它也不调用 `console.*`，事件行（里面有 export）只经内存缓冲交给页面，不进任何日志 —— 只在一次试运行结束时由 runner 把存下的行解析一遍、提取上面那条摘要，行本身照旧不落盘。启动、停止、重启沙箱服务（服务状态里的三个按钮，`POST /api/sandbox/service`）也走 `sandbox-runner.mjs`（`startSandboxServiceOp`）：最近一次启停的记录（`kind` 是 `service`，多一个 `action`）和试运行的记录分开放，同是 `wb-studio.mjs` 用 `createSandboxState()` 建好之后传进去的内存里的那一份，下一次启停开始就整体替换——事件行和 stderr 只经内存交给页面，不进运行历史（历史只收试运行）、不落盘、不进日志；它只在用户点了按钮之后由那一个路由调用，模块里没有别的调用方，也没有任何自己发起的路径。阶段队列只从 `SANDBOX_SERVICE_ACTIONS` 取（重启是先 `stop`、后 `start`；沙箱根里没有 `sandbox.json` 时跳过停止、直接启动），执行的是 forge 的 `sandbox.py start --json` 和 `stop --json`，每条只带 `--root` 和 `--json`；带 `--force` 的停止命令面板不执行，只由 `sandboxCommandLines()` 拼成 `stopForce` 一行（不带 `--json`）、随状态应答的 `commands` 给页面，在停止被 forge 拒绝的结果下面当文字显示，不做按钮；停止之后看 `sandbox.json` 还在不在，还在就是没停掉，不起后面的启动（`stageAborted`）。启停和试运行互斥，两个方向都回 429（`trial_running`、`service_busy`），启停进行中更新工坊也回 429。启停的结论 `judgeSandboxServiceOp`（九种）和动作清单都在 `sandbox-events.mjs` 里，和试运行一样只用 status、exit_code、attribution、reason 下判断，页面动态引入之后用的是同一份。两次对比（在运行历史里勾两条并排对照）只有页面用：同一个模块里的 `compareSandboxRuns`，输入就是接口给出的那两条摘要，后端不参与、不落盘；「哪些结论没有总结事件」这条规矩（`summaryNoFinal`）也只有模块里一份，运行历史的字段清单和对比表都调它。复现包（结果卡上「复制复现包」给的那段文字）同样只有页面用：同一个模块里的 `buildSandboxReproPack`（连同换参数值的 `maskSandboxArgValues`、换用户名的 `maskSandboxUserPaths`、给命令行参数加引号的 `sandboxQuoteCmdArg`、定原因标签那一行怎么写的 `sandboxReasonLine`）逐个字段拼出来，在页面上现算，只进剪贴板——不落盘、不进日志、不进运行历史，后端不参与、不碰原始事件行。页面上「有没有参数值可换」问的是同一个模块里的 `sandboxArgsHaveValues`：参数是空对象 `{}` 时算没有，和没带参数一样处理，页面不拿「原文非空」当成带了参数。报错原文和原因标签过和「让 AI 帮我修」同一套规矩（下面说的那一条）：留着长参数值的半截的、刷新页面之后没法核的整段不带。整个复现包、任务文本的最后再整段过一遍 `maskSandboxSecrets`（能认出来的密钥类内容，含大写 KEY=值 赋值，换成 <已隐去>）。结果卡上的「复制失败摘要」是精简的一份，规矩相同（参数值不进、说明原文和原因标签同一套处理、整个摘要过一遍密钥类脱敏与用户名替换），同样只进剪贴板。「让 AI 帮我修」的任务文本（工作区插件与已关联外部插件的、退出码 10、11、14 或事件流没走完的结果卡上点它，先出预览，再由你点「放进输入框(不发送)」放进聊天输入框，不自动发送；输入框里已经有一段时不再追加，只提示。沙箱里已有的插件没有这个按钮：它们的源码不在工作区，哈基米改不到）同样只有页面用：同一个模块里的 `buildSandboxFixTask` 逐个字段拼出来（插件、入口、退出码、归因、原因标签、forge 记下的说明原文——多半是插件抛出来的报错，也可能是 forge、宿主写的——事件里出现过的日志路径；没有总结事件时说明取自七步里第一条没过的那一步，forge 截过的紧跟一行注意；原因标签那一行过同一遍换参数值；最后那句指令归因是 `version` 时改成先核对宿主接口版本，说明整段没带又没有日志路径时不说「看上面的说明」），不带 export、事件原文和结果目录，也不写参数的键名和值；只是说明原文（多半是插件抛出来的报错）里可能回显了参数值——和参数值逐字相同的片段换得掉的换掉，里面留着长参数值连续十几个字的一段的（开头、中间、末尾都算）整段不带（`describeSandboxArgEcho`；只提到同一个目录、或同一个网址前缀下另一条路径的不算半截；原因标签那一行同样处理，认出来就不写标签原文），刷新页面之后页面手里没有参数原文、没法核的也整段不带（2026-12-08 主会话定的；围栏里只放一句占位，原因标签里工坊不认识的原文也不写——认识的那几个是固定的一组字，照旧写）；插件把参数字典打印进报错时，值换掉了，键名多半会留在说明原文里（只有整个字典和参数原文对得上时连键名一起换掉）。最后整段再过一遍 `maskSandboxSecrets`（密钥类内容换成 <已隐去>；用户名照旧不换）。它在页面上现算，只放进输入框——不落盘、不进日志、不进运行历史，在你按发送之前不进会话记录，后端不参与；它走平常的任务通道，没有新的路由。部署失败后的「让 AI 帮我修（部署）」同样只有页面用：同一个模块里的 `buildSandboxSetupFixTask` 拿 `judgeSandboxSetup` 的结论和部署结束时记下的脱敏诊断（`buildSandboxSetupDiagnostics`，由 runner 的 `recordSetupDiagnostics` 在 `finishRun` 里生成、挂在内存里的 `state.setupDiag`，下一次部署一开始就清空）逐个字段拼出来，在页面上现算，只放进输入框——不落盘、不进日志、不进运行历史，在你按发送之前不进会话记录，后端不参与；它走平常的任务通道，没有新的路由；诊断里的沙箱文件夹和源码目录两行保留真实路径（拼文本时只过密钥脱敏），预览里明说不能往公开的地方贴。参数预设（按「插件 + 入口」存的几套参数，二期里唯一把参数值落盘的地方：`runtime/sandbox-presets.json`，明文）由 `sandbox-presets.mjs` 读、存、删：预设文件的路径同样由 `wb-studio.mjs` 传进去，模块不存状态、不调用 `console.*`（参数值和预设名字不进任何日志）；插件引用、入口 id、参数的形状直接用 runner 导出的三条正则和 `normalizeSandboxArgs`，和试运行是同一份规则，不另抄；写文件只走模块自己的「写 `.tmp` → 改名 → 回读核对」（失败时先删掉自己写的 `.tmp`，再把失败交给调用方），不用 `writeJsonAtomic`——它失败时只在控制台说一句，还会留下含参数值的 `.tmp`。服务状态（面板下方那一块：沙箱服务现在在不在）由 `sandbox-service.mjs` 得来：现读 `<沙箱根>/sandbox.json`，按里面的端口用 `node:http` 探宿主的三条只读路由（`/health`、`/plugins`、`/plugin/status`），按里面的进程号探进程在不在——这些都不是事件，页面上逐行标着出处。沙箱根和工坊自己的端口每次由 `wb-studio.mjs` 传进去，模块不存状态、不调用 `console.*`；每次请求都现读、现探，不缓存、不落盘、不进日志，宿主的应答里只取插件 id 和状态两个值。探宿主不用 `fetch`：bun 的 `fetch` 在设了代理变量的机器上会把本机回环地址也交给代理，`node:http` 不读这些变量。状态的六个取值和图标、文字（`SANDBOX_SERVICE_LABELS`）在 `sandbox-events.mjs` 里，服务端定状态、页面照它画，只有这一份。读得少的几处（宁可少给，复核之后补的）：状态文件超过 64 KB 不读（`fileKind` 是 `tooBig`，页面不说 forge 的 stop 也会报错——没读过，不知道；连它在不在都没法确认的 `statError` 也不让人去删文件）；状态文件里的字符串、宿主应答里的 status / 插件 id / 状态都截到 200 个字（`fileCut`、`cut` 标出来是哪一处），宿主给的 status 不是字符串的一律当没有（`null`），不原样往外带；插件最多列 50 条（`more` 报还有几条）；读的时候状态文件正好被 forge 删了（ENOENT、ENOTDIR）按「没有这个文件」走，不说成读不动；连接被掐断、应答头到了正文挂着，都在给定的超时内回来，原因各说各的。取服务状态的时机只有八处：打开页签、一次试运行结束、页面发现工坊重启过（试运行的轮询拿到 404 的那一回）、一次启停结束、启停的轮询拿到 404、启停的请求没被工坊接受（400 / 429 / 503，重取一次好让按钮按现状灰着）、启停的进展连着 10 次没取到（页面不等了）、点「🔄 刷新状态」，没有定时轮询（用例 12 从源码和行为两头管着；面板上那句说明只点了其中的四处，都是寻常会碰到的）。

`projects.mjs`（已有插件目录原位关联，不属于六块）：同样不导出可变单例、不调用 `console.*`，清单文件路径（`runtime/projects.json`）每次由 `wb-studio.mjs` 传入；清单只存白名单字段（`slug` / `linkId` / `dir` / `addedAt`，文件上限 64 KB、最多 100 条），写盘走「写 `.tmp` → 改名 → 回读核对」并清理自己写的 `.tmp`。它不向外接插件目录写入任何文件，取消关联只改 `runtime/projects.json`。关联时按文件系统真实目录（realpath，Windows 忽略大小写）去重；参数预设按持久 `linkId` 隔离（`resolvePresetPluginRef`），解绑后同名目录复用 slug 不会串出旧预设；体检只读运行 `neko_plugin_cli check`（默认超时 30 秒，结果只在当次响应返回、不落盘；页面把它存在内存里，刷新即失，结果卡最多显示前 12 条、带入对话只带前 8 条）；系统目录选择按平台调用原生对话框，无图形环境时返回 `fallback: "manual"` 由页面降级为手填；`pickDirectoryNative` 接受 `opts.prompt`（一键部署外部模式按固定 `purpose:"neko-repo"` 传文案）。`sandbox-runner.mjs` 与 `sandbox-presets.mjs` 也直接 import 这个模块的正则与 `resolveLinkedProject`。

外部插件产物下载也由 `projects.mjs` 解析。`GET /api/projects` 的每条关联带 `artifacts`（位置、文件名、字节数、修改时间）。`GET /api/projects/artifact?linkId=…&which=sibling|dist` 每次按 linkId 查表，只认同级的 `<目录名>.neko-plugin` 和项目内的 `dist/<插件ID>.neko-plugin`。dist 的真实路径须在项目内，产物须是普通文件。服务端打开后复核真实目录、文件路径和文件标识（Linux 还核对 /proc/self/fd 的目标），再从同一个描述符发送附件，不接受路径或文件名，不打包、不写盘。

## 拆分原则（硬约束）

1. **只搬不改**。函数体逐字搬走，调用点靠 import 接上。
   唯一的允许差异：`require("node:fs")` 换成模块顶部 `import`（独立模块不共享父文件的 require 环境）。
2. **一块一提交，每块都跑安全网**：
   ```bash
   bun test test/wb-studio-surface.test.ts   # 对外面必须零变化
   bun test test/wb-studio-smoke.test.ts     # 搬完还能启动、还能回话
   bun test                                  # 既有测试不回退
   ```
3. **对外面变了就是错**。确实要改对外面（加/删路由、改配置键）时，跑
   `UPDATE_SNAPSHOT=1 bun test` 重生成快照，并在 PR 描述里写清改了哪条、为什么。
4. **不新建全局状态**。搬出来的模块不许导出可变单例；需要状态就由调用方传进来。

## 为什么先搬"纯工具"而不是 CLI 入口

字面上的"从外到内"是 CLI 入口先行，但这个文件的外层（`boot()`）直接引用 8 个模块级可变状态
（`config`、`srv`、`backendCfg`、`engineLastError`、`ensureEngine`、`publishLocalToken`…）。
先搬外层，等于要么加一层 context 对象（那是"改"），要么用 `globalThis` 桥接（那是 hack）。

所以实际顺序是**先摘掉零状态的部分，把内层模块先立起来**，等内层都有了明确接口，
外层自然变薄——这也是绞杀者模式（strangler）的常规走法。

## 后续顺序（建议）

1. **纯工具**（已完成）：`util.mjs`
2. **契约（进行中）**：`config.mjs` 已搬 `defaultConfig` / `loadConfig(root)` / `resolvePath`。
   剩下 `loadUserSettings` / `saveUserSettings`、`BACKEND_*` 的读写、token 发布。
   下一步搬 settings 时同样要给函数加显式参数，不再依赖模块级单例。
3. **外部依赖**：`engine.mjs` —— `findChromium` / `detectZcode` / `ensureEngine` / `zcodeRuntimeEnv`。
4. **校验**：`check.mjs`。
5. **发布**：`update.mjs`。
6. **生成**：`session.mjs` / `prompt.mjs`。
7. **CLI 入口**：`boot.mjs` + 主文件只剩 import 与 `boot()`。

## 安装版说明

`src/studio/` 是运行期代码，随包分发（`git archive` 全量打包，不在 `export-ignore` 里）。

但**打包不会因为少了一个模块而失败**：`workbench/build_payload.py` 的 `REQUIRED` 是
出厂检查的白名单，只核对点名的文件在不在、够不够大。新增模块必须同步往 `REQUIRED`
追加一条，否则缺模块的包照样能过检查，装完启动即崩。
`src/studio/util.mjs`、`config.mjs`、试运行沙箱的五个模块（`sandbox-events.mjs`、`sandbox-runner.mjs`、`sandbox-presets.mjs`、`sandbox-service.mjs`、`sandbox-setup.mjs`，最后一个是一键安装部署的纯逻辑模块）、#23 拆出的 `pages/setup-page.mjs`、`pages/main-page.mjs`、`pages/favicon.mjs`、`provider-presets.mjs`、`update.mjs` 以及 #55 的 `projects.mjs` 已经加进去了，后续每搬一块都要补一条。
