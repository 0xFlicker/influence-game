// Minimal push-only Service Worker for The House.
// Intentionally does NOT intercept fetch requests so SSR, CloudFront caching,
// and authenticated sessions are never interfered with.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function normalizePath(path) {
  if (typeof path !== "string" || !path) return "/";
  try {
    const parsed = new URL(path, self.location.origin);
    return parsed.pathname.replace(/\/+$/, "") || "/";
  } catch {
    return "/";
  }
}

function buildTargetUrl(rawUrl, category) {
  let target;
  try {
    target = new URL(typeof rawUrl === "string" && rawUrl ? rawUrl : "/dashboard", self.location.origin);
  } catch {
    target = new URL("/dashboard", self.location.origin);
  }
  if (target.origin !== self.location.origin) {
    target = new URL("/dashboard", self.location.origin);
  }
  if (typeof category === "string" && /^[a-z0-9_]+$/.test(category)) {
    target.searchParams.set("notif_src", category);
  }
  return target.toString();
}

self.addEventListener("push", (event) => {
  let payload = null;
  try {
    payload = event.data ? event.data.json() : null;
  } catch {
    const text = event.data ? event.data.text() : "";
    payload = text ? { title: "The House", body: text, url: "/dashboard" } : null;
  }
  if (!payload || typeof payload.title !== "string" || !payload.title) {
    return;
  }

  const suppressPath = typeof payload.suppressIfFocusedPath === "string" && payload.suppressIfFocusedPath
    ? normalizePath(payload.suppressIfFocusedPath)
    : null;

  event.waitUntil((async () => {
    if (suppressPath) {
      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const alreadyFocused = windowClients.some((client) => {
        if (!client || client.focused !== true) return false;
        const clientPath = normalizePath(client.url);
        return clientPath === suppressPath || clientPath.startsWith(`${suppressPath}/`);
      });
      if (alreadyFocused) {
        return;
      }
    }

    await self.registration.showNotification(payload.title, {
      body: typeof payload.body === "string" ? payload.body : "",
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      tag: typeof payload.tag === "string" && payload.tag ? payload.tag : undefined,
      data: {
        url: typeof payload.url === "string" ? payload.url : "/dashboard",
        category: typeof payload.category === "string" ? payload.category : "",
      },
    });
  })());
});

function normalizeDestinationKey(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return "/";
  try {
    const parsed = new URL(rawUrl, self.location.origin);
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    const params = new URLSearchParams(parsed.search);
    params.delete("notif_src");
    params.sort();
    const query = params.toString();
    return query ? `${pathname}?${query}` : pathname;
  } catch {
    return "/";
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification && event.notification.data ? event.notification.data : {};
  const targetUrl = buildTargetUrl(data.url, data.category);
  const targetKey = normalizeDestinationKey(targetUrl);
  const targetPath = normalizePath(targetUrl);

  event.waitUntil((async () => {
    const windowClients = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    // Prefer an exact pathname + query match so we don't reload an identical view.
    for (const client of windowClients) {
      if (client && normalizeDestinationKey(client.url) === targetKey && "focus" in client) {
        await client.focus();
        return;
      }
    }
    // If a tab shares the pathname with different query parameters (e.g. ?game=werewolf vs
    // ?game=influence or ?settings=notifications), navigate it to targetUrl before focusing.
    for (const client of windowClients) {
      if (client && normalizePath(client.url) === targetPath && "navigate" in client && "focus" in client) {
        await client.navigate(targetUrl);
        await client.focus();
        return;
      }
    }
    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl);
    }
  })());
});
