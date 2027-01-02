// 拆分自 wb-studio.mjs(#23):内置更新(检查 → 下载 → 安装、断点续装)逐字搬来。
// 不导出可变单例:状态封在 createUpdater 的闭包里,由 wb-studio.mjs 在模块作用域建一个实例持有;
// 需要的外部依赖(rootDir / APP_VERSION / stopEngine / closeServer)由调用方传进来。
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  expectedSha256, verifyUpdateIntegrity, isLocalUpdateFeed, isOtherPlatformAsset, pickReleaseAsset, cmpVersion,
  planUpdateTarget, verifyUpdateManifest, UPDATE_TRUST, volumeSet, wholeOfVolumes, concatFiles, freeDiskBytes,
  volumeMergeSpaceProblem, manifestMismatch, SETUP_EXE_NAME, SLIM_UPDATE_NAME, slimInstallBlockers,
} from "../../wb-agent-lib.mjs"

// 瘦身包(zip)解压前停掉本文件夹里残留的子进程(与 install.cmd :stop_workshop 同一个思路,只管可执行文件在
// 安装目录里的那些:_zcode\node.exe、_py\python.exe 等),否则占着文件时 tar 覆盖会失败。纯 ASCII 的独立 .ps1。
export function stopChildrenScript() {
  return "param([Parameter(Mandatory=$true)][string]$Root)\r\n" +
    "$ErrorActionPreference = 'SilentlyContinue'\r\n" +
    "$prefix = ($Root.TrimEnd('\\') + '\\').ToLowerInvariant()\r\n" +
    "$procs = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.ExecutablePath -and $_.ExecutablePath.ToLowerInvariant().StartsWith($prefix) }\r\n" +
    "foreach ($p in $procs) { & \"$env:SystemRoot\\System32\\taskkill.exe\" /PID $p.ProcessId /T /F | Out-Null }\r\n" +
    "exit 0\r\n"
}

// 瘦身包(zip)解压:用 .NET ZipFile 按 Unicode 逐项解出并覆盖已有文件,不依赖系统 ACP/tar 对中文名参数的转换
// (英文版 Windows 的 ACP=1252 会把 tar 参数里的中文包内文件名写坏)。纯 ASCII 的独立 .ps1,带 zip-slip 前缀校验。
// 根目录 package.json 要最后才写:它是「装好了」的判定依据(下次启动按 APP_VERSION 判断版本),排在别的条目前面时
// 中途解压失败(磁盘满/文件被占用)会留下新版本号,导致旧代码把半截安装当成已装好并清掉待装包。
// 先暂存起来、其余条目全部解完(且确认包里有它)之后才落盘;中途任何失败都会在它写出前抛错,进程返回非 0。
export function extractUpdateScript() {
  return [
    "param([Parameter(Mandatory=$true)][string]$Zip, [Parameter(Mandatory=$true)][string]$Dest)",
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    "$root = [IO.Path]::GetFullPath($Dest)",
    "$rootPrefix = $root.TrimEnd('\\') + '\\'",
    "$pkgPath = [IO.Path]::GetFullPath([IO.Path]::Combine($root, 'package.json'))",
    "function Expand-ZipEntry($e, $target) {",
    "  if (-not $target.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw ('unsafe zip entry: ' + $e.FullName) }",
    "  $dir = [IO.Path]::GetDirectoryName($target)",
    "  if ($dir -and -not [IO.Directory]::Exists($dir)) { [IO.Directory]::CreateDirectory($dir) | Out-Null }",
    "  [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $target, $true)",
    "}",
    "$arc = [IO.Compression.ZipFile]::OpenRead($Zip)",
    "try {",
    "  $pkg = $null",
    "  foreach ($e in $arc.Entries) {",
    "    $rel = $e.FullName.Replace('/', '\\')",
    "    if ($rel.EndsWith('\\')) { continue }",
    "    $target = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $rel))",
    "    if ([String]::Equals($target, $pkgPath, [StringComparison]::OrdinalIgnoreCase)) { $pkg = $e; continue }",
    "    Expand-ZipEntry $e $target",
    "  }",
    "  if ($null -eq $pkg) { throw 'update package is missing package.json' }",
    "  Expand-ZipEntry $pkg $pkgPath",
    "} finally { $arc.Dispose() }",
    // 全部条目(含最后落盘的 package.json)写完才算成功:此后才按随包附带的精确名单+旧哈希清理废弃程序文件
    // (workbench/cleanup-retired.ps1 + retired-files.json;只删名单内且哈希对得上的单个文件,不碰用户数据)。
    // 解压中途失败会在上一行就抛错退出,走不到这里;脚本缺失或清理出错都不影响已完成的更新(只记日志)。
    "$cleanup = [IO.Path]::Combine($root, 'workbench\\cleanup-retired.ps1')",
    "if ([IO.File]::Exists($cleanup)) {",
    "  try { & $cleanup -Root $root } catch { Write-Output ('retired cleanup failed: ' + $_.Exception.Message) }",
    "}",
    "exit 0",
  ].join("\r\n") + "\r\n"
}

