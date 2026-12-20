import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { createServer as createTcpServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// busy 429 门禁的端到端(评审补测:这两条新行为此前无任何自动化覆盖)。
//
// 任务进行中,「会连累在跑任务」的写操作必须被 429 拒下来,而不是真去执行:
//   · POST /api/update {action:"start"} → 429「任务进行中,完成后再更新」
//     (更新链会退出本进程,正在跑的任务会被直接杀掉)
//   · POST /api/model/switch → 429「任务进行中,完成后再切换」
//     (跨 API 切换会重启引擎、同 API 切换会重写引擎配置,都会连累在跑任务)
//   · POST /api/task(再来一个)→ 429「上一个任务还没完成」(同一 busy 家族的既有门禁,顺带钉住)
//
// 怎么让 busy 确定为 true:engineMode "cli" + engineCmd 指向一个会挂 ~60 秒的本机命令
// (Windows 是 cmd /c ping -n 60 127.0.0.1;别的平台没有 cmd,换成 sh -c "sleep 60"。两个都是裸命令,
//  由 driveAgentCli 在 PATH 上找到;{stdin} 占位符满足 cliEngineReady 的要求,任务文本走管道,它们都不读 stdin 照常跑)。
// POST /api/task 发出后轮询 GET /api/health 的 busy 字段,
// 看到 busy=true 才打 429 断言——保证「任务真的在跑」,不拿竞态当通过。
//
// 起实例惯例照抄 wb-studio-model-switch.test.ts:临时目录 + 随机端口 + 预写 runtime/apis.json
// (loadApis 只在模块加载时读一次;有有效密钥才过 /api/task 的配置门),token 落在
// <临时目录>/runtime/studio-token.txt。收尾 POST /api/stop 让 busy 复位,别让 60s 的 ping 拖住实例。
// 不覆盖:idle 状态下 /api/update start 的真实下载链(会发网络请求,归 check-page/发版手测)。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const WIN = process.platform === "win32"

/** 拿一个空闲端口:先让 OS 分配,立刻释放,再交给被测进程。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createTcpServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

type Studio = {
  base: string
  dir: string
  token: string
  stop: () => Promise<void>
}

/** 预置一套有效 API(过 /api/task 的 hasValidKey 门);同 API 切模型不做连接测试,假地址即可。 */
const seedApis = () => ({
  enabledId: "api_a",
  items: [
    {
      id: "api_a", name: "主力号", baseURL: "https://api-a.test/v1", apiKey: "sk-aaa1111",
      modelID: "model-a1", models: ["model-a1", "model-a2"], protocol: "openai",
    },
  ],
})

/** 在临时目录起一个实例(CLI 底座=挂 60 秒的 ping / sleep),等到 /api/health 能回话。 */
async function startStudio(opts: {
  apis?: unknown
  engineCmd?: string[]
} = {}): Promise<Studio> {
  const dir = mkdtempSync(join(tmpdir(), "wbstudio-busy-"))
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
    mkdirSync(join(dir, "workspace"), { recursive: true })
    // apis.json 必须先于进程启动落盘(loadApis 只在模块加载时读)
    mkdirSync(join(dir, "runtime"), { recursive: true })
    const apisSeed = opts.apis === undefined ? seedApis() : opts.apis
    if (apisSeed !== null) writeFileSync(join(dir, "runtime", "apis.json"), JSON.stringify(apisSeed, null, 2) + "\n", "utf8")

    const port = await freePort()
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port,
      engineMode: "cli",
      // 会挂 ~60 秒的底座命令:任务文本经 {stdin} 管道进去(ping / sleep 都不读,照常跑),
      // busy 在任务结束前保持 true——正好是 429 门禁要的「任务进行中」。
      // Windows 是 cmd /c ping;别的平台没有 cmd(Linux 上起不来,任务立刻结束,busy 一闪就复位),换 sh -c "sleep 60"
      engineCmd: opts.engineCmd ?? (WIN ? ["cmd", "/c", "ping -n 60 127.0.0.1", "{stdin}"] : ["sh", "-c", "sleep 60", "{stdin}"]),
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

    const token = readFileSync(join(dir, "runtime", "studio-token.txt"), "utf8").trim()
    if (!token) throw new Error("studio-token.txt 为空")

    const stop = async () => {
      try { proc.kill("SIGTERM") } catch {}
      if (!(await waitExit(proc))) { try { proc.kill("SIGKILL") } catch {} }
      await waitExit(proc)
      cleanupDir()
    }

    return { base, dir, token, stop }
  } catch (e) {
    if (child) {
      try { child.kill("SIGKILL") } catch {}
      await waitExit(child)
    }
    cleanupDir()
    throw e
  }
}

