"""route orchestration —— 用户可编辑的路由编排（跨引擎）。

在 router.candidates_for() 给出的「模型 → (引擎, 区域)」候选链之上再加一层规则：

    rules:  按 priority 升序匹配（模型通配 / 区域 / 引擎），命中即用规则给的链
    policy: strategy（first-available / round-robin）+ 会话粘性 + 最大回退次数

设计上刻意**不**改写模型名、不越权账号范围，干跑（preview）无副作用；
命中的规则若整条链都不可用，默认回落默认链（fail-open），除非规则显式
`stop_on_miss: true`（fail-closed）。
"""
import fnmatch
import hashlib
import json
import os
import threading
import time
import uuid

from hub.core import paths

_LOCK = threading.RLock()
STRATEGIES = ("first-available", "round-robin", "fill-first")
DEFAULT_POLICY = {
    "strategy": "first-available",
    "session_affinity": True,
    "max_fallbacks": 2,
}
_RR = {}          # (rule_id, model) -> 上次用的下标，round-robin 用
_FILL_ACTIVE = {} # (scope_key, model) -> (engine, realm) 当前填充优先槽位

#: 会话粘性缓存：(session_key, model) -> (engine, realm, ts)
AFFINITY_TTL_SECONDS = 600.0
AFFINITY_MAX_ENTRIES = 2048
_AFFINITY = {}


def _path():
    return os.path.join(paths.data_root() or paths.hub_dir(), "route-settings.json")


def _clean_list(value, field, limit=64):
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > limit:
        raise ValueError("%s 必须是数组（最多 %d 项）" % (field, limit))
    out = []
    for item in value:
        text = str(item).strip()
        if text and text not in out:
            out.append(text[:120])
    return out


def normalize_rule(item, engines, realms):
    if not isinstance(item, dict):
        raise ValueError("规则必须是对象")
    rid = str(item.get("id") or uuid.uuid4().hex)[:40]
    name = str(item.get("name") or "")[:80]
    match = item.get("match") or {}
    action = item.get("action") or {}
    if not isinstance(match, dict) or not isinstance(action, dict):
        raise ValueError("match/action must be objects")
    if not isinstance(action.get("chain"), list):
        raise ValueError("action.chain must be an array")
    models = _clean_list(match.get("models"), "match.models")
    mrealms = [r for r in _clean_list(match.get("realms"), "match.realms") if r in realms]
    mengines = [e for e in _clean_list(match.get("engines"), "match.engines") if e in engines]
    chain = []
    for hop in (action.get("chain") or [])[:12]:
        if not isinstance(hop, dict):
            continue
        eng = str(hop.get("engine") or "").strip().lower()
        realm = str(hop.get("realm") or "").strip().lower()
        if eng not in engines:
            raise ValueError("chain 里的 engine=%s 不认识" % eng)
        if realm and realm not in realms:
            raise ValueError("chain 里的 realm=%s 不认识" % realm)
        chain.append({"engine": eng, "realm": realm or ""})
    if not chain:
        raise ValueError("规则 %s 的 action.chain 不能为空" % (name or rid))
    return {
        "id": rid,
        "name": name,
        "enabled": bool(item.get("enabled", True)),
        "priority": int(item.get("priority") or 100),
        "match": {"models": models, "realms": mrealms, "engines": mengines},
        "action": {"chain": chain, "stop_on_miss": bool(action.get("stop_on_miss", False))},
    }


def normalize_policy(value):
    value = value or {}
    if not isinstance(value, dict):
        raise ValueError("policy must be an object")
    strategy = str(value.get("strategy") or "first-available")
    if strategy not in STRATEGIES:
        strategy = "first-available"
    try:
        fallbacks = max(0, min(8, int(value.get("max_fallbacks", 2))))
    except (TypeError, ValueError):
        fallbacks = 2
    return {
        "strategy": strategy,
        "session_affinity": bool(value.get("session_affinity", True)),
        "max_fallbacks": fallbacks,
    }


