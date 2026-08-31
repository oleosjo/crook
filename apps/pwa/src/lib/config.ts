const STORAGE_KEY = 'herdr.gateway.config';

export interface GatewayConfig {
  baseUrl: string;
  token: string;
}

function envConfig(): Partial<GatewayConfig> {
  return {
    baseUrl: import.meta.env.VITE_GATEWAY_URL ?? undefined,
  };
}

export function loadConfig(): GatewayConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<GatewayConfig>;
      return {
        baseUrl: parsed.baseUrl?.trim() || 'http://localhost:3000',
        token: parsed.token?.trim() || '',
      };
    }
  } catch {
    // fall through to defaults
  }
  const env = envConfig();
  return {
    baseUrl: env.baseUrl?.trim() || 'http://localhost:3000',
    token: env.token?.trim() || '',
  };
}

export function saveConfig(config: GatewayConfig): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
}

export function transportBaseUrl(
  baseUrl: string,
  pageOrigin = typeof window === 'undefined' ? null : window.location.origin,
  development = import.meta.env.DEV,
): string {
  const normalized = baseUrl.replace(/\/+$/, '');
  if (!development || !pageOrigin) return normalized;
  try {
    const gateway = new URL(normalized);
    const page = new URL(pageOrigin);
    return gateway.hostname === page.hostname ? page.origin : normalized;
  } catch {
    return normalized;
  }
}

export function toWsUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws';
  return url.toString();
}
