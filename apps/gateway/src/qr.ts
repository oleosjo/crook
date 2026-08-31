/**
 * Reprints the pairing QR without starting the gateway, for when the startup one has scrolled away.
 *
 * Only useful with a persistent GATEWAY_SECRET: without one the running gateway generated an
 * ephemeral secret this process knows nothing about, and pairing against a made-up token would
 * silently fail on the phone, so refuse instead.
 */
import { printPairingQr } from './pairing.ts';

const secret = process.env.GATEWAY_SECRET;
if (!secret) {
  console.error(
    '[gateway] GATEWAY_SECRET is not set, so the running gateway is using an ephemeral secret. ' +
      'Set GATEWAY_SECRET in apps/gateway/.env and restart it to pair by QR.',
  );
  process.exit(1);
}

await printPairingQr(secret);
