import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// 对应 GitHub issue #16(出处与许可)、#17(第三方声明)、#18(打包口径)、#21(语料出处)。
// 起因是实测发现:`references/market-examples/` 里三份文件与 market-corpus 逐字节相同、许可「未声明」,
// 却跟着每个安装包分发;而 experts/neko-plugin-ops 的文本自陈吸收自两个 MIT 上游,声明里一个字都没提。
// 「声明与事实相符」必须由测试盯着,不然下一轮改动又会飘回去。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (p: string) => readFileSync(join(ROOT, p), "utf8")
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex")
const SKILL = "packs/neko-plugin/skill/neko-plugin-dev"
const EXAMPLES = ["shell_cmd", "sys_monitor", "tavily_search"]
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

describe("第三方副本的打包口径(issue #16/#18)", () => {
  const attrs = read(".gitattributes")
  const ME = SKILL + "/references/market-examples"
  test("market-examples 的 export-ignore 两行都在(只写一行等于没写)", () => {
    expect(attrs.includes(ME + " export-ignore"), "缺「目录本身」那一行").toBe(true)
    expect(attrs.includes(ME + "/** export-ignore"), "缺「目录内容」那一行").toBe(true)
  })
  test("出包脚本与包级复核都把它当禁含项(光靠注释不算闸)", () => {
    const bp = read("workbench/build_payload.py")
    expect(bp, "build_payload 的 FORBIDDEN 里没有 market-examples").toMatch(/FORBIDDEN\s*=\s*\[[\s\S]{0,1200}market-examples\//)
    const cp = read("workbench/check_package.ps1")
    expect(cp, "check_package 的 $forbidden 里没有 market-examples").toMatch(/\$forbidden\s*=\s*@\([^\)]*market-examples\//)
  })
  test("SKILL.md 索引如实说明装机版没有它", () => {
    const sk = read(SKILL + "/SKILL.md")
    const row = sk.split(/\r?\n/).find((l) => l.includes("`market-examples/`") && l.startsWith("|")) || ""
    expect(row, "索引里没有 market-examples 那一行").not.toBe("")
    expect(row, "索引必须写明安装包不携带").toMatch(/安装包不携带|不随包|只在开发仓/)
  })
  test("这三份确实是 market-corpus 的逐字节副本(所以「本仓库文档」的说法不成立)", () => {
    for (const slug of EXAMPLES) {
      const localDir = join(ROOT, SKILL, "references", "market-examples", slug)
      const corpusDir = join(ROOT, "market-corpus", slug)
      if (!existsSync(localDir) || !existsSync(corpusDir)) continue // 新克隆没取语料时不硬断言
      const rels: string[] = []
      const walk = (d: string, base: string) => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const r = base ? base + "/" + e.name : e.name
          if (e.isDirectory()) walk(join(d, e.name), r)
          else rels.push(r)
        }
      }
      walk(localDir, "")
      expect(rels.length, slug + " 副本是空的?").toBeGreaterThan(0)
      for (const rel of rels) {
        const a = join(localDir, ...rel.split("/"))
        const cands = [join(corpusDir, ...rel.split("/")), join(corpusDir, "src", ...rel.split("/"))].filter(existsSync)
        if (!cands.length) continue
        expect(sha(a), `${slug}/${rel} 与语料不一致(那就不是副本,声明要重写)`).toBe(sha(cands[0]))
      }
    }
  })
})

describe("第三方文本的许可声明(issue #17/#18)", () => {
  const doc = read("THIRD_PARTY_NOTICES.md")
  const notices = JSON.parse(read("workbench/notices.json"))
  test("第 4 节列出副本与专家团,并写明处理方式", () => {
    expect(doc).toMatch(/## 4\. 仓库里的第三方文本与副本/)
    for (const slug of EXAMPLES) expect(doc, "缺 " + slug).toContain(`market-examples/${slug}`)
    expect(doc).toMatch(/msitarzewski\/agency-agents/)
    expect(doc).toMatch(/jnMetaCode\/agency-agents-zh/)
    // 不能一边说不分发、一边又在第 5 节把 references/** 整片算本仓库 MIT
    const s5 = doc.split("## 5. 本仓库生成物")[1] || ""
    // 允许写 references/**,但必须带排除条款;光有「不含第 4 节」这句话才算口径闭合
    expect(s5.slice(0, 1500), "第 5 节没写明「不含第 4 节所列第三方副本/派生文本」").toMatch(/不含第 4 节|第 4 节那两类不归在这里/)
  })
  test("notices.json 的 vendored 与磁盘实算哈希一致(声明不许抄旧值)", () => {
    const v = notices.vendored
    expect(v, "notices.json 缺 vendored 段").toBeTruthy()
    expect(v.experts.upstreams.length).toBe(2)
    for (const f of v.experts.files) {
      const p = join(ROOT, "experts", "neko-plugin-ops", ...f.path.split("/"))
      expect(existsSync(p), "声明里列的文件不存在:" + f.path).toBe(true)
      expect(sha(p), f.path + " 的哈希与声明不一致(改了没重跑生成器?)").toBe(f.sha256)
    }
    expect(v.market_examples.length).toBe(EXAMPLES.filter((s) => existsSync(join(ROOT, SKILL, "references", "market-examples", s))).length)
  })
})

describe("语料出处登记(issue #21)", () => {
  const fc = read("workbench/fetch_corpus.cjs")
  test("抓取时记下实际 ref 与 zip 哈希,不再只写「抓了 main」", () => {
    expect(fc).toMatch(/SOURCES\.json/)
    expect(fc, "没把 ref 记下来,分支一动就无法复现").toMatch(/ref:\s*"refs\/heads\/"\s*\+\s*branch/)
    expect(fc, "没记 zip 哈希").toMatch(/zip_sha256:\s*sha256buf\(buf\)/)
    expect(fc, "既有目录也要留「来源未记录」的说明,免得看起来像已核对过").toMatch(/本机既有/)
    expect(fc, "跑完要落盘").toMatch(/saveSources\(sources\)/)
  })
})

// 随包的两份许可全文(issue #17):node.exe 是 MIT、zcode.cjs 是 Apache-2.0,两种许可都要求随分发附上许可全文,
// 而官方 Windows 包的 _zcode/ 里没有。此前 NOTICES 写了许可名却没随包带全文,Node 的版本还要读者去查一个
// export-ignore 的登记文件。「声明说了」和「包里真有」之间的每一步都钉在这里:登记 → 仓库里的文件 → 出包脚本 → 包级复核。
describe("随包的许可全文(issue #17)", () => {
  const zb = JSON.parse(read("workbench/zcode_bundle.json"))
  const lic = (zb.files as any[]).filter((f) => f.role === "license")
  const byPath = Object.fromEntries((zb.files as any[]).map((f) => [f.path, f])) as Record<string, any>
  // 包内相对 _zcode/ 的路径 → [它是哪件的许可全文, 许可名, 字节数, sha256]:数值是 2026-12-06 从官方来源取出时核对的
  const WANT: Record<string, [string, string, number, string]> = {
    "LICENSE": ["node.exe", "MIT", 159872, "8efdacdc1cfa3460aeb7fe98e3c54337b971d5da70e6eee292b73b981acb220c"],
    "LICENSE-APACHE-2.0.txt": ["zcode.cjs", "Apache-2.0", 11358, "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"],
  }
  test("zcode_bundle.json 里两条许可登记齐全,size / sha256 与 workbench/licenses 下的文件逐字节对得上", () => {
    expect(lic.map((f) => f.path).sort(), "role: license 的登记该恰好这两条").toEqual(Object.keys(WANT).sort())
    for (const f of lic) {
      const [of, license, size, sha256] = WANT[f.path]
      expect([f.license_of, f.license], f.path + " 登记的是哪一件的许可、什么许可").toEqual([of, license])
      // 对的就是仓库里那串字节,不归一行尾再比:.gitattributes 给 workbench/licenses/ 设了 -text,检出不该被转换
      // (Windows 上 core.autocrlf=true 的检出也能对上,才说明 -text 真的生效;Node 那份本身是 CRLF)
      const p = join(ROOT, ...String(f.file).split("/"))
      expect(existsSync(p), f.path + " 的登记指向一个不存在的文件:" + f.file).toBe(true)
      expect([statSync(p).size, sha(p)], f.path + " 与仓库里的文件对不上(换过文件没更新登记?行尾被转换?)").toEqual([size, sha256])
      expect([f.size, f.sha256], f.path + " 的登记与钉死的值不一致(换版本必须连哈希一起改)").toEqual([size, sha256])
      // build_payload.add_zcode 对每条登记都要求写出来源与哈希出处,缺了拒绝出包
      expect(String(f.upstream || "").trim(), f.path + " 缺 upstream").not.toBe("")
      expect(String(f.hash_source || "").trim(), f.path + " 缺 hash_source").not.toBe("")
    }
  })
  test("来源写得可复核:Node 的 LICENSE 与 node.exe 取自同一个官方 zip;Apache 那份与 Linux 首装包是同一个文件", () => {
    const node = byPath["LICENSE"], apache = byPath["LICENSE-APACHE-2.0.txt"]
    const nodeExe = byPath["node.exe"]
    expect(nodeExe.license, "node.exe 的许可名也要在登记里,声明照它写").toBe("MIT")
    expect(node.member, "官方 zip 内的路径").toBe("node-v24.14.0-win-x64/LICENSE")
    expect(nodeExe.zip_artifact, "与 node.exe 同一个官方 zip(zip 的哈希登记在 node.exe 那条)").toBe("node-v24.14.0-win-x64.zip")
    expect(nodeExe.zip_sha256, "zip 的校验和仍在 node.exe 那条,--verify 向官方复核的就是它").toBe("313fa40c0d7b18575821de8cb17483031fe07d95de5994f6f435f3b345f85c66")
    expect(node.upstream, "写具体版本的地址,不用 latest").toMatch(/^https:\/\/nodejs\.org\/dist\/v24\.14\.0\/node-v24\.14\.0-win-x64\.zip$/)
    expect(apache.upstream).toBe("https://www.apache.org/licenses/LICENSE-2.0.txt")
    const linux = JSON.parse(read("workbench/linux_bundle.json"))
    const lf = linux.zcode.licenseFile
    expect([lf.file, lf.size, lf.sha256], "两份登记指的是仓库里同一个文件,不许各记各的")
      .toEqual([apache.file, apache.size, apache.sha256])
    expect(String(zb.license), "顶层说明要写明全文在包里的位置").toContain("_zcode/LICENSE")
    expect(String(zb.license)).toContain("_zcode/LICENSE-APACHE-2.0.txt")
    expect(String(zb.license), "不该再说「见 Node 官方 LICENSE」却包里没有").not.toMatch(/见 Node 官方 LICENSE/)
  })
  test("build_payload.py 的 REQUIRED 与 check_package.ps1 的 $must 都列了这两个路径", () => {
    const bp = read("workbench/build_payload.py")
    const req = /\nREQUIRED = \[([\s\S]*?)^\]/m.exec(bp)
    expect(req, "取不出 build_payload.py 的 REQUIRED").not.toBeNull()
    for (const p of ["_zcode/LICENSE", "_zcode/LICENSE-APACHE-2.0.txt"]) {
      expect(req![1], "REQUIRED 里没有 " + p + "(少了它,许可全文没进包也不会红)").toMatch(new RegExp('\\("' + escapeRe(p) + '", \\d[\\d_]*\\)'))
    }
    // 出包的那一段:三件核过之后,两份许可全文从仓库的 workbench/licenses/ 取,核过登记再写;对不上就停手
    expect(bp).toMatch(/ZCODE_LICENSES = \(\s*\("LICENSE", "workbench\/licenses\/node-LICENSE\.txt"\)/)
    expect(bp).toMatch(/\("LICENSE-APACHE-2\.0\.txt", "workbench\/licenses\/Apache-2\.0\.txt"\)/)
    expect(bp, "许可全文要经 license_source 核过登记才写").toMatch(/license_source\(rel, repo_file, want\.get\(rel\)\)/)
    expect(bp, "登记不全也要拒(与三件同一道闸)").toMatch(/ZCODE_FILES \+ tuple\(rel for rel, _f in ZCODE_LICENSES\) if p not in want/)

    const cp = read("workbench/check_package.ps1")
    const must = /\$must = @\(([\s\S]*?)^\)/m.exec(cp)
    expect(must, "取不出 check_package.ps1 的 $must").not.toBeNull()
    for (const p of ["_zcode/LICENSE", "_zcode/LICENSE-APACHE-2.0.txt"]) {
      expect(must![1], "$must 里没有 " + p).toContain('"' + p + '"')
    }
    // .ps1 的消息一律用英文(中文 Windows 会把无 BOM 的 UTF-8 .ps1 当 GBK 解析,见该文件头注释)。
    // 整份文件现状不是纯 ASCII(头注释与两处行内注释是中文),所以只钉必查清单这一段:这里新增的内容不许带非 ASCII
    expect(/^[\x00-\x7f]*$/.test(must![1]), "$must 这一段出现了非 ASCII 字符").toBe(true)
  })
  test(".gitattributes 给 licenses 目录设了 -text(目录与内容各一行),export-ignore 两行仍在", () => {
    const attrs = read(".gitattributes")
    for (const line of ["workbench/licenses/** -text", "workbench/licenses -text"]) {
      expect(new RegExp("^" + escapeRe(line) + "\\s*$", "m").test(attrs), ".gitattributes 缺这一行:" + line).toBe(true)
    }
    for (const line of ["workbench/licenses export-ignore", "workbench/licenses/** export-ignore"]) {
      expect(new RegExp("^" + escapeRe(line) + "\\s*$", "m").test(attrs),
        ".gitattributes 缺这一行(许可全文只由 build_payload 写进 _zcode/,不进源码归档):" + line).toBe(true)
    }
  })
  test("collect_zcode.cjs 的模板带上这两条(升级底座重新生成登记时不会丢)", () => {
    const cz = read("workbench/collect_zcode.cjs")
    expect(cz).toMatch(/path: "LICENSE", role: "license", license: "MIT", license_of: "node\.exe"/)
    expect(cz).toMatch(/path: "LICENSE-APACHE-2\.0\.txt", role: "license", license: "Apache-2\.0", license_of: "zcode\.cjs"/)
    expect(cz).toMatch(/file: "workbench\/licenses\/node-LICENSE\.txt"/)
    expect(cz).toMatch(/file: "workbench\/licenses\/Apache-2\.0\.txt"/)
    // 许可全文从仓库文件现算,不走「_zcode 来源目录」那条路;旧登记对不上就停手,不静默登记一份变了样的全文
    expect(cz).toMatch(/if \(f\.role === "license"\) return licenseRec\(f, cur, ver, winArch\)/)
    expect(cz).toMatch(/与 zcode_bundle\.json 登记的不一致/)
    expect(cz).toMatch(/各版本的 LICENSE 不同/)
  })
})

// ---------------------------------------------------------------- 解释器(做法同 test/win-runtimes.test.ts、test/linux-package.test.ts)
// build_payload.add_zcode 是「往 zip 里写文件、对不上就停手」的流程,只读源码测不到它真的写了什么。
// 照那两份测试的做法:把一小段 Python 送给解释器,用假的仓库根与假的 _zcode 来源目录把它真跑一遍(不联网、不需要 91MB 的 node.exe)。
// 解释器:环境变量 WB_TEST_PYTHON → PATH 上的 python3 / python,要 3.8 以上。
// 找不到时用例直接判失败;只有同时设了 WB_TEST_ALLOW_SKIP=1 才跳过(跳过不算通过)。
function checkPython(py: string): { path: string; why: string } {
  const r = spawnSync(py, ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 3)"], { encoding: "utf8", windowsHide: true })
  if (r.status !== 0) return { path: "", why: `解释器 ${py} 跑不了,或者版本不到 3.8` }
  return { path: py, why: "" }
}

function resolvePython(): { path: string; why: string } {
  const envPy = String(process.env.WB_TEST_PYTHON || "").trim()
  if (envPy) {
    if (!existsSync(envPy)) return { path: "", why: `WB_TEST_PYTHON 指的文件不在:${envPy}` }
    return checkPython(envPy)
  }
  for (const name of ["python3", "python"]) {
    const probe = spawnSync(name, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8", windowsHide: true })
    const found = probe.status === 0 ? String(probe.stdout || "").trim() : ""
    if (!found) continue
    const r = checkPython(found)
    if (r.path) return r
  }
  return { path: "", why: "没找到 Python:环境变量 WB_TEST_PYTHON 没设,PATH 上也没有 python3 / python" }
}

const PY = resolvePython()
const pyTest = !PY.path && process.env.WB_TEST_ALLOW_SKIP === "1" ? test.skip : test
const PY_ARGS = ["-I", "-B"]              // -B 不写字节码:不在仓库的 workbench/__pycache__ 里留 .pyc
const PY_ENV = { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" }

/** 跑一段 Python,取回它 emit() 的那个对象。Python 那边炸了,stderr(traceback)直接进报错信息。 */
function py(code: string): any {
  if (!PY.path) throw new Error("要跑这段 Python,先给它一个解释器:" + PY.why + "(设 WB_TEST_PYTHON,或把 python3 / python 加进 PATH)")
  const r = spawnSync(PY.path, [...PY_ARGS, "-", ROOT], {
    input: PRELUDE + "\n" + code, encoding: "utf8", env: PY_ENV, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  })
  const line = (r.stdout || "").split(/\r?\n/).filter((l) => l.startsWith("##JSON##")).pop()
  if (r.status !== 0 || !line) {
    throw new Error(`Python 片段没跑成(退出码 ${r.status}):\n${(r.stderr || "").slice(-2500)}\n${(r.stdout || "").slice(-800)}`)
  }
  return JSON.parse(line.slice("##JSON##".length))
}

const PRELUDE = String.raw`
import sys, os, json, hashlib, tempfile, shutil, zipfile
# add_zcode 会往 stdout 打「✓」:管道上的默认编码是本地的 GBK,打不出去;照它自己 main() 的做法换成 UTF-8
for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")
ROOT_DIR = sys.argv[1]
sys.path.insert(0, os.path.join(ROOT_DIR, "workbench"))
import build_payload as bp
def emit(obj):
    print("##JSON##" + json.dumps(obj, ensure_ascii=True, default=str))
def boom(fn):
    """跑一个「应该拒绝」的调用,返回它的人话;没拒绝就返回空串。"""
    try:
        fn()
        return ""
    except SystemExit as e:
        return str(getattr(e, "code", None) or e)
def put(root, rel, data):
    p = os.path.join(root, *rel.split("/"))
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as f:
        f.write(data if isinstance(data, bytes) else data.encode("utf-8"))
    return p
def fact(p):
    with open(p, "rb") as f:
        b = f.read()
    return {"size": len(b), "sha256": hashlib.sha256(b).hexdigest()}
# 假的 _zcode 三件与两份许可全文。许可全文做得够大:REQUIRED 的下限是 100,000 / 8,000,故意不调小
ZFILES = {"node.exe": b"NODE!" * 50, "zcode.cjs": b"CJS" * 100, "provider/zcode-builtin.json": b'{"k": 1}'}
NODE_LIC = b"Node.js LICENSE (fake)\r\n" + b"L" * 120_000
APACHE_LIC = b"Apache License (fake)\n" + b"A" * 9_000
WANT = {"_zcode/" + k: v for k, v in ZFILES.items()}
WANT["_zcode/LICENSE"], WANT["_zcode/LICENSE-APACHE-2.0.txt"] = NODE_LIC, APACHE_LIC
def build(edit=None, pre=None, post=None):
    """一棵假的仓库根(登记 + workbench/licenses/ 两份许可全文)+ 假的 _zcode 来源目录 + 源码归档
    → 跑 add_zcode,没被拒就再跑 verify。
    edit 改登记或文件,pre 往源码归档里塞条目(都在 add_zcode 之前);post 在 add_zcode 之后弄坏成品。"""
    work = tempfile.mkdtemp(prefix="neko_payload_case_")
    try:
        root = os.path.join(work, "repo")
        node_lic = put(root, "workbench/licenses/node-LICENSE.txt", NODE_LIC)
        apache_lic = put(root, "workbench/licenses/Apache-2.0.txt", APACHE_LIC)
        zdir = os.path.join(work, "zcode")
        files = [
            # node.exe 另要官方 zip 的校验和(既有的那道闸,与许可无关,登记假件里照样给全)
            {"path": "node.exe", "role": "runtime", "upstream": "https://example.invalid/node/", "hash_source": "unit test",
             "zip_artifact": "node-v24.14.0-win-x64.zip", "zip_sha256": "3" * 64, **fact(put(zdir, "node.exe", ZFILES["node.exe"]))},
            {"path": "zcode.cjs", "role": "agent", "upstream": "unit test", "hash_source": "unit test", **fact(put(zdir, "zcode.cjs", ZFILES["zcode.cjs"]))},
            {"path": "provider/zcode-builtin.json", "role": "provider", "upstream": "unit test", "hash_source": "unit test", **fact(put(zdir, "provider/zcode-builtin.json", ZFILES["provider/zcode-builtin.json"]))},
            {"path": "LICENSE", "role": "license", "license": "MIT", "license_of": "node.exe",
             "file": "workbench/licenses/node-LICENSE.txt", "upstream": "https://example.invalid/node.zip", "hash_source": "unit test", **fact(node_lic)},
            {"path": "LICENSE-APACHE-2.0.txt", "role": "license", "license": "Apache-2.0", "license_of": "zcode.cjs",
             "file": "workbench/licenses/Apache-2.0.txt", "upstream": "https://www.apache.org/licenses/LICENSE-2.0.txt",
             "hash_source": "unit test", **fact(apache_lic)},
        ]
        doc = {"nodeVersion": "v24.14.0", "agentVersion": "0.16.5", "files": files}
        zp = os.path.join(work, "payload.src.zip")
        with zipfile.ZipFile(zp, "w") as z:
            for arc in (pre or []):
                z.writestr(arc, b"stale")
        if edit:
            edit(root, files)
        put(root, "workbench/zcode_bundle.json", json.dumps(doc))
        old_root, bp.ROOT = bp.ROOT, root
        try:
            refused = boom(lambda: bp.add_zcode(zp, zdir))
            out = {"refused": refused}
            if not refused:
                if post:
                    post(zp)
                count, missing, small, _leaked, _clobber, _outside = bp.verify(zp)
                with zipfile.ZipFile(zp) as z:
                    names = set(z.namelist())
                    out["names"] = sorted(names)
                    out["same"] = {n: z.read(n) == WANT[n] for n in WANT if n in names}
                out.update({"count": count, "missing": missing, "small": small})
            return out
        finally:
            bp.ROOT = old_root
    finally:
        shutil.rmtree(work, ignore_errors=True)
def edit_drop(rel):
    return lambda root, files: files.__setitem__(slice(None), [f for f in files if f["path"] != rel])
def edit_field(rel, **kv):
    def _e(root, files):
        for f in files:
            if f["path"] == rel:
                f.update(kv)
    return _e
def edit_file(rel, data):
    return lambda root, files: put(root, rel, data)
def edit_remove(rel):
    return lambda root, files: os.remove(os.path.join(root, *rel.split("/")))
def post_rewrite(arc, data=None):
    """把成品里的一个条目抽掉(data 为 None)或换成空壳。"""
    def _post(zp):
        tmp = zp + ".tmp"
        with zipfile.ZipFile(zp) as zin, zipfile.ZipFile(tmp, "w") as zout:
            for item in zin.infolist():
                if item.filename == arc:
                    if data is None:
                        continue
                    zout.writestr(arc, data)
                else:
                    zout.writestr(item, zin.read(item.filename))
        os.replace(tmp, zp)
    return _post
`

describe("build_payload.add_zcode:两份许可全文真的会写进包,核不上就拒出包(issue #17)", () => {
  pyTest("合格的一棵写进去 5 件;登记不全、文件被动过、仓库里没有、归档里已有 → 都拒,并且说得出是哪一条", () => {
    const r = py(String.raw`
cases = {
    "good": build(),
    "no_entry": build(edit=edit_drop("LICENSE")),
    "no_apache_entry": build(edit=edit_drop("LICENSE-APACHE-2.0.txt")),
    "half_entry": build(edit=edit_field("LICENSE", sha256="")),
    "edited_file": build(edit=edit_file("workbench/licenses/node-LICENSE.txt", NODE_LIC.replace(b"\r\n", b"\n"))),
    "size_off": build(edit=edit_field("LICENSE-APACHE-2.0.txt", size=len(APACHE_LIC) + 1)),
    "file_missing": build(edit=edit_remove("workbench/licenses/Apache-2.0.txt")),
    "already_in_archive": build(pre=["_zcode/LICENSE"]),
    "dropped_in_product": build(post=post_rewrite("_zcode/LICENSE")),
    "hollow_in_product": build(post=post_rewrite("_zcode/LICENSE-APACHE-2.0.txt", b"")),
}
with open(os.path.join(ROOT_DIR, "workbench", "zcode_bundle.json"), encoding="utf-8") as f:
    want = {x["path"]: x for x in json.load(f)["files"]}
real = {rel: os.path.relpath(bp.license_source(rel, rf, want.get(rel)), ROOT_DIR).replace(os.sep, "/") for rel, rf in bp.ZCODE_LICENSES}
emit({"cases": cases, "real": real, "required": [p for p, _m in bp.REQUIRED], "licenses": [list(x) for x in bp.ZCODE_LICENSES]})
`)
    const c = r.cases as Record<string, any>
    const five = ["_zcode/LICENSE", "_zcode/LICENSE-APACHE-2.0.txt", "_zcode/node.exe", "_zcode/provider/zcode-builtin.json", "_zcode/zcode.cjs"]
    // 合格的一棵:三件 + 两份许可全文都进了包,字节与源文件相同;verify 不再报它们缺、也不再报体积异常
    expect(c.good.refused, "合格的那棵不该被拒").toBe("")
    expect(c.good.names, "包里该是三件加两份许可全文").toEqual(five)
    expect(Object.values(c.good.same as Record<string, boolean>), "包里的字节要与源文件相同(许可全文不改写、不转行尾)").toEqual(five.map(() => true))
    for (const p of ["_zcode/LICENSE", "_zcode/LICENSE-APACHE-2.0.txt"]) {
      expect(c.good.missing, p + " 进了包就不该再报缺").not.toContain(p)
      expect(JSON.stringify(c.good.small), p + " 够大,不该报体积异常").not.toContain(p)
    }
    // 逐项破坏 → 都得拒,而且说得出是哪一条
    const refused = (name: string, ...words: string[]) => {
      expect(c[name].refused, name + " 没被拒").not.toBe("")
      expect(c[name].names, name + " 被拒了就不该往下走").toBeUndefined()
      for (const w of words) expect(c[name].refused, name + " 的人话里没有:" + w).toContain(w)
    }
    refused("no_entry", "缺少这些条目的来源登记:LICENSE")
    refused("no_apache_entry", "缺少这些条目的来源登记:LICENSE-APACHE-2.0.txt")
    refused("half_entry", "没写对 size / sha256")
    // 只把 CRLF 换成 LF 也要拒:登记的是官方 zip 里那串字节
    refused("edited_file", "_zcode/LICENSE(许可全文)哈希与登记不符")
    refused("size_off", "_zcode/LICENSE-APACHE-2.0.txt(许可全文)体积与登记不符")
    refused("file_missing", "仓库里找不到 workbench/licenses/Apache-2.0.txt")
    refused("already_in_archive", "源码归档里已经有 _zcode/LICENSE")
    // 包残了:两个路径在必查表里,缺了或成了空壳都会红
    expect(c.dropped_in_product.missing).toContain("_zcode/LICENSE")
    expect(c.hollow_in_product.small).toContainEqual(["_zcode/LICENSE-APACHE-2.0.txt", 0])
    // 真的仓库:真的登记对真的文件,两条都核得过(走的是出包时同一个函数)
    expect(r.real).toEqual({ "LICENSE": "workbench/licenses/node-LICENSE.txt", "LICENSE-APACHE-2.0.txt": "workbench/licenses/Apache-2.0.txt" })
    expect(r.required).toEqual(expect.arrayContaining(["_zcode/LICENSE", "_zcode/LICENSE-APACHE-2.0.txt"]))
  }, 60_000)
})

// 声明文档 THIRD_PARTY_NOTICES.md 由 workbench/collect_notices.cjs 整文件覆盖写,不留手写段。
// 此前有两处内容只手写在已提交的文件里(v1.2.87 的运行时包说法、「3.1 Windows 首装的运行时包」整节),
// 生成器里没有对应代码:重跑就冲掉,而 --check 那时还不存在,没人发现得了(issue #17/#29)。
describe("第三方声明的生成器与手写段(issue #17/#29/#51)", () => {
  const doc = read("THIRD_PARTY_NOTICES.md")
  const gen = read("workbench/collect_notices.cjs")
  const forge = JSON.parse(read(SKILL + "/references/forge-pin.json"))
  const zb = JSON.parse(read("workbench/zcode_bundle.json"))
  const row = (head: string) => doc.split(/\r?\n/).find((l) => l.startsWith(head)) || ""
  const GEN = join(ROOT, "workbench", "collect_notices.cjs")

  /** 跑一次 `collect_notices.cjs --check`,并让它在读「已提交的声明」时读到一份被动过手脚的版本(其余照常,不写盘)。 */
  function genCheck(mode: "none" | "edit" | "date" | "crlf" | "shuffle") {
    const dir = mkdtempSync(join(tmpdir(), "notices-check-"))
    try {
      const runner = join(dir, "runner.cjs")
      writeFileSync(runner, [
        "const fs = require(\"fs\"), path = require(\"path\")",
        "const target = path.resolve(process.argv[2]), mode = process.argv[3]",
        "const real = fs.readFileSync",
        "fs.readFileSync = (p, ...rest) => {",
        "  const out = real(p, ...rest)",
        "  if (typeof p !== \"string\" || path.resolve(p) !== target || typeof out !== \"string\") return out",
        "  if (mode === \"edit\") return out.replace(\"## 0. \u91cd\u8981\", \"## 0. \u91cd\u8981(\u624b\u6539\u8fc7)\")",
        "  if (mode === \"date\") return out.replace(/\u751f\u6210\u4e8e:\\d{4}-\\d{2}-\\d{2}/, \"\u751f\u6210\u4e8e:1999-01-01\")",
        "  if (mode === \"crlf\") return out.replace(/\\r\\n/g, \"\\n\").replace(/\\n/g, \"\\r\\n\")",
        // none / shuffle:把已提交文件末行的「生成于」换成今天的日期(与生成器同一个算法)。过了生成那一天,这一行必然
        // 与生成器输出的不同,而那不是内容的差异(由下面 date 那条用例单独验);对齐成同一天,这两条用例才能钉住
        // 「逐字节一致」这句原话——否则它们只在生成文件的那一天能过
        "  return out.replace(/\u751f\u6210\u4e8e:\\d{4}-\\d{2}-\\d{2}/, \"\u751f\u6210\u4e8e:\" + new Date().toISOString().slice(0, 10))",
        "}",
        // shuffle:目录列表一律倒着给。Windows 的 NTFS 与 Linux 的 ext4 给的顺序本来就不同(CI 上红过一次),
        // 生成器自己排好序之后,结果不能随文件系统的顺序变
        "if (mode === \"shuffle\") { const rd = fs.readdirSync; fs.readdirSync = (p, o) => { const out = rd(p, o); return Array.isArray(out) ? out.slice().reverse() : out } }",
        "require(path.resolve(process.argv[4]))",
      ].join("\n") + "\n")
      // 有 NODE_BIN 就用 node(与发版机上跑生成器的是同一个运行时);没有就退回跑测试的这个
      const node = process.env.NODE_BIN && existsSync(process.env.NODE_BIN) ? process.env.NODE_BIN : process.execPath
      return spawnSync(node, [runner, join(ROOT, "THIRD_PARTY_NOTICES.md"), mode, GEN, "--check"],
        { encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  test("forge:完整提交号、上游、版本、与「为什么锁提交不锁标签」都在声明里(issue #51)", () => {
    expect(forge.commit, "pin 里该是 40 位完整提交号").toMatch(/^[0-9a-f]{40}$/)
    expect(doc, "声明里没有 forge 的完整提交号").toContain(forge.commit)
    expect(doc).toContain("### `" + forge.slug + "`")
    expect(doc).toContain("`" + forge.source + "`")
    expect(doc, "版本照上游登记写").toContain("版本 `" + forge.version + "`")
    expect(doc, "要写明为什么不钉标签").toMatch(/为什么锁提交、不锁标签/)
    expect(doc, "理由要说得出是哪个功能:试运行面板调的 sandbox.py run").toMatch(/sandbox\.py run/)
    // 现状如实:forge 的语料在开发仓库里(git 跟踪):v1.2.64 至 v1.2.88 不进安装包,v1.2.89 起随 Windows 安装包分发——
    // 与 rbb「正文不进本仓库,所以哪一份包里都没有它」不是一回事
    expect(doc).toMatch(/正文在开发仓库里\*\*:v1\.2\.64 至 v1\.2\.88 不进安装包,v1\.2\.89 起随 Windows 安装包分发/)
    expect(doc, "forge 的分发口径").toContain("**v1.2.89 起随 Windows 安装包分发**")
    expect(doc, "rbb 的分发口径:正文不在仓库里,不随包").toContain("**不随包分发**。正文不在仓库里")
    expect(doc, "旧的 v2.8.0 字样不该再出现在声明里").not.toContain("v2.8.0")
  })
  test("v1.2.89 起随 Windows 安装包分发的三件在声明里(引擎、语料、便携版 git);语料的口径照实写:没授予再分发许可的是知悉后决定全放的", () => {
    expect(doc).toContain("## 0. 重要:市场语料随 Windows 安装包分发(v1.2.64 至 v1.2.88 不随包)")
    expect(doc).toContain("**v1.2.64 至 v1.2.88:不随包分发。**")
    expect(doc).toContain("**v1.2.89 起:随 Windows 安装包 `N.E.K.O.PluginWorkshop-Setup.exe` 分发。**")
    expect(doc, "没授予再分发许可这件事要明说,不许含混成「都是 MIT」").toContain("上游**没有授予再分发许可**")
    expect(doc).toContain("如果你是其中某个插件的作者、不希望它被这样分发,请提 issue,下一个版本会移除")
    expect(doc, "语料仍然不进程序更新包").toContain("语料**仍然不进 `payload.zip`**")
    expect(doc).toContain("### 3.3 v1.2.89 起 Windows 安装包 `N.E.K.O.PluginWorkshop-Setup.exe` 另带的三件")
    const ex = JSON.parse(read("workbench/extras_bundle.json"))
    const engineRow = row("| `_engine/opencode-cli.exe`"), gitRow = row("| `_tools/git/`")
    expect(engineRow).toContain("**MIT**")
    expect(engineRow, "引擎的上游仓库与版本号没有登记过,要如实写").toContain("上游仓库地址与 OpenCode 版本号在本项目里没有登记过")
    expect(engineRow, "来源写得出是哪个发布包的哪个成员").toContain("`" + ex.items.engine.source.archive + "` 里的 `" + ex.items.engine.source.member + "`")
    expect(doc, "许可全文在包里的位置").toContain("`_engine/LICENSE-OpenCode.txt`")
    expect(gitRow).toContain("MinGit(版本 `" + ex.items.git.version + "`")
    expect(gitRow).toContain("**GPL-2.0**")
    expect(doc).toContain("`_tools/git/LICENSE.txt`")
    expect(doc).toContain("| `market-corpus/` | 第三方插件源码快照")
    expect(gen, "这一节也要在生成器里(手写的下一次重跑就没了)").toContain("### 3.3 v1.2.89 起 Windows 安装包")
  })
  test("手写的两段搬进了生成器:v1.2.87 的运行时包说法与「3.1 Windows 首装的运行时包」整节", () => {
    expect(doc).toContain("### 3.1 Windows 首装的运行时包 `NEKO-runtimes-win-x64.zip`")
    expect(doc, "Linux 小节排在它后面,是 3.2").toContain("### 3.2 Linux 首装包额外随带的运行时")
    expect(doc).toContain("**v1.2.87 之前官方安装包只能给老用户升级,新机器装完启动不了**")
    expect(doc).toContain("v1.2.87 起这三样另成一个运行时包 `NEKO-runtimes-win-x64.zip`")
    expect(doc).toContain("由 `workbench/build_win_runtimes.py` 在 Windows 上组装")
    expect(doc, "其中引用的留痕文件与字段要在").toContain("`RUNTIME_INFO.json` 的 `pySharedLibs` 字段")
    expect(doc, "旧的「仅支持覆盖升级」说法不该再出现(重跑也不会退回去)").not.toMatch(/仅支持覆盖升级|首次安装请使用完整便携包/)
    // 搬家搬对了:这两段的话在生成器里也有(下面 --check 退 0 证明「生成的 = 已提交的」,手改不再必要)
    expect(gen).toContain("v1.2.87 起这三样另成一个运行时包")
    expect(gen).toContain("### 3.1 Windows 首装的运行时包")
  })
  test("Node 行写明版本号与来源地址;node.exe 与 zcode.cjs 两行都指向包里的许可全文(issue #17)", () => {
    const node = row("| `_zcode/node.exe`")
    expect(node, "找不到 _zcode/node.exe 那一行").not.toBe("")
    expect(node, "版本号要写在声明里(登记文件是 export-ignore 的,装好的包里查不到)").toContain("`" + zb.nodeVersion + "`")
    const nodeUp = (zb.files as any[]).find((f) => f.path === "node.exe")!.upstream as string
    expect(node, "来源地址").toContain(nodeUp)
    expect(node, "许可全文在包里的位置").toContain("`_zcode/LICENSE`")
    expect(node, "不该再让读者去查登记文件").not.toMatch(/版本见 zcode_bundle\.json/)
    const agent = row("| `_zcode/zcode.cjs`")
    expect(agent).toContain("**Apache-2.0**")
    expect(agent, "许可全文在包里的位置").toContain("`_zcode/LICENSE-APACHE-2.0.txt`")
    const licNode = (zb.files as any[]).find((f) => f.role === "license" && f.license_of === "node.exe")!
    expect(node, "全文取自哪个官方包里的哪个成员").toContain("`" + licNode.member + "`")
  })
  test("check_package.ps1 的路径写成 workbench/(声明与生成器都不再是 tools/)", () => {
    expect(doc).not.toContain("tools/check_package.ps1")
    expect(doc).toContain("`workbench/check_package.ps1`")
    expect(gen, "生成器里也改掉,不然下次重跑又写回去").not.toContain("tools/check_package.ps1")
  })
  test("生成器 --check(不联网、不写盘):与已提交的两个文件逐字节一致,退 0", () => {
    const r = genCheck("none")
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain("THIRD_PARTY_NOTICES.md:与生成器输出逐字节一致")
    expect(r.stdout).toContain("workbench/notices.json:与生成器输出逐字节一致")
  }, 60_000)
  test("--check 抓得到手改:声明被改过 → 退 1,并指出差异从第几行开始", () => {
    const r = genCheck("edit")
    expect(r.status, r.stdout + r.stderr).toBe(1)
    const line = doc.split(/\r?\n/).findIndex((l) => l.startsWith("## 0. 重要")) + 1
    expect(line, "找不到用来对照的那一行(下面的行号断言就是空转)").toBeGreaterThan(0)
    expect(r.stdout).toContain("THIRD_PARTY_NOTICES.md:与生成器输出不一致,差异从第 " + line + " 行开始")
    expect(r.stdout).toContain("已提交:## 0. 重要(手改过)")
    expect(r.stdout).toContain("生成器:## 0. 重要")
  }, 60_000)
  test("--check 只认两处「不是内容」的差异(末行日期、CRLF 检出):都算一致,但必须打出来,不许悄悄放宽", () => {
    const date = genCheck("date")
    expect(date.status, date.stdout + date.stderr).toBe(0)
    expect(date.stdout).toContain("只有末行「生成于」的日期不同")
    const crlf = genCheck("crlf")
    expect(crlf.status, crlf.stdout + crlf.stderr).toBe(0)
    expect(crlf.stdout).toContain("已提交文件的行尾按 LF 归一后比")
  }, 60_000)
  test("生成物不依赖文件系统的目录顺序:目录列表倒着给,仍与已提交的两个文件逐字节一致(Windows 与 Linux 的目录顺序不同)", () => {
    const r = genCheck("shuffle")
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toContain("THIRD_PARTY_NOTICES.md:与生成器输出逐字节一致")
    expect(r.stdout).toContain("workbench/notices.json:与生成器输出逐字节一致")
  }, 60_000)
})
