# -*- coding: utf-8 -*-
"""sandbox.py `run` 的试运行保护（guard）回归：先扫描确认，再 dry_load / 导入插件。

覆盖：
- guard 排在 dry_load 之前；confirm_required（exit 20）之前不导入/执行插件顶层代码（marker 文件不存在）；
- 带 --yes 时 guard skip 之后才 dry_load，真装载执行插件顶层代码写出 marker；
- 能力扫描失败（mock scan_capabilities 返回 (None, err)）绝不当成无风险：不带 --yes 退 20 且不 dry_load/start；
  带 --yes 保留 scanned:false 警示后再继续，guard 事件里不出现 ok / 「未发现」；
- 宿主 status=partial / unavailable / 缺失同样按扫描未完成处理（scanned=false），绝不发 guard ok；
- 盲区（vendor/ 与非 .py 文件）写进 guard 事件 data（路径 / 标签 / 计数 / 截断上限），run 事件 data 也带；
- 宿主真实条目形状（blind_spot_files {file,count,types,high_risk}、not_analyzed {type,file,line,reason}
  及 {reason,file:null,omitted:N}）：omitted 计入截断前总数并置 truncated，原因/省略数保留在 notes。
"""
import argparse
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import venv

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SANDBOX_PATH = os.path.join(ROOT, "skills", "neko-plugin-sandbox", "scripts", "sandbox.py")

TOML = ('[plugin]\n'
        'id = "demo_plugin"\n'
        'version = "1.0.0"\n'
        'entry = "plugin.plugins.demo_plugin:DemoPlugin"\n'
        'author = "t"\n'
        'name = "n"\n'
        'description = "d"\n'
        '\n[plugin_runtime]\n'
        'auto_start = true\n')

SRC = """from plugin.sdk.plugin import NekoPluginBase, neko_plugin, llm_tool


@neko_plugin
class DemoPlugin(NekoPluginBase):
    async def on_load(self):
        return 1

    @llm_tool(name='t')
    async def t(self):
        return 2
"""

# 假上游：只实现 dry_load 真装载要调的 _import_plugin_module（与 test_dry_load.py 同一规矩）
FAKE_HOST = (
    "import importlib.util, os, sys\n\n\n"
    "def _import_plugin_module(module_path, config_path, logger, *, source_only=False):\n"
    "    parts = [x for x in str(module_path).split('.') if x]\n"
    "    if parts[:1] == ['plugin']:\n"
    "        parts = parts[1:]\n"
    "    directory = os.path.dirname(str(config_path))\n"
    "    if len(parts) < 2 or parts[0] != 'plugins' or parts[1] != os.path.basename(directory):\n"
    "        if source_only:\n"
    "            raise ValueError('Source-only plugin module must match its source directory')\n"
    "        import importlib as _il\n"
    "        return _il.import_module(module_path)\n"
    "    name = 'forge_probe_' + parts[1]\n"
    "    spec = importlib.util.spec_from_file_location(\n"
    "        name, os.path.join(directory, '__init__.py'), submodule_search_locations=[directory])\n"
    "    mod = importlib.util.module_from_spec(spec)\n"
    "    sys.modules[name] = mod\n"
    "    spec.loader.exec_module(mod)\n"
    "    return mod\n")

FAKE_SDK = ("class NekoPluginBase(object):\n    pass\n\n\n"
            "def neko_plugin(cls=None, **k):\n"
            "    return cls if cls is not None else (lambda c: c)\n\n\n"
            "def plugin_entry(*a, **k):\n    return lambda c: c\n\n\n"
            "def llm_tool(*a, **k):\n    return lambda f: f\n")


@pytest.fixture(scope="module")
def sandbox():
    name = "forge_sandbox_guard"
    spec = importlib.util.spec_from_file_location(name, SANDBOX_PATH)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    io.open(path, "w", encoding="utf-8", newline="\n").write(text)


