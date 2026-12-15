// API Tracker: background service worker.
// Owns sessions, stores events, takes screenshots and drives the tab recorder.

import { db } from '../shared/db.js';
import { uid, sleep, getSettings, saveSettings, pageConfig } from '../shared/util.js';

const OFFSCREEN_URL = 'src/offscreen/offscreen.html';
const TRACKABLE = /^(https?|file):/i;

// ------------------------------------------------------------------ state
// tabId -> sessionId. Kept in storage.session so it survives service-worker restarts.
async function getActive() {
  const { active = {} } = await chrome.storage.session.get('active');
  return active;
}
async function setActive(active) {
  await chrome.storage.session.set({ active });
}
async function sessionForTab(tabId) {
  return (await getActive())[tabId] || null;
}
async function getRecording() {
  const { recording = null } = await chrome.storage.session.get('recording');
  return recording;
}

// All session writes go through this queue so concurrent updates never overwrite each other.
let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(fn);
  chain = p.catch((e) => console.warn('[api-tracker]', e));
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

// ------------------------------------------------------------------ page config
async function pushConfig(tabId, enabled) {
  const settings = pageConfig(await getSettings());
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'config', enabled, settings });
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
async function startSession(tabId, opts = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (!TRACKABLE.test(tab.url || '')) {
    throw new Error('This page cannot be tracked. Only http(s) and file pages are supported.');
  }
  const active = await getActive();
  if (active[tabId]) return { ok: true, sessionId: active[tabId] };
  if (typeof opts.screenshots === 'boolean') await saveSettings({ screenshotOnAction: opts.screenshots });

  let host = '';
  try {
    host = new URL(tab.url).host;
  } catch {}
  const session = {
    id: uid('s_'),
    name: (opts.name || '').trim() || `${host || 'Session'} · ${new Date().toLocaleString()}`,
    tabId,
    startUrl: tab.url,
    title: tab.title,
    startedAt: Date.now(),
    endedAt: null,
    userAgent: navigator.userAgent,
    stats: { requests: 0, actions: 0, errors: 0, screenshots: 0 },
    recording: null,
  };
  await db.put('sessions', session);
  active[tabId] = session.id;
  await setActive(active);

  const attached = await pushConfig(tabId, true);
  updateBadge(tabId, session);
  broadcast({ type: 'sessions-changed' });

  let warning;
  if (!attached) warning = 'Could not attach to this page. Reload it to start capturing.';
  if (opts.record) {
    try {
      await startRecording(tabId, session.id);
    } catch (e) {
      warning = 'Recording failed: ' + (e.message || e);
    }
  }
  if (opts.reload) chrome.tabs.reload(tabId);
  return { ok: true, sessionId: session.id, warning };
}

async function stopSession(tabId) {
  const active = await getActive();
  const sessionId = active[tabId];
  if (!sessionId) return { ok: true };
  delete active[tabId];
  await setActive(active);

  const rec = await stopRecording(sessionId).catch(() => null);
  await pushConfig(tabId, false).catch(() => {});
  await updateSession(sessionId, (s) => {
    s.endedAt = Date.now();
    if (rec) s.recording = rec;
  });
  chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
  broadcast({ type: 'sessions-changed' });
  return { ok: true, sessionId };
}

/** Closes sessions left open by a browser restart or extension reload. */
async function closeDanglingSessions() {
  const active = new Set(Object.values(await getActive()));
  for (const s of await db.all('sessions')) {
    if (!s.endedAt && !active.has(s.id)) {
      await updateSession(s.id, (x) => {
        x.endedAt = x.lastEventAt || x.startedAt;
        if (x.recording && x.recording.status === 'recording') x.recording = { status: 'lost' };
      });
    }
  }
}

// ------------------------------------------------------------------ ingest
function ingest(events, sender) {
  return serial(async () => {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null || !Array.isArray(events)) return;
    const sessionId = await sessionForTab(tabId);
    if (!sessionId) return;
    const session = await db.get('sessions', sessionId);
    if (!session) return;

    const stored = [];
    for (const ev of events) {
      if (!ev || typeof ev.id !== 'string' || typeof ev.kind !== 'string') continue;
      ev.sessionId = sessionId;
      ev.frameId = sender.frameId ?? 0;
      ev.isTop = ev.frameId === 0;
      if (ev.kind === 'network') {
        if (ev.phase === 'start') session.stats.requests++;
        else if (ev.failed || ev.status >= 400) session.stats.errors++;
      } else if (ev.kind === 'action') session.stats.actions++;
      else if (ev.kind === 'console' && ev.level === 'error') session.stats.errors++;
      stored.push(ev);
    }
    if (!stored.length) return;
    await db.putMany('events', stored);
    session.lastEventAt = Date.now();
    await db.put('sessions', session);
    broadcast({ type: 'live', sessionId, events: stored, stats: session.stats });
    updateBadge(tabId, session);

    const settings = await getSettings();
    if (settings.screenshotOnAction) {
      for (const ev of stored) if (ev.kind === 'action') queueScreenshot(tabId, sessionId, ev.id, 'action');
    }
  });
}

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
      const { screenshotQuality } = await getSettings();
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
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'rec-start', streamId, sessionId });
  if (!res || !res.ok) throw new Error((res && res.error) || 'Could not start the recorder');
  await chrome.storage.session.set({ recording: { sessionId, tabId } });
  const s = await updateSession(sessionId, (x) => {
    x.recording = { status: 'recording', startedAt: res.startedAt };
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
    const n = session.stats.requests;
    const rec = await getRecording();
    const recording = rec && rec.tabId === tabId;
    await chrome.action.setBadgeBackgroundColor({ tabId, color: recording ? '#dc2626' : '#4f46e5' });
    await chrome.action.setBadgeText({ tabId, text: n > 999 ? '999+' : n ? String(n) : recording ? 'REC' : 'ON' });
  } catch {
    /* tab gone */
  }
}

