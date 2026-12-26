import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ToastProvider } from '@/components/ui';
import { LangProvider } from '@/lib/i18n';
import ModelsView from './models';

function renderView() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: 0 } } });
  return render(
    <QueryClientProvider client={qc}>
      <LangProvider>
        <ToastProvider>
          <ModelsView />
        </ToastProvider>
      </LangProvider>
    </QueryClientProvider>,
  );
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function mockFetch(handler: (url: string, init?: RequestInit) => Response) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)));
}

const MODELS = {
  data: [
    { id: 'alpha-1', name: 'Alpha 1', capabilities: { vision: true, tool_calls: true, reasoning: false }, context_length: 128000, max_output_tokens: 8192 },
    { id: 'beta-2', name: 'Beta 2', capabilities: { vision: false, tool_calls: false, reasoning: true }, context_length: 32000, max_output_tokens: 4096 },
  ],
};

beforeEach(() => {
  sessionStorage.setItem('hub-panel-token', 'tk');
  localStorage.removeItem('lang');
});

describe('ModelsView', () => {
  it('加载中显示骨架', () => {
    mockFetch(() => json({}));
    renderView();
    expect(document.querySelectorAll('.animate-pulse').length).toBeGreaterThan(0);
  });

  it('合并态下按 id 去重（两家都有的模型只出现一次）', async () => {
    mockFetch((url) => {
      if (url.includes('/health')) return json({ ok: true, engines: {} });
      if (url.includes('/models')) return json(MODELS);
      return json({});
    });
    renderView();
    await waitFor(() => expect(screen.getAllByText('Alpha 1').length).toBe(1));
    expect(screen.getAllByText('Beta 2').length).toBe(1);
  });

  it('搜索过滤生效', async () => {
    mockFetch((url) => (url.includes('/health') ? json({ ok: true, engines: {} }) : json(MODELS)));
    renderView();
    await waitFor(() => expect(screen.getByText('Alpha 1')).toBeInTheDocument());
    await userEvent.type(screen.getByRole('textbox'), 'beta');
    await waitFor(() => expect(screen.queryByText('Alpha 1')).toBeNull());
    expect(screen.getByText('Beta 2')).toBeInTheDocument();
  });

  it('能力筛选（视觉）只留带该能力的模型', async () => {
    mockFetch((url) => (url.includes('/health') ? json({ ok: true, engines: {} }) : json(MODELS)));
    renderView();
    await waitFor(() => expect(screen.getByText('Alpha 1')).toBeInTheDocument());
    const vision = screen.getByRole('button', { name: /vision|视觉/i });
    await userEvent.click(vision);
    await waitFor(() => expect(screen.queryByText('Beta 2')).toBeNull());
    expect(screen.getByText('Alpha 1')).toBeInTheDocument();
  });

  it('部分引擎失败时给告警，不静默空表', async () => {
    mockFetch((url) => {
      if (url.includes('/health')) return json({ ok: true, engines: {} });
      if (url.includes('/wb/models')) return json(MODELS);
      return json({ error: 'down' }, 502);
    });
    renderView();
    await waitFor(() => expect(screen.getByText('Alpha 1')).toBeInTheDocument());
    expect(document.querySelectorAll('[role=status]').length).toBeGreaterThan(0);
  });

  it('倍率列按引擎分别渲染，含峰谷差、原价、免费档、缺失占位与同引擎去重', async () => {
    localStorage.setItem('lang', 'zh');
    mockFetch((url) => {
      if (url.includes('/health')) return json({ ok: true, engines: {} });
      if (url.includes('/wb/models')) {
        return json({
          data: [
            { id: 'shared-m', name: 'Shared Model', credits: 'x0.11' },
            { id: 'free-wb', name: 'Free WB', credits: 'x0.00' },
            { id: 'suffix-wb', name: 'Suffix WB', credits: 'x1.33 credits' },
          ],
        });
      }
      if (url.includes('/qd/models')) {
        return json({
          data: [
            {
              id: 'shared-m',
              name: 'Shared Model',
              price_factor: 0.5,
              price_factor_peak: 0.5,
              price_factor_valley: 0.2,
              off_peak_window: '22:00-08:00',
              promotion: { badge: { zh: '错峰 4 折', en: 'Off-Peak 60% off' } },
            },
            { id: 'free-qd', name: 'Free QD', is_free: true, price_factor: 0.0, original_price_factor: 0.5 },
          ],
        });
      }
      if (url.includes('/trae/models')) {
        return json({
          data: [
            { id: 'shared-m', name: 'Shared Model', consumption_rate: 0.8 },
            { id: 'shared-m', name: 'Shared Model' }, // 同引擎无倍率重复行不得覆盖
            { id: 'orig-trae', name: 'Orig Trae', consumption_rate: 0.5, original_price_factor: 0.8 },
            { id: 'no-rate', name: 'No Rate' },
          ],
        });
      }
      return json({});
    });
    renderView();
    await waitFor(() => expect(screen.getByText('Shared Model')).toBeInTheDocument());

    const mergedRate = screen.getByText('wb 0.11x · qd 0.50x（谷 0.20x） · trae 0.80x');
    expect(mergedRate).toBeInTheDocument();
    expect(mergedRate.getAttribute('title')).toContain('22:00-08:00');
    expect(screen.getByText('1.33x')).toBeInTheDocument();
    expect(screen.getByText('0.50x（原 0.80x）')).toBeInTheDocument();
    expect(screen.getAllByText('免费').length).toBe(2);
    expect(screen.getByText('积分倍率')).toBeInTheDocument();

    const noRateRow = screen.getByText('No Rate').closest('tr');
    expect(noRateRow?.textContent).toContain('—');
  });

  it('英文语言下倍率列使用英文文案', async () => {
    localStorage.setItem('lang', 'en');
    mockFetch((url) => {
      if (url.includes('/health')) return json({ ok: true, engines: {} });
      if (url.includes('/wb/models')) return json({ data: [{ id: 'm1', name: 'M1', credits: 'x0.00' }] });
      if (url.includes('/qd/models')) {
        return json({
          data: [{ id: 'm1', name: 'M1', price_factor: 0.5, price_factor_peak: 0.5, price_factor_valley: 0.2, off_peak_window: '22:00-08:00' }],
        });
      }
      return json({ data: [] });
    });
    renderView();
    await waitFor(() => expect(screen.getByText('M1')).toBeInTheDocument());
    expect(screen.getByText('Credit rate')).toBeInTheDocument();
    expect(screen.getByText('wb Free · qd 0.50x (off-peak 0.20x)')).toBeInTheDocument();
  });

  it('虚拟滚动分支（>40 行）同样渲染积分倍率表头与 45 行容器', async () => {
    localStorage.setItem('lang', 'zh');
    const many = Array.from({ length: 45 }, (_, i) => ({
      id: `m-${String(i).padStart(2, '0')}`,
      name: `Model ${i}`,
      credits: `x${(i * 0.01).toFixed(2)}`,
    }));
    mockFetch((url) => {
      if (url.includes('/health')) return json({ ok: true, engines: {} });
      if (url.includes('/wb/models')) return json({ data: many });
      if (url.includes('/hub/models/state')) return json({ ok: true, disabled_models: ['wb:cn:m-00'] });
      return json({ data: [] });
    });
    renderView();
    await waitFor(() => expect(screen.getByText('积分倍率')).toBeInTheDocument());
    expect(screen.getByText('启用状态')).toBeInTheDocument();
    expect(screen.getByText(/共 45 条/)).toBeInTheDocument();
    expect(screen.getByText('已禁用 1')).toBeInTheDocument();
    // jsdom 无真实布局宽高，虚拟滚动容器总高度仍应按 45 * 40px = 1800px 计算
    expect(document.querySelector('[style*="1800px"]')).not.toBeNull();
  });

  it('默认全部启用，按引擎独立开关互不干扰并更新已禁用计数', async () => {
    localStorage.setItem('lang', 'zh');
    let disabled: string[] = [];
    const calls: unknown[] = [];
    mockFetch((url, init) => {
      if (url.includes('/health')) return json({ ok: true, engines: { wb: { accounts_ready: 1 }, qd: { accounts_ready: 1 } } });
      if (url.includes('/hub/models/state')) return json({ ok: true, disabled_models: disabled });
      if (url.includes('/hub/models/set')) {
        const body = JSON.parse(String(init?.body || '{}')) as { engine?: string; realm?: string; model?: string; enabled?: boolean };
        calls.push(body);
        const k = `${body.engine}:${body.realm}:${body.model}`;
        disabled = body.enabled ? disabled.filter((x) => x !== k) : Array.from(new Set([...disabled, k]));
        return json({ ok: true, disabled_models: disabled });
      }
      if (url.includes('/wb/models')) return json({ data: [{ id: 'shared-1', name: 'Shared 1' }] });
      if (url.includes('/qd/models')) return json({ data: [{ id: 'shared-1', name: 'Shared 1' }] });
      return json({ data: [] });
    });
    renderView();
    await waitFor(() => expect(screen.getByText('Shared 1')).toBeInTheDocument());
    expect(screen.getByText('已禁用 0')).toBeInTheDocument();

    const wbSwitch = screen.getByRole('switch', { name: /国内.*WorkBuddy.*shared-1/ });
    const qdSwitch = screen.getByRole('switch', { name: /国内.*Qoder.*shared-1/ });
    expect(wbSwitch).toHaveAttribute('aria-checked', 'true');
    expect(qdSwitch).toHaveAttribute('aria-checked', 'true');

    await userEvent.click(wbSwitch);
    await waitFor(() => expect(wbSwitch).toHaveAttribute('aria-checked', 'false'));
    expect(qdSwitch).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('已禁用 1')).toBeInTheDocument();
    expect(calls[0]).toMatchObject({ engine: 'wb', realm: 'cn', model: 'shared-1', enabled: false });
  });

  it('批量「全部禁用」与「全部启用」按钮工作正常', async () => {
    localStorage.setItem('lang', 'zh');
    let disabled: string[] = [];
    mockFetch((url, init) => {
      if (url.includes('/health')) return json({ ok: true, engines: {} });
      if (url.includes('/hub/models/state')) return json({ ok: true, disabled_models: disabled });
      if (url.includes('/hub/models/set')) {
        const body = JSON.parse(String(init?.body || '{}')) as { items?: { engine: string; realm: string; model: string }[]; enabled?: boolean };
        const keys = (body.items || []).map((it) => `${it.engine}:${it.realm}:${it.model}`);
        disabled = body.enabled ? disabled.filter((x) => !keys.includes(x)) : Array.from(new Set([...disabled, ...keys]));
        return json({ ok: true, disabled_models: disabled });
      }
      if (url.includes('/wb/models')) return json({ data: [{ id: 'm-a', name: 'Model A' }, { id: 'm-b', name: 'Model B' }] });
      return json({ data: [] });
    });
    renderView();
    await waitFor(() => expect(screen.getByText('Model A')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: '全部禁用' }));
    await waitFor(() => expect(screen.getByText('已禁用 2')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: '全部启用' }));
    await waitFor(() => expect(screen.getByText('已禁用 0')).toBeInTheDocument());
  });

  it('开关保存失败时回滚状态', async () => {
    localStorage.setItem('lang', 'zh');
    mockFetch((url) => {
      if (url.includes('/health')) return json({ ok: true, engines: {} });
      if (url.includes('/hub/models/state')) return json({ ok: true, disabled_models: [] });
      if (url.includes('/hub/models/set')) return json({ error: 'denied' }, 500);
      if (url.includes('/wb/models')) return json({ data: [{ id: 'm-x', name: 'Model X' }] });
      return json({ data: [] });
    });
    renderView();
    await waitFor(() => expect(screen.getByText('Model X')).toBeInTheDocument());
    const sw = screen.getByRole('switch', { name: /WorkBuddy.*m-x/ });
    await userEvent.click(sw);
    await waitFor(() => expect(sw).toHaveAttribute('aria-checked', 'true'));
  });

  it('is_free 模型主文本只显示免费，title 标明原价峰谷且不冲突；disabled_reason 显示需升级标签', async () => {
    localStorage.setItem('lang', 'zh');
    mockFetch((url) => {
      if (url.includes('/health')) return json({ ok: true, engines: { qd: { accounts_ready: 1 } } });
      if (url.includes('/hub/models/state')) return json({ ok: true, disabled_models: [] });
      if (url.includes('/qd/models')) {
        return json({
          data: [
            {
              id: 'Qwen3.8-Max',
              name: 'Qwen3.8-Max',
              is_free: true,
              price_factor: 0.5,
              price_factor_peak: 0.5,
              price_factor_valley: 0.2,
              off_peak_window: '22:00-08:00',
              off_peak: { badge: '错峰 4 折', badge_en: 'Off-Peak 60% off' },
              disabled_reason: '需要升级或购买千问官方套餐开放',
              enabled: true,
            },
            {
              id: 'Qwen4-Max',
              name: 'Qwen4-Max',
              is_free: false,
              price_factor: 0.5,
              price_factor_peak: 0.5,
              price_factor_valley: 0.2,
              off_peak_window: '22:00-08:00',
              enabled: true,
            },
          ],
        });
      }
      return json({ data: [] });
    });
    renderView();
    await waitFor(() => expect(screen.getAllByText('Qwen3.8-Max').length).toBeGreaterThan(0));

    const freeEl = screen.getByText('免费');
    expect(freeEl).toBeInTheDocument();
    expect(freeEl.getAttribute('title')).toBe('当前免费 · 官方未公布到期日 · 原价 峰 0.50x / 谷 0.20x · 错峰时段 22:00-08:00');
    expect(screen.getByText('0.50x（谷 0.20x）')).toBeInTheDocument();

    const upgradeBadge = screen.getByText('需升级');
    expect(upgradeBadge).toBeInTheDocument();
    expect(upgradeBadge.getAttribute('title')).toBe('需要升级或购买千问官方套餐开放');
  });

  it('限免促销区分有效到期日与无促销/已过期免费（不编造或展示过期日期）', async () => {
    localStorage.setItem('lang', 'zh');
    mockFetch((url) => {
      if (url.includes('/health')) return json({ ok: true, engines: { wb: { accounts_ready: 1 } } });
      if (url.includes('/hub/models/state')) return json({ ok: true, disabled_models: [] });
      if (url.includes('/wb/models')) {
        return json({
          data: [
            { id: 'hy4.1-flash', name: 'HY4.1-Flash', credits: 'x0.00' },
            { id: 'hy3', name: 'HY3', credits: 'x0.00' },
            { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.00' },
          ],
          model_promotions: [
            {
              id: 'hy4-flash-free-trial-202612',
              kind: 'discount',
              enabled: true,
              active: true,
              modelIds: ['hy4.1-flash'],
              badge: { label: '限时免费', labelEn: 'Free now' },
              schedule: { timezone: 'Asia/Shanghai', validFrom: '2026-12-01T00:00:00+08:00', validUntil: '2027-02-01T00:00:00+08:00' },
            },
            {
              id: 'deepseek-v4.1-flash-free-now',
              kind: 'discount',
              enabled: true,
              active: true,
              modelIds: ['deepseek-v4.1-flash'],
              badge: { label: '限时免费', labelEn: 'Free now' },
              schedule: { timezone: 'Asia/Shanghai', validFrom: '2026-12-01T00:00:00+08:00', validUntil: '2027-01-01T00:00:00+08:00' },
            },
            {
              id: 'hy3-expired-free',
              kind: 'discount',
              enabled: true,
              active: false,
              modelIds: ['hy3'],
              badge: { label: '限时免费', labelEn: 'Free now' },
              schedule: { timezone: 'Asia/Shanghai', validFrom: '2026-10-01T00:00:00+08:00', validUntil: '2026-11-01T00:00:00+08:00' },
            },
          ],
        });
      }
      return json({ data: [] });
    });
    renderView();
    await waitFor(() => expect(screen.getByText('HY4.1-Flash')).toBeInTheDocument());

    const hy4 = screen.getByText('限时免费 · 至 2027-02-01');
    expect(hy4).toBeInTheDocument();
    expect(hy4.getAttribute('title')).toBe('限时免费 2026-12-01 至 2027-02-01');

    const ds = screen.getByText('限时免费 · 至 2027-01-01');
    expect(ds).toBeInTheDocument();
    expect(ds.getAttribute('title')).toBe('限时免费 2026-12-01 至 2027-01-01');

    const hy3Free = screen.getByText('免费');
    expect(hy3Free).toBeInTheDocument();
    expect(hy3Free.getAttribute('title')).toBe('当前免费');
    expect(hy3Free.getAttribute('title')).not.toContain('2026-11-01');
  });

  it('三态筛选：合并行任一引擎启用算在用、全部禁用算不在用，按钮带数量', async () => {
    localStorage.setItem('lang', 'zh');
    mockFetch((url) => {
      if (url.includes('/health')) return json({ ok: true, engines: {} });
      if (url.includes('/hub/models/state')) {
        return json({ ok: true, disabled_models: ['wb:cn:partial', 'wb:cn:off', 'qd:cn:off'] });
      }
      if (url.includes('/wb/models')) {
        return json({ data: [{ id: 'partial', name: 'Partial Model' }, { id: 'off', name: 'Off Model' }] });
      }
      if (url.includes('/qd/models')) {
        return json({
          data: [
            { id: 'partial', name: 'Partial Model' },
            { id: 'off', name: 'Off Model' },
            { id: 'qd-on', name: 'Qd Only' },
          ],
        });
      }
      return json({ data: [] });
    });
    renderView();
    await waitFor(() => expect(screen.getByText('Partial Model')).toBeInTheDocument());

    const allBtn = screen.getByRole('button', { name: '全部' });
    const onBtn = screen.getByRole('button', { name: '在用' });
    const offBtn = screen.getByRole('button', { name: '不在用' });
    expect(allBtn).toHaveAttribute('aria-pressed', 'true');
    expect(onBtn).toHaveAttribute('aria-pressed', 'false');
    expect(offBtn).toHaveTextContent('1');
    expect(onBtn).toHaveTextContent('2');
    expect(screen.getByText('Off Model')).toBeInTheDocument();
    expect(screen.getByText('Qd Only')).toBeInTheDocument();

    // 在用：partial（wb 禁用 / qd 启用 → 任一启用即在用）与 qd-on
    await userEvent.click(onBtn);
    await waitFor(() => expect(screen.queryByText('Off Model')).toBeNull());
    expect(screen.getByText('Partial Model')).toBeInTheDocument();
    expect(screen.getByText('Qd Only')).toBeInTheDocument();
    expect(onBtn).toHaveAttribute('aria-pressed', 'true');

    // 不在用：只有 off（两个引擎槽位都禁用）
    await userEvent.click(offBtn);
    await waitFor(() => expect(screen.queryByText('Qd Only')).toBeNull());
    expect(screen.getByText('Off Model')).toBeInTheDocument();
    expect(screen.queryByText('Partial Model')).toBeNull();

    await userEvent.click(allBtn);
    await waitFor(() => expect(screen.getByText('Qd Only')).toBeInTheDocument());
    expect(screen.getByText('Partial Model')).toBeInTheDocument();
    expect(screen.getByText('Off Model')).toBeInTheDocument();
  });

  it('在用/不在用与引擎标签页、realm、搜索叠加生效，空结果给空状态', async () => {
    localStorage.setItem('lang', 'zh');
    mockFetch((url) => {
      if (url.includes('/health')) return json({ ok: true, engines: {} });
      if (url.includes('/hub/models/state')) return json({ ok: true, disabled_models: ['qd:cn:beta-2'] });
      if (url.includes('/wb/models')) {
        return json({ data: [{ id: 'alpha-1', name: 'Alpha 1' }, { id: 'beta-2', name: 'Beta 2' }] });
      }
      if (url.includes('/qd/models')) {
        return json({ data: [{ id: 'alpha-1', name: 'Alpha 1' }, { id: 'beta-2', name: 'Beta 2' }] });
      }
      return json({ data: [] });
    });
    renderView();
    await waitFor(() => expect(screen.getByText('Alpha 1')).toBeInTheDocument());

    // 合并页签：beta-2 的 wb 槽位仍启用 → 两条都在用
    await userEvent.click(screen.getByRole('button', { name: '在用' }));
    expect(screen.getByText('Alpha 1')).toBeInTheDocument();
    expect(screen.getByText('Beta 2')).toBeInTheDocument();

    // 切到 Qoder 单引擎页签：按该引擎槽位判定，beta-2 已禁用 → 从「在用」消失
    await userEvent.click(screen.getByRole('tab', { name: 'Qoder' }));
    await waitFor(() => expect(screen.queryByText('Beta 2')).toBeNull());
    expect(screen.getByText('Alpha 1')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '不在用' }));
    await waitFor(() => expect(screen.getByText('Beta 2')).toBeInTheDocument());
    expect(screen.queryByText('Alpha 1')).toBeNull();

    // 叠加搜索：无匹配 → 空状态提示
    await userEvent.type(screen.getByRole('textbox'), 'alpha');
    await waitFor(() => expect(screen.getByText('没有匹配的模型')).toBeInTheDocument());

    // 清空筛选：关键词与三态一起复位
    await userEvent.click(screen.getByRole('button', { name: '清空筛选' }));
    await waitFor(() => expect(screen.getByText('Alpha 1')).toBeInTheDocument());
    expect(screen.getByText('Beta 2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '全部' })).toHaveAttribute('aria-pressed', 'true');

    // 切到国际区：qd:intl:beta-2 未禁用 → 国际区「在用」包含 beta-2
    await userEvent.click(screen.getByRole('button', { name: '在用' }));
    await userEvent.click(screen.getByRole('tab', { name: '国际' }));
    await waitFor(() => expect(screen.getByText('Beta 2')).toBeInTheDocument());
    expect(screen.getByText('Alpha 1')).toBeInTheDocument();
  });
});
