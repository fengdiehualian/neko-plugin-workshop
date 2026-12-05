# `sandbox.py run --json` 事件格式（工坊前端对接用）

`sandbox.py run <plugin_id> <entry> --json` 在 **stdout** 上**一行一个 JSON 事件**，人读日志全部走
stderr。前端只解析 stdout、按行 `JSON.parse`，不需要解析任何文本。

- `schema` 字段固定 `neko-sandbox/run-event@1`。**加字段不升版；改语义或删字段才升 `@2`**，
  所以前端遇到不认识的字段忽略即可，遇到不认识的 `@版本` 应当拒绝渲染。
- 事件是**流式**的：进程还在跑时就会陆续打印，前端可以边跑边显示，不必等退出码。
- 一行内不换行；`detail` 里的换行已被压成空格，超长截断（500 字符）。

## 一、字段

| 字段 | 类型 | 出现时机 | 说明 |
|---|---|---|---|
| `schema` | string | 每条 | `neko-sandbox/run-event@1` |
| `ts` | string | 每条 | UTC，`YYYY-MM-DDTHH:MM:SSZ` |
| `step` | string | 每条 | `doctor` / `prepare` / `install` / `dry_load` / `guard` / `start` / `run` |
| `status` | string | 每条 | 见下表；`run` 那条是 `ok` / `fail` / `confirm_required` |
| `duration_ms` | int | 大多数 | 该步耗时（毫秒） |
| `http_status` | int | 有 HTTP 时 | 该步最相关的那次响应码（`start` 是 `/health`，`run` 优先 export） |
| `attribution` | string | 失败时 | 五类归因之一，见第三节；成功时为 `null`（字段省略） |
| `exit_code` | int | 失败与 `run` | 进程最终退出码，见第三节 |
| `log_path` | string | `start` / `run` | 本次宿主的服务日志路径，排障时贴它 |
| `detail` | string | 可选 | 一行人类可读说明（中文）；**不要拿它做判断**，判断用 `status`/`exit_code`/`attribution` |
| `data` | object | 按步 | 见第二节 |
| `repro` | object | **第一条**与 **`run`** 那条 | 复现信息，见第四节 |

`status` 取值：

| 值 | 含义 |
|---|---|
| `ok` | 这一步过了 |
| `warn` | 过了但有保留（目前只有「能力扫描跑不起来」） |
| `fail` | 这一步没过，流程终止（`run` 那条仍会补一条总结事件） |
| `skip` | 主动跳过（`--yes` 时跳确认） |
| `confirm_required` | **还没执行**，等用户确认；进程以 20 退出 |

## 二、每一步的 `data`

| step | `data` 形状 | 备注 |
|---|---|---|
| `doctor` | `{python, python_ok, git, uv, interpreter, venv, repo, repo_ok}` | `venv=false` 表示回退到当前解释器，值得提示 |
| `prepare` | `{plugin_dir, runs_dir}` | 插件目录不在位时这一步就 `fail` |
| `install` | `{interpreter}` | 只验证 `import fastapi, uvicorn`，不装包 |
| `dry_load` | `{mode}` | `mode` 里带 `real-import` 或 `ast-fallback`；降级要显式提示「证明不了真装载」 |
| `guard` | `{risks: string[], scanned: bool}` | `risks` 是中文标签：`写盘` / `联网` / `监听端口` / `起进程` |
| `start` | —（`detail` 里给端口与复用/新起） | `detail` 形如 `port=43117 新起 · 插件状态=running` |
| `run` | 见下 | |

`run` 那条的 `data`：

```json
{
  "run_id": "…",
  "status": "succeeded",
  "reason": "succeeded",
  "http": {"create": 200, "get": 200, "export": 200, "cancel": null},
  "export": {
    "count": 1,
    "items": [{"export_item_id": "…", "type": "json", "category": "system",
               "label": "trigger_response", "json_keys": ["data", "success"]}],
    "result": {"success": true, "data": {"echo": 1}},
    "result_truncated": false
  },
  "artifact_dir": "<ROOT>/runs/<run_id>",
  "canceled": false,
  "risks": []
}
```

