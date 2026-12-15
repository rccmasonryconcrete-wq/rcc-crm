import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { format, startOfWeek, addDays } from "date-fns";

const toastSpy = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

import Schedule from "./schedule";
import { LanguageProvider } from "@/lib/i18n";

// The month view renders the grid around the real "today", so anchor the
// fixtures to the 10th and 20th of the current month — both always fall
// inside the visible month grid regardless of when the suite runs.
const MONTH_PREFIX = format(new Date(), "yyyy-MM");
const SOURCE_DATE = `${MONTH_PREFIX}-10`;
const TARGET_DATE = `${MONTH_PREFIX}-20`;
const JOB_ID = 1;
const ENTRY_ID = 1;
const MANUAL_ENTRY_ID = 2;

function makeJob(startDate: string = SOURCE_DATE) {
  return {
    id: JOB_ID,
    title: "Patio Pour",
    clientId: 1,
    clientName: "Acme Co",
    jobType: "concrete",
    status: "scheduled",
    description: "",
    address: "",
    city: "",
    state: "",
    startDate,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
  };
}

// A virtual schedule entry derived from the job's start date — the only
// kind of entry the calendar lets you drag (fromJob + a matching job).
function makeEntry(date: string = SOURCE_DATE) {
  return {
    id: ENTRY_ID,
    jobId: JOB_ID,
    clientId: 1,
    clientName: "Acme Co",
    title: "Patio Pour",
    date,
    type: "job",
    fromJob: true,
    jobStatus: "scheduled",
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
  };
}

// A manually-created schedule row (delivery/inspection/internal event). It has
// no backing job (fromJob: false), so the calendar must move it via its own
// date through the update-schedule-entry mutation — never via a job's startDate.
function makeManualEntry(date: string = SOURCE_DATE) {
  return {
    id: MANUAL_ENTRY_ID,
    jobId: null,
    clientId: null,
    clientName: null,
    title: "Rebar Delivery",
    date,
    type: "delivery",
    fromJob: false,
    startTime: null,
    endTime: null,
    crew: null,
    notes: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
  };
}

function renderSchedulePage() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/schedule" });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <Schedule />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

