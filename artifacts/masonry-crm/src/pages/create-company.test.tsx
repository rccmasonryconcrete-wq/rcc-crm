import { describe, it, expect, afterEach, vi } from "vitest";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

import CreateCompany from "./create-company";
import { LanguageProvider } from "@/lib/i18n";

// Stable mock (module-scope fns — see mocked-hook conventions).
const setPortalChoice = vi.fn();
vi.mock("@/components/auth-provider", () => ({
  useAuthContext: () => ({ setPortalChoice }),
}));

function renderPage() {
  localStorage.setItem("rcc-lang", "en");
  return render(
    <LanguageProvider>
      <CreateCompany />
    </LanguageProvider>,
  );
}

function fillAndSubmit() {
  fireEvent.change(screen.getByPlaceholderText("e.g. Summit Concrete & Stone"), {
    target: { value: "New Co" },
  });
  const inputs = document.querySelectorAll("input");
  // name, email, password in order
  fireEvent.change(inputs[1]!, { target: { value: "boss@newco.test" } });
  fireEvent.change(inputs[2]!, { target: { value: "long-enough-pass" } });
  fireEvent.click(screen.getByRole("button", { name: "Create Company" }));
}

function stubFetch(response: Response) {
  const fetchMock = vi.fn(async () => response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  localStorage.clear();
});

describe("public create-company page", () => {
  it("shows the success message when the server returns JSON", async () => {
    stubFetch(
      new Response(JSON.stringify({ id: 7, name: "New Co" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    renderPage();
    fillAndSubmit();

    expect(await screen.findByText(/Company "New Co" created!/)).toBeVisible();
  });

  it("shows the server's JSON error message on a rejected request", async () => {
    stubFetch(
      new Response(
        JSON.stringify({ error: "An account with that email already exists. Sign in instead." }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      ),
    );
    renderPage();
    fillAndSubmit();

    expect(
      await screen.findByText(/An account with that email already exists/),
    ).toBeVisible();
  });

  it("shows the translated fallback (never a JSON parse error) when the server returns HTML", async () => {
    stubFetch(
      new Response("<html><body><pre>Error: kaboom</pre></body></html>", {
        status: 500,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    );
    renderPage();
    fillAndSubmit();

    expect(await screen.findByText("Failed to create company")).toBeVisible();
    expect(screen.queryByText(/expected pattern/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/kaboom/)).not.toBeInTheDocument();
  });

  it("shows the fallback when a 200 response has a malformed JSON body", async () => {
    stubFetch(
      new Response("not json at all", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    renderPage();
    fillAndSubmit();

    expect(await screen.findByText("Failed to create company")).toBeVisible();
  });
});
