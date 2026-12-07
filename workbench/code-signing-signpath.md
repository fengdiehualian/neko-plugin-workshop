# 安装包的代码签名:SignPath Foundation 的开源免费签名(方案,尚未申请)

> 状态:**方案**。2026-12-07 按官方页面整理,没有提交申请,也没有改动现有的发布与签名流程
> (工坊自更新用的 ed25519 清单签名是另一回事,照旧)。
> 引号里的英文是官方原文的节选;中文是我们的转述。条款可能会变,动手前以链接里的页面为准。

## 一句话结论

有免费的路线,但它不是「拿个证书自己签」:证书是 SignPath Foundation 的,签名只能由 GitHub Actions 这样的
CI 发起,每次发布要有人批准。现在确定的缺口有四件要做——把安装包的构建搬到 CI、安装包的版本信息、卸载说明、
签名策略页——其中第一件最大;另有一条要账号本人确认(两步验证)。能不能被接受,还取决于对方对「可核实的声誉」的
判断:官方没有写数字门槛,而我们目前是 1 个 star、建仓两个半月、个人账号。

## 它是什么(官方说法)

- 免费。"For OSS projects, our services are free of charge."(首页)
- 证书发给 SignPath Foundation,不发给项目:"The code signing certificate is issued to SignPath Foundation."
  ——Windows 里看到的发布者是 SignPath Foundation,不是我们。
- 私钥不在项目手里:"the private key of your certificate is securely generated and stored on our Hardware Security
  Module (HSM)"(首页)。
- 签名只能经「可信构建系统」发起并做来源验证;启用之后 "interactive users cannot be declared as Submitters",
  也就是**不能把自己电脑上构建出来的文件上传上去签**。
- "Every release needs manual approval for signing."——每次发布都要有人批准。
- 条款自己写明还是草稿:"The code of conduct is still in a draft version."

## 申请条件逐条对照

官方条款在 <https://signpath.org/terms>,标题叫 Code of conduct。右列是我们 2026-12-07 的现状。

| # | 条件(官方原文节选) | 我们的现状 | 满足? |
|---|---|---|---|
| 1 | "The project must use an OSI-approved Open Source license without commercial dual-licensing for all components." 不得含私有组件(系统库除外) | 仓库是 MIT;随安装包发的 Node(MIT)、ZCode(Apache-2.0)、experts(上游 MIT)都是 OSI 许可 | 是 |
| 2 | 不得含恶意软件;不得含 "identify or exploit security vulnerabilities or circumvent security measures of their execution environment" 的功能 | 无 | 是 |
| 3 | "The project must be actively maintained." | 持续更新,当天还在发提交 | 是 |
| 4 | "The project must already be released in the form that should be signed." | `N.E.K.O.PluginWorkshop-Setup.exe` 已随多个版本发布 | 是 |
| 5 | "The project's functionality must be described on its download page or in the app store entry of the respective platform." | 发布说明与 README 有 | 是 |
| 6 | 可执行程序要有 "a certain verifiable reputation":"we cannot sign binaries based on source code that nobody knows." | GitHub API 显示 1 star、2 fork;仓库 2026-09-25 建立;所有者是个人账号 | **不确定,最大的风险** |
| 7 | "The team responsible for code signing must also be the team responsible for development and maintenance, including ownership of the source code repository." | 由仓库所有者申请即可 | 是 |
| 8 | "The team must only sign software artifacts built from their own source code." 上游二进制不能拿去签,但可以放进签名包里:"You may include unsigned binaries of upstream OSS projects" | 签的只有我们自己的安装包 | 是 |
| 9 | "Software that collects user data and transfers it to systems not specified by the user" 必须有隐私政策、安装时展示、提供安装选项关闭这些功能 | 工坊不采集用户数据外传;模型调用去用户自己配置的服务商。会主动联网的只有「检查更新 / 开始更新」(访问 GitHub 与码云的发布页)、首次安装时下载运行时包、试运行沙箱的准备命令。没有独立的隐私政策页 | **大概率不适用**;算不算由对方判断,照第 13 条写一份联网说明最稳妥 |
| 10 | "Software that includes instructions or automated facilities for installation must also include instructions or automated facilities for uninstallation." | 没有卸载程序,文档里也没有卸载说明 | **否** |
| 11 | "All team members must use multi-factor authentication for both SignPath and source code repository access (e.g. GitHub)." | 没有核对过 | **待账号本人确认** |
| 12 | "Every release needs manual approval for signing." 以及 "each change proposed by people who are not committers (e.g. pull requests) must be reviewed by a team member." | 单人维护,发布时由所有者自己批准即可;这是今后的流程要求 | 流程上可以 |
| 13 | "A code signing policy must be specified on the project's home page." 内容要列 "Team roles and their members"、隐私政策链接(或条款给定的那句话);主页和下载/发布页要出现 "Code signing policy" 这个词 | 没有 | **否** |
| 14 | 在主页和下载/发布页显示致谢语 "Free code signing provided by SignPath.io, certificate by SignPath Foundation" | 还没签,自然没有 | 签上之后要做 |
| 15 | "Set all product name attributes to your project's name." "Set all product version attributes to the same value in each build." 并由文件元数据限制强制 | 现在的 Setup.exe 用的是 IExpress 的默认值:产品名 "Internet Explorer"、公司 "Microsoft Corporation"、版本 11.00.19041.1 | **否** |
| 16 | 违约可以暂停订阅、立即或追溯吊销证书;"We're under no obligation to accept your project, and there is no independent arbitration mechanism." | —— | 知道即可 |

