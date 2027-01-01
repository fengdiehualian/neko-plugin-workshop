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
| `step` | string | 每条 | 按执行顺序：`doctor` / `prepare` / `install` / `guard` / `dry_load` / `start` / `run` |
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
| `warn` | 过了但有保留（`guard`：能力扫描失败或未完成——`scan_err`、无报告、宿主 `status` 为 `partial`/`unavailable`/缺失——发 `warn` 且 `data.scanned=false`，原因、盲区见 `data`） |
| `fail` | 这一步没过，流程终止（`run` 那条仍会补一条总结事件） |
| `skip` | 主动跳过（`--yes` 跳过确认：扫描到风险、或扫描失败/未完成后带 `--yes` 时 `guard` 发 `skip`，`detail` 写明已用 `--yes` 跳过确认） |
| `confirm_required` | **还没执行**，等用户确认；进程以 20 退出 |

## 二、每一步的 `data`

| step | `data` 形状 | 备注 |
|---|---|---|
| `doctor` | `{python, python_ok, git, uv, interpreter, venv, repo, repo_ok}` | `venv=false` 表示回退到当前解释器，值得提示 |
| `prepare` | `{plugin_dir, runs_dir}` | 插件目录不在位时这一步就 `fail` |
| `install` | `{interpreter}` | 只验证 `import fastapi, uvicorn`，不装包 |
| `guard` | 见下（`risks` / `scanned` / `scan_status` / 盲区字段） | **排在 `dry_load` 之前**：扫描只用宿主 `capability_analysis` 做静态分析，不导入插件；`confirm_required` 时一行插件代码都没执行 |
| `dry_load` | `{mode}` | `mode` 里带 `real-import` 或 `ast-fallback`；降级要显式提示「证明不了真装载」。真装载会执行插件顶层代码，所以只在 `guard` 放行后才跑 |
| `start` | —（`detail` 里给端口与复用/新起） | `detail` 形如 `port=43117 新起 · 插件状态=running` |
| `run` | 见下 | |

`guard` 那条的 `data`（`ok` / `warn` / `confirm_required` / `skip` 四个分支形状一致；`run` 那条的 `data` 也带同一组可选字段，旧前端忽略即可）：

```json
{
  "risks": ["写盘", "联网"],
  "scanned": true,
  "scan_status": "completed",
  "scan_error": null,
  "scan_warnings": [],
  "blind_spot_files": [
    {"path": "main.py", "label": "盲区文件", "reason": null}
  ],
  "not_analyzed": [
    {"path": "vendor/lib", "label": "vendor/", "reason": "vendor"},
    {"path": "assets/logo.png", "label": "非 .py 文件", "reason": "non_python"}
  ],
  "files_analyzed": 3,
  "blind_spots": {
    "available": true,
    "limit": 20,
    "blind_spot_files_count": 1,
    "blind_spot_files_truncated": false,
    "blind_spot_files_omitted": 0,
    "not_analyzed_count": 2,
    "not_analyzed_truncated": false,
    "not_analyzed_omitted": 0,
    "labels": ["盲区文件", "vendor/", "非 .py 文件"],
    "notes": []
  }
}
```

