// API Tracker: background service worker.
//
// Two capture sources feed each tab's session:
//   1. the page hook (injected.js): fetch / XHR / beacon with bodies, user actions, console
//   2. chrome.webRequest: every request the browser makes for the tab (page loads,
//      scripts, CSS, images, form posts, worker calls) with real headers, status, IP
// API calls seen by both are merged: the page record keeps the bodies and gains the
// browser's real request headers.

import { db } from '../shared/db.js';
import { uid, sleep, getSettings, migrateSettings, pageConfig } from '../shared/util.js';
import { hostOf, categoryOf } from '../shared/format.js';

const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
const DASHBOARD_URL = 'src/dashboard/dashboard.html';
const TRACKABLE = /^(https?|file):/i;

// ------------------------------------------------------------------ cached state
// tabId -> sessionId, persisted in storage.session so it survives worker restarts.
let activeP = null;
const loadActive = () => (activeP ||= chrome.storage.session.get('active').then(({ active = {} }) => active));
async function mutateActive(fn) {
  const a = await loadActive();
  fn(a);
  await chrome.storage.session.set({ active: a });
}
const sessionForTab = async (tabId) => (await loadActive())[tabId] || null;

// Tabs where the user pressed "Pause": auto-tracking leaves them alone.
let pausedP = null;
const loadPaused = () => (pausedP ||= chrome.storage.session.get('paused').then(({ paused = [] }) => new Set(paused)));
async function setPaused(tabId, on) {
  const p = await loadPaused();
  if (on) p.add(tabId);
  else p.delete(tabId);
  await chrome.storage.session.set({ paused: [...p] });
}

let settingsP = null;
const settings = () => (settingsP ||= getSettings());

async function getRecording() {
  const { recording = null } = await chrome.storage.session.get('recording');
  return recording;
}

// All event and session writes go through this queue so updates never overwrite each other.
let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(fn);
  chain = p.catch((e) => console.warn('[api-tracker]', e));
  return p;
}

// Session creation / switching is serialised per tab.
const tabLocks = new Map();
function withTabLock(tabId, fn) {
  const prev = tabLocks.get(tabId) || Promise.resolve();
  const p = prev.then(() => fn());
  tabLocks.set(
    tabId,
    p.catch(() => {})
  );
  return p;
}

function updateSession(id, mutate) {
  return serial(async () => {
    const s = await db.get('sessions', id);
    if (!s) return null;
    mutate(s);
    await db.put('sessions', s);
    return s;
  });
}

function broadcast(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function compileIgnore(list) {
  return list
    .map((p) => {
      const m = /^\/(.+)\/([a-z]*)$/.exec(p);
      if (!m) return p;
      try {
        return new RegExp(m[1], m[2]);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
let ignoreRules = [];
async function refreshIgnore() {
  ignoreRules = compileIgnore(pageConfig(await settings()).ignorePatterns);
}
const ignoredUrl = (url) => ignoreRules.some((r) => (typeof r === 'string' ? url.includes(r) : r.test(url)));

function isExcluded(host, s) {
  return String(s.excludeHosts || '')
    .split('\n')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .some((h) => host === h || host.endsWith('.' + h));
}

// ------------------------------------------------------------------ page config
async function pushConfig(tabId, enabled) {
  const cfg = pageConfig(await settings());
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'config', enabled, settings: cfg });
    return true;
  } catch {
    // No content script: the page was open before the extension was installed or reloaded.
    return enabled ? injectInto(tabId) : false;
  }
}

async function injectInto(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['src/content/injected.js'],
      world: 'MAIN',
      injectImmediately: true,
    });
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['src/content/bridge.js'],
      injectImmediately: true,
    });
    return true;
  } catch (e) {
    console.warn('[api-tracker] inject failed', e);
    return false;
  }
}

// ------------------------------------------------------------------ sessions
const emptyStats = () => ({ requests: 0, api: 0, actions: 0, errors: 0, screenshots: 0 });

/**
 * Makes sure the tab has a session if it should.
 * topLevel: the URL is the tab's top document; an automatic session moves to a new
 * session when the site (host) changes. manual: the user asked, so ignore auto settings.
 */
async function ensureInner(tabId, url, { manual = false, topLevel = false } = {}) {
  const existing = await sessionForTab(tabId);
  const trackable = TRACKABLE.test(url || '');
  if (existing) {
    if (!topLevel || manual || !trackable) return existing;
    const s = await db.get('sessions', existing);
    const host = hostOf(url);
    if (!s || !s.auto || !host || s.host === host) return existing;
    await stopSession(tabId); // new website in this tab: start a fresh session for it
  }
  if (!trackable) return null;
  if (!manual) {
    const s = await settings();
    if (!s.autoTrack || (await loadPaused()).has(tabId) || isExcluded(hostOf(url), s)) return null;
  }
  return createSession(tabId, url, { auto: !manual });
}
const ensureSession = (tabId, url, opts) => withTabLock(tabId, () => ensureInner(tabId, url, opts));

