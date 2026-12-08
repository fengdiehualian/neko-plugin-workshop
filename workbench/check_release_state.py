"""发布收尾核对:两端 latest 是否都指到目标 tag、资产名/体积/SHA 是否与本地 exe 一致,签名清单是否闭环。

用途是拿「闭环证据」,而不是相信脚本自己打印的成功:GitHub 抖动时常见 release 建了但资产没传,
或码云附件名被改成带后缀(安装器插件按精确名回退,名字错就等于没有)。
v1.2.89 起安装包超过码云单个附件的上限(100 MB),码云那一端按设计没有安装包:本地安装包超过这个上限时,
码云缺它不算不一致(只记一行说明),清单和正文照核;其余情况缺安装包照旧报失败。

签名清单(issue #27)也在这里核:它是自更新的信任根,以前却不在核对范围里。两端各查四件事:
  ① 找得到 —— 资产/附件里得有一个叫 N.E.K.O.PluginWorkshop-Manifest.json 的(客户端按这个精确名找,不叫 Manifest.json);
  ② 下得回来;
  ③ 验得过 —— 用**客户端内置公钥**验签(wb-agent-lib.mjs 的 UPDATE_TRUST.pubkey),不是发布机本地的 .pub;
  ④ 说得对 —— 清单里的 sha256 / 体积就是这一端那份 exe 的(有本地 exe 时也等于本地的),
     资产名、版本也得是客户端认的那两个;这几样任何一样对不上,客户端都按「清单不可信」直接拒装。
用法:python -I workbench/check_release_state.py [--expect v1.2.63]
任何一条不过都退出码 1,并单独占一行写明是哪一条、对不上的是哪一处。
验签要调 node(workbench/update_sign.cjs verify):PATH 上没有就设 NODE_BIN;找不到 node 按「验不过」处理,不放行。
"""
import argparse
import hashlib
import json
import os
import re
import ssl
import subprocess
import sys
import tempfile
import unicodedata
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GH = ("fengdiehualian", "neko-plugin-workshop")
GT = ("maple-butterfly-flower-love", "neko-plugin-workshop")
NAME = "N.E.K.O.PluginWorkshop-Setup.exe"
# 签名清单的资产名:与客户端 wb-agent-lib.mjs 的 UPDATE_TRUST.manifestAsset、publish_release.py 的上传名是同一个
MANIFEST_NAME = "N.E.K.O.PluginWorkshop-Manifest.json"
# 码云单个附件的上限,与 publish_release.py 是同一个数:v1.2.89 起安装包超过它,publish_release.py 就不往码云传,
# 那一端没有安装包是设计如此(只在 GitHub),这里不算不一致;清单与正文照核
GITEE_ATTACHMENT_MAX = 100 * 1024 * 1024
# 验签公钥文件:留空 = 客户端内置公钥(正式核对唯一该用的)。只有单测拿临时钥匙签清单时才替换它。
PUB_FILE = ""
# issue #11:这里以前用 ssl._create_unverified_context(),而请求带着 token。
# 现在与 publish_release.py 同一个口径:默认照常校验证书,要降级必须显式设环境变量并打印警告。
sys.path.insert(0, os.path.join(ROOT, "workbench"))
from release_tls import cred as _cred, make_context, manifest_claims, verify_manifest  # noqa: E402

CTX = make_context()
# urllib 在 Windows 上除环境变量外还会读注册表里的系统代理(加速器/已死掉的本地代理都会留在那里),
# 结果直连能通的 api.github.com / gitee.com 会变成 10061「目标计算机积极拒绝」。
# 与 publish_release.py 保持同一口径:显式不走代理。
OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=CTX))


def hash_url(url, headers=None):
    """把资产真正下回来算 SHA256:正文里那行哈希只是自我声明,
    资产被换掉时它对不上才有意义(issue #11:以前只比正文,等于没核资产)。

    注意:不要用响应头里的 content-length 当「应有大小」——GitHub 的 browser_download_url
    会 302 到 objects.githubusercontent.com,那一跳的头与 release API 报的 size 不同源,
    实测会误报「字节数与声明不符」。这里只如实回报实际收到的字节数,由调用方与本地 exe 比对。
    """
    h = hashlib.sha256()
    n = 0
    req = urllib.request.Request(url, headers=headers or {"user-agent": "neko"})
    try:
        with OPENER.open(req, timeout=1800) as r:
            while True:
                chunk = r.read(1024 * 1024)
                if not chunk:
                    break
                n += len(chunk)
                h.update(chunk)
    except Exception as e:
        return "", 0, "下载失败:%s" % str(e)[:140]
    if n == 0:
        return "", 0, "下载到的内容是空的"
    return h.hexdigest().upper(), n, ""


