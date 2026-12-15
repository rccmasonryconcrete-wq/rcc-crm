// Admin quote-builder drafts moved from the New Leads page to the
// Dashboard's Drafts card. These tests pin down the moved behavior:
// the row renders inside the card, the "reached out" toggle PUTs to
// /api/estimates/:id/reached-out (Task #467 semantics, relocated), and
// Publish flips the draft to "published" via the estimates PUT — NOT the
// customer-request POST /estimates/:id/publish flow.
import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

import Dashboard from "./dashboard";
import { LanguageProvider } from "@/lib/i18n";

const METRICS = {
  totalClients: 0,
  activeJobs: 0,
  pendingEstimates: 0,
  outstandingInvoices: 0,
  revenueThisMonth: 0,
  revenueLastMonth: 0,
  jobsByStatus: [],
  recentJobs: [],
  upcomingSchedule: [],
  draftCount: 1,
  missingTaxFormsCount: 0,
  standing: {
    leadsAwaitingQuote: 0,
    leadsAwaitingQuoteOldestDays: null,
    rtpUnscheduled: 0,
    completedUninvoiced: 0,
    overdueInvoices: 0,
    overdueInvoiceDays: 14,
    avgLeadToQuoteDays: null,
    avgLeadToSignedDays: null,
    avgSignedToStartDays: null,
    avgInvoiceToPaidDays: null,
  },
};

const ADMIN_DRAFT = {
  id: 77,
  clientId: 100,
  clientName: "Acme Co",
  status: "draft",
  title: "Patio draft",
  total: 1200,
  lineItems: [],
  taxRate: 0,
  updatedAt: "2026-05-10T00:00:00.000Z",
  createdAt: "2026-05-10T00:00:00.000Z",
  notes: JSON.stringify({ _quoteData: true, clientName: "Acme Co" }),
  siteVisitDate: null as string | null,
};

function mockFetch(draft: typeof ADMIN_DRAFT = ADMIN_DRAFT, metrics: unknown = METRICS) {
  let current = draft;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method || "GET").toUpperCase();
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    if (url.includes("/api/dashboard")) return json(metrics);
    if (url.includes("/reached-out")) {
      const notes = JSON.parse(current.notes);
      const body = JSON.parse(String(init?.body));
      if (body.reachedOut) notes._reachedOut = true;
      else delete notes._reachedOut;
      current = { ...current, notes: JSON.stringify(notes) };
      return json({ reachedOut: body.reachedOut });
    }
    if (method === "PUT" && /\/api\/estimates\/77(\?|$)/.test(url)) {
      current = { ...current, status: "published" };
      return json(current);
    }
    if (url.includes("/api/customer-request-drafts")) return json([]);
    if (url.includes("/api/estimates")) return json([current]);
    return json([]);
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

function renderDashboard() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/" });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <Dashboard />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

async function expandDraftsCard() {
  // The card header (title "Drafts") toggles the row list open.
  const header = await screen.findByText("Drafts");
  fireEvent.click(header);
}

describe("Dashboard — Where We Stand panel", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows the caught-up state when nothing is behind", async () => {
    mockFetch();
    renderDashboard();
    expect(await screen.findByTestId("standing-caught-up")).toBeTruthy();
    expect(screen.queryByTestId("standing-row-overdue-invoices")).toBeNull();
  });

  it("renders attention rows when counts are non-zero", async () => {
    mockFetch(ADMIN_DRAFT, {
      ...METRICS,
      standing: {
        ...METRICS.standing,
        leadsAwaitingQuote: 2,
        leadsAwaitingQuoteOldestDays: 5,
        overdueInvoices: 3,
        avgLeadToQuoteDays: 1.8,
      },
    });
    renderDashboard();
    expect(await screen.findByTestId("standing-row-awaiting-quote")).toBeTruthy();
    expect(screen.getByTestId("standing-row-overdue-invoices")).toBeTruthy();
    expect(screen.queryByTestId("standing-caught-up")).toBeNull();
  });

  it("tolerates a stale cached response missing the standing field", async () => {
    const { standing: _dropped, ...stale } = METRICS;
    mockFetch(ADMIN_DRAFT, stale);
    renderDashboard();
    // Panel falls back to "all caught up" instead of crashing the page.
    expect(await screen.findByTestId("standing-caught-up")).toBeTruthy();
  });
});