/** 带 token 的 POST。 */
const post = (s: Studio, path: string, body: unknown): Promise<Response> =>
  fetch(s.base + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-wb-token": s.token },
    body: JSON.stringify(body),
  })

const healthBusy = async (s: Studio): Promise<boolean> => {
  const h = await (await fetch(s.base + "/api/health")).json() as Record<string, unknown>
  return Boolean(h.busy)
}

/** 带 token 的 DELETE。 */
const del = (s: Studio, path: string): Promise<Response> =>
  fetch(s.base + path, {
    method: "DELETE",
    headers: { "content-type": "application/json", "x-wb-token": s.token },
  })

/** 发一条「只发半个 body」的 POST(模拟半 body 请求挂着),返回补齐/销毁与应答读取的句柄。 */
function openPartialPost(s: Studio, path: string, fullBody: string) {
  const u = new URL(s.base)
  const buf = Buffer.from(fullBody, "utf8")
  const cut = Math.floor(buf.length / 2)
  let resolveResp!: (r: { status: number; body: string }) => void
  let rejectResp!: (e: unknown) => void
  const response = new Promise<{ status: number; body: string }>((res, rej) => { resolveResp = res; rejectResp = rej })
  response.catch(() => null) // 服务端主动断开时由调用方决定怎么断言,别变成未处理拒绝
  const req = httpRequest({
    hostname: u.hostname,
    port: Number(u.port),
    path,
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-wb-token": s.token,
      "content-length": String(buf.length),
    },
  }, (res) => {
    let data = ""
    res.setEncoding("utf8")
    res.on("data", (c) => { data += c })
    res.on("end", () => resolveResp({ status: res.statusCode || 0, body: data }))
    res.on("error", rejectResp)
  })
  req.on("error", rejectResp)
  req.write(buf.subarray(0, cut))
  return {
    sendRest: () => { req.end(buf.subarray(cut)) },
    destroy: () => { try { req.destroy() } catch {} },
    response,
  }
}

const waitBusy = async (s: Studio, want: boolean, ms: number, label: string) => {
  const t0 = Date.now()
  for (;;) {
    if ((await healthBusy(s)) === want) return
    if (Date.now() - t0 > ms) throw new Error(`${ms}ms 内没等到 busy=${want}(${label})`)
    await new Promise((r) => setTimeout(r, 150))
  }
}

