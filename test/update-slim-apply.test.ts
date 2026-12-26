import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { extractUpdateScript, stopChildrenScript } from "../src/studio/update.mjs"

// v1.2.94:程序更新包(瘦身包)的解压覆盖链路。
//   · 解压前按安装目录停掉残留子进程(stopChildrenScript,真进程验证:只会停可执行文件在安装目录里的进程);
//   · 解压失败续装最多 2 次,之后丢弃待装包并改走完整安装包(不再无限重试);
//   · zip 分支只碰 runtime/update 与程序文件,绝不删除 runtime/ workspace/ 或 wb-studio.config.json;
//   · 失败回退完整包只换用已验签清单的 full 字段。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const UPDATE_SRC = readFileSync(join(ROOT, "src", "studio", "update.mjs"), "utf8")
const between = (a: string, b: string) => {
  const i = UPDATE_SRC.indexOf(a), j = UPDATE_SRC.indexOf(b)
  expect(i, "找不到片段起点:" + a).toBeGreaterThanOrEqual(0)
  expect(j, "找不到片段终点:" + b).toBeGreaterThan(i)
  return UPDATE_SRC.slice(i, j)
}

/** 最小 stored zip(给中文路径端到端用例造 payload.zip 用,不依赖外部 zip 工具)。 */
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

