# 第三方内容许可声明(THIRD_PARTY_NOTICES)

本文件由 `node workbench/collect_notices.cjs` 生成,记录仓库内**第三方来源**的许可情况。
改内容后请重跑生成脚本,别手改数字——issue #8/#13 抱怨过「声明与事实不符」。
要改说法就改生成器:本文件是整文件覆盖写的,手改的内容下一次重跑就没了。提交前跑 `node workbench/collect_notices.cjs --check`,它只比对不写盘,与生成器输出不一致就退 1。

## 0. 重要:市场语料随 Windows 安装包分发(v1.2.64 至 v1.2.88 不随包)

`market-corpus/` 是第三方插件源码的快照。它的分发口径变过两次,如实写在这里:

- **v1.2.64 至 v1.2.88:不随包分发。**`.gitattributes` 对 `market-corpus/**` 设了 `export-ignore`,`git archive` 产出的安装载荷不含它;
  需要的人在自己的机器上跑 `node workbench/fetch_corpus.cjs` 自行拉取。
- **v1.2.89 起:随 Windows 安装包 `N.E.K.O.PluginWorkshop-Setup.exe` 分发。**用户(项目维护者)2026-12-08 定「把所有要用到的全部放进 exe」,
  语料全部放进去:安装包里带一份 `corpus.tar.xz`(由 `workbench/build_extras.py` 从发版标签指向的 git 树原样取出),
  安装器在工坊文件夹里没有 `market-corpus` 时把它解进去,已有的语料不动。来源与完整性登记在 `workbench/extras_bundle.json`。

这样做意味着什么,照实说:下表里「未声明」与「未识别」的那些目录,上游**没有授予再分发许可**;GPL / AGPL / LGPL 的那些带有 copyleft 条款。
项目维护者在知悉这一点之后仍然决定随包分发全部 129 个目录。每个目录自带的 LICENSE / COPYING / NOTICE 文件原样在 `market-corpus/<目录>/` 里。
如果你是其中某个插件的作者、不希望它被这样分发,请提 issue,下一个版本会移除。

语料**仍然不进 `payload.zip`**(工坊的程序更新只覆盖程序本体,不改写用户机器上的语料),`workbench/build_payload.py` 的禁含清单与
`workbench/check_package.ps1` 都照旧拦着它。

> 老用户不受影响:覆盖安装只解包写入载荷里存在的文件,不会删除本机已有语料。

## 1. 市场语料 `market-corpus/` 的许可判定

共 **129 个插件源码目录**,取自官方市场接口(2026-10-26 抓取)。
判定顺序:仓库里的 LICENSE/COPYING 正文(含 `src/` 层级与大小写变体)→ `plugin.toml` 的 license 字段。

| 判定结果 | 目录数 |
|---|---|
| 未声明(仓库里没有可识别的 LICENSE) | 84 |
| Apache-2.0 | 23 |
| MIT | 12 |
| GPL | 5 |
| AGPL | 4 |
| LGPL | 1 |

两类「不是许可」的情况要分开看:

- **有 LICENSE 文件但未识别条款(0 个)**:文件在,但正文是我们没匹配上的写法。
  这类**不代表无许可**,需要逐个肉眼确认。
- **未声明(84 个)**:仓库里根本没有可识别的 LICENSE 文件。
  上游没有授予再分发许可,按「版权所有」对待:工坊只把它当本地阅读参考,**不复制其代码进生成物**;
  它随 Windows 安装包分发是 v1.2.89 起项目维护者知悉后做的决定(见第 0 节)。

<details><summary>无 LICENSE 文件的 84 个</summary>

