/* FYOS Agent — Service Worker.
 *
 * Die statische Oberfläche (HTML, CSS, JS, Bilder) wird im Cache vorgehalten, damit
 * der Client nach einem Neustart des Runners sofort wieder lädt. API-Aufrufe und der
 * SSE-Strom laufen immer direkt gegen den Runner (kein Cache, kein zweiter Zustand).
 *
 * Netz zuerst, Cache als Rückfall: früher kam jede Datei zuerst aus dem Cache. Da `VERSION` fest war und sw.js
 * sich nicht änderte, hat der Browser einen neuen Stand von app.js nie geholt (der Cache wurde nur bei einer
 * Änderung von sw.js selbst neu gefüllt). Jetzt holt jeder Aufruf den aktuellen Stand und merkt ihn sich;
 * nur wenn der Runner nicht antwortet (Neustart, offline), kommt die Datei aus dem Cache.
 *
 * Alle Pfade gelten relativ zum Ort des Service Workers (seinem Scope): hinter einem Proxy unter `/agent/` lag die
 * Oberfläche unter `/agent/app.js`, die festen Pfade `/app.js` gingen ins Leere und der Vorab-Cache schlug ganz fehl
 * (addAll bricht bei einem Fehler ab), die API unter `/agent/api/` lief durch den Cache.
 */
const VERSION = 'fyos-agent-sw-v4';
const STATIC = ['', 'index.html', 'app.js', 'i18n.js', 'style.css', 'wirken.css', 'manifest.webmanifest', 'icon.svg'];

/** Basis der Oberfläche: der Scope der Registrierung, sonst der Ordner von sw.js, sonst die Wurzel. */
function basis() {
  try {
    if (self.registration?.scope) return new URL(self.registration.scope);
    if (self.location?.href) return new URL('./', self.location.href);
    return new URL(`${self.location.origin}/`);
  } catch {
    return null;
  }
}

function adresse(pfad) {
  const b = basis();
  return b ? new URL(pfad, b).href : `/${pfad}`;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) => cache.addAll(STATIC.map(adresse))).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((namen) =>
      Promise.all(namen.filter((name) => name !== VERSION).map((name) => caches.delete(name))),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // API, SSE und alles auf anderen Hosts nie cachen (API unter der Basis, z. B. /agent/api/, und an der Wurzel).
  const api = `${basis()?.pathname ?? '/'}api/`;
  if (url.pathname.startsWith(api) || url.pathname.startsWith('/api/') || url.origin !== locationOrigin()) {
    return;
  }

  if (event.request.method !== 'GET') return;

  event.respondWith(
    fetch(event.request)
      .then((antwort) => {
        if (antwort.status === 200) {
          const klon = antwort.clone();
          caches.open(VERSION).then((cache) => cache.put(event.request, klon)).catch(() => {});
        }
        return antwort;
      })
      .catch(() =>
        caches
          .match(event.request)
          .then((treffer) => treffer ?? (event.request.mode === 'navigate' ? caches.match(adresse('index.html')) : undefined))
          .then((treffer) => treffer ?? Response.error()),
      ),
  );
});

function locationOrigin() {
  try {
    return self.location.origin;
  } catch {
    return '';
  }
}
