// Shishu Mandir driver app: service worker.
// Shows notices and messages from the office when the app is closed (web push from Firebase Cloud Messaging).
// No Firebase code is needed here: the server sends the title and text as plain data.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let p = {};
  try {
    p = event.data ? event.data.json() : {};
  } catch {
    p = { data: { title: "Shishu Mandir", body: event.data ? event.data.text() : "" } };
  }
  const d = p.data || p.notification || {};
  const title = d.title || "Shishu Mandir";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      // the app is open on screen: let it ring the bell itself
      const open = wins.find((w) => w.visibilityState === "visible");
      if (open) {
        open.postMessage({ type: "push", title, body: d.body || "" });
        return;
      }
      return self.registration.showNotification(title, {
        body: d.body || "",
        icon: "images/icon-192.png",
        badge: "images/badge.png",
        tag: d.tag || undefined,
        renotify: !!d.tag,
        requireInteraction: d.kind === "urgent",
        vibrate: [200, 100, 200],
        data: { url: d.url || "/?open=notifications" },
      });
    })
  );
});

// tapping the notification opens the app (or brings it to the front) with the bell list open
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      const w = wins.find((c) => new URL(c.url).origin === self.location.origin);
      if (w) {
        w.postMessage({ type: "open-notifications" });
        return w.focus();
      }
      return self.clients.openWindow(url);
    })
  );
});
