// 一键安装部署的纯逻辑:入参校验、步骤计划、错误/跳过文案、给页面的公开计划快照。
//
// 硬约束(与 sandbox-events.mjs 同一条拆分原则):
//   · 零 import、零 Node 模块、不持有模块级可变状态;
//   · 不碰文件系统、不起进程、不读时钟、不调用 console.*;
//   · 事实(resolveSandboxPaths / readSandboxConfig / checkSandboxForge / probeSandboxEnvSync / findOnPath 的结果)
//     全部由 sandbox-runner.mjs 算好后作为 facts 传进来 —— 这样计划逻辑可以脱离真实机器做无副作用单测,
//     也避免 runner 与 setup 模块互相 import。
//
// 五个步骤的先后固定,不收客户端给的步骤名/参数:
//   pull-forge(取 forge) → doctor(环境检查) → prepare(取源码) → sync(同步源码) → install(装依赖)
// 每一步的 spec 写死在这里,规则只有两条(口径唯一,runner 的 startNextStage 照它拼 spawn 的完整 argv):
//   · exec: "python" —— args 不含脚本,从子命令开始;runner 拼成 [python, script, ...args]
//   · exec: "self"   —— args 是完整参数(不含可执行文件);runner 用 process.execPath 跑它
// 面板与接口只给 { mode?, repo? };脚本、解释器、沙箱根、--hard、--insecure-pip、--no-uv、--python、--py-version
// 都不在计划里出现,永远由后端决定。

/** 请求里明文认可的两个模式(省略时:配置存在按配置,否则默认克隆)。 */
export const SANDBOX_SETUP_MODES = ["cloned", "external"]

/** 外部模式 / 一切路径入参的长度上限(字符数,trim 之后)。 */
export const SETUP_REPO_MAX = 4096

/** 五个步骤的固定顺序与界面标签(与 sandbox-events.mjs 的 SANDBOX_SETUP_STEPS 一致;runner 落记录时以共享模块为准)。 */
export const SANDBOX_SETUP_LABELS = {
  "pull-forge": "取 forge",
  doctor: "环境检查",
  prepare: "取源码",
  sync: "同步源码",
  install: "装依赖",
}

/** 计划里每一步的状态取值。 */
export const SANDBOX_SETUP_PLAN_STATES = ["pending", "running", "ok", "fail", "skipped", "cancelled", "not_run"]

/** 跳过的理由(固定文案,不含路径/用户名)。 */
export const SANDBOX_SETUP_SKIP = {
  forgeReady: "forge 已经就位",
  hasConfig: "沙箱里已有 config.json,不用重新取源码",
  justPrepared: "这次刚取好源码,不用再同步",
  externalSync: "外部模式不同步你自己的源码目录(需要更新请自己 git pull)",
}

/** 给用户看的固定警告(不含路径,只进 warnings)。 */
export const SANDBOX_SETUP_WARNINGS = {
  nonAscii: "沙箱路径里有非英文字符:准备沙箱时可能会失败;可考虑用 wb-studio.config.json 的 sandboxRoot 指到纯英文路径",
  netEnvIgnored: "父环境里有代理/证书/镜像相关的环境变量没传给这次安装部署的子进程(只放行 HTTP_PROXY、HTTPS_PROXY、ALL_PROXY、NO_PROXY、PIP_CERT、PIP_INDEX_URL、PIP_TRUSTED_HOST、GIT_SSL_CAINFO、SSL_CERT_FILE、UV_NATIVE_TLS 等);如果取 forge、克隆源码或装依赖因为上不了网失败,请改用面板里的手动命令在终端里做这一步。",
}

