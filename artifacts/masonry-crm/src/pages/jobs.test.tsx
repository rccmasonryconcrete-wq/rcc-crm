import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

import Jobs from "./jobs";
import { LanguageProvider } from "@/lib/i18n";

function makeJob(id: number, createdAt: string) {
  return {
    id,
    title: `Job ${id}`,
    clientId: id,
    clientName: `Client ${id}`,
    jobType: "concrete",
    status: "scheduled",
    description: "",
    address: "",
    city: "",
    state: "",
    createdAt,
    updatedAt: createdAt,
  };
}

// Three scheduled leads/jobs, returned by the API in NON-sorted order
// (middle, oldest, newest) so the test only passes when the page applies
// its own descending-createdAt sort instead of trusting fetch order.
const JOBS = [
  makeJob(2, "2026-05-02T00:00:00.000Z"),
  makeJob(1, "2026-05-01T00:00:00.000Z"),
  makeJob(3, "2026-05-03T00:00:00.000Z"),
];

function renderJobsPage(mode: "scheduled" | "in-progress" = "scheduled", path?: string) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: path ?? (mode === "in-progress" ? "/in-progress" : "/jobs") });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <Jobs mode={mode} />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

// Build a job whose startDate is `n` days from today (yyyy-MM-dd), so
// date-driven partition tests never rot as real time passes.
function jobWithStartOffset(id: number, days: number) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return {
    ...makeJob(id, "2026-05-01T00:00:00.000Z"),
    updatedAt: "2026-05-01T00:00:00.000Z",
    startDate: d.toLocaleDateString("en-CA"),
  };
}

function mockFetch(jobs: unknown[]) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input.toString();
    // Match the jobs list endpoint but NOT sub-routes like
    // /api/jobs/pending-schedule, which must return an empty list.
    if (/\/api\/jobs(\?|$)/.test(url)) {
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
}

describe("Jobs — Scheduled Leads list ordering", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Regression guard for task #308: the Scheduled Leads grid must render
  // the most-recently-created job/lead first. If the descending createdAt
  // sort in `filteredJobs` is removed, the cards follow fetch order
  // (id 2, id 1, id 3) and this test fails.
  it("renders newest-created job/lead first, oldest last", async () => {
    mockFetch(JOBS);
    renderJobsPage();

    await waitFor(() =>
      expect(screen.getByTestId("card-job-3")).toBeInTheDocument(),
    );

    const cards = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid^="card-job-"]'),
    ).map((el) => el.getAttribute("data-testid"));

    // id 3 = newest (2026-05-03), id 2 = middle (2026-05-02), id 1 = oldest.
    expect(cards).toEqual(["card-job-3", "card-job-2", "card-job-1"]);
  });
});

describe("Jobs — Scheduled vs In Progress partition", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // The two pages share one component and split jobs strictly by start date:
  // In Progress shows dated jobs whose start date is today or earlier; every
  // other job (future-dated OR undated) stays on Scheduled Leads. Each job
  // must appear on exactly one page.
  it("puts started jobs on In Progress and keeps future/undated jobs off it", async () => {
    const started = jobWithStartOffset(11, -1); // started yesterday
    const future = jobWithStartOffset(12, 10); // starts in 10 days
    const undated = makeJob(13, "2026-05-01T00:00:00.000Z"); // no startDate
    mockFetch([started, future, undated]);

    renderJobsPage("in-progress");

    await waitFor(() => expect(screen.getByTestId("card-job-11")).toBeInTheDocument());
    expect(screen.queryByTestId("card-job-12")).not.toBeInTheDocument();
    expect(screen.queryByTestId("card-job-13")).not.toBeInTheDocument();
  });

  it("keeps future-dated and undated jobs on Scheduled Leads, and excludes started ones", async () => {
    const started = jobWithStartOffset(21, -1);
    const future = jobWithStartOffset(22, 10);
    const undated = makeJob(23, "2026-05-01T00:00:00.000Z");
    mockFetch([started, future, undated]);

    renderJobsPage("scheduled");

    await waitFor(() => expect(screen.getByTestId("card-job-22")).toBeInTheDocument());
    expect(screen.getByTestId("card-job-23")).toBeInTheDocument();
    expect(screen.queryByTestId("card-job-21")).not.toBeInTheDocument();
  });
});

