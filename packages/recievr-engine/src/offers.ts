/**
 * Sale pages: a payment link with photos, a description and the business's own look, for selling one thing without a
 * website. The link still makes an ordinary checkout; nothing here touches how money moves.
 */
import { EngineError } from "./engine.js";

/** Photos and logos arrive as JPEG, made small by the dashboard first. */
export const IMAGE_LIMITS = { bytes: 300_000, side: 2000, perProject: 200, photos: 4, orphanMs: 86_400_000 } as const;
export const IMAGE_ID = /^imgt?_[A-Za-z0-9_-]{6,64}$/;
export type StoredImage = { id: string; merchantId: string; data: Uint8Array; createdAt: Date };

/** What a business shows of itself on its sale pages and checkout. */
export type ShopProfile = { logo?: string; about?: string; instagram?: string; tiktok?: string; x?: string };
/** What a sale page shows, and whether it asks where to send the goods. */
export type SalePage = { description?: string; photos: string[]; delivery?: boolean };
/** Where a buyer wants it sent. Sealed with the payment, and shown to the business only once it's paid. */
export type Delivery = { name: string; contact: string; address: string };

const refuse = (m: string) => new EngineError("INVALID_REQUEST", m);

/** Text a person typed, with line breaks kept and every other control or direction-changing character gone. */
export function cleanPassage(x: unknown, max: number): string {
  return String(x ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, max);
}

const HANDLES = { instagram: /^[A-Za-z0-9._]{1,30}$/, tiktok: /^[A-Za-z0-9._]{2,24}$/, x: /^[A-Za-z0-9_]{1,15}$/ } as const;
export function checkProfile(input: ShopProfile): ShopProfile {
  const out: ShopProfile = {};
  const about = cleanPassage(input.about, 300);
  if (about) out.about = about;
  for (const k of ["instagram", "tiktok", "x"] as const) {
    // A name only, never a web address: the link is built here, so it can't lead anywhere else.
    const h = String(input[k] ?? "").trim().replace(/^@/, "");
    if (!h) continue;
    if (!HANDLES[k].test(h)) throw refuse(`Give your ${k === "x" ? "X" : k === "tiktok" ? "TikTok" : "Instagram"} name only, like @yourshop.`);
    out[k] = h;
  }
  if (input.logo) out.logo = input.logo;
  return out;
}

export function checkPage(input: { description?: string; photos?: string[]; delivery?: boolean }): SalePage {
  const photos = [...new Set(input.photos ?? [])];
  if (photos.length > IMAGE_LIMITS.photos) throw refuse(`A sale page can have up to ${IMAGE_LIMITS.photos} photos.`);
  const description = cleanPassage(input.description, 2000);
  if (!photos.length && !description) throw refuse("Add a photo or a description for the sale page.");
  return { photos, ...(description ? { description } : {}), ...(input.delivery ? { delivery: true } : {}) };
}

export function checkDelivery(input: Partial<Delivery> | undefined): Delivery {
  const one = (x: unknown, max: number) => cleanPassage(x, max).replace(/\n/g, " ");
  const name = one(input?.name, 100);
  const contact = one(input?.contact, 120);
  const address = cleanPassage(input?.address, 400);
  if (name.length < 2 || !/\p{L}/u.test(name)) throw refuse("Enter your full name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) && !(/^\+?[\d\s().-]+$/.test(contact) && contact.replace(/\D/g, "").length >= 7)) throw refuse("Enter a phone number or email the shop can reach you on.");
  if (address.length < 8) throw refuse("Enter the full address to deliver to.");
  return { name, contact, address };
}

/**
 * Checks a JPEG really is one and rebuilds it with only what's needed to draw it. Phones write where a photo was
 * taken into the file; that, and anything else tucked in beside or after the picture, is dropped here.
 */
export function cleanJpeg(input: Uint8Array): Uint8Array {
  const bad = () => refuse("That picture couldn't be read. Try another one.");
  const b = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (b.length > IMAGE_LIMITS.bytes) throw refuse("That picture is too large. Try a smaller one.");
  if (b.length < 100 || b[0] !== 0xff || b[1] !== 0xd8) throw bad();
  const keep: Buffer[] = [b.subarray(0, 2)];
  let i = 2;
  let sized = false;
  for (;;) {
    while (b[i] === 0xff && b[i + 1] === 0xff) i++;
    if (i + 2 > b.length || b[i] !== 0xff) throw bad();
    const m = b[i + 1] as number;
    if (m === 0xd9) {
      if (!sized || keep.length < 3) throw bad();
      keep.push(b.subarray(i, i + 2));
      return Buffer.concat(keep);
    }
    // Only marker segments that carry a length may stand between scans.
    if (m < 0xc0 || (m >= 0xd0 && m <= 0xd8)) throw bad();
    if (i + 4 > b.length) throw bad();
    const len = b.readUInt16BE(i + 2);
    const end = i + 2 + len;
    if (len < 2 || end > b.length) throw bad();
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (len < 8) throw bad();
      const [h, w] = [b.readUInt16BE(i + 5), b.readUInt16BE(i + 7)];
      if (sized || h < 1 || w < 1) throw bad();
      if (h > IMAGE_LIMITS.side || w > IMAGE_LIMITS.side) throw refuse("That picture is too large. Try a smaller one.");
      sized = true;
    }
    // Tables, sizes and scans stay. App data (camera, place, previews) and comments go, except Adobe's colour note.
    const adobe = m === 0xee && len === 14 && b.subarray(i + 4, i + 9).toString("latin1") === "Adobe";
    if (!(m >= 0xe0 && m <= 0xef) && m !== 0xfe) keep.push(b.subarray(i, end));
    else if (adobe) keep.push(b.subarray(i, end));
    i = end;
    if (m === 0xda) {
      if (!sized) throw bad();
      // The picture itself runs to the next real marker.
      const from = i;
      while (i + 1 < b.length && !(b[i] === 0xff && b[i + 1] !== 0 && b[i + 1] !== 0xff && !((b[i + 1] as number) >= 0xd0 && (b[i + 1] as number) <= 0xd7))) i++;
      if (i + 1 >= b.length) throw bad();
      keep.push(b.subarray(from, i));
    }
  }
}
