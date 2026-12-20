#!/usr/bin/env bun
/**
 * neko-plugin-workshop MCP server(stdio,JSON-RPC 2.0)
 *
 * 让任意支持 MCP 的 Agent 底座(Claude Code / Codex / omp / opencode / …)直接驱动工坊闭环:
 *   wb_scaffold      一句话参数生成插件项目 + check(+build)
 *   wb_verify        对已有插件目录 check → build(可选 --strict:warning 视为失败)
 *   wb_install_skill 把 neko-plugin-dev 技能包装进任意 Agent 底座的技能目录
 *
 * 注册(以 Claude Code 为例):
 *   claude mcp add neko-plugin-workshop -- bun <本文件绝对路径>
 * Codex / omp 等同理:mcpServers 配置里 command=bun,args=[<本文件>]
 *
 * 安全边界:stdio 传输,不监听端口、不主动联网;写盘仅限 scaffold 的 out 目录
 * 与 wb_install_skill 指定的技能目录。检查/构建依赖 NEKO 源码(nekoRepo 参数或 WB_NEKO_REPO)。
 */

import { join, resolve } from "node:path"
import { homedir } from "node:os"
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs"
import { scaffoldAndVerify, verifyProject, assertValidPackTemplate } from "./src/index"

const WORKSHOP_ROOT = import.meta.dir
const SKILL_SRC = join(WORKSHOP_ROOT, "packs", "neko-plugin", "skill", "neko-plugin-dev")
const PY_DEFAULT = process.env.WB_PYTHON || "python"
const NEKO_DEFAULT = process.env.WB_NEKO_REPO || ""
const PROJECTS_DEFAULT = process.env.WB_PROJECTS_DIR || join(WORKSHOP_ROOT, "workspace")

const SERVER_INFO = { name: "neko-plugin-workshop", version: "0.1.0" }

/** Agent 底座 → 技能目录约定;generic 必须显式给 targetDir */
function skillTarget(agent, targetDir) {
  switch (agent) {
    case "claude": return { dest: join(homedir(), ".claude", "skills", "neko-plugin-dev"), hint: "Claude Code 全局技能;会话内自动生效" }
    case "codex": return { dest: join(homedir(), ".codex", "skills", "neko-plugin-dev"), hint: "Codex CLI 技能目录;若你的发行版不读取该目录,改用 generic + AGENTS.md 引用" }
    case "opencode": return { dest: join(process.cwd(), ".opencode", "skill", "neko-plugin-dev"), hint: "opencode 项目级技能(与工坊自带部署一致)" }
    case "omp": return { dest: join(homedir(), ".omp", "skills", "neko-plugin-dev"), hint: "omp 技能目录;以 omp 文档为准" }
    default:
      if (!targetDir) throw new Error("generic 底座需要 targetDir(技能将被复制到 <targetDir>/neko-plugin-dev)")
      return { dest: join(resolve(targetDir), "neko-plugin-dev"), hint: "通用技能目录;若底座不自动扫描,请在 AGENTS.md 里写明引用该 SKILL.md" }
  }
}

async function toolScaffold(args) {
  const packId = args.packId || "neko-plugin"
  const template = args.template || "reminder"
  // packId / template 直接拼进模板读取路径:入口先按 packs/ 的合法清单校验,拒绝 "../" 越界与不存在的名字
  await assertValidPackTemplate(packId, template)
  const nekoRepoRoot = resolve(String(args.nekoRepo || NEKO_DEFAULT))
  if (!args.nekoRepo && !NEKO_DEFAULT) throw new Error("缺少 nekoRepo(参数或环境变量 WB_NEKO_REPO)")
  // 相对路径按进程 cwd 解析成绝对路径(Issue #3):否则落盘与 check/build 各按各的 cwd 解析
  const out = resolve(String(args.out || PROJECTS_DEFAULT))
  return scaffoldAndVerify(
    packId,
    template,
    {
      PLUGIN_ID: String(args.pluginId ?? ""),
      PLUGIN_NAME: String(args.pluginName ?? ""),
      CLASS_NAME: String(args.className ?? ""),
      PLUGIN_AUTHOR: String(args.pluginAuthor ?? ""),
    },
    { targetDir: out, nekoRepoRoot, python: args.python || PY_DEFAULT, strict: args.strict === true },
  )
}

async function toolVerify(args) {
  const nekoRepoRoot = resolve(String(args.nekoRepo || NEKO_DEFAULT))
  if (!args.nekoRepo && !NEKO_DEFAULT) throw new Error("缺少 nekoRepo(参数或环境变量 WB_NEKO_REPO)")
  if (!args.pluginDir) throw new Error("缺少 pluginDir")
  return verifyProject(nekoRepoRoot, resolve(String(args.pluginDir)), {
    python: args.python || PY_DEFAULT,
    outPath: args.outPath ? resolve(String(args.outPath)) : undefined,
    strict: args.strict === true,
  })
}

