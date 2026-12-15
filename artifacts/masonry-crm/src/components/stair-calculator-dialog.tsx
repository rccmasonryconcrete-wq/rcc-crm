import { useState } from "react";
import { Calculator, Plus, Sparkles, Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

type StepType = "monolithic" | "base_infill" | "cmu_overlay";

interface Inputs {
  stepType: StepType;
  numSteps: number;
  lengthFt: number;
  widthFt: number;
  heightIn: number;
  topPadSqFt: number;
}

interface StairEstimate {
  concreteYards: number;
  laborHours: number;
  crewDays: number;
  materials: { label: string; cost: number }[];
  materialTotal: number;
  laborCost: number;
  overhead: number;
  subtotal: number;
  markup: number;
  total: number;
  description: string;
  assumptions: string[];
}

const DEFAULTS: Inputs = {
  stepType: "monolithic",
  numSteps: 5,
  lengthFt: 4,
  widthFt: 4,
  heightIn: 35,
  topPadSqFt: 16,
};

const currency = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    Number.isFinite(n) ? n : 0,
  );

const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);

function Field({ label, id, value, onChange, step = 1, min = 0, testId }: {
  label: string; id: string; value: number;
  onChange: (v: number) => void; step?: number; min?: number; testId?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">{label}</label>
      <Input
        id={id} type="number" inputMode="decimal" value={value} step={step} min={min}
        onChange={(e) => onChange(parseFloat(e.target.value) || 0)}
        className="h-11 text-base rounded-xl"
        data-testid={testId}
      />
    </div>
  );
}

function MetricCard({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-border bg-muted/40 p-4">
      <p className="text-xs text-muted-foreground mb-1">{label}</p>
      <p className="text-xl font-semibold tabular-nums text-foreground">{value}</p>
      {sub && <p className="text-xs text-muted-foreground mt-1">{sub}</p>}
    </div>
  );
}

function BreakdownRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between items-center py-2 border-b border-border/60 last:border-0 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums">{value}</span>
    </div>
  );
}

