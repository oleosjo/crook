export interface NotificationWindowClient {
  navigate(url: string): Promise<NotificationWindowClient | null>;
  focus(): Promise<unknown>;
}

export interface NotificationClients {
  matchAll(options: {
    type: 'window';
    includeUncontrolled: true;
  }): Promise<NotificationWindowClient[]>;
  openWindow(url: string): Promise<unknown>;
}

export function sameOriginNotificationUrl(rawUrl: string, origin: string): string {
  try {
    const url = new URL(rawUrl, origin);
    return url.origin === origin ? url.href : `${origin}/`;
  } catch {
    return `${origin}/`;
  }
}

export async function openNotificationUrl(
  clients: NotificationClients,
  url: string,
): Promise<void> {
  const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of windows) {
    try {
      const navigated = await client.navigate(url);
      await (navigated ?? client).focus();
      return;
    } catch {
      // Try another controlled window before opening a new one.
    }
  }
  await clients.openWindow(url);
}
