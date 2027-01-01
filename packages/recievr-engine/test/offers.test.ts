/** Sale pages: pictures cleaned, the buyer's address kept back until they've paid, and nobody else's pictures shown. */
import type { EngineStore } from "../src/index.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanJpeg, checkDelivery, checkProfile, EngineError, IMAGE_LIMITS } from "../src/index.js";
import { deposit, usdcArb, world } from "./helpers.js";
import { PHOTO, PNG, PROGRESSIVE, TOO_WIDE } from "./pictures.js";

const bytes = (b64: string) => Buffer.from(b64, "base64");
const refused = (code: string, m?: RegExp) => (e: unknown) => e instanceof EngineError && e.code === code && (!m || m.test(e.message));
const BUYER = { name: "Ada Obi", contact: "+234 803 000 0000", address: "12 Marina Road\nLagos" };

test("a photo keeps its picture and loses where it was taken, the camera and any comment", () => {
  const raw = bytes(PHOTO);
  assert.ok(raw.includes("SecretCam") && raw.includes("home address"), "the fixture really carries them");
  const out = Buffer.from(cleanJpeg(raw));
  for (const x of ["SecretCam", "home address", "Exif"]) assert.ok(!out.includes(x), x);
  assert.deepEqual([out[0], out[1], out.at(-2), out.at(-1)], [0xff, 0xd8, 0xff, 0xd9]);
  assert.deepEqual(Buffer.from(cleanJpeg(out)), out, "clean stays as it is");
  assert.ok(cleanJpeg(bytes(PROGRESSIVE)).length > 100, "progressive pictures too");
});

test("PEN: anything that isn't one whole JPEG is refused, and nothing hides after the picture", () => {
  const raw = bytes(PHOTO);
  const tail = Buffer.concat([raw, Buffer.from("<script>alert(1)</script>")]);
  assert.ok(!Buffer.from(cleanJpeg(tail)).includes("script"));
  for (const bad of [bytes(PNG), Buffer.from("<svg onload=alert(1)>".padEnd(200)), raw.subarray(0, raw.length - 40), Buffer.alloc(200, 0xff), Buffer.concat([raw.subarray(0, 2), raw.subarray(-2), Buffer.alloc(200)])]) assert.throws(() => cleanJpeg(bad), refused("INVALID_REQUEST"));
  assert.throws(() => cleanJpeg(bytes(TOO_WIDE)), refused("INVALID_REQUEST", /too large/));
  assert.throws(() => cleanJpeg(Buffer.concat([raw, Buffer.alloc(IMAGE_LIMITS.bytes)])), refused("INVALID_REQUEST", /too large/));
  // Every single-byte change either still cleans or is refused in our own words: never a crash or an endless loop.
  for (let i = 0; i < raw.length; i++) {
    const m = Buffer.from(raw);
    m[i] = 0xff;
    try {
      cleanJpeg(m);
    } catch (e) {
      assert.ok(e instanceof EngineError, String(e));
    }
  }
});

test("a social account is a name, never a web address", () => {
  assert.deepEqual(checkProfile({ instagram: "@ada.bags", about: " Hand made\u202e " }), { instagram: "ada.bags", about: "Hand made" });
  for (const x of ["https://evil.example", "a/b", "a?b", "ada bags"]) assert.throws(() => checkProfile({ instagram: x }), refused("INVALID_REQUEST"));
});

test("a buyer's details need a name, a way to reach them and an address", () => {
  assert.deepEqual(checkDelivery(BUYER), BUYER);
  for (const x of [undefined, { ...BUYER, name: "" }, { ...BUYER, contact: "call me" }, { ...BUYER, address: "Lagos" }]) assert.throws(() => checkDelivery(x), refused("INVALID_REQUEST"));
});

test("a sale page asks where to deliver, and the business sees it only once it's paid", async () => {
  const w = await world();
  const m = w.reg.merchant;
  const pic = await w.engine.addImage(m.id, bytes(PHOTO));
  const link = await w.engine.createLink(m.id, { label: "Leather bag", amountCents: 12_000, page: { description: "Brown", photos: [pic.id], delivery: true } });
  await assert.rejects(w.engine.openLink(link.id, "1.1.1.1"), refused("INVALID_REQUEST"), "no address, no checkout");
  const token = (await w.engine.openLink(link.id, "1.1.1.1", undefined, BUYER)).checkout_url.split("#")[1] as string;
  const read = async () => (await w.engine.recentSessions(m.id, 1))[0]!;
  assert.deepEqual((await read()).delivery, BUYER);
  assert.equal(w.engine.deliveryOf(await read()), null, "not before it's paid");
  const v = await w.engine.quote(token, { chain: "arbitrum", token: usdcArb.address, mode: "deposit" });
  assert.ok(!JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x)).includes("Marina"), "and never on the checkout");
  await w.engine.ingestDeposit("arbitrum", v.quote!.depositAddress!, deposit({ token: usdcArb.address, amount: BigInt(v.amountCents) * 10_000n, depth: 500, seenAt: w.now() }));
  await w.engine.tick();
  assert.deepEqual(w.engine.deliveryOf(await read()), BUYER);
  assert.ok(w.sent.length > 0 && !w.sent.some((x) => x.body.includes("Marina")), "webhooks don't carry it");
});