第 1 条有一个要主动说清的地方:仓库里还放着市场语料 `market-corpus/`(129 个第三方插件源码,其中 84 个
没有可识别的许可声明,另有 GPL / AGPL)。它们**不分发、不进安装包**(打包脚本拦着),不是签名包的组成部分,
但审核的人看到可能会问,申请时应当解释清楚。

## 签名对构建方式的要求

- **只能经 CI 签。**开源版的两项是必选:"Trusted build system verification" 和 "Origin verification restriction"
  都标着 "Open Source Code Signing (required)"。条款的原话是 "Binary artifacts must be built from source code in a
  verifiable way."
- **可信构建系统**只有 Jenkins、GitHub、GitLab、Azure DevOps、TeamCity、AppVeyor,
  见 <https://docs.signpath.io/trusted-build-systems>。
- **在 GitHub 上,开源项目的构建必须全部跑在 GitHub 托管的 runner 上**:"For OSS projects: All jobs of the GitHub
  worfkflow leading up to the signing request were executed on GitHub-hosted agents"(原文如此)。
- **怎么接**:先用 `actions/upload-artifact`(v4 以上)把要签的文件传成 workflow artifact,再用官方 Action
  `signpath/github-action-submit-signing-request`(文档示例是 `@v3`)提交签名请求。必填输入:`api-token`、
  `organization-id`、`project-slug`、`signing-policy-slug`、`github-artifact-id`(取自上一步的输出)。
  见 <https://docs.signpath.io/trusted-build-systems/github>。
- **我们要签的**:安装包 `N.E.K.O.PluginWorkshop-Setup.exe` 这一个文件(Windows 的 Authenticode 签名)。
  运行时包 `NEKO-runtimes-win-x64.zip` 是另一个资产,不签。SignPath 支持的全部格式清单没有逐条核。
- **不提供的**:恶意软件扫描——"Not available for Open Source Code Signing."

## 申请流程

1. 对照条款自查:<https://signpath.org/terms>。
2. 填申请表:<https://signpath.org/apply>。页面上只有一个动态加载的嵌入式网页表单,这里看不到具体字段。
3. 核实:"SignPath Foundation performs initial verification of project reputation and control." 条款写明之后
   不再定期重复("Note that we don't repeat these verifications periodically.")。接受与否完全由对方决定。
4. 通过后:在 SignPath 建组织和项目、填仓库地址、配签名策略(建议限定发布分支)、把 CI 接进来。

