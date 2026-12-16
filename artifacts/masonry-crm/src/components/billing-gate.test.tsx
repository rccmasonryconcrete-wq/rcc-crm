import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LanguageProvider } from "@/lib/i18n";
import { BillingGate } from "./billing-gate";

function mockStatus(body: Record<string, unknown>) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
}

function renderGate(isAdmin = true) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <LanguageProvider>
        <BillingGate isAdmin={isAdmin}><div>office screens</div></BillingGate>
      </LanguageProvider>
    </QueryClientProvider>,
  );
}

const base = {
  enforced: true, stripeConfigured: true, priceCents: 1900, hasSubscription: false,
  trialEndsAt: null, currentPeriodEnd: null,
};

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("BillingGate", () => {
  it("shows the app with a trial countdown during the trial", async () => {
    mockStatus({ ...base, status: "trialing", hasAccess: true, trialDaysLeft: 9 });
    renderGate();
    expect(await screen.findByTestId("trial-banner")).toHaveTextContent("9 days left");
    expect(screen.getByText("office screens")).toBeInTheDocument();
  });

  it("locks the office screens when the trial is over and offers to subscribe", async () => {
    mockStatus({ ...base, status: "trialing", hasAccess: false, trialDaysLeft: 0 });
    renderGate();
    expect(await screen.findByTestId("billing-locked")).toBeInTheDocument();
    expect(screen.getByTestId("button-subscribe-locked")).toHaveTextContent("$19/month");
    expect(screen.queryByText("office screens")).not.toBeInTheDocument();
  });

  it("tells crew leads to ask an admin instead of showing a pay button", async () => {
    mockStatus({ ...base, status: "canceled", hasAccess: false, trialDaysLeft: null });
    renderGate(false);
    expect(await screen.findByTestId("billing-locked")).toBeInTheDocument();
    expect(screen.queryByTestId("button-subscribe-locked")).not.toBeInTheDocument();
  });

  it("never locks when billing isn't switched on", async () => {
    mockStatus({ ...base, enforced: false, status: "trialing", hasAccess: true, trialDaysLeft: 0 });
    renderGate();
    expect(await screen.findByText("office screens")).toBeInTheDocument();
    expect(screen.queryByTestId("trial-banner")).not.toBeInTheDocument();
  });
});
