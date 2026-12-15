import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";

const OUTPUT_SIZE = 512;
const MAX_VIEWPORT_SIZE = 320;
const MIN_VIEWPORT_SIZE = 200;
const MAX_ZOOM = 4;
const MIN_ZOOM = 1;

interface LogoCropDialogProps {
  file: File | null;
  open: boolean;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: (blob: Blob, fileName: string) => void;
}

export function LogoCropDialog({ file, open, busy, onCancel, onConfirm }: LogoCropDialogProps) {
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [imgSize, setImgSize] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [viewportSize, setViewportSize] = useState(MAX_VIEWPORT_SIZE);

  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragRef = useRef<{ startX: number; startY: number; baseX: number; baseY: number } | null>(null);
  const pinchRef = useRef<{ startDist: number; startZoom: number; baseOffset: { x: number; y: number } } | null>(null);
  const offsetRef = useRef({ x: 0, y: 0 });
  const imgElRef = useRef<HTMLImageElement | null>(null);
  const measureRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    offsetRef.current = offset;
  }, [offset]);

  useEffect(() => {
    if (!file) {
      setImgUrl(null);
      setImgSize(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setImgUrl(url);
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    return () => URL.revokeObjectURL(url);
  }, [file]);

  // Measure available width so the viewport scales down on narrow screens.
  useLayoutEffect(() => {
    if (!open) return;
    const el = measureRef.current;
    if (!el) return;
    const update = () => {
      const available = el.clientWidth;
      if (available <= 0) return;
      const next = Math.max(MIN_VIEWPORT_SIZE, Math.min(MAX_VIEWPORT_SIZE, Math.floor(available)));
      setViewportSize(next);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener("resize", update);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [open]);

  const onImgLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const w = e.currentTarget.naturalWidth;
    const h = e.currentTarget.naturalHeight;
    setImgSize({ w, h });
  };

  const baseScale = imgSize
    ? Math.min(viewportSize / imgSize.w, viewportSize / imgSize.h)
    : 1;

  const clampOffset = (next: { x: number; y: number }, currentZoom: number) => {
    if (!imgSize) return next;
    const displayW = imgSize.w * baseScale * currentZoom;
    const displayH = imgSize.h * baseScale * currentZoom;
    const maxX = Math.max(0, (displayW - viewportSize) / 2);
    const maxY = Math.max(0, (displayH - viewportSize) / 2);
    return {
      x: Math.max(-maxX, Math.min(maxX, next.x)),
      y: Math.max(-maxY, Math.min(maxY, next.y)),
    };
  };

  const getPointersArray = () => Array.from(pointersRef.current.values());

  const distance = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = getPointersArray();
    if (pts.length === 1) {
      dragRef.current = { startX: e.clientX, startY: e.clientY, baseX: offsetRef.current.x, baseY: offsetRef.current.y };
      pinchRef.current = null;
    } else if (pts.length === 2) {
      // Start a pinch gesture.
      dragRef.current = null;
      pinchRef.current = {
        startDist: distance(pts[0], pts[1]),
        startZoom: zoom,
        baseOffset: { ...offsetRef.current },
      };
    }
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pts = getPointersArray();

    if (pts.length >= 2 && pinchRef.current) {
      const dist = distance(pts[0], pts[1]);
      if (pinchRef.current.startDist > 0) {
        const ratio = dist / pinchRef.current.startDist;
        const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pinchRef.current.startZoom * ratio));
        setZoom(nextZoom);
        setOffset(clampOffset(pinchRef.current.baseOffset, nextZoom));
      }
      return;
    }

    if (dragRef.current && pts.length === 1) {
      const dx = e.clientX - dragRef.current.startX;
      const dy = e.clientY - dragRef.current.startY;
      setOffset(clampOffset({ x: dragRef.current.baseX + dx, y: dragRef.current.baseY + dy }, zoom));
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch {}
    pointersRef.current.delete(e.pointerId);
    const pts = getPointersArray();
    if (pts.length < 2) {
      pinchRef.current = null;
    }
    if (pts.length === 1) {
      // Transition from pinch to single-finger drag.
      const remaining = pts[0];
      dragRef.current = { startX: remaining.x, startY: remaining.y, baseX: offsetRef.current.x, baseY: offsetRef.current.y };
    } else if (pts.length === 0) {
      dragRef.current = null;
    }
  };

  const handleZoom = (vals: number[]) => {
    const next = vals[0] ?? 1;
    setZoom(next);
    setOffset((prev) => clampOffset(prev, next));
  };

  const handleConfirm = () => {
    if (!imgElRef.current || !imgSize || !file) return;
    const canvas = document.createElement("canvas");
    canvas.width = OUTPUT_SIZE;
    canvas.height = OUTPUT_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Pixel size of source covered by the viewport.
    const srcSize = viewportSize / (baseScale * zoom);
    // Center of the source mapped from current offset.
    const centerX = imgSize.w / 2 - offset.x / (baseScale * zoom);
    const centerY = imgSize.h / 2 - offset.y / (baseScale * zoom);
    const sx = centerX - srcSize / 2;
    const sy = centerY - srcSize / 2;

    ctx.clearRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
    ctx.drawImage(imgElRef.current, sx, sy, srcSize, srcSize, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);

    const usePng = file.type !== "image/jpeg";
    const mime = usePng ? "image/png" : "image/jpeg";
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const ext = usePng ? "png" : "jpg";
        const base = file.name.replace(/\.[^.]+$/, "") || "logo";
        onConfirm(blob, `${base}-cropped.${ext}`);
      },
      mime,
      0.92,
    );
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v && !busy) onCancel(); }}>
      <DialogContent className="max-w-md w-[calc(100vw-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Position your logo</DialogTitle>
          <DialogDescription>
            Drag to reposition, pinch or use the slider to zoom. The square area below is what will
            be saved.
          </DialogDescription>
        </DialogHeader>

        <div ref={measureRef} className="flex flex-col items-center gap-4 w-full">
          <div
            className="relative overflow-hidden rounded-lg border bg-[conic-gradient(at_0_0,#e5e7eb_0_25%,transparent_0_50%,#e5e7eb_0_75%,transparent_0)] bg-[length:16px_16px] touch-none select-none"
            style={{ width: viewportSize, height: viewportSize, cursor: dragRef.current ? "grabbing" : "grab" }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            {imgUrl && (
              <img
                ref={imgElRef}
                src={imgUrl}
                alt="Logo preview"
                onLoad={onImgLoad}
                draggable={false}
                crossOrigin="anonymous"
                style={{
                  position: "absolute",
                  left: "50%",
                  top: "50%",
                  transform: `translate(-50%, -50%) translate(${offset.x}px, ${offset.y}px) scale(${baseScale * zoom})`,
                  transformOrigin: "center center",
                  maxWidth: "none",
                  pointerEvents: "none",
                }}
              />
            )}
          </div>

          <div className="w-full space-y-2">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Zoom</span>
              <span>{zoom.toFixed(2)}x</span>
            </div>
            <Slider
              value={[zoom]}
              min={MIN_ZOOM}
              max={MAX_ZOOM}
              step={0.01}
              onValueChange={handleZoom}
              disabled={!imgSize}
            />
          </div>
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button type="button" onClick={handleConfirm} disabled={!imgSize || busy}>
            {busy ? "Uploading..." : "Save Logo"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
