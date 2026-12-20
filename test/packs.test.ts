import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { assertValidPackTemplate, loadPacks, renderProject, renderTemplate, scaffoldAndVerify } from "../src/index"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PACKS_DIR = join(ROOT, "packs")
const VARS = { PLUGIN_ID: "demo", PLUGIN_NAME: "演示", CLASS_NAME: "Demo" }

describe("packs registry", () => {
  test("neko-plugin pack loads with 3 templates", async () => {
    const packs = await loadPacks()
    const neko = packs.find((p) => p.meta.id === "neko-plugin")
    expect(neko).toBeDefined()
    expect(neko!.templates.sort()).toEqual(["hello_world", "notes", "reminder"])
    // 规则编号唯一来源:rules.json(数量与连续性由 test/docs-consistency.test.ts 校验)
    expect((neko!.rules.x_hard_rules as string[]).length).toBe(18)
    expect((neko!.rules.x_workflow_rules as string[]).length).toBe(3)
  })

  test("hello_world template renders placeholders", async () => {
    const files = await renderTemplate("neko-plugin", "hello_world", {
      PLUGIN_ID: "demo_cat",
      PLUGIN_NAME: "演示猫",
      CLASS_NAME: "DemoCat",
    })
    expect(files["plugin.toml"]).toContain('id = "demo_cat"')
    expect(files["plugin.toml"]).toContain('type = "plugin"')
    expect(files["plugin.toml"]).toContain("DemoCatPlugin")
    expect(files["pyproject.toml"]).toContain('name = "demo_cat"')
    expect(files["__init__.py"]).toContain("class DemoCatPlugin(NekoPluginBase)")
    expect(files["__init__.py"]).toContain('return Ok(')
  })

  test("all templates are async + Ok-returning (R3 spot check)", async () => {
    for (const t of ["hello_world", "reminder", "notes"]) {
      const files = await renderTemplate("neko-plugin", t, {
        PLUGIN_ID: "x",
        PLUGIN_NAME: "X",
        CLASS_NAME: "X",
      })
      const py = files["__init__.py"]
      expect(py).toContain("async def")
      expect(py).toContain("Ok(")
      expect(py).not.toMatch(/plugin\._types\.result|plugin\.sdk\.extension/)
      expect(files["tests/test_smoke.py"]).not.toContain("pytest.mark.asyncio")
    }
  })

  test("every generated project embeds anti-forgetting rules (AGENTS.md + SKILL.md)", async () => {
    const files = await renderProject("neko-plugin", "hello_world", {
      PLUGIN_ID: "demo",
      PLUGIN_NAME: "演示",
      CLASS_NAME: "Demo",
    })
    expect(files["AGENTS.md"]).toContain("自主闭环")
    expect(files["AGENTS.md"]).toContain("R1")
    expect(files[".opencode/skill/neko-plugin-dev/SKILL.md"]).toContain("plugin.toml")
    expect(files[".opencode/skill/neko-plugin-dev/SKILL.md"]).toContain("已移除 API")
  })
})

