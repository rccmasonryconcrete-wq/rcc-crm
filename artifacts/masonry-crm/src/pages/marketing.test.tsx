import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

// The mock must return STABLE function references: the page's reload callback
// depends on `toast`, so a fresh vi.fn() per render would retrigger the load
// effect in a loop and overwrite optimistic item updates with fixture data.
const stableToast = vi.fn();
const stableDismiss = vi.fn();
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: stableToast, dismiss: stableDismiss, toasts: [] }),
}));

import Marketing from "./marketing";
import { LanguageProvider } from "@/lib/i18n";

function rejectedEmailItem() {
  return {
    id: 100,
    campaignId: 7,
    kind: "email",
    platform: null,
    prospectCompany: "Lakeside Builders",
    prospectContact: "Sam",
    prospectLocation: "McHenry, IL",
    prospectEmail: "sam@lakeside.example",
    prospectDescription: "GC",
    lowConfidence: false,
    angle: "intro",
    subject: "Hello",
    content: "Hi Sam",
    hashtags: [],
    status: "rejected",
    errorMessage: null,
    errorCode: null,
  };
}

const SUSPENSION_RAW =
  "Account suspended. Follow the instructions in your Inbox to verify your account. WASCL UserAccount verdict is Suspend, ShowTierUpgrade";

function suspendedEmailItem(id: number) {
  return {
    ...rejectedEmailItem(),
    id,
    status: "failed",
    errorMessage: SUSPENSION_RAW,
    errorCode: "outlook_suspended",
  };
}

const CAMPAIGN = {
  id: 7,
  campaignNumber: 3,
  runDate: "2026-07-22",
  source: "manual",
  driveStatus: "saved",
  driveLink: "https://drive.example/f1",
  driveError: null,
  createdAt: "2026-07-22T12:00:00.000Z",
  items: [rejectedEmailItem()],
};

const CONNECTIONS = {
  outlook: { configured: true, connected: true },
  meta: {
    configured: false,
    connected: false,
    accountLabel: null,
    pageName: null,
    instagramLinked: false,
    needsReconnect: false,
    tokenExpiresAt: null,
    pendingPages: [],
  },
  linkedin: { configured: false, connected: false, accountLabel: null },
};

const SETTINGS = { autoRunEnabled: false, autoRunTime: "07:00", lastAutoRunDate: null };

function mockFetch(onRegenerate: () => void) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.includes("/marketing/items/100/regenerate") && init?.method === "POST") {
      onRegenerate();
      // Backend regenerates the draft and resets it to pending review.
      return json({ ...rejectedEmailItem(), status: "pending", content: "Fresh draft" });
    }
    if (url.includes("/marketing/campaigns")) return json([CAMPAIGN]);
    if (url.includes("/marketing/connections")) return json(CONNECTIONS);
    if (url.includes("/marketing/settings")) return json(SETTINGS);
    return json({});
  });
  (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe("Marketing — rejected items keep a one-click regenerate path", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  // Requirement: "Rejected items are discarded, with a one-click regenerate
  // option." The Regenerate button must therefore stay visible on rejected
  // cards (not just pending ones), and clicking it must hit the regenerate
  // endpoint and return the item to pending with refreshed content.
  it("shows Regenerate on a rejected item and returns it to pending on click", async () => {
    let regenerated = false;
    mockFetch(() => {
      regenerated = true;
    });
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    const regenBtn = await screen.findByTestId("button-regenerate-100");
    expect(regenBtn).toBeInTheDocument();
    // Approve/reject are NOT offered on an already-rejected item.
    expect(screen.queryByTestId("button-approve-100")).not.toBeInTheDocument();
    expect(screen.queryByTestId("button-reject-100")).not.toBeInTheDocument();

    fireEvent.click(regenBtn);

    await waitFor(() => expect(regenerated).toBe(true));
    // The card reflects the regenerated pending draft.
    await waitFor(
      () => expect(screen.getByTestId("text-content-100")).toHaveTextContent("Fresh draft"),
      { timeout: 3000 },
    );
    expect(screen.getByTestId("badge-status-pending")).toBeInTheDocument();
    expect(screen.getByTestId("button-approve-100")).toBeInTheDocument();
  });
});