def fetch_bytes(url, limit=1 << 20):
    """把一份小文件(签名清单)整个下回来,返回 (字节, 错误说明)。

    与 hash_url 同一套口径(不走代理、照常校验证书),区别只是要正文而不是哈希。
    超过 limit 就当不对劲:清单只有几百字节,下回来 1MB 说明这个地址给的不是清单。"""
    if not url:
        return b"", "接口没给下载地址"
    req = urllib.request.Request(url, headers={"user-agent": "neko"})
    try:
        with OPENER.open(req, timeout=60) as r:
            blob = r.read(limit + 1)
    except Exception as e:
        return b"", "下载失败:%s" % str(e)[:140]
    if len(blob) > limit:
        return b"", "下回来超过 %d 字节,不像一份清单" % limit
    if not blob:
        return b"", "下载到的内容是空的"
    return blob, ""


def cred(host):
    return _cred(host, cwd=ROOT)


def get(url, headers=None):
    req = urllib.request.Request(url, headers=headers or {"user-agent": "neko"})
    try:
        with OPENER.open(req, timeout=45) as r:
            body = r.read().decode("utf-8", "replace")
    except Exception as e:
        return None, "请求失败:%s" % str(e)[:120]
    try:
        return json.loads(body or "null"), ""
    except Exception as e:
        return None, "解析失败:%s %s" % (e, body[:80])


def sha_of(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest().upper()


def line(tag, ok, detail):
    # 按显示宽度对齐(汉字占两格):只按字符数补空格的话,中文标签会比英文标签右移一截,一列列看下来很费劲
    width = sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in tag)
    print("%s %s%s %s" % ("✓" if ok else "✗", tag, " " * max(1, 27 - width), detail))
    return 0 if ok else 1


def api_evidence(asset):
    """接口自己报的摘要与体积,返回 ([(出处, SHA256)], [(出处, 字节数)])。
    GitHub 的资产带 size + digest;码云附件的 size 常是 null、没有 digest —— 没有就不算证据。"""
    sha, size = [], []
    dig = str(asset.get("digest") or "").lower()
    if re.fullmatch(r"sha256:[0-9a-f]{64}", dig):
        sha.append(("接口 digest", dig.split(":", 1)[1].upper()))
    sz = asset.get("size")
    if isinstance(sz, int) and not isinstance(sz, bool) and sz > 0:
        size.append(("接口 size", sz))
    return sha, size


def no_v(v):
    """版本号去掉开头的 v 再比(客户端 verifyUpdateManifest 也是这么比的)。"""
    return re.sub(r"^v", "", str(v or ""), flags=re.I)


def agree(tag, want, items, show, none):
    """「清单里的一个值」对几处证据:全对是一行「值 = 甲 = 乙」;有不对的逐处标 ≠,算一条失败;
    一处可比的都没有就明说「无从核对」(none 说明为什么)—— 不悄悄跳过,也不算通过。items 是 [(出处, 实际值)]。"""
    if not items:
        return line(tag, False, "无从核对:清单写 %s,而%s" % (show(want), none))
    bad = [src for src, got in items if str(got).lower() != str(want).lower()]
    if not bad:
        return line(tag, True, "%s = %s" % (show(want), " = ".join(src for src, _ in items)))
    return line(tag, False, "清单 %s; " % show(want) +
                "  ".join("%s %s %s" % (src, "≠" if src in bad else "=", show(got)) for src, got in items))


