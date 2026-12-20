// Service worker: app-shell cache (so the PWA opens instantly) and push notifications.
const CACHE = "tandesk-v22";
const SHELL = ["/", "/index.html", "/app.js", "/viewer.js", "/controls.js", "/icons.js", "/vault.js", "/vault-crypto.js", "/vault-import.js", "/handoff.js", "/style.css", "/icon.svg", "/manifest.webmanifest"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

// Network first for the shell (always fresh when online), never cache the API. Cloudflare rewrites
// static files to max-age=14400, so skip the HTTP cache or a broken release sticks around for 4 hours.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || !SHELL.includes(url.pathname)) return;
  e.respondWith(
    fetch(e.request.url, { cache: "no-cache" })
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request)),
  );
});

self.addEventListener("push", (e) => {
  const msg = e.data ? e.data.json() : { title: "Tandesk", body: "", url: "/" };
  e.waitUntil(
    self.registration.showNotification(msg.title, {
      body: msg.body,
      tag: msg.tag,
      icon: "/icon-192.png",
      badge: "/badge.png",
      data: { url: msg.url, handoff: msg.handoff },
      requireInteraction: true,
      // A handoff: Claude's task waits until one of these is pressed (or Done in the app).
      ...(msg.handoff ? { actions: [{ action: "done", title: "Continue" }, { action: "dismiss", title: "Cancel" }] } : {}),
    }),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const id = e.notification.data?.handoff;
  if (id && (e.action === "done" || e.action === "dismiss")) {
    // Signed in: the app's cookie goes along. Otherwise (or on any error) open the request in the app.
    const post = fetch(`/api/handoffs/${encodeURIComponent(id)}/${e.action}`, { method: "POST", credentials: "same-origin", headers: { "x-tandesk": "1", "content-type": "application/json" }, body: "{}" });
    e.waitUntil(post.then((r) => (r.ok ? null : openApp(e)), () => openApp(e)));
    return;
  }
  e.waitUntil(openApp(e));
});

function openApp(e) {
  const target = new URL(e.notification.data?.url ?? "/", location.origin).href;
  return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
    const win = wins.find((w) => new URL(w.url).origin === location.origin);
    if (win) return win.navigate(target).then((w) => w?.focus());
    return self.clients.openWindow(target);
  });
}