export function createUpdater({ rootDir, appVersion, stopEngine, closeServer, canExit }) {
  const __dirname = rootDir
  const APP_VERSION = appVersion
  // 退出前的互斥闸:沙箱正在一键安装部署或试运行时,更新安装链与断点续装都不许退出本进程(会把正在跑的部署/试运行杀掉)。
  // canExit 返回 true/空 表示可以退出;返回 false 表示被挡(用默认文案);返回非空字符串表示被挡并给出人话原因(如「沙箱正在试运行」)。
  // 没传(F 的既有单测与别的调用方)一律当作可以退出
  function leaveBlock() {
    if (typeof canExit !== "function") return ""
    let r
    try { r = canExit() } catch { return "" }
    if (r === false) return "沙箱正在安装部署"
    return typeof r === "string" ? r : ""
  }

  // ---------- 内置更新:共享状态必须放在模块作用域 ----------
  // 这些声明原先写在 createServer 回调里面:每来一个请求就重新生成一份 updateState,
  // 于是「POST 启动下载」改的是那一次请求的副本,页面轮询「GET /api/update」读到的永远是
  // 新建副本的 idle —— 进度条、测速、校验相位全都不显示(用户报「点更新没反应」的另一半原因)。
  // 提到模块级后,同一个实例的更新过程对任何请求都可见;定时器与并发闸也跟着共享。

  // 说明:官方发布产物是自解压 Setup.exe(支持 --silent)。运行中的 bun.exe 会被占用,
  // 所以先落盘,再交给一个等待本进程退出的 cmd 去安装,装完自动启动新版本并删临时文件。
  const GH_REPO = "fengdiehualian/neko-plugin-workshop"
  const GITEE_REPO = "maple-butterfly-flower-love/neko-plugin-workshop"
  // 非 Windows 不做自更新:上面的安装链整个是批处理(cmd.exe / tasklist / tar.exe),那边没有对应物。
  // Linux 版已暂停更新:不再随版本发布新的 Linux 安装包。检查更新照常(能提示有新版本);
  // 「开始更新」到 runUpdate 就停下,只告知 Linux 版已暂停更新 —— 不下载、不落盘、不退出,也不再引导下载或安装
  // (这句在所有非 Windows 平台上都会出现,不只有 Linux)
  const MANUAL_UPDATE_HINT =
    `Linux 版已暂停更新:不再随版本发布新的 Linux 安装包,当前版本可以照常使用,无需下载或安装更新。`
  const UPDATE_DIR = join(__dirname, "runtime", "update")
  // 瘦身包续装多次失败后记在这个持久化文件里(不在 runtime/update 里:那里每次下载/丢弃都会被清掉):
  // 工坊重启后仍然记得这个版本上次连续解压失败,下一次检查更新直接改走完整安装包
  const SLIM_FAILED_FILE = join(__dirname, "runtime", "update-slim-failed.json")
  const updateState = {
    phase: "idle", // idle|checking|testing|downloading|merging|verifying|extracting|applying|done|error
    kind: "", // exe | zip
    current: APP_VERSION,
    latest: "",
    source: "",
    notes: "",
    percent: 0,
    received: 0,
    total: 0,
    speed: 0,
    speeds: {}, // 通道测速结果 {github: 字节/秒, gitee: 字节/秒}
    error: "",
    checkedAt: 0,
    sources: [],
    startedAt: 0,
    expectedSha: "", // 发布说明里声明的 SHA256(下载前就能拿到)
    actualSha: "", // 本地对下载文件实算的 SHA256
    verified: false, // 校验通过才允许 scheduleApply
    trustSha: "", // 已验签清单里的 SHA256(issue #12:这才是优先依据)
    trustSize: 0, // 已验签清单里声明的资产字节数:进度条分母的权威来源(码云 latest 附件的 size 是 null,靠它算 total 会恒 0)
    trustRoot: "", // manifest | agreement | ""
    blockReason: "", // 信任根不足时的人工可读原因(自动更新会被挡在这里)
  }
  let updateTimer = null
  let updateRunning = false
  // 断点续装在查 pending.json / 复核哈希的这段时间里置真:snapshot().running 与一键部署的预检据此互斥
  let resumeBusy = false
  // 本次更新里上次残留的更新包能不能安全复用:不能(已清理、需要重新下载)时置 "redownload",
  // scheduleApply 因沙箱占用被挡下时据此在错误文案里说清下一步(要不要重新下载)
  let pkgReuseNote = ""
  // 下载取消闸(POST /api/update {action:"cancel"} 置位并 abort):downloadOne 的 fetch 与读循环挂同一 signal,
  // 取消时挂起的 reader.read() 立刻以 AbortError 退出——连接停滞(无新数据)也即时生效,不用等 30s 停滞看门狗。
  // 每次 runUpdate 开始时重建,取消后不换源、状态复位 idle,让界面回到可重试状态
  let updateCancelFlag = { cancelled: false, ctrl: new AbortController() }
  // 断点续装的触发闸:resumePendingUpdate 声明在 createServer 回调作用域里(update 系函数的既有 quirky),
  // listen 回调看不见它;改为首个页面/health 请求进来时武装——语义也更对:窗口真开出来了才查有没有没装完的更新
  let pendingResumeArmed = false
  // v1.2.94:两条更新轨道(slim = 程序更新包 ~40MB;full = Setup.exe 整包/分卷)。
  // checkUpdate 分别验签/判定;updateState.sources 只放选中的那条轨道(测速与下载不会把两条轨道的哈希混在一起),
  // 另一条轨道的候选留在这里,瘦身包下载/校验失败时据此回退到同一张签名清单顶层的完整包。
  let updateTracks = {
    chosen: "full",
    slim: { trust: { ok: false, sha: "", size: 0, extras: null, fatal: false, reason: "" }, sources: [] },
    full: { trust: { ok: false, sha: "", size: 0, fatal: false, reason: "" }, sources: [] },
  }
  // 瘦身包解压续装多次失败后置为对应版本号:下一次「检查更新」跳过瘦身轨道、回退完整安装包。
  // 同时写到 runtime/update-slim-failed.json:重启后 load 回来,不会每重启一次就重下 ~40MB 再失败一轮。
  let slimApplyFailedVersion = ""
  function loadSlimApplyFailed() {
    if (slimApplyFailedVersion) return slimApplyFailedVersion
    try {
      const j = JSON.parse(readFileSync(SLIM_FAILED_FILE, "utf8"))
      return String((j && j.version) || "")
    } catch { return "" }
  }
  function rememberSlimApplyFailed(version) {
    slimApplyFailedVersion = String(version || "")
    try {
      mkdirSync(join(__dirname, "runtime"), { recursive: true })
      writeFileSync(SLIM_FAILED_FILE, JSON.stringify({ version: slimApplyFailedVersion, failedAt: Date.now() }), "utf8")
    } catch {}
  }

  // ---------- 内置更新:检查 → 下载(GitHub 优先,码云兜底) → 安装 ----------

  // cmpVersion 改用 wb-agent-lib 里那一份(以前 studio 和 plan 各算各的,版本比较语义会漂)

  function updSnapshot() {
    return {
      ok: true,
      pid: process.pid,
      phase: updateState.phase,
      current: updateState.current,
      latest: updateState.latest,
      source: updateState.source,
      notes: updateState.notes,
      percent: updateState.percent,
      received: updateState.received,
      total: updateState.total,
      speed: updateState.speed,
      speeds: { ...(updateState.speeds || {}) },
      error: updateState.error,
      expectedSha: updateState.expectedSha,
      actualSha: updateState.actualSha,
      verified: updateState.verified,
      trustSha: updateState.trustSha,
      trustRoot: updateState.trustRoot,
      blockReason: updateState.blockReason,
      checkedAt: updateState.checkedAt,
      hasUpdate: !!updateState.latest && cmpVersion(updateState.latest, updateState.current) > 0,
      // 本平台是否支持自动更新:目前只有 Windows 有安装链,Linux 版已暂停更新(前端据此不引导下载/安装);不动既有键序
      autoUpdate: process.platform === "win32",
      // 更新正在跑,或者断点续装正在检查/复核(一键安装部署的预检据此 429 update_running);必须留在最后一个键(键序断言见 test/sandbox-setup.test.ts)
      running: !!(updateRunning || resumeBusy),
    }
  }

  async function fetchJSON(url, timeoutMs = 6000) {
    const headers = { "user-agent": "neko-workshop/" + APP_VERSION, accept: "application/json" }
    // 环境里可能有失效的 HTTP_PROXY(公司代理/加速器残留):先按默认走,失败再显式绕过代理重试一次。
    // 每次尝试都必须有超时——否则代理挂住时 fetch 永远不返回,前端就卡在"检查中…"。
    const attempts = [{ headers, redirect: "follow" }, { headers, redirect: "follow", proxy: "" }]
    let lastErr = null
    for (const opt of attempts) {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeoutMs)
      try {
        const r = await fetch(url, { ...opt, signal: ctrl.signal })
        if (!r.ok) throw new Error("HTTP " + r.status)
        return await r.json()
      } catch (e) {
        lastErr = e?.name === "AbortError" ? new Error("请求超时") : e
      } finally {
        clearTimeout(timer)
      }
    }
    throw lastErr || new Error("fetch failed")
  }

  // 返回 [{source, version, notes, assets:[{name,url,size,digest}], manifestUrl, track?}]
  // track: "slim" = 程序更新包 N.E.K.O.Workbench-Update.zip(单文件 ~40MB);"full" = Setup.exe(整包/分卷)。
  // 两条轨道各自成候选:同版本的 slim 哈希与 Setup.exe 不同,不能混在同一个 sources 数组里比哈希。
  async function resolveReleaseSources() {
    const out = []
    const slimAssetName = UPDATE_TRUST.slimAsset || SLIM_UPDATE_NAME
    const slimOf = (all) => (Array.isArray(all) ? all : []).find((a) => a && a.name === slimAssetName && !isOtherPlatformAsset(a.name))
    const slimSource = (source, version, notes, a, manifestUrl, inlineManifest) => ({
      source,
      track: "slim",
      version,
      notes,
      assets: [{
        name: a.name,
        url: a.browser_download_url || a.url || "",
        size: a.size == null ? 0 : a.size,
        digest: a.digest || a.sha256 || "",
      }],
      // 与分卷源的 whole 同形:清单核的是这一整份瘦身包(名字 + 渠道声明的体积,没报体积记 0 不核体积)
      whole: { name: a.name, size: Number(a.size) || 0 },
      manifestUrl: manifestUrl || "",
      ...(inlineManifest ? { manifest: inlineManifest } : {}),
    })
    // 开发者/离线测试:WB_UPDATE_FEED 指向一个本地 JSON(不暴露给 UI)。
    // 这个环境变量等于「换个地方下包」,写什么就装什么 → 必须限死只允许本机,
    // 且校验值仍由 downloadFrom 强制比对(签名清单/资产里的 sha256,否则下完拒装)。
    if (process.env.WB_UPDATE_FEED) {
      const feed = String(process.env.WB_UPDATE_FEED)
      if (!isLocalUpdateFeed(feed)) {
        console.warn("[wb-studio] 已忽略非本机 WB_UPDATE_FEED(只允许 file:/127.0.0.1/localhost):", feed.slice(0, 80))
      } else {
        try {
          const j = await fetchJSON(feed)
          // 本机演练源可以内联一份已签好的清单(manifest 字段),这样能连着验签逻辑一起测
          const feedAll = j.assets || []
          const feedSlim = slimOf(feedAll)
          const feedVer = String(j.version || "").replace(/^v/i, "")
          if (feedSlim && j.version) {
            out.push(slimSource("feed", feedVer, j.notes || "", feedSlim, j.manifestUrl || "", j.manifest || null))
          }
          // full 轨道:排除瘦身包资产后照老规矩;源里的资产全是 Setup.exe 的分卷时,核清单按拼出来的整包算
          const feedAssets = feedAll.filter((a) => !(a && a.name === slimAssetName))
          if (feedAssets.length) {
            const feedVols = volumeSet(feedAssets, SETUP_EXE_NAME)
            const useVols = !!feedVols && feedVols.length === feedAssets.length
            out.push({
              source: "feed",
              track: "full",
              version: feedVer,
              notes: j.notes || "",
              assets: (useVols ? feedVols : feedAssets).map((a) => ({ ...a, url: a.url || a.browser_download_url || "", digest: a.digest || a.sha256 || "" })),
              ...(useVols ? { whole: wholeOfVolumes(feedVols, SETUP_EXE_NAME) } : {}),
              manifestUrl: j.manifestUrl || "",
              manifest: j.manifest || null,
            })
          }
        } catch (e) {
          console.warn("[wb-studio] 更新测试源不可用:", e.message)
        }
      }
    }
    try {
      const j = await fetchJSON(`https://api.github.com/repos/${GH_REPO}/releases/latest`)
      // 优先用绿色包 zip(解压即更新),没有 zip 再用自解压 exe;别的平台/架构的包(Linux、macOS、arm64)一律跳过
      const asset = pickReleaseAsset(j.assets || [])
      const man = (j.assets || []).find((a) => a.name === UPDATE_TRUST.manifestAsset)
      if (asset && j.tag_name) {
        out.push({
          source: "github",
          track: "full",
          version: String(j.tag_name).replace(/^v/i, ""),
          notes: j.body || "",
          // digest 是 GitHub 自己给资产的摘要;以前被丢掉了,于是 expectedSha256 里那条分支是死代码
          assets: [{ name: asset.name, url: asset.browser_download_url, size: asset.size, digest: asset.digest || "" }],
          manifestUrl: man ? man.browser_download_url : "",
        })
      }
      // 程序更新包(瘦身包)按精确名找;老客户端挑不到它(名字不命中旧正则)
      const slim = slimOf(j.assets || [])
      if (slim && j.tag_name) {
        out.push(slimSource("github", String(j.tag_name).replace(/^v/i, ""), j.body || "", slim, man ? man.browser_download_url : ""))
      }
    } catch (e) {
      console.warn("[wb-studio] GitHub 版本检查失败:", e.message)
    }
    try {
      const j = await fetchJSON(`https://gitee.com/api/v5/repos/${GITEE_REPO}/releases/latest`)
      const all = j.assets || j.attach_files || []
      // 别的平台/架构的包不进候选(含分卷):挑法与 GitHub 通道共用 pickReleaseAsset
      const assets = all.filter((a) => /\.(zip|exe|part\d+)$/i.test(a.name) && !isOtherPlatformAsset(a.name))
      // 整包放得下就用整包;放不下时码云上是 Setup.exe 的分卷(.part1、.part2 …):卷号连续才算一组分卷,下齐后原样拼回整包
      const single = pickReleaseAsset(assets)
      const vols = single ? null : volumeSet(all, SETUP_EXE_NAME)
      const list = single ? [single] : vols || []
      // 清单:整包照旧认标准名;分卷的发行版认「分卷清单」那个名字 —— 有分卷的发行版上不能放标准名的清单,
      // 否则 GitHub 那份清单取不到时,v1.2.89 及以前的客户端会拿第一卷去核它、核不上就整体拒装(见 UPDATE_TRUST.volumeManifestAsset)
      const man = all.find((a) => a.name === UPDATE_TRUST.manifestAsset)
        || (vols ? all.find((a) => a.name === UPDATE_TRUST.volumeManifestAsset) : undefined)
      if (list.length && j.tag_name) {
        out.push({
          source: "gitee",
          track: "full",
          version: String(j.tag_name).replace(/^v/i, ""),
          notes: j.body || "",
          assets: list.map((a) => ({ name: a.name, url: a.browser_download_url, size: a.size, digest: a.digest || "" })),
          ...(vols ? { whole: wholeOfVolumes(list, SETUP_EXE_NAME) } : {}),
          manifestUrl: man ? man.browser_download_url || man.url || "" : "",
        })
      }
      // 码云上的瘦身包是整包附件(远小于 100 MB,不分卷),没有 digest;清单可能叫标准名,也可能叫分卷清单名(带分卷的发行版)
      const slim = slimOf(all)
      const slimMan = all.find((a) => a.name === UPDATE_TRUST.manifestAsset)
        || all.find((a) => a.name === UPDATE_TRUST.volumeManifestAsset)
      if (slim && j.tag_name) {
        out.push(slimSource("gitee", String(j.tag_name).replace(/^v/i, ""), j.body || "", slim, slimMan ? (slimMan.browser_download_url || slimMan.url || "") : ""))
      }
    } catch (e) {
      console.warn("[wb-studio] 码云版本检查失败:", e.message)
    }
    return out
  }

  // 取「已验签且与本次目标对得上」的清单结论(issue #3),按 slim / full 两条轨道分别汇总。
  // 关键两点:
  //   1) 核对清单里的 version/asset/size 就是本次要装的那一份 —— 否则一张签名合法的**旧清单**
  //      也能被拿来把用户回滚到旧包;
  //   2) 验签失败/内容不符必须返回 fatal,让上层直接拒装,而不是「当没清单」再靠双渠道互证放行。
  // v1.2.94:slim 轨道核清单里的 slim 声明(verifyUpdateManifest 把 slim.size/sha256 提升到返回 manifest 的顶层字段);
  // 清单里没有 slim 声明 / slim 资产名对不上只算这条轨道不可用(fatal=false, code=slim-unavailable),不影响 full 轨道。
  // 返回 { slim: {ok,sha,size,extras,fatal,reason}, full: {ok,sha,size,fatal,reason} }。
  async function manifestTrust(sources, version) {
    const cands = (sources || []).filter((s) => s && cmpVersion(s.version, version) === 0 && (s.manifestUrl || s.manifest))
    const tracks = {
      slim: { ok: false, sha: "", size: 0, extras: null, fatal: false, reason: "" },
      full: { ok: false, sha: "", size: 0, fatal: false, reason: "" },
    }
    for (const s of cands) {
      const track = s.track === "slim" ? "slim" : "full"
      if (tracks[track].ok) continue // 同一轨道第一个验签通过的候选就定了(与旧逻辑一致:远端顺序靠前的优先)
      try {
        const doc = s.manifest || (await fetchJSON(s.manifestUrl))
        // 分卷源核的是拼出来的整包(清单记的是整包的资产名与字节数),不是第一卷
        const whole = s.whole || (s.assets || [])[0] || {}
        const r = verifyUpdateManifest(doc, {
          version,
          asset: whole.name || "",
          size: Number(whole.size) || 0,
        })
        if (r.ok) {
          // 构建来源提交也打印出来:release 的 tag 指向哪个提交我们控制不了(挪不得),
          // 但「这份二进制由哪份源码构建」必须有可信记录 —— 清单是签名的,所以这个字段可信
          console.log("[wb-studio] 清单验签通过:", s.source + (track === "slim" ? "(slim)" : ""), r.manifest.version, r.manifest.sha256.slice(0, 12) + "…",
            r.manifest.size.toLocaleString() + " 字节",
            r.manifest.sourceCommit ? "源码提交 " + String(r.manifest.sourceCommit).slice(0, 7) : "(该版本清单未记录源码提交)")
          if (!tracks[track].ok) {
            tracks[track] = track === "slim"
              ? { ok: true, sha: r.manifest.sha256, size: Number(r.manifest.size) || 0, extras: r.manifest.extras, fatal: false, reason: "" }
              : { ok: true, sha: r.manifest.sha256, size: Number(r.manifest.size) || 0, fatal: false, reason: "" }
          }
          continue
        }
        console.warn("[wb-studio] 清单不可信(" + s.source + (track === "slim" ? "/slim" : "") + "):" + r.reason)
        if (manifestMismatch(s, r) === "drop") s.unusable = r.reason
        else if (r.fatal) { tracks[track].fatal = true; tracks[track].reason = r.reason }
      } catch (e) {
        console.warn("[wb-studio] 取更新清单失败(" + s.source + (track === "slim" ? "/slim" : "") + "):", String((e && e.message) || e).slice(0, 120))
      }
    }
    return tracks
  }

  // 本机运行环境探针(瘦身包解压覆盖不走 install.cmd,要先确认运行时/引擎/语料/便携 git/plugin-forge 对得上)
  function localExtrasProbe() {
    const rd = (rel) => {
      try { return readFileSync(join(__dirname, ...rel.split("/")), "utf8") } catch { return "" }
    }
    const has = (rel) => existsSync(join(__dirname, ...rel.split("/")))
    let engineBytes = 0
    try { engineBytes = statSync(join(__dirname, "_engine", "opencode-cli.exe")).size } catch {}
    return {
      bun: has("_bin/bun.exe"),
      py: has("_py/python.exe"),
      engineBytes,
      corpus: has("market-corpus"),
      gitMarker: rd("_tools/git/.neko-bundled"),
      forgeMarker: rd("market-corpus/plugin-forge/.neko-bundled"),
    }
  }

  async function checkUpdate() {
    updateState.phase = "checking"
    updateState.error = ""
    updateState.percent = 0
    updateState.received = 0
    updateState.total = 0
    updateState.speed = 0
    try {
      // 总预算 18 秒:超时就把错误抛给前端,不让她一直盯着"检查中…"
      const list = await Promise.race([
        resolveReleaseSources(),
        new Promise((_, rej) => setTimeout(() => rej(new Error("检查超时(网络无响应)")), 18000)),
      ])
      updateState.checkedAt = Date.now()
      // 码云上的安装包是分卷:传到一半、缺一卷时这一趟也认不出来,说法里一并点到(稍后再试就好)
      if (!list.length) throw new Error("GitHub 与码云都没取到版本信息:请检查能不能打开 GitHub 或码云,或加速器(码云上的安装包分卷不全时也会这样,稍后再试)")
      const top = list.map((s) => s.version).sort((a, b) => cmpVersion(b, a))[0]
      // 信任根:只认「说的是本次目标版本」的清单(issue #3)。低版本的合法清单绝不能拿来给高版本背书。
      // 按轨道分别验:签名错/版本不符/清单结构坏(任一轨道 fatal)仍然全局拒装;瘦身轨道不可用只回退 full。
      const trusts = await manifestTrust(list, top)
      const slimTrust = trusts.slim
      const fullTrust = trusts.full
      for (const s of list) if (s.unusable) console.warn("[wb-studio] 这趟不用 " + s.source + (s.track === "slim" ? "/slim" : "") + " 通道:" + s.unusable)
      let slimCands = list.filter((s) => s.track === "slim" && !s.unusable)
      const fullCands = list.filter((s) => s.track !== "slim" && !s.unusable)
      // 渠道声明的瘦身包摘要(GitHub digest)必须等于签名清单的 slim.sha256;不一致只弃用这个渠道的瘦身包,可回退 full
      if (slimTrust.ok) {
        for (const s of slimCands) {
          const decl = expectedSha256(s)
          if (decl && decl !== String(slimTrust.sha || "").toLowerCase()) {
            s.unusable = "渠道声明的瘦身包 SHA256 与签名清单不一致"
            console.warn("[wb-studio] 不用 " + s.source + "/slim 通道:" + s.unusable)
          }
        }
        slimCands = slimCands.filter((s) => !s.unusable)
      }
      const fatalReason = fullTrust.fatal ? fullTrust.reason : (slimTrust.fatal ? slimTrust.reason : "")
      if (fatalReason) {
        // 走 planUpdateTarget 的 fatal 分支,保持既有状态字段(trustRoot/blockReason);不因「多渠道一致」而放行(issue #3)
        const plan = planUpdateTarget([], { fatal: true, reason: fatalReason, version: top })
        updateState.latest = top
        updateState.sources = []
        updateState.trustSha = ""
        updateState.trustSize = 0
        updateState.trustRoot = plan.trustRoot
        updateState.blockReason = plan.reason
        updateState.phase = "idle"
        console.warn("[wb-studio] 自动更新被信任根挡住:" + plan.reason)
        return updSnapshot()
      }
      // 选轨道:优先瘦身包(清单 slim 项验签通过 + 渠道上有该文件 + 本机运行环境对得上);否则完整安装包
      let chosenTrack = "full"
      let chosenSources = fullCands
      let chosenTrust = { sha: fullTrust.ok ? fullTrust.sha : "", size: fullTrust.ok ? fullTrust.size : 0, fatal: false, reason: "" }
      const failedSlimVersion = loadSlimApplyFailed()
      const slimFailedBefore = !!failedSlimVersion && cmpVersion(failedSlimVersion, top) === 0
      if (slimFailedBefore && slimTrust.ok && slimCands.length) {
        console.warn("[wb-studio] v" + top + " 的程序更新包上次连续解压失败,本次改用完整安装包")
      }
      if (slimTrust.ok && slimCands.length && !slimFailedBefore) {
        const blockers = slimInstallBlockers({ extras: slimTrust.extras }, localExtrasProbe())
        if (blockers.length) {
          console.warn("[wb-studio] 本机运行环境对不上瘦身包要求,改用完整安装包:" + blockers.join(";"))
        } else {
          chosenTrack = "slim"
          chosenSources = slimCands
          chosenTrust = { sha: slimTrust.sha, size: slimTrust.size, fatal: false, reason: "" }
        }
      }
      if (!chosenSources.length) {
        const why = list.find((s) => s.unusable)?.unusable || ""
        if (why) throw new Error("安装包分卷与签名清单对不上(" + why + "),这一趟先不更新,稍后再试")
      }
      const usable = chosenSources
      const trust = chosenTrust
      const plan = planUpdateTarget(usable, trust)
      const best = usable.find((s) => cmpVersion(s.version, plan.version) === 0) || usable[0]
      updateState.latest = plan.version || (best && best.version) || top
      updateState.source = best ? best.source : ""
      updateState.notes = String((best && best.notes) || "").slice(0, 1500)
      updateState.sources = usable
      updateState.trustSha = plan.ok ? String(plan.sha || "") : ""
      updateState.trustRoot = plan.trustRoot || ""
      updateState.blockReason = plan.ok ? "" : plan.reason
      updateState.trustSize = plan.ok ? Number(trust.size) || 0 : 0
      updateTracks = {
        chosen: chosenTrack,
        slim: { trust: slimTrust, sources: slimCands },
        full: { trust: fullTrust, sources: fullCands },
      }
      if (!plan.ok) console.warn("[wb-studio] 自动更新被信任根挡住:" + plan.reason)
      updateState.phase = "idle"
      return updSnapshot()
    } catch (e) {
      updateState.phase = "error"
      updateState.error = String(e.message || e)
      return updSnapshot()
    }
  }

  function updateTotalBytes() {
    const src = updateState.sources.find((s) => s.source === updateState.source)
    if (!src) return 0
    return src.assets.reduce((n, a) => n + (Number(a.size) || 0), 0)
  }

  async function downloadOne(url, dest, solo = true) {
    // 取消信号贯穿 fetch 与读循环:abort 时挂起的 read() 立即退出,不必等停滞看门狗兜底
    const cancelSignal = updateCancelFlag && updateCancelFlag.ctrl ? updateCancelFlag.ctrl.signal : undefined
    const headers = { "user-agent": "neko-workshop/" + APP_VERSION }
    // 环境里可能有失效的 HTTP_PROXY(公司代理/加速器残留):它会让 fetch 直接抛错,或者一直挂着等响应头。
    // 与 fetchJSON / probeSourceSpeed 同一个口径:每次尝试都放 try/catch 并挂连接/响应头超时,
    // 先按默认走,网络异常、非 2xx、没有 body 都换显式 proxy:"" 绕过代理再试一次。
    let res = null
    let lastErr = null
    let onDone = null
    for (const opt of [{}, { proxy: "" }]) {
      if (cancelSignal && cancelSignal.aborted) throw new Error("已取消下载")
      const ctrl = new AbortController()
      const onCancel = () => { try { ctrl.abort() } catch {} }
      if (cancelSignal) cancelSignal.addEventListener("abort", onCancel, { once: true })
      let timedOut = false
      const headTimer = setTimeout(() => { timedOut = true; try { ctrl.abort() } catch {} }, 30000)
      try {
        const r = await fetch(url, { ...opt, headers, redirect: "follow", signal: ctrl.signal })
        clearTimeout(headTimer)
        if (!r.ok || !r.body) {
          try { const p = r.body && r.body.cancel && r.body.cancel(); if (p && p.catch) p.catch(() => {}) } catch {}
          lastErr = new Error("下载失败 HTTP " + r.status)
          if (cancelSignal) cancelSignal.removeEventListener("abort", onCancel)
          continue
        }
        // 响应头已到:看门狗撤掉(后面的读循环有 30 秒停滞看门狗);取消监听保留到读完(或本次尝试失败),
        // 用户点取消时 abort 让挂着的 reader.read() 立刻退出
        res = r
        onDone = () => { if (cancelSignal) cancelSignal.removeEventListener("abort", onCancel) }
        break
      } catch (e) {
        clearTimeout(headTimer)
        if (cancelSignal) cancelSignal.removeEventListener("abort", onCancel)
        if (cancelSignal && cancelSignal.aborted) throw new Error("已取消下载")
        lastErr = timedOut
          ? new Error("下载连接超时(30 秒没有响应)")
          : new Error("下载失败:" + String((e && e.message) || e))
      }
    }
    if (!res) throw lastErr || new Error("下载失败")
    // 进度分母兜底:清单没给 size、资产声明也为空(码云 latest 的常态)时,用首响应的 content-length。
    // 只做显示:content-length 与 release API 报的字节数不同源(重定向那一跳尤其如此),完整性仍由 SHA256 硬校验把关。
    // 分卷(solo 为 false)时这里不设分母 —— 那只是其中一卷的长度,当分母会让进度条第一卷就冲到 100%;
    // 把它返回给 downloadFrom,等各卷加起来再设
    const declared = Number(res.headers.get("content-length") || 0)
    if (solo && declared > 0 && !updateState.total) updateState.total = declared
    // 写流必须挂 error 监听:ENOSPC/目录不可写这类错误是异步 error 事件,不接就会变成未捕获异常,
    // 或 write() 返回 false 后一直等永远不会来的 drain —— Promise 既不 resolve 也不 reject。
    const out = createWriteStream(dest)
    let outErr = null
    let failOut = null
    const outFailed = new Promise((_, rej) => { failOut = rej })
    outFailed.catch(() => {}) // 由 race 接住;防事件晚到造成 unhandled rejection
    out.on("error", (e) => { outErr = e; if (failOut) failOut(e) })
    const waitDrain = () => new Promise((res, rej) => {
      if (outErr) return rej(outErr)
      const onDrain = () => { out.off("error", onErr); res() }
      const onErr = (e) => { out.off("drain", onDrain); rej(e) }
      out.once("drain", onDrain)
      out.once("error", onErr)
    })
    const reader = res.body.getReader()
    let lastAt = Date.now()
    let lastBytes = updateState.received
    try {
      for (;;) {
        // 用户点了「取消下载」:立刻掐断,不再继续拉
        if (updateCancelFlag && updateCancelFlag.cancelled) throw new Error("已取消下载")
        // 停滞看门狗:reader.read() 30 秒没有新数据(代理黑洞/镜像半途断流)就放弃该通道,
        // 由 runUpdate 换下一个源;不让进度条永远停在半路
        let stall = null
        let chunk
        try {
          chunk = await Promise.race([
            reader.read(),
            new Promise((_, rej) => { stall = setTimeout(() => rej(new Error("下载停滞:30 秒没有新数据,已放弃该通道")), 30000) }),
            outFailed,
          ])
        } finally {
          if (stall) clearTimeout(stall)
        }
        if (chunk.done) break
        const value = chunk.value
        updateState.received += value.length
        updateState.percent = updateState.total ? Math.min(100, Math.round((updateState.received / updateState.total) * 100)) : 0
        const now = Date.now()
        if (now - lastAt > 500) {
          updateState.speed = Math.round(((updateState.received - lastBytes) * 1000) / (now - lastAt))
          lastAt = now
          lastBytes = updateState.received
        }
        if (outErr) throw outErr
        if (!out.write(Buffer.from(value))) await Promise.race([waitDrain(), outFailed])
      }
    } finally {
      if (onDone) onDone()
      // reader.cancel() 返回 Promise:流已因 abort/停滞出错时会以 rejection 收场,
      // try/catch 接不住异步拒绝(实测 abort 取消后 bun 会报 unhandled rejection),必须 .catch
      try { Promise.resolve(reader.cancel()).catch(() => {}) } catch {}
      if (outErr) {
        try { out.destroy() } catch {}
      } else {
        await Promise.race([
          new Promise((res2, rej2) => {
            try { out.end((err) => ((err || outErr) ? rej2(err || outErr) : res2())) } catch (e) { rej2(e) }
          }),
          outFailed,
        ])
      }
    }
    if (outErr) throw outErr
    return declared
  }

  // 通道测速:只拉第一份资产的头 1MB(上限 7 秒),谁快走谁。
  // 返回字节/秒;完全拉不动记 0(排序时沉底,仍可当回退源)。
  // 环境里可能有失效代理:0 字节时换绕过代理再取一次样。
  async function probeSourceSpeed(src) {
    const a = (src.assets || [])[0]
    if (!a || !a.url) return 0
    const t0 = Date.now()
    let received = 0
    for (const opt of [{}, { proxy: "" }]) {
      const ctrl = new AbortController()
      const cap = setTimeout(() => ctrl.abort(), 7000)
      try {
        const r = await fetch(a.url, { ...opt, headers: { "user-agent": "neko-workshop/" + APP_VERSION, range: "bytes=0-1048575" }, redirect: "follow", signal: ctrl.signal })
        if (!r.ok || !r.body) throw new Error("HTTP " + r.status)
        const reader = r.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          received += value.length
          if (received >= 1048576) { try { ctrl.abort() } catch {} break }
        }
        break
      } catch (e) {
        if (received > 0) break // 主动掐断或中途断流,但已取样
        // 0 字节:继续用下一个代理选项重试
      } finally {
        clearTimeout(cap)
      }
    }
    const ms = Date.now() - t0
    return ms > 0 ? Math.round((received * 1000) / ms) : 0
  }

  // ---------- 更新包完整性校验(防截断/防镜像替换) ----------
  // 发布脚本把整包 SHA256 写进双端 release 说明(## 校验 段),GitHub 资产另有 digest;
  // 下载完必须实算比对,不一致就是包被改动过(代理注入、镜像只同步一半、被人换包),
  // 宁可让用户手动安装,也不能把来路不明的 exe 解压进安装目录。
  // 取值/比对的纯逻辑在 wb-agent-lib.mjs(可单测),这里只负责算本地哈希。
  function sha256File(path) {
    return new Promise((res, rej) => {
      const h = createHash("sha256")
      const s = createReadStream(path)
      s.on("data", (c) => h.update(c))
      s.on("end", () => res(h.digest("hex")))
      s.on("error", rej)
    })
  }

  async function downloadFrom(src) {
    updateState.source = src.source
    updateState.phase = "downloading"
    updateState.verified = false
    // 依据优先级:已验签清单(#12 的信任根)> 资产 digest > 发布正文声明
    updateState.expectedSha = updateState.trustSha || expectedSha256(src)
    updateState.actualSha = ""
    updateState.received = 0
    updateState.percent = 0
    updateState.speed = 0
    // 进度分母:码云 latest 接口的附件 size 是 null,直接汇总会得 0 → 进度条全程 0%(实测踩过)。
    // 优先用验签清单声明的字节数(它同时是硬校验字段,最可信);退而求资产声明;再退 downloadOne 里用首响应 content-length 兜底
    updateState.total = updateState.trustSize || src.assets.reduce((n, a) => n + (Number(a.size) || 0), 0)
    rmSync(UPDATE_DIR, { recursive: true, force: true })
    mkdirSync(UPDATE_DIR, { recursive: true })
    const firstName = String((src.assets[0] || {}).name || "")
    const kind = /\.zip$/i.test(firstName) || src.assets.length > 1 ? (/\.zip$/i.test(firstName) ? "zip" : "exe") : "exe"
    updateState.kind = kind
    const exe = join(UPDATE_DIR, kind === "zip" ? "payload.zip" : "setup.exe")
    if (src.assets.length === 1) {
      await downloadOne(src.assets[0].url, exe)
    } else {
      // 分卷:候选里已按卷号排好,逐卷下载后原样拼回整包(清单与 SHA256 核的都是拼出来的整包)。
      // 各卷先落盘再拼:拼的时候临时多占一份安装包的空间,拼完即删
      const parts = []
      let declared = 0
      for (const a of src.assets) {
        const p = join(UPDATE_DIR, String(a.name).replace(/[^\w.-]/g, "_"))
        declared += await downloadOne(a.url, p, false)
        parts.push(p)
      }
      // 进度分母兜底(清单没给、接口也没报体积时):各卷响应声明的字节数之和
      if (!updateState.total && declared > 0) updateState.total = declared
      // 合并前先看目标盘剩余空间:各卷已占一份,再写一份同样大的整包(盘上峰值约 2 倍包体,~460MB 级),
      // 后面解包还要一份空间 —— 剩余不足 2 倍包体就现在报错,不写到一半才 ENOSPC 留下半截 setup.exe。
      const spaceProblem = volumeMergeSpaceProblem(updateState.total || declared, freeDiskBytes(UPDATE_DIR))
      if (spaceProblem) throw new Error(spaceProblem)
      updateState.phase = "merging"
      await concatFiles(parts, exe)
      for (const p of parts) rmSync(p, { force: true })
    }
    updateState.phase = "verifying"
    const head = readFileSync(exe).subarray(0, 2).toString("latin1")
    if (kind === "zip" ? head !== "PK" : head !== "MZ") throw new Error("下载的更新包无效(可能被代理/镜像截断)")
    if (updateState.total && updateState.received < updateState.total * 0.95) throw new Error("下载不完整")
    // 真正的完整性判定:与发布时登记的 SHA256 比对。拿不到校验值同样不许装,
    // 不给「静默跳过校验」留口子(判定逻辑见 wb-agent-lib.mjs verifyUpdateIntegrity)
    const got = await sha256File(exe)
    const verdict = verifyUpdateIntegrity(src, got, updateState.trustSha)
    updateState.expectedSha = verdict.want
    updateState.actualSha = verdict.got
    if (!verdict.ok) throw new Error(verdict.reason)
    updateState.verified = true
    console.log("[wb-studio] 更新包 SHA256 校验通过:", verdict.got)
    // 记下这一份已下载并校验通过的包(版本 + SHA + 类型):安装被沙箱占用挡下后,下次重试据此判断能否直接复用
    try {
      writeFileSync(join(UPDATE_DIR, "verified.json"), JSON.stringify({
        version: String(updateState.latest || ""), sha: verdict.got, kind, source: src.source, writtenAt: Date.now(),
      }), "utf8")
    } catch {}
    return exe
  }

  // 已下载并通过校验的更新包:沙箱占用导致安装被挡下后,下次重试同版本、文件还在、SHA256 仍与本次目标对得上就直接复用,不再重下一遍。
  // 不能安全复用(换了版本/文件缺失/被改动/校验值变了)就清掉残留并返回 note:"redownload",由调用方重新下载并在状态里说明。
  // 返回 { exe, note }:exe 非空表示可以复用;note 为 "redownload" 表示上次残留不能安全复用、需要重新下载。
  async function reuseVerifiedPackage(src, targetVersion) {
    const expected = String(updateState.trustSha || expectedSha256(src) || "").toLowerCase()
    const firstName = String((src.assets[0] || {}).name || "")
    const kind = /\.zip$/i.test(firstName) ? "zip" : "exe"
    const exe = join(UPDATE_DIR, kind === "zip" ? "payload.zip" : "setup.exe")
    const metaPath = join(UPDATE_DIR, "verified.json")
    let meta = null
    try { meta = JSON.parse(readFileSync(metaPath, "utf8")) } catch {}
    const hasExe = existsSync(exe)
    const hasMeta = !!(meta && typeof meta === "object" && !Array.isArray(meta))
    if (!hasExe && !hasMeta) return { exe: "", note: "" }
    // 同版本 + 同一种包 + 校验值与本次目标一致 + 文件实算 SHA256 仍等于目标值,才算能安全复用
    const metaSha = hasMeta ? String(meta.sha || "").toLowerCase() : ""
    const wantSha = expected || metaSha
    const sameVersion = hasMeta ? cmpVersion(String(meta.version || ""), String(targetVersion || "")) === 0 : true
    const sameKind = hasMeta ? meta.kind === kind : true
    const shaAgree = hasMeta ? (!expected || metaSha === expected) : true
    let ok = hasExe && !!wantSha && sameVersion && sameKind && shaAgree
    let got = ""
    if (ok) {
      updateState.phase = "verifying"
      try { got = String(await sha256File(exe)).toLowerCase() } catch { got = "" }
      ok = got === wantSha
    }
    if (ok) {
      updateState.kind = kind
      updateState.verified = true
      updateState.actualSha = got
      updateState.expectedSha = wantSha
      updateState.source = src.source
      try { updateState.total = statSync(exe).size } catch {}
      updateState.received = updateState.total
      updateState.percent = 100
      updateState.speed = 0
      console.log("[wb-studio] 复用已下载并校验通过的更新包,不重新下载:", got.slice(0, 12) + "…")
      return { exe, note: "" }
    }
    // 残留不能安全复用:清掉,交给调用方重新下载
    console.warn("[wb-studio] 上次的更新包不能安全复用(版本/文件/校验值对不上),已清理,需要重新下载")
    try { rmSync(UPDATE_DIR, { recursive: true, force: true }) } catch {}
    return { exe: "", note: "redownload" }
  }

  // 断点续装:上一次「已验证待安装」的更新如果安装链没跑成(进程树被杀/管道卡死等),
  // 下次启动在这里自愈——重核 SHA 后再走一遍 scheduleApply,而不是让用户白下一次
  async function resumePendingUpdate() {
    // 非 Windows 没有安装链,也就没有什么可续的:什么都不做(runtime/update 里就算留着 pending.json 也不碰)
    if (process.platform !== "win32") return
    pkgReuseNote = ""
    // 沙箱正在一键安装部署或试运行:现在续装会把工坊退出、把正在跑的部署/试运行杀掉 —— 先不碰 pending.json,留到下次启动再续
    const blocked = leaveBlock()
    if (blocked) {
      console.log("[wb-studio] 断点续装暂停:" + blocked)
      return
    }
    resumeBusy = true
    try {
      const p = join(UPDATE_DIR, "pending.json")
      if (!existsSync(p)) return
      let j = null
      try { j = JSON.parse(readFileSync(p, "utf8")) } catch {}
      if (!j || !j.verified || !j.version || !j.sha || cmpVersion(String(j.version), APP_VERSION) <= 0) {
        // 已装上(或信息不全):清残留走人
        rmSync(UPDATE_DIR, { recursive: true, force: true })
        return
      }
      // 续装次数上限(zip 与 exe 都算):连续多次续装仍失败就放弃自动安装、丢弃待装包并说明原因,
      // 不再让每次启动都调度安装器然后退出工坊(进程树被杀/文件被占用/安装器失败会无限循环)
      const attempts = Number(j.attempts) || 0
      if (attempts >= 2) {
        if (j.kind === "zip") {
          // v1.2.94:瘦身包(zip)解压覆盖若多次续装仍失败(文件被 _zcode/_py 等子进程占用等),
          // 不再无限重试 —— 丢弃待装包并记下版本,下一次「检查更新」改走完整安装包
          console.warn("[wb-studio] 程序更新包连续解压失败,已丢弃待装包;下一次检查更新将改用完整安装包")
          rememberSlimApplyFailed(j.version)
        } else {
          // exe 安装器失败:以前没有上限,每次启动 resumePendingUpdate 都会再调度安装器再退出工坊。
          // 现在丢弃待装包并把原因写进更新状态,让界面提示用户手动安装
          let detail = ""
          try { detail = readFileSync(join(UPDATE_DIR, "apply-failed.log"), "utf8").trim().slice(0, 200) } catch {}
          console.warn("[wb-studio] 安装程序连续 " + attempts + " 次没有完成安装,已放弃自动更新" + (detail ? "(" + detail + ")" : "") + ";请到发布页手动下载安装包")
          updateState.latest = String(j.version)
          updateState.phase = "error"
          updateState.error = `自动更新 v${j.version} 没有完成安装(安装程序已重试 ${attempts} 次仍未成功)。` +
            `请到发布页手动下载新的安装包:https://github.com/${GH_REPO}/releases(打不开就用码云:https://gitee.com/${GITEE_REPO}/releases)`
        }
        rmSync(UPDATE_DIR, { recursive: true, force: true })
        return
      }
      const exe = join(UPDATE_DIR, j.kind === "zip" ? "payload.zip" : "setup.exe")
      if (!existsSync(exe)) { rmSync(UPDATE_DIR, { recursive: true, force: true }); return }
      const got = await sha256File(exe)
      if (String(got).toLowerCase() !== String(j.sha).toLowerCase()) {
        console.warn("[wb-studio] 残留更新包 SHA 不符,丢弃:", String(got).slice(0, 12) + "…")
        rmSync(UPDATE_DIR, { recursive: true, force: true })
        return
      }
      console.log("[wb-studio] 检测到未完成的已验证更新 v" + j.version + ",重启安装流程")
      updateState.latest = String(j.version)
      updateState.kind = j.kind === "zip" ? "zip" : "exe"
      updateState.verified = true
      updateState.actualSha = String(got)
      // 读文件/复核哈希期间沙箱可能刚开始安装部署或试运行:交给 scheduleApply 之前再查一次
      const blockedNow = leaveBlock()
      if (blockedNow) {
        console.log("[wb-studio] 断点续装暂停:" + blockedNow)
        return
      }
      scheduleApply(exe, updateState.kind, (Number(j.attempts) || 0) + 1)
    } catch (e) {
      console.warn("[wb-studio] 断点续装检查失败:", (e && e.message) || e)
    } finally {
      resumeBusy = false
    }
  }

  function scheduleApply(filePath, kind, attempts = 0) {
    // 兜底闸一:非 Windows 不装(Linux 版已暂停更新)。安装链整个是批处理(下面的 cmd.exe / tasklist / tar.exe),而且它会先写
    // pending.json 再退出 —— 真走到这里,下次启动 resumePendingUpdate 还会再走一遍。
    // 正常路径在 runUpdate / resumePendingUpdate 进门时就拦住了,这里防的是以后有人新增调用
    if (process.platform !== "win32") {
      updateState.phase = "error"
      updateState.error = MANUAL_UPDATE_HINT
      console.warn("[wb-studio] scheduleApply 被拒绝:Linux 版已暂停更新,已拒绝安装", filePath)
      return
    }
    // 兜底闸二:没通过 SHA256 校验的包绝不落地执行(正常路径在 downloadFrom 里就抛了,
    // 这里防的是以后有人改动下载流程、绕过 verifying 直接调 scheduleApply)
    if (!updateState.verified) {
      updateState.phase = "error"
      updateState.error = "更新包未通过校验,已取消安装"
      console.warn("[wb-studio] scheduleApply 被拒绝:verified=false", filePath)
      return
    }
    // 兜底闸三:沙箱正在一键安装部署、试运行或启停沙箱服务时不许走安装链(它要退出本进程,会把正在跑的任务杀掉)。
    // 正常路径在 runUpdate 进门、resumePendingUpdate 进门与调用这里之前都拦了,这里防的是以后新增调用方。
    // 被挡下不能悄悄回 idle:把占用原因与下一步写进快照让页面显示;已校验通过的包留在原地下次重试直接复用
    const blocked = leaveBlock()
    if (blocked) {
      updateState.phase = "error"
      updateState.error = pkgReuseNote === "redownload"
        ? `安装更新被暂时挡下:${blocked}。上次的更新包不能安全复用,已清理并重新下载;等它结束后再点「重试」继续安装(如果重试时发现包已损坏,需要重新下载)。`
        : `安装更新被暂时挡下:${blocked}。等它结束后再点「重试」继续安装,已下载并校验通过的更新包会直接复用,不用重新下载。`
      console.warn("[wb-studio] scheduleApply 被拒绝:" + blocked)
      return
    }
    const helper = join(UPDATE_DIR, "apply-update.cmd")
    const sys = "%SystemRoot%\\System32"
    // 瘦身包(zip)解压前停掉本文件夹里残留的子进程(与 install.cmd :stop_workshop 同一个思路,只管可执行文件在
    // 安装目录里的那些:_zcode\\node.exe、_py\\python.exe 等),否则占着文件时覆盖会失败。
    // 两个独立的 .ps1(纯 ASCII,无引号/百分号转义问题),找不到 PowerShell 也无妨,后续解压照常按 errorlevel 处理。
    const stopScript = join(UPDATE_DIR, "stop-children.ps1")
    const extractScript = join(UPDATE_DIR, "extract-update.ps1")
    // exe 分支装完要核对的版本号:只留版本号字符,免得拼进批处理/命令行时带进特殊字符
    const targetVersion = String(updateState.latest || "").replace(/[^0-9A-Za-z._-]/g, "")
    const apply =
      kind === "zip"
        ? [
            // 绿色包:解压覆盖安装目录。先 cd 到安装目录,交给独立的 extract-update.ps1(.NET ZipFile)按 Unicode
            // 逐项解压:不依赖系统 ACP,英文版 Windows 上中文安装路径与包内中文文件名都能正确落盘。
            `cd /d "${__dirname}"`,
            `"${sys}\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "${stopScript}" -Root "${__dirname}" >nul 2>&1`,
            `"${sys}\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "${extractScript}" -Zip "${filePath}" -Dest "${__dirname}" > "${join(UPDATE_DIR, "apply-failed.log")}" 2>&1`,
            // 解压失败(磁盘满/包半截/被占用):不删包、不删目录、不重启——
            // pending.json 留在原地,下次工坊启动由 resumePendingUpdate 凭它续装,不会循环弹提示
            "if errorlevel 1 (",
            `  echo payload kept for resume on next start >> "${join(UPDATE_DIR, "apply-failed.log")}"`,
            "  exit /b 1",
            ")",
            `"${sys}\\cmd.exe" /c start "" "${join(__dirname, "start.cmd")}"`,
          ]
        : [
            // 整包 Setup.exe:直接调用。批处理里 cmd 会等 GUI 程序退出并把退出码放进 errorlevel
            // (经 cmd /c start "" /wait 包一层拿不到退出码,失败也成了 0);装完还要核对 package.json
            // 的版本真的变成目标版本(同版本重装走不到这里)才算成功。失败时不删 setup.exe / pending.json,
            // 留着由下次启动的 resumePendingUpdate 续装,并在续装次数上限后放弃并提示手动安装
            `"${filePath}"`,
            `set "APPLY_RC=%errorlevel%"`,
            `if not "%APPLY_RC%"=="0" goto apply_failed`,
            `set "NEKO_PKG_JSON=${join(__dirname, "package.json")}"`,
            `set "NEKO_TARGET_VER=${targetVersion}"`,
            `"${sys}\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "try { if ([string](Get-Content -Raw -LiteralPath $env:NEKO_PKG_JSON | ConvertFrom-Json).version -eq $env:NEKO_TARGET_VER) { exit 0 } else { exit 1 } } catch { exit 1 }"`,
            `if errorlevel 1 goto apply_failed`,
            "goto apply_done",
            ":apply_failed",
            `echo setup installer did not complete: exit code %APPLY_RC% > "${join(UPDATE_DIR, "apply-failed.log")}"`,
            "exit /b 1",
            ":apply_done",
          ]
    if (kind === "zip") {
      writeFileSync(stopScript, stopChildrenScript(), "ascii")
      writeFileSync(extractScript, extractUpdateScript(), "ascii")
    }
    const lines = [
      "@echo off",
      // 批处理按当前控制台代码页解码:先切到 UTF-8,下面写进脚本的中文安装路径(目录/用户名)才不会被截断写坏
      `"%SystemRoot%\\System32\\chcp.com" 65001 >nul`,
      "setlocal",
      "set /a n=0",
      ":wait",
      "set /a n+=1",
      "if %n% GTR 60 goto apply",
      // PID 会被复用:同时按镜像名过滤;找不到 tasklist 就当进程已退出。
      // 检查一律走临时文件、不走活管道:detached 无控制台环境里 tasklist|findstr 的管道 EOF
      // 偶发不送达,findstr 永远挂在读上,整条安装链冻死(2026-11-28 实测卡了数小时)
      `"${sys}\\tasklist.exe" /FI "PID eq ${process.pid}" /FI "IMAGENAME eq bun.exe" /FO CSV > "%TEMP%\\neko_upd_chk.tmp" 2>nul`,
      `"${sys}\\findstr.exe" /I "bun.exe" "%TEMP%\\neko_upd_chk.tmp" >nul 2>&1`,
      "if not errorlevel 1 (",
      "  ping -n 2 127.0.0.1 >nul",
      "  goto wait",
      ")",
      ":apply",
      `del /f /q "%TEMP%\\neko_upd_chk.tmp" >nul 2>&1`,
      ...apply,
      // 只有安装/解压成功才会走到这里:清理待装包与 pending.json;失败路径在上面 exit /b 1,留着续装
      `del /f /q "${filePath}" >nul 2>&1`,
      `rd /s /q "${UPDATE_DIR}" >nul 2>&1`,
      "exit /b 0",
    ]
    // 必须以 UTF-8 写盘(配合上面的 chcp 65001):ascii 编码会把中文路径截成乱码字节,路径写坏后
    // tar/安装器全都找不到文件,而且失败清理那几行也跟着对不上路径,留下 pending.json 造成每次启动都退出
    writeFileSync(helper, lines.join("\r\n") + "\r\n", "utf8")
    // 断点续装凭证:安装链万一没跑成(进程树被杀/管道卡死等),下次启动凭它自愈,不用让用户重新下
    try {
      writeFileSync(join(UPDATE_DIR, "pending.json"), JSON.stringify({
        version: String(updateState.latest || ""), sha: String(updateState.actualSha || ""), kind,
        verified: true, writtenAt: Date.now(), attempts: Number(attempts) || 0,
      }))
    } catch {}
    let launchFailed = false
    let launcherReady = false
    let gracePassed = false
    const markLaunchFailed = (why) => {
      if (launchFailed) return
      launchFailed = true
      updateState.phase = "error"
      updateState.error = "更新安装链没有跑起来(" + why + "),已取消本次自动安装;请到发布页手动下载新的安装包"
      console.warn("[wb-studio] 安装链没有启动:", why)
      try { rmSync(UPDATE_DIR, { recursive: true, force: true }) } catch {}
    }
    const maybeExit = () => {
      if (launchFailed || !launcherReady || !gracePassed) return
      // 给前端留出最后一次状态轮询的时间,再退出(bun.exe 解锁后安装器/解压才能覆盖文件)
      try { stopEngine() } catch {}
      try { closeServer() } catch {}
      setTimeout(() => process.exit(0), 300)
    }
    // 启动安装链:
    // · 安装目录是纯 ASCII 时照旧 detached 起 cmd.exe(helper 自身等 bun.exe 退出再动手);
    // · 含非 ASCII 字符(中文用户名/安装目录)时不能这样起:Bun 在 Windows 上 detached spawn 非 ASCII 参数/cwd
    //   会把路径写坏(直接「找不到路径」),而且 detached 的 cmd 没有控制台,chcp 65001 不生效、UTF-8 的 helper
    //   里中文路径会按 OEM 代码页解坏。改用 PowerShell 的 -EncodedCommand(纯 ASCII 参数,脚本 UTF-16)调
    //   Start-Process -WindowStyle Hidden 启动 helper:新进程有隐藏控制台(代码页切换生效)且独立于本进程,
    //   工坊退出后它继续等 bun.exe 退出再解压 / 跑安装器。
    const nonAsciiRoot = /[^\x00-\x7F]/.test(__dirname)
    let child = null
    let launchTimer = null
    if (!nonAsciiRoot) {
      child = spawn("cmd.exe", ["/c", helper], { detached: true, stdio: "ignore", cwd: __dirname, windowsHide: true })
      child.unref()
      launcherReady = true // 启动命令已发出;helper 自己会等本进程退出
      // 安装链没起来/提前失败时接住事件,不跟着退出工坊,而是停在 error 状态给出提示
      child.on("error", (e) => markLaunchFailed((e && e.message) || String(e)))
      child.on("exit", (code) => { if (code !== 0 && code !== null) markLaunchFailed("安装脚本提前退出,退出码 " + code) })
    } else {
      const psScript = "try { Start-Process -FilePath '" + helper.replace(/'/g, "''") + "' -WindowStyle Hidden -ErrorAction Stop; exit 0 } catch { exit 1 }"
      const psEncoded = Buffer.from(psScript, "utf16le").toString("base64")
      const psExe = (process.env.SystemRoot || "C:\\Windows") + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
      child = spawn(psExe, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", psEncoded],
        { stdio: "ignore", cwd: __dirname, windowsHide: true })
      child.unref()
      child.on("error", (e) => { if (launchTimer) clearTimeout(launchTimer); markLaunchFailed((e && e.message) || String(e)) })
      child.on("exit", (code) => {
        if (launchTimer) clearTimeout(launchTimer)
        if (code === 0) {
          launcherReady = true
          maybeExit()
        } else {
          markLaunchFailed("安装链启动器退出码 " + code)
        }
      })
      // 启动器最多给 30 秒;超时按失败处理,不退出工坊
      launchTimer = setTimeout(() => { if (!launcherReady) markLaunchFailed("启动安装链超时") }, 30000)
      launchTimer.unref?.()
    }
    updateState.phase = kind === "zip" ? "extracting" : "applying"
    console.log("[wb-studio] 更新包已就绪,退出后由安装器接管:", filePath)
    setTimeout(() => { gracePassed = true; maybeExit() }, 1500)
  }

  async function runUpdate() {
    if (updateRunning) return updSnapshot()
    // 非 Windows 不做自更新,Linux 版已暂停更新(见 MANUAL_UPDATE_HINT):检查更新照常,「开始更新」到这里就停,
    // 只告知已暂停更新、不引导下载。必须在任何下载、落盘之前返回 —— pending.json 只在 scheduleApply 里写,走不到那儿就不会留
    if (process.platform !== "win32") {
      updateState.phase = "error"
      updateState.error = MANUAL_UPDATE_HINT
      console.warn("[wb-studio] Linux 版已暂停更新,已拒绝安装")
      return updSnapshot()
    }
    // 统一入口兜底:沙箱正在一键安装部署或试运行时也不许开始更新(会改相位、下载,最后还要退出本进程把正在跑的任务杀掉)。
    // 路由已经先回 429;这里防的是以后有人绕过路由直接调 run()
    const blocked = leaveBlock()
    if (blocked) {
      console.warn("[wb-studio] 更新被拒绝:" + blocked)
      return updSnapshot()
    }
    updateRunning = true
    pkgReuseNote = ""
    updateCancelFlag = { cancelled: false, ctrl: new AbortController() }
    updateState.phase = "testing"
    updateState.received = 0
    updateState.percent = 0
    updateState.speed = 0
    updateState.error = ""
    updateState.speeds = {}
    try {
    if (!updateState.sources.length) await checkUpdate()
    console.log("[wb-studio] 开始更新:current=" + updateState.current + " latest=" + updateState.latest + " sources=" + updateState.sources.map((x) => x.source).join(","))
    if (cmpVersion(updateState.latest, updateState.current) <= 0) {
      updateState.phase = "done"
      return updSnapshot()
    }
    // 信任根不足(issue #12):单渠道自说自话、或各渠道哈希互相矛盾时,不做任何下载/安装动作
    if (updateState.blockReason) {
      updateState.phase = "error"
      updateState.error = updateState.blockReason
      console.warn("[wb-studio] 更新被拒绝:" + updateState.blockReason)
      return updSnapshot()
    }
    updateState.startedAt = Date.now()
    updateState.error = ""
    // 通道测速:GitHub 与码云都在时各拉一小段比谁快,快的先走;feed(测试源)不参与,永远最优先
    const cands = updateState.sources.filter((s) => s.source === "github" || s.source === "gitee")
    if (cands.length === 2) {
      updateState.phase = "testing"
      const pairs = await Promise.all(cands.map(async (s) => [s.source, await probeSourceSpeed(s)]))
      for (const [name, bps] of pairs) updateState.speeds[name] = bps
      console.log("[wb-studio] 通道测速:" + pairs.map(([n, b]) => n + "=" + (b ? Math.round(b / 1024) + "KB/s" : "不通")).join(","))
    }
    // 顺序:测试源最优先;GitHub/码云按测速从快到慢(没测出速度的沉底,仍作回退)
    const orderSources = (list) => [...list].sort((a, b) => {
      const ra = a.source === "feed" ? 0 : 1
      const rb = b.source === "feed" ? 0 : 1
      if (ra !== rb) return ra - rb
      return (updateState.speeds[b.source] || 0) - (updateState.speeds[a.source] || 0)
    })
    // 只允许在「同一个目标版本」的通道之间回退:某个源校验失败就换另一个源装别的版本,
    // 等于把「最新包被篡改」变成「静默装一个旧版/另一份包」,是降级攻击面(演练时撞出来的)
    const target = updateState.latest
    const skipped = []
    let lastErr = ""
    const trySources = async (sources) => {
      for (const src of orderSources(sources)) {
        if (cmpVersion(String(src.version || ""), target) !== 0) {
          skipped.push(src.source + "(" + src.version + ")")
          console.warn("[wb-studio] 跳过版本不一致的通道:" + src.source + " v" + src.version + " ≠ 目标 v" + target)
          continue
        }
        try {
          if (updateCancelFlag && updateCancelFlag.cancelled) throw new Error("已取消下载")
          // 上次已下载并校验通过的同版本包(文件还在、SHA256 仍对得上)直接复用,不再重下一遍
          const reused = await reuseVerifiedPackage(src, target)
          let exe = reused.exe
          if (reused.note) pkgReuseNote = reused.note
          if (!exe) exe = await downloadFrom(src)
          scheduleApply(exe, updateState.kind)
          return { done: true, cancelled: false, lastErr: "" }
        } catch (e) {
          if (updateCancelFlag && updateCancelFlag.cancelled) {
            // 用户主动取消:不换源、不报错,复位回 idle,让界面回到可重试状态(残留半截包清掉)
            updateState.phase = "idle"
            updateState.error = ""
            updateState.speed = 0
            updateState.percent = 0
            updateState.received = 0
            try { rmSync(UPDATE_DIR, { recursive: true, force: true }) } catch {}
            console.log("[wb-studio] 更新已由用户取消,状态复位 idle")
            return { done: false, cancelled: true, lastErr: "" }
          }
          lastErr = `${src.source}${src.track === "slim" ? "(slim)" : ""}: ${e.message || e}`
          console.warn("[wb-studio] 更新下载失败,尝试下一个源:", lastErr)
          updateState.speed = 0
        }
      }
      return { done: false, cancelled: false, lastErr }
    }
    let res = await trySources(updateState.sources)
    if (res.cancelled) return updSnapshot()
    if (!res.done && updateTracks.chosen === "slim") {
      // v1.2.94:程序更新包(slim)下载/校验失败 → 回退完整安装包。
      // 只换用同一张**已验签**清单的 full 顶层字段(重新过一遍 manifestTrust),绝不退回正文哈希或双渠道互证。
      const fullCands = (updateTracks.full.sources || []).filter((s) => s && !s.unusable)
      if (fullCands.length) {
        // manifestTrust 返回按轨道汇总的 { slim, full }:这里只取重新验过的 full 轨道结论
        const fullTracks = await manifestTrust(fullCands, target)
        const fullTrust = fullTracks.full || { ok: false, sha: "", size: 0, fatal: false, reason: "" }
        if (fullTrust.fatal) {
          res = { ...res, lastErr: (res.lastErr || lastErr) + " ; 完整安装包清单不可信:" + fullTrust.reason }
        } else if (fullTrust.ok && fullTrust.sha) {
          console.warn("[wb-studio] 程序更新包下载/校验失败,回退完整安装包(同一张签名清单的顶层字段)")
          updateTracks.full = { trust: fullTrust, sources: fullCands }
          updateTracks.chosen = "full"
          updateState.trustSha = String(fullTrust.sha || "")
          updateState.trustSize = Number(fullTrust.size) || 0
          updateState.trustRoot = "manifest"
          updateState.expectedSha = ""
          updateState.actualSha = ""
          updateState.verified = false
          updateState.kind = "exe"
          updateState.received = 0
          updateState.percent = 0
          updateState.total = 0
          updateState.speed = 0
          updateState.source = ""
          updateState.sources = fullCands
          try { rmSync(UPDATE_DIR, { recursive: true, force: true }) } catch {}
          const res2 = await trySources(fullCands)
          if (res2.cancelled) return updSnapshot()
          res = { done: res2.done, cancelled: false, lastErr: res2.lastErr || res.lastErr }
        } else {
          console.warn("[wb-studio] 程序更新包失败后没有已验签的完整安装包清单可回退:" + (fullTrust.reason || "未验签"))
          res = { ...res, lastErr: (res.lastErr || lastErr) + " ; 完整安装包清单不可用:" + (fullTrust.reason || "未验签") }
        }
      } else {
        console.warn("[wb-studio] 程序更新包失败,release 里没有可回退的完整安装包")
      }
    }
    if (res.done) return updSnapshot()
    updateState.phase = "error"
    updateState.error = (res.lastErr || lastErr || ("没有可用的更新通道" + (skipped.length ? "(版本对不上,已跳过 " + skipped.join("、") + ")" : ""))) +
      (pkgReuseNote === "redownload" ? ";上次的更新包不能安全复用,已清理,需要重新下载" : "")
    try { rmSync(UPDATE_DIR, { recursive: true, force: true }) } catch {}
    return updSnapshot()
    } finally {
      updateRunning = false
    }
  }

  // 断点续装的武装:首个页面/health 请求进来时触发一次(语义同拆分前:窗口真开出来了才查有没有没装完的更新)
  function armResumeOnce() {
    if (!pendingResumeArmed) {
      pendingResumeArmed = true
      setTimeout(() => { resumePendingUpdate() }, 2500)
    }
  }

  // 下载中「取消下载」:置标志并 abort —— fetch/reader.read() 挂着同一 signal,
  // 停滞中的下载也立即退出(不等 30s 看门狗);不换源,由 runUpdate 把状态复位 idle
  function cancel() {
    if (updateCancelFlag) {
      updateCancelFlag.cancelled = true
      try { updateCancelFlag.ctrl.abort() } catch {}
    }
    return updSnapshot()
  }

  // POST /api/update {action:"start"} 里 runUpdate() 的 rejection 处理(原路由里的两行赋值)
  function fail(e) {
    updateState.phase = "error"
    updateState.error = String(e.message || e)
  }

  return { snapshot: updSnapshot, check: checkUpdate, run: runUpdate, cancel, fail, armResumeOnce }
}
