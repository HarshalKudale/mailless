// PostSink's service worker: shows the notifications the Worker sends (worker/push.ts) and opens the message when one is
// tapped. It caches nothing, so a new deploy is always what loads.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let n = {};
  try {
    n = event.data ? event.data.json() : {};
  } catch {
    // not ours to read: still show something, since a push that shows nothing can cost the subscription
  }
  event.waitUntil(
    self.registration.showNotification(n.title || "PostSink", {
      body: n.body || "New message",
      tag: n.tag,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: typeof n.url === "string" && n.url.startsWith("/") ? n.url : "/mail" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/mail", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const here = open.find((c) => new URL(c.url).origin === self.location.origin);
      if (here) {
        await here.focus();
        return here.navigate(url).catch(() => self.clients.openWindow(url));
      }
      return self.clients.openWindow(url);
    })(),
  );
});
