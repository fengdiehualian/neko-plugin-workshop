import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// 主页(src/studio/pages/main-page.mjs 的 PAGE)里不依赖后端实例的那几段交互,放进最小替身 DOM 里跑:
//   · K03 发送表单 form.onsubmit:任务进行中切走会话,收尾(复原发送按钮/收起停止键)也必须执行
//   · K05 更新弹窗 updShowModal:服务端/远端来的错误文本与版本号先 esc 再拼 innerHTML,不能构成 DOM XSS
//   · K15/K36/K37/K41 已有插件弹窗:重绘保留在途体检状态与焦点、读取列表代次、打开时加载标注、
//       关联刷新失败提示、回车组合态/连按保护、背景 inert / Tab 焦点陷阱 / Esc 关闭 / 「去试运行」记 ref
// 结构与接线另在 test/wb-studio-surface.test.ts 钉住;沙箱面板那一段在 test/wb-studio-sandbox.test.ts。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const MAIN_PAGE_PATH = join(ROOT, "src", "studio", "pages", "main-page.mjs")

function pageHtml(): string {
  const src = readFileSync(MAIN_PAGE_PATH, "utf8")
  const marker = "const PAGE = `"
  const start = src.indexOf(marker)
  if (start < 0) throw new Error("PAGE 模板没找到")
  const bodyStart = start + marker.length
  const bodyEnd = src.indexOf("`", bodyStart)
  if (bodyEnd < 0) throw new Error("PAGE 的收尾反引号没找到")
  return eval("var PROVIDER_PRESETS=[];(`" + src.slice(bodyStart, bodyEnd) + "`)") as string
}

const HTML = pageHtml()
const MAIN_SCRIPT =
  [...HTML.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim()).at(-1) || ""
if (!MAIN_SCRIPT) throw new Error("主页脚本没解析到")

type Rec = Record<string, any>
type Handler = (ev: any) => any

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** 跑完排队的微任务和一轮宏任务(替身 fetch 的应答都是立即 resolve 的 Promise) */
async function flush(n = 40) {
  for (let i = 0; i < n; i++) await Promise.resolve()
  await sleep(0)
  for (let i = 0; i < n; i++) await Promise.resolve()
}
function deferred<T = any>() {
  let resolve!: (v: T) => void
  let reject!: (e: any) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const jsonResponse = (body: Rec, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

/** 最小替身元素:只够主页这几段脚本跑起来 */
class El {
  tagName: string
  id = ""
  className = ""
  style: Rec = {}
  attrs: Rec = {}
  dataset: Rec = {}
  children: El[] = []
  parentNode: El | null = null
  disabled = false
  value = ""
  title = ""
  type = ""
  text = ""
  placeholder = ""
  focused = 0
  scrollTop = 0
  scrollHeight = 0
  onclick: null | ((ev?: any) => any) = null
  onchange: null | ((ev?: any) => any) = null
  listeners: Rec<Handler[]> = {}
  doc: Doc | null = null
  private _html = ""
  private _cl: Rec | null = null
  constructor(tag: string) { this.tagName = tag }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join("") }
  set textContent(v: string) {
    for (const c of this.children) c.parentNode = null
    this.children = []
    this.text = String(v)
    this._html = ""
  }
  get innerHTML(): string { return this._html }
  set innerHTML(v: string) {
    this._html = String(v)
    if (v === "") {
      for (const c of this.children) c.parentNode = null
      this.children = []
      this.text = ""
    }
  }
  get childNodes(): El[] { return this.children }
  get firstChild(): El | null { return this.children[0] || null }
  get classList(): Rec {
    if (this._cl) return this._cl
    const self = this
    const list = () => self.className.split(/\s+/).filter(Boolean)
    this._cl = {
      contains: (c: string) => list().includes(c),
      add: (...cs: string[]) => { const s = new Set(list()); cs.forEach((c) => s.add(c)); self.className = [...s].join(" ") },
      remove: (...cs: string[]) => { const s = new Set(list()); cs.forEach((c) => s.delete(c)); self.className = [...s].join(" ") },
      toggle: (c: string, force?: boolean) => {
        const has = list().includes(c)
        const want = force === undefined ? !has : !!force
        const s = new Set(list())
        if (want) s.add(c); else s.delete(c)
        self.className = [...s].join(" ")
        return want
      },
    }
    return this._cl
  }
  appendChild(n: El) {
    if (n.parentNode) n.parentNode.removeChild(n)
    n.parentNode = this
    this.children.push(n)
    return n
  }
  removeChild(n: El) {
    const i = this.children.indexOf(n)
    if (i >= 0) { this.children.splice(i, 1); n.parentNode = null }
    return n
  }
  insertBefore(n: El, ref: El | null) {
    if (n.parentNode) n.parentNode.removeChild(n)
    n.parentNode = this
    const i = ref ? this.children.indexOf(ref) : -1
    if (i < 0) this.children.push(n); else this.children.splice(i, 0, n)
    return n
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this) }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v) }
  getAttribute(k: string) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null }
  removeAttribute(k: string) { delete this.attrs[k] }
  addEventListener(t: string, fn: Handler) { (this.listeners[t] ||= []).push(fn) }
  removeEventListener(t: string, fn: Handler) {
    const a = this.listeners[t] || []
    const i = a.indexOf(fn)
    if (i >= 0) a.splice(i, 1)
  }
  fire(t: string, ev: any = {}) { for (const fn of [...(this.listeners[t] || [])]) fn(ev) }
  focus() { this.focused++; if (this.doc) this.doc.activeElement = this }
  select() {}
  scrollIntoView() {}
  click() {
    if (this.disabled) return undefined
    if (!this.onclick) return undefined
    return this.onclick({ preventDefault() {}, stopPropagation() {}, target: this, currentTarget: this })
  }
  contains(n: El | null): boolean {
    for (let c: El | null = n; c; c = c.parentNode) if (c === this) return true
    return false
  }
  all(out: El[] = []): El[] {
    for (const c of this.children) { out.push(c); c.all(out) }
    return out
  }
  /** 只够这两段脚本用到的选择器:逗号分隔的简单标签 / :not(:disabled) / [tabindex]:not([tabindex="-1"]) */
  querySelectorAll(sel: string): El[] {
    const parts = sel.split(",").map((s) => s.trim())
    return this.all().filter((el) => parts.some((p) => {
      if (p === "button:not(:disabled)") return el.tagName === "button" && !el.disabled
      if (p === "input:not(:disabled)") return el.tagName === "input" && !el.disabled
      if (p === '[tabindex]:not([tabindex="-1"])') return el.attrs.tabindex !== undefined && el.attrs.tabindex !== "-1"
      return el.tagName.toLowerCase() === p.toLowerCase()
    }))
  }
}

/** 最小替身 document:按页面 HTML 里的 id 建一张元素表(不解析嵌套,需要嵌套的用例自己 appendChild) */
class Doc {
  activeElement: El | null = null
  body: El
  els: Rec<El> = {}
  listeners: Rec<Handler[]> = {}
  header: El | null = null
  constructor(html: string) {
    this.body = new El("body")
    this.body.doc = this
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
      const el = new El("div")
      el.id = m[1]
      el.doc = this
      this.els[m[1]] = el
    }
  }
  getElementById(id: string): El | null { return this.els[id] || null }
  createElement(tag: string): El { const el = new El(tag); el.doc = this; return el }
  querySelector(sel: string): El | null {
    if (sel === "header") {
      if (!this.header) { this.header = new El("header"); this.header.doc = this }
      return this.header
    }
    return null
  }
  addEventListener(t: string, fn: Handler) { (this.listeners[t] ||= []).push(fn) }
  removeEventListener(t: string, fn: Handler) {
    const a = this.listeners[t] || []
    const i = a.indexOf(fn)
    if (i >= 0) a.splice(i, 1)
  }
  fire(t: string, ev: any = {}) { for (const fn of [...(this.listeners[t] || [])]) fn(ev) }
}

// ---------------------------------------------------------------- K03: form.onsubmit

/** 从主页脚本里原样抠出 form.onsubmit=async e=>{...}; 放在一个带 with(scope) 的幽灵作用域里求值:
 *  函数体里读写的页面级变量(t/b/stopbtn/curSession/pendingFiles...)都落在 scope 上,别的状态照常。 */
function submitRuntime(fetchImpl: (url: string, init?: Rec) => Promise<any>, overrides: Rec = {}, realTimers = false) {
  const a = MAIN_SCRIPT.indexOf("form.onsubmit=async e=>{")
  const b = MAIN_SCRIPT.indexOf("// 回车发送(", a)
  if (a < 0 || b < a) throw new Error("找不到 form.onsubmit")
  const src = MAIN_SCRIPT.slice(a, b)
  const doc = {
    createElement: (tag: string) => new El(tag),
    getElementById: () => null,
  }
  const messages: Array<{ cls: string; html: string }> = []
  const chat = new El("chat")
  const scope: Rec = {
    form: { onsubmit: null as any },
    t: new El("textarea"),
    b: new El("button"),
    stopbtn: new El("button"),
    chat,
    curSession: "s1",
    consultNext: false,
    curFirstRound: true,
    expertOn: false,
    pendingFiles: [] as Rec[],
    sessionDrafts: {} as Rec,
    tyTimer: null,
    workMode: "build",
    ctxUsed: 0,
    add: (cls: string, html: string) => {
      messages.push({ cls, html })
      const d = new El("div")
      d.className = "msg " + cls
      d.innerHTML = html
      chat.appendChild(d)
    },
    esc: (s: any) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    parseExtras: (s: any) => ({ text: String(s == null ? "" : s), qOpts: null, isPlan: false }),
    modFilesHtml: () => "",
    extrasHtml: () => "",
    panelLine: () => "",
    usageLine: () => "",
    errHtml: (m: any) => "ERR:" + String(m),
    retryText: () => "",
    apText: () => "",
    fmtCtx: (n: any) => String(n),
    updateCtxBar: () => {},
    renderAttach: () => {},
    refreshList: () => {},
    loadCurrent: () => {},
    ...overrides,
  }
  const fn = new Function(
    "document", "fetch", "navigator", "setInterval", "clearInterval", "setTimeout", "clearTimeout", "FileReader", "__scope",
    "with(__scope){" + src + "} return __scope.form.onsubmit;",
  )
  const onsubmit = fn(
    doc, fetchImpl, { onLine: true },
    realTimers ? setInterval : (() => 1), realTimers ? clearInterval : (() => {}), () => 0, () => {}, class {},
    scope,
  ) as (e: any) => Promise<void>
  return { onsubmit, scope, messages, chat }
}

/** 阶段2-C:从主页脚本里抠出 restoreSessionDraft 与 renderMessages(切回会话时恢复草稿的接线),
 *  放进带 with(scope) 的最小运行环境;scope 可与 submitRuntime 共用(t/pendingFiles/sessionDrafts 等是同一份)。 */
function sessionDraftRuntime(overrides: Rec = {}) {
  const fnStart = MAIN_SCRIPT.indexOf("function restoreSessionDraft(")
  if (fnStart < 0) throw new Error("主页脚本缺少 restoreSessionDraft(切回会话恢复草稿)")
  const fnEnd = MAIN_SCRIPT.indexOf("\n}", fnStart)
  if (fnEnd < 0) throw new Error("restoreSessionDraft 源码没有收尾")
  const restoreSrc = MAIN_SCRIPT.slice(fnStart, fnEnd + 2)
  const rmStart = MAIN_SCRIPT.indexOf("function renderMessages(s){")
  const rmEnd = MAIN_SCRIPT.indexOf("async function loadCurrent(){", rmStart)
  if (rmStart < 0 || rmEnd < 0) throw new Error("找不到 renderMessages")
  const renderSrc = MAIN_SCRIPT.slice(rmStart, rmEnd)
  const chat = new El("chat")
  const renders: number[] = []
  const scope: Rec = {
    t: new El("textarea"),
    pendingFiles: [] as Rec[],
    sessionDrafts: {} as Rec,
    curSession: "sA",
    curFirstRound: true,
    tyTimer: null,
    ctxUsed: 0,
    chat,
    renderAttach: () => { renders.push(scope.pendingFiles.length) },
    add: () => {},
    esc: (s: any) => String(s),
    parseExtras: (s: any) => ({ text: String(s == null ? "" : s), qOpts: null, isPlan: false }),
    modFilesHtml: () => "",
    extrasHtml: () => "",
    panelLine: () => "",
    usageLine: () => "",
    fmtCtx: (n: any) => String(n),
    updateCtxBar: () => {},
    clearInterval: () => {},
    ...overrides,
  }
  const doc = { createElement: (tag: string) => new El(tag) }
  const factory = new Function(
    "document", "__scope",
    "with(__scope){return (function(){" + restoreSrc + "\n" + renderSrc + "\nreturn {restoreSessionDraft, renderMessages};})()}",
  )
  const api = factory(doc, scope) as { restoreSessionDraft: (sid: string) => void; renderMessages: (s: any) => void }
  return { ...api, scope, renders, chat }
}

