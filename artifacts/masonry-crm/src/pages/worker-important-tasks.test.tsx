import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

// use-worker-notifications surfaces mark-all-read failures through a toast.
const { toastSpy } = vi.hoisted(() => ({ toastSpy: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastSpy, dismiss: vi.fn(), toasts: [] }),
}));

import WorkerImportantTasks from "./worker-important-tasks";
import { WorkerNotificationBell } from "@/components/worker-notification-bell";
import { LanguageProvider } from "@/lib/i18n";

interface NotificationRow {
  id: number;
  type: string;
  title: string;
  message: string | null;
  relatedType: string | null;
  relatedId: number | null;
  createdAt: string;
  readAt: string | null;
  completedAt: string | null;
}

function makeNotification(overrides: Partial<NotificationRow> = {}): NotificationRow {
  return {
    id: 1,
    type: "crew_assigned",
    title: "You were added to a job",
    message: "Patio install at 1 Main St",
    relatedType: null,
    relatedId: null,
    createdAt: "2026-08-01T12:00:00.000Z",
    readAt: null,
    completedAt: null,
    ...overrides,
  };
}

type Recorded = { url: string; method: string };

// Stateful fetch mock: the read/read-all POSTs actually flip readAt on the
// in-memory rows, so react-query's onSettled invalidation refetch confirms
// (rather than reverts) the optimistic cache update — same as the real API.
function mockApi(initial: NotificationRow[], opts: { errorOnReadAll?: boolean } = {}) {
  const items = initial.map((n) => ({ ...n }));
  const recorded: Recorded[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET") recorded.push({ url, method });

    if (method === "POST" && /\/worker-portal\/notifications\/read-all$/.test(url)) {
      if (opts.errorOnReadAll) {
        return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
      }
      let updated = 0;
      for (const n of items) {
        if (!n.readAt) {
          n.readAt = new Date().toISOString();
          updated++;
        }
      }
      return new Response(JSON.stringify({ success: true, updated }), { status: 200 });
    }
    const readMatch = url.match(/\/worker-portal\/notifications\/(\d+)\/read$/);
    if (method === "POST" && readMatch) {
      const row = items.find((n) => n.id === Number(readMatch[1]));
      if (row) row.readAt = new Date().toISOString();
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (/\/worker-portal\/notifications$/.test(url)) {
      return new Response(JSON.stringify(items), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  return { recorded, fetchMock };
}

// Render the page together with the header bell in ONE QueryClient, the way
// they coexist in the app (bell in the Layout header, page below) — proving
// that reading an item updates the badge because they share a query.
function renderInboxWithBell() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/worker-portal/tasks" });
  return render(
    <QueryClientProvider client={queryClient}>
      <LanguageProvider>
        <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
          <WorkerNotificationBell />
          <WorkerImportantTasks />
        </Router>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.setItem("workerToken", "test-token");
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("worker notification bell badge", () => {
  it("shows the unread count and hides the badge at zero", async () => {
    mockApi([
      makeNotification({ id: 1 }),
      makeNotification({ id: 2, title: "Second" }),
      makeNotification({ id: 3, title: "Old news", readAt: "2026-07-30T09:00:00.000Z" }),
    ]);
    renderInboxWithBell();

    // 2 unread of 3 total.
    expect(await screen.findByTestId("worker-notification-bell-count")).toHaveTextContent("2");
  });

  it("renders no badge when everything is read", async () => {
    mockApi([makeNotification({ id: 1, readAt: "2026-07-30T09:00:00.000Z" })]);
    renderInboxWithBell();

    // Wait for the list to arrive, then assert the badge never mounted.
    await screen.findByTestId("wn-item-1");
    expect(screen.queryByTestId("worker-notification-bell-count")).not.toBeInTheDocument();
  });

  it("links to the Important Tasks page", async () => {
    mockApi([]);
    renderInboxWithBell();
    const bell = await screen.findByTestId("worker-notification-bell");
    expect(bell).toHaveAttribute("href", "/worker-portal/tasks");
  });
});

describe("Important Tasks page", () => {
  it("lists notifications newest first with unread items visually distinct", async () => {
    mockApi([
      makeNotification({ id: 1, title: "Oldest", createdAt: "2026-07-01T08:00:00.000Z", readAt: "2026-07-02T08:00:00.000Z" }),
      makeNotification({ id: 2, title: "Middle", createdAt: "2026-07-15T08:00:00.000Z" }),
      makeNotification({ id: 3, title: "Newest", createdAt: "2026-08-01T08:00:00.000Z" }),
    ]);
    renderInboxWithBell();

    const items = await screen.findAllByTestId(/^wn-item-\d+$/);
    expect(items.map((el) => el.getAttribute("data-testid"))).toEqual([
      "wn-item-3",
      "wn-item-2",
      "wn-item-1",
    ]);

    // Unread rows carry the unread dot; read rows don't.
    expect(screen.getByTestId("wn-unread-dot-3")).toBeInTheDocument();
    expect(screen.getByTestId("wn-unread-dot-2")).toBeInTheDocument();
    expect(screen.queryByTestId("wn-unread-dot-1")).not.toBeInTheDocument();
    // Read rows are labeled "Read".
    expect(within(items[2]).getByText("Read")).toBeInTheDocument();
  });

  it("shows the empty state when there are no notifications", async () => {
    mockApi([]);
    renderInboxWithBell();
    expect(await screen.findByTestId("wn-empty")).toHaveTextContent("You're all caught up.");
  });

  it("marks an item read on tap and drops the bell badge count", async () => {
    const { recorded } = mockApi([
      makeNotification({ id: 5, title: "Tap me" }),
      makeNotification({ id: 6, title: "Still unread" }),
    ]);
    renderInboxWithBell();

    expect(await screen.findByTestId("worker-notification-bell-count")).toHaveTextContent("2");

    fireEvent.click(await screen.findByTestId("wn-item-5"));

    // The POST hit the worker-scoped read endpoint.
    await waitFor(() =>
      expect(
        recorded.filter((r) => /\/worker-portal\/notifications\/5\/read$/.test(r.url)).length,
      ).toBe(1),
    );
    // Badge and unread styling updated (optimistically, confirmed by refetch).
    await waitFor(() =>
      expect(screen.getByTestId("worker-notification-bell-count")).toHaveTextContent("1"),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("wn-unread-dot-5")).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("wn-unread-dot-6")).toBeInTheDocument();
  });

  it("mark all read clears every unread row and hides the badge", async () => {
    const { recorded } = mockApi([
      makeNotification({ id: 7, title: "One" }),
      makeNotification({ id: 8, title: "Two" }),
      makeNotification({ id: 9, title: "Already read", readAt: "2026-07-30T09:00:00.000Z" }),
    ]);
    renderInboxWithBell();

    fireEvent.click(await screen.findByTestId("wn-mark-all-read"));

    await waitFor(() =>
      expect(
        recorded.filter((r) => /\/worker-portal\/notifications\/read-all$/.test(r.url)).length,
      ).toBe(1),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("worker-notification-bell-count")).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId("wn-unread-dot-7")).not.toBeInTheDocument();
    expect(screen.queryByTestId("wn-unread-dot-8")).not.toBeInTheDocument();
    // The button hides once nothing is unread.
    await waitFor(() =>
      expect(screen.queryByTestId("wn-mark-all-read")).not.toBeInTheDocument(),
    );
  });

  it("rolls back and toasts when mark-all-read fails", async () => {
    mockApi([makeNotification({ id: 10 })], { errorOnReadAll: true });
    renderInboxWithBell();

    fireEvent.click(await screen.findByTestId("wn-mark-all-read"));

    // Failure surfaced via destructive toast and the row stayed unread.
    await waitFor(() =>
      expect(toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "destructive" }),
      ),
    );
    await waitFor(() => expect(screen.getByTestId("wn-unread-dot-10")).toBeInTheDocument());
    expect(await screen.findByTestId("worker-notification-bell-count")).toHaveTextContent("1");
  });
});
