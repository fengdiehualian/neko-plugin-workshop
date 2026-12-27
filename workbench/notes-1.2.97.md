# v1.2.97 更新说明

这一版把原来的「专家团」改造成「专家会诊」：多位专家各给一次意见，由主 Agent 汇总，专家之间不互相对话；首轮任务自动会诊，之后由你在界面上手动发起。会诊只走直连 API、有总截止时间、用量单列，并在 3 轮真实 API 实测后修掉了截断、用量记账、错峰与设置保护等问题。同时清理了来源不明的 `system.llm` 与「交付纪律手册 v4」引用、修正了 SDK 文档、补上了出包检查与废弃文件安全清理。

## 怎么更新

- **工坊是 v1.2.96 或更新版本**：在「⚙ 设置」→「⬆️ 更新」里点「检查更新」。客户端会优先下载约 40 MB 的程序更新包 `N.E.K.O.Workbench-Update.zip`（只含程序本体）；运行时、引擎、语料、便携 git、`runtime` 与 `workspace` 都不动。如果本机运行环境与清单登记的运行环境对不上，客户端会自动回退完整安装包。
- **工坊是 v1.2.95 或更早版本**：照旧选 `N.E.K.O.PluginWorkshop-Setup.exe`（GitHub）或 `.part1`、`.part2`、`.part3` 分卷（码云）完整安装；装好后后续更新才会用上程序更新包。
- 试运行、沙箱服务启停或一键部署进行中不能更新，等它结束再点。

## 一、专家会诊（原「专家团」改造）

1. **定位与触发**：专家会诊 = 多位专家各给一次意见，主 Agent 汇总，不做专家互相对话。首轮（会话还没有历史 user 消息，且没有写过「已过首轮」标记）自动触发；之后默认不再自动会诊，改由界面上的手动会诊入口在下一轮任务发起（`consult:true`）。会诊中途被停止、user 消息没有写入的，下次仍算首轮。
2. **只走直连 API 与总截止**：会诊只走当前启用的直连 API（不再落到 CLI/引擎底座）；没有可用直连 API 时跳过并说明原因，主任务照常完成。会诊总截止 90 秒（常量 `EXPERT_PANEL_DEADLINE_MS`），到点取消在途调用并用已有意见继续主任务；单次调用超时与剩余预算取较小值（含主脑路由与重试等待）。
3. **任务隔离与进度**：任务开始即重置带 `taskId` 的会诊进度；旧任务的异步结果不会写进新任务；前端轮询只认本次 `taskId`；设置页显示会诊状态与 9 位专家。
4. **状态与文案**：明确区分 `ok / partial / no_experts / all_failed / rate_limited / deadline / stopped / no_api`，不再把全部失败、超时、限流显示成「无需会诊」；部分成功会说明参与与失败人数及原因，停止显示「用户已停止」。
5. **会诊卡与输入**：每位专家文档增加 `## 会诊卡`（职责 / 不管什么 / 检查要点 / 输出格式，400 字以内，缺卡测试报错），不再截取 260 字人设；专家输入带当前需求与最近上文（先脱敏再按上限截断，排除 notice）；单次调用要求按「结论 / 依据 / 风险 / 建议」四段输出，总上限 300 字（结论 60 / 依据 100 / 风险 70 / 建议 70），没把握要写明，超一点不丢弃、沿用 600 字硬截断。
6. **工坊专用注入与主理人**：首轮之后默认不注入专家块，只有本轮真的做了会诊并拿到意见才注入；不再注入主理人文档抽出的「团队总原则」，改为工坊专用短文本（意见仅供参考、工坊规则优先、本轮不套用 forge 门禁、对用户说大白话）。主理人从专家列表与模型下拉中完全隐藏，列表下写「意见由主 Agent 汇总」；旧配置里主理人的设置被忽略并在首次加载时清理。
7. **用量统计**：会诊 token 明细只存 `expertPanel.usage`，会话另外记专家累计（`expertTokens`）并并入 `s.totalTokens`（已核实不参与上下文压缩判断）；主脑路由选专家的调用也计入；拿不到用量存 `null`，界面显示「未统计」，合计按 0 加。用户中途停止会诊时，停止前已实际消耗的会诊 token 也会计入会话累计与 `/api/usage/stats`（不写消息、不置已过首轮）。
8. **同时修复的真实 API 实测问题（3 轮）**：识别 `finish_reason=length` 等截断与过短输出，不再把半句意见当成功注入，截断时提高预算重试一次（专家/路由 `max_tokens` 2048，重试 4096）；404 且上游指明模型不存在时提示「模型不存在或模型名不对」，不再一律提示检查 Base URL，失败原因上限 120 字并保留模型名；并发 worker 改为共享错峰调度槽；`/api/experts`、`/api/experts/model` 加任务中保护（429），任务进行中不改会诊配置；9 张会诊卡的输出格式与四段模板对齐。

## 二、SDK 文档与来源清理

