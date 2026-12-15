// Tests for the "new version is ready" banner (Task #591).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  fireEvent,
} from "@testing-library/react";
import { act } from "react";
import { LanguageProvider } from "@/lib/i18n";
import { PwaUpdateBanner } from "./pwa-update-banner";

// Module-scope stable mocks (see mocked-hook-stable-refs): the store shape
// lets us flip readiness and push notifications like the real watcher does.
let ready = false;
const listeners = new Set<() => void>();
const subscribeToPwaUpdate = vi.fn((listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
});
const isPwaUpdateReady = vi.fn(() => ready);
const applyPwaUpdate = vi.fn(async () => {});

vi.mock("@/lib/pwa-update", () => ({
  subscribeToPwaUpdate: (l: () => void) => subscribeToPwaUpdate(l),
  isPwaUpdateReady: () => isPwaUpdateReady(),
  applyPwaUpdate: () => applyPwaUpdate(),
}));

function setReady(value: boolean) {
  ready = value;
  act(() => {
    for (const l of Array.from(listeners)) l();
  });
}

function renderBanner() {
  return render(
    <LanguageProvider>
      <PwaUpdateBanner />
    </LanguageProvider>,
  );
}

describe("PwaUpdateBanner", () => {
  beforeEach(() => {
    ready = false;
    listeners.clear();
    applyPwaUpdate.mockClear();
    applyPwaUpdate.mockResolvedValue(undefined);
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders nothing until an update is waiting, then appears", () => {
    renderBanner();
    expect(screen.queryByTestId("banner-pwa-update")).not.toBeInTheDocument();

    setReady(true);

    expect(screen.getByTestId("banner-pwa-update")).toBeInTheDocument();
    expect(screen.getByText("A new version is ready")).toBeInTheDocument();
    expect(screen.getByTestId("button-pwa-update")).toHaveTextContent("Update");
  });

  it("applies the update on tap and shows the updating state", async () => {
    // keep the promise pending so the "Updating…" state is observable
    let resolveApply: () => void = () => {};
    applyPwaUpdate.mockImplementationOnce(
      () => new Promise<void>((r) => (resolveApply = r)),
    );
    renderBanner();
    setReady(true);

    fireEvent.click(screen.getByTestId("button-pwa-update"));

    expect(applyPwaUpdate).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.getByTestId("button-pwa-update")).toBeDisabled(),
    );
    expect(screen.getByTestId("button-pwa-update")).toHaveTextContent(
      "Updating…",
    );

    // a second tap while updating must not trigger another apply
    fireEvent.click(screen.getByTestId("button-pwa-update"));
    expect(applyPwaUpdate).toHaveBeenCalledTimes(1);
    act(() => resolveApply());
  });

  it("re-enables the button if applying fails (so the user can retry)", async () => {
    applyPwaUpdate.mockRejectedValueOnce(new Error("sw gone"));
    renderBanner();
    setReady(true);

    fireEvent.click(screen.getByTestId("button-pwa-update"));

    await waitFor(() =>
      expect(screen.getByTestId("button-pwa-update")).toBeEnabled(),
    );
    expect(screen.getByTestId("button-pwa-update")).toHaveTextContent("Update");
  });

  it("can be dismissed without reloading", () => {
    renderBanner();
    setReady(true);

    fireEvent.click(screen.getByTestId("button-pwa-update-dismiss"));

    expect(screen.queryByTestId("banner-pwa-update")).not.toBeInTheDocument();
    expect(applyPwaUpdate).not.toHaveBeenCalled();
  });

  it("shows Spanish copy when the language is Spanish", () => {
    localStorage.setItem("rcc-lang", "es");
    renderBanner();
    setReady(true);

    expect(screen.getByText("Hay una nueva versión lista")).toBeInTheDocument();
    expect(screen.getByTestId("button-pwa-update")).toHaveTextContent(
      "Actualizar",
    );
  });
});
