import { describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import * as sandboxEvents from "../src/studio/sandbox-events.mjs"
import {
  SANDBOX_EVENT_SCHEMA,
  SANDBOX_STEP_STATES,
  applySandboxLine,
  clipRawLine,
  clipText,
  createSandboxLineSplitter,
  createSandboxState,
  judgeSandboxRun,
  parseSandboxLine,
  sandboxLoadMode,
  sandboxReasonZh,
} from "../src/studio/sandbox-events.mjs"

// 试运行沙箱:事件流解析与判定的单测。
//
// 夹具在 fixtures/sandbox-streams/,一个场景一个 .ndjson,编号对应假事件流矩阵(S00 ~ S50)。
// 每一行都是按 plugin-forge sandbox.py(main 4bdf1ce1)的代码推出来的;标了「真样本」的 S10b、S50 除外 —— 那两个是
// 真跑记录的逐字改写(只换了路径、run_id 和入口的返回)。最后一个 describe
// 专门守这件事(键的写出顺序、哪些键省略、ts 只有秒级、与 json.dumps 的输出逐字节相同)。
// 做法照页面:切行器切行 → 逐行 applySandboxLine → judgeSandboxRun,断言结论、七步状态、各类计数。
//
// 结论只认总结事件(step=run)的 status / exit_code / attribution / data.reason 与后端记下的进程状态,
// 所以凡是「两条事件归因不同」「detail 只在某一条上」的场景,都盯着用的是不是那一条。
// detail、data.status、http_status 只展示:有关的断言都在 facts / steps 里,不在结论里。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const FIX_DIR = join(ROOT, "test", "fixtures", "sandbox-streams")
const LOG = "C:/sb/logs/server-20261204-080000.log"
const MISSING = "（事件里没有这一项）"
const NULL = "（事件里是 null）"
// forge 文档示例里那条完整的 run 事件(附录 B):S00 的最后一行就是它
const APPENDIX_B_RUN_EVENT =
  '{"schema":"neko-sandbox/run-event@1","ts":"2026-12-04T08:00:07Z","step":"run","status":"ok","duration_ms":412,"http_status":200,"log_path":"C:/sb/logs/server-20261204-080000.log","detail":"succeeded","data":{"run_id":"run_demo_0001","status":"succeeded","reason":"succeeded","http":{"create":200,"get":200,"export":200},"export":{"count":1,"items":[{"export_item_id":"item_1","type":"json","category":"system","label":"trigger_response","json_keys":["data","success"]}],"result":{"success":true,"data":{"echo":1}},"result_truncated":false},"artifact_dir":"C:/sb/runs/run_demo_0001","canceled":false,"risks":[]},"repro":{"host":{"name":"N.E.K.O","version":"0.9.1","sdk":"0.9.1","commit":null,"repo":"C:/sb/repo"},"plugin":{"id":"demo_ok","version":"1.0.0","commit":null,"dir":"C:/sb/repo/plugin/plugins/demo_ok","same_checkout":false}}}'

// 后端记下的进程状态(轮询应答里的 run 对象)。默认:run 阶段、已结束、退出码 0
function proc(o: Record<string, unknown> = {}) {
  return {
    alive: false, exitCode: 0, spawnError: "", stopped: false, timedOut: false,
    stage: "run", stageAborted: "", stages: [], overflow: false, droppedLines: 0,
    ...o,
  }
}

// 像页面那样把夹具喂进去:切行器切行,逐行 applySandboxLine;stages 给出每行属于哪个阶段
function feed(file: string, stages?: string[]) {
  const state = createSandboxState()
  const splitter = createSandboxLineSplitter()
  let i = 0
  const take = (line: string) => {
    applySandboxLine(state, line, stages ? stages[Math.min(i, stages.length - 1)] : "run", i)
    i++
  }
  splitter.push(readFileSync(join(FIX_DIR, file), "utf8")).forEach(take)
  const last = splitter.flush()
  if (last !== "") take(last)
  return state
}

type Any = Record<string, any>

/** 七步的状态写成图标串,读法同进度条:✓ 已通过、✕ 没过、○ 未开始、⏳ 进行中、⏹ 中断…… */
function icons(v: Any) {
  return v.steps.map((s: Any) => SANDBOX_STEP_STATES[s.state].icon).join("")
}
function labels(v: Any) {
  return v.steps.map((s: Any) => s.label)
}
function noteTexts(v: Any) {
  return v.notes.map((n: Any) => n.text) as string[]
}
function factTexts(v: Any) {
  const out: Record<string, string> = {}
  for (const f of v.facts) out[f.field] = f.text
  return out
}
/** 码点数:forge 的 _short 按码点截(sandbox.py:1199-1201),面板认「forge 截过」时也按码点数 */
const cps = (s: string | null | undefined) => [...String(s ?? "")].length

const ALL = "✓✓✓✓✓✓✓"
const NONE = "○○○○○○○"
const PREP_THEN_RUN = ["stop", "plugin-add", "run"]
const PREP_ONLY = ["stop", "plugin-add"]

interface Scenario {
  name: string
  file: string
  verdict: string
  steps?: string
  counts?: Record<string, number>
  stages?: string[]
  proc?: Record<string, unknown>
  check?: (s: Any, v: Any) => void
}

const SCENARIOS: Scenario[] = [
  {
    name: "S00 跑通:七步全部已通过,装载方式是真装载",
    file: "s00-pass.ndjson",
    verdict: "passed",
    steps: ALL,
    counts: { total: 7, events: 7 },
    check(s, v) {
      expect(v.title).toBe("✅ 跑通了:入口调用成功,退出码 0。")
      expect(v.exitCode).toBe(0)
      expect(v.attribution).toBeNull() // 成功时 forge 省略 attribution,不写 null
      expect(v.category).toBeNull()
      expect(v.whoCanFix).toBeNull()
      expect(v.actions).toEqual(["view_export", "rerun"])
      expect(v.notes).toEqual([])
      expect(v.loadMode).toEqual({ kind: "real-import", mode: "模式：real-import", degradeReason: null, text: expect.any(String) })
      expect(v.loadMode.text).toContain("真的装载过一次")
      expect(v.steps.map((x: Any) => x.line)).toEqual([0, 1, 2, 3, 4, 5, 6])
      expect(v.steps[6].httpStatus).toBe(200)
      expect(v.steps[5].logPath).toBe(LOG)
      expect(v.finalLine).toBe(6)
      expect(v.runCount).toBe(1)
      expect(v.progress).toEqual({ done: 7, total: 7, current: 0 })
      expect(v.risks).toEqual([])
      // scanned 只在 guard 事件(和 confirm_required 的总结事件)的 data 里;跑通的那条总结事件没有这个键
      expect(v.scanned).toBeNull()
      expect(v.steps[4].scanned).toBe(true)
      // 只要事件里出现过 data.artifact_dir 和 log_path 就提醒(路径来自事件;「7 天」是 forge 的默认值)
      expect(v.privacy.artifactDir).toBe("C:/sb/runs/run_demo_0001")
      expect(v.privacy.logPath).toBe(LOG)
      expect(v.privacy.text).toContain("默认保留 7 天")
      // 最后一行就是 forge 文档示例那条 run 事件(附录 B),解析后逐字段相同 —— 只多一个 exit_code: 0。
      // 附录 B 的示例把它漏了:代码里成功时也写(emit 的判断是「不是 None」,0 照写,sandbox.py:1228-1229、:1942;
      // run-events.md:22 也写明 run 那条带 exit_code),没有它「跑通了」那条规则(F.exit_code === 0)就无从判起。以代码为准。
      expect(s.final).toEqual({ ...JSON.parse(APPENDIX_B_RUN_EVENT), exit_code: 0 })
      expect(APPENDIX_B_RUN_EVENT).not.toContain('"exit_code"') // 附录 B 原文确实没有这个键,上面补的不是废话
      expect(Object.keys(s.final).join()).toBe("schema,ts,step,status,duration_ms,http_status,exit_code,log_path,detail,data,repro")
      // export 在原始流那一行里:页面按 raw 里的 "export" 字样先给占位,点了才展开
      expect(s.lines[6].raw).toContain('"export"')
      // 「事件里写了什么」:每项标字段名;没有的、是 null 的分开写
      expect(v.facts.map((f: Any) => f.field)).toEqual([
        "exit_code", "status", "attribution", "data.reason", "data.status",
        "data.http.create", "data.http.get", "data.http.export", "data.http.cancel",
        "data.canceled", "log_path", "data.artifact_dir", "data.run_id",
        "repro.host.version", "repro.host.sdk", "repro.host.commit",
        "repro.plugin.version", "repro.plugin.commit",
      ])
      expect(factTexts(v)).toEqual({
        exit_code: "0",
        status: "ok",
        attribution: MISSING,
        "data.reason": "succeeded(跑成功了)",
        "data.status": "succeeded",
        "data.http.create": "200",
        "data.http.get": "200",
        "data.http.export": "200",
        "data.http.cancel": MISSING, // http.cancel 只在真的发过 cancel 时才写
        "data.canceled": "false",
        log_path: LOG,
        "data.artifact_dir": "C:/sb/runs/run_demo_0001",
        "data.run_id": "run_demo_0001",
        "repro.host.version": "0.9.1",
        "repro.host.sdk": "0.9.1",
        "repro.host.commit": NULL, // 读不到的是 null,不显示成 undefined
        "repro.plugin.version": "1.0.0",
        "repro.plugin.commit": NULL,
      })
    },
  },
  {
    name: "S10 入口报错:没跑通 · 10,谁能修是插件作者",
    file: "s10-plugin-error.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(10)
      expect(v.category).toBe("插件代码有问题")
      expect(v.attribution).toBe("plugin")
      expect(v.attributionState).toBe("match")
      expect(v.whoCanFix).toBe("插件作者")
      expect(v.actions).toEqual(["rerun", "copy_summary"])
      expect(v.title).toBe("✕ 没跑通:插件代码有问题(退出码 10)。")
      expect(v.tone).toBe("err")
      expect(v.reason).toEqual({ raw: "PLUGIN_ERROR", zh: "入口代码报错", known: true })
      expect(v.notes).toEqual([])
      expect(v.autoStartMatters).toBe(true) // 没跑通且退出码 10 / 11:页面据 plugin.toml 决定要不要加 auto_start 那一行
      expect(v.didPluginAdd).toBe(false)
      expect(factTexts(v)["data.status"]).toBe("failed")
      expect(factTexts(v)["data.reason"]).toBe("PLUGIN_ERROR(入口代码报错)")
      expect(v.final.data.export.result).toEqual({ success: false, error: { code: "PLUGIN_ERROR", message: "boom" } })
    },
  },
  {
    // 真跑记录 02-demo_broken 的样子(本机路径换成了样例):第 4 步干装载没过,说明被 forge 截在 400 字(sandbox.py:1839),
    // 总结事件带着同一段、归因写 plugin;宿主没起、入口没被调用、没有日志
    name: "S10b 干装载失败(真样本):说明被 forge 截在 400 字,只做了静态检查;结论用 run 那条的归因;5、6 未开始",
    file: "s10b-dry-load-fail.ndjson",
    verdict: "failed",
    steps: "✓✓✓✕○○✕",
    check(s, v) {
      expect(v.exitCode).toBe(10)
      expect(v.category).toBe("插件代码有问题")
      // 两条事件的归因对不上(sandbox.py:1842-1848):第 4 步是 sandbox,run 是 plugin;以 run 为准
      expect(s.lines[3].ev.attribution).toBe("sandbox")
      expect(s.lines[3].step).toBe("dry_load")
      expect(v.attribution).toBe("plugin")
      expect(v.attributionState).toBe("match")
      expect(v.notes).toEqual([])
      // run 事件没有 data:原因标签显示「事件里没有这一项」,不拿第 4 步的任何东西来凑
      expect(v.reason.raw).toBeNull()
      expect(factTexts(v)["data.reason"]).toBe(MISSING)
      expect(factTexts(v)["data.status"]).toBe(MISSING)
      expect(v.steps[3].state).toBe("failed")
      expect(v.steps[3].detail).toContain("干装载失败")
      expect(v.steps.slice(4).map((x: Any) => x.state)).toEqual(["pending", "pending", "failed"])
      // 说明是 forge 截过的:干装载输出的末 6 行先截在 400 字,加 6 个字的固定前缀和「…」正好 407 个字;
      // 截在第二个问题的半截(「plugin.plugins.demo_bro…」),它的后半截和「结论」行都看不着。卡片和失败摘要都要照实说。
      // 夹具是真跑记录 02-demo_broken 的逐字改写:样例路径与真路径一样长(插件目录 97 个字),forge 的 400 字窗口就截在
      // 同一处,看得到的文字与真跑相同。窗口里的每一个字都得是 dry_load.py 真会打的(:186-187、:226 的原文),不许有续写
      expect(cps(v.detail)).toBe(6 + 400 + 1)
      expect(v.detail!.endsWith("…")).toBe(true)
      expect(v.detail).toMatch(/入口符号 GhostPlugin 不在 plugin\.plugins\.demo_bro…$/) // 真跑记录里就截在这儿
      expect(v.detail).toContain("模式：ast-fallback")
      expect(v.detail).toContain("[问题] 没写 [plugin_runtime] auto_start")
      expect(v.detail).not.toContain("结论：")
      expect(v.detail).not.toContain("顶层定义里") // 第二个问题的后半截在窗口之外
      expect(cps(s.final.repro.plugin.dir)).toBe(97) // 与真跑记录里的插件目录一样长,窗口才截在同一处
      expect(v.detailCut).toBe(400)
      expect(v.detailFrom).toBeNull() // 总结事件自己带着这段说明
      expect(s.lines[v.finalLine!].raw).toContain(JSON.stringify(v.detail).slice(1, -1)) // 「看事件里的原文」跳到的那一行就是它
      expect(clipText(v.detail)).toBe([...v.detail!].slice(0, 200).join("") + "…")
      // 没跑通且退出码 10:提醒 auto_start(这一行读自 plugin.toml,由页面配);说明里看得见「没写 auto_start」那一条问题
      expect(v.autoStartMatters).toBe(true)
      expect(v.dryLoadFlagsAutoStart).toBe(true)
      expect(v.actions).toEqual(["rerun", "copy_summary"])
      // fail 事件没有 data.mode:装载方式从说明文字里认出来,只用于提示
      expect(v.loadMode.kind).toBe("ast-fallback")
      expect(v.loadMode.mode).toBeNull()
      expect(v.loadMode.degradeReason).toBeNull()
      expect(v.loadMode.text).toContain("只做了静态检查")
      expect(v.loadMode.text).toContain("报告的问题是静态查出来的")
      expect(v.loadMode.text).not.toContain("到底怎么过的")
      // 真样本的复现信息读得到:提交号有值、插件和宿主在同一个 checkout
      const f = factTexts(v)
      expect(f["repro.host.commit"]).toBe("d6d9f83")
      expect(f["repro.plugin.commit"]).toBe("d6d9f83")
      expect(f["repro.host.sdk"]).toBe("0.1.0")
      expect(v.final.repro.plugin.same_checkout).toBe(true)
    },
  },
  {
    // 真脚本在第 6 步之后查插件在宿主里的状态(sandbox.py:1891-1903):服务起来了、插件没在跑(没列出 / failed /
    // error / stopped / not_loaded)就 run fail、不带 data。forge 自己那句 detail 举的例子是 demo_ok。没写 auto_start 的
    // 插件到不了这一步(dry_load.py:185-187 把「没写」当问题,第 4 步就退 10),这一种和 auto_start 没关系
    name: "S10c 服务起来了但插件没在跑:第 6 步已通过,没跑通 · 10,总结事件里没有 data",
    file: "s10c-plugin-not-running.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(10)
      expect(v.category).toBe("插件代码有问题")
      expect(v.attribution).toBe("plugin")
      expect(v.attributionState).toBe("match")
      expect(v.whoCanFix).toBe("插件作者")
      expect(v.title).toBe("✕ 没跑通:插件代码有问题(退出码 10)。")
      expect(v.autoStartMatters).toBe(true) // 退出码 10:页面据 plugin.toml 决定要不要加 auto_start 那一行
      expect(v.dryLoadFlagsAutoStart).toBe(false) // 第 4 步过了,干装载没报 auto_start
      expect(v.steps[5].state).toBe("passed")
      expect(v.steps[5].status).toBe("ok")
      expect(v.steps[5].detail).toContain("插件状态=未列出")
      expect("data" in s.final).toBe(false) // 这条总结事件不带 data:不拿别的步骤的东西来凑
      expect(factTexts(v)["data.status"]).toBe(MISSING)
      expect(factTexts(v)["data.reason"]).toBe(MISSING)
      expect(v.detail).toContain("在宿主里的状态是 未列出")
      expect(v.detailFrom).toBeNull() // 总结事件自己带了 detail,不是从别的步骤并入的
    },
  },
  {
    name: "S11 缺依赖(HTTP 阶段):没跑通 · 11,有复制装依赖命令的动作",
    file: "s11-dependency.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(11)
      expect(v.category).toBe("缺依赖")
      expect(v.attribution).toBe("dependency")
      expect(v.attributionState).toBe("match")
      expect(v.whoCanFix).toBe("你或插件作者")
      expect(v.actions).toEqual(["rerun", "copy_summary", "copy_install_cmd"])
      expect(v.reason.raw).toBe("DEPENDENCY_MISSING")
      expect(v.reason.known).toBe(true)
      expect(v.autoStartMatters).toBe(true)
      expect(factTexts(v)["data.status"]).toBe("failed")
    },
  },
  {
    name: "S11b 缺依赖(第 3 步):没跑通 · 11,4~6 未开始",
    file: "s11b-install-fail.ndjson",
    verdict: "failed",
    steps: "✓✓✕○○○✕",
    check(s, v) {
      expect(v.exitCode).toBe(11)
      expect(v.category).toBe("缺依赖")
      expect(v.attribution).toBe("dependency")
      expect(v.attributionState).toBe("match")
      expect(factTexts(v)["data.reason"]).toBe(MISSING)
      expect(v.steps[2].detail).toContain("import fastapi/uvicorn 失败")
    },
  },
  {
    name: "S12 平台限制:没跑通 · 12,写的是「不是插件的 bug」",
    file: "s12-platform.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(12)
      expect(v.category).toBe("宿主不允许这个能力")
      expect(v.attribution).toBe("platform")
      expect(v.attributionState).toBe("match")
      expect(v.whoCanFix).toBe("平台限制,不是插件的 bug")
      expect(v.icon).toBe("⛔")
      expect(v.title).toBe("⛔ 没跑通:宿主不允许这个能力(退出码 12)。")
      expect(v.reason.raw).toBe("PLUGIN_PERMISSION_DENIED")
      expect(v.autoStartMatters).toBe(false) // 只有 10 / 11(和 13 的 NOT_READY)才提醒 auto_start
    },
  },
  {
    name: "S13 源码目录不在位:第 1 步「过了但有保留」不是 ✓,2 没收到事件,3~6 未开始",
    file: "s13-repo-missing.ndjson",
    verdict: "failed",
    steps: "⚠？○○○○✕",
    check(s, v) {
      expect(v.exitCode).toBe(13)
      expect(v.category).toBe("沙箱或环境没配好")
      expect(v.attribution).toBe("sandbox")
      expect(v.attributionState).toBe("match")
      expect(v.title).toBe("⚙ 没跑通:沙箱或环境没配好(退出码 13)。")
      expect(v.actions).toEqual(["rerun", "copy_summary", "copy_doctor_cmd"])
      expect(v.pluginNotRunning).toBe(false) // 这一种是环境的事:谁能修还是管沙箱和环境的人
      expect(v.whoCanFix).toBe("管沙箱和环境的人")
      expect(labels(v)).toEqual([
        "过了但有保留", "没收到这一步的事件", "未开始", "未开始", "未开始", "未开始", "没过",
      ])
      // 事件写的是 ok,只有 data.repo_ok 是 false:这一步按「过了但有保留」显示,并给提示
      expect(v.steps[0].status).toBe("ok")
      expect(v.steps[0].hints).toContain("⚠ 源码目录不在位:先执行 prepare,再运行")
      expect(v.steps[0].hints).toContain("⚠ 用的是当前解释器,没用上沙箱自己的虚拟环境")
      expect(v.detail).toBe("C:/sb/repo 下没有 plugin/user_plugin_server.py，先 prepare")
      expect(v.detailFrom).toBeNull()
      // 这条流里没有 log_path 也没有 data.artifact_dir:不给隐私提示
      expect(v.privacy).toBeNull()
    },
  },
  {
    name: "S13b 鉴权失败:没跑通 · 13,data.status 显示「事件里是 null」",
    file: "s13b-auth.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(13)
      expect(v.category).toBe("沙箱或环境没配好")
      expect(v.steps[6].httpStatus).toBe(403)
      expect(v.reason.raw).toBe("auth")
      const f = factTexts(v)
      expect(f["data.status"]).toBe(NULL)
      expect(f["data.http.create"]).toBe("403")
      expect(f["data.http.get"]).toBe(MISSING)
      expect(f["data.http.export"]).toBe(MISSING)
      expect(f["data.run_id"]).toBe("no-run-1796371207") // 没拿到宿主记录时 run_id 是 no-run-<时间戳>
      expect(v.privacy.artifactDir).toBe("C:/sb/runs/no-run-1796371207")
    },
  },
  {
    name: "S13c 宿主没起来:结果卡并入第 6 步的 detail,标「来自第 6 步」",
    file: "s13c-host-down.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✕✕",
    check(s, v) {
      expect(v.exitCode).toBe(13)
      expect(v.category).toBe("沙箱或环境没配好")
      expect(v.attribution).toBe("sandbox")
      expect(v.attributionState).toBe("match")
      // 总结事件只有归因、退出码、日志路径(sandbox.py:1888-1889):没有 detail、data、http_status
      expect(s.final.detail).toBeUndefined()
      expect(s.final.data).toBeUndefined()
      expect(s.final.http_status).toBeUndefined()
      expect(s.final.log_path).toBe(LOG)
      expect(v.detail).toBe("宿主没起来：OSError: [Errno 98] Address already in use")
      expect(v.detailFrom).toBe(6)
      expect(v.detailFromStep).toBe("start")
      expect(v.steps[6].detail).toBeNull()
      expect(v.steps[5].detail).toBe(v.detail)
      expect(factTexts(v)["data.status"]).toBe(MISSING)
      // 没有 data.artifact_dir、有 log_path:隐私提示只说日志那半句
      expect(v.privacy.artifactDir).toBeNull()
      expect(v.privacy.logPath).toBe(LOG)
      expect(v.privacy.text).toContain(`宿主日志在 ${LOG}`)
      expect(v.privacy.text).not.toContain("入口参数值")
    },
  },
  {
    // 宿主 0.9.1:插件登记了但没在跑。第 6 步照样 ok —— 状态是对象,str() 之后不在 forge 停下来认的那几个字符串里
    // (sandbox.py:1895);第 7 步真调,宿主回 NOT_READY(plugin/runs/trigger_service.py:252-262),forge 归 sandbox 退 13
    // (sandbox.py:1403-1404)。真机上是这样的是显式写 auto_start = false 的插件(dry_load.py:185-187 不把显式的 false 当问题,
    // 干装载会过)或启动后崩了的;没写 auto_start 的在第 4 步就退 10,到不了这儿。按宿主的代码推出来的,不是实跑记录
    name: "S13d 登记了但没在跑(宿主 0.9.1):第 6 步已通过,没跑通 · 13,原因标签 NOT_READY,带 data",
    file: "s13d-not-ready.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(13)
      expect(v.category).toBe("沙箱或环境没配好")
      expect(v.attribution).toBe("sandbox")
      expect(v.attributionState).toBe("match")
      expect(v.steps[5].state).toBe("passed")
      expect(v.steps[5].detail).toBe("port=43117 新起 · 插件状态={'status': 'stopped'}")
      expect(v.reason).toEqual({ raw: "NOT_READY", zh: "插件没就绪", known: true })
      expect(v.detail).toBe("run 状态 failed：Plugin 'demo_ok' is registered but not running")
      expect(v.detailCut).toBeNull()
      const f = factTexts(v)
      expect(f["data.status"]).toBe("failed")
      expect(f["data.http.create"]).toBe("200")
      expect(f["data.http.export"]).toBe("200")
      // 宿主说「没就绪」:提醒 auto_start(显式写 false 的插件走的就是这一种);这不是沙箱环境的事,谁能修也不推给管沙箱的人
      expect(v.autoStartMatters).toBe(true)
      expect(v.pluginNotRunning).toBe(true)
      expect(v.whoCanFix).toBe("你或插件作者")
      expect(v.dryLoadFlagsAutoStart).toBe(false) // 第 4 步过了
      expect(v.actions).toEqual(["rerun", "copy_summary", "copy_doctor_cmd"])
    },
  },
  {
    name: "S14 宿主接口版本不符:没跑通 · 14,写的是「别改插件」",
    file: "s14-version.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(14)
      expect(v.category).toBe("宿主接口版本对不上")
      expect(v.attribution).toBe("version")
      expect(v.attributionState).toBe("match")
      expect(v.whoCanFix).toBe("先同步宿主源码,别改插件")
      expect(v.actions).toEqual(["rerun", "copy_summary", "copy_sync_cmd"])
      expect(v.steps[6].httpStatus).toBe(404)
      expect(v.reason).toEqual({ raw: "runs_route_missing", zh: expect.any(String), known: true })
    },
  },
  {
    name: "S16 客户端超时:没跑完 · 16,归因 plugin 不翻译成「插件代码有问题」",
    file: "s16-client-timeout.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(16)
      expect(v.label).toBe("没跑完")
      expect(v.category).toBe("没跑完")
      expect(v.title).toBe("⏳ 没跑完(退出码 16)。")
      // client_timeout 的归因硬编码成 plugin(sandbox.py:1568),16 不做归因与退出码的一致性检查
      expect(v.attribution).toBe("plugin")
      expect(v.attributionState).toBe("unchecked")
      expect(v.notes).toEqual([])
      expect(v.timeoutKind).toBe("client_timeout")
      expect(v.whoCanFix).toBe("可以加长等待或查入口为什么慢")
      expect(v.actions).toEqual(["rerun", "copy_summary", "longer_timeout"])
      // data.status 是取消请求发出后最后一条轮询记录的状态,不是 null
      const f = factTexts(v)
      expect(f["data.status"]).toBe("running")
      expect(f["data.canceled"]).toBe("true")
      expect(f["data.http.cancel"]).toBe("200")
      expect(f["data.http.export"]).toBe(MISSING)
      expect(v.final.data.export).toEqual({ count: 0, items: [] })
    },
  },
  {
    name: "S16b 宿主超时:没跑完 · 16,没有「加长等待」,canceled 显示 false",
    file: "s16b-host-timeout.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(16)
      expect(v.timeoutKind).toBe("host_timeout")
      expect(v.whoCanFix).toBe("入口太慢,调等待没用")
      expect(v.actions).toEqual(["rerun", "copy_summary"])
      const f = factTexts(v)
      expect(f["data.canceled"]).toBe("false")
      expect(f["data.status"]).toBe("timeout")
      expect(f["data.http.export"]).toBe("200")
      // export 是宿主导出的条目
      expect(v.final.data.export.items[0]).toEqual({ export_item_id: "e1", type: "text", category: "log", label: "progress", text_len: 14 })
    },
  },
  {
    name: "S16c 没跑完、归因是 sandbox:归因原样显示,类别名不翻成「沙箱或环境没配好」",
    file: "s16c-timeout-sandbox.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(16)
      expect(v.category).toBe("没跑完")
      expect(v.title).toBe("⏳ 没跑完(退出码 16)。")
      expect(v.attribution).toBe("sandbox")
      expect(v.attributionState).toBe("unchecked")
      expect(v.notes).toEqual([])
      expect(v.timeoutKind).toBe("other") // 不解释
      expect(v.whoCanFix).toBeNull()
      expect(factTexts(v)["data.reason"]).toBe("PLUGIN_NOT_RUNNING(插件没在运行)")
      expect(factTexts(v)["data.canceled"]).toBe("false")
    },
  },
  {
    name: "S20 试运行保护拦下:等你确认,第 6 步是「未开始」",
    file: "s20-confirm.ndjson",
    verdict: "confirm_required",
    steps: "✓✓✓✓✋○✋",
    check(s, v) {
      expect(v.exitCode).toBe(20)
      expect(v.attribution).toBeNull() // 扫描成功时总结事件省略 attribution
      expect(v.attributionState).toBe("unchecked")
      expect(v.title).toBe("✋ 试运行保护:这个入口会做下面这些事,先确认再执行")
      expect(v.whoCanFix).toBe("你(确认后重跑)")
      expect(v.actions).toEqual([])
      expect(v.risks).toEqual([{ label: "写盘", known: true }, { label: "联网", known: true }])
      expect(v.scanned).toBe(true)
      expect(v.steps[4].risks).toEqual(v.risks)
      expect(labels(v).slice(4)).toEqual(["等你确认", "未开始", "等你确认"])
      expect(v.progress).toEqual({ done: 6, total: 7, current: 6 })
      expect(v.final.data).toEqual(s.lines[4].ev.data) // guard 与 run 带着同样的 data
    },
  },
  {
    name: "S20b 扫描没跑成:等你确认,第 5 步「过了但有保留」,第 6 步退回「未开始」",
    file: "s20b-noscan.ndjson",
    verdict: "confirm_required",
    steps: "✓✓✓✓⚠○✋",
    check(s, v) {
      expect(v.exitCode).toBe(20)
      expect(v.attribution).toBe("sandbox")
      expect(v.risks).toEqual([])
      expect(v.scanned).toBe(false)
      expect(v.steps[4].detail).toContain("能力扫描没跑成")
      expect(v.steps[4].risks).toBeNull() // warn 那条没有 data
      expect(labels(v).slice(4)).toEqual(["过了但有保留", "未开始", "等你确认"])
    },
  },
  {
    name: "S20c 带 --yes(扫描成功):第 5 步是「已通过」不是「已跳过」",
    file: "s20c-yes-scanned.ndjson",
    verdict: "passed",
    steps: ALL,
    check(s, v) {
      expect(v.steps[4].state).toBe("passed")
      expect(v.steps[4].count).toBe(1)
      expect(v.steps[4].detail).toContain("（已 --yes 放行）")
      // run 事件的 data.risks 原样带着:重跑时的标记靠它
      expect(v.risks).toEqual([{ label: "写盘", known: true }, { label: "联网", known: true }])
      expect(v.exitCode).toBe(0)
    },
  },
  {
    name: "S20d 带 --yes(扫描失败):第 5 步两条事件,以最后一条为准是「已跳过」",
    file: "s20d-yes-noscan.ndjson",
    verdict: "passed",
    steps: "✓✓✓✓⏭✓✓",
    check(s, v) {
      expect(v.steps[4].count).toBe(2)
      expect(v.steps[4].status).toBe("skip")
      expect(v.steps[4].state).toBe("skipped")
      expect(v.steps[4].label).toBe("已跳过")
      expect(v.steps[5].state).toBe("passed")
      expect(v.risks).toEqual([])
    },
  },
  {
    name: "S30 版本不认识:夹一条 @2 的事件,结论不受影响,第 3 步「没收到这一步的事件」",
    file: "s30-unknown-version.ndjson",
    verdict: "passed",
    steps: "✓✓？✓✓✓✓",
    counts: { total: 7, events: 6, unknown_version: 1 },
    check(s, v) {
      expect(s.lines[2].kind).toBe("unknown_version")
      expect(s.lines[2].schema).toBe("neko-sandbox/run-event@2")
      expect(s.lines[2].step).toBeUndefined() // 被拒收的行只读出 schema,别的不读
      expect(v.steps[2].label).toBe("没收到这一步的事件")
      expect(v.finalLine).toBe(6)
      expect(v.rejected.text).toBe("有 1 行因为版本不认识被拒收;它们没有用来推进进度。原始事件流里默认折叠,点开可以看原文。")
    },
  },
  {
    name: "S31 坏 JSON:两行标「不是 JSON」,结论不受影响",
    file: "s31-bad-json.ndjson",
    verdict: "passed",
    steps: ALL,
    counts: { total: 9, events: 7, bad_json: 2 },
    check(s, v) {
      expect(s.lines[2]).toMatchObject({ kind: "bad_json", raw: "Cloning into 'x'..." })
      expect(s.lines[5]).toMatchObject({ kind: "bad_json", raw: "{not json" })
      expect(v.rejected.text).toContain("2 行不是 JSON")
    },
  },
  {
    name: "S32 不是事件对象:一个数组、一个只有 schema 的对象,都标「不是事件对象」",
    file: "s32-bad-shape.ndjson",
    verdict: "passed",
    steps: ALL,
    counts: { total: 9, events: 7, bad_shape: 2 },
    check(s, v) {
      expect(s.lines[1]).toMatchObject({ kind: "bad_shape", raw: "[1,2,3]" })
      expect(s.lines[4]).toMatchObject({ kind: "bad_shape", raw: '{"schema": "neko-sandbox/run-event@1"}' })
      expect(v.rejected.text).toContain("2 行不是事件对象")
    },
  },
  {
    name: "S33(防御性)超长 detail 与 100KB 的一行:卡片截 200 字,原始流截 16384,结论不受影响",
    file: "s33-huge.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(10)
      // 两条总结事件:以最后一条为准(5000 字 detail 的那条)
      expect(v.runCount).toBe(2)
      expect(noteTexts(v)).toEqual(["收到了 2 条总结事件,以最后一条为准。"])
      expect(v.detail.length).toBe(5000)
      expect(v.detailCut).toBeNull() // 协议外的长度,不是 forge 截出来的
      const card = clipText(v.detail, 200)
      expect(card).toBe(v.detail.slice(0, 200) + "…")
      expect(card.length).toBe(201)
      // 原始流里那一行 100KB:前 12288 + 省略标记 + 后 4096
      const big = s.lines[6].raw as string
      expect(big.length).toBeGreaterThanOrEqual(100000)
      const clipped = clipRawLine(big)
      expect(clipped).toBe(big.slice(0, 12288) + `…(中间省略 ${big.length - 16384} 字)…` + big.slice(big.length - 4096))
      expect(clipped.startsWith(big.slice(0, 12288))).toBe(true)
      expect(clipped.endsWith(big.slice(-4096))).toBe(true)
      // 5000 字 detail 那一行不到上限,原始流里是全文
      expect(clipRawLine(s.lines[7].raw)).toBe(s.lines[7].raw)
    },
  },
  {
    name: "S33b detail 正好到 forge 的上限(501 字):卡片截 200 字,原始流里是全文",
    file: "s33b-detail-501.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.detail.length).toBe(501)
      expect(v.detail.endsWith("…")).toBe(true)
      // 500 字加「…」只能是 forge 出口的 _short(detail, 500)(sandbox.py:1233):卡片要说后面没有了
      expect(v.detailCut).toBe(500)
      expect(clipText(v.detail, 200).length).toBe(201)
      expect(clipText(v.detail, 200).endsWith("…")).toBe(true)
      expect(clipRawLine(s.lines[6].raw)).toBe(s.lines[6].raw)
    },
  },
  {
    name: "S34 总结事件自相矛盾(ok 配退出码 13):没法下结论,第 7 步显示「对不上」",
    file: "s34-contradictory.ndjson",
    verdict: "inconclusive",
    steps: "✓✓✓✓✓✓❓",
    proc: { exitCode: 13 },
    check(s, v) {
      expect(v.inconclusiveKind).toBe("unknown_combo")
      expect(v.title).toBe("❓ 事件对不上:状态 ok 配退出码 13,工坊不认识这个组合,没法下结论。")
      expect(v.steps[6].state).toBe("mismatch")
      expect(v.steps[6].label).toBe("对不上")
      expect(v.category).toBeNull()
      expect(v.whoCanFix).toBeNull()
      expect(v.attributionState).toBe("unchecked")
      expect(v.actions).toEqual(["rerun", "copy_raw_stream"])
    },
  },
  {
    name: "S35 半路断流:事件流没走完,第 6 步「中断」,不显示来自事件的退出码结论",
    file: "s35-cut-off.ndjson",
    verdict: "incomplete",
    steps: "✓✓✓✓✓⏹○",
    proc: { exitCode: 2 },
    check(s, v) {
      expect(v.exitCode).toBeNull()
      expect(v.procExitCode).toBe(2)
      expect(v.title).toBe("💔 事件流没走完就断了:进程退出码 2,没收到总结事件。")
      expect(v.steps[5].label).toBe("中断")
      expect(v.steps[6].state).toBe("pending")
      expect(v.facts).toEqual([])
      expect(v.final).toBeNull()
    },
  },
  {
    name: "S36 一条事件都没有:事件流没走完,第 1 步「中断」",
    file: "s36-empty.ndjson",
    verdict: "incomplete",
    steps: "⏹○○○○○○",
    counts: { total: 0, events: 0 },
    proc: { exitCode: 1 },
    check(s, v) {
      expect(v.title).toBe("💔 事件流没走完就断了:进程退出码 1,没收到总结事件。")
      expect(s.lines).toEqual([])
    },
  },
  {
    name: "S37 已停止:4 行之后被按 PID 停掉,第 5 步「中断」",
    file: "s37-stopped.ndjson",
    verdict: "stopped",
    steps: "✓✓✓✓⏹○○",
    proc: { stopped: true, exitCode: null },
    check(s, v) {
      expect(v.title).toBe("⏹ 已停止:你按了停止,这次没有结果,也没有收到总结事件。")
      expect(v.exitCode).toBeNull()
      expect(v.actions).toEqual(["rerun"])
    },
  },
  {
    name: "S38 归因对不上:类别按退出码 13 算,归因那一行显示 plugin",
    file: "s38-attr-mismatch.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect(v.exitCode).toBe(13)
      expect(v.category).toBe("沙箱或环境没配好")
      expect(v.attribution).toBe("plugin")
      expect(v.attributionState).toBe("mismatch")
      expect(noteTexts(v)).toEqual(["注意:事件里的归因是 plugin,和退出码 13 对不上,按退出码算。"])
      expect(factTexts(v).attribution).toBe("plugin")
      expect(v.title).toContain("沙箱或环境没配好")
      expect(v.title).not.toContain("插件代码有问题")
    },
  },
  {
    name: "S38b 没有归因:类别按退出码 10 算,写「事件里没有归因」",
    file: "s38b-attr-missing.ndjson",
    verdict: "failed",
    steps: "✓✓✓✓✓✓✕",
    check(s, v) {
      expect("attribution" in s.final).toBe(false)
      expect(v.exitCode).toBe(10)
      expect(v.category).toBe("插件代码有问题")
      expect(v.attribution).toBeNull()
      expect(v.attributionState).toBe("missing")
      expect(noteTexts(v)).toEqual(["事件里没有归因,按退出码算。"])
      expect(factTexts(v).attribution).toBe(MISSING)
    },
  },
  {
    name: "S39 准备动作失败:stop 自己退 2,七步全未开始,链没往下走",
    file: "s39-stop-fail.ndjson",
    verdict: "prep_failed",
    steps: NONE,
    stages: ["stop"],
    proc: { stage: "stop", stages: [{ name: "stop", startedAt: 1, endedAt: 2, exitCode: 2 }], exitCode: 2 },
    check(s, v) {
      expect(v.exitCode).toBe(2)
      expect(v.whoCanFix).toBe("你")
      expect(v.actions).toEqual(["rerun", "copy_summary"])
      expect(v.stage).toEqual({
        name: "stop", label: "停止沙箱服务", aborted: "", exitCode: 2,
        detail: "状态文件里的 pid 不是数字（'abc'）。先核对端口归属，再手工删 sandbox.json",
      })
      expect(v.title).toBe(`⚠ 准备动作没成功:停止沙箱服务没有完成(退出码 2)。${v.stage.detail}`)
      expect(v.prep).toEqual([{
        key: "stop", label: "停止沙箱服务", state: "failed", icon: "✕", status: "fail", exitCode: 2, detail: v.stage.detail,
      }])
      // stop 的事件不进七步条
      expect(s.lines[0]).toMatchObject({ kind: "event", step: "stop", status: "fail", stage: "stop" })
    },
  },
  {
    name: "S39b 准备动作的顺序:stop → plugin-add → run,两枚标签都是 ✓",
    file: "s39b-prep-ok.ndjson",
    verdict: "passed",
    steps: ALL,
    stages: PREP_THEN_RUN,
    proc: { stages: [{ name: "stop", exitCode: 0 }, { name: "plugin-add", exitCode: 0 }, { name: "run", exitCode: 0 }] },
    check(s, v) {
      expect(v.prep.map((b: Any) => b.key)).toEqual(["stop", "plugin-add"])
      expect(v.prep.map((b: Any) => b.icon)).toEqual(["✓", "✓"])
      expect(v.prep.map((b: Any) => b.exitCode)).toEqual([0, 0])
      expect(s.lines.map((l: Any) => l.stage)).toEqual(["stop", "plugin-add", ...Array(7).fill("run")])
      expect(s.counts.events).toBe(9)
      expect(v.didPluginAdd).toBe(true) // 这一次做过 plugin-add:结果卡才给「复制撤掉插件的命令」
      // plugin-add 的事件没有目标路径(界面说的落点来自后端读的 config.json,不是事件),但带 repro:
      // stop / plugin-add 走 _run_with_events(sandbox.py:2950-2979),带 --root 时 repro 一开始就设好,
      // 每个 _EventLog 的第一条事件(也就是唯一那条)一定带它(:2962、:2958 的 _first=True)。
      // plugin.id 是空串、dir 停在 plugins 目录:collect_repro(…, "") 就是这个结果(:1295)
      expect(Object.keys(s.lines[1].ev)).toEqual(["schema", "ts", "step", "status", "duration_ms", "exit_code", "repro"])
      expect(s.lines[1].ev.repro.plugin).toEqual({ id: "", version: null, commit: null, dir: "C:/sb/repo/plugin/plugins", same_checkout: false })
      expect(v.steps.map((x: Any) => x.line)).toEqual([2, 3, 4, 5, 6, 7, 8])
      expect(v.finalLine).toBe(8)
    },
  },
  {
    name: "S39c 停了但没确认停掉:stop 发 ok 退 0,后端发现状态文件还在,判定「准备动作没成功」",
    file: "s39c-stop-unconfirmed.ndjson",
    verdict: "prep_failed",
    steps: NONE,
    stages: ["stop"],
    proc: { stage: "stop", stageAborted: "没确认停掉", stages: [{ name: "stop", exitCode: 0 }], exitCode: 0 },
    check(s, v) {
      expect(s.lines[0]).toMatchObject({ kind: "event", step: "stop", status: "ok" })
      expect(v.stage.aborted).toBe("没确认停掉")
      expect(v.title).toBe("⚠ 准备动作没成功:停止沙箱服务之后,没能确认它已经退出。")
      expect(v.prep).toEqual([expect.objectContaining({ key: "stop", state: "unconfirmed", icon: "⚠", status: "ok" })])
      // 没有 plugin-add 阶段:标签只有一枚
      expect(v.prep).toHaveLength(1)
    },
  },
  {
    name: "S40 没见过的退出码 17:没法下结论,不猜",
    file: "s40-exit-17.ndjson",
    verdict: "inconclusive",
    steps: "✓✓✓✓✓✓❓",
    proc: { exitCode: 17 },
    check(s, v) {
      expect(v.inconclusiveKind).toBe("unknown_exit_code")
      expect(v.title).toBe("❓ 没见过的退出码 17:事件状态是 fail、归因是 plugin。")
      expect(v.exitCode).toBe(17)
      expect(v.category).toBeNull()
      expect(v.steps[6].state).toBe("mismatch")
    },
  },
  {
    name: "S42 多条总结事件:以最后一条为准是跑通了,提示收到了 2 条",
    file: "s42-two-run.ndjson",
    verdict: "passed",
    steps: ALL,
    check(s, v) {
      expect(v.runCount).toBe(2)
      expect(noteTexts(v)).toEqual(["收到了 2 条总结事件,以最后一条为准。"])
      expect(v.exitCode).toBe(0)
      expect(v.finalLine).toBe(7)
      expect(factTexts(v).exit_code).toBe("0")
    },
  },
  {
    name: "S43 整条流都是 @2:forge 的事件版本面板不认识,七步全未开始",
    file: "s43-all-at2.ndjson",
    verdict: "unknown_version",
    steps: NONE,
    counts: { total: 7, events: 0, unknown_version: 7 },
    check(s, v) {
      // 不说成「事件流没走完」或「脚本出错」
      expect(v.title).toBe("❓ forge 发出的事件,这个面板不认识(版本串:neko-sandbox/run-event@2)。面板没有读这些事件,不知道插件有没有被执行。")
      expect(v.actions).toEqual(["copy_raw_stream"]) // 提示更新工坊,不给重新取 forge 的命令
      expect(v.final).toBeNull()
      expect(v.facts).toEqual([])
      expect(v.privacy).toBeNull()
      expect(s.unknownSchemas).toEqual(["neko-sandbox/run-event@2"])
      // 被拒收的 7 行在原始流里:只记原因与 schema 原文
      expect(s.lines.every((l: Any) => l.kind === "unknown_version" && l.step === undefined)).toBe(true)
      expect(v.prep).toEqual([])
    },
  },
  {
    name: "S44 准备动作失败:plugin-add 退 2(目录下没有 plugin.toml),谁能修是你",
    file: "s44-plugin-add-fail.ndjson",
    verdict: "prep_failed",
    steps: NONE,
    stages: PREP_ONLY,
    proc: { stage: "plugin-add", stages: [{ name: "stop", exitCode: 0 }, { name: "plugin-add", exitCode: 2 }], exitCode: 2 },
    check(s, v) {
      expect(v.exitCode).toBe(2)
      expect(v.whoCanFix).toBe("你")
      expect(v.stage).toEqual({
        name: "plugin-add", label: "把插件复制进沙箱", aborted: "", exitCode: 2,
        detail: "D:/plugins/demo_ok 下没有 plugin.toml，不是合法插件目录",
      })
      expect(v.title).toBe(`⚠ 准备动作没成功:把插件复制进沙箱没有完成(退出码 2)。${v.stage.detail}`)
      expect(v.prep.map((b: Any) => [b.key, b.icon])).toEqual([["stop", "✓"], ["plugin-add", "✕"]])
    },
  },
  {
    name: "S45 脚本没起来(ENOENT):不说成「事件流没走完」,七步全未开始",
    file: "s45-spawn-fail.ndjson",
    verdict: "spawn_failed",
    steps: NONE,
    counts: { total: 0, events: 0 },
    proc: { spawnError: "ENOENT", exitCode: null, python: "C:/wb/_py/python.exe" },
    check(s, v) {
      expect(v.title).toBe("🚫 沙箱脚本没起来:找不到 Python 解释器(C:/wb/_py/python.exe)。一行事件都没有,插件没有被执行。")
      expect(v.title).not.toContain("事件流没走完")
      expect(v.spawn).toEqual({ error: "ENOENT", stage: "run", hint: "找不到 Python 解释器(C:/wb/_py/python.exe)" })
      expect(v.actions).toEqual(["rerun"])
    },
  },
  {
    name: "S46 等太久:先于「已停止」判,文案写 30 分钟,第 5 步「中断」",
    file: "s46-timed-out.ndjson",
    verdict: "timed_out",
    steps: "✓✓✓✓⏹○○",
    proc: { timedOut: true, stopped: true, exitCode: null },
    check(s, v) {
      expect(v.title).toBe("💔 等太久了:超过 30 分钟还没结束,工坊把它停了。")
      expect(v.actions).toEqual(["rerun"])
    },
  },
  {
    name: "S47 行数超限:后端只留前 2000 行(7 行事件 + 1993 行噪声),结论仍是跑通了",
    file: "s47-flood.ndjson",
    verdict: "passed",
    steps: ALL,
    counts: { total: 2000, events: 7, bad_json: 1993 },
    proc: { overflow: true, droppedLines: 507 },
    check(s, v) {
      expect(noteTexts(v)).toEqual(["这次的事件太多,有 507 行没存下(一次最多留 2000 行)。结论可能不准,以这里还看得到的行为准。"])
      expect(v.exitCode).toBe(0)
      // 噪声排在真实事件后面:总结事件留下来了,所以结论还是跑通
      expect(s.lines[6].step).toBe("run")
      expect(s.lines[7].raw).toBe("noise 0008")
    },
  },
  {
    // 真跑记录 01-demo_ok 的样子(2026-12-05;本机路径、run_id、入口的返回都换成了样例):插件就在宿主那个 checkout 里,
    // 复现信息读得到 —— 提交号有值、same_checkout 为 true;路径是 Windows 的反斜杠、带中文
    name: "S50 真样本·跑通:复现信息读得到(提交号有值、同一个 checkout),路径是反斜杠加中文",
    file: "s50-real-pass.ndjson",
    verdict: "passed",
    steps: ALL,
    stages: ["plugin-add", "run"],
    counts: { total: 8, events: 8 },
    check(s, v) {
      expect(v.exitCode).toBe(0)
      const f = factTexts(v)
      expect(f["repro.host.version"]).toBe("0.9.1")
      expect(f["repro.host.sdk"]).toBe("0.1.0")
      expect(f["repro.host.commit"]).toBe("d6d9f83")
      expect(f["repro.plugin.version"]).toBe("1.0.0")
      expect(f["repro.plugin.commit"]).toBe("d6d9f83")
      for (const k of ["repro.host.commit", "repro.plugin.commit", "repro.host.sdk", "repro.plugin.version"]) {
        expect(f[k], k).not.toMatch(/事件里/) // 显示的是值,不是「（事件里是 null）」
      }
      expect(v.final.repro.plugin.same_checkout).toBe(true)
      // 第 6 步的说明照宿主 0.9.1 的真实形状:状态是个对象
      expect(v.steps[5].detail).toBe("port=43117 新起 · 插件状态={'status': 'running'}")
      // 中文加反斜杠的路径原样带着:不丢字符、不改写(样例世界与 S10b 相同)
      const SB = "D:\\猫娘工坊\\示例工作区\\neko-plugin-workshop\\runtime\\试运行实例-20261205\\sandbox"
      expect(v.privacy.artifactDir).toBe(SB + "\\runs\\00000000-0000-4000-8000-000000000001")
      expect(v.privacy.logPath).toBe(SB + "\\logs\\server-20261205-234857.log")
      expect(v.privacy.text).toContain("宿主日志在 " + v.privacy.logPath)
      expect(f["log_path"]).toBe(v.privacy.logPath)
      expect(f["data.artifact_dir"]).toBe(v.privacy.artifactDir)
      expect(s.lines[0].step).toBe("plugin-add")
      expect(v.prep.map((b: Any) => [b.key, b.icon])).toEqual([["plugin-add", "✓"]])
      expect(v.steps[0].hints).toEqual([]) // git、uv 都找到了
      expect(v.loadMode.kind).toBe("real-import")
      expect(v.detailCut).toBeNull()
    },
  },
]

