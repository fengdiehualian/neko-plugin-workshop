"""组装工坊安装包的载荷 payload.zip。

坑(2026-11 真出过):裸 `git archive` 只有仓库源码,**不含 _zcode(node.exe 91MB + zcode.cjs +
provider/zcode-builtin.json)**,发出去的包小 30 多 MB、ZCode 底座直接不可用,而且表面上一切正常。
所以这里把「源码 + _zcode」写成一条命令,并在收尾**强制核对 _zcode 三项齐全、体积合理**,
少了就当场报错,绝不让缺件的安装包出厂。

随包还带两份许可全文(issue #17):node.exe 是 MIT、zcode.cjs 是 Apache-2.0,两种许可都要求随分发附上许可全文,
而官方 Windows 包与安装实例的 _zcode/ 里都没有。它们随仓库带一份(workbench/licenses/),出包时对着
workbench/zcode_bundle.json 的登记核过 size 与 sha256,写进 _zcode/LICENSE 与 _zcode/LICENSE-APACHE-2.0.txt。

用法:
    python workbench/build_payload.py [--tag v1.2.63] [--out build/payload.zip]
                                      [--update-out build/N.E.K.O.Workbench-Update.zip]
                                      [--zcode "<带 _zcode 的目录>"]
--update-out(v1.2.94 起):verify() 全绿后把同一份字节原样复制成程序更新包(只含程序本体,不含 runtime/ workspace/
随包三件与配置);与 payload.zip 逐字节相同,Setup.exe 内嵌的载荷因此就是它。
环境变量 NEKO_ZCODE_DIR 可指定 _zcode 来源(默认取本机安装实例)。
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from release_tls import resolve_git  # noqa: E402

# git 路径统一由 release_tls 解析(PATH → $GIT_BIN → 本机已知位置),不在这里写死
GIT = resolve_git()
DEFAULT_ZCODE = os.environ.get("NEKO_ZCODE_DIR") or os.path.join(
    os.environ.get("LOCALAPPDATA", os.path.expanduser("~")), "Programs", "NEKOWorkshop", "_zcode"
)
# 载荷里**不许出现**的条目(issue #4):第三方市场语料不走载荷——v1.2.89 起它由 build_extras.py 从标签提交的 git 树里
# 另成 corpus.tar.xz 随安装包分发(用户 2026-12-08 定「128 个全放」,许可情况逐目录如实写在 THIRD_PARTY_NOTICES.md)。
# 载荷本身要保持「只有程序」:工坊的自更新拿它解压覆盖,不该顺手改写用户机器上的语料。
# 光在文档里写「不在载荷里」不算数,必须在出包前真的拦下来。
FORBIDDEN = ["market-corpus/", "tools/probes/",
               "test/", ".github/", ".coderabbit.yaml", "bunfig.toml",
               "workbench/release_tls.py", "workbench/sfx-installer.cs",
                              "workbench/collect_zcode.cjs", "workbench/notices.json", "workbench/zcode_bundle.json",
               "workbench/workspace/",
               "tools/approvals-probe.js", "tools/update-modal-probe.js", "tools/check-page.mjs",
               # 第三方市场插件副本(许可未声明),不随包分发;语料本身在安装包的 corpus.tar.xz 里
               "packs/neko-plugin/skill/neko-plugin-dev/references/market-examples/",
               # 已废弃的专家参考手册(来源/许可不明):v1.2.96 阶段1 已从仓库删除,旧安装里的副本由
               # workbench/retired-files.json + cleanup-retired.ps1 按精确路径与旧哈希清理,绝不能再随包发出去
               "experts/neko-plugin-ops/references/system.llm"]
# 本机配置也不许进包(v1.2.65 实测):它被仓库跟踪,覆盖安装会把用户的端口/引擎口/模型/界面设定
# 冲回开发机默认值(隔离实例被改成真实例的 5099/4096 就是当场证据)。工作室读不到该文件会走 defaultConfig,
# 所以「包里不带」才是对的:首启默认值,用户改过的东西随升级保留。
NOT_PACKAGED = ["wb-studio.config.json"]
# _zcode 三件(相对 _zcode/ 的路径):从 --zcode 指的目录(默认是本机安装实例)取
ZCODE_FILES = ("node.exe", "zcode.cjs", "provider/zcode-builtin.json")
# 随包的两份许可全文(issue #17):(包内相对 _zcode/ 的路径, 仓库里的文件)。
# 官方 Windows 包与安装实例的 _zcode/ 里都没有,所以随仓库带一份;workbench/licenses/ 整目录 export-ignore(不进源码归档),
# 出包时在这里对着 zcode_bundle.json 的登记核过 size 与 sha256 再写进 _zcode/(写法同 build_win_runtimes.py 带上 Bun 的 LICENSE)。
# Node 那份按官方 zip 的字节原样入库(含 CRLF):.gitattributes 给 workbench/licenses/ 设了 -text,换机器检出行尾也不会被转换。
ZCODE_LICENSES = (
    ("LICENSE", "workbench/licenses/node-LICENSE.txt"),               # Node.js 官方 win-x64 zip 根目录的 LICENSE
    ("LICENSE-APACHE-2.0.txt", "workbench/licenses/Apache-2.0.txt"),   # Apache-2.0 全文(zcode.cjs 的许可)
)
# 载荷里必须出现的条目:底座三件 + 两份许可全文 + 工坊入口
REQUIRED = [
    ("wb-studio.mjs", 100_000),
    ("wb-agent-lib.mjs", 10_000),
    # 拆分出来的运行期模块:git archive 全量打包,这些会自动进包,
    # 但"少了一个模块"不会让打包失败——必须在这里点名,缺了才在出厂检查时红。
    # 每搬一块就往这里追加一条(路径与最小体积)。
    # 沙箱四个模块的最小体积按写完后的实际大小向下取整到千位字节,再向下留一两成余量(2026-12-07 二期复核后收紧:原来都写 10_000,
    # 模块打进包时缺了几十 KB 也照样过;2026-12-08 总审查后又留了余量:之前贴着实际大小写,服务状态模块只剩 176 字节余量,
    # 谁删一两行注释出包检查就红)。以后把模块改小了,要同步把这里的数调小,不然出包检查会红;调的时候照旧留一两成余量,别贴着写。
    ("src/studio/util.mjs", 500),
    ("src/studio/config.mjs", 1_000),
    # 「试运行沙箱」面板的两块:事件解析与判定(也原样下发给页面)、核对 forge 与起进程
    ("src/studio/sandbox-events.mjs", 98_000),
    ("src/studio/sandbox-runner.mjs", 77_000),
    # 一键安装部署(二期):纯逻辑的入参校验/步骤计划/公开快照;缺了它 runner 的 import 失败,试运行面板与 /api/sandbox/setup 全挂
    # 实际体积约 21 KB,下限留两成余量
    ("src/studio/sandbox-setup.mjs", 16_000),
    # 二期·参数预设(方案 9.3):按「插件 + 入口」读写几套参数;缺了它,主页里点「保存为预设」就是 500
    ("src/studio/sandbox-presets.mjs", 18_000),
    # 二期·服务状态(方案 9.4):读沙箱根里的 sandbox.json、按端口探宿主;缺了它,面板下方「服务状态」那一条路由就是 500
    ("src/studio/sandbox-service.mjs", 20_000),
    # 拆分 #23(页面模板与更新):缺了页面模块,GET / 直接 500;缺了 update.mjs,工坊启动即崩(import 在模块顶部)
    # 实际体积(2026-12-20):main-page 369,212 / setup-page 18,620 / favicon 17,451 / provider-presets 1,561 / update 38,306 字节,下限留两成左右余量
    ("src/studio/pages/main-page.mjs", 300_000),
    ("src/studio/pages/setup-page.mjs", 15_000),
    ("src/studio/pages/favicon.mjs", 14_000),
    ("src/studio/provider-presets.mjs", 1_200),
    ("src/studio/update.mjs", 30_000),
    # 已有半成品插件目录关联(Issue #55,Phase 1):原位关联外部目录、只读体检与系统选目录;缺了它,/api/projects* 与 ext: 试运行会崩
    ("src/studio/projects.mjs", 18_000),
    ("package.json", 100),
    ("_zcode/node.exe", 50_000_000),   # 91MB:小于 50MB 就是没打进去或打了残件(这是 Windows 包的口径;Linux 首装包见 build_linux.py)
    ("_zcode/zcode.cjs", 1_000_000),
    ("_zcode/provider/zcode-builtin.json", 10_000),
    # 许可全文(issue #17):数字是下限——Node 官方 win-x64 包的 LICENSE 实际 159,872 字节,
    # Apache-2.0 全文实际 11,358 字节;比它小就是放了残件或空文件
    ("_zcode/LICENSE", 100_000),
    ("_zcode/LICENSE-APACHE-2.0.txt", 8_000),
    # 出处凭证:哪个提交打的包。缺它就等于"包来路不明",下游不许继续
    ("BUILD_INFO.json", 60),
    # 桌面的工坊快捷方式用的图标(2026-12-19 起;多尺寸 ico:256/128/64/48/32/24/16,实际 254,739 字节)。
    # 缺了它,装机版就没有自己的图标可给快捷方式用(网页 favicon 是另一份,内嵌在 wb-studio.mjs 里)。
    ("icon.ico", 100_000),
    # 安装器的解包助手(v1.2.89):install.cmd 靠它解 engine.tar.xz / corpus.tar.xz,缺了首装就没有引擎和语料。
    # 下限取实际体积的一半左右(2026-12-08 实际约 8.5 KB)
    ("workbench/unpack_xz.py", 4_000),
    # 废弃文件清理(v1.2.96):完整安装器 install.cmd 与瘦身包解压脚本 extract-update.ps1 都按同一份精确名单
    # (相对路径 + 旧 SHA256)删掉已废弃的程序文件,不碰用户数据。缺了它们,旧安装里的废弃文件就没人清。
    ("workbench/cleanup-retired.ps1", 2_500),
    ("workbench/retired-files.json", 200),
    # 专家包(experts/):随程序本体一起进包,运行时从安装目录 experts/ 读取,缺件会导致专家会诊不可用。
    # 这里逐个点名:少了任何一个都不该悄悄出包,下限按实际体积向下留出余量。
    ("experts/README.md", 1_000),
    ("experts/neko-plugin-ops/.codebuddy-plugin/plugin.json", 3_000),
    ("experts/neko-plugin-ops/README.md", 4_000),
    ("experts/neko-plugin-ops/intro.html", 6_000),
    ("experts/neko-plugin-ops/settings.json", 20),
    ("experts/neko-plugin-ops/agents/neko-architect.md", 1_500),
    ("experts/neko-plugin-ops/agents/neko-planner.md", 1_200),
    ("experts/neko-plugin-ops/agents/neko-plugin-dev.md", 2_500),
    ("experts/neko-plugin-ops/agents/neko-plugin-ops-team-lead.md", 6_000),
    ("experts/neko-plugin-ops/agents/neko-reliability.md", 1_500),
    ("experts/neko-plugin-ops/agents/neko-reviewer.md", 1_200),
    ("experts/neko-plugin-ops/agents/neko-security.md", 1_500),
    ("experts/neko-plugin-ops/agents/neko-simplifier.md", 1_200),
    ("experts/neko-plugin-ops/agents/neko-skill-ops.md", 1_200),
    ("experts/neko-plugin-ops/agents/neko-tdd.md", 1_200),
    ("experts/neko-plugin-ops/avatars/neko-architect.jpg", 100_000),
    ("experts/neko-plugin-ops/avatars/neko-planner.jpg", 100_000),
    ("experts/neko-plugin-ops/avatars/neko-plugin-dev.jpg", 100_000),
    ("experts/neko-plugin-ops/avatars/neko-plugin-ops-team-lead.jpg", 100_000),
    ("experts/neko-plugin-ops/avatars/neko-reliability.jpg", 100_000),
    ("experts/neko-plugin-ops/avatars/neko-reviewer.jpg", 100_000),
    ("experts/neko-plugin-ops/avatars/neko-security.jpg", 100_000),
    ("experts/neko-plugin-ops/avatars/neko-simplifier.jpg", 100_000),
    ("experts/neko-plugin-ops/avatars/neko-skill-ops.jpg", 100_000),
    ("experts/neko-plugin-ops/avatars/neko-tdd.jpg", 100_000),
    ("experts/neko-plugin-ops/avatars/team.jpg", 100_000),
    ("experts/neko-plugin-ops/references/neko-market-patterns.md", 2_000),
    ("experts/neko-plugin-ops/references/neko-sources.md", 2_000),
    ("experts/neko-plugin-ops/references/plugin-system-prompt-template.md", 2_500),
]


def resolve_ref(ref):
    """把要打包的引用解析成提交号,解析不了就当场停手。

    本轮实测踩到的坑:`--tag v1.2.65` 指一个还没创建的 tag 时,git archive 会失败退出,
    可磁盘上**还留着上一版的 payload.zip**——后面打 exe、装实例照用不误,
    发出去的是旧代码,表面上一切正常。所以两件事一起做:先解析引用,再在开工时删掉旧产物。"""
    r = subprocess.run(
        [GIT, "rev-parse", "--verify", ref + "^{commit}"],
        cwd=ROOT, capture_output=True, text=True, encoding="latin1",
    )
    if r.returncode != 0:
        sys.exit(
            "引用 %r 解析不到提交:%s\n"
            "  要打当前提交用 --tag HEAD;发版若要用 tag,先 git tag 再构建(别拿旧 payload.zip 凑数)。"
            % (ref, (r.stderr or r.stdout).strip()[:200])
        )
    return r.stdout.strip()


def git_archive(tag, out):
    # `git archive <本地 ref>` 不联网,不需要任何 TLS 妥协(issue #11:
    # 原来这里跟着抄了 GIT_SSL_NO_VERIFY,那是把「关校验」当成默认姿势的惯性)
    r = subprocess.run(
        [GIT, "archive", "--format=zip", "-o", out, tag],
        cwd=ROOT, capture_output=True, text=True, encoding="latin1",
    )
    if r.returncode != 0:
        sys.exit("git archive 失败:%s" % ((r.stderr or r.stdout).strip()[:400]))


def license_source(rel, repo_file, rec):
    """仓库里那份许可全文的路径,先对着 zcode_bundle.json 的登记核过 size 与 sha256(核不上就停手,不返回)。
    rel 是它在包里的位置(相对 _zcode/),repo_file 是仓库里的路径,rec 是登记里的那一条。
    与三件同一个口径:登记没写对、文件不在、对不上,都是拒绝出包,不是一句警告。"""
    arc = "_zcode/" + rel
    if not isinstance(rec, dict) or not re.fullmatch(r"[0-9a-f]{64}", str(rec.get("sha256") or "")) \
            or isinstance(rec.get("size"), bool) or not isinstance(rec.get("size"), int):
        sys.exit(
            "workbench/zcode_bundle.json 里 %s 这条登记没写对 size / sha256(许可全文也要逐字节核对),拒绝出包\n"
            "  补齐后重跑:node workbench/collect_zcode.cjs" % arc
        )
    src = os.path.join(ROOT, *repo_file.split("/"))
    if not os.path.isfile(src):
        sys.exit(
            "仓库里找不到 %s(zcode_bundle.json 里 %s 的登记指向它),拒绝出包\n"
            "  node.exe 是 MIT、zcode.cjs 是 Apache-2.0,两种许可都要求随分发附上许可全文,\n"
            "  而官方 Windows 包与安装实例的 _zcode/ 里没有,只能随仓库带一份。" % (repo_file, arc)
        )
    h = hashlib.sha256(open(src, "rb").read()).hexdigest()
    if h != rec["sha256"]:
        sys.exit(
            "%s(许可全文)哈希与登记不符,拒绝出包!\n  期望 %s\n  实算 %s\n"
            "  文件 %s 被改动,或行尾被转换?(.gitattributes 给 workbench/licenses/ 设了 -text,检出与提交都不该转换行尾)\n"
            "  确认来源后恢复文件,或更新 workbench/zcode_bundle.json。" % (arc, rec["sha256"][:24] + "…", h[:24] + "…", repo_file)
        )
    if rec["size"] != os.path.getsize(src):
        sys.exit("%s(许可全文)体积与登记不符,拒绝出包(登记 %s,实际 %s)" % (arc, rec["size"], os.path.getsize(src)))
    return src


def add_zcode(zip_path, zcode_dir):
    """把 _zcode 三件补进货载荷,并逐项比对 workbench/zcode_bundle.json 登记的哈希;
    三件核过之后,再把两份许可全文(随仓库带的 workbench/licenses/)核过登记写进 _zcode/(issue #17)。
    issue #13:以前只是「从本机安装实例拷一份」,拷贝来源、版本、完整性一概没记录——
    拷错一份旧版或中途被改动都不会被发现,而且包变小 30MB 那次也没人拦得住。"""
    if not os.path.isdir(zcode_dir):
        sys.exit("找不到 _zcode 目录:%s(设 NEKO_ZCODE_DIR 或指向安装实例)" % zcode_dir)
    prov_path = os.path.join(ROOT, "workbench", "zcode_bundle.json")
    prov = {}
    if os.path.isfile(prov_path):
        prov = json.load(open(prov_path, encoding="utf-8"))
    want = {f["path"]: f for f in (prov.get("files") or [])}
    # 没有来源登记 = 我们不知道这份 91MB 的运行时的哪来的、该是哪个哈希 → 不允许出包。
    # 以前这里是「打印一句警告继续」,那等于登记形同虚设(issue #6 指出的就是这种「说了但没拦」)
    missing_prov = [p for p in ZCODE_FILES + tuple(rel for rel, _f in ZCODE_LICENSES) if p not in want]
    if missing_prov:
        sys.exit(
            "workbench/zcode_bundle.json 缺少这些条目的来源登记:%s\n"
            "补齐(要含下载地址与上游哈希出处)再打包:node workbench/collect_zcode.cjs" % ", ".join(missing_prov)
        )
    # 来源必须逐项写清楚:只记哈希等于没记(哈希是谁给的、对着哪儿核验的,出问题查不到)
    no_upstream = [p for p, f in want.items() if not str(f.get("upstream") or "").strip() or not str(f.get("hash_source") or "").strip()]
    if no_upstream:
        sys.exit("zcode_bundle.json 里这些条目没有 upstream/hash_source,拒绝出包:%s" % ", ".join(no_upstream))
    # issue #13 第 3 点:地址不能是浮动的 latest-vXX.x —— 那种地址过几天就不再包含本版本的校验和,
    # 「可复核」会变成空话。另外 node.exe 必须同时登记官方 zip 的哈希(zip 与解包后的 exe 是两个对象)。
    floating = [p for p, f in want.items() if re.search(r"latest-v\d+\.x", json.dumps(f))]
    if floating:
        sys.exit("zcode_bundle.json 里还写着浮动版本地址 latest-vXX.x,拒绝出包:%s\n  重跑:node workbench/collect_zcode.cjs" % ", ".join(floating))
    nd = want.get("node.exe") or {}
    if not str(nd.get("zip_sha256") or "").strip() or not str(nd.get("zip_artifact") or "").strip():
        sys.exit("node.exe 的登记缺 zip_sha256/zip_artifact(官方 SHASUMS256.txt 里那一行的哈希),拒绝出包\n"
                 "  补齐并复核:node workbench/collect_zcode.cjs && node workbench/collect_zcode.cjs --verify")
    if not re.search(r"^v\d+\.\d+\.\d+$", str(prov.get("nodeVersion") or "")):
        sys.exit("nodeVersion 不是确切版本号:%r" % (prov.get("nodeVersion"),))
    # 两份许可全文:登记不全、仓库里的文件对不上,都在往包里写任何东西之前停手
    lic_src = {rel: license_source(rel, repo_file, want.get(rel)) for rel, repo_file in ZCODE_LICENSES}
    n = 0
    with zipfile.ZipFile(zip_path, "a", zipfile.ZIP_DEFLATED) as z:
        existing = set(z.namelist())
        for rel in ZCODE_FILES:
            src = os.path.join(zcode_dir, *rel.split("/"))
            if not os.path.isfile(src):
                sys.exit("_zcode 缺文件:%s" % src)
            arc = "_zcode/" + rel
            rec = want.get(rel)
            if rec:
                h = hashlib.sha256(open(src, "rb").read()).hexdigest()
                if h != rec["sha256"]:
                    sys.exit(
                        "_zcode/%s 哈希与登记不符!\n  期望 %s\n  实算 %s\n"
                        "来源不明或已被改动的底座不能进包——请确认版本后更新 workbench/zcode_bundle.json。"
                        % (rel, rec["sha256"][:24] + "…", h[:24] + "…")
                    )
                if int(rec.get("size") or 0) != os.path.getsize(src):
                    sys.exit("_zcode/%s 体积与登记不符(登记 %s,实际 %s)" % (rel, rec.get("size"), os.path.getsize(src)))
            if arc in existing:
                continue
            z.write(src, arc)
            n += 1
        # 三件核过之后写两份许可全文。不从 zcode_dir 取:官方 Windows 包与安装实例的 _zcode/ 里没有它们。
        # 源码归档里若已有同名条目就停手——那份没核过,盖上去或留着都会让包里出现两份(两份还会互相打架)
        for rel, _repo_file in ZCODE_LICENSES:
            arc = "_zcode/" + rel
            if arc in existing:
                sys.exit(
                    "源码归档里已经有 %s:许可全文由本脚本从 workbench/licenses/ 写入,仓库里不该再有一份,拒绝出包" % arc
                )
            z.write(lic_src[rel], arc)
            n += 1
    if want:
        print("  _zcode 三项哈希与登记一致 ✓(%s / %s)" % (prov.get("nodeVersion", "?"), prov.get("agentVersion", "?")))
        print("  _zcode 两份许可全文与登记一致 ✓:" + ", ".join("_zcode/" + rel for rel, _f in ZCODE_LICENSES))
    return n


def _clone_zip_info(info):
    """照原条目复制元数据(时间戳/压缩方式/权限/注释),不直接复用原 ZipInfo(避免带上陈旧偏移/标志位)。"""
    zi = zipfile.ZipInfo(info.filename, date_time=info.date_time)
    zi.compress_type = info.compress_type
    zi.comment = info.comment
    zi.create_system = info.create_system
    zi.create_version = info.create_version
    zi.extract_version = info.extract_version
    zi.internal_attr = info.internal_attr
    zi.external_attr = info.external_attr
    return zi


def move_package_json_last(zip_path):
    """把根目录 package.json 挪到 zip 的最后一个条目(排在所有源码、_zcode/* 与 BUILD_INFO.json 之后)。

    v1.2.96 及以前的客户端解压脚本按 zip 条目顺序逐个写文件:package.json 排在源码中间,
    中途失败(磁盘满/文件被占用)时新版本号已经落盘,下次启动会被误判成「已装好」并清掉待装包。
    放到最后一个条目后,即使客户端还在用旧解压脚本,也要等其余条目全部写完才写 package.json,
    中途失败时版本号仍是旧的,下次启动可凭 pending.json 续装。
    其余条目的内容/顺序/压缩方式保持不变;已经是最后一个条目就什么都不做,返回是否真的重排过。"""
    with zipfile.ZipFile(zip_path) as z:
        infos = z.infolist()
    if not infos or infos[-1].filename == "package.json":
        return False
    if not any(i.filename == "package.json" for i in infos):
        return False
    tmp = zip_path + ".pkg-last.zip"
    try:
        with zipfile.ZipFile(zip_path) as src, zipfile.ZipFile(tmp, "w") as dst:
            pkg_info = pkg_data = None
            for info in src.infolist():
                if info.filename == "package.json":
                    pkg_info, pkg_data = info, src.read(info)
                    continue
                dst.writestr(_clone_zip_info(info), src.read(info))
            dst.writestr(_clone_zip_info(pkg_info), pkg_data)
        os.replace(tmp, zip_path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)
    return True


def verify(zip_path):
    with zipfile.ZipFile(zip_path) as z:
        names = set(z.namelist())
        sizes = {i.filename: i.file_size for i in z.infolist()}
        count = len(names)
    missing = [p for p, _ in REQUIRED if p not in names]
    small = [(p, sizes.get(p, 0)) for p, mn in REQUIRED if p in names and sizes.get(p, 0) < mn]
    # 语料/探针混进包里 = 分发口径出错(许可问题)或本机路径泄露,一律不出包
    leaked = [p for p in FORBIDDEN for n in names if n.startswith(p) or n == p.rstrip("/")]
    clobber = [p for p in NOT_PACKAGED if p in names]
    # 白名单闸(issue #30/#18 拍板「默认排除 + 白名单出包」):
    # 名单外出现在载荷里就是错——比起逐个枚举禁含,这能兜住「忘了排除的新开发件」。
    # 名单 = 运行时与 Agent 面的目录/文件;新增运行时文件时**必须**同时来这里登记,等于强制过一遍打包口径。
    # 启动脚本两端各一份、载荷共用:Windows 用 start.cmd,Linux 用 start.sh(可执行位靠 git 里的 100755)。
    allow_prefix = (
        "packs/", "experts/", "src/", "_zcode/",
        "wb-studio.mjs", "wb-agent-lib.mjs", "wb-agent.mjs", "cli.mjs", "mcp.mjs",
        "start.cmd", "start.sh", "package.json", "README.md", "使用说明.txt",
        "THIRD_PARTY_NOTICES.md", "LICENSE", "BUILD_INFO.json", "icon.ico",
        "workbench/fetch_corpus.cjs", "workbench/corpus-lock.cjs",
        "workbench/pull_forge.cjs", "workbench/pull_pinned.cjs", "workbench/pull_skill_docs.cjs",
        "workbench/pull_rbb.cjs", "workbench/corpus_stats.cjs",
        # 安装器的解包助手(v1.2.89):engine.tar.xz / corpus.tar.xz 由它用运行时里的 Python 解,随载荷进包
        "workbench/unpack_xz.py",
        # 废弃文件清理(v1.2.96):install.cmd 与 extract-update.ps1 共用同一份精确名单与清理脚本
        "workbench/cleanup-retired.ps1", "workbench/retired-files.json",
    )
    # 目录条目("packs/" 这类)是结构不是内容,只审文件
    outside = sorted({n for n in names if not n.endswith("/") and not n.startswith(allow_prefix)})
    return count, missing, small, leaked, clobber, outside


def main():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--tag", default="HEAD", help="要打包的 git 引用(默认 HEAD)")
    ap.add_argument("--out", default=os.path.join(ROOT, "build", "payload.zip"))
    ap.add_argument("--update-out", default="",
                    help="同时把通过校验的同一份字节复制成程序更新包(如 build/N.E.K.O.Workbench-Update.zip)")
    ap.add_argument("--zcode", default=DEFAULT_ZCODE, help="_zcode 来源目录")
    a = ap.parse_args()

    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    # 第一件事就是删旧产物,连"引用解析不了"这种早退也不能留下陈包:
    # 失败后宁可没有包(下一步会明确报"文件不存在"),也不能有一个上一版的包被误用
    if os.path.exists(a.out):
        print("先删除旧产物(避免本轮失败后被误用):%s" % a.out)
        os.remove(a.out)
    if a.update_out and os.path.exists(a.update_out):
        print("先删除旧产物(避免本轮失败后被误用):%s" % a.update_out)
        os.remove(a.update_out)
    commit = resolve_ref(a.tag)
    tmp = a.out + ".src.zip"
    git_archive(a.tag, tmp)
    with zipfile.ZipFile(tmp) as z:
        src_count = len(z.namelist())
    added = add_zcode(tmp, a.zcode)
    # 重排成 deflate 一致的成品(git archive 已是 zip,这里只做原子替换)
    if os.path.exists(a.out):
        os.remove(a.out)
    os.replace(tmp, a.out)

    # 出处写进包内:下游(打 exe / 装完自检)据此证明"这就是那个提交",而不是"大概是新的吧"
    try:
        version = json.load(open(os.path.join(ROOT, "package.json"), encoding="utf-8"))["version"]
    except Exception as e:
        sys.exit("读不到 package.json 的版本号:%s" % e)
    info = {
        "ref": a.tag, "commit": commit, "version": version,
        "builtAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "generator": "workbench/build_payload.py",
    }
    with zipfile.ZipFile(a.out, "a", zipfile.ZIP_DEFLATED) as z:
        z.writestr("BUILD_INFO.json", json.dumps(info, ensure_ascii=False, indent=1) + "\n")
    # 根 package.json 挪到最后一个条目(在源码、_zcode/*、BUILD_INFO.json 之后):v1.2.96 及以前的客户端
    # 按条目顺序解压,只有 package.json 最后落盘,解压中途失败才不会被误判成已装好(旧客户端升级当次也受保护)
    move_package_json_last(a.out)

    def reject(message):
        # 拒出包时把这一轮打出来的包也删掉(和开头删旧包是同一个道理;2026-12-08 实测:被拒的包留在原地,
        # BUILD_INFO 和版本号都对,下一步打 exe 的那两道核对拦不住它)。删不掉就在那句后面说明包还在
        # v1.2.94:update-out 是同一轮产物的副本,一并删掉,别让旧/坏瘦身包留下来。
        for extra in ([a.update_out] if a.update_out else []):
            try:
                if os.path.exists(extra):
                    os.remove(extra)
            except OSError:
                pass
        try:
            os.remove(a.out)
        except OSError as e:
            sys.exit("%s\n(被拒的包没能删掉,先手动删除再重跑:%s,%s)" % (message, a.out, e))
        sys.exit("%s\n(被拒的包已删除:%s)" % (message, a.out))

    # 根 package.json 必须是 zip 的最后一个条目:旧客户端的解压脚本按条目顺序写文件,只有它最后落盘,
    # 中途失败时版本号才仍是旧的(重排没生效就拒出包,别让保护悄悄失效)
    with zipfile.ZipFile(a.out) as z:
        tail = z.namelist()[-1:]
    if tail != ["package.json"]:
        reject(
            "载荷的最后一个条目不是根 package.json(实际:%r),拒绝出包!\n"
            "旧客户端按条目顺序解压,package.json 排不到最后的话,解压中途失败会被误判成已装好。"
            % (tail[0] if tail else "")
        )

    count, missing, small, leaked, clobber, outside = verify(a.out)
    if outside:
        reject(
            "载荷里出现白名单之外的条目,拒绝出包(%d 条):\n  %s\n"
            "  修:给 .gitattributes 加 export-ignore(改完先提交),或确认它属于运行时\n"
            "  并把前缀登记进 build_payload.py 的 allow_prefix(登记动作本身就是过一遍打包口径)。"
            % (len(outside), "\n  ".join(outside[:12]))
        )
    if missing or small:
        reject(
            "载荷不完整,拒绝出包!\n  缺条目:%s\n  体积异常:%s\n  (历史上就因缺 _zcode 少打 30MB,别放过)"
            % (missing, small)
        )
    if leaked:
        reject(
            "载荷里混进了不该分发的内容,拒绝出包!\n  命中:%s\n"
            "  market-corpus 是第三方源码,不进载荷(它由 build_extras.py 另成 corpus.tar.xz 随安装包分发);"
            "tools/probes 里是本机排查脚本(含路径线索)。\n"
            "  出现它们通常意味着 .gitattributes 的 export-ignore 被删了,"
            "或者只写了 `dir/**` 没写 `dir`(两行都要,少一行就还会导出来)。"
            % ", ".join(sorted(set(leaked))[:6])
        )
    if clobber:
        reject(
            "载荷里带着本机配置文件,拒绝出包:%s\n"
            "  覆盖安装会把用户的端口/引擎口/模型/界面设定冲回开发机默认值(本轮实测踩到)。\n"
            "  修:在 .gitattributes 里给它加 export-ignore(改完要先提交,git archive 才认新属性)。"
            % ", ".join(clobber)
        )
    size = os.path.getsize(a.out)
    if a.update_out:
        # 程序更新包 = 就是这份已经过白名单/必查/禁含闸的 payload.zip,原样字节复制(不重新打包,免得两份字节不一样)
        upd = os.path.abspath(a.update_out)
        os.makedirs(os.path.dirname(upd), exist_ok=True)
        if os.path.exists(upd):
            os.remove(upd)
        shutil.copyfile(a.out, upd)
        h_src = hashlib.sha256(open(a.out, "rb").read()).hexdigest()
        h_upd = hashlib.sha256(open(upd, "rb").read()).hexdigest()
        if h_src != h_upd or os.path.getsize(upd) != size:
            sys.exit("程序更新包复制后与 payload.zip 不一致,拒绝出包:%s" % upd)
        print("UPDATE:%s %s 字节 sha256 %s(与 payload.zip 逐字节相同)" % (upd, format(size, ","), h_upd))
    print("payload.zip:源码 %d 条 + _zcode 补 %d 条 = %d 条,%s 字节(压缩后)" % (src_count, added, count, format(size, ",")))
    print("打包出处:%s = %s(v%s),已写进包内 BUILD_INFO.json" % (a.tag, commit[:12], version))
    print("必查条目全部就位:", ", ".join(p for p, _ in REQUIRED))
    print("禁含条目检查通过:", ", ".join(FORBIDDEN + NOT_PACKAGED))
    return 0


if __name__ == "__main__":
    sys.exit(main())
