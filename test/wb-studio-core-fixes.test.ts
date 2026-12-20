import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer as createTcpServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// 核心服务修复回归(K01 / K13 / K19):
//   · K01 /api/download:目标是 .neko-plugin 目录时,旧实现 existsSync 通过后 createReadStream 抛 EISDIR 未捕获异常,进程直接退出
//   · K13 /api/sandbox/targets:旧实现 statSync 跟随 junction 且无 visited/目录上限,链接回环或大 venv 会把单线程工坊卡住
//   · K19 thinkingLevel:旧实现 loadUserSettings 没读回 settings.json 的 thinkingLevel,重启回退 auto、引擎配置写错档位
//
// 起实例惯例照抄 wb-studio-setup.test.ts:临时目录 + 随机端口 + engineMode "cli"(engineCmd 留空,不拉引擎、cliEngineReady()=false),
// 可选在启动前把 apis.json / settings.json / projects.json 与工作区文件摆好(token 落在 <临时目录>/runtime/studio-token.txt)。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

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

type SeedOpts = {
  apis?: unknown
  settings?: unknown
  projects?: unknown
  prepareWorkspace?: (wsDir: string) => void
  prepareRuntime?: (runtimeDir: string) => void
}

async function startStudio(opts: SeedOpts = {}): Promise<Studio> {
  const dir = mkdtempSync(join(tmpdir(), "wbstudio-core-"))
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
    const wsDir = join(dir, "workspace")
    const rtDir = join(dir, "runtime")
    mkdirSync(wsDir, { recursive: true })
    mkdirSync(rtDir, { recursive: true })
    if (opts.apis !== undefined) writeFileSync(join(rtDir, "apis.json"), JSON.stringify(opts.apis, null, 2) + "\n", "utf8")
    if (opts.settings !== undefined) writeFileSync(join(rtDir, "settings.json"), JSON.stringify(opts.settings, null, 2) + "\n", "utf8")
    if (opts.projects !== undefined) writeFileSync(join(rtDir, "projects.json"), JSON.stringify(opts.projects, null, 2) + "\n", "utf8")
    if (opts.prepareWorkspace) opts.prepareWorkspace(wsDir)
    if (opts.prepareRuntime) opts.prepareRuntime(rtDir)

    const port = await freePort()
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port,
      engineMode: "cli",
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

    const token = readFileSync(join(rtDir, "studio-token.txt"), "utf8").trim()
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

/** 建一个目录链接(Windows 用 junction,免管理员权限;别的平台用目录 symlink,建不了就跳过)。 */
function linkDir(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir")
    return true
  } catch {
    return false
  }
}

const API_SINGLE = {
  enabledId: "api_a",
  items: [
    {
      id: "api_a", name: "主力号", baseURL: "https://api-a.test/v1", apiKey: "sk-aaa1111",
      modelID: "model-a1", models: ["model-a1", "model-a2"], protocol: "openai",
    },
  ],
}