describe("假事件流矩阵(一个夹具一个用例)", () => {
  for (const c of SCENARIOS) {
    test(c.name, () => {
      const s = feed(c.file, c.stages)
      const before = JSON.stringify(s)
      // 用例没给进程状态时,进程退出码取总结事件里的那个 —— forge 保证两者相同(sandbox.py:3112-3113)
      const p = c.proc || (s.final && Number.isInteger(s.final.exit_code) ? { exitCode: s.final.exit_code } : {})
      const v = judgeSandboxRun(s, proc(p))
      expect(JSON.stringify(s), "judgeSandboxRun 不该改 state").toBe(before)
      expect(v.id).toBe(c.verdict)
      if (c.steps) expect(icons(v)).toBe(c.steps)
      if (c.counts) expect(s.counts).toEqual({ total: 0, events: 0, unknown_version: 0, bad_json: 0, bad_shape: 0, ...c.counts })
      // 每一步都有图标也有文字;界面文案不出现「安全」「风险」
      for (const st of v.steps) {
        expect(SANDBOX_STEP_STATES[st.state].icon.length).toBeGreaterThan(0)
        expect(st.label.length).toBeGreaterThan(0)
      }
      const ui = [v.title, v.label, v.whoCanFix, v.privacy && v.privacy.text, v.loadMode.text,
        ...noteTexts(v), ...v.steps.flatMap((x: Any) => [x.label, ...x.hints])].join()
      expect(ui).not.toMatch(/安全|风险/)
      if (c.check) c.check(s, v)
    })
  }

  test("夹具文件与用例一一对应:没有孤儿夹具,也没有缺夹具的用例", () => {
    const used = new Set([...SCENARIOS.map((c) => c.file), "s41-splitter.ndjson"])
    expect(used.size).toBe(SCENARIOS.length + 1)
    expect(readdirSync(FIX_DIR).sort()).toEqual([...used].sort())
  })
})

