# -*- coding: utf-8 -*-
"""_test_fill_first_and_aliases.py —— fill-first 策略与模型别名映射（from → to）。"""
import http.client
import json
import os
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _lib import harness as H
from _lib import paths as P

sys.path.insert(0, os.path.dirname(P.HUB))
from hub.core import orchestrator, portal, settings  # noqa: E402

MODEL = "shared-fa"
ALIAS = "fast-alias"
MERGED_KEY = "mrg-fa-alias-001"
LIVE_TOK = "live-tok-fa-alias"


class _Stub(BaseHTTPRequestHandler):
    marker = "wb"
    models_by_realm = {}
    ready = 5
    fail_status = 0
    seen_models = []

    def log_message(self, *a):
        pass

    def _send(self, code, obj, extra=None):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or []):
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urlparse(self.path)
        realm = (parse_qs(parsed.query).get("realm") or ["cn"])[0]
        if parsed.path == "/health":
            return self._send(200, {"ok": True, "accounts_ready": self.ready, "realm": "cn", "version": "stub"})
        if parsed.path == "/settings":
            if (self.headers.get("X-Panel-Token") or "") == LIVE_TOK:
                return self._send(200, {"ok": True})
            return self._send(401, {"error": "unauthorized"})
        if parsed.path in ("/v1/models", "/models"):
            ids = self.models_by_realm.get(realm, [])
            return self._send(200, {"object": "list", "realm": realm,
                                    "data": [{"id": m, "name": m, "object": "model"} for m in ids]},
                              extra=[("X-WB-Realm", realm)])
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        doc = json.loads(raw.decode("utf-8", "replace") or "{}")
        parsed = urlparse(self.path)
        realm = (parse_qs(parsed.query).get("realm") or ["cn"])[0]
        if parsed.path.endswith("/chat/completions"):
            self.seen_models.append(doc.get("model"))
            if self.fail_status:
                return self._send(self.fail_status, {"error": {"message": "stub fail", "code": self.fail_status}})
            return self._send(200, {
                "id": "ok-" + self.marker,
                "object": "chat.completion",
                "model": doc.get("model"),
                "choices": [{"index": 0, "message": {"role": "assistant", "content": f"{self.marker}:{realm}:{doc.get('model')}"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            }, extra=[("X-WB-Realm", realm)])
        return self._send(404, {"error": "not found"})


def _make_stub(marker, models_by_realm, ready=5):
    return type("FAStub_" + marker, (_Stub,), {
        "marker": marker,
        "models_by_realm": models_by_realm,
        "ready": ready,
        "fail_status": 0,
        "seen_models": [],
    })


def _req(port, method, path, body=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        data = json.dumps(body).encode("utf-8") if body is not None else None
        hdrs = dict(headers or {})
        if data is not None:
            hdrs["Content-Type"] = "application/json"
        conn.request(method, path, body=data, headers=hdrs)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8", "replace")
        try:
            doc = json.loads(raw)
        except Exception:
            doc = {"raw": raw}
        return resp.status, dict(resp.getheaders()), doc
    finally:
        conn.close()


_tmp = tempfile.mkdtemp(prefix="hub-fa-alias-")
_saved_env = os.environ.get("HUB_SETTINGS")
_saved_root = os.environ.get("HUB_DATA_ROOT")
os.environ["HUB_SETTINGS"] = os.path.join(_tmp, "hub-settings.json")
os.environ["HUB_DATA_ROOT"] = _tmp
servers = []
orchestrator.clear_affinity()
orchestrator.clear_fill_state()

try:
    settings.save({
        "panel_password_default": True,
        "merged_keys": [{"id": "kfa", "name": "fa", "key": MERGED_KEY, "enabled": True}],
        "routing": {"enabled": True, "prefer_realm": "cn", "engine_prefer": "auto"},
        "disabled_models": [],
    })

    wb_cls = _make_stub("wb", {"cn": [MODEL], "intl": []}, ready=5)
    qd_cls = _make_stub("qd", {"cn": [], "intl": []}, ready=0)
    trae_cls = _make_stub("trae", {"cn": [MODEL], "intl": []}, ready=3)
    wb = ThreadingHTTPServer(("127.0.0.1", 0), wb_cls)
    qd = ThreadingHTTPServer(("127.0.0.1", 0), qd_cls)
    trae = ThreadingHTTPServer(("127.0.0.1", 0), trae_cls)
    servers += [wb, qd, trae]
    for s in (wb, qd, trae):
        threading.Thread(target=s.serve_forever, daemon=True).start()

    prtl = portal.PortalServer(
        ("127.0.0.1", 0), portal.PortalHandler,
        ports={"wb": wb.server_address[1], "qd": qd.server_address[1], "trae": trae.server_address[1]},
        admin_dir=_tmp, default_engine="wb", proxy_timeout=15, quiet=True)
    servers.append(prtl)
    threading.Thread(target=prtl.serve_forever, daemon=True).start()
    port = prtl.server_address[1]
    time.sleep(0.2)

    auth_hdr = {"X-Panel-Token": LIVE_TOK}
    merged_hdr = {"Authorization": "Bearer " + MERGED_KEY}

    # ---------- A. fill-first 策略 ----------
    st, _, saved = _req(port, "POST", "/api/hub/routing", {
        "rules": [{
            "id": "r-ff", "name": "ff-rule", "enabled": True, "priority": 10,
            "match": {"models": [MODEL], "realms": [], "engines": []},
            "action": {"chain": [{"engine": "trae", "realm": "cn"}, {"engine": "wb", "realm": "cn"}], "stop_on_miss": False},
        }],
        "policy": {"strategy": "fill-first", "session_affinity": False, "max_fallbacks": 2},
        "aliases": [],
        "revision": 0,
    }, headers=auth_hdr)
    H.check("F01 保存 fill-first 策略成功", st == 200 and saved["policy"]["strategy"] == "fill-first", (st, saved))

    routes_before = []
    for i in range(3):
        st, h, _ = _req(port, "POST", "/v1/chat/completions",
                        {"model": MODEL, "messages": [{"role": "user", "content": f"q{i}"}]},
                        headers=merged_hdr)
        routes_before.append(h.get("X-Hub-Route"))
    H.eq("F02 fill-first 连续3次固定首跳 trae:cn", routes_before, ["trae:cn", "trae:cn", "trae:cn"])

    # 首跳失败 503 -> 顺延到 wb:cn
    trae_cls.fail_status = 503
    st, h_fail, _ = _req(port, "POST", "/v1/chat/completions",
                         {"model": MODEL, "messages": [{"role": "user", "content": "fail"}]},
                         headers=merged_hdr)
    H.check("F03 首跳 503 后顺延 wb:cn", st == 200 and h_fail.get("X-Hub-Route") == "wb:cn", (st, h_fail))

    # 首跳恢复 -> fill-first 仍固定在 wb:cn，不回轮
    trae_cls.fail_status = 0
    routes_after = []
    for i in range(3):
        st, h, _ = _req(port, "POST", "/v1/chat/completions",
                        {"model": MODEL, "messages": [{"role": "user", "content": f"after{i}"}]},
                        headers=merged_hdr)
        routes_after.append(h.get("X-Hub-Route"))
    H.eq("F04 首跳恢复后不回轮（连续3次仍走 wb:cn）", routes_after, ["wb:cn", "wb:cn", "wb:cn"])

    # ---------- B. 模型别名校验（自指 / 链式 / 成环 / 同名冲突）----------
    rev = saved["revision"]
    for bad_label, bad_aliases in (
        ("自指", [{"from": "x", "to": "x", "enabled": True}]),
        ("链式", [{"from": "a", "to": "b", "enabled": True}, {"from": "b", "to": MODEL, "enabled": True}]),
        ("成环", [{"from": "a", "to": "b", "enabled": True}, {"from": "b", "to": "a", "enabled": True}]),
        ("同名冲突", [{"from": MODEL, "to": "other", "enabled": True}]),
    ):
        st_b, _, err_b = _req(port, "POST", "/api/hub/routing", {
            "rules": saved["rules"], "policy": saved["policy"], "aliases": bad_aliases, "revision": rev,
        }, headers=auth_hdr)
        H.check(f"L01 拒绝{bad_label}别名（400）", st_b == 400 and "error" in err_b, (st_b, err_b))

    # 保存合法别名
    st, _, saved_al = _req(port, "POST", "/api/hub/routing", {
        "rules": saved["rules"],
        "policy": saved["policy"],
        "aliases": [{"from": ALIAS, "to": MODEL, "enabled": True}],
        "revision": rev,
    }, headers=auth_hdr)
    H.eq("L02 保存合法别名成功", st, 200)

    # /v1/models 包含别名条目并标注 alias_of
    st, _, ml = _req(port, "GET", "/v1/models", headers=merged_hdr)
    alias_row = next((m for m in ml.get("data", []) if m.get("id") == ALIAS), None)
    H.check("L03 /v1/models 包含别名条目且标 alias_of",
            st == 200 and alias_row is not None and alias_row.get("alias_of") == MODEL, alias_row)

    # preview 解析别名
    st, _, pv = _req(port, "POST", "/api/hub/routing/preview", {"model": ALIAS})
    H.check("L04 preview 解析别名并标明 alias_from/alias_to",
            st == 200 and pv.get("alias_from") == ALIAS and pv.get("alias_to") == MODEL and pv.get("model") == MODEL, pv)

    # 合并聊天请求使用别名 -> 重写为真实模型发给引擎
    wb_cls.seen_models.clear()
    trae_cls.seen_models.clear()
    st, h_al, _ = _req(port, "POST", "/v1/chat/completions",
                       {"model": ALIAS, "messages": [{"role": "user", "content": "hi"}]},
                       headers=merged_hdr)
    H.check("L05 合并请求别名解析并透传真实模型",
            st == 200 and h_al.get("X-Hub-Model-Alias") == f"{ALIAS}->{MODEL}" and MODEL in wb_cls.seen_models,
            (st, h_al, wb_cls.seen_models))

    # 直连聊天请求使用别名 -> 同样解析
    st, h_da, _ = _req(port, "POST", "/api/wb/v1/chat/completions?realm=cn",
                       {"model": ALIAS, "messages": [{"role": "user", "content": "hi"}]})
    H.check("L06 直连请求别名同样解析并生效",
            st == 200 and h_da.get("X-Hub-Model-Alias") == f"{ALIAS}->{MODEL}", (st, h_da))

    # 目标模型被禁用 -> 别名请求同样返回 404 model_not_found 且 /v1/models 不再暴露别名
    settings.set_model_enabled("wb", "cn", MODEL, False)
    settings.set_model_enabled("trae", "cn", MODEL, False)
    st, _, err_dis = _req(port, "POST", "/v1/chat/completions",
                          {"model": ALIAS, "messages": [{"role": "user", "content": "hi"}]},
                          headers=merged_hdr)
    H.check("L07 目标禁用后别名请求返回 404 model_not_found",
            st == 404 and (err_dis.get("error") or {}).get("code") == "model_not_found", (st, err_dis))
    st, _, ml2 = _req(port, "GET", "/v1/models", headers=merged_hdr)
    H.check("L08 目标全禁用后 /v1/models 不再包含别名",
            not any(m.get("id") == ALIAS for m in ml2.get("data", [])), [m.get("id") for m in ml2.get("data", [])])
    settings.set_model_enabled("wb", "cn", MODEL, True)
    settings.set_model_enabled("trae", "cn", MODEL, True)
finally:
    for s in servers:
        try:
            s.shutdown()
            s.server_close()
        except Exception:
            pass
    if _saved_env is None:
        os.environ.pop("HUB_SETTINGS", None)
    else:
        os.environ["HUB_SETTINGS"] = _saved_env
    if _saved_root is None:
        os.environ.pop("HUB_DATA_ROOT", None)
    else:
        os.environ["HUB_DATA_ROOT"] = _saved_root

H.finish()