describe("form.onsubmit 收尾(K03)", () => {
  const mkFetch = () => {
    const taskD = deferred<any>()
    const calls: string[] = []
    const impl = async (url: string) => {
      calls.push(String(url))
      if (url === "/api/task") return taskD.promise
      if (url === "/api/experts") return jsonResponse({ enabled: false })
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    }
    return { taskD, calls, impl }
  }
  const run = (rt: ReturnType<typeof submitRuntime>) => rt.onsubmit({ preventDefault() {} })

  test("任务进行中切走会话:任务结束后发送按钮复原、停止键收起、输入框可再用(旧代码在这里提前 return,页面卡死在不能发送)", async () => {
    const f = mkFetch()
    const rt = submitRuntime(f.impl)
    rt.scope.t.value = "做个插件"
    rt.scope.b.disabled = false
    const p = run(rt)
    await flush()
    // 任务在途:发送按钮灰着、停止键显示、输入框清空
    expect(rt.scope.b.disabled).toBe(true)
    expect(rt.scope.t.value).toBe("")
    expect(rt.scope.stopbtn.style.display).toBe("")
    expect(f.calls).toContain("/api/task")
    // 任务进行中用户切到别的会话(switchTo/newChat 只改 curSession)
    rt.scope.curSession = "s2"
    f.taskD.resolve(jsonResponse({ ok: true, reply: "完成!", modifiedFiles: [], artifacts: [], usage: { input: 1, output: 1 } }))
    await p
    expect(rt.scope.b.disabled, "切走会话后发送按钮必须复原(否则回车发送也发不出去)").toBe(false)
    expect(rt.scope.stopbtn.style.display).toBe("none")
    expect(rt.scope.t.disabled).toBe(false)
    expect(rt.scope.t.focused).toBeGreaterThan(0)
    // 结果不渲染进切过去的会话聊天区:只有发送时那条用户气泡
    expect(rt.messages.map((m) => m.cls)).toEqual(["user"])
  })

  test("留在原会话:结果正常渲染,收尾照旧(对照)", async () => {
    const f = mkFetch()
    const rt = submitRuntime(f.impl)
    rt.scope.t.value = "做个插件"
    const p = run(rt)
    await flush()
    f.taskD.resolve(jsonResponse({ ok: true, reply: "做好了", modifiedFiles: [], artifacts: [], usage: { input: 10, output: 5 } }))
    await p
    expect(rt.scope.b.disabled).toBe(false)
    expect(rt.scope.stopbtn.style.display).toBe("none")
    expect(rt.messages.map((m) => m.cls)).toEqual(["user", "ok"])
    expect(rt.messages[1].html).toContain("做好了")
  })

  test("任务请求失败(断网):发送按钮复原、停止键收起、错误气泡照出", async () => {
    const rt = submitRuntime(async (url: string) => {
      if (url === "/api/task") throw new TypeError("Failed to fetch")
      if (url === "/api/experts") return jsonResponse({ enabled: false })
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    })
    rt.scope.t.value = "做个插件"
    await run(rt)
    expect(rt.scope.b.disabled).toBe(false)
    expect(rt.scope.stopbtn.style.display).toBe("none")
    expect(rt.messages.map((m) => m.cls)).toEqual(["user", "err"])
    expect(rt.messages[1].html).toContain("网络连接断了")
  })

  test("附件预检失败提前 return:发送按钮与输入框也复原,不发任务", async () => {
    const f = mkFetch()
    const rt = submitRuntime(f.impl)
    rt.scope.t.value = "发个附件"
    rt.scope.pendingFiles = [{ name: "big.bin", file: { size: 7 * 1000 * 1000 } }]
    await run(rt)
    expect(rt.scope.b.disabled).toBe(false)
    expect(rt.scope.t.disabled).toBe(false)
    expect(rt.scope.t.focused).toBeGreaterThan(0)
    expect(rt.messages.map((m) => m.cls)).toEqual(["err"])
    expect(rt.messages[0].html).toContain("太大")
    expect(f.calls).not.toContain("/api/task")
  })
})

// ---------------------------------------------------------------- 阶段2-D:任务收尾刷新「让 AI 帮我修」按钮状态

describe("阶段2-D form.onsubmit 收尾调 sbFixRefresh(成功/停止/异常/切走会话)", () => {
  const run = (rt: ReturnType<typeof submitRuntime>) => rt.onsubmit({ preventDefault() {} })
  const mk = (overrides: Rec = {}) => {
    const calls: string[] = []
    const taskD = deferred<any>()
    const impl = async (url: string) => {
      calls.push(String(url))
      if (url === "/api/task") return taskD.promise
      if (url === "/api/experts") return jsonResponse({ enabled: false })
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    }
    const refreshes: boolean[] = []
    let rtRef: ReturnType<typeof submitRuntime> | null = null
    const rt = submitRuntime(impl, {
      sbFixRefresh: () => { if (rtRef) refreshes.push(!!rtRef.scope.b.disabled) },
      ...overrides,
    })
    rtRef = rt
    return { calls, taskD, rt, refreshes }
  }

  test("任务成功结束:finally 调 sbFixRefresh,且调用时发送按钮已恢复可点", async () => {
    const f = mk()
    f.rt.scope.t.value = "做个插件"
    const p = run(f.rt)
    await flush()
    expect(f.rt.scope.b.disabled).toBe(true)
    f.taskD.resolve(jsonResponse({ ok: true, reply: "完成", modifiedFiles: [], artifacts: [], usage: { input: 1, output: 1 } }))
    await p
    expect(f.refreshes.length, "任务结束后应调 sbFixRefresh 刷新「让 AI 帮我修」按钮").toBeGreaterThan(0)
    expect(f.refreshes[f.refreshes.length - 1], "调 sbFixRefresh 时发送按钮应已恢复(b.disabled=false)").toBe(false)
    expect(f.rt.scope.b.disabled).toBe(false)
  })

  test("任务被停止(stopped):finally 调 sbFixRefresh,且调用时发送按钮已恢复可点", async () => {
    const f = mk()
    f.rt.scope.t.value = "做个插件"
    const p = run(f.rt)
    await flush()
    f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: false }))
    await p
    expect(f.refreshes.length, "停止返回后也应调 sbFixRefresh").toBeGreaterThan(0)
    expect(f.refreshes[f.refreshes.length - 1], "调 sbFixRefresh 时发送按钮应已恢复").toBe(false)
    expect(f.rt.scope.b.disabled).toBe(false)
  })

  test("任务请求异常(断网):finally 调 sbFixRefresh,且调用时发送按钮已恢复可点", async () => {
    const refreshes: boolean[] = []
    let rtRef: ReturnType<typeof submitRuntime> | null = null
    const rt = submitRuntime(async (url: string) => {
      if (url === "/api/task") throw new TypeError("Failed to fetch")
      if (url === "/api/experts") return jsonResponse({ enabled: false })
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    }, { sbFixRefresh: () => { if (rtRef) refreshes.push(!!rtRef.scope.b.disabled) } })
    rtRef = rt
    rt.scope.t.value = "做个插件"
    await run(rt)
    expect(refreshes.length, "异常收尾也应调 sbFixRefresh").toBeGreaterThan(0)
    expect(refreshes[refreshes.length - 1], "调 sbFixRefresh 时发送按钮应已恢复").toBe(false)
    expect(rt.scope.b.disabled).toBe(false)
  })

  test("任务进行中切走会话(提前 return):finally 仍调 sbFixRefresh,且调用时发送按钮已恢复可点", async () => {
    const f = mk({ curSession: "sA" })
    f.rt.scope.t.value = "做个插件"
    const p = run(f.rt)
    await flush()
    f.rt.scope.curSession = "sB"
    f.taskD.resolve(jsonResponse({ ok: true, reply: "完成", modifiedFiles: [], artifacts: [], usage: { input: 1, output: 1 } }))
    await p
    expect(f.refreshes.length, "切走会话提前 return 的收尾也要调 sbFixRefresh").toBeGreaterThan(0)
    expect(f.refreshes[f.refreshes.length - 1], "调 sbFixRefresh 时发送按钮应已恢复").toBe(false)
    expect(f.rt.scope.b.disabled).toBe(false)
  })
})

// ---------------------------------------------------------------- 专家会诊状态渲染(1-3)

/** 从主页脚本里原样抠出 panelLine/panelStatusText/epHeadText/epListHtml 这几个纯渲染函数 */
function panelRuntime() {
  const a = MAIN_SCRIPT.indexOf("function panelSelMembers(")
  const b = MAIN_SCRIPT.indexOf("// Build 模式任务收尾", a)
  if (a < 0 || b < a) throw new Error("找不到专家会诊摘要/实时卡渲染函数")
  const src = MAIN_SCRIPT.slice(a, b)
  // panelLine/panelUsageText 会用到 fmtTok:从页面脚本里原样抠出来一起求值
  const fa = MAIN_SCRIPT.indexOf("function fmtTok(")
  const fb = MAIN_SCRIPT.indexOf("\n", fa)
  if (fa < 0 || fb < fa) throw new Error("找不到 fmtTok")
  const fmtSrc = MAIN_SCRIPT.slice(fa, fb)
  const esc = (s: any) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  const fn = new Function("esc", fmtSrc + "\n" + src + "\nreturn {panelStatusText,panelWhy,panelLine,panelUsageText,epHeadText,epListHtml};")
  return fn(esc) as Rec
}
/** 从主页脚本抠出 renderUsage,在最小替身里跑一次,返回渲染出的 HTML */
function usageRuntime() {
  const a = MAIN_SCRIPT.indexOf("function usageTabBtn(")
  const b = MAIN_SCRIPT.indexOf("async function openUsage(){", a)
  if (a < 0 || b < a) throw new Error("找不到 renderUsage")
  const src = MAIN_SCRIPT.slice(a, b)
  const fa = MAIN_SCRIPT.indexOf("function fmtTok(")
  const fb = MAIN_SCRIPT.indexOf("\n", fa)
  if (fa < 0 || fb < fa) throw new Error("找不到 fmtTok")
  const fmtSrc = MAIN_SCRIPT.slice(fa, fb)
  const esc2 = (s: any) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  return (data: Rec) => {
    const body: Rec = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null }
    const fn = new Function("usageBody", "usageData", "usageTab", "usageWin", "fmtTok", "esc", "document",
      fmtSrc + "\n" + src + "\nrenderUsage();")
    fn(body, data, "date", 7, (n: any) => String(n ?? 0), esc2, { createElement: () => ({}) })
    return String(body.innerHTML)
  }
}

const pMem = (id: string, name: string, status: string, extra: Rec = {}): Rec => ({
  id, name, role: "", status, ms: 0, err: "", via: "", ...extra,
})
const pBase = (extra: Rec): Rec => ({
  status: "ok", reason: "", selected: 0, done: 0, failed: 0, ms: 2500, skipped: false, routed: false, members: [], ...extra,
})