def _make_root(tmp_path, marker):
    """最小假上游 + 假插件（顶层写 marker）+ 最小 venv（让 dry_load 走 real-import 真执行顶层代码）。"""
    root = tmp_path / "root"
    repo = root / "repo"
    plugin_dir = repo / "plugin" / "plugins" / "demo_plugin"
    _write(str(repo / "plugin" / "user_plugin_server.py"), "")
    _write(str(repo / "plugin" / "__init__.py"), "")
    _write(str(repo / "plugin" / "sdk" / "__init__.py"), "")
    _write(str(repo / "plugin" / "sdk" / "plugin" / "__init__.py"), FAKE_SDK)
    _write(str(repo / "plugin" / "core" / "__init__.py"), "")
    _write(str(repo / "plugin" / "core" / "host.py"), FAKE_HOST)
    _write(str(plugin_dir / "plugin.toml"), TOML)
    top = ("from pathlib import Path\n"
           "Path(%r).write_text('imported', encoding='utf-8')\n\n" % str(marker))
    _write(str(plugin_dir / "__init__.py"), top + SRC)
    venv.EnvBuilder(with_pip=False, symlinks=(os.name != "nt")).create(str(root / ".venv"))
    return root, repo, plugin_dir


def _args(root, yes):
    return argparse.Namespace(
        root=str(root), plugin="demo_plugin", entry="hello", json=True,
        args_json=None, args_parsed={}, timeout=5.0, port=43117, python=None,
        start_timeout=1.0, plugin_startup_timeout=10.0, no_isolate_home=False,
        yes=yes, keep=False, keep_days=7.0)


def _report(risky=True, blind_spot_files=None, not_analyzed=None, files_analyzed=3,
            status="completed", warnings=None):
    perms = {}
    if risky:
        perms["system.fs:write"] = {"declared": "require",
                                    "findings": [{"file": "__init__.py", "line": 1}]}
    return {"status": status, "permissions": perms,
            "warnings": list(warnings or []),
            "blind_spot_files": list(blind_spot_files or []),
            "not_analyzed": list(not_analyzed or []),
            "files_analyzed": files_analyzed}


class _SpySubprocess:
    """只拦 install 那步的 `import fastapi, uvicorn`（forge-venv 没装 fastapi/uvicorn），其余照跑。"""

    def __init__(self, real, on_dry_load=None):
        self._real = real
        self._on_dry_load = on_dry_load

    def __getattr__(self, name):
        return getattr(self._real, name)

    def run(self, cmd, *a, **kw):
        if isinstance(cmd, (list, tuple)):
            if any("import fastapi, uvicorn" in str(x) for x in cmd):
                return self._real.CompletedProcess(cmd, 0, b"", b"")
            if any(str(x).endswith("dry_load.py") for x in cmd) and self._on_dry_load:
                self._on_dry_load()
        return self._real.run(cmd, *a, **kw)


def _success_http(**kw):
    return {"exit": 0, "attribution": None, "reason": "succeeded",
            "http": {"create": 200, "get": 200, "export": 200, "cancel": None},
            "record": {"run_id": "run-guard-1", "status": "succeeded"},
            "items": [], "detail": "", "canceled": False}


def _stub_after_dry_load(sandbox, monkeypatch, root, start_calls):
    def fake_ensure(*a, **kw):
        start_calls.append(1)
        return 43117, str(root / "logs" / "fake.log"), True

    monkeypatch.setattr(sandbox, "_ensure_server", fake_ensure)
    monkeypatch.setattr(sandbox, "_plugin_state", lambda *a, **k: "running")
    monkeypatch.setattr(sandbox, "run_over_http", _success_http)


def _run_cmd(sandbox, args):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = sandbox.cmd_run(args)
    evs = [json.loads(ln) for ln in buf.getvalue().splitlines() if ln.strip()]
    return rc, evs