async function createSession(tabId, url, { auto }) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const host = hostOf(url);
  const session = {
    id: uid('s_'),
    name: `${host || 'Session'} · ${new Date().toLocaleString()}`,
    auto,
    host,
    tabId,
    startUrl: url,
    title: tab && tab.url === url ? tab.title : '',
    startedAt: Date.now(),
    endedAt: null,
    userAgent: navigator.userAgent,
    stats: emptyStats(),
    recording: null,
  };
  await db.put('sessions', session);
  await mutateActive((a) => {
    a[tabId] = session.id;
  });
  updateBadge(tabId, session);
  broadcast({ type: 'sessions-changed' });
  if (auto) pruneAutoSessions();
  return session.id;
}

const isEmptySession = (s) => {
  const st = s.stats || {};
  return !st.requests && !st.actions && !st.screenshots && !st.errors && !s.recording;
};

async function stopSession(tabId, { pause = false } = {}) {
  if (pause) await setPaused(tabId, true);
  const sessionId = await sessionForTab(tabId);
  if (!sessionId) return { ok: true };
  await mutateActive((a) => {
    delete a[tabId];
  });
  const rec = await stopRecording(sessionId).catch(() => null);
  if (pause) await pushConfig(tabId, false).catch(() => {});
  const s = await updateSession(sessionId, (x) => {
    x.endedAt = Date.now();
    if (rec) x.recording = rec;
  });
  if (s && s.auto && isEmptySession(s)) await serial(() => db.deleteSession(s.id));
  chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  broadcast({ type: 'sessions-changed' });
  return { ok: true, sessionId };
}

async function startManual(tabId, { reload = false, record = false } = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (!TRACKABLE.test(tab.url || '')) {
    throw new Error('This page cannot be tracked. Only http(s) and file pages are supported.');
  }
  await setPaused(tabId, false);
  const sessionId = await ensureSession(tabId, tab.url, { manual: true });
  const attached = await pushConfig(tabId, true);
  let warning;
  if (record) {
    try {
      await startRecording(tabId, sessionId);
    } catch (e) {
      warning = 'Recording failed: ' + (e.message || e);
    }
  }
  if (reload) chrome.tabs.reload(tabId);
  else if (!attached) warning = warning || 'Could not attach to this page. Reload it to start capturing.';
  return { ok: true, sessionId, warning };
}

/** A session the user split off or resumed is kept (not pruned), unless it is empty. */
async function keepIfUsed(sessionId) {
  const s = await db.get('sessions', sessionId);
  if (s && s.auto && !isEmptySession(s)) await updateSession(sessionId, (x) => (x.auto = false));
}

/** Panel "+": stop the tab's current log and start a fresh one on the same page. */
function newPanelTab(tabId) {
  return withTabLock(tabId, async () => {
    const tab = await chrome.tabs.get(tabId);
    if (!TRACKABLE.test(tab.url || '')) throw new Error('This page cannot be tracked.');
    const current = await sessionForTab(tabId);
    if (current) {
      await keepIfUsed(current);
      await stopSession(tabId);
    }
    await setPaused(tabId, false);
    const n = (await db.all('sessions')).filter((s) => s.tabId === tabId).length + 1;
    const sessionId = await createSession(tabId, tab.url, { auto: false });
    await updateSession(sessionId, (x) => (x.name = `${hostOf(tab.url) || 'Session'} · Tab ${n}`));
    const attached = await pushConfig(tabId, true);
    broadcast({ type: 'sessions-changed' });
    return { ok: true, sessionId, warning: attached ? undefined : 'Reload the page to start capturing.' };
  });
}

/** Resume an earlier log on this tab; whatever was tracking here stops. */
function resumeSession(tabId, sessionId) {
  return withTabLock(tabId, async () => {
    const tab = await chrome.tabs.get(tabId);
    if (!TRACKABLE.test(tab.url || '')) throw new Error('This page cannot be tracked.');
    if (!(await db.get('sessions', sessionId))) throw new Error('That log no longer exists.');
    const current = await sessionForTab(tabId);
    if (current === sessionId) return { ok: true, sessionId };
    if (current) {
      await keepIfUsed(current);
      await stopSession(tabId);
    }
    // The log may be live in another browser tab: stop it there first.
    const active = await loadActive();
    const other = Object.keys(active).find((k) => active[k] === sessionId);
    if (other) await stopSession(Number(other), { pause: true });
    const s = await updateSession(sessionId, (x) => {
      x.endedAt = null;
      x.auto = false;
      x.tabId = tabId;
    });
    await mutateActive((a) => {
      a[tabId] = sessionId;
    });
    await setPaused(tabId, false);
    const attached = await pushConfig(tabId, true);
    updateBadge(tabId, s);
    broadcast({ type: 'sessions-changed' });
    return { ok: true, sessionId, warning: attached ? undefined : 'Reload the page to start capturing.' };
  });
}

