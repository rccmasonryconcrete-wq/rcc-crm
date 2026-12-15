import { useEffect, useMemo, useRef, useState } from "react";
import { Camera, GripVertical, ImagePlus, Loader2, Trash2, X } from "lucide-react";
import {
  DndContext,
  closestCenter,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";
import { getGetEstimateQueryKey } from "@workspace/api-client-react";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");
const CAPTION_MAX = 200;

// Stable references for default props. Using a fresh `[]` literal as a default
// would create a new reference on every render, retriggering effects that
// depend on the prop and producing a "Maximum update depth exceeded" loop in
// parents that don't pass these props (edit-quote, view-quote).
const EMPTY_PHOTOS: QuotePhoto[] = [];
const EMPTY_FILES: File[] = [];

export interface QuotePhoto {
  driveFileId: string;
  fileName: string;
  mimeType?: string;
  uploadedAt: string;
  source: "request-info" | "admin";
  caption?: string;
}

interface QuotePhotosSectionProps {
  estimateId: number | null;
  initialPhotos?: QuotePhoto[];
  // Server-issued updatedAt for the parent estimate. Used as the optimistic
  // concurrency token so concurrent admins (or admin + customer Request Info
  // upload) can't silently overwrite each other's photo edits.
  estimateUpdatedAt?: string | null;
  pendingFiles?: File[];
  onPendingFilesChange?: (files: File[]) => void;
  pendingCaptions?: string[];
  onPendingCaptionsChange?: (captions: string[]) => void;
  readOnly?: boolean;
}

interface SortablePendingProps {
  id: string;
  previewUrl: string;
  fileName: string;
  reorderable: boolean;
  caption: string;
  onCaptionChange: (value: string) => void;
  onRemove: () => void;
  readOnly: boolean;
}

function SortablePending({
  id,
  previewUrl,
  fileName,
  reorderable,
  caption,
  onCaptionChange,
  onRemove,
  readOnly,
}: SortablePendingProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: !reorderable,
  });
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
    zIndex: isDragging ? 10 : undefined,
  };
  return (
    <div ref={setNodeRef} style={style} className="space-y-1.5">
      <div className="relative group aspect-square rounded-xl overflow-hidden border border-dashed border-amber-400/60 bg-amber-50">
        <img src={previewUrl} alt={caption || fileName} className="h-full w-full object-cover opacity-90" />
        <span className="absolute bottom-1 left-1 text-[10px] bg-amber-600 text-white rounded px-1.5 py-0.5 leading-tight">
          Pending
        </span>
        {reorderable && (
          <button
            type="button"
            {...attributes}
            {...listeners}
            className="absolute top-1 left-1 bg-black/60 hover:bg-black/80 focus-visible:bg-black/80 text-white rounded-md p-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 sm:[@media(pointer:coarse)]:opacity-100 transition-opacity touch-none cursor-grab active:cursor-grabbing"
            aria-label="Drag to reorder photo"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </button>
        )}
        {!readOnly && (
          <button
            type="button"
            onClick={onRemove}
            className="absolute top-1 right-1 bg-black/60 hover:bg-destructive text-white rounded-full p-1"
            aria-label="Remove pending photo"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {!readOnly && (
        <input
          type="text"
          value={caption}
          onChange={(e) => onCaptionChange(e.target.value.slice(0, CAPTION_MAX))}
          placeholder="Add caption…"
          maxLength={CAPTION_MAX}
          className="w-full text-[11px] leading-tight px-1.5 py-1 rounded-md border border-border/40 bg-background focus:outline-none focus:ring-1 focus:ring-primary/50"
          aria-label="Photo caption (saves with the quote)"
        />
      )}
    </div>
  );
}

interface SortablePhotoProps {
  photo: QuotePhoto;
  readOnly: boolean;
  reorderable: boolean;
  deleting: boolean;
  captionDraft: string;
  captionSaving: boolean;
  onCaptionChange: (value: string) => void;
  onCaptionCommit: () => void;
  onDelete: () => void;
  onOpenLightbox: () => void;
}

function SortablePhoto({
  photo,
  readOnly,
  reorderable,
  deleting,
  captionDraft,
  captionSaving,
  onCaptionChange,
  onCaptionCommit,
  onDelete,
  onOpenLightbox,
}: SortablePhotoProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: photo.driveFileId,
    disabled: !reorderable,
  });
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
    zIndex: isDragging ? 10 : undefined,
  };
  return (
    <div ref={setNodeRef} style={style} className="space-y-1.5">
      <div className="relative group aspect-square rounded-xl overflow-hidden border border-border/50 bg-muted/30">
        <button
          type="button"
          className="absolute inset-0"
          onClick={onOpenLightbox}
        >
          <img
            src={`${BASE}/api/drive/files/${photo.driveFileId}`}
            alt={photo.caption || photo.fileName}
            className="h-full w-full object-cover"
            loading="lazy"
          />
        </button>
        {photo.source === "request-info" && (
          <span className="absolute bottom-1 left-1 text-[10px] bg-black/60 text-white rounded px-1.5 py-0.5 leading-tight">
            Customer
          </span>
        )}
        {reorderable && (
          <button
            type="button"
            {...attributes}
            {...listeners}
            className="absolute top-1 left-1 bg-black/60 hover:bg-black/80 focus-visible:bg-black/80 text-white rounded-md p-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 sm:[@media(pointer:coarse)]:opacity-100 transition-opacity touch-none cursor-grab active:cursor-grabbing"
            aria-label="Drag to reorder photo"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </button>
        )}
        {!readOnly && (
          <button
            type="button"
            onClick={onDelete}
            disabled={deleting}
            className="absolute top-1 right-1 bg-black/60 hover:bg-destructive text-white rounded-full p-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 sm:[@media(pointer:coarse)]:opacity-100 transition-opacity disabled:opacity-100"
            aria-label="Delete photo"
          >
            {deleting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>
      {readOnly ? (
        photo.caption ? (
          <p className="text-[11px] leading-tight text-muted-foreground px-0.5 line-clamp-2">{photo.caption}</p>
        ) : null
      ) : (
        <div className="relative">
          <input
            type="text"
            value={captionDraft}
            onChange={(e) => onCaptionChange(e.target.value.slice(0, CAPTION_MAX))}
            onBlur={onCaptionCommit}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                (e.target as HTMLInputElement).blur();
              }
            }}
            placeholder="Add caption…"
            maxLength={CAPTION_MAX}
            className="w-full text-[11px] leading-tight px-1.5 py-1 rounded-md border border-border/40 bg-background focus:outline-none focus:ring-1 focus:ring-primary/50"
            aria-label="Photo caption"
          />
          {captionSaving && (
            <Loader2 className="absolute right-1.5 top-1/2 -translate-y-1/2 h-3 w-3 animate-spin text-muted-foreground" />
          )}
        </div>
      )}
    </div>
  );
}