describe("Jobs — Ready-to-Schedule job scheduling", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Regression guard for task #357: a job that exists but has no start date
  // ("Ready to Schedule") must open a date-picker prompt when its card is
  // clicked — NOT silently navigate to the job folder. Confirming the date
  // must PUT the job's startDate so it lands on the calendar.
  it("opens the scheduling prompt and PUTs startDate on confirm", async () => {
    const job = {
      ...makeJob(7, "2026-05-07T00:00:00.000Z"),
      updatedAt: "2026-05-07T00:00:00.000Z",
    };
    const putBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && /\/api\/jobs\/7(\?|$)/.test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ...job, startDate: "2026-06-01" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([job]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderJobsPage();

    await waitFor(() => expect(screen.getByTestId("card-job-7")).toBeInTheDocument());

    // Clicking the card body opens the scheduling prompt rather than navigating.
    fireEvent.click(screen.getByTestId("card-job-7"));
    const dateInput = await screen.findByTestId("input-schedule-job-date");
    expect(dateInput).toBeInTheDocument();

    fireEvent.change(dateInput, { target: { value: "2026-06-01" } });
    fireEvent.click(screen.getByTestId("button-confirm-schedule-job"));

    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]).toMatchObject({
      startDate: "2026-06-01",
      expectedUpdatedAt: "2026-05-07T00:00:00.000Z",
    });

    // Scheduling a previously-unscheduled job shows the "scheduled" toast,
    // never the "rescheduled" wording.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Job scheduled" }),
      ),
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Job rescheduled" }),
    );
  });
});

describe("Jobs — Rescheduling a dated job", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // A dated job (one that already has a future startDate) is being
  // rescheduled, not scheduled. The reschedule button opens the prompt,
  // confirming PUTs the new startDate with the stale-write guard, and the
  // success toast must use the "rescheduled" wording.
  it("PUTs the new startDate and shows the reschedule toast", async () => {
    // Use dates that are always in the future relative to "today" so the job
    // stays on the Scheduled Leads page (a past/today start date would make it
    // "in progress" and move it off this page). Computed dynamically so the
    // test never rots as real time passes.
    const daysFromNow = (n: number) => {
      const d = new Date();
      d.setDate(d.getDate() + n);
      return d.toLocaleDateString("en-CA");
    };
    const startDate = daysFromNow(30);
    const rescheduledDate = daysFromNow(44);
    const job = {
      ...makeJob(8, "2026-05-08T00:00:00.000Z"),
      updatedAt: "2026-05-08T00:00:00.000Z",
      startDate,
    };
    const putBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && /\/api\/jobs\/8(\?|$)/.test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ...job, startDate: rescheduledDate }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([job]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderJobsPage();

    // The reschedule button only renders for dated jobs in scheduled mode.
    const rescheduleBtn = await screen.findByTestId("button-reschedule-job-8");
    fireEvent.click(rescheduleBtn);

    const dateInput = await screen.findByTestId("input-schedule-job-date");
    // The dialog prefills the job's existing start date.
    expect(dateInput).toHaveValue(startDate);

    fireEvent.change(dateInput, { target: { value: rescheduledDate } });
    fireEvent.click(screen.getByTestId("button-confirm-schedule-job"));

    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]).toMatchObject({
      startDate: rescheduledDate,
      expectedUpdatedAt: "2026-05-08T00:00:00.000Z",
    });

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Job rescheduled" }),
      ),
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Job scheduled" }),
    );
  });

  // The reschedule button is a quick-action for jobs already on the
  // calendar. A "Ready to Schedule" job (no startDate) gets the scheduling
  // flow via its card, not a reschedule button.
  it("does not render the reschedule button for a no-date job", async () => {
    const noDateJob = {
      ...makeJob(9, "2026-05-09T00:00:00.000Z"),
      updatedAt: "2026-05-09T00:00:00.000Z",
    };
    mockFetch([noDateJob]);

    renderJobsPage();

    await waitFor(() => expect(screen.getByTestId("card-job-9")).toBeInTheDocument());
    expect(screen.queryByTestId("button-reschedule-job-9")).not.toBeInTheDocument();
  });
});

