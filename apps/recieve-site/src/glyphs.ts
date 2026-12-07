/**
 * The merge on the hero stage, drawn in money glyphs: coin streams come in
 * from the checkout on the left, join, and leave as one line to the wallet.
 * Brightness picks the glyph, so the picture is made of what the product
 * moves. Drawn once; on load it fills in from left to right, then stays.
 */

export const CHARS = ".:17408$";
const STREAMS = 5;
const JOIN = 0.6;

const smooth = (t: number) => {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
};

/** Height (0 to 1) of stream `i` at position `u` (0 to 1) across the field. */
export function streamY(i: number, u: number): number {
  const start = 0.12 + (i * 0.76) / (STREAMS - 1);
  return u >= JOIN ? 0.5 : start + (0.5 - start) * smooth(u / JOIN);
}

/** How bright the field is at (u, v), given the cell size as a share of the height. */
export function brightness(u: number, v: number, cellV: number): number {
  let best = 0;
  const sigma = (u >= JOIN ? 1.2 : 0.75) * cellV;
  for (let i = 0; i < STREAMS; i++) {
    const d = (v - streamY(i, u)) / sigma;
    best = Math.max(best, Math.exp(-d * d));
    if (u >= JOIN) break; // past the join every stream is the same line
  }
  return best;
}

const hash = (x: number, y: number) => {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
};

export function drawGlyphs(canvas: HTMLCanvasElement, { cell = 10, animate = true } = {}) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  let frame = 0;

  const render = (progress: number) => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = `500 ${cell}px "Geist Mono Variable", ui-monospace, monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const cols = Math.floor(w / cell);
    const rows = Math.floor(h / cell);
    const ox = (w - cols * cell) / 2;
    const oy = (h - rows * cell) / 2;
    const reveal = progress * (1 + 0.15);
    for (let x = 0; x < cols; x++) {
      const u = (x + 0.5) / cols;
      if (u > reveal) break;
      const fade = Math.min(1, (reveal - u) / 0.15);
      for (let y = 0; y < rows; y++) {
        const v = (y + 0.5) / rows;
        const b = brightness(u, v, 1 / rows);
        const r = hash(x, y);
        let ch: string;
        let color: string;
        if (b > 0.12) {
          const k = Math.min(CHARS.length - 1, Math.floor(b * (CHARS.length - 1) + r * 1.5));
          ch = CHARS[k] as string;
          const a = (0.14 + 0.66 * b) * fade;
          color = u >= JOIN ? `rgba(143, 176, 255, ${a})` : `rgba(238, 240, 245, ${a})`;
        } else if (r < 0.06) {
          ch = ".";
          color = `rgba(238, 240, 245, ${0.08 * fade})`;
        } else continue;
        ctx.fillStyle = color;
        ctx.fillText(ch, ox + x * cell + cell / 2, oy + y * cell + cell / 2);
      }
    }
  };

  const start = performance.now();
  const tick = (t: number) => {
    const p = Math.min(1, (t - start) / 900);
    render(1 - Math.pow(1 - p, 3));
    if (p < 1) frame = requestAnimationFrame(tick);
  };
  if (animate) frame = requestAnimationFrame(tick);
  else render(1);

  let first = true; // the observer fires once on start; only real resizes redraw
  new ResizeObserver(() => {
    if (first) return void (first = false);
    cancelAnimationFrame(frame);
    render(1);
  }).observe(canvas);
}
