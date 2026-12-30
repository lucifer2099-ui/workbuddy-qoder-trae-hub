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

    def test_p1_checkin_cooldown_state_machine_and_persistence(self):
        with tempfile.TemporaryDirectory() as tmp:
            # PlanLimit -> 12h
            e_pl = trae_risk_guard.record_checkin_failure(tmp, "u1", "PlanLimit reached", status=403, now=1000.0)
            self.assertEqual(e_pl["error_type"], "PlanLimit")
            self.assertFalse(e_pl["permanent"])
            self.assertEqual(e_pl["cooldown_until"], 1000.0 + 12 * 3600.0)
            self.assertTrue(trae_risk_guard.checkin_cooldown_status(tmp, "u1", now=1005.0)["blocked"])
            # Auto-clear on success with credits > 0
            self.assertFalse(trae_risk_guard.record_checkin_success(tmp, "u1", credits=0))
            self.assertTrue(trae_risk_guard.record_checkin_success(tmp, "u1", credits=100))
            self.assertFalse(trae_risk_guard.checkin_cooldown_status(tmp, "u1", now=1005.0)["blocked"])
            # 429 -> 60s
            e_rl = trae_risk_guard.record_checkin_failure(tmp, "u2", "rate limit", status=429, now=1000.0)
            self.assertEqual(e_rl["error_type"], "SoftRate")
            self.assertEqual(e_rl["cooldown_until"], 1060.0)
            # 404 -> 60s
            e_nf = trae_risk_guard.record_checkin_failure(tmp, "u3", "not found", status=404, now=1000.0)
            self.assertEqual(e_nf["error_type"], "NotFound")
            self.assertEqual(e_nf["cooldown_until"], 1060.0)
            # 5xx -> 10min then doubles to 20min
            e_s1 = trae_risk_guard.record_checkin_failure(tmp, "u4", "bad gateway", status=502, now=1000.0)
            e_s2 = trae_risk_guard.record_checkin_failure(tmp, "u4", "bad gateway", status=502, now=1000.0)
            self.assertEqual(e_s1["cooldown_until"], 1600.0)
            self.assertEqual(e_s2["cooldown_until"], 2200.0)
            # 401 -> permanent SessionDead (NOT cleared by success)
            e_401 = trae_risk_guard.record_checkin_failure(tmp, "u5", "unauthorized", status=401, now=1000.0)
            self.assertEqual(e_401["error_type"], "SessionDead")
            self.assertTrue(e_401["permanent"])
            self.assertFalse(trae_risk_guard.record_checkin_success(tmp, "u5", credits=500))
            self.assertTrue(trae_risk_guard.checkin_cooldown_status(tmp, "u5", now=9999999.0)["blocked"])

    def test_p2_max_rotate_default_and_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("TRAE_MAX_ROTATE", None)
                self.assertEqual(trae_settings.max_rotate(tmp), 3)
                trae_settings.set_max_rotate(tmp, 5)
                self.assertEqual(trae_settings.max_rotate(tmp), 5)
                os.environ["TRAE_MAX_ROTATE"] = "2"
                self.assertEqual(trae_settings.max_rotate(tmp), 2)

    def test_deprecated_cn_legacy_models_skipped_in_probe(self):
        import trae_probe
        with tempfile.TemporaryDirectory() as tmp:
            old_path = trae_probe.health_path()
            trae_probe.set_health_path(os.path.join(tmp, "model_health.json"))
            try:
                legacy = [
                    {"key": m, "realm": "cn"} for m in (
                        "seed_m8", "Doubao_1_5_thinking_pro", "deepseek-R1",
                        "deepseek-V3", "deepseek-V3-0324", "argon",
                    )
                ]
                with mock.patch.object(trae_probe, "probe_one") as m_probe:
                    res = trae_probe.probe_models(accounts=[], models=legacy, force=True)
                    self.assertEqual(m_probe.call_count, 0, "deprecated CN legacy models must never be probed")
                    self.assertEqual(res["summary"]["skipped"], 6)
                    for row in res["results"]:
                        self.assertEqual(row["status"], "deprecated")
                        self.assertFalse(row["ok"])
            finally:
                trae_probe.set_health_path(old_path)

    def test_deprecated_health_entries_normalized_on_load_and_persisted(self):
        import json
        import trae_probe
        legacy_names = (
            "seed_m8", "Doubao_1_5_thinking_pro", "deepseek-R1",
            "deepseek-V3", "deepseek-V3-0324", "argon",
        )
        with tempfile.TemporaryDirectory() as tmp:
            hpath = os.path.join(tmp, "model_health.json")
            stale = {
                "updated_at": 1798635688.0,
                "models": {
                    "cn": {
                        m: {
                            "model": m, "realm": "cn", "ok": False, "status": "error",
                            "at": 1798635685.0, "elapsed_ms": 104,
                            "error": "Please update your client to the latest version and try again.",
                            "reply": "", "prompt_tokens": 0, "completion_tokens": 0, "account": "6347",
                        } for m in legacy_names
                    }
                },
            }
            stale["models"]["cn"]["deepseek-v4.1-flash"] = {
                "model": "deepseek-v4.1-flash", "realm": "cn", "ok": True, "status": "ok",
                "at": 1798635685.0, "elapsed_ms": 200, "error": "", "reply": "OK",
                "prompt_tokens": 10, "completion_tokens": 2, "account": "6347",
            }
            with open(hpath, "w", encoding="utf-8") as fh:
                json.dump(stale, fh)
            old_path = trae_probe.health_path()
            trae_probe.set_health_path(hpath)
            try:
                loaded = trae_probe.load_health(force=True)
                cn = loaded["models"]["cn"]
                for m in legacy_names:
                    self.assertEqual(cn[m]["status"], "deprecated")
                    self.assertFalse(cn[m]["ok"])
                    self.assertNotIn("Please update your client", cn[m]["error"])
                # Non-deprecated entry stays untouched
                self.assertEqual(cn["deepseek-v4.1-flash"]["status"], "ok")
                # Verify cleaned state was persisted back to disk
                with open(hpath, "r", encoding="utf-8") as fh:
                    on_disk = json.load(fh)
                for m in legacy_names:
                    self.assertEqual(on_disk["models"]["cn"][m]["status"], "deprecated")
                    self.assertNotIn("Please update your client", on_disk["models"]["cn"][m]["error"])
            finally:
                trae_probe.set_health_path(old_path)


if __name__ == "__main__":
    unittest.main()