describe("Jobs — Schedule stale-write conflict", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // When the PUT fails with a 409 stale_write, the schedule flow must open
  // the conflict dialog (so the user can reload the latest copy) instead of
  // showing a generic destructive error toast.
  it("opens the conflict dialog on a 409 stale_write response", async () => {
    const job = {
      ...makeJob(10, "2026-05-10T00:00:00.000Z"),
      updatedAt: "2026-05-10T00:00:00.000Z",
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && /\/api\/jobs\/10(\?|$)/.test(url)) {
        return new Response(JSON.stringify({ code: "stale_write" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([job]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderJobsPage();

    await waitFor(() => expect(screen.getByTestId("card-job-10")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("card-job-10"));
    const dateInput = await screen.findByTestId("input-schedule-job-date");
    fireEvent.change(dateInput, { target: { value: "2026-06-01" } });
    fireEvent.click(screen.getByTestId("button-confirm-schedule-job"));

    // The conflict dialog appears...
    await waitFor(() =>
      expect(screen.getByText("Job was changed elsewhere")).toBeInTheDocument(),
    );
    // ...and no generic error toast is shown for the conflict.
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Could not schedule job" }),
    );
    expect(toastSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ variant: "destructive" }),
    );
  });
});

describe("Jobs — Awaiting Permit tab", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // An awaiting-permit lead row as GET /api/awaiting-permit-leads returns it:
  // permit needed, application submitted, not yet approved.
  const AWAITING = [
    {
      leadId: 1,
      jobId: 100,
      jobTitle: "Permit job",
      stage: "rtp",
      clientName: "Acme Co",
      rccNumber: "1001",
      address: "1 Main St",
      permitNeeded: true,
      depositLink: null,
      permitAppSubmitted: true,
      permitApprovedOverride: null,
      depositPaidOverride: null,
      permitAutoApproved: false,
      depositAutoPaid: false,
      permitApproved: false,
      depositPaid: false,
      hasPermitDoc: false,
      permitDocDriveFileId: null,
      depositsTotal: 0,
      quoteTotal: null,
      depositThreshold: null,
      readyToSchedule: false,
      updatedAt: "2026-06-01T00:00:00.000Z",
    },
  ];

  function mockFetchWithAwaiting(jobs: unknown[], awaiting: unknown[]) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (/\/api\/awaiting-permit-leads(\?|$)/.test(url)) {
        return new Response(JSON.stringify(awaiting), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify(jobs), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  }

  it("shows the tab bar with a count badge on the scheduled view", async () => {
    mockFetchWithAwaiting(JOBS, AWAITING);
    renderJobsPage();

    await waitFor(() => expect(screen.getByTestId("tab-jobs-scheduled")).toBeInTheDocument());
    expect(screen.getByTestId("tab-jobs-awaiting-permit")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("badge-awaiting-permit-count")).toHaveTextContent("1"),
    );
  });

  it("switching to Awaiting Permit swaps the job list for the awaiting cards", async () => {
    mockFetchWithAwaiting(JOBS, AWAITING);
    renderJobsPage();

    await waitFor(() => expect(screen.getByTestId("card-job-3")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("tab-jobs-awaiting-permit"));

    await waitFor(() =>
      expect(screen.getByTestId("card-awaiting-permit-100")).toBeInTheDocument(),
    );
    // The scheduled job cards are gone while the Awaiting Permit tab is active.
    expect(screen.queryByTestId("card-job-3")).not.toBeInTheDocument();

    // Switching back restores the scheduled list.
    fireEvent.click(screen.getByTestId("tab-jobs-scheduled"));
    await waitFor(() => expect(screen.getByTestId("card-job-3")).toBeInTheDocument());
  });

  // Regression guard for task #520: the active tab is driven by the
  // "?tab=" query param, so a link straight to /jobs?tab=awaiting-permit
  // (from a notification, the Operations page, or a bookmark) must open
  // the Awaiting Permit tab immediately — no manual tab click needed.
  it("deep-links to the Awaiting Permit tab via ?tab=awaiting-permit", async () => {
    mockFetchWithAwaiting(JOBS, AWAITING);
    renderJobsPage("scheduled", "/jobs?tab=awaiting-permit");

    await waitFor(() =>
      expect(screen.getByTestId("card-awaiting-permit-100")).toBeInTheDocument(),
    );
    // The awaiting tab is selected and the scheduled cards are not shown.
    expect(screen.getByTestId("tab-jobs-awaiting-permit")).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("card-job-3")).not.toBeInTheDocument();
  });

  it("plain /jobs still opens the Scheduled tab", async () => {
    mockFetchWithAwaiting(JOBS, AWAITING);
    renderJobsPage();

    await waitFor(() => expect(screen.getByTestId("card-job-3")).toBeInTheDocument());
    expect(screen.getByTestId("tab-jobs-scheduled")).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("card-awaiting-permit-100")).not.toBeInTheDocument();
  });

  it("does not render the tab bar on the In Progress view", async () => {
    mockFetchWithAwaiting([], []);
    renderJobsPage("in-progress");

    await waitFor(() =>
      expect(screen.queryByTestId("tab-jobs-awaiting-permit")).not.toBeInTheDocument(),
    );
  });
});

