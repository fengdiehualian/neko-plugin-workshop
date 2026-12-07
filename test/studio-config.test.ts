import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { CONFIG_FILE, PATH_KEYS, defaultConfig, loadConfig, resolvePath }
  from "../src/studio/config.mjs"

// 配置层搬出来之后必须有自己的单测。
//
// 它决定「工坊读哪份配置、缺文件时用什么」:读错会让用户改的端口不生效,
// 或者把相对路径解析到错误目录——两种都不会让冒烟测试变红(冒烟用的是自己写的临时配置)。

function withRoot(cfg: Record<string, unknown> | null, fn: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "studio-config-"))
  try {
    if (cfg) writeFileSync(join(root, CONFIG_FILE), JSON.stringify(cfg), "utf8")
    fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("loadConfig", () => {
  test("没有配置文件时用默认值", () => {
    withRoot(null, (root) => {
      const c = loadConfig(root)
      expect(c.port).toBe(5099)
      expect(c.openBrowser).toBe(true)
      expect(c.engineMode).toBe("exe")
      expect(c.contextLimit).toBe(128000)
    })
  })

  test("配置文件覆盖默认值,没写的键仍走默认", () => {
    withRoot({ port: 6001, model: "m1" }, (root) => {
      const c = loadConfig(root)
      expect(c.port).toBe(6001)
      expect(c.model).toBe("m1")
      expect(c.openBrowser).toBe(true)
      expect(c.timeoutSec).toBe(1500)
    })
  })

  test("相对路径按 root 解析,绝对路径原样", () => {
    withRoot({ workspace: "./ws", nekoRepo: "C:/abs/neko" }, (root) => {
      const c = loadConfig(root)
      expect(c.workspace).toBe(join(root, "ws"))
      expect(c.nekoRepo).toBe("C:/abs/neko")
    })
  })

  test("thinkingLevel 非法时回落 auto", () => {
    withRoot({ thinkingLevel: "turbo" }, (root) => {
      expect(loadConfig(root).thinkingLevel).toBe("auto")
    })
  })

  test("配置文件是坏 JSON 时退回默认值,不抛", () => {
    const root = mkdtempSync(join(tmpdir(), "studio-config-"))
    try {
      writeFileSync(join(root, CONFIG_FILE), "{ 坏掉的", "utf8")
      const c = loadConfig(root)
      expect(c.port).toBe(5099)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("返回独立对象:改它不污染 defaultConfig", () => {
    withRoot(null, (root) => {
      const c = loadConfig(root)
      c.workspace = "/tmp/changed"
      c.port = 1
      expect(defaultConfig.workspace).toBe("./workspace")
      expect(defaultConfig.port).toBe(5099)
    })
  })

  test("嵌套字段不共享引用:改 cfg 的数组/对象不污染 defaultConfig", () => {
    withRoot(null, (root) => {
      const c = loadConfig(root)
      c.engineCmd.push("x")
      c.expertDisabled.push("dev")
      c.expertModelMap.dev = { apiId: "a", model: "m" }
      expect(defaultConfig.engineCmd).toEqual([])
      expect(defaultConfig.expertDisabled).toEqual([])
      expect(defaultConfig.expertModelMap).toEqual({})
    })
  })

  test("PATH_KEYS 里的键都在默认配置里", () => {
    for (const k of PATH_KEYS) expect(defaultConfig, "缺路径键 " + k).toHaveProperty(k)
  })
})

describe("resolvePath", () => {
  test("./ 与 ../ 相对 root 解析", () => {
    expect(resolvePath("./a", "/r")).toBe(join("/r", "./a"))
    expect(resolvePath("../a", "/r")).toBe(join("/r", "../a"))
  })

  test("绝对路径与空值原样返回", () => {
    expect(resolvePath("C:/x/y", "/r")).toBe("C:/x/y")
    expect(resolvePath("", "/r")).toBe("")
    expect(resolvePath(null, "/r")).toBe(null)
  })
})

// 开工坊窗口用的浏览器可执行文件(wb-studio.mjs 的 findChromium 先看它,再按常见安装位置找)。
// 只认 Edge/Chrome 的六个固定位置时,装了别的 Chromium 系浏览器(比如 CentBrowser)的机器只能退回系统浏览器,
// 用户每次更新后都得手改代码;有了这个键,在配置里填一次就行。
describe("browserExe:开工坊窗口用的浏览器", () => {
  test("默认留空 = 按常见安装位置自动找;它存的是路径,所以默认配置和 PATH_KEYS 里都得有", () => {
    expect(defaultConfig).toHaveProperty("browserExe")
    expect(defaultConfig.browserExe).toBe("")
    expect(PATH_KEYS).toContain("browserExe")
  })

  test("以 ./ 开头的相对工坊根解析(和 engineExe 一样);绝对路径、留空原样", () => {
    withRoot({ browserExe: "./_tools/my-browser.exe" }, (root) => {
      expect(loadConfig(root).browserExe).toBe(join(root, "_tools", "my-browser.exe"))
    })
    withRoot({ browserExe: "C:/Program Files/CentBrowser/Application/chrome.exe" }, (root) => {
      expect(loadConfig(root).browserExe).toBe("C:/Program Files/CentBrowser/Application/chrome.exe")
    })
    withRoot(null, (root) => {
      expect(loadConfig(root).browserExe).toBe("")
    })
  })
})

// Linux 版:包里没有 .exe(_bin/bun、_zcode/node、_py/bin/python3),三个随包运行时的默认值按平台取。
// 写死 .exe 的话,Linux 上默认配置全指向不存在的文件:随包底座认不出、便携 Python 进不了 PATH。
// Windows 这边一个字都不能变,所以两边都钉:本平台的取值 + Windows 那三个字面量。
describe("随包运行时的默认值按平台取(Linux 版)", () => {
  const WIN = process.platform === "win32"

  test("默认值:Windows 带 .exe,别的平台没有扩展名、Python 在 _py/bin 下", () => {
    expect(defaultConfig.engineExe).toBe(WIN ? "./_engine/opencode-cli.exe" : "./_engine/opencode-cli")
    expect(defaultConfig.bunPath).toBe(WIN ? "./_bin/bun.exe" : "./_bin/bun")
    expect(defaultConfig.pythonPath).toBe(WIN ? "./_py/python.exe" : "./_py/bin/python3")
    // 都得以 ./ 开头:loadConfig 靠这个认出「相对包根」
    for (const k of ["engineExe", "bunPath", "pythonPath"]) expect(defaultConfig[k].startsWith("./")).toBe(true)
  })

  test("loadConfig 没有配置文件时,三个值解析到包根下;配置文件里写了就以文件为准", () => {
    withRoot(null, (root) => {
      const c = loadConfig(root)
      const ext = WIN ? ".exe" : ""
      expect(c.engineExe).toBe(join(root, "_engine", "opencode-cli" + ext))
      expect(c.bunPath).toBe(join(root, "_bin", "bun" + ext))
      expect(c.pythonPath).toBe(WIN ? join(root, "_py", "python.exe") : join(root, "_py", "bin", "python3"))
    })
    withRoot({ engineExe: "./_engine/my-opencode", pythonPath: "/opt/py/bin/python3", bunPath: "/opt/bun" }, (root) => {
      const c = loadConfig(root)
      expect(c.engineExe).toBe(join(root, "_engine", "my-opencode"))
      expect(c.pythonPath).toBe("/opt/py/bin/python3")
      expect(c.bunPath).toBe("/opt/bun")
    })
  })

  test("Windows 的三个默认值原样不动(源码断言:这是现有 Windows 用户实际在用的路径)", () => {
    const src = readFileSync(new URL("../src/studio/config.mjs", import.meta.url), "utf8")
    expect(src).toContain('process.platform === "win32" ? "./_engine/opencode-cli.exe" : "./_engine/opencode-cli"')
    expect(src).toContain('process.platform === "win32" ? "./_bin/bun.exe" : "./_bin/bun"')
    expect(src).toContain('process.platform === "win32" ? "./_py/python.exe" : "./_py/bin/python3"')
  })
})
