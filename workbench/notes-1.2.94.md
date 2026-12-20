# v1.2.94 更新说明

这一版给工坊的内置更新瘦了身:新客户端以后更新只下约 40 MB 的程序包(只含程序本体),不再每次重下 230 MB 上下的完整安装包;首次安装、老客户端更新和需要补运行时/引擎/语料/便携 git 时仍用完整 `Setup.exe`。

## 怎么更新

- **工坊是 v1.2.94 或更新版本**:和以前一样,在工坊里点「⚙ 设置」里「⬆️ 更新」页的「检查更新」。发布页上多了程序更新包 `N.E.K.O.Workbench-Update.zip`(约 40 MB,只含程序本体),新客户端在运行环境对得上时会优先下它,解压覆盖程序文件;runtime、workspace、配置、引擎、语料和便携 git 都不动。
- **工坊仍是 v1.2.90 到 v1.2.93(以及更早的版本)**:这些已发布客户端不认识程序更新包,照旧选中 `N.E.K.O.PluginWorkshop-Setup.exe`(GitHub)或 `.part1`、`.part2`、`.part3` 分卷(码云),不会看到也不会误选程序更新包,更新流程和以前完全一样;装上 v1.2.94 之后,后续的更新才会用上程序更新包。
- **从旧版本升到 v1.2.94 的这一次仍走完整 `Setup.exe`**:旧客户端没有瘦身轨道,第一次更新下载的仍是完整安装包。装上 v1.2.94 后,若本机的运行时、OpenCode 引擎、语料和 plugin-forge 标记与清单 `slim.extras` 登记的对得上,下一次更新起走约 40 MB 的程序更新包;若对不上(比如老安装没有 plugin-forge 的标记文件),v1.2.94 客户端会自动改用完整 `Setup.exe` 刷新一次,之后只要这些部分对得上,就都走程序更新包。
- 装的时候 runtime 和 workspace 两个文件夹不会被动:设置、对话记录、做好的插件、已经准备好的沙箱都还在。试运行进行中不能更新(启动、停止沙箱服务进行中也是),等它结束再点。

## 一、这次做了什么

