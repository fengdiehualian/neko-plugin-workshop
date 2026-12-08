// 假的沙箱宿主(二期·服务状态,拆解 B6):用 Node 的 http 起在 127.0.0.1 的随机端口上,只听三条只读路由
// (/health、/plugins、/plugin/status)。模块单测(test/sandbox-service.test.ts)、端到端用例(test/wb-studio-sandbox.test.ts)
// 和截图探针(tools/probes/sandbox-shot.mjs)都引这一份,不各写一套。
//
// 起法:const host = await startFakeHost("ok");…;await host.close()
//   mode 是一个字符串(整套的样子),或者一个对象 { health, plugins, pluginStatus }(每条路由各自指定,没给的按 ok);
//   每条路由给一个表现的名字,或者直接给一份应答 { code, body, hang }。
//   返回 { port, ids, statuses, requests, close }:
//     port      宿主在听的端口(系统分配的)
//     ids       /plugins 里列着的插件 id,按先后
//     statuses  /plugin/status 里每个插件的 [id, 状态],按先后
//     requests  收到的每个请求 { method, path, headers }(请求头的键都是小写)
//     close()   关掉:挂着的连接(不应答的那种)也一起收掉
// 每个应答里都带着哨兵 FAKE_HOST_SENTINEL(放在工坊不取的字段里):用例拿它断言「宿主的应答内容没被写进任何文件、日志」。
// 不碰任何在跑的工坊实例:端口由系统分配,起好先核一遍不是 5099(真实实例的端口)。

import { createServer } from "node:http"
import { createServer as openPort } from "node:net"

/** 一个刚释放、没人听的端口。凡是真要去探的用例,状态文件里的端口要用它(或者用假宿主正在听的那个端口),不要写死一个数:
 *  forge 的默认端口是 43117(fakeStateJson 不给 port 时的默认值就是它,那只是照 forge 的样子写文件用的)——
 *  用户真用 forge 起着沙箱服务时,往 43117 探会探到真的服务上去:读是只读,可用例会因此变红,还碰了不该碰的东西。 */
export async function deadPort() {
  return new Promise((resolve, reject) => {
    const srv = openPort()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = /** @type {{ port: number }} */ (srv.address()).port
      srv.close(() => resolve(port))
    })
  })
}

/** 宿主应答里的哨兵:拆开写,免得别的源码扫描被这个文件自己带偏 */
export const FAKE_HOST_SENTINEL = "SB-HOST-" + "SENTINEL-b6c81d34"
export const FAKE_HOST_ROUTES = ["/health", "/plugins", "/plugin/status"]
const REAL_INSTANCE_PORT = 5099

const S = FAKE_HOST_SENTINEL

// 三条路由各自的正常应答,形状照上游宿主(N.E.K.O;二期真跑时沙箱里那一份在提交 d6d9f83b)的源码:
//   /health        { status: "ok", … }
//   /plugins       { plugins: [ { plugin_id, status: "<字符串>", … } ], message }            plugin/server/application/plugins/query_service.py:946-950
//   /plugin/status { plugins: { "<id>": { plugin_id, status: { status: "<字符串>", … }, updated_at, source } }, time }
//                                                                                             plugin/core/status.py:46-56、:79-85;query_service.py:882-896
// 每一项里只有插件 id 和状态是工坊要取的,别的字段(name、pid、updated_at、source、time、message 这些)都带着哨兵;
// 状态对象里也放着工坊不取的键(pid、secret),考的是「只取里面那个 status」。
// 真宿主的 /plugin/status 把状态写成一层对象:早先这里给的是平的旧写法(状态字符串直接写在 status、state 里),面板照着它写、
// 也只认字符串,真宿主上一项都读不出(二期真跑记录 runs2/07-服务状态)。平的旧写法留给 dict 这一预设(pluginStatusFlat)
const BODIES = {
  health: () => ({ status: "ok", version: "0.9.1", note: S }),
  plugins: () => ({
    plugins: [
      { plugin_id: "demo", status: "running", name: "示例插件", secret: S },
      { id: "demo2", runtime_load_state: "loaded", secret: S },
    ],
    message: S,
  }),
  // 真宿主的样子:plugins 是字典,每一项的 status 自己又是一个对象,状态字符串在它的 status 键里。
  // demo2 的 source 写宿主自己合成的那一种(status.py:79-85 的 _build_synthetic:状态对象里只有 status 一个键)
  pluginStatus: () => ({
    plugins: {
      demo: { plugin_id: "demo", status: { status: "running", pid: 4242, secret: S }, updated_at: "2026-12-06T09:30:00" + S, source: "child_process" },
      demo2: { plugin_id: "demo2", status: { status: "loaded" }, updated_at: "2026-12-06T09:30:00" + S, source: "main_process_synthetic" },
    },
    time: "2026-12-06T09:30:00" + S,
  }),
  // 平的旧写法(forge 的 _plugin_rows 认的那一种:status、state 里直接是字符串):面板也要认
  pluginStatusFlat: () => ({
    plugins: { demo: { status: "running", pid: 4242, secret: S }, demo2: { state: "loaded", secret: S } },
    time: "2026-12-06T09:30:00" + S,
  }),
  // 列表形状:同一个读法也要认
  pluginStatusList: () => ({ plugins: [{ plugin_id: "demo", status: "running", secret: S }], message: S }),
  // /plugins 给成字典形状
  pluginsDict: () => ({ plugins: { demo: { status: "running", secret: S } }, message: S }),
}

