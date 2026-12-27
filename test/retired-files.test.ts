import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { extractUpdateScript } from "../src/studio/update.mjs"

// 4-2:出包检查纳入专家文件 + 废弃文件清理名单(精确相对路径 + 旧 SHA256,只在解压/校验成功后清,不碰用户数据)。
// 清理名单唯一一项是 experts/neko-plugin-ops/references/system.llm(阶段1 已从仓库删除,旧发行版该文件
// SHA256 = 82e012e0c7510af66e7b690370e1c8e79ff38b0bcd892f5e5adcb199d7a6d9d1)。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (rel: string) => readFileSync(join(ROOT, ...rel.split("/")), "utf8")
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")

const WIN = process.platform === "win32"
const PS = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
const OLD_PATH = "experts/neko-plugin-ops/references/system.llm"
const OLD_SHA = "82e012e0c7510af66e7b690370e1c8e79ff38b0bcd892f5e5adcb199d7a6d9d1"
const CLEANUP_REL = "workbench/cleanup-retired.ps1"
const MANIFEST_REL = "workbench/retired-files.json"

function walkFiles(dir: string, base = dir): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name)
    if (e.isDirectory()) out.push(...walkFiles(abs, base))
    else out.push(abs.slice(base.length + 1).replace(/\\/g, "/"))
  }
  return out.sort()
}

/** 从 build_payload.py 源码里取 REQUIRED 的 (路径, 最小体积) 表(与 linux-package.test.ts 同一种读法)。 */
function payloadRequired(): Map<string, number> {
  const bp = read("workbench/build_payload.py")
  const block = /\nREQUIRED = \[([\s\S]*?)^\]/m.exec(bp)
  expect(block, "取不出 build_payload.py 的 REQUIRED").not.toBeNull()
  const map = new Map<string, number>()
  for (const m of block![1].matchAll(/\(\s*"([^"]+)"\s*,\s*([\d_]+)\s*\)/g)) {
    map.set(m[1], Number(m[2].replace(/_/g, "")))
  }
  return map
}