describe("packId / template 白名单校验(拒绝越界读取 packs 之外的文件)", () => {
  test("renderTemplate / renderProject:../ 路径、分隔符、不存在的名字一律拒绝", async () => {
    const badPacks = ["..", "../neko-plugin-dev", "neko-plugin/../neko-plugin-dev", "..\\neko-plugin-dev", "/etc", "neko-plugin/..", ".", ""]
    for (const p of badPacks) {
      await expect(renderTemplate(p, "reminder", VARS), `packId=${JSON.stringify(p)}`).rejects.toThrow(/packId 不合法/)
      await expect(renderProject(p, "reminder", VARS), `packId=${JSON.stringify(p)}`).rejects.toThrow(/packId 不合法/)
    }
    const badTemplates = ["..", "../reminder", "reminder/../notes", "..\\notes", "hello_world/..", "not_a_template", "reminder/", ""]
    for (const t of badTemplates) {
      await expect(renderTemplate("neko-plugin", t, VARS), `template=${JSON.stringify(t)}`).rejects.toThrow(/template 不合法/)
      await expect(renderProject("neko-plugin", t, VARS), `template=${JSON.stringify(t)}`).rejects.toThrow(/template 不合法/)
    }
  })

  test("非字符串参数同样拒绝", async () => {
    await expect(assertValidPackTemplate(null as any, "reminder")).rejects.toThrow(/packId 不合法/)
    await expect(assertValidPackTemplate(["neko-plugin"] as any, "reminder")).rejects.toThrow(/packId 不合法/)
    await expect(assertValidPackTemplate("neko-plugin", ["reminder"] as any)).rejects.toThrow(/template 不合法/)
    await expect(assertValidPackTemplate("neko-plugin", "reminder")).resolves.toMatchObject({ meta: { id: "neko-plugin" } })
  })

  test("仓库外的哨兵目录:旧实现会读到 packs 外的 secret.txt,现在被拦在路径拼接之前且不落盘", async () => {
    const sentinel = mkdtempSync(join(tmpdir(), "wb-packs-sentinel-"))
    try {
      mkdirSync(join(sentinel, "templates", "pwn"), { recursive: true })
      writeFileSync(join(sentinel, "templates", "pwn", "secret.txt"), "TOP-SECRET", "utf8")
      mkdirSync(join(sentinel, "skill", "evil"), { recursive: true })
      writeFileSync(join(sentinel, "skill", "evil", "secret.txt"), "TOP-SECRET", "utf8")
      const relPack = relative(PACKS_DIR, sentinel)
      const relTpl = relative(join(PACKS_DIR, "neko-plugin", "templates"), join(sentinel, "templates", "pwn"))
      const opts = { targetDir: join(sentinel, "out"), nekoRepoRoot: sentinel }
      // 同一盘符/根目录下才能用相对路径做越界;跨盘时旧写法也拼不进,跳过该分支
      if (!isAbsolute(relPack)) {
        await expect(renderProject(relPack, "pwn", VARS)).rejects.toThrow(/packId 不合法/)
        await expect(scaffoldAndVerify(relPack, "pwn", VARS, opts)).rejects.toThrow(/packId 不合法/)
      }
      if (!isAbsolute(relTpl)) {
        await expect(renderProject("neko-plugin", relTpl, VARS)).rejects.toThrow(/template 不合法/)
        await expect(scaffoldAndVerify("neko-plugin", relTpl, VARS, opts)).rejects.toThrow(/template 不合法/)
      }
      // 拒绝发生在读取/落盘之前:输出目录里没有任何东西
      expect(existsSync(join(sentinel, "out"))).toBe(false)
    } finally {
      rmSync(sentinel, { recursive: true, force: true })
    }
  })

  test("CLI scaffold:越界/非法 packId 与 template 退出码 1 并给出明确 JSON 错误", () => {
    const run = (packId: string, template: string) =>
      spawnSync(process.execPath, [
        join(ROOT, "cli.mjs"), "scaffold", packId, template,
        "--PLUGIN_ID", "demo", "--PLUGIN_NAME", "演示", "--CLASS_NAME", "Demo",
      ], { encoding: "utf8", windowsHide: true, timeout: 20000 })
    for (const [packId, template, re] of [
      ["../evil", "reminder", /packId 不合法/],
      ["..\\evil", "reminder", /packId 不合法/],
      ["neko-plugin", "../evil", /template 不合法/],
      ["neko-plugin", "nope", /template 不合法/],
    ] as Array<[string, string, RegExp]>) {
      const r = run(packId, template)
      expect(r.status, `${packId} ${template}: ${r.stdout} ${r.stderr}`).toBe(1)
      const out = JSON.parse(String(r.stdout || "").trim())
      expect(out.ok).toBe(false)
      expect(String(out.error), `${packId} ${template}`).toMatch(re)
    }
  }, 40_000)

  test("MCP wb_scaffold:越界 packId / template 返回 JSON-RPC 错误而不是读取模板", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "wb-mcp-sentinel-"))
    try {
      const call = (args: Record<string, unknown>) =>
        new Promise<any>((resolve, reject) => {
          const child = spawn(process.execPath, [join(ROOT, "mcp.mjs")], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
          let out = ""
          const timer = setTimeout(() => {
            try { child.kill() } catch {}
            reject(new Error("mcp 没有在超时内应答,stdout=" + out))
          }, 15000)
          child.stdout.on("data", (c) => {
            out += String(c)
            const line = out.split(/\r?\n/).find((l) => l.trim().startsWith("{"))
            if (line) {
              clearTimeout(timer)
              try { child.kill() } catch {}
              resolve(JSON.parse(line))
            }
          })
          child.on("error", (e) => { clearTimeout(timer); reject(e) })
          child.stdin.write(JSON.stringify({
            jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "wb_scaffold", arguments: { pluginId: "demo", pluginName: "演示", className: "Demo", nekoRepo: tmp, out: tmp, ...args } },
          }) + "\n")
        })
      for (const [args, re] of [
        [{ packId: "../evil", template: "reminder" }, /packId 不合法/],
        [{ packId: "neko-plugin", template: "../evil" }, /template 不合法/],
        [{ packId: "neko-plugin", template: "nope" }, /template 不合法/],
      ] as Array<[Record<string, unknown>, RegExp]>) {
        const res = await call(args)
        expect(res.error, JSON.stringify(res)).toBeTruthy()
        expect(String(res.error.message)).toMatch(re)
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 60_000)
})