describe("Marketing — friendly Outlook-suspension errors", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function mockFetchWithItems(items: unknown[]) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/marketing/campaigns")) return json([{ ...CAMPAIGN, items }]);
      if (url.includes("/marketing/connections")) return json(CONNECTIONS);
      if (url.includes("/marketing/settings")) return json(SETTINGS);
      return json({});
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  it("shows bilingual-keyed friendly guidance with the raw error demoted to detail", async () => {
    mockFetchWithItems([suspendedEmailItem(100)]);
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    const title = await screen.findByTestId("text-error-title-100");
    expect(title).toHaveTextContent("Outlook account suspended by Microsoft");
    // Raw provider message is secondary detail, not the headline.
    expect(title).not.toHaveTextContent("WASCL");
    expect(screen.getByTestId("text-error-detail-100")).toHaveTextContent(SUSPENSION_RAW);
    // Retry + Dismiss stay available exactly as for any failed item.
    expect(screen.getByTestId("button-retry-100")).toBeInTheDocument();
    expect(screen.getByTestId("button-dismiss-100")).toBeInTheDocument();
    // One suspended item → no page-level banner yet.
    expect(screen.queryByTestId("banner-outlook-suspended")).not.toBeInTheDocument();
  });

  it("shows a generic 'send failed' heading for unrecognized provider errors", async () => {
    mockFetchWithItems([
      { ...rejectedEmailItem(), status: "failed", errorMessage: "Mailbox quota exceeded", errorCode: null },
    ]);
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    const title = await screen.findByTestId("text-error-title-100");
    expect(title).toHaveTextContent("Send failed");
    expect(title).not.toHaveTextContent("Mailbox quota exceeded");
    expect(screen.getByTestId("text-error-detail-100")).toHaveTextContent("Mailbox quota exceeded");
    expect(screen.queryByTestId("banner-outlook-suspended")).not.toBeInTheDocument();
  });

  it("retry failure toast shows friendly guidance, never the raw WASCL text", async () => {
    // Start with one suspended item; the retry endpoint fails again with the
    // suspension code (account still suspended).
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/marketing/items/100/retry") && init?.method === "POST") {
        return json(suspendedEmailItem(100));
      }
      if (url.includes("/marketing/campaigns")) return json([{ ...CAMPAIGN, items: [suspendedEmailItem(100)] }]);
      if (url.includes("/marketing/connections")) return json(CONNECTIONS);
      if (url.includes("/marketing/settings")) return json(SETTINGS);
      return json({});
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    fireEvent.click(await screen.findByTestId("button-retry-100"));

    await waitFor(() =>
      expect(stableToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Outlook account suspended by Microsoft" }),
      ),
    );
    // The raw provider message never reaches the toast.
    for (const call of stableToast.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("WASCL");
    }
  });

  it("generic send-failure toast omits the raw provider message", async () => {
    const failedGeneric = {
      ...rejectedEmailItem(),
      status: "failed",
      errorMessage: "Mailbox quota exceeded",
      errorCode: null,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/marketing/items/100/retry") && init?.method === "POST") {
        return json(failedGeneric);
      }
      if (url.includes("/marketing/campaigns")) return json([{ ...CAMPAIGN, items: [failedGeneric] }]);
      if (url.includes("/marketing/connections")) return json(CONNECTIONS);
      if (url.includes("/marketing/settings")) return json(SETTINGS);
      return json({});
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    fireEvent.click(await screen.findByTestId("button-retry-100"));

    await waitFor(() =>
      expect(stableToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Send failed" })),
    );
    for (const call of stableToast.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("Mailbox quota exceeded");
    }
  });

  it("shows a single page-level banner when multiple items failed with the suspension code", async () => {
    mockFetchWithItems([suspendedEmailItem(100), suspendedEmailItem(101)]);
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    const banners = await screen.findAllByTestId("banner-outlook-suspended");
    expect(banners).toHaveLength(1);
    expect(banners[0]).toHaveTextContent("Outlook account suspended");
  });
});

describe("Marketing — Outlook connect button and dialog", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function mockFetchWithOutlook(connectedStates: boolean[]) {
    // Each call to /marketing/connections consumes the next state in the list
    // (last state repeats), simulating the user connecting mid-dialog.
    let call = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/marketing/connections")) {
        const connected = connectedStates[Math.min(call, connectedStates.length - 1)];
        call += 1;
        return json({ ...CONNECTIONS, outlook: { configured: connected, connected } });
      }
      if (url.includes("/marketing/campaigns")) return json([CAMPAIGN]);
      if (url.includes("/marketing/settings")) return json(SETTINGS);
      return json({});
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  it("shows Connect when Outlook is disconnected, and Check connection closes the dialog once connected", async () => {
    mockFetchWithOutlook([false, true]);
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    const connectBtn = await screen.findByTestId("button-connect-outlook");
    fireEvent.click(connectBtn);

    expect(await screen.findByTestId("dialog-connect-outlook")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("button-outlook-check"));

    // Second connections fetch reports connected → dialog closes, status flips.
    await waitFor(() => expect(screen.queryByTestId("dialog-connect-outlook")).not.toBeInTheDocument());
    expect(screen.queryByTestId("button-connect-outlook")).not.toBeInTheDocument();
  });

  it("keeps the dialog open when Outlook is still not connected after checking", async () => {
    mockFetchWithOutlook([false, false]);
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    fireEvent.click(await screen.findByTestId("button-connect-outlook"));
    fireEvent.click(await screen.findByTestId("button-outlook-check"));

    await waitFor(() => expect(stableToast).toHaveBeenCalled());
    expect(screen.getByTestId("dialog-connect-outlook")).toBeInTheDocument();
  });
});

