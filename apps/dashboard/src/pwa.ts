/**
 * The web app part.
 *
 * A studio that installs on a phone should behave like an app: it opens
 * without browser chrome, it keeps working when the signal drops, and it can
 * be launched from the home screen. The service worker caches the shell —
 * never the API, because a stale clip list is worse than no clip list.
 */

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();

function announce() {
  listeners.forEach((cb) => cb());
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferred = event as BeforeInstallPromptEvent;
    announce();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    announce();
  });
}

/** Put the service worker in place. */
export function registerServiceWorker(): void {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  // A service worker needs a secure context; localhost counts as one.
  const host = window.location.hostname;
  const secure =
    window.location.protocol === 'https:' || host === 'localhost' || host === '127.0.0.1';
  if (!secure) return;
  window.addEventListener('load', () => {
    const url = new URL('sw.js', document.baseURI).href;
    navigator.serviceWorker.register(url).catch(() => {
      /* no worker — the studio still works, it just needs the network */
    });
  });
}

/** Can the browser offer to install this app right now? */
export function installAvailable(): boolean {
  return deferred !== null;
}

/** Tell us when that changes. */
export function onInstallChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** Ask the browser to install the app. */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (!deferred) return 'unavailable';
  await deferred.prompt();
  const choice = await deferred.userChoice;
  if (choice.outcome === 'accepted') {
    deferred = null;
    announce();
  }
  return choice.outcome;
}