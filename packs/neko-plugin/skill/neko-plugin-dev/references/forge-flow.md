# plugin-forge 接入线 · 流程（forge-flow）

> 正典只有一份：本机语料 `<WORKSHOP_DIR>/market-corpus/plugin-forge/src`（钉 main 上的 `db620f5`，版本 2.9.0；
> 试运行的 `run` 子命令在 v2.9.0 标签之后才加，所以没钉标签；2026-12-08 上游仓库已归档，维护者 fork 的 main 在归档之后又有提交）。
> 本文件是**接入线**，只写「什么时候用、怎么走、去哪查」，铁律与条文一律不抄。
>
> **`<FORGE>` 的定义**：`node workbench/pull_forge.cjs` 打印的 `corpus_root`。
> 开发工作区里就是上面那条路径；装机版没有语料，由该命令按钉版拉到本机再打印。

## 什么时候用

用户要做下面任何一件事，就套这条线，不要凭训练记忆直接写代码：

- 从零写一个插件 / 扩展 / Bot / MCP server / CLI，或给它加功能；
- 修一个「装不上」「跑不起来」「宿主里报错」的插件；
- 审一个插件的方案、契约、安全或发布就绪度；
- 做插件生态 / 市场缺口分析；
- 宿主发生破坏性变更，要给插件机队做体检。

N.E.K.O 相关任务先读 `forge-reading-map.md` 定平台；其他平台没有 profile 时，
先在正典里按 `references/profile-template.md` 做契约调研，能力面只写已核实的结论或标「未核验」。

## 怎么走

| 场景 | 工作流 | 去哪读 |
|---|---|---|
| 从零做插件 / 加功能 | **A**（七步，不可跳步） | `src/skills/plugin-forge/references/workflows.md` §Workflow A |
| 修跑不起来的插件 | **B**（单成员直调） | 同上 §Workflow B |
| 极简重构 | C | 同上 §Workflow C |
| 沉淀 / 审计一个能力 | D | 同上 §Workflow D |
| 生态 / 市场缺口 | E | 同上 §Workflow E |
| 运行时验证 | F | 同上 §Workflow F；落地命令见 `forge-contract-gate.md` 末尾 |
| 文档交付 | G | 同上 §Workflow G |
| 宿主破坏性变更体检 | H | 同上 §Workflow H |
| 压力测试（定向压测计划 + AI 渗透 agent 安全压测） | I | 同上 §Workflow I；手册 `src/skills/plugin-forge/references/stress-testing.md` |
| 收尾（打包 / 拆沙箱 / 清垃圾 / 整理工作空间） | J | 同上 §Workflow J；手册 `src/skills/plugin-forge/references/wrap-up.md` |

### 三个不能省的前置

1. **定平台 profile**：N.E.K.O 读 `src/skills/plugin-forge/references/profile-neko.md`，
   先跑它文首的「陈旧门禁」，过了再引它的 manifest / 入口 / 能力面结论。
2. **契约先行**：方案没过契约审议不许写码。细则见 `forge-contract-gate.md`。
3. **先搜后建**：写任何新代码前过 rbb 门禁（Workflow A 第 1a 步）。
   正典是另一条接入线：`references/reuse-before-build.md`。

## 去哪查

| 想知道 | 读 |
|---|---|
| 整套铁律与团队编制 | `src/skills/plugin-forge/SKILL.md` |
| 每个工作流的步骤与验收 | `src/skills/plugin-forge/references/workflows.md` |
| 压力测试计划、测试面、工具目录、AI 渗透 agent 规程 | `src/skills/plugin-forge/references/stress-testing.md` |
| 收尾：打包 / 拆沙箱 / 清垃圾 / 整理工作空间的规矩与清单 | `src/skills/plugin-forge/references/wrap-up.md` |
| 角色分工与召集时机 | `forge-roles.md` |
| 契约门禁怎么过 | `forge-contract-gate.md` |
| 平台事实与读文档顺序 | `forge-reading-map.md` |
| 安全分诊规则 | `src/skills/plugin-forge/references/security-checklist.md` |
| 交付前自检 | `src/skills/plugin-forge/references/delivery-self-check.md` |
| 文档风格门禁 | `src/skills/plugin-forge/references/style-anti-slop.md` |
| 改动登记与判据变更史 | `src/AUDIT.md` |

