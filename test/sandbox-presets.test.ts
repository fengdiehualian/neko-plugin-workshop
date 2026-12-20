import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as presets from "../src/studio/sandbox-presets.mjs"
import {
  PRESET_ID_RE, PRESET_NAME_MAX, PRESETS_FILE_MAX_BYTES, PRESETS_PER_TARGET, PRESETS_TOTAL,
  deleteSandboxPreset, listSandboxPresets, readSandboxPresetsFile, saveSandboxPreset,
} from "../src/studio/sandbox-presets.mjs"
import { ARGS_MAX_BYTES, normalizeSandboxArgs } from "../src/studio/sandbox-runner.mjs"

// 参数预设(src/studio/sandbox-presets.mjs)的单测(二期,方案 9.3;拆解 B5 第 6 小节):不需要 Python、不起实例,
// 在临时目录里读写一个预设文件。预设模块只按调用方传进来的文件路径干活,所以测试只要给它临时目录下的一个路径。
//
// 这一份钉着几件事,哪一条被改坏都有用例会红:
//   · 记录只按白名单的键生成(八个,先后钉住);请求里多塞的键(--yes、确认许可、沙箱根、脚本路径这些)不进文件;
//   · 参数、上限的规则,和试运行用的是同一份(normalizeSandboxArgs、三条正则);名字按 Unicode 类别判,存的时候和读文件
//     的时候是同一条(看不出字来的字符不许有、至少一个看得见的字、不能和下拉第一项同名);接口直调时的边角也拦住
//     (argsText 不是字符串);
//   · 给页面的只有用得上的:argsOk 为假的那套参数原文给空串;错误里不带参数原文,也不带解析器的原话;
//   · 文件读不动时不改它:列出来是空的并带原因,保存和删除都回 400,文件原样;
//   · 写文件失败不留含参数值的 .tmp(写临时文件、改名两步各换成一个会抛错的,走 io 入口);
//   · 读、改、写在一次同步调用里做完(挨得再近的两次保存也不互相覆盖)。

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SRC = join(ROOT, "src", "studio", "sandbox-presets.mjs")

const tmpDirs: string[] = []
afterAll(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }) })

type Rec = Record<string, any>

/** 一个临时的「工坊」目录:预设文件在它下面的 runtime/ 里。第一次存之前这个文件夹都不建。 */
function shop() {
  // tmpdir() 在 Windows 上常是 8.3 短名:换成真实路径(同 test/sandbox-runner.test.ts)
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sb-presets-")))
  tmpDirs.push(dir)
  const file = join(dir, "runtime", "sandbox-presets.json")
  return { dir, file, tmp: `${file}.tmp` }
}

const ARGS = '{"text": "你好"}'
/** 一份哪条规则都过的请求 */
const base = (extra: Rec = {}): Rec => ({ pluginRef: "sb:demo", pluginId: "demo", entry: "demo.echo", name: "默认参数", argsText: ARGS, ...extra })
const save = (file: string, extra: Rec = {}, io?: Rec): Rec => saveSandboxPreset(file, base(extra), io) as Rec
const list = (file: string, pluginRef = "sb:demo", entry = "demo.echo"): Rec => listSandboxPresets(file, pluginRef, entry) as Rec
const textOf = (file: string) => readFileSync(file, "utf8")
const docOf = (file: string) => JSON.parse(textOf(file)) as Rec
/** 直接往预设文件里写一份(模拟手改):runtime 文件夹不在就先建 */
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, "utf8") }

/** 一条记录的键,先后钉住(拆解 B5 第 2 小节给的文件样子) */
const RECORD_KEYS = ["id", "pluginRef", "pluginId", "entry", "name", "argsText", "createdAt", "updatedAt"]
/** 给页面的那一条的键,先后钉住:只有这六个 */
const ITEM_KEYS = ["id", "name", "argsText", "argsOk", "createdAt", "updatedAt"]

const REF_USAGE = "插件要写成 ws:<工作区目录名>、ext:<已关联项目标识> 或 sb:<插件 id>。"
const ENTRY_BAD = "入口 id 不合法:只能用文字、数字、下划线、点和短横线,最长 128 个字符,开头不能是短横线。"
const NO_SUCH = "没有这套预设(可能已经被删了)。刷新页面再看。"
const ARGS_BAD = "参数不合规则:要是 JSON 对象(最外层是花括号,不能是数组或 null),UTF-8 不超过 8 KiB。"
const ARGS_TYPE_BAD = "参数原文(argsText)要是字符串:参数框里写的是什么就原样传什么;不带参数就传空串。"
const NAME_UNSEEN_BAD = "预设名字里不能有换行、制表这类控制字符,也不能有看不见的零宽字符,换一个名字。"
const NAME_BLANK_BAD = "预设名字里一个看得见的字都没有,换一个名字。"
const NAME_PLACEHOLDER_BAD = "「（不选）」是下拉第一项的名字,预设不能叫这个,换一个名字。"
const BROKEN_TAIL = "。面板没有改它;把它改好或删掉以后再点「🔄 刷新」。"
const broken = (reason: string) => `预设文件读不动:${reason}${BROKEN_TAIL}`

