import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { authMiddleware } from './auth.ts';
import { createChatRoutes } from './chat/routes.ts';
import { chatRegistry } from './chat/runtime.ts';
import { pushNotifier, pushSubscriptionSchema } from './push.ts';

export const routes = new Hono()
  .use('/api/*', authMiddleware)
  .get('/api/health', c => c.json({ ok: true }))
  .get('/api/push/vapid-public-key', c => c.json({ publicKey: pushNotifier.getPublicKey() }))
  .post('/api/push/subscribe', zValidator('json', pushSubscriptionSchema), async c => {
    const params = c.req.valid('json');
    pushNotifier.addSubscription({
      endpoint: params.endpoint,
      expirationTime: params.expirationTime ?? null,
      keys: params.keys,
    });
    return c.json({ ok: true });
  })
  .delete('/api/push/subscribe', async c => {
    const { endpoint } = (await c.req.json()) as { endpoint: string };
    if (!endpoint) return c.json({ error: { code: 'invalid', message: 'endpoint required' } }, 400);
    pushNotifier.removeSubscription(endpoint);
    return c.json({ ok: true });
  })
  .route('/api/chat', createChatRoutes(chatRegistry));