def test_确认前不导入插件_带yes后dry_load才执行顶层代码(sandbox, tmp_path, monkeypatch):
    marker = tmp_path / "marker.txt"
    root, _repo, _plugin_dir = _make_root(tmp_path, marker)
    report = _report(risky=True, blind_spot_files=["vendor/lib/a.py"],
                     not_analyzed=["assets/logo.png"], files_analyzed=5)
    seen = {"scan": [], "dry": [], "start": []}

    def fake_scan(*a, **kw):
        seen["scan"].append(marker.exists())
        return report, None

    monkeypatch.setattr(sandbox, "scan_capabilities", fake_scan)
    monkeypatch.setattr(sandbox, "subprocess",
                        _SpySubprocess(subprocess, lambda: seen["dry"].append(marker.exists())))
    _stub_after_dry_load(sandbox, monkeypatch, root, seen["start"])

    # 不带 --yes：guard confirm_required + run confirm_required(20)，确认前不 dry_load / 不导入插件
    rc, evs = _run_cmd(sandbox, _args(root, yes=False))
    assert rc == 20, evs
    assert [e["step"] for e in evs] == ["doctor", "prepare", "install", "guard", "run"]
    assert not marker.exists(), "确认之前插件顶层代码被导入了"
    assert seen["dry"] == [] and seen["start"] == []
    assert seen["scan"] == [False]
    guard = evs[3]
    assert guard["step"] == "guard" and guard["status"] == "confirm_required"
    gd = guard["data"]
    assert gd["risks"] == ["写盘"] and gd["scanned"] is True and gd["scan_error"] is None
    assert gd["files_analyzed"] == 5
    assert [x["path"] for x in gd["blind_spot_files"]] == ["vendor/lib/a.py"]
    assert gd["blind_spot_files"][0]["label"] == "vendor/"
    assert [x["path"] for x in gd["not_analyzed"]] == ["assets/logo.png"]
    assert gd["not_analyzed"][0]["label"] == "非 .py 文件"
    assert gd["blind_spots"]["blind_spot_files_count"] == 1
    assert gd["blind_spots"]["not_analyzed_count"] == 1
    final = evs[-1]
    assert final["step"] == "run" and final["status"] == "confirm_required"
    assert final["exit_code"] == 20
    assert final["data"]["risks"] == ["写盘"] and final["data"]["scanned"] is True
    assert final["data"]["blind_spots"] == gd["blind_spots"]

    # 带 --yes：guard skip（写明 --yes）→ dry_load（真装载执行插件顶层代码）→ start → run ok
    rc2, evs2 = _run_cmd(sandbox, _args(root, yes=True))
    steps2 = [e["step"] for e in evs2]
    assert rc2 == 0, evs2
    assert steps2 == ["doctor", "prepare", "install", "guard", "dry_load", "start", "run"]
    assert steps2.index("guard") < steps2.index("dry_load")
    guard2 = evs2[3]
    assert guard2["status"] == "skip"
    assert "已用 --yes 跳过确认" in guard2["detail"]
    assert guard2["data"]["risks"] == ["写盘"]
    assert guard2["data"]["blind_spots"]["blind_spot_files_count"] == 1
    dry_ev = evs2[4]
    assert dry_ev["status"] == "ok" and "real-import" in dry_ev["data"]["mode"], dry_ev
    assert seen["dry"] == [False], "dry_load 开始时插件不该已经被导入过"
    assert marker.exists(), "带 --yes 后 dry_load 应真装载插件并执行顶层代码"
    assert seen["scan"] == [False, False]
    assert seen["start"] == [1]
    run_ev = evs2[-1]
    assert run_ev["status"] == "ok" and run_ev["exit_code"] == 0
    assert run_ev["data"]["scanned"] is True and run_ev["data"]["blind_spots"] == guard2["data"]["blind_spots"]