/** 给人看的错误文案。带路径的函数由调用方把服务端算好的路径传进来(不信任客户端给的路径文本以外的任何东西)。 */
export const SANDBOX_SETUP_TEXT = {
  sandboxJsonPresent: (file) =>
    "沙箱文件夹里有 sandbox.json,可能还有沙箱服务在跑,或者上次没停干净留下了状态文件。" +
    "先到「🔁 服务状态」点「⏹ 停止沙箱服务」;如果 forge 还没取到或服务面板也停不了(停止也要用 sandbox.py)," +
    `请先确认没有沙箱进程在跑,再把 ${file} 这个文件删掉或改名,然后回来重试。`,
  configBroken: (broken) => `读不到沙箱配置:${broken}`,
  configModeUnknown: (mode, root) =>
    `沙箱配置里的模式不认识:${showValue(mode)}(只认 cloned 克隆或 external 外部)。` +
    `要重新部署请先删掉沙箱文件夹(${root})。`,
  modeConflict: (cfgMode, reqMode, root) =>
    `沙箱已经按另一种模式准备过了(配置里是 ${cfgMode},这次请求的是 ${reqMode})。` +
    `要换模式,请先自己删掉沙箱文件夹(${root})重新部署,或者按配置里的模式再来一次。`,
  repoInClonedConfig: () =>
    "沙箱配置是克隆模式,不用给源码目录。要把沙箱换成外部模式,请先删掉沙箱文件夹重新部署。",
  repoInCloned: (root) =>
    `克隆模式不用给源码目录:它会把 N.E.K.O 官方源码克隆进沙箱文件夹(${root})。` +
    "要用自己的源码目录,请改成外部模式。",
  configRepoMissing: (root) =>
    "沙箱配置是外部模式,但没写源码目录(config.json 里没有 repo 键)。" +
    `请修正 ${root} 下的 config.json,或者删掉沙箱文件夹重新部署。`,
  repoMismatch: (cfgRepo, reqRepo, root) =>
    `请求里的源码目录和沙箱配置里登记的不是同一个目录(配置里是 ${cfgRepo},请求里是 ${reqRepo})。` +
    `要换目录,请先删掉整个沙箱文件夹(${root})重新部署。`,
  externalRepoRequired: () =>
    "外部模式要指定 N.E.K.O 源码文件夹的完整路径(里面有 plugin/user_plugin_server.py 和 requirements.txt)。",
  repoMissing: (repo, cfgExists, root, mode) =>
    cfgExists
      ? (mode === "cloned"
        ? `沙箱配置登记的源码目录不存在:${repo}。克隆模式下请先删掉整个沙箱文件夹(${root})再重新一键部署,或者按面板里的手动命令准备。`
        : `沙箱配置登记的源码目录不存在:${repo}。请修正源码目录,或者删掉沙箱文件夹重新部署。`)
      : `源码目录不存在:${repo}。请确认路径写对了(里面要有 plugin/user_plugin_server.py 和 requirements.txt)。`,
  repoNotDir: (repo, cfgExists, root, mode) =>
    cfgExists
      ? (mode === "cloned"
        ? `沙箱配置登记的源码路径不是文件夹:${repo}。克隆模式下请先删掉整个沙箱文件夹(${root})再重新一键部署,或者按面板里的手动命令准备。`
        : `沙箱配置登记的源码路径不是文件夹:${repo}。请修正源码目录,或者删掉沙箱文件夹重新部署。`)
      : `源码路径不是文件夹:${repo}。请选一个 N.E.K.O 源码文件夹。`,
  repoIncomplete: (repo, missing, cfgExists, root, mode) =>
    mode === "external"
      ? `这个目录不是完整的 N.E.K.O 源码目录:${repo} 下缺 ${missing.join(" 和 ")}。请换一个完整的 N.E.K.O 源码文件夹。`
      : (cfgExists
        ? `沙箱里的源码仓库不完整:${repo} 下缺 ${missing.join(" 和 ")}。克隆模式下请先删掉整个沙箱文件夹(${root})再重新一键部署,或者按面板里的手动命令准备。`
        : `源码目录不完整:${repo} 下缺 ${missing.join(" 和 ")}。`),
  repoOverlap: (repo, root) =>
    `源码目录不能和沙箱文件夹相同或互相包含(源码:${repo},沙箱:${root})。请把源码放在沙箱外面的另一个目录。`,
  missingGit: (why) =>
    `需要用 git,但工坊在命令行的 PATH 上没找到 git(${why})。` +
    "先装 Git(安装时勾选把它加到 PATH);用 v1.2.89 起的安装包重装一次也行,它自带便携版 git。装好之后重新打开工坊再试。",
  missingTar: () => "取 forge 需要 tar 来解包,但工坊在命令行的 PATH 上没找到 tar。Windows 10 以后的系统自带,检查 PATH 或者重新打开工坊再试。",
  forgeSrcExists: (srcDir) =>
    `取 forge 之前发现 ${srcDir} 已经存在(可能上次没取干净,或者版本对不上):` +
    `工坊不会覆盖已有的文件夹,请先把 ${srcDir} 这个文件夹删掉或改名,再回来重试。`,
  forgePullScriptMissing: (script) =>
    `取 forge 的脚本不在:${script}(工坊安装不完整)。请重装或修复工坊后再试。`,
  forgeUnavailable: (error) => error || "😢 forge 不可用。",
  pythonUnavailable: (python) =>
    `工坊用的 Python 解释器起不来:${python}` +
    "(要完整版的 Python 3.10 以上)。可以在工坊文件夹里新建或打开 wb-studio.config.json,把 sandboxPython 填成那个 python.exe 的完整路径,保存后重新打开工坊再试。",
  noInstallCapability: () =>
    "这台机器现在准备不了沙箱:「装依赖」那一步需要完整版的 Python(带 venv)或者 uv,工坊现在用的 Python 没有 venv,命令行里也找不到 uv。" +
    "装好其中一样;用完整版 Python 的话,在工坊文件夹里新建 wb-studio.config.json,写 " +
    '{"sandboxPython": "C:/完整版 Python 的安装文件夹/python.exe"}(路径换成你的),保存后重新打开工坊再试。',
}

