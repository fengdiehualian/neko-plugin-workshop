"""发布链路的 TLS 口径(issue #11)。

以前为了绕本机 schannel 的「吊销服务器脱机」(0x80092013),直接把证书校验整段关掉
(`ssl.CERT_NONE` + git `http.sslVerify=false`),而这些请求**都带着 GitHub/码云的 token**。
中间人于是可以顺手把 token 拿走 —— 拿到 token 就等于拿到自更新的发布渠道,
和 #6 的更新完整性是同一件事的两端,所以不能继续这么干。

现在的口径:
- 默认**开启**证书校验,CA 优先用 certifi(有就用,没有退回系统默认);
- git 只关掉「吊销检查」这一项(`http.schannelCheckRevoke=false`),证书链照常校验 —— 这正是本机原来报错的原因;
- 真出问题时用环境变量显式降级,并且**每次都把风险打印出来**,不静默放行:
    NEKO_INSECURE_TLS=1  →  Python 侧 CERT_NONE(会明确警告 token 有泄露风险)
    NEKO_INSECURE_GIT=1  →  git 侧 sslVerify=false

`git_proxy_args()` 顺带把「不走失效代理」这件事集中在一处,别再各脚本自己拼一遍。

发布后的签名清单核对(issue #27)也放在这里共用:manifest_claims() 取清单里被签的声明,
verify_manifest() 用客户端内置公钥验签 —— publish_release.py 上传前、check_release_state.py 回读后各调一次。
码云分卷的切法(v1.2.90 起)也只在这里定义一份:publish_release.py 照它切、check_release_state.py 照它核,
两处各写一遍的话,「第几卷该多长」迟早对不上。
"""
import base64
import json
import os
import re
import shutil
import ssl
import subprocess
import sys

_warned = {"py": False, "git": False}


def _ca_bundle():
    try:
        import certifi  # 有就用它(系统根证书不全的机器上靠它)
        return certifi.where()
    except Exception:
        return os.environ.get("SSL_CERT_FILE") or ""


def insecure_py():
    return os.environ.get("NEKO_INSECURE_TLS", "") in ("1", "true", "yes")


def insecure_git():
    return os.environ.get("NEKO_INSECURE_GIT", "") in ("1", "true", "yes")


def make_context(verbose=True):
    """默认安全:校验域名与证书链。只有显式设了 NEKO_INSECURE_TLS 才降级,且一定打印警告。"""
    if insecure_py():
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        if verbose and not _warned["py"]:
            _warned["py"] = True
            print("!! NEKO_INSECURE_TLS=1:已关闭证书校验,而请求携带 GitHub/码云 token——"
                  "公网/代理环境下有凭据泄露风险,只在确认链路可信时这么用", file=sys.stderr)
        return ctx
    ctx = ssl.create_default_context(cafile=_ca_bundle() or None)
    return ctx


def find_ca_bundle():
    """按可靠性顺序找一个 CA bundle,给 git 的 openssl 后端用。"""
    p = os.environ.get("NEKO_CA_BUNDLE") or ""
    if p and os.path.isfile(p):
        return p
    home = os.path.expanduser("~")
    for cand in (
        os.path.join(home, "dev", "tools", "PortableGit", "1.3.0",
                     "mingw64", "etc", "ssl", "certs", "ca-bundle.crt"),
        os.path.join(home, ".workbuddy", "binaries", "PortableGit", "versions", "1.3.0",
                     "mingw64", "etc", "ssl", "certs", "ca-bundle.crt"),
        r"C:\Program Files\Git\mingw64\etc\ssl\certs\ca-bundle.crt",
    ):
        if os.path.isfile(cand):
            return cand
    try:
        import certifi
        p = certifi.where()
        if os.path.isfile(p):
            return p
    except Exception:
        pass
    return ""


def git_tls_args(verbose=True):
    """给 git 的 -c 参数:**保持证书校验**。

    实测本机(PortableGit 2.55.windows.3,schannel 后端)的网络够不到吊销服务器,
    一律报 CRYPT_E_REVOCATION_OFFLINE(0x80092013);而 `http.schannelCheckRevoke=false`
    在这个构建上不生效(照样报同一个错)。以前的做法是顺手 sslVerify=false —— 可这些请求带着
    GitHub/码云的 token,等于把凭据在不可验证的线路上发出去。
    正解是换 OpenSSL 后端 + CA bundle(证书链照常校验,OpenSSL 默认不做 CRL 拉取),
    实测双端在完整校验下都能通。找不到 CA bundle 才退回系统默认,仍不关校验。
    """
    args = ["-c", "http.proxy=", "-c", "http.sslVerify=true"]
    if insecure_git():
        if not _warned["git"]:
            _warned["git"] = True
            print("!! NEKO_INSECURE_GIT=1:git 证书校验被关闭,而 push 会带上凭据——只在完全可信的网络里这么用", file=sys.stderr)
        return args + ["-c", "http.sslVerify=false"]
    ca = find_ca_bundle()
    if ca:
        args += ["-c", "http.sslBackend=openssl", "-c", "http.sslCAInfo=" + ca]
        if verbose and not _warned["git"]:
            _warned["git"] = True
            print("   git TLS:OpenSSL 后端 + CA bundle(证书照常校验):" + ca, file=sys.stderr)
    elif verbose and not _warned["git"]:
        _warned["git"] = True
        print("   git TLS:没找到 CA bundle,沿用系统默认校验(若报 0x80092013,设 NEKO_CA_BUNDLE)", file=sys.stderr)
    return args