describe("wb-studio busy 门禁(任务进行中,会连累任务的写操作一律 429)", () => {
  test("任务中:update start / model switch / 再发任务都 429;停止后 busy 复位、切换恢复", async () => {
    const s = await startStudio()
    try {
      // 发一个会跑 ~60s 的 CLI 任务;它的 HTTP 应答在任务结束时才回来,这里不等待
      const taskP = post(s, "/api/task", { text: "busy 门禁测试:做一个喝水提醒插件", mode: "build" }).catch(() => null)

      // 以 /api/health 的 busy 字段为准,等任务真的进入「进行中」
      const t0 = Date.now()
      while (!(await healthBusy(s))) {
        if (Date.now() - t0 > 15000) throw new Error("15 秒内任务没进入 busy 状态(输出见实例)")
        await new Promise((r) => setTimeout(r, 200))
      }

      // 1) 更新启动:busy → 429(更新链会退出本进程,在跑任务会被杀)
      const upd = await post(s, "/api/update", { action: "start" })
      expect(upd.status, "任务中启动更新应 429").toBe(429)
      const uj = await upd.json() as Record<string, unknown>
      expect(uj.ok).toBe(false)
      expect(String(uj.error), "错误要说人话").toContain("任务进行中")
      expect(String(uj.error)).toContain("更新")

      // 2) 模型切换:busy → 429(切换会重写引擎配置/重启引擎,连累在跑任务)
      const sw = await post(s, "/api/model/switch", { apiId: "api_a", model: "model-a2" })
      expect(sw.status, "任务中切模型应 429").toBe(429)
      const sj = await sw.json() as Record<string, unknown>
      expect(sj.ok).toBe(false)
      expect(String(sj.error)).toContain("任务进行中")
      expect(String(sj.error)).toContain("切换")
      // 429 在任何校验/落盘之前返回:apis.json 原封不动
      const onDisk = JSON.parse(readFileSync(join(s.dir, "runtime", "apis.json"), "utf8")) as { enabledId: string; items: Array<{ modelID: string }> }
      expect(onDisk.enabledId).toBe("api_a")
      expect(onDisk.items[0].modelID, "429 不该动 modelID").toBe("model-a1")

      // 2.5) 其它会 stop/restart 本地引擎的写路由:任务进行中一律 429 且不落盘(K17)
      const busy429 = async (label: string, p: Promise<Response>) => {
        const r = await p
        expect(r.status, `任务中 ${label} 应 429`).toBe(429)
        const j = await r.json() as Record<string, unknown>
        expect(j.ok, `${label} 429 应回 ok:false`).toBe(false)
        expect(String(j.error), `${label} 错误要说人话`).toContain("任务进行中")
        return r
      }
      await busy429("POST /api/setup", post(s, "/api/setup", { baseURL: "http://127.0.0.1:1/v1", apiKey: "sk-bbb2222", model: "model-b1", protocol: "openai" }))
      await busy429("POST /api/apis(新增)", post(s, "/api/apis", { baseURL: "http://127.0.0.1:1/v1", apiKey: "sk-bbb2222", model: "model-b1", protocol: "openai" }))
      await busy429("PUT /api/apis/:id(编辑)", fetch(s.base + "/api/apis/api_a", {
        method: "PUT", headers: { "content-type": "application/json", "x-wb-token": s.token }, body: JSON.stringify({ name: "任务中改名" }),
      }))
      await busy429("POST /api/apis/:id(启用)", post(s, "/api/apis/api_a", {}))
      await busy429("DELETE /api/apis/:id(删除)", fetch(s.base + "/api/apis/api_a", {
        method: "DELETE", headers: { "content-type": "application/json", "x-wb-token": s.token },
      }))
      await busy429("POST /api/backend(切底座)", post(s, "/api/backend", { mode: "zcode" }))
      // 上面这些 429 都没落盘:apis.json 原封不动、backend.json 也没被写出来
      const onDisk2 = JSON.parse(readFileSync(join(s.dir, "runtime", "apis.json"), "utf8")) as { enabledId: string; items: Array<{ id: string; modelID: string }> }
      expect(onDisk2.items.length, "429 不该新增 API").toBe(1)
      expect(onDisk2.items[0].modelID, "429 不该改 modelID").toBe("model-a1")
      expect(onDisk2.enabledId).toBe("api_a")
      expect(existsSync(join(s.dir, "runtime", "backend.json")), "429 不该写 backend.json").toBe(false)

      // 3) 同一 busy 家族的既有门禁:任务中再发任务 → 429
      const again = await post(s, "/api/task", { text: "第二个任务不该被接受", mode: "build" })
      expect(again.status, "任务中再发任务应 429").toBe(429)
      const aj = await again.json() as Record<string, unknown>
      expect(aj.ok).toBe(false)

      // 三次 429 都没把在跑任务弄死:busy 仍为 true
      expect(await healthBusy(s), "429 探测不该影响在跑任务").toBe(true)

      // 停止任务 → busy 复位(别让 60s 的 ping 拖到测试结束)
      const stop = await post(s, "/api/stop", {})
      expect(stop.status).toBe(200)
      const t1 = Date.now()
      while (await healthBusy(s)) {
        if (Date.now() - t1 > 20000) throw new Error("停止后 20 秒内 busy 没复位")
        await new Promise((r) => setTimeout(r, 300))
      }
      // 被停止的任务,HTTP 应答最终要回来(允许 stopped 形态;15s 兜底防悬挂)
      await Promise.race([taskP, new Promise((r) => setTimeout(r, 15000))])

      // 空闲后:同 API 切模型恢复 200——证明 429 是 busy 门禁,不是永久封锁
      const sw2 = await post(s, "/api/model/switch", { apiId: "api_a", model: "model-a2" })
      expect(sw2.status, "空闲后切模型应恢复 200").toBe(200)
      const sj2 = await sw2.json() as Record<string, unknown>
      expect(sj2.ok).toBe(true)
      expect(sj2.model).toBe("model-a2")
    } finally {
      await s.stop()
    }
  }, 90000)

  test("并发 /api/task:半 body 请求先占位、第二个任务 429;/api/stop 能中断任务与半 body 占位(K02)", async () => {
    const s = await startStudio()
    try {
      // 1) 请求 A 只发半个 body 挂住:占位发生在 await readBody 之前,此时 busy 就必须是 true
      const partialA = openPartialPost(s, "/api/task", JSON.stringify({ text: "半 body 任务 A", mode: "build" }))
      await waitBusy(s, true, 8000, "半 body 请求 A 占位")

      // 2) 半 body 期间再发完整请求 B(旧实现里 A 还没走到 busy=true,B 也能 200 一起启动):必须 429
      const b = await post(s, "/api/task", { text: "并发任务 B 不该被接受", mode: "build" })
      expect(b.status, "半 body 占位期间第二个 /api/task 应 429").toBe(429)
      const bj = await b.json() as Record<string, unknown>
      expect(bj.ok).toBe(false)
      expect(String(bj.error)).toContain("上一个任务还没完成")

      // 3) 补齐 A 的 body:A 真正跑起来(60s ping),busy 保持 true
      partialA.sendRest()
      await new Promise((r) => setTimeout(r, 300))
      expect(await healthBusy(s), "A 补齐 body 后应仍在跑").toBe(true)

      // 4) /api/stop 停掉 A:HTTP 应答回来(stopped)、busy 复位
      const stop = await post(s, "/api/stop", {})
      expect(stop.status).toBe(200)
      const aResp = await Promise.race([
        partialA.response,
        new Promise<null>((r) => setTimeout(() => r(null), 15000)),
      ])
      expect(aResp, "被停止的 A 应答应在 15s 内回来").not.toBeNull()
      expect(aResp!.status).toBe(200)
      const aj = JSON.parse(aResp!.body) as Record<string, unknown>
      expect(aj.ok).toBe(false)
      expect(aj.stopped, "A 应标记为已停止").toBe(true)
      await waitBusy(s, false, 15000, "A 停止后 busy 复位")

      // 5) 复位后新任务 D 能被接收(占位/令牌确实释放),再停掉它
      const dP = post(s, "/api/task", { text: "复位后的新任务 D", mode: "build" })
      await waitBusy(s, true, 10000, "新任务 D 被接收")
      const stopD = await post(s, "/api/stop", {})
      expect(stopD.status).toBe(200)
      const dResp = await Promise.race([dP, new Promise<null>((r) => setTimeout(() => r(null), 15000))])
      expect(dResp, "D 的应答应回来").not.toBeNull()
      expect(dResp!.status).toBe(200)
      await waitBusy(s, false, 15000, "D 停止后 busy 复位")

      // 6) 半 body 请求 C 挂着时点 /api/stop:不能等客户端补齐 body,占位要立刻释放
      const partialC = openPartialPost(s, "/api/task", JSON.stringify({ text: "半 body 任务 C", mode: "build" }))
      await waitBusy(s, true, 8000, "半 body 请求 C 占位")
      const stopC = await post(s, "/api/stop", {})
      expect(stopC.status).toBe(200)
      await waitBusy(s, false, 8000, "半 body 时 stop 后 busy 释放")
      partialC.destroy()

      // 全程没崩
      expect((await fetch(s.base + "/api/health")).status).toBe(200)
    } finally {
      await s.stop()
    }
  }, 120000)

  test("删除当前启用的 API:切到剩下的那套并重写引擎配置;删空时清理引擎配置并回引导页(K18)", async () => {
    // A) 两套 API:删掉当前启用项 → enabledId 切到剩下那套,引擎配置立刻改写成剩下那套(旧实现只 apply 不重启/不标过期)
    const twoApis = {
      enabledId: "api_a",
      items: [
        { id: "api_a", name: "主力号", baseURL: "https://api-a.test/v1", apiKey: "sk-aaa1111", modelID: "model-a1", models: ["model-a1"], protocol: "openai" },
        { id: "api_b", name: "备用号", baseURL: "https://api-b.test/v1", apiKey: "sk-bbb2222", modelID: "model-b1", models: ["model-b1"], protocol: "openai" },
      ],
    }
    const s1 = await startStudio({ apis: twoApis })
    try {
      const cfgPath = join(s1.dir, "runtime", "config", "opencode", "opencode.json")
      expect(existsSync(cfgPath), "启动时 applyEnabledApi 应写出引擎配置").toBe(true)
      const r = await del(s1, "/api/apis/api_a")
      expect(r.status).toBe(200)
      const j = await r.json() as Record<string, unknown>
      expect(j.ok).toBe(true)
      expect(j.enabledId, "应切到剩下的第一套").toBe("api_b")
      const onDisk = JSON.parse(readFileSync(join(s1.dir, "runtime", "apis.json"), "utf8")) as { enabledId: string; items: Array<{ id: string }> }
      expect(onDisk.enabledId).toBe("api_b")
      expect(onDisk.items.map((x) => x.id)).toEqual(["api_b"])
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { model: string; provider: { custom: { options: { apiKey?: string; baseURL?: string } } } }
      expect(cfg.model, "引擎配置应改成剩下那套的模型").toBe("custom/model-b1")
      expect(cfg.provider.custom.options.apiKey).toBe("sk-bbb2222")
      expect(cfg.provider.custom.options.baseURL).toBe("https://api-b.test/v1")
      // 引擎重启在后台进行,不影响后续请求;等一会儿 busy 仍为 false 且服务健康
      await new Promise((r) => setTimeout(r, 1000))
      expect((await fetch(s1.base + "/api/health")).status).toBe(200)
      const g = await (await fetch(s1.base + "/api/apis")).json() as Record<string, unknown>
      expect(g.enabledId).toBe("api_b")
    } finally {
      await s1.stop()
    }

    // B) 只有一套 API:删空 → 引擎配置清掉、hasValidKey() 回 false、首页回引导页(旧实现回退读旧引擎配置仍判已配置)
    const s2 = await startStudio({ engineCmd: [] })
    try {
      const cfgPath2 = join(s2.dir, "runtime", "config", "opencode", "opencode.json")
      expect(existsSync(cfgPath2), "启动时应有引擎配置").toBe(true)
      const home0 = await (await fetch(s2.base + "/")).text()
      expect(home0, "删之前首页应是主页").toContain('id="chat"')
      const r = await del(s2, "/api/apis/api_a")
      expect(r.status).toBe(200)
      const j = await r.json() as Record<string, unknown>
      expect(j.ok).toBe(true)
      expect(j.enabledId, "删空后 enabledId 应为 null").toBeNull()
      const apisDisk = JSON.parse(readFileSync(join(s2.dir, "runtime", "apis.json"), "utf8")) as { enabledId: string | null; items: unknown[] }
      expect(apisDisk.enabledId).toBeNull()
      expect(apisDisk.items).toEqual([])
      expect(existsSync(cfgPath2), "删空后引擎配置应被清理").toBe(false)
      const h = await (await fetch(s2.base + "/api/health")).json() as Record<string, unknown>
      expect(h.model, "删空后 config.model 应清空").toBe("")
      const home1 = await (await fetch(s2.base + "/")).text()
      expect(home1, "删空后首页应回引导页").toContain("首次配置")
      expect(home1, "删空后首页不该是主页").not.toContain('id="chat"')
      // 没配置且 CLI 底座未就绪:发任务应 400(而不是放行去跑)
      const task = await post(s2, "/api/task", { text: "删空后不该能发任务", mode: "build" })
      expect(task.status, "删空后 /api/task 应 400").toBe(400)
    } finally {
      await s2.stop()
    }
  }, 90000)
})