describe("参数预设 sandbox-presets.mjs:读、存、删(不需要 Python、不起实例)", () => {
  // ---------------------------------------------------------------- 文件和记录的样子

  test("导出只有四个常量、四个函数(没有可变状态);几个数就是拆解定的那几个", () => {
    expect(Object.keys(presets).sort()).toEqual([
      "PRESETS_FILE_MAX_BYTES", "PRESETS_PER_TARGET", "PRESETS_TOTAL", "PRESET_ID_RE", "PRESET_NAME_MAX",
      "deleteSandboxPreset", "listSandboxPresets", "readSandboxPresetsFile", "saveSandboxPreset",
    ])
    expect([PRESET_NAME_MAX, PRESETS_PER_TARGET, PRESETS_TOTAL, PRESETS_FILE_MAX_BYTES]).toEqual([40, 10, 50, 512 * 1024])
    expect(PRESET_ID_RE.test("sp_0123456789ab")).toBe(true)
    for (const bad of ["sp_0123456789", "sb_0123456789ab", "sp_0123456789ab0", "sp_0123456789a!", ""]) expect(PRESET_ID_RE.test(bad), bad).toBe(false)
    for (const k of ["deleteSandboxPreset", "listSandboxPresets", "readSandboxPresetsFile", "saveSandboxPreset"] as const) {
      expect(typeof presets[k], k).toBe("function")
    }
  })

  test("源码守卫:模块不打日志(参数值和预设名字不进 studio.log)、不用 writeJsonAtomic、没有路由字样(不进对外面快照)", () => {
    const src = readFileSync(SRC, "utf8")
    // 和 test/sandbox-runner.test.ts 同一条:工坊把 console.* 全局替换成「先追加到 runtime/studio.log 再输出」
    expect(/console\.(log|warn|error|info|debug|trace)\s*\(/.test(src), "模块里不该调用 console").toBe(false)
    expect(src.includes("writeJsonAtomic("), "写文件只走模块自己的三步,不调 writeJsonAtomic").toBe(false)
    expect(/url\.pathname\s*===/.test(src), "新模块里不写路由字样").toBe(false)
  })

  test("文件不存在:列表是空的、不带原因;不建文件(校验没过的保存也不建,连 runtime 文件夹都不建)", () => {
    const { file, dir } = shop()
    expect(list(file)).toEqual({ ok: true, items: [], broken: "", skipped: 0 })
    expect(readSandboxPresetsFile(file)).toEqual({ ok: true, items: [], skipped: 0 })
    expect(existsSync(join(dir, "runtime"))).toBe(false)
    expect(save(file, { name: "   " })).toMatchObject({ ok: false, status: 400 })
    expect(save(file, { argsText: "[1]" })).toMatchObject({ ok: false, status: 400 })
    expect(existsSync(join(dir, "runtime")), "没存成就不建文件夹").toBe(false)
  })

  test("存一套:应答是 ok 加那一条(六个键);文件最外层只有 schema 和 items,记录是白名单那八个键、先后钉住;文件文本里有参数值(明文)", () => {
    const { file, tmp } = shop()
    const r = save(file, {}, { now: () => 1700000000000 })
    expect(Object.keys(r)).toEqual(["ok", "item"])
    expect(r.ok).toBe(true)
    expect(Object.keys(r.item)).toEqual(ITEM_KEYS)
    expect(r.item).toMatchObject({ name: "默认参数", argsText: ARGS, argsOk: true, createdAt: 1700000000000, updatedAt: 1700000000000 })
    expect(r.item.id, "id 是 sp_ 加 12 位").toMatch(PRESET_ID_RE)
    expect(String(r.item.id).length).toBe(15)

    const text = textOf(file)
    expect(text.endsWith("\n"), "末尾有换行(人要手改这个文件,按习惯来)").toBe(true)
    expect(text).toContain("你好")
    const doc = JSON.parse(text)
    expect(Object.keys(doc)).toEqual(["schema", "items"])
    expect(doc.schema).toBe(1)
    expect(doc.items).toHaveLength(1)
    expect(Object.keys(doc.items[0])).toEqual(RECORD_KEYS)
    expect(doc.items[0]).toEqual({
      id: r.item.id, pluginRef: "sb:demo", pluginId: "demo", entry: "demo.echo", name: "默认参数",
      argsText: ARGS, createdAt: 1700000000000, updatedAt: 1700000000000,
    })
    // 文件是缩进排过的(两格),人打开看得懂
    expect(text).toContain('\n  "schema": 1,\n  "items": [\n    {\n      "id": "')
    expect(existsSync(tmp), "存完不留 .tmp").toBe(false)
    // 列表给的就是这一条,同一副样子
    expect(list(file)).toEqual({ ok: true, items: [r.item], broken: "", skipped: 0 })
  })

  test("工作区插件(ws:<目录名>)和沙箱插件(sb:<插件 id>)都能存;不带参数的那套(空参)存的是空串", () => {
    const { file } = shop()
    expect(save(file, { pluginRef: "ws:demo_1-x", pluginId: "demo_1x", name: "工作区的" }).ok).toBe(true)
    const empty = save(file, { pluginRef: "ws:demo_1-x", pluginId: "demo_1x", name: "空参", argsText: "  \n" })
    expect(empty.ok).toBe(true)
    expect(empty.item).toMatchObject({ argsText: "", argsOk: true })
    expect(docOf(file).items.map((x: Rec) => [x.pluginRef, x.pluginId, x.name, x.argsText])).toEqual([
      ["ws:demo_1-x", "demo_1x", "工作区的", ARGS], ["ws:demo_1-x", "demo_1x", "空参", ""],
    ])
    expect(list(file, "ws:demo_1-x").items.map((x: Rec) => x.name)).toEqual(["工作区的", "空参"])
  })

  test("请求里多出来的键(yes、confirmFor、sandboxRoot、script、python、timeoutSec)不进文件:后端只按白名单生成记录", () => {
    const { file } = shop()
    const r = save(file, {
      yes: true, confirmFor: "sb_confirm_9f", sandboxRoot: "C:/sb-root-7q", script: "C:/sb/sandbox.py", python: "C:/sb/python.exe", timeoutSec: 300,
    })
    expect(r.ok).toBe(true)
    const text = textOf(file)
    for (const k of ['"yes"', '"confirmFor"', '"sandboxRoot"', '"script"', '"python"', '"timeoutSec"']) {
      expect(text.includes(k), `文件里不该有键名 ${k}`).toBe(false)
    }
    for (const v of ["--yes", "sb_confirm_9f", "sb-root-7q", "sandbox.py", "python.exe", '"300"']) {
      expect(text.includes(v), `文件里不该有 ${v}`).toBe(false)
    }
    expect(Object.keys(docOf(file).items[0])).toEqual(RECORD_KEYS)
  })

  // ---------------------------------------------------------------- 名字、参数、形状、上限

  test("名字:空、只有空白、超过 40 个字、同入口重名都回 400;不同入口、不同插件可以同名;首尾空白去掉后算;不合规时不写文件", () => {
    const { file } = shop()
    for (const name of ["", "   ", "\t\n", 123, null, undefined]) {
      expect(save(file, { name }), JSON.stringify(name)).toEqual({ ok: false, status: 400, error: "先给预设起个名字(最多 40 个字)。" })
    }
    expect(save(file, { name: "字".repeat(PRESET_NAME_MAX + 1) }), "41 个字").toMatchObject({ ok: false, status: 400 })
    expect(save(file, { name: "  " + "字".repeat(PRESET_NAME_MAX + 1) + "  " }), "去掉首尾空白还是 41 个字").toMatchObject({ ok: false, status: 400 })
    expect(save(file, { name: "字".repeat(PRESET_NAME_MAX + 1) }).error).toBe("预设名字太长了:最多 40 个字(现在是 41 个字)。")
    // 看不出字来的字符(按 Unicode 类别判,不手写范围):名字全是零宽字符(trim 不认它,上面那条拦不住)、名字里夹着零宽字符、
    // 换行、制表、别的控制字符、软连字符、私用区、还没分配的码位、单独的代理项、双向控制符、韩文和盲文的填充符 ——
    // 填充符的类别不是 C,单列出来;不列的话下拉里会多出一枚空白的选项(名字框里粘贴就到得了)
    const unseen = [
      "\u200B\u200B", "甲\u200B乙", "甲\n乙", "甲\t乙", "甲\u0000乙", "甲\u0085乙",
      "甲\u00AD乙", "\uE000", "\u0378", JSON.parse('"\\ud800"'),
      "甲\u202E乙", "\u2066甲", "甲\u2069乙",
      "\u3164", "甲\u3164乙", "\u115F", "\u1160甲", "\u2800", "\uFFA0甲",
    ]
    for (const name of unseen) {
      expect(save(file, { name }), JSON.stringify(name)).toEqual({ ok: false, status: 400, error: NAME_UNSEEN_BAD })
    }
    // 一个看得见的字都没有:只剩组合符号(它得跟在基字后面才显示得出来)。trim 和上面那条都拦不住
    for (const name of ["\u0301\u0302", " \u0301 ", "\u00A0\u0301"]) {
      expect(save(file, { name }), JSON.stringify(name)).toEqual({ ok: false, status: 400, error: NAME_BLANK_BAD })
    }
    // 和下拉第一项同名:下拉里就分不清是「不选」还是一套预设
    expect(save(file, { name: "（不选）" })).toEqual({ ok: false, status: 400, error: NAME_PLACEHOLDER_BAD })
    expect(save(file, { name: "  （不选） " })).toEqual({ ok: false, status: 400, error: NAME_PLACEHOLDER_BAD })
    expect(existsSync(file), "名字不合规则:文件没被建出来").toBe(false)

    // 正好 40 个字可以;存进去的是去掉首尾空白之后的
    const forty = "字".repeat(PRESET_NAME_MAX)
    expect(save(file, { name: "  " + forty + "  " }).ok).toBe(true)
    expect(docOf(file).items[0].name).toBe(forty)

    // 同入口重名(去掉首尾空白之后相同也算)
    expect(save(file, { name: "  " + forty + " " })).toEqual({ ok: false, status: 400, error: `这个入口已经有叫「${forty}」的预设了,换一个名字。` })
    // 别的入口、别的插件可以同名
    expect(save(file, { name: forty, entry: "other.echo" }).ok, "别的入口可以同名").toBe(true)
    expect(save(file, { name: forty, pluginRef: "ws:demo", pluginId: "demo" }).ok, "别的插件可以同名").toBe(true)
    // 改自己(带自己的 id)不算重名
    const mine = list(file).items[0]
    expect(saveSandboxPreset(file, base({ id: mine.id, name: " " + forty })).ok, "改自己不算重名").toBe(true)
    expect(docOf(file).items[0].name).toBe(forty)
    // 同一入口里另一套改成它的名字:回 400,文件不动
    save(file, { name: "丙" })
    const before = textOf(file)
    const other = list(file).items[1]
    expect(other.name).toBe("丙")
    const dup = saveSandboxPreset(file, base({ id: other.id, name: "  " + forty + " " })) as Rec
    expect(dup).toEqual({ ok: false, status: 400, error: `这个入口已经有叫「${forty}」的预设了,换一个名字。` })
    expect(textOf(file)).toBe(before)
  })

  test("名字里看得见的字都认:中文、字母数字、中间的空格、单个 emoji、带音标的字母、跟在基字后面的组合符号都存得进;用零宽连接符拼出来的 emoji 存不进(那个连接符是类别 C)", () => {
    const { file } = shop()
    const kept = ["默认参数", "abc", "甲 乙", "A-1_v2.0", "\uD83D\uDE00预设", "résumé", "e\u0301(组合符号)", "甲\u00A0乙"]
    for (const name of kept) expect(save(file, { name }), JSON.stringify(name)).toMatchObject({ ok: true, item: { name } })
    expect(list(file).items.map((x: Rec) => x.name)).toEqual(kept)
    // 用零宽连接符(U+200D)拼出来的 emoji:里面有类别 C 的字符,当不了名字(宁可不给)
    const zwj = "\uD83D\uDC69\u200D\uD83D\uDCBB\u9884\u8BBE"
    expect(save(file, { name: zwj })).toEqual({ ok: false, status: 400, error: NAME_UNSEEN_BAD })
    expect(docOf(file).items).toHaveLength(kept.length)
  })

  test("参数:不是 JSON、是数组、是 null、超过 8 KiB 都回 400,原因是接口里一句固定的话,不带解析器回显的参数原文;文件没被改,也不留 .tmp", () => {
    const { file, tmp } = shop()
    expect(save(file, { name: "第一套" }).ok).toBe(true)
    const before = textOf(file)
    const cases = ["{bad", "[1,2]", "null", '"字符串"', "42", '{"a": "' + "x".repeat(ARGS_MAX_BYTES) + '"}', '{"a": "' + "汉".repeat(3000) + '"}']
    for (const argsText of cases) {
      expect(save(file, { name: "第二套", argsText }), argsText.slice(0, 24)).toEqual({ ok: false, status: 400, error: ARGS_BAD })
      expect(textOf(file), "文件没被改").toBe(before)
      expect(existsSync(tmp)).toBe(false)
    }
    // 规则还是 normalizeSandboxArgs 那一份:它说不过的,这儿也都说不过
    for (const argsText of cases) expect(normalizeSandboxArgs(argsText).ok, argsText.slice(0, 24)).toBe(false)
    expect(normalizeSandboxArgs(ARGS).ok).toBe(true)
    // 解析器的原话会回显一小段参数原文(bun 的 JSC 是 Unexpected identifier "<一小段>";别的运行时的措辞没看过)。
    // 预设的接口不把那一句转出去:值没加引号的一份,应答里一个字都不带
    const SECRET = "预设哨兵ARGSxyz"
    const raw = '{"pw": ' + SECRET + '}'
    const r = save(file, { name: "第二套", argsText: raw }) as Rec
    expect(r).toEqual({ ok: false, status: 400, error: ARGS_BAD })
    expect(JSON.stringify(r).includes(SECRET)).toBe(false)
    expect(textOf(file)).toBe(before)
    expect(existsSync(tmp)).toBe(false)
    // 正好 8 KiB(按 UTF-8 的字节数)可以
    const pad = '{"a": "' + "x".repeat(ARGS_MAX_BYTES - 9) + '"}'
    expect(Buffer.byteLength(pad, "utf8")).toBe(ARGS_MAX_BYTES)
    expect(save(file, { name: "正好 8 KiB", argsText: pad }).ok).toBe(true)
  })

  test("argsText 传了就得是字符串:null、数字、对象、数组、布尔都回 400(不悄悄当成空参存进去),文件没被建;不传这个键才是空参", () => {
    const { file } = shop()
    for (const argsText of [null, 123, { text: "你好" }, ["你好"], true]) {
      expect(save(file, { name: "甲", argsText }), JSON.stringify(argsText)).toEqual({ ok: false, status: 400, error: ARGS_TYPE_BAD })
    }
    expect(existsSync(file)).toBe(false)
    const none = saveSandboxPreset(file, { pluginRef: "sb:demo", pluginId: "demo", entry: "demo.echo", name: "空参" }) as Rec
    expect(none).toMatchObject({ ok: true, item: { name: "空参", argsText: "", argsOk: true } })
    expect(Object.keys(none.item)).toEqual(ITEM_KEYS)
  })

  test("插件引用、入口 id、插件 id 的形状:和试运行是同一个规则;不合规则的回 400,文件不动", () => {
    const { file } = shop()
    const cases: [Rec, string][] = [
      [{ pluginRef: "demo" }, REF_USAGE],
      [{ pluginRef: "" }, REF_USAGE],
      [{ pluginRef: "xx:demo" }, REF_USAGE],
      [{ pluginRef: "sb:" }, "插件 id 不合法:(空)。"],
      [{ pluginRef: "sb:bad id" }, "插件 id 不合法:bad id。"],
      [{ pluginRef: "sb:" + "a".repeat(70) + "!" }, "插件 id 不合法:" + "a".repeat(64) + "…。"],
      [{ pluginRef: "ws:.." }, "工作区目录名不合法:..。"],
      [{ pluginRef: "ws:." }, "工作区目录名不合法:.。"],
      [{ entry: "-x" }, ENTRY_BAD],
      [{ entry: "a b" }, ENTRY_BAD],
      [{ entry: "" }, ENTRY_BAD],
      [{ entry: undefined }, ENTRY_BAD],
      [{ pluginId: "bad id" }, "插件 id 不合法。"],
      [{ pluginId: undefined }, "插件 id 不合法。"],
    ]
    for (const [extra, error] of cases) {
      expect(save(file, { name: "甲", ...extra }), JSON.stringify(extra)).toEqual({ ok: false, status: 400, error })
    }
    expect(existsSync(file), "形状不合规则:文件没被建出来").toBe(false)
    // 读也校验形状;少参数也是 400
    expect(list(file, "demo")).toEqual({ ok: false, status: 400, error: REF_USAGE })
    expect(listSandboxPresets(file, "sb:demo")).toEqual({ ok: false, status: 400, error: ENTRY_BAD })
    expect(listSandboxPresets(file, undefined, undefined)).toEqual({ ok: false, status: 400, error: REF_USAGE })
    expect(list(file, "sb:bad id")).toEqual({ ok: false, status: 400, error: "插件 id 不合法:bad id。" })
    // 形状对就行,不去看插件现在在不在(插件目录改了名,旧预设成了孤儿:不清理、不显示)
    expect(list(file, "sb:gone", "gone.echo")).toEqual({ ok: true, items: [], broken: "", skipped: 0 })
    expect(save(file, { pluginRef: "ws:ab", pluginId: "ab", name: "甲" }).ok).toBe(true)
    expect(docOf(file).items[0]).toMatchObject({ pluginRef: "ws:ab", pluginId: "ab" })
  })

  test("请求不是对象的(路由认不出 action 时根本不会调到这儿):当成空请求,回 400,不建文件", () => {
    const { file } = shop()
    // 模块自己不看 action(那是路由的事):请求不是对象时当成空请求,哪条校验都过不了
    expect(saveSandboxPreset(file, "save")).toMatchObject({ ok: false, status: 400 })
    expect(saveSandboxPreset(file, null)).toMatchObject({ ok: false, status: 400 })
    expect(saveSandboxPreset(file, [1, 2])).toMatchObject({ ok: false, status: 400 })
    expect(existsSync(file)).toBe(false)
  })

  test("上限:同一对「插件 + 入口」第 11 套回 400,说的是这个入口已有 10 套;别的入口照样能存;删掉一套又能存", () => {
    const { file } = shop()
    for (let i = 1; i <= PRESETS_PER_TARGET; i++) expect(save(file, { name: `第${i}套` }).ok, `第 ${i} 套`).toBe(true)
    expect(save(file, { name: "第11套" })).toEqual({ ok: false, status: 400, error: "这个入口的预设已经有 10 套了,先删一套再存。" })
    expect(docOf(file).items).toHaveLength(10)
    expect(save(file, { name: "别的入口", entry: "other.echo" }).ok, "别的入口不受这个数限制").toBe(true)
    // 改已有的那套不算多存一套:到了上限照样能改
    const first = list(file).items[0]
    expect(saveSandboxPreset(file, base({ id: first.id, name: "第一套(改)" })).ok).toBe(true)
    // 删掉一套又能存
    expect(deleteSandboxPreset(file, first.id)).toEqual({ ok: true, id: first.id })
    expect(save(file, { name: "第11套" }).ok).toBe(true)
  })

  test("上限:全部第 51 套回 400,说的是一共已有 50 套(每对最多 10 套,分 5 个插件存满)", () => {
    const { file } = shop()
    const targets = PRESETS_TOTAL / PRESETS_PER_TARGET
    for (let p = 0; p < targets; p++) {
      for (let i = 0; i < PRESETS_PER_TARGET; i++) {
        expect(save(file, { pluginRef: `sb:plug${p}`, pluginId: `plug${p}`, name: `p${p}-${i}` }).ok, `插件 ${p} 的第 ${i} 套`).toBe(true)
      }
    }
    expect(docOf(file).items).toHaveLength(PRESETS_TOTAL)
    expect(save(file, { pluginRef: `sb:plug${targets}`, pluginId: `plug${targets}`, name: "第51套" })).toEqual({
      ok: false, status: 400, error: "预设一共已经有 50 套了,先删一套再存。",
    })
    expect(docOf(file).items).toHaveLength(PRESETS_TOTAL)
  })

  test("写回之前先卡一道大小:别写出一个自己都读不动的文件(读不动就存不了也删不了,只能手改)", () => {
    const { file, tmp } = shop()
    // 参数里塞满制表符:原文 8 KiB 以内,写进文件时每个制表符变成两个字符(转义),一套约 16 KB
    const fat = "{" + "\t".repeat(ARGS_MAX_BYTES - 2) + "}"
    expect(Buffer.byteLength(fat, "utf8")).toBe(ARGS_MAX_BYTES)
    const results: Rec[] = []
    for (let p = 0; p < PRESETS_TOTAL / PRESETS_PER_TARGET; p++) {
      for (let i = 0; i < PRESETS_PER_TARGET; i++) results.push(save(file, { pluginRef: `sb:fat${p}`, pluginId: `fat${p}`, name: `f${p}-${i}`, argsText: fat }))
    }
    const failed = results.filter((r) => !r.ok)
    expect(results.length).toBe(PRESETS_TOTAL)
    expect(failed.length, "总有一套会把文件顶过 512 KB").toBeGreaterThan(0)
    for (const r of failed) expect(r).toEqual({ ok: false, status: 400, error: "预设文件要超过 512 KB 了,这一套存不下:先删几套不用的再存。" })
    expect(results.indexOf(failed[0]), "从那一套起,后面的都存不下").toBe(results.length - failed.length)
    expect(statSync(file).size).toBeLessThanOrEqual(PRESETS_FILE_MAX_BYTES)
    // 文件照样读得动,没把人锁在外面
    expect(readSandboxPresetsFile(file).ok).toBe(true)
    expect(docOf(file).items).toHaveLength(results.length - failed.length)
    expect(existsSync(tmp)).toBe(false)
    // 删掉一套大的,再存一套小的:存得进
    expect(deleteSandboxPreset(file, docOf(file).items[0].id).ok).toBe(true)
    expect(save(file, { pluginRef: "sb:small", pluginId: "small", name: "小的" }).ok).toBe(true)
  })

  // ---------------------------------------------------------------- 文件读不动时

  const BROKEN: [string, string, string][] = [
    ["坏 JSON", "{not json", "内容不是合法的 JSON"],
    ["最外层是数组", "[1,2]", '最外层不是一个对象(要形如 {"schema": 1, "items": […]})'],
    ["最外层是字符串", '"文本"', '最外层不是一个对象(要形如 {"schema": 1, "items": […]})'],
    ["null", "null", '最外层不是一个对象(要形如 {"schema": 1, "items": […]})'],
    ["没有 schema", '{"items":[]}', "schema 不是 1(没有这个键)"],
    ["schema 是 2", '{"schema":2,"items":[]}', "schema 不是 1(是 2)"],
    // schema 的值不是数:字符串带上引号照实说(最多 40 个字),别的只说是什么(不说 [object Object])
    ["schema 是字符串 \"1\"", '{"schema":"1","items":[]}', 'schema 不是 1(是 "1")'],
    ["schema 是 null", '{"schema":null,"items":[]}', "schema 不是 1(是 null)"],
    ["schema 是数组", '{"schema":[1],"items":[]}', "schema 不是 1(是一个数组)"],
    ["schema 是对象", '{"schema":{"a":1},"items":[]}', "schema 不是 1(是一个对象)"],
    ["schema 是 true", '{"schema":true,"items":[]}', "schema 不是 1(是 true)"],
    ["schema 是一长串", '{"schema":"' + "字".repeat(60) + '","items":[]}', "schema 不是 1(是 \"" + "字".repeat(40) + "…\")"],
    ["items 不是数组", '{"schema":1,"items":{}}', "items 不是数组"],
    ["太大(超过 512 KB,内容本身是合法的)", '{"schema":1,"items":[]}' + " ".repeat(PRESETS_FILE_MAX_BYTES), "文件太大(超过 512 KB)"],
  ]

  test("文件读不动:列表为空并带原因;保存和删除都回 400;文件原样没动,也不留 .tmp", () => {
    for (const [what, text, reason] of BROKEN) {
      const { file, tmp } = shop()
      put(file, text)
      expect(list(file), what).toEqual({ ok: true, items: [], broken: reason, skipped: 0 })
      expect(readSandboxPresetsFile(file), what).toEqual({ ok: false, error: reason, skipped: 0 })
      const r = save(file, { name: "存不进去" })
      expect(r, what).toEqual({ ok: false, status: 400, error: broken(reason) })
      const d = deleteSandboxPreset(file, "sp_0123456789ab")
      expect(d, what).toEqual({ ok: false, status: 400, error: broken(reason) })
      expect(textOf(file), `${what}:文件原样没动`).toBe(text)
      expect(existsSync(tmp), `${what}:不留 .tmp`).toBe(false)
    }
  })

  test("文件太大:先看大小,超过 512 KB 就不再往下读(免得把一个大文件整个读进内存);正好 512 KB 照读", () => {
    const empty = '{"schema":1,"items":[]}'
    const big = shop()
    put(big.file, empty + " ".repeat(PRESETS_FILE_MAX_BYTES))
    expect(statSync(big.file).size).toBe(PRESETS_FILE_MAX_BYTES + empty.length)
    let reads = 0
    const realRead = readFileSync
    const spy = { read: (p: string) => { reads++; return realRead(p, "utf8") } }
    const r = listSandboxPresets(big.file, "sb:demo", "demo.echo", spy) as Rec
    expect(r).toEqual({ ok: true, items: [], broken: "文件太大(超过 512 KB)", skipped: 0 })
    expect(reads, "太大就不再往下读").toBe(0)
    // 正好 512 KB(没超过):照读
    const edge = shop()
    put(edge.file, empty + " ".repeat(PRESETS_FILE_MAX_BYTES - empty.length))
    expect(statSync(edge.file).size).toBe(PRESETS_FILE_MAX_BYTES)
    expect(listSandboxPresets(edge.file, "sb:demo", "demo.echo", spy)).toEqual({ ok: true, items: [], broken: "", skipped: 0 })
    expect(reads).toBe(1)
  })

  test("读不出来的原因里不带文件内容:坏 JSON 的原因只有一句话;那个位置上是个文件夹时说的是读不出来", () => {
    const { file } = shop()
    const SECRET = "预设哨兵-别带出来-7q"
    put(file, '{"schema":1,"items":[{"name":"' + SECRET)
    const r = list(file)
    expect(r.broken).toBe("内容不是合法的 JSON")
    expect(JSON.stringify(r).includes(SECRET)).toBe(false)
    // 预设文件的位置上是个文件夹
    rmSync(file)
    mkdirSync(file)
    const dir = list(file)
    expect(dir).toMatchObject({ ok: true, items: [], skipped: 0 })
    expect(dir.broken.startsWith("读不出来:")).toBe(true)
    expect(save(file, { name: "甲" })).toMatchObject({ ok: false, status: 400 })
    expect(statSync(file).isDirectory(), "那个文件夹没被面板动").toBe(true)
  })

  test("schema 的值是一长串时,原因里只带前 40 个字:后面的不带出来;字符串里看不出字来的字符(和名字同一条规矩)换成问号", () => {
    const { file } = shop()
    const SECRET = "预设哨兵-schema-别带出来"
    put(file, '{"schema":"' + "字".repeat(40) + SECRET + '","items":[]}')
    const r = list(file) as Rec
    expect(r.broken).toBe('schema 不是 1(是 "' + "字".repeat(40) + '…")')
    expect(JSON.stringify(r).includes(SECRET)).toBe(false)
    // 字符串里夹着换行、零宽字符、韩文填充符、双向控制符:换成问号(不原样带出来)
    put(file, '{"schema":"1\\n2\\u200B\\t3\\u3164\\u202E","items":[]}')
    expect(list(file).broken).toBe('schema 不是 1(是 "1?2??3??")')
  })

  test("记事本存 UTF-8 带的 BOM 认得出来;存过一回之后文件里就没有它了", () => {
    const { file } = shop()
    expect(save(file, { name: "甲" }).ok).toBe(true)
    writeFileSync(file, "\uFEFF" + textOf(file), "utf8")
    expect(list(file)).toMatchObject({ ok: true, broken: "", skipped: 0 })
    expect(list(file).items.map((x: Rec) => x.name)).toEqual(["甲"])
    expect(save(file, { name: "乙" }).ok).toBe(true)
    expect(textOf(file).charCodeAt(0), "重写之后开头没有 BOM").not.toBe(0xfeff)
  })

  // ---------------------------------------------------------------- 单条格式不对的

  test("单条格式不对的被跳过:不列出来,条数告诉页面;跳过的那几条在文件里原样留着,保存别的也不带走它们", () => {
    const { file } = shop()
    expect(save(file, { name: "好的" }).ok).toBe(true)
    const doc = docOf(file)
    const good = doc.items[0]
    const bad = [
      { ...good, id: "不是规定的样子" },        // id 不是 sp_ 加 12 位
      { ...good, name: "" },                   // 没有名字
      { ...good, id: "sp_000000000002", name: "\u3164" },   // 名字是一个空白填充符:看着什么都没有(和存的时候同一条规矩)
      { ...good, id: "sp_000000000003", name: "甲\u200B乙" },   // 名字里夹着零宽字符
      { ...good, entry: "-以短横线开头" },      // 入口 id 不合法
      { ...good, createdAt: "昨天" },          // 时间不是数
      { ...good, pluginRef: "xx:demo" },       // 插件引用不是 ws: / sb:
      null,                                    // 根本不是对象
    ]
    // 参数现在不是 JSON 对象的那条不算格式不对:照常列出来,argsOk 是假;这时 argsText 给空串,原文不给页面(用不上,就不给)
    const stale = { ...good, id: "sp_0123456789ab", name: "老预设", argsText: "[1, 2]" }
    // 手改时多写了一个键:列出来时只有给页面那六个键
    const extra = { ...good, id: "sp_000000000000", name: "多写了一行的", note: "手写的一行" }
    doc.items.push(...bad, stale, extra)
    writeFileSync(file, JSON.stringify(doc, null, 2), "utf8")

    const r = list(file)
    expect(r).toEqual({
      ok: true, broken: "", skipped: bad.length,
      items: [
        { id: good.id, name: "好的", argsText: ARGS, argsOk: true, createdAt: good.createdAt, updatedAt: good.updatedAt },
        { id: "sp_0123456789ab", name: "老预设", argsText: "", argsOk: false, createdAt: good.createdAt, updatedAt: good.updatedAt },
        { id: "sp_000000000000", name: "多写了一行的", argsText: ARGS, argsOk: true, createdAt: good.createdAt, updatedAt: good.updatedAt },
      ],
    })
    expect(r.items.map((x: Rec) => Object.keys(x))).toEqual([ITEM_KEYS, ITEM_KEYS, ITEM_KEYS])
    expect(JSON.stringify(r).includes("手写的一行"), "多写的键不给页面").toBe(false)
    expect(JSON.stringify(r).includes("[1, 2]"), "不是 JSON 对象的那套,参数原文不给页面").toBe(false)
    // 跳过的那几条原样在文件里,没被改
    expect(docOf(file).items.some((x: Rec) => x && x.argsText === "[1, 2]"), "文件里那条原样还在").toBe(true)
    // 保存一套新的:格式不对的那几条原样还在文件里,没被删掉
    expect(save(file, { name: "新存的" }).ok).toBe(true)
    const after = docOf(file).items
    expect(after).toHaveLength(doc.items.length + 1)
    expect(after.slice(0, doc.items.length), "原来那几条一条没动、次序不变").toEqual(doc.items)
    expect(list(file).skipped).toBe(bad.length)
    // 下拉里不会出现空白的选项:列表给出去的名字都有看得见的字
    for (const x of list(file).items) expect([...x.name].some((ch: string) => !/[\p{gc=C}\p{gc=Z}\p{gc=M}\u115F\u1160\u2800\u3164\uFFA0]/u.test(ch)), x.name).toBe(true)
  })

  test("读文件时名字和「（不选）」比的是去掉首尾空白之后的:手改进文件、名字前后带着空白的「（不选）」也当格式不对的跳过(存的时候这样的名字是拒的);别的名字的首尾空白照旧留着", () => {
    const { file } = shop()
    expect(save(file, { name: "好的" }).ok).toBe(true)
    const good = docOf(file).items[0]
    // 首尾的空白有半角的空格、全角的空格:面板自己存不出这一种(存的时候先去掉首尾空白),只有手改文件才写得进来
    const bad = [
      { ...good, id: "sp_000000000001", name: " （不选） " },
      { ...good, id: "sp_000000000002", name: "\u3000（不选）" },
      { ...good, id: "sp_000000000003", name: "（不选）" },
    ]
    // 不是「（不选）」的名字:首尾空白照旧留着(读的时候只拿去掉空白之后的名字去比「（不选）」,不改名字本身)
    const keep = { ...good, id: "sp_000000000009", name: " 我的预设 " }
    const doc = docOf(file)
    doc.items.push(...bad, keep)
    writeFileSync(file, JSON.stringify(doc, null, 2), "utf8")
    const item = (x: Rec) => ({ id: x.id, name: x.name, argsText: ARGS, argsOk: true, createdAt: x.createdAt, updatedAt: x.updatedAt })
    expect(list(file)).toEqual({ ok: true, broken: "", skipped: bad.length, items: [item(good), item(keep)] })
    expect(readSandboxPresetsFile(file)).toEqual({ ok: true, items: [good, keep], skipped: bad.length })
    // 存的时候同样的名字是拒的(面板自己存不出「前后带空白的（不选）」);文件没被改
    for (const name of ["（不选）", " （不选） ", "\u3000（不选）"]) {
      expect(save(file, { name }), JSON.stringify(name)).toEqual({ ok: false, status: 400, error: NAME_PLACEHOLDER_BAD })
    }
    expect(docOf(file).items, "被拒的保存不动文件").toEqual(doc.items)
  })

  // ---------------------------------------------------------------- 改与删

  test("改:带 id 改名字和参数;createdAt 不变、updatedAt 变;请求里换了插件、入口、插件 id 也不理,还在原来的位置", () => {
    const { file } = shop()
    let now = 1700000000000
    const io = { now: () => now }
    const a = save(file, { name: "第一套" }, io)
    now += 5000
    const b = save(file, { name: "第二套" }, io)
    now += 5000
    const r = saveSandboxPreset(file, base({ id: a.item.id, name: " 改过的名字 ", argsText: '{"n": 2}', pluginRef: "ws:other", pluginId: "other", entry: "other.echo" }), io) as Rec
    expect(r).toEqual({
      ok: true, item: { id: a.item.id, name: "改过的名字", argsText: '{"n": 2}', argsOk: true, createdAt: 1700000000000, updatedAt: now },
    })
    const items = docOf(file).items
    expect(items.map((x: Rec) => x.id), "还在原来的位置").toEqual([a.item.id, b.item.id])
    expect(Object.keys(items[0])).toEqual(RECORD_KEYS)
    expect(items[0]).toEqual({
      id: a.item.id, pluginRef: "sb:demo", pluginId: "demo", entry: "demo.echo", name: "改过的名字",
      argsText: '{"n": 2}', createdAt: 1700000000000, updatedAt: now,
    })
    expect(items[1]).toMatchObject({ name: "第二套", updatedAt: 1700000005000 })
    expect(list(file).items.map((x: Rec) => x.name)).toEqual(["改过的名字", "第二套"])
    expect(list(file, "ws:other", "other.echo").items, "请求里换的插件和入口没被理").toEqual([])
  })

  test("改的时候 id 不在回 404,文件没被改;改的那套名字空了、重名了,和新建是同一条规矩", () => {
    const { file } = shop()
    const a = save(file, { name: "甲" })
    save(file, { name: "乙" })
    const before = textOf(file)
    expect(saveSandboxPreset(file, base({ id: "sp_0123456789ab", name: "丙" }))).toEqual({ ok: false, status: 404, error: NO_SUCH })
    expect(saveSandboxPreset(file, base({ id: 5, name: "丙" }))).toEqual({ ok: false, status: 404, error: NO_SUCH })
    expect(textOf(file)).toBe(before)
    expect(saveSandboxPreset(file, base({ id: a.item.id, name: "" }))).toMatchObject({ ok: false, status: 400 })
    expect(saveSandboxPreset(file, base({ id: a.item.id, name: "乙" })).error).toBe("这个入口已经有叫「乙」的预设了,换一个名字。")
    expect(textOf(file)).toBe(before)
    // id 是空串:当成新建(页面上没选中一套时不发 id)
    expect(saveSandboxPreset(file, base({ id: "", name: "丙" })).ok).toBe(true)
    expect(docOf(file).items).toHaveLength(3)
  })

  test("删:删得掉,别的照旧、先后不变;id 不在回 404,文件没被改;删到最后文件还在(空的);不留 .tmp", () => {
    const { file, tmp } = shop()
    const a = save(file, { name: "甲" })
    const b = save(file, { name: "乙" })
    const c = save(file, { name: "丙" })
    expect(deleteSandboxPreset(file, b.item.id)).toEqual({ ok: true, id: b.item.id })
    expect(docOf(file).items.map((x: Rec) => x.id)).toEqual([a.item.id, c.item.id])
    const before = textOf(file)
    expect(deleteSandboxPreset(file, b.item.id), "删过的再删一次").toEqual({ ok: false, status: 404, error: NO_SUCH })
    expect(deleteSandboxPreset(file, undefined)).toEqual({ ok: false, status: 404, error: NO_SUCH })
    expect(textOf(file)).toBe(before)
    expect(deleteSandboxPreset(file, a.item.id)).toEqual({ ok: true, id: a.item.id })
    expect(deleteSandboxPreset(file, c.item.id)).toEqual({ ok: true, id: c.item.id })
    expect(textOf(file)).toBe(JSON.stringify({ schema: 1, items: [] }, null, 2) + "\n")
    expect(list(file)).toEqual({ ok: true, items: [], broken: "", skipped: 0 })
    expect(existsSync(tmp)).toBe(false)
  })

  test("列表只给同一对「插件 + 入口」的:别的插件的、别的入口的都不在;按存入先后", () => {
    const { file } = shop()
    const a = save(file, { name: "甲" })
    save(file, { name: "乙", entry: "other.echo" })
    const c = save(file, { name: "丙" })
    save(file, { name: "丁", pluginRef: "ws:demo", pluginId: "demo" })
    const r = list(file)
    expect(Object.keys(r)).toEqual(["ok", "items", "broken", "skipped"])
    expect(r.items.map((x: Rec) => x.id)).toEqual([a.item.id, c.item.id])
    expect(list(file, "sb:demo", "other.echo").items.map((x: Rec) => x.name)).toEqual(["乙"])
    expect(list(file, "ws:demo").items.map((x: Rec) => x.name)).toEqual(["丁"])
  })

  // ---------------------------------------------------------------- 写失败不留临时文件

  const boom = (what: string) => () => { throw new Error(what + "(测试)") }

  test("写临时文件那一步失败:保存和删除都回 500;没留下 .tmp(根本没写出来);正式文件的前后文本相同", () => {
    const { file, tmp } = shop()
    const a = save(file, { name: "第一套" })
    const before = textOf(file)
    let writes = 0
    const io = { write: () => { writes++; throw new Error("磁盘满了(测试)") } }
    const r = save(file, { name: "第二套" }, io)
    expect(r).toMatchObject({ ok: false, status: 500 })
    expect(r.error).toContain("预设没存上:写临时文件失败(磁盘满了(测试))")
    expect(r.error).not.toContain("被别的东西占着")
    expect(deleteSandboxPreset(file, a.item.id, io)).toMatchObject({ ok: false, status: 500 })
    expect(writes).toBe(2)
    expect(existsSync(tmp)).toBe(false)
    expect(textOf(file)).toBe(before)
  })

  test("改名那一步失败:临时文件已经写出来了,失败之后被删掉;保存和删除都回 500;正式文件的前后文本相同", () => {
    const { file, tmp } = shop()
    const a = save(file, { name: "第一套" })
    const before = textOf(file)
    let renames = 0
    const io = {
      rename: () => {
        renames++
        expect(existsSync(tmp), "改名之前 .tmp 已经写出来了(不然下面「被删掉」是空过)").toBe(true)
        throw new Error("改名失败(测试)")
      },
    }
    const r = save(file, { name: "第二套" }, io)
    expect(r).toMatchObject({ ok: false, status: 500 })
    expect(r.error).toContain("预设没存上:改名失败(改名失败(测试))")
    expect(existsSync(tmp), "失败之后 .tmp 被删掉").toBe(false)
    expect(deleteSandboxPreset(file, a.item.id, io)).toMatchObject({ ok: false, status: 500 })
    expect(renames).toBe(2)
    expect(existsSync(tmp)).toBe(false)
    expect(textOf(file)).toBe(before)
  })

  test("临时文件删不掉:应答里说出它的路径(里面有参数值);写之前那个位置已经被别的东西占着时,面板不去动它", () => {
    // 删不掉
    const one = shop()
    save(one.file, { name: "第一套" })
    const before = textOf(one.file)
    const r = save(one.file, { name: "第二套" }, { rename: boom("改名"), remove: boom("删除") })
    expect(r).toMatchObject({ ok: false, status: 500 })
    expect(r.error).toContain("预设没存上:改名失败")
    expect(r.error).toContain("临时文件删不掉")
    expect(r.error).toContain(one.tmp)
    expect(existsSync(one.tmp), "删不掉:.tmp 还在(测试让它删不掉的)").toBe(true)
    expect(textOf(one.file)).toBe(before)
    rmSync(one.tmp)

    // 被占着:写之前那个位置上已经有个同名文件夹
    const two = shop()
    save(two.file, { name: "第一套" })
    const before2 = textOf(two.file)
    mkdirSync(two.tmp)
    const r2 = save(two.file, { name: "第二套" })
    expect(r2).toMatchObject({ ok: false, status: 500 })
    expect(r2.error).toContain("写临时文件失败")
    expect(r2.error).toContain("被别的东西占着,面板没有动它")
    expect(r2.error).toContain("sandbox-presets.json.tmp")
    expect(statSync(two.tmp).isDirectory(), "那个文件夹原样在").toBe(true)
    expect(textOf(two.file)).toBe(before2)
  })

  test("写之前那个位置上已有 .tmp 文件:不覆盖也不删除;检查之后被抢占(EEXIST)同样不碰它", () => {
    const { file, tmp } = shop()
    expect(save(file, { name: "第一套" }).ok).toBe(true)
    const before = textOf(file)
    writeFileSync(tmp, "PRE-EXISTING TMP", "utf8")

    // 写入前就存在:独占创建/预检查拒绝,原 .tmp 内容原样保留,正式文件不变
    const r = save(file, { name: "第二套" })
    expect(r).toMatchObject({ ok: false, status: 500 })
    expect(r.error).toContain("写临时文件失败")
    expect(r.error).toContain("被别的东西占着,面板没有动它")
    expect(r.error).toContain("sandbox-presets.json.tmp")
    expect(readFileSync(tmp, "utf8")).toBe("PRE-EXISTING TMP")
    expect(textOf(file)).toBe(before)

    // 检查时没看见、写入时被别的程序抢占:独占创建(wx)报 EEXIST,不覆盖也不删除
    const raceIo = { exists: (p: string) => (p === tmp ? false : existsSync(p)) }
    const r2 = save(file, { name: "第二套" }, raceIo)
    expect(r2).toMatchObject({ ok: false, status: 500 })
    expect(r2.error).toContain("写临时文件失败")
    expect(r2.error).toContain("被别的东西占着,面板没有动它")
    expect(readFileSync(tmp, "utf8")).toBe("PRE-EXISTING TMP")
    expect(textOf(file)).toBe(before)
  })

  test("写完回读对不上(读回来的是别的内容):按失败应答,说回读对不上;删除的那条路一样", () => {
    const { file } = shop()
    const a = save(file, { name: "第一套" })
    const stale = textOf(file)
    const io = { read: () => stale }
    expect(save(file, { name: "第二套" }, io)).toEqual({ ok: false, status: 500, error: "预设没存上:写完回读对不上。请点「🔄 刷新」看一眼再试。" })
    expect(deleteSandboxPreset(file, a.item.id, io)).toEqual({ ok: false, status: 500, error: "预设没存上:写完回读对不上。请点「🔄 刷新」看一眼再试。" })
  })

  // ---------------------------------------------------------------- 读改写一次做完

  test("读改写一次做完:同一对连着保存两套,两套都在,后一次没盖掉前一次;四个函数都是同步的,回读核对在返回之前就做完了", () => {
    const { file } = shop()
    const r1 = save(file, { name: "第一套" })
    const r2 = save(file, { name: "第二套" }) // 紧挨着,中间不等任何东西
    expect([r1.ok, r2.ok]).toEqual([true, true])
    expect(list(file).items.map((x: Rec) => x.name)).toEqual(["第一套", "第二套"])
    expect(docOf(file).items).toHaveLength(2)
    // 同步:返回的不是 Promise。一次保存里读了两回(改之前读、写完回读),返回的时候两回都读完了
    let reads = 0
    const realRead = readFileSync
    const r3 = saveSandboxPreset(file, base({ name: "第三套" }), { read: (p: string) => { reads++; return realRead(p, "utf8") } })
    expect(r3 instanceof Promise).toBe(false)
    expect(reads).toBe(2)
    const id = (r3 as Rec).item.id
    expect(deleteSandboxPreset(file, id, { read: (p: string) => { reads++; return realRead(p, "utf8") } }) instanceof Promise).toBe(false)
    expect(reads).toBe(4)
    expect(listSandboxPresets(file, "sb:demo") instanceof Promise).toBe(false)
    expect(readSandboxPresetsFile(file) instanceof Promise).toBe(false)
  })
})