describe("Marketing — Facebook Page picker and disconnect", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const PENDING_PAGES = [
    { id: "pg1", name: "Main Street Masonry", igLinked: true },
    { id: "pg2", name: "Concrete Co Chicago", igLinked: false },
  ];

  function pendingMeta() {
    return {
      ...CONNECTIONS,
      meta: { ...CONNECTIONS.meta, configured: true, pendingPages: PENDING_PAGES },
    };
  }

  function connectedMeta() {
    return {
      ...CONNECTIONS,
      meta: {
        ...CONNECTIONS.meta,
        configured: true,
        connected: true,
        accountLabel: "RCC",
        pageName: "Main Street Masonry",
        instagramLinked: true,
        pendingPages: [],
      },
    };
  }

  function mockFetchWithMeta(connectionStates: unknown[], onCall?: (url: string, init?: RequestInit) => void) {
    // Each /marketing/connections fetch consumes the next state (last repeats),
    // simulating the transition pending-selection → connected after select-page.
    let call = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      onCall?.(url, init);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/marketing/connections/meta/select-page") && init?.method === "POST") {
        return json({ ok: true });
      }
      if (url.includes("/marketing/connections/meta") && init?.method === "DELETE") {
        return json({ ok: true });
      }
      if (url.includes("/marketing/connections")) {
        const state = connectionStates[Math.min(call, connectionStates.length - 1)];
        call += 1;
        return json(state);
      }
      if (url.includes("/marketing/campaigns")) return json([CAMPAIGN]);
      if (url.includes("/marketing/settings")) return json(SETTINGS);
      return json({});
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    return fetchMock;
  }

  it("auto-opens the picker when connections return pendingPages, highlights the chosen Page, and confirming posts select-page then reloads to the connected card", async () => {
    const calls: { url: string; method?: string; body?: string }[] = [];
    mockFetchWithMeta([pendingMeta(), connectedMeta()], (url, init) => {
      calls.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
    });
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    // Picker auto-opens purely from pendingPages in the connections payload.
    expect(await screen.findByTestId("dialog-pick-page")).toBeInTheDocument();
    expect(screen.getByTestId("option-page-pg1")).toBeInTheDocument();
    expect(screen.getByTestId("option-page-pg2")).toBeInTheDocument();

    // Confirm is disabled until a Page is chosen.
    const confirmBtn = screen.getByTestId("button-pick-page-confirm");
    expect(confirmBtn).toBeDisabled();

    fireEvent.click(screen.getByTestId("option-page-pg2"));
    // Selection highlight uses the primary border class.
    expect(screen.getByTestId("option-page-pg2").className).toContain("border-primary");
    expect(screen.getByTestId("option-page-pg1").className).not.toContain("border-primary");
    expect(confirmBtn).not.toBeDisabled();

    fireEvent.click(confirmBtn);

    const selectCall = () =>
      calls.find((c) => c.url.includes("/marketing/connections/meta/select-page") && c.method === "POST");
    await waitFor(() => expect(selectCall()).toBeTruthy());
    expect(JSON.parse(selectCall()!.body!)).toEqual({ pageId: "pg2" });

    // Dialog closes and the reload's connected payload renders the connected card.
    await waitFor(() => expect(screen.queryByTestId("dialog-pick-page")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("status-facebook-page")).toBeInTheDocument());
    expect(screen.getByTestId("button-disconnect-meta")).toBeInTheDocument();
  });

  it("closes the picker without posting when Cancel is clicked", async () => {
    const calls: { url: string; method?: string }[] = [];
    mockFetchWithMeta([pendingMeta()], (url, init) => calls.push({ url, method: init?.method }));
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    expect(await screen.findByTestId("dialog-pick-page")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-pick-page-cancel"));

    await waitFor(() => expect(screen.queryByTestId("dialog-pick-page")).not.toBeInTheDocument());
    expect(calls.some((c) => c.url.includes("select-page"))).toBe(false);
    // The pending selection survives — the card still offers Choose Page.
    expect(screen.getByTestId("button-pick-page")).toBeInTheDocument();
  });

  it("surfaces a destructive toast when select-page fails and keeps the dialog open", async () => {
    let call = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
      if (url.includes("/marketing/connections/meta/select-page") && init?.method === "POST") {
        return json({ error: "That Page is no longer available." }, 404);
      }
      if (url.includes("/marketing/connections")) {
        call += 1;
        return json(pendingMeta());
      }
      if (url.includes("/marketing/campaigns")) return json([CAMPAIGN]);
      if (url.includes("/marketing/settings")) return json(SETTINGS);
      return json({});
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    expect(await screen.findByTestId("dialog-pick-page")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("option-page-pg1"));
    fireEvent.click(screen.getByTestId("button-pick-page-confirm"));

    await waitFor(() =>
      expect(stableToast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "destructive", description: "That Page is no longer available." }),
      ),
    );
    // Failure keeps the picker open so the user can retry.
    expect(screen.getByTestId("dialog-pick-page")).toBeInTheDocument();
    expect(call).toBeGreaterThan(0);
  });

  it("shows the meta connect-error banner with code-specific guidance, and Dismiss clears it", async () => {
    mockFetchWithMeta([CONNECTIONS]);
    window.history.replaceState(
      {},
      "",
      "/marketing?connect_error=1&connect_platform=meta&connect_error_code=no_pages",
    );

    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    // The inline banner appears on the Facebook card with the no_pages copy.
    const banner = await screen.findByTestId("meta-connect-error");
    expect(banner).toHaveTextContent("This Meta login doesn't manage any Facebook Page");
    // Setup checklist guidance accompanies the error.
    expect(banner).toHaveTextContent("Dismiss");
    // Error banner path never uses the generic connect-failed toast.
    expect(stableToast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Connection failed" }),
    );
    // The query params are cleaned from the URL.
    expect(window.location.search).toBe("");

    fireEvent.click(screen.getByTestId("button-dismiss-meta-error"));
    expect(screen.queryByTestId("meta-connect-error")).not.toBeInTheDocument();
  });

  it("falls back to a destructive toast for a non-meta connect_error", async () => {
    mockFetchWithMeta([CONNECTIONS]);
    window.history.replaceState(
      {},
      "",
      "/marketing?connect_error=LinkedIn%20OAuth%20failed&connect_platform=linkedin",
    );

    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    await waitFor(() =>
      expect(stableToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Connection failed",
          description: "LinkedIn OAuth failed",
          variant: "destructive",
        }),
      ),
    );
    // No inline meta banner for other platforms.
    expect(screen.queryByTestId("meta-connect-error")).not.toBeInTheDocument();
  });

  it("Disconnect calls DELETE /marketing/connections/meta and returns the card to Connect", async () => {
    const calls: { url: string; method?: string }[] = [];
    mockFetchWithMeta(
      [connectedMeta(), { ...CONNECTIONS, meta: { ...CONNECTIONS.meta, configured: true } }],
      (url, init) => calls.push({ url, method: init?.method }),
    );
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );

    const disconnectBtn = await screen.findByTestId("button-disconnect-meta");
    fireEvent.click(disconnectBtn);

    await waitFor(() =>
      expect(
        calls.some((c) => c.method === "DELETE" && /\/marketing\/connections\/meta$/.test(c.url)),
      ).toBe(true),
    );
    // Reload's disconnected-but-configured payload brings back the Connect button.
    await waitFor(() => expect(screen.getByTestId("button-connect-meta")).toBeInTheDocument());
    expect(screen.queryByTestId("button-disconnect-meta")).not.toBeInTheDocument();
  });
});

describe("Marketing — replied-prospect highlight and notification deep link", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/");
  });

  it("shows a Replied badge on cold-email items with repliedAt set", async () => {
    const replied = { ...rejectedEmailItem(), status: "sent", repliedAt: "2026-08-15T10:00:00.000Z" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.includes("/marketing/campaigns")) return json([{ ...CAMPAIGN, items: [replied] }]);
      if (url.includes("/marketing/connections")) return json(CONNECTIONS);
      if (url.includes("/marketing/settings")) return json(SETTINGS);
      return json([]);
    });
    (globalThis as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );
    expect(await screen.findByTestId("badge-replied-100")).toBeInTheDocument();
  });

  it("?item=<id> scrolls to and highlights that card, then strips the param", async () => {
    window.history.replaceState({}, "", "/marketing?item=100");
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    mockFetch(() => {});
    render(
      <LanguageProvider>
        <Marketing />
      </LanguageProvider>,
    );
    const card = await screen.findByTestId("item-100");
    await waitFor(() => expect(scrollSpy).toHaveBeenCalled());
    expect(card.className).toContain("ring-2");
    // The param is consumed so a refresh doesn't re-scroll.
    expect(window.location.search).not.toContain("item=");
  });
});
