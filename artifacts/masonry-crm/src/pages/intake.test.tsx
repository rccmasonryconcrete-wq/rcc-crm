import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { Router, Route } from "wouter";
import { memoryLocation } from "wouter/memory-location";

import Intake from "./intake";
import { LanguageProvider } from "@/lib/i18n";

// The public intake form must brand itself as the company that owns the
// link (white-label) — never as RCC unless the company IS RCC.

function mockIntakeFetch(companyName: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ companyName }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ),
  );
}

function renderIntakePage() {
  const { hook } = memoryLocation({ path: "/intake/7" });
  return render(
    <LanguageProvider>
      <Router hook={hook}>
        <Route path="/intake/:companyId" component={Intake} />
      </Router>
    </LanguageProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  localStorage.clear();
});

describe("intake page white-label branding", () => {
  it("shows a non-RCC company's initials in the badge and its name in the footer — no RCC anywhere", async () => {
    mockIntakeFetch("Bluebird Concrete Co");
    renderIntakePage();

    const badge = await screen.findByTestId("text-company-badge");
    expect(badge).toHaveTextContent("BCC");
    expect(screen.getByText(/Bluebird Concrete Co/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/RCC|Rivera/);
  });

  it("still renders the RCC badge for RCC itself", async () => {
    mockIntakeFetch("RCC Masonry & Concrete");
    renderIntakePage();

    const badge = await screen.findByTestId("text-company-badge");
    expect(badge).toHaveTextContent("RCC");
  });
});