// S41 切行器 ------------------------------------------------------------------

function splitBytes(bytes: Uint8Array, cuts: number[]) {
  const splitter = createSandboxLineSplitter()
  const decoder = new TextDecoder("utf-8")
  const lines: string[] = []
  const bounds = [0, ...cuts, bytes.length]
  for (let i = 0; i + 1 < bounds.length; i++) {
    for (const line of splitter.push(decoder.decode(bytes.subarray(bounds[i], bounds[i + 1]), { stream: true }))) lines.push(line)
  }
  expect(decoder.decode(), "流结束后解码器里不该剩字节").toBe("")
  const last = splitter.flush()
  if (last !== "") lines.push(last)
  return lines
}

describe("S41 切行器", () => {
  // 夹具是 3 行普通事件(doctor / start / run,run 的 export 里有中文和 emoji)。切行器要验的那一路字节流 ——
  // \r\n 行尾、最后一行没有换行 —— 在这里现拼:夹具文件自己的行尾会随 git 的换行转换变,
  // 把 CRLF 存进文件的话这个用例就只在某些平台上成立。
  const events = (() => {
    const sp = createSandboxLineSplitter()
    const out = sp.push(readFileSync(join(FIX_DIR, "s41-splitter.ndjson"), "utf8"))
    const last = sp.flush()
    if (last !== "") out.push(last)
    return out
  })()
  const text = events.join("\r\n")
  const bytes = new TextEncoder().encode(text)
  const byteOffset = (s: string) => new TextEncoder().encode(s).length

  test("夹具本身:3 行事件,最后一行的 export 里有中文和 emoji(4 个字节)", () => {
    expect(events).toHaveLength(3)
    expect(events.map((l) => JSON.parse(l).step)).toEqual(["doctor", "start", "run"])
    expect(JSON.parse(events[2]).data.export.result.data.echo).toBe("喵🐱")
    expect(Array.from(new TextEncoder().encode("🐱"))).toEqual([0xf0, 0x9f, 0x90, 0xb1])
    // 拼出来的字节流:两个 \r\n,结尾没有换行
    expect(text.split("\r\n")).toHaveLength(3)
    expect(text.endsWith("\n")).toBe(false)
    expect(events.some((l) => l.includes("\r") || l.includes("\n"))).toBe(false)
  })

  test("多字节字符被切在两个数据块中间、\\r\\n 被切成两块、最后一行没有换行:行数和内容都对", () => {
    // 切口一:落在 emoji 的第 2、3 个字节之间;切口二:落在第一个 \r 和 \n 之间
    const emojiStart = byteOffset(text.slice(0, text.indexOf("🐱")))
    const cuts = [emojiStart + 2, byteOffset(text.slice(0, text.indexOf("\r\n") + 1))].sort((a, b) => a - b)
    expect(cuts[0]).toBeLessThan(cuts[1])
    const lines = splitBytes(bytes, cuts)
    expect(lines).toEqual(events)
    const r = parseSandboxLine(lines[2])
    expect(r.kind).toBe("event")
    expect((r as Any).ev.data.export.result.data.echo).toBe("喵🐱")
  })

  test("逐字节推入(每个字节一个数据块)结果相同", () => {
    const lines = splitBytes(bytes, Array.from({ length: bytes.length - 1 }, (_, i) => i + 1))
    expect(lines).toEqual(events)
  })

  test("按 \\n 切、去掉行尾一个 \\r;一行里的内容原样", () => {
    const sp = createSandboxLineSplitter()
    expect(sp.push("a\r\nb\r\n")).toEqual(["a", "b"])
    expect(sp.flush()).toBe("")
    expect(sp.push("a\r\r\nb")).toEqual(["a\r"]) // 只去掉紧挨着 \n 的那一个 \r;"b" 还没有换行,留在缓冲里
    expect(sp.flush()).toBe("b")
    expect(sp.flush()).toBe("") // flush 之后缓冲清空,再 flush 是空串
    expect(sp.push("\n\n")).toEqual(["", ""])
    expect(sp.push("\r\n")).toEqual([""])
    expect(sp.push("")).toEqual([])
  })

  test("一行被任意切成几块都能拼回来;最后一块没换行靠 flush 取出", () => {
    const sp = createSandboxLineSplitter()
    expect(sp.push("ab")).toEqual([])
    expect(sp.push("c\nd")).toEqual(["abc"])
    expect(sp.push("e")).toEqual([])
    expect(sp.push("f\n")).toEqual(["def"])
    expect(sp.flush()).toBe("")
    expect(sp.push("{")).toEqual([])
    expect(sp.flush()).toBe("{")
    // push 不是字符串时按字符串化处理,不抛
    expect(sp.push(null as unknown as string)).toEqual([])
  })
})