/** Clear: empty a log and keep tracking into it. */
async function clearSessionLog(sessionId) {
  const { keepMediaOnClear } = await settings();
  const keepMedia = !!keepMediaOnClear;
  await serial(() => db.clearSession(sessionId, { keepMedia }));
  for (const [tabId, sid] of Object.entries(await loadActive())) if (sid === sessionId) lastAction.delete(Number(tabId));
  const s = await updateSession(sessionId, (x) => {
    const shots = keepMedia ? (x.stats && x.stats.screenshots) || 0 : 0;
    x.stats = { ...emptyStats(), screenshots: shots };
    if (!keepMedia && x.recording && x.recording.status !== 'recording') x.recording = null;
  });
  if (s && s.tabId != null && (await sessionForTab(s.tabId)) === sessionId) updateBadge(s.tabId, s);
  broadcast({ type: 'cleared', sessionId });
  broadcast({ type: 'sessions-changed' });
  return { ok: true, keepMedia };
}

async function pruneAutoSessions() {
  const keep = Math.max(1, Number((await settings()).keepAutoSessions) || 30);
  const live = new Set(Object.values(await loadActive()));
  const old = (await db.all('sessions'))
    .filter((s) => s.auto && !live.has(s.id))
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(keep);
  for (const s of old) await serial(() => db.deleteSession(s.id));
  if (old.length) broadcast({ type: 'sessions-changed' });
}

/** Closes sessions left open by a browser restart or extension reload. */
async function closeDanglingSessions() {
  const live = new Set(Object.values(await loadActive()));
  for (const s of await db.all('sessions')) {
    if (s.endedAt || live.has(s.id)) continue;
    if (s.auto && isEmptySession(s)) {
      await serial(() => db.deleteSession(s.id));
      continue;
    }
    await updateSession(s.id, (x) => {
      x.endedAt = x.lastEventAt || x.startedAt;
      if (x.recording && x.recording.status === 'recording') x.recording = { status: 'lost' };
    });
  }
}

// ------------------------------------------------------------------ ingest
const lastAction = new Map(); // tabId -> { id, ts }
const pageNet = new Map(); // "tab method url" -> [{ id, ts, matched }]  (page-hook calls, for merging)
const wrExtras = new Map(); // page event id -> browser-side details to merge in

const netKey = (tabId, method, url) => `${tabId} ${method} ${String(url).split('#')[0]}`;

function indexPageNet(tabId, ev) {
  if (ev.phase !== 'start') return;
  const key = netKey(tabId, ev.method, ev.url);
  const cutoff = Date.now() - 60000;
  const list = (pageNet.get(key) || []).filter((c) => c.ts > cutoff);
  list.push({ id: ev.id, ts: ev.ts, matched: false });
  pageNet.set(key, list);
  if (pageNet.size > 3000) {
    for (const [k, l] of pageNet) if (!l.some((c) => c.ts > cutoff)) pageNet.delete(k);
  }
}

