import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertTriangle, Brain, Boxes, Eye, RefreshCw, Search, Wrench } from 'lucide-react';
import { Button, Card, EmptyState, EngineBadge, Input, SkeletonRows, Switch, TableWrap, Td, Th, Tr, useToast } from '@/components/ui';
import { useLang, type Lang } from '@/lib/i18n';
import {
  ENGINE_LABELS, ENGINES, engineModels, hubHealth, hubModelsState,
  hubSetModelEnabled, hubSetModelsEnabledBulk,
  type Engine, type HubModelsState, type ModelRow, type ModelToggleItem, type Realm, type WbModelPromotion,
} from '@/lib/api';

const VIRTUAL_THRESHOLD = 40;

type RateInfo = {
  value?: number;
  free: boolean;
  freeFrom?: string;
  freeUntil?: string;
  freeNoExpiry?: boolean;
  peak?: number;
  valley?: number;
  original?: number;
  window?: string;
  badgeZh?: string;
  badgeEn?: string;
};

type MergedModel = {
  id: string;
  name: string;
  engines: Engine[];
  rates: Partial<Record<Engine, RateInfo>>;
  rowEnabled: Partial<Record<Engine, boolean>>;
  disabledReasons: Partial<Record<Engine, string>>;
  ctx?: number;
  out?: number;
  vision: boolean;
  tools: boolean;
  reasoning: boolean;
};

function modelSlotKey(eng: Engine, realm: Realm, id: string): string {
  return `${eng}:${realm}:${id.trim().toLowerCase()}`;
}

type TFunc = (k: string, vars?: Record<string, string | number>) => string;

