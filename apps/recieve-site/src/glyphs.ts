/**
 * Pictures drawn in money glyphs. A scene is painted once onto a hidden
 * canvas, sampled into a grid, and each cell is written as a character whose
 * weight follows the brightness there. The page's two moments use it: the
 * night scene in the hero, where coins from many networks are struck into
 * one dollar coin, and the wordmark at the foot of the page.
 */

export const CHARS = ".:17408$";

export type Coin = { id: string; x: number; y: number; r: number; color: string };

/** Where the coins sit in a field of w by h, in css pixels. The dollar coin is last. */
export function scene(w: number, h: number): Coin[] {
  const R = Math.min(h * 0.25, w * 0.18);
  const target: Coin = { id: "usdc", x: w * 0.7, y: h * 0.5, r: R, color: "#2775ca" };
  const ids = ["eth", "sol", "btc", "usdt", "bnb"];
  const colors = ["#6f88ee", "#35c49a", "#f7931a", "#26a17b", "#f3ba2f"];
  const sizes = [0.42, 0.34, 0.46, 0.32, 0.38];
  const sources = ids.map((id, i) => ({
    id,
    x: w * (0.14 + 0.05 * Math.abs(i - 2)),
    y: h * (0.14 + i * 0.18),
    r: R * (sizes[i] as number),
    color: colors[i] as string,
  }));
  return [...sources, target];
}

/** The character for a brightness from 0 to 1, with a little jitter so flat areas don't band. */
export function pick(v: number, jitter = 0): string {
  const k = Math.max(0, Math.min(CHARS.length - 1, Math.floor(v * (CHARS.length - 1) + jitter)));
  return CHARS[k] as string;
}

/* The coin marks, on a 32 grid, as the page's sprite draws them. */
const MARKS: Record<string, { d: string; fill?: number; stroke?: number; rotate?: number }[]> = {
  eth: [
    { d: "M16 5v8.1l6.9 3.1z", fill: 0.6 },
    { d: "M16 5 9.1 16.2l6.9-3.1z", fill: 1 },
    { d: "M16 21.5v5.5l6.9-9.6z", fill: 0.6 },
    { d: "M16 27v-5.5l-6.9-4.1z", fill: 1 },
    { d: "m9.1 16.2 6.9 4v-7.1z", fill: 0.6 },
  ],
  sol: [{ d: "M11 9.5h12.2l-2.2 2.4H8.8zM8.8 14.8H21l2.2 2.4H11zM11 20.1h12.2l-2.2 2.4H8.8z", fill: 1 }],
  btc: [
    {
      d: "M12.2 9.8h5.2c2 0 3.3 1 3.3 2.7 0 1.2-.7 2-1.7 2.3 1.4.3 2.3 1.2 2.3 2.7 0 2-1.5 3.1-3.8 3.1h-5.3M13.6 9.8v11.8M13.6 15.4h4.6M14.6 7.6v2.2M17.4 7.6v2.2M14.6 21.6v2.2M17.4 21.6v2.2",
      stroke: 2.2,
      rotate: 14,
    },
  ],
  usdt: [{ d: "M8.5 8.6h15v3.3h-5.6V24h-3.8V11.9H8.5z", fill: 1 }],
  bnb: [{ d: "m16 6.8 3.3 3.3-3.3 3.3-3.3-3.3zM16 18.6l3.3 3.3-3.3 3.3-3.3-3.3zM9.9 12.7l3.3 3.3-3.3 3.3L6.6 16zM22.1 12.7l3.3 3.3-3.3 3.3-3.3-3.3zM16 13.2l2.8 2.8-2.8 2.8-2.8-2.8z", fill: 1 }],
  usdc: [
    { d: "M12.2 7.6a9 9 0 0 0 0 16.8M19.8 7.6a9 9 0 0 1 0 16.8", stroke: 1.9 },
    { d: "M18.6 13.5c0-1.5-1.1-2.2-2.6-2.2s-2.6.8-2.6 2c0 1.4 1.2 1.8 2.6 2.1 1.5.3 2.8.8 2.8 2.3 0 1.3-1.2 2.2-2.8 2.2s-2.8-.8-2.8-2.3M16 9.6v1.7M16 20.4v2", stroke: 1.9 },
  ],
};

