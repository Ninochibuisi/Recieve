/**
 * The Recievr logo: the name drawn in money glyphs. The name is set in Geist
 * at weight 600, sampled into a grid, and each lit cell is written as a
 * character whose weight follows how much of the letter covers it, the same
 * way the site draws its night scene. The name only, no symbol beside it.
 *
 *   node brand/make-logo.mjs
 *
 * Writes a file that takes the colour of its text (currentColor, for use
 * inline) plus ink and paper copies for use as images, the tab icon, and
 * the copies the public site carries: its inline sprite and its favicon.
 * The dashboard and the checkout import the files here directly.
 */
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const here = dirname(fileURLToPath(import.meta.url));
const font = readFileSync(join(here, "../apps/recievr-site/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2")).toString("base64");

const CHARS = ".:17408$";
const INK = "#0d1017";
const PAPER = "#eef0f5";
// rows: grid height. fade: how far the bottom row dims, light from above.
// One cut: it reads from about 24 px tall up to the full width of a page.
const CUTS = [{ name: "recievr-logo", rows: 26, fade: 0.2, track: 0.05 }];

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent(`<style>@font-face{font-family:G;src:url(data:font/woff2;base64,${font}) format("woff2");font-weight:100 900}</style><p style="font:600 20px G">Recievr</p>`);
await page.evaluate(() => document.fonts.ready);

for (const cut of CUTS) {
  const cells = await page.evaluate(({ rows, track = 0, weight = 600 }) => {
    const S = 400;
    const c = document.createElement("canvas");
    const x = c.getContext("2d");
    // Tracking opens a clear column between letters, so they stay apart once sampled.
    const set = () => {
      x.font = `${weight} ${S}px G`;
      x.letterSpacing = `${track * S}px`;
    };
    set();
    const m = x.measureText("Recievr");
    const top = m.actualBoundingBoxAscent;
    const w = Math.ceil(m.actualBoundingBoxRight + m.actualBoundingBoxLeft);
    const h = Math.ceil(top + m.actualBoundingBoxDescent);
    c.width = w;
    c.height = h;
    set();
    x.fillStyle = "#fff";
    // The i is drawn by hand, stem and dot, with a clear gap between them that survives sampling.
    const L = m.actualBoundingBoxLeft;
    x.fillText("Rec", L, top);
    x.fillText("eve", L + x.measureText("Reci").width, top);
    const cell = h / rows;
    const i = x.measureText("i");
    const ix = L + x.measureText("Rec").width - i.actualBoundingBoxLeft;
    const iw = i.actualBoundingBoxRight + i.actualBoundingBoxLeft;
    const xTop = top - x.measureText("x").actualBoundingBoxAscent;
    x.fillRect(ix, xTop, iw, top - xTop);
    x.fillRect(ix, 0, iw, Math.max(cell * 2, xTop - cell * 2.2));
    const cols = Math.round((rows * w) / h);
    // Each cell is the average of the pixels it covers, so thin gaps stay open.
    const px = x.getImageData(0, 0, w, h).data;
    const out = [];
    for (let r = 0; r < rows; r++) {
      for (let k = 0; k < cols; k++) {
        const y0 = Math.floor((r * h) / rows), y1 = Math.floor(((r + 1) * h) / rows);
        const x0 = Math.floor((k * w) / cols), x1 = Math.floor(((k + 1) * w) / cols);
        let sum = 0;
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) sum += px[(yy * w + xx) * 4];
        out.push(sum / 255 / Math.max(1, (y1 - y0) * (x1 - x0)));
      }
    }
    return { cols, rows, v: out };
  }, cut);

  const U = 10;
  const hash = (a, b) => {
    const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
    return s - Math.floor(s);
  };
  const lines = [];
  for (let r = 0; r < cells.rows; r++) {
    const xs = [];
    let text = "";
    for (let k = 0; k < cells.cols; k++) {
      const v = cells.v[r * cells.cols + k];
      if (v < 0.28) continue;
      // Lit from above: the top of each letter takes the heavy glyphs, the foot and edges the light ones.
      const lit = v * (1 - 0.3 * (r / Math.max(1, cells.rows - 1)));
      const i = Math.max(1, Math.min(CHARS.length - 1, Math.floor(lit * (CHARS.length - 1) + hash(k, r) * 1.6)));
      xs.push(k * U + U / 2);
      text += CHARS[i];
    }
    if (!text) continue;
    const o = 1 - (cut.fade * r) / Math.max(1, cells.rows - 1);
    lines.push(`<text x="${xs.join(" ")}" y="${r * U + U / 2}" fill-opacity="${o.toFixed(2)}">${text}</text>`);
  }
  const W = cells.cols * U;
  const H = cells.rows * U;
  const svg = (fill) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Recievr">` +
    `<g fill="${fill}" font-family="'Geist Mono','Geist Mono Variable',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="${U * 1.4}" font-weight="700" text-anchor="middle" dominant-baseline="central">` +
    lines.join("") +
    `</g></svg>\n`;
  mkdirSync(here, { recursive: true });
  writeFileSync(join(here, `${cut.name}.svg`), svg("currentColor"));
  writeFileSync(join(here, `${cut.name}-ink.svg`), svg(INK));
  writeFileSync(join(here, `${cut.name}-paper.svg`), svg(PAPER));
  console.log(cut.name, `${cells.cols}x${cells.rows}`, `${svg("currentColor").length} bytes`);
  // The site draws the logo from its own sprite, so it inherits the nav's colour. Keep that copy in step.
  if (cut.name === "recievr-logo") {
    const site = join(here, "../apps/recievr-site/index.html");
    const html = readFileSync(site, "utf8");
    const symbol = `<symbol id="logo" viewBox="0 0 ${W} ${H}">${svg("currentColor").match(/<g .*<\/g>/s)[0]}</symbol>`;
    writeFileSync(site, html.replace(/<symbol id="logo" [^]*?<\/symbol>/, () => symbol));
  }
}

