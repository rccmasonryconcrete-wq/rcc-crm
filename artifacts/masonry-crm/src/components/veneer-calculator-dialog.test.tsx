import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { LanguageProvider } from "@/lib/i18n";
import { VeneerCalculatorDialog } from "./veneer-calculator-dialog";
import {
  WALL_PREPS,
  DEFAULT_CORNER_PER_LF,
  calculateVeneer,
} from "@/lib/veneerCalc";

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
  // Radix Select scrolls the highlighted option into view on open.
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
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
      <VeneerCalculatorDialog open onOpenChange={vi.fn()} onAddToQuote={onAddToQuote} />
    </LanguageProvider>,
  );
  return onAddToQuote;
}

function setValue(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
}

// Drive a Radix Select in jsdom: open the trigger, then click the option.
async function selectOption(triggerTestId: string, optionLabel: string) {
  const trigger = screen.getByTestId(triggerTestId);
  await act(async () => {
    fireEvent.pointerDown(
      trigger,
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true }),
    );
    fireEvent.click(trigger);
  });
  const option = await screen.findByRole("option", { name: optionLabel });
  await act(async () => {
    fireEvent.click(option);
  });
}

const prep = (key: string) => WALL_PREPS.find((w) => w.key === key)!;

describe("VeneerCalculatorDialog wiring", () => {
  it("shows a $0.00 total and a disabled Add button with no input", () => {
    renderDialog();
    expect(screen.getByTestId("text-vc-total")).toHaveTextContent("$0.00");
    expect(screen.getByTestId("button-vc-add-to-quote")).toBeDisabled();
  });

  it("no longer asks for a brick price — material is a fixed rate", () => {
    renderDialog();
    expect(screen.queryByTestId("input-vc-brick-price")).not.toBeInTheDocument();
  });

  it("displays the total from calculateVeneer for SF with default prep", () => {
    renderDialog();
    setValue("input-vc-sf", "400");

    const expected = calculateVeneer({
      sf: 400,
      wallPrepPerSf: prep("scratch").pricePerSf,
      cornerLf: 0,
      cornerPrice: DEFAULT_CORNER_PER_LF,
    });
    expect(screen.getByTestId("text-vc-total")).toHaveTextContent(currency(expected.total));
  });

  it("wires the wall prep select into the pricing math", async () => {
    renderDialog();
    setValue("input-vc-sf", "300");
    await selectOption("select-vc-wall-prep", "Cement board — $4.50/SF");

    const expected = calculateVeneer({
      sf: 300,
      wallPrepPerSf: prep("cement-board").pricePerSf,
      cornerLf: 0,
      cornerPrice: DEFAULT_CORNER_PER_LF,
    });
    expect(screen.getByTestId("text-vc-total")).toHaveTextContent(currency(expected.total));
  });

  it("wires corner LF and corner price into the pricing math", () => {
    renderDialog();
    setValue("input-vc-sf", "250");
    setValue("input-vc-corner-lf", "24");
    setValue("input-vc-corner-price", "18.50");

    const expected = calculateVeneer({
      sf: 250,
      wallPrepPerSf: prep("scratch").pricePerSf,
      cornerLf: 24,
      cornerPrice: 18.5,
    });
    expect(screen.getByTestId("text-vc-total")).toHaveTextContent(currency(expected.total));
  });

  it("ignores garbage/negative text input instead of producing NaN prices", () => {
    renderDialog();
    setValue("input-vc-sf", "abc");
    expect(screen.getByTestId("text-vc-total")).toHaveTextContent("$0.00");
    expect(screen.getByTestId("button-vc-add-to-quote")).toBeDisabled();
  });

  it("sends the correct description and price to onAddToQuote", async () => {
    const onAddToQuote = renderDialog();
    setValue("input-vc-sf", "400");
    await selectOption("select-vc-wall-prep", "Metal lathe — $2.50/SF");
    setValue("input-vc-corner-lf", "24");
    setValue("input-vc-corner-price", "15");

    const expected = calculateVeneer({
      sf: 400,
      wallPrepPerSf: prep("lathe").pricePerSf,
      cornerLf: 24,
      cornerPrice: 15,
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId("button-vc-add-to-quote"));
    });

    expect(onAddToQuote).toHaveBeenCalledTimes(1);
    const item = onAddToQuote.mock.calls[0][0] as { description: string; price: number };
    expect(item.price).toBe(Math.round(expected.total * 100) / 100);
    expect(item.description).toBe("400 SF brick veneer, metal lathe prep, 24 LF corners");
  });

  it("allows a corners-only line and describes it without wall SF", async () => {
    const onAddToQuote = renderDialog();
    setValue("input-vc-corner-lf", "24");
    setValue("input-vc-corner-price", "15");

    const addButton = screen.getByTestId("button-vc-add-to-quote");
    expect(addButton).not.toBeDisabled();

    const expected = calculateVeneer({
      sf: 0,
      wallPrepPerSf: prep("scratch").pricePerSf,
      cornerLf: 24,
      cornerPrice: 15,
    });

    await act(async () => {
      fireEvent.click(addButton);
    });

    expect(onAddToQuote).toHaveBeenCalledTimes(1);
    const item = onAddToQuote.mock.calls[0][0] as { description: string; price: number };
    expect(item.description).toBe("24 LF veneer corners");
    expect(item.price).toBe(Math.round(expected.total * 100) / 100);
  });

  it("omits corners from the description when corner LF is zero", async () => {
    const onAddToQuote = renderDialog();
    setValue("input-vc-sf", "100");

    await act(async () => {
      fireEvent.click(screen.getByTestId("button-vc-add-to-quote"));
    });

    expect(onAddToQuote).toHaveBeenCalledTimes(1);
    const item = onAddToQuote.mock.calls[0][0] as { description: string };
    expect(item.description).toBe("100 SF brick veneer, scratch coat prep");
  });
});
