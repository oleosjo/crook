import { describe, expect, it, vi } from 'vitest';
import {
  type NotificationClients,
  type NotificationWindowClient,
  openNotificationUrl,
  sameOriginNotificationUrl,
} from './sw-navigation';

describe('service-worker notification navigation', () => {
  it('navigates an existing client before focusing it', async () => {
    const calls: string[] = [];
    const navigated = client('navigated', calls);
    const existing: NotificationWindowClient = {
      async navigate(url) {
        calls.push(`navigate:${url}`);
        return navigated;
      },
      async focus() {
        calls.push('focus:existing');
      },
    };
    const clients = clientManager([existing]);

    await openNotificationUrl(clients, 'https://crook.test/c/opaque');

    expect(calls).toEqual(['navigate:https://crook.test/c/opaque', 'focus:navigated']);
    expect(clients.openWindow).not.toHaveBeenCalled();
  });

  it('opens a new window when no existing client can navigate', async () => {
    const existing: NotificationWindowClient = {
      async navigate() {
        throw new Error('closed');
      },
      async focus() {},
    };
    const clients = clientManager([existing]);

    await openNotificationUrl(clients, 'https://crook.test/c/opaque');

    expect(clients.openWindow).toHaveBeenCalledWith('https://crook.test/c/opaque');
  });

  it('keeps notification navigation on the PWA origin', () => {
    expect(sameOriginNotificationUrl('/c/opaque', 'https://crook.test')).toBe(
      'https://crook.test/c/opaque',
    );
    expect(sameOriginNotificationUrl('https://other.test/c/opaque', 'https://crook.test')).toBe(
      'https://crook.test/',
    );
  });
});

function client(name: string, calls: string[]): NotificationWindowClient {
  return {
    async navigate() {
      return this;
    },
    async focus() {
      calls.push(`focus:${name}`);
    },
  };
}

function clientManager(windows: NotificationWindowClient[]): NotificationClients {
  return {
    matchAll: vi.fn(async () => windows),
    openWindow: vi.fn(async () => null),
  };
}
