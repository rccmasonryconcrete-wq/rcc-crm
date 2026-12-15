import { useRef, useState, useEffect, useCallback } from "react";

const THRESHOLD = 150;

export function PullToRefresh({ children }: { children: React.ReactNode }) {
  const [pulling, setPulling] = useState(false);
  const [pullDistance, setPullDistance] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const startY = useRef(0);
  const containerRef = useRef<HTMLDivElement>(null);

  const isAtTop = useCallback(() => {
    const scrollable = containerRef.current?.querySelector("[data-scroll-container]") as HTMLElement | null;
    if (scrollable) return scrollable.scrollTop <= 0;
    return window.scrollY <= 0;
  }, []);

  useEffect(() => {
    const onTouchStart = (e: TouchEvent) => {
      if (!isAtTop()) return;
      startY.current = e.touches[0].clientY;
      setPulling(true);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!pulling || refreshing) return;
      const dy = e.touches[0].clientY - startY.current;
      if (dy > 0 && isAtTop()) {
        setPullDistance(Math.min(dy * 0.3, THRESHOLD * 1.3));
      } else {
        setPullDistance(0);
      }
    };

    const onTouchEnd = () => {
      if (pullDistance >= THRESHOLD && !refreshing) {
        setRefreshing(true);
        setPullDistance(THRESHOLD);
        setTimeout(() => {
          window.location.reload();
        }, 300);
      } else {
        setPullDistance(0);
      }
      setPulling(false);
    };

    document.addEventListener("touchstart", onTouchStart, { passive: true });
    document.addEventListener("touchmove", onTouchMove, { passive: true });
    document.addEventListener("touchend", onTouchEnd);

    return () => {
      document.removeEventListener("touchstart", onTouchStart);
      document.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("touchend", onTouchEnd);
    };
  }, [pulling, pullDistance, refreshing, isAtTop]);

  const progress = Math.min(pullDistance / THRESHOLD, 1);

  return (
    <div ref={containerRef} className="relative">
      <div
        className="fixed left-0 right-0 z-50 flex items-center justify-center pointer-events-none transition-transform duration-200"
        style={{
          top: 0,
          transform: `translateY(${pullDistance > 0 ? pullDistance - 40 : -40}px)`,
          opacity: progress,
        }}
      >
        <div
          className="h-10 w-10 rounded-full bg-card shadow-lg border border-border/50 flex items-center justify-center"
        >
          {refreshing ? (
            <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          ) : (
            <svg
              className="h-5 w-5 text-muted-foreground transition-transform duration-200"
              style={{ transform: `rotate(${progress * 180}deg)` }}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="7 13 12 18 17 13" />
              <polyline points="7 6 12 11 17 6" />
            </svg>
          )}
        </div>
      </div>
      {children}
    </div>
  );
}