def test_扫描失败不能当成没风险_不带yes退20_带yes保留警示再继续(sandbox, tmp_path, monkeypatch):
    marker = tmp_path / "marker.txt"
    root, _repo, _plugin_dir = _make_root(tmp_path, marker)
    seen = {"dry": [], "start": []}
    monkeypatch.setattr(sandbox, "scan_capabilities",
                        lambda *a, **kw: (None, "能力扫描退出码 1：boom"))
    monkeypatch.setattr(sandbox, "subprocess",
                        _SpySubprocess(subprocess, lambda: seen["dry"].append(marker.exists())))
    _stub_after_dry_load(sandbox, monkeypatch, root, seen["start"])

    rc, evs = _run_cmd(sandbox, _args(root, yes=False))
    assert rc == 20, evs
    assert [e["step"] for e in evs] == ["doctor", "prepare", "install", "guard", "run"]
    assert not marker.exists() and seen["dry"] == [] and seen["start"] == []
    guards = [e for e in evs if e["step"] == "guard"]
    assert [g["status"] for g in guards] == ["warn"]
    gd = guards[0]["data"]
    assert gd["scanned"] is False and gd["risks"] == []
    assert "boom" in gd["scan_error"]
    assert gd["blind_spot_files"] == [] and gd["not_analyzed"] == []
    assert gd["files_analyzed"] is None
    assert gd["blind_spots"]["available"] is False
    assert gd["blind_spots"]["blind_spot_files_count"] == 0
    assert gd["blind_spots"]["not_analyzed_count"] == 0
    assert "未发现" not in json.dumps(guards, ensure_ascii=False)
    final = evs[-1]
    assert final["step"] == "run" and final["status"] == "confirm_required"
    assert final["exit_code"] == 20 and final["data"]["scanned"] is False
    assert "boom" in final["data"]["scan_error"]

    # 带 --yes：保留 scanned:false 警示后才继续 dry_load；绝不出现 guard ok / 「未发现」
    rc2, evs2 = _run_cmd(sandbox, _args(root, yes=True))
    assert rc2 == 0, evs2
    steps2 = [e["step"] for e in evs2]
    assert steps2 == ["doctor", "prepare", "install", "guard", "guard", "dry_load", "start", "run"]
    guards2 = [e for e in evs2 if e["step"] == "guard"]
    assert [g["status"] for g in guards2] == ["warn", "skip"]
    for g in guards2:
        assert g["data"]["scanned"] is False
        assert "boom" in g["data"]["scan_error"]
        assert g["data"]["blind_spots"]["available"] is False
        assert g["data"]["risks"] == []
        assert "未发现" not in str(g.get("detail") or "")
    assert "已用 --yes 跳过确认" in guards2[1]["detail"]
    assert seen["dry"] == [False] and marker.exists() and seen["start"] == [1]
    final2 = evs2[-1]
    assert final2["status"] == "ok" and final2["exit_code"] == 0
    assert final2["data"]["scanned"] is False and "boom" in final2["data"]["scan_error"]


def test_盲区写进guard事件data_含路径标签计数与截断上限(sandbox, tmp_path, monkeypatch):
    marker = tmp_path / "marker.txt"
    root, _repo, _plugin_dir = _make_root(tmp_path, marker)
    bsf = ["vendor/lib/a.py", "vendor/lib/data.json", "main.py", "docs/readme.md"] + \
          ["vendor/pkg_%02d/mod.py" % i for i in range(20)]
    na = ["assets/logo.png", "vendor/tools/helper.py", "notes.txt"] + \
         ["static/f_%02d.bin" % i for i in range(18)]
    report = _report(risky=False, blind_spot_files=bsf, not_analyzed=na, files_analyzed=7)
    seen = {"start": []}
    monkeypatch.setattr(sandbox, "scan_capabilities", lambda *a, **kw: (report, None))
    monkeypatch.setattr(sandbox, "subprocess", _SpySubprocess(subprocess))
    _stub_after_dry_load(sandbox, monkeypatch, root, seen["start"])

    rc, evs = _run_cmd(sandbox, _args(root, yes=False))
    assert rc == 0, evs
    assert [e["step"] for e in evs] == ["doctor", "prepare", "install", "guard", "dry_load", "start", "run"]
    guard = evs[3]
    assert guard["status"] == "ok"
    d = guard["data"]
    assert d["scanned"] is True and d["scan_error"] is None and d["risks"] == []
    assert d["files_analyzed"] == 7
    assert len(d["blind_spot_files"]) == sandbox.GUARD_BLIND_LIMIT == 20
    assert len(d["not_analyzed"]) == sandbox.GUARD_BLIND_LIMIT == 20
    bs = d["blind_spots"]
    assert bs["available"] is True and bs["limit"] == 20
    assert bs["blind_spot_files_count"] == len(bsf) and bs["blind_spot_files_truncated"] is True
    assert bs["not_analyzed_count"] == len(na) and bs["not_analyzed_truncated"] is True
    assert "vendor/" in bs["labels"] and "非 .py 文件" in bs["labels"]
    items = d["blind_spot_files"] + d["not_analyzed"]
    assert all(isinstance(x.get("path"), str) and x["path"] and x.get("label") for x in items)
    by_path = {x["path"]: x["label"] for x in items}
    assert by_path["vendor/lib/a.py"] == "vendor/"
    assert by_path["docs/readme.md"] == "非 .py 文件"
    assert by_path["assets/logo.png"] == "非 .py 文件"
    assert by_path["vendor/tools/helper.py"] == "vendor/"
    assert "vendor/pkg_19/mod.py" not in by_path, "超过上限的条目应被截断"
    assert "static/f_17.bin" not in by_path, "超过上限的条目应被截断"
    rd = evs[-1]["data"]
    assert rd["scanned"] is True and rd["blind_spots"] == bs
    assert rd["blind_spot_files"] == d["blind_spot_files"]
    assert rd["not_analyzed"] == d["not_analyzed"]
    assert rd["files_analyzed"] == 7