// build_payload.py 的 package.json 重排要用真 Python 跑一遍才算数(只读源码断言不到 zip 里 package.json 的实际位置)。
// 解释器口径与 test/packaging-licensing.test.ts 一致:WB_TEST_PYTHON → PATH 上的 python3 / python;
// 找不到时用例直接判失败,只有同时设 WB_TEST_ALLOW_SKIP=1 才跳过(跳过不算通过)。
function checkPython(py: string): boolean {
  const r = spawnSync(py, ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 3)"], { encoding: "utf8", windowsHide: true })
  return r.status === 0
}
function resolvePython(): string {
  const envPy = String(process.env.WB_TEST_PYTHON || "").trim()
  if (envPy) return existsSync(envPy) && checkPython(envPy) ? envPy : ""
  for (const name of ["python3", "python"]) {
    if (checkPython(name)) return name
  }
  return ""
}
const PY = resolvePython()
const pyTest = !PY && process.env.WB_TEST_ALLOW_SKIP === "1" ? test.skip : test
const PY_ENV = { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" }
/** 跑一段 Python,取回它 emit() 的那个对象(做法同 packaging-licensing.test.ts)。 */
function py(code: string): any {
  if (!PY) throw new Error("要跑这段 Python,先给它一个解释器:设 WB_TEST_PYTHON,或把 python3 / python 加进 PATH")
  const prelude = [
    "import sys, os, json, io, contextlib, shutil, tempfile, zipfile",
    "for _s in (sys.stdout, sys.stderr):",
    "    _s.reconfigure(encoding='utf-8', errors='replace')",
    "ROOT_DIR = sys.argv[1]",
    "sys.path.insert(0, os.path.join(ROOT_DIR, 'workbench'))",
    "import build_payload as bp",
    "def emit(obj):",
    "    print('##JSON##' + json.dumps(obj, ensure_ascii=True, default=str))",
  ].join("\n")
  const r = spawnSync(PY, ["-I", "-B", "-", ROOT], {
    input: prelude + "\n" + code, encoding: "utf8", env: PY_ENV, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  })
  const line = (r.stdout || "").split(/\r?\n/).filter((l) => l.startsWith("##JSON##")).pop()
  if (r.status !== 0 || !line) {
    throw new Error(`Python 片段没跑成(退出码 ${r.status}):\n${(r.stderr || "").slice(-2500)}\n${(r.stdout || "").slice(-800)}`)
  }
  return JSON.parse(line.slice("##JSON##".length))
}

describe("瘦身包解压覆盖:停残留子进程(与 install.cmd 等价的口径)", () => {
  const WIN = process.platform === "win32"
  const it = WIN ? test : test.skip
  it("stopChildrenScript 真的会停掉可执行文件在安装目录里的进程,且不动目录外的进程", async () => {
    const dir = mkdtempSync(join(tmpdir(), "neko_stopkids_"))
    try {
      const sys = process.env.SystemRoot || "C:\\Windows"
      const ping = join(sys, "System32", "ping.exe")
      if (!existsSync(ping)) return
      // 冒充 _zcode\node.exe 这种「从安装目录里跑起来」的子进程:把系统 ping.exe 拷进安装目录
      const inside = join(dir, "fake_node.exe")
      copyFileSync(ping, inside)
      const childIn = spawn(inside, ["-n", "60", "127.0.0.1"], { stdio: "ignore", windowsHide: true })
      const childOut = spawn(ping, ["-n", "60", "127.0.0.1"], { stdio: "ignore", windowsHide: true })
      await new Promise((r) => setTimeout(r, 400))
      expect(childIn.exitCode, "目录内的测试进程应还在跑").toBeNull()
      expect(childOut.exitCode, "目录外的测试进程应还在跑").toBeNull()
      const ps1 = join(dir, "stop-children.ps1")
      writeFileSync(ps1, stopChildrenScript(), "ascii")
      const powershell = join(sys, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      const r = spawnSync(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "-Root", dir], { encoding: "utf8", windowsHide: true, timeout: 60000 })
      expect(r.status, r.stderr).toBe(0)
      const waitExit = async (c: ReturnType<typeof spawn>) => {
        for (let i = 0; i < 40 && c.exitCode === null; i++) await new Promise((r) => setTimeout(r, 100))
      }
      await waitExit(childIn)
      expect(childIn.exitCode, "目录内的子进程应被停掉(解压文件不再被占用)").not.toBeNull()
      await new Promise((r) => setTimeout(r, 300))
      expect(childOut.exitCode, "目录外的进程不许被误杀(只按安装目录路径过滤)").toBeNull()
      try { childIn.kill() } catch {}
      try { childOut.kill() } catch {}
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 90000)
  test("scheduleApply 的 zip 分支:先写 stop-children.ps1 并在 tar 之前调用;tar 失败保留包待续装;只清 runtime/update,不删 runtime/workspace/配置", () => {
    const apply = between("function scheduleApply(filePath, kind", "async function runUpdate()")
    expect(apply).toContain('writeFileSync(stopScript, stopChildrenScript(), "ascii")')
    expect(apply).toContain("-File \"${stopScript}\" -Root \"${__dirname}\"")
    const iStop = apply.indexOf("-File \"${stopScript}\"")
    const iTar = apply.indexOf('-File "${extractScript}" -Zip "${filePath}" -Dest "${__dirname}"')
    expect(iStop).toBeGreaterThan(0)
    expect(iTar).toBeGreaterThan(iStop)
    expect(apply).toContain('payload kept for resume on next start')
    expect(apply).toContain('pending.json')
    expect(apply).toContain('"${UPDATE_DIR}"')
    // 绝不出现删除安装目录 / runtime / workspace / 配置的行
    for (const forbidden of ["rd /s /q \"${__dirname}\"", "rmdir /s /q \"${__dirname}\"", "del /q \"${__dirname}",
      "rmdir\"", "wb-studio.config.json", "\\\\runtime\"", "\\\\workspace\""]) {
      expect(apply, "zip 分支不许出现:" + forbidden).not.toContain(forbidden)
    }
    // 解压前只等自己的 bun 进程退出;残留子进程由 stopChildrenScript 处理
    expect(apply).toContain('IMAGENAME eq bun.exe')
  })
  test("续装多次失败后不再无限重试:pending.json 记 attempts,>=2 时丢弃待装包并持久化记录版本,重启后检查更新也走完整包", async () => {
    const resume = between("async function resumePendingUpdate()", "function scheduleApply(")
    expect(resume).toContain("const attempts = Number(j.attempts) || 0")
    expect(resume).toContain("if (attempts >= 2)")
    expect(resume).toContain('if (j.kind === "zip")')
    expect(resume).toContain("rememberSlimApplyFailed(j.version)")
    // exe 安装器失败同样有上限(K04):丢弃待装包、把原因写进状态并提示手动安装,不再每次启动都退出工坊
    expect(resume).toContain("安装程序连续 ")
    expect(resume).toContain("手动下载新的安装包")
    expect(resume).toContain("scheduleApply(exe, updateState.kind, (Number(j.attempts) || 0) + 1)")
    const apply = between("function scheduleApply(filePath, kind", "async function runUpdate()")
    expect(apply).toContain("function scheduleApply(filePath, kind, attempts = 0)")
    expect(apply).toContain("attempts: Number(attempts) || 0")
    const check = between("async function checkUpdate()", "function updateTotalBytes()")
    expect(check).toContain("const failedSlimVersion = loadSlimApplyFailed()")
    expect(check).toContain("const slimFailedBefore = !!failedSlimVersion && cmpVersion(failedSlimVersion, top) === 0")
    expect(check).toContain("if (slimTrust.ok && slimCands.length && !slimFailedBefore)")
    // pending.json 只出现在 resume 的读与 scheduleApply 的写(既有测试钉着恰好 2 处)
    expect(UPDATE_SRC.match(/join\(UPDATE_DIR, "pending\.json"\)/g)?.length).toBe(2)
    // 持久化标记文件不在 runtime/update 里(下载/丢弃整个目录时不会被清掉),读取/写入都落到 runtime/update-slim-failed.json
    expect(UPDATE_SRC).toContain('const SLIM_FAILED_FILE = join(__dirname, "runtime", "update-slim-failed.json")')
    expect(UPDATE_SRC).toContain("readFileSync(SLIM_FAILED_FILE")
    expect(UPDATE_SRC).toContain("writeFileSync(SLIM_FAILED_FILE")
    if (process.platform !== "win32") return
    // 真跑一遍 resumePendingUpdate(通过 armResumeOnce 的 2.5s 定时器):attempts>=2 时丢弃 runtime/update 并写出持久化标记
    const { createUpdater } = await import("../src/studio/update.mjs")
    const dir = mkdtempSync(join(tmpdir(), "neko_slimfail_"))
    try {
      const upd = join(dir, "runtime", "update")
      mkdirSync(upd, { recursive: true })
      writeFileSync(join(upd, "payload.zip"), Buffer.from("PK\u0003\u0004payload"))
      writeFileSync(join(upd, "pending.json"), JSON.stringify({
        version: "9.9.9", sha: "ab".repeat(32), kind: "zip", verified: true, writtenAt: Date.now(), attempts: 2,
      }))
      const u = createUpdater({ rootDir: dir, appVersion: "1.0.0", stopEngine: () => {}, closeServer: () => {} })
      u.armResumeOnce()
      for (let i = 0; i < 50 && !existsSync(join(dir, "runtime", "update-slim-failed.json")); i++) {
        await new Promise((r) => setTimeout(r, 150))
      }
      expect(existsSync(join(dir, "runtime", "update-slim-failed.json")), "应写出持久化失败标记").toBe(true)
      expect(JSON.parse(readFileSync(join(dir, "runtime", "update-slim-failed.json"), "utf8")).version).toBe("9.9.9")
      expect(existsSync(upd), "待装包与 pending.json 应被丢弃(没有调用安装链)").toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 30000)

  test("K04:安装脚本以 UTF-8 写出并切 65001(exe 分支失败不留循环);exe 分支核对退出码与安装后版本,成功才清理", () => {
    const apply = between("function scheduleApply(filePath, kind", "async function runUpdate()")
    // 不能再以 ascii 写 helper:中文安装路径会被截成乱码字节(旧写法必须消失)
    expect(UPDATE_SRC).not.toContain('lines.join("\\r\\n") + "\\r\\n", "ascii"')
    expect(apply).toContain('writeFileSync(helper, lines.join("\\r\\n") + "\\r\\n", "utf8")')
    // 批处理先切 UTF-8 代码页,后面才能承载中文路径
    expect(apply).toContain('chcp.com" 65001 >nul')
    // exe 分支:直接调用安装器拿退出码(不再用拿不到退出码的 start /wait),失败写日志并 exit /b 1 保住 pending.json
    expect(apply).toContain('`"${filePath}"`')
    expect(apply).not.toContain('/c start "" /wait "${filePath}"')
    expect(apply).toContain('set "APPLY_RC=%errorlevel%"')
    expect(apply).toContain('if not "%APPLY_RC%"=="0" goto apply_failed')
    expect(apply).toContain(':apply_failed')
    expect(apply).toContain("setup installer did not complete: exit code %APPLY_RC%")
    expect(apply).toContain("exit /b 1")
    // 装完核对 package.json 版本变成目标版本才算成功
    expect(apply).toContain('set "NEKO_TARGET_VER=${targetVersion}"')
    expect(apply).toContain("ConvertFrom-Json).version -eq $env:NEKO_TARGET_VER")
    expect(apply).toContain(":apply_done")
    // 清理(payload 与 runtime/update)排在成功标记之后:失败路径走 exit /b 1 不会清 pending.json
    const iDone = apply.indexOf(":apply_done")
    expect(apply.indexOf('del /f /q "${filePath}"')).toBeGreaterThan(iDone)
    expect(apply.indexOf('rd /s /q "${UPDATE_DIR}"')).toBeGreaterThan(iDone)
    // 非 ASCII 安装目录:不能用 Bun 的 detached spawn(会把路径写坏 / 无控制台 chcp 不生效),改经 PowerShell 编码命令 Start-Process
    expect(apply).toContain("const nonAsciiRoot = /[^\\x00-\\x7F]/.test(__dirname)")
    expect(apply).toContain("Start-Process -FilePath '")
    expect(apply).toContain("-EncodedCommand")
    expect(apply).toContain("maybeExit")
    // 启动器失败/提前退出时标记失败、不退出工坊;非 0 退出不再无条件 process.exit(0)
    expect(apply).toContain("if (launchFailed || !launcherReady || !gracePassed) return")
    expect(apply).toContain('console.warn("[wb-studio] 安装链没有启动:"')
    expect(apply).toContain("markLaunchFailed")
  })

  test.skipIf(!WIN)("exe 分支续装也有上限:attempts>=2 时丢弃安装器与 pending.json、不写安装脚本、不退出工坊,状态给出提示", async () => {
    const { createUpdater } = await import("../src/studio/update.mjs")
    const dir = mkdtempSync(join(tmpdir(), "neko_exefail_"))
    try {
      const upd = join(dir, "runtime", "update")
      mkdirSync(upd, { recursive: true })
      const exe = Buffer.concat([Buffer.from("MZ"), Buffer.from("fake setup payload")])
      writeFileSync(join(upd, "setup.exe"), exe)
      writeFileSync(join(upd, "apply-failed.log"), "setup installer did not complete: exit code 2\n", "utf8")
      writeFileSync(join(upd, "pending.json"), JSON.stringify({
        version: "9.9.9", sha: createHash("sha256").update(exe).digest("hex"), kind: "exe", verified: true, writtenAt: Date.now(), attempts: 2,
      }), "utf8")
      const u = createUpdater({ rootDir: dir, appVersion: "1.0.0", stopEngine: () => {}, closeServer: () => {} })
      u.armResumeOnce()
      for (let i = 0; i < 50 && existsSync(upd); i++) await new Promise((r) => setTimeout(r, 150))
      expect(existsSync(upd), "待装包与 pending.json 应被丢弃(没有调用安装链)").toBe(false)
      expect(existsSync(join(upd, "apply-update.cmd")), "不该再写出安装脚本").toBe(false)
      const snap = u.snapshot()
      expect(snap.phase, "应停在 error 而不是退出工坊").toBe("error")
      expect(snap.error).toContain("9.9.9")
      expect(snap.error).toContain("手动下载")
      expect(snap.running).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 30000)

  test.skipIf(!WIN)("中文安装路径端到端:resume 写出 UTF-8 安装脚本,helper 把 payload 解压进中文目录并清掉 runtime/update", async () => {
    const base = mkdtempSync(join(tmpdir(), "neko_cn_update_"))
    const dir = join(base, "中文 工坊 (测试)")
    const upd = join(dir, "runtime", "update")
    mkdirSync(upd, { recursive: true })
    try {
      // helper 解压成功后会 start "" start.cmd:给一个立刻退出的占位,免得留下等输入的 cmd
      writeFileSync(join(dir, "start.cmd"), "@echo off\r\nexit\r\n", "ascii")
      // 预置旧版本 package.json:子进程按它读出旧 APP_VERSION=1.0.0,才会把 9.9.9 当新版本续装
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fake-workshop", version: "1.0.0" }) + "\n", "utf8")
      // zip 首条就放新 package.json:验证它会被延迟到最后才落盘,正常成功时版本仍应更新到 9.9.9
      const payload = storedZip([
        ["package.json", Buffer.from(JSON.stringify({ name: "fake-workshop", version: "9.9.9" }) + "\n")],
        ["marker.txt", Buffer.from("ok\n")],
        ["子目录/文件.txt", Buffer.from("nihao\n")],
      ])
      writeFileSync(join(upd, "payload.zip"), payload)
      const sha = createHash("sha256").update(payload).digest("hex")
      writeFileSync(join(upd, "pending.json"), JSON.stringify({
        version: "9.9.9", sha, kind: "zip", verified: true, writtenAt: Date.now(), attempts: 0,
      }), "utf8")
      const childScript = [
        `import { readFileSync } from "node:fs"`,
        `import { join } from "node:path"`,
        `import { createUpdater } from ${JSON.stringify(pathToFileURL(join(ROOT, "src", "studio", "update.mjs")).href)}`,
        // 安装目录含中文:直接写进脚本字面量,不走 argv(Bun 的 spawn 在 windowsHide 下会写坏非 ASCII 参数)
        `const rootDir = ${JSON.stringify(dir)}`,
        // 与 wb-studio.mjs 同一个口径:APP_VERSION 从安装目录 package.json 读(旧版本才会触发续装)
        `const appVersion = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")).version`,
        `const u = createUpdater({ rootDir, appVersion, stopEngine: () => {}, closeServer: () => {} })`,
        `u.armResumeOnce()`,
        // 兜底:正常路径 scheduleApply 会在安装链启动后自己退出;走到这里说明没退出(测试判失败)
        `setTimeout(() => { console.log("STILL_ALIVE", JSON.stringify(u.snapshot())); process.exit(0) }, 30000)`,
      ].join("\n")
      const scriptPath = join(base, "child.mjs")
      writeFileSync(scriptPath, childScript, "utf8")
      const r = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        const c = spawn(process.execPath, [scriptPath], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
        let out = "", err = ""
        c.stdout.on("data", (b) => { out += String(b) })
        c.stderr.on("data", (b) => { err += String(b) })
        const killer = setTimeout(() => { try { c.kill() } catch {} }, 35000)
        c.on("exit", (code) => { clearTimeout(killer); resolve({ code, out, err }) })
      })
      expect(r.code, r.out + r.err).toBe(0)
      expect(r.out, "安装链启动后工坊应自己退出:" + r.out + r.err).not.toContain("STILL_ALIVE")
      const pkgVersion = () => {
        try { return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version } catch { return "" }
      }
      // 非 ASCII 目录经 PowerShell Start-Process 启动隐藏控制台的 helper,解压与清理可能要几秒
      const deadline = Date.now() + 90000
      while (Date.now() < deadline && (existsSync(upd) || !existsSync(join(dir, "marker.txt")) || pkgVersion() !== "9.9.9")) await new Promise((res) => setTimeout(res, 300))
      const failedLog = existsSync(join(upd, "apply-failed.log")) ? readFileSync(join(upd, "apply-failed.log"), "utf8") : ""
      expect(existsSync(join(dir, "marker.txt")), "payload 应解压到中文安装目录:" + r.out + r.err + " apply-failed=" + failedLog).toBe(true)
      expect(readFileSync(join(dir, "子目录", "文件.txt"), "utf8")).toBe("nihao\n")
      expect(pkgVersion(), "成功后 package.json 应更新到新版本:" + r.out + r.err + " apply-failed=" + failedLog).toBe("9.9.9")
      expect(existsSync(upd), "成功后应清掉 runtime/update(含 pending.json 与 helper)").toBe(false)
      // helper 最后一步 start "" start.cmd 会新起一个 cmd,等它把占位脚本跑完再删目录,免得撞上目录占用
      await new Promise((res) => setTimeout(res, 1500))
    } finally {
      for (let i = 0; i < 30; i++) {
        try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); break } catch (e) { if (i === 29) throw e; await new Promise((res) => setTimeout(res, 250)) }
      }
    }
  }, 180000)
})

describe("瘦身包解压:根 package.json 最后落盘(中途失败不会被当成已装好)", () => {
  const WIN = process.platform === "win32"
  const psExe = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const OLD_PKG = JSON.stringify({ name: "fake-workshop", version: "1.0.0" }) + "\n"
  const NEW_PKG = JSON.stringify({ name: "fake-workshop", version: "9.9.9" }) + "\n"

  test("extractUpdateScript 生成的脚本:package.json 先暂存、循环结束后最后才写、缺失时 throw;保留 zip-slip 校验与 Dispose;纯 ASCII", () => {
    const script = extractUpdateScript()
    expect(/^[\x00-\x7F]*$/.test(script), "生成的 ps1 必须纯 ASCII(update.mjs 以 ascii 写盘)").toBe(true)
    const fnAt = script.indexOf("function Expand-ZipEntry($e, $target) {")
    const openAt = script.indexOf("$arc = [IO.Compression.ZipFile]::OpenRead($Zip)")
    const tryAt = script.indexOf("try {")
    const initAt = script.indexOf("  $pkg = $null")
    const loopAt = script.indexOf("foreach ($e in $arc.Entries) {")
    const checkAt = script.indexOf("if ($null -eq $pkg) { throw 'update package is missing package.json' }")
    const finalAt = script.indexOf("Expand-ZipEntry $pkg $pkgPath")
    const finallyAt = script.indexOf("} finally { $arc.Dispose() }")
    for (const [name, at] of Object.entries({ fnAt, openAt, tryAt, initAt, loopAt, checkAt, finalAt, finallyAt })) {
      expect(at, "生成的脚本里找不到:" + name).toBeGreaterThanOrEqual(0)
    }
    // 局部函数定义在打开 zip 之前;暂存变量在 try 里、循环之前初始化
    expect(fnAt).toBeLessThan(openAt)
    expect(openAt).toBeLessThan(tryAt)
    expect(tryAt).toBeLessThan(initAt)
    expect(initAt).toBeLessThan(loopAt)
    // 缺失检查与最后一次提取都在循环之后、try 内、finally(Dispose)之前
    expect(checkAt).toBeGreaterThan(loopAt)
    expect(finalAt).toBeGreaterThan(checkAt)
    expect(finalAt).toBeLessThan(finallyAt)
    // 根 package.json 按规范化后的目标路径判定(./package.json 这类写法也逃不掉)
    expect(script).toContain("$pkgPath = [IO.Path]::GetFullPath([IO.Path]::Combine($root, 'package.json'))")
    expect(script).toContain("if ([String]::Equals($target, $pkgPath, [StringComparison]::OrdinalIgnoreCase)) { $pkg = $e; continue }")
    // 循环体内只解压普通条目:暂存的 package.json 在循环之后才写
    const loopBody = script.slice(loopAt, checkAt)
    expect(loopBody).toContain("Expand-ZipEntry $e $target")
    expect(loopBody).not.toContain("Expand-ZipEntry $pkg $pkgPath")
    expect(loopBody).not.toContain("ExtractToFile")
    // zip-slip 校验与 ExtractToFile 原样封在局部函数里,全文只此一处
    expect(script.match(/\[IO\.Compression\.ZipFileExtensions\]::ExtractToFile\(/g)?.length).toBe(1)
    const helper = script.slice(fnAt, openAt)
    expect(helper).toContain("[IO.Compression.ZipFileExtensions]::ExtractToFile($e, $target, $true)")
    expect(helper).toContain("if (-not $target.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw ('unsafe zip entry: ' + $e.FullName) }")
    expect(script).toContain("if ($rel.EndsWith('\\')) { continue }")
  })

  test.skipIf(!WIN)("直接执行 extractUpdateScript 生成的 ps1:中途失败/缺 package.json/./package.json 都返回非 0 且不改写旧 package.json;正常包能解开", () => {
    const base = mkdtempSync(join(tmpdir(), "neko_extract_ps1_"))
    try {
      const ps1 = join(base, "extract-update.ps1")
      writeFileSync(ps1, extractUpdateScript(), "ascii")
      const runExtract = (zipPath: string, dest: string) =>
        spawnSync(psExe, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "-Zip", zipPath, "-Dest", dest], {
          encoding: "utf8", windowsHide: true, timeout: 60000,
        })
      const oldPkgIn = (dest: string) => {
        writeFileSync(join(dest, "package.json"), OLD_PKG, "utf8")
        return () => JSON.parse(readFileSync(join(dest, "package.json"), "utf8")).version
      }

      // ① 中途失败:package.json 排在 zip 首位 + 后面 blocked.txt 的目标已是一个目录(ExtractToFile 必失败)
      const dirFail = join(base, "fail")
      mkdirSync(join(dirFail, "blocked.txt"), { recursive: true })
      const verFail = oldPkgIn(dirFail)
      const zipFail = join(base, "fail.zip")
      writeFileSync(zipFail, storedZip([
        ["package.json", Buffer.from(NEW_PKG)],
        ["src/studio/new.mjs", Buffer.from("export const NEW = 999\n")],
        ["blocked.txt", Buffer.from("cannot overwrite a directory\n")],
      ]))
      const rFail = runExtract(zipFail, dirFail)
      expect(rFail.status, "解压中途失败必须返回非 0:" + rFail.stdout + rFail.stderr).not.toBe(0)
      expect(verFail(), "失败时旧 package.json 不许被新版本覆盖").toBe("1.0.0")
      expect(readFileSync(join(dirFail, "src", "studio", "new.mjs"), "utf8"), "package.json 之前的条目应已解出").toBe("export const NEW = 999\n")
      expect(statSync(join(dirFail, "blocked.txt")).isDirectory(), "失败条目应原样保留").toBe(true)

      // ② 包内缺根 package.json:其余条目解完后抛错,返回非 0,旧 package.json 不动
      const dirNoPkg = join(base, "nopkg")
      mkdirSync(dirNoPkg, { recursive: true })
      const verNoPkg = oldPkgIn(dirNoPkg)
      const zipNoPkg = join(base, "nopkg.zip")
      writeFileSync(zipNoPkg, storedZip([
        ["marker.txt", Buffer.from("ok\n")],
        ["src/studio/new.mjs", Buffer.from("export const NEW = 999\n")],
      ]))
      const rNoPkg = runExtract(zipNoPkg, dirNoPkg)
      expect(rNoPkg.status, "缺 package.json 必须返回非 0:" + rNoPkg.stdout + rNoPkg.stderr).not.toBe(0)
      expect(verNoPkg(), "缺 package.json 时旧 package.json 不许被改写").toBe("1.0.0")
      expect(readFileSync(join(dirNoPkg, "marker.txt"), "utf8")).toBe("ok\n")

      // ③ ./package.json 这类写法也要被识别成根 package.json(按规范化后的目标路径比较),不能提前写出
      const dirDot = join(base, "dot")
      mkdirSync(join(dirDot, "blocked.txt"), { recursive: true })
      const verDot = oldPkgIn(dirDot)
      const zipDot = join(base, "dot.zip")
      writeFileSync(zipDot, storedZip([
        ["./package.json", Buffer.from(NEW_PKG)],
        ["blocked.txt", Buffer.from("cannot overwrite a directory\n")],
      ]))
      const rDot = runExtract(zipDot, dirDot)
      expect(rDot.status, "./package.json 中途失败也应返回非 0:" + rDot.stdout + rDot.stderr).not.toBe(0)
      expect(verDot(), "./package.json 不许在失败前被提前写出").toBe("1.0.0")

      // ④ 正常包:package.json 在 zip 首位也会最后落盘,其余文件内容正确
      const dirOk = join(base, "ok")
      mkdirSync(dirOk, { recursive: true })
      oldPkgIn(dirOk)
      const zipOk = join(base, "ok.zip")
      writeFileSync(zipOk, storedZip([
        ["package.json", Buffer.from(NEW_PKG)],
        ["marker.txt", Buffer.from("ok\n")],
        ["子目录/文件.txt", Buffer.from("nihao\n")],
      ]))
      const rOk = runExtract(zipOk, dirOk)
      expect(rOk.status, "正常包应成功:" + rOk.stdout + rOk.stderr).toBe(0)
      expect(JSON.parse(readFileSync(join(dirOk, "package.json"), "utf8")).version).toBe("9.9.9")
      expect(readFileSync(join(dirOk, "marker.txt"), "utf8")).toBe("ok\n")
      expect(readFileSync(join(dirOk, "子目录", "文件.txt"), "utf8")).toBe("nihao\n")
    } finally {
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 180000)

  test.skipIf(!WIN)("Windows 端到端:解压中途失败不写新 package.json、保留待装包续装;连续两次失败后写 update-slim-failed.json 并清 runtime/update", async () => {
    const base = mkdtempSync(join(tmpdir(), "neko_slim_midfail_"))
    const dir = join(base, "workshop")
    const upd = join(dir, "runtime", "update")
    const failLog = join(upd, "apply-failed.log")
    const failedMark = join(dir, "runtime", "update-slim-failed.json")
    try {
      mkdirSync(upd, { recursive: true })
      writeFileSync(join(dir, "package.json"), OLD_PKG, "utf8")
      // 令 ExtractToFile 失败:目标路径 blocked.txt 已是一个目录
      mkdirSync(join(dir, "blocked.txt"), { recursive: true })
      // zip 按真实顺序放:package.json(9.9.9) 最先、随后是新文件、最后是解压必失败的 blocked.txt
      const payload = storedZip([
        ["package.json", Buffer.from(NEW_PKG)],
        ["src/studio/new.mjs", Buffer.from("export const NEW = 999\n")],
        ["blocked.txt", Buffer.from("cannot be written over a directory\n")],
      ])
      writeFileSync(join(upd, "payload.zip"), payload)
      const sha = createHash("sha256").update(payload).digest("hex")
      writeFileSync(join(upd, "pending.json"), JSON.stringify({
        version: "9.9.9", sha, kind: "zip", verified: true, writtenAt: Date.now(), attempts: 0,
      }), "utf8")
      const childScript = [
        `import { readFileSync } from "node:fs"`,
        `import { join } from "node:path"`,
        `import { createUpdater } from ${JSON.stringify(pathToFileURL(join(ROOT, "src", "studio", "update.mjs")).href)}`,
        `const rootDir = ${JSON.stringify(dir)}`,
        // 与 wb-studio.mjs 同一个口径:APP_VERSION 从安装目录 package.json 读(旧 package.json → 旧版本 → 续装)
        `const appVersion = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")).version`,
        `const u = createUpdater({ rootDir, appVersion, stopEngine: () => {}, closeServer: () => {} })`,
        `u.armResumeOnce()`,
        // 兜底:前两轮正常路径安装链启动后工坊应自己退出;走到这里说明没退出(测试判失败)
        `setTimeout(() => { console.log("STILL_ALIVE", JSON.stringify(u.snapshot())); process.exit(0) }, 60000)`,
      ].join("\n")
      const scriptPath = join(base, "child.mjs")
      writeFileSync(scriptPath, childScript, "utf8")

      const launch = () => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        const c = spawn(process.execPath, [scriptPath], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
        let out = "", err = ""
        c.stdout.on("data", (b) => { out += String(b) })
        c.stderr.on("data", (b) => { err += String(b) })
        const killer = setTimeout(() => { try { c.kill() } catch {} }, 65000)
        c.on("exit", (code) => { clearTimeout(killer); resolve({ code, out, err }) })
      })
      const waitFor = async (cond: () => boolean, ms: number, step = 200) => {
        const end = Date.now() + ms
        while (Date.now() < end && !cond()) await new Promise((r) => setTimeout(r, step))
        return cond()
      }
      const logKeptThisRound = () => {
        try { return existsSync(failLog) && readFileSync(failLog, "utf8").includes("payload kept for resume on next start") } catch { return false }
      }
      const pendingAttempts = () => JSON.parse(readFileSync(join(upd, "pending.json"), "utf8")).attempts
      const pkgVersion = () => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version

      // 第一轮:pending attempts 0 → 1;helper 解压中途失败,旧 package.json 不被改写
      const r1 = await launch()
      expect(r1.code, r1.out + r1.err).toBe(0)
      expect(r1.out, "安装链启动后工坊应自己退出:" + r1.out + r1.err).not.toContain("STILL_ALIVE")
      expect(await waitFor(logKeptThisRound, 90000), "第一轮 helper 应解压失败并在日志里留下 payload kept").toBe(true)
      expect(pkgVersion(), "中途失败不该把 package.json 改成新版本(否则下次启动会误判已装好并清包)").toBe("1.0.0")
      expect(readFileSync(join(dir, "src", "studio", "new.mjs"), "utf8"), "package.json 之前的条目应已解出").toBe("export const NEW = 999\n")
      expect(existsSync(join(upd, "payload.zip")), "失败应保留 payload.zip 待续装").toBe(true)
      expect(existsSync(join(upd, "pending.json")), "失败应保留 pending.json 待续装").toBe(true)
      expect(pendingAttempts(), "续装次数应递增到 1").toBe(1)

      // 第二轮:等第一轮 helper 真正退出后再发起;attempts 1 → 2,再次失败仍保留待装包
      await new Promise((r) => setTimeout(r, 500))
      rmSync(failLog, { force: true }) // 清掉上一轮日志,轮询到的 payload kept 必定属于本轮
      const r2 = await launch()
      expect(r2.code, r2.out + r2.err).toBe(0)
      expect(r2.out, "安装链启动后工坊应自己退出:" + r2.out + r2.err).not.toContain("STILL_ALIVE")
      expect(await waitFor(logKeptThisRound, 90000), "第二轮 helper 应再次失败并留下 payload kept").toBe(true)
      expect(pkgVersion(), "第二轮失败后版本号仍是旧的").toBe("1.0.0")
      expect(pendingAttempts(), "续装次数应递增到 2").toBe(2)
      expect(existsSync(join(upd, "payload.zip")), "第二轮失败仍保留 payload.zip").toBe(true)

      // 第三轮:attempts>=2 → resumePendingUpdate 写出 runtime/update-slim-failed.json 并清掉 runtime/update 后 return,
      // 不会再调度安装链、也不会自己退出工坊 → 轮询到标记后主动 kill 子进程
      await new Promise((r) => setTimeout(r, 500))
      const c3 = spawn(process.execPath, [scriptPath], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
      let out3 = "", err3 = ""
      c3.stdout.on("data", (b) => { out3 += String(b) })
      c3.stderr.on("data", (b) => { err3 += String(b) })
      try {
        expect(await waitFor(() => existsSync(failedMark) && !existsSync(upd), 60000), "第三轮应写出 update-slim-failed.json 并清掉 runtime/update:" + out3 + err3).toBe(true)
        expect(JSON.parse(readFileSync(failedMark, "utf8")).version, "持久化失败标记应记下目标版本").toBe("9.9.9")
        expect(existsSync(upd), "两次失败后待装包与 pending.json 应被丢弃").toBe(false)
      } finally {
        try { c3.kill() } catch {}
        await new Promise<void>((resolve) => {
          if (c3.exitCode !== null) return resolve()
          c3.once("exit", () => resolve())
          setTimeout(() => resolve(), 5000)
        })
      }
      expect(out3, "第三轮 resumePendingUpdate 写完标记就 return,工坊进程不应自行退出:" + err3).not.toContain("STILL_ALIVE")
      expect(pkgVersion(), "两次失败后仍是旧版本(下次检查更新会按 update-slim-failed.json 改用完整安装包)").toBe("1.0.0")
    } finally {
      for (let i = 0; i < 30; i++) {
        try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); break } catch (e) { if (i === 29) throw e; await new Promise((res) => setTimeout(res, 250)) }
      }
    }
  }, 240000)
})

describe("瘦身包选择与回退(源码断言 + 纯逻辑)", () => {
  test("两条轨道分开解析/验签/测速:updateState.sources 只放选中的轨道,另一条留在 updateTracks 里供回退", () => {
    expect(UPDATE_SRC).toContain("let updateTracks = {")
    expect(UPDATE_SRC).toContain("slim: { trust:")
    expect(UPDATE_SRC).toContain("full: { trust:")
    const check = between("async function checkUpdate()", "function updateTotalBytes()")
    expect(check).toContain('let slimCands = list.filter((s) => s.track === "slim" && !s.unusable)')
    expect(check).toContain('const fullCands = list.filter((s) => s.track !== "slim" && !s.unusable)')
    expect(check).toContain("updateState.sources = usable")
    expect(check).toContain("updateTracks = {")
    expect(check).not.toContain("只在 GitHub 发布")
  })
  test("回退完整安装包前重新对 full 轨道验签,重置 trustSha/trustSize/total/received/kind;不退回正文哈希或双渠道互证", () => {
    const run = between("async function runUpdate()", "// 断点续装的武装")
    expect(run).toContain('if (!res.done && updateTracks.chosen === "slim")')
    expect(run).toContain("const fullCands = (updateTracks.full.sources || []).filter((s) => s && !s.unusable)")
    expect(run).toContain("const fullTracks = await manifestTrust(fullCands, target)")
    expect(run).toContain("const fullTrust = fullTracks.full")
    expect(run).toContain("else if (fullTrust.ok && fullTrust.sha)")
    expect(run).toContain("updateState.trustSha = String(fullTrust.sha")
    expect(run).toContain("updateState.trustSize = Number(fullTrust.size")
    expect(run).toContain("updateState.received = 0")
    expect(run).toContain("updateState.percent = 0")
    expect(run).toContain("updateState.total = 0")
    expect(run).toContain('updateState.kind = "exe"')
    expect(run).toContain("updateState.sources = fullCands")
    const fallback = run.slice(run.indexOf('if (!res.done && updateTracks.chosen === "slim")'), run.indexOf("if (res.done) return updSnapshot()"))
    expect(fallback, "回退不得靠正文哈希/双渠道互证").not.toContain("expectedSha256")
    expect(fallback).not.toContain("planUpdateTarget")
  })
  test("WB_UPDATE_FEED 支持瘦身包资产 + 内联清单(单文件 slim 轨道,与 full 资产分开)", () => {
    const resolve = between("async function resolveReleaseSources", "async function manifestTrust")
    expect(resolve).toContain("const feedSlim = slimOf(feedAll)")
    expect(resolve).toContain('out.push(slimSource("feed", feedVer, j.notes || "", feedSlim, j.manifestUrl || "", j.manifest || null))')
    expect(resolve).toContain("const feedAssets = feedAll.filter((a) => !(a && a.name === slimAssetName))")
    expect(resolve).toContain('track: "slim"')
    expect(resolve).toContain('track: "full"')
  })
  test("build_payload --update-out:先删旧产物、verify 全绿后原样复制并核对哈希;build_stage 传 --update-out 并记录 UPDATE_BYTES/UPDATE_SHA256", () => {
    const bp = readFileSync(join(ROOT, "workbench", "build_payload.py"), "utf8")
    expect(bp).toContain('--update-out')
    const firstDel = bp.indexOf('if a.update_out and os.path.exists(a.update_out):')
    const verifyAt = bp.indexOf("count, missing, small, leaked, clobber, outside = verify(a.out)")
    const copyAt = bp.indexOf("shutil.copyfile(a.out, upd)")
    expect(firstDel).toBeGreaterThan(0)
    expect(firstDel).toBeLessThan(bp.indexOf("commit = resolve_ref(a.tag)"))
    expect(verifyAt).toBeGreaterThan(0)
    expect(copyAt).toBeGreaterThan(verifyAt)
    expect(bp).toContain("if h_src != h_upd or os.path.getsize(upd) != size:")
    // 根 package.json 重排:写在 BUILD_INFO.json 之后、verify/复制 --update-out 之前(复制的是同一份字节)
    const buildInfoAt = bp.indexOf('z.writestr("BUILD_INFO.json"')
    const moveAt = bp.indexOf("move_package_json_last(a.out)")
    expect(buildInfoAt).toBeGreaterThan(0)
    expect(moveAt, "BUILD_INFO.json 之后要把根 package.json 挪到 zip 最后一个条目").toBeGreaterThan(buildInfoAt)
    expect(verifyAt).toBeGreaterThan(moveAt)
    expect(copyAt).toBeGreaterThan(moveAt)
    // 四张口径表保持原样(linux-package.test.ts 从源码解析它们)
    expect(bp).toContain('FORBIDDEN = ["market-corpus/", "tools/probes/",')
    expect(bp).toContain('NOT_PACKAGED = ["wb-studio.config.json"]')
  })
  pyTest("build_payload:生成的包根 package.json 排在 zip 最后一个条目(在源码、_zcode/*、BUILD_INFO.json 之后),其余条目内容/顺序/压缩方式不变,缺 package.json 拒出包", () => {
    const r = py(String.raw`
import io, contextlib, os, shutil, tempfile, zipfile

work = tempfile.mkdtemp(prefix="neko_payload_order_")
try:
    def make_archive(entries):
        def _archive(tag, path):
            with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
                for name, data, ctype in entries:
                    zi = zipfile.ZipInfo(name, date_time=(2026, 1, 2, 3, 4, 6))
                    zi.compress_type = ctype
                    zi.external_attr = (0o755 if name == "start.sh" else 0o644) << 16
                    z.writestr(zi, data)
        return _archive

    def add_fake_zcode(zip_path, zcode_dir):
        with zipfile.ZipFile(zip_path, "a", zipfile.ZIP_DEFLATED) as z:
            z.writestr("_zcode/node.exe", b"NODE" * 100)
            z.writestr("_zcode/LICENSE", b"Node license\n")
        return 2

    seen = []
    def fake_verify(zip_path):
        with zipfile.ZipFile(zip_path) as z:
            seen.append(z.namelist()[-1])
        return 9, [], [], [], [], []

    old = {k: getattr(bp, k) for k in ("resolve_ref", "git_archive", "add_zcode", "verify")}
    old_argv = sys.argv

    def run_main(out, upd, entries):
        bp.resolve_ref = lambda ref: "0" * 40
        bp.git_archive = make_archive(entries)
        bp.add_zcode = add_fake_zcode
        bp.verify = fake_verify
        sys.argv = ["build_payload.py", "--tag", "v9.9.9", "--out", out, "--update-out", upd, "--zcode", os.path.join(work, "fake-zcode")]
        buf, err = io.StringIO(), io.StringIO()
        code = 0
        try:
            with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(err):
                code = bp.main()
        except SystemExit as e:
            code = e.code
        finally:
            sys.argv = old_argv
            for k, v in old.items():
                setattr(bp, k, v)
        return code, buf.getvalue(), err.getvalue()

    entries = [
        ("LICENSE", b"MIT\n", zipfile.ZIP_DEFLATED),
        ("README.md", "readme\n".encode("utf-8"), zipfile.ZIP_DEFLATED),
        ("package.json", b'{"name":"fake","version":"9.9.9"}\n', zipfile.ZIP_DEFLATED),
        ("src/studio/update.mjs", b"export const UPDATED = 1\n", zipfile.ZIP_DEFLATED),
        ("start.sh", b"#!/bin/sh\n", zipfile.ZIP_DEFLATED),
        ("wb-studio.mjs", b"// fake studio\n", zipfile.ZIP_DEFLATED),
        ("icon.ico", b"ICO" * 64, zipfile.ZIP_STORED),
        ("使用说明.txt", "说明\n".encode("utf-8"), zipfile.ZIP_DEFLATED),
    ]
    out = os.path.join(work, "payload.zip")
    upd = os.path.join(work, "N.E.K.O.Workbench-Update.zip")
    rc, so, se = run_main(out, upd, entries)
    with zipfile.ZipFile(out) as z:
        infos = [(i.filename, i.compress_type, i.date_time, i.external_attr, z.read(i)) for i in z.infolist()]
    by_name = {x[0]: x for x in infos}
    with open(out, "rb") as f1, open(upd, "rb") as f2:
        upd_same = f1.read() == f2.read()
    first_seen = list(seen)

    out2 = os.path.join(work, "payload2.zip")
    upd2 = os.path.join(work, "update2.zip")
    rc2, so2, se2 = run_main(out2, upd2, [e for e in entries if e[0] != "package.json"])
    emit({
        "rc": rc, "stderr": se,
        "names": [x[0] for x in infos],
        "last": infos[-1][0],
        "verify_seen": first_seen,
        "upd_same": upd_same,
        "pkg": by_name["package.json"][4].decode("utf-8"),
        "contents_ok": all(by_name[n][4] == d for n, d, _c in entries),
        "meta_ok": all(by_name[n][1] == c and by_name[n][2] == (2026, 1, 2, 3, 4, 6) for n, _d, c in entries),
        "start_sh_mode_ok": by_name["start.sh"][3] == (0o755 << 16),
        "missing": {
            "rc": rc2, "stderr": se2,
            "out_gone": not os.path.exists(out2), "upd_gone": not os.path.exists(upd2),
            "verify_seen": list(seen),
        },
    })
finally:
    shutil.rmtree(work, ignore_errors=True)
`)
    expect(r.rc, String(r.stderr)).toBe(0)
    expect(r.stderr, "正常出包不该有报错").toBe("")
    // package.json 本来排在源码中间,被挪到最后:其余条目保持原顺序,之后追加的 _zcode/*、BUILD_INFO.json 排在它前面
    expect(r.names).toEqual([
      "LICENSE", "README.md", "src/studio/update.mjs", "start.sh", "wb-studio.mjs", "icon.ico", "使用说明.txt",
      "_zcode/node.exe", "_zcode/LICENSE", "BUILD_INFO.json", "package.json",
    ])
    expect(r.last).toBe("package.json")
    expect(r.verify_seen, "verify 看到的是重排后的包(package.json 已在最后)").toEqual(["package.json"])
    expect(r.upd_same, "--update-out 与 payload.zip 逐字节相同(同样 package.json 最后)").toBe(true)
    expect(r.pkg).toContain('"version":"9.9.9"')
    expect(r.contents_ok, "重排不得改动任何条目的字节").toBe(true)
    expect(r.meta_ok, "重排保留原压缩方式与时间戳").toBe(true)
    expect(r.start_sh_mode_ok, "重排保留原 Unix 权限位").toBe(true)
    // 包内缺根 package.json:重排闸拒出包,产物与 update-out 都不留,且不会走到 verify
    expect(r.missing.rc, "缺 package.json 必须拒出包").not.toBe(0)
    expect(String(r.missing.rc)).toContain("package.json")
    expect(r.missing.out_gone).toBe(true)
    expect(r.missing.upd_gone).toBe(true)
    expect(r.missing.verify_seen.length, "拒出包发生在 verify 之前").toBe(1)
  })
})
