# v1.2.98 更新说明

这是 v1.2.97 的补丁版本，修复 Windows 上更新后清理旧版废弃文件时对 PowerShell 命令的依赖；其余功能与 v1.2.97 相同。

## 怎么更新

- **工坊是 v1.2.97 或更新版本**：在「⚙ 设置」→「⬆️ 更新」里点「检查更新」。客户端会优先下载约 40 MB 的程序更新包 `N.E.K.O.Workbench-Update.zip`（只含程序本体）；运行时、引擎、语料、便携 git、`runtime` 与 `workspace` 都不动。如果本机运行环境与清单登记的运行环境对不上，客户端会自动回退完整安装包。
- **工坊是 v1.2.96 或更早版本**：照旧选 `N.E.K.O.PluginWorkshop-Setup.exe`（GitHub）或 `.part1`、`.part2`、`.part3` 分卷（码云）完整安装；装好后后续更新才会用上程序更新包。
- 试运行、沙箱服务启停或一键部署进行中不能更新，等它结束再点。

## 修复内容

- v1.2.97 的废弃文件清理脚本 `workbench/cleanup-retired.ps1` 使用 `Get-FileHash` 计算文件哈希。当 Windows PowerShell 5.1 从 PowerShell 7 继承模块环境时，`Get-FileHash` 可能无法加载，清理脚本会把自己哈希匹配的 `experts/neko-plugin-ops/references/system.llm` 记为「无法计算哈希，保留」，旧文件因此留在安装目录（不会误删任何文件，但该清的没清掉）。
- 本版改用 .NET 的 `System.Security.Cryptography.SHA256` 直接计算哈希，并把 UTF-8 编码、文件删除与标准输出改为 .NET 调用，不再依赖 PowerShell 命令自动加载。清理规则不变：只按精确相对路径删除，只有哈希与旧发行版一致才删；名单外文件、`runtime/`、`workspace/`、`wb-studio.config.json`、目录与重解析点一律保留并写入 `<安装目录>\retired-files.log`；清理失败不影响更新。
- 单测增加静态断言，防止清理脚本再次依赖 `Get-FileHash` 命令；`test/retired-files.test.ts` 13 项全部通过。
- 从 v1.2.96 或更早版本首次升级到本版时，旧客户端自带的旧解压/更新逻辑仍不会调用清理，旧的 `system.llm` 会留到下一次更新（v1.2.98 装好后更新到更新版本）时清理；全新安装没有该文件。

## 注意事项

- 没有其他功能改动；运行时、引擎与语料包沿用 v1.2.97，不重新下载。
- 安装包仍然没有数字签名；Windows 弹出「已保护你的电脑」时点「更多信息」→「仍要运行」。
- 发版前已通过完整门禁（`bun test` + 静态检查 + 语法检查）和九步预检（环境限制导致的既有沙箱探针失败与之前版本相同）。
