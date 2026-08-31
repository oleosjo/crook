import { readPairingFragment } from '@crook/shared';
import { type GatewayConfig, saveConfig } from './config';

/**
 * Applies a scanned pairing QR, then scrubs it out of the URL.
 *
 * The scrub matters twice over: the fragment holds GATEWAY_SECRET, and a reload of a URL still
 * carrying it would silently overwrite whatever the user changed in Settings since scanning.
 */
export function consumePairingFragment(
  location: { hash: string } = window.location,
  scrub: () => void = defaultScrub,
): GatewayConfig | null {
  const payload = readPairingFragment(location.hash);
  if (!payload) return null;
  const config: GatewayConfig = { baseUrl: payload.baseUrl, token: payload.token };
  saveConfig(config);
  scrub();
  return config;
}

/**
 * A pairing payload out of whatever someone hands the app — a scanned QR, a pasted link, a link
 * they typed the visible half of.
 *
 * Deliberately forgiving about the shape and strict about the content. What arrives here has been
 * through a camera or a phone's paste buffer, so it may be a whole URL, a bare `#connect=…`
 * fragment, or the encoded payload on its own with everything around it lost; all three say the
 * same thing. What it may not be is anything that fails to decode into a base URL and a token,
 * which {@link readPairingFragment} settles.
 */
export function readPairingText(text: string): GatewayConfig | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidates = [hashOf(trimmed), trimmed, `connect=${trimmed}`];
  for (const candidate of candidates) {
    const payload = readPairingFragment(candidate);
    if (payload) return { baseUrl: payload.baseUrl, token: payload.token };
  }
  return null;
}

/** The fragment of a URL, or null if this is not a URL at all. */
function hashOf(text: string): string {
  try {
    return new URL(text).hash;
  } catch {
    return '';
  }
}

function defaultScrub(): void {
  const { pathname, search } = window.location;
  window.history.replaceState(null, '', `${pathname}${search}`);
}
