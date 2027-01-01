import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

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

async function startStudio(extraConfig: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wbstudio-proj-"))
  let child: ReturnType<typeof spawn> | null = null
  let buf = ""
  const cleanupDir = () => { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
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

    const port = await freePort()
    writeFileSync(join(dir, "wb-studio.config.json"), JSON.stringify({
      port,
      engineMode: "cli",
      engineCmd: [],
      openBrowser: false,
      openMode: "browser",
      workspace: "./workspace",
      timeoutSec: 120,
      ...extraConfig,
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
    const deadline = Date.now() + 25_000
    let ready = false
    for (;;) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw new Error("实例启动即退出:\n" + buf.slice(-2000))
      }
      try {
        const r = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1200) })
        if (r.ok) { ready = true; break }
      } catch {}
      if (Date.now() > deadline) break
      await new Promise((r) => setTimeout(r, 150))
    }
    if (!ready) throw new Error("实例启动超时:\n" + buf.slice(-2000))

    const token = readFileSync(join(dir, "runtime", "studio-token.txt"), "utf8").trim()
    return {
      dir,
      base,
      token,
      stop: async () => {
        if (child && child.exitCode === null) {
          try { child.kill() } catch {}
          await waitExit(child)
        }
        cleanupDir()
      },
    }
  } catch (e) {
    if (child && child.exitCode === null) {
      try { child.kill() } catch {}
      await waitExit(child)
    }
    cleanupDir()
    throw e
  }
}

