# -*- coding: utf-8 -*-
"""_test_model_toggles.py —— 合并层模型个性化启用/禁用（单元 + 端到端集成）。

覆盖判据：
  * 默认全部启用（settings.disabled_models() == []）；
  * 按 (engine, realm, model_id) 精细控制，同名模型在 wb/qd/trae 与 cn/intl 互不干扰；
  * router.merged_model_list / candidates_for 仅剔除被禁用的槽位；
  * 门户 API：
      - GET  /api/hub/models/state 默认返回空列表；
      - POST /api/hub/models/set 无鉴权 401、面板口令与活会话令牌均可写；
      - 禁用后 /v1/models（merged key 与无 key/引擎 key）不再返回该模型；
      - 直接请求被禁用模型返回 404 model_not_found（不静默改路由到别的模型）；
      - 面板 /api/<engine>/models 仍保留该模型并标 enabled=False；
      - 重新启用后 /v1/models 与聊天请求恢复 200；
      - 批量启用/禁用与磁盘持久化（重启/新读 settings 仍保持禁用）。
"""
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
from hub.core import portal, router, settings  # noqa: E402

SHARED_MODEL = "shared-m"
WB_ONLY_MODEL = "wb-only-cn"
MERGED_KEY = "mrg-toggle-test-001"
PANEL_TOKEN_LIVE = "live-session-tok-abc"