export function QuotePhotosSection({
  estimateId,
  initialPhotos = EMPTY_PHOTOS,
  estimateUpdatedAt = null,
  pendingFiles = EMPTY_FILES,
  onPendingFilesChange,
  pendingCaptions,
  onPendingCaptionsChange,
  readOnly = false,
}: QuotePhotosSectionProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [photos, setPhotos] = useState<QuotePhoto[]>(initialPhotos);
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<QuotePhoto | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const [pendingPreviews, setPendingPreviews] = useState<string[]>([]);

  // Track the latest known updatedAt locally so a sequence of photo edits
  // (e.g. caption save → reorder) chains correctly without waiting for the
  // estimate query to refetch in between. Roll forward on every successful
  // server response.
  const updatedAtRef = useRef<string | null>(estimateUpdatedAt);
  useEffect(() => {
    updatedAtRef.current = estimateUpdatedAt;
  }, [estimateUpdatedAt]);

  // Caption local drafts (driveFileId -> draft string) and saving status.
  const [captionDrafts, setCaptionDrafts] = useState<Record<string, string>>({});
  const [captionSavingId, setCaptionSavingId] = useState<string | null>(null);
  // Track committed value sent to the server so blur after no-change skips PATCH.
  const committedCaptionsRef = useRef<Record<string, string>>({});

  function notifyStaleConflict() {
    toast({
      title: "Photos were changed elsewhere",
      description: "Someone else updated this quote. Refresh to load the latest photos before trying again.",
      variant: "destructive",
    });
    if (estimateId != null) {
      queryClient.invalidateQueries({ queryKey: getGetEstimateQueryKey(estimateId) });
    }
  }

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // Hash photo content (id + caption + order) so the sync effect below only
  // fires when the photos actually change — not on every parent re-render
  // (parents like view-quote.tsx compute initialPhotos with a new array
  // reference every render, which would otherwise wipe in-progress drafts
  // and create an infinite render loop).
  const initialKey = useMemo(
    () => JSON.stringify(initialPhotos.map((p) => [p.driveFileId, p.caption ?? ""])),
    [initialPhotos],
  );

  useEffect(() => {
    setPhotos(initialPhotos);
    const drafts: Record<string, string> = {};
    const committed: Record<string, string> = {};
    for (const p of initialPhotos) {
      drafts[p.driveFileId] = p.caption ?? "";
      committed[p.driveFileId] = p.caption ?? "";
    }
    setCaptionDrafts(drafts);
    committedCaptionsRef.current = committed;
    // initialPhotos is intentionally excluded; initialKey covers content changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialKey]);

  useEffect(() => {
    const urls = pendingFiles.map((f) => URL.createObjectURL(f));
    setPendingPreviews(urls);
    return () => urls.forEach((u) => URL.revokeObjectURL(u));
  }, [pendingFiles]);

  function syncDraftsFromServer(next: QuotePhoto[]) {
    setPhotos(next);
    const drafts: Record<string, string> = {};
    const committed: Record<string, string> = {};
    for (const p of next) {
      drafts[p.driveFileId] = p.caption ?? "";
      committed[p.driveFileId] = p.caption ?? "";
    }
    setCaptionDrafts(drafts);
    committedCaptionsRef.current = committed;
  }

  async function uploadFiles(files: File[]) {
    if (files.length === 0) return;
    if (estimateId == null) {
      onPendingFilesChange?.([...pendingFiles, ...files]);
      return;
    }
    if (!updatedAtRef.current) {
      toast({
        title: "Can't upload yet",
        description: "Quote isn't fully loaded. Try again in a moment.",
        variant: "destructive",
      });
      return;
    }
    setUploading(true);
    try {
      const formData = new FormData();
      for (const f of files) formData.append("photos", f);
      formData.append("expectedUpdatedAt", updatedAtRef.current);
      const res = await fetch(`${BASE}/api/estimates/${estimateId}/photos/upload`, {
        method: "POST",
        credentials: "include",
        body: formData,
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data?.code === "stale_write") {
        if (typeof data?.current?.updatedAt === "string") {
          updatedAtRef.current = data.current.updatedAt;
        }
        notifyStaleConflict();
        return;
      }
      if (!res.ok) throw new Error(data.error || "Upload failed");
      syncDraftsFromServer(data.photos || []);
      if (typeof data.updatedAt === "string") updatedAtRef.current = data.updatedAt;
      queryClient.invalidateQueries({ queryKey: getGetEstimateQueryKey(estimateId) });
      toast({ title: `Added ${data.added?.length || files.length} photo(s)` });
    } catch (err: unknown) {
      toast({
        title: "Failed to upload photos",
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setUploading(false);
    }
  }

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (files.length > 0) void uploadFiles(files);
  }

  async function handleDelete(p: QuotePhoto) {
    if (estimateId == null) return;
    if (!updatedAtRef.current) {
      toast({ title: "Quote isn't fully loaded yet", variant: "destructive" });
      return;
    }
    if (!window.confirm("Delete this photo? This cannot be undone.")) return;
    setDeletingId(p.driveFileId);
    try {
      const res = await fetch(
        `${BASE}/api/estimates/${estimateId}/photos/${encodeURIComponent(p.driveFileId)}?expectedUpdatedAt=${encodeURIComponent(updatedAtRef.current)}`,
        { method: "DELETE", credentials: "include" },
      );
      const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
      if (res.status === 409 && (data as { code?: string }).code === "stale_write") {
        const cur = (data as { current?: { updatedAt?: string } }).current;
        if (typeof cur?.updatedAt === "string") updatedAtRef.current = cur.updatedAt;
        notifyStaleConflict();
        return;
      }
      if (!res.ok && res.status !== 204) {
        throw new Error((data as { error?: string }).error || "Delete failed");
      }
      const serverPhotos = (data as { photos?: QuotePhoto[] }).photos;
      const next = serverPhotos ?? photos.filter((x) => x.driveFileId !== p.driveFileId);
      syncDraftsFromServer(next);
      const newUpdatedAt = (data as { updatedAt?: string }).updatedAt;
      if (typeof newUpdatedAt === "string") updatedAtRef.current = newUpdatedAt;
      queryClient.invalidateQueries({ queryKey: getGetEstimateQueryKey(estimateId) });
      toast({ title: "Photo deleted" });
    } catch (err: unknown) {
      toast({
        title: "Failed to delete photo",
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    } finally {
      setDeletingId(null);
    }
  }

  async function commitCaption(driveFileId: string) {
    if (estimateId == null) return;
    const draft = (captionDrafts[driveFileId] ?? "").trim();
    const committed = (committedCaptionsRef.current[driveFileId] ?? "").trim();
    if (draft === committed) return;
    if (!updatedAtRef.current) {
      toast({ title: "Quote isn't fully loaded yet", variant: "destructive" });
      return;
    }
    setCaptionSavingId(driveFileId);
    try {
      const res = await fetch(
        `${BASE}/api/estimates/${estimateId}/photos/${encodeURIComponent(driveFileId)}`,
        {
          method: "PATCH",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            caption: draft.length > 0 ? draft : null,
            expectedUpdatedAt: updatedAtRef.current,
          }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && (data as { code?: string }).code === "stale_write") {
        const cur = (data as { current?: { updatedAt?: string } }).current;
        if (typeof cur?.updatedAt === "string") updatedAtRef.current = cur.updatedAt;
        notifyStaleConflict();
        // Revert the in-progress draft so the input matches whatever is in
        // photos state (it'll be replaced shortly by the invalidated query).
        setCaptionDrafts((prev) => ({
          ...prev,
          [driveFileId]: committedCaptionsRef.current[driveFileId] ?? "",
        }));
        return;
      }
      if (!res.ok) throw new Error((data as { error?: string }).error || "Caption save failed");
      const nextPhotos: QuotePhoto[] = (data as { photos?: QuotePhoto[] }).photos || [];
      const newUpdatedAt = (data as { updatedAt?: string }).updatedAt;
      if (typeof newUpdatedAt === "string") updatedAtRef.current = newUpdatedAt;
      // Update photos array and committed cache, but preserve in-progress drafts on
      // other rows so a still-focused input doesn't lose the user's typing.
      setPhotos(nextPhotos);
      const nextCommitted = { ...committedCaptionsRef.current };
      for (const p of nextPhotos) nextCommitted[p.driveFileId] = p.caption ?? "";
      committedCaptionsRef.current = nextCommitted;
      setCaptionDrafts((prev) => {
        const updated = { ...prev };
        const saved = nextPhotos.find((p) => p.driveFileId === driveFileId);
        updated[driveFileId] = saved?.caption ?? "";
        return updated;
      });
      queryClient.invalidateQueries({ queryKey: getGetEstimateQueryKey(estimateId) });
    } catch (err: unknown) {
      toast({
        title: "Failed to save caption",
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
      // Revert draft to last committed value so UI matches server state.
      setCaptionDrafts((prev) => ({
        ...prev,
        [driveFileId]: committedCaptionsRef.current[driveFileId] ?? "",
      }));
    } finally {
      setCaptionSavingId((cur) => (cur === driveFileId ? null : cur));
    }
  }

  function handlePendingDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const fromId = String(active.id);
    const toId = String(over.id);
    if (!fromId.startsWith("pending-") || !toId.startsWith("pending-")) return;
    const oldIndex = parseInt(fromId.slice("pending-".length), 10);
    const newIndex = parseInt(toId.slice("pending-".length), 10);
    if (Number.isNaN(oldIndex) || Number.isNaN(newIndex)) return;
    if (oldIndex < 0 || newIndex < 0 || oldIndex >= pendingFiles.length || newIndex >= pendingFiles.length) return;
    const nextFiles = arrayMove(pendingFiles, oldIndex, newIndex);
    onPendingFilesChange?.(nextFiles);
    if (onPendingCaptionsChange) {
      const captions = pendingCaptions ?? pendingFiles.map(() => "");
      const padded = pendingFiles.map((_, i) => captions[i] ?? "");
      onPendingCaptionsChange(arrayMove(padded, oldIndex, newIndex));
    }
  }

  async function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id || estimateId == null) return;
    if (!updatedAtRef.current) {
      toast({ title: "Quote isn't fully loaded yet", variant: "destructive" });
      return;
    }
    const oldIndex = photos.findIndex((p) => p.driveFileId === active.id);
    const newIndex = photos.findIndex((p) => p.driveFileId === over.id);
    if (oldIndex < 0 || newIndex < 0) return;
    const previous = photos;
    const next = arrayMove(photos, oldIndex, newIndex);
    setPhotos(next);
    try {
      const res = await fetch(`${BASE}/api/estimates/${estimateId}/photos/order`, {
        method: "PUT",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderedIds: next.map((p) => p.driveFileId),
          expectedUpdatedAt: updatedAtRef.current,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && (data as { code?: string }).code === "stale_write") {
        const cur = (data as { current?: { updatedAt?: string } }).current;
        if (typeof cur?.updatedAt === "string") updatedAtRef.current = cur.updatedAt;
        setPhotos(previous);
        notifyStaleConflict();
        return;
      }
      if (!res.ok) throw new Error((data as { error?: string }).error || "Reorder failed");
      const serverPhotos: QuotePhoto[] = (data as { photos?: QuotePhoto[] }).photos || next;
      setPhotos(serverPhotos);
      const newUpdatedAt = (data as { updatedAt?: string }).updatedAt;
      if (typeof newUpdatedAt === "string") updatedAtRef.current = newUpdatedAt;
      queryClient.invalidateQueries({ queryKey: getGetEstimateQueryKey(estimateId) });
    } catch (err: unknown) {
      setPhotos(previous);
      toast({
        title: "Failed to save photo order",
        description: err instanceof Error ? err.message : undefined,
        variant: "destructive",
      });
    }
  }

  function removePending(idx: number) {
    if (!onPendingFilesChange) return;
    onPendingFilesChange(pendingFiles.filter((_, i) => i !== idx));
  }

  const reorderable = !readOnly && estimateId != null && photos.length > 1;
  const pendingReorderable = !readOnly && estimateId == null && pendingFiles.length > 1;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
          Photos {photos.length + pendingFiles.length > 0 && `(${photos.length + pendingFiles.length})`}
        </h3>
        {!readOnly && (
          <div className="flex gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={handleFileChange}
            />
            <input
              ref={cameraRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={handleFileChange}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="rounded-xl gap-1.5"
              disabled={uploading}
              onClick={() => cameraRef.current?.click()}
            >
              {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Camera className="h-3.5 w-3.5" />}
              Take Photo
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="rounded-xl gap-1.5"
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
            >
              {uploading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImagePlus className="h-3.5 w-3.5" />}
              Upload
            </Button>
          </div>
        )}
      </div>

      {photos.length === 0 && pendingFiles.length === 0 ? (
        <div className="border-2 border-dashed border-border/60 rounded-xl px-4 py-8 text-center text-sm text-muted-foreground">
          No photos yet.{!readOnly && " Use Take Photo or Upload to add some."}
        </div>
      ) : (
        <>
          {(reorderable || pendingReorderable) && (
            <p className="text-[11px] text-muted-foreground -mt-1">
              Drag the handle on each photo to reorder. Captions appear on the customer signing page.
            </p>
          )}
          <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 gap-2">
            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
              <SortableContext items={photos.map((p) => p.driveFileId)} strategy={rectSortingStrategy}>
                {photos.map((p) => (
                  <SortablePhoto
                    key={p.driveFileId}
                    photo={p}
                    readOnly={readOnly}
                    reorderable={reorderable}
                    deleting={deletingId === p.driveFileId}
                    captionDraft={captionDrafts[p.driveFileId] ?? ""}
                    captionSaving={captionSavingId === p.driveFileId}
                    onCaptionChange={(value) =>
                      setCaptionDrafts((prev) => ({ ...prev, [p.driveFileId]: value }))
                    }
                    onCaptionCommit={() => void commitCaption(p.driveFileId)}
                    onDelete={() => void handleDelete(p)}
                    onOpenLightbox={() => setLightbox(p)}
                  />
                ))}
              </SortableContext>
            </DndContext>

            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handlePendingDragEnd}>
              <SortableContext
                items={pendingFiles.map((_, idx) => `pending-${idx}`)}
                strategy={rectSortingStrategy}
              >
                {pendingFiles.map((f, idx) => (
                  <SortablePending
                    key={`pending-${idx}-${f.name}-${f.size}`}
                    id={`pending-${idx}`}
                    previewUrl={pendingPreviews[idx] ?? ""}
                    fileName={f.name}
                    reorderable={pendingReorderable}
                    caption={pendingCaptions?.[idx] ?? ""}
                    onCaptionChange={(value) => {
                      if (!onPendingCaptionsChange) return;
                      const base = pendingFiles.map((_, i) => pendingCaptions?.[i] ?? "");
                      base[idx] = value;
                      onPendingCaptionsChange(base);
                    }}
                    onRemove={() => {
                      removePending(idx);
                      if (onPendingCaptionsChange) {
                        const base = pendingFiles.map((_, i) => pendingCaptions?.[i] ?? "");
                        onPendingCaptionsChange(base.filter((_, i) => i !== idx));
                      }
                    }}
                    readOnly={readOnly}
                  />
                ))}
              </SortableContext>
            </DndContext>
          </div>
        </>
      )}

      {lightbox && (
        <div
          className="fixed inset-0 z-50 bg-black/85 flex items-center justify-center p-4"
          onClick={() => setLightbox(null)}
        >
          <div className="flex flex-col items-center gap-3 max-h-full max-w-full" onClick={(e) => e.stopPropagation()}>
            <img
              src={`${BASE}/api/drive/files/${lightbox.driveFileId}`}
              alt={lightbox.caption || lightbox.fileName}
              className="max-h-[80vh] max-w-full object-contain rounded-lg"
            />
            {lightbox.caption && (
              <p className="text-sm text-white/90 text-center max-w-2xl px-4">{lightbox.caption}</p>
            )}
          </div>
          <button
            type="button"
            onClick={() => setLightbox(null)}
            className="absolute top-4 right-4 bg-white/15 hover:bg-white/30 text-white rounded-full p-2"
            aria-label="Close"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      )}
    </div>
  );
}
