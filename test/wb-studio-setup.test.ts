import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// 首次配置页(SETUP_PAGE)的端到端:空临时目录起实例,按真实 HTTP 走完整首配链路。
//
// 覆盖:
//   GET /         → 必须是引导页(空目录没有 runtime\apis.json 与引擎配置,hasValidKey()=false;
//                   engineCmd 留空也让 cliEngineReady()=false,不会短路成主页)
//   id 双保险     → 引导页 JS 引用的 id 在 HTML 全有定义(与 tools/static_check.py 的
//                   $('x') 检查同一套口径;#probeTip 缺失那类「点按钮 null.style 抛错」
//                   的回归要在测试层再被抓住一次)
//   版本号        → 卡片上方那行「插件工坊 版本 X.Y.Z」(页面顶部,首屏就看得到):占位符 __WB_VERSION__ 已换成
//                   APP_VERSION (= 实例目录 package.json 的 version,实例目录带上它与安装目录一致),
//                   响应里不残留占位符;主页(PAGE)上没有这一行
//   POST /api/setup → 假地址(127.0.0.1:1,连接立刻被拒)属软失败,配置照样落盘
//   GET /         → 配置完成后变主页
//   第一屏的结构   → 源码断言(不起实例):「模型名称」那一行的布局写法、两段折叠说明默认展开、卡片不比视口宽、
//                   版本行在卡片上方
//
// 不覆盖:#probeBtn 的真网络点击与真实渲染下的几何尺寸(都要真浏览器,由 tools/check-page.mjs 的引导页场景负责);
// 这里只保证点击所依赖的 DOM(id 全有定义)真实存在。真实布局(输入框宽度、按钮是否探出卡片、窄视口换行)
// 的量测也在 tools/check-page.mjs(「引导页布局」各项),不进 CI —— 所以下面另有一条源码断言把关键写法钉住。
// 起实例惯例照抄 wb-studio-upload.test.ts:临时目录 + 随机端口 + engineMode "cli" 不拉引擎,
// token 落在 <临时目录>/runtime/studio-token.txt。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
/** 与 APP_VERSION 同源:wb-studio.mjs 读的就是根目录 package.json 的 version。 */
const APP_VER = String((JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version?: string }).version || "")

/** 从源码里抠出 SETUP_PAGE 模板求值后的 HTML(做法同 wb-studio-surface.test.ts:唯一插值 PROVIDER_PRESETS 用空数组打桩)。 */
function setupPageHtml(): string {
  // 拆分 #23:SETUP_PAGE 搬到了 src/studio/pages/setup-page.mjs
  const src = readFileSync(join(ROOT, "src", "studio", "pages", "setup-page.mjs"), "utf8")
  const marker = "const SETUP_PAGE = `"
  const start = src.indexOf(marker)
  if (start < 0) throw new Error("SETUP_PAGE 模板没找到")
  const bodyStart = start + marker.length
  const bodyEnd = src.indexOf("`", bodyStart)
  if (bodyEnd < 0) throw new Error("SETUP_PAGE 的收尾反引号没找到")
  return eval("var PROVIDER_PRESETS=[];(`" + src.slice(bodyStart, bodyEnd) + "`)") as string
}

