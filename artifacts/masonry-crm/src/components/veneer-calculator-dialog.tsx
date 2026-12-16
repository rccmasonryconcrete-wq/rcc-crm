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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  WALL_PREPS,
  LABOR_MATERIAL_PER_SF,
  DEFAULT_CORNER_PER_LF,
  OVERHEAD_PER_DAY,
  SF_PER_OVERHEAD_DAY,
  PROFIT_MARKUP,
  calculateVeneer,
  type WallPrepKey,
} from "@/lib/veneerCalc";

const currency = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

export function VeneerCalculatorDialog({
  open,
  onOpenChange,
  onAddToQuote,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAddToQuote?: (item: { description: string; price: number }) => void;
}) {
  const [sfText, setSfText] = useState("");
  const [wallPrepKey, setWallPrepKey] = useState<WallPrepKey>("scratch");
  const [cornerLfText, setCornerLfText] = useState("");
  const [cornerPriceText, setCornerPriceText] = useState(String(DEFAULT_CORNER_PER_LF));

  const sf = Math.max(0, Number(sfText) || 0);
  const cornerLf = Math.max(0, Number(cornerLfText) || 0);
  const cornerPrice = Math.max(0, Number(cornerPriceText) || 0);
  const wallPrep = WALL_PREPS.find((w) => w.key === wallPrepKey) ?? WALL_PREPS[0];

  const pricing = useCompanyPricing(open);
  const overheadRate = companyOverhead(pricing, OVERHEAD_PER_DAY);
  const markupPct = Math.round(markupRate(pricing, PROFIT_MARKUP) * 100);
  const result = useMemo(
    () =>
      calculateVeneer({
        sf,
        wallPrepPerSf: wallPrep.pricePerSf,
        cornerLf,
        cornerPrice,
      }, pricing),
    [sf, cornerLf, cornerPrice, wallPrep.pricePerSf, pricing],
  );

  const reset = () => {
    setSfText("");
    setWallPrepKey("scratch");
    setCornerLfText("");
    setCornerPriceText(String(DEFAULT_CORNER_PER_LF));
  };

  const buildDescription = () => {
    // Corners-only line (no wall SF): describe just the corners.
    if (sf <= 0) return `${cornerLf} LF veneer corners`;
    const parts = [`${sf} SF brick veneer`, `${wallPrep.shortLabel} prep`];
    if (cornerLf > 0) parts.push(`${cornerLf} LF corners`);
    return parts.join(", ");
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md w-[calc(100vw-2rem)] sm:w-full max-h-[90vh] overflow-y-auto rounded-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-xl">
            <Calculator className="h-5 w-5 text-[#5C1A0B]" />
            Veneer Calculator
          </DialogTitle>
          <DialogDescription>
            Quick brick veneer estimate. Type the numbers below and the total updates instantly.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="vc-sf">
              Square footage
            </label>
            <Input
              id="vc-sf"
              type="number"
              inputMode="decimal"
              min={0}
              step="1"
              placeholder="e.g. 400"
              value={sfText}
              onChange={(e) => setSfText(e.target.value)}
              className="h-12 text-base rounded-xl"
              data-testid="input-vc-sf"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="vc-wall-prep">
              Wall prep
            </label>
            <Select value={wallPrepKey} onValueChange={(v) => setWallPrepKey(v as WallPrepKey)}>
              <SelectTrigger id="vc-wall-prep" className="h-12 text-base rounded-xl" data-testid="select-vc-wall-prep">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WALL_PREPS.map((w) => (
                  <SelectItem key={w.key} value={w.key} className="text-base py-2.5">
                    {w.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="vc-corner-lf">
                Corner linear feet
              </label>
              <Input
                id="vc-corner-lf"
                type="number"
                inputMode="decimal"
                min={0}
                step="1"
                placeholder="e.g. 24"
                value={cornerLfText}
                onChange={(e) => setCornerLfText(e.target.value)}
                className="h-12 text-base rounded-xl"
                data-testid="input-vc-corner-lf"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="vc-corner-price">
                Corner price ($/LF)
              </label>
              <Input
                id="vc-corner-price"
                type="number"
                inputMode="decimal"
                min={0}
                step="0.01"
                placeholder="e.g. 15.00"
                value={cornerPriceText}
                onChange={(e) => setCornerPriceText(e.target.value)}
                className="h-12 text-base rounded-xl"
                data-testid="input-vc-corner-price"
              />
            </div>
          </div>

          <div className="rounded-2xl bg-[#5C1A0B] text-white p-5 space-y-1">
            <div className="text-xs uppercase tracking-wider text-white/70">
              Total job price
            </div>
            <div className="text-4xl font-bold font-display tabular-nums" data-testid="text-vc-total">
              {currency(result.total)}
            </div>
          </div>

          <div className="rounded-xl border border-border bg-background p-4 space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">
                Labor &amp; material ({sf || 0} SF × {currency(LABOR_MATERIAL_PER_SF)})
              </span>
              <span className="font-medium tabular-nums">{currency(result.laborMaterial)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">
                Wall prep — {wallPrep.shortLabel} ({sf || 0} SF × {currency(wallPrep.pricePerSf)})
              </span>
              <span className="font-medium tabular-nums">{currency(result.wallPrepCost)}</span>
            </div>
            {result.corners > 0 ? (
              <div className="flex justify-between">
                <span className="text-muted-foreground">
                  Corners ({cornerLf || 0} LF × {currency(cornerPrice)})
                </span>
                <span className="font-medium tabular-nums">{currency(result.corners)}</span>
              </div>
            ) : null}
            <div className="flex justify-between">
              <span className="text-muted-foreground">
                Overhead ({currency(overheadRate)} × {result.days || 0} {result.days === 1 ? "day" : "days"}, 1 day per {SF_PER_OVERHEAD_DAY} SF)
              </span>
              <span className="font-medium tabular-nums">{currency(result.overhead)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">Profit ({markupPct}%)</span>
              <span className="font-medium tabular-nums">{currency(result.markup)}</span>
            </div>
          </div>

          <p className="text-xs text-muted-foreground">
            Standard veneer material is included in the fixed $18/SF rate. A premium
            veneer selection may add cost — a note is added to the quote automatically.
          </p>
        </div>

        {onAddToQuote ? (
          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              type="button"
              variant="outline"
              className="rounded-xl"
              onClick={() => onOpenChange(false)}
              data-testid="button-vc-close"
            >
              Close
            </Button>
            <Button
              type="button"
              className="rounded-xl bg-[#5C1A0B] hover:bg-[#4a1509] text-white gap-1.5"
              disabled={result.total <= 0}
              onClick={() => {
                onAddToQuote({
                  description: buildDescription(),
                  price: Math.round(result.total * 100) / 100,
                });
                reset();
                onOpenChange(false);
              }}
              data-testid="button-vc-add-to-quote"
            >
              <Plus className="h-4 w-4" /> Add to quote
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