describe("wb-studio 核心服务修复回归", () => {
  test("K01 /api/download:目录目标 404 且进程不崩;正常文件照常下载;缺文件/坏后缀照旧拒绝", async () => {
    const s = await startStudio({
      prepareWorkspace: (ws) => {
        // 目录名以 .neko-plugin 结尾(旧实现 existsSync 通过 → createReadStream 抛 EISDIR → 进程退出)
        mkdirSync(join(ws, "x.neko-plugin"), { recursive: true })
        writeFileSync(join(ws, "ok.neko-plugin"), "PK-demo-payload\n", "utf8")
        // 指向目录的链接同样应被 statSync().isFile() 拦下
        linkDir(join(ws, "x.neko-plugin"), join(ws, "link.neko-plugin"))
      },
    })
    try {
      const rDir = await fetch(s.base + "/api/download?f=x.neko-plugin")
      expect(rDir.status, "目录目标应 404(不是 200/崩溃)").toBe(404)
      const h1 = await fetch(s.base + "/api/health")
      expect(h1.status, "下载目录之后进程应仍存活").toBe(200)

      if (existsSync(join(s.dir, "workspace", "link.neko-plugin"))) {
        const rLink = await fetch(s.base + "/api/download?f=link.neko-plugin")
        expect(rLink.status, "指向目录的链接也应 404").toBe(404)
      }

      const rOk = await fetch(s.base + "/api/download?f=ok.neko-plugin")
      expect(rOk.status).toBe(200)
      expect(await rOk.text(), "正常文件内容应原样下载").toBe("PK-demo-payload\n")
      expect(rOk.headers.get("content-type") || "").toContain("application/octet-stream")

      const rMissing = await fetch(s.base + "/api/download?f=missing.neko-plugin")
      expect(rMissing.status, "不存在的文件应 404").toBe(404)
      const rBad = await fetch(s.base + "/api/download?f=evil.txt")
      expect(rBad.status, "非插件后缀应 400").toBe(400)

      const h2 = await fetch(s.base + "/api/health")
      expect(h2.status, "整轮之后进程应仍存活").toBe(200)
    } finally {
      await s.stop()
    }
  }, 60000)

  test("K13 /api/sandbox/targets:junction 回环只扫一次、venv 跳过、工作区与已关联外部目录的入口都正确", async () => {
    const extDir = mkdtempSync(join(tmpdir(), "wbstudio-ext-"))
    const s = await startStudio({
      prepareWorkspace: (ws) => {
        const demo = join(ws, "demo")
        mkdirSync(join(demo, "sub"), { recursive: true })
        writeFileSync(join(demo, "plugin.toml"), '[plugin]\nid = "demo"\nname = "示例插件"\nversion = "1.0.0"\n', "utf8")
        writeFileSync(join(demo, "__init__.py"), '@plugin_entry("demo.echo")\ndef echo():\n    pass\n', "utf8")
        writeFileSync(join(demo, "sub", "helper.py"), '@plugin_entry("demo.helper")\n', "utf8")
        // 常见虚拟环境目录(venv,旧跳过表里只有 .venv)里的 .py 不该被扫到
        mkdirSync(join(demo, "venv", "lib", "site-packages"), { recursive: true })
        writeFileSync(join(demo, "venv", "lib", "site-packages", "noise.py"), '@plugin_entry("venv.noise")\n', "utf8")
        // 指回插件自身的链接环(旧实现 statSync 跟随 + 无 visited → 反复递归遍历)
        linkDir(demo, join(demo, "loop"))
      },
      prepareRuntime: (rt) => {
        // 已关联的外部目录走同一个扫描:同样放 venv 与 junction 回环
        mkdirSync(extDir, { recursive: true })
        writeFileSync(join(extDir, "plugin.toml"), '[plugin]\nid = "extdemo"\nname = "外部插件"\nversion = "2.0.0"\n', "utf8")
        writeFileSync(join(extDir, "__init__.py"), '@plugin_entry("ext.entry")\n', "utf8")
        mkdirSync(join(extDir, "venv"), { recursive: true })
        writeFileSync(join(extDir, "venv", "noise.py"), '@plugin_entry("ext.venv.noise")\n', "utf8")
        linkDir(extDir, join(extDir, "loop"))
        writeFileSync(join(rt, "projects.json"), JSON.stringify({
          version: 1,
          items: [{ slug: "extdemo", dir: extDir, addedAt: new Date().toISOString() }],
        }, null, 2) + "\n", "utf8")
      },
    })
    try {
      const t0 = Date.now()
      const r = await fetch(s.base + "/api/sandbox/targets")
      const elapsed = Date.now() - t0
      expect(r.status).toBe(200)
      const j = await r.json() as { ok: boolean; items: Array<Record<string, unknown>> }
      expect(j.ok).toBe(true)

      const wsItem = j.items.find((x) => x.ref === "ws:demo")
      expect(wsItem, "工作区插件应在清单里").toBeTruthy()
      expect(wsItem!.entries, "只扫到真实入口:venv 被跳过、junction 回环不重复扫").toEqual([
        { id: "demo.echo", file: "__init__.py" },
        { id: "demo.helper", file: "sub/helper.py" },
      ])

      const extItem = j.items.find((x) => x.ref === "ext:extdemo")
      expect(extItem, "已关联的外部目录应在清单里").toBeTruthy()
      expect(extItem!.entries, "外部目录的 venv 与回环同样被挡住").toEqual([
        { id: "ext.entry", file: "__init__.py" },
      ])

      // 旧实现在回环上会反复遍历(或被大目录拖死);带 visited/目录上限后应很快返回
      expect(elapsed, "targets 扫描不应被 junction 回环拖慢").toBeLessThan(10000)

      // 再请求一次仍稳定
      const r2 = await fetch(s.base + "/api/sandbox/targets")
      expect(r2.status).toBe(200)
      const j2 = await r2.json() as { ok: boolean; items: Array<Record<string, unknown>> }
      expect((j2.items.find((x) => x.ref === "ws:demo") as Record<string, unknown>).entries).toEqual(wsItem!.entries)
    } finally {
      await s.stop()
      try { rmSync(extDir, { recursive: true, force: true }) } catch {}
    }
  }, 60000)

  test("K19 启动时读回 settings.json 的 thinkingLevel(非法值回退 auto),引擎配置同步", async () => {
    const s1 = await startStudio({ apis: API_SINGLE, settings: { thinkingLevel: "high" } })
    try {
      const cfgPath = join(s1.dir, "runtime", "config", "opencode", "opencode.json")
      expect(existsSync(cfgPath), "启动时 applyEnabledApi 应写出引擎配置").toBe(true)
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
        provider: { custom: { models: Record<string, { options?: { reasoningEffort?: string } }> } }
      }
      expect(
        cfg.provider.custom.models["model-a1"]?.options?.reasoningEffort,
        "启动时引擎配置应使用 settings.json 里持久化的 thinkingLevel",
      ).toBe("high")

      const g = await (await fetch(s1.base + "/api/think")).json() as Record<string, unknown>
      expect(g.level, "GET /api/think 应返回持久档位").toBe("high")

      // POST 改档位:settings.json 与引擎配置同步更新(既有行为)
      const p = await fetch(s1.base + "/api/think", {
        method: "POST",
        headers: { "content-type": "application/json", "x-wb-token": s1.token },
        body: JSON.stringify({ level: "low" }),
      })
      expect(p.status).toBe(200)
      const saved = JSON.parse(readFileSync(join(s1.dir, "runtime", "settings.json"), "utf8")) as { thinkingLevel?: string }
      expect(saved.thinkingLevel).toBe("low")
      const cfg2 = JSON.parse(readFileSync(cfgPath, "utf8")) as typeof cfg
      expect(cfg2.provider.custom.models["model-a1"]?.options?.reasoningEffort).toBe("low")
    } finally {
      await s1.stop()
    }

    // 非法值回退 auto:不应带任何 reasoningEffort
    const s2 = await startStudio({ apis: API_SINGLE, settings: { thinkingLevel: "turbo" } })
    try {
      const g2 = await (await fetch(s2.base + "/api/think")).json() as Record<string, unknown>
      expect(g2.level, "settings 里非法档位应回退 auto").toBe("auto")
      const cfgPath2 = join(s2.dir, "runtime", "config", "opencode", "opencode.json")
      const cfg3 = JSON.parse(readFileSync(cfgPath2, "utf8")) as {
        provider: { custom: { models: Record<string, { options?: { reasoningEffort?: string } }> } }
      }
      expect(cfg3.provider.custom.models["model-a1"]?.options, "auto 档不该写 reasoningEffort").toBeUndefined()
    } finally {
      await s2.stop()
    }
  }, 60000)
})