describe("wb-studio /api/projects* 与沙箱外部插件联动", () => {
  test("缺 token 返回 403;link → projects/targets 可见 → 外部沙箱模式拒绝自动复制 → unlink 不删磁盘文件", async () => {
    const st = await startStudio()
    const extRoot = mkdtempSync(join(tmpdir(), "neko-ext-e2e-"))
    const extDir = join(extRoot, "demo_wip")
    mkdirSync(extDir, { recursive: true })
    writeFileSync(join(extDir, "plugin.toml"), `[plugin]\nid = "demo_wip"\nname = "半成品演示"\nversion = "0.1.0"\n\n[plugin_runtime]\nauto_start = true\n`, "utf8")
    writeFileSync(join(extDir, "__init__.py"), `@plugin_entry(id="ping")\ndef ping(): pass\n`, "utf8")

    try {
      const headers = { "content-type": "application/json", "x-wb-token": st.token }

      // 1. 缺 token 的所有写接口(含 pick-dir)一律 403
      for (const path of ["/api/projects/link", "/api/projects/unlink", "/api/projects/pick-dir", "/api/projects/check"]) {
        const r = await fetch(st.base + path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        })
        expect(r.status, `${path} 缺 token 应回 403`).toBe(403)
      }

      // 2. 关联外部目录
      const linkRes = await fetch(st.base + "/api/projects/link", {
        method: "POST",
        headers,
        body: JSON.stringify({ dir: extDir }),
      })
      expect(linkRes.status).toBe(200)
      const linkJson = await linkRes.json() as any
      expect(linkJson.ok).toBe(true)
      expect(linkJson.item.slug).toBe("demo_wip")

      // 3. GET /api/projects 与 GET /api/sandbox/targets 都能看到 ext:demo_wip
      const projJson = await (await fetch(st.base + "/api/projects")).json() as any
      expect(projJson.ok).toBe(true)
      expect(projJson.linked.some((x: any) => x.ref === "ext:demo_wip" && x.id === "demo_wip")).toBe(true)

      const tgJson = await (await fetch(st.base + "/api/sandbox/targets")).json() as any
      expect(tgJson.ok).toBe(true)
      const extTarget = tgJson.items.find((x: any) => x.ref === "ext:demo_wip")
      expect(extTarget).toBeTruthy()
      expect(extTarget.source).toBe("linked")
      expect(extTarget.entries.some((e: any) => e.id === "ping")).toBe(true)
      expect(extTarget.addCmd).toContain("plugin-add")

      // 4. POST /api/projects/check 拒绝原始路径与未登记 slug
      const badCheck = await fetch(st.base + "/api/projects/check", {
        method: "POST",
        headers,
        body: JSON.stringify({ ref: extDir }),
      })
      expect(badCheck.status).toBe(400)
      const missingCheck = await fetch(st.base + "/api/projects/check", {
        method: "POST",
        headers,
        body: JSON.stringify({ ref: "ext:no_such_slug" }),
      })
      expect(missingCheck.status).toBe(400)

      // 5. 外部沙箱模式(mode === "external"):不列出 ext: 也不自动 plugin-add
      const sbDir = join(st.dir, "runtime", "sandbox")
      mkdirSync(sbDir, { recursive: true })
      writeFileSync(join(sbDir, "config.json"), JSON.stringify({ mode: "external", repo: join(extRoot, "fake_neko") }), "utf8")

      const tgExtMode = await (await fetch(st.base + "/api/sandbox/targets")).json() as any
      expect(tgExtMode.external).toBe(true)
      expect(tgExtMode.items.some((x: any) => x.ref === "ext:demo_wip")).toBe(false)

      const runExtMode = await fetch(st.base + "/api/sandbox/run", {
        method: "POST",
        headers,
        body: JSON.stringify({ pluginRef: "ext:demo_wip", entry: "ping" }),
      })
      expect(runExtMode.status).toBe(400)
      const runExtJson = await runExtMode.json() as any
      expect(runExtJson.error).toContain("外部模式")

      // 6. 取消关联:从列表移除,但磁盘上的原插件目录完全保留
      const unlinkRes = await fetch(st.base + "/api/projects/unlink", {
        method: "POST",
        headers,
        body: JSON.stringify({ slug: "demo_wip" }),
      })
      expect(unlinkRes.status).toBe(200)
      expect(existsSync(join(extDir, "plugin.toml"))).toBe(true)
      expect(existsSync(join(extDir, "__init__.py"))).toBe(true)

      const projAfter = await (await fetch(st.base + "/api/projects")).json() as any
      expect(projAfter.linked).toEqual([])
    } finally {
      await st.stop()
      try { rmSync(extRoot, { recursive: true, force: true }) } catch {}
    }
  }, 45_000)

  // 同一平台也可能挂载不同大小写规则的卷,按测试目录的实际行为判断。
  const caseSensitive = (() => {
    const tmp = mkdtempSync(join(tmpdir(), "neko-case-probe-"))
    try {
      writeFileSync(join(tmp, "demo"), "")
      return !existsSync(join(tmp, "DEMO"))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })()

  test.skipIf(caseSensitive || !["win32", "darwin"].includes(process.platform))(
    "产物名大小写不一致时,列表和下载附件保留磁盘上的真实文件名", async () => {
      const st = await startStudio()
      const root = mkdtempSync(join(tmpdir(), "neko-artifact-case-"))
      const dir = join(root, "folder")
      try {
        mkdirSync(join(dir, "dist"), { recursive: true })
        writeFileSync(join(dir, "plugin.toml"), '[plugin]\nid = "demo"\n')
        writeFileSync(join(root, "Folder.neko-plugin"), "sibling")
        writeFileSync(join(dir, "dist", "DEMO.neko-plugin"), "dist")
        const link = await fetch(st.base + "/api/projects/link", {
          method: "POST", headers: { "content-type": "application/json", "x-wb-token": st.token },
          body: JSON.stringify({ dir }),
        })
        expect(link.status).toBe(200)
        const { linked } = await (await fetch(st.base + "/api/projects")).json() as any
        const { linkId, artifacts } = linked[0]
        expect(artifacts.map((f: { name: string }) => f.name)).toEqual(["Folder.neko-plugin", "DEMO.neko-plugin"])
        for (const { which, name } of artifacts) {
          const res = await fetch(st.base + "/api/projects/artifact?linkId=" + linkId + "&which=" + which)
          expect(res.status).toBe(200)
          expect(res.headers.get("content-disposition")).toContain(name)
          expect(await res.text()).toBe(which)
        }
      } finally {
        await st.stop()
        rmSync(root, { recursive: true, force: true })
      }
    }, 45_000,
  )

  test("产物下载只认当前 linkId 和两个固定位置,不接受路径或文件名", async () => {
    const st = await startStudio()
    const root = mkdtempSync(join(tmpdir(), "neko-artifact-"))
    const dir = join(root, "插件目录")
    const headers = { "content-type": "application/json", "x-wb-token": st.token }
    const post = (action: string, data: object) => fetch(st.base + "/api/projects/" + action, {
      method: "POST", headers, body: JSON.stringify(data),
    })
    const download = (id: string, which = "sibling") =>
      fetch(st.base + "/api/projects/artifact?linkId=" + id + "&which=" + which)
    try {
      mkdirSync(join(dir, "dist"), { recursive: true })
      writeFileSync(join(dir, "plugin.toml"), '[plugin]\nid = "demo"\n')
      const { item } = await (await post("link", { dir })).json() as any
      const id = item.linkId
      expect((await download(id)).status).toBe(404)
      expect((await download(id, "other")).status).toBe(400)
      expect((await download(item.slug)).status).toBe(400)
      expect((await download(id, "dist&path=x")).status).toBe(400)
      expect((await download(id, "dist&which=sibling")).status).toBe(400)
      writeFileSync(join(root, "插件目录.neko-plugin"), "one")
      writeFileSync(join(dir, "dist", "demo.neko-plugin"), "second")
      const list = await (await fetch(st.base + "/api/projects")).json() as any
      expect(list.linked[0].artifacts).toEqual([
        { which: "sibling", name: "插件目录.neko-plugin", size: 3, mtime: expect.any(String) },
        { which: "dist", name: "demo.neko-plugin", size: 6, mtime: expect.any(String) },
      ])
      for (const file of list.linked[0].artifacts) {
        const res = await download(id, file.which)
        expect(res.status).toBe(200)
        expect(res.headers.get("content-disposition")).toContain(encodeURIComponent(file.name))
        expect(await res.text()).toBe(file.which === "dist" ? "second" : "one")
      }
      expect((await download("lnk_unknown123")).status).toBe(404)
      expect((await post("unlink", { slug: item.slug })).status).toBe(200)
      expect((await download(id)).status).toBe(404)
      const again = await (await post("link", { dir })).json() as any
      expect(again.item.slug).toBe(item.slug)
      expect((await download(id)).status).toBe(404)
      expect(await (await download(again.item.linkId)).text()).toBe("one")
    } finally {
      await st.stop()
      rmSync(root, { recursive: true, force: true })
    }
  }, 45_000)

  test("slug 复用端到端:关联 A → 存预设 → 解绑 → 关联同名 B,预设与 linkId 不串(且不删旧预设)", async () => {
    const st = await startStudio()
    const extRoot = mkdtempSync(join(tmpdir(), "neko-slug-reuse-"))
    const dirA = join(extRoot, "a", "demo_same")
    const dirB = join(extRoot, "b", "demo_same")
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    writeFileSync(join(dirA, "plugin.toml"), `[plugin]\nid = "demo_same"\nname = "项目A"\nversion = "0.1.0"\n\n[plugin_runtime]\nauto_start = true\n`, "utf8")
    writeFileSync(join(dirB, "plugin.toml"), `[plugin]\nid = "demo_same"\nname = "项目B"\nversion = "0.2.0"\n\n[plugin_runtime]\nauto_start = true\n`, "utf8")

    try {
      const headers = { "content-type": "application/json", "x-wb-token": st.token }

      // 1. 关联 A 并保存一套参数预设
      const rA = await (await fetch(st.base + "/api/projects/link", { method: "POST", headers, body: JSON.stringify({ dir: dirA }) })).json() as any
      expect(rA.ok).toBe(true)
      expect(rA.item.slug).toBe("demo_same")
      expect(rA.item.linkId).toMatch(/^lnk_/)

      const saveA = await fetch(st.base + "/api/sandbox/presets", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "save", pluginRef: "ext:demo_same", pluginId: "demo_same", entry: "ping", name: "A 的参数", argsText: '{"from":"A"}' }),
      })
      expect(saveA.status).toBe(200)
      const listA = await (await fetch(st.base + "/api/sandbox/presets?pluginRef=ext:demo_same&entry=ping", { headers })).json() as any
      expect(listA.items.length).toBe(1)
      expect(listA.items[0].name).toBe("A 的参数")

      // 2. 解绑 A 并关联同名目录 B
      expect((await fetch(st.base + "/api/projects/unlink", { method: "POST", headers, body: JSON.stringify({ slug: "demo_same" }) })).status).toBe(200)
      const rB = await (await fetch(st.base + "/api/projects/link", { method: "POST", headers, body: JSON.stringify({ dir: dirB }) })).json() as any
      expect(rB.ok).toBe(true)
      expect(rB.item.slug).toBe("demo_same")
      expect(rB.item.linkId).not.toBe(rA.item.linkId)

      // 3. B 查预设为空(不串出 A 的参数),但磁盘上 A 的旧预设并未被删除
      const listB = await (await fetch(st.base + "/api/sandbox/presets?pluginRef=ext:demo_same&entry=ping", { headers })).json() as any
      expect(listB.ok).toBe(true)
      expect(listB.items).toEqual([])
      const rawPresets = readFileSync(join(st.dir, "runtime", "sandbox-presets.json"), "utf8")
      expect(rawPresets).toContain(`"ext:${rA.item.linkId}"`)

      // 4. 把 B 的 plugin.toml id 改为非法值 demo-v2:/api/projects 仍显示并标 validId=false,/api/sandbox/targets 不列为可运行目标
      writeFileSync(join(dirB, "plugin.toml"), `[plugin]\nid = "demo-v2"\nname = "项目B"\nversion = "0.2.0"\n`, "utf8")
      const projBad = await (await fetch(st.base + "/api/projects")).json() as any
      expect(projBad.linked[0].validId).toBe(false)
      const tgBad = await (await fetch(st.base + "/api/sandbox/targets")).json() as any
      expect(tgBad.items.some((x: any) => x.ref === "ext:demo_same")).toBe(false)
    } finally {
      await st.stop()
      try { rmSync(extRoot, { recursive: true, force: true }) } catch {}
    }
  }, 45_000)

  test("slug 与 linkId 字符空间隔离:lnk_ 形态的旧 slug 映射到 ext:<linkId>;新关联避开 linkId 形态;未登记 ext:lnk_* 被拒绝", async () => {
    const st = await startStudio()
    const extRoot = mkdtempSync(join(tmpdir(), "neko-lnk-e2e-"))
    const dirA = join(extRoot, "a", "lnk_12345678")
    const dirB = join(extRoot, "b", "lnk_12345678")
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    writeFileSync(join(dirA, "plugin.toml"), `[plugin]\nid = "demo_lnk"\nname = "旧项目"\nversion = "0.1.0"\n`, "utf8")
    writeFileSync(join(dirB, "plugin.toml"), `[plugin]\nid = "demo_lnk"\nname = "新项目"\nversion = "0.2.0"\n`, "utf8")

    try {
      const headers = { "content-type": "application/json", "x-wb-token": st.token }
      const legacySlug = "lnk_12345678"
      const legacyLinkId = "lnk_AAAAAAAA"
      // 1. 旧版本留下的清单条目:slug 恰好长成 linkId 形态
      writeFileSync(join(st.dir, "runtime", "projects.json"), JSON.stringify({
        version: 1,
        items: [{ slug: legacySlug, linkId: legacyLinkId, dir: dirA, addedAt: new Date().toISOString() }],
      }, null, 2) + "\n", "utf8")

      // 2. 保存预设:按 slug 精确查表映射到 ext:<linkId>,不再把 lnk_12345678 当 linkId 原样透传
      const saveA = await fetch(st.base + "/api/sandbox/presets", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "save", pluginRef: `ext:${legacySlug}`, pluginId: "demo_lnk", entry: "ping", name: "A 的参数", argsText: '{"from":"A"}' }),
      })
      expect(saveA.status).toBe(200)
      const rawA = readFileSync(join(st.dir, "runtime", "sandbox-presets.json"), "utf8")
      expect(rawA).toContain(`"ext:${legacyLinkId}"`)
      expect(rawA).not.toContain(`"ext:${legacySlug}"`)

      // 3. 解绑旧条目并关联同名新目录 B:新 slug 避开 lnk_ 形态;B 查不到 A 的预设(旧 slug 与旧 linkId 都不再通过校验)
      expect((await fetch(st.base + "/api/projects/unlink", { method: "POST", headers, body: JSON.stringify({ slug: legacySlug }) })).status).toBe(200)
      const rB = await (await fetch(st.base + "/api/projects/link", { method: "POST", headers, body: JSON.stringify({ dir: dirB }) })).json() as any
      expect(rB.ok).toBe(true)
      expect(rB.item.slug).not.toBe(legacySlug)
      expect(rB.item.slug).not.toMatch(/^lnk_[A-Za-z0-9_-]{8,32}$/)
      expect(rB.item.linkId).toMatch(/^lnk_/)

      const listB = await (await fetch(st.base + `/api/sandbox/presets?pluginRef=ext:${legacySlug}&entry=ping`, { headers })).json() as any
      expect(listB.ok).toBe(true)
      expect(listB.items).toEqual([])
      const listOldLink = await (await fetch(st.base + `/api/sandbox/presets?pluginRef=ext:${legacyLinkId}&entry=ping`, { headers })).json() as any
      expect(listOldLink.ok).toBe(true)
      expect(listOldLink.items).toEqual([])

      // 4. 未登记的 ext:lnk_* 不能存预设(400),查询也只回空列表
      const saveForged = await fetch(st.base + "/api/sandbox/presets", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "save", pluginRef: "ext:lnk_zzzzzzzz", pluginId: "demo_lnk", entry: "ping", name: "伪造", argsText: "{}" }),
      })
      expect(saveForged.status).toBe(400)
      const listForged = await (await fetch(st.base + "/api/sandbox/presets?pluginRef=ext:lnk_zzzzzzzz&entry=ping", { headers })).json() as any
      expect(listForged.ok).toBe(true)
      expect(listForged.items).toEqual([])

      // 5. 按当前 slug 正常保存/列出,存储键是新 linkId;磁盘上 A 的旧预设未被删
      const saveB = await fetch(st.base + "/api/sandbox/presets", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "save", pluginRef: `ext:${rB.item.slug}`, pluginId: "demo_lnk", entry: "ping", name: "B 的参数", argsText: '{"from":"B"}' }),
      })
      expect(saveB.status).toBe(200)
      const listB2 = await (await fetch(st.base + `/api/sandbox/presets?pluginRef=ext:${rB.item.slug}&entry=ping`, { headers })).json() as any
      expect(listB2.items.map((x: any) => x.name)).toEqual(["B 的参数"])
      const rawAfterB = readFileSync(join(st.dir, "runtime", "sandbox-presets.json"), "utf8")
      expect(rawAfterB).toContain(`"ext:${legacyLinkId}"`)
      expect(rawAfterB).toContain(`"ext:${rB.item.linkId}"`)
    } finally {
      await st.stop()
      try { rmSync(extRoot, { recursive: true, force: true }) } catch {}
    }
  }, 45_000)

  test("POST /api/projects/check 200 正例:对已关联项目执行只读体检并解析 issue(带 hint)", async () => {
    // 假 N.E.K.O 源码树 + 假 cli.py(bun 把 .py 当 JS 跑,和 sandbox-runner 测试同一手法);
    // 通过配置把 nekoRepo 指到假源码树、sandboxPython 指到当前运行时,不起真的 Python/宿主。
    const fakeRoot = mkdtempSync(join(tmpdir(), "neko-check-e2e-"))
    const repo = join(fakeRoot, "N.E.K.O")
    mkdirSync(join(repo, "plugin", "neko_plugin_cli"), { recursive: true })
    writeFileSync(join(repo, "plugin", "neko_plugin_cli", "cli.py"), [
      "const args = process.argv.slice(2)",
      "if (args[0] !== 'check') process.exit(9)",
      "process.stdout.write('[FAIL] demo_wip: check found 1 error(s), 1 warning(s)\\n  [ERROR] [plugin].version must be a non-empty string\\n  [WARNING] .vscode/settings.json is missing\\n')",
      "process.exitCode = 1",
    ].join("\n") + "\n", "utf8")
    const extRoot = mkdtempSync(join(tmpdir(), "neko-check-ext-"))
    const extDir = join(extRoot, "demo_wip")
    mkdirSync(extDir, { recursive: true })
    writeFileSync(join(extDir, "plugin.toml"), `[plugin]\nid = "demo_wip"\nname = "体检演示"\nversion = "0.1.0"\n`, "utf8")

    const st = await startStudio({ nekoRepo: repo, sandboxPython: process.execPath })
    try {
      const headers = { "content-type": "application/json", "x-wb-token": st.token }
      const linkRes = await fetch(st.base + "/api/projects/link", { method: "POST", headers, body: JSON.stringify({ dir: extDir }) })
      expect(linkRes.status).toBe(200)

      const checkRes = await fetch(st.base + "/api/projects/check", {
        method: "POST",
        headers,
        body: JSON.stringify({ ref: "ext:demo_wip" }),
      })
      expect(checkRes.status).toBe(200)
      const j = await checkRes.json() as any
      expect(j.ok).toBe(true)
      expect(j.passed).toBe(false)
      expect(j.exitCode).toBe(1)
      expect(j.ref).toBe("ext:demo_wip")
      expect(j.dir).toBe(extDir)
      const err = j.issues.find((i: any) => i.severity === "error")
      expect(err.message).toContain("[plugin].version")
      expect(err.hint).toContain("version")
      expect(j.issues.some((i: any) => i.severity === "warning")).toBe(true)
      expect(j.errors).toBe(1)
      expect(j.warnings).toBe(1)
    } finally {
      await st.stop()
      try { rmSync(fakeRoot, { recursive: true, force: true }) } catch {}
      try { rmSync(extRoot, { recursive: true, force: true }) } catch {}
    }
  }, 45_000)
})