describe("专家会诊状态渲染(1-3)", () => {
  const { panelLine, panelStatusText, panelWhy, epHeadText, epListHtml } = panelRuntime()
  const run = (rt: ReturnType<typeof submitRuntime>) => rt.onsubmit({ preventDefault() {} })

  test("ok:显示参与人数与名单,不说无需会诊", () => {
    const p = pBase({
      status: "ok", selected: 2, done: 2, failed: 0, routed: true, ms: 3000,
      members: [pMem("neko-tdd", "云测", "done", { ms: 1200 }), pMem("neko-security", "云安", "done", { ms: 1500 })],
    })
    const h = panelLine(p)
    expect(h).toContain("专家会诊: 2 位参与(云测、云安)")
    expect(h).toContain("用时 3s")
    expect(h).not.toContain("无需会诊")
    expect(h).not.toContain("未完成")
  })

  test("partial:显示参与/失败人数与失败原因(部分成功)", () => {
    const p = pBase({
      status: "partial", reason: "上游限流", selected: 2, done: 1, failed: 1, routed: true,
      members: [
        pMem("neko-tdd", "云测", "done", { ms: 900 }),
        pMem("neko-security", "云安", "error", { err: "上游限流", via: "主力号 · m" }),
        pMem("neko-architect", "云远", "unselected", { err: "本次未召集" }),
      ],
    })
    const h = panelLine(p)
    expect(h).toContain("1 位参与(云测)")
    expect(h).toContain("1 位失败(上游限流)")
    expect(h).not.toContain("无需会诊")
  })

  test("no_experts:主脑真的一个都没选时才显示无需会诊", () => {
    const p = pBase({
      status: "no_experts", reason: "主脑判断本轮无需会诊", selected: 0, done: 0, failed: 0, routed: false, ms: 1200,
      members: [pMem("neko-tdd", "云测", "unselected", { err: "本次未召集" }), pMem("neko-security", "云安", "unselected", { err: "本次未召集" })],
    })
    const h = panelLine(p)
    expect(h).toContain("主脑判断本轮无需会诊")
    expect(h).toContain("用时 1s")
    expect(h).not.toContain("未完成")
  })

  test("all_failed:全部失败显示原因,不显示成无需会诊,也不拿 unselected 的「本次未召集」当原因", () => {
    const p = pBase({
      status: "all_failed", reason: "响应超时、连接失败", selected: 2, done: 0, failed: 2, routed: true,
      members: [
        pMem("neko-tdd", "云测", "unselected", { err: "本次未召集" }),
        pMem("neko-security", "云安", "error", { err: "响应超时" }),
        pMem("neko-architect", "云远", "error", { err: "连接失败" }),
      ],
    })
    const h = panelLine(p)
    expect(h).toContain("专家会诊未完成(全部失败:响应超时、连接失败),主理人直接回答")
    expect(h).not.toContain("无需会诊")
    expect(h).not.toContain("主脑判断")
    expect(h).not.toContain("本次未召集")
  })

  test("rate_limited:1 位限流也显示限流,不显示成无需会诊", () => {
    const p = pBase({
      status: "rate_limited", reason: "上游限流", selected: 1, done: 0, failed: 1, routed: true,
      members: [
        pMem("neko-tdd", "云测", "error", { err: "上游限流" }),
        pMem("neko-security", "云安", "unselected", { err: "本次未召集" }),
      ],
    })
    const h = panelLine(p)
    expect(h).toContain("专家会诊未完成(上游限流),主理人直接回答")
    expect(h).not.toContain("无需会诊")
  })

  test("deadline:到达总时限显示已到总时限,不是时间预算用尽,也不是无需会诊", () => {
    const p = pBase({
      status: "deadline", reason: "已到总时限", selected: 2, done: 0, failed: 2, routed: true,
      members: [pMem("neko-tdd", "云测", "skipped", { err: "已到总时限,已跳过" }), pMem("neko-security", "云安", "skipped", { err: "已到总时限,已跳过" })],
    })
    const h = panelLine(p)
    expect(h).toContain("专家会诊未完成(已到总时限),主理人直接回答")
    expect(h).not.toContain("时间预算用尽")
    expect(h).not.toContain("无需会诊")
  })

  test("stopped:用户停止显示用户已停止,不是时间预算用尽,也不说主理人直接回答", () => {
    const p = pBase({
      status: "stopped", reason: "用户已停止", selected: 2, done: 0, failed: 2, routed: true,
      members: [
        pMem("neko-tdd", "云测", "skipped", { err: "用户已停止" }),
        pMem("neko-security", "云安", "skipped", { err: "用户已停止" }),
        pMem("neko-architect", "云远", "unselected", { err: "本次未召集" }),
      ],
    })
    const h = panelLine(p)
    expect(h).toContain("专家会诊:用户已停止")
    expect(h).not.toContain("时间预算用尽")
    expect(h).not.toContain("主理人直接回答")
    expect(h).not.toContain("无需会诊")
  })

  test("no_api:未配置可用模型服务显示未配置,不显示成无需会诊", () => {
    const p = pBase({
      status: "no_api", reason: "未配置可用的模型服务", selected: 0, done: 0, failed: 0,
      members: [pMem("neko-tdd", "云测", "skipped", { err: "未配置可用的模型服务" })],
    })
    const h = panelLine(p)
    expect(h).toContain("未配置可用的模型服务")
    expect(h).not.toContain("无需会诊")
  })

  test("没有可用专家成员(空成员表,status=no_experts):仍显示说明行", () => {
    const h = panelLine(pBase({ status: "no_experts", reason: "没有可用的专家成员", members: [] }))
    expect(h).toContain("专家会诊:没有可用的专家成员")
    expect(h).not.toContain("主脑判断本轮无需会诊")
  })

  test("历史消息没带 status(旧格式):原因只从 selected 成员取,不把 unselected 的「本次未召集」当原因", () => {
    const legacy = {
      ms: 1000, routed: true, skipped: false,
      members: [
        pMem("neko-tdd", "云测", "unselected", { err: "本次未召集" }),
        pMem("neko-security", "云安", "error", { err: "响应超时" }),
      ],
    }
    const h = panelLine(legacy)
    expect(h).toContain("全部失败:响应超时")
    expect(h).not.toContain("本次未召集")
    expect(h).not.toContain("无需会诊")
    expect(panelWhy(legacy)).toBe("响应超时")
    expect(panelWhy({ members: [pMem("a", "甲", "unselected", { err: "本次未召集" }), pMem("b", "乙", "error", { err: "连接失败" })] })).toBe("连接失败")
  })

  test("实时卡:标题按状态渲染,0 位成功时不再硬编码上游限流", () => {
    expect(epHeadText({ phase: "running", members: [] })).toBe("🧠 专家会诊中…")
    const failed = pBase({
      phase: "done", status: "all_failed", reason: "响应超时", selected: 2, done: 0, failed: 2,
      startedAt: 1000, finishedAt: 3500,
      members: [pMem("neko-tdd", "云测", "error", { err: "响应超时" }), pMem("neko-security", "云安", "error", { err: "响应超时" })],
    })
    const hf = epHeadText(failed)
    expect(hf).toContain("全部失败:响应超时")
    expect(hf).toContain("3s")
    expect(hf).not.toContain("上游限流")
    const partial = pBase({
      phase: "done", status: "partial", reason: "上游限流", selected: 2, done: 1, failed: 1, startedAt: 1000, finishedAt: 4000,
      members: [pMem("neko-tdd", "云测", "done", { ms: 800 }), pMem("neko-security", "云安", "error", { err: "上游限流" })],
    })
    expect(epHeadText(partial)).toContain("1 位参与(云测), 1 位失败(上游限流)")
    expect(epHeadText(partial)).toContain("3s")
    expect(epHeadText(pBase({ phase: "done", status: "stopped", reason: "用户已停止", startedAt: 1000, finishedAt: 2000, members: [pMem("a", "云测", "skipped", { err: "用户已停止" })] }))).toContain("用户已停止")
    expect(epHeadText(pBase({ phase: "done", status: "no_experts", reason: "主脑判断本轮无需会诊", startedAt: 1000, finishedAt: 2000, members: [pMem("a", "云测", "unselected", { err: "本次未召集" })] }))).toContain("主脑判断本轮无需会诊")
    expect(epHeadText(pBase({ phase: "done", status: "deadline", reason: "已到总时限", startedAt: 1000, finishedAt: 2000, members: [pMem("a", "云测", "skipped", { err: "已到总时限,已跳过" })] }))).toContain("已到总时限")
    expect(epHeadText(pBase({ phase: "done", status: "rate_limited", reason: "上游限流", startedAt: 1000, finishedAt: 2000, members: [pMem("a", "云测", "error", { err: "上游限流" })] }))).toContain("上游限流")
    expect(epHeadText(pBase({ phase: "done", status: "no_api", reason: "未配置可用的模型服务", startedAt: 1000, finishedAt: 2000, members: [pMem("a", "云测", "skipped", { err: "未配置可用的模型服务" })] }))).toContain("未配置可用的模型服务")
  })

  test("实时卡成员列表:未召集不显示 err,失败/跳过显示原因", () => {
    const p = pBase({
      members: [
        pMem("neko-tdd", "云测", "done", { ms: 3000, via: "主力号 · m" }),
        pMem("neko-security", "云安", "error", { err: "上游限流", via: "主力号 · m" }),
        pMem("neko-architect", "云远", "skipped", { err: "用户已停止", via: "跟随默认" }),
        pMem("neko-reviewer", "云严", "unselected", { err: "本次未召集" }),
      ],
    })
    const h = epListHtml(p)
    expect(h).toContain("云测")
    expect(h).toContain("完成 3s")
    expect(h).toContain("(上游限流)")
    expect(h).toContain("(用户已停止)")
    expect(h).not.toContain("(本次未召集)")
  })

  test("panelStatusText 不依赖成员列表也能按 status 给出正确文案", () => {
    expect(panelStatusText(pBase({ status: "stopped", members: [] }))).toBe("专家会诊:用户已停止")
    expect(panelStatusText(pBase({ status: "rate_limited", members: [] }))).toBe("专家会诊未完成(上游限流),主理人直接回答")
    expect(panelStatusText(pBase({ status: "all_failed", members: [] }))).toBe("专家会诊未完成(全部失败),主理人直接回答")
  })

  test("任务被用户停止:错误气泡除「⏹ 已停止」外还显示专家会诊用户已停止(不是时间预算用尽)", async () => {
    const mt = panelRuntime()
    const rt = submitRuntime(async (url: string) => {
      if (url === "/api/task") return jsonResponse({
        ok: false, stopped: true, error: "任务已停止",
        expertPanel: pBase({
          status: "stopped", reason: "用户已停止", selected: 1, done: 0, failed: 1, ms: 2100, routed: true,
          members: [pMem("neko-tdd", "云测", "skipped", { err: "用户已停止" }), pMem("neko-security", "云安", "unselected", { err: "本次未召集" })],
        }),
      })
      if (url === "/api/experts") return jsonResponse({ enabled: false })
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    }, { panelLine: mt.panelLine })
    rt.scope.t.value = "做个插件"
    await run(rt)
    expect(rt.messages.map((m) => m.cls)).toEqual(["user", "err"])
    expect(rt.messages[1].html).toContain("⏹ 已停止")
    expect(rt.messages[1].html).toContain("用户已停止")
    expect(rt.messages[1].html).not.toContain("时间预算用尽")
    expect(rt.messages[1].html).not.toContain("无需会诊")
  })

  test("最终回复带 all_failed 结局:渲染未完成原因,不显示成无需会诊", async () => {
    const mt = panelRuntime()
    const rt = submitRuntime(async (url: string) => {
      if (url === "/api/task") return jsonResponse({
        ok: true, reply: "主理人直接回答", modifiedFiles: [], artifacts: [], usage: { input: 1, output: 1 },
        expertPanel: pBase({
          status: "all_failed", reason: "响应超时", selected: 2, done: 0, failed: 2, routed: true,
          members: [pMem("neko-tdd", "云测", "error", { err: "响应超时" }), pMem("neko-security", "云安", "error", { err: "响应超时" })],
        }),
      })
      if (url === "/api/experts") return jsonResponse({ enabled: false })
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    }, { panelLine: mt.panelLine })
    rt.scope.t.value = "做个插件"
    await run(rt)
    expect(rt.messages.map((m) => m.cls)).toEqual(["user", "ok"])
    expect(rt.messages[1].html).toContain("全部失败:响应超时")
    expect(rt.messages[1].html).not.toContain("无需会诊")
  })

  test("专家会诊实时卡:任务结束后收起不残留,也不再轮询会诊进度", async () => {
    const taskD = deferred<any>()
    const calls: string[] = []
    const rt = submitRuntime(async (url: string) => {
      calls.push(String(url))
      if (url === "/api/task") return taskD.promise
      if (url === "/api/experts") return jsonResponse({ enabled: true })
      if (url === "/api/expert-progress") return jsonResponse({ phase: "running", status: "running", startedAt: Date.now(), finishedAt: 0, members: [] })
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    })
    rt.scope.t.value = "做个插件"
    const p = run(rt)
    await flush()
    // 任务进行中:实时会诊卡挂在聊天区
    expect(rt.chat.children.some((c) => c.innerHTML.includes("专家会诊中"))).toBe(true)
    taskD.resolve(jsonResponse({ ok: true, reply: "完成!", modifiedFiles: [], artifacts: [], usage: { input: 1, output: 1 } }))
    await p
    // 任务结束:实时卡被收起,不留「会诊中」残留
    expect(rt.chat.children.some((c) => c.innerHTML.includes("专家会诊中"))).toBe(false)
    const epCalls = calls.filter((u) => u === "/api/expert-progress").length
    await sleep(850)
    expect(calls.filter((u) => u === "/api/expert-progress").length, "任务结束后不该继续轮询会诊进度").toBe(epCalls)
  })

  test("专家会诊实时卡:任务出错(断网)时同样收起,不残留", async () => {
    const taskD = deferred<any>()
    const rt = submitRuntime(async (url: string) => {
      if (url === "/api/task") return taskD.promise
      if (url === "/api/experts") return jsonResponse({ enabled: true })
      if (url === "/api/expert-progress") return jsonResponse({ phase: "running", status: "running", startedAt: Date.now(), finishedAt: 0, members: [] })
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    })
    rt.scope.t.value = "做个插件"
    const p = run(rt)
    await flush()
    expect(rt.chat.children.some((c) => c.innerHTML.includes("专家会诊中"))).toBe(true)
    taskD.reject(new TypeError("Failed to fetch"))
    await p
    expect(rt.chat.children.some((c) => c.innerHTML.includes("专家会诊中"))).toBe(false)
    expect(rt.messages.map((m) => m.cls)).toEqual(["user", "err"])
  })
})

// ---------------------------------------------------------------- 阶段2:触发方式/任务 id/用量展示(2-1/2-4/2-5)