/** 一条路由的几种表现。名字是用例里用的:ok 正常(真宿主的样子);e500 回 500;status503 回 503、应答里 status 是 starting;
 *  hang 不应答;garbage 回 200 但不是 JSON;redirect 回 302;big 回 200、应答有 2 MB(应答头里写着 content-length);
 *  bigChunked 同样是 2 MB,但不写 content-length、分块传;cut 回了 200 和半截正文就把连接掐断(正文没读完);
 *  hangAfterHeaders 应答头写完就不再发(正文一直不来);dict 是平的旧写法(/plugins 给成字典形状;/plugin/status 的状态字符串
 *  直接写在项里)、list 是列表形状 */
const BEHAVIOURS = {
  ok: (route) => ({ code: 200, body: BODIES[route]() }),
  e500: () => ({ code: 500, body: { detail: "boom " + S } }),
  status503: () => ({ code: 503, body: { status: "starting", detail: S } }),
  hang: () => ({ hang: true }),
  garbage: () => ({ code: 200, body: "<html>" + S + " 不是 JSON</html>", type: "text/html; charset=utf-8" }),
  redirect: () => ({ code: 302, body: "", headers: { location: "/elsewhere" } }),
  big: () => ({ code: 200, body: { plugins: [{ plugin_id: "demo", status: "running", pad: "x".repeat(2 * 1024 * 1024) + S }] } }),
  // 同样是 2 MB,但不写 content-length、分块边发边传(考的是「边读边数」的那一道上限:应答头里看不出它有多大)
  bigChunked: () => ({
    stream: (res) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "transfer-encoding": "chunked" })
      res.write('{"plugins":[{"plugin_id":"demo","status":"running","pad":"')
      const block = "x".repeat(64 * 1024)
      for (let i = 0; i < 40; i++) res.write(block)
      res.end('","secret":"' + S + '"}]}')
    },
  }),
  dict: (route) => ({ code: 200, body: route === "plugins" ? BODIES.pluginsDict() : BODIES.pluginStatusFlat() }),
  list: (route) => ({ code: 200, body: route === "plugins" ? BODIES.plugins() : BODIES.pluginStatusList() }),
  // 半截正文发出去之后把这一头的连接掐断:考的是工坊那边「应答头到了、正文没读完」时不能干等到超时
  cut: () => ({
    stream: (res) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
      // 半截 JSON 发出去了就断(等这一块真发出去再掐,不然有的运行时直接丢掉没发的内容,表现就成了「连不上」)
      res.write('{"status":"ok","note":"' + S, () => res.socket.destroy())
    },
  }),
  // 应答头写完就不再发:连接一直开着,正文永远不来(考的是超时那一条 —— 这种也要在给定的超时内回来)
  hangAfterHeaders: () => ({
    stream: (res) => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" })
      res.flushHeaders()
    },
  }),
}

