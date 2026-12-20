/**
 * syntaxcheck - 提取工坊页面主脚本并做语法检查,定位解析错误
 * 目标:默认隔离实例(tools/probes/paths.cjs 的 5199),真实端口 5099 会被直接拒绝。
 */
import { writeFileSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"

const P = createRequire(import.meta.url)("./paths.cjs")
const TARGET = P.guardTarget()
const html = await (await fetch(TARGET + "/")).text()
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
console.log("script blocks:", scripts.length)
let i = 0
for (const src of scripts) {
  i++
  const f = process.env.TEMP + `\\wb_page_script_${i}.js`
  writeFileSync(f, src, "utf8")
  try {
    // bun 能解析就是语法 OK
    await import("data:text/javascript," + encodeURIComponent(src))
    console.log(`script #${i}: OK (${src.length} chars)`)
  } catch (e) {
    console.log(`script #${i}: SYNTAX/RUNTIME ERROR -> ${String(e?.message || e).slice(0, 300)}`)
  }
}
