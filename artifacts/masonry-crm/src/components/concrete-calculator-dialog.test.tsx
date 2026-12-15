import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { LanguageProvider } from "@/lib/i18n";
import { ConcreteCalculatorDialog } from "./concrete-calculator-dialog";
import {
  CONCRETE_TYPES,
  PSI_OPTIONS,
  ADDITIVES,
  autoDaysForWork,
  concreteWorkValue,
  calculateConcrete,
} from "@/lib/concreteCalc";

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
      <ConcreteCalculatorDialog open onOpenChange={vi.fn()} onAddToQuote={onAddToQuote} />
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

const type = (key: string) => CONCRETE_TYPES.find((t) => t.key === key)!;
const psi = (key: string) => PSI_OPTIONS.find((p) => p.key === key)!;

function expectedFor({
  sf,
  typeKey = "slab-4",
  psiKey = "4000",
  additiveKeys = [] as string[],
  days,
}: {
  sf: number;
  typeKey?: string;
  psiKey?: string;
  additiveKeys?: string[];
  days?: number;
}) {
  const t = type(typeKey);
  const p = psi(psiKey);
  const additivesPerSf = ADDITIVES.filter((a) => additiveKeys.includes(a.key)).reduce(
    (sum, a) => sum + a.pricePerSf,
    0,
  );
  const work = concreteWorkValue({
    sf,
    typePerSf: t.pricePerSf,
    psiAdjustPerSf: p.adjustPerSf,
    additivesPerSf,
  });
  const effectiveDays = days ?? autoDaysForWork(work);
  return calculateConcrete({
    sf,
    typePerSf: t.pricePerSf,
    thicknessFt: t.thicknessFt,
    psiAdjustPerSf: p.adjustPerSf,
    additivesPerSf,
    days: effectiveDays,
  });
}

describe("ConcreteCalculatorDialog wiring", () => {
  it("shows a $0.00 total and a disabled Add button with no input", () => {
    renderDialog();
    expect(screen.getByTestId("text-cc-total")).toHaveTextContent("$0.00");
    expect(screen.getByTestId("button-cc-add-to-quote")).toBeDisabled();
  });

  it("displays the total from calculateConcrete for SF-only input with defaults", () => {
    renderDialog();
    setValue("input-cc-sf", "800");

    const expected = expectedFor({ sf: 800 });
    expect(screen.getByTestId("text-cc-total")).toHaveTextContent(currency(expected.total));
    expect(screen.getByTestId("text-cc-yards")).toHaveTextContent(
      `${expected.yards.toFixed(2)} yd³`,
    );
  });

  it("wires the concrete type select into the pricing math", async () => {
    renderDialog();
    setValue("input-cc-sf", "500");
    await selectOption("select-cc-type", "Stamped concrete — $20/SF");

    const expected = expectedFor({ sf: 500, typeKey: "stamped" });
    expect(screen.getByTestId("text-cc-total")).toHaveTextContent(currency(expected.total));
  });

  it("wires the PSI select into the pricing math", async () => {
    renderDialog();
    setValue("input-cc-sf", "500");
    await selectOption("select-cc-psi", "6000 PSI (+$1.00/SF)");

    const expected = expectedFor({ sf: 500, psiKey: "6000" });
    expect(screen.getByTestId("text-cc-total")).toHaveTextContent(currency(expected.total));
  });

  it("wires additive checkboxes into the pricing math", async () => {
    renderDialog();
    setValue("input-cc-sf", "400");
    await act(async () => {
      fireEvent.click(screen.getByTestId("checkbox-cc-additive-fiberglass"));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("checkbox-cc-additive-rebar"));
    });

    const expected = expectedFor({ sf: 400, additiveKeys: ["fiberglass", "rebar"] });
    expect(screen.getByTestId("text-cc-total")).toHaveTextContent(currency(expected.total));
  });

  it("uses the auto day suggestion until the user overrides it", () => {
    renderDialog();
    setValue("input-cc-sf", "1000"); // slab-4: $15,000 of work → 5 auto days

    const autoExpected = expectedFor({ sf: 1000 });
    expect(screen.getByTestId("text-cc-days-auto")).toHaveTextContent("Auto: 5 days");
    expect(screen.getByTestId("text-cc-total")).toHaveTextContent(currency(autoExpected.total));

    setValue("input-cc-days", "7");
    const overridden = expectedFor({ sf: 1000, days: 7 });
    expect(screen.getByTestId("text-cc-total")).toHaveTextContent(currency(overridden.total));
  });

  it("resetting days to auto returns to the suggested-day total", () => {
    renderDialog();
    setValue("input-cc-sf", "1000");
    setValue("input-cc-days", "9");
    fireEvent.click(screen.getByTestId("button-cc-days-auto"));

    const expected = expectedFor({ sf: 1000 });
    expect(screen.getByTestId("text-cc-total")).toHaveTextContent(currency(expected.total));
  });

  it("ignores garbage/negative text input instead of producing NaN prices", () => {
    renderDialog();
    setValue("input-cc-sf", "abc");
    expect(screen.getByTestId("text-cc-total")).toHaveTextContent("$0.00");
    expect(screen.getByTestId("button-cc-add-to-quote")).toBeDisabled();

    setValue("input-cc-sf", "-50");
    expect(screen.getByTestId("text-cc-total")).toHaveTextContent("$0.00");
    expect(screen.getByTestId("button-cc-add-to-quote")).toBeDisabled();
  });

  it("sends the correct description and price to onAddToQuote", async () => {
    const onAddToQuote = renderDialog();
    setValue("input-cc-sf", "600");
    await selectOption("select-cc-type", '6" slab — $16/SF');
    await selectOption("select-cc-psi", "5000 PSI (+$0.50/SF)");
    await act(async () => {
      fireEvent.click(screen.getByTestId("checkbox-cc-additive-wireMesh"));
    });
    setValue("input-cc-days", "5");

    const expected = expectedFor({
      sf: 600,
      typeKey: "slab-6",
      psiKey: "5000",
      additiveKeys: ["wireMesh"],
      days: 5,
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId("button-cc-add-to-quote"));
    });

    expect(onAddToQuote).toHaveBeenCalledTimes(1);
    const item = onAddToQuote.mock.calls[0][0] as { description: string; price: number };
    expect(item.price).toBe(Math.round(expected.total * 100) / 100);
    expect(item.description).toBe('600 SF 6" slab — concrete (5000 PSI, wire mesh)');
  });

  it("defaults produce a 4000 PSI-only description", async () => {
    const onAddToQuote = renderDialog();
    setValue("input-cc-sf", "100");

    await act(async () => {
      fireEvent.click(screen.getByTestId("button-cc-add-to-quote"));
    });

    expect(onAddToQuote).toHaveBeenCalledTimes(1);
    const item = onAddToQuote.mock.calls[0][0] as { description: string };
    expect(item.description).toBe('100 SF 4" slab — concrete (4000 PSI)');
  });
});
