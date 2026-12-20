// Sealing a sign-in on the server, for a captured sign-in (capture.ts): the owner typed it into the
// desktop, so the server held it in memory anyway, and seals it at once for every approved device.
// The same boxes as ui/vault-crypto.js makes in the browser (a test opens them there): an ephemeral
// ECDH P-256 key, HKDF-SHA-256 to an AES-GCM key, and the entry's id, platform, address and the
// device id as additional data. Only the devices' public keys are used; no device key is on the server.
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

const b64u = (buf: ArrayBuffer | Uint8Array) => Buffer.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf)).toString("base64url");

/** What a sealed box is bound to; must match ui/vault-crypto.js boxContext byte for byte. */
export const boxContext = (entry: { id: string; platform: string; url: string | null }, deviceId: string) =>
  enc.encode(`tandesk-vault:v1:${entry.id}:${entry.platform}:${entry.url ?? ""}:${deviceId}`);

/** Seal {username, password} of `entry` for one device's public ECDH key (JWK). */
export async function seal(entry: { id: string; platform: string; url: string | null }, device: { id: string; enc_key: JsonWebKey }, secret: { username: string; password: string }) {
  const devicePub = await subtle.importKey("jwk", device.enc_key, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const eph = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const ctx = boxContext(entry, device.id);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const shared = await subtle.deriveBits({ name: "ECDH", public: devicePub }, eph.privateKey, 256);
  const hkdf = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const key = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: iv, info: ctx }, hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const plain = enc.encode(JSON.stringify({ u: secret.username ?? "", p: secret.password }));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: ctx }, key, plain);
  plain.fill(0);
  const { kty, crv, x, y } = await subtle.exportKey("jwk", eph.publicKey);
  return { v: 1, epk: { kty, crv, x, y }, iv: b64u(iv), ct: b64u(ct) };
}