def check_manifest(label, rows, ev, expect, local_size, local_sha):
    """一端的签名清单闭环(issue #27),返回不过的条数;每一条不过都单独占一行。

    rows 是这一端全部资产/附件条目;ev 是核对 exe 时攒下的证据 {"sha": [(出处, SHA256)], "size": [(出处, 字节数)]}。
    查的顺序就是客户端认它的顺序:找得到 → 下得回来 → 验得过(客户端内置公钥)→ 说的就是这份 exe。"""
    names = [x.get("name") for x in rows]
    found = [x for x in rows if x.get("name") == MANIFEST_NAME]
    if len(found) != 1:
        # 名字相近但不是精确名的(比如手滑传成了 Manifest.json)顺带点出来:客户端只认精确名,差一个字符就等于没有
        alike = [n for n in names if n and n != MANIFEST_NAME and "manifest" in str(n).lower()]
        return line("清单精确名", False, "命中 %d 个 / 全部名 %s(客户端按 %s 这个精确名找)%s"
                    % (len(found), names[:4] or "无", MANIFEST_NAME,
                       ";有名字相近但不是精确名的 %s" % alike if alike else ""))
    # 下载地址与客户端同一个取法:码云的附件条目偶尔只给 url(客户端 resolveReleaseSources 也是 browser_download_url 退到 url)
    blob, err = fetch_bytes(found[0].get("browser_download_url") or found[0].get("url") or "")
    if err:
        return line("清单下载", False, "%s:%s" % (MANIFEST_NAME, err))
    fd, mpath = tempfile.mkstemp(prefix="neko_manifest_", suffix=".json")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(blob)
        ok, said = verify_manifest(mpath, ROOT, PUB_FILE)
    finally:
        try:
            os.unlink(mpath)
        except OSError:
            pass
    if not ok:
        return line("清单验签", False, said)
    try:
        m = manifest_claims(blob)
    except Exception as e:
        return line("清单内容", False, "清单正文解不出来:%s" % str(e)[:100])
    fails = line("清单验签", True, "%s验得过" % (("指定公钥 " + PUB_FILE + " ") if PUB_FILE else "客户端内置公钥"))
    fails += line("清单资产名", str(m.get("asset") or "") == NAME,
                  "清单写的是 %s(客户端只认 %s)" % (m.get("asset") or "(空)", NAME))
    fails += line("清单版本", no_v(m.get("version")) == no_v(expect),
                  "清单写的是 %s,latest 是 %s" % (m.get("version") or "(空)", expect))

    def show_size(v):
        return (format(v, ",") if isinstance(v, int) and not isinstance(v, bool) else repr(v)) + " 字节"
    items = list(ev["sha"]) + ([("本地 exe", local_sha)] if local_sha else [])
    fails += agree("清单 SHA256", str(m.get("sha256") or "").lower(), items,
                   lambda v: str(v)[:16].upper() + "…", "这一端的 exe 没下回、接口没给摘要、本地也没有 exe 可比")
    items = list(ev["size"]) + ([("本地 exe", local_size)] if local_size else [])
    fails += agree("清单体积", m.get("size"), items, show_size, "这一端的 exe 没下回、接口没报体积、本地也没有 exe 可比")
    return fails


