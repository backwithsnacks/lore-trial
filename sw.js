// pathway · trial offline helper. Separate from the real pathway app on purpose:
// - it only controls /pathway-trial/ (the real app's helper only controls /tasks/),
// - its saved files use the "pathwayTrial_" names, and it only ever deletes its own old copies ("pathwayTrial_v…", and "loreTrial_…" from before the rename).
// (The real app's helper deletes old caches starting with "lore-", "dayzy-" or "folio-", so none of ours start that way.)
// It never sends your journal anywhere.
const VERSION = 't3';
const CACHE = 'pathwayTrial_v' + VERSION;
const SETTINGS = 'pathwayTrial_settings';
const FILES = ['./', 'index.html', 'style.css?v=t3', 'trial.css?v=t3', 'trial-config.js?v=t3', 'trial.js?v=t3', 'art.js?v=t3', 'mascots.js?v=t3',
  'config.js?v=t3', 'progress.js?v=t3', 'vault.js?v=t3', 'app.js?v=t3', 'create.js?v=t3',
  'manifest.webmanifest', 'trial-192.png', 'trial-512.png', 'trial-maskable.png', 'trial-180.png', 'badge.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE)
    .then((c) => Promise.all(FILES.map((f) => fetch(f, { cache: 'reload' }).then((r) => (r.ok ? c.put(f, r) : null)).catch(() => null))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => ((k.startsWith('pathwayTrial_v') && k !== CACHE) || k.startsWith('loreTrial_'))).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.type === 'notify') e.waitUntil(showProgress());
});

// The install manifest. The page asks for manifest.webmanifest?t=<trial link>, and the app's start address
// gets that link, so the installed app opens with the trial (on iPhone the home-screen app has its own storage).
async function manifestFor(request) {
  let res;
  try { res = await fetch('manifest.webmanifest', { cache: 'no-cache' }); (await caches.open(CACHE)).put('manifest.webmanifest', res.clone()); }
  catch (e) { res = await caches.match('manifest.webmanifest'); }
  if (!res) return Response.error();
  const m = await res.json();
  const t = new URL(request.url).searchParams.get('t');
  if (t && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t)) m.start_url = '/pathway-trial/?t=' + t;
  return new Response(JSON.stringify(m), { headers: { 'Content-Type': 'application/manifest+json' } });
}

// ---------- Progress notification ----------
// Drawn by the phone from a snapshot the app saved on the phone. No internet involved.
const pad = (n) => String(n).padStart(2, '0');
const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

async function readJSON(key, fallback) {
  try { const r = await (await caches.open(SETTINGS)).match(key); return r ? await r.json() : fallback; }
  catch (e) { return fallback; }
}
async function writeJSON(key, value) {
  await (await caches.open(SETTINGS)).put(key, new Response(JSON.stringify(value)));
}