describe("Jobs — Scheduled prep checklist", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const daysFromNow = (n: number) => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return d.toLocaleDateString("en-CA");
  };

  // A scheduled job card must show the RTP-style prep checklist with the
  // four rows, marking done items green and leaving the rest unchecked.
  it("renders the four checklist rows and posts the share-pay-sheet action", async () => {
    const job = {
      ...makeJob(31, "2026-05-01T00:00:00.000Z"),
      startDate: daysFromNow(15),
      leadAssignedWorkers: [{ workerId: 5, workerName: "Sam", isPrimary: true }],
      subPaySheetSharedAt: null,
      clientScheduleNotifiedAt: null,
    };
    const postUrls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST" && url.includes("/api/jobs/31/share-pay-sheet")) {
        postUrls.push(url);
        return new Response(JSON.stringify({ subPaySheetSharedAt: "2026-08-11T12:00:00.000Z" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([job]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderJobsPage();

    await waitFor(() => expect(screen.getByTestId("card-job-31")).toBeInTheDocument());
    expect(screen.getByTestId("checklist-scheduled-31")).toBeInTheDocument();
    expect(screen.getByText("Contractor assigned")).toBeInTheDocument();
    expect(screen.getByText("Sub pay sheet shared")).toBeInTheDocument();
    expect(screen.getByText("Lead scheduled")).toBeInTheDocument();
    expect(screen.getByText("Client updated")).toBeInTheDocument();

    // Contractor is assigned, so the Share button is enabled; clicking it
    // POSTs to the share-pay-sheet endpoint and toasts success.
    const shareBtn = screen.getByTestId("button-chk-share-paysheet-31");
    expect(shareBtn).not.toBeDisabled();
    fireEvent.click(shareBtn);
    await waitFor(() => expect(postUrls.length).toBe(1));
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Pay sheet emailed to the contractor" }),
      ),
    );
  });

  // Dependent actions stay locked until their prerequisite is done: no
  // contractor → can't share the pay sheet; no start date → can't send the
  // client update.
  it("disables Share until a contractor is assigned and Send update until scheduled", async () => {
    const job = {
      ...makeJob(32, "2026-05-01T00:00:00.000Z"),
      leadAssignedWorkers: [],
      subPaySheetSharedAt: null,
      clientScheduleNotifiedAt: null,
    };
    mockFetch([job]);
    renderJobsPage();

    await waitFor(() => expect(screen.getByTestId("card-job-32")).toBeInTheDocument());
    expect(screen.getByTestId("button-chk-share-paysheet-32")).toBeDisabled();
    expect(screen.getByTestId("button-chk-notify-client-32")).toBeDisabled();
    // The unconditional actions stay clickable.
    expect(screen.getByTestId("button-chk-assign-32")).not.toBeDisabled();
    expect(screen.getByTestId("button-chk-schedule-32")).not.toBeDisabled();
  });

  it("does not render the checklist on the In Progress page", async () => {
    const job = { ...makeJob(33, "2026-05-01T00:00:00.000Z"), startDate: daysFromNow(-2) };
    mockFetch([job]);
    renderJobsPage("in-progress");

    await waitFor(() => expect(screen.getByTestId("card-job-33")).toBeInTheDocument());
    expect(screen.queryByTestId("checklist-scheduled-33")).not.toBeInTheDocument();
  });
});