describe("专家会诊阶段2:触发/任务id/用量展示", () => {
  const { panelLine, panelStatusText, panelUsageText, epHeadText } = panelRuntime()
  const run = (rt: ReturnType<typeof submitRuntime>) => rt.onsubmit({ preventDefault() {} })

  test("会诊 Token 单列:null 写「未统计」,有数字显示 ↑↓,部分未统计另注次数", () => {
    expect(panelUsageText(null)).toBe("会诊 Token 未统计")
    expect(panelUsageText({ input: 100, output: 40, reasoning: 10, unknown: 0 })).toBe("会诊 Token ↑100 ↓50 (含思考 10)")
    expect(panelUsageText({ input: 10, output: 5, reasoning: 0, unknown: 2 })).toBe("会诊 Token ↑10 ↓5 · 另有 2 次未统计")
    const pNo = pBase({
      status: "ok", selected: 1, done: 1, routed: true, usage: null,
      members: [pMem("neko-tdd", "云测", "done", { ms: 100 })],
    })
    const h0 = panelLine(pNo)
    expect(h0).toContain("会诊 Token 未统计")
    expect(h0).not.toContain("↑")
    const pKnown = pBase({
      status: "ok", selected: 1, done: 1, routed: true, usage: { input: 11, output: 7, reasoning: 3, tokens: 21, calls: 2, unknown: 0 },
      members: [pMem("neko-tdd", "云测", "done", { ms: 100 })],
    })
    expect(panelLine(pKnown)).toContain("会诊 Token ↑11 ↓10 (含思考 3)")
    // 旧格式(没有 usage 字段)不硬加会诊 Token 列
    expect(panelLine(pBase({ status: "ok", selected: 1, done: 1, members: [pMem("neko-tdd", "云测", "done")] }))).not.toContain("会诊 Token")
  })

  test("no_api 显示直连 API 跳过原因;已到总时限但有意见时显示「用已有 N 位意见继续」", () => {
    const h = panelStatusText(pBase({ status: "no_api", reason: "没有可用的直连 API,已跳过会诊", members: [pMem("a", "云测", "skipped", { err: "没有可用的直连 API,已跳过会诊" })] }))
    expect(h).toContain("没有可用的直连 API,已跳过会诊")
    expect(h).not.toContain("无需会诊")
    const pd = panelStatusText(pBase({
      status: "partial", reason: "已到总时限", selected: 2, done: 1, failed: 1,
      members: [pMem("neko-tdd", "云测", "done", { ms: 100 }), pMem("neko-security", "云安", "skipped", { err: "已到总时限,已跳过" })],
    }))
    expect(pd).toContain("已到总时限")
    expect(pd).toContain("用已有 1 位意见继续")
    expect(pd).not.toContain("无需会诊")
    // 实时卡标题复用同一套文案
    expect(epHeadText(pBase({ phase: "done", status: "partial", reason: "已到总时限", startedAt: 1000, finishedAt: 2000, members: [pMem("a", "云测", "done"), pMem("b", "云安", "skipped", { err: "已到总时限,已跳过" })] }))).toContain("用已有 1 位意见继续")
  })

  test("用量弹窗:总量之外单列「会诊 Token」,拿不到用量时写「未统计」", () => {
    const renderUsageHtml = usageRuntime()
    const h = renderUsageHtml({
      total: { messages: 2, input: 100, output: 50, reasoning: 0, tokens: 150, expert: { tokens: 0, calls: 0, unknown: 0 } },
      byConversation: [], byDate: [], byModel: [],
    })
    expect(h).toContain("会诊 Token")
    expect(h).toContain("<b>0</b>")
    const hu = renderUsageHtml({
      total: { messages: 1, input: 10, output: 5, reasoning: 0, tokens: 15, expert: { tokens: 0, calls: 0, unknown: 2 } },
      byConversation: [], byDate: [], byModel: [],
    })
    expect(hu).toContain("会诊 Token<b>未统计</b>")
    const hk = renderUsageHtml({
      total: { messages: 1, input: 10, output: 5, reasoning: 0, tokens: 36, expert: { tokens: 21, calls: 2, unknown: 1 } },
      byConversation: [], byDate: [{ day: "2026-12-27", tokens: 36, messages: 1, expertTokens: 21 }], byModel: [],
    })
    expect(hk).toContain("会诊 Token<b>21(另有 1 项未统计)</b>")
  })

  test("手动会诊入口在页面里存在且已接线", () => {
    expect(HTML).toContain('id="consultChip"')
    // 4E(选项 A):实际最多召集 5 位专家,人数说明改成「最多 5 位专家」
    expect(HTML).toContain("首轮任务自动让最多 5 位专家并行会诊")
    expect(HTML).not.toContain("首轮任务自动让每位专家并行会诊")
    expect(MAIN_SCRIPT).toContain("consultChip.onclick=")
  })

  test("界面文案统一用「专家会诊」并隐藏主理人,列表下写明意见由主 Agent 汇总", () => {
    expect(HTML).toContain('<button type="button" class="sptab" data-tab="expert">👥 专家会诊</button>')
    expect(HTML).toContain('<div class="sp-head">专家会诊')
    expect(HTML).not.toContain("专家团")
    expect(MAIN_SCRIPT).not.toContain("专家团")
    expect(MAIN_SCRIPT).toContain("意见由主 Agent 汇总")
    // 列表不再把专家包显示名(可能仍带旧称)当界面文案
    expect(MAIN_SCRIPT).not.toContain("pack.name")
  })

  test("首轮自动/非首轮默认不触发/手动触发:payload 带 taskId 与 consult,只作用于一条,停止未写入仍算首轮", async () => {
    const mk = (overrides: Rec) => {
      const calls: Array<{ url: string; init?: Rec }> = []
      const taskD = deferred<any>()
      const rt = submitRuntime(async (url, init) => {
        calls.push({ url: String(url), init })
        if (url === "/api/task") return taskD.promise
        if (url === "/api/experts") return jsonResponse({ enabled: true })
        if (String(url).startsWith("/api/expert-progress")) return jsonResponse({ ok: true, taskId: "x", phase: "idle", status: "idle", members: [] })
        if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
        if (String(url).startsWith("/api/thinking")) return jsonResponse({})
        return jsonResponse({ ok: true })
      }, overrides)
      return { calls, taskD, rt }
    }
    const taskBodyOf = (calls: Array<{ url: string; init?: Rec }>) => {
      const c = calls.find((x) => x.url === "/api/task")
      if (!c || !c.init || !c.init.body) throw new Error("没有发出 /api/task")
      return JSON.parse(String(c.init.body)) as Rec
    }
    // 首轮自动会诊:即使没点手动也建卡,consult 仍是 false
    {
      const f = mk({ curFirstRound: true, consultNext: false })
      f.rt.scope.t.value = "做个喝水提醒插件"
      const p = run(f.rt)
      await flush()
      const body = taskBodyOf(f.calls)
      expect(typeof body.taskId).toBe("string")
      expect(body.taskId.length).toBeGreaterThan(4)
      expect(body.consult).toBe(false)
      expect(f.rt.chat.children.some((c) => c.innerHTML.includes("专家会诊中"))).toBe(true)
      f.taskD.resolve(jsonResponse({ ok: true, reply: "完成", expertRoundDone: true }))
      await p
      expect(f.rt.scope.curFirstRound).toBe(false)
    }
    // 非首轮未手动:不建卡不轮询,consult:false,仍带 taskId
    {
      const f = mk({ curFirstRound: false, consultNext: false })
      f.rt.scope.t.value = "再改一下"
      const p = run(f.rt)
      await flush()
      const body = taskBodyOf(f.calls)
      expect(typeof body.taskId).toBe("string")
      expect(body.consult).toBe(false)
      expect(f.rt.chat.children.some((c) => c.innerHTML.includes("专家会诊中"))).toBe(false)
      expect(f.calls.some((c) => c.url.startsWith("/api/expert-progress"))).toBe(false)
      f.taskD.resolve(jsonResponse({ ok: true, reply: "完成", expertRoundDone: true }))
      await p
    }
    // 非首轮 + 手动会诊:consult:true,建卡,并把 consultNext 复位(只作用于这一条)
    {
      const f = mk({ curFirstRound: false, consultNext: true })
      f.rt.scope.t.value = "帮我审一下安全"
      const p = run(f.rt)
      await flush()
      const body = taskBodyOf(f.calls)
      expect(body.consult).toBe(true)
      expect(typeof body.taskId).toBe("string")
      expect(f.rt.scope.consultNext).toBe(false)
      expect(f.rt.chat.children.some((c) => c.innerHTML.includes("专家会诊中"))).toBe(true)
      f.taskD.resolve(jsonResponse({ ok: true, reply: "完成", expertRoundDone: true }))
      await p
    }
    // 首轮会诊中途被停止(expertRoundDone:false,user 消息没写入):前端也恢复成仍算首轮
    {
      const f = mk({ curFirstRound: true, consultNext: false })
      f.rt.scope.t.value = "做个插件"
      const p = run(f.rt)
      await flush()
      f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false }))
      await p
      expect(f.rt.scope.curFirstRound).toBe(true)
    }
    // 专家会诊关闭:即使手动标记也不会建卡(只认 /api/experts enabled)
    {
      const taskD = deferred<any>()
      const calls: string[] = []
      const rt = submitRuntime(async (url: string) => {
        calls.push(String(url))
        if (url === "/api/task") return taskD.promise
        if (url === "/api/experts") return jsonResponse({ enabled: false })
        if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
        if (String(url).startsWith("/api/thinking")) return jsonResponse({})
        return jsonResponse({ ok: true })
      }, { curFirstRound: true, consultNext: false })
      rt.scope.t.value = "做个插件"
      const p = run(rt)
      await flush()
      expect(rt.chat.children.some((c) => c.innerHTML.includes("专家会诊中"))).toBe(false)
      taskD.resolve(jsonResponse({ ok: true, reply: "完成", expertRoundDone: true }))
      await p
    }
  })

  test("任务 id:进度轮询带 taskId,不匹配旧进度不展示,任务结束后收尾移除", async () => {
    const taskD = deferred<any>()
    const seenUrls: string[] = []
    let taskBody: Rec = {}
    let progressCall = 0
    const rt = submitRuntime(async (url, init) => {
      if (url === "/api/task") { taskBody = JSON.parse(String(init!.body)); return taskD.promise }
      if (url === "/api/experts") return jsonResponse({ enabled: true })
      if (String(url).startsWith("/api/expert-progress")) {
        seenUrls.push(String(url))
        progressCall++
        if (progressCall === 1) {
          // 第一次返回别的任务的旧进度:前端必须忽略(不报错、不把旧成员当本轮)
          return jsonResponse({ ok: true, taskId: "old-task", phase: "done", status: "ok", startedAt: 1, finishedAt: Date.now(), members: [{ id: "neko-tdd", name: "旧任务专家", status: "done", ms: 1, err: "", via: "" }] })
        }
        return jsonResponse({ ok: true, taskId: taskBody.taskId, phase: "running", status: "running", startedAt: Date.now(), finishedAt: 0, selected: 1, done: 0, failed: 0, members: [{ id: "neko-tdd", name: "云测", status: "running", ms: 0, err: "", via: "" }] })
      }
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    }, {}, true)
    rt.scope.t.value = "做个插件"
    const p = run(rt)
    await flush()
    expect(typeof taskBody.taskId).toBe("string")
    await sleep(820)
    expect(seenUrls.length).toBeGreaterThan(0)
    expect(seenUrls[0]).toContain("/api/expert-progress?taskId=" + encodeURIComponent(String(taskBody.taskId)))
    const card = rt.chat.children.find((c) => c.innerHTML.includes("ephead"))
    expect(card, "本次确实会诊应有实时卡").toBeTruthy()
    expect(card!.innerHTML).not.toContain("旧任务专家")
    await sleep(720)
    expect(seenUrls.length).toBeGreaterThan(1)
    taskD.resolve(jsonResponse({ ok: true, reply: "完成", expertRoundDone: true }))
    await p
    expect(rt.chat.children.some((c) => c.innerHTML.includes("ephead"))).toBe(false)
    const n = seenUrls.length
    await sleep(750)
    expect(seenUrls.length, "任务结束后不该再轮询").toBe(n)
  })
})

// ---------------------------------------------------------------- 阶段4:收尾(4A 会话隔离 / 4B 停止回填 / 4C 异常失败显示 / 4E 文案)

