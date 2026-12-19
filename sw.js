/* IndDeTax Share app - service worker
   1) Receives files shared from WhatsApp / any app (Web Share Target, POST ./share-target),
      parks them in a private cache and opens the app.
   2) Keeps the app shell available offline. Calls to Apps Script are never intercepted. */
'use strict';
const SHELL = 'idt-share-shell-v1';
const INBOX = 'idt-share-inbox';
const FILES = ['./', './index.html', './app.js', './config.js', './manifest.webmanifest',
               './icons/icon-192.png', './icons/icon-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(SHELL).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== SHELL && k !== INBOX; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

async function handleShare(request) {
  const scope = self.registration.scope;
  try {
    const form = await request.formData();
    const files = form.getAll('files').filter(function (f) { return f && typeof f === 'object' && typeof f.name === 'string'; });
    const cache = await caches.open(INBOX);
    const old = await cache.keys();
    for (let i = 0; i < old.length; i++) await cache.delete(old[i]);          // a new share replaces an unsent one
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      await cache.put(new Request(scope + '__inbox/' + i), new Response(f, {
        headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(f.name || ('file-' + (i + 1))) }
      }));
    }
    const text = [form.get('title'), form.get('text'), form.get('url')].filter(Boolean).join('\n');
    await cache.put(new Request(scope + '__inbox/meta'), new Response(JSON.stringify({ count: files.length, text: text, at: Date.now() }),
      { headers: { 'Content-Type': 'application/json' } }));
  } catch (err) { /* fall through: the app opens and shows "no file received" */ }
  return Response.redirect(scope + '?shared=1', 303);
}

self.addEventListener('fetch', function (e) {
  const req = e.request, url = new URL(req.url);
  if (req.method === 'POST' && url.href === new URL('./share-target', self.registration.scope).href) {
    e.respondWith(handleShare(req));
    return;
  }
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;   // Apps Script / other sites: untouched
  e.respondWith(caches.open(SHELL).then(async function (cache) {
    const hit = await cache.match(req, { ignoreSearch: true });
    const net = fetch(req).then(function (res) { if (res && res.ok) cache.put(req, res.clone()); return res; }).catch(function () { return hit; });
    return hit || net;                                                        // instant from cache, refreshed in the background
  }));
});
