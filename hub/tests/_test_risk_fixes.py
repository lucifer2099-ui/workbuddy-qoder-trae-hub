# -*- coding: utf-8 -*-
"""Regression tests for WorkBuddy risk-control fixes (mock-only, no live calls)."""
import http.client
import http.server
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
from unittest import mock

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
WB_DIR = os.path.join(ROOT, "hub", "engines", "wb")
for p in (ROOT, WB_DIR):
    if p not in sys.path:
        sys.path.insert(0, p)

from hub.core import portal, router, settings as hub_settings
import wb_fingerprint
import wb_identity
import wb_proxy
import wb_settings


class _MockUpstreamHandler(http.server.BaseHTTPRequestHandler):
    hits = 0
    lock = threading.Lock()

    def log_message(self, fmt, *args):
        return

    def do_GET(self):
        if self.path.startswith("/v1/models") or self.path.startswith("/models"):
            body = json.dumps({"object": "list", "data": [{"id": "hy4.1-flash", "object": "model"}]}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        with self.lock:
            type(self).hits += 1
        chunk = (
            b'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n'
            b'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n'
            b'data: [DONE]\n\n'
        )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("X-WB-Realm", "cn")
        self.send_header("Content-Length", str(len(chunk)))
        self.end_headers()
        self.wfile.write(chunk)


class RiskFixesTest(unittest.TestCase):
    def test_p0_1_portal_stream_no_double_send(self):
        _MockUpstreamHandler.hits = 0
        upstream_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockUpstreamHandler)
        upstream_port = upstream_srv.server_address[1]
        t_up = threading.Thread(target=upstream_srv.serve_forever, daemon=True)
        t_up.start()

        # Build a minimal portal server pointing default engine "wb" at mock upstream
        portal_srv = portal.PortalServer(
            ("127.0.0.1", 0),
            portal.PortalHandler,
            ports={"wb": upstream_port},
            admin_dir=os.path.join(ROOT, "admin"),
            default_engine="wb",
            quiet=True,
        )
        portal_port = portal_srv.server_address[1]
        t_po = threading.Thread(target=portal_srv.serve_forever, daemon=True)
        t_po.start()
        try:
            payload = json.dumps({
                "model": "hy4.1-flash",
                "stream": True,
                "messages": [{"role": "user", "content": "hi-" + str(time.time())}],
            }).encode("utf-8")
            with mock.patch.object(hub_settings, "routing", return_value={"enabled": True, "prefer_realm": "cn", "engine_prefer": "auto"}), \
                 mock.patch.object(hub_settings, "match_merged_key", return_value={"id": "m1", "models": [], "engines": []}), \
                 mock.patch.object(portal.keys, "upstream_key", return_value="k-up"), \
                 mock.patch.object(portal.orchestrator, "load", return_value={"policy": {}, "rules": [], "aliases": []}), \
                 mock.patch.object(portal.router, "refresh_snapshot") as m_snap, \
                 mock.patch.object(portal.router, "candidates_for", return_value=[("wb", "cn")]):
                m_snap.return_value = router.RouteSnapshot()
                conn = http.client.HTTPConnection("127.0.0.1", portal_port, timeout=5)
                conn.request(
                    "POST", "/v1/chat/completions", body=payload,
                    headers={"Content-Type": "application/json", "Authorization": "Bearer mrg-test"},
                )
                resp = conn.getresponse()
                body = resp.read()
                conn.close()
            self.assertEqual(resp.status, 200, body.decode("utf-8", "replace"))
            self.assertIn(b"[DONE]", body)
            self.assertEqual(_MockUpstreamHandler.hits, 1, "merged streaming request must hit upstream EXACTLY once")
        finally:
            portal_srv.shutdown()
            portal_srv.server_close()
            upstream_srv.shutdown()
            upstream_srv.server_close()

    def test_p0_2_default_reasoning_effort_is_catalog(self):
        with tempfile.TemporaryDirectory() as tmp:
            old_dir = wb_proxy.ACCOUNTS_DIR
            wb_proxy.ACCOUNTS_DIR = tmp
            try:
                with mock.patch.dict(os.environ, {}, clear=False):
                    os.environ.pop("WB_DEFAULT_REASONING_EFFORT", None)
                    self.assertEqual(wb_proxy.default_reasoning_effort_mode(), "catalog")
                    os.environ["WB_DEFAULT_REASONING_EFFORT"] = "off"
                    self.assertEqual(wb_proxy.default_reasoning_effort_mode(), "off")
                    os.environ["WB_DEFAULT_REASONING_EFFORT"] = "high"
                    self.assertEqual(wb_proxy.default_reasoning_effort_mode(), "high")
                wb_settings.set_default_reasoning_effort(tmp, "off")
                with mock.patch.dict(os.environ, {}, clear=False):
                    os.environ.pop("WB_DEFAULT_REASONING_EFFORT", None)
                    self.assertEqual(wb_proxy.default_reasoning_effort_mode(), "off")
            finally:
                wb_proxy.ACCOUNTS_DIR = old_dir

    def test_p0_3_account_concurrency_and_gateway_rpm(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("WB_GATEWAY_RATE_PER_MIN", None)
                self.assertEqual(wb_settings.account_max_concurrent(tmp), 1)
                self.assertEqual(wb_settings.gateway_rate_per_min(tmp), 120)
                wb_settings.set_account_max_concurrent(tmp, 0)
                self.assertEqual(wb_settings.account_max_concurrent(tmp), 0)
                wb_settings.set_gateway_rate_per_min(tmp, 5)
                self.assertEqual(wb_settings.gateway_rate_per_min(tmp), 5)
        with wb_proxy._GATEWAY_RATE_LOCK:
            wb_proxy._GATEWAY_RATE_HITS.clear()
        self.assertTrue(wb_proxy._gateway_rate_allow(limit=2, now=100.0)[0])
        self.assertTrue(wb_proxy._gateway_rate_allow(limit=2, now=101.0)[0])
        ok, wait = wb_proxy._gateway_rate_allow(limit=2, now=102.0)
        self.assertFalse(ok)
        self.assertGreater(wait, 0)
        self.assertTrue(wb_proxy._gateway_rate_allow(limit=2, now=161.0)[0])

    def test_p0_4_fingerprint_version_matches_identity(self):
        for realm in ("intl", "cn"):
            fp = wb_fingerprint.get_desktop_fingerprint("u-test", realm=realm)
            expected = wb_identity.desktop_version(realm)
            self.assertEqual(fp["ideVersion"], expected)
            self.assertEqual(fp["extVersion"], expected)

    def test_p1_6_duplicate_detection_reject_window(self):
        portal._RECENT_REQUESTS.clear()
        b = json.dumps({"model": "hy4.1-flash", "messages": [{"role": "user", "content": "dup-test"}]}).encode("utf-8")
        fp = portal._request_fingerprint(b)
        dup1, _ = portal._note_duplicate(fp)
        self.assertFalse(dup1)
        dup2, gap2 = portal._note_duplicate(fp)
        self.assertTrue(dup2)
        self.assertLessEqual(gap2, portal._DUP_REJECT_WINDOW)

    def test_p1_7_remote_catalog_401_backoff(self):
        wb_proxy._catalog_auth_backoff.clear()
        fake_acc = mock.Mock()
        fake_acc.access_token = "tok-expired-1"
        fake_acc.proxy = None
        fake_acc.uid = "u-1"
        fake_acc.product = "workbuddy"
        fake_acc.domain = "copilot.tencent.com"
        err401 = urllib.error.HTTPError("https://www.workbuddy.cn/v3/config", 401, "Unauthorized", {}, None)
        with mock.patch.object(wb_proxy, "POOL", object()), \
             mock.patch.object(wb_proxy, "representative_account", return_value=fake_acc), \
             mock.patch.object(wb_proxy.wb_accounts, "urlopen", side_effect=err401) as m_open:
            self.assertIsNone(wb_proxy.fetch_remote_product_config("cn"))
            self.assertEqual(m_open.call_count, 1)
            # Second call with same expired token must be skipped immediately
            self.assertIsNone(wb_proxy.fetch_remote_product_config("cn"))
            self.assertEqual(m_open.call_count, 1)
        wb_proxy._catalog_auth_backoff.clear()


if __name__ == "__main__":
    unittest.main()
