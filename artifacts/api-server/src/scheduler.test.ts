import { describe, it, expect } from "vitest";
import { duePeriodKey, type EasternNow } from "./scheduler";

// Pure dueness/period-key math for the catch-up scheduler. The period key
// doubles as the scheduler_runs claim key, so these assertions pin down
// exactly when a sweep fires and which occurrence a run counts against.

function at(date: string, hour: number, weekday: string): EasternNow {
  return { date, hour, weekday, dayOfMonth: Number(date.slice(8, 10)) };
}

describe("duePeriodKey", () => {
  describe("daily cadence", () => {
    it("is not due before the due hour", () => {
      expect(duePeriodKey("daily", 10, at("2026-08-13", 9, "Thu"))).toBeNull();
    });

    it("is due at and after the due hour, keyed by the Eastern date", () => {
      expect(duePeriodKey("daily", 10, at("2026-08-13", 10, "Thu"))).toBe("2026-08-13");
      expect(duePeriodKey("daily", 10, at("2026-08-13", 23, "Thu"))).toBe("2026-08-13");
    });

    it("handles midnight (hour 0) with an early due hour", () => {
      // easternNow normalizes ICU's midnight "24" to 0 before this is called.
      expect(duePeriodKey("daily", 0, at("2026-08-14", 0, "Fri"))).toBe("2026-08-14");
      expect(duePeriodKey("daily", 4, at("2026-08-14", 0, "Fri"))).toBeNull();
    });
  });

  describe("weekly-monday cadence", () => {
    it("is not due Monday before the due hour", () => {
      expect(duePeriodKey("weekly-monday", 7, at("2026-08-10", 6, "Mon"))).toBeNull();
    });

    it("is due Monday from the due hour, keyed by that Monday", () => {
      expect(duePeriodKey("weekly-monday", 7, at("2026-08-10", 7, "Mon"))).toBe("2026-08-10");
    });

    it("stays due (catch-up) later in the week with the SAME Monday key", () => {
      // A process that slept through Monday runs it on Wednesday — but the
      // claim key is still Monday's date, so Monday's run (had it happened)
      // would have blocked this one and vice versa.
      expect(duePeriodKey("weekly-monday", 7, at("2026-08-12", 5, "Wed"))).toBe("2026-08-10");
      expect(duePeriodKey("weekly-monday", 7, at("2026-08-16", 23, "Sun"))).toBe("2026-08-10");
    });

    it("rolls to the next week's Monday key after Sunday", () => {
      expect(duePeriodKey("weekly-monday", 7, at("2026-08-17", 8, "Mon"))).toBe("2026-08-17");
    });
  });

  describe("monthly-first cadence", () => {
    it("is not due on the 1st before the due hour", () => {
      expect(duePeriodKey("monthly-first", 8, at("2026-09-01", 7, "Tue"))).toBeNull();
    });

    it("is due on the 1st from the due hour, keyed by the month", () => {
      expect(duePeriodKey("monthly-first", 8, at("2026-09-01", 8, "Tue"))).toBe("2026-09");
    });

    it("stays due (catch-up) any later day of the month with the SAME key", () => {
      expect(duePeriodKey("monthly-first", 8, at("2026-09-15", 3, "Tue"))).toBe("2026-09");
      expect(duePeriodKey("monthly-first", 8, at("2026-09-30", 23, "Wed"))).toBe("2026-09");
    });
  });
});