// parseSandboxLine ---------------------------------------------------------------

describe("parseSandboxLine:一行的去向按顺序判", () => {
  const withSchema = (schema: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ schema, ts: "2026-12-04T08:00:07Z", step: "run", status: "ok", exit_code: 0, ...extra })

  test("schema 只做全等比较:大小写、空格、前缀、别的版本一律「版本不认识」", () => {
    const variants: unknown[] = [
      "Neko-Sandbox/Run-Event@1", "NEKO-SANDBOX/RUN-EVENT@1", "neko-sandbox/Run-Event@1",
      "neko-sandbox/run-event@1 ", " neko-sandbox/run-event@1", "neko-sandbox/run-event @1",
      "neko-sandbox/run-event@10", "neko-sandbox/run-event@12", "neko-sandbox/run-event@1beta",
      "neko-sandbox/run-event@", "neko-sandbox/run-event", "neko-sandbox/run-event@0", "neko-sandbox/run-event@2",
      "x/neko-sandbox/run-event@1", "neko-sandbox/run-event@1\n", "", null, 1, undefined,
    ]
    for (const bad of variants) {
      const r = parseSandboxLine(withSchema(bad)) as Any
      expect(r.kind, `schema=${JSON.stringify(bad)}`).toBe("unknown_version")
      expect("ev" in r, "拒收时不带 ev").toBe(false)
    }
    expect(parseSandboxLine(withSchema(SANDBOX_EVENT_SCHEMA)).kind).toBe("event")
    // 「版本不认识」时只读出 schema 原文,给它贴标签
    expect(parseSandboxLine(withSchema("neko-sandbox/run-event@2"))).toEqual({ kind: "unknown_version", schema: "neko-sandbox/run-event@2" })
    expect(parseSandboxLine(withSchema(2))).toEqual({ kind: "unknown_version", schema: "2" })
    expect(parseSandboxLine(JSON.stringify({ step: "run", status: "ok" }))).toEqual({ kind: "unknown_version", schema: "(没有 schema 字段)" })
    expect(parseSandboxLine("{}")).toEqual({ kind: "unknown_version", schema: "(没有 schema 字段)" }) // 是对象,但没有 schema:轮到判版本那一步
    // 一行里其它字段再怪也不读
    expect(parseSandboxLine(withSchema("x", { step: 5 }))).toEqual({ kind: "unknown_version", schema: "x" })
  })

  test("不是对象、数组、null;step 或 status 缺失、不是字符串:都是「不是事件对象」", () => {
    for (const bad of ["[1,2,3]", "null", "123", '"abc"', "true"]) {
      expect(parseSandboxLine(bad).kind, bad).toBe("bad_shape")
      expect("ev" in parseSandboxLine(bad), bad).toBe(false)
    }
    const S = SANDBOX_EVENT_SCHEMA
    for (const bad of [
      `{"schema": "${S}"}`,
      `{"schema": "${S}", "step": "run"}`,
      `{"schema": "${S}", "status": "ok"}`,
      `{"schema": "${S}", "step": 1, "status": "ok"}`,
      `{"schema": "${S}", "step": "run", "status": null}`,
      `{"schema": "${S}", "step": null, "status": "ok"}`,
    ]) {
      expect(parseSandboxLine(bad).kind, bad).toBe("bad_shape")
    }
    // 先判版本、后判形状:没有 schema 但有 step 的是「版本不认识」;schema 对了才查 step / status
    expect(parseSandboxLine(`{"schema": "x", "step": 1}`).kind).toBe("unknown_version")
    // 不认识的字段直接忽略
    expect(parseSandboxLine(`{"schema": "${S}", "step": "run", "status": "ok", "x": 1}`).kind).toBe("event")
  })

  test("不是 JSON、空行;不认识的字段忽略;事件原样带回", () => {
    for (const bad of ["{not json", "Cloning into 'x'...", "{", "{'a': 1}", "NaN", '{"a":1,}']) {
      expect(parseSandboxLine(bad).kind, bad).toBe("bad_json")
    }
    for (const blank of ["", "   ", "\t", "\r\n", " \r\n ", null, undefined]) {
      expect(parseSandboxLine(blank as string).kind, JSON.stringify(blank)).toBe("blank")
    }
    const line = withSchema(SANDBOX_EVENT_SCHEMA, { detail: "入口涉及：写盘", extra: { a: [1] } })
    const r = parseSandboxLine(line) as Any
    expect(r.kind).toBe("event")
    expect(r.step).toBe("run")
    expect(r.status).toBe("ok")
    expect(r.ev).toEqual(JSON.parse(line))
    expect(parseSandboxLine("  " + line + "\r").kind).toBe("event") // 首尾空白不影响
    // log_path 里转义的反斜杠(Windows 上的真实写法)原样解出来
    const win = JSON.stringify({ schema: SANDBOX_EVENT_SCHEMA, ts: "t", step: "start", status: "ok", log_path: "C:\\sb\\logs\\server.log" })
    expect((parseSandboxLine(win) as Any).ev.log_path).toBe("C:\\sb\\logs\\server.log")
  })
})

