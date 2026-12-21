import { afterAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// K43:sync_instance.py 的 kill_instance 只停「目标安装目录自己的工坊」:
// 优先 runtime/studio.pid(带启动时间就核对),没有 pid 文件才按该目录配置的端口找监听者;
// 无论哪条路都必须核对进程名是 bun.exe、可执行文件在目标安装目录内才 taskkill,
// 绝不按端口盲杀真实例/别的安装实例/占用 4096 之类的无关程序。
// Python 纯函数 + mock 掉进程查询与 taskkill(不会真的结束任何进程,也不跑真的 netstat)。
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
function checkPython(py: string): { path: string; why: string } {
  const r = spawnSync(py, ["-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 3)"], { encoding: "utf8", windowsHide: true })
  return r.status === 0 ? { path: py, why: "" } : { path: "", why: `解释器 ${py} 跑不了,或者版本不到 3.8` }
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
const PY_ARGS = ["-I", "-B", "-X", "utf8"]
const PY_TMP = PY.path ? mkdtempSync(join(tmpdir(), "neko_syncinst_")) : ""
const PY_ENV = { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1",
  ...(PY_TMP ? { TMPDIR: PY_TMP, TEMP: PY_TMP, TMP: PY_TMP } : {}) }
afterAll(() => { if (PY_TMP) rmSync(PY_TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

const PRELUDE = String.raw`
import sys, os, json, tempfile, shutil
ROOT_DIR = sys.argv[1]
sys.path.insert(0, os.path.join(ROOT_DIR, "workbench"))
import sync_instance as si
def emit(obj):
    print("##JSON##" + json.dumps(obj, ensure_ascii=True, default=str))
def fresh(name):
    d = os.path.join(tempfile.mkdtemp(prefix="neko_sync_t_"), name)
    os.makedirs(os.path.join(d, "runtime"), exist_ok=True)
    return d
`
function py(code: string): any {
  if (!PY.path) throw new Error("要跑这段 Python,先给它一个解释器:" + PY.why)
  const r = spawnSync(PY.path, [...PY_ARGS, "-", ROOT], { input: PRELUDE + "\n" + code, encoding: "utf8", env: PY_ENV, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  const line = (r.stdout || "").split(/\r?\n/).filter((l) => l.startsWith("##JSON##")).pop()
  if (r.status !== 0 || !line) throw new Error(`Python 片段没跑成(退出码 ${r.status}):\n${(r.stderr || "").slice(-2500)}\n${(r.stdout || "").slice(-800)}`)
  return JSON.parse(line.slice("##JSON##".length))
}

describe("sync_instance.kill_instance(K43):只停目标安装目录里自己的 bun.exe", () => {
  pyTest("pid 文件优先;进程名不是 bun.exe、可执行文件在目录外、启动时间差超过 5 秒都不杀;没有 pid 文件才按目录配置端口找且同样核对", () => {
    const r = py(String.raw`
out = {}
inst = fresh("inst")
other = fresh("other")
def run_case(name, pid_text=None, cfg_port=None, proc=("", "", 0), owner=0, netstat=None):
    if pid_text is not None:
        with open(os.path.join(inst, "runtime", "studio.pid"), "w", encoding="utf-8") as f:
            f.write(pid_text)
    elif os.path.exists(os.path.join(inst, "runtime", "studio.pid")):
        os.remove(os.path.join(inst, "runtime", "studio.pid"))
    cfgp = os.path.join(inst, "wb-studio.config.json")
    if cfg_port is not None:
        with open(cfgp, "w", encoding="utf-8") as f:
            json.dump({"port": cfg_port}, f)
    elif os.path.exists(cfgp):
        os.remove(cfgp)
    kills = []
    asked_ports = []
    si._process_info = lambda pid: proc
    si._taskkill = lambda pid: kills.append(int(pid))
    def fake_owner(port):
        asked_ports.append(port)
        return owner
    si._netstat_owner = fake_owner
    ok = si.kill_instance(inst)
    out[name] = {"ok": bool(ok), "kills": kills, "asked_ports": asked_ports}

# 1) pid 文件指向目录里的 bun.exe(启动时间对得上)→ 杀
run_case("pid_ok", pid_text="1234 1000000", proc=("bun.exe", os.path.join(inst, "_bin", "bun.exe"), 1002000))
# 2) pid 文件指到目录里但不是 bun.exe(如 _py\python.exe 接手了号码)→ 不杀
run_case("pid_not_bun", pid_text="1234", proc=("python.exe", os.path.join(inst, "_py", "python.exe"), 0))
# 3) pid 文件的号码是另一个安装实例/别的目录的 bun.exe → 不杀
run_case("pid_outside_dir", pid_text="1234", proc=("bun.exe", os.path.join(other, "_bin", "bun.exe"), 0))
# 4) 进程名路径像但启动时间对不上(>5 秒)→ 不杀
run_case("pid_start_mismatch", pid_text="1234 1000000", proc=("bun.exe", os.path.join(inst, "_bin", "bun.exe"), 1060000))
# 5) 启动时间差 4 秒(<=5 秒)→ 杀
run_case("pid_start_ok", pid_text="1234 1000000", proc=("bun.exe", os.path.join(inst, "_bin", "bun.exe"), 1004000))
# 6) 进程查不到 → 不杀
run_case("pid_gone", pid_text="1234", proc=("", "", 0))
# 7) 没有 pid 文件:按配置的端口找监听者;是本目录 bun.exe 才杀
run_case("port_ok", pid_text=None, cfg_port=5123, proc=("bun.exe", os.path.join(inst, "_bin", "bun.exe"), 0), owner=4321)
# 8) 没有 pid 文件:端口监听者是无关程序(如占用 4096 的别的进程)→ 不杀
run_case("port_foreign", pid_text=None, cfg_port=4096, proc=("node.exe", os.path.join(other, "node.exe"), 0), owner=7777)
# 9) 没有 pid 文件、端口上没人监听 → 不杀
run_case("port_none", pid_text=None, cfg_port=5099, proc=("bun.exe", os.path.join(inst, "_bin", "bun.exe"), 0), owner=0)
# 10) pid 文件内容不是进程号 → 当没有,改按端口找;发现是本目录 bun.exe 才杀
run_case("pid_bad_content", pid_text="not a pid", cfg_port=5099, proc=("bun.exe", os.path.join(inst, "_bin", "bun.exe"), 0), owner=8888)
# 11) 没有配置文件时默认端口 5099
run_case("port_default", pid_text=None, cfg_port=None, proc=("bun.exe", os.path.join(inst, "_bin", "bun.exe"), 0), owner=9999)
# netstat 解析:只认 LISTENING 且端口精确匹配(5099 不能命中 15099/50990)
sample = "\n".join([
    "  协议  本地地址          外部地址        状态           PID",
    "  TCP    0.0.0.0:15099        0.0.0.0:0              LISTENING       1111",
    "  TCP    127.0.0.1:50990      0.0.0.0:0              LISTENING       2222",
    "  TCP    127.0.0.1:5099       0.0.0.0:0              LISTENING       3333",
    "  TCP    127.0.0.1:4096       127.0.0.1:5099         ESTABLISHED     4444",
])
out["netstat_5099"] = si._port_owner_pid(5099, sample)
out["netstat_4096"] = si._port_owner_pid(4096, sample)
out["cfg_invalid_bool"] = None
with open(os.path.join(inst, "wb-studio.config.json"), "w", encoding="utf-8") as f:
    json.dump({"port": True}, f)
out["cfg_invalid_bool"] = si._config_port(inst)
emit(out)
`)
    expect(r.pid_ok).toEqual({ ok: true, kills: [1234], asked_ports: [] })
    expect(r.pid_not_bun.kills, "同目录里的 python.exe 不许被当成工坊杀掉").toEqual([])
    expect(r.pid_not_bun.ok).toBe(false)
    expect(r.pid_outside_dir.kills, "别的安装目录/真实例的 bun.exe 不许按 pid 误杀").toEqual([])
    expect(r.pid_start_mismatch.kills, "启动时间差超过 5 秒不是同一个进程").toEqual([])
    expect(r.pid_start_ok.kills).toEqual([1234])
    expect(r.pid_gone.kills).toEqual([])
    expect(r.port_ok).toEqual({ ok: true, kills: [4321], asked_ports: [5123] })
    expect(r.port_foreign, "端口上的无关程序绝不盲杀").toEqual({ ok: false, kills: [], asked_ports: [4096] })
    expect(r.port_none).toEqual({ ok: false, kills: [], asked_ports: [5099] })
    expect(r.pid_bad_content).toEqual({ ok: true, kills: [8888], asked_ports: [5099] })
    expect(r.port_default).toEqual({ ok: true, kills: [9999], asked_ports: [5099] })
    expect(r.netstat_5099, "端口要精确匹配,不能命中 15099/50990/ESTABLISHED 行").toBe(3333)
    expect(r.netstat_4096, "ESTABLISHED 的外连端口不算监听").toBe(0)
    expect(r.cfg_invalid_bool, "布尔/非法端口回退默认 5099").toBe(5099)
  }, 60000)
})