describe("出包检查:专家文件与清理脚本", () => {
  test("build_payload.py 的 REQUIRED 逐个点名 experts/ 下全部文件、清理脚本与名单;FORBIDDEN 拦住 system.llm;白名单放行", () => {
    const bp = read("workbench/build_payload.py")
    const req = payloadRequired()
    const expertFiles = walkFiles(join(ROOT, "experts")).map((p) => "experts/" + p)
    expect(expertFiles.length, "experts/ 下应至少有 29 个文件").toBeGreaterThanOrEqual(29)
    for (const rel of expertFiles) {
      expect(req.has(rel), "REQUIRED 缺专家文件:" + rel).toBe(true)
      const floor = req.get(rel)!
      expect(floor, rel + " 的体积下限要 > 0").toBeGreaterThan(0)
      expect(floor, rel + " 的体积下限不能高于实际体积").toBeLessThanOrEqual(statSync(join(ROOT, ...rel.split("/"))).size)
    }
    // 点名要求的几类都在:清单、全部 agents/*.md、intro.html、两份 README、参考手册、头像、settings
    expect(req.has("experts/neko-plugin-ops/.codebuddy-plugin/plugin.json")).toBe(true)
    expect(req.has("experts/neko-plugin-ops/intro.html")).toBe(true)
    expect(req.has("experts/neko-plugin-ops/README.md")).toBe(true)
    expect(req.has("experts/README.md")).toBe(true)
    expect(req.has("experts/neko-plugin-ops/settings.json")).toBe(true)
    const agentDocs = expertFiles.filter((p) => p.startsWith("experts/neko-plugin-ops/agents/") && p.endsWith(".md"))
    expect(agentDocs.length, "agents 下应有 10 份专家 md").toBe(10)
    for (const rel of agentDocs) expect(req.has(rel), "REQUIRED 缺专家文档:" + rel).toBe(true)
    // 清理脚本与名单本身也要随载荷走(install.cmd / extract-update.ps1 都靠它们)
    expect(req.has(CLEANUP_REL)).toBe(true)
    expect(req.has(MANIFEST_REL)).toBe(true)

    const allow = bp.slice(bp.indexOf("allow_prefix = ("), bp.indexOf("# 目录条目"))
    for (const p of ['"experts/"', '"' + CLEANUP_REL + '"', '"' + MANIFEST_REL + '"']) {
      expect(allow, "allow_prefix 缺:" + p).toContain(p)
    }
    const forbidden = bp.slice(bp.indexOf("FORBIDDEN = ["), bp.indexOf("# 本机配置也不许进包"))
    expect(forbidden, "FORBIDDEN 应拦住已废弃的 system.llm").toContain('"' + OLD_PATH + '"')
  })

  test("check_package.ps1 的 $must 与 REQUIRED 同步(专家文件 + 清理脚本),$forbidden 拦住 system.llm,且该段纯 ASCII", () => {
    const cp = read("workbench/check_package.ps1")
    const mustBlock = /\$must = @\(([\s\S]*?)^\)/m.exec(cp)
    expect(mustBlock, "取不出 check_package.ps1 的 $must").not.toBeNull()
    expect(/^[\x00-\x7f]*$/.test(mustBlock![1]), "$must 段出现非 ASCII").toBe(true)
    const must = new Set([...mustBlock![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]))
    const req = payloadRequired()
    for (const [rel] of req) {
      if (rel.startsWith("experts/") || rel === CLEANUP_REL || rel === MANIFEST_REL) {
        expect(must.has(rel), "check_package.ps1 的 $must 缺:" + rel).toBe(true)
      }
    }
    for (const rel of walkFiles(join(ROOT, "experts")).map((p) => "experts/" + p)) {
      expect(must.has(rel), "$must 缺专家文件:" + rel).toBe(true)
    }
    expect(must.has(OLD_PATH), "system.llm 已废弃,不许出现在 $must 里").toBe(false)
    const forbidden = /\$forbidden\s*=\s*@\(([\s\S]*?)\)\s*(?:\r?\n)/.exec(cp)
    expect(forbidden, "取不出 check_package.ps1 的 $forbidden").not.toBeNull()
    expect(forbidden![1], "$forbidden 应拦住已废弃的 system.llm").toContain('"' + OLD_PATH + '"')
  })

  test("retired-files.json:名单只有 system.llm 一项,哈希与阶段0一致;清理脚本纯 ASCII 且不递归删目录", () => {
    const doc = JSON.parse(read(MANIFEST_REL))
    expect(doc.files).toEqual([{ path: OLD_PATH, sha256: OLD_SHA }])
    const script = read(CLEANUP_REL)
    expect(/^[\x00-\x7f]*$/.test(script), "cleanup-retired.ps1 必须纯 ASCII(中文 Windows 按 GBK 解析无 BOM 的 .ps1)").toBe(true)
    expect(script).toContain("retired-files.log")
    expect(script).not.toMatch(/Remove-Item[^\r\n]*-Recurse/i)
    // 哈希必须走 .NET:GitHub Windows runner 上从 PowerShell 7 继承的环境里 Get-FileHash 会加载失败
    expect(script).toContain("System.Security.Cryptography.SHA256")
    expect(script).not.toMatch(/Get-FileHash\s+-Algorithm/i)
  })

  test("install.cmd 更新模式:在载荷与运行时都就位之后、启动前调用清理;模板纯 ASCII,不删目录、不碰 runtime/workspace", () => {
    const src = read("workbench/make-setup-iexpress.py")
    const tpl = src.slice(src.indexOf('INSTALL_TEMPLATE = r"""'), src.indexOf("\nSED = "))
    expect(tpl.length).toBeGreaterThan(2000)
    expect(/^[\x00-\x7f]*$/.test(tpl), "install.cmd 模板必须纯 ASCII").toBe(true)
    const at = (s: string) => {
      const i = tpl.indexOf(s)
      expect(i, "install.cmd 模板里找不到:" + s).toBeGreaterThanOrEqual(0)
      return i
    }
    const call = 'if "%MODE%"=="update" call :retired_cleanup'
    expect(at(call)).toBeGreaterThan(at('tar.exe" -xf "%~dp0payload.zip" -C "%DST%"'))
    expect(at(call)).toBeGreaterThan(at("if not defined RT_OK exit /b 3"))
    expect(at(call)).toBeGreaterThan(at("call :git"))
    expect(at(call)).toBeLessThan(at('start "" "%DST%\\start.cmd"'))
    expect(tpl).toContain('if not exist "%DST%\\workbench\\cleanup-retired.ps1" exit /b 0')
    expect(tpl).toContain('"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%DST%\\workbench\\cleanup-retired.ps1" -Root "%DST%"')
    // 与 test/win-runtimes.test.ts 相同的硬约束:永不删目录、永不碰用户的 runtime\ 与 workspace\
    expect(tpl).not.toMatch(/rmdir|rd \/s/)
    expect(tpl).not.toMatch(new RegExp("%DST%\\\\(runtime|workspace)(\\\\|\")"))
  })

  const checkPython = (py: string) =>
    spawnSync(py, ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 3)"], { encoding: "utf8", windowsHide: true }).status === 0
  const envPy = String(process.env.WB_TEST_PYTHON || "").trim()
  const PY = envPy ? (existsSync(envPy) && checkPython(envPy) ? envPy : "") : ["python3", "python"].find(checkPython) || ""
  const pyTest = !PY && process.env.WB_TEST_ALLOW_SKIP === "1" ? test.skip : test
  const py = (code: string): any => {
    if (!PY) throw new Error("要跑这段 Python,先给解释器:设 WB_TEST_PYTHON,或把 python3 / python 加进 PATH")
    const prelude = [
      "import sys, os, json, io, contextlib, shutil, tempfile, zipfile",
      "for _s in (sys.stdout, sys.stderr):",
      "    _s.reconfigure(encoding='utf-8', errors='replace')",
      "ROOT_DIR = sys.argv[1]",
      "sys.path.insert(0, os.path.join(ROOT_DIR, 'workbench'))",
      "def emit(obj):",
      "    print('##JSON##' + json.dumps(obj, ensure_ascii=True, default=str))",
    ].join("\n")
    const r = spawnSync(PY, ["-I", "-B", "-", ROOT], {
      input: prelude + "\n" + code, encoding: "utf8", env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
      windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    })
    const line = (r.stdout || "").split(/\r?\n/).filter((l) => l.startsWith("##JSON##")).pop()
    if (r.status !== 0 || !line) throw new Error(`Python 片段没跑成(退出码 ${r.status}):\n${(r.stderr || "").slice(-2000)}`)
    return JSON.parse(line.slice("##JSON##".length))
  }

  pyTest("build_payload.verify:缺专家文件/空壳会报缺或体积异常,混进 system.llm 被拦,清理脚本与专家目录在白名单内", () => {
    const r = py(String.raw`
import build_payload as bp
work = tempfile.mkdtemp(prefix="neko_verify_experts_")
try:
    zp = os.path.join(work, "fake.zip")
    with zipfile.ZipFile(zp, "w") as z:
        z.writestr("experts/neko-plugin-ops/.codebuddy-plugin/plugin.json", b"{}")
        z.writestr("experts/neko-plugin-ops/references/system.llm", b"old")
        z.writestr("workbench/cleanup-retired.ps1", b"# script\n")
        z.writestr("workbench/retired-files.json", b"{}\n")
        z.writestr("runtime/studio.pid", b"1")
    _count, missing, small, leaked, _clobber, outside = bp.verify(zp)
    emit({"missing": missing, "small": small, "leaked": leaked, "outside": outside})
finally:
    shutil.rmtree(work, ignore_errors=True)
`)
    expect(r.missing, "包内已有的 plugin.json 不该再报缺").not.toContain("experts/neko-plugin-ops/.codebuddy-plugin/plugin.json")
    expect(r.missing).toContain("experts/neko-plugin-ops/README.md")
    expect(r.missing).toContain("experts/neko-plugin-ops/agents/neko-tdd.md")
    expect(r.missing).toContain("experts/neko-plugin-ops/intro.html")
    expect(r.missing).toContain("experts/README.md")
    expect(r.small).toContainEqual(["experts/neko-plugin-ops/.codebuddy-plugin/plugin.json", 2])
    expect(r.small).toContainEqual([CLEANUP_REL, 9])
    expect(r.small).toContainEqual([MANIFEST_REL, 3])
    expect(r.leaked).toContain(OLD_PATH)
    // 专家目录与清理文件都在白名单里;runtime/ 不在
    expect(r.outside).toEqual(["runtime/studio.pid"])
  }, 60_000)

  pyTest("build_linux.py 跟随 build_payload 口径:linux_required 含专家文件与清理脚本,linux_forbidden 含 system.llm", () => {
    const r = py(String.raw`
import build_linux as bl
g = bl.payload_gates(open(os.path.join(ROOT_DIR, "workbench", "build_payload.py"), encoding="utf-8").read())
emit({"linux_required": [list(x) for x in bl.linux_required(g["REQUIRED"])],
      "linux_forbidden": list(bl.linux_forbidden(g["FORBIDDEN"]))})
`)
    const required = new Map(r.linux_required as [string, number][])
    for (const rel of walkFiles(join(ROOT, "experts")).map((p) => "experts/" + p)) {
      expect(required.has(rel), "Linux 必查表缺专家文件:" + rel).toBe(true)
    }
    expect(required.has(CLEANUP_REL)).toBe(true)
    expect(required.has(MANIFEST_REL)).toBe(true)
    expect(r.linux_forbidden).toContain(OLD_PATH)
  }, 60_000)
})