/** 拿一个空闲端口:先让 OS 分配,立刻释放,再交给被测进程。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

type Setup = {
  base: string
  dir: string
  token: string
  apisPath: string
  opencodePath: string
  child: ReturnType<typeof spawn>
  stop: () => Promise<void>
}

/** 在空临时目录起一个实例,等到 /api/health 能回话(或超时抛错)。 */
async function startStudio(): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), "wbstudio-setup-"))
  let child: ReturnType<typeof spawn> | null = null
  let buf = ""
  const cleanupDir = () => {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  const waitExit = (proc: ReturnType<typeof spawn>) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true)
    return Promise.race([
      new Promise((r) => proc.once("exit", () => r(true))),
      new Promise((r) => setTimeout(() => r(false), 2000)),
    ])
  }

  try {
    copyFileSync(join(ROOT, "wb-studio.mjs"), join(dir, "wb-studio.mjs"))
    copyFileSync(join(ROOT, "wb-agent-lib.mjs"), join(dir, "wb-agent-lib.mjs"))
    cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true })
    // package.json 也带上(安装目录里就有):引导页的版本号取自它(缺了只会落到兜底值 0.0.0,测不出占位符换得对不对)
    copyFileSync(join(ROOT, "package.json"), join(dir, "package.json"))
    mkdirSync(join(dir, "workspace"), { recursive: true })

    const port = await freePort()
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port,
      engineMode: "cli",          // 不启本地引擎;engineCmd 留空 → cliEngineReady()=false,首页走引导页分支
      engineCmd: [],
      openBrowser: false,
      openMode: "browser",
      workspace: "./workspace",
      timeoutSec: 120,
    }, null, 2) + "\n", "utf8")

    const proc = spawn(process.execPath, [join(dir, "wb-studio.mjs")], {
      cwd: dir,
      env: { ...process.env, WB_STUDIO_NOWINDOW: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    })
    child = proc
    proc.stdout?.on("data", (b) => { buf += String(b) })
    proc.stderr?.on("data", (b) => { buf += String(b) })

    const base = `http://127.0.0.1:${port}`
    const deadline = Date.now() + 25000
    let ready = false
    for (;;) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error("实例启动即退出(exit=" + proc.exitCode + ", signal=" + proc.signalCode + "):\n" + buf.slice(-2000))
      }
      try {
        const r = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1200) })
        if (r.ok) {
          const h = await r.json() as Record<string, unknown>
          if (String(h.workspace || "").includes(basename(dir))) { ready = true; break }
        }
      } catch {}
      if (Date.now() > deadline) {
        throw new Error("25 秒内没等到本实例的 /api/health。输出:\n" + buf.slice(-2000))
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    if (!ready) throw new Error("readiness 循环意外退出")

    // /api/health 能回话 = srv.listen 已触发 = token 已落盘(publishLocalToken 的时序约定)
    const token = readFileSync(join(dir, "runtime", "studio-token.txt"), "utf8").trim()
    if (!token) throw new Error("studio-token.txt 为空")

    const stop = async () => {
      try { proc.kill("SIGTERM") } catch {}
      if (!(await waitExit(proc))) { try { proc.kill("SIGKILL") } catch {} }
      await waitExit(proc)
      cleanupDir()
    }

    return {
      base,
      dir,
      token,
      apisPath: join(dir, "runtime", "apis.json"),
      opencodePath: join(dir, "runtime", "config", "opencode", "opencode.json"),
      child: proc,
      stop,
    }
  } catch (e) {
    if (child) {
      try { child.kill("SIGKILL") } catch {}
      await waitExit(child)
    }
    cleanupDir()
    throw e
  }
}

