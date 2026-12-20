r"""通用发布脚本:推 tag → GitHub Release+资产 → Gitee 发行版+附件。

用法: python publish_release.py --notes notes.md --exe path\to\N.E.K.O.PluginWorkshop-Setup.exe
版本号取仓库 package.json;标题/说明中自动带上大小与 SHA256。
--exe 的文件名必须是 N.E.K.O.PluginWorkshop-Setup.exe(issue #27):上传名、签名清单里的资产名和客户端认的都是这个精确名,
名字不对直接退出码 2,不推 tag、不建发行版。
签名清单签完后、上传前会核两件事(任何一件不过就不传清单、退出码非 0):清单里的 sha256 / 体积 / 资产名就是手里这份 exe 的;
清单能用客户端内置公钥验签(发布机的钥匙与内置公钥不是一对时,清单发出去所有客户端都会拒签)。
码云单个附件上限 100 MB:安装包装得下就整包传;装不下(v1.2.89 起是这样)就按字节顺序切成几卷传(.part1、.part2 …),
客户端下齐后拼回整包、拿签名清单核对(切法在 release_tls.volume_plan)。带分卷的码云发行版上,签名清单换一个文件名放
(N.E.K.O.PluginWorkshop-Manifest-volumes.json):GitHub 那份清单取不到时,老客户端(v1.2.89 及以前)拿第一卷去核码云上标准名的清单会整体拒装
(见 do_gitee / do_manifest)。
"""
import argparse
import hashlib
import json
import os
import re
import ssl
import subprocess
import sys  # 结尾要 sys.exit(main()):GitHub 抖动时不再装作发布成功
import time
import urllib.error
import urllib.request
import uuid
import zipfile

GH = ("fengdiehualian", "neko-plugin-workshop")
GT = ("maple-butterfly-flower-love", "neko-plugin-workshop")
# 仓库根由脚本位置推导,别写死本机绝对路径(issue #6:换台机器就跑不了,而且日志里泄露本机目录)
REPO_DIR = os.environ.get("NEKO_REPO_DIR") or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NAME = "N.E.K.O.PluginWorkshop-Setup.exe"
# make-setup-iexpress.py 出包时在 Setup.exe 旁边写的旁路构建信息(后缀)。publish_release.py 用它把手里这份
# Setup.exe 的字节与本次构建的 version/ref/commit/payload 绑定起来,防止旧 Setup.exe 配新瘦身包被当成新版本发布。
SETUP_INFO_SUFFIX = ".buildinfo.json"
# 安装包上传 GitHub 的超时(秒)。Python 把它当成整次发送的总预算,不是「多久没动静」:v1.2.89 起安装包从 40 MB 变成
# 230 MB 上下,按 2026-12-06 实测的节点速度(不到 150 KB/s)要传二三十分钟,原来一律 900 秒会在半路报 write operation timed out
EXE_UPLOAD_TIMEOUT = 7200


def cred(host):
    # 统一走 release_tls:凭据只在这一处取,不回显、不进日志(路径解析也集中在那里)
    return _cred(host, cwd=REPO_DIR)


# issue #11:以前这里是 CERT_NONE + git sslVerify=false,而这些请求都带着 token。
# 现在默认校验证书;真要降级必须显式设环境变量,而且每次都会打印风险。
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from release_tls import cred as _cred, git_nocred, make_context, resolve_git, resolve_node  # noqa: E402
from release_tls import run_git as git_tls_run  # noqa: E402
from release_tls import manifest_claims, verify_manifest  # noqa: E402
# 码云分卷(v1.2.90 起):切法、卷名、上限都只在 release_tls 定义一份 —— 这里照它切,check_release_state.py 照它核
from release_tls import (volume_plan, volume_name, volume_no,  # noqa: E402
                         GITEE_ATTACHMENT_MAX, VOLUME_MAX, VOLUMES_MANIFEST_NAME, SLIM_UPDATE_NAME)

_opener_ctx = make_context()
op = urllib.request.build_opener(
    urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=_opener_ctx))


def multipart(tok, filename, blob, ctype="application/octet-stream"):
    """码云传附件用的 multipart 正文,返回 (字节, content-type)。token 只出现在正文里,不进 URL(issue #11)。"""
    b = "----neko" + uuid.uuid4().hex
    parts = [f"--{b}\r\nContent-Disposition: form-data; name=\"access_token\"\r\n\r\n{tok}\r\n".encode(),
             f"--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {ctype}\r\n\r\n".encode(),
             blob, f"\r\n--{b}--\r\n".encode()]
    return b"".join(parts), f"multipart/form-data; boundary={b}"


def last_line(text):
    """一段输出里最后一行有字的内容,给「把 git 的结果截成一行」用;没有就返回空串。

    以前是对输出直接 strip().splitlines() 再取最后一行:git 一声不吭、或只吐一个空行时列表是空的,
    取最后一行抛 IndexError,整个发布脚本带着一屏 traceback 崩在半路(issue #27)。"""
    lines = [x for x in str(text or "").splitlines() if x.strip()]
    return lines[-1].strip() if lines else ""


def refuse(code, text):
    """前置检查不过:把话说清楚再退出,不留 traceback。"""
    print(text, file=sys.stderr)
    raise SystemExit(code)


HEX64_RE = re.compile(r"^[0-9a-fA-F]{64}$")
HEX_ANY_RE = re.compile(r"(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])")


def norm_ver(v):
    return re.sub(r"^v", "", str(v or ""), flags=re.I)


def read_zip_build_info(zip_path):
    """读程序更新包里的 BUILD_INFO.json;读不到/不是 JSON 就抛 ValueError。"""
    try:
        with zipfile.ZipFile(zip_path) as z:
            raw = z.read("BUILD_INFO.json")
        info = json.loads(raw.decode("utf-8"))
        if not isinstance(info, dict):
            raise ValueError("BUILD_INFO.json 不是对象")
        return info
    except Exception as e:  # noqa: BLE001
        raise ValueError("读不到程序更新包里的 BUILD_INFO.json:%s" % str(e)[:140])