describe("专家会诊阶段4:会话隔离/停止回填/异常失败显示/文案", () => {
  const { panelLine, epHeadText } = panelRuntime()
  const run = (rt: ReturnType<typeof submitRuntime>) => rt.onsubmit({ preventDefault() {} })
  const mk = (overrides: Rec) => {
    const calls: Array<{ url: string; init?: Rec }> = []
    const taskD = deferred<any>()
    const rt = submitRuntime(async (url, init) => {
      calls.push({ url: String(url), init })
      if (url === "/api/task") return taskD.promise
      if (url === "/api/upload") return jsonResponse({ ok: true, path: "uploads/fake-note.txt" })
      if (url === "/api/experts") return jsonResponse({ enabled: true })
      if (String(url).startsWith("/api/expert-progress")) return jsonResponse({ ok: true, taskId: "x", phase: "idle", status: "idle", members: [] })
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    }, overrides)
    return { calls, taskD, rt }
  }
  // 附件回填用假 FileReader:不读真文件,readAsDataURL 立即给固定 base64
  class FakeFileReader {
    result = ""
    onload: null | (() => void) = null
    onerror: null | (() => void) = null
    readAsDataURL() {
      this.result = "data:text/plain;base64,ZmFrZQ=="
      this.onload?.()
    }
  }
  const mkWithAttach = (files: Rec[], overrides: Rec = {}) => {
    const renders: number[] = []
    let rtRef: ReturnType<typeof submitRuntime> | null = null
    const f = mk({
      FileReader: FakeFileReader,
      renderAttach: () => { if (rtRef) renders.push(rtRef.scope.pendingFiles.length) },
      ...overrides,
      pendingFiles: files,
    })
    rtRef = f.rt
    return { ...f, renders }
  }

  test("4A:首轮标记在会话检查之后更新——A 会话的首轮结果不影响 B 会话", async () => {
    // A 未过首轮,返回 expertRoundDone:true;用户已切到 B(B 仍算首轮)→ 不能把 B 的首轮标记关掉
    {
      const f = mk({ curSession: "sA", curFirstRound: true })
      f.rt.scope.t.value = "A 的首轮任务"
      const p = run(f.rt)
      await flush()
      expect(f.calls.some((c) => c.url === "/api/task")).toBe(true)
      f.rt.scope.curSession = "sB"
      f.rt.scope.curFirstRound = true // B 会话 renderMessages 按 B 的状态重算:仍是首轮
      f.taskD.resolve(jsonResponse({ ok: true, reply: "完成", expertRoundDone: true }))
      await p
      expect(f.rt.scope.curFirstRound, "切到 B 后,A 的 expertRoundDone 不能改写 B 的首轮标记").toBe(true)
      expect(f.rt.messages.map((m) => m.cls)).toEqual(["user"])
    }
    // A 已过首轮,返回 expertRoundDone:false(如手动会诊被停止);用户已切到 B(B 已非首轮)→ 不能把 B 改回首轮
    {
      const f = mk({ curSession: "sA", curFirstRound: false })
      f.rt.scope.t.value = "A 的手动会诊"
      const p = run(f.rt)
      await flush()
      f.rt.scope.curSession = "sB"
      f.rt.scope.curFirstRound = false
      f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false }))
      await p
      expect(f.rt.scope.curFirstRound, "切到 B 后,A 的 expertRoundDone:false 不能把 B 改回首轮").toBe(false)
      expect(f.rt.messages.map((m) => m.cls)).toEqual(["user"])
    }
    // 对照:仍停留在发起会话 A 时,按后端 expertRoundDone 更新(现有行为保留)
    {
      const f = mk({ curSession: "sA", curFirstRound: true })
      f.rt.scope.t.value = "A 的首轮任务"
      const p = run(f.rt)
      await flush()
      f.taskD.resolve(jsonResponse({ ok: true, reply: "完成", expertRoundDone: true }))
      await p
      expect(f.rt.scope.curFirstRound).toBe(false)
    }
  })

  test("4B:首轮会诊中点停止把原话填回输入框;输入框已有新内容不覆盖;切走会话不写入;主任务阶段停止不回填", async () => {
    // ① 首轮会诊被停止(expertRoundDone:false,messageSaved:false,user 消息没写入):输入框已清空 → 回填原话
    {
      const f = mk({ curFirstRound: true })
      f.rt.scope.t.value = "做个喝水提醒插件"
      const p = run(f.rt)
      await flush()
      expect(f.rt.scope.t.value).toBe("")
      f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: false }))
      await p
      expect(f.rt.scope.t.value, "首轮会诊停止且未写入 user 消息:原话应填回输入框").toBe("做个喝水提醒插件")
      expect(f.rt.scope.t.disabled).toBe(false)
      expect(f.rt.messages[1].html).toContain("⏹ 已停止")
    }
    // ② 发送后用户已输入新内容:停止返回时不覆盖
    {
      const f = mk({ curFirstRound: true })
      f.rt.scope.t.value = "原来的话"
      const p = run(f.rt)
      await flush()
      f.rt.scope.t.value = "我已经新打的内容"
      f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: false }))
      await p
      expect(f.rt.scope.t.value, "输入框已有新内容时不能被原话覆盖").toBe("我已经新打的内容")
    }
    // ③ 切到别的会话后返回停止:不把 A 的原话写进当前(B)的输入框
    {
      const f = mk({ curSession: "sA", curFirstRound: true })
      f.rt.scope.t.value = "A 会话的原话"
      const p = run(f.rt)
      await flush()
      f.rt.scope.curSession = "sB"
      f.rt.scope.t.value = ""
      f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: false }))
      await p
      expect(f.rt.scope.t.value, "已切走会话时不能把 A 的原话填进 B 的输入框").toBe("")
    }
    // ④ 主任务阶段停止(user 消息已写入,expertRoundDone:true,messageSaved:true):不回填
    //    (原用例把「expertRoundDone:true」当成消息已写入的证明;但手动会诊中途停止同样返回 expertRoundDone:true 且没保存消息,已拆到下面单测)
    {
      const f = mk({ curFirstRound: false, consultNext: true })
      f.rt.scope.t.value = "手动会诊后被停止"
      const p = run(f.rt)
      await flush()
      f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: true, messageSaved: true }))
      await p
      expect(f.rt.scope.t.value, "主任务阶段停止已写入 user 消息,不回填").toBe("")
    }
    // ⑤ 停止响应缺省 messageSaved(stoppedResponse 兜底/异常路径不带该字段):不能借 expertRoundDone 判断,按未保存处理回填
    {
      const f = mk({ curFirstRound: false })
      f.rt.scope.t.value = "会诊异常时停止"
      const p = run(f.rt)
      await flush()
      f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: true }))
      await p
      expect(f.rt.scope.t.value, "stopped 响应缺省 messageSaved 时按未保存处理").toBe("会诊异常时停止")
    }
  })

  test("4B-手动会诊:非首轮手动会诊中途停止(expertRoundDone:true,messageSaved:false)仍回填原话", async () => {
    const f = mk({ curFirstRound: false, consultNext: true })
    f.rt.scope.t.value = "帮我审一下安全"
    const p = run(f.rt)
    await flush()
    f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: true, messageSaved: false }))
    await p
    expect(f.rt.scope.t.value, "手动会诊停止未保存消息:只按 messageSaved 决定回填").toBe("帮我审一下安全")
    expect(f.rt.scope.curFirstRound, "expertRoundDone:true 仍表示会话已过首轮").toBe(false)
  })

  test("4B-只认 messageSaved:messageSaved:true 时即使 expertRoundDone:false 也不回填", async () => {
    const f = mk({ curFirstRound: false })
    f.rt.scope.t.value = "已写入的消息"
    const p = run(f.rt)
    await flush()
    f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: true }))
    await p
    expect(f.rt.scope.t.value, "messageSaved:true 表示已保存,不能再借 expertRoundDone 回填").toBe("")
  })

  test("4B-附件:停止且 messageSaved:false 时文字和附件一起恢复", async () => {
    const file = { name: "note.txt", size: 5 }
    const f = mkWithAttach([{ name: "note.txt", file }], { curFirstRound: false })
    f.rt.scope.t.value = "带附件的话"
    const p = run(f.rt)
    await flush()
    expect(f.rt.scope.t.value).toBe("")
    expect(f.rt.scope.pendingFiles, "发送在即清空待发附件").toEqual([])
    expect(f.calls.some((c) => c.url === "/api/upload"), "应上传附件").toBe(true)
    const taskCall = f.calls.find((c) => c.url === "/api/task")
    expect(String(taskCall?.init?.body || ""), "任务文本应带附件路径").toContain("uploads/fake-note.txt")
    f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: false }))
    await p
    expect(f.rt.scope.t.value, "文字应回填").toBe("带附件的话")
    expect(f.rt.scope.pendingFiles.map((x: Rec) => x.name), "附件也应一起恢复").toEqual(["note.txt"])
    expect(f.rt.scope.pendingFiles[0].file).toBe(file)
    expect(f.renders[f.renders.length - 1], "恢复附件后应重绘附件区").toBe(1)
  })

  test("4B-附件(阶段2-B):输入框已有新内容时不覆盖文字,旧附件也不能挂到新草稿上", async () => {
    const file = { name: "a.txt", size: 5 }
    const f = mkWithAttach([{ name: "a.txt", file }], { curFirstRound: false })
    f.rt.scope.t.value = "原话"
    const p = run(f.rt)
    await flush()
    f.rt.scope.t.value = "新打的内容"
    f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: false }))
    await p
    expect(f.rt.scope.t.value, "输入框已有新内容不能被覆盖").toBe("新打的内容")
    // 旧断言(输入框有字仍把旧附件挂回 pendingFiles)允许旧附件挂到新草稿上;按阶段2-B 新要求改为:文字和旧附件都不恢复,附件区保持为空
    expect(f.rt.scope.pendingFiles, "输入框已有新字时旧附件不能挂到新草稿上").toEqual([])
    expect(f.renders, "不恢复附件时不应重绘附件区(只有发送清空时那一次)").toEqual([0])
  })

  test("4B-附件(阶段2-B):输入框和附件区都已有新内容时,原话与旧附件都不覆盖", async () => {
    const oldFile = { name: "a.txt", size: 5 }
    const newFile = { name: "b.txt", size: 6 }
    const f = mkWithAttach([{ name: "a.txt", file: oldFile }], { curFirstRound: false })
    f.rt.scope.t.value = "原话"
    const p = run(f.rt)
    await flush()
    f.rt.scope.t.value = "新打的内容"
    f.rt.scope.pendingFiles = [{ name: "b.txt", file: newFile }]
    f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: false }))
    await p
    expect(f.rt.scope.t.value, "输入框已有新内容不能被覆盖").toBe("新打的内容")
    expect(f.rt.scope.pendingFiles.map((x: Rec) => x.name), "附件区已有新附件不能被覆盖").toEqual(["b.txt"])
    expect(f.rt.scope.pendingFiles[0].file).toBe(newFile)
    expect(f.renders, "不恢复附件时不应重绘附件区(只有发送清空时那一次)").toEqual([0])
  })

  test("4B-附件:附件区已有新附件时不覆盖,但输入框为空仍回填文字", async () => {
    const file = { name: "a.txt", size: 5 }
    const f = mkWithAttach([{ name: "a.txt", file }], { curFirstRound: false })
    f.rt.scope.t.value = "原话"
    const p = run(f.rt)
    await flush()
    const newFile = { name: "b.txt", size: 6 }
    f.rt.scope.pendingFiles = [{ name: "b.txt", file: newFile }]
    f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: false }))
    await p
    expect(f.rt.scope.t.value, "输入框为空,文字应回填").toBe("原话")
    expect(f.rt.scope.pendingFiles.map((x: Rec) => x.name), "附件区已有新附件不能被覆盖").toEqual(["b.txt"])
    expect(f.rt.scope.pendingFiles[0].file).toBe(newFile)
  })

  test("4B-附件:messageSaved:true 时文字和附件都不恢复", async () => {
    const file = { name: "a.txt", size: 5 }
    const f = mkWithAttach([{ name: "a.txt", file }], { curFirstRound: false })
    f.rt.scope.t.value = "已保存的话"
    const p = run(f.rt)
    await flush()
    f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: true }))
    await p
    expect(f.rt.scope.t.value).toBe("")
    expect(f.rt.scope.pendingFiles).toEqual([])
  })

  test("4B-附件:停止响应到达前切到别的会话,文字与附件都不填进当前会话", async () => {
    const file = { name: "a.txt", size: 5 }
    const f = mkWithAttach([{ name: "a.txt", file }], { curSession: "sA", curFirstRound: false })
    f.rt.scope.t.value = "A 的话"
    const p = run(f.rt)
    await flush()
    f.rt.scope.curSession = "sB"
    f.rt.scope.t.value = ""
    f.rt.scope.pendingFiles = []
    f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: false }))
    await p
    expect(f.rt.scope.t.value, "切走会话后不能把 A 的话填进 B 的输入框").toBe("")
    expect(f.rt.scope.pendingFiles, "切走会话后不能把 A 的附件填进 B").toEqual([])
  })

  test("阶段2-C:切走会话后停止,原话和附件留给原会话;切回原会话恢复;不填错会话", async () => {
    const file = { name: "a.txt", size: 5 }
    const f = mkWithAttach([{ name: "a.txt", file }], { curSession: "sA", curFirstRound: false })
    f.rt.scope.t.value = "A 的话"
    const p = run(f.rt)
    await flush()
    f.rt.scope.curSession = "sB"
    f.rt.scope.t.value = ""
    f.rt.scope.pendingFiles = []
    f.taskD.resolve(jsonResponse({ ok: false, stopped: true, error: "任务已停止", expertRoundDone: false, messageSaved: false }))
    await p
    expect(f.rt.scope.t.value, "B 的输入框不被 A 的原话污染").toBe("")
    expect(f.rt.scope.pendingFiles, "B 的附件区不被 A 的附件污染").toEqual([])
    // 原话和附件暂存在原会话名下(切回时按会话恢复)
    expect(f.rt.scope.sessionDrafts && f.rt.scope.sessionDrafts.sA, "A 的原话和附件应留给 A 会话").toBeTruthy()
    expect(f.rt.scope.sessionDrafts.sA.text).toBe("A 的话")
    expect(f.rt.scope.sessionDrafts.sA.files.map((x: Rec) => x.name)).toEqual(["a.txt"])
    expect(f.rt.scope.sessionDrafts.sA.files[0].file).toBe(file)
    // 用同一份页面状态(输入框/附件区/草稿表)切会话:切到 B 不恢复 A 的草稿,不填错会话
    const renders: number[] = []
    const draftRt = sessionDraftRuntime({
      t: f.rt.scope.t,
      pendingFiles: f.rt.scope.pendingFiles,
      sessionDrafts: f.rt.scope.sessionDrafts,
      curSession: "sB",
      renderAttach: () => { renders.push(draftRt.scope.pendingFiles.length) },
    })
    draftRt.renderMessages({ title: "新对话", messages: [] })
    expect(draftRt.scope.t.value, "B 没有草稿,不能恢复 A 的原话").toBe("")
    expect(draftRt.scope.pendingFiles, "B 没有草稿,不能恢复 A 的附件").toEqual([])
    expect(renders).toEqual([])
    // 切回 A:恢复原话和附件,草稿清掉;再次渲染(输入框/附件区已清空)不会重复恢复
    draftRt.scope.curSession = "sA"
    draftRt.renderMessages({ title: "新对话", messages: [] })
    expect(draftRt.scope.t.value, "切回 A 应恢复原话").toBe("A 的话")
    expect(draftRt.scope.pendingFiles.map((x: Rec) => x.name), "切回 A 应恢复附件").toEqual(["a.txt"])
    expect(draftRt.scope.pendingFiles[0].file).toBe(file)
    expect(renders, "恢复附件后重绘一次附件区").toEqual([1])
    draftRt.scope.t.value = ""
    draftRt.scope.pendingFiles = []
    draftRt.renderMessages({ title: "新对话", messages: [] })
    expect(draftRt.scope.t.value, "恢复后草稿应删除,不重复恢复").toBe("")
    expect(draftRt.scope.pendingFiles).toEqual([])
    expect(renders).toEqual([1])
  })

  test("阶段2-C:restoreSessionDraft 只在输入框与附件区都为空时恢复;已有新字或新附件不覆盖且草稿保留;无草稿的会话不动", () => {
    const file = { name: "a.txt", size: 5 }
    // 已有新字:不覆盖文字,不恢复附件,不重绘,草稿保留
    {
      const r = sessionDraftRuntime({ sessionDrafts: { sA: { text: "A 的话", files: [{ name: "a.txt", file }] } } })
      r.scope.t.value = "新打的内容"
      r.restoreSessionDraft("sA")
      expect(r.scope.t.value).toBe("新打的内容")
      expect(r.scope.pendingFiles).toEqual([])
      expect(r.renders).toEqual([])
      expect(r.scope.sessionDrafts.sA, "已有新内容时草稿保留").toBeTruthy()
    }
    // 已有新附件:不覆盖附件,不回填文字,不重绘,草稿保留
    {
      const newFile = { name: "b.txt", size: 6 }
      const r = sessionDraftRuntime({
        sessionDrafts: { sA: { text: "A 的话", files: [{ name: "a.txt", file }] } },
        pendingFiles: [{ name: "b.txt", file: newFile }],
      })
      r.restoreSessionDraft("sA")
      expect(r.scope.t.value).toBe("")
      expect(r.scope.pendingFiles.map((x: Rec) => x.name)).toEqual(["b.txt"])
      expect(r.scope.pendingFiles[0].file).toBe(newFile)
      expect(r.renders).toEqual([])
      expect(r.scope.sessionDrafts.sA, "已有新附件时草稿保留").toBeTruthy()
    }
    // 都为空:恢复文字和附件,重绘一次,草稿删除
    {
      const r = sessionDraftRuntime({ sessionDrafts: { sA: { text: "A 的话", files: [{ name: "a.txt", file }] } } })
      r.restoreSessionDraft("sA")
      expect(r.scope.t.value).toBe("A 的话")
      expect(r.scope.pendingFiles.map((x: Rec) => x.name)).toEqual(["a.txt"])
      expect(r.scope.pendingFiles[0].file).toBe(file)
      expect(r.renders).toEqual([1])
      expect(r.scope.sessionDrafts.sA).toBeUndefined()
    }
    // 没有该会话草稿:不动,也不影响别的会话草稿
    {
      const r = sessionDraftRuntime({ sessionDrafts: { sA: { text: "A 的话", files: [] } } })
      r.restoreSessionDraft("sB")
      expect(r.scope.t.value).toBe("")
      expect(r.scope.pendingFiles).toEqual([])
      expect(r.renders).toEqual([])
      expect(r.scope.sessionDrafts.sA).toBeTruthy()
    }
  })

  test("阶段2-C:该会话发出新消息时作废旧草稿", async () => {
    const oldFile = { name: "old.txt", size: 1 }
    const f = mk({
      curSession: "s1",
      sessionDrafts: { s1: { text: "旧草稿", files: [{ name: "old.txt", file: oldFile }] } },
    })
    f.rt.scope.t.value = "新消息"
    const p = run(f.rt)
    await flush()
    f.taskD.resolve(jsonResponse({ ok: true, reply: "完成", modifiedFiles: [], artifacts: [], usage: { input: 1, output: 1 } }))
    await p
    expect(f.rt.scope.sessionDrafts.s1, "发送新消息后该会话的旧草稿应作废").toBeUndefined()
  })

  test("4C:会诊异常失败摘要(空成员 all_failed)在 panelLine / 实时卡 / 聊天消息里显示失败,不静默留空", async () => {
    const failure = pBase({ status: "all_failed", reason: "会诊异常:fake panel boom", selected: 0, done: 0, failed: 0, members: [] })
    const line = panelLine(failure)
    expect(line, "空成员的 all_failed 失败摘要也必须渲染,不能返回空串").toContain("专家会诊未完成")
    expect(line).toContain("全部失败")
    expect(line).toContain("会诊异常:fake panel boom")
    expect(line).not.toContain("无需会诊")
    const head = epHeadText({ ...failure, phase: "done", startedAt: 1000, finishedAt: 2000 })
    expect(head).toContain("专家会诊未完成")
    expect(head).toContain("全部失败")
    expect(head).toContain("会诊异常:fake panel boom")
    expect(head).not.toContain("专家会诊中")
    // 任务成功返回但会诊异常:聊天气泡里也要能看到失败,而不是像没会诊过一样只有正常回复
    const rt = submitRuntime(async (url: string) => {
      if (url === "/api/task") return jsonResponse({
        ok: true, reply: "主理人直接回答", modifiedFiles: [], artifacts: [], usage: { input: 1, output: 1 },
        expertPanel: failure,
      })
      if (url === "/api/experts") return jsonResponse({ enabled: false })
      if (String(url).startsWith("/api/approvals")) return jsonResponse({ items: [] })
      if (String(url).startsWith("/api/thinking")) return jsonResponse({})
      return jsonResponse({ ok: true })
    }, { panelLine })
    rt.scope.t.value = "做个插件"
    await run(rt)
    expect(rt.messages.map((m) => m.cls)).toEqual(["user", "ok"])
    expect(rt.messages[1].html).toContain("专家会诊未完成")
    expect(rt.messages[1].html).toContain("全部失败")
    expect(rt.messages[1].html).toContain("会诊异常:fake panel boom")
    expect(rt.messages[1].html).not.toContain("无需会诊")
  })

  test("4E:文案按选项 A 收口(会诊人数「最多 5 位专家」/成员绑定不写成「最多 5 位」/注释与测试标题去「每位专家」/删「专家会诊宪法」残留)", () => {
    const WORD = "每位" + "专家" // 拼出来避免本测试源码自己命中扫描
    // 会诊人数处(设置页专家会诊说明):改为最多 5 位专家(实际 EXPERT_MAX_SELECTED=5)
    expect(HTML).toContain("首轮任务自动让最多 5 位专家并行会诊")
    expect(HTML).not.toContain("首轮任务自动让" + WORD + "并行会诊")
    // 成员绑定处描述 9 个成员卡片各有下拉:允许改成「每位成员」或保留,但绝不能字面替换成「最多 5 位」
    const bindTip = HTML.split(/\r?\n/).find((l) => l.includes("下拉可给")) || ""
    expect(bindTip.length, "找不到成员绑定的界面说明").toBeGreaterThan(0)
    expect(bindTip, "成员绑定说明不能写成「最多 5 位」(界面是 9 个成员卡片各有下拉)").not.toContain("最多 5 位")
    const manual = readFileSync(join(ROOT, "使用说明.txt"), "utf8")
    const bindDoc = manual.split(/\r?\n/).find((l) => l.includes("成员卡片可以逐个开关")) || ""
    expect(bindDoc.length, "找不到使用说明里的成员绑定说明").toBeGreaterThan(0)
    expect(bindDoc, "使用说明的成员绑定说明不能写成「最多 5 位」").not.toContain("最多 5 位")
    // 内部注释/测试标题不再残留「每位专家」:这些生产源码里没有允许保留的用户文案,整文件扫描
    for (const rel of ["wb-studio.mjs", "src/studio/config.mjs", "tools/check-page.mjs"]) {
      const txt = readFileSync(join(ROOT, rel), "utf8")
      expect(txt.includes(WORD), rel + " 仍残留「" + WORD + "」").toBe(false)
    }
    // main-page.mjs:用户可见的绑定说明允许保留原样,但注释行必须清理
    const commentLines = MAIN_SCRIPT.split(/\r?\n/).filter((l) => /^\s*\/\//.test(l))
    expect(commentLines.some((l) => l.includes(WORD)), "main-page.mjs 注释仍残留「" + WORD + "」").toBe(false)
    // 测试标题同步:test/expert-consult.test.ts 的旧标题已更新,该文件不再出现该词
    const ec = readFileSync(join(ROOT, "test", "expert-consult.test.ts"), "utf8")
    expect(ec.includes(WORD), "test/expert-consult.test.ts 仍残留「" + WORD + "」").toBe(false)
    // 删除「专家会诊宪法」残留(工坊规则优先保留,不再引用已删除的宪法)
    for (const rel of ["wb-agent-lib.mjs", "wb-studio.mjs", "src/studio/pages/main-page.mjs", "使用说明.txt"]) {
      const txt = readFileSync(join(ROOT, rel), "utf8")
      expect(txt.includes("专家会诊宪法"), rel + " 仍残留「专家会诊宪法」").toBe(false)
    }
  })
})