/** 与 tools/static_check.py 同一套口径:页面 JS 引用 id 的三种写法。 */
function referencedIds(html: string): { ids: Set<string>; refs: string[] } {
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]))
  let js = ""
  for (const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) js += "\n" + m[1]
  const refs: string[] = []
  for (const m of js.matchAll(/getElementById\(\s*['"]([^'"]+)['"]/g)) refs.push(m[1])
  // 引导页自制 $ 简写(const $=id=>document.getElementById(id)):$('x') 不带 # 也是 id 引用
  for (const m of js.matchAll(/\$\(\s*['"]([A-Za-z0-9_-]+)['"]/g)) refs.push(m[1])
  for (const m of js.matchAll(/querySelector(?:All)?\(\s*['"]#([A-Za-z0-9_-]+)['"]/g)) refs.push(m[1])
  return { ids, refs: [...new Set(refs)] }
}

describe("wb-studio 首次配置页", () => {
  test("空目录启动 → 引导页(id 引用全有定义)→ /api/setup 落盘 → 首页变主页", async () => {
    const s = await startStudio()
    try {
      // 1) 空目录首启:GET / 必须是引导页,不是主页
      const home = await fetch(s.base + "/")
      expect(home.status).toBe(200)
      expect(home.headers.get("content-type") || "").toContain("text/html")
      const html = await home.text()
      expect(html, "空目录应返回首次配置页").toContain("首次配置")
      expect(html, "引导页应有服务商预设区").toContain('id="presets"')
      expect(html, "空目录不该直接进主页").not.toContain('id="chat"')
      // 配置还没写,apis.json 不应存在
      expect(existsSync(s.apisPath), "引导页阶段不该有 apis.json").toBe(false)

      // 2) 双保险:引导页 JS 引用的 id 在 HTML 全有定义
      //    (#probeTip 缺失那类问题,static_check 抓静态面,这里抓「真跑起来的页面」)
      const { ids, refs } = referencedIds(html)
      expect(refs.length, "引导页 JS 应至少引用 10 个 id(没解析到 JS 说明提取坏了)").toBeGreaterThanOrEqual(10)
      const missing = refs.filter((r) => !ids.has(r))
      expect(missing, "引导页 JS 引用了 HTML 没有的 id(点按钮会 null 抛错)").toEqual([])

      // 2.5) 版本号:卡片上方那行「插件工坊 版本 X.Y.Z」。占位符 __WB_VERSION__ 必须已换成 APP_VERSION
      //      (与 __WB_TOKEN__ 同一处替换),响应里不残留占位符;显示的就是 package.json 里的 version
      expect(html, "__WB_VERSION__ 占位符没被替换(服务端漏了 .split().join(APP_VERSION) 那一步)").not.toContain("__WB_VERSION__")
      expect(APP_VER, "package.json 里读不到 version,这条断言没法定版本号").toMatch(/^\d+\.\d+\.\d+/)
      expect(html, "引导页应在卡片上方显示「插件工坊 版本 <package.json 的 version>」").toContain('<div class="ver">插件工坊 版本 ' + APP_VER + '</div>')

      // 3) POST /api/setup:地址用 127.0.0.1:1(连接立刻被拒)
      //    软失败不拦保存(isHardTestFail 只拦 401/403),配置照样落盘
      const r = await fetch(s.base + "/api/setup", {
        method: "POST",
        headers: { "content-type": "application/json", "x-wb-token": s.token },
        body: JSON.stringify({
          baseURL: "http://127.0.0.1:1/v1",
          apiKey: "sk-setup-e2e-000000",
          model: "setup-e2e-model",
          protocol: "openai",
        }),
      })
      expect(r.status, "假地址属软失败,/api/setup 应放行保存").toBe(200)
      const j = await r.json() as Record<string, unknown>
      expect(j.ok, "保存应回 ok:true").toBe(true)
      expect(String(j.warning || ""), "连接失败应带回 warning 提示").toContain("连接测试提示")

      // 4) 落盘核对:apis.json 有且只有这一套并被启用;引擎配置已写出(writeProvider)
      const apis = JSON.parse(readFileSync(s.apisPath, "utf8")) as {
        enabledId?: string
        items?: Array<{ id?: string, baseURL?: string, modelID?: string, protocol?: string }>
      }
      expect(apis.items?.length, "apis.json 应存入第一套 API").toBe(1)
      expect(apis.enabledId, "这套 API 应被启用").toBe(apis.items?.[0]?.id)
      expect(apis.items?.[0]?.baseURL).toBe("http://127.0.0.1:1/v1")
      expect(apis.items?.[0]?.modelID).toBe("setup-e2e-model")
      expect(existsSync(s.opencodePath), "保存后引擎配置 opencode.json 应被写出").toBe(true)

      // 5) 配置完成:GET / 变主页
      const home2 = await fetch(s.base + "/")
      expect(home2.status).toBe(200)
      const html2 = await home2.text()
      expect(html2, "配置完成后首页应变回主页").toContain('id="chat"')
      expect(html2, "引导页不该再出现").not.toContain('id="presets"')
      // 版本行只加在引导页上:主页自己有更新页签显示版本,这里不该跟着多出一行
      expect(html2, "主页(PAGE)不该出现引导页的版本行").not.toContain("插件工坊 版本")

      // 6) 全程服务没崩
      expect(s.child.exitCode).toBeNull()
    } finally {
      await s.stop()
    }
  }, 90000)

  test("第一屏的结构钉在源码里:「模型名称」一行不被挤扁、两段说明默认展开、卡片不比视口宽、版本行在卡片上方", () => {
    // 为什么要有这条:首装第一屏曾经「模型名称」输入框只剩 30px 宽(提示字一个都看不见)、「探测可用模型」按钮占满一行
    // 还探出卡片 5px,而上面那条端到端(只看 HTTP 与 id)和 tools/check-page.mjs 的点击用例全是绿的 —— 布局坏了,
    // 点击照样点得动。真实几何由 tools/check-page.mjs 的「引导页布局」各项在浏览器里量(不进 CI);
    // 这里钉住源码里的关键写法,改样式时不许静默退回去。
    const html = setupPageHtml()

    // 盒模型:卡片和输入框/下拉框/按钮一律 border-box。输入框曾比卡片内容区宽出内边距+边框 30px,顶着卡片右边框;
    // 卡片的 560px 曾只是内容区宽,加上内边距和边框总宽 622px,视口窄于约 775px 时卡片比窗口还宽
    expect(html, "卡片和 input/select/button 应统一 box-sizing:border-box").toContain(".card,input,select,button{box-sizing:border-box}")
    expect(html, ".card 的宽度应仍是 min(560px,92vw)(现在含内边距和边框)").toContain(".card{width:min(560px,92vw);")

    // 「模型名称」一行:允许换行;探测按钮宽度随内容、不伸不缩(不再沿用 button 的 width:100% —— 按钮不收缩,
    // 会把同一行里 flex:1 的输入框压到内容宽 0);输入框有最小宽度,放不下就换行,而不是被挤扁。
    // min-width 写成 min(<下限>px,100%):100% 是兜底,卡片再窄输入框也不会溢出。下限与 check-page 的
    // 「输入框宽度 ≥ 200px」同一口径(提示字实测约 272px 宽,现值 320 让提示字完整可见)
    expect(html, "「模型名称」一行应允许换行(flex-wrap:wrap)").toMatch(/<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">\s*<input id="m"/)
    const minW = Number((html.match(/<input id="m"[^>]*style="flex:1;min-width:min\((\d+)px,100%\)">/) || [])[1])
    expect(minW, "#m 的 min-width 应写成 min(<下限>px,100%),下限不小于 200").toBeGreaterThanOrEqual(200)
    expect(html, "#probeBtn 应宽度随内容、不伸不缩").toMatch(/<button id="probeBtn"[^>]*style="width:auto;flex:0 0 auto;white-space:nowrap">/)

    // 两段折叠说明默认展开,「怎么获得 API Key」里带费用说明
    expect(html.match(/<details open[ >]/g)?.length, "两段折叠说明都应带 open").toBe(2)
    expect(html, "不带 open 的 <details> 不该再有").not.toMatch(/<details(?: style="[^"]*")?>/)
    expect(html).toContain("模型服务一般按用量计费,不少服务商提供免费额度,具体以服务商官网为准")

    // 术语解释:副标题说清哈基米是谁;接口类型下面解释中转站
    expect(html).toContain("第一次使用,先用 1 分钟告诉哈基米(工坊里的 AI 助手)怎么连模型服务")
    expect(html, "id=protoTip 应解释中转站").toMatch(/id="protoTip">[^<]*中转站是替你转接模型服务的第三方平台/)

    // 版本行在卡片上方(<body> 之后、卡片之前);body 是纵向 flex,它才排在卡片正上方并居中 —— 这页比一屏高,
    // 放卡片下面要滚到最底才看得到。占位符原样写进模板,服务首页时替换(替换对不对见上面端到端那一条);
    // 真实几何(版本行在卡片上边之上、首屏可见)由 tools/check-page.mjs 量
    expect(html, "版本行应紧接在 <body> 之后、卡片之前").toMatch(/<body>\s*<div class="ver">插件工坊 版本 __WB_VERSION__<\/div>\s*<div class="card">/)
    expect(html, "body 应是纵向 flex 且水平居中(版本行才会排在卡片正上方)").toMatch(/body\{[^}]*flex-direction:column;align-items:center;justify-content:center\}/)
  })

  test("首次配置页保存带 warning 后仍可再保存(K21):保存按钮保留「重新保存」语义(不把 onclick 换成 location.reload),「仍要进入工坊」是单独的按钮", async () => {
    // 以前 warning 分支把 #go 的 onclick 直接换成 location.reload:用户按提示改完模型名后按钮只会刷新页面,
    // 再也 POST 不了 /api/setup(页面没有 <form>、回车不提交、也没有第二个保存按钮)。这里在替身 DOM 里真跑一遍页面脚本。
    const html = setupPageHtml()
    const marker = '<button id="go">保存并进入工坊 →</button>'
    expect(html, "保存按钮文案不变").toContain(marker)
    expect(html, "「仍要进入工坊」是单独一个按钮").toContain('<button id="enterAnyway" class="ghost" style="display:none">仍要进入工坊 →</button>')
    const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter((s) => s.trim()).at(-1) || ""
    expect(script.length, "引导页脚本没解析到").toBeGreaterThan(1000)
    type El = {
      tagName: string; id: string; className: string; style: Record<string, string>; value: string; placeholder: string
      disabled: boolean; textContent: string; innerHTML: string; children: El[]; onclick: null | ((ev?: unknown) => unknown); onchange: null | (() => unknown)
      appendChild: (n: El) => El; focus: () => void; dispatchEvent: () => void
    }
    const mkEl = (tag: string): El => ({
      tagName: tag, id: "", className: "", style: {}, value: "", placeholder: "", disabled: false, textContent: "", innerHTML: "",
      children: [], onclick: null, onchange: null,
      appendChild(n: El) { this.children.push(n); return n }, focus() {}, dispatchEvent() {},
    })
    const els: Record<string, El> = {}
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) { const el = mkEl("div"); el.id = m[1]; els[m[1]] = el }
    const requests: Array<{ url: string; body: Record<string, unknown> }> = []
    let reloads = 0
    const timers: Array<() => void> = []
    const replies = [{ ok: true, warning: "⚠ 连接测试提示:模型名可能不对(404)" }, { ok: true }]
    const fakeFetch = async (url: string, init?: { body?: string }) => {
      const body = JSON.parse(String((init && init.body) || "{}")) as Record<string, unknown>
      requests.push({ url: String(url), body })
      const reply = replies[Math.min(requests.length - 1, replies.length - 1)]
      return { ok: true, status: 200, json: async () => reply }
    }
    const doc = { getElementById: (id: string) => els[id] || null, createElement: (tag: string) => mkEl(tag), body: mkEl("body") }
    const win = { fetch: fakeFetch }
    const loc = { reload: () => { reloads++ } }
    new Function("document", "window", "fetch", "location", "setTimeout", "clearTimeout", script)(
      doc, win, fakeFetch, loc,
      (fn: () => void) => { timers.push(fn); return timers.length }, () => {},
    )
    const go = els.go
    expect(typeof go.onclick, "保存按钮应绑定了保存处理器").toBe("function")
    els.u.value = "http://127.0.0.1:1/v1"; els.k.value = "sk-setup-test"; els.m.value = "wrong-model"
    // 1) 第一次保存:服务端软失败(ok:true + warning)
    await go.onclick!(null)
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe("/api/setup")
    expect(requests[0].body.model).toBe("wrong-model")
    expect(els.msg.textContent).toContain("连接测试提示")
    expect(reloads, "warning 时不能自动刷新把警告吞掉").toBe(0)
    // 保存按钮仍是保存(文案改成「重新保存并测试」,onclick 没被换掉);「仍要进入工坊」单独露出来
    expect(go.disabled).toBe(false)
    expect(go.textContent).toBe("重新保存并测试 →")
    expect(typeof go.onclick).toBe("function")
    expect(els.enterAnyway.style.display, "单独的「仍要进入工坊」按钮露出来").toBe("")
    expect(els.enterAnyway.disabled).toBe(false)
    // 2) 用户按提示改完模型名,再点同一个保存按钮:必须真的再发一次 POST /api/setup(旧实现在这里点的是 location.reload)
    els.m.value = "good-model"
    await go.onclick!(null)
    expect(requests, "改完模型名后能再次保存").toHaveLength(2)
    expect(requests[1].url).toBe("/api/setup")
    expect(requests[1].body.model).toBe("good-model")
    expect(els.msg.textContent).toContain("配置成功")
    expect(els.msg.textContent).not.toContain("连接测试提示")
    expect(reloads, "成功后再走 1.2 秒自动刷新").toBe(0)
    timers.forEach((fn) => fn())
    expect(reloads).toBe(1)
    // 3) 单独的「仍要进入工坊」按钮点了就刷新(带着已落盘的配置进入工坊)
    expect(typeof els.enterAnyway.onclick).toBe("function")
    els.enterAnyway.onclick!(null)
    expect(reloads).toBe(2)
  })
})
