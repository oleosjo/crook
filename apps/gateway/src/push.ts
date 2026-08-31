import webpush from 'web-push';
import { z } from 'zod';

export const pushSubscriptionSchema = z.object({
  endpoint: z.string().url(),
  expirationTime: z.number().nullish(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

interface PushNotificationPayload {
  title: string;
  body: string;
  url?: string | undefined;
  tag?: string | undefined;
}

interface StoredPushSubscription {
  endpoint: string;
  expirationTime: number | null;
  keys: { p256dh: string; auth: string };
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

function loadVapidKeys(): VapidKeys {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT ?? 'mailto:crook@localhost';
  if (publicKey && privateKey) {
    return { publicKey, privateKey, subject };
  }
  const keys = webpush.generateVAPIDKeys();
  console.warn(
    '[gateway] VAPID keys not set; generated ephemeral keys. ' +
      'Set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY to keep push subscriptions working across restarts.',
  );
  return { publicKey: keys.publicKey, privateKey: keys.privateKey, subject };
}

class PushNotifier {
  private readonly vapid: VapidKeys;
  private readonly subscriptions = new Map<string, StoredPushSubscription>();

  constructor() {
    this.vapid = loadVapidKeys();
    webpush.setVapidDetails(this.vapid.subject, this.vapid.publicKey, this.vapid.privateKey);
  }

  getPublicKey(): string {
    return this.vapid.publicKey;
  }

  get subscriptionCount(): number {
    return this.subscriptions.size;
  }

  addSubscription(subscription: StoredPushSubscription): void {
    this.subscriptions.set(subscription.endpoint, subscription);
  }

  removeSubscription(endpoint: string): void {
    this.subscriptions.delete(endpoint);
  }

  async notify(payload: PushNotificationPayload): Promise<void> {
    const body = JSON.stringify(payload);
    const results = await Promise.allSettled(
      [...this.subscriptions.values()].map(subscription =>
        webpush.sendNotification(subscription, body),
      ),
    );
    results.forEach((result, index) => {
      if (result.status !== 'fulfilled') {
        const subscription = [...this.subscriptions.values()][index];
        if (subscription && isDeadPushError(result.reason)) {
          this.subscriptions.delete(subscription.endpoint);
        }
      }
    });
  }
}

function isDeadPushError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { statusCode?: unknown };
  return (
    candidate.statusCode === 404 || candidate.statusCode === 410 || candidate.statusCode === 403
  );
}

export const pushNotifier = new PushNotifier();