// ---------------------------------------------------------------- K05: 更新弹窗转义

function updRuntime(doc: Doc, fetchImpl: (url: string, init?: Rec) => Promise<any>, opts: { setInterval?: any; clearInterval?: any } = {}) {
  const a = MAIN_SCRIPT.indexOf("const UPD={")
  const b = MAIN_SCRIPT.indexOf("updLoad();", a)
  if (a < 0 || b < a) throw new Error("找不到更新弹窗那一段脚本")
  const src = MAIN_SCRIPT.slice(a, b)
  const esc = (s: any) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  const fn = new Function(
    "document", "fetch", "esc", "AbortController", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
    src + "\nreturn {updShowModal,updCheck,updRender,updRenderModal,updStart};",
  )
  return fn(doc, fetchImpl, esc, AbortController, setTimeout, clearTimeout, opts.setInterval || (() => 0), opts.clearInterval || (() => {})) as Rec
}

describe("更新弹窗转义(K05)", () => {
  const mk = (replies: Array<() => any>) => {
    const doc = new Doc(HTML)
    let n = 0
    const fetchImpl = async () => replies[Math.min(n++, replies.length - 1)]()
    const inst = updRuntime(doc, fetchImpl)
    return { doc, inst, body: () => doc.els.updModalBody.innerHTML }
  }

  test("检查失败的错误文本含 HTML 标签:先 esc 再拼进弹窗,不形成 DOM XSS", async () => {
    const { doc, inst, body } = mk([async () => jsonResponse({ ok: false, error: '<img src=x onerror=alert(1)>检查失败' })])
    await inst.updCheck()
    expect(doc.els.updTitle.textContent).toBe("检查更新失败")
    expect(body()).not.toContain("<img")
    expect(body()).toContain("&lt;img src=x onerror=alert(1)&gt;检查失败")
  })

  test("有新版时远端版本号 current / latest 含 HTML:转义后进弹窗(更新说明 notes 也照旧转义)", async () => {
    const { doc, inst, body } = mk([async () => jsonResponse({
      ok: true, phase: "idle", source: "github", hasUpdate: true,
      current: '1.0.0<img src=x onerror=alert(1)>',
      latest: '2.0.0<svg onload=alert(1)>',
      notes: "修复 <b>x</b> 与 <script>alert(1)</script>\n第二行",
    })])
    await inst.updCheck()
    expect(doc.els.updTitle.textContent).toBe("发现新版本")
    const h = body()
    expect(h).not.toContain("<img")
    expect(h).not.toContain("<svg")
    expect(h).not.toContain("<script")
    expect(h).toContain("当前版本 v1.0.0&lt;img src=x onerror=alert(1)&gt; → 最新版本 <b>v2.0.0&lt;svg onload=alert(1)&gt;</b>")
    expect(h).toContain("&lt;b&gt;x&lt;/b&gt;")
    expect(h).toContain("&lt;script&gt;alert(1)&lt;/script&gt;")
  })

  test("已是最新版本的 current 含 HTML:转义后进弹窗", async () => {
    const { inst, body } = mk([async () => jsonResponse({
      ok: true, phase: "idle", source: "gitee", hasUpdate: false,
      current: '1.0.0<img src=x onerror=alert(1)>', latest: '1.0.0<img src=x onerror=alert(1)>',
    })])
    await inst.updCheck()
    const h = body()
    expect(h).not.toContain("<img")
    expect(h).toContain("当前 v1.0.0&lt;img src=x onerror=alert(1)&gt;,已是最新")
  })

  test("抛出的错误消息含 HTML(网络层 / HTTP 错误文案):转义后进弹窗", async () => {
    const { inst, body } = mk([async () => { throw new Error("<script>alert(1)</script> 断网了") }])
    await inst.updCheck()
    const h = body()
    expect(h).not.toContain("<script")
    expect(h).toContain("&lt;script&gt;alert(1)&lt;/script&gt; 断网了")
    // HTTP 非 2xx 时 updApi 把服务端 error 当人话抛出来:同样要转义
    const http = mk([async () => jsonResponse({ ok: false, error: '<img src=x onerror=alert(2)>' }, 500)])
    await http.inst.updCheck()
    const h2 = http.body()
    expect(h2).not.toContain("<img")
    expect(h2).toContain("&lt;img src=x onerror=alert(2)&gt;")
  })

  test("更新进度轮询到失败相位的 error 含 HTML:转义后进弹窗", () => {
    const { inst, body } = mk([async () => jsonResponse({})])
    inst.updRenderModal({ phase: "error", error: "<svg onload=alert(1)>下载失败" })
    const h = body()
    expect(h).not.toContain("<svg")
    expect(h).toContain("&lt;svg onload=alert(1)&gt;下载失败")
  })

  test("updStart 被 429 拒绝(试运行进行中):弹窗显示后端给的人话原因,不留在进度态;错误文本仍先转义", async () => {
    const doc = new Doc(HTML)
    const calls: Array<{ url: string; method: string; body: any }> = []
    let intervals = 0
    const inst = updRuntime(doc, async (url: string, init?: Rec) => {
      calls.push({ url, method: init && init.method ? init.method : "GET", body: init && init.body ? JSON.parse(init.body) : null })
      return jsonResponse({ ok: false, error: "试运行进行中,完成后再更新" }, 429)
    }, { setInterval: () => ++intervals, clearInterval: () => {} })
    inst.updStart()
    await flush()
    expect(calls[0]).toMatchObject({ url: "/api/update", method: "POST", body: { action: "start" } })
    expect(doc.els.updTitle.textContent).toBe("暂时不能更新")
    expect(doc.els.updMsg.textContent).toBe("试运行进行中,完成后再更新")
    expect(doc.els.updMsg.style.color).toBe("#c0392b")
    expect(doc.els.updModalBody.innerHTML).toContain("试运行进行中,完成后再更新")
    expect(doc.els.updModalBody.innerHTML).toContain("等当前任务完成后")
    expect(doc.els.updModal.style.display).toBe("flex")
    expect(intervals).toBe(1)
    // 错误文本含 HTML:先转义再拼进弹窗
    const doc2 = new Doc(HTML)
    const inst2 = updRuntime(doc2, async () => jsonResponse({ ok: false, error: "<img src=x onerror=alert(1)>试运行进行中" }, 429), { setInterval: () => 0, clearInterval: () => {} })
    inst2.updStart()
    await flush()
    expect(doc2.els.updModalBody.innerHTML).not.toContain("<img")
    expect(doc2.els.updModalBody.innerHTML).toContain("&lt;img src=x onerror=alert(1)&gt;试运行进行中")
  })

  test("Linux(autoUpdate:false)发现新版本:只弹暂停更新说明、只给「知道了」,不提供立即安装/测速下载/退出重启", async () => {
    const { doc, inst, body } = mk([async () => jsonResponse({
      ok: true, phase: "idle", source: "github", hasUpdate: true, autoUpdate: false,
      current: "1.2.96", latest: "1.2.97", notes: "修复 <b>x</b>",
    })])
    await inst.updCheck()
    expect(doc.els.updTitle.textContent).toBe("发现新版本")
    expect(doc.els.updGo.textContent).toBe("知道了")
    expect(doc.els.updCancel.style.display).toBe("none")
    const h = body()
    expect(h).toContain("当前版本 v1.2.96 → 最新版本 <b>v1.2.97</b>")
    expect(h).toContain("Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。")
    expect(h).toContain("&lt;b&gt;x&lt;/b&gt;")
    for (const bad of ["是,立即安装", "要现在安装更新吗", "自动测速", "自动退出并重启"]) {
      expect(h, "Linux 暂停更新弹窗不该出现:" + bad).not.toContain(bad)
    }
  })

  test("Linux(autoUpdate:false)检查失败(ok:false/error 相位):只给暂停说明与「知道了」,不给「重试」与“检查网络”", async () => {
    const { doc, inst, body } = mk([async () => jsonResponse({
      ok: false, phase: "error", autoUpdate: false,
      error: "Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。",
    })])
    await inst.updCheck()
    expect(doc.els.updTitle.textContent).toBe("检查更新失败")
    expect(doc.els.updGo.textContent).toBe("知道了")
    expect(doc.els.updCancel.style.display).toBe("none")
    const h = body()
    expect(h).toContain("Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。")
    expect(h).not.toContain("重试")
    expect(h).not.toContain("检查网络")
  })

  test("Linux(autoUpdate:false)更新失败相位(updRenderModal error):只展示暂停说明与「知道了」,不给「重试」「检查网络」", () => {
    const { doc, inst, body } = mk([async () => jsonResponse({})])
    inst.updRenderModal({
      phase: "error", autoUpdate: false,
      error: "<svg onload=alert(1)>Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。",
    })
    expect(doc.els.updTitle.textContent).toBe("Linux 版已暂停更新")
    expect(doc.els.updGo.textContent).toBe("知道了")
    expect(doc.els.updCancel.style.display).toBe("none")
    const h = body()
    expect(h).not.toContain("<svg")
    expect(h).toContain("Linux 版已暂停更新")
    expect(h).toContain("当前版本可以照常使用,无需下载或安装更新。")
    expect(h).not.toContain("重试")
    expect(h).not.toContain("检查网络")
    expect(h).not.toContain("重新测速")
  })

  test("Linux(autoUpdate:false)已是最新版本:不承诺一键升级,提示 Linux 版已暂停更新", async () => {
    const { doc, inst, body } = mk([async () => jsonResponse({
      ok: true, phase: "idle", source: "github", hasUpdate: false, autoUpdate: false,
      current: "1.2.96", latest: "1.2.96",
    })])
    await inst.updCheck()
    expect(doc.els.updTitle.textContent).toBe("已是最新版本")
    const h = body()
    expect(h).toContain("当前 v1.2.96,已是最新")
    expect(h).toContain("Linux 版已暂停更新,当前版本可以照常使用。")
    expect(h).not.toContain("一键升级")
  })

  test("Linux(autoUpdate:false)检查抛错:记住服务端快照的 autoUpdate:false 后,不给「重试」与“检查网络”", async () => {
    const { doc, inst, body } = mk([
      async () => jsonResponse({ ok: true, phase: "idle", source: "github", hasUpdate: false, autoUpdate: false, current: "1.2.96", latest: "1.2.96" }),
      async () => { throw new Error("请求超时(网络无响应)") },
    ])
    await inst.updCheck()
    await inst.updCheck()
    expect(doc.els.updTitle.textContent).toBe("检查更新失败")
    expect(doc.els.updGo.textContent).toBe("知道了")
    expect(doc.els.updCancel.style.display).toBe("none")
    const h = body()
    expect(h).toContain("请求超时(网络无响应)")
    expect(h).toContain("Linux 版已暂停更新")
    expect(h).not.toContain("重试")
    expect(h).not.toContain("检查网络")
  })

  test("Windows(autoUpdate:true)发现新版本仍走原来的「是,立即安装」弹窗(autoUpdate===false 才收口)", async () => {
    const { doc, inst, body } = mk([async () => jsonResponse({
      ok: true, phase: "idle", source: "github", hasUpdate: true, autoUpdate: true,
      current: "1.2.96", latest: "1.2.97", notes: "",
    })])
    await inst.updCheck()
    expect(doc.els.updTitle.textContent).toBe("发现新版本")
    expect(doc.els.updGo.textContent).toBe("是,立即安装")
    expect(doc.els.updCancel.style.display).toBe("")
    expect(body()).toContain("点「是」会自动测速选更快的通道下载")
  })

  test("阶段 1:更新安装被沙箱占用挡下(phase=error):更新区与弹窗都显示占用原因与下一步,弹窗不再给「检查网络/重新测速」;错误文本照旧转义", () => {
    const error = "安装更新被暂时挡下:沙箱正在试运行。等它结束后再点「重试」继续安装,已下载并校验通过的更新包会直接复用,不用重新下载。"
    const { doc, inst, body } = mk([async () => jsonResponse({})])
    const snap = { ok: true, phase: "error", autoUpdate: true, running: false, hasUpdate: true, current: "1.2.96", latest: "9.9.9", error }
    // 设置页更新区:原因与下一步都看得到,颜色是错误色
    inst.updRender(snap)
    expect(doc.els.updMsg.style.color).toBe("#c0392b")
    expect(doc.els.updMsg.textContent).toContain("沙箱正在试运行")
    expect(doc.els.updMsg.textContent).toMatch(/等它结束后.*重试/)
    // 弹窗:同样显示原因与下一步;不能再给「重新测速选通道 / 检查网络」这种不对路的下一步
    inst.updRenderModal(snap)
    expect(doc.els.updModal.style.display).toBe("flex")
    const h = body()
    expect(h).toContain("沙箱正在试运行")
    expect(h).toMatch(/等它结束后.*重试/)
    expect(h).not.toContain("检查网络")
    expect(h).not.toContain("重新测速")
    // 错误文本含 HTML 时照旧先转义再进弹窗
    const doc2 = new Doc(HTML)
    const inst2 = updRuntime(doc2, async () => jsonResponse({}))
    inst2.updRenderModal({ phase: "error", autoUpdate: true, running: false, error: "<img src=x onerror=alert(1)>沙箱正在试运行" })
    expect(doc2.els.updModalBody.innerHTML).not.toContain("<img")
    expect(doc2.els.updModalBody.innerHTML).toContain("&lt;img src=x onerror=alert(1)&gt;沙箱正在试运行")
  })
})