test("an address nobody paid with is deleted once the payment can no longer arrive", async () => {
  const w = await world();
  const link = await w.engine.createLink(w.reg.merchant.id, { label: "Bag", amountCents: 5000, page: { description: "Brown", delivery: true } });
  await w.engine.openLink(link.id, "1.1.1.1", undefined, BUYER);
  const read = async () => (await w.engine.recentSessions(w.reg.merchant.id, 1))[0]!;
  w.advance(2 * 86_400_000);
  await w.engine.tick();
  await w.engine.tick();
  assert.equal((await read()).state, "expired");
  assert.ok((await read()).delivery, "a late payment could still come");
  w.advance(7 * 86_400_000);
  await w.engine.tick();
  assert.equal((await read()).delivery, undefined);
});

test("pictures: only the project's own, shown only while a live page uses them, and unused ones go", async () => {
  const w = await world();
  const m = w.reg.merchant;
  const a = await w.engine.addImage(m.id, bytes(PHOTO));
  assert.equal(await w.engine.publicImage(a.id), null, "not public until a page shows it");
  const link = await w.engine.createLink(m.id, { label: "Bag", amountCents: 5000, page: { photos: [a.id] } });
  assert.ok(await w.engine.publicImage(a.id));
  await w.engine.setLinkActive(m.id, link.id, false);
  assert.equal(await w.engine.publicImage(a.id), null, "turned off, gone");
  await w.engine.setLinkActive(m.id, link.id, true);

  const other = (await w.engine.registerMerchant({ name: "Other", domain: "other.example", webhookUrl: "https://other.example/h", allowedOrigins: ["https://other.example"], settlement: { chain: "arbitrum", symbol: "USDC", address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" } })).merchant;
  await assert.rejects(w.engine.setProfile(other.id, { logo: a.id }), refused("INVALID_REQUEST"));
  await assert.rejects(w.engine.createLink(other.id, { label: "Bag", amountCents: 5000, page: { photos: [a.id] } }), refused("INVALID_REQUEST"));
  assert.equal(await w.engine.imageFor(other.id, a.id), null);

  const b = await w.engine.addImage(m.id, bytes(PHOTO));
  await w.engine.setLinkPage(m.id, link.id, { photos: [b.id], description: "New photo" });
  w.advance(2 * 86_400_000);
  await w.engine.addImage(m.id, bytes(PHOTO));
  assert.equal(await w.engine.imageFor(m.id, a.id), null, "the replaced one was deleted");
  assert.ok(await w.engine.publicImage(b.id), "the one in use stays");
  await assert.rejects(w.engine.createLink(m.id, { label: "Bill", amountCents: 5000, once: true, page: { description: "x" } }), refused("INVALID_REQUEST"));
});

test("a buyer's address is deleted 90 days after they paid, and not a day before", async () => {
  const w = await world();
  const m = w.reg.merchant;
  const link = await w.engine.createLink(m.id, { label: "Bag", amountCents: 5000, page: { description: "Brown", delivery: true } });
  await w.engine.openLink(link.id, "1.1.1.1", undefined, BUYER);
  const id = (await w.engine.recentSessions(m.id, 1))[0]!.id;
  const store = (w.engine as unknown as { store: EngineStore }).store;
  const st = (await store.getSession(id))!;
  await store.saveSession({ ...st.value, state: "settled", history: [...st.value.history, { at: w.now(), event: "payment_confirmed", state: "paid" }, { at: w.now(), event: "settled_direct", state: "settled" }] }, st.version, []);
  const read = async () => (await store.getSession(id))!.value.delivery;
  w.advance(89 * 86_400_000);
  assert.equal(await w.engine.forgetDeliveries(), 0);
  assert.deepEqual(await read(), BUYER);
  w.advance(2 * 86_400_000);
  assert.equal(await w.engine.forgetDeliveries(), 1);
  assert.equal(await read(), undefined);
  assert.equal(await w.engine.forgetDeliveries(), 0);
});
