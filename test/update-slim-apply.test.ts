import { describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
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
    const iTar = apply.indexOf('tar.exe" -xf "${filePath}" -C "${__dirname}"')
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
    expect(resume).toContain('j.kind === "zip" && (Number(j.attempts) || 0) >= 2')
    expect(resume).toContain("rememberSlimApplyFailed(j.version)")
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