// ---------------------------------------------------------------- 已有插件弹窗(K15/K36/K37/K41)

const PROJ_BEG = "// ---------- 已有插件 / 项目(独立弹窗,不放进设置面板;Phase 1,Issue #55) ----------"
const PROJ_END = "// ---------- Agent 底座:"

function projRuntime(doc: Doc, fetchImpl: (url: string, init?: Rec) => Promise<any>) {
  const a = MAIN_SCRIPT.indexOf(PROJ_BEG)
  const b = MAIN_SCRIPT.indexOf(PROJ_END, a)
  if (a < 0 || b < a) throw new Error("找不到已有插件弹窗那一段脚本")
  const src = MAIN_SCRIPT.slice(a, b)
  // sbPendingRef 在沙箱那一段里声明;这一段只用到它的赋值(「去试运行」记 ref),给个同名变量接住
  const prelude = "let sbPendingRef='';\n"
  const tail = "\nreturn {renderProjects,loadProjects,openProjects,closeProjects,doLinkProject,projSay,projOpenSandbox," +
    "get state(){return projState},get pending(){return projPending},get gen(){return projCheckGen},get sbPendingRef(){return sbPendingRef}};"
  const fn = new Function("document", "fetch", prelude + src + tail)
  return fn(doc, fetchImpl) as Rec
}

/** 把弹窗里的元素按真实嵌套挂起来(替身 document 只按 id 建了平表):Tab 焦点陷阱遍历的是 projModal 的后代 */
function wireModal(doc: Doc) {
  const modal = doc.els.projectsModal
  for (const id of ["projClose", "projDirInput", "projPickBtn", "projLinkBtn", "projMsg", "projList"]) {
    const el = doc.els[id]
    if (el && el.parentNode !== modal) modal.appendChild(el)
  }
  for (const id of ["wrap", "setpanel"]) {
    const el = doc.els[id]
    if (el && !el.parentNode) doc.body.appendChild(el)
  }
}

const linkedItem = (slug: string, extra: Rec = {}): Rec => ({
  slug, linkId: "lnk_" + slug.padEnd(8, "0"), ref: `ext:${slug}`, id: slug, name: "插件" + slug, version: "1.0.0",
  dir: "C:/ext/" + slug, missing: false, validId: true, warnings: [], ...extra,
})

test("已有插件卡片按 linkId 下载现成产物,显示位置、大小、时间和空状态", async () => {
  const mtime = "2026-12-01T10:00:00.000Z"
  const alpha = linkedItem("alpha", { artifacts: [
    { which: "sibling", name: "folder.neko-plugin", size: 128, mtime },
    { which: "dist", name: "alpha.neko-plugin", size: 256, mtime },
  ] })
  const { doc } = projWorld({ linked: [alpha, linkedItem("beta")] })
  await flush()
  const cards = doc.els.projList
  const links = cards.all().filter((el) => el.tagName === "a")
  expect(links.map((el) => el.getAttribute("href"))).toEqual(
    ["sibling", "dist"].map((which) => "/api/projects/artifact?linkId=" + alpha.linkId + "&which=" + which))
  expect(links[1].textContent).toContain("dist/alpha.neko-plugin")
  expect(cards.textContent).toContain("128 字节")
  expect(cards.textContent).toContain(new Date(mtime).toLocaleString())
  expect(cards.textContent).toContain("wb-plugin verify")
})

/** 路由表式替身 fetch:handlers 的键是 "METHOD /path" 或 "/path";回调返回应答体(自动包成 jsonResponse)或一个 Response 形状的对象 */
function projWorld(opts: {
  linked: Rec[]
  checkImpl?: (init: Rec, n: number) => any
  linkImpl?: (init: Rec, n: number) => any
  getImpl?: (n: number) => any
  unlinkImpl?: (init: Rec, n: number) => any
} = { linked: [] }) {
  const doc = new Doc(HTML)
  wireModal(doc)
  const state = {
    linked: [...opts.linked], checkCalls: 0, linkCalls: 0, getCalls: 0, unlinkCalls: 0,
    calls: [] as Array<{ method: string; url: string; body: Rec }>,
  }
  const bodyOf = (init?: Rec) => {
    try { return JSON.parse(String((init && init.body) || "{}")) as Rec } catch { return {} }
  }
  const wrap = (out: any) => (out && typeof out.json === "function" ? out : jsonResponse(out))
  const fetchImpl = async (url: string, init?: Rec) => {
    const method = (init && init.method ? String(init.method) : "GET").toUpperCase()
    const body = bodyOf(init)
    state.calls.push({ method, url: String(url), body })
    if (url === "/api/projects" && method === "GET") {
      state.getCalls++
      if (opts.getImpl) return wrap(await opts.getImpl(state.getCalls))
      return jsonResponse({ ok: true, linked: state.linked.map((x) => ({ ...x })), workspace: [], broken: "" })
    }
    if (url === "/api/projects/check" && method === "POST") {
      state.checkCalls++
      if (opts.checkImpl) return wrap(await opts.checkImpl(init as Rec, state.checkCalls))
      return jsonResponse({ ok: true, passed: true, errors: 0, warnings: 0, issues: [] })
    }
    if (url === "/api/projects/unlink" && method === "POST") {
      state.unlinkCalls++
      if (opts.unlinkImpl) return wrap(await opts.unlinkImpl(init as Rec, state.unlinkCalls))
      state.linked = state.linked.filter((x) => x.slug !== body.slug)
      return jsonResponse({ ok: true, slug: body.slug })
    }
    if (url === "/api/projects/link" && method === "POST") {
      state.linkCalls++
      if (opts.linkImpl) return wrap(await opts.linkImpl(init as Rec, state.linkCalls))
      return jsonResponse({ ok: true, item: { slug: "gamma", dir: "C:/ext/gamma" } })
    }
    if (url === "/api/projects/pick-dir" && method === "POST") return jsonResponse({ ok: true, canceled: true })
    throw new Error("替身没有这条路由的桩:" + method + " " + url)
  }
  const inst = projRuntime(doc, fetchImpl)
  return { doc, inst, state, bodyOf }
}