/** Stores events for a tab. ctx: { tabId, frameId? }. Events may carry their own sessionId. */
function ingest(events, ctx) {
  return serial(async () => {
    const tabId = ctx.tabId;
    if (tabId == null || !Array.isArray(events)) return;
    const current = await sessionForTab(tabId);
    const groups = new Map();
    for (const ev of events) {
      if (!ev || typeof ev.id !== 'string' || typeof ev.kind !== 'string') continue;
      const sid = ev.sessionId || current;
      if (!sid) continue;
      ev.sessionId = sid;
      if (ctx.frameId != null) {
        ev.frameId = ctx.frameId;
        ev.isTop = ctx.frameId === 0;
      }
      if (!groups.has(sid)) groups.set(sid, []);
      groups.get(sid).push(ev);
    }
    const s = await settings();
    for (const [sid, list] of groups) {
      const session = await db.get('sessions', sid);
      if (!session) continue;
      const st = { ...emptyStats(), ...session.stats };
      for (const ev of list) {
        if (ev.kind === 'network') {
          if (!ev.source) ev.source = 'page';
          if (ev.phase === 'start' || ev.single) {
            st.requests++;
            if (categoryOf(ev) === 'api') st.api++;
          }
          if (ev.phase === 'end' && ((ev.failed && !ev.aborted) || ev.status >= 400)) st.errors++;
          if (ev.source === 'page') indexPageNet(tabId, ev);
          const extra = wrExtras.get(ev.id);
          if (extra) {
            Object.assign(ev, extra);
            if (ev.phase === 'end') wrExtras.delete(ev.id);
          }
        } else if (ev.kind === 'action') {
          st.actions++;
          lastAction.set(tabId, { id: ev.id, ts: ev.ts });
        } else if (ev.kind === 'console' && ev.level === 'error') st.errors++;
      }
      session.stats = st;
      await db.putMany('events', list);
      session.lastEventAt = Date.now();
      await db.put('sessions', session);
      broadcast({ type: 'live', sessionId: sid, events: list, stats: st });
      if (sid === current) {
        updateBadge(tabId, session);
        if (s.screenshotOnAction) {
          for (const ev of list) if (ev.kind === 'action') queueScreenshot(tabId, sid, ev.id, 'action');
        }
      }
    }
  });
}

// ------------------------------------------------------------------ webRequest capture
const RTYPE = {
  main_frame: 'document',
  sub_frame: 'document',
  stylesheet: 'stylesheet',
  script: 'script',
  image: 'image',
  imageset: 'image',
  font: 'font',
  media: 'media',
  xmlhttprequest: 'xhr',
  ping: 'ping',
  websocket: 'websocket',
};
// fetch/XHR/beacons are usually also seen by the page hook: hold them and try to merge.
const HELD = new Set(['xhr', 'ping']);
const wrRecs = new Map(); // requestId -> record
let wrChain = Promise.resolve();

function hdrs(list) {
  const out = {};
  for (const h of list || []) {
    const k = h.name.toLowerCase();
    const v = h.value != null ? h.value : '';
    out[k] = k in out ? `${out[k]}${k === 'set-cookie' ? '\n' : ', '}${v}` : v;
  }
  return out;
}

const statusTextOf = (line) => (line ? String(line).replace(/^\S+\s+\d+\s*/, '') : '');

async function wrBody(rb) {
  if (!rb) return null;
  if (rb.error) return { kind: 'error', error: rb.error };
  if (rb.formData) {
    return {
      kind: 'formdata',
      fields: Object.entries(rb.formData).flatMap(([k, vs]) => vs.map((v) => [k, String(v)])),
    };
  }
  if (rb.raw) {
    const max = pageConfig(await settings()).maxBodySize;
    const parts = rb.raw.filter((p) => p.bytes);
    const files = rb.raw.filter((p) => p.file).map((p) => p.file);
    const size = parts.reduce((s, p) => s + p.bytes.byteLength, 0);
    if (!parts.length) return files.length ? { kind: 'text', text: `[files] ${files.join(', ')}`, size: 0 } : null;
    const buf = new Uint8Array(Math.min(size, max));
    let off = 0;
    for (const p of parts) {
      const chunk = new Uint8Array(p.bytes, 0, Math.min(p.bytes.byteLength, buf.length - off));
      buf.set(chunk, off);
      off += chunk.length;
      if (off >= buf.length) break;
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      return { kind: 'text', text, size, truncated: size > max || undefined };
    } catch {
      return { kind: 'binary', size };
    }
  }
  return null;
}

// Batched writes of webRequest records, one transaction per tab every 250 ms.
let wrBuffer = [];
let wrTimer = null;
function queueWr(rec) {
  wrBuffer.push({ ...rec });
  if (!wrTimer) {
    wrTimer = setTimeout(() => {
      wrTimer = null;
      const batch = wrBuffer;
      wrBuffer = [];
      const byTab = new Map();
      for (const r of batch) {
        if (!byTab.has(r.tabId)) byTab.set(r.tabId, []);
        byTab.get(r.tabId).push(r);
      }
      for (const [tabId, list] of byTab) ingest(list, { tabId });
    }, 250);
  }
}

function scheduleMatch(rec) {
  setTimeout(async () => {
    const merged = await serial(async () => {
      const list = pageNet.get(netKey(rec.tabId, rec.method, rec.url)) || [];
      const cand = list.find((c) => !c.matched && Math.abs(c.ts - rec.ts) < 5000);
      if (!cand) return false;
      cand.matched = true;
      const extra = {
        browserRequestHeaders: rec.requestHeaders,
        browserStatus: rec.status || undefined,
        remoteIp: rec.ip,
        fromCache: rec.fromCache || undefined,
      };
      if (wrExtras.size > 5000) wrExtras.clear();
      wrExtras.set(cand.id, extra);
      const ev = await db.get('events', cand.id);
      if (ev) {
        Object.assign(ev, extra);
        await db.put('events', ev);
        broadcast({ type: 'live', sessionId: ev.sessionId, events: [ev] });
      }
      return true;
    });
    if (!merged) {
      // Not made by page code we hooked (e.g. a Web Worker, or a page opened before install).
      rec.single = true;
      queueWr(rec);
    }
  }, 1500);
}