function toolInstallSkill(args) {
  if (!existsSync(SKILL_SRC)) throw new Error(`技能包缺失:${SKILL_SRC}`)
  const { dest, hint } = skillTarget(args.agent || "generic", args.targetDir)
  mkdirSync(dest, { recursive: true })
  // 复制时替换 <WORKSHOP_DIR>(Issue #3):技能装到别的底座后,SKILL.md/market-catalog 里的
  // 语料路径必须指向真实工坊根;统一正斜杠,macOS/Linux 也能用
  const workshopDir = WORKSHOP_ROOT.replace(/\\/g, "/")
  // issue #16 第 5 点/#19 第 4 点:这里以前写死「15 页」,deep-dive 之类的文件一进仓就过期。
  // 页数改为运行时数(只数 references/ 下的文件),文档与返回值都不再抄第二个数。
  let refCount = 0
  const walk = (rel) => {
    for (const e of readdirSync(join(SKILL_SRC, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      const src = join(SKILL_SRC, r)
      const dst = join(dest, r)
      if (e.isDirectory()) {
        mkdirSync(dst, { recursive: true })
        walk(r)
        continue
      }
      const buf = readFileSync(src)
      if (r.startsWith("references/")) refCount++
      if (buf.includes(0)) {
        writeFileSync(dst, buf) // 二进制原样(当前技能包全是文本,防御)
        continue
      }
      writeFileSync(dst, buf.toString("utf8").split("<WORKSHOP_DIR>").join(workshopDir), "utf8")
    }
  }
  walk("")
  return {
    installed: dest,
    files: "SKILL.md + references/*(本次实际复制 " + refCount + " 个参考文件;数量由运行时统计,不再写死页数;<WORKSHOP_DIR> 已替换为 " + workshopDir + ")",
    usage: hint,
    pipeline: "让 Agent 读该 SKILL.md 后,用 wb-plugin CLI(或本 MCP 的 wb_scaffold/wb_verify)完成 生成→check→build",
  }
}

const TOOLS = [
  {
    name: "wb_scaffold",
    description: "从模板生成 N.E.K.O. 插件项目并跑 check→build,产出 .neko-plugin(可 strict:warning 视为失败)",
    inputSchema: {
      type: "object",
      properties: {
        pluginId: { type: "string", description: "插件 ID(如 hydration_cat)" },
        pluginName: { type: "string", description: "插件显示名(中文即可)" },
        className: { type: "string", description: "入口类名(如 HydrationCatPlugin)" },
        pluginAuthor: { type: "string", description: "作者名(可选;默认读本机 git 身份)" },
        packId: { type: "string", description: "默认 neko-plugin" },
        template: { type: "string", description: "模板:reminder|notes|hello_world,默认 reminder" },
        out: { type: "string", description: "项目落盘目录,默认工坊 workspace" },
        nekoRepo: { type: "string", description: "N.E.K.O 源码根(check/build 依赖)" },
        python: { type: "string", description: "带 SDK 依赖的解释器" },
        strict: { type: "boolean", description: "true 时 warning 一律视为失败" },
      },
      required: ["pluginId", "pluginName", "className"],
    },
  },
  {
    name: "wb_verify",
    description: "对已有插件目录跑 check→build;strict=true 时 warning 视为失败并跳过 build",
    inputSchema: {
      type: "object",
      properties: {
        pluginDir: { type: "string" },
        nekoRepo: { type: "string" },
        python: { type: "string" },
        outPath: { type: "string", description: ".neko-plugin 产物路径" },
        strict: { type: "boolean" },
      },
      required: ["pluginDir"],
    },
  },
  {
    name: "wb_install_skill",
    description: "把 neko-plugin-dev 技能包安装到任意 Agent 底座(claude|codex|opencode|omp|generic)",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", enum: ["claude", "codex", "opencode", "omp", "generic"], description: "默认 generic" },
        targetDir: { type: "string", description: "generic 时的技能目标目录" },
      },
    },
  },
]

function ok(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
}
function err(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n")
}

async function dispatch(method, params) {
  if (method === "initialize") {
    return { protocolVersion: params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: SERVER_INFO }
  }
  if (method === "ping") return {}
  if (method === "tools/list") return { tools: TOOLS }
  if (method === "tools/call") {
    const { name, arguments: args = {} } = params || {}
    let data
    if (name === "wb_scaffold") data = await toolScaffold(args)
    else if (name === "wb_verify") data = await toolVerify(args)
    else if (name === "wb_install_skill") data = toolInstallSkill(args)
    else throw { code: -32602, message: `未知工具:${name}` }
    const slim = (data.files && typeof data.files === "object")
      ? { ...data, files: Object.keys(data.files) } // 文件内容太长,只回文件名
      : data
    return { content: [{ type: "text", text: JSON.stringify({ ok: true, ...slim }, null, 2) }] }
  }
  throw { code: -32601, message: `未知方法:${method}` }
}

let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { err(null, -32700, "解析错误"); continue }
    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") continue
    const isNotify = msg.id === undefined || msg.id === null
    dispatch(msg.method, msg.params)
      .then((result) => { if (!isNotify) ok(msg.id, result) })
      .catch((e) => { if (!isNotify) err(msg.id, e?.code ?? -32603, e?.message ?? String(e)) })
  }
})
process.stdin.on("end", () => process.exit(0))
