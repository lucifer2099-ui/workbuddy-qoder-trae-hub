import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LangProvider } from '@/lib/i18n';
import RoutingView from './routing';

function renderView() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: 0 } } });
  return render(
    <QueryClientProvider client={qc}>
      <LangProvider>
        <RoutingView />
      </LangProvider>
    </QueryClientProvider>,
  );
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  localStorage.setItem('lang', 'zh');
  sessionStorage.setItem('hub-panel-token', 'tk');
});

describe('RoutingView', () => {
  it('空状态渲染四块分区与新建引导', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/hub/routing')) {
        return json({ rules: [], policy: { strategy: 'first-available', session_affinity: true, max_fallbacks: 2 }, revision: 0 });
      }
      return json({});
    }));
    renderView();
    await waitFor(() => expect(screen.getByText(/还没有路由规则/)).toBeInTheDocument());
    expect(screen.getByText(/① 全局策略/)).toBeInTheDocument();
    expect(screen.getByText(/② 路由规则/)).toBeInTheDocument();
    expect(screen.getByText(/③ 试算/)).toBeInTheDocument();
    expect(screen.getByText(/④ 模型别名映射/)).toBeInTheDocument();
  });

  it('按 priority 排序渲染规则、match chip 与可读链路', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      rules: [
        {
          id: 'r2', name: '低优先', enabled: true, priority: 20,
          match: { models: ['glm-*'], realms: ['cn'], engines: ['wb'] },
          action: { chain: [{ engine: 'wb', realm: 'cn' }, { engine: 'qd', realm: 'cn' }], stop_on_miss: false },
        },
        {
          id: 'r1', name: '高优先', enabled: true, priority: 10,
          match: { models: ['hy4.1-flash'], realms: [], engines: [] },
          action: { chain: [{ engine: 'trae', realm: 'intl' }], stop_on_miss: true },
        },
      ],
      policy: { strategy: 'first-available', session_affinity: true, max_fallbacks: 2 },
      revision: 3,
    })));
    renderView();
    await waitFor(() => expect(screen.getAllByTestId('routing-rule-card').length).toBe(2));
    const cards = screen.getAllByTestId('routing-rule-card');
    expect(cards[0].textContent).toContain('P10');
    expect(cards[0].textContent).toContain('hy4.1-flash');
    expect(cards[0].textContent).toContain('trae·intl');
    expect(cards[0].textContent).toContain('命中即止（不回退）');
    expect(cards[1].textContent).toContain('P20');
    expect(cards[1].textContent).toContain('wb·cn → qd·cn');
    expect(cards[1].textContent).toContain('realm:cn');
  });

  it('试算展示命中规则、每跳可用数及 ready=0 提醒', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/routing/preview')) {
        return json({
          model: 'glm-5.3-flash',
          realm: null,
          matched_rule: 'r1',
          matched_name: '测试规则',
          rules_total: 1,
          hops: [
            { engine: 'qd', realm: 'cn', ready: 0, holds_model: true },
            { engine: 'wb', realm: 'cn', ready: 2, holds_model: true },
          ],
        });
      }
      return json({ rules: [], policy: { strategy: 'first-available', session_affinity: true, max_fallbacks: 2 }, revision: 0 });
    }));
    renderView();
    await waitFor(() => expect(screen.getByPlaceholderText(/输入模型名/)).toBeInTheDocument());
    await userEvent.type(screen.getByPlaceholderText(/输入模型名/), 'glm-5.3-flash');
    await userEvent.click(screen.getByRole('button', { name: '试算' }));
    await waitFor(() => expect(screen.getByText('命中规则：测试规则')).toBeInTheDocument());
    expect(screen.getByText('第 1 跳 qd/cn（可用 0 · 后端仍会先尝试再回退）')).toBeInTheDocument();
    expect(screen.getByText('第 2 跳备选 wb/cn（可用 2）')).toBeInTheDocument();
  });

  it('修改全局策略后出现未保存提醒', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      rules: [], policy: { strategy: 'first-available', session_affinity: true, max_fallbacks: 2 }, revision: 1,
    })));
    renderView();
    await waitFor(() => expect(screen.getByLabelText('调度策略')).toBeInTheDocument());
    await userEvent.selectOptions(screen.getByLabelText('调度策略'), 'round-robin');
    expect(screen.getByText(/有未保存的修改/)).toBeInTheDocument();
  });

  it('页面刷新后（无内存口令）保存仍自动携带 sessionStorage 令牌', async () => {
    let sentToken = '';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method || 'GET').toUpperCase();
      if (String(input).includes('/api/hub/routing') && method === 'POST') {
        const hdrs = (init?.headers || {}) as Record<string, string>;
        sentToken = hdrs['X-Panel-Token'] || '';
        return json({ rules: [], policy: { strategy: 'round-robin', session_affinity: true, max_fallbacks: 2 }, revision: 2 });
      }
      return json({ rules: [], policy: { strategy: 'first-available', session_affinity: true, max_fallbacks: 2 }, revision: 1 });
    }));
    renderView();
    await waitFor(() => expect(screen.getByLabelText('调度策略')).toBeInTheDocument());
    await userEvent.selectOptions(screen.getByLabelText('调度策略'), 'round-robin');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(sentToken).toBe('tk'));
    expect(screen.getByText('已保存（版本 r2）')).toBeInTheDocument();
  });

  it('策略支持选择 fill-first，且别名表支持新增、选目标、保存和删除', async () => {
    let serverAliases: { from: string; to: string; enabled: boolean }[] = [];
    let savedPayload: { policy?: { strategy?: string }; aliases?: { from: string; to: string; enabled: boolean }[] } = {};
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url.includes('/api/hub/routing') && method === 'POST') {
        savedPayload = JSON.parse(String(init?.body || '{}'));
        serverAliases = savedPayload.aliases ?? [];
        return json({ ...savedPayload, revision: 2 });
      }
      if (url.includes('/api/hub/routing')) {
        return json({
          rules: [],
          policy: { strategy: savedPayload.policy?.strategy ?? 'first-available', session_affinity: true, max_fallbacks: 2 },
          aliases: serverAliases,
          revision: savedPayload.policy ? 2 : 1,
        });
      }
      if (url.includes('/models')) {
        return json({ data: [{ id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' }] });
      }
      return json({});
    }));
    renderView();
    await waitFor(() => expect(screen.getByLabelText('调度策略')).toBeInTheDocument());

    await userEvent.selectOptions(screen.getByLabelText('调度策略'), 'fill-first');
    expect(screen.getByText(/固定优先使用链上第一个槽位/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '新增别名' }));
    await waitFor(() => expect(screen.getByTestId('routing-alias-row')).toBeInTheDocument());
    await userEvent.type(screen.getByLabelText('别名（客户端请求名）'), 'fast-glm');
    await userEvent.selectOptions(screen.getByLabelText('目标（真实模型）'), 'glm-5.3-flash');

    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(savedPayload.policy?.strategy).toBe('fill-first'));
    expect(savedPayload.aliases).toEqual([{ from: 'fast-glm', to: 'glm-5.3-flash', enabled: true }]);

    await userEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(screen.queryByTestId('routing-alias-row')).toBeNull();
  });

  it('别名目标下拉按平台分组、同名去重合并平台、保留不可用目标并显示说明文案', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/hub/routing')) {
        return json({
          rules: [],
          policy: { strategy: 'first-available', session_affinity: true, max_fallbacks: 2 },
          aliases: [{ from: 'legacy-alias', to: 'offline-model-x', enabled: true }],
          revision: 1,
        });
      }
      if (url.includes('/api/wb/models?realm=cn')) {
        return json({
          data: [
            { id: 'deepseek-v4.1-flash', enabled: true },
            { id: 'hy4.1-flash', enabled: true },
            { id: 'disabled-only-model', enabled: false },
          ],
        });
      }
      if (url.includes('/api/qd/models?realm=cn')) {
        return json({
          data: [
            { id: 'deepseek-v4.1-flash', enabled: true },
            { id: 'Qwen3.8-Max', enabled: true },
          ],
        });
      }
      if (url.includes('/api/trae/models?realm=intl')) {
        return json({ data: [{ id: 'gpt-5-mini', enabled: true }] });
      }
      if (url.includes('/models')) return json({ data: [] });
      return json({});
    }));
    renderView();
    await waitFor(() => expect(screen.getByTestId('routing-alias-row')).toBeInTheDocument());
    expect(screen.getByText('别名只映射到模型名，具体走哪个平台由路由规则决定；需要锁定平台请在路由规则里指定。')).toBeInTheDocument();

    const select = screen.getByLabelText('目标（真实模型）') as HTMLSelectElement;
    await waitFor(() => expect(select.querySelectorAll('optgroup').length).toBeGreaterThanOrEqual(3));

    // Saved unavailable target stays visible and grayed
    const unavailableOpt = Array.from(select.options).find((o) => o.value === 'offline-model-x');
    expect(unavailableOpt?.textContent).toBe('offline-model-x（不可用）');
    expect(select.className).toContain('text-fg-mute');

    // Same-name model deduplicated into a single option listing available platforms
    const multiOpts = Array.from(select.options).filter((o) => o.value === 'deepseek-v4.1-flash');
    expect(multiOpts).toHaveLength(1);
    expect(multiOpts[0].textContent).toBe('deepseek-v4.1-flash（wb·cn、qd·cn）');

    // Single-platform models grouped under platform labels with engine·realm prefix
    const groupLabels = Array.from(select.querySelectorAll('optgroup')).map((g) => g.label);
    expect(groupLabels).toContain('多平台共有');
    expect(groupLabels).toContain('WorkBuddy 国内');
    expect(groupLabels).toContain('Qoder 国内');
    expect(groupLabels).toContain('Trae 国际');
    expect(Array.from(select.options).find((o) => o.value === 'hy4.1-flash')?.textContent).toBe('wb·cn · hy4.1-flash');
    expect(Array.from(select.options).find((o) => o.value === 'Qwen3.8-Max')?.textContent).toBe('qd·cn · Qwen3.8-Max');
    expect(Array.from(select.options).find((o) => o.value === 'gpt-5-mini')?.textContent).toBe('trae·intl · gpt-5-mini');
    // Disabled model excluded from available list
    expect(Array.from(select.options).find((o) => o.value === 'disabled-only-model')).toBeUndefined();
  });
});
