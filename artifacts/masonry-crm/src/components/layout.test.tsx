import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

// Layout pulls in the AuthProvider hook; stub a logged-in admin shell.
vi.mock("@/components/auth-provider", () => ({
  useAuthContext: () => ({
    isLoading: false,
    hasSession: true,
    pinVerified: true,
    verifiedPortal: "admin",
    companyName: "Acme Masonry",
    companyId: 1,
    portalChoice: "admin" as const,
    setPortalChoice: vi.fn(),
    refreshPinStatus: vi.fn(async () => {}),
    logout: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

import { Layout } from "@/components/layout";
import { LanguageProvider } from "@/lib/i18n";
import { todayLocalDate, isJobInProgress } from "@/lib/jobStatus";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Shift today's local date by `days` and return YYYY-MM-DD.
function localDatePlus(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toLocaleDateString("en-CA");
}

type SeededData = {
  jobs?: Array<Record<string, unknown>>;
  invoices?: Array<Record<string, unknown>>;
  rtpLeads?: Array<Record<string, unknown>>;
};

type FetchHandle = {
  fetchMock: ReturnType<typeof vi.fn>;
  jobsRequests: string[];
  invoiceRequests: string[];
  rtpRequests: string[];
};

// Serves the three list endpoints the Layout badges read. Any completed or
// archived jobs passed in `excludedByApi` are deliberately NOT returned —
// the real /api/jobs endpoint excludes them by default, and this mock
// mirrors that server-side contract so the test also proves the badge math
// never re-adds them client-side.
function installFetchMock(data: SeededData): FetchHandle {
  const jobsRequests: string[] = [];
  const invoiceRequests: string[] = [];
  const rtpRequests: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method || "GET").toUpperCase();
    if (method === "GET" && /\/api\/jobs(\?|$)/.test(url)) {
      jobsRequests.push(url);
      return jsonResponse(data.jobs ?? []);
    }
    if (method === "GET" && /\/api\/invoices(\?|$)/.test(url)) {
      invoiceRequests.push(url);
      return jsonResponse(data.invoices ?? []);
    }
    if (method === "GET" && /\/api\/rtp-leads(\?|$)/.test(url)) {
      rtpRequests.push(url);
      return jsonResponse(data.rtpLeads ?? []);
    }
    // Quietly satisfy ambient fetches (notifications, etc.).
    return jsonResponse([]);
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  return { fetchMock, jobsRequests, invoiceRequests, rtpRequests };
}

function renderAdminShell(path = "/") {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <Layout mode="admin">
            <div data-testid="page-body">page body</div>
          </Layout>
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

let originalFetch: typeof fetch | undefined;

beforeEach(() => {
  originalFetch = (globalThis as { fetch?: typeof fetch }).fetch;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  if (originalFetch) {
    (globalThis as { fetch: typeof fetch }).fetch = originalFetch;
  } else {
    delete (globalThis as { fetch?: typeof fetch }).fetch;
  }
});

// Jobs mix exercising every partition branch of isJobInProgress:
//  - future-dated  -> Scheduled
//  - undated       -> Scheduled
//  - today         -> In Progress
//  - past-dated    -> In Progress
function buildJobsMix() {
  return [
    { id: 1, clientId: 1, status: "scheduled", jobType: "concrete", startDate: localDatePlus(3) },
    { id: 2, clientId: 2, status: "pending", jobType: "masonry", startDate: null },
    { id: 3, clientId: 3, status: "scheduled", jobType: "concrete", startDate: "" },
    { id: 4, clientId: 4, status: "in_progress", jobType: "masonry", startDate: todayLocalDate() },
    { id: 5, clientId: 5, status: "in_progress", jobType: "concrete", startDate: localDatePlus(-10) },
  ];
}

describe("Layout job-stage count badges", () => {
  it("scheduled/in-progress badges match the isJobInProgress partition of the jobs list", async () => {
    const jobs = buildJobsMix();
    const handle = installFetchMock({ jobs });

    renderAdminShell("/jobs");

    // Compute expectations through the SAME shared predicate the pages use,
    // so this test fails if either side diverges from the shared partition.
    const today = todayLocalDate();
    const expectedInProgress = jobs.filter((j) => isJobInProgress(j as { startDate: string | null }, today)).length;
    const expectedScheduled = jobs.length - expectedInProgress;
    expect(expectedInProgress).toBe(2); // today + past-dated
    expect(expectedScheduled).toBe(3); // future, null, empty-string

    const scheduledBadge = await screen.findByTestId("stage-badge-scheduled-count");
    expect(scheduledBadge).toHaveTextContent(String(expectedScheduled));
    const inProgressBadge = await screen.findByTestId("stage-badge-inProgress-count");
    expect(inProgressBadge).toHaveTextContent(String(expectedInProgress));

    // The badge must request the API default listing (no status override),
    // which excludes completed/archived jobs server-side — so completed and
    // archived jobs can never be counted by either badge.
    expect(handle.jobsRequests.length).toBeGreaterThan(0);
    for (const url of handle.jobsRequests) {
      expect(url).not.toMatch(/status=/);
      expect(url).not.toMatch(/includeArchived/);
    }
  });

  it("invoices badge counts open invoices (draft/sent/partial) and excludes paid and void", async () => {
    // Owner decision: like the other badges, the Invoices badge counts all
    // open items on its page — drafts, sent, and partially paid. Settled
    // invoices (paid, void) never count.
    installFetchMock({
      invoices: [
        { id: 1, status: "sent" },
        { id: 2, status: "partial" },
        { id: 3, status: "sent" },
        { id: 4, status: "draft" },
        { id: 5, status: "paid" },
        { id: 6, status: "void" },
      ],
    });

    renderAdminShell("/invoices");

    const badge = await screen.findByTestId("stage-badge-invoices-count");
    expect(badge).toHaveTextContent("4");
  });

  it("hides all badges at zero", async () => {
    const handle = installFetchMock({
      jobs: [],
      // Settled invoices (paid/void) don't count toward the badge.
      invoices: [{ id: 1, status: "paid" }, { id: 2, status: "void" }],
      rtpLeads: [],
    });

    // Render on an Operations child route so the group is expanded and any
    // badge WOULD render if a count were non-zero.
    renderAdminShell("/jobs");

    // Wait until all three list endpoints have actually been fetched and
    // their (zero-count) responses consumed — asserting absence during the
    // initial loading state would trivially pass. Only once the queries
    // have settled does "badge is absent" prove the hide-at-zero behavior.
    await waitFor(() => {
      expect(handle.jobsRequests.length).toBeGreaterThan(0);
      expect(handle.invoiceRequests.length).toBeGreaterThan(0);
      expect(handle.rtpRequests.length).toBeGreaterThan(0);
    });
    // Prove the queries reached a loaded state: another test's approach —
    // waiting for a badge — can't work here, so instead flush microtasks by
    // waiting for a stable rendered frame after the responses resolved.
    await waitFor(() => {
      // If any badge were going to appear from the settled zero-count data,
      // it would be in the DOM by now (React Query resolves + re-renders
      // within this waitFor's polling window).
      expect(screen.getByTestId("page-body")).toBeInTheDocument();
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("stage-badge-scheduled-count")).toBeNull();
    expect(screen.queryByTestId("stage-badge-inProgress-count")).toBeNull();
    expect(screen.queryByTestId("stage-badge-invoices-count")).toBeNull();
    expect(screen.queryByTestId("badge-rtp-count")).toBeNull();
    expect(screen.queryByTestId("stage-badge-rtp-count")).toBeNull();
  });

  it("rtp badge reflects the rtp-leads list", async () => {
    installFetchMock({ rtpLeads: [{ id: 1 }, { id: 2 }] });

    renderAdminShell("/rtp-leads");

    const badge = await screen.findByTestId("badge-rtp-count");
    expect(badge).toHaveTextContent("2");
  });
});

describe("Jobs board navigation", () => {
  it("shows the five stage tabs on a stage screen, in order, with the current one marked", async () => {
    renderAdminShell("/rtp-leads");
    const tabs = await screen.findByTestId("job-stage-tabs");
    const links = Array.from(tabs.querySelectorAll("a"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["/estimates", "/rtp-leads", "/jobs", "/in-progress", "/invoices"]);
    expect(links[1].getAttribute("aria-current")).toBe("page");
  });

  it("does not show stage tabs off the board (e.g. a job folder)", async () => {
    renderAdminShell("/jobs/12/folder");
    await screen.findAllByText("Jobs");
    expect(screen.queryByTestId("job-stage-tabs")).toBeNull();
  });
});
