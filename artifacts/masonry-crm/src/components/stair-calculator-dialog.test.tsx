import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { StairCalculatorDialog } from "./stair-calculator-dialog";

const currency = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

const AI_ESTIMATE = {
  concreteYards: 2.35,
  laborHours: 24,
  crewDays: 2,
  materials: [
    { label: "Concrete (2.35 yd³ @ $185)", cost: 434.75 },
    { label: "Forming lumber", cost: 120 },
  ],
  materialTotal: 554.75,
  laborCost: 1440,
  overhead: 1500,
  subtotal: 3494.75,
  markup: 873.69,
  total: 4368.44,
  description: "5-step monolithic concrete stairs, 4ft wide with 16 sq ft top pad",
  assumptions: ["Standard 7in risers", "Grade is level"],
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function mockEstimate(body: unknown = AI_ESTIMATE, ok = true, status = 200) {
  fetchMock.mockResolvedValueOnce({
    ok,
    status,
    json: async () => body,
  } as Response);
}

function renderDialog(onAddToQuote = vi.fn()) {
  render(<StairCalculatorDialog open onOpenChange={vi.fn()} onAddToQuote={onAddToQuote} />);
  return onAddToQuote;
}

function setValue(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
}

async function generate() {
  await act(async () => {
    fireEvent.click(screen.getByTestId("button-stair-generate"));
  });
}

describe("StairCalculatorDialog wiring", () => {
  // First test in the file pays the cold-import cost of the dialog's heavy
  // dependency graph; under a loaded full-suite run that can blow the default
  // 5s budget, so give it extra headroom.
  it("disables Add to quote until an estimate exists", () => {
    renderDialog();
    expect(screen.queryByTestId("text-stair-total")).not.toBeInTheDocument();
    expect(screen.getByTestId("button-stair-add-to-quote")).toBeDisabled();
  }, 30_000);

  it("sends the exact form inputs to the AI estimate endpoint", async () => {
    mockEstimate();
    renderDialog();
    setValue("input-stair-numSteps", "7");
    setValue("input-stair-lengthFt", "5.5");
    setValue("input-stair-widthFt", "6");
    setValue("input-stair-heightIn", "49");
    setValue("input-stair-topPadSqFt", "24");
    fireEvent.click(screen.getByTestId("button-stair-type-cmu_overlay"));

    await generate();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/api\/ai\/estimate-stairs$/);
    expect(JSON.parse(init.body as string)).toEqual({
      stepType: "cmu_overlay",
      numSteps: 7,
      lengthFt: 5.5,
      widthFt: 6,
      heightIn: 49,
      topPadSqFt: 24,
    });
  });

  it("displays the total returned by the AI estimate", async () => {
    mockEstimate();
    renderDialog();
    await generate();

    expect(screen.getByTestId("text-stair-total")).toHaveTextContent(
      currency(AI_ESTIMATE.total),
    );
    expect(screen.getByTestId("button-stair-add-to-quote")).toBeEnabled();
  });

  it("sends the estimate's description and rounded price to onAddToQuote", async () => {
    mockEstimate({ ...AI_ESTIMATE, total: 4368.446 });
    const onAddToQuote = renderDialog();
    await generate();

    await act(async () => {
      fireEvent.click(screen.getByTestId("button-stair-add-to-quote"));
    });

    expect(onAddToQuote).toHaveBeenCalledTimes(1);
    expect(onAddToQuote.mock.calls[0][0]).toEqual({
      description: AI_ESTIMATE.description,
      price: 4368.45,
    });
  });

  it("falls back to a generated description when the AI omits one", async () => {
    mockEstimate({ ...AI_ESTIMATE, description: "" });
    const onAddToQuote = renderDialog();
    setValue("input-stair-numSteps", "4");
    setValue("input-stair-widthFt", "5");
    fireEvent.click(screen.getByTestId("button-stair-type-base_infill"));
    await generate();

    await act(async () => {
      fireEvent.click(screen.getByTestId("button-stair-add-to-quote"));
    });

    const item = onAddToQuote.mock.calls[0][0] as { description: string };
    expect(item.description).toBe("4-step concrete stairs (base infill), 5ft wide");
  });

  it("invalidates a prior estimate when any input changes, so a stale price can't be quoted", async () => {
    mockEstimate();
    const onAddToQuote = renderDialog();
    await generate();
    expect(screen.getByTestId("text-stair-total")).toBeInTheDocument();

    setValue("input-stair-numSteps", "9");

    expect(screen.queryByTestId("text-stair-total")).not.toBeInTheDocument();
    expect(screen.getByTestId("button-stair-add-to-quote")).toBeDisabled();

    fireEvent.click(screen.getByTestId("button-stair-add-to-quote"));
    expect(onAddToQuote).not.toHaveBeenCalled();
  });

  it("invalidates a prior estimate when the step type changes", async () => {
    mockEstimate();
    renderDialog();
    await generate();
    fireEvent.click(screen.getByTestId("button-stair-type-cmu_overlay"));

    expect(screen.queryByTestId("text-stair-total")).not.toBeInTheDocument();
    expect(screen.getByTestId("button-stair-add-to-quote")).toBeDisabled();
  });

  it("sanitizes a malformed total to $0.00 and keeps Add disabled", async () => {
    mockEstimate({ ...AI_ESTIMATE, total: NaN });
    renderDialog();
    await generate();

    expect(screen.getByTestId("text-stair-total")).toHaveTextContent("$0.00");
    expect(screen.getByTestId("button-stair-add-to-quote")).toBeDisabled();
  });

  it("rejects a non-numeric total from the API with an error instead of quoting it", async () => {
    mockEstimate({ ...AI_ESTIMATE, total: "4368.44" });
    renderDialog();
    await generate();

    expect(screen.queryByTestId("text-stair-total")).not.toBeInTheDocument();
    expect(screen.getByTestId("text-stair-error")).toBeInTheDocument();
    expect(screen.getByTestId("button-stair-add-to-quote")).toBeDisabled();
  });

  it("shows the server error and never enables Add on a failed request", async () => {
    mockEstimate({ error: "AI is unavailable" }, false, 500);
    renderDialog();
    await generate();

    expect(screen.getByTestId("text-stair-error")).toHaveTextContent("AI is unavailable");
    expect(screen.queryByTestId("text-stair-total")).not.toBeInTheDocument();
    expect(screen.getByTestId("button-stair-add-to-quote")).toBeDisabled();
  });

  it("blocks estimating with zero steps instead of calling the API", async () => {
    renderDialog();
    setValue("input-stair-numSteps", "0");
    expect(screen.getByTestId("button-stair-generate")).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("hides the footer entirely when no onAddToQuote callback is provided", () => {
    render(<StairCalculatorDialog open onOpenChange={vi.fn()} />);
    expect(screen.queryByTestId("button-stair-add-to-quote")).not.toBeInTheDocument();
  });
});
