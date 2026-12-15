import { useState, useRef, useEffect, useCallback } from "react";
import { useParams } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { CheckCircle, AlertCircle, Loader2, PenLine, FileText, Eraser, ExternalLink, X, ImageIcon, Mail } from "lucide-react";
import { useT, useLocaleFormatters, getCurrentLocale, translate } from "@/lib/i18n";
import { trackEvent } from "@/lib/analytics";
import { formatCustomerTerm, customerTermsForLocale, type CustomerTermsSnapshot } from "@workspace/customer-terms";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface InvoiceDocumentDisplay {
  invoiceNumber: string;
  invoiceTitle: string;
  attachmentName: string;
  attachmentUrl?: string;
  alreadySigned: boolean;
  signedAt?: string;
  signerName?: string;
}

interface QuotePhoto {
  driveFileId: string;
  fileName: string;
  mimeType?: string;
  uploadedAt: string;
  source: "request-info" | "admin";
  caption?: string;
}

interface EstimateDocumentDisplay {
  customerTerms?: CustomerTermsSnapshot | null;
  estimateNumber: string;
  estimateTitle: string;
  total: string | number;
  scopeOfWork: string;
  lineItems: { description: string; quantity?: number; unitPrice?: number; total?: number }[];
  clientName?: string;
  clientEmail?: string;
  clientPhone?: string;
  clientAddress?: string;
  projectType?: string;
  additionalNotes?: string;
  deposits?: Record<string, unknown>;
  quoteDate?: string;
  alreadySigned: boolean;
  signedAt?: string;
  signerName?: string;
  photos?: QuotePhoto[];
}

type DocumentDisplay = InvoiceDocumentDisplay | EstimateDocumentDisplay;

interface SigningDoc {
  status: "pending" | "signed";
  documentType: "invoice_attachment" | "estimate";
  documentId: number;
  attachmentIndex: number | null;
  documentName: string | null;
  client: {
    firstName: string;
    lastName: string;
    company?: string | null;
  };
  // White-label: name of the company that owns the underlying quote/invoice.
  companyName?: string | null;
  documentDisplay: DocumentDisplay;
}

