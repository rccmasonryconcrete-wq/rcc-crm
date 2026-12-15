import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

const { mutate } = vi.hoisted(() => ({
  mutate: vi.fn(
    (
      _args: unknown,
      callbacks?: { onSuccess?: () => void },
    ) => callbacks?.onSuccess?.(),
  ),
}));

vi.mock("@workspace/api-client-react", async (importActual) => {
  const actual = await importActual<typeof import("@workspace/api-client-react")>();
  return {
    ...actual,
    useSetEstimateSiteVisitDate: () => ({ mutate, isPending: false }),
  };
});

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { LanguageProvider } from "@/lib/i18n";
import { SiteVisitButton } from "./site-visit-button";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SiteVisitButton", () => {
  it("keeps a saved time visible and restores it when reopened before parent data refreshes", async () => {
    render(
      <LanguageProvider>
        <SiteVisitButton
          estimateId={42}
          siteVisitDate="2026-09-10"
          siteVisitTime={null}
          siteVisitCrew={null}
        />
      </LanguageProvider>,
    );

    fireEvent.click(screen.getByTestId("button-site-visit-42"));
    fireEvent.change(await screen.findByTestId("input-site-visit-time-42"), {
      target: { value: "09:30" },
    });
    fireEvent.click(screen.getByTestId("button-site-visit-save-42"));

    expect(mutate).toHaveBeenCalledWith(
      {
        id: 42,
        data: {
          siteVisitDate: "2026-09-10",
          siteVisitTime: "09:30",
          siteVisitCrew: null,
        },
      },
      expect.any(Object),
    );
    await waitFor(() => {
      expect(screen.getByTestId("button-site-visit-42")).toHaveTextContent("9:30 AM");
    });

    fireEvent.click(screen.getByTestId("button-site-visit-42"));
    expect(await screen.findByTestId("input-site-visit-time-42")).toHaveValue("09:30");
  });
});