function finishWr(rec, ts) {
  wrRecs.delete(rec.requestId);
  rec.phase = 'end';
  rec.duration = Math.max(0, ts - rec.ts);
  if (rec.ttfb == null && !rec.failed) rec.ttfb = rec.duration;
  if (!rec.failed) {
    rec.responseBody = {
      kind: 'skipped',
      reason:
        rec.type === 'xhr' || rec.type === 'ping'
          ? 'This call was made outside the page code API Tracker can hook (for example in a Web Worker), so its body is not readable.'
          : `Response bodies are captured for API calls (fetch / XHR). This ${rec.type} was loaded by the browser itself, which extensions cannot read.`,
    };
  }
  if (HELD.has(rec.type)) scheduleMatch(rec);
  else queueWr(rec);
}

async function handleWr(phase, d) {
  if (phase === 'before') {
    if (d.type === 'main_frame') await ensureSession(d.tabId, d.url, { topLevel: true });
    const sessionId = await sessionForTab(d.tabId);
    if (!sessionId || ignoredUrl(d.url)) return;
    const s = await settings();
    const ts = Math.round(d.timeStamp);
    const rec = {
      kind: 'network',
      id: uid('w_'),
      source: 'webRequest',
      requestId: d.requestId,
      sessionId,
      tabId: d.tabId,
      frameId: d.frameId,
      isTop: d.frameId === 0,
      phase: 'start',
      type: RTYPE[d.type] || 'other',
      method: d.method,
      url: d.url,
      pageUrl: d.documentUrl || d.initiator,
      initiatorOrigin: d.initiator,
      ts,
      status: null,
      requestHeaders: {},
      requestBody: await wrBody(d.requestBody),
    };
    const la = lastAction.get(d.tabId);
    if (la && ts - la.ts >= -50 && ts - la.ts <= s.actionWindowMs) {
      rec.actionId = la.id;
      rec.attribution = 'medium';
      rec.sinceActionMs = Math.max(0, ts - la.ts);
    }
    wrRecs.set(d.requestId, rec);
    if (!HELD.has(rec.type)) queueWr(rec);
    return;
  }
  const rec = wrRecs.get(d.requestId);
  if (!rec) return;
  const ts = Math.round(d.timeStamp);
  if (phase === 'headers') {
    rec.requestHeaders = hdrs(d.requestHeaders);
  } else if (phase === 'response') {
    rec.status = d.statusCode;
    rec.statusText = statusTextOf(d.statusLine);
    rec.responseHeaders = hdrs(d.responseHeaders);
    rec.mime = rec.responseHeaders['content-type'] || '';
    rec.ttfb = Math.max(0, ts - rec.ts);
  } else if (phase === 'redirect') {
    rec.status = d.statusCode;
    rec.statusText = statusTextOf(d.statusLine);
    if (d.responseHeaders) rec.responseHeaders = hdrs(d.responseHeaders);
    rec.redirectUrl = d.redirectUrl;
    rec.ip = d.ip;
    rec.fromCache = d.fromCache || undefined;
    finishWr(rec, ts);
  } else if (phase === 'done') {
    rec.status = d.statusCode;
    rec.statusText = statusTextOf(d.statusLine);
    if (d.responseHeaders) rec.responseHeaders = hdrs(d.responseHeaders);
    rec.mime = rec.mime || (rec.responseHeaders && rec.responseHeaders['content-type']) || '';
    rec.ip = d.ip;
    rec.fromCache = d.fromCache || undefined;
    finishWr(rec, ts);
  } else if (phase === 'error') {
    rec.failed = true;
    rec.error = d.error;
    rec.aborted = d.error === 'net::ERR_ABORTED' || undefined;
    finishWr(rec, ts);
  }
}