def read_setup_build_info(exe_path, blob):
    """读 make-setup-iexpress.py 写在 Setup.exe 旁的旁路构建信息,并核对它绑定的就是手里这份 exe 字节。
    找不到/读不了/不是 JSON/与字节不符都抛 ValueError(旧 Setup.exe 或来路不明的包不能发布)。"""
    p = exe_path + SETUP_INFO_SUFFIX
    if not os.path.isfile(p):
        raise ValueError("找不到安装包的旁路构建信息 %s:请用 make-setup-iexpress.py 重新出包(旧 Setup.exe / 来路不明的包不能发布)" % p)
    try:
        with open(p, encoding="utf-8") as f:
            info = json.load(f)
    except Exception as e:  # noqa: BLE001
        raise ValueError("读不到安装包的旁路构建信息 %s:%s" % (p, str(e)[:140]))
    if not isinstance(info, dict):
        raise ValueError("安装包的旁路构建信息 %s 不是 JSON 对象" % p)
    want_sha = hashlib.sha256(blob).hexdigest().lower()
    got_sha = str(info.get("setupSha256") or "").lower()
    if not HEX64_RE.match(got_sha) or got_sha != want_sha:
        raise ValueError("安装包与旁路构建信息对不上(记录 sha256=%s…,文件实算 %s…):这份 %s 不是该构建信息对应的包,拒绝发布"
                         % (got_sha[:12] or "(空)", want_sha[:12], os.path.basename(exe_path)))
    sz = info.get("setupSize")
    if not isinstance(sz, int) or sz != len(blob):
        raise ValueError("安装包与旁路构建信息体积对不上(记录 %r,实际 %d 字节),拒绝发布" % (sz, len(blob)))
    return info


def repo_extras(repo_dir=None):
    """从仓库登记读三项运行环境哈希(签进清单 slim.extras;客户端据此核本机运行时/引擎/语料/便携 git 能否走瘦身包)。
    口径与 make-setup-iexpress.py extras_names() 相同:extras_bundle.json 的 git.sha256 与 engine.files 里 .exe 的 sha256,
    forge 树哈希取 forge-pin.json 的 computedHash 并与 corpus.lock.json 的 plugin-forge 条目交叉核对;统一小写。"""
    rd = repo_dir or REPO_DIR
    ex_path = os.path.join(rd, "workbench", "extras_bundle.json")
    pin_path = os.path.join(rd, "packs", "neko-plugin", "skill", "neko-plugin-dev", "references", "forge-pin.json")
    lock_path = os.path.join(rd, "market-corpus", "corpus.lock.json")
    try:
        with open(ex_path, encoding="utf-8") as f:
            items = json.load(f)["items"]
        engine_exe = [x for x in items["engine"]["files"] if str(x.get("path") or "").endswith(".exe")]
        if len(engine_exe) != 1:
            raise ValueError("extras_bundle.json 的 items.engine.files 里应正好有一个 .exe,现在 %d 个" % len(engine_exe))
        engine_sha = str(engine_exe[0].get("sha256") or "").lower()
        git_sha = str(items["git"].get("sha256") or "").lower()
        with open(pin_path, encoding="utf-8") as f:
            pin = json.load(f)
        with open(lock_path, encoding="utf-8") as f:
            fentry = json.load(f)["entries"]["plugin-forge"]
    except Exception as e:  # noqa: BLE001
        raise ValueError("读不到运行环境登记(extras_bundle.json / forge-pin.json / corpus.lock.json):%s" % str(e)[:140])
    forge = str(pin.get("computedHash") or "").lower()
    if not (HEX64_RE.match(forge) and HEX64_RE.match(git_sha) and HEX64_RE.match(engine_sha)):
        raise ValueError("运行环境登记里的哈希不是 64 位十六进制(forge=%r git=%r engine=%r)" % (forge[:12], git_sha[:12], engine_sha[:12]))
    if str(fentry.get("computedHash") or "").lower() != forge or fentry.get("commit") != pin.get("commit"):
        raise ValueError("forge 钉版(forge-pin.json)与语料锁的 plugin-forge 条目对不上(哈希 %s / 锁 %s,提交 %s / 锁 %s)" % (
            forge[:12], str(fentry.get("computedHash") or "")[:12], str(pin.get("commit") or "")[:12], str(fentry.get("commit") or "")[:12]))
    return {"forgeTree": forge, "gitSha256": git_sha, "engineSha256": engine_sha}


def manifest_problems(mpath, blob, version, pub_file="", slim_blob=None, extras=None, repo_dir=None):
    """签出来的清单能不能发(issue #27)。返回不过的条目,空列表 = 可以发。

    以前签完只看上传的 HTTP 码:清单里写的是不是手里这份 exe、签它的钥匙客户端认不认,全链没有一处断言。
    这里在上传前补两道:
      · 内容:清单里的 sha256 / size 必须等于手里这份 exe 的实算值,asset 必须是 NAME,版本必须是这次的 tag
        (客户端 wb-agent-lib.mjs verifyUpdateManifest 逐项都比这几样,任何一样对不上都按「清单不可信」拒装);
        v1.2.94 起瘦身包项 slim 同理:asset/size/sha256 必须对得上手里的瘦身包,extras 三项必须等于仓库登记实算值;
      · 签名:再用客户端内置公钥独立验一遍 —— 发布机的钥匙与内置公钥不是一对时,清单发出去所有客户端都会拒签。
    pub_file 只有单测(临时钥匙)才给;发布时留空,验的就是客户端内置的那把。"""
    try:
        with open(mpath, "rb") as f:
            m = manifest_claims(f.read())
    except Exception as e:
        return ["清单读不出来或解不开:%s" % str(e)[:120]]
    bad = []
    if str(m.get("asset") or "") != NAME:
        bad.append("资产名是 %s,应为 %s" % (m.get("asset"), NAME))
    if str(m.get("version") or "") != str(version):
        bad.append("版本是 %s,应为 %s" % (m.get("version"), version))
    want = hashlib.sha256(blob).hexdigest().upper()
    if str(m.get("sha256") or "").upper() != want:
        bad.append("SHA256 是 %s,exe 实算是 %s" % (str(m.get("sha256"))[:16], want[:16]))
    if m.get("size") != len(blob):
        bad.append("体积是 %r,exe 实际 %d 字节" % (m.get("size"), len(blob)))
    slim = m.get("slim")
    if slim_blob is not None:
        if not isinstance(slim, dict):
            bad.append("清单里缺少程序更新包(slim)项")
        else:
            if str(slim.get("asset") or "") != SLIM_UPDATE_NAME:
                bad.append("slim 资产名是 %s,应为 %s" % (slim.get("asset"), SLIM_UPDATE_NAME))
            want_slim = hashlib.sha256(slim_blob).hexdigest().upper()
            if str(slim.get("sha256") or "").upper() != want_slim:
                bad.append("slim SHA256 是 %s,瘦身包实算是 %s" % (str(slim.get("sha256"))[:16], want_slim[:16]))
            if slim.get("size") != len(slim_blob):
                bad.append("slim 体积是 %r,瘦身包实际 %d 字节" % (slim.get("size"), len(slim_blob)))
            ex = slim.get("extras") if isinstance(slim.get("extras"), dict) else {}
            reg = extras
            if reg is None:
                try:
                    reg = repo_extras(repo_dir)
                except ValueError as e:
                    bad.append("运行环境登记读不到:%s" % str(e)[:120])
                    reg = None
            for k in ("forgeTree", "gitSha256", "engineSha256"):
                v = str(ex.get(k) or "").lower()
                if not HEX64_RE.match(v):
                    bad.append("slim.extras.%s 不是 64 位十六进制" % k)
                elif reg is not None and v != str(reg.get(k) or "").lower():
                    bad.append("slim.extras.%s 与仓库登记实算值不一致(%s… vs %s…)" % (k, v[:12], str(reg.get(k) or "")[:12]))
    elif isinstance(slim, dict):
        bad.append("清单含 slim 项,却没有给出瘦身包基准,无从核对")
    ok, said = verify_manifest(mpath, REPO_DIR, pub_file)
    if not ok:
        bad.append("%s验签不过:%s" % ("指定公钥 " + pub_file if pub_file else "客户端内置公钥", said))
    return bad


