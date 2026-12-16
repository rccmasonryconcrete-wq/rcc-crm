import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { BlockBrickCalculatorDialog } from "./block-brick-calculator-dialog";

// Company pricing is fetched separately; use the built-in defaults here.
vi.mock("@/hooks/use-company-pricing", () => ({ useCompanyPricing: () => undefined }));

const AI_ESTIMATE = {
  mortarBags: 14,
  days: 3,
  crewSize: 4,
  assumptions: ["~7 SF per bag for modular brick"],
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
  render(<BlockBrickCalculatorDialog open onOpenChange={vi.fn()} onAddToQuote={onAddToQuote} />);
  return onAddToQuote;
}

function setValue(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
}

async function generate() {
  await act(async () => {
    fireEvent.click(screen.getByTestId("button-bb-generate"));
  });
}

describe("BlockBrickCalculatorDialog wiring", () => {
  // First test in the file pays the cold-import cost of the dialog's heavy
  // dependency graph; under a loaded full-suite run that can blow the default
  // 5s budget, so give it extra headroom.
  it("disables Add to quote until an estimate exists", () => {
    renderDialog();
    expect(screen.queryByTestId("text-bb-total")).not.toBeInTheDocument();
    expect(screen.getByTestId("button-bb-add-to-quote")).toBeDisabled();
  }, 30_000);

  it("sends the wall sqft and material type to the AI endpoint", async () => {
    mockEstimate();
    renderDialog();
    setValue("input-bb-sqft", "400");
    setValue("input-bb-price", "4.50");
    fireEvent.click(screen.getByTestId("button-bb-material-block"));

    await generate();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/api\/ai\/estimate-block-wall$/);
    expect(JSON.parse(init.body as string)).toEqual({ sqft: 400, materialType: "block" });
  });

  it("prices the full breakdown with all add-ons and 25% profit", async () => {
    mockEstimate();
    renderDialog();
    setValue("input-bb-sqft", "400");
    setValue("input-bb-price", "4.50");
    fireEvent.click(screen.getByTestId("switch-bb-footings"));
    setValue("input-bb-footing-lf", "20");
    fireEvent.click(screen.getByTestId("switch-bb-house-wrap"));
    fireEvent.click(screen.getByTestId("switch-bb-caps"));
    setValue("input-bb-cap-lf", "12");

    await generate();

    // materials 1800 + labor 8800 + footings 1000 + wrap 1400 + caps 1500
    // + mortar 14×90=1260 + overhead 3×750=2250 = 18010 × 1.25 = 22512.50
    expect(screen.getByTestId("text-bb-total")).toHaveTextContent("$22,512.50");
    expect(screen.getByTestId("button-bb-add-to-quote")).toBeEnabled();
  });

  it("sends a readable description and rounded price to onAddToQuote", async () => {
    mockEstimate();
    const onAddToQuote = renderDialog();
    setValue("input-bb-sqft", "400");
    setValue("input-bb-price", "4.50");
    fireEvent.click(screen.getByTestId("switch-bb-footings"));
    setValue("input-bb-footing-lf", "20");
    fireEvent.click(screen.getByTestId("switch-bb-house-wrap"));
    fireEvent.click(screen.getByTestId("switch-bb-caps"));
    setValue("input-bb-cap-lf", "12");
    await generate();

    await act(async () => {
      fireEvent.click(screen.getByTestId("button-bb-add-to-quote"));
    });

    expect(onAddToQuote).toHaveBeenCalledTimes(1);
    expect(onAddToQuote.mock.calls[0][0]).toEqual({
      description: "400 SF brick wall, 20 LF footings, house wrap, 12 LF limestone caps",
      price: 22512.5,
    });
  });

  it("excludes toggled-off add-ons from the price and description", async () => {
    mockEstimate();
    const onAddToQuote = renderDialog();
    setValue("input-bb-sqft", "100");
    setValue("input-bb-price", "5");
    await generate();

    // materials 500 + labor 2200 + mortar 1260 + overhead 2250 = 6210 × 1.25 = 7762.50
    expect(screen.getByTestId("text-bb-total")).toHaveTextContent("$7,762.50");

    await act(async () => {
      fireEvent.click(screen.getByTestId("button-bb-add-to-quote"));
    });
    expect(onAddToQuote.mock.calls[0][0]).toEqual({
      description: "100 SF brick wall",
      price: 7762.5,
    });
  });

  it("invalidates a prior estimate when any input changes, so a stale price can't be quoted", async () => {
    mockEstimate();
    const onAddToQuote = renderDialog();
    setValue("input-bb-sqft", "400");
    await generate();
    expect(screen.getByTestId("text-bb-total")).toBeInTheDocument();

    setValue("input-bb-sqft", "500");

    expect(screen.queryByTestId("text-bb-total")).not.toBeInTheDocument();
    expect(screen.getByTestId("button-bb-add-to-quote")).toBeDisabled();

    fireEvent.click(screen.getByTestId("button-bb-add-to-quote"));
    expect(onAddToQuote).not.toHaveBeenCalled();
  });

  it("invalidates a prior estimate when the material type changes", async () => {
    mockEstimate();
    renderDialog();
    setValue("input-bb-sqft", "400");
    await generate();
    fireEvent.click(screen.getByTestId("button-bb-material-stone"));

    expect(screen.queryByTestId("text-bb-total")).not.toBeInTheDocument();
    expect(screen.getByTestId("button-bb-add-to-quote")).toBeDisabled();
  });

  it("rejects a malformed AI response with an error instead of quoting it", async () => {
    mockEstimate({ mortarBags: "lots", days: 3 });
    renderDialog();
    setValue("input-bb-sqft", "400");
    await generate();

    expect(screen.queryByTestId("text-bb-total")).not.toBeInTheDocument();
    expect(screen.getByTestId("text-bb-error")).toBeInTheDocument();
    expect(screen.getByTestId("button-bb-add-to-quote")).toBeDisabled();
  });

  it("shows the server error and never enables Add on a failed request", async () => {
    mockEstimate({ error: "AI is unavailable" }, false, 500);
    renderDialog();
    setValue("input-bb-sqft", "400");
    await generate();

    expect(screen.getByTestId("text-bb-error")).toHaveTextContent("AI is unavailable");
    expect(screen.queryByTestId("text-bb-total")).not.toBeInTheDocument();
    expect(screen.getByTestId("button-bb-add-to-quote")).toBeDisabled();
  });

  it("blocks estimating with zero sqft instead of calling the API", () => {
    renderDialog();
    expect(screen.getByTestId("button-bb-generate")).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("hides the footer entirely when no onAddToQuote callback is provided", () => {
    render(<BlockBrickCalculatorDialog open onOpenChange={vi.fn()} />);
    expect(screen.queryByTestId("button-bb-add-to-quote")).not.toBeInTheDocument();
  });
});