describe("已有插件弹窗交互(K15/K36/K37/K41)", () => {
  const btnByFocus = (root: El, tok: string) => root.all().find((e) => e.tagName === "button" && e.getAttribute("data-proj-focus") === tok)

  test("打开弹窗(K41):加载期间保留旧列表并标出「正在刷新列表…」、卡片按钮灰着,加载完恢复;背景 inert、焦点进输入框;Tab 焦点陷阱;Esc 关闭并还焦点;「🐾 去试运行」记下 ref 并关弹窗", async () => {
    const alpha = linkedItem("alpha")
    const beta = linkedItem("beta")
    const row = (x: Rec) => ({ ...x })
    let openLoadD: ReturnType<typeof deferred> | null = null
    let getN = 0
    const w = projWorld({
      linked: [alpha, beta],
      getImpl: () => {
        getN++
        if (getN === 1) return jsonResponse({ ok: true, linked: [row(alpha), row(beta)], workspace: [], broken: "" })
        openLoadD = deferred()
        return openLoadD.promise
      },
    })
    await flush()
    const { doc, inst } = w
    // 初始 loadProjects(true) 已画好两张卡
    expect(doc.els.projList.textContent).toContain("插件alpha")
    expect(doc.els.projList.textContent).toContain("插件beta")
    const trigger = new El("button")
    trigger.doc = doc
    // 打开弹窗:请求还没回来(openLoadD 挂着)
    inst.openProjects({ currentTarget: trigger })
    await flush()
    expect(doc.els.projectsModal.classList.contains("open")).toBe(true)
    // 背景 inert:header / #wrap / #setpanel
    expect(doc.querySelector("header")!.getAttribute("inert")).toBe("")
    expect(doc.els.wrap.getAttribute("inert")).toBe("")
    expect(doc.els.setpanel.getAttribute("inert")).toBe("")
    // 焦点进目录输入框
    expect(doc.activeElement).toBe(doc.els.projDirInput)
    // 加载期间:旧列表先留着(没清空),但标出正在刷新、卡片按钮灰着、aria-busy
    expect(doc.els.projList.textContent).toContain("正在刷新列表…")
    expect(doc.els.projList.textContent).toContain("插件alpha")
    expect(doc.els.projList.getAttribute("aria-busy")).toBe("true")
    const loadingBtns = doc.els.projList.all().filter((e) => e.tagName === "button")
    expect(loadingBtns.length).toBeGreaterThan(0)
    expect(loadingBtns.every((b) => b.disabled), "加载期间卡片按钮全灰着").toBe(true)
    // 列表回来:标注消失,按钮恢复可点
    openLoadD!.resolve(jsonResponse({ ok: true, linked: [row(alpha), row(beta)], workspace: [], broken: "" }))
    await flush()
    expect(doc.els.projList.textContent).not.toContain("正在刷新列表…")
    expect(doc.els.projList.getAttribute("aria-busy")).toBeNull()
    const checkBtns = doc.els.projList.all().filter((e) => e.tagName === "button" && e.textContent === "🩺 体检 check")
    expect(checkBtns).toHaveLength(2)
    expect(checkBtns.every((b) => !b.disabled)).toBe(true)
    // Tab 焦点陷阱:在最后一个可聚焦元素上按 Tab → 回到第一个;在第一个上按 Shift+Tab → 到最后一个
    const modal = doc.els.projectsModal
    const focusables = modal.querySelectorAll('button:not(:disabled),input:not(:disabled),[tabindex]:not([tabindex="-1"])')
    expect(focusables.length).toBeGreaterThan(3)
    const first = focusables[0], last = focusables[focusables.length - 1]
    doc.activeElement = last
    let prevented = false
    modal.fire("keydown", { key: "Tab", shiftKey: false, preventDefault() { prevented = true } })
    expect(prevented).toBe(true)
    expect(doc.activeElement).toBe(first)
    prevented = false
    modal.fire("keydown", { key: "Tab", shiftKey: true, preventDefault() { prevented = true } })
    expect(prevented).toBe(true)
    expect(doc.activeElement).toBe(last)
    // Esc 关闭:背景去掉 inert,焦点还给打开弹窗的触发按钮
    doc.fire("keydown", { key: "Escape" })
    expect(doc.els.projectsModal.classList.contains("open")).toBe(false)
    expect(doc.querySelector("header")!.getAttribute("inert")).toBeNull()
    expect(doc.els.wrap.getAttribute("inert")).toBeNull()
    expect(doc.els.setpanel.getAttribute("inert")).toBeNull()
    expect(doc.activeElement).toBe(trigger)
    // 「🐾 去试运行」:记下 ref、关弹窗、打开设置面板(不还原焦点)
    inst.openProjects({ currentTarget: trigger })
    await flush()
    expect(openLoadD, "第二次打开又发了一次 GET").toBeTruthy()
    openLoadD!.resolve(jsonResponse({ ok: true, linked: [row(alpha), row(beta)], workspace: [], broken: "" }))
    await flush()
    const runBtn = btnByFocus(doc.els.projList, "run:lnk_" + "alpha".padEnd(8, "0"))!
    expect(runBtn, "alpha 卡片上应有「🐾 去试运行」").toBeTruthy()
    expect(runBtn.disabled).toBe(false)
    runBtn.click()
    await flush()
    expect(doc.els.projectsModal.classList.contains("open")).toBe(false)
    expect(inst.sbPendingRef).toBe("ext:alpha")
    expect(doc.els.setpanel.classList.contains("open")).toBe(true)
  })

  test("体检期间移到下载链接,重绘后仍聚焦同一项目的同一份产物", async () => {
    const check = deferred<any>()
    const artifacts = ["sibling", "dist"].map((which) => ({
      which, name: "demo.neko-plugin", size: 8, mtime: "2026-12-01T10:00:00.000Z",
    }))
    const beta = linkedItem("beta", { artifacts })
    const { doc, inst } = projWorld({
      linked: [linkedItem("alpha", { artifacts }), beta],
      checkImpl: () => check.promise,
    })
    await flush()
    inst.openProjects({ currentTarget: new El("button") })
    await flush()
    const list = doc.els.projList
    btnByFocus(list, "chk:" + beta.linkId)!.click()
    const download = () => list.all().find((el) => el.getAttribute("href") ===
      "/api/projects/artifact?linkId=" + beta.linkId + "&which=dist")!
    const previous = download()
    previous.focus()
    check.resolve(jsonResponse({ ok: true, passed: true, errors: 0, warnings: 0, issues: [] }))
    await flush()
    expect(download()).not.toBe(previous)
    expect(doc.activeElement === download()).toBe(true)
  })

  test("体检在途状态跨重绘保留(K15):B 在途时 A 完成重绘,B 仍是「体检中…」且灰着不可再点;焦点回到 A 的新体检按钮;完成后 B 恢复", async () => {
    const alpha = linkedItem("alpha")
    const beta = linkedItem("beta")
    const checkA = deferred<any>()
    const checkB = deferred<any>()
    const w = projWorld({
      linked: [alpha, beta],
      checkImpl: (init) => {
        const ref = w.bodyOf(init).ref
        return ref === "ext:alpha" ? checkA.promise : checkB.promise
      },
    })
    await flush()
    const { doc, inst } = w
    inst.openProjects({ currentTarget: new El("button") })
    await flush()
    const keyA = "lnk_" + "alpha".padEnd(8, "0")
    const keyB = "lnk_" + "beta".padEnd(8, "0")
    // 先后点 B(2.5s 那条)与 A(120ms 那条):都还在途
    const oldB = btnByFocus(doc.els.projList, "chk:" + keyB)!
    const oldA = btnByFocus(doc.els.projList, "chk:" + keyA)!
    expect(oldA && oldB).toBeTruthy()
    doc.activeElement = oldB
    oldB.click()
    expect(oldB.disabled).toBe(true)
    expect(oldB.textContent).toBe("🩺 体检中…")
    doc.activeElement = oldA
    oldA.click()
    expect(oldA.disabled).toBe(true)
    expect(inst.pending[keyA]).toBe(true)
    expect(inst.pending[keyB]).toBe(true)
    // A 先回来:重绘后 A 的卡有体检结果、A 按钮恢复可点;焦点回到 A 的新按钮(旧按钮已被销毁)
    checkA.resolve(jsonResponse({ ok: true, passed: true, errors: 0, warnings: 1, issues: [{ severity: "warn", message: "小提醒" }] }))
    await flush()
    expect(inst.pending[keyA]).toBeUndefined()
    expect(inst.pending[keyB], "B 仍在途").toBe(true)
    expect(doc.els.projList.textContent).toContain("✅ 体检通过")
    const newA = btnByFocus(doc.els.projList, "chk:" + keyA)!
    const newB = btnByFocus(doc.els.projList, "chk:" + keyB)!
    expect(newA).not.toBe(oldA)
    expect(newA.disabled).toBe(false)
    expect(newA.textContent).toBe("🩺 体检 check")
    expect(doc.activeElement, "焦点回到同一 linkId 的体检按钮,不掉到 BODY").toBe(newA)
    // B 的按钮在重绘里没被复原成可点:仍是「体检中…」且灰着;点它不会并发第二个体检请求
    expect(newB.disabled, "在途的 B 重绘后仍灰着").toBe(true)
    expect(newB.textContent).toBe("🩺 体检中…")
    newB.click()
    await flush()
    expect(w.state.checkCalls, "在途时再点不并发第二次体检").toBe(2)
    // B 回来:恢复可点、出结果
    checkB.resolve(jsonResponse({ ok: true, passed: false, errors: 2, warnings: 0, issues: [{ severity: "error", message: "坏了" }] }))
    await flush()
    expect(inst.pending[keyB]).toBeUndefined()
    const afterB = btnByFocus(doc.els.projList, "chk:" + keyB)!
    expect(afterB.disabled).toBe(false)
    expect(afterB.textContent).toBe("🩺 体检 check")
    expect(doc.els.projList.textContent).toContain("❌ 体检未通过")
    expect(doc.activeElement, "B 完成重绘后焦点仍在 A 的体检按钮上").toBe(btnByFocus(doc.els.projList, "chk:" + keyA))
  })

  test("取消关联(K15/K36):成功后卡片消失、角标清零、焦点不落到 BODY(回到目录输入框);解绑后晚到的旧 GET 不会让卡片/角标复活", async () => {
    const alpha = linkedItem("alpha")
    const beta = linkedItem("beta")
    const staleGet = deferred<any>()
    let getN = 0
    const w = projWorld({
      linked: [alpha, beta],
      getImpl: () => {
        getN++
        if (getN === 1) return jsonResponse({ ok: true, linked: [alpha, beta], workspace: [], broken: "" })
        if (getN === 2) return jsonResponse({ ok: true, linked: [alpha, beta], workspace: [], broken: "" }) // openProjects 打开时的刷新
        if (getN === 3) return staleGet.promise // 晚到的旧请求(先发、后回)
        return jsonResponse({ ok: true, linked: w.state.linked.map((x: Rec) => ({ ...x })), workspace: [], broken: "" })
      },
    })
    await flush()
    const { doc, inst } = w
    inst.openProjects({ currentTarget: new El("button") })
    await flush()
    // 先发起一次旧的 loadProjects(false)(#2 挂着)
    const oldLoad = inst.loadProjects(false)
    // 用户取消关联 beta:本地立刻移除并重绘,随后的同步 GET(#3)回只剩 alpha
    const keyB = "lnk_" + "beta".padEnd(8, "0")
    const delB = btnByFocus(doc.els.projList, "del:" + keyB)!
    doc.activeElement = delB
    delB.click()
    await flush()
    expect(w.state.unlinkCalls).toBe(1)
    expect(inst.state.linked.map((x: Rec) => x.slug)).toEqual(["alpha"])
    expect(doc.els.projList.textContent).not.toContain("插件beta")
    expect(doc.els.projList.textContent).toContain("插件alpha")
    expect(doc.els.projBadge.textContent).toBe("1")
    expect(doc.activeElement, "取消关联后焦点回到目录输入框,不掉到 BODY").toBe(doc.els.projDirInput)
    // 晚到的旧 GET(#2)带回两张卡(含已解绑的 beta):代次不对,直接丢掉,不覆盖较新的列表
    staleGet.resolve(jsonResponse({ ok: true, linked: [alpha, beta], workspace: [], broken: "" }))
    await oldLoad
    await flush()
    expect(inst.state.linked.map((x: Rec) => x.slug), "晚到的旧响应不复活已解绑的卡片").toEqual(["alpha"])
    expect(doc.els.projList.textContent).not.toContain("插件beta")
    expect(doc.els.projBadge.textContent).toBe("1")
    // 再解绑最后一个:角标清零、芯片文案回到「📂 已有插件」;列表为空时也走还焦点
    w.state.linked = []
    const keyA = "lnk_" + "alpha".padEnd(8, "0")
    const delA = btnByFocus(doc.els.projList, "del:" + keyA)!
    doc.activeElement = delA
    delA.click()
    await flush()
    expect(inst.state.linked).toEqual([])
    expect(doc.els.projBadge.textContent).toBe("")
    expect(doc.els.projBadge.style.display).toBe("none")
    expect(doc.els.projChip.textContent).toBe("📂 已有插件")
    expect(doc.els.projList.textContent).toContain("还没有关联外部插件目录")
    expect(doc.activeElement).toBe(doc.els.projDirInput)
  })

  test("doLinkProject(K36):关联成功但随后刷新列表失败时,提示「已关联…但列表未同步」,不再只显示「已关联」", async () => {
    let getN = 0
    const w = projWorld({
      linked: [],
      getImpl: () => {
        getN++
        if (getN === 1) return jsonResponse({ ok: true, linked: [], workspace: [], broken: "" })
        return jsonResponse({ ok: false, error: "projects.json 读取失败" })
      },
    })
    await flush()
    const { doc, inst } = w
    doc.els.projDirInput.value = "C:/ext/gamma"
    await inst.doLinkProject()
    expect(w.state.linkCalls).toBe(1)
    expect(w.state.calls.find((c) => c.url === "/api/projects/link")!.body).toEqual({ dir: "C:/ext/gamma" })
    expect(doc.els.projDirInput.value, "关联成功后清空输入框").toBe("")
    expect(doc.els.projMsg.textContent).toContain("已关联:C:/ext/gamma")
    expect(doc.els.projMsg.textContent).toContain("列表未同步")
    expect(doc.els.projMsg.className).toBe("bad")
    expect(doc.els.projLinkBtn.disabled).toBe(false)
  })

  test("目录输入框回车(K37):中文输入法组合态 / keyCode 229 不触发关联;正常回车发一次,在途时连按回车/重复点不再并发", async () => {
    const linkD = deferred<any>()
    const w = projWorld({ linked: [], linkImpl: () => linkD.promise })
    await flush()
    const { doc, inst } = w
    const input = doc.els.projDirInput
    const linkBtn = doc.els.projLinkBtn
    input.value = "C:/ext/gamma"
    expect((input.listeners.keydown || []).length).toBeGreaterThan(0)
    const press = (ev: Rec) => {
      let prevented = false
      input.fire("keydown", { preventDefault() { prevented = true }, ...ev })
      return prevented
    }
    // 中文路径选词回车(isComposing:true)
    expect(press({ key: "Enter", isComposing: true })).toBe(false)
    await flush()
    expect(w.state.linkCalls).toBe(0)
    // keyCode 229(部分输入法的组合态标记)
    expect(press({ key: "Enter", keyCode: 229 })).toBe(false)
    await flush()
    expect(w.state.linkCalls).toBe(0)
    // 正常回车:发一次 POST /api/projects/link
    expect(press({ key: "Enter" })).toBe(true)
    await flush()
    expect(w.state.linkCalls).toBe(1)
    expect(linkBtn.disabled).toBe(true)
    // 在途时连按回车 / 直接再调 doLinkProject:不并发第二个 POST
    expect(press({ key: "Enter" })).toBe(true)
    await inst.doLinkProject()
    await flush()
    expect(w.state.linkCalls, "在途时连按回车不并发多个关联请求").toBe(1)
    // 请求完成:按钮恢复
    linkD.resolve(jsonResponse({ ok: true, item: { slug: "gamma", dir: "C:/ext/gamma" } }))
    await flush()
    expect(linkBtn.disabled).toBe(false)
    expect(w.state.linkCalls).toBe(1)
  })
})

// ---------------------------------------------------------------- 阶段 3:帮助卡片与沙箱脚注的盲区文案按上游实际行为

describe("试运行沙箱盲区文案(HELP_DOC 与 sbFoot)", () => {
  const pageSrc = readFileSync(MAIN_PAGE_PATH, "utf8")
  const sliceBetween = (text: string, from: string, to: string) => {
    const i = text.indexOf(from)
    expect(i, "找不到:" + from).toBeGreaterThanOrEqual(0)
    const j = text.indexOf(to, i + from.length)
    expect(j, "找不到:" + to).toBeGreaterThan(i)
    return text.slice(i, j)
  }
  const HELP = sliceBetween(pageSrc, "const HELP_DOC=[", "const helpModal=")
  const FOOT = sliceBetween(pageSrc, "function sbRenderFoot(){", "function sbTargetOf(")
  // 折行的空白先压掉;按句号/分号切句,找提到「没分析到」的那句
  const blindSentences = (text: string) => text.replace(/\s+/g, "").split(/[。；;]/).filter((s) => s.includes("没分析到"))
  const checkBlindSentence = (s: string, where: string) => {
    expect(s, `${where} 不能再写「非 .py」:${s}`).not.toMatch(/非\s*\.?\s*py/i)
    expect(s, `${where} 应写明是脚本文件:${s}`).toContain("脚本")
    expect(/(^|[^a-z])(\.?[mc]?jsx?|javascript)([^a-z]|$)/i.test(s), `${where} 应提到 js 脚本文件:${s}`).toBe(true)
    expect(/(^|[^a-z])(\.?tsx?|typescript)([^a-z]|$)/i.test(s), `${where} 应提到 ts 脚本文件:${s}`).toBe(true)
    expect(/(^|[^a-z])\.?vue([^a-z]|$)/i.test(s), `${where} 应提到 vue 脚本文件:${s}`).toBe(true)
    // 上游不会列 .pyd/.dll/.exe,不能把它们写成盲区例子
    for (const bad of [".pyd", ".dll", ".exe"]) {
      expect(s.toLowerCase(), `${where} 不该把 ${bad} 当盲区例子:${s}`).not.toContain(bad)
    }
  }
  test("HELP_DOC 与 sbRenderFoot 都不写「非 .py 文件」,改写 js/ts/vue 这类脚本文件", () => {
    const helpS = blindSentences(HELP)
    expect(helpS.length, "HELP_DOC 里应有一处「没分析到」的盲区说明").toBe(1)
    for (const s of helpS) checkBlindSentence(s, "HELP_DOC")
    const footS = blindSentences(FOOT)
    expect(footS.length, "sbRenderFoot 里应有一处「没分析到」的盲区说明").toBe(1)
    for (const s of footS) checkBlindSentence(s, "sbRenderFoot")
    expect(pageSrc, "main-page.mjs 还留着「非 .py」").not.toMatch(/非\s*\.?\s*py/i)
  })
})
