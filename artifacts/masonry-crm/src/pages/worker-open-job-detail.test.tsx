import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router, Route } from "wouter";
import { memoryLocation } from "wouter/memory-location";

// jsdom doesn't ship ResizeObserver; Radix RadioGroup reads it on mount.
if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
  (globalThis as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// ─── stable module-scope mocks ────────────────────────────────────────────────
const {
  getOpenJobImpl,
  createRequestImpl,
  capturedGetJobOptions,
  capturedMutateOptions,
  mutateCallArgs,
} = vi.hoisted(() => {
  const capturedGetJobOptions: Array<{
    query?: unknown;
    request?: { headers?: Record<string, string> };
  }> = [];
  const capturedMutateOptions: Array<{
    request?: { headers?: Record<string, string> };
  }> = [];
  const mutateCallArgs: Array<{ jobId: number; data: unknown }> = [];

  const getOpenJobImpl = vi.fn();
  const createRequestImpl = vi.fn();

  return {
    getOpenJobImpl,
    createRequestImpl,
    capturedGetJobOptions,
    capturedMutateOptions,
    mutateCallArgs,
  };
});

vi.mock("@workspace/api-client-react", async (importActual) => {
  const actual = await importActual<typeof import("@workspace/api-client-react")>();

  return {
    ...actual,
    useGetWorkerOpenJob: (
      jobId: number,
      options?: {
        query?: unknown;
        request?: { headers?: Record<string, string> };
      },
    ) => {
      capturedGetJobOptions.push(options ?? {});
      return getOpenJobImpl(jobId, options);
    },
    useCreateWorkerJobRequest: (options?: {
      request?: { headers?: Record<string, string> };
    }) => {
      capturedMutateOptions.push(options ?? {});
      return createRequestImpl(options);
    },
  };
});

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

import WorkerOpenJobDetail from "./worker-open-job-detail";
import { LanguageProvider } from "@/lib/i18n";
import type { WorkerOpenJob } from "@workspace/api-client-react";
import {
  getListWorkerOpenJobsQueryKey,
  getGetWorkerOpenJobQueryKey,
  getListWorkerJobRequestsQueryKey,
} from "@workspace/api-client-react";

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeJob(overrides: Partial<WorkerOpenJob> = {}): WorkerOpenJob {
  return {
    id: 99,
    jobType: "flatwork",
    status: "open",
    scopeOfWork: "Remove the old slab and pour a reinforced concrete patio.",
    city: "Denver",
    state: "CO",
    phase: "foundation",
    startDate: "2026-10-01",
    endDate: "2026-10-15",
    squareFootage: 500,
    concreteDepth: 4,
    concreteMix: "4000psi",
    estimatedYards: 20,
    latestRequestStatus: null,
    ...overrides,
  };
}

// Build a stable mutate spy that captures call args and invokes onSuccess/onError.
function makeMutateSpy(opts: { fail?: boolean; failError?: Error } = {}) {
  return vi.fn(
    (
      args: { jobId: number; data: unknown },
      callbacks?: {
        onSuccess?: (result: unknown) => void;
        onError?: (err: Error) => void;
      },
    ) => {
      mutateCallArgs.push(args);
      if (opts.fail) {
        callbacks?.onError?.(opts.failError ?? new Error("Request failed"));
      } else {
        callbacks?.onSuccess?.({});
      }
    },
  );
}

function setupMocks(
  job: WorkerOpenJob | null = null,
  opts: {
    isLoading?: boolean;
    error?: Error | null;
    mutateOpts?: Parameters<typeof makeMutateSpy>[0];
    isPending?: boolean;
  } = {},
) {
  getOpenJobImpl.mockReturnValue({
    data: opts.isLoading ? undefined : (job ?? undefined),
    isLoading: opts.isLoading ?? false,
    error: opts.error ?? null,
  });

  const mutateSpy = makeMutateSpy(opts.mutateOpts ?? {});

  createRequestImpl.mockReturnValue({
    mutate: mutateSpy,
    isPending: opts.isPending ?? false,
  });

  return { mutateSpy };
}

let queryClient: QueryClient;

function renderPage(jobId = 99) {
  queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  // Use a Route with a :jobId param so useParams() in the component resolves correctly.
  const memory = memoryLocation({ path: `/worker-portal/open-jobs/${jobId}` });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <Route path="/worker-portal/open-jobs/:jobId" component={WorkerOpenJobDetail} />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

// Helper: select the "own_bid" radio option via Radix RadioGroupItem's role.
async function selectOwnBidRadio() {
  fireEvent.click(await screen.findByText("I have my own bid"));
}

// ─── setup / teardown ─────────────────────────────────────────────────────────

beforeEach(() => {
  localStorage.setItem("workerToken", "worker-detail-token");
  capturedGetJobOptions.length = 0;
  capturedMutateOptions.length = 0;
  mutateCallArgs.length = 0;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

// ─── tests ────────────────────────────────────────────────────────────────────

describe("Worker Open Job Detail — loading / empty / error UI", () => {
  it("renders loading indicators while the job query is loading", () => {
    setupMocks(null, { isLoading: true });
    renderPage();
    // Skeleton components render divs with animate-pulse class.
    const loadingEls = document.querySelectorAll('[class*="animate-pulse"]');
    expect(loadingEls.length).toBeGreaterThan(0);
  });

  it("shows the error banner when the query fails", async () => {
    setupMocks(null, { error: new Error("Job not found") });
    renderPage();

    expect(await screen.findByTestId("text-openjob-error")).toBeInTheDocument();
    expect(screen.getByTestId("text-openjob-error")).toHaveTextContent("Job not found");
  });

  it("shows the error banner when the job is null (no data)", async () => {
    setupMocks(null, { error: null });
    renderPage();

    expect(await screen.findByTestId("text-openjob-error")).toBeInTheDocument();
  });

  it("renders the job detail card for a loaded job", async () => {
    setupMocks(makeJob({ id: 99, city: "Denver", state: "CO" }));
    renderPage(99);

    expect(await screen.findByTestId("page-openjob-detail-99")).toBeInTheDocument();
    expect(screen.getByText("Denver, CO")).toBeInTheDocument();
    expect(screen.getByTestId("openjob-scope")).toHaveTextContent(
      "Remove the old slab and pour a reinforced concrete patio.",
    );
  });
});

describe("Worker Open Job Detail — own-bid validation", () => {
  it("blocks submission when own_bid is selected but amount is empty", async () => {
    const { mutateSpy } = setupMocks(makeJob());
    renderPage();

    await screen.findByTestId("page-openjob-detail-99");

    // Select the own_bid radio button.
    await selectOwnBidRadio();
    // Wait for the bid amount field to appear (confirms pricingChoice = own_bid).
    await screen.findByPlaceholderText("0.00");

    // Submit without filling the amount.
    fireEvent.click(screen.getByTestId("button-submit-request"));

    // The bid-required validation error must appear and mutation must not fire.
    // FormMessage renders the raw zod error message ("bidRequired") from context.
    await waitFor(() => {
      expect(screen.getByText("Enter a valid bid greater than $0.")).toBeInTheDocument();
    });
    expect(mutateSpy).not.toHaveBeenCalled();
  });

  it("blocks submission when own_bid amount is zero", async () => {
    const { mutateSpy } = setupMocks(makeJob());
    renderPage();

    await screen.findByTestId("page-openjob-detail-99");

    await selectOwnBidRadio();
    const amountInput = await screen.findByPlaceholderText("0.00");
    fireEvent.change(amountInput, { target: { value: "0" } });

    fireEvent.click(screen.getByTestId("button-submit-request"));

    await waitFor(() => {
      expect(screen.getByText("Enter a valid bid greater than $0.")).toBeInTheDocument();
    });
    expect(mutateSpy).not.toHaveBeenCalled();
  });
});

describe("Worker Open Job Detail — company pricing submission", () => {
  it("gives both visible pricing options accessible radio names", async () => {
    setupMocks(makeJob());
    renderPage();

    expect(await screen.findByRole("radio", { name: /price it for me/i })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /i have my own bid/i })).toBeInTheDocument();
  });

  it("submits company_pricing without sending ownBidAmount", async () => {
    const { mutateSpy } = setupMocks(makeJob());
    renderPage();

    await screen.findByTestId("page-openjob-detail-99");

    // Default selection is company_pricing; submit immediately.
    fireEvent.click(screen.getByTestId("button-submit-request"));

    await waitFor(() => expect(mutateSpy).toHaveBeenCalledOnce());
    const [callArgs] = mutateSpy.mock.calls[0];
    const data = callArgs.data as { pricingChoice: string; ownBidAmount?: number };
    expect(data.pricingChoice).toBe("company_pricing");
    expect(data.ownBidAmount).toBeUndefined();
  });
});

describe("Worker Open Job Detail — own bid submission", () => {
  it("submits own_bid with the entered amount", async () => {
    const { mutateSpy } = setupMocks(makeJob());
    renderPage();

    await screen.findByTestId("page-openjob-detail-99");

    await selectOwnBidRadio();

    const amountInput = await screen.findByPlaceholderText("0.00");
    fireEvent.change(amountInput, { target: { value: "1500" } });

    fireEvent.click(screen.getByTestId("button-submit-request"));

    await waitFor(() => expect(mutateSpy).toHaveBeenCalledOnce());
    const [callArgs] = mutateSpy.mock.calls[0];
    const data = callArgs.data as { pricingChoice: string; ownBidAmount?: number };
    expect(data.pricingChoice).toBe("own_bid");
    expect(data.ownBidAmount).toBe(1500);
  });
});

describe("Worker Open Job Detail — pending status blocks form", () => {
  it("hides the request form when the job already has a pending status", async () => {
    setupMocks(makeJob({ latestRequestStatus: "pending" }));
    renderPage();

    await screen.findByTestId("page-openjob-detail-99");

    // The pending badge is visible.
    expect(screen.getByTestId("badge-request-status")).toHaveTextContent("Pending");
    // The submit button must not be rendered.
    expect(screen.queryByTestId("button-submit-request")).not.toBeInTheDocument();
  });

  it("disables the submit button while a mutation is in flight", async () => {
    setupMocks(makeJob(), { isPending: true });
    renderPage();

    await screen.findByTestId("page-openjob-detail-99");

    expect(screen.getByTestId("button-submit-request")).toBeDisabled();
  });
});

describe("Worker Open Job Detail — hook receives bearer header", () => {
  it("passes the worker bearer token to the get-job hook", async () => {
    setupMocks(makeJob());
    renderPage(99);

    await waitFor(() => expect(capturedGetJobOptions.length).toBeGreaterThan(0));
    const opts = capturedGetJobOptions[0];
    const auth = (opts?.request?.headers as Record<string, string> | undefined)?.Authorization;
    expect(auth).toBe("Bearer worker-detail-token");
  });

  it("passes the worker bearer token to the create-request mutation hook", async () => {
    setupMocks(makeJob());
    renderPage(99);

    await waitFor(() => expect(capturedMutateOptions.length).toBeGreaterThan(0));
    const opts = capturedMutateOptions[0];
    const auth = (opts?.request?.headers as Record<string, string> | undefined)?.Authorization;
    expect(auth).toBe("Bearer worker-detail-token");
  });
});

describe("Worker Open Job Detail — mutation success invalidates query keys", () => {
  it("invalidates open-list, detail, and history query keys on successful submission", async () => {
    setupMocks(makeJob());
    renderPage(99);

    await screen.findByTestId("page-openjob-detail-99");

    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    fireEvent.click(screen.getByTestId("button-submit-request"));

    await waitFor(() => expect(invalidateSpy).toHaveBeenCalled());

    const invalidatedKeys = invalidateSpy.mock.calls.map(
      (c) => (c[0] as { queryKey: unknown }).queryKey,
    );

    // Open-job list.
    expect(invalidatedKeys).toContainEqual(getListWorkerOpenJobsQueryKey());
    // Job-requests history.
    expect(invalidatedKeys).toContainEqual(getListWorkerJobRequestsQueryKey());
    // Detail for this specific job.
    expect(invalidatedKeys).toContainEqual(getGetWorkerOpenJobQueryKey(99));
  });
});