function onWr(phase) {
  return (d) => {
    if (d.tabId < 0) return;
    wrChain = wrChain.then(() => handleWr(phase, d)).catch((e) => console.warn('[api-tracker] webRequest', e));
  };
}
const WR_FILTER = { urls: ['<all_urls>'] };
chrome.webRequest.onBeforeRequest.addListener(onWr('before'), WR_FILTER, ['requestBody']);
chrome.webRequest.onSendHeaders.addListener(onWr('headers'), WR_FILTER, ['requestHeaders', 'extraHeaders']);
chrome.webRequest.onHeadersReceived.addListener(onWr('response'), WR_FILTER, ['responseHeaders', 'extraHeaders']);
chrome.webRequest.onBeforeRedirect.addListener(onWr('redirect'), WR_FILTER, ['responseHeaders', 'extraHeaders']);
chrome.webRequest.onCompleted.addListener(onWr('done'), WR_FILTER, ['responseHeaders', 'extraHeaders']);
chrome.webRequest.onErrorOccurred.addListener(onWr('error'), WR_FILTER);

// ------------------------------------------------------------------ screenshots
// captureVisibleTab is limited to ~2 calls per second, so captures are queued.
let shotChain = Promise.resolve();
let lastShot = 0;
let shotsPending = 0;

function queueScreenshot(tabId, sessionId, actionId, reason) {
  if (shotsPending > 4) return Promise.resolve(null); // a burst of clicks: skip rather than lag behind
  shotsPending++;
  const job = shotChain.then(async () => {
    try {
      const wait = lastShot + 550 - Date.now();
      if (wait > 0) await sleep(wait);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || !tab.active) return null; // only the visible tab can be captured
      const { screenshotQuality } = await settings();
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format: 'jpeg',
        quality: Math.min(100, Math.max(10, Number(screenshotQuality) || 70)),
      });
      lastShot = Date.now();
      const blob = { id: uid('img_'), sessionId, kind: 'image', dataUrl, ts: lastShot };
      await db.put('blobs', blob);
      const shot = { id: uid('p_'), sessionId, kind: 'screenshot', ts: lastShot, blobId: blob.id, actionId, reason };
      await serial(async () => {
        await db.put('events', shot);
        const changed = [shot];
        if (actionId) {
          const action = await db.get('events', actionId);
          if (action) {
            action.screenshotId = blob.id;
            await db.put('events', action);
            changed.push(action);
          }
        }
        const s = await db.get('sessions', sessionId);
        if (s) {
          s.stats.screenshots = (s.stats.screenshots || 0) + 1;
          await db.put('sessions', s);
        }
        broadcast({ type: 'live', sessionId, events: changed, stats: s && s.stats });
      });
      return shot;
    } catch (e) {
      console.warn('[api-tracker] screenshot failed', e);
      return null;
    } finally {
      shotsPending--;
    }
  });
  shotChain = job.catch(() => {});
  return job;
}

// ------------------------------------------------------------------ recording
async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA'],
    justification: 'Record a video of the tracked tab',
  });
}

async function startRecording(tabId, sessionId) {
  const current = await getRecording();
  if (current) {
    if (current.sessionId === sessionId) return;
    throw new Error('Another tab is already being recorded.');
  }
  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (e) {
    throw new Error(
      /invoked|activeTab/i.test(String(e.message))
        ? 'The browser only allows recording right after you click the API Tracker toolbar icon on this tab. Click the icon, then press Record.'
        : e.message || String(e)
    );
  }
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'rec-start', streamId, sessionId });
  if (!res || !res.ok) throw new Error((res && res.error) || 'Could not start the recorder');
  await chrome.storage.session.set({ recording: { sessionId, tabId } });
  const s = await updateSession(sessionId, (x) => {
    x.recording = { status: 'recording', startedAt: res.startedAt };
    x.auto = false; // a recorded session is worth keeping
  });
  if (s) updateBadge(tabId, s);
  broadcast({ type: 'sessions-changed' });
}

/** Stops the recorder if it is recording this session. Returns the recording info to store. */
async function stopRecording(sessionId) {
  const current = await getRecording();
  if (!current || current.sessionId !== sessionId) return null;
  await chrome.storage.session.remove('recording');
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'rec-stop' });
  } catch (e) {
    res = { ok: false, error: String(e) };
  }
  chrome.offscreen.closeDocument().catch(() => {});
  if (!res || !res.ok) return { status: 'failed', error: res && res.error };
  return {
    status: 'saved',
    blobId: res.blobId,
    startedAt: res.startedAt,
    stoppedAt: res.stoppedAt,
    size: res.size,
    mime: res.mime,
  };
}

async function onRecordingEnded(msg) {
  // The capture stream ended on its own (tab closed, capture revoked).
  await chrome.storage.session.remove('recording');
  if (!msg.sessionId) return;
  await updateSession(msg.sessionId, (s) => {
    s.recording = msg.ok
      ? { status: 'saved', blobId: msg.blobId, startedAt: msg.startedAt, stoppedAt: msg.stoppedAt, size: msg.size, mime: msg.mime }
      : { status: 'failed', error: msg.error };
  });
  chrome.offscreen.closeDocument().catch(() => {});
  broadcast({ type: 'sessions-changed' });
}

