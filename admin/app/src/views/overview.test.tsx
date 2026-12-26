import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { LangProvider } from '@/lib/i18n';
import OverviewView from './overview';

function renderView() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: 0 } } });
  return render(
    <QueryClientProvider client={qc}>
      <LangProvider>
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<OverviewView />} />
            <Route path="/accounts" element={<div data-testid="accounts-page">Accounts Page</div>} />
          </Routes>
        </MemoryRouter>
      </LangProvider>
    </QueryClientProvider>,
  );
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Handler = (url: string) => Response;
function mockFetch(handler: Handler) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => handler(String(input))));
}
const down = () => json({ error: "down" }, 502);

beforeEach(() => {
  localStorage.setItem("lang", "zh");
  sessionStorage.setItem("hub-panel-token", "tk");
});

describe('OverviewView 三态', () => {
  it('加载中显示骨架（aria-busy / animate-pulse）', async () => {
    mockFetch(() => json({}));
    renderView();
    expect(document.querySelectorAll(".animate-pulse").length).toBeGreaterThan(0);
  });

  it('全部失败时给错误态 + 重试按钮', async () => {
    mockFetch(() => down());
    renderView();
    const retry = await screen.findByRole("button", { name: /重试|Retry/i });
    expect(retry).toBeTruthy();
  });

  it('空数据时给空状态与主操作（不是一片空白）', async () => {
    mockFetch((url) => {
      if (url.includes("/health")) return json({ ok: true, engines: {} });
      if (url.includes("/usage")) return json({ requests: 0, errors: 0, total_tokens: 0 });
      if (url.includes("/accounts")) return json({ accounts: [], usable: 0 });
      return json({});
    });
    renderView();
    const box = await waitFor(() => {
      const el = document.querySelector("[data-empty-state]");
      if (!el) throw new Error("no empty state yet");
      return el as HTMLElement;
    });
    expect(box).toBeTruthy();
    expect(within(box).getAllByRole("button").length).toBeGreaterThan(0);
  });

  it('有数据时渲染 KPI 与引擎表；一家失败给出局部提示', async () => {
    mockFetch((url) => {
      if (url.includes("/health")) return json({ ok: true, engines: { wb: { ok: true, version: "1.7.16", accounts: 1, accounts_ready: 1 } } });
      if (url.includes("/qd/usage")) return down();
      if (url.includes("/usage")) return json({ requests: 1200, errors: 3, total_tokens: 45600, cost_cny: 1.25 });
      if (url.includes("/accounts")) return json({ accounts: [{ uid: "a" }], usable: 1 });
      return json({});
    });
    renderView();
    await waitFor(() => expect(screen.getByText("2,406")).toBeInTheDocument()); // 2400 成功 + 6 失败
    expect(screen.getAllByText("6").length).toBeGreaterThan(0); // 两家各 3 条错误（KPI 与环形图例都会出现）
    expect(screen.getAllByText(/99\.8%/).length).toBeGreaterThan(0);
    // 局部失败提示里应出现失败那家的名字
    const status = screen.getAllByRole("status").map((n) => n.textContent || "").join(" ");
    expect(status).toMatch(/Qoder/);
  });

  it('成功率按 成功/(成功+失败) 计算，失败多于成功时也不归零', async () => {
    mockFetch((url) => {
      if (url.includes("/health")) return json({ ok: true, engines: { wb: { ok: true, accounts: 2, accounts_ready: 1, realm: "cn", accounts_ready_current_realm: 1 } } });
      if (url.includes("/wb/usage")) return json({ requests: 3420, errors: 4587, total_tokens: 1000 });
      if (url.includes("/usage")) return json({ requests: 0, errors: 0, total_tokens: 0 });
      return json({});
    });
    renderView();
    await waitFor(() => expect(screen.getByText("8,007")).toBeInTheDocument());
    expect(screen.getAllByText(/42\.7%/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/3,420 \/ 8,007/).length).toBeGreaterThan(0);
  });

  it('无请求但有账号时成功率显示 — 而非 0.0%', async () => {
    mockFetch((url) => {
      if (url.includes("/health")) return json({ ok: true, engines: { wb: { ok: true, accounts: 1, accounts_ready: 1, realm: "cn", accounts_ready_current_realm: 1 } } });
      if (url.includes("/usage")) return json({ requests: 0, errors: 0, total_tokens: 0 });
      return json({});
    });
    renderView();
    await waitFor(() => expect(screen.getByText("网关调用量")).toBeInTheDocument());
    expect(screen.queryByText(/0\.0%/)).toBeNull();
    expect(screen.getAllByText("—").length).toBeGreaterThan(0);
  });

  it('引擎无账号或当前区可用 0 时显示提示并可跳转账号页', async () => {
    mockFetch((url) => {
      if (url.includes("/health")) {
        return json({
          ok: true,
          engines: {
            wb: { ok: true, realm: "cn", accounts: 2, accounts_ready: 1, accounts_ready_current_realm: 0 },
            qd: { ok: true, realm: "cn", accounts: 0, accounts_ready: 0 },
            trae: { ok: true, realm: "cn", accounts: 1, accounts_ready: 1, accounts_ready_current_realm: 1 },
          },
        });
      }
      if (url.includes("/usage")) return json({ requests: 10, errors: 2, total_tokens: 100 });
      return json({});
    });
    renderView();
    const banner = await screen.findByTestId("overview-availability-banner");
    expect(banner.textContent).toContain("WorkBuddy 国内 0 个可用账号");
    expect(banner.textContent).toContain("Qoder 0 个账号");
    await userEvent.click(banner);
    await waitFor(() => expect(screen.getByTestId("accounts-page")).toBeInTheDocument());
  });
});