// applySandboxLine + judgeSandboxRun 的补充规则 ----------------------------------

function evLine(step: string, status: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ schema: SANDBOX_EVENT_SCHEMA, ts: "2026-12-04T08:00:07Z", step, status, ...extra })
}

describe("applySandboxLine:到达顺序、计数与不认识的取值", () => {
  test("按到达顺序处理,不按 ts 排;多条 step=run 以最后一条为准", () => {
    const s = createSandboxState()
    applySandboxLine(s, evLine("run", "fail", { ts: "2026-12-04T09:00:00Z", exit_code: 10 }), "run")
    applySandboxLine(s, evLine("run", "ok", { ts: "2026-12-04T08:00:00Z", exit_code: 0 }), "run") // ts 更早,但到得晚
    expect(s.final.exit_code).toBe(0)
    expect(s.runCount).toBe(2)
    expect(judgeSandboxRun(s, proc()).id).toBe("passed")
  })

  test("不认识的 step:算事件、列出来,但不进七步条、不算错", () => {
    const s = feed("s00-pass.ndjson")
    applySandboxLine(s, evLine("plugin-rm", "ok", { exit_code: 0 }), "plugin-rm", 7)
    const v = judgeSandboxRun(s, proc())
    expect(s.counts.events).toBe(8)
    expect(s.lines[7]).toMatchObject({ n: 7, stage: "plugin-rm", kind: "event", step: "plugin-rm", status: "ok" })
    expect(icons(v)).toBe(ALL)
    expect(v.id).toBe("passed")
  })

  test("不认识的 status:这一步标「没见过的状态:<原文>」,不算通过,后面的步保持原样", () => {
    const s = createSandboxState()
    applySandboxLine(s, evLine("doctor", "ok"), "run")
    applySandboxLine(s, evLine("install", "OK"), "run") // 大小写变体不认识
    const v = judgeSandboxRun(s, proc({ exitCode: 1 }))
    expect(v.steps[2].state).toBe("unknown")
    expect(v.steps[2].label).toBe("没见过的状态:OK")
    // 第 2 步(prepare)没等到自己的事件就跳到了第 3 步:「没收到这一步的事件」,不替它当成通过
    expect(icons(v)).toBe("✓？▢○○○○")
  })

  test("空行不计数、不显示,但占一个行号;显式给的 n 照用;raw 原样保留", () => {
    const s = createSandboxState()
    expect(applySandboxLine(s, "", "run")).toBe(s) // 就地改,返回同一个 state
    applySandboxLine(s, "  \r\n", "run")
    applySandboxLine(s, evLine("doctor", "ok"), "run")
    applySandboxLine(s, "{not json", "run", 41)
    expect(s.fed).toBe(4)
    expect(s.counts).toEqual({ total: 2, events: 1, unknown_version: 0, bad_json: 1, bad_shape: 0 })
    expect(s.lines.map((l: Any) => l.n)).toEqual([2, 41]) // 没给 n 的按到达顺序编(空行也占号)
    expect(s.lines[1].raw).toBe("{not json")
    expect(s.lines[0].raw).toBe(evLine("doctor", "ok"))
  })

  test("因版本不认识被拒收的行:只记 schema 原文(去重),同一串只记一次", () => {
    const s = createSandboxState()
    for (const schema of ["neko-sandbox/run-event@2", "neko-sandbox/run-event@2", "neko-sandbox/run-event@3"]) {
      applySandboxLine(s, JSON.stringify({ schema, step: "run", status: "ok" }), "run")
    }
    expect(s.counts).toEqual({ total: 3, events: 0, unknown_version: 3, bad_json: 0, bad_shape: 0 })
    expect(s.unknownSchemas).toEqual(["neko-sandbox/run-event@2", "neko-sandbox/run-event@3"])
    expect(s.final).toBeNull()
  })
})

