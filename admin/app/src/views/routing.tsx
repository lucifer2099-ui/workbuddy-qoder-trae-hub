import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowDown, ArrowUp, Copy, Plus, Route as RouteIcon, Trash2 } from 'lucide-react';
import { Badge, Button, Card, EmptyState, EngineBadge, Input, Switch, TableWrap, Td, Th, Tr } from '@/components/ui';
import { hubRouting, hubRoutingSave, hubRoutePreview, engineModels, type Engine, type RouteAlias, type RoutePreview, type RouteRule, type RoutingDoc } from '@/lib/api';
import { useLang } from '@/lib/i18n';

const ENGINES: Engine[] = ['wb', 'qd', 'trae'];
const REALMS = ['cn', 'intl'] as const;
const PLATFORM_ORDER = ENGINES.flatMap((eng) => REALMS.map((rlm) => ({ eng, rlm, key: `${eng}:${rlm}` })));
const PLATFORM_RANK = new Map(PLATFORM_ORDER.map((p, i) => [p.key, i]));

const DEFAULT_POLICY: RoutingDoc['policy'] = {
  strategy: 'first-available',
  session_affinity: true,
  max_fallbacks: 2,
};

function sortRules(list: RouteRule[]): RouteRule[] {
  return [...list].sort((a, b) => (a.priority - b.priority) || a.name.localeCompare(b.name));
}

function makeRule(existing: RouteRule[]): RouteRule {
  const maxP = existing.reduce((m, r) => Math.max(m, r.priority), 0);
  return {
    id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    name: '新规则',
    enabled: true,
    priority: maxP > 0 ? maxP + 10 : 10,
    match: { models: [], realms: [], engines: [] },
    action: { chain: [{ engine: 'wb', realm: 'cn' }], stop_on_miss: false },
  };
}

function cloneRule(src: RouteRule, existing: RouteRule[]): RouteRule {
  const maxP = existing.reduce((m, r) => Math.max(m, r.priority), src.priority);
  return {
    ...JSON.parse(JSON.stringify(src)) as RouteRule,
    id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    name: src.name + ' (copy)',
    priority: maxP + 10,
  };
}

function formatChain(rule: RouteRule, anyLabel: string): string {
  return (rule.action.chain || [])
    .map((h) => `${h.engine}·${h.realm || anyLabel}`)
    .join(' → ');
}