/** 整套的样子(mode 是字符串时用它;没写到的路由按 ok)。ok 里 /plugin/status 是真宿主的样子;dict 是平的旧写法 */
const PRESETS = {
  ok: {},
  health500: { health: "e500" },
  hang: { health: "hang" },
  garbage: { health: "garbage", plugins: "garbage", pluginStatus: "garbage" },
  redirect: { health: "redirect" },
  big: { health: "big", plugins: "big", pluginStatus: "big" },
  cut: { health: "cut", plugins: "cut", pluginStatus: "cut" },
  hangAfterHeaders: { health: "hangAfterHeaders", plugins: "hangAfterHeaders", pluginStatus: "hangAfterHeaders" },
  dict: { pluginStatus: "dict" },
  list: { pluginStatus: "list" },
}
const ROUTE_OF = { "/health": "health", "/plugins": "plugins", "/plugin/status": "pluginStatus" }

const send = (res, code, body, extraHeaders = {}) => {
  const text = typeof body === "string" ? body : JSON.stringify(body)
  const type = typeof body === "string" ? (extraHeaders.type || "text/html; charset=utf-8") : "application/json; charset=utf-8"
  const headers = { "content-type": type, "content-length": String(Buffer.byteLength(text, "utf8")) }
  for (const [k, v] of Object.entries(extraHeaders)) if (k !== "type") headers[k] = v
  res.writeHead(code, headers)
  res.end(text)
}

/** 起一个假宿主。mode 见文件头。 */
export async function startFakeHost(mode = "ok") {
  const pick = typeof mode === "string" ? (PRESETS[mode] || null) : (mode && typeof mode === "object" ? mode : null)
  if (!pick) throw new Error("startFakeHost:不认识的 mode:" + JSON.stringify(mode))
  const requests = []
  const sockets = new Set()
  const srv = createServer((req, res) => {
    const headers = {}
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v
    const path = String(req.url || "").split("?")[0]
    requests.push({ method: req.method, path, headers })
    const name = ROUTE_OF[path]
    if (!name) { send(res, 404, { detail: "没有这条路由 " + S }); return }
    if (req.method !== "GET") { send(res, 405, { detail: "只读 " + S }); return }
    const chosen = pick[name] || "ok"
    // 也可以直接给一份应答:{ code, body, headers?, hang? }(用例要别的形状时用)
    const act = typeof chosen === "string" ? BEHAVIOURS[chosen](name)
      : { code: chosen.code === undefined ? 200 : chosen.code, body: chosen.body, headers: chosen.headers || {}, hang: !!chosen.hang }
    if (act.hang) return // 不应答:连接一直开着,等 close() 收
    if (act.stream) { act.stream(res); return } // 分块传、不写 content-length
    send(res, act.code, act.body, act.headers || {})
  })
  srv.on("connection", (sock) => { sockets.add(sock); sock.on("close", () => sockets.delete(sock)) })
  await new Promise((resolve, reject) => { srv.once("error", reject); srv.listen(0, "127.0.0.1", resolve) })
  const addr = srv.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  if (port === REAL_INSTANCE_PORT || port === 0) {
    await new Promise((resolve) => srv.close(resolve))
    throw new Error("假宿主分到的端口是 " + port + ":撞上了真实实例的端口(或者没分到端口),中止")
  }
  return {
    port,
    ids: ["demo", "demo2"],
    statuses: [["demo", "running"], ["demo2", "loaded"]],
    requests,
    close: () => new Promise((resolve) => {
      for (const sock of sockets) { try { sock.destroy() } catch {} }
      srv.close(() => resolve())
    }),
  }
}

/** 往沙箱根写一份 forge 样子的 sandbox.json(七个键;键名照 forge 写的,started_at 带下划线)。值不给就不写这个键。 */
export function fakeStateJson(o = {}) {
  return JSON.stringify({
    pid: o.pid === undefined ? 4242 : o.pid,
    port: o.port === undefined ? 43117 : o.port,
    root: o.root === undefined ? "C:/neko-sandbox" : o.root,
    repo: o.repo === undefined ? "C:/neko-sandbox/repo" : o.repo,
    log: o.log === undefined ? "C:/neko-sandbox/logs/server-20261206-093000.log" : o.log,
    mode: o.mode === undefined ? "start" : o.mode,
    started_at: o.started_at === undefined ? "2026-12-06 09:30:00" : o.started_at,
  }, null, 2)
}