def normalize_aliases(items, real_models=None):
    """校验并规范化模型别名表（禁止链式、禁止成环、禁止与真实模型同名冲突）。"""
    if items is None:
        return []
    if not isinstance(items, list) or len(items) > 256:
        raise ValueError("aliases must be an array of at most 256 items")
    real_set = {str(m).strip().lower() for m in (real_models or ()) if str(m).strip()}
    out = []
    seen_from = set()
    for item in items:
        if not isinstance(item, dict):
            raise ValueError("别名条目必须是对象")
        src = str(item.get("from") or "").strip().lower()[:120]
        dst = str(item.get("to") or "").strip().lower()[:120]
        if not src or not dst:
            raise ValueError("别名的 from 和 to 均不能为空")
        if src == dst:
            raise ValueError("别名 %r 不能指向自身" % src)
        if src in seen_from:
            raise ValueError("别名 %r 重复" % src)
        if real_set and src in real_set:
            raise ValueError("别名 %r 与现有真实模型同名冲突" % src)
        seen_from.add(src)
        out.append({"from": src, "to": dst, "enabled": item.get("enabled", True) is not False})
    # 禁止链式（别名指向别名）与成环
    for entry in out:
        if entry["to"] in seen_from:
            raise ValueError("别名 %r → %r 不能链式指向另一个别名或成环" % (entry["from"], entry["to"]))
    return out


def resolve_alias(model, cfg=None):
    """解析模型别名；返回 (resolved_model, matched_alias_from_or_None)。"""
    raw = str(model or "").strip()
    low = raw.lower()
    if not low:
        return raw, None
    if cfg is None:
        return raw, None
    for entry in (cfg.get("aliases") or []):
        if not entry.get("enabled", True):
            continue
        if str(entry.get("from") or "").strip().lower() == low:
            return str(entry.get("to") or "").strip(), low
    return raw, None


def apply_fill_first(candidates, scope_key, model, policy=None, requested_realm=None):
    """fill-first：优先固定使用上次成功的槽位；若不在候选中则顺延到第 1 个可用槽位。"""
    if not candidates or len(candidates) <= 1:
        return candidates
    if not policy or policy.get("strategy") != "fill-first":
        return candidates
    mk = (str(scope_key or "__default__"), str(model or "").strip().lower())
    with _LOCK:
        active = _FILL_ACTIVE.get(mk)
    if not active or active not in candidates:
        return candidates
    req = str(requested_realm or "").strip().lower()
    if req in ("cn", "intl") and active[1] != req:
        return candidates
    if candidates[0] == active:
        return candidates
    return [active] + [c for c in candidates if c != active]


def record_fill_first(scope_key, model, engine, realm, policy=None):
    """在 fill-first 策略下记录当前活跃槽位；失败换槽成功后固定到新槽位，不回轮。"""
    if not model or not engine:
        return
    if not policy or policy.get("strategy") != "fill-first":
        return
    mk = (str(scope_key or "__default__"), str(model or "").strip().lower())
    with _LOCK:
        _FILL_ACTIVE[mk] = (str(engine).strip().lower(), str(realm or "").strip().lower())


def clear_fill_state():
    """清空 fill-first 活跃槽位状态（测试用）。"""
    with _LOCK:
        _FILL_ACTIVE.clear()


def load(engines, realms):
    """读配置；文件不存在/损坏都回落到默认（面板永远能打开）。"""
    with _LOCK:
        raw = {}
        try:
            with open(_path(), "r", encoding="utf-8") as fh:
                raw = json.load(fh)
        except (OSError, ValueError):
            raw = {}
        rules, seen = [], set()
        for item in (raw.get("rules") or [])[:128]:
            try:
                rule = normalize_rule(item, engines, realms)
            except ValueError:
                continue
            if rule["id"] in seen:
                continue
            seen.add(rule["id"])
            rules.append(rule)
        rules.sort(key=lambda r: (r["priority"], r["name"]))
        try:
            aliases = normalize_aliases(raw.get("aliases"))
        except ValueError:
            aliases = []
        return {"rules": rules, "policy": normalize_policy(raw.get("policy")),
                "aliases": aliases, "revision": raw.get("revision") or 0}


def save(payload, engines, realms, expected_revision=None, real_models=None):
    """整表保存（乐观锁：revision 不符则拒绝）。"""
    with _LOCK:
        current = load(engines, realms)
        if expected_revision is not None and int(expected_revision) != int(current["revision"]):
            raise ValueError("配置已被别处修改（revision %s → %s），请刷新后重试"
                             % (expected_revision, current["revision"]))
        items = payload.get("rules")
        if not isinstance(items, list) or len(items) > 128:
            raise ValueError("rules must be an array of at most 128 items")
        rules = [normalize_rule(x, engines, realms) for x in items]
        ids = [r["id"] for r in rules]
        if len(ids) != len(set(ids)):
            raise ValueError("规则 id 重复")
        rules.sort(key=lambda r: (r["priority"], r["name"]))
        raw_aliases = payload.get("aliases") if "aliases" in payload else current.get("aliases", [])
        aliases = normalize_aliases(raw_aliases, real_models=real_models)
        doc = {"rules": rules, "policy": normalize_policy(payload.get("policy")),
               "aliases": aliases,
               "revision": int(current["revision"]) + 1, "saved_at": int(time.time())}
        os.makedirs(os.path.dirname(_path()), exist_ok=True)
        tmp = _path() + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, _path())
        return doc


