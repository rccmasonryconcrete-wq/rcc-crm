import { useMemo, useState } from "react";
import { useCompanyPricing } from "@/hooks/use-company-pricing";
import { overheadPerDay as companyOverhead, markupRate } from "@/lib/companyPricing";
import { Calculator, Plus } from "lucide-react";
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
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CONCRETE_TYPES,
  PSI_OPTIONS,
  ADDITIVES,
  OVERHEAD_PER_DAY,
  PROFIT_MARKUP,
  OVERHEAD_DAY_STEP,
  autoDaysForWork,
  concreteWorkValue,
  calculateConcrete,
  type ConcreteTypeKey,
  type PsiKey,
  type AdditiveKey,
} from "@/lib/concreteCalc";

const currency = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

const signedCurrency = (n: number) => `${n < 0 ? "−" : "+"}${currency(Math.abs(n))}`;

export function ConcreteCalculatorDialog({
  open,
  onOpenChange,
  onAddToQuote,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAddToQuote?: (item: { description: string; price: number }) => void;
}) {
  const [sfText, setSfText] = useState("");
  const [daysText, setDaysText] = useState("");
  const [daysEdited, setDaysEdited] = useState(false);
  const [typeKey, setTypeKey] = useState<ConcreteTypeKey>("slab-4");
  const [psiKey, setPsiKey] = useState<PsiKey>("4000");
  const [additives, setAdditives] = useState<Record<AdditiveKey, boolean>>({
    fiberglass: false,
    wireMesh: false,
    rebar: false,
  });

  const sf = Math.max(0, Number(sfText) || 0);
  const type = CONCRETE_TYPES.find((t) => t.key === typeKey) ?? CONCRETE_TYPES[0];
  const psi = PSI_OPTIONS.find((p) => p.key === psiKey) ?? PSI_OPTIONS[1];
  const selectedAdditives = ADDITIVES.filter((a) => additives[a.key]);

  // The concrete work value (base + PSI/additive adjustments, before
  // overhead and markup) drives the suggested on-site days: 1 day for the
  // first $3,000 and one more day for each additional $3,000. Until the user
  // types their own value, the days field tracks this auto suggestion.
  const additivesPerSf = selectedAdditives.reduce((sum, a) => sum + a.pricePerSf, 0);
  const workValue = concreteWorkValue({
    sf,
    typePerSf: type.pricePerSf,
    psiAdjustPerSf: psi.adjustPerSf,
    additivesPerSf,
  });
  const autoDays = autoDaysForWork(workValue);
  const days = daysEdited ? Math.max(0, Number(daysText) || 0) : autoDays;

  const pricing = useCompanyPricing(open);
  const overheadRate = companyOverhead(pricing, OVERHEAD_PER_DAY);
  const markupPct = Math.round(markupRate(pricing, PROFIT_MARKUP) * 100);
  const result = useMemo(
    () =>
      calculateConcrete({
        sf,
        typePerSf: type.pricePerSf,
        thicknessFt: type.thicknessFt,
        psiAdjustPerSf: psi.adjustPerSf,
        additivesPerSf,
        days,
      }, pricing),
    [sf, days, type.pricePerSf, type.thicknessFt, psi.adjustPerSf, additivesPerSf, pricing],
  );

  const toggleAdditive = (key: AdditiveKey) => {
    setAdditives((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const buildDescription = () => {
    const extras = [psi.shortLabel, ...selectedAdditives.map((a) => a.shortLabel)];
    return `${sf} SF ${type.shortLabel} (${extras.join(", ")})`;
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md w-[calc(100vw-2rem)] sm:w-full max-h-[90vh] overflow-y-auto rounded-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-xl">
            <Calculator className="h-5 w-5 text-[#5C1A0B]" />
            Concrete Calculator
          </DialogTitle>
          <DialogDescription>
            Quick on-site estimate. Type the numbers below and the total updates instantly.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="cc-sf">
              Square footage
            </label>
            <Input
              id="cc-sf"
              type="number"
              inputMode="decimal"
              min={0}
              step="1"
              placeholder="e.g. 800"
              value={sfText}
              onChange={(e) => setSfText(e.target.value)}
              className="h-12 text-base rounded-xl"
              data-testid="input-cc-sf"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="cc-type">
              Concrete type
            </label>
            <Select value={typeKey} onValueChange={(v) => setTypeKey(v as ConcreteTypeKey)}>
              <SelectTrigger id="cc-type" className="h-12 text-base rounded-xl" data-testid="select-cc-type">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CONCRETE_TYPES.map((t) => (
                  <SelectItem key={t.key} value={t.key} className="text-base py-2.5">
                    {t.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="cc-psi">
              Concrete strength (PSI)
            </label>
            <Select value={psiKey} onValueChange={(v) => setPsiKey(v as PsiKey)}>
              <SelectTrigger id="cc-psi" className="h-12 text-base rounded-xl" data-testid="select-cc-psi">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PSI_OPTIONS.map((p) => (
                  <SelectItem key={p.key} value={p.key} className="text-base py-2.5">
                    {p.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">Additives</label>
            <div className="rounded-xl border border-border divide-y divide-border overflow-hidden">
              {ADDITIVES.map((a) => (
                <label
                  key={a.key}
                  htmlFor={`cc-add-${a.key}`}
                  className="flex items-center gap-3 px-4 py-3 cursor-pointer hover:bg-muted/40"
                >
                  <Checkbox
                    id={`cc-add-${a.key}`}
                    checked={additives[a.key]}
                    onCheckedChange={() => toggleAdditive(a.key)}
                    data-testid={`checkbox-cc-additive-${a.key}`}
                    className="h-5 w-5"
                  />
                  <span className="text-base">{a.label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-sm font-medium" htmlFor="cc-days">
                Number of days on-site
              </label>
              {daysEdited ? (
                <button
                  type="button"
                  onClick={() => {
                    setDaysEdited(false);
                    setDaysText("");
                  }}
                  className="text-xs font-medium text-[#5C1A0B] hover:underline"
                  data-testid="button-cc-days-auto"
                >
                  Reset to auto ({autoDays} {autoDays === 1 ? "day" : "days"})
                </button>
              ) : (
                <span className="text-xs text-muted-foreground" data-testid="text-cc-days-auto">
                  Auto: {autoDays} {autoDays === 1 ? "day" : "days"}
                </span>
              )}
            </div>
            <Input
              id="cc-days"
              type="number"
              inputMode="numeric"
              min={0}
              step="1"
              placeholder="e.g. 3"
              value={daysEdited ? daysText : autoDays ? String(autoDays) : ""}
              onChange={(e) => {
                setDaysText(e.target.value);
                setDaysEdited(true);
              }}
              className="h-12 text-base rounded-xl"
              data-testid="input-cc-days"
            />
            <p className="text-xs text-muted-foreground">
              Auto-applies 1 day up to {currency(OVERHEAD_DAY_STEP)}, plus 1 more day per additional {currency(OVERHEAD_DAY_STEP)} of work. Type to override.
            </p>
          </div>

          <div className="rounded-2xl bg-[#5C1A0B] text-white p-5 space-y-1">
            <div className="text-xs uppercase tracking-wider text-white/70">
              Total job price
            </div>
            <div className="text-4xl font-bold font-display tabular-nums" data-testid="text-cc-total">
              {currency(result.total)}
            </div>
            <div className="text-xs text-white/70 pt-1 tabular-nums">
              Effective rate: {currency(result.effectivePerSf)}/SF
            </div>
          </div>

          <div className="rounded-xl border border-border bg-muted/40 p-4 flex items-center justify-between">
            <span className="text-sm text-muted-foreground">Estimated concrete needed</span>
            <span className="text-lg font-semibold tabular-nums" data-testid="text-cc-yards">
              {result.yards.toFixed(2)} yd³
            </span>
          </div>

          <div className="rounded-xl border border-border bg-background p-4 space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">Base cost ({sf || 0} SF × ${type.pricePerSf})</span>
              <span className="font-medium tabular-nums">{currency(result.baseCost)}</span>
            </div>
            {psi.adjustPerSf !== 0 ? (
              <div className="flex justify-between">
                <span className="text-muted-foreground">
                  {psi.shortLabel} ({signedCurrency(psi.adjustPerSf)}/SF)
                </span>
                <span className="font-medium tabular-nums">
                  {signedCurrency(sf * psi.adjustPerSf)}
                </span>
              </div>
            ) : null}
            {selectedAdditives.map((a) => (
              <div key={a.key} className="flex justify-between">
                <span className="text-muted-foreground">
                  {a.label.replace(/\s*\(.*\)\s*$/, "")} (+${a.pricePerSf.toFixed(2)}/SF)
                </span>
                <span className="font-medium tabular-nums">+{currency(sf * a.pricePerSf)}</span>
              </div>
            ))}
            <div className="flex justify-between">
              <span className="text-muted-foreground">Overhead ({currency(overheadRate)} × {days || 0} days)</span>
              <span className="font-medium tabular-nums">{currency(result.overhead)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Profit markup ({markupPct}%)</span>
              <span className="font-medium tabular-nums">{currency(result.markup)}</span>
            </div>
          </div>
        </div>

        {onAddToQuote ? (
          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              type="button"
              variant="outline"
              className="rounded-xl"
              onClick={() => onOpenChange(false)}
              data-testid="button-cc-close"
            >
              Close
            </Button>
            <Button
              type="button"
              className="rounded-xl bg-[#5C1A0B] hover:bg-[#4a1509] text-white gap-1.5"
              disabled={sf <= 0 || result.total <= 0}
              onClick={() => {
                onAddToQuote({
                  description: buildDescription(),
                  price: Math.round(result.total * 100) / 100,
                });
                setSfText("");
                setDaysText("");
                setDaysEdited(false);
                setTypeKey("slab-4");
                setPsiKey("4000");
                setAdditives({ fiberglass: false, wireMesh: false, rebar: false });
                onOpenChange(false);
              }}
              data-testid="button-cc-add-to-quote"
            >
              <Plus className="h-4 w-4" /> Add to quote
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
