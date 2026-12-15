import { describe, it, expect } from "vitest";
import { classifyMarketingSendError } from "./marketingSendErrors";

describe("classifyMarketingSendError", () => {
  it("classifies Microsoft's raw WASCL suspension error", () => {
    expect(
      classifyMarketingSendError(
        "Account suspended. Follow the instructions in your Inbox to verify your account. WASCL UserAccount verdict is Suspend, ShowTierUpgrade",
      ),
    ).toBe("outlook_suspended");
  });

  it("classifies bare WASCL mention", () => {
    expect(classifyMarketingSendError("WASCL UserAccount verdict is Suspend")).toBe(
      "outlook_suspended",
    );
  });

  it("classifies 'account is suspended' phrasing case-insensitively", () => {
    expect(classifyMarketingSendError("Your ACCOUNT IS SUSPENDED, verify it.")).toBe(
      "outlook_suspended",
    );
    expect(classifyMarketingSendError("account has been suspended")).toBe("outlook_suspended");
  });

  it("returns null for unrelated provider errors", () => {
    expect(classifyMarketingSendError("Mailbox quota exceeded")).toBeNull();
    expect(classifyMarketingSendError("Request failed (500)")).toBeNull();
    expect(classifyMarketingSendError("")).toBeNull();
  });

  it("does not match unrelated uses of 'suspend'", () => {
    expect(classifyMarketingSendError("Job suspended by scheduler")).toBeNull();
  });
});
