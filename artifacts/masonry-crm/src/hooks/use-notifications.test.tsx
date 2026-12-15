import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

// useOpenNotification marks the notification read on open, which fires a
// POST through useNotifications. Stub the toast so a destructive rollback
// path (should it ever run) doesn't require mounting a Toaster.
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

import {
  useOpenNotification,
  type Notification,
} from "@/hooks/use-notifications";

function makeNotification(overrides: Partial<Notification>): Notification {
  return {
    id: 1,
    type: "estimate_signed",
    title: "Notification",
    message: null,
    relatedType: null,
    relatedId: null,
    createdAt: new Date().toISOString(),
    readAt: new Date().toISOString(),
    completedAt: null,
    ...overrides,
  };
}

// Renders a button per notification that calls the real useOpenNotification
// handler. Clicking it exercises the exact deep-link construction the bell /
// inbox use in production.
function OpenFixture({ notifications }: { notifications: Notification[] }) {
  const open = useOpenNotification();
  return (
    <>
      {notifications.map((n) => (
        <button
          key={n.id}
          data-testid={`open-${n.id}`}
          onClick={() => open(n)}
        >
          open {n.id}
        </button>
      ))}
    </>
  );
}

function renderFixture(notifications: Notification[]) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const memory = memoryLocation({ path: "/", record: true });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <Router hook={memory.hook as unknown as Parameters<typeof Router>[0]["hook"]}>
        <OpenFixture notifications={notifications} />
      </Router>
    </QueryClientProvider>,
  );
  return { ...utils, memory };
}

function lastPath(memory: ReturnType<typeof memoryLocation>): string {
  const history = memory.history ?? [];
  return history[history.length - 1] ?? "/";
}

// Counts the POST /api/notifications/:id/read calls the mocked fetch saw for a
// given notification id. The list query also fires a GET against
// /api/notifications, so we match on the /read suffix + POST method only.
function markReadCalls(id: number): number {
  const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
  return fetchMock.mock.calls.filter(([url, init]) => {
    const u = typeof url === "string" ? url : String(url);
    const method = (init as RequestInit | undefined)?.method;
    return u.endsWith(`/api/notifications/${id}/read`) && method === "POST";
  }).length;
}

let originalFetch: typeof fetch | undefined;