- `export.result` 是入口的真实返回（`label=trigger_response` 那条 json item 的正文），
  超过 2000 字符时改成 `{truncated: true, preview: "…"}` 并把 `result_truncated` 置 true。
- **export 可能包含插件主动导出的用户数据 / 路径 / 错误栈**。前端渲染前按纯文本转义，
  不要 `innerHTML`；`result` 默认折叠。

## 三、退出码与五类归因

| `exit_code` | `attribution` | 谁能修 | 前端建议 |
|---|---|---|---|
| 0 | —（省略） | — | 绿：显示 `export.result` |
| 10 | `plugin` | 插件作者 | 红：指到入口代码；贴 `detail` 与日志末段 |
| 11 | `dependency` | 环境/作者（缺包） | 黄：提示先 `install`，或补依赖声明 |
| 12 | `platform` | 平台限制（宿主拒绝的能力） | 黄：说明宿主不允许，不是 bug |
| 13 | `sandbox` | 沙箱/环境配置 | 黄：贴 `log_path`，先跑 `doctor` |
| 14 | `version` | 宿主接口版本不符 | 红：提示 `sync` 到 profile 钉的 main，别改插件 |
| 16 | 同 `attribution` | 没跑完 | 灰：`canceled=true`；`reason=client_timeout` 表示我们掐的 |
| 20 | 见 `data.risks` | 等人确认 | **先亮红字确认**，再带 `--yes` 重跑 |

`reason` 是稳定的机器标签（`succeeded` / `auth` / `runs_route_missing` / `schema_mismatch` /
`unknown_status` / `export_route_missing` / `host_timeout` / `client_timeout` / `canceled` /
`host_unreachable` …），`detail` 才是给人看的中文。

## 四、`repro`（复现信息）

只出现在**第一条事件**与 **`run`** 那条，避免每行重复：

```json
{
  "host":   {"name": "N.E.K.O", "version": "0.9.1", "sdk": "0.9.1", "commit": "870bc5c",
             "repo": "D:/neko-sandbox/repo"},
  "plugin": {"id": "demo_plugin", "version": "1.2.3", "commit": null,
             "dir": "D:/neko-sandbox/repo/plugin/plugins/demo_plugin", "same_checkout": false}
}
```

- `host.version` 读 `config/application.py` 的 `APP_VERSION`，`host.sdk` 读
  `plugin/sdk/shared/constants.py` 的 `SDK_VERSION`，都不 import 宿主。
- 读不到就是 `null`（例如源码目录不是完整 checkout）。**不要**把 `null` 显示成 `undefined`。
- 插件是从别的仓库 `plugin-add` 复制进来的，`plugin.commit` 通常是 `null`；
  `same_checkout=true` 表示插件就在宿主那个 checkout 里，两边 commit 相同是事实。

## 五、典型事件流

成功（`--yes` 时没有 `confirm_required`）：

```
doctor ok → prepare ok → install ok → dry_load ok → guard ok → start ok → run ok(exit 0)
```

被试运行保护拦下（此时**没有任何 HTTP 请求**，宿主不会执行插件代码）：

```
… guard confirm_required → run confirm_required (exit 20, data.risks=["写盘","联网"])
```

入口报错：

```
… start ok → run fail (exit 10, attribution=plugin, data.status="failed",
                        data.export.result={"success":false,"error":{…}})
```

超时：

```
… start ok → run fail (exit 16, reason=client_timeout, data.http.cancel=200, canceled=true)
```

版本不符（状态路由能通，`/runs` 不通）：

```
… start ok → run fail (exit 14, reason=runs_route_missing, detail="HTTP 404：POST /runs 不存在或不允许")
```

## 六、产物目录

`<ROOT>/runs/<run_id>/`：

| 文件 | 内容 |
|---|---|
| `meta.json` | 请求、`repro`、`http`、最终判定、`detail` |
| `record.json` | 宿主返回的 `RunRecord` 原样 |
| `export.json` | export 的 `items` 原样（**可能含敏感内容**） |
| `sandbox-run.json` | 标记 + 创建时间；清理只认这个标记，`--keep` 会把它写成 `keep:true` |

默认保留 7 天，`--keep-days` 可改；清理只删 `<ROOT>/runs` 下一级、带标记、且不是本次 `--keep` 的目录。