// The tab icon: the R alone, drawn the same way, paper on ink.
const r = await page.evaluate(() => {
  const rows = 8;
  const S = 400;
  const c = document.createElement("canvas");
  const x = c.getContext("2d");
  x.font = `700 ${S}px G`;
  const m = x.measureText("R");
  const top = m.actualBoundingBoxAscent;
  c.width = Math.ceil(m.actualBoundingBoxRight + m.actualBoundingBoxLeft);
  c.height = Math.ceil(top + m.actualBoundingBoxDescent);
  x.font = `700 ${S}px G`;
  x.fillStyle = "#fff";
  x.fillText("R", m.actualBoundingBoxLeft, top);
  const cols = Math.round((rows * c.width) / c.height);
  const s = document.createElement("canvas");
  s.width = cols;
  s.height = rows;
  const sx = s.getContext("2d");
  sx.drawImage(c, 0, 0, cols, rows);
  const d = sx.getImageData(0, 0, cols, rows).data;
  const out = [];
  for (let i = 0; i < rows; i++) for (let k = 0; k < cols; k++) if (d[(i * cols + k) * 4] / 255 > 0.35) out.push([k, i]);
  return { cols, rows, out };
});
const cell = 2.25;
const ox = (24 - r.cols * cell) / 2;
const oy = (24 - r.rows * cell) / 2;
const dots = r.out.map(([k, i]) => `<rect x="${(ox + k * cell + 0.25).toFixed(2)}" y="${(oy + i * cell + 0.25).toFixed(2)}" width="1.75" height="1.75" rx="0.4"/>`).join("");
writeFileSync(join(here, "recievr-icon.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#0b0d14"/><g fill="${PAPER}">${dots}</g></svg>\n`);
writeFileSync(join(here, "../apps/recievr-site/public/favicon.svg"), readFileSync(join(here, "recievr-icon.svg")));
console.log("recievr-icon", `${r.cols}x${r.rows}`);
await browser.close();