def _model_hit(patterns, model):
    if not patterns:
        return True
    for pat in patterns:
        if fnmatch.fnmatchcase(model, pat.lower()):
            return True
    return False


def match_rule(rules, model, realm, engine):
    """返回命中的第一条规则（按 priority）。"""
    model = str(model or "").lower()
    for rule in rules:
        if not rule.get("enabled"):
            continue
        match = rule.get("match") or {}
        if not _model_hit(match.get("models"), model):
            continue
        if match.get("realms") and realm and realm not in match["realms"]:
            continue
        if match.get("engines") and engine and engine not in match["engines"]:
            continue
        return rule
    return None


def _prune_affinity_locked(now):
    expired = [k for k, v in _AFFINITY.items() if now - v[2] >= AFFINITY_TTL_SECONDS]
    for k in expired:
        _AFFINITY.pop(k, None)
    if len(_AFFINITY) >= AFFINITY_MAX_ENTRIES:
        # 淘汰最旧的一批，控制内存上限
        oldest = sorted(_AFFINITY.items(), key=lambda kv: kv[1][2])
        drop_n = len(_AFFINITY) - AFFINITY_MAX_ENTRIES + 1
        for k, _v in oldest[:drop_n]:
            _AFFINITY.pop(k, None)


def session_key(api_key, body=None, headers=None):
    """生成稳定的会话粘性键（不存储明文密钥）。

    优先级：显式会话头（X-Session-Id）/ 请求体 user·session_id·conversation_id → 首条消息内容指纹。
    """
    key_hash = hashlib.sha1(str(api_key or "").encode("utf-8", "replace")).hexdigest()[:12]
    hdr_sid = ""
    if headers:
        for name, val in (headers.items() if hasattr(headers, "items") else ()):
            if str(name).lower() == "x-session-id" and str(val or "").strip():
                hdr_sid = str(val).strip()
                break
    doc = None
    if isinstance(body, (bytes, bytearray)) and body:
        try:
            doc = json.loads(body.decode("utf-8", "replace"))
        except Exception:
            doc = None
    elif isinstance(body, dict):
        doc = body
    ident = hdr_sid
    if not ident and isinstance(doc, dict):
        for field in ("session_id", "conversation_id", "user"):
            val = doc.get(field)
            if isinstance(val, str) and val.strip():
                ident = field + ":" + val.strip()
                break
    if not ident and isinstance(doc, dict):
        msgs = doc.get("messages")
        if isinstance(msgs, list) and msgs:
            try:
                first_blob = json.dumps(msgs[0], sort_keys=True, ensure_ascii=False)
            except Exception:
                first_blob = repr(msgs[0])
            ident = "m0:" + hashlib.sha1(first_blob.encode("utf-8", "replace")).hexdigest()[:16]
    if not ident:
        return ""
    return key_hash + "|" + hashlib.sha1(ident.encode("utf-8", "replace")).hexdigest()[:16]


def get_affinity(sess_key, model, policy=None, now=None):
    """读取尚未过期的粘性槽位 (engine, realm)；无命中或关闭返回 None。"""
    if not sess_key or not model:
        return None
    if policy is not None and not policy.get("session_affinity", True):
        return None
    ts = time.time() if now is None else now
    mk = (sess_key, str(model).strip().lower())
    with _LOCK:
        hit = _AFFINITY.get(mk)
        if not hit:
            return None
        if ts - hit[2] >= AFFINITY_TTL_SECONDS:
            _AFFINITY.pop(mk, None)
            return None
        return (hit[0], hit[1])