function drawCoin(ctx: CanvasRenderingContext2D, c: Coin) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(c.x, c.y, c.r, 0, Math.PI * 2);
  ctx.fillStyle = c.color;
  ctx.fill();
  // The body sits a step down so the white mark reads as the brightest glyphs.
  ctx.fillStyle = "rgba(0,0,0,0.42)";
  ctx.fill();
  // Light from the upper left, so each coin reads as a struck disc, not a dot.
  const shade = ctx.createLinearGradient(c.x - c.r, c.y - c.r, c.x + c.r, c.y + c.r);
  shade.addColorStop(0, "rgba(255,255,255,0.28)");
  shade.addColorStop(0.5, "rgba(255,255,255,0)");
  shade.addColorStop(1, "rgba(0,0,0,0.45)");
  ctx.fillStyle = shade;
  ctx.fill();
  ctx.lineWidth = Math.max(1, c.r * 0.07);
  ctx.strokeStyle = "rgba(255,255,255,0.35)";
  ctx.beginPath();
  ctx.arc(c.x, c.y, c.r * 0.86, 0, Math.PI * 2);
  ctx.stroke();
  ctx.translate(c.x - c.r, c.y - c.r);
  ctx.scale((c.r * 2) / 32, (c.r * 2) / 32);
  for (const m of MARKS[c.id] ?? []) {
    ctx.save();
    if (m.rotate) {
      ctx.translate(16, 16);
      ctx.rotate((m.rotate * Math.PI) / 180);
      ctx.translate(-16, -16);
    }
    const path = new Path2D(m.d);
    if (m.stroke) {
      ctx.lineWidth = m.stroke;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#fff";
      ctx.stroke(path);
    } else {
      ctx.globalAlpha = m.fill ?? 1;
      ctx.fillStyle = "#fff";
      ctx.fill(path);
    }
    ctx.restore();
  }
  ctx.restore();
}