// pop = true for the hourly check-in: it makes a sound / vibrates and pops up again.
// Otherwise the notification just updates quietly in place.
async function showProgress(pop = false) {
  const s = await readJSON('snapshot', null);
  if (!s || !(s.enabled || (pop && s.hourly))) {
    // A push always has to show something (phones require it).
    if (pop) await self.registration.showNotification('pathway · trial: quick check-in ✍️', { body: 'How’s your day going? Tick a task or write a line.', tag: 'progress', icon: 'trial-192.png', badge: 'badge.png' });
    return;
  }
  const today = todayKey();
  let tasks = s.tasks;
  // If midnight has passed since the app was last open, show the list as it will look after the reset.
  if (s.date !== today) {
    tasks = tasks.filter((t) => !(t.type === 'once' && t.done)).map((t) => (t.type === 'daily' ? { ...t, done: false } : t));
  }
  const pending = (await readJSON('pending', [])).filter((p) => p.date === today).map((p) => p.id);
  tasks = tasks.map((t) => (pending.includes(t.id) ? { ...t, done: true } : t));

  const total = tasks.length;
  const done = tasks.filter((t) => t.done).length;
  const old = await self.registration.getNotifications({ tag: 'progress' });
  if (!total) {
    if (!pop) { old.forEach((n) => n.close()); return; }
    await self.registration.showNotification(`${s.label || s.name}: hourly check-in ✍️`, { body: 'No tasks yet today. Add one, or write a line in your journal.', tag: 'progress', renotify: true, icon: s.icon || `m-${s.mascotId}-192.png`, badge: 'badge.png' });
    return;
  }
  const left = total - done;
  const next = tasks.find((t) => !t.done && t.type === 'daily') || tasks.find((t) => !t.done);
  const dots = total <= 10 ? '●'.repeat(done) + '○'.repeat(left) : `${Math.round((done / total) * 100)}%`;

  const hour = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  // Title: "Pip · Lv 12 Tween — 3 tasks to go". Body: dots, hearts, league, streak (short, for the notification bar).
  const who = s.label || `${s.name} · Lv ${s.lvl} ${s.stage}`;
  const title = (pop ? `${hour} · ` : '') + `${who} — ` + (left ? `${left} task${left > 1 ? 's' : ''} to go` : 'all done today! 🎉');
  let body = [`${dots} ${done}/${total}`, s.hearts, s.league, s.streak].filter(Boolean).join(' · ');
  if (s.names && next && next.text) body += `\nNext: ${next.text}`;
  const actions = next
    ? [{ action: 'tick', title: s.names && next.text ? '✓ Done' : '✓ Tick next task' }, { action: 'hide', title: 'Turn off' }]
    : [{ action: 'hide', title: 'Turn off' }];

  await self.registration.showNotification(title, {
    // One notification only (same tag, replaced in place). Silent on updates; it only buzzes for the hourly check-in.
    // requireInteraction keeps it in the notification bar on Android instead of timing out.
    body, tag: 'progress', renotify: pop, silent: !pop, vibrate: pop ? [80, 40, 80] : undefined, requireInteraction: true,
    icon: s.icon || `m-${s.mascotId}-192.png`, badge: 'badge.png',
    actions, data: { nextId: next ? next.id : null }
  });
}

self.addEventListener('notificationclick', (e) => {
  const n = e.notification;
  if (e.action === 'hide') {
    n.close();
    e.waitUntil(writeJSON('notif-off', true).then(async () => {
      const s = await readJSON('snapshot', null);
      if (s) { s.enabled = false; s.hourly = false; await writeJSON('snapshot', s); }
      // Stop the hourly pushes too (the server forgets this phone the next time it tries).
      const sub = await self.registration.pushManager.getSubscription().catch(() => null);
      if (sub) await sub.unsubscribe().catch(() => {});
    }));
    return;
  }
  if (e.action === 'tick') {
    const id = n.data && n.data.nextId;
    e.waitUntil((async () => {
      if (id) { const list = await readJSON('pending', []); list.push({ id, date: todayKey() }); await writeJSON('pending', list); }
      await showProgress();
      // Tell an open copy of the app, so it updates straight away.
      (await self.clients.matchAll({ type: 'window' })).forEach((c) => c.postMessage({ type: 'pending' }));
    })());
    return;
  }
  // Tapping the notification itself opens the app.
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (wins.length) return wins[0].focus();
    return self.clients.openWindow('./');
  })());
});

// Chrome may wake the helper now and then (it decides when) to refresh the notification, e.g. after midnight.
self.addEventListener('periodicsync', (e) => {
  if (e.tag === 'refresh-progress') e.waitUntil(showProgress());
  if (e.tag === 'hourly-progress') e.waitUntil(showProgress(true));
});

// Hourly check-in. The push server only sends an empty "wake up" signal once an hour, during the hours
// you picked. It never sees your tasks: the notification is built here, on the phone, from the snapshot.
self.addEventListener('push', (e) => { e.waitUntil(showProgress(true)); });

// Network first (so updates arrive), fall back to the saved copy when offline.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // The trial's time check must always reach the real server, never a saved copy.
  if (url.searchParams.has('__time')) return;
  if (url.pathname.endsWith('/manifest.webmanifest')) { e.respondWith(manifestFor(e.request)); return; }
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: url.pathname.endsWith('/') || url.pathname.endsWith('/index.html') })
        .then((r) => r || caches.match(e.request, { ignoreSearch: true }))
        .then((r) => r || (e.request.mode === 'navigate' ? caches.match('./') : undefined))
        .then((r) => r || Response.error()))
  );
});