describe("Dashboard — admin quote drafts in the Drafts card", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders the admin draft row and publishes it via the estimates PUT", async () => {
    const fetchMock = mockFetch();
    renderDashboard();
    await expandDraftsCard();

    const row = await screen.findByTestId("row-draft-quote-77");
    expect(row).toHaveTextContent("Patio draft");
    expect(row).toHaveTextContent("Acme Co");

    fireEvent.click(screen.getByTestId("button-publish-draft-77"));

    await waitFor(() => {
      const put = fetchMock.mock.calls.find(
        ([u, init]) =>
          String(u).includes("/api/estimates/77") &&
          !String(u).includes("reached-out") &&
          (init as RequestInit)?.method === "PUT",
      );
      expect(put).toBeTruthy();
      const body = JSON.parse(String((put![1] as RequestInit).body));
      expect(body.status).toBe("published");
      expect(body.expectedUpdatedAt).toBe(ADMIN_DRAFT.updatedAt);
    });
    // No customer-request publish POST must fire for admin drafts.
    expect(
      fetchMock.mock.calls.find(([u]) => String(u).includes("/estimates/77/publish")),
    ).toBeUndefined();
  });

  it("flags the draft red when its site-visit date has passed", async () => {
    mockFetch({ ...ADMIN_DRAFT, siteVisitDate: "2020-01-01" });
    renderDashboard();
    await expandDraftsCard();

    const row = await screen.findByTestId("row-draft-quote-77");
    expect(row.className).toContain("bg-red-500/10");
    expect(row.className).toContain("border-l-red-500");
    expect(screen.getByTestId("badge-site-visit-overdue-77")).toBeInTheDocument();
  });

  it("stays normal when the site visit is in the future or unset", async () => {
    mockFetch({ ...ADMIN_DRAFT, siteVisitDate: "2999-01-01" });
    renderDashboard();
    await expandDraftsCard();

    const row = await screen.findByTestId("row-draft-quote-77");
    expect(row.className).not.toContain("bg-red-500/10");
    expect(screen.queryByTestId("badge-site-visit-overdue-77")).not.toBeInTheDocument();
  });

  it("reached-out toggle starts unpressed and PUTs true to the reached-out endpoint", async () => {
    const fetchMock = mockFetch({ ...ADMIN_DRAFT, siteVisitDate: "2099-01-15" });
    renderDashboard();
    await expandDraftsCard();

    const btn = await screen.findByTestId("button-reached-out-77");
    expect(btn).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(btn);

    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([u]) =>
        String(u).includes("/api/estimates/77/reached-out"),
      );
      expect(put).toBeTruthy();
      expect((put![1] as RequestInit).method).toBe("PUT");
      expect(JSON.parse(String((put![1] as RequestInit).body))).toEqual({ reachedOut: true });
    });
    await waitFor(() =>
      expect(screen.getByTestId("button-reached-out-77")).toHaveAttribute("aria-pressed", "true"),
    );
  });

  it.each([null, "   "])(
    "prompts and blocks the reached-out PUT when the site-visit date is %j",
    async (siteVisitDate) => {
      const fetchMock = mockFetch({ ...ADMIN_DRAFT, siteVisitDate });
      renderDashboard();
      await expandDraftsCard();

      const button = await screen.findByTestId("button-reached-out-77");
      fireEvent.click(button);

      expect(await screen.findByTestId("dialog-site-visit-required")).toHaveTextContent(
        "Schedule a site visit first",
      );
      expect(screen.getByTestId("button-reached-out-77")).toHaveAttribute("aria-pressed", "false");
      expect(
        fetchMock.mock.calls.find(([url]) => String(url).includes("/reached-out")),
      ).toBeUndefined();
    },
  );

  it("renders pressed when notes carry _reachedOut and PUTs false on click", async () => {
    const flagged = {
      ...ADMIN_DRAFT,
      notes: JSON.stringify({ _quoteData: true, _reachedOut: true }),
    };
    const fetchMock = mockFetch(flagged);
    renderDashboard();
    await expandDraftsCard();

    const btn = await screen.findByTestId("button-reached-out-77");
    expect(btn).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(btn);

    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([u]) =>
        String(u).includes("/api/estimates/77/reached-out"),
      );
      expect(put).toBeTruthy();
      expect(JSON.parse(String((put![1] as RequestInit).body))).toEqual({ reachedOut: false });
    });
  });
});
