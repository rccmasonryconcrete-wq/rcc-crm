import { useState, useRef, useEffect, useCallback } from "react";
import { useParams } from "wouter";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  CheckCircle,
  AlertCircle,
  Loader2,
  UploadCloud,
  FileText,
  ImageIcon,
  MapPin,
  CalendarDays,
  ClipboardCheck,
  Download,
  FolderOpen,
} from "lucide-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

interface ProjectInfo {
  title: string | null;
  status: string | null;
  startDate: string | null;
  address: string | null;
  permitAppSubmitted: boolean;
  permitApproved: boolean;
}

interface ProjectDocument {
  id: number;
  fileName: string;
  fileType: string | null;
  category: string;
  createdAt: string | null;
}

interface PlatUploadInfo {
  clientFirstName: string | null;
  estimateNumber: string | null;
  companyName?: string | null;
  project?: ProjectInfo | null;
  documents?: ProjectDocument[];
}

interface UploadedFile {
  name: string;
  isImage: boolean;
}

// Plain-language labels for the customer — no CRM jargon.
const STATUS_LABELS: Record<string, string> = {
  pending: "Getting ready",
  scheduled: "Scheduled",
  in_progress: "In progress",
  active: "In progress",
  completed: "Completed",
};

const CATEGORY_LABELS: Record<string, string> = {
  "signed-quote": "Signed quote",
  permit: "Permit",
  "plat-of-survey": "Plat of survey",
  survey: "Survey",
  drawing: "Drawing",
  "spec-sheet": "Spec sheet",
  contract: "Contract",
};