function showValue(v) {
  let text
  try {
    text = typeof v === "string" ? v : JSON.stringify(v)
  } catch {
    text = String(v)
  }
  if (typeof text !== "string") text = String(v)
  return text.length > 40 ? text.slice(0, 40) + "…" : text
}

/**
 * 校验并归一化请求体里唯一认的两个键 { mode?, repo? };未知键一律忽略。
 * 返回 { ok: true, mode: "" | "cloned" | "external", repo: string } 或 { ok: false, error, code }。
 *   · mode 只认 undefined / null / "" / "cloned" / "external";
 *   · repo 只认 undefined / null / 字符串;trim 后不超过 4096 个字符,拒绝 NUL、CR、LF;
 *   · mode 明确是 cloned 时不许带非空 repo(没写 mode 时留到 planSandboxSetup 按有效模式再判:
 *     配置是外部模式时只给 repo、不给 mode 的请求是合法的)。
 */
export function validateSetupInput(raw) {
  if (raw === undefined || raw === null) return { ok: true, mode: "", repo: "" }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "请求内容不合法:需要一个 JSON 对象(只认 mode 和 repo 两个键)。", code: "invalid_input" }
  }
  let mode = raw.mode
  if (mode === undefined || mode === null) mode = ""
  else if (typeof mode !== "string") {
    return { ok: false, error: `模式不认识:${showValue(mode)}(只能是 cloned 克隆或 external 外部)。`, code: "invalid_mode" }
  }
  if (mode !== "" && !SANDBOX_SETUP_MODES.includes(mode)) {
    return { ok: false, error: `模式不认识:${showValue(mode)}(只能是 cloned 克隆或 external 外部)。`, code: "invalid_mode" }
  }
  let repo = raw.repo
  if (repo === undefined || repo === null) repo = ""
  else if (typeof repo !== "string") return { ok: false, error: "源码目录要写成一段文字路径。", code: "invalid_repo" }
  if (repo.includes("\u0000") || repo.includes("\n") || repo.includes("\r")) {
    return { ok: false, error: "源码目录路径里不能有换行或空字符。", code: "invalid_repo" }
  }
  repo = repo.trim()
  if (repo.length > SETUP_REPO_MAX) {
    return { ok: false, error: `源码目录路径太长了(最多 ${SETUP_REPO_MAX} 个字符)。`, code: "invalid_repo" }
  }
  if (mode === "cloned" && repo !== "") {
    return {
      ok: false,
      error: "克隆模式不用给源码目录:它会把 N.E.K.O 官方源码克隆进沙箱文件夹。要用自己的源码目录,请改成外部模式。",
      code: "repo_in_cloned",
    }
  }
  return { ok: true, mode, repo }
}