describe("judgeSandboxRun:结论的先后与进程状态", () => {
  test("进程还活着:结论是进行中,哪怕总结事件已经到了;第 4 条规则(中断)不生效", () => {
    const v = judgeSandboxRun(feed("s35-cut-off.ndjson"), proc({ alive: true }))
    expect(v.id).toBe("running")
    expect(icons(v)).toBe("✓✓✓✓✓⏳○")
    expect(v.title).toBe("⏳ 正在试运行 · 进程号(PID) (后端没给)")
    expect(judgeSandboxRun(feed("s00-pass.ndjson"), proc({ alive: true, pid: 4321 })).title).toBe("⏳ 正在试运行 · 进程号(PID) 4321")
    // 还在准备阶段:七步全未开始
    expect(icons(judgeSandboxRun(createSandboxState(), proc({ alive: true, stage: "plugin-add" })))).toBe(NONE)
  })

  test("脚本没起来排在最前;错误代码各有各的人话;不认识的原码照写", () => {
    const s = createSandboxState()
    const a = judgeSandboxRun(s, proc({ spawnError: "ENOENT", stopped: true, timedOut: true, stage: "run" }))
    expect(a.id).toBe("spawn_failed")
    expect(a.spawn).toEqual({ error: "ENOENT", stage: "run", hint: "找不到 Python 解释器" }) // 没给解释器路径就只说前半句
    expect(icons(a)).toBe(NONE)
    expect(a.exitCode).toBeNull()
    expect(judgeSandboxRun(s, proc({ spawnError: "ENAMETOOLONG" })).spawn.hint).toBe("命令行太长,多半是参数太长")
    const c = judgeSandboxRun(s, proc({ spawnError: "EACCES", stage: "stop" }))
    expect(c.spawn).toEqual({ error: "EACCES", stage: "stop", hint: "系统报错 EACCES" })
    expect(c.title).toContain("系统报错 EACCES")
  })

  test("整条流版本不认识,要「被接受的事件 0 条」才算:夹了 @1 的不算", () => {
    const s = createSandboxState()
    applySandboxLine(s, JSON.stringify({ schema: "neko-sandbox/run-event@2", step: "run", status: "ok" }), "run")
    expect(judgeSandboxRun(s, proc()).id).toBe("unknown_version")
    applySandboxLine(s, evLine("doctor", "ok"), "run")
    expect(judgeSandboxRun(s, proc({ exitCode: 1 })).id).toBe("incomplete")
  })

  test("准备动作没成功排在版本不认识前面:链在 stop 阶段就因非零退出码停了", () => {
    const s = createSandboxState()
    applySandboxLine(s, JSON.stringify({ schema: "neko-sandbox/run-event@2", step: "stop", status: "ok" }), "stop")
    const v = judgeSandboxRun(s, proc({ stage: "stop", exitCode: 1 }))
    expect(v.id).toBe("prep_failed")
    expect(v.exitCode).toBe(1)
    expect(v.stage.detail).toBeNull() // 那一行被拒收了,没有可读的 detail:不拿被拒收的内容来凑
    expect(v.title).toBe("⚠ 准备动作没成功:停止沙箱服务没有完成(退出码 1)。")
    // 没有 proc.stages 时用 proc.exitCode 当那个阶段的退出码
    // stop 发了 ok、退出码也是 0、后端也没说中止:不算准备动作没成功,落到「事件流没走完」
    expect(judgeSandboxRun(feed("s39c-stop-unconfirmed.ndjson", ["stop"]), proc({ stage: "stop", exitCode: 0 })).id).toBe("incomplete")
    // 整条流都被拒收、退出码 0:不是准备动作没成功,是版本不认识
    expect(judgeSandboxRun(s, proc({ stage: "stop", exitCode: 0 })).id).toBe("unknown_version")
  })

  test("后端给的阶段名、中止原因,事件里的归因是没见过的值:原样显示,不猜,也不从原型上摸出别的值", () => {
    const v = judgeSandboxRun(feed("s39c-stop-unconfirmed.ndjson", ["stop"]), proc({ stage: "constructor", stageAborted: "constructor", exitCode: 0 }))
    expect(v.id).toBe("prep_failed")
    expect(v.stage).toEqual({ name: "constructor", label: "constructor", aborted: "constructor", exitCode: 0, detail: null })
    expect(v.title).toBe("⚠ 准备动作没成功:constructor。") // 不认识的原因原样显示
    // 标签照事件里有的阶段给:这条流里只有 stop 的一条 ok 事件
    expect(v.prep.map((b: Any) => [b.key, b.state])).toEqual([["stop", "passed"]])
    const t = createSandboxState()
    applySandboxLine(t, evLine("run", "fail", { exit_code: 10, attribution: "constructor" }), "run")
    const w = judgeSandboxRun(t, proc({ exitCode: 10 }))
    expect(w.attribution).toBe("constructor")
    expect(w.attributionState).toBe("mismatch")
    expect(noteTexts(w)).toEqual(["注意:事件里的归因是 constructor,和退出码 10 对不上,按退出码算。"])
  })

  test("准备阶段等太久:结论按先后是「等太久被停」,文案照后端给的人话写,不说成 30 分钟", () => {
    // stop 有 60 秒时限、plugin-add 有 120 秒:到点同样记 timedOut、不往下走,后端把原因写在 stageAborted 里
    const why = "停止沙箱服务等太久,工坊把它停了(超过 60 秒)"
    const v = judgeSandboxRun(createSandboxState(), proc({ timedOut: true, stage: "stop", stageAborted: why, exitCode: null }))
    expect(v.id).toBe("timed_out")
    expect(v.title).toBe(`💔 等太久了:${why}。`)
    expect(v.stage).toEqual({ name: "stop", label: "停止沙箱服务", aborted: why, exitCode: null, detail: null })
    // 标签是「等太久被停」(💔),不是「没确认停掉」(⚠)
    expect(v.prep.map((b: Any) => [b.key, b.state, b.icon])).toEqual([["stop", "timed_out", "💔"]])
    expect(icons(v)).toBe(NONE)
    expect(v.actions).toEqual(["rerun"])
    // 后端没给原因时才用固定那句
    expect(judgeSandboxRun(createSandboxState(), proc({ timedOut: true })).title).toBe("💔 等太久了:超过 30 分钟还没结束,工坊把它停了。")
  })

  test("进程退出码与总结事件对不上:只标注,不改变结论;进程没有退出码时不比", () => {
    const v = judgeSandboxRun(feed("s00-pass.ndjson"), proc({ exitCode: 1 }))
    expect(v.id).toBe("passed")
    expect(noteTexts(v)).toEqual(["注意:进程退出码是 1,事件里写的是 0,对不上。"])
    for (const p of [undefined, null, {}, proc({ exitCode: null })]) {
      expect(noteTexts(judgeSandboxRun(feed("s00-pass.ndjson"), p as Any))).toEqual([])
    }
    expect(judgeSandboxRun(feed("s00-pass.ndjson")).procExitCode).toBeNull()
  })

  test("没法下结论的几种:退出码不是整数、status 不认识、组合不认识", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ status: "fail", exit_code: "10" }, "unknown_combo"],
      [{ status: "fail", exit_code: 10.5 }, "unknown_combo"],
      [{ status: "fail", exit_code: null }, "unknown_combo"],
      [{ status: "fail", exit_code: 0 }, "unknown_combo"],
      [{ status: "weird", exit_code: 0 }, "unknown_combo"],
      [{ status: "confirm_required", exit_code: 0 }, "unknown_combo"],
      [{ status: "confirm_required", exit_code: "20" }, "unknown_combo"], // 退出码不是整数
      [{ status: "ok", exit_code: 1 }, "unknown_combo"],
      [{ status: "ok", exit_code: "0" }, "unknown_combo"],
      [{ status: "ok" }, "unknown_combo"], // 没有退出码
      [{ status: "fail", exit_code: 17 }, "unknown_exit_code"],
      [{ status: "fail", exit_code: 1 }, "unknown_exit_code"],
    ]
    for (const [extra, kind] of cases) {
      const t = createSandboxState()
      applySandboxLine(t, evLine("run", extra.status as string, { exit_code: extra.exit_code }), "run")
      const v = judgeSandboxRun(t, proc())
      expect(v.id, JSON.stringify(extra)).toBe("inconclusive")
      expect(v.inconclusiveKind, JSON.stringify(extra)).toBe(kind)
      expect(v.steps[6].state, JSON.stringify(extra)).toBe("mismatch")
      expect(v.category, JSON.stringify(extra)).toBeNull()
      expect(v.whoCanFix, JSON.stringify(extra)).toBeNull()
    }
    const t = createSandboxState()
    applySandboxLine(t, evLine("run", "fail", { exit_code: 17 }), "run")
    expect(judgeSandboxRun(t, proc()).title).toBe("❓ 没见过的退出码 17:事件状态是 fail、归因是 (没有)。")
  })

  test("归因与退出码:10~14 才检查;16 不检查", () => {
    for (const [attr, code] of [["plugin", 10], ["dependency", 11], ["platform", 12], ["sandbox", 13], ["version", 14]] as const) {
      const s = createSandboxState()
      applySandboxLine(s, evLine("run", "fail", { exit_code: code, attribution: attr }), "run")
      const v = judgeSandboxRun(s, proc({ exitCode: code }))
      expect(v.attributionState, `${code}/${attr}`).toBe("match")
      expect(v.notes, `${code}/${attr}`).toEqual([])
      expect(v.attribution).toBe(attr)
      expect(factTexts(v).attribution).toBe(attr)
      expect(v.category, `${code}/${attr}`).toBe((sandboxEvents as Any).SANDBOX_EXIT_INFO[code].category)
    }
    const t = createSandboxState()
    applySandboxLine(t, evLine("run", "fail", { exit_code: 16, attribution: "dependency" }), "run")
    const v16 = judgeSandboxRun(t, proc({ exitCode: 16 }))
    expect(v16.attributionState).toBe("unchecked")
    expect(v16.notes).toEqual([])
    expect(v16.category).toBe("没跑完")
  })

  test("进度:填充长度是已到终态的步数;N 是第一个没到终态的步", () => {
    // 中断、没收到事件都算到了终态:这一次运行里它们不会再变
    expect(judgeSandboxRun(feed("s35-cut-off.ndjson"), proc({ exitCode: 2 })).progress).toEqual({ done: 6, total: 7, current: 7 })
    expect(judgeSandboxRun(feed("s36-empty.ndjson"), proc({ exitCode: 1 })).progress).toEqual({ done: 1, total: 7, current: 2 })
    expect(judgeSandboxRun(feed("s10b-dry-load-fail.ndjson"), proc({ exitCode: 10 })).progress).toEqual({ done: 5, total: 7, current: 5 })
    // S13:⚠ 、？、✕ 三格到了终态,3~6 还「未开始」
    expect(judgeSandboxRun(feed("s13-repo-missing.ndjson"), proc({ exitCode: 13 })).progress).toEqual({ done: 3, total: 7, current: 3 })
    expect(judgeSandboxRun(feed("s43-all-at2.ndjson"), proc()).progress).toEqual({ done: 0, total: 7, current: 1 })
    expect(judgeSandboxRun(feed("s00-pass.ndjson"), proc({ alive: true, pid: 1 })).progress).toEqual({ done: 7, total: 7, current: 0 })
  })

  test("步详情:这一步最后一条事件的 status / http_status / log_path / detail;guard 的 warn 没有 data", () => {
    const v = judgeSandboxRun(feed("s20b-noscan.ndjson"), proc({ exitCode: 20 }))
    expect(v.steps[4]).toEqual({
      n: 5, key: "guard", name: "试运行保护扫描", state: "passed_with_notes", icon: "⚠", label: "过了但有保留",
      count: 1, status: "warn", httpStatus: null, logPath: null, detail: v.steps[4].detail, line: 4, hints: [],
      risks: null, scanned: null,
    })
    const p = judgeSandboxRun(feed("s00-pass.ndjson"), proc())
    expect(p.steps[5]).toMatchObject({ status: "ok", httpStatus: 200, logPath: LOG, line: 5 })
    expect(p.steps[0]).toMatchObject({ status: "ok", httpStatus: null, logPath: null, detail: null, line: 0 })
    // 这台机器没有 git、没有 uv:各给一句不影响这次运行的提示
    expect(p.steps[0].hints).toEqual([
      "没找到 git:不影响这次运行,但复现信息里的提交号会是空的",
      "没找到 uv:装依赖时会退回 pip,比较慢",
    ])
    expect(p.steps[4]).toMatchObject({ risks: [], scanned: true })
    // 没收到事件的步:详情是空的,不是 undefined
    expect(judgeSandboxRun(createSandboxState(), proc({ alive: true })).steps[1]).toMatchObject({ count: 0, status: null, line: null })
  })
})

describe("装载方式(ast-fallback)与 doctor 提示:只提示,不改变结论", () => {
  const dryLoad = (mode: unknown, withEvent = true) => {
    const s = createSandboxState()
    if (withEvent) applySandboxLine(s, evLine("dry_load", "ok", { data: { mode } }), "run")
    return s
  }

  test("含 ast-fallback:只做了静态检查,附降级原因的原文", () => {
    const s = dryLoad("模式：ast-fallback（降级模式证明不了能不能真的 import）｜降级原因：宿主侧不可用")
    const m = sandboxLoadMode(s)
    expect(m.kind).toBe("ast-fallback")
    expect(m.degradeReason).toBe("宿主侧不可用")
    expect(m.text).toContain("只做了静态检查")
    expect(m.text).toContain("结论要看后面的步骤")
    expect(m.text.endsWith("降级原因:宿主侧不可用")).toBe(true)
    expect(judgeSandboxRun(s, proc()).loadMode).toEqual(m)
  })

  test("ast-fallback 没写降级原因;real-import;空串;没有 dry_load 事件;别的 mode", () => {
    const noReason = sandboxLoadMode(dryLoad("模式：ast-fallback（降级模式证明不了能不能真的 import）"))
    expect(noReason.degradeReason).toBeNull()
    expect(noReason.text).not.toContain("降级原因")
    expect(sandboxLoadMode(dryLoad("模式：real-import")).kind).toBe("real-import")
    const empty = sandboxLoadMode(dryLoad(""))
    expect(empty).toEqual({ kind: "unknown", mode: null, degradeReason: null, text: expect.any(String) })
    expect(empty.text).toContain("事件 data.mode 是空的")
    expect(sandboxLoadMode(dryLoad(undefined)).kind).toBe("unknown") // 没有 data
    expect(sandboxLoadMode(dryLoad("模式：real-import", false)).kind).toBe("unknown") // 根本没有 dry_load 事件
    const blocked = sandboxLoadMode(dryLoad("模式：blocked（凭据过滤判据不可用）"))
    expect(blocked.kind).toBe("unknown")
    expect(blocked.mode).toBe("模式：blocked（凭据过滤判据不可用）")
    expect(blocked.text).not.toContain("是空的") // 不说错话
  })

  test("以 dry_load 步最后一条被接受的事件为准", () => {
    const s = createSandboxState()
    applySandboxLine(s, evLine("dry_load", "ok", { data: { mode: "模式：real-import" } }), "run")
    applySandboxLine(s, evLine("dry_load", "ok", { data: { mode: "模式：ast-fallback（降级模式证明不了能不能真的 import）" } }), "run")
    expect(sandboxLoadMode(s).kind).toBe("ast-fallback")
  })

  test("第 4 步没过、fail 事件没有 data.mode:装载方式从说明文字里认,只用于提示;没过就不写「到底怎么过的」", () => {
    const failed = (detail: string) => {
      const s = createSandboxState()
      applySandboxLine(s, evLine("dry_load", "fail", { attribution: "sandbox", exit_code: 10, detail }), "run")
      return s
    }
    // 真跑记录 02-demo_broken:ast-fallback,说明里带着 dry_load 输出的「模式：」那一行
    const ast = sandboxLoadMode(failed("干装载失败：dry_load：插件目录 C:/sb/repo/demo | 模式：ast-fallback（降级模式证明不了能不能真的 import） | 清单：id=demo |   [问题] 没写 [plugin_runtime] auto_start"))
    expect(ast).toEqual({ kind: "ast-fallback", mode: null, degradeReason: null, text: expect.any(String) })
    expect(ast.text).toContain("只做了静态检查")
    expect(ast.text).toContain("报告的问题是静态查出来的")
    expect(ast.text).not.toContain("到底怎么过的")
    expect(ast.text).not.toContain("结论要看后面的步骤") // 第 4 步没过,后面没有步骤了
    // 降级原因写在模式行里、后面还接着别的行:只取到下一个「 | 」
    const reason = sandboxLoadMode(failed("干装载失败：模式：ast-fallback（降级模式证明不了能不能真的 import）｜降级原因：宿主侧不可用 | 清单：id=demo | 结论：发现问题 1 处"))
    expect(reason.degradeReason).toBe("宿主侧不可用")
    expect(reason.text.endsWith("降级原因:宿主侧不可用")).toBe(true)
    // 说明里没写 ast-fallback(比如真装载没装起来):不猜是哪种模式,也不说「第 4 步到底怎么过的」
    const other = sandboxLoadMode(failed("干装载失败：dry_load：插件目录 C:/sb/repo/demo | 模式：real-import | 真装载输出尾巴：FORGE-IMPORT-FAIL NameError"))
    expect(other.kind).toBe("unknown")
    expect(other.text).toContain("干装载这一步没过")
    expect(other.text).not.toContain("到底怎么过的")
    // 第 4 步过了、却没拿到 data.mode:才让人去看「第 4 步到底怎么过的」
    expect(sandboxLoadMode(dryLoad("")).text).toContain("第 4 步到底怎么过的")
  })

  test("doctor 提示按 data 给:python_ok / venv / repo_ok 是 false,git / uv 是 null", () => {
    const s = createSandboxState()
    applySandboxLine(s, evLine("doctor", "ok", { data: { python_ok: false, venv: false, repo_ok: true, git: "C:/Git/cmd/git.exe", uv: "C:/uv/uv.exe" } }), "run")
    let hints = judgeSandboxRun(s, proc({ exitCode: 1 })).steps[0].hints
    expect(hints).toEqual(["⚠ Python 版本不够", "⚠ 用的是当前解释器,没用上沙箱自己的虚拟环境"])
    expect(icons(judgeSandboxRun(s, proc({ exitCode: 1 })))).toBe("✓⏹○○○○○")
    applySandboxLine(s, evLine("doctor", "ok", { data: { python_ok: true, venv: true, repo_ok: false, git: null, uv: null } }), "run")
    const v = judgeSandboxRun(s, proc({ exitCode: 1 }))
    hints = v.steps[0].hints
    expect(hints).toEqual([
      "⚠ 源码目录不在位:先执行 prepare,再运行",
      "没找到 git:不影响这次运行,但复现信息里的提交号会是空的",
      "没找到 uv:装依赖时会退回 pip,比较慢",
    ])
    expect(v.steps[0].state).toBe("passed_with_notes")
  })
})

describe("forge 自己截掉的说明(detailCut):只有正好卡在 forge 的截断点、又以「…」结尾才算", () => {
  /** 第 4 步干装载没过,总结事件照 forge 的写法补一条;own 为假时总结事件不带说明(并入第 4 步那条) */
  const judge = (detail: string, own: boolean) => {
    const s = createSandboxState()
    applySandboxLine(s, evLine("dry_load", "fail", { attribution: "sandbox", exit_code: 10, detail }), "run")
    applySandboxLine(s, evLine("run", "fail", { attribution: "plugin", exit_code: 10, ...(own ? { detail } : {}) }), "run")
    return judgeSandboxRun(s, proc({ exitCode: 10 }))
  }
  const cut400 = "干装载失败：" + "字".repeat(400) + "…"

  test("干装载那条:407 个字加「…」是截在 400 字(sandbox.py:1839);总结事件没带说明、并入第 4 步那条时也认得出", () => {
    const own = judge(cut400, true)
    expect(own.detailFrom).toBeNull()
    expect(own.detailCut).toBe(400)
    const merged = judge(cut400, false)
    expect(merged.detailFrom).toBe(4)
    expect(merged.detailCut).toBe(400)
  })

  test("没截、截点对不上、或者不是干装载那条,都不算;出口的 500 字(sandbox.py:1233)另算", () => {
    expect(judge("干装载失败：" + "字".repeat(400), true).detailCut).toBeNull() // 没有省略号
    expect(judge("干装载失败：" + "字".repeat(399) + "…", true).detailCut).toBeNull() // 406 个字:没到截断点
    expect(judge(cut400 + "还有", true).detailCut).toBeNull()
    expect(judge("字".repeat(407), true).detailCut).toBeNull() // 不是干装载的说明:407 个字不算
    expect(judge("字".repeat(500) + "…", true).detailCut).toBe(500)
    expect(judge("字".repeat(501), true).detailCut).toBeNull()
    expect(judge("字".repeat(499) + "…", true).detailCut).toBeNull()
  })
})

