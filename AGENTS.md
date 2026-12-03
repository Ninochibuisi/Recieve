# Working in the Recieve repo

Recieve is a standalone service. It knows nothing about any project that uses it;
projects (Senfive included) talk to it only through the API, the server SDK and
signed webhooks.

- `docs/recieve.md` is the map. Read it before changing how parts talk.
- Money is integer cents everywhere; token amounts are integer base units (bigint).
- The signer is the only thing that moves funds. The API and engine never hold
  private keys; deposit addresses come from extended public keys only.
- The token catalog lives in `packages/recieve-core/src/catalog.ts`. Chains,
  tokens, confirmations and settlement assets change there and nowhere else.
- Records are encrypted at rest. Lookup columns hold keyed hashes, never values.
- Customer-facing copy is plain language: no vendor names, internal system
  names, status codes or em dashes.
- Verify against the real chain event, not an internal flag, before any action
  with money attached.
- Dry-run any bulk write first and sample every category of its output.
- Owner dashboard sign-in is passkey only. Never add a password, email link or
  any other way in.