// ------------------------------------------------------------------ replay
async function replayRequest({ eventId }) {
  const ev = await db.get('events', eventId);
  if (!ev || ev.kind !== 'network') throw new Error('Request not found');
  const active = await getActive();
  const tabKey = Object.keys(active).find((k) => active[k] === ev.sessionId);
  if (!tabKey) throw new Error('This session is not live. Start tracking the tab again to replay requests.');
  const b = ev.requestBody;
  const bodyText = b && b.text != null ? b.text : null;
  const fields = b && b.kind === 'formdata' ? b.fields : null;
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: Number(tabKey) },
    world: 'MAIN',
    args: [ev.url, ev.method, ev.requestHeaders || {}, bodyText, fields],
    func: async (url, method, headers, body, formFields) => {
      let payload = body;
      if (formFields) {
        payload = new FormData();
        for (const [k, v] of formFields) if (typeof v === 'string') payload.append(k, v);
        delete headers['content-type'];
      }
      try {
        const r = await fetch(url, {
          method,
          headers,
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
    trackable: !!tab && TRACKABLE.test(tab.url || ''),
    url: tab && tab.url,
    title: tab && tab.title,
    session,
    recording: !!rec && rec.tabId === tabId,
    recordingElsewhere: !!rec && rec.tabId !== tabId,
    settings: await getSettings(),
  };
}

const handlers = {
  async hello(_msg, sender) {
    const tabId = sender.tab && sender.tab.id;
    const sessionId = tabId != null ? await sessionForTab(tabId) : null;
    return { type: 'config', enabled: !!sessionId, settings: pageConfig(await getSettings()) };
  },
  events(msg, sender) {
    ingest(msg.events, sender);
    return { ok: true };
  },
  'popup:state': (msg) => tabState(msg.tabId),
  'popup:start': (msg) => startSession(msg.tabId, msg),
  'popup:stop': (msg) => stopSession(msg.tabId),
  async 'popup:screenshot'(msg) {
    const sessionId = await sessionForTab(msg.tabId);
    if (!sessionId) throw new Error('This tab is not being tracked.');
    const shot = await queueScreenshot(msg.tabId, sessionId, null, 'manual');
    return { ok: !!shot };
  },
  async 'rec:start'(msg) {
    const sessionId = await sessionForTab(msg.tabId);
    if (!sessionId) throw new Error('Start tracking first.');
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
    return { ok: true, active: await getActive() };
  },
  async 'dash:rename'(msg) {
    await updateSession(msg.sessionId, (s) => {
      s.name = String(msg.name || '').slice(0, 200) || s.name;
    });
    broadcast({ type: 'sessions-changed' });
    return { ok: true };
  },
  async 'dash:delete'(msg) {
    const active = await getActive();
    const tabKey = Object.keys(active).find((k) => active[k] === msg.sessionId);
    if (tabKey) await stopSession(Number(tabKey));
    await serial(() => db.deleteSession(msg.sessionId));
    broadcast({ type: 'sessions-changed' });
    return { ok: true };
  },
  async 'dash:clearAll'() {
    const active = await getActive();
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
  if (!info.url && info.status !== 'complete') return;
  const sessionId = await sessionForTab(tabId);
  if (!sessionId) return;
  if (info.url) {
    await serial(async () => {
      const ev = { id: uid('v_'), sessionId, kind: 'navigation', ts: Date.now(), url: info.url, title: tab.title };
      await db.put('events', ev);
      broadcast({ type: 'live', sessionId, events: [ev] });
    });
  }
  const s = await db.get('sessions', sessionId);
  if (s) updateBadge(tabId, s);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  stopSession(tabId).catch(() => {});
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const sessionId = await sessionForTab(tab.id);
  if (command === 'toggle-tracking') {
    if (sessionId) await stopSession(tab.id);
    else await startSession(tab.id, {}).catch((e) => console.warn('[api-tracker]', e));
  } else if (command === 'take-screenshot' && sessionId) {
    queueScreenshot(tab.id, sessionId, null, 'manual');
  }
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const active = await getActive();
  for (const tabId of Object.keys(active)) pushConfig(Number(tabId), true);
});

chrome.runtime.onStartup.addListener(() => closeDanglingSessions());
chrome.runtime.onInstalled.addListener(() => closeDanglingSessions());
