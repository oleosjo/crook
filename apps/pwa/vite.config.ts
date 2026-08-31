import { hostname } from 'node:os';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      /*
       * Not `autoUpdate`: that mode reloads the page the moment a new worker activates
       * (`window.location.reload()` on `activated` when `isUpdate || isExternal`), which is a white
       * flash and a lost scroll position every time the app is opened with an update pending. A new
       * version installs and waits instead, and `main.tsx` applies it during the next launch, while
       * the launch screen still covers the reload — see also `sw.ts`, which has to decline to skip
       * the wait, and to answer the message that asks it to.
       */
      registerType: 'prompt',
      includeAssets: ['favicon.svg', 'favicon.ico', 'apple-touch-icon.png'],
      manifest: {
        id: '/',
        name: 'Crook',
        short_name: 'Crook',
        description: 'Watch and steer your coding agents from your phone.',
        theme_color: '#07090A',
        background_color: '#07090A',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        scope: '/',
        icons: [
          // `any` and `maskable` stay separate entries: a launcher that crops the
          // maskable one would clip the full-bleed mark, and one that doesn't crop
          // would show the padded one too small.
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          {
            src: '/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
          { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        ],
      },
      injectManifest: {
        // woff2 is in the list because the two faces the design is drawn in are
        // self-hosted: left out, an installed app opened away from the network
        // falls back to system type and stops looking like itself.
        globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2}'],
        /*
         * The launch screens are half a megabyte of which any one phone will ever read a single
         * file, and iOS fetches and keeps that one itself when the app is installed rather than
         * asking the page for it. Precaching all twelve would double what a first visit downloads
         * to cache something no client of this worker requests.
         */
        globIgnores: ['splash/**'],
      },
    }),
  ],
  server: {
    host: true,
    // strictPort so a busy 5173-style fallback can't silently move the app out from under the
    // gateway's pairing QR, which encodes this port.
    port: 5174,
    strictPort: true,
    // The machine's own name, so a phone on the LAN can load the dev server by hostname without
    // every checkout having to edit this file.
    allowedHosts: [hostname()],
    proxy: {
      '/api': 'http://127.0.0.1:3177',
      '/ws': { target: 'ws://127.0.0.1:3177', ws: true },
      // Same reason as `/ws`: in dev the transport rewrites the gateway origin to this server's,
      // so anything the gateway serves has to be reachable through here or it is only reachable in
      // a production build.
      '/terminal': { target: 'ws://127.0.0.1:3177', ws: true },
    },
  },
  preview: {
    allowedHosts: [hostname()],
  },
  build: {
    target: 'es2022',
  },
});