_GIT_CACHE = {}


def resolve_git():
    """找 git 可执行文件:PATH → $GIT_BIN → 本机 PortableGit 已知位置。
    issue #13 说「工具脚本里写死本机路径」——写死本身不是问题,散在各脚本里、
    换台机器直接 FileNotFoundError 才是问题;收敛到这一处并且允许环境变量覆盖。"""
    if _GIT_CACHE.get("p"):
        return _GIT_CACHE["p"]
    p = shutil.which("git") or os.environ.get("GIT_BIN") or ""
    if not p:
        home = os.path.expanduser("~")
        for cand in (
            os.path.join(home, "dev", "tools", "PortableGit", "1.3.0", "cmd", "git.exe"),
            os.path.join(home, ".workbuddy", "binaries", "PortableGit", "versions", "1.3.0", "cmd", "git.exe"),
            r"C:\Program Files\Git\cmd\git.exe",
            r"C:\Program Files (x86)\Git\cmd\git.exe",
        ):
            if os.path.isfile(cand):
                p = cand
                break
    _GIT_CACHE["p"] = p
    if not p:
        print("!! 找不到 git(设 GIT_BIN 或把 git 加进 PATH)", file=sys.stderr)
    return p


def run_git(args, cwd=None, env=None, **kw):
    exe = resolve_git()
    if not exe:
        raise RuntimeError("git 不可用")
    return subprocess.run([exe, *git_tls_args(), *args], cwd=cwd or os.getcwd(),
                          env=env or os.environ, capture_output=True, text=True, encoding="latin1", **kw)


def git_nocred(args, cwd=None, **kw):
    """不带 TLS 参数的 git 调用(本地操作:archive/tag/rev-parse),走 PATH 兜底。"""
    exe = resolve_git()
    if not exe:
        raise RuntimeError("git 不可用")
    return subprocess.run([exe, *args], cwd=cwd or os.getcwd(),
                          capture_output=True, text=True, encoding="latin1", **kw)


def resolve_node():
    """找 node:PATH → $NODE_BIN → 本机 dev\\tools\\node24。发布链路要调 node 签清单(issue #12),
    这里同样只做一处集中解析,别在各脚本里各写一遍绝对路径(issue #13)。"""
    p = os.environ.get("NODE_BIN") or shutil.which("node") or ""
    if p and os.path.isfile(p):
        return p
    home = os.path.expanduser("~")
    for cand in (
        os.path.join(home, "dev", "tools", "node24", "node-v24.14.0-win-x64", "node.exe"),
        os.path.join(home, "dev", "tools", "node24", "node-v24.11.0-win-x64", "node.exe"),
        r"C:\Program Files\nodejs\node.exe",
    ):
        if os.path.isfile(cand):
            return cand
    return ""


def cred(host, cwd=None):
    """从 git 的凭据库里取 token——三个发布脚本各写一份的日子结束了(issue #13:去重复、去写死)。
    凭据只在这里取一次,不回显、不写日志。"""
    exe = resolve_git()
    if not exe:
        return ""
    p = subprocess.run([exe, "credential", "fill"], input="protocol=https\nhost=%s\n\n" % host,
                       capture_output=True, text=True, encoding="latin1", cwd=cwd or os.getcwd(), timeout=120)
    for line in (p.stdout or "").splitlines():
        if line.startswith("password="):
            return line.split("=", 1)[1].strip()
    return ""


def manifest_claims(blob):
    """从签名清单文件里取出被签的那份声明:{version, asset, size, sha256, publishedAt, sourceCommit}。

    只解不验。验签不在这里做:ed25519 不在标准库里,唯一的实现是 workbench/update_sign.cjs verify
    (与客户端 wb-agent-lib.mjs verifyUpdateManifest 同一套口径),Python 这边手抄一份只会多一处会对不上的地方。"""
    doc = json.loads(blob.decode("utf-8"))
    return json.loads(base64.b64decode(doc["payload"]).decode("utf-8"))