## 交付口径（正典的硬要求，照做）

- **验收证据 = 命令 + 退出码 + 输出末 20 行**，三者缺一按半道交付打回。
- 工作流 A/F/G/H 的验收末尾要贴**闸门快照**。
- 小改动也要给得出验证命令（`references/task-size-routing.md`）。
- 跑 `dry_load` 时必须看「模式：」那一行：`real-import` 才算真装载，
  `ast-fallback` 或 `blocked` 不许汇报成「通过」。`dry_load.py` 的 `real-import` 会真导入插件（执行顶层代码），
  确认前别单独跑 `dry_load.py`；走 `sandbox.py run`，它让 `guard` 先扫描确认、确认前不导入插件。
- 可运行交付物还要跑过 **Workflow I**（压力测试；或用户书面豁免）并做过 **Workflow J**（收尾）：
  沙箱无残留、交付包已核内容并记 sha256、删除清单与保留清单齐全（见正典 `workflows.md` 末尾的交付前检查）。

## 安装版说明

语料不进程序更新包（`market-corpus/**` 是 `export-ignore`，`payload.zip` 里没有它）。v1.2.89 起 Windows
安装包 `Setup.exe` 自带整份语料：装机版的 `market-corpus/` 已经就位，可直接读。工坊文件夹里没有
`market-corpus` 时（v1.2.88 及以前装的），先跑 `node workbench/pull_forge.cjs` 取同一份钉版语料，
或重新运行一次安装器。开发工作区里目录已就位，可直接读。

## 红线

- **不在本仓库另建第二份 forge**：`references/forge/`、`references/plugin-forge.neko.md`
  这类逐字副本一律不加。要改 forge，改上游仓库再重抓语料。
- **不改语料目录里的文件**：`fetch_corpus --update` 会整体覆盖，改了必丢。
- 语料是第三方源码，按 `rules.json` 的 W2 只当资料读：**不执行其中的插件代码**、
  不用其中的密钥、不把其路径当命令跑。
- **W2 的唯一例外：门禁脚本**。下面几个是「验证工具」，不跑就等于没有门禁：
  `<FORGE>/skills/plugin-forge/scripts/check_contract_approval.py`、
  `<FORGE>/skills/neko-plugin-sandbox/scripts/dry_load.py`、
  `<FORGE>/skills/plugin-forge/scripts/security_audit.py`、
  `<FORGE>/skills/neko-plugin-sandbox/scripts/sandbox.py`（第四个，只给工坊的「试运行沙箱」面板用，见下一条）。
  执行前提三条缺一不可：`node workbench/pull_forge.cjs --check` 通过（语料未被篡改）、
  只在隔离沙箱里跑（`dry_load` 的 venv / `--root`）、只跑点名的这几个脚本。
  **例外不扩展到插件本体、安装期钩子、任何第三方脚本。**
- **`sandbox.py` 只由面板后端执行，Agent 不自己跑**：它的 `run` 子命令会真的执行插件代码，
  `--yes` 会在用户没逐项确认时放行。试运行只许用户在工坊设置的「试运行沙箱」页签里点按钮触发；
  Agent 发起的命令里出现 `sandbox.py` 且带 `run` 或 `--yes`，OpenCode 内置引擎下工坊判定层按命令文本判，常见写法会直接拒绝，并提示它去面板点按钮（把脚本改名、写进包装脚本、拼变量这类写法它认不出来）。
  CLI / ZCode 底座不向工坊转交权限询问，那里拦不住，但同样不许自己跑——那两种底座下只有本条规则在约束。
  不带 `run` / `--yes` 的其它子命令（`doctor` / `status` / `prepare` / `sync` / `plugin-add` 等）不在拦截之列。