async function apiFetch(path: string, options?: RequestInit) {
  const res = await fetch(`${BASE}/api${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error((err as { error?: string }).error || translate("sign.err.requestFailed"));
  }
  return res.json();
}

function formatCurrency(val: string | number) {
  return new Intl.NumberFormat(getCurrentLocale(), { style: "currency", currency: "USD" }).format(Number(val));
}

// Render a typed-out signature into a PNG data URL so it is stored in the
// same format as a drawn signature. Every consumer (the SignaturePad <img>,
// the view-quote display, and the server-side PDF) expects an image data URL;
// storing the raw typed string instead produced a broken-image icon.
function typedSignatureToDataUrl(text: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = 600;
  canvas.height = 180;
  const ctx = canvas.getContext("2d");
  if (!ctx) return text;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#1a1a1a";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  let fontSize = 64;
  const setFont = () => {
    ctx.font = `italic ${fontSize}px "Brush Script MT", "Segoe Script", cursive, serif`;
  };
  setFont();
  while (fontSize > 20 && ctx.measureText(text).width > canvas.width - 48) {
    fontSize -= 4;
    setFont();
  }
  ctx.fillText(text, canvas.width / 2, canvas.height / 2);
  return canvas.toDataURL("image/png");
}

function SigningPhotos({ photos, token }: { photos: QuotePhoto[]; token: string }) {
  const t = useT();
  const [active, setActive] = useState<QuotePhoto | null>(null);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground uppercase tracking-wide">
        <ImageIcon className="h-3.5 w-3.5" /> {t("sign.projectPhotos")} ({photos.length})
      </div>
      <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
        {photos.map((p) => (
          <div key={p.driveFileId} className="space-y-1">
            <button
              type="button"
              onClick={() => setActive(p)}
              className="relative aspect-square w-full rounded-lg overflow-hidden border border-border/60 bg-muted/30 hover:opacity-90 transition-opacity"
            >
              <img
                src={`${BASE}/api/drive/files/${p.driveFileId}?signingToken=${encodeURIComponent(token)}`}
                alt={p.caption || p.fileName}
                className="h-full w-full object-cover"
                loading="lazy"
              />
            </button>
            {p.caption && (
              <p className="text-[11px] leading-tight text-muted-foreground px-0.5 line-clamp-3">
                {p.caption}
              </p>
            )}
          </div>
        ))}
      </div>
      {active && (
        <div
          className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4"
          onClick={() => setActive(null)}
        >
          <div className="flex flex-col items-center gap-3 max-h-full max-w-full" onClick={(e) => e.stopPropagation()}>
            <img
              src={`${BASE}/api/drive/files/${active.driveFileId}?signingToken=${encodeURIComponent(token)}`}
              alt={active.caption || active.fileName}
              className="max-h-[80vh] max-w-full object-contain rounded-lg"
            />
            {active.caption && (
              <p className="text-sm text-white/90 text-center max-w-2xl px-4">{active.caption}</p>
            )}
          </div>
          <button
            type="button"
            onClick={() => setActive(null)}
            className="absolute top-4 right-4 bg-white/20 hover:bg-white/40 text-white rounded-full p-2"
            aria-label={t("btn.close")}
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      )}
    </div>
  );
}

function DocumentPreview({ doc, token }: { doc: SigningDoc; token: string }) {
  const t = useT();
  const { formatDate } = useLocaleFormatters();
  const { documentType, documentDisplay } = doc;

  if (documentType === "invoice_attachment") {
    const d = documentDisplay as InvoiceDocumentDisplay;
    return (
      <Card className="border-border/50">
        <CardContent className="pt-5 pb-5 space-y-3">
          <div className="flex items-start gap-3">
            <FileText className="h-5 w-5 text-muted-foreground mt-0.5 shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="font-semibold">{d.attachmentName || doc.documentName || t("sign.document")}</p>
              <p className="text-sm text-muted-foreground">
                {t("sign.invoiceLine", { number: d.invoiceNumber, title: d.invoiceTitle })}
              </p>
            </div>
            <Badge variant="outline" className={`text-xs shrink-0 ${d.alreadySigned ? "bg-green-50 text-green-700 border-green-300" : "bg-amber-50 text-amber-700 border-amber-300"}`}>
              {d.alreadySigned ? t("sign.alreadySigned") : t("sign.awaitingSignature")}
            </Badge>
          </div>
          <div className="pt-1">
            <a
              href={`${BASE}/api/signing/${token}/document`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-sm text-primary hover:underline font-medium"
            >
              <ExternalLink className="h-3.5 w-3.5" /> {t("sign.viewDocument")}
            </a>
            <p className="text-xs text-muted-foreground mt-1">{t("sign.reviewBeforeSigning")}</p>
          </div>
        </CardContent>
      </Card>
    );
  }

  const d = documentDisplay as EstimateDocumentDisplay;
  const total = Number(d.total) || 0;
  const deposits = d.deposits || {};
  const retainedTerms = customerTermsForLocale(d.customerTerms, getCurrentLocale());
  return (
    <Card className="border-border/50">
      <CardContent className="pt-5 pb-5 space-y-5">
        <div className="flex items-start gap-3">
          <FileText className="h-5 w-5 text-muted-foreground mt-0.5 shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="font-semibold">{d.estimateTitle || doc.documentName || t("sign.estimate")}</p>
            <p className="text-sm text-muted-foreground">
              {t("sign.estimateLine", { number: d.estimateNumber, total: formatCurrency(total) })}
            </p>
          </div>
          <Badge variant="outline" className={`text-xs shrink-0 ${d.alreadySigned ? "bg-green-50 text-green-700 border-green-300" : "bg-amber-50 text-amber-700 border-amber-300"}`}>
            {d.alreadySigned ? t("sign.alreadySigned") : t("sign.awaitingSignature")}
          </Badge>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
          {d.clientName && <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs uppercase tracking-wide text-muted-foreground mb-1">{t("sign.client")}</p><p className="font-medium">{d.clientName}</p></div>}
          {d.projectType && <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs uppercase tracking-wide text-muted-foreground mb-1">{t("sign.projectType")}</p><p className="font-medium">{d.projectType}</p></div>}
          {d.clientEmail && <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs uppercase tracking-wide text-muted-foreground mb-1">{t("common.email")}</p><p className="font-medium break-words">{d.clientEmail}</p></div>}
          {d.clientPhone && <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs uppercase tracking-wide text-muted-foreground mb-1">{t("common.phone")}</p><p className="font-medium">{d.clientPhone}</p></div>}
          {d.clientAddress && <div className="rounded-lg bg-muted/40 p-3 md:col-span-2"><p className="text-xs uppercase tracking-wide text-muted-foreground mb-1">{t("common.address")}</p><p className="font-medium">{d.clientAddress}</p></div>}
          {d.quoteDate && <div className="rounded-lg bg-muted/40 p-3"><p className="text-xs uppercase tracking-wide text-muted-foreground mb-1">{t("sign.quoteDate")}</p><p className="font-medium">{formatDate(d.quoteDate)}</p></div>}
        </div>

        {d.scopeOfWork && (
          <div className="bg-muted/40 rounded-lg p-4">
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mb-2">{t("sign.scopeOfWork")}</p>
            <p className="text-sm text-foreground whitespace-pre-wrap leading-relaxed">{d.scopeOfWork}</p>
          </div>
        )}

        {Array.isArray(d.lineItems) && d.lineItems.length > 0 && (
          <div className="rounded-lg border border-border/60 overflow-hidden">
            <div className="px-4 py-2 bg-muted/30 text-xs uppercase tracking-wide text-muted-foreground font-medium">{t("sign.pricing")}</div>
            <div className="divide-y divide-border/60">
              {d.lineItems.map((item, index) => (
                <div key={index} className="flex items-center justify-between px-4 py-3 text-sm">
                  <span className="pr-3">{item.description}</span>
                  <span className="font-medium shrink-0">{formatCurrency(item.total ?? item.unitPrice ?? 0)}</span>
                </div>
              ))}
              <div className="flex items-center justify-between px-4 py-3 bg-muted/20 font-semibold">
                <span>{t("form.total")}</span>
                <span>{formatCurrency(total)}</span>
              </div>
            </div>
          </div>
        )}

        {Object.keys(deposits).length > 0 && (
          <div className="rounded-lg border border-border/60 overflow-hidden">
            <div className="px-4 py-2 bg-muted/30 text-xs uppercase tracking-wide text-muted-foreground font-medium">{t("sign.deposits")}</div>
            <div className="divide-y divide-border/60 text-sm">
              {Object.entries(deposits).map(([key, value]) => (
                <div key={key} className="flex items-center justify-between px-4 py-3">
                  <span className="capitalize">{key.replace(/([A-Z])/g, " $1")}</span>
                  <span className="font-medium">{String(value)}%</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {d.additionalNotes && (
          <div className="bg-muted/40 rounded-lg p-4">
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mb-2">{t("sign.additionalNotes")}</p>
            <p className="text-sm text-foreground whitespace-pre-wrap leading-relaxed">{d.additionalNotes}</p>
          </div>
        )}

        {Array.isArray(d.photos) && d.photos.length > 0 && (
          <>
            <div className="print:hidden">
              <SigningPhotos photos={d.photos} token={token} />
            </div>
            <div className="hidden print:block">
              <div className="quote-page quote-page-photos">
                <div className="p-10">
                  <h3 className="text-lg font-bold uppercase tracking-wider border-b-2 border-[#5C1A0B] pb-2 mb-5">
                    {t("sign.projectPhotos")}
                  </h3>
                  <div className="grid grid-cols-2 gap-4">
                    {d.photos.map((p) => (
                      <div
                        key={p.driveFileId}
                        className="quote-photo-item rounded-lg border border-gray-200 overflow-hidden bg-gray-50"
                      >
                        <img
                          src={`${BASE}/api/drive/files/${p.driveFileId}?signingToken=${encodeURIComponent(token)}`}
                          alt={p.fileName}
                          className="block w-full h-auto object-contain"
                          style={{ maxHeight: "3.2in" }}
                          loading="lazy"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {retainedTerms && (
          <section className="space-y-4 text-sm leading-relaxed" data-testid="retained-customer-terms">
            <h3 className="font-semibold">{t("vq.termsTitle")}</h3>
            {[...retainedTerms.payment.slice(3), ...retainedTerms.legal,
              retainedTerms.waterproofing, retainedTerms.damages].map((term, i) => (
              <p key={i}>{formatCustomerTerm(term, retainedTerms.companyName)}</p>
            ))}
          </section>
        )}
        <p className="text-xs text-muted-foreground">
          {t("sign.reviewFullQuote")}
        </p>
      </CardContent>
    </Card>
  );
}

export default function SignDocument() {
  const t = useT();
  const { token } = useParams<{ token: string }>();

  const [doc, setDoc] = useState<SigningDoc | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [signed, setSigned] = useState(false);

  const [signerName, setSignerName] = useState("");
  const [submittedName, setSubmittedName] = useState<string | null>(null);
  const [mode, setMode] = useState<"draw" | "type">("draw");
  const [typedSig, setTypedSig] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [isDrawing, setIsDrawing] = useState(false);
  const [hasDrawn, setHasDrawn] = useState(false);

  useEffect(() => {
    if (!token) return;
    apiFetch(`/signing/${token}`)
      .then((data: SigningDoc) => {
        setDoc(data);
        if (data.status === "signed") setSigned(true);
        // Prefer the name written on the quote itself; the linked CRM client
        // record can be a different person (e.g. shared email addresses).
        const quoteClientName =
          data.documentType === "estimate"
            ? (data.documentDisplay as EstimateDocumentDisplay).clientName?.trim()
            : undefined;
        setSignerName(quoteClientName || `${data.client.firstName} ${data.client.lastName}`);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [token]);

  useEffect(() => {
    if (mode === "draw") {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      canvas.width = 600;
      canvas.height = 180;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = "#1a1a1a";
      ctx.lineWidth = 2.5;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      setHasDrawn(false);
    }
  }, [mode]);

  const getCoords = useCallback((e: React.TouchEvent | React.MouseEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    if ("touches" in e) {
      const touch = e.touches[0];
      return {
        x: (touch.clientX - rect.left) * scaleX,
        y: (touch.clientY - rect.top) * scaleY,
      };
    }
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  }, []);

  const startDrawing = (e: React.TouchEvent | React.MouseEvent) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!ctx) return;
    const { x, y } = getCoords(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
    setIsDrawing(true);
    setHasDrawn(true);
  };

  const draw = (e: React.TouchEvent | React.MouseEvent) => {
    e.preventDefault();
    if (!isDrawing) return;
    const ctx = canvasRef.current?.getContext("2d");
    if (!ctx) return;
    const { x, y } = getCoords(e);
    ctx.lineTo(x, y);
    ctx.stroke();
  };

  const stopDrawing = () => setIsDrawing(false);

  const clearCanvas = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!ctx || !canvas) return;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#1a1a1a";
    ctx.lineWidth = 2.5;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    setHasDrawn(false);
  };

  async function handleSubmit() {
    if (!token || !doc) return;
    setSubmitError(null);

    let signatureData: string;
    if (mode === "draw") {
      if (!hasDrawn) {
        setSubmitError(t("sign.err.drawFirst"));
        return;
      }
      signatureData = canvasRef.current?.toDataURL("image/png") || "";
    } else {
      const typed = typedSig.trim();
      if (!typed) {
        setSubmitError(t("sign.err.typeFirst"));
        return;
      }
      signatureData = typedSignatureToDataUrl(typed);
    }

    if (!signerName.trim()) {
      setSubmitError(t("sign.err.nameRequired"));
      return;
    }

    setSubmitting(true);
    try {
      await apiFetch(`/signing/${token}/submit`, {
        method: "POST",
        body: JSON.stringify({ signatureData, signerName: signerName.trim() }),
      });
      if (doc.documentType === "estimate") {
        trackEvent("quote_signed", { signature_method: mode });
      } else {
        trackEvent("document_signed", {
          document_type: doc.documentType,
          signature_method: mode,
        });
      }
      setSubmittedName(signerName.trim());
      setSigned(true);
    } catch (e: unknown) {
      setSubmitError(e instanceof Error ? e.message : t("sign.err.submitFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (error || !doc) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background px-4">
        <div className="text-center max-w-sm">
          <AlertCircle className="h-12 w-12 text-destructive mx-auto mb-4" />
          <h1 className="text-2xl font-bold mb-2">{t("sign.linkNotFound")}</h1>
          <p className="text-muted-foreground">{error || t("sign.linkInvalid")}</p>
        </div>
      </div>
    );
  }

  if (signed) {
    // Thank the person who actually signed: the name they typed just now,
    // then the recorded signer name, then the name on the quote, and only
    // as a last resort the linked CRM client record (which can be a
    // different person when clients share an email address).
    const display = doc.documentDisplay as { signerName?: string; clientName?: string };
    const thanksName =
      (submittedName ||
        display.signerName?.trim() ||
        display.clientName?.trim() ||
        doc.client.firstName).split(/\s+/)[0];
    return (
      <div className="min-h-screen flex items-center justify-center bg-background px-4">
        <div className="text-center max-w-sm">
          <CheckCircle className="h-16 w-16 text-green-500 mx-auto mb-5" />
          <h1 className="text-2xl font-bold mb-2">{t("sign.signed.title")}</h1>
          <p className="text-muted-foreground mb-6">
            {t("sign.signed.desc", { name: thanksName })}
          </p>
          <div className="bg-muted/40 rounded-xl p-4 text-left">
            <p className="text-xs text-muted-foreground uppercase font-medium mb-1">{t("sign.document")}</p>
            <p className="font-medium">{doc.documentName || t("sign.document")}</p>
          </div>
          {doc.documentType === "estimate" && (
          <div className="bg-primary/5 border border-primary/20 rounded-xl p-4 text-left mt-4 flex gap-3" data-testid="note-email-next-steps">
            <Mail className="h-5 w-5 text-primary shrink-0 mt-0.5" />
            <div>
              <p className="font-medium text-sm">{t("sign.signed.emailNote.title")}</p>
              <p className="text-sm text-muted-foreground mt-1">{t("sign.signed.emailNote.body")}</p>
            </div>
          </div>
          )}
          <p className="text-xs text-muted-foreground mt-6">{t("sign.mayClose")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border/40 bg-card/50 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-2xl mx-auto px-4 h-16 flex items-center justify-between">
          {doc.companyName ? (
            <span className="font-display font-bold text-lg truncate">{doc.companyName}</span>
          ) : (
            <img
              src={`${import.meta.env.BASE_URL.replace(/\/$/, "")}/api/branding/logo`}
              alt={t("common.logoAlt")}
              className="h-10 w-auto object-contain"
            />
          )}
          <div className="text-sm text-muted-foreground">
            {doc.client.firstName} {doc.client.lastName}
            {doc.client.company && <span className="text-foreground font-medium"> · {doc.client.company}</span>}
          </div>
        </div>
      </header>

      <main className="max-w-2xl mx-auto px-4 py-8 space-y-6">
        <div className="print:hidden">
          <h1 className="text-2xl font-display font-bold">{t("sign.title")}</h1>
          <p className="text-muted-foreground mt-1 text-sm">{t("sign.subtitle")}</p>
        </div>

        <DocumentPreview doc={doc} token={token ?? ""} />

        <Card className="print:hidden">
          <CardHeader className="pb-4">
            <CardTitle className="text-lg flex items-center gap-2">
              <PenLine className="h-5 w-5" /> {t("sign.yourSignature")}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-5">
            <div>
              <Label>{t("common.fullName")}</Label>
              <Input
                value={signerName}
                onChange={(e) => setSignerName(e.target.value)}
                placeholder={t("sign.fullNamePlaceholder")}
                className="mt-1"
              />
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setMode("draw")}
                className={`flex-1 py-2 px-3 rounded-lg border text-sm font-medium transition-all ${mode === "draw" ? "bg-primary text-primary-foreground border-primary" : "border-border hover:border-primary/50 bg-background"}`}
              >
                {t("sign.drawSignature")}
              </button>
              <button
                type="button"
                onClick={() => setMode("type")}
                className={`flex-1 py-2 px-3 rounded-lg border text-sm font-medium transition-all ${mode === "type" ? "bg-primary text-primary-foreground border-primary" : "border-border hover:border-primary/50 bg-background"}`}
              >
                {t("sign.typeSignature")}
              </button>
            </div>

            {mode === "draw" ? (
              <div className="space-y-2">
                <div className="relative border-2 border-dashed border-gray-300 rounded-xl overflow-hidden bg-white">
                  <canvas
                    ref={canvasRef}
                    className="w-full touch-none cursor-crosshair"
                    style={{ height: "150px" }}
                    onMouseDown={startDrawing}
                    onMouseMove={draw}
                    onMouseUp={stopDrawing}
                    onMouseLeave={stopDrawing}
                    onTouchStart={startDrawing}
                    onTouchMove={draw}
                    onTouchEnd={stopDrawing}
                  />
                  {!hasDrawn && (
                    <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                      <p className="text-gray-300 text-sm">{t("sign.drawHere")}</p>
                    </div>
                  )}
                </div>
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={clearCanvas}
                    disabled={!hasDrawn}
                    className="text-xs text-muted-foreground hover:text-destructive"
                  >
                    <Eraser className="h-3.5 w-3.5 mr-1" /> {t("sign.clear")}
                  </Button>
                </div>
              </div>
            ) : (
              <div>
                <Input
                  className="font-serif text-2xl h-16 text-center"
                  placeholder={t("sign.typePlaceholder")}
                  value={typedSig}
                  onChange={(e) => setTypedSig(e.target.value)}
                />
              </div>
            )}

            <p className="text-xs text-muted-foreground bg-muted/40 rounded-lg p-3">
              {t("sign.legalNotice")}
            </p>

            {submitError && (
              <div className="flex items-start gap-2 p-3 rounded-lg bg-destructive/10 text-destructive text-sm">
                <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
                {submitError}
              </div>
            )}

            <Button
              onClick={handleSubmit}
              disabled={submitting || (!hasDrawn && mode === "draw") || (!typedSig.trim() && mode === "type")}
              className="w-full h-12 text-base"
            >
              {submitting ? <Loader2 className="h-5 w-5 animate-spin mr-2" /> : <CheckCircle className="h-5 w-5 mr-2" />}
              {t("sign.submit")}
            </Button>
          </CardContent>
        </Card>
      </main>

      <footer className="border-t border-border/40 mt-10 print:hidden">
        <div className="max-w-2xl mx-auto px-4 py-4 text-center text-xs text-muted-foreground">
          {t("sign.poweredBy")} <span className="font-semibold text-foreground">{t("common.logoAlt")}</span>
        </div>
      </footer>
    </div>
  );
}