describe("读 detail 的三处都在模块里:forge 截过的说明、装载方式(上面两处)、干装载有没有把 auto_start 列为问题(dryLoadFlagsAutoStart)", () => {
  /** 第 4 步干装载没过,总结事件照 forge 的写法补一条(sandbox.py:1842-1848) */
  const dryFailed = (detail: string) => {
    const s = createSandboxState()
    applySandboxLine(s, evLine("dry_load", "fail", { attribution: "sandbox", exit_code: 10, detail }), "run")
    applySandboxLine(s, evLine("run", "fail", { attribution: "plugin", exit_code: 10, detail }), "run")
    return judgeSandboxRun(s, proc({ exitCode: 10 }))
  }
  // dry_load.py:186-187 的原文
  const problem = "[问题] 没写 [plugin_runtime] auto_start：上游按 false 处理（plugin/core/registry.py:1293），插件会被注册但不会 autostart"

  test("第 4 步没过、说明里看得见 dry_load.py:186 那一句原文,才是 true", () => {
    expect(dryFailed("干装载失败：模式：ast-fallback | 清单：id=demo |   " + problem + " | 结论：发现问题 1 处").dryLoadFlagsAutoStart).toBe(true)
    // 别的毛病(真装载没装起来),说明里没有这一句
    expect(dryFailed("干装载失败：模式：real-import | 真装载输出尾巴：FORGE-IMPORT-FAIL NameError").dryLoadFlagsAutoStart).toBe(false)
    // 说明被 forge 截在这一句之前:看不见就是 false,页面就不说「列为了问题之一」
    const cut = dryFailed("干装载失败：" + "字".repeat(400) + "…")
    expect(cut.detailCut).toBe(400)
    expect(cut.dryLoadFlagsAutoStart).toBe(false)
    // 只认这一句原文:清单行里出现「auto_start=None」不算
    expect(dryFailed("干装载失败：清单：id=demo entry=demo:Demo type=plugin auto_start=None").dryLoadFlagsAutoStart).toBe(false)
  })

  test("第 4 步没失败(过了、或根本没走到)都是 false", () => {
    expect(judgeSandboxRun(feed("s00-pass.ndjson"), proc()).dryLoadFlagsAutoStart).toBe(false)
    expect(judgeSandboxRun(feed("s11b-install-fail.ndjson"), proc({ exitCode: 11 })).dryLoadFlagsAutoStart).toBe(false)
    // 总结事件自己没带说明、并入第 4 步那条时也一样认得出
    const s = createSandboxState()
    applySandboxLine(s, evLine("dry_load", "fail", { attribution: "sandbox", exit_code: 10, detail: "干装载失败：清单：id=demo |   " + problem }), "run")
    applySandboxLine(s, evLine("run", "fail", { attribution: "plugin", exit_code: 10 }), "run")
    const merged = judgeSandboxRun(s, proc({ exitCode: 10 }))
    expect(merged.detailFrom).toBe(4)
    expect(merged.dryLoadFlagsAutoStart).toBe(true)
  })
})

describe("退出码 13 里「插件在宿主里没在跑」的这一种(pluginNotRunning):不是环境的事", () => {
  /** 前 6 步都过,第 7 步 run fail、退 13;原因标签由参数给(undefined 是总结事件不带 data) */
  const judge13 = (reason: string | undefined, exitCode = 13, attribution = "sandbox") => {
    const s = createSandboxState()
    for (const step of ["doctor", "prepare", "install", "dry_load", "guard", "start"]) {
      applySandboxLine(s, evLine(step, "ok", step === "dry_load" ? { data: { mode: "模式：real-import" } } : {}), "run")
    }
    applySandboxLine(s, evLine("run", "fail", { attribution, exit_code: exitCode, ...(reason === undefined ? {} : { data: { status: "failed", reason } }) }), "run")
    return judgeSandboxRun(s, proc({ exitCode }))
  }

  test("NOT_READY / PLUGIN_NOT_RUNNING / PLUGIN_CRASHED:forge 都归 sandbox 退 13(sandbox.py:1403-1404),谁能修改成「你或插件作者」", () => {
    for (const reason of ["NOT_READY", "PLUGIN_NOT_RUNNING", "PLUGIN_CRASHED"]) {
      const v = judge13(reason)
      expect(v.exitCode, reason).toBe(13)
      expect(v.category, reason).toBe("沙箱或环境没配好") // 类别名照退出码,归因那一行显示事件里的原值
      expect(v.pluginNotRunning, reason).toBe(true)
      expect(v.whoCanFix, reason).toBe("你或插件作者")
    }
    // 只有宿主说「没就绪」才提醒 auto_start(显式写 false 的插件走的就是这一种);崩了、被停了和 auto_start 无关
    expect(judge13("NOT_READY").autoStartMatters).toBe(true)
    expect(judge13("PLUGIN_NOT_RUNNING").autoStartMatters).toBe(false)
    expect(judge13("PLUGIN_CRASHED").autoStartMatters).toBe(false)
  })

  test("别的原因标签(鉴权、路由不对、没见过)和没有标签,仍是环境的事;退出码不是 13 也不算", () => {
    for (const reason of ["auth", "runs_route_missing", "never_seen_label"]) {
      expect(judge13(reason).pluginNotRunning, reason).toBe(false)
      expect(judge13(reason).whoCanFix, reason).toBe("管沙箱和环境的人")
      expect(judge13(reason).autoStartMatters, reason).toBe(false)
    }
    expect(judge13(undefined).pluginNotRunning).toBe(false)
    expect(judge13("NOT_READY", 10, "plugin").pluginNotRunning).toBe(false)
  })
})

describe("原因标签、试运行保护的标签:认识的给中文名,没见过的原样显示", () => {
  test("只对代码里出现过的标签和三种拼接前缀给中文名", () => {
    expect(sandboxReasonZh("succeeded")).toBe("跑成功了")
    expect(sandboxReasonZh("client_timeout")).toBe("等到点了,脚本自己请求了取消")
    expect(sandboxReasonZh("PLUGIN_NOT_RUNNING")).toBe("插件没在运行")
    expect(sandboxReasonZh("create_http_500")).toBe("创建 run时返回 HTTP 500")
    expect(sandboxReasonZh("get_http_503")).toBe("连续查询 run时返回 HTTP 503")
    expect(sandboxReasonZh("export_http_404")).toBe("取 export时返回 HTTP 404")
    for (const unknown of ["SOMETHING_NEW", "create_http_abc", "TIMEOUT", "", null, undefined, 42]) {
      expect(sandboxReasonZh(unknown as string), String(unknown)).toBeNull()
    }
  })

  test("没见过的原因标签与没见过的保护标签:原样显示并标出来,不猜", () => {
    const s = createSandboxState()
    applySandboxLine(s, evLine("run", "fail", {
      exit_code: 16, attribution: "plugin", data: { reason: "SOMETHING_NEW", risks: ["写盘", "读取系统日志"] },
    }), "run")
    const v = judgeSandboxRun(s, proc({ exitCode: 16 }))
    expect(v.reason).toEqual({ raw: "SOMETHING_NEW", zh: null, known: false })
    expect(factTexts(v)["data.reason"]).toBe("SOMETHING_NEW (没见过的原因标签)")
    expect(v.risks).toEqual([{ label: "写盘", known: true }, { label: "读取系统日志", known: false }])
    expect(v.timeoutKind).toBe("other")
  })
})

// clipText / clipRawLine 的边界值 --------------------------------------------------

describe("clipText:卡片里最多 200 字,超出加「…」", () => {
  test("正好 200 个字不加「…」,201 个字留 200 个加「…」", () => {
    expect(clipText("x".repeat(199))).toHaveLength(199)
    expect(clipText("x".repeat(200))).toHaveLength(200)
    expect(clipText("x".repeat(200))).not.toContain("…")
    expect(clipText("x".repeat(201))).toBe("x".repeat(200) + "…")
    expect(clipText("x".repeat(5000))).toHaveLength(201)
  })

  test("空值;非字符串;自定义上限;上限不是正整数", () => {
    expect(clipText("")).toBe("")
    expect(clipText(null)).toBe("")
    expect(clipText(undefined)).toBe("")
    expect(clipText(0)).toBe("0")
    expect(clipText(12345, 3)).toBe("123…")
    expect(clipText("abcdef", 6)).toBe("abcdef")
    expect(clipText("abcdef", 0)).toBe("…")
    expect(clipText("", 0)).toBe("")
    expect(clipText("abc", -1)).toBe("…")
    expect(clipText("abc", 2.5)).toBe("…")
    expect(clipText("abcdef", NaN)).toBe("…")
  })

  test("截断处不把一个字符切成半个(emoji 占两个码元)", () => {
    // 199 个 a + 一个 emoji(2 个码元)= 201 个码元
    expect(clipText("a".repeat(199) + "🐱")).toBe("a".repeat(199) + "…")
    // 198 个 a + emoji = 200 个码元:正好,原样
    expect(clipText("a".repeat(198) + "🐱")).toBe("a".repeat(198) + "🐱")
    expect(clipText("🐱".repeat(101), 200)).toBe("🐱".repeat(100) + "…")
  })
})

describe("clipRawLine:原始流里一行不超过 16384 个字就原样全文", () => {
  test("正好 16384 原样;16385 留前 12288 + 标记 + 后 4096;省略的字数对得上", () => {
    const max = "x".repeat(16384)
    expect(clipRawLine(max)).toBe(max)
    const over = "x".repeat(16385)
    expect(clipRawLine(over)).toBe("x".repeat(12288) + "…(中间省略 1 字)…" + "x".repeat(4096))
    const big = "a".repeat(30000) + "b".repeat(30000)
    const clipped = clipRawLine(big)
    expect(clipped).toBe("a".repeat(12288) + "…(中间省略 43616 字)…" + "b".repeat(4096))
    expect(clipped.startsWith(big.slice(0, 12288))).toBe(true)
    expect(clipped.endsWith(big.slice(-4096))).toBe(true)
    expect(clipped).not.toContain("ab") // 中间确实没了
  })

  test("空值与短行原样;非字符串先字符串化", () => {
    expect(clipRawLine("")).toBe("")
    expect(clipRawLine(null)).toBe("")
    expect(clipRawLine(undefined)).toBe("")
    const line = feed("s00-pass.ndjson").lines[6].raw
    expect(clipRawLine(line)).toBe(line)
    expect(clipRawLine(42)).toBe("42")
  })

  test("两处切口都不把字符切成半个(🐱 是一个字符、两个码元)", () => {
    // 前 12288 个码元的最后一个是 🐱 的高位:整个 🐱 让给省略号,前段到 12287 个 a 为止
    const a = "a".repeat(12287) + "🐱" + "x".repeat(4100)
    const clipped = clipRawLine(a)
    expect(clipped).toBe("a".repeat(12287) + "…(中间省略 6 字)…" + "x".repeat(4096))
    expect(clipped.includes("\udc31"), "前段末尾不该留下半个 emoji").toBe(false) // U+DC31 是 🐱 的低位
    // 后 4096 个码元的第一个是 🐱 的低位:整个 🐱 归省略
    const b = "y".repeat(12288) + "🐱" + "b".repeat(4095)
    expect(clipRawLine(b)).toBe("y".repeat(12288) + "…(中间省略 2 字)…" + "b".repeat(4095))
    // 两头都正好卡在 emoji 的边界上:不动
    const c = "z".repeat(12287) + "🐱" + "w".repeat(4095)
    expect(c.length).toBe(16384)
    expect(clipRawLine(c)).toBe(c)
  })
})

// 夹具形状:每一行都对着 sandbox.py 推 -----------------------------------------------

// sandbox.py:1221-1237:键的写出顺序。值为空的键整个不写
const EVENT_KEYS = ["schema", "ts", "step", "status", "duration_ms", "http_status", "attribution", "exit_code", "log_path", "detail", "data", "repro"]
const STEPS = ["doctor", "prepare", "install", "dry_load", "guard", "start", "run", "stop", "plugin-add"]
const STATUSES = ["ok", "warn", "fail", "skip", "confirm_required"]
// run 事件走到 HTTP 阶段时 data 的键与顺序(:1944-1947)
const RUN_DATA = ["run_id", "status", "reason", "http", "export", "artifact_dir", "canceled", "risks"]

/** 哪些事件带 data、带的时候键是什么:返回 undefined 表示不该有,null 表示有没有都行,数组表示必须有且键正好是这些。
 *  全部照 cmd_run 各调用点:失败路径上的事件多半不带 data,.guard 的 warn / skip、start、stop / plugin-add 从来不带。 */
function dataRule(step: string, status: string): string[] | null | undefined {
  switch (step) {
    case "doctor": return ["python", "python_ok", "git", "uv", "interpreter", "venv", "repo", "repo_ok"] // :1764-1765、:1770-1779,这一步永远发 ok
    case "prepare": return status === "ok" ? ["plugin_dir", "runs_dir"] : undefined // :1796
    case "install": return status === "ok" ? ["interpreter"] : undefined // :1816
    case "dry_load": return status === "ok" ? ["mode"] : undefined // :1836
    case "guard": return status === "ok" || status === "confirm_required" ? ["risks", "scanned"] : undefined // :1859 / :1865 / :1872;warn、skip 没有(:1854、:1862)
    case "start": return undefined // :1884-1889、:1892-1894:端口与插件状态只写在 detail 里
    case "run":
      if (status === "confirm_required") return ["risks", "scanned"] // :1857-1859、:1866-1868
      if (status === "ok") return RUN_DATA
      return null // fail:走到 HTTP 阶段才带;前面某一步失败时补的那条不带(:1783、:1801、:1821、:1846、:1888、:1898)
    default: return undefined // stop / plugin-add(:2975-2978)
  }
}

