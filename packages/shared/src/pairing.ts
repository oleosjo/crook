/**
 * The pairing handshake behind the setup QR code.
 *
 * The gateway prints a QR containing the PWA's own URL with the pairing payload in the *fragment*.
 * The fragment is the point: a query string would be sent to whatever server hosts the PWA and land
 * in its access log, and the payload carries GATEWAY_SECRET. A fragment never leaves the browser.
 */

export const PAIRING_FRAGMENT_KEY = 'connect';
const PAIRING_VERSION = 1;

export interface PairingPayload {
  /** Gateway base URL the phone should talk to, e.g. `http://desk:3177`. */
  baseUrl: string;
  /** The gateway's bearer token (GATEWAY_SECRET). */
  token: string;
}

interface WirePayload {
  v: number;
  u: string;
  t: string;
}

function toBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): string {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, '='));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodePairingPayload(payload: PairingPayload): string {
  const wire: WirePayload = { v: PAIRING_VERSION, u: payload.baseUrl, t: payload.token };
  return toBase64Url(JSON.stringify(wire));
}

export function decodePairingPayload(encoded: string): PairingPayload | null {
  try {
    const parsed = JSON.parse(fromBase64Url(encoded)) as Partial<WirePayload>;
    if (parsed.v !== PAIRING_VERSION) return null;
    if (typeof parsed.u !== 'string' || typeof parsed.t !== 'string') return null;
    const baseUrl = parsed.u.trim();
    const token = parsed.t.trim();
    if (!baseUrl || !token) return null;
    return { baseUrl, token };
  } catch {
    return null;
  }
}

/** The full URL the QR encodes: the PWA's origin carrying the payload in its fragment. */
export function buildPairingUrl(pwaOrigin: string, payload: PairingPayload): string {
  const url = new URL(pwaOrigin);
  url.hash = `${PAIRING_FRAGMENT_KEY}=${encodePairingPayload(payload)}`;
  return url.toString();
}

/** Reads a pairing payload out of a `#connect=…` fragment, ignoring anything else in it. */
export function readPairingFragment(hash: string): PairingPayload | null {
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!fragment) return null;
  const params = new URLSearchParams(fragment);
  const encoded = params.get(PAIRING_FRAGMENT_KEY);
  return encoded ? decodePairingPayload(encoded) : null;
}
