import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

// The Layout pulls in the AuthProvider hook (which itself talks to the
// replit-auth-web package). For these tests we just need a logged-in admin
// shell, so swap useAuthContext for a static stub.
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

// Suppress destructive toasts that fire on the rollback test path so we
// don't have to mount a Toaster.
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn(), dismiss: vi.fn(), toasts: [] }),
}));

import { Layout } from "@/components/layout";
import { LanguageProvider } from "@/lib/i18n";
import { NotificationItem } from "@/components/notification-item";
import {
  useNotifications,
  useOpenNotification,
} from "@/hooks/use-notifications";

// Radix's Popover relies on pointer-capture APIs that jsdom does not ship.
// Patch the bare minimum so PopoverTrigger's click handler can open the
// popover content under test.
beforeEach(() => {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

type Notification = {
  id: number;
  type: string;
  title: string;
  message: string | null;
  relatedType: string | null;
  relatedId: number | null;
  createdAt: string;
  readAt: string | null;
  completedAt: string | null;
};

// Stand-in for the dashboard's inbox card. It calls the same useNotifications
// hook with `poll: false` and renders NotificationItem rows the same way the
// real dashboard does, so this faithfully exercises the shared react-query
// cache contract that the dashboard depends on. Keeping it in-test avoids
// pulling in the full Dashboard page (which fans out into dozens of queries
// and dialogs that aren't relevant to bell behavior).
function DashboardInboxFixture() {
  const {
    notifications,
    isLoading,
    deleteNotification,
    deletingNotificationId,
    markRead,
  } = useNotifications({ poll: false });
  const openNotification = useOpenNotification();

  return (
    <section data-testid="dashboard-inbox">
      <h2>Inbox</h2>
      {isLoading ? (
        <p>Loading…</p>
      ) : notifications.length === 0 ? (
        <p data-testid="dashboard-inbox-empty">All caught up.</p>
      ) : (
        notifications.map((n) => (
          <NotificationItem
            key={n.id}
            notification={n}
            onOpen={openNotification}
            onDelete={deleteNotification}
            onMarkRead={markRead}
            deleting={deletingNotificationId === n.id}
          />
        ))
      )}
    </section>
  );
}

type FetchMockOptions = {
  initial: Notification[];
  failDelete?: boolean;
};

type FetchHandle = {
  state: { items: Notification[] };
  fetchMock: ReturnType<typeof vi.fn>;
  setFailDelete: (value: boolean) => void;
};

function installFetchMock(opts: FetchMockOptions): FetchHandle {
  const state = { items: [...opts.initial] };
  let failDelete = opts.failDelete ?? false;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method || "GET").toUpperCase();

    // GET /api/notifications -> list
    if (url.endsWith("/api/notifications") && method === "GET") {
      return jsonResponse(state.items);
    }
    // DELETE /api/notifications -> clear all
    if (url.endsWith("/api/notifications") && method === "DELETE") {
      state.items = [];
      return jsonResponse({ success: true });
    }
    // DELETE /api/notifications/:id
    const deleteMatch = url.match(/\/api\/notifications\/(\d+)$/);
    if (deleteMatch && method === "DELETE") {
      if (failDelete) {
        return jsonResponse({ error: "boom" }, 500);
      }
      const id = Number(deleteMatch[1]);
      state.items = state.items.filter((n) => n.id !== id);
      return jsonResponse({ success: true });
    }
    // POST /api/notifications/:id/read
    const readOneMatch = url.match(/\/api\/notifications\/(\d+)\/read$/);
    if (readOneMatch && method === "POST") {
      const id = Number(readOneMatch[1]);
      state.items = state.items.map((n) =>
        n.id === id && !n.readAt ? { ...n, readAt: new Date().toISOString() } : n,
      );
      return jsonResponse({ success: true });
    }
    // POST /api/notifications/read-all
    if (url.endsWith("/api/notifications/read-all") && method === "POST") {
      const now = new Date().toISOString();
      state.items = state.items.map((n) => (n.readAt ? n : { ...n, readAt: now }));
      return jsonResponse({ success: true });
    }

    // Quietly satisfy any other ambient fetches (e.g. PWA pings).
    return jsonResponse([]);
  });

  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  return {
    state,
    fetchMock,
    setFailDelete: (value: boolean) => {
      failDelete = value;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function buildNotifications(): Notification[] {
  // Pinned in chronological order (newest first) since the API returns rows
  // ordered by createdAt desc and useNotifications consumes the order as-is.
  const base = Date.now();
  return [
    {
      id: 101,
      type: "lead_advance_ambiguous",
      title: "Signed quote needs a lead",
      message: "Pick which lead to schedule",
      relatedType: "estimate",
      relatedId: 5001,
      createdAt: new Date(base - 60_000).toISOString(),
      readAt: null,
      completedAt: null,
    },
    {
      id: 102,
      type: "estimate_signed",
      title: "Quote #Q-1042 was signed",
      message: "Ada Lovelace signed the quote",
      relatedType: "estimate",
      relatedId: 1042,
      createdAt: new Date(base - 5 * 60_000).toISOString(),
      readAt: null,
      completedAt: null,
    },
    {
      id: 103,
      type: "invoice_paid",
      title: "Invoice INV-77 was paid",
      message: null,
      relatedType: "invoice",
      relatedId: 77,
      createdAt: new Date(base - 60 * 60_000).toISOString(),
      readAt: null,
      completedAt: null,
    },
  ];
}

function renderAdminShell({
  path = "/",
  children,
}: {
  path?: string;
  children: React.ReactNode;
}) {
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
          <Layout mode="admin">{children}</Layout>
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

async function findBell(): Promise<HTMLElement> {
  return await screen.findByTestId("notification-bell");
}

describe("Global notification bell", () => {
  it.each([
    ["dashboard", "/"],
    ["schedule", "/schedule"],
    ["invoices", "/invoices"],
  ])(
    "renders the bell with unread count and amber needs-review styling on the %s page",
    async (_label, path) => {
      installFetchMock({ initial: buildNotifications() });

      renderAdminShell({
        path,
        children: <div data-testid="page-body">page body</div>,
      });

      const bell = await findBell();
      expect(bell).toBeInTheDocument();

      const badge = await screen.findByTestId("notification-bell-count");
      // Three unread notifications were seeded.
      expect(badge).toHaveTextContent("3");
      // Ambiguous unread (lead_advance_ambiguous) flips the badge to amber +
      // pulsing so operators notice the "needs review" state.
      expect(badge.className).toMatch(/bg-amber-500/);
      expect(badge.className).toMatch(/animate-pulse/);

      // Accessibility: the aria-label should also surface the needs-review
      // count for screen reader users.
      expect(bell).toHaveAttribute(
        "aria-label",
        expect.stringContaining("need review"),
      );
    },
  );

  it("drops the amber styling when no ambiguous notifications are present", async () => {
    installFetchMock({
      initial: [
        {
          id: 200,
          type: "estimate_signed",
          title: "Quote signed",
          message: null,
          relatedType: "estimate",
          relatedId: 1,
          createdAt: new Date().toISOString(),
          readAt: null,
          completedAt: null,
        },
      ],
    });

    renderAdminShell({ children: <div /> });

    const badge = await screen.findByTestId("notification-bell-count");
    expect(badge).toHaveTextContent("1");
    // No ambiguous unread => the brand red badge, not the amber alert one.
    expect(badge.className).not.toMatch(/bg-amber-500/);
    expect(badge.className).toMatch(/bg-\[#5C1A0B\]/);
  });

  it("popover lists the same notifications as the dashboard inbox card", async () => {
    installFetchMock({ initial: buildNotifications() });

    renderAdminShell({ children: <DashboardInboxFixture /> });

    // Wait for the shared react-query state to hydrate before opening the
    // popover so the inbox isn't still in its loading shimmer.
    const dashboardInbox = await screen.findByTestId("dashboard-inbox");
    await waitFor(() => {
      expect(within(dashboardInbox).getByTestId("notification-item-101")).toBeInTheDocument();
    });

    // Open the popover.
    const bell = await findBell();
    await act(async () => {
      fireEvent.click(bell);
    });

    const popover = await screen.findByTestId("notification-bell-popover");

    for (const id of [101, 102, 103]) {
      // Each notification renders once in the dashboard card and once in the
      // popover — proof both UIs are reading the same react-query cache.
      expect(within(dashboardInbox).getByTestId(`notification-item-${id}`)).toBeInTheDocument();
      expect(within(popover).getByTestId(`notification-item-${id}`)).toBeInTheDocument();
    }
  });

  it("deleting from the bell removes the notification from the dashboard inbox without a refresh", async () => {
    installFetchMock({ initial: buildNotifications() });

    renderAdminShell({ children: <DashboardInboxFixture /> });

    const dashboardInbox = await screen.findByTestId("dashboard-inbox");
    await waitFor(() => {
      expect(within(dashboardInbox).getByTestId("notification-item-101")).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(await findBell());
    });
    const popover = await screen.findByTestId("notification-bell-popover");

    const popoverItem = within(popover).getByTestId("notification-item-102");
    const deleteBtn = within(popoverItem).getByLabelText("Delete notification");
    await act(async () => {
      fireEvent.click(deleteBtn);
    });

    // Optimistic update should drop it from BOTH consumers immediately.
    await waitFor(() => {
      expect(within(dashboardInbox).queryByTestId("notification-item-102")).toBeNull();
    });
    expect(within(popover).queryByTestId("notification-item-102")).toBeNull();

    // Badge should fall from 3 -> 2.
    await waitFor(() => {
      expect(screen.getByTestId("notification-bell-count")).toHaveTextContent("2");
    });
  });

  it("deleting from the dashboard inbox card removes the notification from the bell", async () => {
    installFetchMock({ initial: buildNotifications() });

    renderAdminShell({ children: <DashboardInboxFixture /> });

    const dashboardInbox = await screen.findByTestId("dashboard-inbox");
    await waitFor(() => {
      expect(within(dashboardInbox).getByTestId("notification-item-103")).toBeInTheDocument();
    });

    const dashItem = within(dashboardInbox).getByTestId("notification-item-103");
    await act(async () => {
      fireEvent.click(within(dashItem).getByLabelText("Delete notification"));
    });

    await waitFor(() => {
      expect(within(dashboardInbox).queryByTestId("notification-item-103")).toBeNull();
    });

    // Open the bell and confirm the deleted item is gone from the popover too.
    await act(async () => {
      fireEvent.click(await findBell());
    });
    const popover = await screen.findByTestId("notification-bell-popover");
    expect(within(popover).queryByTestId("notification-item-103")).toBeNull();
    expect(within(popover).getByTestId("notification-item-101")).toBeInTheDocument();
  });

  it("clearing all from the bell empties the dashboard inbox card", async () => {
    installFetchMock({ initial: buildNotifications() });

    renderAdminShell({ children: <DashboardInboxFixture /> });

    const dashboardInbox = await screen.findByTestId("dashboard-inbox");
    await waitFor(() => {
      expect(within(dashboardInbox).getByTestId("notification-item-101")).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(await findBell());
    });

    const clearBtn = await screen.findByTestId("notification-bell-clear-all");
    await act(async () => {
      fireEvent.click(clearBtn);
    });

    // Optimistic clear empties both consumers right away.
    await waitFor(() => {
      expect(within(dashboardInbox).getByTestId("dashboard-inbox-empty")).toBeInTheDocument();
    });

    // Badge disappears entirely once unreadCount hits 0.
    await waitFor(() => {
      expect(screen.queryByTestId("notification-bell-count")).toBeNull();
    });
  });

  it("rolls back the optimistic delete in both UIs when the API call fails", async () => {
    const handle = installFetchMock({
      initial: buildNotifications(),
      failDelete: true,
    });

    renderAdminShell({ children: <DashboardInboxFixture /> });

    const dashboardInbox = await screen.findByTestId("dashboard-inbox");
    await waitFor(() => {
      expect(within(dashboardInbox).getByTestId("notification-item-102")).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(await findBell());
    });
    const popover = await screen.findByTestId("notification-bell-popover");

    const popoverItem = within(popover).getByTestId("notification-item-102");
    await act(async () => {
      fireEvent.click(within(popoverItem).getByLabelText("Delete notification"));
    });

    // After the failed DELETE settles, the cache is restored from the snapshot
    // so the deleted item should reappear in BOTH consumers (no manual refetch
    // required).
    await waitFor(() => {
      expect(within(dashboardInbox).getByTestId("notification-item-102")).toBeInTheDocument();
    });
    expect(within(popover).getByTestId("notification-item-102")).toBeInTheDocument();

    // Sanity: the server-side state was never mutated because DELETE failed.
    expect(handle.state.items.some((n) => n.id === 102)).toBe(true);
  });
});