def apply_affinity(candidates, sess_key, model, policy=None, now=None, requested_realm=None):
    """若粘性槽位仍在当前候选中，将其提到第 1 跳（其余顺序保留作回退）。

    若客户端显式钉了区域（requested_realm 为 cn/intl），只允许复用同一区域的粘性槽位，
    绝不静默把显式 ?realm=intl 拉回上次的 cn。
    """
    if not candidates or len(candidates) <= 1:
        return candidates, False
    slot = get_affinity(sess_key, model, policy=policy, now=now)
    if not slot or slot not in candidates:
        return candidates, False
    req = str(requested_realm or "").strip().lower()
    if req in ("cn", "intl") and slot[1] != req:
        return candidates, False
    if candidates[0] == slot:
        return candidates, True
    return [slot] + [c for c in candidates if c != slot], True


def record_affinity(sess_key, model, engine, realm, policy=None, now=None):
    """记录成功落点，更新会话粘性（带 TTL 与上限淘汰）。"""
    if not sess_key or not model or not engine:
        return
    if policy is not None and not policy.get("session_affinity", True):
        return
    ts = time.time() if now is None else now
    mk = (sess_key, str(model).strip().lower())
    with _LOCK:
        _prune_affinity_locked(ts)
        _AFFINITY[mk] = (str(engine).strip().lower(), str(realm or "").strip().lower(), ts)


def clear_affinity():
    """清空粘性缓存（测试与排障用）。"""
    with _LOCK:
        _AFFINITY.clear()


def reorder(candidates, model, realm, available, cfg, advance=True):
    """把默认候选链按编排规则重排。

    candidates: [(engine, realm)] 来自 router.candidates_for
    available:  set((engine, realm)) 当前真正可用的组合（快照）
    """
    if not candidates:
        return candidates, None
    rules = (cfg or {}).get("rules") or []
    policy = (cfg or {}).get("policy") or DEFAULT_POLICY
    first_engine = candidates[0][0]
    rule = match_rule(rules, model, realm, first_engine)
    limit = int(policy.get("max_fallbacks") or 0) + 1
    if not rule:
        ordered = apply_fill_first(list(candidates), "__default__", model, policy, requested_realm=realm)
        if policy.get("strategy") == "round-robin" and len(ordered) > 1:
            key = ("__default__", str(model or ""))
            with _LOCK:
                idx = _RR.get(key, 0) % len(ordered)
                if advance:
                    _RR[key] = idx + 1
            ordered = ordered[idx:] + ordered[:idx]
        return ordered[:max(1, limit)], None

    chain = []
    for hop in rule["action"]["chain"]:
        for eng, rl in candidates:
            if eng == hop["engine"] and (not hop["realm"] or rl == hop["realm"]):
                if (eng, rl) not in chain:
                    chain.append((eng, rl))
    if not chain:
        # 规则指向的组合当前都不在候选里 —— fail-open 用默认链，除非显式关闭
        if rule["action"].get("stop_on_miss"):
            return [], rule
        ordered = apply_fill_first(list(candidates), rule["id"], model, policy, requested_realm=realm)
        return ordered[:max(1, limit)], rule

    rest = [c for c in candidates if c not in chain]
    merged = chain + rest
    if policy.get("strategy") == "fill-first":
        merged = apply_fill_first(merged, rule["id"], model, policy, requested_realm=realm)
    elif policy.get("strategy") == "round-robin" and len(merged) > 1:
        key = (rule["id"], str(model or ""))
        with _LOCK:
            idx = _RR.get(key, 0) % len(merged)
            if advance:
                _RR[key] = idx + 1
        merged = merged[idx:] + merged[:idx]
    return merged[:max(1, limit)], rule


def preview(model, realm, engines, realms, snapshot_ready, snapshot_holds, candidates_for):
    """干跑：命中哪条规则、最终链长什么样、每一跳是否可用。无副作用。"""
    cfg = load(engines, realms)
    resolved_model, alias_from = resolve_alias(model, cfg)
    base = list(candidates_for(resolved_model, realm) or [])
    available = set((e, r) for (e, r) in base if snapshot_holds(e, r, resolved_model))
    ordered, rule = reorder(base, resolved_model, realm, available, cfg, advance=False)
    hops = []
    for eng, rl in ordered:
        hops.append({"engine": eng, "realm": rl,
                     "ready": int((snapshot_ready or {}).get(eng) or 0),
                     "holds_model": (eng, rl) in available})
    out = {"model": resolved_model, "realm": realm, "matched_rule": (rule or {}).get("id"),
           "matched_name": (rule or {}).get("name"), "hops": hops,
           "policy": cfg["policy"], "rules_total": len(cfg["rules"])}
    if alias_from:
        out["alias_from"] = alias_from
        out["alias_to"] = resolved_model
    return out