- `risks`：中文标签 `写盘` / `联网` / `监听端口` / `起进程`（来自入口代码的权限声明或发现）。扫描未完成时也会列出已扫描部分发现的风险。
- `scanned`：能力扫描是否**完整跑完并拿到 `status=completed` 的报告**。`false` 表示扫描失败或未完成（`scan_err`、无报告、宿主 `status` 为 `partial`/`unavailable`/缺失）；此时 `risks` 为空或只覆盖已扫描部分，不代表没风险。
- `scan_status`：宿主报告的 `status`（`completed` / `partial` / `unavailable`）；没有报告时为 `null`。`partial` = 预算耗尽或有文件没读成；`unavailable` = 没有可分析的 `.py` 源码。只有 `completed` 才可能 `scanned=true`。
- `scan_error`：扫描失败/未完成的原因；`scanned=true` 时为 `null`。
- `scan_warnings`：宿主报告 `warnings` 里的告警码（如 `budget_exceeded` / `source_too_large` / `source_unreadable` / `analysis_failed`），去重保序；没有则 `[]`。
- `blind_spot_files`：分析器标出的**计数盲区文件**（`dynamic_import` / `reflective_access` / `code_exec` / `native_loader` 这类看不见的调用，宿主条目 `{file, count, types, high_risk}`），整理成 `{path, label, reason}`；`label` 多为 `盲区文件`，路径里有 `vendor/` 目录时标 `vendor/`，`reason` 没有则为 `null`。
- `not_analyzed`：**没分析的文件/目录**，整理成 `{path, label, reason}`：`vendor/` 目录（任意深度）、`.venv/` / `venv/` / `node_modules/`（`reason=skipped_dir`）、非 `.py` 代码文件（`.js` / `.ts` / `.tsx` / `.vue` 等，`reason=non_python`）、测试文件（`tests/`、`test_*.py`，`reason=test_source`），以及 `source_too_large` / `source_unreadable` 等没读成的文件（`file: null` 的 `budget_exceeded` / `unreadable` 汇总行不放进列表，见 `notes`）。
- 两个列表都**最多保留 `blind_spots.limit`（20）条**。`label` 是可读标签，按宿主 `reason` 优先、其次按路径判断：`vendor/` / `node_modules/` / `.venv/` / `venv/` / `非 .py 文件` / `测试文件` / `盲区文件` / `未分析文件` / `源码过大` / `源码不可读` / `目录不可读` / `超出扫描预算` / `分析失败`。
- `files_analyzed`：实际分析的文件数；没有报告时为 `null`。
- `blind_spots`：汇总。`available=false` 表示**没有报告可读**（扫描崩溃/超时/无输出），盲区未知（两个列表为空、计数为 0、`labels` / `notes` 为空）；有报告但 `status=partial/unavailable` 时 `available=true` 且 `scanned=false`。`blind_spot_files_count` / `not_analyzed_count` 是**截断前**总数：宿主 `omitted` 行里的省略数也计入（如 20 条 + `omitted: 5` → count 25）；`*_truncated` 表示列表是否被截断（超过 limit 或宿主有 `omitted`）；`*_omitted` 是宿主 `omitted` 行声明的省略数之和（没有则 0）；`labels` 是去重后的可读标签（最多 12 个，含 `notes` 行的标签）。
- `notes`：宿主报告里没有路径的汇总行，元素 `{list, reason, label, omitted}`。宿主每类盲区最多列 20 条，超出时追加一行 `{reason, file: null, omitted: N}` → 该行不放进 `not_analyzed`（列表只列真实路径），省略数 N 计入 `not_analyzed_count`、置 `not_analyzed_truncated=true`、`not_analyzed_omitted=N`，并在这里留 `{"list": "not_analyzed", "reason": "non_python", "label": "非 .py 文件", "omitted": 5}`；`budget_exceeded` / `unreadable` 这类 `file: null` 的汇总行同样进 `notes`（`omitted=0`）。最多 20 条。
- 扫描失败/未完成语义：`scan_err` 非空、报告缺失，或宿主报告 `status` 不是 `completed`（`partial` / `unavailable` / 缺失）都按「扫不了」处理，**绝不发 `guard ok` / 「未发现」**。`guard` 先发 `warn`（`data.scanned=false`、`data.scan_status`、`data.scan_error` 给原因、`data.scan_warnings`，有报告时盲区字段照常带）。不带 `--yes` 时紧接着发 `run confirm_required` 并以 20 退出，**不进入 `dry_load`**；带 `--yes` 时再发 `guard skip`（`data` 仍保留 `scanned=false`、`scan_status` 与 `scan_error`），然后才 `dry_load`。
- `--yes` 跳过确认：扫描到风险且带 `--yes` 时 `guard` 发 `skip`（`detail` 写明已用 `--yes` 跳过确认），随后才 `dry_load`；没扫描到风险且带 `--yes` 时 `guard` 仍发 `ok`。`--yes` 的「一次性、绑定参数与插件源码摘要」由工坊侧校验，forge 只认本次命令行的 `--yes`。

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
  "risks": [],
  "scanned": true,
  "scan_status": "completed",
  "scan_error": null,
  "scan_warnings": [],
  "blind_spot_files": [],
  "not_analyzed": [],
  "files_analyzed": 3,
  "blind_spots": {
    "available": true,
    "limit": 20,
    "blind_spot_files_count": 0,
    "blind_spot_files_truncated": false,
    "blind_spot_files_omitted": 0,
    "not_analyzed_count": 0,
    "not_analyzed_truncated": false,
    "not_analyzed_omitted": 0,
    "labels": [],
    "notes": []
  }
}
```

- `risks` / `scanned` / `scan_status` / `scan_error` / `scan_warnings` / `blind_spot_files` / `not_analyzed` / `files_analyzed` / `blind_spots` 与 `guard` 那条的 `data` 同形（可选新增字段）。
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
| 20 | 见 `data.risks`、`data.scanned` 与 `data.scan_status`（扫描失败/未完成时 `data.scan_error` 给原因） | 等人确认 | **先亮红字确认**，再带 `--yes` 重跑；退 20 时 `dry_load` / `start` / `run` 都没跑，插件代码没被导入/执行 |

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

成功（扫描通过且未发现风险；`--yes` 时没有 `confirm_required`）：

```
doctor ok → prepare ok → install ok → guard ok → dry_load ok → start ok → run ok(exit 0)
```

扫描到风险后带 `--yes` 放行：

```
doctor ok → prepare ok → install ok → guard skip（data.risks=["写盘","联网"]，detail 写明已用 --yes 跳过确认）
  → dry_load ok → start ok → run ok(exit 0)
