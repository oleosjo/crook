const ENABLED_KEY = 'herdr.push.enabled';

export interface PushStatus {
  supported: boolean;
  permission: NotificationPermission;
  subscribed: boolean;
  error: string | null;
}

function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function getRegistration(): Promise<ServiceWorkerRegistration> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    throw new Error('service worker unavailable');
  }
  return navigator.serviceWorker.ready;
}

async function findSubscription(): Promise<PushSubscription | null> {
  const registration = await getRegistration();
  return registration.pushManager.getSubscription();
}

export function isPushSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function isEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) === 'true';
  } catch {
    return false;
  }
}

export async function getStatus(): Promise<PushStatus> {
  if (!isPushSupported()) {
    return { supported: false, permission: 'denied', subscribed: false, error: null };
  }
  const permission = Notification.permission;
  let subscribed = false;
  let error: string | null = null;
  try {
    subscribed = (await findSubscription()) !== null;
  } catch (caught) {
    error = caught instanceof Error ? caught.message : 'push unavailable';
  }
  return { supported: true, permission, subscribed, error };
}

export async function enablePush(baseUrl: string, token: string): Promise<PushStatus> {
  if (!isPushSupported()) {
    return { supported: false, permission: 'denied', subscribed: false, error: null };
  }
  try {
    if (Notification.permission === 'default') {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        return { supported: true, permission, subscribed: false, error: null };
      }
    }
    if (Notification.permission !== 'granted') {
      return {
        supported: true,
        permission: Notification.permission,
        subscribed: false,
        error: null,
      };
    }
    const registration = await getRegistration();
    const res = await pushRequest(baseUrl, token, '/api/push/vapid-public-key');
    if (!res.ok) throw new Error(`fetching vapid key failed (${res.status})`);
    const body = (await res.json()) as { publicKey?: unknown };
    if (typeof body.publicKey !== 'string')
      throw new Error('gateway returned an invalid vapid key');
    const existing = await registration.pushManager.getSubscription();
    const subscription =
      existing ??
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(body.publicKey),
      }));
    const subJson = subscription.toJSON() as {
      endpoint: string;
      expirationTime: number | null;
      keys: { p256dh: string; auth: string };
    };
    const sub = await pushRequest(baseUrl, token, '/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(subJson),
    });
    if (!sub.ok) throw new Error(`registering subscription failed (${sub.status})`);
    try {
      localStorage.setItem(ENABLED_KEY, 'true');
    } catch {
      // storage may be unavailable; ignore
    }
    return { supported: true, permission: 'granted', subscribed: true, error: null };
  } catch (caught) {
    const error = caught instanceof Error ? caught.message : 'enable failed';
    return { supported: true, permission: Notification.permission, subscribed: false, error };
  }
}

export async function disablePush(baseUrl: string, token: string): Promise<void> {
  try {
    localStorage.removeItem(ENABLED_KEY);
  } catch {
    // ignore storage errors
  }
  try {
    const registration = await getRegistration();
    const subscription = await registration.pushManager.getSubscription();
    if (subscription) {
      await pushRequest(baseUrl, token, '/api/push/subscribe', {
        method: 'DELETE',
        body: JSON.stringify({ endpoint: subscription.endpoint }),
      });
      await subscription.unsubscribe();
    }
  } catch {
    // best effort; the endpoint will be pruned on the gateway
  }
}

function pushRequest(baseUrl: string, token: string, path: string, init: RequestInit = {}) {
  return fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
}