function num(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function finiteNum(v: unknown): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function parseWbCredits(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : undefined;
  if (typeof v !== "string") return undefined;
  const m = v.match(/x?\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function toShanghaiDate(iso?: string | null): string | undefined {
  if (!iso || typeof iso !== "string") return undefined;
  const d = new Date(iso.trim());
  if (!Number.isFinite(d.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  } catch {
    return undefined;
  }
}

function matchActiveFreePromo(
  modelId: string,
  promos?: WbModelPromotion[],
  nowMs: number = Date.now(),
): WbModelPromotion | undefined {
  if (!promos || promos.length === 0 || !modelId) return undefined;
  const idLower = modelId.trim().toLowerCase();
  for (const p of promos) {
    if (!p || p.enabled === false) continue;
    if (String(p.kind || "").toLowerCase() !== "discount") continue;
    const labelZh = String(p.badge?.label || "");
    const labelEn = String(p.badge?.labelEn || "");
    if (!labelZh.includes("限时免费") && !/free/i.test(labelEn)) continue;
    const ids = p.modelIds || [];
    if (!ids.some((m) => String(m || "").trim().toLowerCase() === idLower)) continue;
    const vfRaw = p.schedule?.validFrom;
    const vuRaw = p.schedule?.validUntil;
    const vfMs = vfRaw ? Date.parse(String(vfRaw)) : NaN;
    const vuMs = vuRaw ? Date.parse(String(vuRaw)) : NaN;
    if (!Number.isFinite(vuMs)) continue;
    if (Number.isFinite(vfMs) && nowMs < vfMs) continue;
    if (nowMs >= vuMs) continue;
    return p;
  }
  return undefined;
}

function extractRate(r: ModelRow, eng: Engine, promos?: WbModelPromotion[]): RateInfo | undefined {
  if (eng === "wb") {
    const val = parseWbCredits(r.credits);
    const promo = matchActiveFreePromo(String(r.id || ""), promos);
    if (promo) {
      return {
        value: val,
        free: true,
        freeFrom: toShanghaiDate(promo.schedule?.validFrom),
        freeUntil: toShanghaiDate(promo.schedule?.validUntil),
      };
    }
    if (val === undefined) return undefined;
    return { value: val, free: val === 0 };
  }
  if (eng === "qd") {
    const val = finiteNum(r.price_factor);
    const peak = finiteNum(r.price_factor_peak);
    const valley = finiteNum(r.price_factor_valley);
    const original = finiteNum(r.original_price_factor);
    const isFree = r.is_free === true || val === 0;
    if (val === undefined && !isFree && peak === undefined && valley === undefined && original === undefined) {
      return undefined;
    }
    const winRaw = typeof r.off_peak_window === "string" && r.off_peak_window.trim()
      ? r.off_peak_window.trim()
      : (r.off_peak?.window_start && r.off_peak?.window_end
        ? `${r.off_peak.window_start}-${r.off_peak.window_end}`
        : (r.promotion?.window_start && r.promotion?.window_end
          ? `${r.promotion.window_start}-${r.promotion.window_end}`
          : undefined));
    const promoBadge = r.promotion?.badge;
    const badgeZh = (promoBadge && typeof promoBadge === "object" ? promoBadge.zh : undefined)
      ?? (typeof r.off_peak?.badge === "string" ? r.off_peak.badge : undefined);
    const badgeEn = (promoBadge && typeof promoBadge === "object" ? promoBadge.en : undefined)
      ?? (typeof r.off_peak?.badge_en === "string" ? r.off_peak.badge_en : undefined);
    return {
      value: val,
      free: isFree,
      freeNoExpiry: isFree,
      peak,
      valley,
      original,
      window: winRaw,
      badgeZh,
      badgeEn,
    };
  }
  // trae
  const val = finiteNum(r.consumption_rate);
  const original = finiteNum(r.original_price_factor);
  const isFree = r.is_free === true || val === 0;
  if (val === undefined && !isFree && original === undefined) return undefined;
  return { value: val, free: isFree, original };
}

function fmtRateVal(n: number): string {
  return n.toFixed(2) + "x";
}

function formatSingleRate(info: RateInfo, lang: Lang, t: TFunc): { label: string; title: string } {
  const base = info.value ?? info.peak;
  const hasValleyDiff = info.valley !== undefined && base !== undefined && Math.abs(info.valley - base) > 1e-9;
  const hasOrigDiff = info.original !== undefined && base !== undefined && Math.abs(info.original - base) > 1e-9;

  let label: string;
  if (info.free) {
    label = info.freeUntil
      ? t("models.rate.freeUntil", { date: info.freeUntil })
      : t("models.rate.free");
  } else if (base !== undefined) {
    label = fmtRateVal(base);
    if (hasValleyDiff) {
      label += t("models.rate.offPeak", { v: fmtRateVal(info.valley!) });
    } else if (hasOrigDiff) {
      label += t("models.rate.original", { v: fmtRateVal(info.original!) });
    }
  } else {
    label = "—";
  }

  const tipParts: string[] = [];
  if (info.free) {
    if (info.freeUntil) {
      const range = info.freeFrom
        ? t("models.rate.freeRange", { from: info.freeFrom, to: info.freeUntil })
        : t("models.rate.freeUntil", { date: info.freeUntil });
      const origVal = info.original !== undefined && info.original > 0
        ? info.original
        : (info.value !== undefined && info.value > 0 ? info.value : undefined);
      tipParts.push(origVal !== undefined ? range + t("models.rate.freeOrigSingle", { v: fmtRateVal(origVal) }) : range);
      return { label, title: tipParts.join(" · ") };
    }
    tipParts.push(t("models.rate.freeCurrent"));
    if (info.freeNoExpiry) {
      tipParts.push(t("models.rate.freeNoExpiry"));
    }
    const hasPeakValley = info.peak !== undefined && info.valley !== undefined && Math.abs(info.valley - info.peak) > 1e-9;
    if (hasPeakValley) {
      tipParts.push(t("models.rate.freeOrigPeakValley", { p: fmtRateVal(info.peak!), v: fmtRateVal(info.valley!) }));
    } else if (info.original !== undefined && info.original > 0) {
      tipParts.push(t("models.rate.freeOriginal", { v: fmtRateVal(info.original) }));
    } else if (info.value !== undefined && info.value > 0) {
      tipParts.push(t("models.rate.freeOriginal", { v: fmtRateVal(info.value) }));
    } else if (info.peak !== undefined && info.peak > 0) {
      tipParts.push(t("models.rate.freeOrigPeak", { p: fmtRateVal(info.peak) }));
    } else if (info.valley !== undefined && info.valley > 0) {
      tipParts.push(t("models.rate.freeOrigValley", { v: fmtRateVal(info.valley) }));
    }
    if (info.window) {
      tipParts.push(t("models.rate.offPeakWindow", { w: info.window }));
    }
    return { label, title: tipParts.join(" · ") };
  }
  if (info.peak !== undefined && (hasValleyDiff || info.valley !== undefined)) {
    tipParts.push(t("models.rate.peak", { v: fmtRateVal(info.peak) }));
  }
  if (info.valley !== undefined && hasValleyDiff) {
    tipParts.push(t("models.rate.valley", { v: fmtRateVal(info.valley) }));
  }
  if (info.window) {
    tipParts.push(t("models.rate.window", { w: info.window }));
  }
  if (hasOrigDiff) {
    tipParts.push(t("models.rate.origTip", { v: fmtRateVal(info.original!) }));
  }
  const badge = lang === "en" ? info.badgeEn : info.badgeZh;
  if (badge) tipParts.push(badge);

  return { label, title: tipParts.join(" · ") };
}

function buildRateSummary(r: MergedModel, lang: Lang, t: TFunc): { text: string; title: string; isFreeOnly: boolean; hasRate: boolean } {
  const active = r.engines.filter((e) => r.rates[e] !== undefined);
  if (active.length === 0) return { text: "—", title: "", isFreeOnly: false, hasRate: false };

  if (r.engines.length === 1) {
    const info = r.rates[r.engines[0]]!;
    const f = formatSingleRate(info, lang, t);
    return { text: f.label, title: f.title, isFreeOnly: info.free, hasRate: true };
  }

  const parts: string[] = [];
  const tipParts: string[] = [];
  for (const e of r.engines) {
    const info = r.rates[e];
    if (!info) {
      parts.push(`${e} —`);
      continue;
    }
    const f = formatSingleRate(info, lang, t);
    parts.push(`${e} ${f.label}`);
    tipParts.push(`${e}: ${f.title || f.label}`);
  }
  return {
    text: parts.join(" · "),
    title: tipParts.join(" | "),
    isFreeOnly: active.length === r.engines.length && active.every((e) => r.rates[e]?.free),
    hasRate: true,
  };
}

function fmtNum(n?: number): string {
  if (n === undefined) return "—";
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "K";
  return String(n);
}

function toMerged(rows: ModelRow[], eng: Engine, promos?: WbModelPromotion[]): MergedModel[] {
  return rows.map((r) => {
    const caps = (r.capabilities || {}) as Record<string, boolean>;
    const rate = extractRate(r, eng, promos);
    const reason = typeof r.disabled_reason === "string" && r.disabled_reason.trim()
      ? r.disabled_reason.trim()
      : undefined;
    return {
      id: String(r.id || ""),
      name: String(r.name || r.id || ""),
      engines: [eng],
      rates: rate ? { [eng]: rate } : {},
      rowEnabled: { [eng]: r.enabled !== false },
      disabledReasons: reason ? { [eng]: reason } : {},
      ctx: num(r.context_length) ?? num(r.context_window),
      out: num(r.max_output_tokens) ?? num(r.max_completion_tokens),
      vision: !!(caps.vision ?? r.supports_vision),
      tools: !!(caps.tool_calls ?? r.supports_tool_calls),
      reasoning: !!(caps.reasoning ?? r.supports_reasoning),
    };
  });
}

export default function ModelsView() {
  const { t, lang } = useLang();
  const toast = useToast();
  const qc = useQueryClient();
  const [scope, setScope] = useState<"all" | Engine>("all");
  const [realm, setRealm] = useState<Realm>("cn");
  const [usage, setUsage] = useState<"all" | "on" | "off">("all");
  const [q, setQ] = useState("");
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [caps, setCaps] = useState<{ vision: boolean; tools: boolean; reasoning: boolean }>({
    vision: false, tools: false, reasoning: false,
  });

  const targets: Engine[] = scope === "all" ? [...ENGINES] : [scope];

  const models = useQuery({
    queryKey: ["models", realm, scope],
    queryFn: async () => {
      const out: MergedModel[] = [];
      const failed: Engine[] = [];
      for (const eng of targets) {
        try {
          const data = await engineModels(eng, realm);
          out.push(...toMerged((data.data || []) as ModelRow[], eng, data.model_promotions));
        } catch { failed.push(eng); }
      }
      return { rows: out, failed };
    },
  });

  const health = useQuery({ queryKey: ["hub-health"], queryFn: hubHealth });

  const modelsState = useQuery({
    queryKey: ["hub-models-state"],
    queryFn: hubModelsState,
  });

  const hasAuthoritativeState = Array.isArray(modelsState.data?.disabled_models);
  const disabledSet = useMemo(() => {
    const raw = modelsState.data?.disabled_models ?? [];
    return new Set(raw.map((k) => String(k).trim().toLowerCase()));
  }, [modelsState.data]);

  const isSlotEnabled = (r: MergedModel, eng: Engine): boolean => {
    if (hasAuthoritativeState) {
      return !disabledSet.has(modelSlotKey(eng, realm, r.id));
    }
    return r.rowEnabled[eng] !== false;
  };

  const realmLabel = t(realm === "cn" ? "realm.cn.short" : "realm.intl.short");

  const toggleOne = useMutation({
    mutationFn: ({ eng, id, enabled }: { eng: Engine; id: string; enabled: boolean }) =>
      hubSetModelEnabled({ engine: eng, realm, model: id }, enabled),
    onMutate: async ({ eng, id, enabled }) => {
      const k = modelSlotKey(eng, realm, id);
      setPendingKey(k);
      await qc.cancelQueries({ queryKey: ["hub-models-state"] });
      const prev = qc.getQueryData<HubModelsState>(["hub-models-state"]);
      const nextSet = new Set((prev?.disabled_models ?? []).map((s) => s.toLowerCase()));
      if (enabled) nextSet.delete(k);
      else nextSet.add(k);
      qc.setQueryData<HubModelsState>(["hub-models-state"], {
        ok: true,
        disabled_models: Array.from(nextSet).sort(),
      });
      return { prev };
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.prev !== undefined) qc.setQueryData(["hub-models-state"], ctx.prev);
      toast.push("err", t("common.saveFailed", { detail: (err as Error)?.message || "" }));
    },
    onSuccess: (res, { eng, id, enabled }) => {
      if (Array.isArray(res?.disabled_models)) {
        qc.setQueryData<HubModelsState>(["hub-models-state"], {
          ok: true,
          disabled_models: res.disabled_models,
        });
      }
      toast.push(
        "ok",
        t(enabled ? "models.switch.enabled" : "models.switch.disabled", {
          realm: realmLabel,
          engine: ENGINE_LABELS[eng],
          model: id,
        }),
      );
    },
    onSettled: () => setPendingKey(null),
  });

  const bulkToggle = useMutation({
    mutationFn: ({ items, enabled }: { items: ModelToggleItem[]; enabled: boolean }) =>
      hubSetModelsEnabledBulk(items, enabled),
    onMutate: async ({ items, enabled }) => {
      await qc.cancelQueries({ queryKey: ["hub-models-state"] });
      const prev = qc.getQueryData<HubModelsState>(["hub-models-state"]);
      const nextSet = new Set((prev?.disabled_models ?? []).map((s) => s.toLowerCase()));
      for (const it of items) {
        const k = modelSlotKey(it.engine, it.realm, it.model);
        if (enabled) nextSet.delete(k);
        else nextSet.add(k);
      }
      qc.setQueryData<HubModelsState>(["hub-models-state"], {
        ok: true,
        disabled_models: Array.from(nextSet).sort(),
      });
      return { prev };
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.prev !== undefined) qc.setQueryData(["hub-models-state"], ctx.prev);
      toast.push("err", t("common.saveFailed", { detail: (err as Error)?.message || "" }));
    },
    onSuccess: (res, { items, enabled }) => {
      if (Array.isArray(res?.disabled_models)) {
        qc.setQueryData<HubModelsState>(["hub-models-state"], {
          ok: true,
          disabled_models: res.disabled_models,
        });
      }
      toast.push("ok", t(enabled ? "models.bulk.enabledAll" : "models.bulk.disabledAll", { n: items.length }));
    },
  });

  const readyEngines = useMemo(() => {
    const engines = health.data?.engines ?? {};
    return new Set(ENGINES.filter((e) => (Number(engines[e]?.accounts_ready) || 0) > 0));
  }, [health.data]);

  const merged = useMemo(() => {
    const byId = new Map<string, MergedModel>();
    for (const r of models.data?.rows ?? []) {
      const prev = byId.get(r.id);
      if (!prev) {
        byId.set(r.id, {
          ...r,
          engines: [...r.engines],
          rates: { ...r.rates },
          rowEnabled: { ...r.rowEnabled },
          disabledReasons: { ...r.disabledReasons },
        });
        continue;
      }
      const engines = Array.from(new Set([...prev.engines, ...r.engines]));
      const rates: Partial<Record<Engine, RateInfo>> = { ...prev.rates };
      const rowEnabled: Partial<Record<Engine, boolean>> = { ...prev.rowEnabled };
      const disabledReasons: Partial<Record<Engine, string>> = { ...prev.disabledReasons };
      for (const eng of r.engines) {
        if (r.rates[eng] && !rates[eng]) {
          rates[eng] = r.rates[eng];
        }
        if (rowEnabled[eng] === undefined && r.rowEnabled[eng] !== undefined) {
          rowEnabled[eng] = r.rowEnabled[eng];
        }
        if (r.disabledReasons[eng] && !disabledReasons[eng]) {
          disabledReasons[eng] = r.disabledReasons[eng];
        }
      }
      byId.set(r.id, {
        ...prev,
        engines,
        rates,
        rowEnabled,
        disabledReasons,
        ctx: prev.ctx ?? r.ctx,
        out: prev.out ?? r.out,
        vision: prev.vision || r.vision,
        tools: prev.tools || r.tools,
        reasoning: prev.reasoning || r.reasoning,
      });
    }
    return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
  }, [models.data]);

  /** 搜索 + 能力筛选后的行（尚未按在用/不在用筛），用于统计两态各多少条 */
  const baseRows = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return merged.filter((r) => {
      if (kw && !(r.name + " " + r.id).toLowerCase().includes(kw)) return false;
      if (caps.vision && !r.vision) return false;
      if (caps.tools && !r.tools) return false;
      if (caps.reasoning && !r.reasoning) return false;
      return true;
    });
  }, [merged, q, caps]);

  /** 行内任一引擎槽位启用即算「在用」；全部槽位禁用才算「不在用」 */
  const usageCounts = useMemo(() => {
    let on = 0;
    for (const r of baseRows) {
      if (r.engines.some((e) => isSlotEnabled(r, e))) on += 1;
    }
    return { on, off: baseRows.length - on };
  }, [baseRows, disabledSet, hasAuthoritativeState, realm]);

  const rows = useMemo(() => {
    if (usage === "all") return baseRows;
    return baseRows.filter((r) => {
      const anyOn = r.engines.some((e) => isSlotEnabled(r, e));
      return usage === "on" ? anyOn : !anyOn;
    });
  }, [baseRows, usage, disabledSet, hasAuthoritativeState, realm]);

  const visibleItems = useMemo<ModelToggleItem[]>(() => {
    const seen = new Set<string>();
    const out: ModelToggleItem[] = [];
    for (const r of rows) {
      for (const eng of r.engines) {
        const k = modelSlotKey(eng, realm, r.id);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ engine: eng, realm, model: r.id });
      }
    }
    return out;
  }, [rows, realm]);

  const disabledInView = useMemo(() => {
    let n = 0;
    for (const r of rows) {
      for (const eng of r.engines) {
        if (!isSlotEnabled(r, eng)) n += 1;
      }
    }
    return n;
  }, [rows, disabledSet, hasAuthoritativeState, realm]);

  const disabledTotal = hasAuthoritativeState ? disabledSet.size : disabledInView;

  const callable = rows.filter((r) => r.engines.some((e) => readyEngines.has(e) && isSlotEnabled(r, e))).length;
  /** 用于把上下文/输出画成相对细条（对数刻度，否则 1M 与 4K 差 250 倍没法同屏看） */
  const failed = models.data?.failed ?? [];

  const toggleCap = (key: keyof typeof caps) => setCaps((c) => ({ ...c, [key]: !c[key] }));
  const busyAll = bulkToggle.isPending;

  return (
    <div className="flex flex-col gap-4">
      <Card
        title={t("models.title")}
        subtitle={t("models.desc")}
        actions={(
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={visibleItems.length === 0 || busyAll || disabledInView === 0}
              loading={busyAll && bulkToggle.variables?.enabled === true}
              onClick={() => bulkToggle.mutate({ items: visibleItems, enabled: true })}
            >
              {t("models.bulk.enableAll")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={visibleItems.length === 0 || busyAll || disabledInView === visibleItems.length}
              loading={busyAll && bulkToggle.variables?.enabled === false}
              onClick={() => bulkToggle.mutate({ items: visibleItems, enabled: false })}
            >
              {t("models.bulk.disableAll")}
            </Button>
            <Button size="sm" variant="secondary" icon={<RefreshCw size={14} />} loading={models.isFetching || modelsState.isFetching}
              onClick={() => { void models.refetch(); void modelsState.refetch(); }}>
              {t("common.refresh")}
            </Button>
          </div>
        )}
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div role="tablist" aria-label={t("engine.label")} className="flex gap-1 rounded-md border border-line p-0.5">
            {(["all", ...ENGINES] as const).map((s) => (
              <button
                key={s}
                role="tab"
                aria-selected={scope === s}
                onClick={() => setScope(s)}
                className={
                  "min-h-11 cursor-pointer rounded px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
                  (scope === s ? "bg-accent-soft font-medium text-accent" : "text-fg-dim hover:bg-surface-2")
                }
              >
                {s === "all" ? t("engine.merge") : ENGINE_LABELS[s]}
              </button>
            ))}
          </div>
          <div role="tablist" aria-label={t("models.col.realm")} className="flex gap-1 rounded-md border border-line p-0.5">
            {(["cn", "intl"] as Realm[]).map((r) => (
              <button
                key={r}
                role="tab"
                aria-selected={realm === r}
                onClick={() => setRealm(r)}
                className={
                  "min-h-11 cursor-pointer rounded px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
                  (realm === r ? "bg-accent-soft font-medium text-accent" : "text-fg-dim hover:bg-surface-2")
                }
              >
                {t(r === "cn" ? "realm.cn.short" : "realm.intl.short")}
              </button>
            ))}
          </div>
          <div role="group" aria-label={t("models.usage.label")} className="flex gap-1 rounded-md border border-line p-0.5">
            {(["all", "on", "off"] as const).map((u) => (
              <button
                key={u}
                type="button"
                aria-pressed={usage === u}
                aria-label={t("models.usage." + u)}
                onClick={() => setUsage(u)}
                className={
                  "inline-flex min-h-11 cursor-pointer items-center gap-1 rounded px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
                  (usage === u ? "bg-accent-soft font-medium text-accent" : "text-fg-dim hover:bg-surface-2")
                }
              >
                <span>{t("models.usage." + u)}</span>
                {u !== "all" ? (
                  <span aria-hidden="true" className="tnum text-[10px] opacity-70">
                    {u === "on" ? usageCounts.on : usageCounts.off}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
          <div className="flex gap-1">
            {(["vision", "tools", "reasoning"] as const).map((k) => (
              <button
                key={k}
                aria-pressed={caps[k]}
                onClick={() => toggleCap(k)}
                className={
                  "min-h-11 cursor-pointer rounded border px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
                  (caps[k] ? "border-accent bg-accent-soft text-accent" : "border-line text-fg-dim hover:bg-surface-2")
                }
              >
                {t("models.cap." + k)}
              </button>
            ))}
          </div>
          <div className="relative ml-auto w-full sm:w-64">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-mute" aria-hidden="true" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} className="h-11 pl-8 text-xs"
              placeholder={t("accounts.searchPlaceholder")} aria-label={t("common.search")} />
          </div>
        </div>

        <p className="mb-2 text-xs text-fg-mute tnum">
          {realmLabel}
          <span className="mx-1">·</span>
          {t("common.count", { n: rows.length })}
          <span className="mx-1">·</span>
          {t("models.callable", { c: callable })}
          <span className="mx-1">·</span>
          <span className={disabledInView > 0 ? "font-medium text-warn" : undefined}>
            {disabledTotal > disabledInView
              ? t("models.disabledTotal", { d: disabledInView, total: disabledTotal })
              : t("models.disabledCount", { d: disabledInView })}
          </span>
        </p>

        {failed.length ? (
          <div role="status" className="mb-3 flex items-start gap-2 rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-xs text-warn">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span className="mix-space">{t("models.partialWarn", { engines: failed.map((e) => ENGINE_LABELS[e]).join(" / ") })}</span>
          </div>
        ) : null}

        {models.isPending ? <SkeletonRows rows={8} cols={7} /> : null}

        {models.isError ? (
          <div className="flex flex-col items-start gap-2">
            <p className="text-sm text-err">{t("state.errTitle")}</p>
            <Button size="sm" variant="secondary" icon={<RefreshCw size={14} />} onClick={() => void models.refetch()}>
              {t("common.retry")}
            </Button>
          </div>
        ) : null}

        {!models.isPending && !models.isError && rows.length === 0 ? (
          <EmptyState
            icon={<Boxes size={20} />}
            title={t("models.filtered.empty")}
            description={t("models.filtered.emptyDesc")}
            action={<Button size="sm" variant="secondary" onClick={() => { setQ(""); setUsage("all"); setCaps({ vision: false, tools: false, reasoning: false }); }}>{t("models.filtered.reset")}</Button>}
          />
        ) : null}

        {!models.isPending && !models.isError && rows.length > 0 ? (
          <ModelTable
            rows={rows}
            t={t}
            lang={lang}
            realm={realm}
            realmLabel={realmLabel}
            showEngineTag={scope === "all"}
            isSlotEnabled={isSlotEnabled}
            pendingKey={pendingKey}
            busyAll={busyAll}
            onToggle={(eng, id, enabled) => toggleOne.mutate({ eng, id, enabled })}
          />
        ) : null}
      </Card>
    </div>
  );
}

function RateText({ r, lang, t, className = "" }: { r: MergedModel; lang: Lang; t: TFunc; className?: string }) {
  const summary = buildRateSummary(r, lang, t);
  const colorCls = !summary.hasRate
    ? "text-fg-mute"
    : summary.isFreeOnly
      ? "font-medium text-ok"
      : "text-fg-dim";
  return (
    <span
      className={`tnum ${colorCls} ${className}`}
      title={summary.title || undefined}
      aria-label={summary.title ? `${summary.text} (${summary.title})` : undefined}
    >
      {summary.text}
    </span>
  );
}

function SwitchGroup({
  r,
  realm,
  realmLabel,
  showEngineTag,
  isSlotEnabled,
  pendingKey,
  busyAll,
  onToggle,
  t,
}: {
  r: MergedModel;
  realm: Realm;
  realmLabel: string;
  showEngineTag: boolean;
  isSlotEnabled: (r: MergedModel, eng: Engine) => boolean;
  pendingKey: string | null;
  busyAll: boolean;
  onToggle: (eng: Engine, id: string, enabled: boolean) => void;
  t: TFunc;
}) {
  const showLabel = showEngineTag || r.engines.length > 1;
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-2">
      {r.engines.map((eng) => {
        const checked = isSlotEnabled(r, eng);
        const k = modelSlotKey(eng, realm, r.id);
        const disabled = busyAll || pendingKey === k;
        const reason = r.disabledReasons[eng];
        const tip = `${realmLabel} · ${ENGINE_LABELS[eng]} · ${r.id} (${checked ? t("common.enabled") : t("models.status.disabled")})`;
        return (
          <span key={eng} className="inline-flex items-center gap-1" title={tip}>
            {reason ? (
              <span
                className="rounded border border-line bg-surface-2 px-1.5 py-0.5 text-[10px] leading-none text-fg-mute"
                title={reason}
                aria-label={`${t("models.status.needsUpgrade")}: ${reason}`}
              >
                {t("models.status.needsUpgrade")}
              </span>
            ) : null}
            {showLabel ? (
              <span className={`font-mono text-[10px] ${checked ? "text-fg-mute" : "text-warn line-through"}`}>
                {eng}
              </span>
            ) : null}
            <Switch
              checked={checked}
              disabled={disabled}
              label={t("models.switch.label", {
                realm: realmLabel,
                engine: ENGINE_LABELS[eng],
                model: r.id,
              })}
              onCheckedChange={(next) => onToggle(eng, r.id, next)}
            />
          </span>
        );
      })}
    </span>
  );
}

function ModelTable({
  rows,
  t,
  lang,
  realm,
  realmLabel,
  showEngineTag,
  isSlotEnabled,
  pendingKey,
  busyAll,
  onToggle,
}: {
  rows: MergedModel[];
  t: TFunc;
  lang: Lang;
  realm: Realm;
  realmLabel: string;
  showEngineTag: boolean;
  isSlotEnabled: (r: MergedModel, eng: Engine) => boolean;
  pendingKey: string | null;
  busyAll: boolean;
  onToggle: (eng: Engine, id: string, enabled: boolean) => void;
}) {
  /** 细条用对数刻度：1M 与 4K 差 250 倍，线性刻度会让小值看不见 */
  const maxCtx = Math.max(1, ...rows.map((r) => r.ctx ?? 0));
  const maxOut = Math.max(1, ...rows.map((r) => r.out ?? 0));
  const barW = (v: number | undefined, max: number) => (v ? Math.max(3, Math.log10(1 + v) / Math.log10(1 + max) * 100) : 0) + "%";
  const ref = useRef<HTMLDivElement | null>(null);
  const virtual = rows.length > VIRTUAL_THRESHOLD;
  const v = useVirtualizer({
    count: rows.length,
    getScrollElement: () => ref.current,
    estimateSize: () => 40,
    overscan: 10,
    enabled: virtual,
    initialRect: { width: 800, height: 560 },
  });

  if (!virtual) {
    return (
      <TableWrap>
        <thead><tr>
          <Th>{t("models.col.name")}</Th>
          <Th>{t("engine.label")}</Th>
          <Th>{t("models.col.caps")}</Th>
          <Th className="text-right whitespace-nowrap">{t("models.col.rate")}</Th>
          <Th className="text-right">{t("models.col.ctx")}</Th>
          <Th className="text-right">{t("models.col.out")}</Th>
          <Th className="text-right whitespace-nowrap">{t("models.col.status")}</Th>
        </tr></thead>
        <tbody>
          {rows.map((r) => (
            <Row
              key={r.id}
              r={r}
              maxCtx={maxCtx}
              maxOut={maxOut}
              barW={barW}
              lang={lang}
              realm={realm}
              realmLabel={realmLabel}
              showEngineTag={showEngineTag}
              isSlotEnabled={isSlotEnabled}
              pendingKey={pendingKey}
              busyAll={busyAll}
              onToggle={onToggle}
            />
          ))}
        </tbody>
      </TableWrap>
    );
  }

  return (
    <div className="overflow-x-auto rounded-md border border-line">
      <div className="min-w-[1110px]">
      {/* 虚拟滚动分支也要有表头：否则用户不知道各列数字是什么 */}
      <div className="flex items-center gap-3 border-b border-line bg-surface-2 px-3 py-2
                      text-[11px] font-semibold uppercase tracking-wide text-fg-mute">
        <span className="min-w-0 flex-1">{t("models.col.name")}</span>
        <span className="hidden w-28 shrink-0 sm:block">{t("engine.label")}</span>
        <span className="w-14 shrink-0">{t("models.col.caps")}</span>
        <span className="w-[250px] shrink-0 text-right">{t("models.col.rate")}</span>
        <span className="w-[92px] shrink-0 text-right">{t("models.col.ctx")}</span>
        <span className="w-[92px] shrink-0 text-right">{t("models.col.out")}</span>
        <span className="w-[248px] shrink-0 text-right">{t("models.col.status")}</span>
      </div>
      <div ref={ref} className="max-h-[520px] overflow-auto">
      <div style={{ height: v.getTotalSize(), position: "relative" }}>
        {v.getVirtualItems().map((item) => {
          const r = rows[item.index];
          const allDisabled = r.engines.every((e) => !isSlotEnabled(r, e));
          return (
            <div key={r.id}
              style={{ position: "absolute", top: 0, left: 0, right: 0, transform: "translateY(" + item.start + "px)" }}
              className={`flex h-10 items-center gap-3 border-b border-line-faint px-3 text-sm tnum ${allDisabled ? "opacity-60" : ""}`}>
              <span className="min-w-0 flex-1 truncate text-fg">{r.name}</span>
              <span className="hidden w-28 shrink-0 gap-1 sm:flex">
                {r.engines.map((e) => (
                  <span key={e} className={isSlotEnabled(r, e) ? undefined : "opacity-45"}>
                    <EngineBadge engine={e} />
                  </span>
                ))}
              </span>
              <span className="flex w-14 shrink-0 items-center gap-1">
                {r.vision ? <Eye size={12} aria-label={t("models.cap.vision")} className="text-accent" /> : null}
                {r.tools ? <Wrench size={12} aria-label={t("models.cap.tools")} className="text-accent-2" /> : null}
                {r.reasoning ? <Brain size={12} aria-label={t("models.cap.reasoning")} className="text-accent-3" /> : null}
              </span>
              <span className="w-[250px] shrink-0 truncate text-right text-[11px]">
                <RateText r={r} lang={lang} t={t} />
              </span>
              <span className="flex w-[92px] shrink-0 items-center justify-end gap-1.5">
                <span className="h-1 w-10 overflow-hidden rounded-full bg-surface-2">
                  <span className="block h-full rounded-full" style={{ width: barW(r.ctx, maxCtx), background: "var(--accent)" }} />
                </span>
                <span className="w-10 text-right text-[11px] tnum text-fg-mute">{fmtNum(r.ctx)}</span>
              </span>
              <span className="flex w-[92px] shrink-0 items-center justify-end gap-1.5">
                <span className="h-1 w-10 overflow-hidden rounded-full bg-surface-2">
                  <span className="block h-full rounded-full" style={{ width: barW(r.out, maxOut), background: "var(--accent-2)" }} />
                </span>
                <span className="w-10 text-right text-[11px] tnum text-fg-mute">{fmtNum(r.out)}</span>
              </span>
              <span className="flex w-[248px] shrink-0 items-center justify-end">
                <SwitchGroup
                  r={r}
                  realm={realm}
                  realmLabel={realmLabel}
                  showEngineTag={showEngineTag}
                  isSlotEnabled={isSlotEnabled}
                  pendingKey={pendingKey}
                  busyAll={busyAll}
                  onToggle={onToggle}
                  t={t}
                />
              </span>
            </div>
          );
        })}
      </div>
      </div>
      </div>
    </div>
  );
}

function Row({
  r,
  maxCtx,
  maxOut,
  barW,
  lang,
  realm,
  realmLabel,
  showEngineTag,
  isSlotEnabled,
  pendingKey,
  busyAll,
  onToggle,
}: {
  r: MergedModel;
  maxCtx: number;
  maxOut: number;
  barW: (v: number | undefined, max: number) => string;
  lang: Lang;
  realm: Realm;
  realmLabel: string;
  showEngineTag: boolean;
  isSlotEnabled: (r: MergedModel, eng: Engine) => boolean;
  pendingKey: string | null;
  busyAll: boolean;
  onToggle: (eng: Engine, id: string, enabled: boolean) => void;
}) {
  const { t } = useLang();
  const allDisabled = r.engines.every((e) => !isSlotEnabled(r, e));
  return (
    <Tr className={allDisabled ? "opacity-60" : undefined}>
      <Td className="max-w-[260px]">
        <span className="block truncate text-fg">{r.name}</span>
        <span className="block truncate font-mono text-[11px] text-fg-mute">{r.id}</span>
      </Td>
      <Td>
        <span className="flex flex-wrap gap-1">
          {r.engines.map((e) => (
            <span key={e} className={isSlotEnabled(r, e) ? undefined : "opacity-45"}>
              <EngineBadge engine={e} />
            </span>
          ))}
        </span>
      </Td>
      <Td>
        <span className="flex items-center gap-1.5 text-fg-mute">
          {r.vision ? <Eye size={13} aria-label={t("models.cap.vision")} className="text-accent" /> : null}
          {r.tools ? <Wrench size={13} aria-label={t("models.cap.tools")} className="text-accent-2" /> : null}
          {r.reasoning ? <Brain size={13} aria-label={t("models.cap.reasoning")} className="text-accent-3" /> : null}
          {!r.vision && !r.tools && !r.reasoning ? <span className="text-[11px] text-fg-mute">—</span> : null}
        </span>
      </Td>
      <Td className="whitespace-nowrap text-right text-xs">
        <RateText r={r} lang={lang} t={t} />
      </Td>
      <Td className="text-right">
        <span className="inline-flex w-[92px] items-center justify-end gap-1.5">
          <span className="h-1 w-10 overflow-hidden rounded-full bg-surface-2">
            <span className="block h-full rounded-full" style={{ width: barW(r.ctx, maxCtx), background: "var(--accent)" }} />
          </span>
          <span className="w-10 text-right tnum text-fg-dim">{fmtNum(r.ctx)}</span>
        </span>
      </Td>
      <Td className="text-right">
        <span className="inline-flex w-[92px] items-center justify-end gap-1.5">
          <span className="h-1 w-10 overflow-hidden rounded-full bg-surface-2">
            <span className="block h-full rounded-full" style={{ width: barW(r.out, maxOut), background: "var(--accent-2)" }} />
          </span>
          <span className="w-10 text-right tnum text-fg-dim">{fmtNum(r.out)}</span>
        </span>
      </Td>
      <Td className="whitespace-nowrap text-right">
        <SwitchGroup
          r={r}
          realm={realm}
          realmLabel={realmLabel}
          showEngineTag={showEngineTag}
          isSlotEnabled={isSlotEnabled}
          pendingKey={pendingKey}
          busyAll={busyAll}
          onToggle={onToggle}
          t={t}
        />
      </Td>
    </Tr>
  );
}
