import { existsSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

/** 专家包目录(与 packs/ 并列)。WorkBuddy / CodeBuddy 专家包格式。 */
export const EXPERTS_DIR = join(import.meta.dir, "..", "experts")

export interface ExpertMember {
  id: string
  role?: string
  avatar?: string
  displayName?: { en?: string; zh?: string }
}

export interface ExpertManifest {
  name: string
  version?: string
  description?: string
  agents: string[]
  avatar?: string
  expertType?: string
  agentName?: string
  teamInfo?: { leadAgent?: string; memberAgents?: string[] }
  members?: ExpertMember[]
  [key: string]: unknown
}

export interface ExpertPack {
  id: string
  dir: string
  manifest: ExpertManifest | null
  /** 包内全部文件的相对路径(正斜杠) */
  files: string[]
  /** agent 文档 frontmatter 里的 name,按文件名排序 */
  agentIds: string[]
  /** 每位成员(主理人除外)的会诊卡,按 agent id(文件名)索引;缺卡/无该段为 null */
  cards?: Record<string, ConsultCard | null>
  /** 清单问题;空数组=自洽 */
  problems: string[]
}

// ---------- 会诊卡(3-1):每位参与会诊的专家文档里的「## 会诊卡」段 ----------
/** 专家文档里会诊卡的标题 */
export const CONSULT_CARD_HEADING = "## 会诊卡"
/** 单张会诊卡正文字数上限(去除空白后的字符数) */
export const CONSULT_CARD_MAX_CHARS = 400
/** 会诊卡四字段:[对象字段名, 文档里的标签] */
export const CONSULT_CARD_FIELDS = [
  ["duty", "职责"],
  ["excluded", "不管什么"],
  ["checkpoints", "检查要点"],
  ["outputFormat", "输出格式"],
] as const

export interface ConsultCard {
  /** 职责 */
  duty: string
  /** 不管什么 */
  excluded: string
  /** 检查要点 */
  checkpoints: string
  /** 输出格式 */
  outputFormat: string
  /** 卡片正文原文(去掉「## 会诊卡」标题行,首尾空白已 trim) */
  raw: string
  /** 正文去除空白后的字符数(Unicode 码点) */
  chars: number
}

const CARD_INLINE_RE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?(职责|不管什么|检查要点|输出格式)(?:\*\*|__)?\s*[:：]\s*(.*)$/
const CARD_HEADING_RE = /^\s*#{3,4}\s*(职责|不管什么|检查要点|输出格式)\s*[:：]?\s*$/
const CARD_LABEL_TO_KEY: Record<string, "duty" | "excluded" | "checkpoints" | "outputFormat"> = {
  职责: "duty",
  不管什么: "excluded",
  检查要点: "checkpoints",
  输出格式: "outputFormat",
}

/** 解析专家文档里的「## 会诊卡」段;没有这一段返回 null */
export function parseConsultCard(text: string): ConsultCard | null {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  const lines = normalized.split("\n")
  const start = lines.findIndex((line) => line.trim() === CONSULT_CARD_HEADING)
  if (start < 0) return null
  const bodyLines: string[] = []
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,2}\s/.test(lines[i])) break
    bodyLines.push(lines[i])
  }
  const raw = bodyLines.join("\n").trim()
  const card: ConsultCard = {
    duty: "",
    excluded: "",
    checkpoints: "",
    outputFormat: "",
    raw,
    chars: Array.from(raw.replace(/\s+/g, "")).length,
  }
  let current: "duty" | "excluded" | "checkpoints" | "outputFormat" | null = null
  for (const line of bodyLines) {
    const inline = line.match(CARD_INLINE_RE)
    if (inline) {
      current = CARD_LABEL_TO_KEY[inline[1]]
      card[current] = inline[2].trim()
      continue
    }
    const heading = line.match(CARD_HEADING_RE)
    if (heading) {
      current = CARD_LABEL_TO_KEY[heading[1]]
      card[current] = ""
      continue
    }
    if (current && line.trim()) {
      const piece = line.trim()
      card[current] = card[current] ? card[current] + "\n" + piece : piece
    }
  }
  return card
}

/** 校验一张会诊卡:缺卡、缺四字段之一、超过 400 字都会记问题 */
export function validateConsultCard(card: ConsultCard | null | undefined, id: string): string[] {
  if (!card) return [`缺会诊卡:${id}`]
  const problems: string[] = []
  for (const [key, label] of CONSULT_CARD_FIELDS) {
    if (!isStr(card[key])) problems.push(`会诊卡缺「${label}」:${id}`)
  }
  if (card.chars > CONSULT_CARD_MAX_CHARS) {
    problems.push(`会诊卡超过 ${CONSULT_CARD_MAX_CHARS} 字(实际 ${card.chars} 字):${id}`)
  }
  return problems
}

