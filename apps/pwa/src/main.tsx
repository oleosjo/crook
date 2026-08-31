import { registerSW } from 'virtual:pwa-register';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';
import { consumePairingFragment } from './lib/pairing';

/*
 * How long into a launch an update is still allowed to apply itself.
 *
 * Applying one costs a reload, which is why `sw.ts` declines to skip the wait and why this is not
 * `autoUpdate`: mid-session that reload is a white flash and a lost scroll position. Inside this
 * window it lands while the launch screen is still up, where nobody sees it. A worker that was
 * already waiting is announced within a few milliseconds of registering, so that — the update
 * downloaded during some previous session and stranded ever since — is the case this catches.
 * One that finishes downloading later than this keeps waiting, and takes the next launch instead.
 */
const UPDATE_WINDOW_MS = 2_000;

/**
 * Marks the one update this app session is allowed to apply, so that an update which somehow does
 * not take cannot be applied again on the reload it just caused, and again on the one after that.
 * The reload keeps the session, so the guard holds across it; a real relaunch starts a new session
 * and tries once more, which is the retry we want.
 */
function claimUpdateSlot(): boolean {
  try {
    if (sessionStorage.getItem('crook.sw.update') === '1') return false;
    sessionStorage.setItem('crook.sw.update', '1');
    return true;
  } catch {
    // A device that refuses storage cannot be protected from the loop, and would be stranded on an
    // old shell forever if that cost it the update. Take the update.
    return true;
  }
}

const updateSW = registerSW({
  immediate: true,
  onNeedRefresh() {
    if (performance.now() > UPDATE_WINDOW_MS) return;
    if (!claimUpdateSlot()) return;
    void updateSW();
  },
});

// Before the first render, so the very first transport is built with the scanned gateway.
consumePairingFragment();

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
