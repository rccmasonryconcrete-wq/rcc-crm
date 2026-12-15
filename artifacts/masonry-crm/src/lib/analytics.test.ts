import { afterEach, describe, expect, it, vi } from "vitest";
import { trackEvent } from "./analytics";

afterEach(() => {
  delete window.umami;
});

describe("trackEvent", () => {
  it("is harmless when the published tracker is absent", () => {
    delete window.umami;
    expect(() => trackEvent("quote_created", { status: "draft" })).not.toThrow();
  });

  it("forwards the event and coarse properties once", () => {
    const track = vi.fn();
    window.umami = { track };
    trackEvent("quote_created", { status: "published" });
    expect(track).toHaveBeenCalledExactlyOnceWith("quote_created", { status: "published" });
  });

  it("does not let a tracker exception interrupt the action", () => {
    window.umami = { track: () => { throw new Error("tracker unavailable"); } };
    expect(() => trackEvent("signing_link_sent")).not.toThrow();
  });

  it("handles async tracker failures without an unhandled rejection", async () => {
    window.umami = { track: vi.fn().mockRejectedValue(new Error("offline")) };
    expect(() => trackEvent("customer_form_submitted", { form_type: "intake" })).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});