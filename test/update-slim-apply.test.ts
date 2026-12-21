import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { stopChildrenScript } from "../src/studio/update.mjs"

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
    const iTar = apply.indexOf("Expand-Archive -LiteralPath 'runtime\\\\update\\\\payload.zip' -DestinationPath '.' -Force")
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
      const payload = storedZip([["marker.txt", Buffer.from("ok\n")], ["子目录/文件.txt", Buffer.from("nihao\n")]])
      writeFileSync(join(upd, "payload.zip"), payload)
      const sha = createHash("sha256").update(payload).digest("hex")
      writeFileSync(join(upd, "pending.json"), JSON.stringify({
        version: "9.9.9", sha, kind: "zip", verified: true, writtenAt: Date.now(), attempts: 0,
      }), "utf8")
      const childScript = [
        `import { createUpdater } from ${JSON.stringify(pathToFileURL(join(ROOT, "src", "studio", "update.mjs")).href)}`,
        // 安装目录含中文:直接写进脚本字面量,不走 argv(Bun 的 spawn 在 windowsHide 下会写坏非 ASCII 参数)
        `const rootDir = ${JSON.stringify(dir)}`,
        `const u = createUpdater({ rootDir, appVersion: "1.0.0", stopEngine: () => {}, closeServer: () => {} })`,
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
      // 非 ASCII 目录经 PowerShell Start-Process 启动隐藏控制台的 helper,解压与清理可能要几秒
      const deadline = Date.now() + 90000
      while (Date.now() < deadline && (existsSync(upd) || !existsSync(join(dir, "marker.txt")))) await new Promise((res) => setTimeout(res, 300))
      const failedLog = existsSync(join(upd, "apply-failed.log")) ? readFileSync(join(upd, "apply-failed.log"), "utf8") : ""
      expect(existsSync(join(dir, "marker.txt")), "payload 应解压到中文安装目录:" + r.out + r.err + " apply-failed=" + failedLog).toBe(true)
      expect(readFileSync(join(dir, "子目录", "文件.txt"), "utf8")).toBe("nihao\n")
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
    // 四张口径表保持原样(linux-package.test.ts 从源码解析它们)
    expect(bp).toContain('FORBIDDEN = ["market-corpus/", "tools/probes/",')
    expect(bp).toContain('NOT_PACKAGED = ["wb-studio.config.json"]')
  })
})
