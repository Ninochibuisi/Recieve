/**
 * A software passkey for tests: does exactly what a phone or security key
 * does (ES256, "none" attestation, user verification flags, a signature
 * counter), so the server's real verifier can be exercised end to end.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";

type Json = Record<string, unknown>;

/* minimal CBOR: unsigned and negative ints, byte strings, text, maps */
function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(n, 1);
  return b;
}
function cbor(v: unknown): Buffer {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error("unsupported");
}

const b64u = (b: Buffer) => b.toString("base64url");
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

export class SoftPasskey {
  readonly rawId = randomBytes(20); // the size phones and laptops use
  readonly id = b64u(this.rawId);
  private readonly key: KeyObject;
  private readonly pub: KeyObject;
  counter = 0;
  userHandle: string | null = null;

  constructor(
    readonly origin: string,
    readonly rpID: string,
    readonly opts: { userVerified?: boolean } = {},
  ) {
    const k = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.key = k.privateKey;
    this.pub = k.publicKey;
  }

  private flags(at: boolean) {
    return 0x01 | (this.opts.userVerified === false ? 0 : 0x04) | (at ? 0x40 : 0);
  }
  private count() {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(++this.counter);
    return b;
  }

  /** navigator.credentials.create() */
  create(options: Json, origin = this.origin): Json {
    const user = options.user as { id: string };
    this.userHandle = user.id;
    const jwk = this.pub.export({ format: "jwk" }) as { x: string; y: string };
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(this.rawId.length);
    const authData = Buffer.concat([sha256((options.rp as { id: string }).id ?? this.rpID), Buffer.from([this.flags(true)]), this.count(), Buffer.alloc(16), idLen, this.rawId, cose]);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false }));
    const att = cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
    return { id: this.id, rawId: this.id, type: "public-key", response: { clientDataJSON: b64u(clientData), attestationObject: b64u(att), transports: ["internal", "hybrid"] }, clientExtensionResults: {}, authenticatorAttachment: "platform" };
  }

  /** navigator.credentials.get() */
  get(options: Json, origin = this.origin, counter?: number): Json {
    if (counter !== undefined) this.counter = counter - 1;
    const authData = Buffer.concat([sha256(this.rpID), Buffer.from([this.flags(false)]), this.count()]);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin: false }));
    const sig = createSign("sha256").update(Buffer.concat([authData, sha256(clientData)])).sign(this.key);
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(sig), ...(this.userHandle ? { userHandle: this.userHandle } : {}) },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }
}
