"""发布收尾核对:两端 latest 是否都指到目标 tag、资产名/体积/SHA 是否与本地 exe 一致,签名清单是否闭环。

用途是拿「闭环证据」,而不是相信脚本自己打印的成功:GitHub 抖动时常见 release 建了但资产没传,
或码云附件名被改成带后缀(安装器插件按精确名回退,名字错就等于没有)。
v1.2.90 起安装包超过码云单个附件的上限(100 MB)时,码云那一端放的是分卷(.part1、.part2 …):这里核三件事 ——
卷名与卷数和切法(release_tls.volume_plan)对得上;每卷下回来就是本地 exe 的对应一段,拼起来正好是整包;
带分卷的发行版上只有「分卷清单」、没有标准名的清单(老客户端拿第一卷去核标准名的清单会整体拒装)。
装得下的安装包照旧核码云上的整包。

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
# 验签公钥文件:留空 = 客户端内置公钥(正式核对唯一该用的)。只有单测拿临时钥匙签清单时才替换它。
PUB_FILE = ""
# issue #11:这里以前用 ssl._create_unverified_context(),而请求带着 token。
# 现在与 publish_release.py 保持同一个口径:默认照常校验证书,要降级必须显式设环境变量并打印警告。
sys.path.insert(0, os.path.join(ROOT, "workbench"))
from release_tls import cred as _cred, make_context, manifest_claims, verify_manifest  # noqa: E402
# 码云分卷(v1.2.90 起):切法、卷名、上限都只在 release_tls 定义一份 —— publish_release.py 照它切,这里照它核
from release_tls import volume_plan, volume_name, volume_no, VOLUMES_MANIFEST_NAME, SLIM_UPDATE_NAME  # noqa: E402
# 程序更新包(瘦身包,v1.2.94 起)的精确名:与客户端 UPDATE_TRUST.slimAsset、publish_release.py 是同一个
SLIM_NAME = SLIM_UPDATE_NAME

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


def fetch_bytes(url, limit=1 << 20, what="一份清单"):
    """把一份小文件(签名清单、安装包的一卷)整个下回来,返回 (字节, 错误说明)。

    与 hash_url 同一套口径(不走代理、照常校验证书),区别只是要正文而不是哈希。
    超过 limit 就当不对劲:调用方给的上限就是「这份文件最多该有多大」(清单只有几百字节,下回来 1MB 说明这个地址给的不是清单)。"""
    if not url:
        return b"", "接口没给下载地址"
    req = urllib.request.Request(url, headers={"user-agent": "neko"})
    try:
        with OPENER.open(req, timeout=60) as r:
            blob = r.read(limit + 1)
    except Exception as e:
        return b"", "下载失败:%s" % str(e)[:140]
    if len(blob) > limit:
        return b"", "下回来超过 %s 字节,不是%s" % (format(limit, ","), what)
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


def check_manifest(label, rows, ev, expect, local_size, local_sha, name=MANIFEST_NAME, forbidden=()):
    """一端的签名清单闭环(issue #27),返回不过的条数;每一条不过都单独占一行。

    rows 是这一端全部资产/附件条目;ev 是核对 exe 时攒下的证据 {"sha": [(出处, SHA256)], "size": [(出处, 字节数)]}。
    查的顺序就是客户端认它的顺序:找得到 → 下得回来 → 验得过(客户端内置公钥)→ 说的就是这份 exe。
    name 是客户端在这一端找清单用的精确名(码云带分卷的发行版上是「分卷清单」那个名字);
    forbidden 是这一端不许出现的清单名(码云带分卷时不许有标准名的那份:老客户端会因此整体拒装)。"""
    names = [x.get("name") for x in rows]
    fails = 0
    clash = sorted({str(n) for n in names if n in forbidden})
    if clash:
        fails += line("清单与分卷并存", False, "码云发行版上有分卷,却还放着 %s:GitHub 那份清单取不到时,v1.2.89 及以前的客户端会拿第一卷去核它、核不上就整体拒装,删掉它" % clash)
    found = [x for x in rows if x.get("name") == name]
    if len(found) != 1:
        # 名字相近但不是精确名的(比如手滑传成了 Manifest.json)顺带点出来:客户端只认精确名,差一个字符就等于没有
        alike = [n for n in names if n and n != name and "manifest" in str(n).lower()]
        return fails + line("清单精确名", False, "命中 %d 个 / 全部名 %s(客户端按 %s 这个精确名找)%s"
                            % (len(found), names[:4] or "无", name,
                               ";有名字相近但不是精确名的 %s" % alike if alike else ""))
    # 下载地址与客户端同一个取法:码云的附件条目偶尔只给 url(客户端 resolveReleaseSources 也是 browser_download_url 退到 url)
    blob, err = fetch_bytes(found[0].get("browser_download_url") or found[0].get("url") or "")
    if err:
        return fails + line("清单下载", False, "%s:%s" % (name, err))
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
        return fails + line("清单验签", False, said)
    try:
        m = manifest_claims(blob)
    except Exception as e:
        return fails + line("清单内容", False, "清单正文解不出来:%s" % str(e)[:100])
    ev["claims"] = m
    # 用 += 接着前面的条数:上面「清单与分卷并存」记下的失败不能在这里被盖掉
    fails += line("清单验签", True, "%s验得过" % (("指定公钥 " + PUB_FILE + " ") if PUB_FILE else "客户端内置公钥"))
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


def check_volumes(rows, plan, blob, no_asset, ev):
    """码云上的安装包是分卷时(v1.2.90 起)核这一组分卷,返回不过的条数。

    rows 是码云这一端全部附件;plan 是 release_tls.volume_plan(按本地 exe 的字节数切出来的卷表),blob 是本地 exe 的字节。
    三件事:卷名与卷数和切法对得上;接口报了各卷字节数就逐卷比;每卷下回来就是本地 exe 的对应一段 —— 拼起来正好是整包,
    拼回来那份整包的 SHA256 / 字节数写进 ev,留给清单那两条用。"""
    want = [volume_name(NAME, no) for no, _off, _ln in plan]
    got = sorted((x for x in rows if volume_no(x.get("name"), NAME)), key=lambda x: volume_no(x.get("name"), NAME))
    names = [x.get("name") for x in got]
    span = lambda ns: "%d 卷(.part1–.part%d)" % (len(ns), len(ns)) if ns else "0 卷"
    if names != want:
        return line("分卷齐全", False, "码云上 %s %s,应为 %s %s" % (span(names), names, span(want), want))
    fails = line("分卷齐全", True, "%s %s,与切法一致" % (span(names), names))
    sizes = [x.get("size") for x in got]
    if all(isinstance(s, int) and not isinstance(s, bool) and s > 0 for s in sizes):
        ev["size"].append(("接口分卷合计", sum(sizes)))
        fails += line("分卷体积", sizes == [ln for _no, _off, ln in plan], "接口报的各卷字节数 %s" % sizes)
    else:
        print("  · 分卷体积          接口没报各卷字节数,以下回实测为准")
    if no_asset:
        print("  · 分卷本体          --no-asset:没有下回核对")
        return fails
    merged = hashlib.sha256()
    n = 0
    bad = []
    for x, (_no, off, ln) in zip(got, plan):
        piece, err = fetch_bytes(x.get("browser_download_url") or x.get("url") or "", ln, "安装包的一卷")
        mine = blob[off:off + ln]
        if err:
            bad.append("%s:%s" % (x.get("name"), err))
        elif len(piece) != ln:
            bad.append("%s 下回 %s 字节,应为 %s 字节" % (x.get("name"), format(len(piece), ","), format(ln, ",")))
        elif piece != mine:
            bad.append("%s 与本地 exe 的第 %s–%s 字节不一致(下回 SHA256 %s…,本地 %s…)" % (
                x.get("name"), format(off, ","), format(off + ln - 1, ","),
                hashlib.sha256(piece).hexdigest()[:16].upper(), hashlib.sha256(mine).hexdigest()[:16].upper()))
        else:
            merged.update(piece)
            n += ln
    if bad:
        return fails + line("分卷本体", False, "; ".join(bad)[:230])
    ev["sha"].insert(0, ("分卷下回实算", merged.hexdigest().upper()))
    ev["size"].insert(0, ("分卷下回合计", n))
    return fails + line("分卷本体", True, "%d 卷逐卷下回,与本地 exe 的对应段落逐字节一致;拼回 %s 字节 %s…" % (
        len(got), format(n, ","), merged.hexdigest()[:16].upper()))


def check_slim(rows, ev, no_asset, local_slim_size, local_slim_sha):
    """一端的程序更新包(瘦身包,v1.2.94 起)闭环,返回不过的条数。

    旧版本发布(清单没有 slim 项、这一端也没有瘦身包/瘦身分卷)直接返回 0,不产生任何输出;
    否则核:没有瘦身分卷;精确名恰好一个;签名清单里的 slim 项形状合法(资产名/哈希/体积/extras 三项 64 位十六进制);
    slim.sha256 / slim.size 与证据(接口 digest/size、下回实算、本地基准 --update-zip)逐项一致。
    一处可比的证据都没有(如 --no-asset 且没给本地基准、码云接口不给摘要)记「无从核对」并算失败,不静默放过。"""
    claims = ev.get("claims") if isinstance(ev, dict) else None
    slim_claim = claims.get("slim") if isinstance(claims, dict) else None
    found = [x for x in rows if x.get("name") == SLIM_NAME]
    parts = [x.get("name") for x in rows if volume_no(x.get("name"), SLIM_NAME)]
    if slim_claim is None and not found and not parts:
        return 0
    fails = 0
    if parts:
        fails += line("瘦身包分卷", False, "出现了瘦身包分卷 %s:程序更新包必须整包上传、不分卷" % parts)
    if len(found) != 1:
        fails += line("瘦身包精确名", False, "命中 %d 个 / 全部名 %s(客户端按 %s 这个精确名找)" % (
            len(found), [x.get("name") for x in rows][:6], SLIM_NAME))
    else:
        fails += line("瘦身包精确名", True, "附件/资产 %s" % SLIM_NAME)
    if slim_claim is None:
        fails += line("清单 slim 项", False, "这一端有 %s,但签名清单里没有 slim 项(客户端不会用它,也说明发布不完整)" % SLIM_NAME)
        return fails
    if not isinstance(slim_claim, dict):
        return fails + line("清单 slim 结构", False, "slim 项不是一个对象")
    ex = slim_claim.get("extras") if isinstance(slim_claim.get("extras"), dict) else {}
    hexes_ok = all(re.fullmatch(r"[0-9a-fA-F]{64}", str(ex.get(k) or "")) for k in ("forgeTree", "gitSha256", "engineSha256"))
    shape_ok = (str(slim_claim.get("asset") or "") == SLIM_NAME
                and isinstance(slim_claim.get("sha256"), str) and re.fullmatch(r"[0-9a-fA-F]{64}", slim_claim.get("sha256"))
                and isinstance(slim_claim.get("size"), int) and not isinstance(slim_claim.get("size"), bool) and slim_claim.get("size") > 0
                and hexes_ok)
    fails += line("清单 slim 资产名", str(slim_claim.get("asset") or "") == SLIM_NAME,
                  "清单写的是 %s(客户端只认 %s)" % (slim_claim.get("asset") or "(空)", SLIM_NAME))
    fails += line("清单 slim 结构", shape_ok,
                  "sha256/体积/extras(forgeTree、gitSha256、engineSha256)%s" % ("齐全" if shape_ok else "不合法"))
    ev_slim = {"sha": [], "size": []}
    if len(found) == 1:
        ev_slim["sha"], ev_slim["size"] = api_evidence(found[0])
        url = found[0].get("browser_download_url") or found[0].get("url") or ""
        if not no_asset:
            got_sha, got_n, herr = hash_url(url)
            if herr or not got_n:
                fails += line("瘦身包本体核对", False, herr or "下载到的内容是空的")
            else:
                ev_slim["sha"].insert(0, ("下回实算", got_sha))
                ev_slim["size"].insert(0, ("下回字节数", got_n))
    if local_slim_size:
        ev_slim["sha"].append(("本地瘦身包", local_slim_sha))
        ev_slim["size"].append(("本地瘦身包", local_slim_size))

    def show_size(v):
        return (format(v, ",") if isinstance(v, int) and not isinstance(v, bool) else repr(v)) + " 字节"
    fails += agree("瘦身包 SHA256", str(slim_claim.get("sha256") or "").lower(), ev_slim["sha"],
                   lambda v: str(v)[:16].upper() + "…", "这一端没下回瘦身包、接口没给摘要、也没给本地 --update-zip 基准")
    fails += agree("瘦身包体积", slim_claim.get("size"), ev_slim["size"], show_size,
                   "这一端没下回瘦身包、接口没报体积、也没给本地 --update-zip 基准")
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
    ap.add_argument("--update-zip", default=os.path.join(ROOT, "build", SLIM_NAME), dest="update_zip",
                    help="本地程序更新包基准(默认 build/%s;不存在时只靠下回/接口摘要核对)" % SLIM_NAME)
    ap.add_argument("--no-asset", action="store_true", dest="no_asset",
                    help="只比元数据,不把 71MB 资产下回来算哈希(默认会算);签名清单很小,仍然会下回来验签")
    a = ap.parse_args()
    ver = json.load(open(os.path.join(ROOT, "package.json"), encoding="utf-8"))["version"]
    expect = a.expect or ("v%s" % ver)
    local_size = os.path.getsize(a.exe) if os.path.isfile(a.exe) else 0
    local_sha = sha_of(a.exe) if local_size else ""
    local_slim_size = os.path.getsize(a.update_zip) if a.update_zip and os.path.isfile(a.update_zip) else 0
    local_slim_sha = sha_of(a.update_zip) if local_slim_size else ""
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
        fails += check_slim(rows, ev, a.no_asset, local_slim_size, local_slim_sha)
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
        # v1.2.90 起:安装包超过分卷上限时码云上放的是分卷(.part1、.part2 …),不是整包。本地没有 exe 时(local_size 为 0)
        # 切不出卷表,就按码云上有没有分卷来看
        plan = volume_plan(local_size) if local_size else []
        vols = [x for x in rows if volume_no(x.get("name"), NAME)]
        ev = {"sha": [], "size": []}
        if vols or plan:
            if exact:
                fails += line("附件精确名", False, "码云上整包 %s 与分卷并存,只能留一样(客户端优先用整包)" % NAME)
            if not local_size:
                fails += line("分卷本体", False, "本地没有 exe 可比(用 --exe 指到本地安装包)")
            else:
                with open(a.exe, "rb") as f:
                    fails += check_volumes(rows, plan, f.read(), a.no_asset, ev)
        elif len(exact) == 1:
            fails += line("附件精确名", True, "附件 %s" % (atts[:5] or "无"))
        else:
            fails += line("附件精确名", False, "附件 %s" % (atts[:5] or "无"))
        # issue #27:附件列表非空但没有同名 exe 时(比如只有清单传上去了),以前这里直接取 [0] 抛 IndexError,
        # 「附件精确名」那条失败之后脚本就崩了,后面什么都看不到。找不到就按缺失处理:失败上面已经记了,这里跳过下回与比对。
        one = next(iter(exact), None)
        if one is not None and not vols:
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
        # 带分卷的发行版:客户端找的是「分卷清单」那个名字;标准名的清单不许在(老客户端会整体拒装)
        fails += check_manifest("Gitee", rows, ev, expect, local_size, local_sha,
                                name=VOLUMES_MANIFEST_NAME if vols else MANIFEST_NAME,
                                forbidden=(MANIFEST_NAME,) if vols else ())
        fails += check_slim(rows, ev, a.no_asset, local_slim_size, local_slim_sha)
        body = j.get("body") or ""
        m = re.search(r"SHA256:`([0-9a-fA-F]{64})`", body)
        if local_sha:
            fails += line("说明里的 SHA256", bool(m) and m.group(1).upper() == local_sha, (m.group(1)[:16] + "…") if m else "正文没有校验段")

    print("\n本地基准:%s %s 字节 SHA256 %s" % (NAME, format(local_size, ","), local_sha[:24] + "…" if local_sha else "(无)"))
    print("本地基准:%s %s 字节 SHA256 %s" % (SLIM_NAME, format(local_slim_size, ","),
                                          local_slim_sha[:24] + "…" if local_slim_sha else "(无,可用 --update-zip 指定)"))
    print("结论:", "双端与本地一致" if not fails else "有 %d 项不一致,必须补" % fails)
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