/** The hero scene: five coins send streams that join into the dollar coin. */
export function paintScene(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const coins = scene(w, h);
  const to = coins[coins.length - 1] as Coin;
  for (const c of coins.slice(0, -1)) {
    const x0 = c.x + c.r * 0.6;
    const x1 = to.x - to.r * 0.7;
    const g = ctx.createLinearGradient(x0, 0, x1, 0);
    g.addColorStop(0, c.color);
    g.addColorStop(1, to.color);
    ctx.strokeStyle = g;
    ctx.lineCap = "round";
    for (const [width, alpha] of [
      [c.r * 1.2, 0.12],
      [c.r * 0.56, 0.36],
      [Math.max(3, c.r * 0.22), 1],
    ] as const) {
      ctx.globalAlpha = alpha;
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(x0, c.y);
      ctx.bezierCurveTo(c.x + (to.x - c.x) * 0.5, c.y, to.x - to.r * 1.9, to.y, x1, to.y);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 0.14;
  ctx.fillStyle = to.color;
  ctx.beginPath();
  ctx.arc(to.x, to.y, to.r * 1.22, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
  for (const c of coins) drawCoin(ctx, c);
}

const hash = (x: number, y: number) => {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return s - Math.floor(s);
};

type Cell = { x: number; y: number; v: number; color: string; seed: number };

/**
 * Draw `paint` into `canvas` as glyphs. Reveals left to right once, then,
 * if `alive`, swaps a few characters a few times a second while on screen.
 */
export function glyphField(
  canvas: HTMLCanvasElement,
  paint: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
  { cell = 9, animate = true, alive = false, dots = 0.035 } = {},
) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  let frame = 0;
  let cells: Cell[] = [];
  let shown = false;

  const build = () => {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);

    const src = document.createElement("canvas");
    src.width = w;
    src.height = h;
    const sctx = src.getContext("2d");
    if (!sctx) return false;
    paint(sctx, w, h);

    const cols = Math.floor(w / cell);
    const rows = Math.floor(h / cell);
    const sample = document.createElement("canvas");
    sample.width = cols;
    sample.height = rows;
    const smp = sample.getContext("2d", { willReadFrequently: true });
    if (!smp) return false;
    smp.imageSmoothingQuality = "high";
    smp.drawImage(src, 0, 0, cols, rows);
    const px = smp.getImageData(0, 0, cols, rows).data;

    const ox = (w - cols * cell) / 2;
    const oy = (h - rows * cell) / 2;
    cells = [];
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const i = (y * cols + x) * 4;
        const a = (px[i + 3] as number) / 255;
        const r = (px[i] as number) * a;
        const g = (px[i + 1] as number) * a;
        const b = (px[i + 2] as number) * a;
        const v = Math.max(r, g, b) / 255;
        const seed = hash(x, y);
        const cx = ox + x * cell + cell / 2;
        const cy = oy + y * cell + cell / 2;
        if (v > 0.06) {
          // Keep the hue, set the strength from the brightness.
          const k = (0.4 + 0.6 * v) / Math.max(v, 0.001);
          const c = `rgb(${Math.round(Math.min(255, r * k))}, ${Math.round(Math.min(255, g * k))}, ${Math.round(Math.min(255, b * k))})`;
          cells.push({ x: cx, y: cy, v, color: c, seed });
        } else if (seed < dots) {
          cells.push({ x: cx, y: cy, v: 0, color: "rgba(238, 240, 245, 0.14)", seed });
        }
      }
    }
    return true;
  };

  const font = () => `500 ${cell + 1}px "Geist Mono Variable", ui-monospace, monospace`;
  const draw = (reveal: number) => {
    const dpr = canvas.width / canvas.clientWidth;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
    ctx.font = font();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const edge = reveal * (canvas.clientWidth * 1.2);
    for (const c of cells) {
      if (c.x > edge) continue;
      ctx.globalAlpha = Math.min(1, (edge - c.x) / (canvas.clientWidth * 0.2));
      ctx.fillStyle = c.color;
      ctx.fillText(c.v ? pick(c.v, c.seed * 1.4) : ".", c.x, c.y);
    }
    ctx.globalAlpha = 1;
  };

  // A few characters change, the way a ledger keeps moving. Never the picture itself.
  let visible = true;
  let step = 0;
  let last = 0;
  const live = (t: number) => {
    frame = requestAnimationFrame(live);
    if (!visible || t - last < 140) return;
    last = t;
    step++;
    const dpr = canvas.width / canvas.clientWidth;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = font();
    for (const c of cells) {
      if (!c.v || Math.sin(c.seed * 9973 + step * 0.7) < 0.985) continue;
      ctx.clearRect(c.x - cell / 2, c.y - cell / 2, cell, cell);
      ctx.fillStyle = c.color;
      ctx.fillText(pick(c.v, (c.seed + step * 0.37) % 1.4), c.x, c.y);
    }
  };

  const start = () => {
    if (!build()) return;
    shown = true;
    if (!animate) return draw(1);
    const t0 = performance.now();
    const tick = (t: number) => {
      const p = Math.min(1, (t - t0) / 1100);
      draw(1 - Math.pow(1 - p, 3));
      if (p < 1) frame = requestAnimationFrame(tick);
      else if (alive) frame = requestAnimationFrame(live);
    };
    frame = requestAnimationFrame(tick);
  };

  new IntersectionObserver(([e]) => {
    visible = !!e?.isIntersecting;
    if (visible && !shown) start();
  }).observe(canvas);

  let first = true; // the observer fires once on start; only real resizes redraw
  new ResizeObserver(() => {
    if (first) return void (first = false);
    if (!shown) return;
    cancelAnimationFrame(frame);
    if (build()) draw(1);
    if (animate && alive) frame = requestAnimationFrame(live);
  }).observe(canvas);
}

/** The wordmark for the foot of the page: the mark in the accent, the name lit from above, filling the width. */
export function paintWord(ctx: CanvasRenderingContext2D, w: number, h: number) {
  const size = 100;
  ctx.font = `600 ${size}px "Geist Variable", system-ui, sans-serif`;
  ctx.textBaseline = "alphabetic";
  const markW = size * 0.74;
  const gap = size * 0.08;
  const textW = ctx.measureText("Recieve").width;
  const scale = Math.min(w / (markW + gap + textW), (h * 0.96) / (size * 0.74));
  ctx.save();
  ctx.scale(scale, scale);
  const base = h / scale - size * 0.02;
  ctx.save();
  ctx.translate(0, base - size * 0.73);
  ctx.scale(markW / 24, markW / 24);
  ctx.strokeStyle = "#8fb0ff";
  ctx.lineWidth = 3.4;
  ctx.lineCap = "round";
  ctx.stroke(new Path2D("M3.5 5.5c5 0 8.5 3.2 8.5 6.5M3.5 18.5c5 0 8.5-3.2 8.5-6.5M12 12h8.5"));
  ctx.restore();
  const g = ctx.createLinearGradient(0, base - size * 0.74, 0, base);
  g.addColorStop(0, "rgba(238,240,245,1)");
  g.addColorStop(1, "rgba(238,240,245,0.55)");
  ctx.fillStyle = g;
  ctx.fillText("Recieve", markW + gap, base);
  ctx.restore();
}