def test_宿主真实形状的盲区写进guard事件data_omitted计入总数并截断(sandbox, tmp_path, monkeypatch):
    marker = tmp_path / "marker.txt"
    root, _repo, _plugin_dir = _make_root(tmp_path, marker)
    bsf = [
        {"file": "main.py", "count": 2, "types": {"dynamic_import": 2}, "high_risk": True},
        {"file": "sub/vendor/helper.py", "count": 1, "types": {"code_exec": 1}, "high_risk": True},
    ]
    na = [{"type": "not_analyzed", "file": "src/view_%02d.tsx" % i, "line": None, "reason": "non_python"}
          for i in range(20)] + [
        {"type": "not_analyzed", "file": None, "line": None, "reason": "non_python", "omitted": 5},
        {"type": "not_analyzed", "file": "sub/vendor", "line": None, "reason": "vendor"},
        {"type": "not_analyzed", "file": ".venv", "line": None, "reason": "skipped_dir"},
        {"type": "not_analyzed", "file": "venv", "line": None, "reason": "skipped_dir"},
        {"type": "not_analyzed", "file": "sub/node_modules", "line": None, "reason": "skipped_dir"},
        {"type": "not_analyzed", "file": "tests/test_a.py", "line": None, "reason": "test_source"},
    ]
    report = _report(risky=False, blind_spot_files=bsf, not_analyzed=na, files_analyzed=12)
    seen = {"start": []}
    monkeypatch.setattr(sandbox, "scan_capabilities", lambda *a, **kw: (report, None))
    monkeypatch.setattr(sandbox, "subprocess", _SpySubprocess(subprocess))
    _stub_after_dry_load(sandbox, monkeypatch, root, seen["start"])

    rc, evs = _run_cmd(sandbox, _args(root, yes=False))
    assert rc == 0, evs
    assert [e["step"] for e in evs] == ["doctor", "prepare", "install", "guard", "dry_load", "start", "run"]
    guard = evs[3]
    assert guard["status"] == "ok"
    d = guard["data"]
    assert d["scanned"] is True and d["scan_status"] == "completed"
    assert d["scan_error"] is None and d["scan_warnings"] == []
    assert d["files_analyzed"] == 12
    # blind_spot_files 真实条目形状 {file,count,types,high_risk}
    assert [(x["path"], x["label"], x["reason"]) for x in d["blind_spot_files"]] == [
        ("main.py", "盲区文件", None), ("sub/vendor/helper.py", "vendor/", None)]
    # not_analyzed：20 条 .tsx + 5 条目录/测试行 = 25 条路径，宿主 omitted 5 → 截断前总数 30
    assert len(d["not_analyzed"]) == sandbox.GUARD_BLIND_LIMIT == 20
    assert all(x["label"] == "非 .py 文件" and x["reason"] == "non_python" for x in d["not_analyzed"])
    bs = d["blind_spots"]
    assert bs["available"] is True and bs["limit"] == 20
    assert bs["blind_spot_files_count"] == 2 and bs["blind_spot_files_truncated"] is False
    assert bs["blind_spot_files_omitted"] == 0
    assert bs["not_analyzed_count"] == 30 and bs["not_analyzed_truncated"] is True
    assert bs["not_analyzed_omitted"] == 5
    assert {"list": "not_analyzed", "reason": "non_python", "label": "非 .py 文件",
            "omitted": 5} in bs["notes"]
    for lb in ("非 .py 文件", "vendor/", ".venv/", "venv/", "node_modules/", "测试文件"):
        assert lb in bs["labels"], lb
    # 盲区总数 = 2 + 30，结论只覆盖已分析部分
    assert "另有 32 个文件在盲区/未分析" in guard["detail"]
    rd = evs[-1]["data"]
    assert rd["scan_status"] == "completed" and rd["scan_warnings"] == []
    assert rd["blind_spots"] == bs
    assert rd["blind_spot_files"] == d["blind_spot_files"] and rd["not_analyzed"] == d["not_analyzed"]