describe("Jobs — In Progress checklist", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const daysFromNow = (n: number) => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return d.toLocaleDateString("en-CA");
  };

  // An in-progress job (start date in the past) with under half its total
  // value paid and no arrival time set.
  const inProgressJob = (id: number, extra: Record<string, unknown> = {}) => ({
    ...makeJob(id, "2026-05-01T00:00:00.000Z"),
    startDate: daysFromNow(-3),
    totalValue: 8000,
    depositsTotal: 1000,
    arrivalTime: null,
    ...extra,
  });

  it("renders the three rows and records a payment through the dialog", async () => {
    const posted: Array<{ url: string; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST" && url.includes("/api/jobs/41/deposits")) {
        posted.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ id: 9 }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([inProgressJob(41)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderJobsPage("in-progress");

    await waitFor(() => expect(screen.getByTestId("card-job-41")).toBeInTheDocument());
    expect(screen.getByTestId("checklist-inprogress-41")).toBeInTheDocument();
    expect(screen.getByText("50% deposit paid")).toBeInTheDocument();
    expect(screen.getByText("$1,000 of $4,000 received")).toBeInTheDocument();
    expect(screen.getByText("Arrival time")).toBeInTheDocument();
    expect(screen.getByText("Job complete")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("button-chk-record-deposit-41"));
    fireEvent.change(screen.getByTestId("input-record-deposit-amount"), { target: { value: "3000" } });
    fireEvent.click(screen.getByTestId("button-save-record-deposit"));
    await waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0].body).toMatchObject({ amount: 3000 });
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Payment recorded" }),
      ),
    );
  });

  it("marks paid/arrival rows done and saves an arrival time", async () => {
    const posted: Array<{ url: string; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "POST" && url.includes("/api/jobs/42/arrival-time")) {
        posted.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify({ arrivalTime: "09:15" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(
          JSON.stringify([inProgressJob(42, { depositsTotal: 4000, arrivalTime: "08:00" })]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderJobsPage("in-progress");

    await waitFor(() => expect(screen.getByTestId("card-job-42")).toBeInTheDocument());
    // Stored 24h "08:00" renders as 8:00 AM on the card.
    expect(screen.getByText(/8:00 AM/)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("button-chk-arrival-42"));
    fireEvent.change(screen.getByTestId("input-arrival-time"), { target: { value: "09:15" } });
    fireEvent.click(screen.getByTestId("button-save-arrival-time"));
    await waitFor(() => expect(posted.length).toBe(1));
    expect(posted[0].body).toEqual({ arrivalTime: "09:15" });
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Arrival time saved" }),
      ),
    );
  });

  it("opens the completion confirm dialog from the checklist Complete button", async () => {
    mockFetch([inProgressJob(43)]);
    renderJobsPage("in-progress");

    await waitFor(() => expect(screen.getByTestId("card-job-43")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("button-chk-complete-43"));
    await waitFor(() =>
      expect(screen.getByText("Complete this job?")).toBeInTheDocument(),
    );
  });

  it("does not render the in-progress checklist on the Scheduled page", async () => {
    const job = { ...makeJob(44, "2026-05-01T00:00:00.000Z"), startDate: daysFromNow(5) };
    mockFetch([job]);
    renderJobsPage("scheduled");

    await waitFor(() => expect(screen.getByTestId("card-job-44")).toBeInTheDocument());
    expect(screen.queryByTestId("checklist-inprogress-44")).not.toBeInTheDocument();
  });
});

describe("Jobs — Deposit email checkmark on scheduled leads", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // A scheduled lead whose deposit email has already been sent (the job's
  // depositEmailSentAt stamp is set) should show the sky-blue CheckCheck
  // indicator next to the client name.
  it("shows the deposit email checkmark when depositEmailSentAt is set", async () => {
    const job = {
      ...makeJob(51, "2026-05-01T00:00:00.000Z"),
      depositEmailSentAt: "2026-07-10T12:00:00.000Z",
    };
    mockFetch([job]);
    renderJobsPage("scheduled");

    await waitFor(() => expect(screen.getByTestId("card-job-51")).toBeInTheDocument());
    expect(screen.getByTestId("icon-deposit-email-sent-51")).toBeInTheDocument();
  });

  // A scheduled lead with no deposit email stamp should show nothing extra —
  // no empty or grey placeholder.
  it("does not show the checkmark when depositEmailSentAt is absent", async () => {
    const job = {
      ...makeJob(52, "2026-05-01T00:00:00.000Z"),
      depositEmailSentAt: null,
    };
    mockFetch([job]);
    renderJobsPage("scheduled");

    await waitFor(() => expect(screen.getByTestId("card-job-52")).toBeInTheDocument());
    expect(screen.queryByTestId("icon-deposit-email-sent-52")).not.toBeInTheDocument();
  });

  // The checkmark is only relevant on the Scheduled Leads page — it must
  // not appear on the In Progress page even when the stamp is set.
  it("does not show the checkmark on the In Progress page", async () => {
    const daysFromNow = (n: number) => {
      const d = new Date();
      d.setDate(d.getDate() + n);
      return d.toLocaleDateString("en-CA");
    };
    const job = {
      ...makeJob(53, "2026-05-01T00:00:00.000Z"),
      startDate: daysFromNow(-1),
      depositEmailSentAt: "2026-07-10T12:00:00.000Z",
    };
    mockFetch([job]);
    renderJobsPage("in-progress");

    await waitFor(() => expect(screen.getByTestId("card-job-53")).toBeInTheDocument());
    expect(screen.queryByTestId("icon-deposit-email-sent-53")).not.toBeInTheDocument();
  });
});