export function StairCalculatorDialog({
  open,
  onOpenChange,
  onAddToQuote,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAddToQuote?: (item: { description: string; price: number }) => void;
}) {
  const { toast } = useToast();
  const [inp, setInp] = useState<Inputs>(DEFAULTS);
  const [result, setResult] = useState<StairEstimate | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Any change to the inputs invalidates a prior AI estimate so a stale
  // price can never be added to the quote.
  function set<K extends keyof Inputs>(key: K, value: Inputs[K]) {
    setInp((prev) => ({ ...prev, [key]: value }));
    setResult(null);
    setError(null);
  }

  const stepTypes: { id: StepType; label: string; sub: string }[] = [
    { id: "monolithic", label: "Monolithic", sub: "Full solid pour" },
    { id: "base_infill", label: "Base infill", sub: "Formed on base" },
    { id: "cmu_overlay", label: "CMU block fill", sub: "Block core + cap" },
  ];

  const reset = () => {
    setInp(DEFAULTS);
    setResult(null);
    setError(null);
  };

  const generate = async () => {
    if (inp.numSteps <= 0) {
      setError("Enter the number of steps first.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${BASE}/api/ai/estimate-stairs`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(inp),
      });
      const data = await res.json().catch(() => ({} as Partial<StairEstimate> & { error?: string }));
      if (res.ok && typeof (data as StairEstimate).total === "number") {
        const d = data as StairEstimate;
        setResult({
          concreteYards: num(d.concreteYards),
          laborHours: num(d.laborHours),
          crewDays: num(d.crewDays),
          materials: Array.isArray(d.materials)
            ? d.materials.map((m) => ({ label: String(m?.label ?? ""), cost: num(m?.cost) }))
            : [],
          materialTotal: num(d.materialTotal),
          laborCost: num(d.laborCost),
          overhead: num(d.overhead),
          subtotal: num(d.subtotal),
          markup: num(d.markup),
          total: num(d.total),
          description: String(d.description ?? ""),
          assumptions: Array.isArray(d.assumptions) ? d.assumptions.map(String) : [],
        });
      } else {
        setError(
          (data as { error?: string }).error ||
            (res.status === 401 ? "Please sign in again to use AI." : `Couldn't generate estimate (HTTP ${res.status}).`),
        );
      }
    } catch {
      setError("Network error — please try again.");
    } finally {
      setLoading(false);
    }
  };

  const typeLabel = stepTypes.find((t) => t.id === inp.stepType)?.label ?? "";
  const fallbackDescription = `${inp.numSteps}-step concrete stairs (${typeLabel.toLowerCase()}), ${inp.widthFt}ft wide`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg w-[calc(100vw-2rem)] sm:w-full max-h-[90vh] overflow-y-auto rounded-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-xl">
            <Calculator className="h-5 w-5 text-[#5C1A0B]" />
            Concrete Stair Calculator
          </DialogTitle>
          <DialogDescription>
            Enter the basics — AI estimates the concrete, materials, labor, and total price.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div>
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Step type</p>
            <div className="grid grid-cols-3 gap-2">
              {stepTypes.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => set("stepType", t.id)}
                  className={`rounded-xl border p-3 text-left transition-colors ${
                    inp.stepType === t.id
                      ? "border-[#5C1A0B] bg-[#5C1A0B]/5 text-[#5C1A0B]"
                      : "border-border hover:bg-muted/50 text-muted-foreground"
                  }`}
                  data-testid={`button-stair-type-${t.id}`}
                >
                  <p className="text-xs font-semibold">{t.label}</p>
                  <p className="text-[11px] text-muted-foreground mt-0.5">{t.sub}</p>
                </button>
              ))}
            </div>
          </div>

          <div>
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Measurements</p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Field label="# of steps" id="numSteps" value={inp.numSteps} min={1} onChange={(v) => set("numSteps", v)} testId="input-stair-numSteps" />
              <Field label="Length (ft)" id="lengthFt" value={inp.lengthFt} step={0.5} onChange={(v) => set("lengthFt", v)} testId="input-stair-lengthFt" />
              <Field label="Width (ft)" id="widthFt" value={inp.widthFt} step={0.5} onChange={(v) => set("widthFt", v)} testId="input-stair-widthFt" />
              <Field label="Height (in)" id="heightIn" value={inp.heightIn} step={0.5} onChange={(v) => set("heightIn", v)} testId="input-stair-heightIn" />
              <Field label="Top pad (sq ft)" id="topPadSqFt" value={inp.topPadSqFt} step={1} onChange={(v) => set("topPadSqFt", v)} testId="input-stair-topPadSqFt" />
            </div>
          </div>

          <Button
            type="button"
            className="w-full rounded-xl bg-[#5C1A0B] hover:bg-[#4a1509] text-white gap-2 h-12"
            onClick={generate}
            disabled={loading || inp.numSteps <= 0}
            data-testid="button-stair-generate"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            {loading ? "Estimating…" : result ? "Re-estimate with AI" : "Estimate with AI"}
          </Button>

          {error && (
            <p className="text-sm text-destructive text-center" data-testid="text-stair-error">{error}</p>
          )}

          {result && (
            <>
              <div className="rounded-2xl bg-[#5C1A0B] text-white p-5 space-y-1">
                <div className="text-xs uppercase tracking-wider text-white/70 flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5" /> AI estimate · total job price
                </div>
                <div className="text-4xl font-bold font-display tabular-nums" data-testid="text-stair-total">
                  {currency(result.total)}
                </div>
                <div className="text-xs text-white/70 pt-1 tabular-nums">
                  {result.concreteYards.toFixed(2)} yd³ concrete · 2-man · ~{result.crewDays} day{result.crewDays !== 1 ? "s" : ""}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <MetricCard label="Concrete needed" value={`${result.concreteYards.toFixed(2)} yd³`} />
                <MetricCard label="Labor hours" value={`${result.laborHours.toFixed(1)} hrs`} sub={`~${result.crewDays} day${result.crewDays !== 1 ? "s" : ""}`} />
                <MetricCard label="Materials" value={currency(result.materialTotal)} />
                <MetricCard label="Labor" value={currency(result.laborCost)} />
              </div>

              {result.materials.length > 0 && (
                <div className="rounded-xl border border-border bg-background p-4">
                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">Material breakdown</p>
                  {result.materials.map((m, i) => (
                    <BreakdownRow key={i} label={m.label} value={currency(m.cost)} />
                  ))}
                  <div className="flex justify-between pt-3 mt-1 border-t border-border font-medium text-sm tabular-nums">
                    <span>Material subtotal</span><span>{currency(result.materialTotal)}</span>
                  </div>
                </div>
              )}

              <div className="rounded-xl border border-border bg-background p-4">
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">Pricing summary</p>
                <BreakdownRow label="Material subtotal" value={currency(result.materialTotal)} />
                <BreakdownRow label="Labor subtotal" value={currency(result.laborCost)} />
                <BreakdownRow label="Overhead" value={currency(result.overhead)} />
                <BreakdownRow label="Subtotal" value={currency(result.subtotal)} />
                <BreakdownRow label="Profit markup (25%)" value={currency(result.markup)} />
                <div className="flex justify-between pt-3 mt-1 border-t border-border font-semibold text-base tabular-nums">
                  <span>Total job price</span><span>{currency(result.total)}</span>
                </div>
              </div>

              {result.assumptions.length > 0 && (
                <div className="rounded-xl border border-border bg-background p-4">
                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">AI assumptions</p>
                  <ul className="space-y-1.5 text-sm text-muted-foreground list-disc pl-4">
                    {result.assumptions.map((a, i) => (
                      <li key={i}>{a}</li>
                    ))}
                  </ul>
                  <p className="text-xs text-muted-foreground/70 mt-3">
                    AI-generated estimate using RCC pricing ($750/day overhead, 25% markup). Review before quoting; permit fees not included.
                  </p>
                </div>
              )}
            </>
          )}
        </div>

        {onAddToQuote ? (
          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              type="button"
              variant="outline"
              className="rounded-xl"
              onClick={() => onOpenChange(false)}
              data-testid="button-stair-close"
            >
              Close
            </Button>
            <Button
              type="button"
              className="rounded-xl bg-[#5C1A0B] hover:bg-[#4a1509] text-white gap-1.5"
              disabled={!result || result.total <= 0}
              onClick={() => {
                if (!result) return;
                onAddToQuote({
                  description: result.description || fallbackDescription,
                  price: Math.round(result.total * 100) / 100,
                });
                if (inp.numSteps > 3) {
                  toast({
                    title: "Railing reminder",
                    description: "Railings are required after 3 steps.",
                  });
                }
                reset();
                onOpenChange(false);
              }}
              data-testid="button-stair-add-to-quote"
            >
              <Plus className="h-4 w-4" /> Add to quote
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
