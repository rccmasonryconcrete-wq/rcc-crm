import { useState, useRef, useEffect } from "react";
import { useParams } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CheckCircle, AlertCircle, Loader2, Camera, X, Send } from "lucide-react";
import { useT } from "@/lib/i18n";
import { companyLogoUrl } from "@/lib/brand-logo";
import { trackEvent } from "@/lib/analytics";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

const MAX_IMAGE_DIMENSION = 1600;
const IMAGE_QUALITY = 0.8;

function compressImage(file: File): Promise<File> {
  return new Promise((resolve) => {
    if (!file.type.startsWith("image/") || file.type === "image/gif") {
      resolve(file);
      return;
    }
    const timeout = setTimeout(() => resolve(file), 10000);
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      clearTimeout(timeout);
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width <= MAX_IMAGE_DIMENSION && height <= MAX_IMAGE_DIMENSION && file.size < 500_000) {
        resolve(file);
        return;
      }
      if (width > height && width > MAX_IMAGE_DIMENSION) {
        height = Math.round(height * (MAX_IMAGE_DIMENSION / width));
        width = MAX_IMAGE_DIMENSION;
      } else if (height > MAX_IMAGE_DIMENSION) {
        width = Math.round(width * (MAX_IMAGE_DIMENSION / height));
        height = MAX_IMAGE_DIMENSION;
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) { resolve(file); return; }
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (blob) {
            const newName = file.name.replace(/\.(heic|heif|png|webp)$/i, ".jpg");
            resolve(new File([blob], newName, { type: "image/jpeg" }));
          } else {
            resolve(file);
          }
        },
        "image/jpeg",
        IMAGE_QUALITY,
      );
    };
    img.onerror = () => { clearTimeout(timeout); URL.revokeObjectURL(url); resolve(file); };
    img.src = url;
  });
}

const PROJECT_TYPES: { value: string; labelKey: string }[] = [
  { value: "Concrete Driveway", labelKey: "req.pt.concreteDriveway" },
  { value: "Concrete Patio", labelKey: "req.pt.concretePatio" },
  { value: "Concrete Sidewalk", labelKey: "req.pt.concreteSidewalk" },
  { value: "Concrete Slab", labelKey: "req.pt.concreteSlab" },
  { value: "Stamped Concrete", labelKey: "req.pt.stampedConcrete" },
  { value: "Retaining Wall", labelKey: "req.pt.retainingWall" },
  { value: "Block Wall", labelKey: "req.pt.blockWall" },
  { value: "Stone Veneer", labelKey: "req.pt.stoneVeneer" },
  { value: "Brick Work", labelKey: "req.pt.brickWork" },
  { value: "Foundation Repair", labelKey: "req.pt.foundationRepair" },
  { value: "Demolition", labelKey: "req.pt.demolition" },
  { value: "Other", labelKey: "req.pt.other" },
];

// Short badge text for the header circle: the company's first word when it's
// short (e.g. "RCC"), otherwise the initials of up to three words. Mirrors
// the request-info page so both public forms brand identically.
function companyBadge(name: string | null): string {
  const words = (name ?? "").split(/\s+/).filter((w) => /^[a-z0-9]/i.test(w));
  if (words.length === 0) return "";
  if (words[0].length <= 4) return words[0].toUpperCase();
  return words.slice(0, 3).map((w) => w[0]).join("").toUpperCase();
}

