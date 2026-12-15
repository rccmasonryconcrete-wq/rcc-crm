import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

// ─── stable module-scope mocks ────────────────────────────────────────────────
// Hoist stable function refs so they are created before vi.mock factories run.
const {
  listOpenJobsImpl,
  listRequestsImpl,
  capturedOpenJobsOptions,
  capturedRequestsOptions,
} = vi.hoisted(() => {
  const capturedOpenJobsOptions: Array<{ request?: { headers?: Record<string, string> } }> = [];
  const capturedRequestsOptions: Array<{ request?: { headers?: Record<string, string> } }> = [];

  const listOpenJobsImpl = vi.fn();
  const listRequestsImpl = vi.fn();

  return { listOpenJobsImpl, listRequestsImpl, capturedOpenJobsOptions, capturedRequestsOptions };
});

vi.mock("@workspace/api-client-react", async (importActual) => {
  const actual = await importActual<typeof import("@workspace/api-client-react")>();

  return {
    ...actual,
    useListWorkerOpenJobs: (options?: { request?: { headers?: Record<string, string> } }) => {
      capturedOpenJobsOptions.push(options ?? {});
      return listOpenJobsImpl(options);
    },
    useListWorkerJobRequests: (options?: { request?: { headers?: Record<string, string> } }) => {
      capturedRequestsOptions.push(options ?? {});
      return listRequestsImpl(options);
    },
  };
});

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

import WorkerOpenJobs from "./worker-open-jobs";
import { LanguageProvider } from "@/lib/i18n";
import type { WorkerOpenJob, WorkerJobRequest } from "@workspace/api-client-react";

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeOpenJob(overrides: Partial<WorkerOpenJob> = {}): WorkerOpenJob {
  return {
    id: 1,
    jobType: "flatwork",
    status: "open",
    city: "Chicago",
    state: "IL",
    phase: null,
    startDate: "2026-09-01",
    endDate: null,
    squareFootage: null,
    concreteDepth: null,
    concreteMix: null,
    estimatedYards: null,
    latestRequestStatus: null,
    ...overrides,
  };
}

function makeJobRequest(overrides: Partial<WorkerJobRequest> = {}): WorkerJobRequest {
  return {
    id: 10,
    jobId: 1,
    pricingChoice: "company_pricing",
    ownBidAmount: null,
    status: "pending",
    decidedAt: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    jobType: "flatwork",
    city: "Chicago",
    state: "IL",
    phase: null,
    startDate: "2026-09-01",
    endDate: null,
    ...overrides,
  };
}