// ---------------------------------------------------------------- 清理脚本真跑(PowerShell)

function put(root: string, rel: string, data: Buffer | string): string {
  const p = join(root, ...rel.split("/"))
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, data)
  return p
}
function runCleanup(root: string, manifestPath?: string) {
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(ROOT, "workbench", "cleanup-retired.ps1"), "-Root", root]
  if (manifestPath) args.push("-Manifest", manifestPath)
  return spawnSync(PS, args, { encoding: "utf8", windowsHide: true, timeout: 60000 })
}
function logOf(root: string): string {
  try { return readFileSync(join(root, "retired-files.log"), "utf8") } catch { return "" }
}

describe("cleanup-retired.ps1:精确路径+旧哈希才删,其余一律保留并记日志", () => {
  const itWin = WIN ? test : test.skip
  const PAYLOAD = "retired file content fixture\n"
  const HASH = sha256(PAYLOAD)

  itWin("路径与哈希都对上才删;名单外文件、runtime/、workspace/、配置都保留", () => {
    const root = mkdtempSync(join(tmpdir(), "neko_retire_ok_"))
    try {
      put(root, OLD_PATH, PAYLOAD)
      // 同样的字节放在名单外路径:证明只删精确路径,不做通配
      put(root, "experts/neko-plugin-ops/README.md", PAYLOAD)
      put(root, "experts/neko-plugin-ops/agents/neko-tdd.md", PAYLOAD)
      put(root, "runtime/studio.pid", "123 456")
      put(root, "runtime/sandbox/seed.txt", "sandbox")
      put(root, "workspace/notes.md", "user notes")
      put(root, "wb-studio.config.json", '{"port":5099}\n')
      put(root, "user-file.txt", "keep me")
      const manifest = join(root, "custom-manifest.json")
      writeFileSync(manifest, JSON.stringify({ files: [{ path: OLD_PATH, sha256: HASH }] }))
      const r = runCleanup(root, manifest)
      expect(r.status, r.stderr).toBe(0)
      expect(existsSync(join(root, ...OLD_PATH.split("/"))), "匹配的废弃文件应被删掉").toBe(false)
      for (const rel of ["experts/neko-plugin-ops/README.md", "experts/neko-plugin-ops/agents/neko-tdd.md",
        "runtime/studio.pid", "runtime/sandbox/seed.txt", "workspace/notes.md", "wb-studio.config.json", "user-file.txt"]) {
        expect(existsSync(join(root, ...rel.split("/"))), "名单外/用户数据不许删:" + rel).toBe(true)
      }
      expect(logOf(root)).toContain("removed: " + OLD_PATH)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)

  itWin("哈希对不上:文件保留并写日志;文件不在也不报错", () => {
    const root = mkdtempSync(join(tmpdir(), "neko_retire_mis_"))
    try {
      put(root, OLD_PATH, "user replaced this file\n")
      put(root, "runtime/studio.pid", "1")
      const manifest = join(root, "custom-manifest.json")
      writeFileSync(manifest, JSON.stringify({ files: [{ path: OLD_PATH, sha256: HASH }, { path: "experts/neko-plugin-ops/references/not-there.md", sha256: HASH }] }))
      const r = runCleanup(root, manifest)
      expect(r.status, r.stderr).toBe(0)
      expect(existsSync(join(root, ...OLD_PATH.split("/"))), "哈希不匹配必须保留").toBe(true)
      expect(readFileSync(join(root, ...OLD_PATH.split("/")), "utf8")).toBe("user replaced this file\n")
      const log = logOf(root)
      expect(log).toContain("hash mismatch, kept: " + OLD_PATH)
      expect(log).toContain("expected=" + HASH)
      expect(existsSync(join(root, "runtime", "studio.pid")), "runtime/ 不许碰").toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)

  itWin("默认名单(workbench/retired-files.json):旧哈希对不上就保留并记日志(不改动同目录其他文件)", () => {
    const root = mkdtempSync(join(tmpdir(), "neko_retire_real_"))
    try {
      put(root, CLEANUP_REL, read(CLEANUP_REL))
      put(root, MANIFEST_REL, read(MANIFEST_REL))
      put(root, OLD_PATH, "not the old distribution bytes\n")
      put(root, "experts/neko-plugin-ops/README.md", "readme\n")
      put(root, "runtime/studio.pid", "1")
      put(root, "workspace/a.txt", "a")
      put(root, "wb-studio.config.json", "{}\n")
      const r = spawnSync(PS, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, ...CLEANUP_REL.split("/")), "-Root", root],
        { encoding: "utf8", windowsHide: true, timeout: 60000 })
      expect(r.status, r.stderr).toBe(0)
      expect(existsSync(join(root, ...OLD_PATH.split("/"))), "真实名单的哈希是旧发行版那串,对不上就保留").toBe(true)
      const log = logOf(root)
      expect(log).toContain("hash mismatch, kept: " + OLD_PATH)
      expect(log).toContain("expected=" + OLD_SHA)
      for (const rel of ["experts/neko-plugin-ops/README.md", "runtime/studio.pid", "workspace/a.txt", "wb-studio.config.json"]) {
        expect(existsSync(join(root, ...rel.split("/"))), "名单外/用户数据必须保留:" + rel).toBe(true)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)

  itWin("通配/../绝对路径/盘符/反斜杠/受保护目录/目录/坏哈希:整份名单拒绝,一个文件都不删并记日志", () => {
    const base = mkdtempSync(join(tmpdir(), "neko_retire_bad_"))
    try {
      const root = join(base, "root")
      mkdirSync(root, { recursive: true })
      // 所有可能被误删的目标都用同一串字节(哈希 = HASH),确保拒绝确实来自路径/哈希校验而不是对不上
      put(base, "outside.txt", PAYLOAD)
      put(root, OLD_PATH, PAYLOAD)
      put(root, "experts/wild.llm", PAYLOAD)
      put(root, "experts/neko-plugin-ops/README.md", PAYLOAD)
      put(root, "runtime/studio.pid", PAYLOAD)
      put(root, "workspace/note.txt", PAYLOAD)
      put(root, "wb-studio.config.json", PAYLOAD)
      const manifest = join(base, "manifest.json")
      // 每一条都不合规;合法条目也一起放进去:一份名单里只要有一条不合规,整份拒绝(fail closed),合法条目也不执行
      writeFileSync(manifest, JSON.stringify({
        files: [
          { path: "experts/*.llm", sha256: HASH },
          { path: "experts/../runtime/studio.pid", sha256: HASH },
          { path: "../outside.txt", sha256: HASH },
          { path: "/experts/neko-plugin-ops/README.md", sha256: HASH },
          { path: "C:/Windows/win.ini", sha256: HASH },
          { path: "experts\\neko-plugin-ops\\README.md", sha256: HASH },
          { path: "", sha256: HASH },
          { path: "experts/neko-plugin-ops/references/", sha256: HASH },
          { path: "runtime/studio.pid", sha256: HASH },
          { path: "workspace/note.txt", sha256: HASH },
          { path: "wb-studio.config.json", sha256: HASH },
          { path: "experts/wild.llm", sha256: "not-a-sha" },
          { path: "experts/wild.llm", sha256: "ab".repeat(16) },
          { path: 123, sha256: HASH },
          { path: OLD_PATH, sha256: HASH },
        ],
      }))
      const r = runCleanup(root, manifest)
      expect(r.status, "应正常退出(只记日志不报错):" + r.stderr).toBe(0)
      for (const rel of [OLD_PATH, "experts/wild.llm", "experts/neko-plugin-ops/README.md", "runtime/studio.pid",
        "workspace/note.txt", "wb-studio.config.json"]) {
        expect(existsSync(join(root, ...rel.split("/"))), "不该删:" + rel).toBe(true)
      }
      expect(existsSync(join(base, "outside.txt")), "不该碰安装目录外的文件").toBe(true)
      const log = logOf(root)
      for (const s of [
        "unsafe path: experts/*.llm",
        "unsafe path: experts/../runtime/studio.pid",
        "unsafe path: ../outside.txt",
        "unsafe path: /experts/neko-plugin-ops/README.md",
        "unsafe path: C:/Windows/win.ini",
        "unsafe path: experts\\neko-plugin-ops\\README.md",
        "unsafe path: ",
        "unsafe path: runtime/studio.pid",
        "unsafe path: workspace/note.txt",
        "unsafe path: wb-studio.config.json",
        "bad sha256: experts/wild.llm",
        "rejected manifest entry",
      ]) {
        expect(log, "日志里应记下被拒绝的条目:" + s).toContain(s)
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, 60000)

  itWin("坏名单/缺名单/目标是目录:不删除任何东西,不抛错", () => {
    const base = mkdtempSync(join(tmpdir(), "neko_retire_misc_"))
    try {
      const root = join(base, "root")
      put(root, OLD_PATH, PAYLOAD)
      // ① 坏 JSON
      const broken = join(base, "broken.json")
      writeFileSync(broken, "{not json")
      let r = runCleanup(root, broken)
      expect(r.status, r.stderr).toBe(0)
      expect(existsSync(join(root, ...OLD_PATH.split("/")))).toBe(true)
      expect(logOf(root)).toContain("cannot parse manifest")
      // ② 清单不存在
      rmSync(join(root, "retired-files.log"), { force: true })
      r = runCleanup(root, join(base, "nope.json"))
      expect(r.status, r.stderr).toBe(0)
      expect(existsSync(join(root, ...OLD_PATH.split("/")))).toBe(true)
      expect(logOf(root)).toContain("manifest not found")
      // ③ 路径合法、哈希也对,但磁盘上同名的是目录:绝不删目录
      const dirRoot = join(base, "dirroot")
      mkdirSync(join(dirRoot, ...OLD_PATH.split("/")), { recursive: true })
      put(dirRoot, OLD_PATH + "/inside.txt", "x")
      const m = join(base, "dir-manifest.json")
      writeFileSync(m, JSON.stringify({ files: [{ path: OLD_PATH, sha256: HASH }] }))
      r = runCleanup(dirRoot, m)
      expect(r.status, r.stderr).toBe(0)
      expect(statSync(join(dirRoot, ...OLD_PATH.split("/"))).isDirectory(), "目录不许被删").toBe(true)
      expect(existsSync(join(dirRoot, ...(OLD_PATH + "/inside.txt").split("/")))).toBe(true)
      expect(logOf(dirRoot)).toContain("skipped directory (never removed)")
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, 90000)
})

// ---------------------------------------------------------------- 瘦身包解压:全部成功后清理,失败不清理

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (const b of buf) {
    c ^= b
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}
function storedZip(files: Array<[string, Buffer]>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, data] of files) {
    const nb = Buffer.from(name, "utf8")
    const crc = crc32(data)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(0, 8)
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0, 12); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22)
    lh.writeUInt16LE(nb.length, 26); lh.writeUInt16LE(0, 28)
    locals.push(lh, nb, data)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(0, 10)
    ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24)
    ch.writeUInt16LE(nb.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36)
    ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42)
    centrals.push(ch, nb)
    offset += lh.length + nb.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, cd, eocd])
}

describe("extract-update.ps1:解压全部成功后才按名单清理,失败路径不删", () => {
  const itWin = WIN ? test : test.skip
  const PAYLOAD = "retired file content fixture\n"
  const HASH = sha256(PAYLOAD)
  const NEW_PKG = JSON.stringify({ name: "fake-workshop", version: "9.9.9" }) + "\n"

  function prepDest(base: string, name: string, withCleanup = true): string {
    const dest = join(base, name)
    if (withCleanup) {
      put(dest, CLEANUP_REL, read(CLEANUP_REL))
      put(dest, MANIFEST_REL, JSON.stringify({ files: [{ path: OLD_PATH, sha256: HASH }] }))
    }
    put(dest, OLD_PATH, PAYLOAD)
    put(dest, "experts/neko-plugin-ops/README.md", PAYLOAD) // 名单外(相同字节也不删)
    put(dest, "runtime/studio.pid", "123")
    put(dest, "runtime/sandbox/x.txt", "sb")
    put(dest, "workspace/note.md", "user")
    put(dest, "wb-studio.config.json", '{"port":5099}\n')
    return dest
  }
  function runExtract(ps1: string, zip: string, dest: string) {
    return spawnSync(PS, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "-Zip", zip, "-Dest", dest],
      { encoding: "utf8", windowsHide: true, timeout: 60000 })
  }

  itWin("解压成功:废弃文件被删,名单外与用户数据保留;解压中途失败:不清理", () => {
    const base = mkdtempSync(join(tmpdir(), "neko_retire_extract_"))
    try {
      const ps1 = join(base, "extract-update.ps1")
      writeFileSync(ps1, extractUpdateScript(), "ascii")

      // ① 成功:全部条目写完后才调 cleanup-retired.ps1
      const okDest = prepDest(base, "ok")
      const okZip = join(base, "ok.zip")
      writeFileSync(okZip, storedZip([
        ["package.json", Buffer.from(NEW_PKG)],
        ["marker.txt", Buffer.from("ok\n")],
      ]))
      let r = runExtract(ps1, okZip, okDest)
      expect(r.status, r.stdout + r.stderr).toBe(0)
      expect(readFileSync(join(okDest, "marker.txt"), "utf8")).toBe("ok\n")
      expect(existsSync(join(okDest, ...OLD_PATH.split("/"))), "成功后应删掉名单内且哈希匹配的废弃文件").toBe(false)
      for (const rel of ["experts/neko-plugin-ops/README.md", "runtime/studio.pid", "runtime/sandbox/x.txt",
        "workspace/note.md", "wb-studio.config.json"]) {
        expect(existsSync(join(okDest, ...rel.split("/"))), "名单外/用户数据不许删:" + rel).toBe(true)
      }
      expect(logOf(okDest)).toContain("removed: " + OLD_PATH)

      // ② 中途失败(blocked.txt 已是目录):解压在写 package.json 前抛错,清理绝不执行,废弃文件原样保留
      const failDest = prepDest(base, "fail")
      mkdirSync(join(failDest, "blocked.txt"), { recursive: true })
      const failZip = join(base, "fail.zip")
      writeFileSync(failZip, storedZip([
        ["package.json", Buffer.from(NEW_PKG)],
        ["marker.txt", Buffer.from("ok\n")],
        ["blocked.txt", Buffer.from("cannot overwrite a directory\n")],
      ]))
      r = runExtract(ps1, failZip, failDest)
      expect(r.status, "解压失败必须返回非 0").not.toBe(0)
      expect(existsSync(join(failDest, ...OLD_PATH.split("/"))), "解压失败路径不许清理").toBe(true)
      expect(readFileSync(join(failDest, ...OLD_PATH.split("/")), "utf8")).toBe(PAYLOAD)
      expect(existsSync(join(failDest, "retired-files.log")), "失败路径不该写清理日志").toBe(false)
      expect(existsSync(join(failDest, "runtime", "studio.pid"))).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, 90000)

  itWin("包内没有清理脚本(旧包/被裁剪的包)时解压照常成功,不清理任何文件", () => {
    const base = mkdtempSync(join(tmpdir(), "neko_retire_noscript_"))
    try {
      const ps1 = join(base, "extract-update.ps1")
      writeFileSync(ps1, extractUpdateScript(), "ascii")
      const dest = prepDest(base, "dest", false)
      const zip = join(base, "ok.zip")
      writeFileSync(zip, storedZip([["package.json", Buffer.from(NEW_PKG)], ["marker.txt", Buffer.from("ok\n")]]))
      const r = runExtract(ps1, zip, dest)
      expect(r.status, r.stdout + r.stderr).toBe(0)
      expect(existsSync(join(dest, "marker.txt"))).toBe(true)
      expect(existsSync(join(dest, ...OLD_PATH.split("/"))), "没有清理脚本时不该擅自删文件").toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  }, 60000)
})
