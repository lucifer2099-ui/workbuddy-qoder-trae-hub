# -*- coding: utf-8 -*-
"""_test_routing_fixes.py —— 路由编排三项修复（鉴权对齐 / 直连编排 / 会话粘性）。"""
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

MODEL = "shared-r"
MERGED_KEY = "mrg-route-fix-001"
LIVE_TOK = "live-session-routing-tok"


class _Stub(BaseHTTPRequestHandler):
    marker = "wb"
    models_by_realm = {}
    ready = 5
    fail_status = 0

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
            if self.fail_status:
                return self._send(self.fail_status, {"error": {"message": "stub fail", "code": self.fail_status}})
            return self._send(200, {
                "id": "ok-" + self.marker,
                "object": "chat.completion",
                "model": doc.get("model"),
                "choices": [{"index": 0, "message": {"role": "assistant", "content": f"{self.marker}:{realm}"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            }, extra=[("X-WB-Realm", realm)])
        return self._send(404, {"error": "not found"})


def _make_stub(marker, models_by_realm, ready=5):
    return type("RStub_" + marker, (_Stub,), {"marker": marker, "models_by_realm": models_by_realm, "ready": ready, "fail_status": 0})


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


_tmp = tempfile.mkdtemp(prefix="hub-route-fixes-")
_saved_env = os.environ.get("HUB_SETTINGS")
_saved_root = os.environ.get("HUB_DATA_ROOT")
os.environ["HUB_SETTINGS"] = os.path.join(_tmp, "hub-settings.json")
os.environ["HUB_DATA_ROOT"] = _tmp
servers = []
orchestrator.clear_affinity()

try:
    settings.save({
        "panel_password_default": True,
        "merged_keys": [{"id": "km1", "name": "m", "key": MERGED_KEY, "enabled": True}],
        "routing": {"enabled": True, "prefer_realm": "cn", "engine_prefer": "auto"},
        "disabled_models": [],
    })

    wb_cls = _make_stub("wb", {"cn": [MODEL], "intl": [MODEL]}, ready=10)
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

    # ---------- A. 路由保存鉴权对齐 ----------
    st, _, doc = _req(port, "GET", "/api/hub/routing")
    H.eq("A01 GET /api/hub/routing 200", st, 200)
    st, _, _ = _req(port, "POST", "/api/hub/routing", {"rules": [], "policy": doc["policy"], "revision": 0})
    H.eq("A02 无 token 保存返回 401", st, 401)
    st, _, _ = _req(port, "POST", "/api/hub/routing", {"rules": [], "policy": doc["policy"], "revision": 0},
                    headers={"X-Panel-Token": "wrong-tok"})
    H.eq("A03 错 token 保存返回 401", st, 401)
    st, _, saved = _req(port, "POST", "/api/hub/routing", {"rules": [], "policy": doc["policy"], "revision": 0},
                        headers={"X-Panel-Token": LIVE_TOK})
    H.check("A04 活会话令牌保存成功 200 且 revision 自增", st == 200 and saved.get("revision") == 1, (st, saved))
    st, _, saved2 = _req(port, "PUT", "/api/hub/routing", {"rules": [], "policy": doc["policy"], "revision": 1},
                         headers={"X-Panel-Token": "admin"})
    H.check("A05 面板口令 PUT 保存成功 200 且 revision=2", st == 200 and saved2.get("revision") == 2, (st, saved2))

    # ---------- B. 直连引擎 key 也走路由编排 ----------
    st, hdrs, body = _req(port, "POST", "/api/wb/v1/chat/completions?realm=cn",
                          {"model": MODEL, "messages": [{"role": "user", "content": "hi"}]})
    H.check("B01 无规则时直连 wb 行为不变（无 X-Hub-Route）",
            st == 200 and hdrs.get("X-Hub-Route") is None and "wb:cn" in json.dumps(body), (st, hdrs, body))

    # 保存规则把 trae:cn 排第 1
    st, _, saved3 = _req(port, "POST", "/api/hub/routing", {
        "rules": [{
            "id": "r-trae", "name": "trae-first", "enabled": True, "priority": 10,
            "match": {"models": [MODEL], "realms": [], "engines": []},
            "action": {"chain": [{"engine": "trae", "realm": "cn"}], "stop_on_miss": False},
        }],
        "policy": {"strategy": "first-available", "session_affinity": True, "max_fallbacks": 2},
        "revision": 2,
    }, headers={"X-Panel-Token": LIVE_TOK})
    H.eq("B02 保存 trae-first 规则成功", st, 200)

    st, hdrs, body = _req(port, "POST", "/api/wb/v1/chat/completions?realm=cn",
                          {"model": MODEL, "messages": [{"role": "user", "content": "hi"}]})
    H.check("B03 直连 wb 命中规则并路由到 trae:cn",
            st == 200 and hdrs.get("X-Hub-Route") == "trae:cn", (st, hdrs, body))

    # stop_on_miss=True 且链不可用 -> 503
    st, _, saved4 = _req(port, "POST", "/api/hub/routing", {
        "rules": [{
            "id": "r-miss", "name": "miss-closed", "enabled": True, "priority": 1,
            "match": {"models": [MODEL], "realms": [], "engines": []},
            "action": {"chain": [{"engine": "qd", "realm": "intl"}], "stop_on_miss": True},
        }],
        "policy": {"strategy": "first-available", "session_affinity": True, "max_fallbacks": 2},
        "revision": 3,
    }, headers={"X-Panel-Token": LIVE_TOK})
    st, _, body = _req(port, "POST", "/api/wb/v1/chat/completions?realm=cn",
                       {"model": MODEL, "messages": [{"role": "user", "content": "hi"}]})
    H.check("B04 直连命中 stop_on_miss 空链返回 503 route_rule_unavailable",
            st == 503 and (body.get("error") or {}).get("code") == "route_rule_unavailable", (st, body))

    # 禁用模型拦截仍优先于规则
    settings.set_model_enabled("wb", "cn", MODEL, False)
    st, _, body = _req(port, "POST", "/api/wb/v1/chat/completions?realm=cn",
                       {"model": MODEL, "messages": [{"role": "user", "content": "hi"}]})
    H.check("B05 禁用模型拦截保持不变（404 model_not_found）",
            st == 404 and (body.get("error") or {}).get("code") == "model_not_found", (st, body))
    settings.set_model_enabled("wb", "cn", MODEL, True)

    # ---------- C. 会话粘性 ----------
    orchestrator.clear_affinity()
    st, _, _ = _req(port, "POST", "/api/hub/routing", {
        "rules": [{
            "id": "r-rr", "name": "rr-sticky", "enabled": True, "priority": 10,
            "match": {"models": [MODEL], "realms": [], "engines": []},
            "action": {"chain": [{"engine": "trae", "realm": "cn"}, {"engine": "wb", "realm": "cn"}], "stop_on_miss": False},
        }],
        "policy": {"strategy": "round-robin", "session_affinity": True, "max_fallbacks": 2},
        "revision": 4,
    }, headers={"X-Panel-Token": LIVE_TOK})
    hdrs_sess = {"Authorization": "Bearer " + MERGED_KEY, "X-Session-Id": "sess-abc-1"}
    st1, h1, _ = _req(port, "POST", "/v1/chat/completions",
                      {"model": MODEL, "messages": [{"role": "user", "content": "turn1"}]}, headers=hdrs_sess)
    st2, h2, _ = _req(port, "POST", "/v1/chat/completions",
                      {"model": MODEL, "messages": [{"role": "user", "content": "turn2"}]}, headers=hdrs_sess)
    r1, r2 = h1.get("X-Hub-Route"), h2.get("X-Hub-Route")
    H.check("C01 同一会话连续两次落在同一槽位且第2次命中粘性",
            st1 == 200 and st2 == 200 and r1 == r2 and h2.get("X-Hub-Session-Sticky") == "1",
            (r1, r2, h1.get("X-Hub-Session-Sticky"), h2.get("X-Hub-Session-Sticky")))

    # 让粘性槽位失败 503 -> 自动换槽并更新粘性
    sticky_eng = r1.split(":")[0]
    (trae_cls if sticky_eng == "trae" else wb_cls).fail_status = 503
    st3, h3, _ = _req(port, "POST", "/v1/chat/completions",
                      {"model": MODEL, "messages": [{"role": "user", "content": "turn3"}]}, headers=hdrs_sess)
    r3 = h3.get("X-Hub-Route")
    H.check("C02 粘性槽位失败时自动回退并换槽",
            st3 == 200 and r3 != r1, (r1, r3, h3.get("X-Hub-Route-Attempts")))
    (trae_cls if sticky_eng == "trae" else wb_cls).fail_status = 0

    st4, h4, _ = _req(port, "POST", "/v1/chat/completions",
                      {"model": MODEL, "messages": [{"role": "user", "content": "turn4"}]}, headers=hdrs_sess)
    H.check("C03 故障后粘性已更新到新槽位",
            st4 == 200 and h4.get("X-Hub-Route") == r3 and h4.get("X-Hub-Session-Sticky") == "1",
            (r3, h4.get("X-Hub-Route"), h4.get("X-Hub-Session-Sticky")))

    # 单元：TTL 过期与上限淘汰
    orchestrator.clear_affinity()
    orchestrator.record_affinity("sk1", "m1", "wb", "cn", {"session_affinity": True}, now=100.0)
    H.eq("C04 TTL 内命中", orchestrator.get_affinity("sk1", "m1", {"session_affinity": True}, now=150.0), ("wb", "cn"))
    H.eq("C05 超过 TTL 失效", orchestrator.get_affinity("sk1", "m1", {"session_affinity": True}, now=100.0 + orchestrator.AFFINITY_TTL_SECONDS + 1), None)
    for i in range(orchestrator.AFFINITY_MAX_ENTRIES + 10):
        orchestrator.record_affinity(f"sk-{i}", "m", "wb", "cn", {"session_affinity": True}, now=1000.0 + i)
    H.check("C06 粘性表受内存上限约束", len(orchestrator._AFFINITY) <= orchestrator.AFFINITY_MAX_ENTRIES, len(orchestrator._AFFINITY))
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
