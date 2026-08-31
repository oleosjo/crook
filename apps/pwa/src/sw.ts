/// <reference lib="webworker" />

import { createHandlerBoundToURL, type PrecacheEntry, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import {
  type NotificationClients,
  openNotificationUrl,
  sameOriginNotificationUrl,
} from './lib/sw-navigation';

declare let self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<PrecacheEntry> };

precacheAndRoute(self.__WB_MANIFEST);

/*
 * Answers every navigation from the precached shell — the launch URL and a `/c/<id>` deep link out
 * of a notification alike. `injectManifest` wires up no such fallback on its own, so without this a
 * path the server has to rewrite costs a network round trip for the document before anything can
 * paint, which is the blank page on open. Which conversation to show is read from the URL by the
 * client, so one cached shell serves them all.
 */
registerRoute(new NavigationRoute(createHandlerBoundToURL('/index.html')));

interface PushPayload {
  title: string;
  body: string;
  url?: string | undefined;
  tag?: string | undefined;
}

/*
 * Skipping the wait is for the first install only, when there is no worker to displace and no page
 * to disturb. Doing it on an update is what made opening the app a white refresh: the new worker
 * activates under a live page, and a page whose shell was fetched by the worker it just replaced has
 * to be reloaded to be coherent. So an update sits in `waiting` until a page asks for it during its
 * own launch, where that reload is hidden — see the message handler below and `main.tsx`.
 */
self.addEventListener('install', () => {
  if (!self.registration.active) self.skipWaiting();
});

self.addEventListener('activate', () => {
  void self.clients.claim();
});

/*
 * The one way out of `waiting` other than every client going away.
 *
 * Waiting for that on its own does not end: an installed app suspended in the phone's app switcher
 * is still a client, so a page opened, read and swiped away keeps the worker it was loaded with
 * alive indefinitely, and the update only lands whenever the OS gets round to evicting the process.
 * The page asks for this during its own launch, where the reload it costs is behind the launch
 * screen — see `main.tsx`. `injectManifest` builds none of this in; `generateSW` would have.
 */
self.addEventListener('message', event => {
  if ((event.data as { type?: string } | null)?.type === 'SKIP_WAITING') void self.skipWaiting();
});

self.addEventListener('push', event => {
  let payload: PushPayload | null = null;
  try {
    payload = event.data ? (event.data.json() as PushPayload) : null;
  } catch {
    payload = null;
  }
  const title = payload?.title ?? 'Herdr';
  const options: NotificationOptions = {
    body: payload?.body ?? '',
    icon: '/favicon.svg',
    badge: '/favicon.svg',
    data: { url: payload?.url ?? '/' },
    ...(payload?.tag ? { tag: payload.tag } : {}),
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = (event.notification.data as { url?: string } | undefined)?.url ?? '/';
  event.waitUntil(
    openNotificationUrl(
      self.clients as unknown as NotificationClients,
      sameOriginNotificationUrl(url, self.location.origin),
    ),
  );
});