class _StubEngine(BaseHTTPRequestHandler):
    marker = "wb"
    models_by_realm = {}
    ready = 5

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
        path = parsed.path
        qs = parse_qs(parsed.query)
        realm = (qs.get("realm") or ["cn"])[0]
        if path == "/health":
            return self._send(200, {"ok": True, "accounts_ready": self.ready, "realm": "cn", "version": "stub"})
        if path == "/settings":
            if (self.headers.get("X-Panel-Token") or "") == PANEL_TOKEN_LIVE:
                return self._send(200, {"ok": True})
            return self._send(401, {"error": "unauthorized"})
        if path in ("/v1/models", "/models"):
            ids = self.models_by_realm.get(realm, [])
            return self._send(200, {
                "object": "list",
                "realm": realm,
                "data": [{"id": m, "name": m, "object": "model", "owned_by": self.marker} for m in ids],
            }, extra=[("X-WB-Realm", realm)])
        return self._send(404, {"error": "stub 404 " + path})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        doc = json.loads(raw.decode("utf-8", "replace") or "{}")
        parsed = urlparse(self.path)
        realm = (parse_qs(parsed.query).get("realm") or ["cn"])[0]
        if parsed.path.endswith("/chat/completions"):
            model = doc.get("model") or ""
            return self._send(200, {
                "id": "stub-" + self.marker,
                "object": "chat.completion",
                "model": model,
                "choices": [{"index": 0, "message": {"role": "assistant", "content": f"ok:{self.marker}:{realm}:{model}"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
            }, extra=[("X-WB-Realm", realm)])
        return self._send(404, {"error": "stub 404 " + parsed.path})


def _make_stub(marker, models_by_realm, ready=5):
    return type("Stub_" + marker, (_StubEngine,), {
        "marker": marker,
        "models_by_realm": models_by_realm,
        "ready": ready,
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


_tmp = tempfile.mkdtemp(prefix="hub-model-toggle-")
_saved_env = os.environ.get("HUB_SETTINGS")
_saved_root = os.environ.get("HUB_DATA_ROOT")
os.environ["HUB_SETTINGS"] = os.path.join(_tmp, "hub-settings.json")
os.environ["HUB_DATA_ROOT"] = _tmp
servers = []

try:
    # ---------- 1) 单元：settings 默认全部启用 + 精细启停 ----------
    H.eq("T01 默认 disabled_models 为空（全部启用）", settings.disabled_models(), [])
    H.check("T01b 默认 is_model_disabled 为 False",
            not settings.is_model_disabled("wb", "cn", SHARED_MODEL))

    settings.save({
        "panel_password_default": True,
        "merged_keys": [{"id": "kt1", "name": "t", "key": MERGED_KEY, "enabled": True}],
        "routing": {"enabled": True, "prefer_realm": "cn", "engine_prefer": "auto"},
    })
    H.eq("T01c 旧配置文件无 disabled_models 字段时仍默认为空", settings.disabled_models(), [])

    settings.set_model_enabled("wb", "cn", SHARED_MODEL, False)
    H.eq("T02 禁用 wb:cn:shared-m 写入规范键", settings.disabled_models(), ["wb:cn:shared-m"])
    H.check("T02b 只影响 wb:cn，不影响 qd:cn / trae:cn / wb:intl",
            settings.is_model_disabled("wb", "cn", SHARED_MODEL)
            and not settings.is_model_disabled("qd", "cn", SHARED_MODEL)
            and not settings.is_model_disabled("trae", "cn", SHARED_MODEL)
            and not settings.is_model_disabled("wb", "intl", SHARED_MODEL))

    settings.set_model_enabled("wb", "cn", SHARED_MODEL, True)
    H.eq("T02c 重新启用后清空", settings.disabled_models(), [])

    # ---------- 2) 单元：router 过滤 ----------
    class _Snap:
        def __init__(self, models, ready):
            self.models = models
            self.ready = ready
            self.errors = {}

    snap = _Snap({
        "wb": {"cn": {SHARED_MODEL, WB_ONLY_MODEL}, "intl": {SHARED_MODEL}},
        "qd": {"cn": {SHARED_MODEL}, "intl": set()},
        "trae": {"cn": {SHARED_MODEL}, "intl": set()},
    }, {"wb": 10, "qd": 5, "trae": 2})
    dis = {"wb:cn:" + SHARED_MODEL, "wb:cn:" + WB_ONLY_MODEL}
    ml = {d["id"]: d for d in router.merged_model_list(snap, disabled=dis)}
    H.check("T03 wb-only-cn 全禁用后从 merged_model_list 消失", WB_ONLY_MODEL not in ml, sorted(ml))
    H.eq("T03b shared-m 仅剔除 wb:cn，保留 wb:intl / qd:cn / trae:cn",
         ml[SHARED_MODEL]["engines"], {"wb": ["intl"], "qd": ["cn"], "trae": ["cn"]})
    H.eq("T03c candidates_for 跳过被禁用的 wb:cn",
         router.candidates_for(SHARED_MODEL, snap, {"prefer_realm": "cn", "engine_prefer": "auto"}, disabled=dis),
         [("qd", "cn"), ("trae", "cn"), ("wb", "intl")])

    # ---------- 3) 端到端：portal + 3 个 stub 引擎 ----------
    wb = ThreadingHTTPServer(("127.0.0.1", 0), _make_stub("wb", {"cn": [SHARED_MODEL, WB_ONLY_MODEL], "intl": [SHARED_MODEL]}, 10))
    qd = ThreadingHTTPServer(("127.0.0.1", 0), _make_stub("qd", {"cn": [SHARED_MODEL], "intl": []}, 5))
    trae = ThreadingHTTPServer(("127.0.0.1", 0), _make_stub("trae", {"cn": [SHARED_MODEL], "intl": []}, 2))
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

    merged_hdr = {"Authorization": "Bearer " + MERGED_KEY}

    # 基线：全部启用
    st, _, doc = _req(port, "GET", "/v1/models", headers=merged_hdr)
    base_ids = sorted(d["id"] for d in doc.get("data", []))
    H.check("T04 初始合并 /v1/models 包含全部模型", st == 200 and base_ids == [SHARED_MODEL, WB_ONLY_MODEL], base_ids)

    # 鉴权校验：无 token / 错 token -> 401
    st, _, _ = _req(port, "POST", "/api/hub/models/set", {"engine": "wb", "realm": "cn", "model": WB_ONLY_MODEL, "enabled": False})
    H.eq("T05 POST /api/hub/models/set 无鉴权返回 401", st, 401)
    st, _, _ = _req(port, "POST", "/api/hub/models/set",
                    {"engine": "wb", "realm": "cn", "model": WB_ONLY_MODEL, "enabled": False},
                    headers={"X-Panel-Token": "bad-token"})
    H.eq("T05b 错 token 返回 401", st, 401)

    # 禁用 wb-only-cn（用活会话令牌测试鉴权路径）
    st, _, doc = _req(port, "POST", "/api/hub/models/set",
                      {"engine": "wb", "realm": "cn", "model": WB_ONLY_MODEL, "enabled": False},
                      headers={"X-Panel-Token": PANEL_TOKEN_LIVE})
    H.check("T06 活会话令牌可禁用模型", st == 200 and doc.get("disabled_models") == ["wb:cn:" + WB_ONLY_MODEL], doc)

    # 验证 merged /v1/models 不含 wb-only-cn
    st, _, doc = _req(port, "GET", "/v1/models", headers=merged_hdr)
    after_ids = sorted(d["id"] for d in doc.get("data", []))
    H.eq("T07 禁用后合并 /v1/models 不含该模型", after_ids, [SHARED_MODEL])

    # 验证无 key 直连 /v1/models（落默认引擎 wb）也不含 wb-only-cn
    st, _, doc = _req(port, "GET", "/v1/models")
    direct_ids = sorted(d["id"] for d in doc.get("data", []))
    H.eq("T07b 禁用后无 key /v1/models 也不含该模型", direct_ids, [SHARED_MODEL])

    # 验证面板 /api/wb/models?realm=cn 保留该模型并标 enabled=False
    st, _, doc = _req(port, "GET", "/api/wb/models?realm=cn")
    panel_map = {r["id"]: r.get("enabled") for r in doc.get("data", [])}
    H.check("T07c 面板 /api/wb/models?realm=cn 保留该行且 enabled=False",
            st == 200 and panel_map.get(WB_ONLY_MODEL) is False and panel_map.get(SHARED_MODEL) is True,
            panel_map)

    # 验证直接请求被禁用模型返回 404 model_not_found（merged key 与直连均如此）
    st, _, doc = _req(port, "POST", "/v1/chat/completions",
                      {"model": WB_ONLY_MODEL, "messages": [{"role": "user", "content": "hi"}]},
                      headers=merged_hdr)
    H.check("T08 合并请求被禁用模型返回 404 model_not_found",
            st == 404 and (doc.get("error") or {}).get("code") == "model_not_found",
            (st, doc))
    st, _, doc = _req(port, "POST", "/v1/chat/completions",
                      {"model": WB_ONLY_MODEL, "messages": [{"role": "user", "content": "hi"}]})
    H.check("T08b 直连请求被禁用模型返回 404 model_not_found",
            st == 404 and (doc.get("error") or {}).get("code") == "model_not_found",
            (st, doc))

    # 只禁用 wb:cn:shared-m -> 请求仍应落到 qd:cn（不误伤其它引擎）
    st, _, _ = _req(port, "POST", "/api/hub/models/set",
                    {"engine": "wb", "realm": "cn", "model": SHARED_MODEL, "enabled": False},
                    headers={"X-Panel-Token": "admin"})
    H.eq("T09 面板口令可禁用 wb:cn:shared-m", st, 200)
    st, hdrs, doc = _req(port, "POST", "/v1/chat/completions?realm=cn",
                         {"model": SHARED_MODEL, "messages": [{"role": "user", "content": "hi"}]},
                         headers=merged_hdr)
    H.check("T09b wb:cn 禁用后同名模型改走 qd:cn，不影响其它引擎",
            st == 200 and (hdrs.get("X-Hub-Route") or hdrs.get("x-hub-route")) == "qd:cn",
            (st, hdrs, doc))

    # 批量禁用 qd:cn + trae:cn 的 shared-m -> cn 区全部禁用 -> ?realm=cn 返回 404，不静默切 intl
    st, _, doc = _req(port, "POST", "/api/hub/models/set", {
        "items": [
            {"engine": "qd", "realm": "cn", "model": SHARED_MODEL},
            {"engine": "trae", "realm": "cn", "model": SHARED_MODEL},
        ],
        "enabled": False,
    }, headers={"X-Panel-Token": "admin"})
    H.eq("T10 批量禁用成功", st, 200)
    st, _, doc = _req(port, "POST", "/v1/chat/completions?realm=cn",
                      {"model": SHARED_MODEL, "messages": [{"role": "user", "content": "hi"}]},
                      headers=merged_hdr)
    H.check("T10b 显式 ?realm=cn 且 cn 全部禁用时返回 404 model_not_found",
            st == 404 and (doc.get("error") or {}).get("code") == "model_not_found",
            (st, doc))

    # 持久化检查：直接读盘确认写入了 hub-settings.json
    with open(os.environ["HUB_SETTINGS"], encoding="utf-8") as fh:
        persisted = json.load(fh)
    H.check("T11 禁用列表持久化写入 hub-settings.json",
            sorted(persisted.get("disabled_models") or []) == sorted([
                "wb:cn:" + WB_ONLY_MODEL,
                "wb:cn:" + SHARED_MODEL,
                "qd:cn:" + SHARED_MODEL,
                "trae:cn:" + SHARED_MODEL,
            ]),
            persisted)

    # 全部重新启用 -> 恢复
    st, _, _ = _req(port, "POST", "/api/hub/models/set", {
        "items": [
            {"engine": "wb", "realm": "cn", "model": WB_ONLY_MODEL},
            {"engine": "wb", "realm": "cn", "model": SHARED_MODEL},
            {"engine": "qd", "realm": "cn", "model": SHARED_MODEL},
            {"engine": "trae", "realm": "cn", "model": SHARED_MODEL},
        ],
        "enabled": True,
    }, headers={"X-Panel-Token": "admin"})
    H.eq("T12 批量重新启用成功", st, 200)
    st, _, doc = _req(port, "GET", "/v1/models", headers=merged_hdr)
    restored_ids = sorted(d["id"] for d in doc.get("data", []))
    H.eq("T12b 重新启用后 /v1/models 恢复全部模型", restored_ids, [SHARED_MODEL, WB_ONLY_MODEL])
    st, _, _ = _req(port, "POST", "/v1/chat/completions",
                    {"model": WB_ONLY_MODEL, "messages": [{"role": "user", "content": "hi"}]},
                    headers=merged_hdr)
    H.eq("T12c 重新启用后聊天请求恢复 200", st, 200)
    st, _, state_doc = _req(port, "GET", "/api/hub/models/state")
    H.check("T12d /api/hub/models/state 返回空禁用列表",
            st == 200 and state_doc.get("disabled_models") == [], state_doc)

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