def test_盲区标签按宿主reason与目录深度判断(sandbox):
    report = _report(
        risky=False, files_analyzed=2,
        blind_spot_files=[
            {"file": "main.py", "count": 2, "types": {"dynamic_import": 2}, "high_risk": True},
            {"file": "vendor/lib/util.py", "count": 1, "types": {"code_exec": 1}, "high_risk": True},
        ],
        not_analyzed=[
            {"type": "not_analyzed", "file": "vendor", "line": None, "reason": "vendor"},
            {"type": "not_analyzed", "file": "sub/vendor", "line": None, "reason": "vendor"},
            {"type": "not_analyzed", "file": ".venv", "line": None, "reason": "skipped_dir"},
            {"type": "not_analyzed", "file": "venv", "line": None, "reason": "skipped_dir"},
            {"type": "not_analyzed", "file": "sub/node_modules", "line": None, "reason": "skipped_dir"},
            {"type": "not_analyzed", "file": "tests/test_a.py", "line": None, "reason": "test_source"},
            {"type": "not_analyzed", "file": "assets/logo.png", "line": None, "reason": "non_python"},
        ])
    risks, data = sandbox.guard_assessment(report)
    assert risks == [] and data["scanned"] is True and data["scan_status"] == "completed"
    assert [(x["path"], x["label"], x["reason"]) for x in data["blind_spot_files"]] == [
        ("main.py", "盲区文件", None), ("vendor/lib/util.py", "vendor/", None)]
    assert [(x["path"], x["label"], x["reason"]) for x in data["not_analyzed"]] == [
        ("vendor", "vendor/", "vendor"),
        ("sub/vendor", "vendor/", "vendor"),
        (".venv", ".venv/", "skipped_dir"),
        ("venv", "venv/", "skipped_dir"),
        ("sub/node_modules", "node_modules/", "skipped_dir"),
        ("tests/test_a.py", "测试文件", "test_source"),
        ("assets/logo.png", "非 .py 文件", "non_python"),
    ]
    bs = data["blind_spots"]
    assert bs["not_analyzed_count"] == 7 and bs["not_analyzed_truncated"] is False
    assert bs["not_analyzed_omitted"] == 0 and bs["notes"] == []
    assert bs["blind_spot_files_count"] == 2 and bs["blind_spot_files_truncated"] is False


