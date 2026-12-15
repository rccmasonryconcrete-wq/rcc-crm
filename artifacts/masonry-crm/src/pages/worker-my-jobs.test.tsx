import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

import WorkerMyJobs, { type MyJob } from "./worker-my-jobs";
import { LanguageProvider } from "@/lib/i18n";

function makeJob(leadId: number, overrides: Partial<MyJob> = {}): MyJob {
  return {
    leadId,
    firstName: "Ana",
    lastName: `García ${leadId}`,
    rccNumber: `RCC-${1000 + leadId}`,
    address: `${leadId} Main St`,
    projectType: "concrete",
    projectedStartDate: "2026-08-10",
    stage: "scheduled",
    jobId: 100 + leadId,
    jobTitle: `Job ${leadId}`,
    jobStatus: "active",
    startDate: "2026-08-12",
    endDate: null,
    updatedAt: "2026-08-01T12:00:00.000Z",
    isPrimary: true,
    payout: 610,
    paid: false,
    ...overrides,
  };
}

function mockFetch(jobs: unknown[]) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/api/worker-portal/my-jobs")) {
      return new Response(JSON.stringify(jobs), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("[]", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/worker-portal/my-jobs" });
  return {
    memory,
    ...render(
      <QueryClientProvider client={queryClient}>
        <LanguageProvider>
          <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
            <WorkerMyJobs />
          </Router>
        </LanguageProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("Worker My Jobs page", () => {
  beforeEach(() => {
    localStorage.setItem("workerToken", "worker-token-123");
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("sends the worker bearer token to the my-jobs endpoint", async () => {
    const fetchMock = mockFetch([]);
    renderPage();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0];
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer worker-token-123",
    );
  });

  it("renders jobs across stages with payout, paid badge, and folder links", async () => {
    mockFetch([
      makeJob(1, { paid: true, jobStatus: "completed", stage: "completed" }),
      makeJob(2, { payout: null }),
      makeJob(3, { jobId: null, jobStatus: null, stage: "rtp" }),
    ]);
    renderPage();

    await waitFor(() => expect(screen.getByTestId("card-myjob-1")).toBeInTheDocument());

    // Paid badge only where a published contractor run exists.
    expect(screen.getByTestId("badge-paid-1")).toBeInTheDocument();
    expect(screen.queryByTestId("badge-paid-2")).not.toBeInTheDocument();

    // Payout formatting + Not-set fallback.
    expect(screen.getByTestId("text-payout-1")).toHaveTextContent("$610.00");
    expect(screen.getByTestId("text-payout-2")).toHaveTextContent("Not set");

    // Folder link only when a job row exists.
    expect(screen.getByTestId("link-folder-1")).toBeInTheDocument();
    expect(screen.queryByTestId("link-folder-3")).not.toBeInTheDocument();

    // Status labels: job status wins when present, lead stage otherwise.
    expect(screen.getByTestId("badge-status-1")).toHaveTextContent("Completed");
    expect(screen.getByTestId("badge-status-3")).toHaveTextContent("Ready to Proceed");
  });

  it("never shows a payout row for co-assigned (non-primary) workers", async () => {
    mockFetch([makeJob(1, { isPrimary: false, payout: undefined })]);
    renderPage();

    await waitFor(() => expect(screen.getByTestId("card-myjob-1")).toBeInTheDocument());
    expect(screen.queryByTestId("text-payout-1")).not.toBeInTheDocument();
    expect(screen.queryByText(/Your payout/)).not.toBeInTheDocument();
  });

  it("shows an empty state when the worker has no assignments", async () => {
    mockFetch([]);
    renderPage();

    await waitFor(() => expect(screen.getByTestId("empty-myjobs")).toBeInTheDocument());
    expect(screen.getByText("No jobs yet")).toBeInTheDocument();
  });
});