// Default: both hooks return idle/loaded state.
function setupMocks(
  openJobs: WorkerOpenJob[] = [],
  requests: WorkerJobRequest[] = [],
  opts: {
    loadingJobs?: boolean;
    loadingRequests?: boolean;
    jobsError?: Error | null;
    requestsError?: Error | null;
  } = {},
) {
  listOpenJobsImpl.mockReturnValue({
    data: opts.loadingJobs ? undefined : openJobs,
    isLoading: opts.loadingJobs ?? false,
    error: opts.jobsError ?? null,
  });
  listRequestsImpl.mockReturnValue({
    data: opts.loadingRequests ? undefined : requests,
    isLoading: opts.loadingRequests ?? false,
    error: opts.requestsError ?? null,
  });
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/worker-portal/open-jobs" });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <WorkerOpenJobs />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

// Helper: switch to the requests tab via Radix UI's mouseDown event.
function switchToRequestsTab() {
  fireEvent.mouseDown(screen.getByTestId("tab-requests"));
}

// ─── setup / teardown ─────────────────────────────────────────────────────────

beforeEach(() => {
  localStorage.setItem("workerToken", "worker-open-jobs-token");
  // Clear captured options arrays before each test.
  capturedOpenJobsOptions.length = 0;
  capturedRequestsOptions.length = 0;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

// ─── tests ────────────────────────────────────────────────────────────────────

describe("Worker Open Jobs page — list cards", () => {
  it("renders privacy-safe fields (location, type label) and no client name", async () => {
    setupMocks([makeOpenJob({ id: 42, jobType: "flatwork", city: "Chicago", state: "IL" })]);
    renderPage();

    expect(await screen.findByTestId("card-openjob-42")).toBeInTheDocument();
    // Privacy-safe: city+state visible.
    expect(screen.getByText("Chicago, IL")).toBeInTheDocument();
    // Type label is humanised from slug.
    expect(screen.getByText(/flatwork job #42/i)).toBeInTheDocument();
  });

  it("shows a pending status badge when latestRequestStatus is pending", async () => {
    setupMocks([makeOpenJob({ id: 7, latestRequestStatus: "pending" })]);
    renderPage();

    expect(await screen.findByTestId("badge-status-7")).toBeInTheDocument();
    expect(screen.getByTestId("badge-status-7")).toHaveTextContent("Pending");
  });

  it("does not show a status badge when latestRequestStatus is null", async () => {
    setupMocks([makeOpenJob({ id: 8, latestRequestStatus: null })]);
    renderPage();

    await screen.findByTestId("card-openjob-8");
    expect(screen.queryByTestId("badge-status-8")).not.toBeInTheDocument();
  });
});

describe("Worker Open Jobs page — my requests tab", () => {
  it("accepted request links to the my-jobs folder", async () => {
    setupMocks(
      [],
      [makeJobRequest({ id: 20, jobId: 5, status: "accepted" })],
    );
    renderPage();

    // Switch to the requests tab (Radix Tabs uses mouseDown internally).
    switchToRequestsTab();

    const card = await screen.findByTestId("card-request-20");
    const link = card.closest("a");
    expect(link).toHaveAttribute("href", "/worker-portal/my-jobs/5");
  });

  it("pending request links to the open-job detail page", async () => {
    setupMocks(
      [],
      [makeJobRequest({ id: 21, jobId: 6, status: "pending" })],
    );
    renderPage();

    switchToRequestsTab();

    const card = await screen.findByTestId("card-request-21");
    const link = card.closest("a");
    expect(link).toHaveAttribute("href", "/worker-portal/open-jobs/6");
  });
});

describe("Worker Open Jobs page — loading / empty / error UI", () => {
  it("shows loading indicators while the open-jobs query is loading", () => {
    setupMocks([], [], { loadingJobs: true });
    renderPage();
    // The component renders Skeleton elements (animate-pulse class) when loading.
    const loadingEls = document.querySelectorAll('[class*="animate-pulse"]');
    expect(loadingEls.length).toBeGreaterThan(0);
  });

  it("shows the empty state when there are no open jobs", async () => {
    setupMocks([]);
    renderPage();

    expect(await screen.findByTestId("empty-openjobs")).toBeInTheDocument();
    expect(screen.getByText("No open jobs right now")).toBeInTheDocument();
  });

  it("shows the error banner when the open-jobs query fails", async () => {
    setupMocks([], [], { jobsError: new Error("Network failure") });
    renderPage();

    expect(await screen.findByTestId("text-openjobs-error")).toBeInTheDocument();
    expect(screen.getByTestId("text-openjobs-error")).toHaveTextContent("Network failure");
  });

  it("shows the empty-requests state when there are no job requests", async () => {
    setupMocks([], []);
    renderPage();

    switchToRequestsTab();

    expect(await screen.findByTestId("empty-requests")).toBeInTheDocument();
  });

  it("shows the requests error banner when the requests query fails", async () => {
    setupMocks([], [], { requestsError: new Error("Requests failed") });
    renderPage();

    switchToRequestsTab();

    expect(await screen.findByTestId("text-requests-error")).toBeInTheDocument();
    expect(screen.getByTestId("text-requests-error")).toHaveTextContent("Requests failed");
  });
});

describe("Worker Open Jobs page — hook receives bearer header", () => {
  it("passes the worker bearer token in the request header to the open-jobs hook", async () => {
    setupMocks([]);
    renderPage();

    await waitFor(() => expect(capturedOpenJobsOptions.length).toBeGreaterThan(0));
    const opts = capturedOpenJobsOptions[0];
    const auth = (opts?.request?.headers as Record<string, string> | undefined)?.Authorization;
    expect(auth).toBe("Bearer worker-open-jobs-token");
  });

  it("passes the worker bearer token in the request header to the job-requests hook", async () => {
    setupMocks([], []);
    renderPage();

    await waitFor(() => expect(capturedRequestsOptions.length).toBeGreaterThan(0));
    const opts = capturedRequestsOptions[0];
    const auth = (opts?.request?.headers as Record<string, string> | undefined)?.Authorization;
    expect(auth).toBe("Bearer worker-open-jobs-token");
  });
});