// Build a fetch mock: GET /api/jobs and GET /api/schedule return the given
// fixtures; PUT /api/jobs/:id records its body and returns `putResponse`.
function installFetch(opts: {
  jobs: unknown[];
  entries: unknown[];
  putBodies: unknown[];
  putResponse: () => Response;
}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (init?.method === "PUT" && new RegExp(`/api/jobs/${JOB_ID}(\\?|$)`).test(url)) {
      opts.putBodies.push(JSON.parse(String(init.body)));
      return opts.putResponse();
    }
    if (/\/api\/schedule(\?|$)/.test(url)) {
      return new Response(JSON.stringify(opts.entries), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (/\/api\/jobs(\?|$)/.test(url)) {
      return new Response(JSON.stringify(opts.jobs), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
}

function dragEntryToDay(entryId: number, targetDate: string) {
  fireEvent.dragStart(screen.getByTestId(`cal-event-${entryId}`));
  const target = screen.getByTestId(`cal-day-${targetDate}`);
  fireEvent.dragOver(target);
  fireEvent.drop(target);
}

describe("Schedule — calendar drag-to-reschedule", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Dropping a job on a different day must PUT startDate only (plus the
  // stale-write guard + identity fields) — it must NOT create a standalone
  // schedule row. That startDate-only contract is what keeps a job to a
  // single virtual calendar entry.
  it("sets startDate only (no new schedule row) when dropped on a new day", async () => {
    const putBodies: unknown[] = [];
    const scheduleBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/jobs/${JOB_ID}(\\?|$)`).test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ...makeJob(), startDate: TARGET_DATE }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      // A POST to /api/schedule would mean a standalone row was created.
      if (init?.method === "POST" && /\/api\/schedule(\?|$)/.test(url)) {
        scheduleBodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeEntry()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());

    dragEntryToDay(ENTRY_ID, TARGET_DATE);

    // Dropping opens the confirmation dialog; confirming fires the PUT.
    fireEvent.click(await screen.findByText("Reschedule"));

    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]).toMatchObject({
      startDate: TARGET_DATE,
      expectedUpdatedAt: "2026-06-01T00:00:00.000Z",
    });
    // No standalone schedule row was ever created.
    expect(scheduleBodies).toHaveLength(0);

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Job rescheduled" }),
      ),
    );
  });

  // Dropping a job back on its own start date is a no-op: no confirmation
  // dialog opens and no PUT is sent.
  it("is a no-op when dropped on the same day", async () => {
    const putBodies: unknown[] = [];
    installFetch({
      jobs: [makeJob()],
      entries: [makeEntry()],
      putBodies,
      putResponse: () =>
        new Response(JSON.stringify(makeJob()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });

    renderSchedulePage();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());

    dragEntryToDay(ENTRY_ID, SOURCE_DATE);

    // No confirmation dialog and no PUT for a same-day drop.
    expect(screen.queryByText("Reschedule job?")).not.toBeInTheDocument();
    await waitFor(() => expect(putBodies.length).toBe(0));
    expect(toastSpy).not.toHaveBeenCalled();
  });

  // A 409 stale_write means the job changed under us. The flow must
  // re-invalidate the jobs + schedule queries (re-fetching fresh data) and
  // surface a destructive error toast rather than silently failing.
  it("re-invalidates queries and shows an error toast on a 409 stale_write", async () => {
    const putBodies: unknown[] = [];
    let jobsFetchCount = 0;
    let scheduleFetchCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/jobs/${JOB_ID}(\\?|$)`).test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ code: "stale_write" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        scheduleFetchCount++;
        return new Response(JSON.stringify([makeEntry()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        jobsFetchCount++;
        return new Response(JSON.stringify([makeJob()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());
    const jobsBefore = jobsFetchCount;
    const scheduleBefore = scheduleFetchCount;

    dragEntryToDay(ENTRY_ID, TARGET_DATE);
    fireEvent.click(await screen.findByText("Reschedule"));

    await waitFor(() => expect(putBodies.length).toBe(1));

    // The conflict path invalidates both queries, triggering re-fetches.
    await waitFor(() => expect(jobsFetchCount).toBeGreaterThan(jobsBefore));
    await waitFor(() => expect(scheduleFetchCount).toBeGreaterThan(scheduleBefore));

    // And a destructive error toast surfaces the failure.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Could not reschedule job",
          variant: "destructive",
        }),
      ),
    );
  });

  // A manually-created schedule row (no backing job) must route through the
  // update-schedule-entry mutation: PUT /api/schedule/:id with the entry's own
  // new date. It must NOT touch the job startDate path — even when a job with
  // the same id happens to exist — because the entry is not fromJob.
  it("routes a manual entry through the schedule-entry update, not the job", async () => {
    const jobPutBodies: unknown[] = [];
    const entryPutBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/schedule/${MANUAL_ENTRY_ID}(\\?|$)`).test(url)) {
        entryPutBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ...makeManualEntry(), date: TARGET_DATE }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "PUT" && /\/api\/jobs\//.test(url)) {
        jobPutBodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeManualEntry()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        // A job with the matching id exists, but the entry is not fromJob.
        return new Response(JSON.stringify([makeJob()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${MANUAL_ENTRY_ID}`)).toBeInTheDocument());

    dragEntryToDay(MANUAL_ENTRY_ID, TARGET_DATE);

    // The entry path uses its own confirmation copy ("Reschedule event?").
    expect(await screen.findByText("Reschedule event?")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Reschedule"));

    await waitFor(() => expect(entryPutBodies.length).toBe(1));
    // The PUT carries the optimistic-concurrency token (the entry's
    // updatedAt) so the backend can detect a conflicting concurrent edit.
    expect(entryPutBodies[0]).toMatchObject({
      date: TARGET_DATE,
      type: "delivery",
      expectedUpdatedAt: "2026-06-01T00:00:00.000Z",
    });
    // The job startDate path was never used.
    expect(jobPutBodies).toHaveLength(0);

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Event rescheduled" }),
      ),
    );
  });

  // Dragging a manual entry back onto its own source day must be a harmless
  // no-op: no "Reschedule event?" confirmation opens, no PUT /api/schedule/:id
  // is sent, and no toast fires — mirroring the job entry's same-day no-op.
  it("is a no-op when a manual entry is dropped back on its own day", async () => {
    const jobPutBodies: unknown[] = [];
    const entryPutBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/schedule/${MANUAL_ENTRY_ID}(\\?|$)`).test(url)) {
        entryPutBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(makeManualEntry()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "PUT" && /\/api\/jobs\//.test(url)) {
        jobPutBodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeManualEntry()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${MANUAL_ENTRY_ID}`)).toBeInTheDocument());

    // Drop the manual entry back onto its source day — should cancel with no reschedule.
    dragEntryToDay(MANUAL_ENTRY_ID, SOURCE_DATE);

    expect(screen.queryByText("Reschedule event?")).not.toBeInTheDocument();
    await waitFor(() => expect(entryPutBodies.length).toBe(0));
    expect(jobPutBodies).toHaveLength(0);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  // A 409 stale_write on a manual entry means the delivery/inspection changed
  // under us (a concurrent edit). The manual-entry path must mirror the job
  // path: re-invalidate the schedule query (re-fetching fresh data) and surface
  // a destructive error toast rather than silently failing.
  it("re-invalidates the schedule query and shows an error toast on a 409 stale_write", async () => {
    const entryPutBodies: unknown[] = [];
    let scheduleFetchCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/schedule/${MANUAL_ENTRY_ID}(\\?|$)`).test(url)) {
        entryPutBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ code: "stale_write" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        scheduleFetchCount++;
        return new Response(JSON.stringify([makeManualEntry()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${MANUAL_ENTRY_ID}`)).toBeInTheDocument());
    const scheduleBefore = scheduleFetchCount;

    dragEntryToDay(MANUAL_ENTRY_ID, TARGET_DATE);
    fireEvent.click(await screen.findByText("Reschedule"));

    await waitFor(() => expect(entryPutBodies.length).toBe(1));

    // The conflict path invalidates the schedule query, triggering a re-fetch.
    await waitFor(() => expect(scheduleFetchCount).toBeGreaterThan(scheduleBefore));

    // And a destructive error toast surfaces the failure.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Could not reschedule event",
          variant: "destructive",
        }),
      ),
    );
  });
});