function fail(status, error, code, extra) {
  return { ok: false, status, error, code: code || "", ...(extra || {}) }
}

/**
 * 由入参与 facts 算出五步计划,或在起任何阶段进程之前拦下(400 / 409 / 503)。
 * facts 的形状见文件头;forge 或 probe 为 null 表示还没核对/还没探测:
 *   · 纯校验(配置、sandbox.json、模式冲突、repo 完整性、重叠、git/tar)仍照常判、照常拦 —— runner 拿这份结果做
 *     「阶段 1-4 的错误不触发任何探测子进程」的承诺;
 *   · forge/probe 为 null 时跳过对应那一步的拒绝(计划里 pull-forge 先按 pending 排),runner 探测完再带完整 facts 调一次。
 * 成功返回 { ok: true, plan, mode, repoDir, warnings }:
 *   plan 是五个步骤,顺序固定;每步 { name, label, state: "pending" | "skipped", skipReason, startedAt: null,
 *   endedAt: null, exitCode: null, spec? };spec 只在 pending 的步骤上:{ exec, args, cwd, envKind }。
 */
export function planSandboxSetup(input, facts) {
  const v = validateSetupInput(input)
  if (!v.ok) return fail(400, v.error, v.code)
  const f = facts && typeof facts === "object" ? facts : {}
  const paths = f.paths && typeof f.paths === "object" ? f.paths : {}
  const root = typeof paths.root === "string" ? paths.root : ""
  const workshopRoot = typeof paths.workshopRoot === "string" ? paths.workshopRoot : ""
  const script = typeof paths.script === "string" ? paths.script : ""
  const pullForgeScript = typeof paths.pullForgeScript === "string" ? paths.pullForgeScript : ""
  const sandboxJson = typeof paths.sandboxJson === "string" && paths.sandboxJson ? paths.sandboxJson : `${root}/sandbox.json`

  // ---- 1. 纯校验:配置、状态文件、模式冲突、repo、重叠、工具 ----
  const configBroken = typeof f.configBroken === "string" ? f.configBroken : ""
  if (configBroken) return fail(400, SANDBOX_SETUP_TEXT.configBroken(configBroken), "config_broken")
  if (f.serviceStateExists === true) return fail(409, SANDBOX_SETUP_TEXT.sandboxJsonPresent(sandboxJson), "service_state_present")

  const configExists = f.configExists === true
  const configMode = typeof f.configMode === "string" && f.configMode ? f.configMode : ""
  const reqMode = v.mode
  const reqRepo = v.repo
  const mode = configExists ? (configMode || (typeof f.mode === "string" ? f.mode : "")) : (reqMode || "cloned")
  if (!SANDBOX_SETUP_MODES.includes(mode)) {
    // 配置不存在时 mode 只可能是 cloned/external(上面已校验);走到这里是配置里写了不认识的模式
    return fail(400, SANDBOX_SETUP_TEXT.configModeUnknown(mode || "(空)", root), "config_mode_unknown")
  }
  if (configExists && reqMode && reqMode !== mode) {
    return fail(400, SANDBOX_SETUP_TEXT.modeConflict(mode, reqMode, root), "mode_conflict")
  }
  if (mode === "cloned" && reqRepo !== "") {
    return fail(400, configExists ? SANDBOX_SETUP_TEXT.repoInClonedConfig() : SANDBOX_SETUP_TEXT.repoInCloned(root), "repo_in_cloned")
  }
  if (configExists && mode === "external") {
    if (f.configRepoEmpty === true) return fail(400, SANDBOX_SETUP_TEXT.configRepoMissing(root), "config_repo_missing")
    const conflict = f.conflict && typeof f.conflict === "object" ? f.conflict : {}
    if (conflict.repoMismatch === true) {
      const cfgRepo = typeof f.configRepo === "string" ? f.configRepo : (typeof f.effectiveRepoDir === "string" ? f.effectiveRepoDir : "")
      return fail(400, SANDBOX_SETUP_TEXT.repoMismatch(cfgRepo, reqRepo, root), "repo_mismatch")
    }
  }
  const repoDir = typeof f.effectiveRepoDir === "string" ? f.effectiveRepoDir : ""
  if (!configExists && mode === "external" && !repoDir) {
    return fail(400, SANDBOX_SETUP_TEXT.externalRepoRequired(), "repo_required")
  }
  // 已有配置(两种模式)都要核对源码目录;新部署只有外部模式要先核对(克隆模式的仓库由 prepare 去克隆)
  const needRepoCheck = configExists || mode === "external"
  if (needRepoCheck) {
    if (f.repoOverlap === true) return fail(400, SANDBOX_SETUP_TEXT.repoOverlap(repoDir, root), "repo_overlap")
    if (f.repoExists !== true) return fail(400, SANDBOX_SETUP_TEXT.repoMissing(repoDir, configExists, root, mode), "repo_incomplete")
    if (f.repoIsDir === false) return fail(400, SANDBOX_SETUP_TEXT.repoNotDir(repoDir, configExists, root, mode), "repo_incomplete")
    const missing = []
    if (f.repoHasEntry !== true) missing.push("plugin/user_plugin_server.py")
    if (f.repoHasRequirements !== true) missing.push("requirements.txt")
    if (missing.length) return fail(400, SANDBOX_SETUP_TEXT.repoIncomplete(repoDir, missing, configExists, root, mode), "repo_incomplete")
  }

  // ---- 2. 工具(只按将要做的步骤要:取 forge 要 git+tar;克隆 prepare/sync 要 git;外部新 prepare 且 repo 有 .git 要 git)----
  const forge = f.forge && typeof f.forge === "object" ? f.forge : null
  const probe = f.probe && typeof f.probe === "object" ? f.probe : null
  const tools = f.tools && typeof f.tools === "object" ? f.tools : { gitOk: true, tarOk: true }
  const forgeMissing = !!forge && forge.ok !== true && forge.reason === "missing"
  const forgeSrcExists = !!forge && (forge.srcExists === true)
  const forgePullScriptExists = !!forge && forge.pullScriptExists !== false
  const willPullForge = forgeMissing && !forgeSrcExists && forgePullScriptExists
  const preparePending = !configExists
  const syncPending = configExists && mode === "cloned"
  const repoHasGit = f.repoHasGit === true
  const needGit =
    (preparePending && mode === "cloned") || syncPending ||
    (preparePending && mode === "external" && repoHasGit) || willPullForge
  const needTar = willPullForge
  if (needGit && tools.gitOk !== true) {
    const why = willPullForge
      ? "取 forge 要用到 git 和 tar"
      : (syncPending ? "同步源码要用 git" : "取源码要用 git")
    return fail(400, SANDBOX_SETUP_TEXT.missingGit(why), "missing_git")
  }
  if (needTar && tools.tarOk !== true) {
    return fail(400, SANDBOX_SETUP_TEXT.missingTar(), "missing_tar")
  }

  // ---- 3. forge 核对结果(只在核对过之后判)----
  let pullForgeStep
  let pullForgeSkip = ""
  if (!forge) {
    pullForgeStep = { state: "pending", spec: { exec: "self", args: [pullForgeScript], cwd: workshopRoot, envKind: "pull-forge" } }
  } else if (forge.ok === true) {
    pullForgeStep = { state: "skipped" }
    pullForgeSkip = SANDBOX_SETUP_SKIP.forgeReady
  } else if (forge.reason === "missing") {
    if (forgeSrcExists) {
      return fail(503, SANDBOX_SETUP_TEXT.forgeSrcExists(String(forge.srcDir || "")), "forge_src_exists")
    }
    if (!forgePullScriptExists) {
      return fail(503, SANDBOX_SETUP_TEXT.forgePullScriptMissing(pullForgeScript || "workbench/pull_forge.cjs"), "forge_pull_script_missing")
    }
    pullForgeStep = { state: "pending", spec: { exec: "self", args: [pullForgeScript], cwd: workshopRoot, envKind: "pull-forge" } }
  } else {
    return fail(503, SANDBOX_SETUP_TEXT.forgeUnavailable(forge.error), "", { forge })
  }

  // ---- 4. Python 能力(只在探测过之后判)----
  if (probe) {
    if (probe.pythonRuns === false) {
      return fail(400, SANDBOX_SETUP_TEXT.pythonUnavailable(typeof paths.python === "string" ? paths.python : "python"), "python_unavailable")
    }
    if (!(probe.venvExists === true || probe.pythonHasVenv === true || probe.uvOnPath === true)) {
      return fail(400, SANDBOX_SETUP_TEXT.noInstallCapability(), "no_install_capability")
    }
  }

  // ---- 5. 五步计划 ----
  const mk = (name, state, skipReason, spec) => ({
    name,
    label: SANDBOX_SETUP_LABELS[name] || name,
    state,
    skipReason: skipReason || "",
    startedAt: null,
    endedAt: null,
    exitCode: null,
    ...(spec ? { spec } : {}),
  })
  const pySpec = (args) => ({ exec: "python", args, cwd: workshopRoot, envKind: "forge" })
  const plan = []
  plan.push(mk("pull-forge", pullForgeStep.state, pullForgeSkip, pullForgeStep.spec))
  plan.push(mk("doctor", "pending", "", pySpec(["doctor", "--root", root, "--json"])))
  if (configExists) {
    plan.push(mk("prepare", "skipped", SANDBOX_SETUP_SKIP.hasConfig))
  } else if (mode === "external") {
    plan.push(mk("prepare", "pending", "", pySpec(["prepare", "--root", root, "--repo", repoDir, "--json"])))
  } else {
    plan.push(mk("prepare", "pending", "", pySpec(["prepare", "--root", root, "--json"])))
  }
  if (!configExists) {
    plan.push(mk("sync", "skipped", SANDBOX_SETUP_SKIP.justPrepared))
  } else if (mode === "external") {
    plan.push(mk("sync", "skipped", SANDBOX_SETUP_SKIP.externalSync))
  } else {
    plan.push(mk("sync", "pending", "", pySpec(["sync", "--root", root, "--json"])))
  }
  plan.push(mk("install", "pending", "", pySpec(["install", "--root", root, "--json"])))

  const warnings = []
  if (hasNonAscii(root) || (mode === "external" && hasNonAscii(repoDir))) warnings.push(SANDBOX_SETUP_WARNINGS.nonAscii)
  // 父环境里有没放行的代理/证书/镜像类变量(facts.netEnvIgnored,由 runner 算):说一句,别让用户以为一键部署沿用了全部网络配置
  if (f.netEnvIgnored === true) warnings.push(SANDBOX_SETUP_WARNINGS.netEnvIgnored)

  return { ok: true, plan, mode, repoDir, warnings }
}

function hasNonAscii(s) {
  return typeof s === "string" && /[^\u0000-\u007f]/.test(s)
}

/** 给不要 token 的 GET /api/sandbox/setup 用的计划快照:只留七个公开字段,不带 spec/argv/detail。
 *  plan 不是数组时给空数组;字段类型不对的按默认值给(页面永远拿到同一套形状)。 */
export function publicSetupPlan(plan) {
  const list = Array.isArray(plan) ? plan : []
  return list.map((s) => {
    const o = s && typeof s === "object" ? s : {}
    const name = typeof o.name === "string" ? o.name : ""
    return {
      name,
      label: typeof o.label === "string" && o.label ? o.label : (SANDBOX_SETUP_LABELS[name] || name),
      state: typeof o.state === "string" && SANDBOX_SETUP_PLAN_STATES.includes(o.state) ? o.state : "pending",
      skipReason: typeof o.skipReason === "string" ? o.skipReason : "",
      startedAt: Number.isFinite(o.startedAt) ? o.startedAt : null,
      endedAt: Number.isFinite(o.endedAt) ? o.endedAt : null,
      exitCode: Number.isInteger(o.exitCode) ? o.exitCode : null,
    }
  })
}