要准备的材料(从条款倒推;表单实际要什么以页面为准):仓库地址、许可证、项目说明和下载页、团队成员与角色、
「Code signing policy」页面的地址、构建所在的 CI。

## 我们现在还不满足的

按工作量从大到小:

1. **把安装包的构建搬到 GitHub Actions 的 Windows runner 上。**现在 Setup.exe 是在发布机上出的,仓库里的工作流
   (`ci.yml`、`linux-package.yml`)没有一个是出 Windows 安装包的。要做的:写一个发布工作流,在 `windows-latest`
   上跑 `build_payload.py` 和 `make-setup-iexpress.py` 并提交签名;发版顺序改成「打标签 → CI 构建并签名 →
   取回签好的 exe → 发布机算摘要、签清单、上传」。**IExpress 在 GitHub 的 runner 上有没有,没有实测过**,
   这是第一步要先验证的。
2. **给 Setup.exe 写正确的版本信息。**产品名、公司、描述、文件版本、产品版本都要是本项目自己的,并且每次构建一致
   (现在显示成 Internet Explorer,用户右键看文件属性也是错的,这件事本身就值得做)。
3. **卸载办法。**至少在《使用说明》里写清卸载步骤(先停工坊再删安装文件夹;`runtime\` 和 `workspace\` 里有密钥、
   对话和做好的插件,删不删由用户决定);更好的做法是随包带一个卸载脚本。
4. **「Code signing policy」页。**README 加这一节:团队角色与成员、隐私政策链接(或条款里给定的那句话:
   "This program will not transfer any information to other networked systems unless specifically requested by the user
   or the person installing or operating it")、指向条款的链接;发布说明里出现 "Code signing policy" 这个词。
   联网行为要写准:模型调用走用户自己配置的服务商;「检查更新 / 开始更新」会访问 GitHub 与码云的发布页;
   首次安装时安装器下载运行时包;试运行沙箱的准备命令会联网。
5. **两步验证。**GitHub 账号(以及所有对这个仓库有写权限的人)和 SignPath 账号都要开。这一条只能由账号本人确认。
6. **声誉。**没法自己补,对方也不写门槛。只能在申请里把项目讲清楚;被拒的话没有申诉渠道。

小项:`package.json` 的 `license` 字段是空的,填上 `MIT`。

## 风险与注意

- **发布者显示的是 SignPath Foundation**,不是「N.E.K.O. 插件工坊」。
- **签了名不等于不弹「已保护你的电脑」。**对方用的是哪一级证书,官方页面没有写;文档只说明:
  "For non-EV certificates, Windows will warn users about new and newly re-issued certificates."
- **每次发布多一步人工批准**;单人项目可以自己批准自己。
- **我们自己的更新清单要针对签好名的 exe 来算。**签名会改变文件,所以摘要和清单必须在签名之后做;
  ed25519 私钥仍然只放在发布机上,不上 CI。
- **对方保留了提高要求的权利**:"we reserve the right to require that signed packages only include signed program and
  library files in the future",以及 "the generation of SBOM files" 之类的做法。
- **官方没有写明的**:有没有数字门槛、单人项目能不能申请、审批要多久、个人账号还是要组织、码云镜像算什么。
- 基金会 "is currently operated by SignPath GmbH"。
- 研究时 `about.signpath.org` 这个域名解析不到,基金会介绍在 <https://signpath.org/about>。

## 来源(2026-12-07 查阅)

- 首页:<https://signpath.org/>
- 条款(Code of conduct):<https://signpath.org/terms>
- 申请:<https://signpath.org/apply>
- 基金会介绍:<https://signpath.org/about>
- 版本说明:<https://docs.signpath.io/editions-explained>
- 项目与签名策略:<https://docs.signpath.io/projects>
- 可信构建系统:<https://docs.signpath.io/trusted-build-systems>、GitHub 集成 <https://docs.signpath.io/trusted-build-systems/github>
- 来源验证:<https://docs.signpath.io/origin-verification>

核实范围:上面每一页都是当天对着页面逐条核的;没核到的是申请表单的实际字段、SignPath 支持的全部签名格式。
