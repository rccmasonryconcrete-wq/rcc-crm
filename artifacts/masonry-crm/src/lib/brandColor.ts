// Puts the contractor's own color on buttons and highlights in their CRM.
function toHsl(hex: string): [number, number, number] {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l * 100];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s * 100, l * 100];
}

function luminance([h, s, l]: [number, number, number]): number {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    const c = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(8) + 0.0722 * channel(4);
}

/**
 * The color as used inside the app. It doubles as link text on white, so pale
 * colors are darkened until they can be read (4.5 to 1), which also makes
 * white lettering readable on top of it.
 */
export function appPrimary(hex: string): string {
  const hsl = toHsl(hex);
  while (1.05 / (luminance(hsl) + 0.05) < 4.5 && hsl[2] > 0) hsl[2] -= 1;
  return `${Math.round(hsl[0])} ${Math.round(hsl[1])}% ${Math.floor(hsl[2])}%`;
}

const STYLE_ID = "company-brand-color";

/** Light theme only; the dark theme keeps its own tested colors. */
export function applyBrandColor(hex: string | null | undefined): void {
  document.getElementById(STYLE_ID)?.remove();
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return;
  const value = appPrimary(hex);
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `:root:not(.dark){--primary:${value};--primary-foreground:0 0% 100%;--ring:${value};--sidebar-primary:${value};--sidebar-primary-foreground:0 0% 100%;}`;
  document.head.appendChild(style);
}
