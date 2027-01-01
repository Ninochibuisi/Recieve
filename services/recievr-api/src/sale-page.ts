/** The public page for one thing on sale: photos, price, who is selling, and where to send it. No script at all. */
import type { Delivery, SalePage, ShopProfile } from "@recievr/engine";

export type SalePageInput = {
  id: string;
  /** The page's own full address, for previews in chat apps. */
  url: string;
  label: string;
  merchantName: string;
  merchantDomain: string;
  price: string;
  custom?: { from: string; to: string };
  page: SalePage;
  profile?: ShopProfile;
  color?: string;
  feeAdded: boolean;
  testMode: boolean;
  given?: Partial<Delivery> & { amount?: string };
  problem?: string;
  /** A payment this browser already started here. */
  earlier?: { words: string; link: string; url: string; paid: boolean };
};

const esc = (x: string) => x.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The shop's colour, darkened until white words on it are easy to read. */
export function buttonColor(hex: string | undefined): string {
  let c = [1, 3, 5].map((i) => Number.parseInt((/^#[0-9a-f]{6}$/i.test(hex ?? "") ? (hex as string) : "#0b0d14").slice(i, i + 2), 16));
  const lum = (v: number[]) => v.map((x) => x / 255).map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)).reduce((a, x, i) => a + x * ([0.2126, 0.7152, 0.0722][i] as number), 0);
  while (1.05 / (lum(c) + 0.05) < 4.5) c = c.map((x) => Math.floor(x * 0.94));
  return `#${c.map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

const CSS = `:root{--pg:#eef0f3;--cd:#fff;--tr:#e3e6eb;--wl:#f4f5f8;--t1:#0b0d14;--t2:#454c5a;--ln:#dde0e6;color-scheme:light dark}@media(prefers-color-scheme:dark){:root{--pg:#0b0d14;--cd:#171a24;--tr:#222633;--wl:#1e222e;--t1:#f2f4f8;--t2:#c3c8d4;--ln:#2c3140}}
*{box-sizing:border-box}body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:var(--pg);color:var(--t1);-webkit-text-size-adjust:100%;-webkit-font-smoothing:antialiased}main{max-width:1000px;margin:0 auto;padding:14px;display:grid;gap:12px}
.shop{display:flex;align-items:center;gap:12px;min-width:0;padding:4px 6px}.mark{width:46px;height:46px;border-radius:15px;object-fit:cover;flex:none;background:#d4f36a;color:#0b0d14;display:grid;place-items:center;font-weight:600}.shop div{min-width:0}.shop b,.shop span{display:block;overflow-wrap:anywhere}.shop b{font-weight:600}.shop span{font-size:14px;color:var(--t2)}.shop .mark{display:grid;color:#0b0d14;font-size:18px}
.photos{display:flex;gap:6px;overflow-x:auto;scroll-snap-type:x mandatory;border-radius:30px;background:var(--tr);scrollbar-width:none}.photos:focus-visible{outline:3px solid var(--t1);outline-offset:2px}.photos img{display:block;flex:0 0 100%;width:100%;aspect-ratio:1;object-fit:contain;scroll-snap-align:center}.photos.many img{flex-basis:88%;width:88%}
.card{background:var(--cd);border-radius:30px;padding:24px 20px;min-width:0}h1{font-size:22px;line-height:1.25;margin:0;font-weight:500;letter-spacing:-.015em;overflow-wrap:anywhere}.price{font-size:46px;line-height:1.1;font-weight:500;letter-spacing:-.045em;margin:6px 0 0;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}.small{font-size:14px;color:var(--t2);margin:6px 0 0}.about{white-space:pre-line;overflow-wrap:anywhere;margin:18px 0 0;color:var(--t2)}.about b{color:var(--t1)}
form{margin-top:22px;display:grid;gap:14px}label{display:block;font-weight:500;font-size:14px;margin-bottom:6px}input,textarea{width:100%;font:inherit;padding:14px 16px;border:0;box-shadow:inset 0 0 0 1px var(--ln);border-radius:16px;background:var(--wl);color:inherit}textarea{min-height:96px;resize:vertical}input:focus,textarea:focus{outline:0;box-shadow:inset 0 0 0 2px var(--t1)}
button{width:100%;min-height:60px;font:inherit;font-size:17px;font-weight:600;padding:12px;border:0;border-radius:999px;background:var(--b);color:#fff;cursor:pointer;-webkit-tap-highlight-color:transparent}button:active{transform:scale(.98)}button:focus-visible{outline:3px solid var(--t1);outline-offset:3px}@media(prefers-color-scheme:dark){button{box-shadow:0 0 0 1px #ffffff2e}}.err{color:#b02318;margin:0}@media(prefers-color-scheme:dark){.err{color:#ff9a8f}}.test{background:#e9f8bd;color:#3d5606;border-radius:18px;padding:12px 16px;margin:0;font-size:14px}.was{background:#e9f8bd;color:#3d5606;border-radius:18px;padding:14px 16px;margin:18px 0 0;display:flex;flex-wrap:wrap;gap:4px 12px;justify-content:space-between}.was a{font-weight:600}.links{display:flex;flex-wrap:wrap;gap:8px 16px;margin-top:12px;font-size:14px}a{color:inherit}footer{font-size:14px;color:var(--t2);text-align:center;padding:8px 0 18px}
@media(min-width:760px){main{grid-template-columns:1.1fr 1fr;align-items:start;padding:32px 24px;gap:14px}.card{padding:30px}.wide{grid-column:1/-1}.solo{grid-column:1/-1;max-width:520px;margin:0 auto;width:100%}}`;

export function salePageHtml(x: SalePageInput): string {
  const { page, profile = {} } = x;
  const given = x.given ?? {};
  const base = new URL(x.url).origin;
  const social = ([["instagram", "Instagram", "https://www.instagram.com/"], ["tiktok", "TikTok", "https://www.tiktok.com/@"], ["x", "X", "https://x.com/"]] as const).flatMap(([k, name, at]) => (profile[k] ? [`<a href="${at}${encodeURIComponent(profile[k] as string)}" target="_blank" rel="noopener noreferrer nofollow">${name}: @${esc(profile[k] as string)}</a>`] : []));
  const many = page.photos.length > 1;
  const photos = page.photos.map((p, i) => `<img src="/img/${esc(p)}" alt="${esc(many ? `${x.label}, photo ${i + 1} of ${page.photos.length}` : x.label)}">`).join("");
  const field = (id: "name" | "contact" | "address" | "amount", label: string, extra: string, area = false) =>
    `<div><label for="${id}">${label}</label>${area ? `<textarea id="${id}" name="${id}" ${extra}>${esc(given[id] ?? "")}</textarea>` : `<input id="${id}" name="${id}" value="${esc(given[id] ?? "")}" ${extra}>`}</div>`;
  const summary = (page.description ?? `Sold by ${x.merchantName}`).replace(/\s+/g, " ").slice(0, 160);
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(x.label)}, ${esc(x.merchantName)}</title>` +
    `<meta property="og:type" content="website"><meta property="og:title" content="${esc(`${x.label}, ${x.price}`)}"><meta property="og:description" content="${esc(summary)}"><meta property="og:site_name" content="${esc(x.merchantName)}"><meta property="og:url" content="${esc(x.url)}">` +
    (page.photos[0] ? `<meta property="og:image" content="${esc(`${base}/img/${page.photos[0]}`)}"><meta name="twitter:card" content="summary_large_image">` : "") +
    `<style>:root{--b:${buttonColor(x.color)}}${CSS}</style></head><body><main>` +
    (x.testMode ? `<p class="test wide">Test page. No real money can be paid here.</p>` : "") +
    `<header class="shop wide">${profile.logo ? `<img class="mark" src="/img/${esc(profile.logo)}" alt="">` : `<span class="mark" aria-hidden="true">${esc([...x.merchantName][0] ?? "")}</span>`}<div><b>${esc(x.merchantName)}</b>${x.merchantDomain ? `<span>${esc(x.merchantDomain)}</span>` : ""}</div></header>` +
    (photos ? `<section class="photos${many ? " many" : ""}"${many ? ' tabindex="0" role="group" aria-label="Photos, scroll sideways for more"' : ""}>${photos}</section>` : "") +
    `<section class="card${photos ? "" : " solo"}"><h1>${esc(x.label)}</h1><p class="price">${esc(x.price)}</p>` +
    (x.feeAdded ? `<p class="small">A service fee is added at checkout.</p>` : "") +
    (page.description ? `<p class="about">${esc(page.description)}</p>` : "") +
    (x.earlier ? `<p class="was" role="status"><span>${esc(x.earlier.words)}</span><a href="${esc(x.earlier.url)}">${esc(x.earlier.link)}</a></p>` : "") +
    `<form method="post" action="/l/${esc(x.id)}/buy">` +
    (x.custom ? field("amount", `Amount in dollars, ${esc(x.custom.from)} to ${esc(x.custom.to)}`, `inputmode="decimal" autocomplete="off" required maxlength="20"`) : "") +
    (page.delivery
      ? field("name", "Your name", `autocomplete="name" required maxlength="100"`) +
        field("contact", "Phone or email", `autocomplete="email" required maxlength="120"`) +
        field("address", "Delivery address", `autocomplete="street-address" required maxlength="400"`, true) +
        `<p class="small">Only ${esc(x.merchantName)} sees this, once you've paid. Deleted after 90 days.</p>`
      : "") +
    (x.problem ? `<p class="err" role="alert">${esc(x.problem)}</p>` : "") +
    `<button type="submit">${x.earlier?.paid ? "Buy another" : x.custom ? "Continue to payment" : `Pay ${esc(x.price)}`}</button></form>` +
    (profile.about || social.length ? `<div class="about"><b>About ${esc(x.merchantName)}</b>${profile.about ? `<br>${esc(profile.about)}` : ""}${social.length ? `<div class="links">${social.join("")}</div>` : ""}</div>` : "") +
    `</section><footer class="wide">Payments by Recievr. Sold by ${esc(x.merchantName)}.</footer></main></body></html>`
  );
}
