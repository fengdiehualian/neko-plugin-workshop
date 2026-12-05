# v1.2.85 更新说明

这一版做了两件事：第一次提供 Linux 版（x86_64 的首装包），以及把工坊服务端的代码改成 Windows 和 Linux 都能跑。Windows 用户照常覆盖安装，功能没有变化；顺手修了两处与平台有关的小问题（见第 9、10 条）。runtime/ 与 workspace/ 照例不参与覆盖。

## 一、这次做了什么

### Linux 版（第一次提供）

1. **下载哪个文件**：Linux 用户下载 `N.E.K.O.PluginWorkshop-linux-x64.tar.gz`（不是 Setup.exe），包的校验和在同一次发布的 `SHA256SUMS-linux.txt` 里。这个包比较大（100 多 MB）：如果码云（Gitee）的发布页上没有它，就到 GitHub 的发布页下载。Windows 用户不受影响：工坊的更新只会选 Windows 的安装包，不会去选这个文件。
2. **怎么装**：用 `tar xzf` 解压后，顶层只有一个 `NEKOWorkshop` 文件夹，放在你有读写权限的正式位置（不要放在 /tmp 这类临时目录），在文件夹里运行 `./start.sh`。它会起服务并打开界面；第一次打开是配置页，填 API 就能用。需要能执行 `setsid`、`nohup`（常见发行版都有）和一个浏览器（Chrome / Chromium / Edge / Brave 之一；都没有时用系统默认浏览器打开）。
3. **里面带了什么**：工坊本体、随包的 Node.js 24.14.0、Bun 1.4.2（baseline 版，没有 AVX2 的老 CPU 也能跑）、CPython 3.11.18 和它需要的 Python 包、ZCode 底座。任务默认走随包的 ZCode 底座。
4. **第一版不带的东西**：
   - 自动更新：Linux 上点「开始更新」会提示到发布页手动下载新的压缩包、解压覆盖（runtime/ 与 workspace/ 不要删）。「检查更新」照常能提示新版本。
   - OpenCode 引擎：要用它的用户自备，并在设置里填路径。
   - arm64、各发行版的安装包（deb / rpm / AppImage）。
5. **验证到什么程度**（如实说）：
   - 在 GitHub Actions 的 Ubuntu（无显示环境）上验证过：解压后 `./start.sh` 起得来、`/api/health` 正常、随包的 Node 能跑 ZCode、随包的 Python 能导入需要的包。
   - 没有在真实的 Linux 桌面上验证过：开窗口、关窗退出、系统浏览器回退、真实模型调用、试运行沙箱（forge 的沙箱脚本在 Linux 上的准备、装依赖、真调入口都还没有实测）。
   - 其它发行版没有实测。系统至少要满足随包的 Node.js 24 官方二进制的要求：glibc 2.28 及以上（例如 Ubuntu 20.04、Debian 10、RHEL 8 及以后）；其余随包组件在更老的系统上能不能跑没有逐一核对。
6. **许可**：Linux 首装包另外带了 Bun、Node.js、CPython、ZCode 的二进制；随包运行时的许可声明在包内的 `LINUX-RUNTIMES-NOTICES.md`，许可全文也随包。其中 Bun 的二进制静态链接了 LGPL-2 许可的 JavaScriptCore / WebKit，重链接方法见随包的 LICENSE.md。
7. **说明文档**：README 和使用说明.txt 新增了「Linux 版」小节（怎么解压启动、启动不了怎么排查、怎么退出、怎么手动升级）；右上角 ❓ 使用帮助里「第一次用要先准备沙箱」和「排查指引」的两句话按平台显示。

### 跨平台与修正

8. 服务端按平台取随包运行时的文件名、开窗口、结束进程树、PATH 的写法；Linux 上结束进程树改成先把子孙进程收集齐再一起发信号（自己另起会话的子进程也收得到），被信号结束的进程退出码按 shell 的惯例记成 128 + 信号号。Windows 上的行为不变，逐处有回归用例。
9. 上传附件时的文件名校验在两个平台上一致：Windows 风格的绝对路径（如 `C:\x.txt`）、UNC 路径在任何平台上都会被拒绝（Linux 上以前会被当成普通文件名收下）。Windows 上行为不变。
10. 更新时选取资产的规则补了两道：名字里带 linux / darwin / macos / arm64 的包不会被 Windows 客户端选中；核对安装包用的哈希值只取选中的那个安装包自己的，不会误拿同一个发布里别的包的校验值。
11. 仓库的持续集成（GitHub Actions 上的单测与门禁）现在在 Linux 上也能全绿：以前基线就是红的（几条只在 Windows 上成立的用例），这次按平台条件或跨平台的写法改好，没有削弱断言。

### 注意事项

- Windows 用户：覆盖安装即可；runtime/ 与 workspace/ 照例不参与覆盖。
- 试运行沙箱的已知局限与上一版相同（见 v1.2.84 的说明）；Linux 版的沙箱同样不能放在含中文的路径下。
- Linux 版还没有在真实的桌面上验证过（见第 5 条），遇到问题请带上 `runtime/studio.log` 的最后几行反馈。

## 二、数量口径

- 单测 **614 pass / 0 fail**（Windows，带语料的真实仓库里跑）；ubuntu 上 **644 pass / 0 fail**；static 全部通过；syntax 仓库自有 0 错
- 包体：payload **135 条**；Linux 首装包约 138 MB（x86_64；由 GitHub Actions 从 v1.2.85 标签构建，组装、离线复核、真机冒烟都通过才挂到发布页，校验和见发布页的 `SHA256SUMS-linux.txt`）
- `BUILD_INFO.json` 出处 v1.2.85 标签指向的提交（代码与 c5e1947 完全相同，只多这份说明）