def call(url, data=None, method="GET", ctype="application/json", raw=None, headers=None, timeout=900):
    body = raw
    if body is None and data is not None:
        body = json.dumps(data, ensure_ascii=False).encode()
    req = urllib.request.Request(url, data=body, method=method)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    if body is not None:
        req.add_header("content-type", ctype)
    try:
        with op.open(req, timeout=timeout) as r:
            txt = r.read().decode()
            try:
                return r.status, json.loads(txt)
            except Exception:
                return r.status, txt[:200]
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()[:250]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--exe", required=True)
    ap.add_argument("--notes", required=True, help="更新说明 markdown")
    ap.add_argument("--update-zip", required=True, dest="update_zip",
                    help="程序更新包(只含程序本体,约 40 MB):文件名必须是 %s" % SLIM_UPDATE_NAME)
    ap.add_argument("--title", default="")
    ap.add_argument("--allow-tag-move", action="store_true", dest="allow_tag_move",
                    help="允许把 tag 挪到新提交:仅当**两端都没有引用该 tag 的 release** 时才生效"
                         "(脚本会自己去查,不信人说的话)。有 release 引用就一律拒绝")
    a = ap.parse_args()

    # issue #27:上传名固定是 NAME,签名清单里的资产名也只能是它(update_sign.cjs 现在同样拒签别的名字),
    # 客户端挑资产也按这个精确名 —— 文件名不对时清单与渠道对不上,所有客户端都会拒装,而脚本以前照样返回 0。
    # 所以在读任何文件、碰 git 和网络之前先把它挡下来。
    got_name = os.path.basename(a.exe)
    if got_name != NAME:
        refuse(2, "!! --exe 的文件名必须是 %s,现在是 %s\n"
                  "   上传名、签名清单里的资产名和客户端认的都是这个精确名,别的名字发出去所有客户端都会拒装。\n"
                  "   请用 make-setup-iexpress.py --out build\\%s 重新出包再发。" % (NAME, got_name, NAME))
    got_slim_name = os.path.basename(a.update_zip)
    if got_slim_name != SLIM_UPDATE_NAME:
        refuse(2, "!! --update-zip 的文件名必须是 %s,现在是 %s\n"
                  "   客户端按这个精确名找程序更新包(瘦身包);请用 build_payload.py --update-out build\\%s 生成。" % (SLIM_UPDATE_NAME, got_slim_name, SLIM_UPDATE_NAME))
    try:
        with open(a.exe, "rb") as f:
            blob = f.read()
    except OSError as e:
        refuse(2, "!! 读不到安装包 %s:%s" % (a.exe, e))
    try:
        with open(a.notes, encoding="utf-8") as f:
            notes = f.read().strip()
    except OSError as e:
        refuse(2, "!! 读不到更新说明 %s:%s" % (a.notes, e))
    except UnicodeDecodeError:
        refuse(2, "!! 更新说明 %s 不是 UTF-8 编码:用编辑器「另存为 → UTF-8」重存一份再发" % a.notes)
    # 老客户端在拿不到资产摘要时取发布正文里第一个 64 位十六进制串当 Setup.exe 的 SHA256。
    # 正文只许有脚本末尾追加的那一个(Setup.exe 的);notes 里出现任何 64 位串(哪怕是瘦身包的哈希)直接拒发。
    if HEX_ANY_RE.search(notes):
        refuse(2, "!! 更新说明里出现了 64 位十六进制串(哈希)。\n"
                  "   老客户端会取正文第一个 SHA256 当安装包哈希;正文里只由脚本在末尾追加 Setup.exe 的那一个,\n"
                  "   notes 文件里不许写任何哈希(程序更新包的哈希也不要写)。删掉后重发。")
    try:
        with open(a.update_zip, "rb") as f:
            slim_blob = f.read()
    except OSError as e:
        refuse(2, "!! 读不到程序更新包 %s:%s" % (a.update_zip, e))
    if len(slim_blob) < 2 or slim_blob[:2] != b"PK":
        refuse(2, "!! 程序更新包不是 zip(缺 PK 头):%s" % a.update_zip)
    if not (len(slim_blob) < len(blob)):
        refuse(2, "!! 程序更新包(%d 字节)应小于安装包(%d 字节):它只含程序本体,不是完整安装包" % (len(slim_blob), len(blob)))
    ver = json.load(open(os.path.join(REPO_DIR, "package.json"), encoding="utf-8"))["version"]
    tag = f"v{ver}"
    # 程序更新包与本次发布同源的前置闸(纯 zip 内字符串,还没碰 git / 凭据 / 网络):版本与标签
    try:
        binfo = read_zip_build_info(a.update_zip)
    except ValueError as e:
        refuse(2, "!! " + str(e))
    if norm_ver(binfo.get("version")) != norm_ver(ver) or str(binfo.get("ref") or "") != tag:
        refuse(2, "!! 程序更新包里的 BUILD_INFO 与本次发布对不上:包内 version=%s ref=%s,期望 v%s / %s\n"
                  "   先用 build_payload.py --tag %s 重出载荷与程序更新包再发(别拿旧包凑数)。"
                  % (binfo.get("version"), binfo.get("ref"), ver, tag, tag))
    # Setup.exe 本身的出身核对(K27):以前只核 --update-zip,BUILD_INFO 与版本号都对得上的旧 Setup.exe 配上新瘦身包
    # 也能过全部闸门被当新版本发布。make-setup-iexpress.py 出包时在 exe 旁写 .buildinfo.json(这份 exe 的 sha256/体积、
    # version/ref/commit,以及打进 exe 的 payload.zip 的 sha256);这里要求它和手里这份字节、本次版本、瘦身包都对得上。
    slim_sha = hashlib.sha256(slim_blob).hexdigest().upper()
    try:
        sinfo = read_setup_build_info(a.exe, blob)
    except ValueError as e:
        refuse(2, "!! " + str(e))
    if norm_ver(sinfo.get("version")) != norm_ver(ver) or str(sinfo.get("ref") or "") != tag:
        refuse(2, "!! 安装包的构建信息与本次发布对不上:旁路记录 version=%s ref=%s,期望 v%s / %s\n"
                  "   请用 make-setup-iexpress.py 重新出包再发(别拿旧 Setup.exe 配新版本发布)。"
                  % (sinfo.get("version"), sinfo.get("ref"), ver, tag))
    if str(sinfo.get("commit") or "") != str(binfo.get("commit") or ""):
        refuse(2, "!! 安装包与程序更新包不是同一次构建:Setup.exe 旁路 commit=%s,update-zip BUILD_INFO.commit=%s\n"
                  "   确认两者出自同一个提交(重跑 build_payload.py --update-out 与 make-setup-iexpress.py)再发。"
                  % (str(sinfo.get("commit") or "")[:12], str(binfo.get("commit") or "")[:12]))
    if str(sinfo.get("payloadSha256") or "").lower() != slim_sha.lower():
        refuse(2, "!! 安装包里的载荷与程序更新包不是同一份字节(Setup.exe 旁路 payloadSha256=%s…,update-zip 实算 %s…)\n"
                  "   两者必须由同一次 build_payload.py 产出(payload.zip 与 --update-out 逐字节相同),重新出包再发。"
                  % (str(sinfo.get("payloadSha256") or "")[:12] or "(空)", slim_sha[:12]))
    # 瘦身包约 40 MB,远小于码云单个附件上限:必须整包上传、不分卷;万一超了直接拒发而不是悄悄切 .partN
    if volume_plan(len(slim_blob)):
        refuse(2, "!! 程序更新包 %s 字节超过码云单个附件分卷上限(%s 字节):瘦身包必须整包上传、不分卷,拒绝发布"
                  % (format(len(slim_blob), ","), format(VOLUME_MAX, ",")))
    try:
        extras = repo_extras()
    except ValueError as e:
        refuse(2, "!! 运行环境登记读不到,无法签 slim.extras:%s" % str(e)[:200])
    # 安装包旁路记录里带了随包运行环境登记时一并核对(旧登记出的 Setup.exe 不配新版本发布)
    sextras = sinfo.get("extras") if isinstance(sinfo.get("extras"), dict) else {}
    for k in ("forgeTree", "gitSha256", "engineSha256"):
        sv = str(sextras.get(k) or "").lower()
        if sv and sv != str(extras.get(k) or "").lower():
            refuse(2, "!! 安装包里带的运行环境登记与仓库当前登记对不上:%s Setup.exe 旁路=%s… 仓库=%s…\n"
                      "   安装包可能是旧登记出的包;重新出包再发。" % (k, sv[:12], str(extras.get(k) or "")[:12]))
    # 大小与哈希都从同一份字节里算:发布说明、上传的资产、后面核对清单,说的必须是同一份东西
    size = len(blob)
    sha = hashlib.sha256(blob).hexdigest().upper()
    slim_size = len(slim_blob)
    body = notes + f"\n\n## 校验\n\n- 大小:{size:,} 字节\n- SHA256:`{sha}`\n"
    if len(HEX_ANY_RE.findall(body)) != 1:
        refuse(2, "!! 发布正文里的 64 位十六进制串不是恰好一个(Setup.exe 的 SHA256),拒绝发布")
    title = a.title or f"{tag} 安装包"
    print(f"发布 {tag}  {size:,} 字节  {sha}  程序更新包 {slim_size:,} 字节  {slim_sha}")

    # 1) tag —— issue #11:不再 `tag -f` + `push -f` 重写已发布的 tag。
    #    已装好的客户端按同名 tag 比对内容,tag 被挪动就等于「同一个版本号换了包」,
    #    排查时谁也说不清谁装的是哪一份。出问题时正确做法是换一个新版本号。
    if not resolve_git():
        # 以前会在 git_nocred 里抛 RuntimeError("git 不可用") 带一屏 traceback;原因 resolve_git 已经打印过了,这里只说结论
        refuse(2, "!! 没有 git 就推不了 tag,发不了")
    local_sha = git_nocred(["rev-parse", tag], cwd=REPO_DIR).stdout.strip()
    if not local_sha:
        made = git_nocred(["tag", tag], cwd=REPO_DIR)
        local_sha = git_nocred(["rev-parse", tag], cwd=REPO_DIR).stdout.strip()
    if not local_sha:
        # issue #27:tag 没打成时以前只打印一行「→ 」就接着往下走。push 必然失败,而两端照样去建 release ——
        # GitHub 遇到不存在的 tag_name 会拿默认分支的 HEAD 替它建一个,发出去的包和 tag 指的提交就对不上了。
        refuse(2, "!! 在本地打不出 tag %s:%s" % (tag, last_line(made.stderr) or last_line(made.stdout) or "git 没有输出"))
    # 注解 tag 的 `git rev-parse <tag>` 给的是 tag 对象,不是提交;剥一层到提交再和 BUILD_INFO.commit、
    # 远端 ls-remote 的 peeled 行比较。轻量 tag 剥不动就保留原值。
    peeled = git_nocred(["rev-parse", local_sha + "^{commit}"], cwd=REPO_DIR).stdout.strip()
    if peeled:
        local_sha = peeled
    print(f"  本仓库 {tag} → {local_sha[:7]}")
    # 程序更新包必须出自 tag 指向的那个提交(防止旧载荷/别处构建的包混进来):在 tag 解析(必要时创建)之后、
    # 任何远端 ls-remote / push / 上传 / 签名之前核。
    if str(binfo.get("commit") or "") != local_sha:
        refuse(2, "!! 程序更新包 BUILD_INFO.commit(%s)与本地 tag %s 指向的提交(%s)不一致,拒绝发布\n"
                  "   先确保 tag 指向包含本版本的提交,再用 build_payload.py --tag %s 重出载荷与程序更新包。"
                  % (str(binfo.get("commit") or "")[:12], tag, local_sha[:12], tag))

    def remote_tag_sha(remote):
        # ls-remote 输出是 "<sha>\trefs/tags/<tag>"[annotated 还会多一行 ^{}]:
        # 要取 peeled 行(^{})的提交号来和 local_sha 比;只有轻量 tag 才没有第二行。
        # 码云只按精确 pattern 返回行:必须同时问 refs/tags/<tag> 与 ^{},否则只拿到 tag 对象那一行。
        # 返回 (提交号或空串, 错误说明)。ls-remote 自己失败(网络/认证/退出码非 0)时不能当成「远端没有这个 tag」:
        # 那样会去推 tag 甚至建 release,所以单独把错误带回来给调用方中止/记入 fails。
        try:
            r = git_tls_run(["ls-remote", remote, "refs/tags/" + tag, "refs/tags/" + tag + "^{}"], cwd=REPO_DIR, timeout=180)
        except Exception as e:  # noqa: BLE001
            return "", "ls-remote 异常:%s" % str(e)[:120]
        if r.returncode != 0:
            return "", "ls-remote 失败(退出码 %s):%s" % (r.returncode, last_line(r.stderr) or last_line(r.stdout) or "git 没有输出")
        want = "refs/tags/" + tag
        raw = ""
        peeled = ""
        for line in (r.stdout or "").splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[1] == want + "^{}":
                peeled = parts[0]
            elif len(parts) >= 2 and parts[1] == want and not raw:
                raw = parts[0]
        return peeled or raw, ""

    def release_references_tag(url, headers=None):
        """这个 tag 有没有被 release 引用。
        码云的坑:发行版不存在时返回 HTTP 200 + body "null",所以必须验 body 不是只看状态码。"""
        code, rel = call(url, headers=headers)
        return code == 200 and isinstance(rel, dict) and bool(rel.get("id"))

    def tag_is_free():
        try:
            gh = release_references_tag(
                f"https://api.github.com/repos/{GH[0]}/{GH[1]}/releases/tags/{tag}",
                {"authorization": "token " + cred("github.com"), "user-agent": "neko", "accept": "application/vnd.github+json"})
            gt = release_references_tag(
                f"https://gitee.com/api/v5/repos/{GT[0]}/{GT[1]}/releases/tags/{tag}",
                {"authorization": "token " + cred("gitee.com"), "user-agent": "neko"})
            return (gh or gt), gh, gt
        except Exception as e:
            # 查不动就当作「已被引用」:宁可卡住发布,也不能悄悄挪走别人可能在用的 tag
            return True, "查询异常 " + str(e)[:60], ""

    tag_fails = []
    for remote in ("gitee", "origin"):
        cur, ls_err = remote_tag_sha(remote)
        if ls_err:
            # 远端状态未知:不能当成「远端没有这个 tag」继续推/建 release
            tag_fails.append("%s:%s" % (remote, ls_err))
            print(f"  !! 查不到 {remote} 上的 {tag}:{ls_err};远端状态未知,不继续发布")
            continue
        if cur and cur != local_sha:
            if not a.allow_tag_move:
                print(f"  !! {remote} 上的 {tag} 指向 {cur[:7]},与本地 {local_sha[:7]} 不同 —— 已发布的 tag 不重写。"
                      f"请改 package.json 版本号后重新发布(见 issue #11);确认没人用过可加 --allow-tag-move。")
                raise SystemExit(2)
            # 给了开关也不代表可以挪:必须脚本自己证明两端都没有 release 引用这个 tag
            used, gh_used, gt_used = tag_is_free()
            if used:
                print(f"  !! 已给 --allow-tag-move,但 release 正在引用该 tag(GitHub={gh_used} / Gitee={gt_used}),"
                      f"仍然拒绝挪动。请改用新的版本号。")
                raise SystemExit(2)
            print(f"  ~ 核实两端均无 release 引用 {tag}(GitHub={gh_used} / Gitee={gt_used}),"
                  f"按 --allow-tag-move 挪动 {cur[:7]} → {local_sha[:7]}")
            try:
                r = git_tls_run(["push", "--force", remote, "refs/tags/" + tag], cwd=REPO_DIR, timeout=900)
            except Exception as e:  # noqa: BLE001
                tag_fails.append("%s:tag 强推异常:%s" % (remote, str(e)[:120]))
                print(f"  !! {remote} 上的 {tag} 强推异常:{str(e)[:120]}")
                continue
            print(f"  tag→{remote}(挪动):", (last_line(r.stderr) or last_line(r.stdout) or "(git 没有输出)")[:90])
            if r.returncode != 0:
                tag_fails.append("%s:tag 强推失败(退出码 %s):%s" % (remote, r.returncode, last_line(r.stderr) or last_line(r.stdout) or "git 没有输出"))
                continue
            # 强推成功也要回读确认远端指向 local_sha
            after, after_err = remote_tag_sha(remote)
            if after_err or after != local_sha:
                tag_fails.append("%s:tag 强推后回读不一致(远端=%s 本地=%s%s)" % (remote, (after or "无")[:7], local_sha[:7], (":" + after_err) if after_err else ""))
                continue
            print(f"  tag→{remote}: 已挪到 {local_sha[:7]}(回读确认)")
            continue
        if cur == local_sha:
            print(f"  tag→{remote}: 已在 {cur[:7]},无需重复推送")
            continue
        # 远端还没有这个 tag:普通推送最多 4 次;循环结束后必须检查是否真的成功
        pushed = False
        last_rc = None
        last_msg = ""
        for i in range(4):
            try:
                r = git_tls_run(["push", remote, tag], cwd=REPO_DIR, timeout=900)
            except Exception as e:  # noqa: BLE001
                last_msg = "推送异常:%s" % str(e)[:120]
                print(f"  tag→{remote}: 第 {i + 1} 次{last_msg}")
                if i < 3:
                    time.sleep(8)
                continue
            last_rc = r.returncode
            last_msg = last_line(r.stderr) or last_line(r.stdout) or "(git 没有输出)"
            print(f"  tag→{remote}:", last_msg[:90])
            if r.returncode == 0:
                pushed = True
                break
            if i < 3:
                time.sleep(8)
        if not pushed:
            tag_fails.append("%s:tag 推送 4 次均失败(最后一次退出码 %s):%s" % (remote, last_rc, last_msg[:120]))
            continue
        # 推送后回读远端 tag,确认它真的指向 local_sha(防推到别处/服务端按默认分支建 tag)
        after, after_err = remote_tag_sha(remote)
        if after_err or after != local_sha:
            tag_fails.append("%s:tag 推送后回读不一致(远端=%s 本地=%s%s)" % (remote, (after or "无")[:7], local_sha[:7], (":" + after_err) if after_err else ""))
            continue
        print(f"  tag→{remote}: 已推到 {local_sha[:7]}(回读确认)")

    if tag_fails:
        # tag 没在远端正确就位时绝不建 release:GitHub/Gitee 遇到不存在的 tag 会拿默认分支 HEAD 建 tag,
        # 导致已发布 tag 与构建提交 / BUILD_INFO.commit / 清单 sourceCommit 对不上
        print("\n!! tag 没有在两端正确就位,停止发布(不建 release、不传资产、不签清单):")
        for f in tag_fails:
            print("   - " + f)
        return 1

    # 2) GitHub —— 一端不通绝不能挡另一端:原来 GitHub 一失败就 raise SystemExit,
    #    结果 github.com 周期性抖动的时段里,码云明明能发也被一起卡住。
    def do_github():
        H = {"authorization": "token " + cred("github.com"), "user-agent": "neko", "accept": "application/vnd.github+json"}
        code, rel = call(f"https://api.github.com/repos/{GH[0]}/{GH[1]}/releases/tags/{tag}", headers=H)
        if code == 200 and isinstance(rel, dict) and rel.get("id"):
            rid = rel["id"]
            call(f"https://api.github.com/repos/{GH[0]}/{GH[1]}/releases/{rid}", {"body": body, "name": title}, method="PATCH", headers=H)
            print("  GitHub release 已存在", rid)
        else:
            code, rel = call(f"https://api.github.com/repos/{GH[0]}/{GH[1]}/releases",
                             {"tag_name": tag, "name": title, "body": body, "draft": False, "prerelease": False},
                             method="POST", headers=H)
            print("  GitHub 建 release:", code)
            if code not in (200, 201) or not isinstance(rel, dict) or not rel.get("id"):
                return "建 release 失败 HTTP %s %s" % (code, str(rel)[:160])
            rid = rel["id"]

        def gh_upload_asset(name, data):
            code, assets = call(f"https://api.github.com/repos/{GH[0]}/{GH[1]}/releases/{rid}/assets", headers=H)
            same = [a for a in (assets if isinstance(assets, list) else []) if isinstance(a, dict) and a.get("name") == name]
            # 同名资产不算数:必须是 state == "uploaded" 且 size 与本地文件一致。上传中断留下的 starter / 旧版本留下的
            # 不同字节的同名文件,不删掉就会让重跑以为「已存在」而跳过,发布页上挂着坏包。
            good = [a for a in same if a.get("state") == "uploaded" and a.get("size") == len(data)]
            if good:
                print("  GitHub 资产已存在(state=uploaded,size=%s 字节一致):%s" % (format(len(data), ","), name))
                return ""
            if same:
                print("  GitHub 同名资产 %s 不可用,先删再传:" % name, "; ".join(
                    "id=%s state=%s size=%s" % (a.get("id"), a.get("state"), a.get("size")) for a in same))
                for a in same:
                    dc, dres = call(f"https://api.github.com/repos/{GH[0]}/{GH[1]}/releases/assets/{a.get('id')}",
                                    method="DELETE", headers=H)
                    if dc not in (200, 204):
                        return "删除不可用的同名资产失败 HTTP %s %s" % (dc, str(dres)[:120])
            c, res = call(f"https://uploads.github.com/repos/{GH[0]}/{GH[1]}/releases/{rid}/assets?name={name}", raw=data, method="POST", ctype="application/octet-stream", headers=H, timeout=EXE_UPLOAD_TIMEOUT)
            print("  GitHub 上传 %s:" % name, c, (res or {}).get("size") if isinstance(res, dict) else str(res)[:80])
            if c not in (200, 201):
                return "资产 %s 上传失败 HTTP %s %s" % (name, c, str(res)[:160])
            if not isinstance(res, dict) or res.get("state") != "uploaded" or res.get("size") != len(data):
                return "资产 %s 上传后核对未通过 HTTP %s %s" % (name, c, str(res)[:160])
            return ""

        # 顺序:先两资产(Setup.exe 整包、程序更新包),签名清单最后传(do_manifest 里做)
        err = gh_upload_asset(NAME, blob)
        if err:
            return err
        return gh_upload_asset(SLIM_UPDATE_NAME, slim_blob)

    fails = []
    # K26:重试成功就是成功 —— 只在重试全部用尽后把最终失败记进 fails(以前每次失败都 append,
    # 后面重试成功了也不移除,结果把已经补齐的发布误报成「未全部完成」并 return 1)
    err = ""
    for attempt in range(1, 7):
        try:
            err = do_github()
        except Exception as e:
            err = "异常 %s" % str(e)[:150]
        if not err:
            break
        print("  GitHub 第 %d 次没成功:%s" % (attempt, err))
        if attempt < 6:
            time.sleep(min(45, 6 * attempt))
    if err:
        fails.append("github:%s" % err)
        print("  ! GitHub 最终未发布,继续发码云(事后重跑本脚本会补上 GitHub)")

    # 3) Gitee(同样不让它因一次抖动就中断;附件名必须是精确名,安装器插件按精确名回退)
    # issue #11:token 不再拼进 URL —— URL 会进代理日志/服务端访问日志/Shell 历史。
    # 先按请求头鉴权;只有码云明确拒绝(401/403)才退回查询参数老办法,并把这件事打印出来。
    tok = cred("gitee.com")

    def gitee(path, data=None, method="GET", raw=None, ctype="application/json"):
        # token 一律走 Authorization 头,**绝不拼进 URL**(issue #11):查询串会进访问日志、代理日志、
        # 以及任何「把报错 URL 贴到群里」的截图;而带 body 的请求在 401/403 时也不能重试第二条 URL,
        # 否则一次认证失败就等于把 token 抄送两份。以前那个「退回查询参数」的兜底已删——
        # 实测码云认 `Authorization: token …`(check_release_state.py 一直这么用)。
        url = f"https://gitee.com/api/v5/repos/{GT[0]}/{GT[1]}/{path}"
        code, res = call(url, data=data, method=method, raw=raw, ctype=ctype,
                         headers={"authorization": "token " + tok})
        if code in (401, 403):
            print("  !! 码云拒绝了这个 token(HTTP %s)。请检查凭据助手里的 gitee 密码或仓库权限;"
                  "本脚本不会改用 URL 查询串重试。" % code)
        return code, res

    def do_gitee():
        code, rel = gitee(f"releases/tags/{tag}")
        # 坑:发行版不存在时,码云返回 HTTP 200 + body "null",不能只判状态码
        if code == 200 and isinstance(rel, dict) and rel.get("id"):
            gid = rel["id"]
            gitee(f"releases/{gid}", {"tag_name": tag, "name": title, "body": body, "prerelease": False}, method="PATCH")
            print("  Gitee 发行版已存在", gid)
        else:
            code, rel = gitee("releases", {"tag_name": tag, "name": title, "body": body,
                                           "target_commitish": local_sha, "prerelease": False}, method="POST")
            print("  Gitee 建发行版:", code)
            if code not in (200, 201) or not isinstance(rel, dict) or not rel.get("id"):
                return "建发行版失败 HTTP %s %s" % (code, str(rel)[:160])
            gid = rel["id"]
        code, att = gitee(f"releases/{gid}/attach_files")
        have = [x for x in (att if isinstance(att, list) else []) if isinstance(x, dict)]
        # 码云单个附件上限 100 MB(2026-12-06 实测:HTTP 400「文件大小已超出限制:100 MB」)。
        # 装得下(每卷上限 release_tls.VOLUME_MAX 以内)就传整包;v1.2.89 起的安装包装不下,按字节顺序切成几卷传(.part1、.part2 …),
        # 切法只有 release_tls.volume_plan 一处。客户端下齐后拼回整包,再拿签名清单里的 SHA256 核对拼出来的整包;
        # 整包传了也只会被码云拒掉,所以不白传那一遍。
        plan = volume_plan(len(blob))
        if plan:
            # 先把这个整包名下的旧卷清掉(重跑时上一次留下的):多一卷、少一卷,客户端都拼不出清单签的那份整包
            for x in have:
                if volume_no(x.get("name"), NAME):
                    gitee(f"releases/{gid}/attach_files/{x['id']}", method="DELETE")
            print("  Gitee 附件:安装包 %s 字节,超过码云单个附件上限(%d MB),分 %d 卷上传(每卷不超过 %d MB)" % (
                format(len(blob), ","), GITEE_ATTACHMENT_MAX // (1024 * 1024), len(plan), VOLUME_MAX // (1024 * 1024)))
            for no, off, ln in plan:
                vname = volume_name(NAME, no)
                # 变量名别叫 body:那是外层「发布说明正文」的名字,在这里一赋值它就成了局部变量,上面建发行版那几行会读不到
                form, form_type = multipart(tok, vname, blob[off:off + ln])
                c, res = gitee(f"releases/{gid}/attach_files", raw=form, method="POST", ctype=form_type)
                print("  Gitee 上传 %s(%s 字节):" % (vname, format(ln, ",")), c)
                if c not in (200, 201):
                    return "分卷 %s 上传失败 HTTP %s %s" % (vname, c, str(res)[:160])
        else:
            if any(x.get("name") == NAME for x in have):
                print("  Gitee 附件已存在(先删后传)")
                for x in have:
                    if x.get("name") == NAME:
                        gitee(f"releases/{gid}/attach_files/{x['id']}", method="DELETE")
            form, form_type = multipart(tok, NAME, blob)
            c, res = gitee(f"releases/{gid}/attach_files", raw=form, method="POST", ctype=form_type)
            print("  Gitee 上传:", c, str(res)[:90])
            if c not in (200, 201):
                return "附件上传失败 HTTP %s %s" % (c, str(res)[:160])
        # v1.2.94:程序更新包(瘦身包)在分卷与整包两种布局下都整包上传(约 40 MB,远小于码云单个附件上限,不分卷)。
        # 先清掉同名旧附件和可能的 SLIM_NAME.partN 残留(瘦身包必须是整包;旧的坏分卷会让发布页出现同名别件)。
        for x in have:
            if x.get("name") == SLIM_UPDATE_NAME or volume_no(x.get("name"), SLIM_UPDATE_NAME):
                gitee(f"releases/{gid}/attach_files/{x['id']}", method="DELETE")
        form, form_type = multipart(tok, SLIM_UPDATE_NAME, slim_blob)
        c, res = gitee(f"releases/{gid}/attach_files", raw=form, method="POST", ctype=form_type)
        print("  Gitee 上传 %s(%s 字节):" % (SLIM_UPDATE_NAME, format(len(slim_blob), ",")), c, str(res)[:80])
        if c not in (200, 201):
            return "程序更新包上传失败 HTTP %s %s" % (c, str(res)[:160])
        return ""

    # 同 K26:只在 4 次重试全部失败后记入 fails;重试成功不残留旧错误
    err = ""
    for attempt in range(1, 5):
        try:
            err = do_gitee()
        except Exception as e:
            err = "异常 %s" % str(e)[:150]
        if not err:
            break
        print("  Gitee 第 %d 次没成功:%s" % (attempt, err))
        if attempt < 4:
            time.sleep(min(30, 5 * attempt))
    if err:
        fails.append("gitee:%s" % err)

    # 4) 签名清单(issue #12)——客户端的自更新信任根。
    #    私钥只在这台发布机上(%USERPROFILE%\.neko-workshop\update-sign-ed25519),仓库里没有;
    #    客户端用内置公钥验签,验不过就不自动安装。清单没发出去 = 单渠道场景下用户只能手动装,
    #    所以这一步失败要显式报出来,不能悄悄跳过。
    #    签完还要过 manifest_problems()(issue #27):内容对得上手里这份 exe、客户端内置公钥验得过,才上传。
    MANIFEST_NAME = "N.E.K.O.PluginWorkshop-Manifest.json"

    def do_manifest():
        node = resolve_node()
        if not node:
            return "找不到 node,无法签清单(设 NODE_BIN)"
        mpath = os.path.join(REPO_DIR, "build", MANIFEST_NAME)
        r = subprocess.run([node, os.path.join(REPO_DIR, "workbench", "update_sign.cjs"), "sign",
                            "--exe", a.exe, "--update-zip", a.update_zip, "--version", tag, "--commit", local_sha,
                            "--forge-tree", extras["forgeTree"], "--git-sha256", extras["gitSha256"],
                            "--engine-sha256", extras["engineSha256"], "--out", mpath],
                           capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=REPO_DIR)
        print("  签清单:", (r.stdout or "").strip().replace("\n", " | ")[:220] or (r.stderr or "").strip()[:200])
        if r.returncode != 0:
            return "签清单失败:" + " ".join((r.stderr or r.stdout or "").split())[:300]
        if not os.path.isfile(mpath):
            return "签清单退出码 0,却没有写出清单文件:" + mpath
        # issue #27:签完不等于签对。上传前把清单内容与手里这份 exe、程序更新包逐项对一遍,
        # 再用客户端内置公钥独立验一遍签(不信 update_sign.cjs 单方面的退出码);任何一条不过都不传。
        bad = manifest_problems(mpath, blob, tag, slim_blob=slim_blob, extras=extras)
        if bad:
            return "清单核对不过,没有上传:" + "; ".join(bad)
        with open(mpath, "rb") as f:
            mblob = f.read()
        errs = []
        # GitHub:作为 release 资产(签名清单最后传,放在两个资产之后)
        H = {"authorization": "token " + cred("github.com"), "user-agent": "neko", "accept": "application/vnd.github+json"}
        code, rel = call(f"https://api.github.com/repos/{GH[0]}/{GH[1]}/releases/tags/{tag}", headers=H)
        rid = (rel or {}).get("id") if isinstance(rel, dict) else None
        if not rid:
            errs.append("GitHub 取不到 release id")
        else:
            code, assets = call(f"https://api.github.com/repos/{GH[0]}/{GH[1]}/releases/{rid}/assets", headers=H)
            for x in (assets if isinstance(assets, list) else []):
                if x.get("name") == MANIFEST_NAME:
                    call("https://api.github.com" + x.get("url", "").split("api.github.com")[-1], method="DELETE", headers=H)
            c, res = call(f"https://uploads.github.com/repos/{GH[0]}/{GH[1]}/releases/{rid}/assets?name={MANIFEST_NAME}",
                          raw=mblob, method="POST", ctype="application/json", headers=H)
            print("  GitHub 清单上传:", c)
            if c not in (200, 201):
                errs.append("GitHub 清单上传 HTTP %s %s" % (c, str(res)[:120]))
            elif isinstance(res, dict) and ((res.get("state") not in (None, "uploaded")) or (res.get("size") not in (None, len(mblob)))):
                errs.append("GitHub 清单上传后核对不一致 HTTP %s state=%s size=%s" % (c, res.get("state"), res.get("size")))
            else:
                # 回读资产列表确认清单真的挂上去了、体积一致
                code, assets2 = call(f"https://api.github.com/repos/{GH[0]}/{GH[1]}/releases/{rid}/assets", headers=H)
                row = next((x for x in (assets2 if isinstance(assets2, list) else []) if isinstance(x, dict) and x.get("name") == MANIFEST_NAME), None)
                if not row or (row.get("size") is not None and row.get("size") != len(mblob)) or row.get("state") not in (None, "uploaded"):
                    errs.append("GitHub 清单回读不一致:%s" % (str(row)[:120] if row else "找不到 " + MANIFEST_NAME))
        # 码云:作为附件。发行版上是分卷时改用「分卷清单」的名字:老客户端(v1.2.89 及以前)会把 .partN 当候选,
        # GitHub 那份清单取不到时会拿第一卷去核码云这份标准名的清单,核不上就整体拒装 ——
        # 所以带分卷的发行版上不能留标准名的清单(两份内容一字不差,只是文件名不同;为什么见 release_tls.VOLUMES_MANIFEST_NAME)
        gname = VOLUMES_MANIFEST_NAME if volume_plan(len(blob)) else MANIFEST_NAME
        code, rel = gitee(f"releases/tags/{tag}")
        gid = (rel or {}).get("id") if isinstance(rel, dict) else None
        if not gid:
            errs.append("码云取不到发行版 id")
        else:
            code, att = gitee(f"releases/{gid}/attach_files")
            for x in (att if isinstance(att, list) else []):
                if x.get("name") in (MANIFEST_NAME, VOLUMES_MANIFEST_NAME):
                    gitee(f"releases/{gid}/attach_files/{x['id']}", method="DELETE")
            mb, mtype = multipart(tok, gname, mblob, ctype="application/json")
            c, res = gitee(f"releases/{gid}/attach_files", raw=mb, method="POST", ctype=mtype)
            print("  码云清单上传(%s):" % gname, c, str(res)[:80])
            if c not in (200, 201):
                errs.append("码云清单上传 HTTP %s %s" % (c, str(res)[:120]))
            else:
                code, att2 = gitee(f"releases/{gid}/attach_files")
                hits = [x for x in (att2 if isinstance(att2, list) else []) if isinstance(x, dict) and x.get("name") == gname]
                if not hits:
                    errs.append("码云清单回读找不到 %s" % gname)
                else:
                    sz = hits[-1].get("size")
                    if isinstance(sz, int) and sz not in (0, len(mblob)):
                        errs.append("码云清单回读体积不一致:%s ≠ %d" % (sz, len(mblob)))
        return "; ".join(errs)

    try:
        err = do_manifest()
    except Exception as e:
        err = "异常 %s" % str(e)[:150]
    if err:
        fails.append("manifest:" + err)
        print("  ! 签名清单没发全:" + err)

    if fails:
        # 去重:同一端只保留最终失败(重试成功的旧错误在 append 前就被排除了)
        uniq = []
        for f in fails:
            if f not in uniq:
                uniq.append(f)
        print("\n!! 发布未全部完成:%s" % "; ".join(uniq))
        print("   两端都是「已存在就改、缺附件就传」的幂等写法,重跑本脚本即可补齐。")
        return 1
    print("\n双端发布完成:%s(%s 字节;程序更新包 %s 字节)" % (tag, format(size, ","), format(slim_size, ",")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
