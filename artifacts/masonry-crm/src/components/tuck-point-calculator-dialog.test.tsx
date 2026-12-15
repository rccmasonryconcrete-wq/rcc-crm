import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { LanguageProvider } from "@/lib/i18n";
import { TuckPointCalculatorDialog } from "./tuck-point-calculator-dialog";
import { computeTuckPointPricing } from "@/lib/tuckPointCalc";

const currency = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

beforeEach(() => {
  // Radix Dialog relies on pointer capture APIs jsdom doesn't ship.
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!(Element.prototype as unknown as { setPointerCapture?: unknown }).setPointerCapture) {
    (Element.prototype as unknown as { setPointerCapture: (id: number) => void }).setPointerCapture =
      () => {};
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  if (!(globalThis as { ResizeObserver?: unknown }).ResizeObserver) {
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderDialog(onAddToQuote = vi.fn()) {
  render(
    <LanguageProvider>
      <TuckPointCalculatorDialog open onOpenChange={vi.fn()} onAddToQuote={onAddToQuote} />
    </LanguageProvider>,
  );
  return onAddToQuote;
}

function setValue(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
}

describe("TuckPointCalculatorDialog wiring", () => {
  it("shows a $0.00 total and a disabled Add button with no input", () => {
    renderDialog();
    expect(screen.getByText("Linear footage")).toBeInTheDocument();
    expect(screen.getByTestId("text-tp-total")).toHaveTextContent("$0.00");
    expect(screen.getByTestId("button-tp-add-to-quote")).toBeDisabled();
  });

  it("displays the total from computeTuckPointPricing for SF-only input", () => {
    renderDialog();
    setValue("input-tp-sf", "850");

    const expected = computeTuckPointPricing({
      sf: 850,
      location: "outdoor",
      boomLift: false,
      boomDays: 0,
      brick: 0,
      lintelSizesFt: [],
    });
    expect(screen.getByTestId("text-tp-total")).toHaveTextContent(currency(expected.total));
  });

  it("wires SF, boom lift days, brick, and lintels into the pricing math", async () => {
    renderDialog();
    setValue("input-tp-sf", "500");
    setValue("input-tp-brick", "12");

    // Enable boom lift and set days.
    await act(async () => {
      fireEvent.click(screen.getByTestId("switch-tp-boom"));
    });
    setValue("input-tp-boom-days", "3");

    // Add two lintels: 5 ft and 8.5 ft.
    fireEvent.click(screen.getByTestId("button-tp-add-lintel"));
    fireEvent.click(screen.getByTestId("button-tp-add-lintel"));
    setValue("input-tp-lintel-0", "5");
    setValue("input-tp-lintel-1", "8.5");

    const expected = computeTuckPointPricing({
      sf: 500,
      location: "outdoor",
      boomLift: true,
      boomDays: 3,
      brick: 12,
      lintelSizesFt: [5, 8.5],
    });
    expect(screen.getByTestId("text-tp-total")).toHaveTextContent(currency(expected.total));
  });

  it("ignores garbage/negative text input instead of producing NaN prices", () => {
    renderDialog();
    setValue("input-tp-sf", "abc");
    setValue("input-tp-brick", "-4");
    expect(screen.getByTestId("text-tp-total")).toHaveTextContent("$0.00");
    expect(screen.getByTestId("button-tp-add-to-quote")).toBeDisabled();
  });

  it("removing a lintel row drops it from the total", () => {
    renderDialog();
    setValue("input-tp-sf", "100");
    fireEvent.click(screen.getByTestId("button-tp-add-lintel"));
    fireEvent.click(screen.getByTestId("button-tp-add-lintel"));
    setValue("input-tp-lintel-0", "4");
    setValue("input-tp-lintel-1", "6");

    fireEvent.click(screen.getByTestId("button-tp-remove-lintel-0"));

    const expected = computeTuckPointPricing({
      sf: 100,
      location: "outdoor",
      boomLift: false,
      boomDays: 0,
      brick: 0,
      lintelSizesFt: [6],
    });
    expect(screen.getByTestId("text-tp-total")).toHaveTextContent(currency(expected.total));
  });

  it("sends the correct description and price to onAddToQuote", async () => {
    const onAddToQuote = renderDialog();
    setValue("input-tp-sf", "500");
    setValue("input-tp-brick", "12");
    await act(async () => {
      fireEvent.click(screen.getByTestId("switch-tp-boom"));
    });
    setValue("input-tp-boom-days", "2");
    fireEvent.click(screen.getByTestId("button-tp-add-lintel"));
    fireEvent.click(screen.getByTestId("button-tp-add-lintel"));
    setValue("input-tp-lintel-0", "5");
    setValue("input-tp-lintel-1", "0"); // zero-size lintel must not count

    const expected = computeTuckPointPricing({
      sf: 500,
      location: "outdoor",
      boomLift: true,
      boomDays: 2,
      brick: 12,
      lintelSizesFt: [5, 0],
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId("button-tp-add-to-quote"));
    });

    expect(onAddToQuote).toHaveBeenCalledTimes(1);
    const item = onAddToQuote.mock.calls[0][0] as { description: string; price: number };
    expect(item.price).toBe(Math.round(expected.total * 100) / 100);
    expect(item.description).toBe(
      "500 LF tuck pointing (outdoor), boom lift 2 days, 12 brick replacements, 1 lintel",
    );
  });

  it("adds a single boom day as 'day' (singular) in the description", async () => {
    const onAddToQuote = renderDialog();
    setValue("input-tp-sf", "100");
    await act(async () => {
      fireEvent.click(screen.getByTestId("switch-tp-boom"));
    });
    // boomDaysText defaults to "1"
    await act(async () => {
      fireEvent.click(screen.getByTestId("button-tp-add-to-quote"));
    });

    expect(onAddToQuote).toHaveBeenCalledTimes(1);
    const item = onAddToQuote.mock.calls[0][0] as { description: string };
    expect(item.description).toBe("100 LF tuck pointing (outdoor), boom lift 1 day");
  });
});
