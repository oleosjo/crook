import { hostname, networkInterfaces } from 'node:os';
import { buildPairingUrl } from '@crook/shared';
import QRCode from 'qrcode';

const DEFAULT_PWA_PORT = 5174;

export interface PairingEnv {
  PWA_ORIGIN?: string;
  PWA_PORT?: string;
  GATEWAY_ORIGIN?: string;
  ALLOWED_HOSTS?: string;
  PORT?: string;
}

/**
 * The address a phone can actually reach this machine at.
 *
 * `HOST` is no help here: the gateway binds `::`, and "::" is not something you can put in a QR
 * code. So prefer the first name in ALLOWED_HOSTS — that is the hostname the vite dev server and
 * the gateway host check already agree on — and fall back to a LAN IP for setups where the phone
 * cannot resolve the host's name.
 */
export function resolveHostname(env: PairingEnv = process.env): string {
  const allowed = (env.ALLOWED_HOSTS ?? hostname())
    .split(',')
    .map(name => name.trim())
    .filter(Boolean);
  return allowed[0] ?? lanAddress() ?? 'localhost';
}

export function lanAddress(): string | null {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      return address.address;
    }
  }
  return null;
}

/** Where the phone loads Crook itself from — the vite dev/preview server, not the gateway. */
export function resolvePwaOrigin(env: PairingEnv = process.env): string {
  if (env.PWA_ORIGIN?.trim()) return env.PWA_ORIGIN.trim().replace(/\/+$/, '');
  const port = Number(env.PWA_PORT ?? DEFAULT_PWA_PORT);
  return `http://${resolveHostname(env)}:${port}`;
}

/** Where the phone sends API and WebSocket traffic. */
export function resolveGatewayOrigin(env: PairingEnv = process.env): string {
  if (env.GATEWAY_ORIGIN?.trim()) return env.GATEWAY_ORIGIN.trim().replace(/\/+$/, '');
  const port = Number(env.PORT ?? 3000);
  return `http://${resolveHostname(env)}:${port}`;
}

export function pairingUrl(token: string, env: PairingEnv = process.env): string {
  return buildPairingUrl(resolvePwaOrigin(env), {
    baseUrl: resolveGatewayOrigin(env),
    token,
  });
}

/**
 * Renders the pairing QR for a terminal.
 *
 * `small` uses half-block characters so the code fits in ~25 rows instead of ~50 — a full-size one
 * scrolls off the top of most terminals, which makes it unscannable in practice.
 */
export async function renderPairingQr(url: string): Promise<string> {
  return QRCode.toString(url, { type: 'terminal', small: true, errorCorrectionLevel: 'M' });
}

export async function printPairingQr(token: string, env: PairingEnv = process.env): Promise<void> {
  const url = pairingUrl(token, env);
  try {
    const qr = await renderPairingQr(url);
    console.log('\n[gateway] scan to pair your phone:');
    console.log(qr);
    console.log(`[gateway] pairing url: ${url}\n`);
  } catch (error) {
    console.warn('[gateway] could not render pairing QR:', error);
    console.log(`[gateway] pairing url: ${url}`);
  }
}
