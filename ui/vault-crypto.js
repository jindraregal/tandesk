// The vault's cryptography, in the owner's browser only. No DOM here, so the tests run it in Node.
//
// A device holds two P-256 key pairs made with WebCrypto as non-extractable: ECDH to open sealed
// passwords, ECDSA to sign approvals of new devices. Only the public halves go to the server.
// An entry is sealed for each device on its own: an ephemeral ECDH key, HKDF-SHA-256 to an AES-GCM
// key, and the entry's id, platform and address as additional data, so a box moved to another
// entry (one that signs in somewhere else) no longer opens.
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** New device keys. The private halves can be stored (IndexedDB) and used, never exported. */
export async function makeDeviceKeys() {
  const ecdh = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const ecdsa = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const pub = async (k) => {
    const { kty, crv, x, y } = await subtle.exportKey("jwk", k);
    return { kty, crv, x, y };
  };
  return { ecdh, ecdsa, encKey: await pub(ecdh.publicKey), signKey: await pub(ecdsa.publicKey) };
}

/** What a sealed box is bound to. Must match on both sides byte for byte. */
export const boxContext = (entry, deviceId) => enc.encode(`tandesk-vault:v1:${entry.id}:${entry.platform}:${entry.url ?? ""}:${deviceId}`);

async function boxKey(privateKey, publicKey, salt, info, usage) {
  const shared = await subtle.deriveBits({ name: "ECDH", public: publicKey }, privateKey, 256);
  const hkdf = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info }, hkdf, { name: "AES-GCM", length: 256 }, false, [usage]);
}

/** Seal {username, password} of `entry` for one device's public ECDH key (JWK). */
export async function seal(entry, device, secret) {
  const devicePub = await subtle.importKey("jwk", device.enc_key, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const eph = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const ctx = boxContext(entry, device.id);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await boxKey(eph.privateKey, devicePub, iv, ctx, "encrypt");
  const plain = enc.encode(JSON.stringify({ u: secret.username ?? "", p: secret.password }));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: ctx }, key, plain);
  plain.fill(0);
  const { kty, crv, x, y } = await subtle.exportKey("jwk", eph.publicKey);
  return { v: 1, epk: { kty, crv, x, y }, iv: b64u(iv), ct: b64u(ct) };
}

/** Open a box with this device's private ECDH key. Throws if it was made for anything else. */
export async function open(entry, deviceId, privateKey, box) {
  if (box?.v !== 1) throw new Error("Unknown vault format.");
  const epk = await subtle.importKey("jwk", box.epk, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ctx = boxContext(entry, deviceId);
  const iv = unb64u(box.iv);
  const key = await boxKey(privateKey, epk, iv, ctx, "decrypt");
  const plain = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv, additionalData: ctx }, key, unb64u(box.ct)));
  const { u, p } = JSON.parse(dec.decode(plain));
  plain.fill(0);
  return { username: u, password: p };
}

/** The approval the server checks (vault.ts approvalMessage), signed with this device's ECDSA key. */
export async function signApproval(privateKey, device) {
  const msg = `tandesk-vault-approve:v1:${device.id}:${JSON.stringify(device.enc_key)}:${JSON.stringify(device.sign_key)}`;
  return b64u(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, enc.encode(msg)));
}

/** A short fingerprint of a device's keys, to compare by eye on both devices before approving. */
export async function fingerprint(device) {
  const h = new Uint8Array(await subtle.digest("SHA-256", enc.encode(JSON.stringify(device.enc_key) + JSON.stringify(device.sign_key))));
  return [...h.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join(" ").toUpperCase();
}