/** 取 markdown frontmatter 的 name 字段(没有 frontmatter 返回 null) */
export function readFrontmatterName(text: string): string | null {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  if (!normalized.startsWith("---\n")) return null
  const end = normalized.indexOf("\n---", 3)
  if (end < 0) return null
  const block = normalized.slice(4, end)
  const hit = block.match(/^name:\s*(.+)$/m)
  if (!hit) return null
  return hit[1].trim().replace(/^["']|["']$/g, "")
}

const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0

/**
 * 校验专家包清单与包内文件是否对得上。
 * 纯函数:不碰文件系统,便于用构造数据覆盖错误输入。
 */
export function validateExpertManifest(
  manifest: unknown,
  ctx: { files: string[]; agentIds: string[]; cards?: Record<string, ConsultCard | null> },
): string[] {
  const problems: string[] = []
  if (!manifest || typeof manifest !== "object") return ["plugin.json 不是合法对象"]
  const m = manifest as Partial<ExpertManifest>
  const { files, agentIds, cards } = ctx

  if (!isStr(m.name)) problems.push("缺少 name")

  const agents = Array.isArray(m.agents) ? m.agents : []
  if (agents.length === 0) problems.push("agents 为空")
  for (const a of agents) {
    if (!isStr(a)) {
      problems.push("agents 里有非字符串项")
      continue
    }
    const rel = a.replace(/^\.\//, "")
    if (!rel.endsWith(".md")) problems.push(`agents 项不是 .md:${a}`)
    if (!files.includes(rel)) problems.push(`agents 指向的文件不存在:${a}`)
  }

  // 反向:agents/ 下的文档必须全部登记,避免"加了人但清单忘写"
  const onDisk = files.filter((f) => /^agents\/[^/]+\.md$/.test(f))
  for (const f of onDisk) {
    if (!agents.some((a) => isStr(a) && a.replace(/^\.\//, "") === f)) {
      problems.push(`agents/ 下有未登记的文档:${f}`)
    }
  }
  if (onDisk.length !== agentIds.length) {
    problems.push(`agents/ 下有 ${onDisk.length - agentIds.length} 个文档缺 frontmatter name`)
  }
  for (const f of onDisk) {
    const stem = f.slice("agents/".length, -".md".length)
    if (!agentIds.includes(stem)) {
      // 名字可自定义,只要求 id 能对上文件名(成员 avatar/id 都按这个约定)
      problems.push(`agent 文档的 name 与文件名不一致:${f}`)
    }
  }

  if (m.avatar !== undefined) {
    if (!isStr(m.avatar)) problems.push("avatar 不是字符串")
    else if (!files.includes(m.avatar)) problems.push(`avatar 文件不存在:${m.avatar}`)
  }

  const members = Array.isArray(m.members) ? m.members : []
  if (members.length > 0 && members.length !== agents.length) {
    problems.push(`members(${members.length}) 与 agents(${agents.length}) 数量不一致`)
  }
  for (const mem of members) {
    if (!isStr(mem?.id)) {
      problems.push("members 里有缺少 id 的成员")
      continue
    }
    if (agentIds.length > 0 && !agentIds.includes(mem.id)) {
      problems.push(`members.id 找不到对应 agent 文档:${mem.id}`)
    }
    if (mem.avatar !== undefined && !files.includes(mem.avatar)) {
      problems.push(`成员头像不存在:${mem.id} → ${mem.avatar}`)
    }
  }

  const lead = m.teamInfo?.leadAgent ?? m.agentName
  if (lead !== undefined && !agentIds.includes(String(lead))) {
    problems.push(`主理人找不到对应 agent 文档:${String(lead)}`)
  }
  for (const sub of m.teamInfo?.memberAgents ?? []) {
    if (!agentIds.includes(sub)) problems.push(`teamInfo.memberAgents 找不到对应文档:${sub}`)
  }

  // 会诊卡:所有参与会诊的专家(主理人除外,按 members / agents 实际名单)必须有「## 会诊卡」,
  // 四字段齐全且不超过 400 字;缺段或不合规都记问题(启用专家包时会被 pickExpertPack 拦下)
  const memberIds = members.map((mem) => (isStr(mem?.id) ? mem.id : "")).filter(Boolean)
  const onDiskStems = onDisk.map((f) => f.slice("agents/".length, -".md".length))
  const cardIds = Array.from(
    new Set((memberIds.length ? memberIds : onDiskStems).filter((id) => id !== String(lead ?? ""))),
  )
  for (const id of cardIds) problems.push(...validateConsultCard(cards?.[id], id))

  return problems
}

async function listFiles(dir: string, base = dir): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await listFiles(abs, base)))
    else out.push(abs.slice(base.length + 1).replace(/\\/g, "/"))
  }
  return out
}

/** 扫描 experts/ 下的全部专家包;缺清单的目录也会被列出(problems 非空) */
export async function loadExperts(root: string = EXPERTS_DIR): Promise<ExpertPack[]> {
  if (!existsSync(root)) return []
  const packs: ExpertPack[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue
    const dir = join(root, entry.name)
    const files = (await listFiles(dir)).sort()
    const manifestRel = ".codebuddy-plugin/plugin.json"
    let manifest: ExpertManifest | null = null
    const problems: string[] = []
    if (!files.includes(manifestRel)) {
      problems.push(`缺少 ${manifestRel}`)
    } else {
      try {
        manifest = JSON.parse(await readFile(join(dir, manifestRel), "utf8")) as ExpertManifest
      } catch (e) {
        problems.push(`${manifestRel} 解析失败:${(e as Error).message}`)
      }
    }

    const agentIds: string[] = []
    const cards: Record<string, ConsultCard | null> = {}
    for (const f of files.filter((x) => /^agents\/[^/]+\.md$/.test(x))) {
      const text = await readFile(join(dir, f), "utf8")
      const name = readFrontmatterName(text)
      if (name) agentIds.push(name)
      cards[f.slice("agents/".length, -".md".length)] = parseConsultCard(text)
    }
    agentIds.sort()

    if (manifest) problems.push(...validateExpertManifest(manifest, { files, agentIds, cards }))
    packs.push({ id: entry.name, dir, manifest, files, agentIds, cards, problems })
  }
  return packs
}