// ------------------------------------------------------------------ badge
async function updateBadge(tabId, session) {
  try {
    const st = session.stats || {};
    const n = st.api || 0;
    const rec = await getRecording();
    const recording = rec && rec.tabId === tabId;
    await chrome.action.setBadgeBackgroundColor({ tabId, color: recording ? '#dc2626' : '#4f46e5' });
    await chrome.action.setBadgeText({ tabId, text: recording ? 'REC' : n > 999 ? '999+' : n ? String(n) : '' });
    await chrome.action.setTitle({ tabId, title: `API Tracker: ${n} API calls, ${st.requests || 0} requests on this page` });
  } catch {
    /* tab gone */
  }
}

// ------------------------------------------------------------------ replay
async function replayRequest({ eventId }) {
  const ev = await db.get('events', eventId);
  if (!ev || ev.kind !== 'network') throw new Error('Request not found');
  const active = await loadActive();
  const tabKey = Object.keys(active).find((k) => active[k] === ev.sessionId);
  if (!tabKey) throw new Error('This session is not live. Open the page again to replay requests.');
  const b = ev.requestBody;
  const bodyText = b && b.text != null ? b.text : null;
  const fields = b && b.kind === 'formdata' ? b.fields : null;
  const headers = { ...(ev.requestHeaders || {}) };
  // Headers the browser sets itself cannot (and should not) be replayed from script.
  for (const k of Object.keys(headers)) {
    if (/^(cookie|host|origin|referer|user-agent|content-length|connection|accept-encoding|sec-|proxy-)/i.test(k)) delete headers[k];
  }
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: Number(tabKey) },
    world: 'MAIN',
    args: [ev.url, ev.method, headers, bodyText, fields],
    func: async (url, method, hdr, body, formFields) => {
      let payload = body;
      if (formFields) {
        payload = new FormData();
        for (const [k, v] of formFields) if (typeof v === 'string') payload.append(k, v);
        delete hdr['content-type'];
      }
      try {
        const r = await fetch(url, {
          method,
          headers: hdr,
          body: /^(GET|HEAD)$/i.test(method) ? undefined : payload,
          credentials: 'include',
        });
        return { ok: true, status: r.status };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },
  });
  return res ? res.result : { ok: false, error: 'No result' };
}

// ------------------------------------------------------------------ messages
async function tabState(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const sessionId = await sessionForTab(tabId);
  const session = sessionId ? await db.get('sessions', sessionId) : null;
  const rec = await getRecording();
  return {
    ok: true,
    tabId,
    trackable: !!tab && TRACKABLE.test(tab.url || ''),
    url: tab && tab.url,
    title: tab && tab.title,
    session,
    paused: (await loadPaused()).has(tabId),
    recording: !!rec && rec.tabId === tabId,
    recordingElsewhere: !!rec && rec.tabId !== tabId,
  };
}

