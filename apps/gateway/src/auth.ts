import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context, Next } from 'hono';

const DEFAULT_SECRET_LENGTH = 32;

let cachedSecret: string | null = null;

export function getGatewaySecret(): string {
  if (cachedSecret) return cachedSecret;
  const fromEnv = process.env.GATEWAY_SECRET;
  if (fromEnv) {
    cachedSecret = fromEnv;
  } else {
    cachedSecret = randomBytes(DEFAULT_SECRET_LENGTH).toString('hex');
    console.warn(
      '[gateway] GATEWAY_SECRET not set; generated ephemeral secret. ' +
        'Set GATEWAY_SECRET to keep clients working across restarts.',
    );
  }
  return cachedSecret;
}

/**
 * Compared byte-for-byte in constant time, rather than with `===`.
 *
 * A native string compare returns on the first differing byte, so how long the answer takes says
 * how much of the secret a guess got right — and this token is the only thing between the network
 * and a shell. The length is compared first and separately: `timingSafeEqual` throws on mismatched
 * lengths, and a secret's length is not the part worth hiding.
 */
export function isAuthorized(token: string | undefined | null): boolean {
  if (typeof token !== 'string') return false;
  const expected = Buffer.from(getGatewaySecret(), 'utf8');
  const offered = Buffer.from(token, 'utf8');
  if (expected.length !== offered.length) return false;
  return timingSafeEqual(expected, offered);
}

export async function authMiddleware(c: Context, next: Next) {
  const header = c.req.header('Authorization');
  const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
  if (!isAuthorized(token)) {
    return c.json({ error: { code: 'unauthorized', message: 'invalid bearer token' } }, 401);
  }
  await next();
}
