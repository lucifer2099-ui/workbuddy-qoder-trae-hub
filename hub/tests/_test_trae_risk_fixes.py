# -*- coding: utf-8 -*-
"""Regression tests for Trae engine risk-control fixes (mock-only, no live calls)."""
import os
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
TRAE_DIR = os.path.join(ROOT, "hub", "engines", "trae")
for p in (ROOT, TRAE_DIR):
    if p not in sys.path:
        sys.path.insert(0, p)

import trae_agent_v3
import trae_risk_guard
import trae_settings


class TraeRiskFixesTest(unittest.TestCase):
    def setUp(self):
        trae_risk_guard.reset_state()

    def test_p0_cn_solo_headers_no_leaked_tool_name_or_old_version(self):
        acc = mock.Mock()
        acc.extra = {}
        headers = trae_risk_guard.build_cn_solo_headers(acc, "1505702377686347", "tok-mock")
        ua = headers["User-Agent"]
        self.assertEqual(ua, "TraeClient/TTNet")
        self.assertNotIn("cockpit", ua.lower())
        self.assertNotIn("antigravity", ua.lower())
        expected_ver = str(trae_agent_v3._client_version())
        self.assertEqual(headers["X-Ide-Version"], expected_ver)
        self.assertEqual(headers["X-App-Version"], expected_ver)
        self.assertEqual(headers["App-Version"], expected_ver)
        self.assertNotEqual(headers["X-Ide-Version"], "0.1.61")
        self.assertNotEqual(headers["X-Device-Brand"], "83DG")
        self.assertNotEqual(headers.get("X-Ide-Version-Code"), "20260820")

    def test_p1_defaults_concurrency_rpm_and_dup(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("TRAE_ACCOUNT_MAX_CONCURRENT", None)
                os.environ.pop("TRAE_GATEWAY_RATE_PER_MIN", None)
                os.environ.pop("TRAE_DUP_REJECT_SECONDS", None)
                self.assertEqual(trae_settings.account_max_concurrent(tmp), 1)
                self.assertEqual(trae_settings.gateway_rate_per_min(tmp), 60)
                self.assertEqual(trae_settings.dup_reject_seconds(tmp), 0.5)
                trae_settings.set_account_max_concurrent(tmp, 2)
                self.assertEqual(trae_settings.account_max_concurrent(tmp), 2)
                trae_settings.set_gateway_rate_per_min(tmp, 30)
                self.assertEqual(trae_settings.gateway_rate_per_min(tmp), 30)

    def test_p1_gateway_rpm_limiter(self):
        self.assertTrue(trae_risk_guard.gateway_rate_allow(limit=2, now=10.0)[0])
        self.assertTrue(trae_risk_guard.gateway_rate_allow(limit=2, now=11.0)[0])
        ok, wait = trae_risk_guard.gateway_rate_allow(limit=2, now=12.0)
        self.assertFalse(ok)
        self.assertGreater(wait, 0)
        self.assertTrue(trae_risk_guard.gateway_rate_allow(limit=2, now=71.0)[0])

    def test_p1_concurrency_slot(self):
        self.assertTrue(trae_risk_guard.acquire_slot("__gateway__", limit=1))
        self.assertFalse(trae_risk_guard.acquire_slot("__gateway__", limit=1))
        trae_risk_guard.release_slot("__gateway__")
        self.assertTrue(trae_risk_guard.acquire_slot("__gateway__", limit=1))
        trae_risk_guard.release_slot("__gateway__")

    def test_p1_duplicate_request_suppression(self):
        payload = {"model": "deepseek-v4.1-flash", "messages": [{"role": "user", "content": "hello"}]}
        dup1, _, fp1 = trae_risk_guard.check_duplicate(payload, window=0.5, now=100.0)
        self.assertFalse(dup1)
        dup2, gap2, fp2 = trae_risk_guard.check_duplicate(payload, window=0.5, now=100.1)
        self.assertTrue(dup2)
        self.assertAlmostEqual(gap2, 0.1, places=3)
        self.assertEqual(fp1, fp2)
        dup3, _, _ = trae_risk_guard.check_duplicate(payload, window=0.5, now=100.8)
        self.assertFalse(dup3)

    def test_no_leaked_tool_name_anywhere_in_trae(self):
        for fname in os.listdir(TRAE_DIR):
            if not fname.endswith(".py"):
                continue
            with open(os.path.join(TRAE_DIR, fname), encoding="utf-8", errors="replace") as fh:
                text = fh.read().lower()
            self.assertNotIn("antigravity-cockpit-tools", text, "found leaked UA in %s" % fname)


if __name__ == "__main__":
    unittest.main()
