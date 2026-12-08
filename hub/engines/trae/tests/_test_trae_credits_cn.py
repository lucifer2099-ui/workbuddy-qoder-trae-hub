# -*- coding: utf-8 -*-
"""Unit tests for Trae CN credits parsing and post-OAuth async refresh."""
import os
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest import mock

TRAE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if TRAE_DIR not in sys.path:
    sys.path.insert(0, TRAE_DIR)

import trae_accounts  # noqa: E402
import trae_tasks  # noqa: E402


class TraeCnCreditsTests(unittest.TestCase):
    def test_digest_entitlement_cn_real_shape_1913(self):
        payload = {
            "realm": "cn",
            "ent_usage": {
                "balance_summary": [{"source": 1, "total_balance": 1913}],
                "doubao_subscription": {"link_status": 0},
                "is_credits_billing": True,
                "is_dollar_usage_billing": False,
                "total_balance": 1913,
                "usage_summary": {
                    "consumed_amount": 0,
                    "consumption_ratio": 0,
                    "total_amount": 1913,
                },
                "user_entitlement_pack_list": [
                    {
                        "display_desc": "积分返还",
                        "entitlement_base_info": {
                            "end_time": 1797400800,
                            "product_extra": {
                                "package_extra": {
                                    "package_name": "福利积分",
                                    "quota": {"credits_limit": 13},
                                }
                            },
                            "quota": {"credits_limit": 13},
                        },
                        "expire_time": 1797400800,
                        "status": 0,
                        "usage": {},
                    },
                    {
                        "display_desc": "每月登录赠送",
                        "entitlement_base_info": {
                            "end_time": 1798732799,
                            "quota": {"credits_limit": 500},
                        },
                        "expire_time": 1798732799,
                        "status": 1,
                        "usage": {},
                    },
                ],
            },
            "pay_status": None,
            "errors": [],
        }
        digest = trae_tasks._digest_entitlement(payload, "unit-test")
        self.assertTrue(digest["ok"])
        self.assertEqual(digest["remain"], 1913)
        self.assertEqual(digest["total"], 1913)
        self.assertEqual(digest["plan"], "积分返还")

        acct = SimpleNamespace(usage_updated_at=0)
        summary = trae_tasks._credits_from_entitlement(payload, acct)
        self.assertIsNotNone(summary)
        self.assertTrue(summary["quota_known"])
        self.assertEqual(summary["remain"], 1913)
        self.assertEqual(summary["size"], 1913)

    def test_digest_entitlement_cn_total_balance_fallback(self):
        payload = {
            "realm": "cn",
            "ent_usage": {
                "total_balance": 1913,
                "balance_summary": [{"source": 1, "total_balance": 1913}],
            },
        }
        digest = trae_tasks._digest_entitlement(payload, "unit-test")
        self.assertTrue(digest["ok"])
        self.assertEqual(digest["remain"], 1913)
        self.assertEqual(digest["total"], 1913)

    def test_digest_entitlement_intl_no_regression(self):
        payload = {
            "realm": "intl",
            "ent_usage": {
                "plan": "Pro",
                "remain": 420,
                "total": 600,
                "user_entitlement_pack_list": [
                    {
                        "display_desc": "Pro",
                        "entitlement_base_info": {
                            "quota": {"advanced_model_request_limit": 600},
                            "end_time": 1800000000,
                        },
                        "usage": {"advanced_model_request_usage": 180},
                    }
                ],
            },
        }
        digest = trae_tasks._digest_entitlement(payload, "unit-test")
        self.assertTrue(digest["ok"])
        self.assertEqual(digest["remain"], 420)
        self.assertEqual(digest["total"], 600)
        self.assertEqual(digest["benefits"][0]["total"], 600)

    def test_normalize_benefit_monthly_login_credits_limit(self):
        item = {
            "display_desc": "每月登录赠送",
            "entitlement_base_info": {
                "end_time": 1798732799,
                "quota": {"credits_limit": 500, "no_bonus_quota": True},
            },
            "expire_time": 1798732799,
            "status": 1,
            "usage": {},
        }
        b = trae_tasks._normalize_benefit(item)
        self.assertIsNotNone(b)
        self.assertEqual(b["name"], "每月登录赠送")
        self.assertEqual(b["total"], 500)
        self.assertEqual(b["remain"], 500)

        item_used = dict(item, usage={"used_amount": 120})
        b2 = trae_tasks._normalize_benefit(item_used)
        self.assertEqual(b2["total"], 500)
        self.assertEqual(b2["remain"], 380)

    def test_schedule_oauth_usage_refresh_async_nonblocking(self):
        with tempfile.TemporaryDirectory() as tmp:
            pool = trae_accounts.AccountPool(tmp)
            done = threading.Event()
            called = []

            def fake_refresh(p, accounts=None, trigger="manual"):
                called.append((p is pool, len(accounts or []), trigger))
                done.set()

            fake_acct = SimpleNamespace(uid="1505702377686347", realm="cn")
            with mock.patch.object(trae_tasks, "task_usage_refresh", side_effect=fake_refresh):
                pool._schedule_oauth_usage_refresh(fake_acct)
                self.assertTrue(done.wait(timeout=3.0))
            self.assertEqual(called, [(True, 1, "oauth_add")])


if __name__ == "__main__":
    unittest.main(verbosity=2)