export default function Intake() {
  const t = useT();
  const params = useParams<{ companyId: string }>();
  const companyId = params.companyId;

  const [loading, setLoading] = useState(true);
  const [companyName, setCompanyName] = useState<string | null>(null);
  const [look, setLook] = useState<{
    companyId?: number; brandColor?: string | null; onBrandColor?: string; hasLogo?: boolean; headline?: string | null;
    serviceArea?: string | null; services?: string[]; thankYouByEmail?: string; thankYouNoEmail?: string;
  }>({});
  const [status, setStatus] = useState<"ok" | "not_found" | "error">("ok");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [sentWithEmail, setSentWithEmail] = useState(false);

  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [projectType, setProjectType] = useState("");
  const [description, setDescription] = useState("");
  const [photos, setPhotos] = useState<File[]>([]);
  const [preparingPhotos, setPreparingPhotos] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch(`${BASE}/api/intake/${companyId}`);
        if (!res.ok) {
          setStatus("not_found");
          setLoading(false);
          return;
        }
        const data = (await res.json().catch(() => null)) as (typeof look & { companyName?: string }) | null;
        if (data && typeof data.companyName === "string" && data.companyName.trim()) {
          setCompanyName(data.companyName.trim());
        }
        if (data) setLook(data);
        setStatus("ok");
      } catch {
        setStatus("error");
      }
      setLoading(false);
    })();
  }, [companyId]);

  const hasAnyContent =
    !!firstName.trim() || !!lastName.trim() || !!email.trim() || !!phone.trim() ||
    !!address.trim() || !!projectType || !!description.trim() || photos.length > 0;

  const brandStyle = look.brandColor ? { background: look.brandColor, color: look.onBrandColor } : undefined;

  async function addPhotos(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (!files) return;
    const inputEl = photoInputRef.current;
    setSubmitError(null);
    setPreparingPhotos(true);
    try {
      const incoming = Array.from(files);
      const compressed = await Promise.all(incoming.map((f) => compressImage(f)));
      setPhotos((prev) => [...prev, ...compressed].slice(0, 10));
    } catch {
      setSubmitError(t("req.err.photoRead"));
    } finally {
      setPreparingPhotos(false);
      if (inputEl) inputEl.value = "";
    }
  }

  function removePhoto(index: number) {
    setPhotos((prev) => prev.filter((_, i) => i !== index));
  }

  function resetForm() {
    setFirstName("");
    setLastName("");
    setEmail("");
    setPhone("");
    setAddress("");
    setProjectType("");
    setDescription("");
    setPhotos([]);
    setSubmitError(null);
    setSubmitted(false);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!hasAnyContent) {
      setSubmitError(t("intake.minOne"));
      return;
    }
    setSubmitError(null);
    setSubmitting(true);

    try {
      const formData = new FormData();
      formData.append("firstName", firstName.trim());
      formData.append("lastName", lastName.trim());
      formData.append("email", email.trim());
      formData.append("phone", phone.trim());
      formData.append("address", address.trim());
      formData.append("projectType", projectType);
      formData.append("description", description.trim());
      photos.forEach((photo) => formData.append("photos", photo));

      const res = await fetch(`${BASE}/api/intake/${companyId}/submit`, {
        method: "POST",
        body: formData,
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({} as { error?: string }));
        throw new Error(err.error || t("req.err.submitFailed", { status: res.status }));
      }

      trackEvent("customer_form_submitted", { form_type: "intake" });
      setSentWithEmail(!!email.trim());
      setSubmitted(true);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : t("req.err.generic");
      setSubmitError(message);
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-[#f5f3f0] flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-[#5C1A0B]" />
      </div>
    );
  }

  if (status === "not_found") {
    return (
      <div className="min-h-screen bg-[#f5f3f0] flex items-center justify-center p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-8 pb-8 text-center">
            <AlertCircle className="h-12 w-12 text-destructive mx-auto mb-4" />
            <h2 className="text-xl font-bold mb-2">{t("req.notFound.title")}</h2>
            <p className="text-muted-foreground">{t("req.notFound.desc")}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (status === "error") {
    return (
      <div className="min-h-screen bg-[#f5f3f0] flex items-center justify-center p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-8 pb-8 text-center">
            <AlertCircle className="h-12 w-12 text-destructive mx-auto mb-4" />
            <h2 className="text-xl font-bold mb-2">{t("req.error.title")}</h2>
            <p className="text-muted-foreground">{t("req.error.desc")}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (submitted) {
    return (
      <div className="min-h-screen bg-[#f5f3f0] flex items-center justify-center p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-8 pb-8 text-center">
            <CheckCircle className="h-12 w-12 text-green-600 mx-auto mb-4" />
            <h2 className="text-xl font-bold mb-2">{t("req.thanks.title")}</h2>
            <p className="text-muted-foreground mb-6 whitespace-pre-line">
              {(sentWithEmail ? look.thankYouByEmail : look.thankYouNoEmail) ?? t("intake.thanks.desc")}
            </p>
            <Button
              type="button"
              variant="outline"
              onClick={resetForm}
              data-testid="button-submit-another"
            >
              {t("intake.submitAnother")}
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#f5f3f0] py-8 px-4">
      <div className="max-w-lg mx-auto">
        <div className="text-center mb-6">
          {look.hasLogo && look.companyId ? (
            <img src={companyLogoUrl(look.companyId)} alt={companyName ?? ""} className="mx-auto mb-4 h-20 max-w-[240px] object-contain" />
          ) : (
            <div className="inline-flex items-center justify-center w-16 h-16 bg-[#5C1A0B] rounded-2xl mb-4" style={brandStyle}>
              <span className="text-white font-bold text-xl" style={brandStyle && { color: brandStyle.color }} data-testid="text-company-badge">{companyBadge(companyName)}</span>
            </div>
          )}
          <h1 className="text-2xl font-bold text-gray-900">{look.headline || t("intake.heading")}</h1>
          <p className="text-gray-600 mt-1">{t("intake.subtitle")}</p>
          {look.serviceArea && <p className="text-gray-600 mt-1">{look.serviceArea}</p>}
        </div>

        <Card>
          <CardContent className="pt-6">
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <Label htmlFor="firstName">{t("form.firstName")}</Label>
                  <Input
                    id="firstName"
                    value={firstName}
                    onChange={(e) => setFirstName(e.target.value)}
                    className="mt-1"
                    data-testid="input-first-name"
                  />
                </div>
                <div>
                  <Label htmlFor="lastName">{t("form.lastName")}</Label>
                  <Input
                    id="lastName"
                    value={lastName}
                    onChange={(e) => setLastName(e.target.value)}
                    className="mt-1"
                    data-testid="input-last-name"
                  />
                </div>
              </div>

              <div>
                <Label htmlFor="email">{t("common.email")}</Label>
                <Input
                  id="email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="mt-1"
                  placeholder={t("req.emailPlaceholder")}
                  data-testid="input-email"
                />
                <p className="mt-1 text-xs text-muted-foreground">
                  {hasAnyContent && !email.trim() ? t("intake.emailMissing") : t("intake.emailHint")}
                </p>
              </div>

              <div>
                <Label htmlFor="phone">{t("common.phone")}</Label>
                <Input
                  id="phone"
                  type="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  className="mt-1"
                  placeholder={t("req.phonePlaceholder")}
                  data-testid="input-phone"
                />
              </div>

              <div>
                <Label htmlFor="address">{t("req.projectAddress")}</Label>
                <Input
                  id="address"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  className="mt-1"
                  placeholder={t("req.addressPlaceholder")}
                  data-testid="input-address"
                />
              </div>

              <div>
                <Label>{t("req.typeOfWork")}</Label>
                <Select value={projectType} onValueChange={setProjectType}>
                  <SelectTrigger className="mt-1">
                    <SelectValue placeholder={t("req.selectProjectType")} />
                  </SelectTrigger>
                  <SelectContent>
                    {look.services?.length
                      ? look.services.map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)
                      : PROJECT_TYPES.map((type) => (
                          <SelectItem key={type.value} value={type.value}>{t(type.labelKey)}</SelectItem>
                        ))}
                  </SelectContent>
                </Select>
              </div>

              <div>
                <Label htmlFor="description">{t("req.projectDescription")}</Label>
                <Textarea
                  id="description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="mt-1 min-h-[100px]"
                  placeholder={t("req.descriptionPlaceholder")}
                  data-testid="input-description"
                />
              </div>

              <div>
                <Label>{t("req.photosLabel")}</Label>
                <input
                  ref={photoInputRef}
                  type="file"
                  className="hidden"
                  accept="image/*"
                  multiple
                  onChange={addPhotos}
                />
                {photos.length > 0 && (
                  <div className="mt-2 grid grid-cols-3 gap-2">
                    {photos.map((photo, idx) => (
                      <div key={idx} className="relative group">
                        <img
                          src={URL.createObjectURL(photo)}
                          alt=""
                          className="w-full h-20 object-cover rounded-lg border"
                        />
                        <button
                          type="button"
                          onClick={() => removePhoto(idx)}
                          className="absolute top-1 right-1 bg-black/60 text-white rounded-full p-0.5 opacity-0 group-hover:opacity-100 transition-opacity"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {photos.length < 10 && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={preparingPhotos}
                    className="w-full mt-2 h-12 border-dashed"
                    onClick={() => photoInputRef.current?.click()}
                  >
                    {preparingPhotos ? (
                      <><Loader2 className="h-4 w-4 mr-2 animate-spin" /> {t("req.preparingPhotos")}</>
                    ) : (
                      <><Camera className="h-4 w-4 mr-2" /> {photos.length > 0 ? t("req.addMorePhotos") : t("req.addPhotos")}</>
                    )}
                  </Button>
                )}
              </div>

              {submitError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800"
                  data-testid="text-submit-error"
                >
                  <AlertCircle className="h-4 w-4 mt-0.5 flex-shrink-0" />
                  <span>{submitError}</span>
                </div>
              )}

              <Button
                type="submit"
                disabled={submitting || preparingPhotos || !hasAnyContent}
                className="w-full h-12 bg-[#5C1A0B] hover:bg-[#5C1A0B]/90 text-white text-base"
                style={brandStyle}
                data-testid="button-submit-intake"
              >
                {submitting ? (
                  <><Loader2 className="mr-2 h-5 w-5 animate-spin" /> {t("common.submitting")}</>
                ) : (
                  <><Send className="mr-2 h-5 w-5" /> {t("req.submit")}</>
                )}
              </Button>
            </form>
          </CardContent>
        </Card>

        <p className="text-center text-xs text-gray-400 mt-6">
          {t("req.footer", { company: companyName ?? "" })}
        </p>
      </div>
    </div>
  );
}