def main():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--expect", default="")
    ap.add_argument("--exe", default=os.path.join(ROOT, "build", NAME))
    ap.add_argument("--no-asset", action="store_true", dest="no_asset",
                    help="只比元数据,不把 71MB 资产下回来算哈希(默认会算);签名清单很小,仍然会下回来验签")
    a = ap.parse_args()
    ver = json.load(open(os.path.join(ROOT, "package.json"), encoding="utf-8"))["version"]
    expect = a.expect or ("v%s" % ver)
    local_size = os.path.getsize(a.exe) if os.path.isfile(a.exe) else 0
    local_sha = sha_of(a.exe) if local_size else ""
    fails = 0

    print("== GitHub ==")
    j, err = get(f"https://api.github.com/repos/{GH[0]}/{GH[1]}/releases/latest",
                 {"user-agent": "neko", "authorization": "token " + cred("github.com")})
    if not isinstance(j, dict):
        print("  取不到 latest:", err)
        fails += 1
    else:
        tag = j.get("tag_name", "")
        fails += line("latest tag", tag == expect, "%s(期望 %s)" % (tag, expect))
        rows = [x for x in (j.get("assets") or []) if isinstance(x, dict)]
        assets = [x for x in rows if x.get("name") == NAME]
        fails += line("资产精确名", len(assets) == 1, "命中 %d 个 / 全部名 %s" % (len(assets), [x.get("name") for x in rows][:4]))
        # 核对 exe 时攒下的证据,留给后面比清单用(issue #27)
        ev = {"sha": [], "size": []}
        if assets:
            sz = assets[0].get("size") or 0
            ev["sha"], ev["size"] = api_evidence(assets[0])
            fails += line("资产体积", sz == local_size if local_size else True, "%s 字节%s" % (format(sz, ","), "" if local_size else "(本地无 exe 可比)"))
            # 正文里的哈希只是自我声明;真要看渠道有没有被换包,得把资产本身下回来算。
            # 但 GitHub 的 CDN 在有些网络里就是够不着(v1.2.65 发布当晚两次超时,而推送阶段也连断 3 次):
            # 够不着时退一步用**接口自带的 digest**(GitHub 对已存储字节算的 SHA-256)印证,
            # 并明确标注这是元数据级证据,不是逐字节回读 —— 既不假装通过,也不把网络问题报成"包被换"。
            if not a.no_asset:
                dig = str(assets[0].get("digest") or "").lower()
                gh_sha, gh_n, herr = hash_url(assets[0].get("browser_download_url") or "")
                if not herr and gh_n:
                    ok = (gh_n == local_size if local_size else True) and (not local_sha or gh_sha == local_sha)
                    fails += line("资产本体 SHA256", ok and bool(local_sha),
                                  "下回 %s 字节 %s…%s" % (format(gh_n, ","), gh_sha[:16],
                                                          "" if not dig else "(接口 digest=%s)" % dig[:22]))
                    ev["sha"].insert(0, ("下回实算", gh_sha))
                    ev["size"].insert(0, ("下回字节数", gh_n))
                else:
                    want = "sha256:" + (local_sha or "").lower()
                    has = dig.startswith("sha256:")
                    print("  · 资产下载核对      够不着(%s)→ 改用接口 digest 印证,属元数据级证据" % herr)
                    fails += line("资产接口 digest", has and bool(want != "sha256:") and dig == want,
                                  "接口 %s / 本地 %s" % (dig[:22] or "(无 digest)", (local_sha or "?")[:22] + "…"))
        fails += check_manifest("GitHub", rows, ev, expect, local_size, local_sha)
        body = j.get("body") or ""
        m = re.search(r"SHA256:`([0-9a-fA-F]{64})`", body)
        if local_sha:
            fails += line("说明里的 SHA256", bool(m) and m.group(1).upper() == local_sha, (m.group(1)[:16] + "…") if m else "正文没有校验段")

    print("== Gitee ==")
    tok = cred("gitee.com")
    # issue #11:token 不再拼进 URL(会进日志),改走请求头
    GT_H = {"user-agent": "neko", "authorization": "token " + tok}
    j, err = get(f"https://gitee.com/api/v5/repos/{GT[0]}/{GT[1]}/releases/latest", GT_H)
    if not isinstance(j, dict):
        print("  取不到 latest:", err)
        fails += 1
    else:
        tag = (j.get("tag") or j.get("tag_name") or "")
        fails += line("latest tag", tag == expect, "%s(期望 %s)" % (tag, expect))
        att_list = j.get("attach_files")
        if att_list is None and j.get("id"):
            # 码云的 latest 接口不内联附件列表,要按发行版 id 单查(否则会被误判成「没附件」)
            j2, _e2 = get(f"https://gitee.com/api/v5/repos/{GT[0]}/{GT[1]}/releases/{j['id']}/attach_files", GT_H)
            att_list = j2 if isinstance(j2, list) else []
        rows = [x for x in (att_list or []) if isinstance(x, dict)]
        atts = [x.get("name") for x in rows]
        exact = [x for x in rows if x.get("name") == NAME]
        if len(exact) == 1:
            fails += line("附件精确名", True, "附件 %s" % (atts[:5] or "无"))
        elif local_size > GITEE_ATTACHMENT_MAX:
            # v1.2.89 起安装包超过码云单个附件的上限:publish_release.py 不往码云传,码云没有它是设计如此,不算失败;
            # 安装包本身的字节级证据看 GitHub 那一侧和发布后的下载回核对。本地没有 exe(local_size 为 0)时仍按缺失报
            print("  · 附件精确名      安装包 %s 字节,超过码云单个附件上限(%d MB),按设计只在 GitHub;码云附件 %s" % (
                format(local_size, ","), GITEE_ATTACHMENT_MAX // (1024 * 1024), atts[:5] or "无"))
        else:
            fails += line("附件精确名", False, "附件 %s" % (atts[:5] or "无"))
        # issue #27:附件列表非空但没有同名 exe 时(比如只有清单传上去了),以前这里直接取 [0] 抛 IndexError,
        # 「附件精确名」那条失败之后脚本就崩了,后面什么都看不到。找不到就按缺失处理:失败上面已经记了,这里跳过下回与比对。
        one = next(iter(exact), None)
        ev = {"sha": [], "size": []}
        if one is not None:
            ev["sha"], ev["size"] = api_evidence(one)
            if not a.no_asset:
                gh_sha, gh_n, herr = hash_url(one.get("browser_download_url") or "")
                if herr or gh_n == 0:
                    fails += line("附件本体核对", False, herr)
                else:
                    ok = (gh_n == local_size if local_size else True) and (not local_sha or gh_sha == local_sha)
                    fails += line("附件本体 SHA256", ok and bool(local_sha),
                                  "下回 %s 字节 %s…" % (format(gh_n, ","), gh_sha[:16]))
                    ev["sha"].insert(0, ("下回实算", gh_sha))
                    ev["size"].insert(0, ("下回字节数", gh_n))
        fails += check_manifest("Gitee", rows, ev, expect, local_size, local_sha)
        body = j.get("body") or ""
        m = re.search(r"SHA256:`([0-9a-fA-F]{64})`", body)
        if local_sha:
            fails += line("说明里的 SHA256", bool(m) and m.group(1).upper() == local_sha, (m.group(1)[:16] + "…") if m else "正文没有校验段")

    print("\n本地基准:%s %s 字节 SHA256 %s" % (NAME, format(local_size, ","), local_sha[:24] + "…" if local_sha else "(无)"))
    print("结论:", "双端与本地一致" if not fails else "有 %d 项不一致,必须补" % fails)
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