export default function RoutingView() {
  const { t } = useLang();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['hub-routing'], queryFn: hubRouting, staleTime: 10_000 });
  const doc: RoutingDoc = q.data ?? { rules: [], policy: DEFAULT_POLICY, aliases: [], revision: 0 };

  const modelsQuery = useQuery({
    queryKey: ['routing-model-options'],
    queryFn: async () => {
      const byModel = new Map<string, Set<string>>();
      await Promise.all(
        PLATFORM_ORDER.map(async ({ eng, rlm, key }) => {
          try {
            const res = await engineModels(eng, rlm);
            for (const row of res.data || []) {
              if (row.enabled === false) continue;
              const id = String(row.id || '').trim();
              if (!id) continue;
              const set = byModel.get(id) ?? new Set<string>();
              set.add(key);
              byModel.set(id, set);
            }
          } catch { /* ignore single engine fetch failure */ }
        }),
      );
      return Array.from(byModel.entries())
        .map(([id, set]) => ({
          id,
          platforms: Array.from(set).sort((a, b) => (PLATFORM_RANK.get(a) ?? 99) - (PLATFORM_RANK.get(b) ?? 99)),
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
    },
    staleTime: 60_000,
  });
  const modelEntries = modelsQuery.data ?? [];
  const availableModelIds = useMemo(() => new Set(modelEntries.map((m) => m.id)), [modelEntries]);
  const multiPlatformModels = useMemo(
    () => modelEntries.filter((m) => m.platforms.length > 1),
    [modelEntries],
  );
  const singlePlatformGroups = useMemo(
    () => PLATFORM_ORDER
      .map((p) => ({
        ...p,
        items: modelEntries.filter((m) => m.platforms.length === 1 && m.platforms[0] === p.key),
      }))
      .filter((g) => g.items.length > 0),
    [modelEntries],
  );

  const [draftRules, setDraftRules] = useState<RouteRule[] | null>(null);
  const [draftPolicy, setDraftPolicy] = useState<RoutingDoc['policy'] | null>(null);
  const [draftAliases, setDraftAliases] = useState<RouteAlias[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const [pvModel, setPvModel] = useState('');
  const [pvRealm, setPvRealm] = useState('');
  const [pv, setPv] = useState<RoutePreview | null>(null);

  const rules = useMemo(() => sortRules(draftRules ?? doc.rules), [draftRules, doc.rules]);
  const policy = draftPolicy ?? doc.policy;
  const aliases = draftAliases ?? doc.aliases ?? [];
  const dirty = draftRules !== null || draftPolicy !== null || draftAliases !== null;

  const setRules = (next: RouteRule[]) => {
    setDraftRules(sortRules(next));
    setNotice(null);
  };

  const updatePolicy = (patch: Partial<RoutingDoc['policy']>) => {
    setDraftPolicy({ ...policy, ...patch });
    setNotice(null);
  };

  const updateRule = (id: string, fn: (r: RouteRule) => void) => {
    const next = rules.map((r) => {
      if (r.id !== id) return r;
      const copy = JSON.parse(JSON.stringify(r)) as RouteRule;
      fn(copy);
      return copy;
    });
    setRules(next);
  };

  const moveRule = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= rules.length) return;
    const next = [...rules];
    const tmp = next[index];
    next[index] = next[target];
    next[target] = tmp;
    // Reassign clean ascending priorities (10, 20, 30…) so server sort matches UI order
    const reindexed = next.map((r, i) => ({ ...r, priority: (i + 1) * 10 }));
    setRules(reindexed);
  };

  const toggleMatchItem = (rule: RouteRule, field: 'realms' | 'engines', value: string) => {
    updateRule(rule.id, (r) => {
      const list = r.match[field] || [];
      r.match[field] = list.includes(value) ? list.filter((x) => x !== value) : [...list, value];
    });
  };

  const save = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const saved = await hubRoutingSave({ rules, policy, aliases, revision: doc.revision });
      setDraftRules(null);
      setDraftPolicy(null);
      setDraftAliases(null);
      setNotice({ tone: 'ok', text: t('routing.saved', { rev: saved.revision ?? doc.revision + 1 }) });
      await qc.invalidateQueries({ queryKey: ['hub-routing'] });
    } catch (e) {
      setNotice({ tone: 'err', text: t('routing.saveFailed', { detail: (e as Error)?.message || String(e) }) });
    } finally {
      setBusy(false);
    }
  };

  const runPreview = async () => {
    if (!pvModel.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await hubRoutePreview(pvModel.trim(), pvRealm || undefined);
      setPv(res);
    } catch (e) {
      setNotice({ tone: 'err', text: String((e as Error)?.message || e) });
    } finally {
      setBusy(false);
    }
  };

  const resetDraft = () => {
    setDraftRules(null);
    setDraftPolicy(null);
    setDraftAliases(null);
    setNotice(null);
  };

  const addAlias = () => {
    setDraftAliases([...aliases, { from: '', to: modelEntries[0]?.id || '', enabled: true }]);
    setNotice(null);
  };

  const updateAlias = (idx: number, patch: Partial<RouteAlias>) => {
    const next = aliases.map((a, i) => (i === idx ? { ...a, ...patch } : a));
    setDraftAliases(next);
    setNotice(null);
  };

  const removeAlias = (idx: number) => {
    setDraftAliases(aliases.filter((_, i) => i !== idx));
    setNotice(null);
  };

  const firstLiveHop = pv?.hops.find((h) => h.holds_model && h.ready > 0) ?? pv?.hops[0] ?? null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold text-fg">{t('routing.title')}</h1>
            <Badge tone="neutral">{t('routing.revision', { rev: doc.revision })}</Badge>
          </div>
          <p className="mt-1 max-w-2xl text-xs leading-relaxed text-fg-mute">{t('routing.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {dirty ? (
            <Button size="sm" variant="secondary" disabled={busy} onClick={resetDraft}>
              {t('routing.reset')}
            </Button>
          ) : null}
          <Button size="sm" variant="secondary" icon={<Plus size={14} />} onClick={() => setRules([...rules, makeRule(rules)])}>
            {t('routing.new')}
          </Button>
          <Button size="sm" variant="primary" disabled={!dirty || busy} loading={busy} onClick={() => void save()}>
            {t('routing.save')}
          </Button>
        </div>
      </div>

      {q.isError ? (
        <div role="alert" className="flex items-center gap-2 rounded-md border border-err/40 bg-err-soft px-3 py-2 text-xs text-err">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t('routing.loadFailed', { detail: (q.error as Error)?.message || '' })}</span>
        </div>
      ) : null}

      {dirty ? (
        <div role="status" className="flex items-center gap-2 rounded-md border border-warn/40 bg-warn-soft px-3 py-2 text-xs text-warn">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{t('routing.unsaved')}</span>
        </div>
      ) : null}

      {notice ? (
        <div
          role={notice.tone === 'err' ? 'alert' : 'status'}
          className={`rounded-md border px-3 py-2 text-xs ${
            notice.tone === 'err'
              ? 'border-err/40 bg-err-soft text-err'
              : 'border-ok/40 bg-ok-soft text-ok'
          }`}
        >
          {notice.text}
        </div>
      ) : null}

      {/* ① 全局策略 */}
      <Card title={`① ${t('routing.sec.policy')}`} subtitle={t('routing.sec.policyDesc')}>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="routing-strategy" className="text-xs font-medium text-fg">
              {t('routing.strategy')}
            </label>
            <select
              id="routing-strategy"
              value={policy.strategy}
              onChange={(e) => updatePolicy({ strategy: e.target.value })}
              className="h-9 rounded-md border border-line bg-surface-2 px-2.5 text-xs text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
            >
              <option value="first-available">{t('routing.strategy.firstAvailable')}</option>
              <option value="round-robin">{t('routing.strategy.roundRobin')}</option>
              <option value="fill-first">{t('routing.strategy.fillFirst')}</option>
            </select>
            <p className="text-[11px] text-fg-mute">
              {policy.strategy === 'round-robin'
                ? t('routing.strategy.roundRobinHint')
                : policy.strategy === 'fill-first'
                  ? t('routing.strategy.fillFirstHint')
                  : t('routing.strategy.firstAvailableHint')}
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="routing-max-fallbacks" className="text-xs font-medium text-fg">
              {t('routing.maxFallbacks')}
            </label>
            <Input
              id="routing-max-fallbacks"
              type="number"
              min={0}
              max={8}
              value={policy.max_fallbacks}
              onChange={(e) => updatePolicy({ max_fallbacks: Math.max(0, Math.min(8, Number(e.target.value) || 0)) })}
              className="h-9 w-28 text-xs tnum"
            />
            <p className="text-[11px] text-fg-mute">{t('routing.maxFallbacksHint')}</p>
          </div>

          <div className="flex items-start justify-between gap-3 rounded-md border border-line-faint bg-surface-2/40 px-3 py-2.5">
            <div>
              <p className="text-xs font-medium text-fg">{t('routing.sessionAffinity')}</p>
              <p className="mt-0.5 text-[11px] text-fg-mute">{t('routing.sessionAffinityHint')}</p>
            </div>
            <Switch
              checked={policy.session_affinity}
              label={t('routing.sessionAffinity')}
              onCheckedChange={(v) => updatePolicy({ session_affinity: v })}
            />
          </div>

          <div className="rounded-md border border-line-faint bg-surface-2/40 px-3 py-2.5">
            <p className="text-xs font-medium text-fg">{t('routing.fallbackBehavior')}</p>
            <p className="mt-0.5 text-[11px] text-fg-mute">{t('routing.fallbackBehaviorHint')}</p>
          </div>
        </div>
      </Card>

      {/* ② 路由规则 */}
      <Card
        title={`② ${t('routing.sec.rules')}`}
        subtitle={t('routing.sec.rulesDesc')}
        actions={<Badge tone="neutral">{t('common.count', { n: rules.length })}</Badge>}
      >
        {rules.length === 0 ? (
          <EmptyState
            icon={<RouteIcon size={20} />}
            title={t('routing.empty')}
            action={(
              <Button size="sm" variant="secondary" icon={<Plus size={14} />} onClick={() => setRules([makeRule([])])}>
                {t('routing.emptyAction')}
              </Button>
            )}
          />
        ) : (
          <div className="flex flex-col gap-3">
            {rules.map((rule, idx) => {
              const chain = rule.action.chain || [];
              return (
                <div
                  key={rule.id}
                  data-testid="routing-rule-card"
                  className={`rounded-lg border border-line bg-surface p-3 ${rule.enabled ? '' : 'opacity-65'}`}
                >
                  {/* 规则头：序号 / 优先级 / 可读链路 / 启停 / 排序 / 复制 / 删除 */}
                  <div className="flex flex-wrap items-center gap-2 border-b border-line-faint pb-2.5">
                    <span className="inline-flex h-6 min-w-6 items-center justify-center rounded bg-accent-soft px-1.5 font-mono text-[11px] font-semibold text-accent">
                      #{idx + 1}
                    </span>
                    <Badge tone="neutral">P{rule.priority}</Badge>
                    <Input
                      value={rule.name}
                      aria-label={t('routing.name')}
                      onChange={(e) => updateRule(rule.id, (r) => { r.name = e.target.value; })}
                      className="h-8 w-44 text-xs font-medium"
                    />
                    <span className="rounded bg-surface-2 px-2 py-0.5 font-mono text-[11px] text-fg-dim">
                      {formatChain(rule, t('routing.anyRealm'))}
                    </span>
                    <Badge tone={rule.action.stop_on_miss ? 'warn' : 'info'}>
                      {rule.action.stop_on_miss ? t('routing.stopOnMiss') : t('routing.failOpen')}
                    </Badge>
                    <div className="ml-auto flex items-center gap-1.5">
                      <Switch
                        checked={rule.enabled}
                        label={`${rule.name} ${rule.enabled ? t('routing.enabled') : t('routing.disabled')}`}
                        onCheckedChange={(v) => updateRule(rule.id, (r) => { r.enabled = v; })}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={idx === 0}
                        aria-label={t('routing.moveUp')}
                        title={t('routing.moveUp')}
                        onClick={() => moveRule(idx, -1)}
                      >
                        <ArrowUp size={13} />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={idx === rules.length - 1}
                        aria-label={t('routing.moveDown')}
                        title={t('routing.moveDown')}
                        onClick={() => moveRule(idx, 1)}
                      >
                        <ArrowDown size={13} />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t('routing.duplicate')}
                        title={t('routing.duplicate')}
                        onClick={() => setRules([...rules, cloneRule(rule, rules)])}
                      >
                        <Copy size={13} />
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t('routing.delete')}
                        title={t('routing.delete')}
                        onClick={() => setRules(rules.filter((x) => x.id !== rule.id))}
                      >
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  </div>

                  {/* Match chips 概览 */}
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="text-fg-mute">match:</span>
                    {rule.match.models.length > 0
                      ? rule.match.models.map((m) => (
                        <span key={m} className="rounded-full border border-accent/40 bg-accent-soft px-2 py-0.5 font-mono text-accent">
                          {m}
                        </span>
                      ))
                      : <span className="rounded-full border border-line bg-surface-2 px-2 py-0.5 text-fg-mute">{t('routing.allModels')}</span>}
                    {rule.match.realms.length > 0
                      ? rule.match.realms.map((rlm) => (
                        <span key={rlm} className="rounded-full border border-line bg-surface-2 px-2 py-0.5 font-mono text-fg-dim">
                          realm:{rlm}
                        </span>
                      ))
                      : <span className="rounded-full border border-line-faint bg-surface-2/50 px-2 py-0.5 text-fg-mute">{t('routing.allRealms')}</span>}
                    {rule.match.engines.length > 0
                      ? rule.match.engines.map((eng) => (
                        <EngineBadge key={eng} engine={eng as Engine} />
                      ))
                      : <span className="rounded-full border border-line-faint bg-surface-2/50 px-2 py-0.5 text-fg-mute">{t('routing.allEngines')}</span>}
                  </div>

                  {/* 可编辑区域 */}
                  <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
                    <div className="md:col-span-2">
                      <label className="text-[11px] text-fg-mute">{t('routing.models')}</label>
                      <Input
                        value={rule.match.models.join(', ')}
                        onChange={(e) => updateRule(rule.id, (r) => {
                          r.match.models = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
                        })}
                        placeholder="hy4.1-flash, glm-5.3*"
                        className="mt-1 h-8 text-xs font-mono"
                      />
                    </div>
                    <div>
                      <label className="text-[11px] text-fg-mute">{t('routing.priority')}</label>
                      <Input
                        type="number"
                        value={rule.priority}
                        onChange={(e) => updateRule(rule.id, (r) => { r.priority = Number(e.target.value) || 100; })}
                        className="mt-1 h-8 text-xs tnum"
                      />
                    </div>
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center gap-4 text-[11px]">
                    <div className="flex items-center gap-1.5">
                      <span className="text-fg-mute">{t('routing.realms')}:</span>
                      {REALMS.map((rlm) => {
                        const on = rule.match.realms.includes(rlm);
                        return (
                          <button
                            key={rlm}
                            type="button"
                            onClick={() => toggleMatchItem(rule, 'realms', rlm)}
                            className={`cursor-pointer rounded border px-2 py-0.5 font-mono transition-colors ${
                              on ? 'border-accent bg-accent-soft text-accent' : 'border-line text-fg-mute hover:bg-surface-2'
                            }`}
                          >
                            {rlm}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-fg-mute">{t('routing.engines')}:</span>
                      {ENGINES.map((eng) => {
                        const on = rule.match.engines.includes(eng);
                        return (
                          <button
                            key={eng}
                            type="button"
                            onClick={() => toggleMatchItem(rule, 'engines', eng)}
                            className={`cursor-pointer rounded border px-2 py-0.5 font-mono transition-colors ${
                              on ? 'border-accent bg-accent-soft text-accent' : 'border-line text-fg-mute hover:bg-surface-2'
                            }`}
                          >
                            {eng}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="mt-3">
                    <span className="text-[11px] text-fg-mute">{t('routing.chain')}</span>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2">
                      {chain.map((hop, hi) => (
                        <span key={hi} className="inline-flex items-center gap-1 rounded-full border border-line bg-surface-2 px-2.5 py-1 text-xs">
                          <span className="font-mono text-[10px] text-fg-mute">{hi + 1}.</span>
                          <select
                            value={hop.engine}
                            onChange={(e) => updateRule(rule.id, (r) => { r.action.chain[hi].engine = e.target.value; })}
                            className="bg-transparent text-xs text-fg outline-none"
                          >
                            {ENGINES.map((x) => <option key={x} value={x}>{x}</option>)}
                          </select>
                          <span className="text-fg-mute">/</span>
                          <select
                            value={hop.realm}
                            onChange={(e) => updateRule(rule.id, (r) => { r.action.chain[hi].realm = e.target.value; })}
                            className="bg-transparent text-xs text-fg outline-none"
                          >
                            <option value="">{t('routing.anyRealm')}</option>
                            {REALMS.map((x) => <option key={x} value={x}>{x}</option>)}
                          </select>
                          <button
                            type="button"
                            aria-label="remove hop"
                            className="ml-0.5 cursor-pointer text-fg-mute hover:text-err"
                            onClick={() => updateRule(rule.id, (r) => {
                              r.action.chain.splice(hi, 1);
                              if (!r.action.chain.length) r.action.chain.push({ engine: 'wb', realm: 'cn' });
                            })}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => updateRule(rule.id, (r) => { r.action.chain.push({ engine: 'wb', realm: 'cn' }); })}
                      >
                        {t('routing.addHop')}
                      </Button>
                    </div>
                  </div>

                  <label className="mt-2.5 inline-flex cursor-pointer items-center gap-2 text-xs text-fg-dim">
                    <input
                      type="checkbox"
                      checked={rule.action.stop_on_miss}
                      onChange={(e) => updateRule(rule.id, (r) => { r.action.stop_on_miss = e.target.checked; })}
                    />
                    <span className="font-medium">{t('routing.stopOnMiss')}</span>
                    <span className="text-[11px] text-fg-mute">{t('routing.stopOnMissDesc')}</span>
                  </label>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* ③ 试算 */}
      <Card title={`③ ${t('routing.sec.preview')}`} subtitle={t('routing.sec.previewDesc')}>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={pvModel}
            onChange={(e) => setPvModel(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void runPreview(); }}
            placeholder={t('routing.previewPh')}
            className="h-9 min-w-[240px] flex-1 text-xs font-mono"
          />
          <select
            value={pvRealm}
            onChange={(e) => setPvRealm(e.target.value)}
            aria-label={t('routing.realms')}
            className="h-9 rounded-md border border-line bg-surface-2 px-2.5 text-xs text-fg"
          >
            <option value="">{t('routing.previewRealmAll')}</option>
            <option value="cn">cn</option>
            <option value="intl">intl</option>
          </select>
          <Button size="sm" variant="primary" disabled={busy || !pvModel.trim()} onClick={() => void runPreview()}>
            {t('routing.preview')}
          </Button>
        </div>

        {pv ? (
          <div className="mt-3 rounded-lg border border-line-faint bg-surface-2/40 p-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {pv.alias_from && pv.alias_to ? (
                <Badge tone="info">
                  {t('routing.alias.resolved', { from: pv.alias_from, to: pv.alias_to })}
                </Badge>
              ) : null}
              <Badge tone={pv.matched_name ? 'info' : 'neutral'}>
                {pv.matched_name
                  ? t('routing.previewMatched', { name: pv.matched_name })
                  : t('routing.previewDefault')}
              </Badge>
              {firstLiveHop ? (
                <span className="text-fg-dim">
                  {t('routing.previewFinal', { engine: firstLiveHop.engine, realm: firstLiveHop.realm })}
                </span>
              ) : null}
            </div>

            {pv.hops.length === 0 ? (
              <p className="mt-2 text-xs text-err">{t('routing.previewEmpty')}</p>
            ) : (
              <ol className="mt-2.5 flex flex-col gap-1.5">
                {pv.hops.map((h, i) => {
                  const noReady = h.ready <= 0;
                  const text = noReady
                    ? t('routing.previewHopNoReady', { n: i + 1, engine: h.engine, realm: h.realm })
                    : i === 0
                      ? t('routing.previewHopHit', { n: i + 1, engine: h.engine, realm: h.realm, ready: h.ready })
                      : t('routing.previewHopNext', { n: i + 1, engine: h.engine, realm: h.realm, ready: h.ready });
                  return (
                    <li
                      key={`${h.engine}-${h.realm}-${i}`}
                      className={`flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                        noReady
                          ? 'border-warn/40 bg-warn-soft text-warn'
                          : i === 0
                            ? 'border-ok/40 bg-ok-soft text-ok'
                            : 'border-line bg-surface text-fg-dim'
                      }`}
                    >
                      <EngineBadge engine={h.engine as Engine} />
                      <span>{text}</span>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        ) : null}
      </Card>

      {/* ④ 模型别名映射（from → to） */}
      <Card
        title={`④ ${t('routing.aliasNoteTitle')}`}
        subtitle={t('routing.aliasNoteDesc')}
        actions={(
          <Button size="sm" variant="secondary" icon={<Plus size={14} />} onClick={addAlias}>
            {t('routing.alias.add')}
          </Button>
        )}
      >
        {aliases.length === 0 ? (
          <p className="text-xs text-fg-mute">{t('routing.alias.empty')}</p>
        ) : (
          <TableWrap>
            <thead>
              <tr>
                <Th>{t('routing.alias.from')}</Th>
                <Th>{t('routing.alias.to')}</Th>
                <Th className="w-24 text-center">{t('routing.enabled')}</Th>
                <Th className="w-20 text-right">{t('routing.delete')}</Th>
              </tr>
            </thead>
            <tbody>
              {aliases.map((a, idx) => (
                <Tr key={idx} data-testid="routing-alias-row">
                  <Td>
                    <Input
                      value={a.from}
                      aria-label={t('routing.alias.from')}
                      placeholder="fast-chat"
                      onChange={(e) => updateAlias(idx, { from: e.target.value })}
                      className="h-8 font-mono text-xs"
                    />
                  </Td>
                  <Td>
                    {(() => {
                      const isUnavailable = Boolean(a.to) && !availableModelIds.has(a.to);
                      return (
                        <select
                          value={a.to}
                          aria-label={t('routing.alias.to')}
                          onChange={(e) => updateAlias(idx, { to: e.target.value })}
                          className={`h-8 w-full rounded-md border border-line bg-surface-2 px-2 font-mono text-xs ${
                            isUnavailable ? 'text-fg-mute' : 'text-fg'
                          }`}
                        >
                          <option value="">{t('routing.alias.pickModel')}</option>
                          {isUnavailable ? (
                            <option value={a.to} className="text-fg-mute">
                              {t('routing.alias.unavailableOpt', { model: a.to })}
                            </option>
                          ) : null}
                          {multiPlatformModels.length > 0 ? (
                            <optgroup label={t('routing.alias.groupMulti')}>
                              {multiPlatformModels.map((m) => {
                                const platforms = m.platforms
                                  .map((p) => p.replace(':', '·'))
                                  .join(t('routing.alias.platformSep'));
                                return (
                                  <option key={m.id} value={m.id}>
                                    {t('routing.alias.multiOpt', { model: m.id, platforms })}
                                  </option>
                                );
                              })}
                            </optgroup>
                          ) : null}
                          {singlePlatformGroups.map((g) => (
                            <optgroup
                              key={g.key}
                              label={t(`routing.alias.group.${g.eng}.${g.rlm}`)}
                            >
                              {g.items.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {`${g.eng}·${g.rlm} · ${m.id}`}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                      );
                    })()}
                  </Td>
                  <Td className="text-center">
                    <div className="inline-flex justify-center">
                      <Switch
                        checked={a.enabled}
                        label={`${a.from || 'alias'} ${a.enabled ? t('routing.enabled') : t('routing.disabled')}`}
                        onCheckedChange={(v) => updateAlias(idx, { enabled: v })}
                      />
                    </div>
                  </Td>
                  <Td className="text-right">
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t('routing.delete')}
                      onClick={() => removeAlias(idx)}
                    >
                      <Trash2 size={13} />
                    </Button>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </TableWrap>
        )}
        <p className="mt-2.5 text-[11.5px] leading-relaxed text-fg-mute">
          {t('routing.alias.platformNote')}
        </p>
      </Card>
    </div>
  );
}