- `agent_bridge`
- `ai_learns_to_drive`
- `anysearch`
- `apibook`
- `app_launcher`
- `autocad_assistant_tool`
- `better_web_search`
- `bililearn_bridge`
- `bili_viewer`
- `browser_skill`
- `call_mom`
- `card_master`
- `catgirl_daily_planner`
- `civ6_buddy`
- `claude_code_adapter`
- `codex_adapter`
- `code_sandbox`
- `course_schedule`
- `development_aide`
- `dsh_bridge`
- `forever_companion`
- `from_the_heart`
- `galgame_plugin`
- `genshin_game_buddy`
- `luogu`
- `media_generator`
- `meeting_insight`
- `miao_miao_bump`
- `minesweeper`
- `mini_games`
- `mock_stock_meow`
- `mood_state`
- `mo_realistic_adjutant`
- `neko_163mail`
- `neko_assessment`
- `neko_calabiqiu`
- `neko_clipboard_watcher`
- `neko_community_chat`
- `neko_diary`
- `neko_done_bridge`
- `neko_fishpower`
- `neko_jam_band`
- `neko_ledger`
- `neko_live_album`
- `neko_mail`
- `neko_mail_agently`
- `neko_mcp_serve`
- `neko_natural_command`
- `neko_sous`
- `neko_study_copilot`
- `neko_survivors`
- `neko_tlm`
- `neko_translate`
- `neko_video`
- `neko_voice_bridge`
- `neko_warthunder`
- `neko_weather`
- `plugin_database`
- `plugin_knowledge_base`
- `plugin_skill_manager`
- `pvz_agent`
- `qqbot_bridge`
- `qq_auto_reply`
- `screen_reader`
- `shell_cmd`
- `skill_compat`
- `source_player`
- `steam_manager`
- `store_search`
- `sts2_autoplay`
- `suno_cn_music`
- `sys_monitor`
- `tarot`
- `tavily_search`
- `tc_companion`
- `testbench`
- `tfwr_companion`
- `web_searching`
- `wechat_integration`
- `workbench_installer`
- `writer_power_analysis`
- `xiyin_pavilion`
- `yuilock`
- `yui_home`

</details>

## 2. 逐目录明细