const handlers = {
  async hello(_msg, sender) {
    const tabId = sender.tab && sender.tab.id;
    let sessionId = null;
    if (tabId != null) {
      const top = sender.frameId === 0;
      sessionId = await ensureSession(tabId, top ? sender.url : sender.tab.url, { topLevel: top });
    }
    return { type: 'config', enabled: !!sessionId, settings: pageConfig(await settings()) };
  },
  events(msg, sender) {
    if (sender.tab) ingest(msg.events, { tabId: sender.tab.id, frameId: sender.frameId ?? 0 });
    return { ok: true };
  },
  'tab:state': (msg) => tabState(msg.tabId),
  'tab:start': (msg) => startManual(msg.tabId, msg),
  'tab:stop': (msg) => stopSession(msg.tabId, { pause: true }),
  'tab:new': (msg) => newPanelTab(msg.tabId),
  'tab:resume': (msg) => resumeSession(msg.tabId, msg.sessionId),
  'dash:clear': (msg) => clearSessionLog(msg.sessionId),
  async 'tab:screenshot'(msg) {
    const sessionId = await sessionForTab(msg.tabId);
    if (!sessionId) throw new Error('This tab is not being tracked.');
    const shot = await queueScreenshot(msg.tabId, sessionId, null, 'manual');
    if (!shot) throw new Error('Screenshot failed. The tab must be visible.');
    return { ok: true };
  },
  async 'rec:start'(msg) {
    let sessionId = await sessionForTab(msg.tabId);
    if (!sessionId) sessionId = (await startManual(msg.tabId)).sessionId;
    await startRecording(msg.tabId, sessionId);
    return { ok: true };
  },
  async 'rec:stop'(msg) {
    const sessionId = await sessionForTab(msg.tabId);
    if (!sessionId) return { ok: true };
    const rec = await stopRecording(sessionId);
    const s = await updateSession(sessionId, (x) => {
      if (rec) x.recording = rec;
    });
    if (s) updateBadge(msg.tabId, s);
    broadcast({ type: 'sessions-changed' });
    return { ok: true, recording: rec };
  },
  'rec-ended': (msg) => onRecordingEnded(msg),
  async 'dash:state'() {
    return { ok: true, active: { ...(await loadActive()) } };
  },
  async 'dash:rename'(msg) {
    await updateSession(msg.sessionId, (s) => {
      s.name = String(msg.name || '').slice(0, 200) || s.name;
      s.auto = false; // named sessions are kept
    });
    broadcast({ type: 'sessions-changed' });
    return { ok: true };
  },
  async 'dash:delete'(msg) {
    const active = await loadActive();
    const tabKey = Object.keys(active).find((k) => active[k] === msg.sessionId);
    if (tabKey) await stopSession(Number(tabKey), { pause: true });
    await serial(() => db.deleteSession(msg.sessionId));
    broadcast({ type: 'sessions-changed' });
    return { ok: true };
  },
  async 'dash:clearAll'() {
    const active = await loadActive();
    for (const tabId of Object.keys(active)) await stopSession(Number(tabId));
    await serial(() => db.clearAll());
    broadcast({ type: 'sessions-changed' });
    return { ok: true };
  },
  'dash:replay': (msg) => replayRequest(msg),
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;
  const handler = handlers[msg.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(
      (r) => sendResponse(r ?? { ok: true }),
      (e) => sendResponse({ ok: false, error: String((e && e.message) || e) })
    );
  return true;
});

// ------------------------------------------------------------------ browser events
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (!info.url && info.status !== 'complete' && !info.title) return;
  const sessionId = await sessionForTab(tabId);
  if (!sessionId) return;
  if (info.url) {
    await serial(async () => {
      const ev = { id: uid('v_'), sessionId, kind: 'navigation', ts: Date.now(), url: info.url, title: tab.title };
      await db.put('events', ev);
      broadcast({ type: 'live', sessionId, events: [ev] });
    });
  }
  if (info.title) {
    const s = await updateSession(sessionId, (x) => {
      if (!x.title) x.title = info.title;
    });
    if (s) updateBadge(tabId, s);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  lastAction.delete(tabId);
  setPaused(tabId, false).catch(() => {});
  stopSession(tabId).catch(() => {});
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const sessionId = await sessionForTab(tab.id);
  if (command === 'toggle-tracking') {
    if (sessionId) await stopSession(tab.id, { pause: true });
    else await startManual(tab.id).catch((e) => console.warn('[api-tracker]', e));
  } else if (command === 'take-screenshot' && sessionId) {
    queueScreenshot(tab.id, sessionId, null, 'manual');
  }
});

/** Turning auto-tracking off stops the sessions it started (manual ones keep running). */
async function stopAutoSessions() {
  const active = await loadActive();
  for (const tabId of Object.keys(active)) {
    const s = await db.get('sessions', active[tabId]);
    if (s && s.auto) {
      await stopSession(Number(tabId));
      await pushConfig(Number(tabId), false);
    }
  }
}

/** Turning auto-tracking on starts every open website tab (clearing per-tab pauses). */
async function startOpenTabs() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (!TRACKABLE.test(tab.url || '')) continue;
    await setPaused(tab.id, false);
    await ensureSession(tab.id, tab.url, {});
    await pushConfig(tab.id, true);
  }
}

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const was = changes.settings.oldValue ? changes.settings.oldValue.autoTrack : undefined;
  const now = changes.settings.newValue ? changes.settings.newValue.autoTrack : undefined;
  settingsP = null;
  await refreshIgnore();
  if (was !== false && now === false) await stopAutoSessions();
  if (was === false && now === true) await startOpenTabs();
  const active = await loadActive();
  for (const tabId of Object.keys(active)) pushConfig(Number(tabId), true);
});

// Clicking the toolbar icon opens the live side panel. Browsers without a side panel
// get the dashboard in a tab instead.
function setupAction() {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL(DASHBOARD_URL) });
});

chrome.runtime.onStartup.addListener(() => closeDanglingSessions());
chrome.runtime.onInstalled.addListener(async () => {
  await migrateSettings();
  settingsP = null;
  await refreshIgnore();
  await closeDanglingSessions();
});
setupAction();
refreshIgnore();
