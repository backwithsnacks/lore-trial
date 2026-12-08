// pathway · trial: the 24-hour trial check.
//
// Runs before anything else. The app's own scripts are only started once the trial link is valid.
//
// How it works:
// - Each reviewer gets a link like  …/pathway-trial/#t=<token>.<signature>
//   The token holds { name, id, createdAt, expiresAt } and is signed (ECDSA P-256) on the owner's laptop
//   by tools/make-link.html. Only the PUBLIC key is in this app (trial-config.js), so nobody can make or
//   change a link: a changed link no longer matches its signature.
// - The phone's clock is never trusted. The real time comes from the website itself: the "Date" header
//   of a fresh (no-store) request to this app's own address.
// - Offline: allowed only if the last online check was less than 1 hour ago (and still within the 24 hours).
//   That hour is measured so that turning the phone's clock back doesn't help (see estimate()).
// - A token that has expired once is remembered on this phone and never accepted again.
//
// Everything this file stores uses the "pathwayTrial_" prefix, so it never touches the real pathway app,
// which lives on the same website (backwithsnacks.github.io/tasks/).
(() => {
  'use strict';

  const CFG = window.PATHWAY_TRIAL || {};
  const V = 't3';
  const K = { token: 'pathwayTrial_token', clock: 'pathwayTrial_clock', burned: 'pathwayTrial_burned' };
  const HOUR = 3600 * 1000;
  const OFFLINE_MAX = HOUR;          // offline use allowed for 1 hour after the last online check
  const CLOCK_SLACK = 2 * 60 * 1000; // the phone clock may wobble this much before we call it "moved back"
  const RECHECK = 5 * 60 * 1000;     // check the real time again every 5 minutes while open
  const GATE_SCRIPTS = ['art.js', 'mascots.js'];
  const APP_SCRIPTS = ['config.js', 'progress.js', 'vault.js', 'app.js', 'create.js'];

  // ---------- small helpers ----------
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const b64uToBytes = (s) => {
    if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('bad base64');
    const p = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
    return Uint8Array.from(atob(p), (c) => c.charCodeAt(0));
  };
  const readJSON = (k, fb) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? fb : v; } catch (e) { return fb; } };
  const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } };
  const loadScript = (src) => new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = `${src}?v=${V}`; s.async = false;
    s.onload = res; s.onerror = () => rej(new Error('load ' + src));
    document.body.append(s);
  });
  const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

  // ---------- token ----------
  // Accepts "#t=…", "?t=…" or a whole pasted link.
  function findToken(text) {
    const m = String(text || '').match(/[#?&]t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/);
    return m ? m[1] : '';
  }
  let pubKeyP = null;
  function publicKey() {
    return pubKeyP || (pubKeyP = crypto.subtle.importKey('raw', b64uToBytes(String(CFG.publicKey || '').trim()), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']));
  }
  // Returns the token's contents if the signature matches, otherwise null.
  async function verify(token) {
    try {
      const parts = String(token || '').split('.');
      if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
      const sig = b64uToBytes(parts[1]);
      if (sig.length !== 64) return null;
      const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await publicKey(), sig, new TextEncoder().encode(parts[0]));
      if (!ok) return null;
      const t = JSON.parse(new TextDecoder().decode(b64uToBytes(parts[0])));
      if (!t || typeof t.id !== 'string' || !t.id || typeof t.name !== 'string' || !Number.isFinite(t.createdAt) || !Number.isFinite(t.expiresAt) || t.expiresAt <= t.createdAt) return null;
      return { name: t.name.slice(0, 60), id: t.id.slice(0, 64), createdAt: t.createdAt, expiresAt: t.expiresAt };
    } catch (e) { return null; }
  }
  const burned = () => { const b = readJSON(K.burned, []); return Array.isArray(b) ? b : []; };
  const burn = (id) => { const b = burned(); if (!b.includes(id)) { b.push(id); writeJSON(K.burned, b.slice(-200)); } };

  // ---------- real time from the server ----------
  // A fresh HEAD request to this app's own address. "__time" makes it unique, so no cache (not the browser,
  // not the offline helper, not GitHub's) can answer with an old copy.
  async function serverNow() {
    const ctl = 'AbortController' in window ? new AbortController() : null;
    const timer = setTimeout(() => ctl && ctl.abort(), 8000);
    try {
      const t0 = performance.now();
      const url = new URL('./', location.href);
      url.searchParams.set('__time', Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
      const r = await fetch(url.href, { method: 'HEAD', cache: 'no-store', credentials: 'omit', redirect: 'follow', signal: ctl ? ctl.signal : undefined });
      const ms = Date.parse(r.headers.get('Date') || '');
      if (!Number.isFinite(ms)) return null;
      // The header is in whole seconds; add half the round trip.
      return { server: ms + (performance.now() - t0) / 2, perf: performance.now() };
    } catch (e) { return null; }
    finally { clearTimeout(timer); }
  }

  // ---------- trial clock ----------
  // rec = { id, server, device, deviceMax, est } saved on the phone after every online check.
  //   server:    real time at the last online check
  //   device:    the phone's clock at that moment
  //   deviceMax: the latest the phone's clock has ever shown since then
  //   est:       the latest real time we've estimated so far (it never goes backwards)
  let session = null; // { id, server, perf }: real time + monotonic timer from this page's own online check
  function recordOnline(id, t) {
    const now = Date.now();
    writeJSON(K.clock, { id, server: t.server, device: now, deviceMax: now, est: t.server });
    session = { id, server: t.server, perf: t.perf };
  }
  // Best guess of the real time without asking the server. Turning the clock back is caught
  // (the phone clock is earlier than it has already been), and turning it forward only makes the trial end sooner.
  function estimate(id) {
    const rec = readJSON(K.clock, null);
    if (!rec || rec.id !== id || !Number.isFinite(rec.server)) return { need: true };
    const dev = Date.now();
    if (dev < rec.deviceMax - CLOCK_SLACK || dev < rec.device - CLOCK_SLACK) return { need: true, tampered: true };
    let est = Math.max(rec.est || 0, rec.server + (dev - rec.device));
    if (session && session.id === id) est = Math.max(est, session.server + (performance.now() - session.perf));
    rec.deviceMax = Math.max(rec.deviceMax || 0, dev); rec.est = est;
    writeJSON(K.clock, rec);
    return { est, sinceOnline: est - rec.server };
  }
  // Decides what to show: 'ok' | 'expired' | 'offline'. Burns the token when the server says it's over.
  async function check(tok) {
    const t = await serverNow();
    if (t) {
      recordOnline(tok.id, t);
      if (t.server >= tok.expiresAt) { burn(tok.id); return { state: 'expired' }; }
      return { state: 'ok', online: true, now: t.server };
    }
    const e = estimate(tok.id);
    if (e.need) return { state: 'offline', tampered: !!e.tampered };
    if (e.est >= tok.expiresAt) return { state: 'expired', offline: true };
    if (e.sinceOnline >= OFFLINE_MAX) return { state: 'offline' };
    return { state: 'ok', online: false, now: e.est };
  }
  // Real time right now during this visit (monotonic, ignores the phone's clock).
  function liveNow(tok) {
    if (session && session.id === tok.id) return Math.max(session.server + (performance.now() - session.perf), (readJSON(K.clock, {}) || {}).est || 0);
    const e = estimate(tok.id);
    return e.est || Infinity;
  }

  // ---------- feedback ----------
  function feedbackUrl(name) {
    const u = String(CFG.feedbackFormUrl || '').trim();
    if (!/^https:\/\//i.test(u)) return '';
    const ph = CFG.feedbackNamePlaceholder || 'REVIEWER_NAME';
    return u.split(ph).join(encodeURIComponent(name || ''));
  }
  function feedbackLink(cls, label, name) {
    const a = el('a', cls, label);
    const url = feedbackUrl(name);
    a.href = url || '#';
    a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.addEventListener('click', (e) => {
      if (url) return;
      e.preventDefault();
      alert('The feedback form isn’t set up yet. Please send your thoughts to the person who sent you this link. 💛');
    });
    return a;
  }
  function addFloatingFeedback(name) {
    if ($('trialFb')) return;
    const a = feedbackLink('trial-fb', '💬 Feedback', name);
    a.id = 'trialFb';
    a.setAttribute('aria-label', 'Give feedback');
    document.body.append(a);
  }

  // ---------- screens ----------
  function mascotForScreen() {
    try {
      const s = JSON.parse(localStorage.getItem('pathwayTrial_v1'));
      if (s && window.MASCOTS && window.MASCOTS[s.mascot]) return s.mascot;
    } catch (e) { /* locked or empty */ }
    return 'sprout';
  }
  function art(mood, wave) {
    const box = el('div', 'tg-art' + (wave ? ' wave' : ''));
    try { if (window.PathwayArt) box.innerHTML = window.PathwayArt.svg(mascotForScreen(), 2, { mood }); } catch (e) { /* art is optional */ }
    if (!box.innerHTML) box.textContent = '📔';
    if (wave) { const w = el('span', 'tg-wave', '👋'); w.setAttribute('aria-hidden', 'true'); box.append(w); }
    return box;
  }
  function screen(kind, opts = {}) {
    document.documentElement.classList.add('trial-gated');
    document.documentElement.classList.remove('trial-loading');
    const gate = $('trialGate') || el('div', 'trial-gate');
    gate.id = 'trialGate';
    gate.setAttribute('role', 'main');
    const card = el('div', 'tg-card');
    const logo = el('p', 'tg-logo'); logo.innerHTML = 'pathway <span class="trial-tag">· trial</span>';
    card.append(logo);
    if (kind === 'expired') {
      card.append(art('happy', true),
        el('h1', '', 'Your 24-hour trial has ended 💛'),
        el('p', 'tg-text', 'Thanks for trying pathway!'),
        el('p', 'tg-text small', 'What did you love? What was confusing? Your feedback really helps.'),
        feedbackLink('tg-big', '💬 Give feedback', opts.name));
      if (opts.offline) card.append(el('p', 'tg-text small', 'If you think this is a mistake, connect to the internet and open the app again.'));
    } else if (kind === 'offline') {
      card.append(art('sleepy'),
        el('h1', '', 'Connect to the internet to continue your trial.'),
        el('p', 'tg-text', opts.tampered ? 'Your phone’s clock changed, so pathway needs to check the real time online.' : 'pathway checks the time online every now and then to keep your 24-hour trial fair.'));
      const b = el('button', 'tg-big', 'Try again');
      b.type = 'button';
      b.addEventListener('click', () => location.reload());
      card.append(b, feedbackLink('tg-small', '💬 Give feedback', opts.name));
    } else if (kind === 'setup') {
      card.append(art('sleepy'),
        el('h1', '', 'This trial isn’t set up yet.'),
        el('p', 'tg-text', 'Owner: open tools/make-link.html on your laptop and paste the text it gives you into trial-config.js.'));
    } else {
      card.append(art('sad'),
        el('h1', '', 'This trial link isn’t valid.'),
        el('p', 'tg-text', 'Ask the person who sent it for a new one.'));
      // On iPhone, an app on the Home Screen has its own storage, so it may need the link once more.
      if (isStandalone()) {
        const f = el('form', 'tg-paste');
        const inp = el('input'); inp.type = 'url'; inp.placeholder = 'Paste your trial link'; inp.setAttribute('aria-label', 'Your trial link');
        const go = el('button', 'tg-small-btn', 'Open'); go.type = 'submit';
        f.append(el('p', 'tg-text small', 'Opened from your home screen? Paste the link you were sent:'), inp, go);
        f.addEventListener('submit', (e) => {
          e.preventDefault();
          const t = findToken(inp.value);
          if (!t) { inp.value = ''; inp.placeholder = 'That doesn’t look like a trial link'; return; }
          location.replace(location.pathname + '#t=' + t);
          location.reload();
        });
        card.append(f);
      }
      card.append(feedbackLink('tg-small', '💬 Give feedback', ''));
    }
    gate.replaceChildren(card);
    if (!gate.isConnected) document.body.append(gate);
    addFloatingFeedback(opts.name || '');
  }

  // ---------- banner + live countdown ----------
  const fmtLeft = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    if (h >= 1) return `${h}h ${m}m left`;
    return `${m}m ${String(s % 60).padStart(2, '0')}s left`;
  };
  function banner(tok) {
    const b = el('div', 'trial-banner');
    b.id = 'trialBanner';
    b.setAttribute('role', 'status');
    const txt = el('span', 'tb-text');
    txt.id = 'trialLeft';
    b.append(el('span', 'tb-dot'), txt, feedbackLink('tb-fb', '💬 Feedback', tok.name));
    document.body.prepend(b);
  }

  let ending = false;
  // Leaves the app for a trial screen. Reloading means the app can't keep running underneath.
  function leaveApp() {
    if (ending) return;
    ending = true;
    try { if (window.Dayzy && window.Dayzy.flush) window.Dayzy.flush(); } catch (e) { /* ignore */ }
    location.replace(location.pathname);
  }

  function startTicker(tok) {
    const draw = () => {
      const left = tok.expiresAt - liveNow(tok);
      if (left <= 0) {
        // Ran out while open. If we're online the server confirms it and the token is burned.
        serverNow().then((t) => { if (t) { recordOnline(tok.id, t); if (t.server >= tok.expiresAt) burn(tok.id); } leaveApp(); });
        clearInterval(timer);
        return;
      }
      $('trialLeft').textContent = 'Trial · ' + fmtLeft(left);
      $('trialBanner').classList.toggle('soon', left < HOUR);
    };
    const timer = setInterval(draw, 1000);
    draw();
    let busy = false;
    const recheck = async () => {
      if (busy || ending) return;
      busy = true;
      try {
        const r = await check(tok);
        if (r.state !== 'ok') { clearInterval(timer); leaveApp(); }
        else draw();
      } finally { busy = false; }
    };
    setInterval(() => { if (!document.hidden) recheck(); }, RECHECK);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) recheck(); });
    window.addEventListener('online', recheck);
  }

  // ---------- install: keep the link inside the home-screen app ----------
  // The manifest the phone installs from carries the token as start_url (the offline helper adds it),
  // so the installed app opens with the trial link, even on iPhone where it has its own storage.
  let currentToken = '';
  function syncManifest() {
    const link = $('manifestLink');
    if (link && currentToken) link.href = 'manifest.webmanifest?t=' + encodeURIComponent(currentToken);
  }
  window.PathwayTrial = { syncManifest, get name() { return currentName; } };
  let currentName = '';

  // ---------- start ----------
  async function start() {
    document.documentElement.classList.add('trial-loading');
    // The mascot drawings are needed for the trial screens too. Nothing in them reads storage.
    for (const s of GATE_SCRIPTS) { try { await loadScript(s); } catch (e) { /* screens fall back to an emoji */ } }

    if (!window.crypto || !crypto.subtle) { screen('invalid'); return; }
    if (!String(CFG.publicKey || '').trim()) { screen('setup'); return; }

    // 1. Which token? A new one in the address bar wins over the saved one.
    const fromUrl = findToken(location.hash) || findToken(location.search);
    const token = fromUrl || localStorage.getItem(K.token) || '';
    if (!token) { screen('invalid'); return; }
    const tok = await verify(token);
    if (!tok) { screen('invalid'); return; }
    currentName = tok.name;

    // 2. Saved on this phone, then removed from the address bar.
    try { localStorage.setItem(K.token, token); } catch (e) { /* the link in the address bar still works this time */ }
    if (fromUrl) {
      const u = new URL(location.href);
      u.hash = ''; u.searchParams.delete('t');
      history.replaceState(null, '', u.pathname + u.search);
    }
    currentToken = token;

    // 3. Expired before on this phone? Never again.
    if (burned().includes(tok.id)) { screen('expired', { name: tok.name }); return; }

    // 4. Real time.
    const r = await check(tok);
    if (r.state === 'expired') { screen('expired', { name: tok.name, offline: r.offline }); return; }
    if (r.state === 'offline') { screen('offline', { name: tok.name, tampered: r.tampered }); return; }

    // 5. Valid: show the banner and start the app.
    document.documentElement.classList.add('trial-on');
    banner(tok);
    addFloatingFeedback(tok.name);
    startTicker(tok);
    syncManifest();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    try {
      for (const s of APP_SCRIPTS) await loadScript(s);
    } catch (e) {
      screen('offline', { name: tok.name });
      return;
    }
    document.documentElement.classList.remove('trial-loading');
    if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('controllerchange', syncManifest);
  }

  start().catch(() => screen('invalid'));
})();