```

被试运行保护拦下（此时**没有任何 HTTP 请求**，也没跑 `dry_load`，插件代码没被导入/执行）：

```
… install ok → guard confirm_required → run confirm_required (exit 20, data.risks=["写盘","联网"], data.scanned=true)
```

能力扫描失败（`scan_err` / 无报告；不带 `--yes` 同样拦在 `dry_load` 之前）：

```
… install ok → guard warn (data.scanned=false, data.scan_error="…", data.blind_spots.available=false)
  → run confirm_required (exit 20, data.scanned=false, data.scan_error="…")
```

能力扫描失败但带 `--yes`（保留 `scanned=false` 警示后继续，绝不出现 `guard ok` / 「未发现」）：

```
… install ok → guard warn (data.scanned=false, data.scan_error="…")
  → guard skip (data.scanned=false, data.blind_spots.available=false)
  → dry_load ok → start ok → run …
```

扫描未完成（宿主报告 `status=partial` 或 `unavailable`，同样按「扫不了」处理；不带 `--yes` 拦在 `dry_load` 之前）：

```
… install ok → guard warn (data.scanned=false, data.scan_status="partial",
                            data.scan_error="能力扫描未完成（status=partial，部分内容未分析：budget_exceeded）",
                            data.scan_warnings=["budget_exceeded"], data.blind_spots.available=true)
  → run confirm_required (exit 20, data.scanned=false, data.scan_status="partial")
```

扫描未完成但带 `--yes`（保留 `scanned=false` / `scan_status` 警示后继续，绝不出现 `guard ok` / 「未发现」）：

```
… install ok → guard warn (data.scanned=false, data.scan_status="partial", …)
  → guard skip (data.scanned=false, data.scan_status="partial", data.scan_error="…")
  → dry_load ok → start ok → run …
```

入口报错：

```
… guard ok → dry_load ok → start ok → run fail (exit 10, attribution=plugin, data.status="failed",
                                                data.export.result={"success":false,"error":{…}})
```

超时：

```
… guard ok → dry_load ok → start ok → run fail (exit 16, reason=client_timeout, data.http.cancel=200, canceled=true)
```

版本不符（状态路由能通，`/runs` 不通）：

```
… guard ok → dry_load ok → start ok → run fail (exit 14, reason=runs_route_missing, detail="HTTP 404：POST /runs 不存在或不允许")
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