def verify_manifest(mpath, repo_dir, pub_file=""):
    """用**客户端内置公钥**验签一份清单文件(issue #27),返回 (是否通过, 一句说明)。

    默认的验签钥匙是 wb-agent-lib.mjs 里的 UPDATE_TRUST.pubkey —— 客户端认的就是它,不是发布机本地的 .pub
    (拿本地 .pub 自验,换过钥匙忘了改内置公钥时照样过,而清单发出去所有客户端都拒签)。
    pub_file 只有单测(临时钥匙)和换钥匙演练才给;发布核对不要给。
    找不到 node 也算不通过:验不了不等于没问题。"""
    node = resolve_node()
    if not node:
        return False, "找不到 node,没法验签(设 NODE_BIN)"
    cmd = [node, os.path.join(repo_dir, "workbench", "update_sign.cjs"), "verify", "--manifest", mpath]
    if pub_file:
        cmd += ["--pub", pub_file]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           cwd=repo_dir, timeout=120)
    except Exception as e:
        return False, "验签进程没跑完:%s" % str(e)[:120]
    said = " ".join(((r.stderr or "") + " " + (r.stdout or "")).split())
    return r.returncode == 0, said[:300] or ("退出码 %s,没有输出" % r.returncode)


def curl_no_revoke():
    """排查用的 curl 参数(与 git 同口径:吊销脱机不该变成整段不校验)"""
    return ["--ssl-no-revoke"] if os.name == "nt" else []


# ---------- 码云分卷(v1.2.90 起) ----------
# 码云单个附件有上限(100 MB;2026-12-06 实测 HTTP 400「文件大小已超出限制:100 MB」),v1.2.89 起的安装包放不进去。
# publish_release.py 把 Setup.exe 按字节顺序切成几卷传上去,名字是「整包名.part1」「.part2」…(安装器插件认的就是这个写法);
# 客户端(wb-agent-lib.mjs volumeSet)下齐后原样拼回整包,再拿签名清单里的 SHA256 核对拼出来的整包。
# 每卷不超过 VOLUME_MAX:码云说的「100 MB」没写明是 100×1024² 还是 100×10⁶ 字节,95 MiB 在两种算法下都留了余量。
VOLUME_MAX = 95 * 1024 * 1024
# 码云那个上限本身,只用于说法与判定(「安装包超过码云上限」);实际上传按 VOLUME_MAX 分卷
GITEE_ATTACHMENT_MAX = 100 * 1024 * 1024
# 码云发行版上带着分卷时,签名清单改用这个名字(内容与标准名的那份一字不差,名字与客户端 UPDATE_TRUST.volumeManifestAsset 是同一个)。
# v1.2.89 及以前的客户端会把 .partN 当候选,拿第一卷去核标准名的清单,核不上就判「清单不可信」—— 连 GitHub 通道一起拒掉。
# 它平时先核 GitHub 那份、验过就不再看码云这份,要到「GitHub 的清单取不到」时才会撞上,而那种网络下正是码云该顶用的时候。
# 老客户端不认这个新名字,有分卷的发行版上就不会出这件事。所以同一个码云发行版上分卷与标准名的清单不能并存。
VOLUMES_MANIFEST_NAME = "N.E.K.O.PluginWorkshop-Manifest-volumes.json"
# 程序更新包(「瘦身包」,v1.2.94 起):只含程序本体(与 Setup.exe 内嵌的 payload.zip 逐字节相同,约 41 MB),
# 给已经装好运行时/引擎/语料/便携 git 的新客户端在工坊里更新用,不走 Setup.exe 外壳、也不改用户机器上的那些部分。
# 名字是硬约束:不能命中已发布老客户端挑绿色包的 /payload|setup|workshop/i,也不能命中平台正则
# /linux|darwin|macos|arm64|aarch64/i —— 否则老客户端会选中它,再拿清单里 Setup.exe 的资产名去核,整体拒装。
# 与客户端 wb-agent-lib.mjs 的 UPDATE_TRUST.slimAsset / update_sign.cjs / publish_release.py / check_release_state.py 是同一个名字。
SLIM_UPDATE_NAME = "N.E.K.O.Workbench-Update.zip"


def volume_plan(total, vmax=None):
    """把 total 字节切成几卷,返回 [(卷号, 起始字节, 字节数)];装得下(不超过 vmax)时返回 []。
    卷数取 ⌈整包 / 卷上限⌉,再按这个卷数均分:只有最后一卷短一点(不会出现一卷顶着上限、其余全是零头)。"""
    vmax = VOLUME_MAX if vmax is None else vmax
    if total <= vmax:
        return []
    n = -(-total // vmax)
    per = -(-total // n)
    return [(i + 1, off, min(per, total - off)) for i, off in enumerate(range(0, total, per))]


def volume_name(name, no):
    """第 no 卷的文件名:整包名.partN(客户端与安装器插件认的都是这个写法,不带前导零)"""
    return "%s.part%d" % (name, no)


def volume_no(name, base):
    """name 是 base 的第几卷(从 1 起);不是它的卷返回 0。"""
    m = re.fullmatch(re.escape(base) + r"\.part(\d+)", str(name or ""))
    return int(m.group(1)) if m else 0