function formatDate(iso: string | null): string | null {
  if (!iso) return null;
  // start_date is a plain YYYY-MM-DD string — parse as local, not UTC.
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  const d = m
    ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    : new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

// Public, token-gated customer project page: key project facts, the
// customer-shareable slice of the job folder, and the plat-of-survey
// uploader. Lives outside the CRM — the API never sends pricing here.
export default function PlatUpload() {
  const { token } = useParams<{ token: string }>();
  const [info, setInfo] = useState<PlatUploadInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [invalid, setInvalid] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploaded, setUploaded] = useState<UploadedFile[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const fetchInfo = useCallback(async (): Promise<boolean> => {
    try {
      const res = await fetch(`${BASE}/api/plat-upload/${token}`);
      if (!res.ok) return false;
      setInfo((await res.json()) as PlatUploadInfo);
      return true;
    } catch {
      return false;
    }
  }, [token]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const ok = await fetchInfo();
      if (!cancelled) {
        if (!ok) setInvalid(true);
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fetchInfo]);

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setError(null);
    setUploading(true);
    try {
      for (const file of Array.from(files)) {
        const form = new FormData();
        form.append("file", file);
        const res = await fetch(`${BASE}/api/plat-upload/${token}/upload`, {
          method: "POST",
          body: form,
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(err.error || "Upload failed. Please try again.");
        }
        setUploaded((prev) => [
          ...prev,
          { name: file.name, isImage: file.type.startsWith("image/") },
        ]);
      }
      // Refresh the document list so the new plat shows up under
      // "Your project documents" right away.
      void fetchInfo();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed. Please try again.");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const project = info?.project ?? null;
  const documents = info?.documents ?? [];
  const startDate = formatDate(project?.startDate ?? null);
  const statusLabel = project?.status
    ? STATUS_LABELS[project.status] ?? project.status
    : null;

  return (
    <div className="min-h-screen bg-[#f5f5f4] flex flex-col">
      <header className="bg-[#5C1A0B] text-white px-6 py-5">
        <h1 className="text-lg font-bold">{info?.companyName || "\u00A0"}</h1>
        <p className="text-sm text-white/85">Your Project</p>
      </header>

      <main className="flex-1 flex items-start justify-center px-4 py-8">
        <div className="w-full max-w-md">
          {loading ? (
            <div className="flex justify-center py-16">
              <Loader2 className="h-8 w-8 animate-spin text-[#5C1A0B]" />
            </div>
          ) : invalid ? (
            <Card>
              <CardContent className="pt-6 text-center space-y-3">
                <AlertCircle className="h-10 w-10 text-destructive mx-auto" />
                <h2 className="text-lg font-semibold">Link not found</h2>
                <p className="text-sm text-muted-foreground">
                  This link is invalid or has expired. If you believe this is a
                  mistake, please reply to the email you received and we'll
                  send you a new link.
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              <Card>
                <CardContent className="pt-6 space-y-4">
                  <div>
                    <h2 className="text-lg font-semibold" data-testid="text-project-greeting">
                      {info?.clientFirstName
                        ? `Hi ${info.clientFirstName}, here's your project`
                        : "Your project"}
                    </h2>
                    {info?.estimateNumber && (
                      <p className="text-sm text-muted-foreground mt-1">
                        Quote #{info.estimateNumber}
                      </p>
                    )}
                  </div>

                  {project ? (
                    <div className="space-y-3 text-sm" data-testid="section-project-info">
                      {project.address && (
                        <div className="flex items-start gap-2">
                          <MapPin className="h-4 w-4 mt-0.5 shrink-0 text-[#5C1A0B]" />
                          <span>{project.address}</span>
                        </div>
                      )}
                      <div className="flex items-start gap-2">
                        <CalendarDays className="h-4 w-4 mt-0.5 shrink-0 text-[#5C1A0B]" />
                        <span>
                          {startDate ? (
                            <>Scheduled to start <strong>{startDate}</strong></>
                          ) : (
                            "Start date coming soon — we'll be in touch"
                          )}
                        </span>
                      </div>
                      {statusLabel && (
                        <div className="flex items-start gap-2">
                          <ClipboardCheck className="h-4 w-4 mt-0.5 shrink-0 text-[#5C1A0B]" />
                          <span>
                            Status: <strong>{statusLabel}</strong>
                          </span>
                        </div>
                      )}
                      <div className="rounded-lg bg-muted/50 p-3 space-y-1.5">
                        <p className="font-medium">Permit progress</p>
                        <p className="flex items-center gap-2 text-muted-foreground">
                          {project.permitAppSubmitted ? (
                            <CheckCircle className="h-4 w-4 text-emerald-600 shrink-0" />
                          ) : (
                            <Loader2 className="h-4 w-4 shrink-0" />
                          )}
                          Permit application{" "}
                          {project.permitAppSubmitted ? "submitted" : "being prepared"}
                        </p>
                        <p className="flex items-center gap-2 text-muted-foreground">
                          {project.permitApproved ? (
                            <CheckCircle className="h-4 w-4 text-emerald-600 shrink-0" />
                          ) : (
                            <Loader2 className="h-4 w-4 shrink-0" />
                          )}
                          Permit {project.permitApproved ? "approved" : "approval pending"}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      We're setting up your project folder — details will
                      appear here soon.
                    </p>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardContent className="pt-6 space-y-4">
                  <div>
                    <h3 className="font-semibold">Upload your plat of survey</h3>
                    <p className="text-sm text-muted-foreground mt-1">
                      Your project requires a permit, and the village needs a
                      copy of your plat of survey. A clear photo or a PDF scan
                      works — you can upload more than one file.
                    </p>
                  </div>

                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*,.pdf,application/pdf"
                    multiple
                    className="hidden"
                    onChange={(e) => handleFiles(e.target.files)}
                    data-testid="input-plat-file"
                  />
                  <Button
                    className="w-full h-14 text-base bg-[#5C1A0B] hover:bg-[#4a1509]"
                    disabled={uploading}
                    onClick={() => fileInputRef.current?.click()}
                    data-testid="button-upload-plat"
                  >
                    {uploading ? (
                      <>
                        <Loader2 className="h-5 w-5 mr-2 animate-spin" /> Uploading…
                      </>
                    ) : (
                      <>
                        <UploadCloud className="h-5 w-5 mr-2" />
                        {uploaded.length > 0 ? "Upload another file" : "Choose a photo or PDF"}
                      </>
                    )}
                  </Button>

                  {error && (
                    <div
                      className="flex items-start gap-2 text-sm text-destructive bg-destructive/10 rounded-lg p-3"
                      data-testid="text-plat-upload-error"
                    >
                      <AlertCircle className="h-4 w-4 mt-0.5 shrink-0" />
                      <span>{error}</span>
                    </div>
                  )}

                  {uploaded.length > 0 && (
                    <div className="space-y-2" data-testid="section-uploaded-files">
                      <div className="flex items-center gap-2 text-emerald-700">
                        <CheckCircle className="h-5 w-5" />
                        <p className="font-semibold text-sm">
                          {uploaded.length === 1
                            ? "1 file received — thank you!"
                            : `${uploaded.length} files received — thank you!`}
                        </p>
                      </div>
                      <ul className="space-y-2">
                        {uploaded.map((f, i) => (
                          <li
                            key={`${f.name}-${i}`}
                            className="flex items-center gap-2 text-sm text-muted-foreground bg-muted/40 rounded-lg px-3 py-2"
                          >
                            {f.isImage ? (
                              <ImageIcon className="h-4 w-4 shrink-0" />
                            ) : (
                              <FileText className="h-4 w-4 shrink-0" />
                            )}
                            <span className="truncate">{f.name}</span>
                          </li>
                        ))}
                      </ul>
                      <p className="text-sm text-muted-foreground">
                        Our team has been notified. You can upload more files
                        if needed.
                      </p>
                    </div>
                  )}
                </CardContent>
              </Card>

              {documents.length > 0 && (
                <Card>
                  <CardContent className="pt-6 space-y-3">
                    <div className="flex items-center gap-2">
                      <FolderOpen className="h-5 w-5 text-[#5C1A0B]" />
                      <h3 className="font-semibold">Your project documents</h3>
                    </div>
                    <ul className="space-y-2" data-testid="list-project-documents">
                      {documents.map((doc) => (
                        <li key={doc.id}>
                          <a
                            href={`${BASE}/api/plat-upload/${token}/documents/${doc.id}/download`}
                            className="flex items-center gap-3 rounded-lg border bg-white px-3 py-2.5 hover:bg-muted/40 transition-colors"
                            data-testid={`link-document-${doc.id}`}
                          >
                            {doc.fileType?.startsWith("image/") ? (
                              <ImageIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                            ) : (
                              <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                            )}
                            <span className="flex-1 min-w-0">
                              <span className="block text-sm truncate">{doc.fileName}</span>
                              <span className="block text-xs text-muted-foreground">
                                {CATEGORY_LABELS[doc.category] ?? doc.category}
                              </span>
                            </span>
                            <Download className="h-4 w-4 shrink-0 text-muted-foreground" />
                          </a>
                        </li>
                      ))}
                    </ul>
                  </CardContent>
                </Card>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
