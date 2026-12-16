import { useMemo, useState } from "react";
import { useCompanyPricing } from "@/hooks/use-company-pricing";
import { overheadPerDay as companyOverhead, markupRate } from "@/lib/companyPricing";
import { Calculator, Plus, X } from "lucide-react";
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useT } from "@/lib/i18n";
import {
  computeTuckPointPricing,
  BOOM_LIFT_PER_DAY,
  BRICK_EACH,
  INDOOR_ADD_PER_SF,
  LABOR_PER_SF,
  LINTEL_BASE,
  LINTEL_EXTRA_PER_FT,
  MATERIAL_PER_SF,
  OVERHEAD_PER_DAY,
  PROFIT_MARKUP,
  type TuckPointLocation,
} from "@/lib/tuckPointCalc";

const currency = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

interface Lintel {
  id: number;
  sizeText: string;
}

export function TuckPointCalculatorDialog({
  open,
  onOpenChange,
  onAddToQuote,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAddToQuote?: (item: { description: string; price: number }) => void;
}) {
  const t = useT();
  const [sfText, setSfText] = useState("");
  const [location, setLocation] = useState<TuckPointLocation>("outdoor");
  const [boomLift, setBoomLift] = useState(false);
  const [boomDaysText, setBoomDaysText] = useState("1");
  const [brickText, setBrickText] = useState("");
  const [lintels, setLintels] = useState<Lintel[]>([]);
  const [nextLintelId, setNextLintelId] = useState(1);

  const sf = Math.max(0, Number(sfText) || 0);
  const brick = Math.max(0, Math.floor(Number(brickText) || 0));
  const boomDays = boomLift ? Math.max(0, Math.floor(Number(boomDaysText) || 0)) : 0;

  const pricing = useCompanyPricing(open);
  const overheadRate = companyOverhead(pricing, OVERHEAD_PER_DAY);
  const result = useMemo(
    () =>
      computeTuckPointPricing({
        sf,
        location,
        boomLift,
        boomDays,
        brick,
        lintelSizesFt: lintels.map((l) => Number(l.sizeText) || 0),
      }, pricing),
    [sf, location, boomLift, boomDays, brick, lintels, pricing],
  );

  const lintelCount = lintels.filter((l) => (Number(l.sizeText) || 0) > 0).length;

  const reset = () => {
    setSfText("");
    setLocation("outdoor");
    setBoomLift(false);
    setBoomDaysText("1");
    setBrickText("");
    setLintels([]);
    setNextLintelId(1);
  };

  const addLintel = () => {
    setLintels((prev) => [...prev, { id: nextLintelId, sizeText: "" }]);
    setNextLintelId((n) => n + 1);
  };

  const removeLintel = (id: number) => {
    setLintels((prev) => prev.filter((l) => l.id !== id));
  };

  const updateLintel = (id: number, sizeText: string) => {
    setLintels((prev) => prev.map((l) => (l.id === id ? { ...l, sizeText } : l)));
  };

  // Customer-facing line item description (English, matching the other
  // calculators which always emit an English quote line).
  const buildDescription = () => {
    const parts = [`${sf} LF tuck pointing (${location})`];
    if (boomLift && boomDays > 0) parts.push(`boom lift ${boomDays} ${boomDays === 1 ? "day" : "days"}`);
    if (brick > 0) parts.push(`${brick} brick replacements`);
    if (lintelCount > 0) parts.push(`${lintelCount} ${lintelCount === 1 ? "lintel" : "lintels"}`);
    return parts.join(", ");
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md w-[calc(100vw-2rem)] sm:w-full max-h-[90vh] overflow-y-auto rounded-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-xl">
            <Calculator className="h-5 w-5 text-[#5C1A0B]" />
            {t("quote.tuckPointCalculator")}
          </DialogTitle>
          <DialogDescription>{t("quote.tp.subtitle")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="tp-sf">
              {t("quote.tp.sqft")}
            </label>
            <Input
              id="tp-sf"
              type="number"
              inputMode="decimal"
              min={0}
              step="1"
              placeholder="e.g. 850"
              value={sfText}
              onChange={(e) => setSfText(e.target.value)}
              className="h-12 text-base rounded-xl"
              data-testid="input-tp-sf"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="tp-location">
              {t("quote.tp.location")}
            </label>
            <Select value={location} onValueChange={(v) => setLocation(v as TuckPointLocation)}>
              <SelectTrigger id="tp-location" className="h-12 text-base rounded-xl" data-testid="select-tp-location">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="outdoor" className="text-base py-2.5">
                  {t("quote.tp.outdoor")}
                </SelectItem>
                <SelectItem value="indoor" className="text-base py-2.5">
                  {t("quote.tp.indoor")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="rounded-xl border border-border p-4 space-y-3">
            <label
              htmlFor="tp-boom"
              className="flex items-center justify-between gap-3 cursor-pointer"
            >
              <span className="text-sm font-medium">{t("quote.tp.boomLift")}</span>
              <Switch
                id="tp-boom"
                checked={boomLift}
                onCheckedChange={setBoomLift}
                data-testid="switch-tp-boom"
              />
            </label>
            {boomLift ? (
              <div className="space-y-1.5">
                <label className="text-sm font-medium" htmlFor="tp-boom-days">
                  {t("quote.tp.boomDays")}
                </label>
                <Input
                  id="tp-boom-days"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  step="1"
                  placeholder="1"
                  value={boomDaysText}
                  onChange={(e) => setBoomDaysText(e.target.value)}
                  className="h-12 text-base rounded-xl"
                  data-testid="input-tp-boom-days"
                />
              </div>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-medium" htmlFor="tp-brick">
              {t("quote.tp.brickReplacements")}
            </label>
            <Input
              id="tp-brick"
              type="number"
              inputMode="numeric"
              min={0}
              step="1"
              placeholder="e.g. 12"
              value={brickText}
              onChange={(e) => setBrickText(e.target.value)}
              className="h-12 text-base rounded-xl"
              data-testid="input-tp-brick"
            />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label className="text-sm font-medium">{t("quote.tp.lintels")}</label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="rounded-xl gap-1.5"
                onClick={addLintel}
                data-testid="button-tp-add-lintel"
              >
                <Plus className="h-4 w-4" /> {t("quote.tp.addLintel")}
              </Button>
            </div>
            {lintels.length > 0 ? (
              <div className="space-y-2">
                {lintels.map((l, i) => (
                  <div key={l.id} className="flex items-end gap-2">
                    <div className="flex-1 space-y-1.5">
                      <label className="text-xs font-medium text-muted-foreground" htmlFor={`tp-lintel-${l.id}`}>
                        {t("quote.tp.lintelSizeFt")}
                      </label>
                      <Input
                        id={`tp-lintel-${l.id}`}
                        type="number"
                        inputMode="decimal"
                        min={0}
                        step="0.5"
                        placeholder="e.g. 5"
                        value={l.sizeText}
                        onChange={(e) => updateLintel(l.id, e.target.value)}
                        className="h-12 text-base rounded-xl"
                        data-testid={`input-tp-lintel-${i}`}
                      />
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-12 w-12 rounded-xl text-muted-foreground hover:text-destructive shrink-0"
                      onClick={() => removeLintel(l.id)}
                      aria-label={t("quote.tp.removeLintel")}
                      data-testid={`button-tp-remove-lintel-${i}`}
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          <div className="rounded-2xl bg-[#5C1A0B] text-white p-5 space-y-1">
            <div className="text-xs uppercase tracking-wider text-white/70">
              {t("quote.tp.totalJobPrice")}
            </div>
            <div className="text-4xl font-bold font-display tabular-nums" data-testid="text-tp-total">
              {currency(result.total)}
            </div>
          </div>

          <div className="rounded-xl border border-border bg-background p-4 space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">
                {t("quote.tp.lineLabor", { sf: sf || 0, rate: currency(LABOR_PER_SF) })}
              </span>
              <span className="font-medium tabular-nums">{currency(result.labor)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">
                {t("quote.tp.lineMaterial", { sf: sf || 0, rate: currency(MATERIAL_PER_SF) })}
              </span>
              <span className="font-medium tabular-nums">{currency(result.material)}</span>
            </div>
            {location === "indoor" ? (
              <div className="flex justify-between">
                <span className="text-muted-foreground">
                  {t("quote.tp.lineIndoor", { sf: sf || 0, rate: currency(INDOOR_ADD_PER_SF) })}
                </span>
                <span className="font-medium tabular-nums">{currency(result.indoorAddOn)}</span>
              </div>
            ) : null}
            {boomLift ? (
              <div className="flex justify-between">
                <span className="text-muted-foreground">
                  {t("quote.tp.lineBoomLift", { rate: currency(BOOM_LIFT_PER_DAY), days: boomDays })}
                </span>
                <span className="font-medium tabular-nums">{currency(result.boomLiftCost)}</span>
              </div>
            ) : null}
            {brick > 0 ? (
              <div className="flex justify-between">
                <span className="text-muted-foreground">
                  {t("quote.tp.lineBrick", { count: brick, rate: currency(BRICK_EACH) })}
                </span>
                <span className="font-medium tabular-nums">{currency(result.brickCost)}</span>
              </div>
            ) : null}
            {result.lintelUnits > 0 ? (
              <div className="flex justify-between">
                <span className="text-muted-foreground">
                  {t("quote.tp.lineLintel", {
                    count: result.lintelUnits,
                    rate: currency(LINTEL_BASE),
                    extra: currency(LINTEL_EXTRA_PER_FT),
                  })}
                </span>
                <span className="font-medium tabular-nums">{currency(result.lintelCost)}</span>
              </div>
            ) : null}
            {result.total > 0 ? (
              <>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">
                    {t("quote.tp.lineOverhead", { rate: currency(overheadRate), days: result.days })}
                  </span>
                  <span className="font-medium tabular-nums">{currency(result.overhead)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">
                    {t("quote.tp.lineProfit", { percent: String(Math.round(markupRate(pricing, PROFIT_MARKUP) * 100)) })}
                  </span>
                  <span className="font-medium tabular-nums">{currency(result.markup)}</span>
                </div>
              </>
            ) : null}
          </div>
        </div>

        {onAddToQuote ? (
          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              type="button"
              variant="outline"
              className="rounded-xl"
              onClick={() => onOpenChange(false)}
              data-testid="button-tp-close"
            >
              {t("btn.close")}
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
              data-testid="button-tp-add-to-quote"
            >
              <Plus className="h-4 w-4" /> {t("quote.tp.addToQuote")}
            </Button>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
