// Signature checks for provider webhooks, and small crypto helpers. No dependencies.
const enc = new TextEncoder();

export function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function hmac(alg: "SHA-1" | "SHA-256", key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const raw = (typeof key === "string" ? enc.encode(key) : key) as BufferSource;
  const k = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: alg }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Compares two strings in time that does not depend on where they differ.
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Resend signs webhooks with Svix: HMAC-SHA256 over "id.timestamp.body" with the base64 secret after "whsec_".
// The svix-signature header holds one or more space-separated "v1,<base64>" values.
export async function verifySvix(secret: string, headers: Headers, body: string, nowSec = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const id = headers.get("svix-id"), ts = headers.get("svix-timestamp"), sig = headers.get("svix-signature");
  if (!secret || !id || !ts || !sig) return false;
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(nowSec - t) > 300) return false;
  let key: Uint8Array;
  try {
    key = b64decode(secret.startsWith("whsec_") ? secret.slice(6) : secret);
  } catch {
    return false;
  }
  const expected = b64(await hmac("SHA-256", key, `${id}.${ts}.${body}`));
  return sig.split(" ").some((part) => {
    const i = part.indexOf(",");
    return i > 0 && part.slice(0, i) === "v1" && safeEqual(part.slice(i + 1), expected);
  });
}

// Twilio signs webhook requests: HMAC-SHA1 (key: auth token) over the full URL followed by each POST
// parameter name and value, sorted by name. The X-Twilio-Signature header holds the base64 result.
export async function twilioSignature(authToken: string, url: string, params: Record<string, string[]>): Promise<string> {
  let data = url;
  for (const k of Object.keys(params).sort()) {
    for (const v of params[k]) data += k + v;
  }
  return b64(await hmac("SHA-1", authToken, data));
}

export function formParams(body: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of new URLSearchParams(body)) (out[k] ??= []).push(v);
  return out;
}

// Twilio may have signed the URL with or without the default port, so accept either form.
export async function verifyTwilio(authToken: string, url: string, params: Record<string, string[]>, signature: string | null): Promise<boolean> {
  if (!authToken || !signature) return false;
  const u = new URL(url);
  const variants = new Set([url]);
  if (!u.port) {
    // URL() drops default ports, so build the string by hand.
    variants.add(`${u.protocol}//${u.hostname}:${u.protocol === "https:" ? 443 : 80}${u.pathname}${u.search}`);
  }
  for (const v of variants) {
    if (safeEqual(await twilioSignature(authToken, v, params), signature)) return true;
  }
  return false;
}