/** 与 Python 的 json.dumps(v, ensure_ascii=False) 同样的输出:键按插入顺序,分隔符是 ", " 与 ": ",中文原样。 */
function pyDumps(v: unknown): string {
  if (v === null) return "null"
  if (typeof v === "boolean") return v ? "true" : "false"
  if (typeof v === "number") {
    if (!Number.isInteger(v)) throw new Error(`不是整数:${v}(forge 事件里的数都是 int,sandbox.py:1223-1229)`)
    return String(v)
  }
  if (typeof v === "string") return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(pyDumps).join(", ")}]`
  return `{${Object.entries(v as Any).map(([k, x]) => `${JSON.stringify(k)}: ${pyDumps(x)}`).join(", ")}}`
}

/** keys 必须是 canon 的子序列:每个键都在 canon 里,先后同 canon,不重复 */
function orderProblems(keys: string[], canon: string[]) {
  const out: string[] = []
  let pos = 0
  for (const k of keys) {
    const at = canon.indexOf(k)
    if (at < 0) out.push(`多出键 ${k}`)
    else if (at < pos) out.push(`键 ${k} 的顺序或重复不对`)
    pos = Math.max(pos, at + 1)
  }
  return out
}

/** 一行夹具的问题清单。只查 forge 事件形状的行(@1 的,和形状完整的 @2 的);故意写坏的噪声行不查。
 *  defensive 为真时放行两处「协议外」的超长(S33 是防御性用例:5000 字的 detail、远超 8 行的 export 摘要)。 */
function eventProblems(line: string, defensive = false): string[] {
  let ev: Any
  try {
    ev = JSON.parse(line)
  } catch {
    return []
  }
  if (!ev || typeof ev !== "object" || typeof ev.schema !== "string" || !ev.schema.startsWith("neko-sandbox/run-event@")) return []
  if (typeof ev.step !== "string" || typeof ev.status !== "string") return []
  const out: string[] = []
  try {
    if (pyDumps(ev) !== line) out.push("与 json.dumps(ev, ensure_ascii=False) 的输出不逐字节相同")
  } catch (e) {
    out.push((e as Error).message)
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(ev.ts)) out.push(`ts 不是秒级 UTC:${ev.ts}`)
  const keys = Object.keys(ev)
  if (keys.slice(0, 4).join() !== "schema,ts,step,status") out.push(`前四个键不是 schema,ts,step,status:${keys.slice(0, 4)}`)
  out.push(...orderProblems(keys, EVENT_KEYS))
  if (!STEPS.includes(ev.step)) out.push(`不认识的 step:${ev.step}`)
  if (!STATUSES.includes(ev.status)) out.push(`不认识的 status:${ev.status}`)
  const rule = dataRule(ev.step, ev.status)
  const hasData = "data" in ev
  if (rule === undefined && hasData) out.push(`${ev.step}/${ev.status} 事件不该有 data`)
  if (Array.isArray(rule) && !hasData) out.push(`${ev.step}/${ev.status} 事件缺 data`)
  if (hasData) {
    const keys = ev.data && typeof ev.data === "object" && !Array.isArray(ev.data) ? Object.keys(ev.data) : null
    const canon = rule || (ev.step === "run" ? RUN_DATA : null)
    if (!keys || !canon || keys.join() !== canon.join()) out.push(`${ev.step}/${ev.status} 的 data 键不对:${keys}`)
  }
  if (!defensive && typeof ev.detail === "string" && ev.detail.length > 501) out.push(`detail 超过 forge 的上限(500 字加「…」):${ev.detail.length}`)
  if (ev.step === "run") {
    if (!("repro" in ev)) out.push("run 事件缺 repro")
    if (!("exit_code" in ev)) out.push("run 事件缺 exit_code")
    const http = ev.data && ev.data.http
    if (http !== undefined) {
      if (typeof http !== "object" || http === null || Array.isArray(http) || !Object.keys(http).length) out.push("run 的 data.http 缺失")
      else out.push(...orderProblems(Object.keys(http), ["create", "get", "export", "cancel"]))
    }
    const ex = ev.data && ev.data.export
    if (ex !== undefined) {
      if (!ex || !["count,items", "count,items,result,result_truncated"].includes(Object.keys(ex).join())) {
        out.push(`run 的 data.export 键不对:${ex && Object.keys(ex)}`)
      } else {
        for (const row of ex.items) out.push(...orderProblems(Object.keys(row), ["export_item_id", "type", "category", "label", "json_keys", "text_len"]))
        if (!defensive && ex.items.length > 8) out.push("export 摘要超过 8 行(forge 最多 8 行,:1423)")
        if (!defensive && ex.result && !ex.result.truncated && pyDumps(ex.result).length > 2000) out.push("export.result 超过 2000 字符(:1438)")
      }
    }
  }
  // stop / plugin-add 走 _run_with_events(sandbox.py:2950-2979):带 --root 时 repro 一开始就设好(:2962),
  // 每个 _EventLog 的第一条事件、也就是这个子命令唯一那条,一定带它(:2958 新建的日志 _first=True,:1219)
  if (ev.step === "stop" || ev.step === "plugin-add") {
    if (!("repro" in ev)) out.push(`${ev.step} 事件缺 repro`)
  }
  if ("repro" in ev) {
    if (!ev.repro || Object.keys(ev.repro).join() !== "host,plugin") out.push("repro 的键不对")
    else {
      for (const [part, canon] of [["host", ["name", "version", "sdk", "commit", "repo"]], ["plugin", ["id", "version", "commit", "dir", "same_checkout"]]] as const) {
        if (!ev.repro[part] || Object.keys(ev.repro[part]).join() !== canon.join()) out.push(`repro.${part} 的键不对`)
      }
    }
  }
  if (ev.attribution === null || ev.detail === null || ev.log_path === "" || ev.attribution === "") out.push("值为空的键该省略而不是写 null / 空串")
  return out
}

describe("夹具形状:每一行都对着 sandbox.py 推出来", () => {
  const files = readdirSync(FIX_DIR).filter((f) => f.endsWith(".ndjson")).sort()
  const linesOf = (file: string) => {
    const sp = createSandboxLineSplitter()
    const out = sp.push(readFileSync(join(FIX_DIR, file), "utf8"))
    const last = sp.flush()
    if (last !== "") out.push(last)
    return out
  }
  const isEventLine = (line: string) => {
    try {
      const ev = JSON.parse(line)
      return !!ev && typeof ev.schema === "string" && ev.schema.startsWith("neko-sandbox/run-event@") &&
        typeof ev.step === "string" && typeof ev.status === "string"
    } catch {
      return false
    }
  }

  test("事件行的键序、省略、ts、data / repro 形状都与代码一致;与 json.dumps 的输出逐字节相同", () => {
    let checked = 0
    for (const file of files) {
      // S33 是防御性夹具,两处协议外的超长放行(下一个用例单独钉住它只在这一个文件里出现)
      const defensive = file === "s33-huge.ndjson"
      linesOf(file).forEach((line, i) => {
        if (!isEventLine(line)) return
        checked++
        expect(eventProblems(line, defensive), `${file} 第 ${i + 1} 行`).toEqual([])
      })
    }
    // 这条校验不是空的:查过的事件行足够多
    expect(checked).toBeGreaterThanOrEqual(150)
  })

  test("只有 S33(防御性)越过 forge 的两处上限:5000 字的 detail、远超 8 行的 export 摘要;S33b 正好卡在上限", () => {
    const offenders: string[] = []
    for (const file of files) {
      linesOf(file).forEach((line, i) => {
        if (isEventLine(line) && eventProblems(line).length) offenders.push(`${file} 第 ${i + 1} 行`)
      })
    }
    expect(offenders).toEqual(["s33-huge.ndjson 第 7 行", "s33-huge.ndjson 第 8 行"])
    const big = linesOf("s33-huge.ndjson")
    expect(eventProblems(big[6])).toEqual(["export 摘要超过 8 行(forge 最多 8 行,:1423)"])
    expect(eventProblems(big[7])).toEqual(["detail 超过 forge 的上限(500 字加「…」):5000"])
    expect(big[6].length).toBeGreaterThanOrEqual(100000)
    expect(JSON.parse(linesOf("s33b-detail-501.ndjson")[6]).detail.length).toBe(501)
  })

  test("同一秒多条事件 ts 相同(秒级),每条流的 ts 不减", () => {
    const tsOf = (file: string) => linesOf(file).filter(isEventLine).map((l) => JSON.parse(l).ts as string)
    for (const file of files) {
      const tss = tsOf(file)
      for (let i = 1; i < tss.length; i++) expect(tss[i] >= tss[i - 1], `${file} 的 ts 倒退:${tss[i - 1]} → ${tss[i]}`).toBe(true)
    }
    expect(tsOf("s00-pass.ndjson").slice(0, 2)).toEqual(["2026-12-04T07:59:51Z", "2026-12-04T07:59:51Z"])
    expect(tsOf("s43-all-at2.ndjson")).toEqual(tsOf("s00-pass.ndjson")) // 内容同 S00,只是 schema 不同
  })

  test("这条校验抓得住写坏的夹具:紧凑分隔符、键序错、小数、缺 ts、该省略的键写了 null", () => {
    const good = linesOf("s00-pass.ndjson")[0]
    expect(eventProblems(good)).toEqual([])
    const ev = JSON.parse(good)
    const dump = (o: Any) => pyDumps(o)
    // eventProblems 返回的是清单:按「有一条问题包含这句话」判
    const has = (line: string, text: string) => eventProblems(line).some((p) => p.includes(text))
    expect(has(JSON.stringify(ev), "与 json.dumps(ev, ensure_ascii=False) 的输出不逐字节相同")).toBe(true)
    const { status, ...rest } = ev
    expect(has(dump({ ...rest, status }), "键 status 的顺序或重复不对")).toBe(true)
    expect(has(dump({ ...rest, status }), "前四个键不是 schema,ts,step,status:schema,ts,step,duration_ms")).toBe(true)
    expect(has(good.replace('"duration_ms": 3', '"duration_ms": 3.5'), "不是整数:3.5")).toBe(true)
    expect(has(dump({ ...ev, attribution: null }), "值为空的键该省略")).toBe(true)
    expect(has(dump({ ...ev, extra: 1 }), "多出键 extra")).toBe(true)
    const { ts, ...noTs } = ev
    expect(has(dump(noTs), "前四个键不是 schema,ts,step,status")).toBe(true)
    expect(has(dump({ ...ev, ts: "2026-12-04T08:00:07.123Z" }), "ts 不是秒级 UTC")).toBe(true)
    expect(has(dump({ ...ev, step: "starp" }), "不认识的 step:starp")).toBe(true)
    expect(has(dump({ ...ev, status: "OK" }), "不认识的 status:OK")).toBe(true)
    expect(has(dump({ ...ev, data: { ...ev.data, extra: 1 } }), "doctor/ok 的 data 键不对")).toBe(true)
    expect(has(dump({ ...ev, repro: { ...ev.repro, extra: 1 } }), "repro 的键不对")).toBe(true)
    expect(has(dump({ ...ev, detail: "x".repeat(600) }), "detail 超过 forge 的上限")).toBe(true)
    // 附录 B 那种漏了 exit_code 的写法同样抓得住:run 事件必须有 exit_code
    const { exit_code, ...noExit } = JSON.parse(linesOf("s00-pass.ndjson")[6])
    expect(exit_code).toBe(0)
    expect(has(dump(noExit), "run 事件缺 exit_code")).toBe(true)
    // forge 的某些事件就是不带 data:guard 的 warn、start、失败路径上的 run;给它们硬加上 data 反而是写坏了
    const warn = linesOf("s20b-noscan.ndjson")[4]
    expect(eventProblems(warn)).toEqual([])
    expect(has(dump({ ...JSON.parse(warn), data: { risks: [], scanned: false } }), "guard/warn 事件不该有 data")).toBe(true)
    const runNoData = linesOf("s10b-dry-load-fail.ndjson")[4]
    expect(Object.keys(JSON.parse(runNoData)).join()).toBe("schema,ts,step,status,duration_ms,attribution,exit_code,detail,repro")
    expect(eventProblems(runNoData)).toEqual([])
    expect(has(dump({ ...JSON.parse(runNoData), data: { risks: [], scanned: false } }), "run/fail 的 data 键不对")).toBe(true)
    expect(has(dump({ ...JSON.parse(linesOf("s20-confirm.ndjson")[5]), data: { risks: ["写盘"] } }), "run/confirm_required 的 data 键不对")).toBe(true)
    expect(has(dump({ ...JSON.parse(linesOf("s00-pass.ndjson")[5]), data: { port: 43117 } }), "start/ok 事件不该有 data")).toBe(true)
    // 准备动作的事件同样必须有 repro:去掉就是写坏了夹具
    const { repro, ...noRepro } = JSON.parse(linesOf("s39b-prep-ok.ndjson")[1])
    expect(repro.plugin.id).toBe("")
    expect(has(dump(noRepro), "plugin-add 事件缺 repro")).toBe(true)
    const { repro: stopRepro, ...noStopRepro } = JSON.parse(linesOf("s39-stop-fail.ndjson")[0])
    expect(stopRepro.plugin.dir).toBe("C:/sb/repo/plugin/plugins")
    expect(has(dump(noStopRepro), "stop 事件缺 repro")).toBe(true)
    // 故意写坏的噪声行不在这条校验的范围里
    for (const noise of ["{not json", "[1,2,3]", '{"schema": "neko-sandbox/run-event@1"}', "noise 0008"]) {
      expect(eventProblems(noise)).toEqual([])
    }
  })
})

describe("共享模块是纯逻辑:能在浏览器里原样加载", () => {
  const src = readFileSync(join(ROOT, "src", "studio", "sandbox-events.mjs"), "utf8")

  test("不碰页面、不引模块、不碰 Node / 进程、不打印", () => {
    for (const bad of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document", "window", "console.", "require(", "process.", "eval(", "node:", "globalThis"]) {
      expect(src.includes(bad), `源码里不该出现 ${bad}`).toBe(false)
    }
    expect(/^import /m.test(src), "不引任何模块").toBe(false)
    expect(src).not.toMatch(/安全|风险/)
  })

  test("导出齐全", () => {
    for (const name of ["createSandboxLineSplitter", "parseSandboxLine", "createSandboxState", "applySandboxLine", "judgeSandboxRun", "clipText", "clipRawLine"]) {
      expect(typeof (sandboxEvents as Any)[name], name).toBe("function")
    }
    // 每种步状态都有自己的图标和文字,图标形状互不相同:黑白屏幕上也分得清
    const states = Object.values(SANDBOX_STEP_STATES)
    expect(states.map((s: Any) => s.icon)).toHaveLength(new Set(states.map((s: Any) => s.icon)).size)
    for (const s of states) {
      expect([...s.icon].length, `${s.label} 的图标`).toBe(1)
      expect(s.label.length).toBeGreaterThan(0)
    }
  })
})
