# -*- coding: utf-8 -*-
"""trae_risk_guard.py — Trae engine risk-control guards & unified CN SOLO headers.

Mirrors the WorkBuddy risk-control fixes without altering existing routing:
1. Unified CN SOLO headers (eliminates leaked third-party UA & stale 0.1.61 version).
2. Gateway-level sliding-window RPM rate limiter (default 60 RPM; configurable).
3. Per-account / gateway concurrency cap (default 1 per account; configurable).
4. Short-window rapid duplicate POST suppression (default 0.5s; configurable).
"""
from collections import deque
import hashlib
import json
import os
import threading
import time
import urllib.parse

import trae_settings

_RATE_LOCK = threading.Lock()
_RATE_HITS = deque()

_CONC_LOCK = threading.Lock()
_CONC_ACTIVE = {}  # key -> in-flight count

_DUP_LOCK = threading.Lock()
_DUP_SEEN = {}  # fingerprint -> last_seen_monotonic


def build_cn_solo_headers(account, uid, token):
    """Build CN SOLO chat headers using trae_agent_v3 / trae_fingerprint profiles."""
    import trae_fingerprint as _fp
    try:
        import trae_agent_v3 as _av3
    except ImportError:
        _av3 = None

    extra = getattr(account, "extra", None) or {}
    raw_dev = str(extra.get("device_id") or os.environ.get("TRAE_DEVICE_ID") or "").strip()
    raw_mid = str(extra.get("machine_id") or os.environ.get("TRAE_MACHINE_ID") or "").strip()
    if hasattr(_fp, "cn_chat_device"):
        dev, mid = _fp.cn_chat_device(uid, raw_dev, raw_mid)
    else:
        dev = raw_dev or _fp.trae_device_id(uid)
        mid = raw_mid or _fp.trae_machine_id(uid)
    version = str(_av3._client_version() if _av3 is not None else "3.3.100")
    version_code = str(_av3._client_version_code() if _av3 is not None else "")
    try:
        brand = urllib.parse.quote(str(_fp.trae_device_brand() or "All Series"), safe="")
        os_ver = str(_fp.trae_os_version() or "Windows 11 Pro")
    except Exception:
        brand, os_ver = "All Series", "Windows 11 Pro"

    headers = {
        "Accept": "text/event-stream",
        "Content-Type": "application/json",
        "User-Agent": "TraeClient/TTNet",
        "Authorization": "Cloud-IDE-JWT " + token,
        "X-Cloudide-Token": token,
        "X-Ide-Token": token,
        "X-Uid": uid,
        "X-Machine-Id": mid,
        "X-Device-Id": dev,
        "X-App-Id": str(getattr(_av3, "APP_ID", "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8")),
        "App-Version": version,
        "X-App-Version": version,
        "X-Ide-Version": version,
        "X-Ide-Version-Type": "stable",
        "X-Device-Type": "windows",
        "X-OS-Version": os_ver,
        "X-Device-Brand": brand,
        "Request-Traffic-Type": "prod",
    }
    if version_code:
        headers["X-Ide-Version-Code"] = version_code
        headers["X-App-Version-Code"] = version_code
    return headers


def gateway_rate_allow(accounts_dir=None, limit=None, now=None):
    """Sliding 60s gateway-level RPM limiter. Returns (allowed, retry_after_sec)."""
    if limit is None:
        limit = trae_settings.gateway_rate_per_min(accounts_dir) if accounts_dir else 60
    if limit <= 0:
        return True, 0.0
    now = time.monotonic() if now is None else now
    cutoff = now - 60.0
    with _RATE_LOCK:
        while _RATE_HITS and _RATE_HITS[0] <= cutoff:
            _RATE_HITS.popleft()
        if len(_RATE_HITS) >= limit:
            return False, max(1.0, 60.0 - (now - _RATE_HITS[0]))
        _RATE_HITS.append(now)
        return True, 0.0


def request_fingerprint(payload):
    """Stable short fingerprint over (model, messages) for duplicate detection."""
    if not isinstance(payload, dict):
        return ""
    model = str(payload.get("model") or "")
    msgs = payload.get("messages")
    if msgs is None:
        msgs = payload.get("input")
    head = "%s|%s|" % (model, len(msgs) if isinstance(msgs, list) else 0)
    try:
        blob = json.dumps(msgs, sort_keys=True, ensure_ascii=False)
    except Exception:
        blob = repr(msgs)
    return hashlib.sha1((head + blob).encode("utf-8", "replace")).hexdigest()[:16]


def check_duplicate(payload, accounts_dir=None, window=None, now=None):
    """Return (is_dup_rejected, gap_sec, fp). window <= 0 disables rejection."""
    if window is None:
        window = trae_settings.dup_reject_seconds(accounts_dir) if accounts_dir else 0.5
    if window <= 0:
        return False, 0.0, ""
    fp = request_fingerprint(payload)
    if not fp:
        return False, 0.0, ""
    now = time.monotonic() if now is None else now
    with _DUP_LOCK:
        last = _DUP_SEEN.get(fp)
        _DUP_SEEN[fp] = now
        if len(_DUP_SEEN) > 512:
            for k in [k for k, v in list(_DUP_SEEN.items()) if now - v > 60.0]:
                _DUP_SEEN.pop(k, None)
    if last is not None and (now - last) <= window:
        return True, now - last, fp
    return False, 0.0, fp


def acquire_slot(slot_key, accounts_dir=None, limit=None):
    """Acquire a concurrency slot for slot_key (0 = unlimited). Returns bool."""
    if limit is None:
        limit = trae_settings.account_max_concurrent(accounts_dir) if accounts_dir else 1
    if limit <= 0:
        return True
    key = str(slot_key or "__gateway__")
    with _CONC_LOCK:
        cur = _CONC_ACTIVE.get(key, 0)
        if cur >= limit:
            return False
        _CONC_ACTIVE[key] = cur + 1
        return True


def release_slot(slot_key):
    """Release a previously acquired concurrency slot."""
    key = str(slot_key or "__gateway__")
    with _CONC_LOCK:
        cur = _CONC_ACTIVE.get(key, 0)
        if cur <= 1:
            _CONC_ACTIVE.pop(key, None)
        else:
            _CONC_ACTIVE[key] = cur - 1


def reset_state():
    """Clear in-memory guard state (for unit tests)."""
    with _RATE_LOCK:
        _RATE_HITS.clear()
    with _CONC_LOCK:
        _CONC_ACTIVE.clear()
    with _DUP_LOCK:
        _DUP_SEEN.clear()