1. **程序更新包(瘦身包)`N.E.K.O.Workbench-Update.zip`。** 出包时和 `payload.zip` 出自同一道白名单闸、逐字节相同(只含源码 + `_zcode` 三件 + 两份许可 + 图标 + `workbench/unpack_xz.py` + `BUILD_INFO.json`,不含 runtime、workspace、配置、引擎、语料、便携 git);约 40 MB。名字特意不命中已发布老客户端挑绿色包的正则,老客户端看不到它。
2. **签名清单增加可选的 `slim` 项。** `update_sign.cjs` 在签 `Setup.exe` 顶层字段的同时,把瘦身包的名字、体积、SHA256 和三项运行环境登记(`forgeTree`、`gitSha256`、`engineSha256`)一起签进同一张清单;顶层字段与清单文件名不变,老客户端只读顶层字段、忽略多出的 `slim` 键。不传 `--update-zip` 时清单字节与以前完全一致。
3. **客户端按轨道选择并回退。** 新客户端在 GitHub/码云发布页上精确寻找 `N.E.K.O.Workbench-Update.zip`,先用签名清单的 `slim` 项验证;若清单没有 `slim` 项、渠道上的瘦身包体积/资产名对不上只让瘦身轨道不可用,自动回退到同一张签名清单顶层的完整包,不会把整个更新拒掉。只有签名错、版本不符、清单结构坏仍整体拒装。瘦身包下载/校验失败时也可回退完整包(整包或分卷),但不退回正文哈希、也不退回双渠道互证。
4. **瘦身包只在运行环境对得上时使用。** 解压覆盖不走 `install.cmd`,所以客户端先核对本机:运行时(`_bin/bun.exe`、`_py/python.exe`)齐全、`_engine/opencode-cli.exe` 存在且不小于 104,857,600 字节、`market-corpus` 存在、`_tools/git/.neko-bundled` 与清单的 `gitSha256` 一致、`market-corpus/plugin-forge/.neko-bundled` 与清单的 `forgeTree` 一致(标记文件行尾不同只 trim 后比较)。任何一项不符就记一行日志并改用完整 `Setup.exe`,保住 v1.2.93 起 plugin-forge 按钉版刷新的语义。
5. **解压覆盖更稳。** 程序更新包沿用 `tar.exe -xf` 覆盖程序文件,只清理 `runtime/update` 临时目录,不删任何目录、不碰 `runtime/`、`workspace/`、`wb-studio.config.json`;解压前先按 `runtime/studio.pid` 停掉本文件夹的工坊进程树(`taskkill /PID /T /F`,和安装器同一口径),减少 `_zcode`/`_py` 文件被占用导致失败。解压失败时保留包待下次启动续装;同一份包续装失败两次后丢弃它并提示用户,不再无限重试。
6. **发布链路。** `publish_release.py` 新增必填参数 `--update-zip`:前置校验文件名、PK 头、包内 `BUILD_INFO.json` 的版本/标签/提交(提交在本地 tag 解析后核)、体积小于 `Setup.exe`、在码云不分卷(超过上限直接拒发);GitHub 上传 `Setup.exe` 与瘦身包两个资产后再传签名清单;码云在整包或分卷布局下都上传同一份瘦身包附件(先清同名旧附件与可能的 `.partN` 残留),清单仍最后传且与 GitHub 那份逐字节相同。更新说明正文里仍只放 `Setup.exe` 的唯一 SHA256,说明文件本身出现 64 位十六进制串会被直接拒发。
7. **发布后核对与工具。** `check_release_state.py` 新增 `--update-zip`,两端核对瘦身包精确名唯一、没有瘦身分卷、体积/SHA 与本地基准及签名清单 `slim` 项逐项一致;本地没有基准、没下回资产且接口无摘要时报「无从核对」算失败。`make_items.py`、`check_back_volumes.py`、`check_volumes_live.py`、`release_body_check.py`、`build_stage.ps1`、`carve_setup2.py`、`precheck_allinone.ps1` 与模拟/演练脚本同步支持瘦身包与老客户端回归。
8. **文档。** README 的打包与签名清单章节、使用说明第 4 条更新为「新客户端更新下约 40 MB 程序包、首装与老客户端仍用 230 MB Setup.exe、runtime/workspace/config 保留」。第三方声明内容不变(瘦身包含相同许可文件)。

## 二、注意事项

- **安装包仍然没有数字签名。** 如果 Windows 弹出「已保护你的电脑」,点「更多信息」,再点「仍要运行」。
- **不能自动更新的旧系统/环境**仍会提示手动下载完整安装包;程序更新包名 `N.E.K.O.Workbench-Update.zip` 只用于工坊内置更新的瘦身轨道。
- **瘦身包解压覆盖只增改不删旧文件**:和现行 `Setup.exe` 解 `payload.zip` 的做法一致,改名或删除的旧模块文件可能留在安装目录里,不影响运行。
- **只能访问码云、工坊还是 v1.2.89 或更早的**,仍需按 v1.2.90 说明手动拼一次分卷才能进入自动更新;v1.2.90 及以后不用。
- **升级不换旧的运行时和引擎,也不覆盖已有的语料**;唯一的例外是 `market-corpus/plugin-forge` 这个目录会按随包钉版刷新(见 v1.2.93 说明第 1 条);走瘦身包时客户端先核对 forge 标记,对不上会改走完整 `Setup.exe` 完成刷新。

## 三、发版前实测了什么

本节由发版执行记录补充,不在此处预填结论。

## 四、数量口径

- 载荷 / 程序更新包:同一份字节,由 `build_payload.py --update-out` 原样复制并在 `build_stage.ps1` 里以 `UPDATE_BYTES` / `UPDATE_SHA256` 记录;具体字节数与哈希以发版日志为准。
- 安装包、码云分卷与随包三件的字节数沿用 v1.2.93 的登记口径,以发版日志为准。