@pytest.mark.parametrize("report, want_status, want_err", [
    ({"status": "partial", "permissions": {}, "warnings": [{"code": "budget_exceeded"}],
      "blind_spot_files": [],
      "not_analyzed": [{"type": "not_analyzed", "file": None, "line": None,
                        "reason": "budget_exceeded"}],
      "files_analyzed": 500}, "partial", "budget_exceeded"),
    ({"status": "unavailable", "permissions": {}, "not_analyzed": [], "files_analyzed": 0},
     "unavailable", "unavailable"),
    ({"permissions": {}, "files_analyzed": 1}, None, "status"),
])
def test_非completed报告一律按扫描失败处理(sandbox, report, want_status, want_err):
    risks, data = sandbox.guard_assessment(report)
    assert risks == []
    assert data["scanned"] is False
    assert data["scan_status"] == want_status
    assert data["scan_error"] and want_err in data["scan_error"]
    # 有报告时盲区信息仍可读（available=true），但 scanned=false 必须要求 --yes
    assert data["blind_spots"]["available"] is True


def test_扫描partial不带yes退20_带yes保留警示再继续(sandbox, tmp_path, monkeypatch):
    marker = tmp_path / "marker.txt"
    root, _repo, _plugin_dir = _make_root(tmp_path, marker)
    report = {"status": "partial", "permissions": {}, "warnings": [{"code": "budget_exceeded"}],
              "blind_spot_files": [],
              "not_analyzed": [{"type": "not_analyzed", "file": None, "line": None,
                                "reason": "budget_exceeded"}],
              "files_analyzed": 500}
    seen = {"dry": [], "start": []}
    monkeypatch.setattr(sandbox, "scan_capabilities", lambda *a, **kw: (report, None))
    monkeypatch.setattr(sandbox, "subprocess",
                        _SpySubprocess(subprocess, lambda: seen["dry"].append(marker.exists())))
    _stub_after_dry_load(sandbox, monkeypatch, root, seen["start"])

    # 不带 --yes：partial 不能当作「扫完了没风险」，退 20 且不 dry_load / 不导入插件
    rc, evs = _run_cmd(sandbox, _args(root, yes=False))
    assert rc == 20, evs
    assert [e["step"] for e in evs] == ["doctor", "prepare", "install", "guard", "run"]
    assert not marker.exists() and seen["dry"] == [] and seen["start"] == []
    guards = [e for e in evs if e["step"] == "guard"]
    assert [g["status"] for g in guards] == ["warn"]
    gd = guards[0]["data"]
    assert gd["scanned"] is False and gd["scan_status"] == "partial"
    assert "partial" in gd["scan_error"] and "budget_exceeded" in gd["scan_error"]
    assert gd["scan_warnings"] == ["budget_exceeded"]
    assert gd["files_analyzed"] == 500
    assert gd["blind_spots"]["available"] is True
    assert "超出扫描预算" in gd["blind_spots"]["labels"]
    assert any(n["reason"] == "budget_exceeded" for n in gd["blind_spots"]["notes"])
    assert "未发现" not in json.dumps(guards, ensure_ascii=False)
    final = evs[-1]
    assert final["step"] == "run" and final["status"] == "confirm_required"
    assert final["exit_code"] == 20
    assert final["data"]["scanned"] is False and final["data"]["scan_status"] == "partial"

    # 带 --yes：保留 scanned:false / scan_status=partial 警示后才继续 dry_load；绝不出现 guard ok / 「未发现」
    rc2, evs2 = _run_cmd(sandbox, _args(root, yes=True))
    assert rc2 == 0, evs2
    assert [e["step"] for e in evs2] == [
        "doctor", "prepare", "install", "guard", "guard", "dry_load", "start", "run"]
    guards2 = [e for e in evs2 if e["step"] == "guard"]
    assert [g["status"] for g in guards2] == ["warn", "skip"]
    for g in guards2:
        assert g["data"]["scanned"] is False and g["data"]["scan_status"] == "partial"
        assert "partial" in g["data"]["scan_error"]
        assert g["data"]["blind_spots"]["available"] is True
        assert "未发现" not in str(g.get("detail") or "")
    assert "已用 --yes 跳过确认" in guards2[1]["detail"]
    assert seen["dry"] == [False] and marker.exists() and seen["start"] == [1]
    final2 = evs2[-1]
    assert final2["status"] == "ok" and final2["exit_code"] == 0
    assert final2["data"]["scanned"] is False and final2["data"]["scan_status"] == "partial"
