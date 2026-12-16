import { useState } from "react";
import { useCompanyPricing } from "@/hooks/use-company-pricing";
import { overheadPerDay as companyOverhead, markupRate } from "@/lib/companyPricing";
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
import { Switch } from "@/components/ui/switch";
import {
  BLOCK_MATERIAL_TYPES,
  LABOR_PER_SF,
  FOOTING_PER_LF,
  HOUSE_WRAP_PER_100_SF,
  CAP_PER_LF,
  MORTAR_BAG_PRICE,
  OVERHEAD_PER_DAY,
  PROFIT_MARKUP,
  calculateBlockBrick,
  type BlockMaterialType,
  type BlockBrickCalcResult,
} from "@/lib/blockBrickCalc";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

const currency = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    Number.isFinite(n) ? n : 0,
  );

// The structured quantities returned by POST /api/ai/estimate-block-wall.
export interface BlockWallEstimate {
  mortarBags: number;
  days: number;
  crewSize: number;
  assumptions: string[];
}

function BreakdownRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between items-center py-2 border-b border-border/60 last:border-0 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium tabular-nums">{value}</span>
    </div>
  );
}

export function BlockBrickCalculatorDialog({
  open,
  onOpenChange,
  onAddToQuote,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAddToQuote?: (item: { description: string; price: number }) => void;
}) {
  const [materialType, setMaterialType] = useState<BlockMaterialType>("brick");
  const [sqftText, setSqftText] = useState("");
  const [priceText, setPriceText] = useState("");
  const [footingsEnabled, setFootingsEnabled] = useState(false);
  const [footingLfText, setFootingLfText] = useState("");
  const [houseWrapEnabled, setHouseWrapEnabled] = useState(false);
  const [capsEnabled, setCapsEnabled] = useState(false);
  const [capLfText, setCapLfText] = useState("");

  const [estimate, setEstimate] = useState<BlockWallEstimate | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sqft = Math.max(0, Number(sqftText) || 0);
  const price = Math.max(0, Number(priceText) || 0);
  const footingLf = Math.max(0, Number(footingLfText) || 0);
  const capLf = Math.max(0, Number(capLfText) || 0);

  // Any change to the inputs invalidates a prior AI estimate so a stale
  // mortar/duration quantity can never price the quote.
  function touch<T>(setter: (v: T) => void) {
    return (v: T) => {
      setter(v);
      setEstimate(null);
      setError(null);
    };
  }
  const setMaterial = touch(setMaterialType);
  const setSqft = touch(setSqftText);
  const setPrice = touch(setPriceText);
  const setFootings = touch(setFootingsEnabled);
  const setFootingLf = touch(setFootingLfText);
  const setHouseWrap = touch(setHouseWrapEnabled);
  const setCaps = touch(setCapsEnabled);
  const setCapLf = touch(setCapLfText);

  const pricing = useCompanyPricing(open);
  const overheadRate = companyOverhead(pricing, OVERHEAD_PER_DAY);
  const markupPct = Math.round(markupRate(pricing, PROFIT_MARKUP) * 100);
  const result: BlockBrickCalcResult | null = estimate
    ? calculateBlockBrick({
        sqft,
        materialPricePerSqft: price,
        footingsEnabled,
        footingLf,
        houseWrapEnabled,
        capsEnabled,
        capLf,
        mortarBags: estimate.mortarBags,
        days: estimate.days,
      }, pricing)
    : null;

  const reset = () => {
    setMaterialType("brick");
    setSqftText("");
    setPriceText("");
    setFootingsEnabled(false);
    setFootingLfText("");
    setHouseWrapEnabled(false);
    setCapsEnabled(false);
    setCapLfText("");
    setEstimate(null);
    setError(null);
  };

  const generate = async () => {
    if (sqft <= 0) {
      setError("Enter the wall square footage first.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${BASE}/api/ai/estimate-block-wall`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sqft, materialType }),
      });
      const data = await res.json().catch(() => ({} as Partial<BlockWallEstimate> & { error?: string }));
      const d = data as Partial<BlockWallEstimate> & { error?: string };
      if (
        res.ok
        && typeof d.mortarBags === "number" && Number.isFinite(d.mortarBags)
        && typeof d.days === "number" && Number.isFinite(d.days)
      ) {
        setEstimate({
          mortarBags: Math.max(0, d.mortarBags),
          days: Math.max(0, d.days),
          crewSize: typeof d.crewSize === "number" && Number.isFinite(d.crewSize) ? d.crewSize : 0,
          assumptions: Array.isArray(d.assumptions) ? d.assumptions.map(String) : [],
        });
      } else {
        setError(
          d.error
            || (res.status === 401 ? "Please sign in again to use AI." : `Couldn't generate estimate (HTTP ${res.status}).`),
        );
      }
    } catch {
      setError("Network error — please try again.");
    } finally {
      setLoading(false);
    }
  };

  const materialLabel = BLOCK_MATERIAL_TYPES.find((m) => m.key === materialType)?.label ?? "Brick";

  const buildDescription = () => {
    const parts = [`${sqft} SF ${materialLabel.toLowerCase()} wall`];
    if (footingsEnabled && footingLf > 0) parts.push(`${footingLf} LF footings`);
    if (houseWrapEnabled) parts.push("house wrap");
    if (capsEnabled && capLf > 0) parts.push(`${capLf} LF limestone caps`);
    return parts.join(", ");
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg w-[calc(100vw-2rem)] sm:w-full max-h-[90vh] overflow-y-auto rounded-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-xl">
            <Calculator className="h-5 w-5 text-[#5C1A0B]" />
            Block/Brick Calculator
          </DialogTitle>
          <DialogDescription>
            Enter the wall basics — AI estimates the mortar bags and job duration, then prices the job.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5">
          <div>
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-2">Material</p>
            <div className="grid grid-cols-3 gap-2">
              {BLOCK_MATERIAL_TYPES.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => setMaterial(m.key)}
                  className={`rounded-xl border p-3 text-center transition-colors ${
                    materialType === m.key
                      ? "border-[#5C1A0B] bg-[#5C1A0B]/5 text-[#5C1A0B]"
                      : "border-border hover:bg-muted/50 text-muted-foreground"
                  }`}
                  data-testid={`button-bb-material-${m.key}`}
                >
                  <p className="text-xs font-semibold">{m.label}</p>
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="bb-sqft">Wall square footage</label>
              <Input
                id="bb-sqft" type="number" inputMode="decimal" min={0} step="1"
                placeholder="e.g. 400"
                value={sqftText}
                onChange={(e) => setSqft(e.target.value)}
                className="h-12 text-base rounded-xl"
                data-testid="input-bb-sqft"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="bb-price">Material price ($/SF)</label>
              <Input
                id="bb-price" type="number" inputMode="decimal" min={0} step="0.01"
                placeholder="e.g. 4.50"
                value={priceText}
                onChange={(e) => setPrice(e.target.value)}
                className="h-12 text-base rounded-xl"
                data-testid="input-bb-price"
              />
            </div>
          </div>

          <div className="space-y-3">
            <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Add-ons</p>

            <div className="rounded-xl border border-border p-3 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium">Footings</p>
                  <p className="text-xs text-muted-foreground">{currency(FOOTING_PER_LF)}/LF</p>
                </div>
                <Switch checked={footingsEnabled} onCheckedChange={setFootings} data-testid="switch-bb-footings" />
              </div>
              {footingsEnabled && (
                <Input
                  type="number" inputMode="decimal" min={0} step="1"
                  placeholder="Footing linear feet, e.g. 20"
                  value={footingLfText}
                  onChange={(e) => setFootingLf(e.target.value)}
                  className="h-11 text-base rounded-xl"
                  data-testid="input-bb-footing-lf"
                  aria-label="Footing linear feet"
                />
              )}
            </div>

            <div className="rounded-xl border border-border p-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium">House wrap</p>
                  <p className="text-xs text-muted-foreground">{currency(HOUSE_WRAP_PER_100_SF)} per 100 SF (uses wall SF)</p>
                </div>
                <Switch checked={houseWrapEnabled} onCheckedChange={setHouseWrap} data-testid="switch-bb-house-wrap" />
              </div>
            </div>

            <div className="rounded-xl border border-border p-3 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium">Limestone caps</p>
                  <p className="text-xs text-muted-foreground">{currency(CAP_PER_LF)}/LF ($750 per 6 LF)</p>
                </div>
                <Switch checked={capsEnabled} onCheckedChange={setCaps} data-testid="switch-bb-caps" />
              </div>
              {capsEnabled && (
                <Input
                  type="number" inputMode="decimal" min={0} step="1"
                  placeholder="Cap linear feet, e.g. 12"
                  value={capLfText}
                  onChange={(e) => setCapLf(e.target.value)}
                  className="h-11 text-base rounded-xl"
                  data-testid="input-bb-cap-lf"
                  aria-label="Cap linear feet"
                />
              )}
            </div>
          </div>

          <Button
            type="button"
            className="w-full rounded-xl bg-[#5C1A0B] hover:bg-[#4a1509] text-white gap-2 h-12"
            onClick={generate}
            disabled={loading || sqft <= 0}
            data-testid="button-bb-generate"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            {loading ? "Estimating…" : estimate ? "Re-estimate with AI" : "Estimate with AI"}
          </Button>

          {error && (
            <p className="text-sm text-destructive text-center" data-testid="text-bb-error">{error}</p>
          )}

          {estimate && result && (
            <>
              <div className="rounded-2xl bg-[#5C1A0B] text-white p-5 space-y-1">
                <div className="text-xs uppercase tracking-wider text-white/70 flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5" /> Total job price
                </div>
                <div className="text-4xl font-bold font-display tabular-nums" data-testid="text-bb-total">
                  {currency(result.total)}
                </div>
                <div className="text-xs text-white/70 pt-1 tabular-nums">
                  {estimate.mortarBags} bags mortar · {estimate.crewSize > 0 ? `${estimate.crewSize}-man crew · ` : ""}~{estimate.days} day{estimate.days !== 1 ? "s" : ""}
                </div>
              </div>

              <div className="rounded-xl border border-border bg-background p-4">
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">Pricing breakdown</p>
                <BreakdownRow label={`${materialLabel} material (${sqft} SF × ${currency(price)})`} value={currency(result.materials)} />
                <BreakdownRow label={`Labor (${sqft} SF × ${currency(LABOR_PER_SF)})`} value={currency(result.labor)} />
                {footingsEnabled && (
                  <BreakdownRow label={`Footings (${footingLf} LF × ${currency(FOOTING_PER_LF)})`} value={currency(result.footings)} />
                )}
                {houseWrapEnabled && (
                  <BreakdownRow label={`House wrap (${sqft} SF ÷ 100 × ${currency(HOUSE_WRAP_PER_100_SF)})`} value={currency(result.houseWrap)} />
                )}
                {capsEnabled && (
                  <BreakdownRow label={`Limestone caps (${capLf} LF × ${currency(CAP_PER_LF)})`} value={currency(result.caps)} />
                )}
                <BreakdownRow label={`Mortar (${estimate.mortarBags} bags × ${currency(MORTAR_BAG_PRICE)})`} value={currency(result.mortar)} />
                <BreakdownRow label={`Overhead (${estimate.days} day${estimate.days !== 1 ? "s" : ""} × ${currency(overheadRate)})`} value={currency(result.overhead)} />
                <BreakdownRow label="Subtotal" value={currency(result.subtotal)} />
                <BreakdownRow label={`Profit markup (${markupPct}%)`} value={currency(result.markup)} />
                <div className="flex justify-between pt-3 mt-1 border-t border-border font-semibold text-base tabular-nums">
                  <span>Total job price</span><span>{currency(result.total)}</span>
                </div>
              </div>

              {estimate.assumptions.length > 0 && (
                <div className="rounded-xl border border-border bg-background p-4">
                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider mb-3">AI assumptions</p>
                  <ul className="space-y-1.5 text-sm text-muted-foreground list-disc pl-4">
                    {estimate.assumptions.map((a, i) => (
                      <li key={i}>{a}</li>
                    ))}
                  </ul>
                  <p className="text-xs text-muted-foreground/70 mt-3">
                    Mortar and duration are AI-estimated; review before quoting.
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
              data-testid="button-bb-close"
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
                  description: buildDescription(),
                  price: Math.round(result.total * 100) / 100,
                });
                reset();
                onOpenChange(false);
              }}
              data-testid="button-bb-add-to-quote"
            >
              <Plus className="h-4 w-4" /> Add to quote
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