beforeEach(() => {
  originalFetch = (globalThis as { fetch?: typeof fetch }).fetch;
  // Satisfy the mark-read POST (and any ambient list fetch) without hitting
  // the network; the response body is irrelevant to navigation.
  (globalThis as { fetch: typeof fetch }).fetch = vi.fn(async () =>
    new Response("[]", {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  ) as unknown as typeof fetch;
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

describe("useOpenNotification deep links", () => {
  it("links a 'pick a lead' (lead_advance_ambiguous) notification to /estimates?quote=:estimateId", () => {
    const n = makeNotification({
      id: 501,
      type: "lead_advance_ambiguous",
      title: "Signed quote needs a lead",
      relatedType: "estimate",
      relatedId: 5001,
    });
    const { memory } = renderFixture([n]);

    act(() => {
      fireEvent.click(screen.getByTestId("open-501"));
    });

    // The upstream half of the deep link: it must point at the Estimates page
    // with the correct estimate id so the New Leads list narrows to the right
    // client.
    expect(lastPath(memory)).toBe("/estimates?quote=5001");
  });

  it("builds the link from the notification's own estimate id (no cross-talk between rows)", () => {
    const a = makeNotification({
      id: 1,
      type: "lead_advance_ambiguous",
      relatedType: "estimate",
      relatedId: 7777,
    });
    const b = makeNotification({
      id: 2,
      type: "lead_advance_ambiguous",
      relatedType: "estimate",
      relatedId: 8888,
    });
    const { memory } = renderFixture([a, b]);

    act(() => {
      fireEvent.click(screen.getByTestId("open-2"));
    });
    expect(lastPath(memory)).toBe("/estimates?quote=8888");

    act(() => {
      fireEvent.click(screen.getByTestId("open-1"));
    });
    expect(lastPath(memory)).toBe("/estimates?quote=7777");
  });

  it("does not build a quote deep link when the ambiguous notification has no estimate id", () => {
    const n = makeNotification({
      id: 502,
      type: "lead_advance_ambiguous",
      relatedType: "estimate",
      relatedId: null,
    });
    const { memory } = renderFixture([n]);

    act(() => {
      fireEvent.click(screen.getByTestId("open-502"));
    });

    // Missing id => no navigation, and certainly no malformed ?quote=null link.
    expect(lastPath(memory)).toBe("/");
    expect((memory.history ?? []).some((p) => p.includes("quote="))).toBe(false);
  });

  it("links a 'client has no email' (job_reminder_no_email) notification to /clients?clientId=:clientId", () => {
    const n = makeNotification({
      id: 503,
      type: "job_reminder_no_email",
      title: 'Job "Patio pour" starts 2026-07-14 — client has no email',
      relatedType: "client",
      relatedId: 31,
    });
    const { memory } = renderFixture([n]);

    act(() => {
      fireEvent.click(screen.getByTestId("open-503"));
    });

    // Lands on the Clients page focused on the email-less client so the
    // admin can add the address (or grab the phone number and call).
    expect(lastPath(memory)).toBe("/clients?clientId=31");
  });

  it("links a permit alert (plat_of_survey_uploaded) to the Awaiting Permit queue at /jobs?tab=awaiting-permit", () => {
    const n = makeNotification({
      id: 504,
      type: "plat_of_survey_uploaded",
      title: "Plat of survey uploaded by Jane Doe",
      relatedType: "job",
      relatedId: 42,
    });
    const { memory } = renderFixture([n]);

    act(() => {
      fireEvent.click(screen.getByTestId("open-504"));
    });

    // Permit-related alerts drop the user straight into the permit queue
    // (the Awaiting Permit tab on Scheduled Leads), not the plain /jobs
    // Scheduled tab and not the job folder.
    expect(lastPath(memory)).toBe("/jobs?tab=awaiting-permit");
  });

  it("links a cold-email reply (marketing_reply) notification to the Marketing page", () => {
    const n = makeNotification({
      id: 506,
      type: "marketing_reply",
      title: "Lakeside Builders replied to your cold email",
      relatedType: "marketing_item",
      relatedId: 100,
    });
    const { memory } = renderFixture([n]);

    act(() => {
      fireEvent.click(screen.getByTestId("open-506"));
    });

    // Deep-links to the specific item so the Marketing page can scroll to
    // and highlight the replied card.
    expect(lastPath(memory)).toBe("/marketing?item=100");
  });

  it("still sends other job-scoped notifications to that job's folder", () => {
    const n = makeNotification({
      id: 505,
      type: "some_other_job_alert",
      relatedType: "job",
      relatedId: 42,
    });
    const { memory } = renderFixture([n]);

    act(() => {
      fireEvent.click(screen.getByTestId("open-505"));
    });

    expect(lastPath(memory)).toBe("/jobs/42/folder");
  });

  it("leaves non-deep-link notifications on their normal routes (signed estimate, paid invoice, superseded lead)", () => {
    const signed = makeNotification({
      id: 601,
      type: "estimate_signed",
      relatedType: "estimate",
      relatedId: 1042,
    });
    const invoice = makeNotification({
      id: 602,
      type: "invoice_paid",
      relatedType: "invoice",
      relatedId: 77,
    });
    const lead = makeNotification({
      id: 603,
      type: "lead_superseded",
      relatedType: "lead",
      relatedId: 9,
    });
    const { memory } = renderFixture([signed, invoice, lead]);

    act(() => {
      fireEvent.click(screen.getByTestId("open-601"));
    });
    // A plain signed-quote notification opens the quote viewer, not the lead
    // picker.
    expect(lastPath(memory)).toBe("/view-quote/1042");
    expect((memory.history ?? []).some((p) => p.includes("quote="))).toBe(false);

    act(() => {
      fireEvent.click(screen.getByTestId("open-602"));
    });
    expect(lastPath(memory)).toBe("/invoices/77");

    act(() => {
      fireEvent.click(screen.getByTestId("open-603"));
    });
    expect(lastPath(memory)).toBe("/estimates");
  });
});

describe("useOpenNotification marks read on open", () => {
  it("fires the mark-read POST exactly once when opening an unread notification", async () => {
    const n = makeNotification({
      id: 701,
      type: "estimate_signed",
      relatedType: "estimate",
      relatedId: 1042,
      readAt: null,
    });
    renderFixture([n]);

    act(() => {
      fireEvent.click(screen.getByTestId("open-701"));
    });

    // The mutation runs asynchronously, so wait for the POST to land before
    // asserting the count.
    await waitFor(() => expect(markReadCalls(701)).toBe(1));
    expect(markReadCalls(701)).toBe(1);
  });

  it("does not fire mark-read again when opening an already-read notification", async () => {
    const n = makeNotification({
      id: 702,
      type: "estimate_signed",
      relatedType: "estimate",
      relatedId: 1042,
      readAt: new Date().toISOString(),
    });
    const { memory } = renderFixture([n]);

    act(() => {
      fireEvent.click(screen.getByTestId("open-702"));
    });

    // Still navigates (so we know the handler ran), but skips the mark-read
    // call because the notification is already read.
    await waitFor(() => expect(lastPath(memory)).toBe("/view-quote/1042"));
    expect(markReadCalls(702)).toBe(0);
  });
});