| 目录 | 判定 | 依据 | plugin.toml 里写的 license |
|---|---|---|---|
| `agent_bridge` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `ai_learns_to_drive` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `anysearch` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `apibook` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `app_launcher` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `autocad_assistant_tool` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `better_txt_output` | Apache-2.0 | `src/LICENSE` | — |
| `better_web_search` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `bilibili_integration` | Apache-2.0 | `src/LICENSE` | — |
| `bililearn_bridge` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `bili_viewer` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `browser_skill` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `call_mom` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `card_master` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `catgirl_daily_planner` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `civ6_buddy` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `claude_code_adapter` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `codex_adapter` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `code_sandbox` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `course_schedule` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `coyote_control` | MIT | `src/LICENSE` | — |
| `custom_music_list` | Apache-2.0 | `src/LICENSE` | — |
| `data_backup` | Apache-2.0 | `src/LICENSE` | — |
| `deepseekharness_bridge` | Apache-2.0 | `src/LICENSE` | — |
| `development_aide` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `dsh_bridge` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `endless_test` | MIT | `src/LICENSE` | — |
| `forever_companion` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `from_the_heart` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `galgame_plugin` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `genshin_game_buddy` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `git_memory` | LGPL | `src/LICENSE` | — |
| `hearthstone_companion` | MIT | `src/LICENSE` | — |
| `hitokoto` | MIT | `src/LICENSE` | — |
| `hsr_companion` | AGPL | `src/LICENSE.md` | — |
| `juno_bridge` | GPL | `src/LICENSE` | — |
| `kards_companion` | AGPL | `src/LICENSE` | — |
| `keyboard_controller` | Apache-2.0 | `src/LICENSE` | — |
| `ksp_bridge` | GPL | `src/LICENSE` | — |
| `luogu` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `mail_all` | MIT | `src/LICENSE` | — |
| `mcbot_bridge` | MIT | `src/LICENSE` | — |
| `media_generator` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `meeting_insight` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `miao_miao_bump` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `mijia` | MIT | `src/LICENSE` | — |
| `minecraft_autonomous` | Apache-2.0 | `src/LICENSE` | — |
| `minesweeper` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `mini_games` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `mock_stock_meow` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `moneta_fx` | MIT | `src/LICENSE` | — |
| `mood_state` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `mo_realistic_adjutant` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_163mail` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_ads` | Apache-2.0 | `src/LICENSE` | — |
| `neko_arcade` | Apache-2.0 | `src/LICENSE` | — |
| `neko_assessment` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_calabiqiu` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_clipboard_watcher` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_community_chat` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_diary` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_done_bridge` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_fishpower` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_jam_band` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_ledger` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_live` | AGPL | `src/LICENSE` | — |
| `neko_live_album` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_mail` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_mail_agently` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_mcp_serve` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_morning_brief` | Apache-2.0 | `src/LICENSE` | — |
| `neko_natural_command` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_pawpilot` | Apache-2.0 | `src/LICENSE` | — |
| `neko_perf_saver` | Apache-2.0 | `src/LICENSE` | — |
| `neko_rimworld` | MIT | `src/LICENSE` | — |
| `neko_sous` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_stellaris` | Apache-2.0 | `src/LICENSE` | — |
| `neko_study_copilot` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_survivors` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_terraria` | Apache-2.0 | `src/LICENSE` | — |
| `neko_tlm` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_token_monitor` | Apache-2.0 | `src/LICENSE` | — |
| `neko_translate` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_video` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_voice_bridge` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_warthunder` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_weather` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `neko_wows` | Apache-2.0 | `src/LICENSE` | — |
| `openrails_copilot` | MIT | `src/LICENSE` | — |
| `phone_workflows` | AGPL | `src/LICENSE` | — |
| `plugin-forge` | MIT | `src/LICENSE` | — |
| `plugin_database` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `plugin_knowledge_base` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `plugin_skill_manager` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `proactive_recommender` | Apache-2.0 | `src/LICENSE` | — |
| `pvz_agent` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `qqbot_bridge` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `qq_auto_reply` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `quote_extract` | MIT | `src/LICENSE` | — |
| `recall` | Apache-2.0 | `src/LICENSE` | — |
| `screen_reader` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `selfie` | Apache-2.0 | `src/LICENSE` | — |
| `sfs_bridge` | GPL | `src/LICENSE` | — |
| `shale_core_lib` | Apache-2.0 | `src/LICENSE` | — |
| `shell_cmd` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `skill_compat` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `source_player` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `sp2_copilot` | GPL | `src/LICENSE` | — |
| `space_launch` | GPL | `src/LICENSE` | — |
| `steam_manager` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `sticker_manager` | Apache-2.0 | `src/LICENSE` | — |
| `store_search` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `sts2_autoplay` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `study_companion` | Apache-2.0 | `src/LICENSE` | — |
| `suno_cn_music` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `sys_monitor` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `tarot` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `tavily_search` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `tc_companion` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `teach_sister_drive` | Apache-2.0 | `src/LICENSE` | — |
| `testbench` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `tfwr_companion` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `web_searching` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `wechat_integration` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `workbench_installer` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `writer_power_analysis` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `xiyin_pavilion` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `yuilock` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |
| `yui_home` | 未声明(仓库里没有可识别的 LICENSE) | 无 LICENSE 文件 | — |

## 3. 随包分发的运行时

工坊安装包(`payload.zip`)除本仓库源码外,只额外携带 `workbench/zcode_bundle.json` 登记的三件,以及其中两件的许可全文:

| 条目 | 作用 | 来源与许可 | 许可全文在包里的位置 |
|---|---|---|---|
| `_zcode/node.exe` | 跑 ZCode 底座的 Node 运行时 | Node.js 官方发行版二进制(版本 `v24.14.0`,取自 https://nodejs.org/dist/v24.14.0/),MIT 及随附第三方许可 | `_zcode/LICENSE`(官方 win-x64 发行包根目录的 LICENSE `node-v24.14.0-win-x64/LICENSE`,原样,取自 https://nodejs.org/dist/v24.14.0/node-v24.14.0-win-x64.zip) |
| `_zcode/zcode.cjs` | ZCode CLI 主体 | **Apache-2.0**(上游 https://github.com/zai-org/ZCode,见其仓库 LICENSE);版本 0.16.5;随 ZCode 官方发行版分发(客户端内置 CLI bundle,非本仓库构建产物);工坊不修改其内容,仅随包放置 | `_zcode/LICENSE-APACHE-2.0.txt`(Apache-2.0 许可全文,Apache 官方原文,取自 https://www.apache.org/licenses/LICENSE-2.0.txt) |
| `_zcode/provider/zcode-builtin.json` | 工坊内置 provider 清单 | 本仓库生成,随本仓库许可 | —(本仓库自己的文件) |

`_engine`(OpenCode 编译版)在 v1.2.88 及以前从来不进安装包,v1.2.89 起随 Windows 安装包另带(见 3.3)。`_bin`、`_py`、`_site` 自 v1.2.26 起不进 `payload.zip`(issue #30 拍板:`start.cmd` 留包、依赖目录不进包,
check_package 必查与 NOTICES 两条口径就此对齐)——但 `start.cmd` 离了 bun 起不来,所以 **v1.2.87 之前官方安装包只能给老用户升级,新机器装完启动不了**。
v1.2.87 起这三样另成一个运行时包 `NEKO-runtimes-win-x64.zip`,放在同一个发布页:安装器发现缺运行时(新机器)时自己下载它,
核过钉在安装器里的 SHA256 再解进安装目录;已有的安装不动它原有的运行时。包内 `start.cmd` 是启动入口,只要求随包的 bun、node 与主程序在,不再要求引擎。
v1.2.89 起安装器不再联网下载:运行时包原样打进了 `Setup.exe`,新机器首装不用联网(见 3.3)。

### 3.1 Windows 首装的运行时包 `NEKO-runtimes-win-x64.zip`

由 `workbench/build_win_runtimes.py` 在 Windows 上组装;下载地址、版本与 sha256 都登记在 `workbench/win_bundle.json`,工坊不修改它们的内容,只随包放置。
(v1.2.87 至 v1.2.88 不并进 `Setup.exe` 的原因:合计超过 100 MB,码云发布页单个附件传不上去,而码云通道的应用内更新必须是单文件;
v1.2.89 起按用户决定并进了 `Setup.exe`,它因此超过 100 MB:码云发布页上那一版没有放安装包,v1.2.90 起那边按分卷放,运行时包与清单照旧。)

| 条目 | 来源与许可 | 许可全文在包里的位置 |
|---|---|---|
| `_bin/bun.exe` | Bun 官方发行版二进制(版本 `1.4.2`,baseline 构建)。Bun 本身是 MIT;它静态链接的 JavaScriptCore / WebKit 是 LGPL-2,连同静态链接的其它库,许可以 Bun 上游的 LICENSE.md 为准 | `_bin/LICENSE.md`(Bun 上游 LICENSE.md 原样) |
| `_py/` | CPython 3.11(python-build-standalone 项目的构建,版本 `3.11.18+20261201`,install_only_stripped),PSF License 2.0 及随附的第三方许可 | `_py/LICENSE.txt` |
| `_site/` | 按 `workbench/requirements-linux.txt`(两端共用的清单)用随包 Python 原生安装的第三方 Python 包,各包的许可见各自的 dist-info | 包根目录的 `WINDOWS-RUNTIMES-NOTICES.md`(索引与 `_site` 许可表,构建时生成) |

`_py/` 里随包的其它库文件(OpenSSL、libffi、SQLite、Tcl/Tk、zlib 的 `.dll` 与 MSVC 运行库)列在 `WINDOWS-RUNTIMES-NOTICES.md` 的表里,
与 `RUNTIME_INFO.json` 的 `pySharedLibs` 字段;这些库的许可全文不在本包内,见各项目的发布页。运行时包**不带 `_engine`**(引擎自 v1.2.89 起由安装器另带,见 3.3)。

### 3.2 Linux 首装包额外随带的运行时

上面「不进 `payload.zip`」说的是 Windows 的更新载荷。Linux 首装包 `N.E.K.O.PluginWorkshop-linux-x64.tar.gz`(由 `workbench/build_linux.py` 在 Linux 上组装)为了让用户解压后直接能用,**另外随包携带**下表的运行时;
它们不进 Windows 的 `payload.zip`。下载地址、版本与 sha256 都登记在 `workbench/linux_bundle.json`;工坊不修改它们的内容,只随包放置。

| 条目 | 来源与许可 | 许可全文在包里的位置 |
|---|---|---|
| `_bin/bun` | Bun 官方发行版二进制(版本 `1.4.2`)。Bun 本身是 MIT;它静态链接的 JavaScriptCore / WebKit 是 LGPL-2,连同静态链接的其它库,许可以 Bun 上游的 LICENSE.md 为准 | `_bin/LICENSE.md`(Bun 上游 LICENSE.md 原样) |
| `_zcode/node` | Node.js 官方 linux-x64 发行版(版本 `v24.14.0`,与上表 `_zcode/node.exe` 同版本),MIT 及随附第三方许可 | `_zcode/LICENSE`(Node 官方发行包根目录的 LICENSE 原样) |
| `_py/` | CPython 3.11(python-build-standalone 项目的构建,版本 `3.11.18+20261201`),PSF License 2.0 及随附的第三方许可 | `_py/lib/python3.11/LICENSE.txt` |
| `_site/` | 按 `workbench/requirements-linux.txt` 用随包 Python 原生安装的第三方 Python 包,各包的许可见各自的 dist-info | 包根目录的 `LINUX-RUNTIMES-NOTICES.md`(索引与 `_site` 许可表,构建时生成) |

`_zcode/zcode.cjs` 与 `_zcode/provider/zcode-builtin.json` 两端逐字节相同(从已发布的 Windows 安装包里原样取出,登记见 `workbench/zcode_bundle.json`)。
两份许可全文两端都带、放在同名位置:`_zcode/LICENSE` 两端不是同一串字节(各取自本平台官方发行包根目录,哈希分别登记在 `linux_bundle.json` 与 `zcode_bundle.json`);
`_zcode/LICENSE-APACHE-2.0.txt` 两端是同一串字节(仓库里的 `workbench/licenses/Apache-2.0.txt`)。
Linux 首装包**不带 `_engine`**,也不带市场语料与便携版 git(v1.2.89 的「全放进 exe」目前只做了 Windows 安装包)。

### 3.3 v1.2.89 起 Windows 安装包 `N.E.K.O.PluginWorkshop-Setup.exe` 另带的三件

用户(项目维护者)2026-12-08 定「把所有要用到的全部放进 exe」「码云先不管」。v1.2.89 起 `Setup.exe` 里除了载荷和 3.1 的运行时包,还带下表三件。
它们不进 `payload.zip`(工坊的自更新只覆盖程序本体),由安装器在工坊文件夹里缺什么补什么,用户已有的原样保留;
来源、版本与 sha256 登记在 `workbench/extras_bundle.json`,组装脚本是 `workbench/build_extras.py`(出包前后各核一遍,任何一项对不上就不出包);工坊不修改它们的内容,只随包放置。

| 条目 | 来源与许可 | 许可全文在包里的位置 |
|---|---|---|
| `_engine/opencode-cli.exe` | OpenCode 编译版(用 Bun 1.3.14 编译的单文件程序),取自本项目 https://github.com/fengdiehualian/neko-plugin-workshop/releases/tag/v1.2.3 发布的 `NEKO.PluginWorkshop-Portable.zip` 里的 `_engine/opencode-cli.exe`(sha256 `586276428e59…`),**MIT**。它的上游仓库地址与 OpenCode 版本号在本项目里没有登记过,如实写在这里;编译它的 Bun 本身也是 MIT | `_engine/LICENSE-OpenCode.txt`(OpenCode 上游仓库的 MIT 全文原样,取自 https://raw.githubusercontent.com/anomalyco/opencode/ef3fd5900fd33289576ea7853afacb3c2b06bf33/LICENSE) |
| `market-corpus/` | 第三方插件源码快照(129 个目录,在 `corpus.tar.xz` 里),许可逐目录不同:见第 0 至 2 节 | 各目录自带的 LICENSE / COPYING / NOTICE |
| `_tools/git/` | Git for Windows 的官方便携版 MinGit(版本 `2.56.1.2`,官方 zip `MinGit-2.56.1.2-64-bit.zip` 原样,不重打包,sha256 `e9a9cad9be79…`);**GPL-2.0**(带 Git for Windows 的例外条款)。它自带的第三方组件(curl、OpenSSL、zlib 等)各按其许可 | `_tools/git/LICENSE.txt`(根目录);各组件的许可全文在 `_tools/git/` 下的 `share/licenses/` 目录里 |

运行时包 `NEKO-runtimes-win-x64.zip` 从 v1.2.87 起用的是同一份组装产物(v1.2.89 没有重新组装,里面的文件逐字节不变),
所以它附带的 `WINDOWS-RUNTIMES-NOTICES.md` 还是 v1.2.87 生成的那一份,开头有两句是 v1.2.89 之前的做法:「安装包在新机器上首次安装时,会从发布页取回 `NEKO-runtimes-win-x64.zip`」
和「`_engine`(OpenCode 引擎)不在包里:安装包从来不带它」。以本节为准:v1.2.89 起安装包里就带着运行时包和 OpenCode 引擎。
生成器 `workbench/build_win_runtimes.py` 里的说法已经改过,下一次重新组装运行时包时这两句会跟着更新。

## 4. 仓库里的第三方文本与副本(逐条实测)

### deep-dive(neko-plugin-dev 深度专题):钉版 + 按需拉取,仓库不存正文

- 上游仓库:HMUG12/Project_Neko-plugin_skill(MIT;版权人见其 LICENSE。PR #14 评审后按「文档出库」口径落地)
- 钉版:版本 `4.3.1` / commit `7f653518c911482fdd533a758c0fd4814ab23ebe`;`archive_sha256` `64ec2dedcd47dd25d84ecacb440fcf3fd5eebc48b2c81ac2970e74b62b1db460`;树哈希 `computedHash` `a758ac4542d067e0a3f6098a12bc1cc149b148f6edf0b8d8f30d9f33d68bee30`
- 拉取入口:`node workbench/pull_skill_docs.cjs`(以本钉版为准);**正文不随安装包分发**,装机版按需自取


以前这一段最容易被含混过去:把 `references/**` 整片说成「本仓库文档」。这里按实测分开写。

- `market-examples/shell_cmd`:5 个文件,与 `market-corpus/shell_cmd` 逐字节相同,许可判定:**未声明**(仓库里没有 LICENSE 文件)
- `market-examples/sys_monitor`:5 个文件,与 `market-corpus/sys_monitor` 逐字节相同,许可判定:**未声明**(仓库里没有 LICENSE 文件)
- `market-examples/tavily_search`:6 个文件,与 `market-corpus/tavily_search` 逐字节相同,许可判定:**未声明**(仓库里没有 LICENSE 文件)

处理方式:这三份是语料里三个「许可未声明」目录的同内容副本,**不进 `payload.zip`**:`market-examples` 与 `market-examples/**` 都设了 `export-ignore`,
`build_payload.py` 的 FORBIDDEN 与 `check_package.ps1` 的禁含清单同样拦住它;开发仓里仍保留(要读源码时它是现成的精读范例)。
装机版读 `market-corpus/<目录>/src`:v1.2.89 起 Windows 安装器自带语料,没有的话用本机 `node workbench/fetch_corpus.cjs` 取回。

### `reuse_before_build`(先搜后建,`1-dcjiang/neko-reuse-before-build`)

- 上游:`1-dcjiang/neko-reuse-before-build`,**MIT**,版权人 `1-dcjiang`(上游 `src/LICENSE`)。2026-11-25 核对(钉版升 0.3.23 后复核,许可未变)。
- 引用范围:37 个文件(插件源码、`skills/reuse-before-build/` 正典与 references/scripts)。
- **正文不进本仓库**:上游 commit `32cdf400e6857652496aae455b68e5766cdfb877`(版本 `0.3.23`)钉在
  `market-corpus/corpus.lock.json` 的 `reuse_before_build` 条目(`vendored:false`,只记 source / 完整 SHA / 树哈希),
  用时 `node workbench/pull_rbb.cjs` 拉到 `market-corpus/reuse_before_build/src`。钉版详情见
  `packs/neko-plugin/skill/neko-plugin-dev/references/rbb-pin.json`。
- 分发口径:**不随包分发**。正文不在仓库里,所以既不进 `payload.zip`,也不在 v1.2.89 起随 Windows 安装包分发的 `corpus.tar.xz` 里(那一份是从 git 树里取的);
  `build_payload.py` 经 `git archive` 生成的载荷不含这份源码,但 `make-exe.ps1 -Stage` 按工作树压缩,不遵守 `export-ignore`——若 `$Stage` 里已有拉取的正文,
  先删除 `market-corpus/reuse_before_build` 再打包,或改用 `build_payload.py`。
  引用方若要把正文随包带上,必须自行补上游 MIT 全文与版权声明。
- 与第 5 节的关系:这批是上游版权文本,不属于「本仓库生成物」,不适用本仓库 MIT。

### `plugin-forge`(插件制造专家团,`fengdiehualian/plugin-forge`)

- 上游:`fengdiehualian/plugin-forge`,**MIT**(依据本机语料的 `src/LICENSE`,每次生成时现读;版权人 `云朵 (HorizonCloudy)`)。另有一份 `NOTICE`,是署名与设计致谢,自己写明不附加许可条件。
- **fork 来源**:`fengdiehualian/plugin-forge` 是 N.E.K.O 插件工坊维护者的 fork,**经原作者同意 fork**;原上游 `HorizonCloudy/plugin-forge` 已归档(只读)。版权声明与许可全文(`src/LICENSE`、`src/NOTICE`)原样保留,正文未改,commit、`archive_sha256`、`computedHash` 与上游归档时的 main 相同。
- **正文在开发仓库里**:v1.2.64 至 v1.2.88 不进安装包,v1.2.89 起随 Windows 安装包分发(见第 0 节)。上游 `main` 上的完整提交 `769e6e6aeefbae794b98e8e0d7c04690bcdd2725`(版本 `2.9.0`,照上游的 `plugin.json`);`archive_sha256` `0f1203bef97abdbc12c20d47bf48e7cdc170c380b5d83dbeaff2b32289616c60`;树哈希 `computedHash` `5a877432a39de772042c3def1b19f5a366b7105d8008f9f19935f2d211b786d2`;共 85 个文件,落盘在 `market-corpus/plugin-forge/src`。
- **为什么锁提交、不锁标签**(issue #51):工坊的试运行面板要调 forge 的 `sandbox.py run` 子命令,它在 `v2.9.0` 标签之后才加进 `main`,标签指向的提交里还没有。所以 `ref` 如实写 `main`、不写成标签;上游发了含 `run` 的标签就切回标签。
- 拉取与核对:`node workbench/pull_forge.cjs`。钉版记了两处:`market-corpus/corpus.lock.json` 的 `plugin-forge` 条目与 `packs/neko-plugin/skill/neko-plugin-dev/references/forge-pin.json`,两处不一致由 `test/forge-wire.test.ts` 拦。
- 分发口径:**v1.2.89 起随 Windows 安装包分发**——在 `corpus.tar.xz` 里,与整个语料一起;上游的 MIT 全文与版权声明(连同其 `NOTICE`)都在语料目录里原样带上。
  它**不进 `payload.zip`**:语料在开发仓库里(git 跟踪),`market-corpus/**` 仍是 `export-ignore`,`build_payload.py` 经 `git archive` 生成的载荷不含它,
  `FORBIDDEN` 与 `check_package.ps1` 的禁含清单同样拦着。`make-exe.ps1 -Stage` 按工作树压缩,不遵守 `export-ignore`——那条路不要带着 `market-corpus` 出包。
- 与第 5 节的关系:这批是上游版权文本,不属于「本仓库生成物」,不适用本仓库 MIT。

### `experts/neko-plugin-ops/`(专家团文本)

该团 `README.md` 自陈:多名成员的能力**吸收自**开源 agent 集合
[msitarzewski/agency-agents](https://github.com/msitarzewski/agency-agents) 与其中文版
[jnMetaCode/agency-agents-zh](https://github.com/jnMetaCode/agency-agents-zh)。
两个上游 2026-11-16 实测**均存在、均为 MIT**(GitHub API license=MIT)。
所以这里是「按 MIT 分发并保留上游署名」,不是「本仓库原创」;逐文件的对应关系尚未建立,
下表先把现状哈希钉住,日后改动或补映射时能看出差异。

| 文件 | 字节 | SHA-256(现算) |
|---|---|---|
| `experts/neko-plugin-ops/references/neko-market-patterns.md` | 4548 | `3d894196387c8d073d24e3f5ad1c2a5c7754f09a4bd6157d658a5ead1fd97d4b` |
| `experts/neko-plugin-ops/references/neko-sources.md` | 4321 | `f1141873df69bd9fdf0587fcb0ee70c00758f10e36758dd6d4cef7515c318d8c` |
| `experts/neko-plugin-ops/references/plugin-system-prompt-template.md` | 4591 | `9cac202208b9f5478e8e0c9df62f9061f6f504b57f4d41d8d41471605a87a617` |
| `experts/neko-plugin-ops/references/system.llm` | 50125 | `82e012e0c7510af66e7b690370e1c8e79ff38b0bcd892f5e5adcb199d7a6d9d1` |
| `experts/neko-plugin-ops/agents/neko-architect.md` | 2753 | `c367d8506c199c92448c40a6adf08c7ad9cf82560a049cdadb2b514436e56cbb` |
| `experts/neko-plugin-ops/agents/neko-planner.md` | 2003 | `4a87cb708e41e7a5f54fdd97d8abcb4e6838d4e3fb35019f96869f3c5fc27664` |
| `experts/neko-plugin-ops/agents/neko-plugin-dev.md` | 3395 | `c0db54c42b2c477605a21d293d3bb744c012e142964fddfa277a08271fecf34f` |
| `experts/neko-plugin-ops/agents/neko-plugin-ops-team-lead.md` | 10634 | `4458b3af1fcdb944c0ce252d7125f50c01408a90f572820a360c4705482e3951` |
| `experts/neko-plugin-ops/agents/neko-reliability.md` | 2548 | `58fdd8f5889f2f04614930bbe00ad4c7d3ed44ebaa1e9fadee93f111f1504ad3` |
| `experts/neko-plugin-ops/agents/neko-reviewer.md` | 2154 | `77b90e84aabbe1f54f848899183c9af28e1e1f62ebe0097db2afdca10dab499f` |
| `experts/neko-plugin-ops/agents/neko-security.md` | 3021 | `80a31c167b55ba0324ea643bc9ecedd1a35b5bbb0875cab1344b4f5a14251770` |
| `experts/neko-plugin-ops/agents/neko-simplifier.md` | 2188 | `9f67f564b5b9d5038bfb32345b46ae76e8db81591f53574e290689941c533e26` |
| `experts/neko-plugin-ops/agents/neko-skill-ops.md` | 2173 | `f004b13e529006f4cd0e236775471646f94e2896c4eb91ccab9f662a6e8966cb` |
| `experts/neko-plugin-ops/agents/neko-tdd.md` | 2063 | `ab9e0d088d0330aaa143403dab988e14e97e03433eab5c80c64473d1f4085473` |


## 5. 本仓库生成物

工坊生成的插件脚手架(`packs/neko-plugin/templates/**`)与本仓库自写的官方文档快照
(`packs/neko-plugin/skill/neko-plugin-dev/references/**`,**不含第 4 节所列的第三方副本与派生文本**)按本仓库 MIT 许可分发。
references 下的官方文档属于 N.E.K.O. 项目文档,由工作台同步而来,引用时以文档站为准(见 `SKILL.md` 的「唯一事实来源」条目)。

第 4 节那两类不归在这里:`market-examples/**` 是第三方市场插件的逐字节副本(许可未声明,已不进包),
`experts/neko-plugin-ops` 的提示词文本吸收自两个 MIT 上游(保留上游署名,不是本仓库原创)。

**不存在的说法**:本文件不声称「forge / 其他仓库反向引用本工程」,也不声称市场语料「改写自」本仓库任何代码——
此前评审意见指出这类表述与事实不符(issue #8),现在明细以上面第 2 节的实测判定为准。

## 6. 本仓库的 MIT 全文

```
MIT License

Copyright (c) 2026 fengdiehualian

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

生成于:2026-12-19