- 删除来源与许可不明的 `experts/neko-plugin-ops/references/system.llm` 及全部引用，清掉「交付纪律手册 v4」、T1、「宪法」「本宪法优先」和 `[FACT]` 类标签；团队总原则用自己的话重写为 6 条以内（先说结论、没把握就说明、不编造、代码要完整可运行、调用宿主能力前先查证、不迎合）。
- 按 N.E.K.O 官方模型文档修正 `ctx.models` 用法：`client = await self.ctx.models.get_client()`，`client.chat.completions.create(model="summary", messages=[...], max_completion_tokens=400)`；model 填 `plugin.toml` 里声明的用途名，`[plugin.models.summary]` 与 `[permissions.require] "plugin_sdk.models:invoke"` 一并写清；client 在用到它的函数内现取、不存 `self`、不关闭；模板删除 `ctx.models.<model>()` 与 entry-404 行的 `@message`；`plugin.toml` 必填字段补 `id`；去掉不存在的 `neko-plugin-sdk` skill 引用并改指真实存在的 `neko-plugin-dev`；该口径连同出处补进 `packs/neko-plugin/skill/neko-plugin-dev/references/sdk-reference.md`、`plugin-toml.md`、`SKILL.md`。
- 主理人文档删除自动安装第三方工具、关闭钩子等内容，补上底座不支持多 Agent 时的降级流程（不伪造多角色发言、按单 Agent 直调路由表逐视角自查并一次汇总、告知用户已降级）。
- 同步重生成 `THIRD_PARTY_NOTICES.md` 与 `workbench/notices.json`。

## 三、出包检查与废弃文件清理

- `workbench/build_payload.py` 的必查清单与 `workbench/check_package.ps1` 加入专家文件（插件清单、专家文档、`intro.html`、README 等）；`build_linux.py` 自动跟随。
- 新增精确清理名单 `workbench/retired-files.json`（目前只有 `experts/neko-plugin-ops/references/system.llm` 一项）与 `workbench/cleanup-retired.ps1`：只按完整相对路径删除，不用通配符、不删目录；只有文件哈希与旧发行版一致才删，对不上保留并写入 `<安装目录>\retired-files.log`；只在全部解压/校验成功后执行；`runtime/`、`workspace/`、`wb-studio.config.json`、`market-corpus/`、`_engine/`、`_tools/` 与名单外文件一律不碰。瘦身更新与完整 Setup 更新链都接入清理。
- 注意：旧版客户端自带的旧解压脚本不认识清理逻辑，从旧版首次经瘦身包升级到本版时旧的 `system.llm` 不会被删（也不会重新下发，它已不在新包里）；装到本版后下一次瘦身更新或新版完整安装包更新会清理，全新安装本就没有该文件。

## 四、上游截断残段与状态提示（1-2）

- 部署诊断/任务文本仍先脱敏再截断；新增对上游已截断末尾残段的抹除（凭据特征/未闭合引号整段换成 `<已隐去>`，不误删普通文本），`detailCut` 按抹掉残段之前的原文判断，抹完仍保持 true；提示文案改为「这段说明只带了开头部分（最多 500 字），后面没有了」。

## 五、注意事项

- 安装包仍然没有数字签名；Windows 弹出「已保护你的电脑」时点「更多信息」→「仍要运行」。
- 专家包 `experts/neko-plugin-ops/.codebuddy-plugin/plugin.json` 的 `name` 与 `displayName.zh` 保留原名，避免影响外部底座导入；「专家会诊」用于工坊界面和工坊自己的说明。外部专家包文档、历史更新说明与第三方声明中的「专家团」专名未改。
- `plugin.json` 的展示名保留导致专家模式注入块里仍会出现原专家包展示名；界面状态文案仍保留「主理人直接回答」字样。
- 会诊只走直连 API，仅配置 CLI/ZCode 底座的用户会看到「没有可用的直连 API，已跳过会诊」；`/api/usage/stats` 对拿不到用量的会诊轮次会记 1 项「未统计」。
- 真实 API 测试使用模拟与真实模型混合验证；未在真实 Linux/外部底座环境实测会诊降级，也未在真实浏览器手工点击验证。
- 升级不换旧的运行时与引擎，也不覆盖已有语料与 `workspace`；`market-corpus/plugin-forge` 的刷新规则与 v1.2.96 相同。

## 六、发版前实测

- 阶段 1–4 各自通过独立复核与完整门禁（`bun test` + `static_check.py` + `syntax_check.py`）。
- 3 轮真实 API 实测（首轮自动、第二轮默认不自动、手动会诊、进度隔离、用量、全部失败、300ms 总截止）全部通过，最终回归实测 12/12 通过；最终完整门禁 `bun test` 1443 pass / 35 skip / 0 fail（1478 条、57 文件），static/syntax 通过。
- 源码同步删除与告警处理：出包前核对专家文件、清理名单只含一项精确路径与旧哈希，不碰用户数据。