describe("Schedule — tap-to-move (touch) reschedule", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Touch devices don't fire native HTML5 drag events, so tapping an event arms
  // it (surfacing the move hint banner) and the next day tap places it. Arming a
  // job entry and tapping a new day must open the job confirmation and, on
  // confirm, PUT startDate only — same contract as the drag path.
  it("arms an event on tap and reschedules it via startDate on the next day tap", async () => {
    const putBodies: unknown[] = [];
    const scheduleBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/jobs/${JOB_ID}(\\?|$)`).test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ...makeJob(), startDate: TARGET_DATE }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      // A POST to /api/schedule would mean a standalone row was created.
      if (init?.method === "POST" && /\/api\/schedule(\?|$)/.test(url)) {
        scheduleBodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeEntry()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob()]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());

    // Tapping the event arms it: the move-hint banner appears.
    fireEvent.click(screen.getByTestId(`cal-event-${ENTRY_ID}`));
    expect(await screen.findByText('Tap a day to move "Patio Pour"')).toBeInTheDocument();

    // Tapping a new day places the armed event and opens the job confirmation.
    fireEvent.click(screen.getByTestId(`cal-day-${TARGET_DATE}`));
    fireEvent.click(await screen.findByText("Reschedule"));

    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]).toMatchObject({
      startDate: TARGET_DATE,
      expectedUpdatedAt: "2026-06-01T00:00:00.000Z",
    });
    // The startDate-only contract: no standalone schedule row was created.
    expect(scheduleBodies).toHaveLength(0);

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Job rescheduled" }),
      ),
    );
  });

  // Arming an event and tapping its own day is a no-op: no confirmation dialog
  // opens and no PUT is sent, mirroring the same-day drop behavior.
  it("is a no-op when the armed event is tapped back onto its own day", async () => {
    const putBodies: unknown[] = [];
    installFetch({
      jobs: [makeJob()],
      entries: [makeEntry()],
      putBodies,
      putResponse: () =>
        new Response(JSON.stringify(makeJob()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });

    renderSchedulePage();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());

    fireEvent.click(screen.getByTestId(`cal-event-${ENTRY_ID}`));
    expect(await screen.findByText('Tap a day to move "Patio Pour"')).toBeInTheDocument();

    // Tap the entry's own day — should cancel the move with no reschedule.
    fireEvent.click(screen.getByTestId(`cal-day-${SOURCE_DATE}`));

    expect(screen.queryByText("Reschedule job?")).not.toBeInTheDocument();
    await waitFor(() => expect(putBodies.length).toBe(0));
    expect(toastSpy).not.toHaveBeenCalled();
  });
});

// The week view renders its own grid of cal-day-* / cal-event-* targets but
// shares the exact same resolveReschedule / tap-to-move handlers as the month
// view. These tests anchor fixtures to two distinct days in the *current* week
// (so they always fall inside the 7-day week grid), flip the page into week
// view, and verify the same drag, manual-drag, and tap-to-move contracts hold.
const WEEK_START = startOfWeek(new Date());
const WEEK_SOURCE_DATE = format(addDays(WEEK_START, 1), "yyyy-MM-dd");
const WEEK_TARGET_DATE = format(addDays(WEEK_START, 4), "yyyy-MM-dd");

// Flip into week view and wait until the week grid is actually mounted. Empty
// week days render a "No events" placeholder that the month view never does, so
// its presence is a reliable, content-independent signal the switch completed.
async function switchToWeekView() {
  fireEvent.click(screen.getByText("Week"));
  // Generous timeout: under full-suite/validation load the week grid can take
  // well over the 1s default to mount, flaking otherwise-sound tests.
  await waitFor(() => expect(screen.getAllByText("No events").length).toBeGreaterThan(0), {
    timeout: 15000,
  });
}

describe("Schedule — week view drag / tap reschedule", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Dropping a job entry on a new day in week view must PUT startDate only
  // (plus the stale-write guard) and never POST a standalone schedule row —
  // the identical startDate-only contract the month view enforces.
  it("sets startDate only (no new schedule row) when a job is dropped on a new day", async () => {
    const putBodies: unknown[] = [];
    const scheduleBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/jobs/${JOB_ID}(\\?|$)`).test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ...makeJob(WEEK_SOURCE_DATE), startDate: WEEK_TARGET_DATE }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "POST" && /\/api\/schedule(\?|$)/.test(url)) {
        scheduleBodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeEntry(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();
    await switchToWeekView();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());

    dragEntryToDay(ENTRY_ID, WEEK_TARGET_DATE);

    fireEvent.click(await screen.findByText("Reschedule"));

    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]).toMatchObject({
      startDate: WEEK_TARGET_DATE,
      expectedUpdatedAt: "2026-06-01T00:00:00.000Z",
    });
    expect(scheduleBodies).toHaveLength(0);

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Job rescheduled" }),
      ),
    );
  });

  // A manually-created schedule row (no backing job) dragged in week view must
  // route through PUT /api/schedule/:id with the entry's own new date, never
  // the job startDate path — even though a job with the same id exists.
  it("routes a manual entry through the schedule-entry update, not the job", async () => {
    const jobPutBodies: unknown[] = [];
    const entryPutBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/schedule/${MANUAL_ENTRY_ID}(\\?|$)`).test(url)) {
        entryPutBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ...makeManualEntry(WEEK_SOURCE_DATE), date: WEEK_TARGET_DATE }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "PUT" && /\/api\/jobs\//.test(url)) {
        jobPutBodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeManualEntry(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();
    await switchToWeekView();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${MANUAL_ENTRY_ID}`)).toBeInTheDocument());

    dragEntryToDay(MANUAL_ENTRY_ID, WEEK_TARGET_DATE);

    expect(await screen.findByText("Reschedule event?")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Reschedule"));

    await waitFor(() => expect(entryPutBodies.length).toBe(1));
    expect(entryPutBodies[0]).toMatchObject({ date: WEEK_TARGET_DATE, type: "delivery" });
    expect(jobPutBodies).toHaveLength(0);

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Event rescheduled" }),
      ),
    );
  });

  // A manual entry dragged back onto its own source day in week view must be a
  // harmless no-op: no "Reschedule event?" confirmation opens, no PUT
  // /api/schedule/:id is sent, the job startDate path is never touched, and no
  // toast fires — mirroring the month view's manual same-day no-op.
  it("is a no-op when a manual entry is dropped back on its own day", async () => {
    const jobPutBodies: unknown[] = [];
    const entryPutBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/schedule/${MANUAL_ENTRY_ID}(\\?|$)`).test(url)) {
        entryPutBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(makeManualEntry(WEEK_SOURCE_DATE)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "PUT" && /\/api\/jobs\//.test(url)) {
        jobPutBodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeManualEntry(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();
    await switchToWeekView();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${MANUAL_ENTRY_ID}`)).toBeInTheDocument());

    // Drop the manual entry back onto its source day — should cancel with no reschedule.
    dragEntryToDay(MANUAL_ENTRY_ID, WEEK_SOURCE_DATE);

    expect(screen.queryByText("Reschedule event?")).not.toBeInTheDocument();
    await waitFor(() => expect(entryPutBodies.length).toBe(0));
    expect(jobPutBodies).toHaveLength(0);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  // The week view shares the same confirmRescheduleEntry handler as the month
  // view, so a 409 stale_write on a manual entry drag must behave identically:
  // re-invalidate the schedule query (re-fetching fresh data) and surface a
  // destructive error toast rather than failing silently.
  it("re-invalidates the schedule query and shows an error toast on a 409 stale_write", async () => {
    const entryPutBodies: unknown[] = [];
    let scheduleFetchCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/schedule/${MANUAL_ENTRY_ID}(\\?|$)`).test(url)) {
        entryPutBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ code: "stale_write" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        scheduleFetchCount++;
        return new Response(JSON.stringify([makeManualEntry(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();
    await switchToWeekView();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${MANUAL_ENTRY_ID}`)).toBeInTheDocument());
    const scheduleBefore = scheduleFetchCount;

    dragEntryToDay(MANUAL_ENTRY_ID, WEEK_TARGET_DATE);
    fireEvent.click(await screen.findByText("Reschedule"));

    await waitFor(() => expect(entryPutBodies.length).toBe(1));

    // The conflict path invalidates the schedule query, triggering a re-fetch.
    await waitFor(() => expect(scheduleFetchCount).toBeGreaterThan(scheduleBefore));

    // And a destructive error toast surfaces the failure.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Could not reschedule event",
          variant: "destructive",
        }),
      ),
    );
  });

  // Tap-to-move (touch) must work identically in week view: tapping a job entry
  // arms it (move-hint banner), and tapping a new day opens the job
  // confirmation and PUTs startDate only — no standalone schedule row.
  it("arms a job on tap and reschedules it via startDate on the next day tap", async () => {
    const putBodies: unknown[] = [];
    const scheduleBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/jobs/${JOB_ID}(\\?|$)`).test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ...makeJob(WEEK_SOURCE_DATE), startDate: WEEK_TARGET_DATE }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "POST" && /\/api\/schedule(\?|$)/.test(url)) {
        scheduleBodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeEntry(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();
    await switchToWeekView();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());

    fireEvent.click(screen.getByTestId(`cal-event-${ENTRY_ID}`));
    expect(await screen.findByText('Tap a day to move "Patio Pour"')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`cal-day-${WEEK_TARGET_DATE}`));
    fireEvent.click(await screen.findByText("Reschedule"));

    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]).toMatchObject({
      startDate: WEEK_TARGET_DATE,
      expectedUpdatedAt: "2026-06-01T00:00:00.000Z",
    });
    expect(scheduleBodies).toHaveLength(0);

    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Job rescheduled" }),
      ),
    );
  });

  // Dragging a job entry back onto its own (source) day in week view must be a
  // harmless no-op: no confirmation dialog opens, no PUT is sent, no schedule
  // POST is sent, and no toast fires — mirroring the month view's same-day drop
  // no-op and the week view's same-day tap no-op.
  it("is a no-op when a job is dropped back on its own day", async () => {
    const putBodies: unknown[] = [];
    const scheduleBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/jobs/${JOB_ID}(\\?|$)`).test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(makeJob(WEEK_SOURCE_DATE)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "POST" && /\/api\/schedule(\?|$)/.test(url)) {
        scheduleBodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeEntry(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();
    await switchToWeekView();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());

    // Drag the entry back onto its source day — should cancel with no reschedule.
    dragEntryToDay(ENTRY_ID, WEEK_SOURCE_DATE);

    expect(screen.queryByText("Reschedule job?")).not.toBeInTheDocument();
    await waitFor(() => expect(putBodies.length).toBe(0));
    expect(scheduleBodies).toHaveLength(0);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  // Arming an event by tap and tapping its own day must be a harmless no-op in
  // week view too: no confirmation dialog opens, no PUT is sent, and no toast
  // fires — mirroring the month view's same-day no-op contract. Touch users
  // tapping an event back onto its own day to cancel a move are the most likely
  // to trip a regression that accidentally fires a reschedule here.
  it("is a no-op when the armed event is tapped back onto its own day", async () => {
    const putBodies: unknown[] = [];
    const scheduleBodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/jobs/${JOB_ID}(\\?|$)`).test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(makeJob(WEEK_SOURCE_DATE)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.method === "POST" && /\/api\/schedule(\?|$)/.test(url)) {
        scheduleBodies.push(JSON.parse(String(init.body)));
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeEntry(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        return new Response(JSON.stringify([makeJob(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();
    await switchToWeekView();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());

    fireEvent.click(screen.getByTestId(`cal-event-${ENTRY_ID}`));
    expect(await screen.findByText('Tap a day to move "Patio Pour"')).toBeInTheDocument();

    // Tap the entry's own day — should cancel the move with no reschedule.
    fireEvent.click(screen.getByTestId(`cal-day-${WEEK_SOURCE_DATE}`));

    expect(screen.queryByText("Reschedule job?")).not.toBeInTheDocument();
    await waitFor(() => expect(putBodies.length).toBe(0));
    expect(scheduleBodies).toHaveLength(0);
    expect(toastSpy).not.toHaveBeenCalled();
  });

  // The week view shares the same resolveReschedule handler as the month view,
  // so a 409 stale_write on a job drag must behave identically here: the
  // conflict path re-invalidates the jobs + schedule queries (re-fetching fresh
  // data) and surfaces a destructive error toast rather than failing silently.
  it("re-invalidates queries and shows an error toast on a 409 stale_write", async () => {
    const putBodies: unknown[] = [];
    let jobsFetchCount = 0;
    let scheduleFetchCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/jobs/${JOB_ID}(\\?|$)`).test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ code: "stale_write" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        scheduleFetchCount++;
        return new Response(JSON.stringify([makeEntry(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        jobsFetchCount++;
        return new Response(JSON.stringify([makeJob(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();
    await switchToWeekView();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());
    const jobsBefore = jobsFetchCount;
    const scheduleBefore = scheduleFetchCount;

    dragEntryToDay(ENTRY_ID, WEEK_TARGET_DATE);
    fireEvent.click(await screen.findByText("Reschedule"));

    await waitFor(() => expect(putBodies.length).toBe(1));

    // The conflict path invalidates both queries, triggering re-fetches.
    await waitFor(() => expect(jobsFetchCount).toBeGreaterThan(jobsBefore));
    await waitFor(() => expect(scheduleFetchCount).toBeGreaterThan(scheduleBefore));

    // And a destructive error toast surfaces the failure.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Could not reschedule job",
          variant: "destructive",
        }),
      ),
    );
  });

  // Touch users on phones/tablets are the most likely to hit flaky networks, so
  // the tap-to-move path must handle a 409 stale_write exactly like the drag
  // path: arming a job by tap then tapping a new day must, on PUT conflict,
  // re-invalidate both the jobs + schedule queries and surface a destructive
  // error toast rather than failing silently.
  it("re-invalidates queries and shows an error toast on a 409 stale_write (tap-to-move)", async () => {
    const putBodies: unknown[] = [];
    let jobsFetchCount = 0;
    let scheduleFetchCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "PUT" && new RegExp(`/api/jobs/${JOB_ID}(\\?|$)`).test(url)) {
        putBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ code: "stale_write" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/schedule(\?|$)/.test(url)) {
        scheduleFetchCount++;
        return new Response(JSON.stringify([makeEntry(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (/\/api\/jobs(\?|$)/.test(url)) {
        jobsFetchCount++;
        return new Response(JSON.stringify([makeJob(WEEK_SOURCE_DATE)]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    renderSchedulePage();
    await switchToWeekView();

    await waitFor(() => expect(screen.getByTestId(`cal-event-${ENTRY_ID}`)).toBeInTheDocument());
    const jobsBefore = jobsFetchCount;
    const scheduleBefore = scheduleFetchCount;

    // Arm the job by tapping it, then tap a new day to place it.
    fireEvent.click(screen.getByTestId(`cal-event-${ENTRY_ID}`));
    expect(await screen.findByText('Tap a day to move "Patio Pour"')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId(`cal-day-${WEEK_TARGET_DATE}`));
    fireEvent.click(await screen.findByText("Reschedule"));

    await waitFor(() => expect(putBodies.length).toBe(1));

    // The conflict path invalidates both queries, triggering re-fetches.
    await waitFor(() => expect(jobsFetchCount).toBeGreaterThan(jobsBefore));
    await waitFor(() => expect(scheduleFetchCount).toBeGreaterThan(scheduleBefore));

    // And a destructive error toast surfaces the failure.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Could not reschedule job",
          variant: "destructive",
        }),
      ),
    );
  });
});
