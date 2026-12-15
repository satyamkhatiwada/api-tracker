// API Tracker dashboard: runs as a full tab and inside the browser side panel (?panel=1).

import { db } from '../shared/db.js';
import { uid, getSettings, saveSettings } from '../shared/util.js';
import {
  esc,
  truncate,
  fmtBytes,
  fmtMs,
  fmtClock,
  fmtDate,
  fmtElapsed,
  shortUrl,
  hostOf,
  statusClass,
  statusLabel,
  isError,
  responseSize,
  actionSummary,
  elementKind,
  tryParseJson,
  prettyText,
  queryParams,
  categoryOf,
  isStatic,
  sentWith,
} from '../shared/format.js';
import { buildSteps, stepNumbers } from '../shared/steps.js';
import { toHar, toHtmlReport, toJsonExport, parseImport, maskEvents, toCurl, toFetchSnippet } from '../shared/export.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const params = new URLSearchParams(location.search);
const IS_PANEL = params.has('panel');
document.body.classList.toggle('panel', IS_PANEL);

const S = {
  sessions: [],
  active: {}, // tabId -> sessionId
  sessionId: null,
  session: null,
  events: new Map(),
  steps: [],
  stepNums: new Map(),
  view: 'steps',
  q: '',
  status: 'all',
  level: 'all',
  selected: null,
  detailTab: 'overview',
  bodyMode: 'pretty',
  sort: { key: 'ts', dir: 1 },
  videoFor: null,
  pendingSeek: null,
  settings: null,
  type: 'all', // request category filter
  expanded: new Set(), // steps whose static files are expanded
  tab: null, // state of the tab the control bar acts on
  manualPick: false,
  lastFollowed: null,
};
const imageCache = new Map();
let videoUrl = null;

// ================================================================ data
const liveIds = () => new Set(Object.values(S.active));
const isLive = () => !!S.session && liveIds().has(S.session.id);

async function loadSessions() {
  S.sessions = (await db.all('sessions')).sort((a, b) => b.startedAt - a.startedAt);
  try {
    const res = await chrome.runtime.sendMessage({ type: 'dash:state' });
    S.active = (res && res.active) || {};
  } catch {
    S.active = {};
  }
}

async function selectSession(id) {
  const session = S.sessions.find((s) => s.id === id);
  if (!session) return;
  S.sessionId = id;
  S.session = session;
  S.events = new Map((await db.bySession('events', id)).map((e) => [e.id, e]));
  S.selected = null;
  S.videoFor = null;
  const p = new URLSearchParams(location.search);
  p.set('session', id);
  history.replaceState(null, '', '?' + p.toString());
  document.body.classList.remove('sidebar-open');
  render();
  $('#content').scrollTop = 0;
}

function clearSelection() {
  S.sessionId = null;
  S.session = null;
  S.events = new Map();
  S.selected = null;
}

/** Side panel: show the session of the tab the user is looking at. */
const autoStarted = new Set();
async function followActiveTab() {
  let tab;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {}
  if (!tab) return;
  const id = S.active[tab.id];
  if (id && (id !== S.lastFollowed || !S.manualPick)) {
    S.lastFollowed = id;
    S.manualPick = false;
    if (id !== S.sessionId) await selectSession(id);
  } else if (!id && !S.manualPick) {
    // Nothing tracking here: show this tab's most recent (stopped) log, if it has one.
    const last = S.sessions.filter((s) => s.tabId === tab.id).sort((a, b) => b.startedAt - a.startedAt)[0];
    if (last && last.id !== S.sessionId) await selectSession(last.id);
    else if (!last && S.sessionId) {
      clearSelection();
      render();
    }
  }
  await refreshTabState();
  // Opening the panel on a page that was open before the extension was installed: attach now.
  const t = S.tab;
  if (!id && t && t.trackable && !t.paused && S.settings.autoTrack && !autoStarted.has(tab.id)) {
    autoStarted.add(tab.id);
    await chrome.runtime.sendMessage({ type: 'tab:start', tabId: tab.id });
  }
}

/** The tab the control bar acts on: the active tab in the panel, the session's tab otherwise. */
async function refreshTabState() {
  let tabId = null;
  if (IS_PANEL) {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = tab ? tab.id : null;
    } catch {}
  } else if (S.sessionId) {
    const key = Object.keys(S.active).find((k) => S.active[k] === S.sessionId);
    tabId = key != null ? Number(key) : null;
  }
  try {
    S.tab = tabId != null ? await chrome.runtime.sendMessage({ type: 'tab:state', tabId }) : null;
  } catch {
    S.tab = null;
  }
  renderControls();
}

async function refreshSessions() {
  const prevRec = S.session && JSON.stringify(S.session.recording);
  await loadSessions();
  if (S.sessionId && !S.sessions.some((s) => s.id === S.sessionId)) clearSelection();
  if (S.sessionId) S.session = S.sessions.find((s) => s.id === S.sessionId);
  if (IS_PANEL) await followActiveTab();
  else {
    if (!S.sessionId && S.sessions[0]) return selectSession(S.sessions[0].id);
    refreshTabState();
  }
  if (S.session && JSON.stringify(S.session.recording) !== prevRec) S.videoFor = null;
  render();
}

// ================================================================ filtering
const hayCache = new WeakMap();
function haystack(ev) {
  let h = hayCache.get(ev);
  if (h !== undefined) return h;
  if (ev.kind === 'network') {
    h = [
      ev.method,
      ev.url,
      statusLabel(ev),
      ev.type,
      ev.requestBody && ev.requestBody.text && ev.requestBody.text.slice(0, 200000),
      ev.responseBody && ev.responseBody.text && ev.responseBody.text.slice(0, 200000),
    ].join(' ');
  } else if (ev.kind === 'console') h = [ev.level, ...(ev.args || []), ev.stack || ''].join(' ');
  else if (ev.kind === 'action') h = [ev.type, actionSummary(ev), ev.target && ev.target.selector].join(' ');
  else if (ev.kind === 'navigation') h = ev.url || '';
  else h = '';
  h = h.toLowerCase();
  hayCache.set(ev, h);
  return h;
}
const matchText = (ev) => !S.q || haystack(ev).includes(S.q);
const matchType = (ev) => S.type === 'all' || (ev.kind === 'network' && categoryOf(ev) === S.type);
function matchStatus(ev) {
  if (!matchType(ev)) return false;
  if (S.status === 'all') return true;
  if (ev.kind !== 'network') return false;
  const c = statusClass(ev);
  if (S.status === 'errors') return c === 's4' || c === 's5' || c === 'failed';
  return c === S.status;
}

// ================================================================ render: shell
function render() {
  S.steps = buildSteps([...S.events.values()]);
  S.stepNums = stepNumbers(S.steps);
  renderSessionList();
  renderToolbar();
  renderContent();
  renderDetail();
}

let renderTimer = null;
let detailDirty = false;
let contentDirty = false;
function scheduleRender() {
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    renderSessionList();
    // Other tabs' sessions only update the sidebar counts.
    if (!contentDirty) return;
    contentDirty = false;
    S.steps = buildSteps([...S.events.values()]);
    S.stepNums = stepNumbers(S.steps);
    renderToolbar();
    renderContent();
    if (detailDirty) {
      detailDirty = false;
      renderDetail();
    }
  }, 250);
}

function renderSessionList() {
  const live = liveIds();
  $('#sessionList').innerHTML = S.sessions.length
    ? S.sessions
        .map((s) => {
          const st = s.stats || {};
          return `<li class="${s.id === S.sessionId ? 'active' : ''}" data-session="${esc(s.id)}">
  <div class="s-name">${live.has(s.id) ? '<span class="dot live" title="Live"></span>' : ''}${esc(s.name)}</div>
  <div class="s-meta">${esc(hostOf(s.startUrl) || s.startUrl || '')} · ${fmtDate(s.startedAt)}</div>
  <div class="s-stats"><span>${st.api || 0} API</span><span>${st.requests || 0} requests</span><span>${st.actions || 0} steps</span>${st.errors ? `<span class="bad">${st.errors} errors</span>` : ''}${s.recording && s.recording.status === 'saved' ? '<span>▶ video</span>' : ''}${s.imported ? '<span>imported</span>' : ''}</div>
  <button class="icon del" data-delete="${esc(s.id)}" title="Delete session">✕</button>
</li>`;
        })
        .join('')
    : '<li class="empty">No sessions yet. Open any website: it is tracked automatically.</li>';
  renderPanelTabs();
}

/** Panel tabs: the logs of the current browser tab, like browser tabs. Only one tracks at a time. */
function renderPanelTabs() {
  const el = $('#ptabs');
  const t = S.tab;
  if (!IS_PANEL || !t || !t.trackable) {
    el.hidden = true;
    return;
  }
  const live = liveIds();
  const list = S.sessions.filter((s) => s.tabId === t.tabId).sort((a, b) => a.startedAt - b.startedAt);
  const tabs = list
    .map((s, i) => {
      const label = s.name.includes(' · ') ? `Tab ${i + 1}` : s.name;
      const on = live.has(s.id);
      return `<button class="ptab${s.id === S.sessionId ? ' on' : ''}${on ? ' live' : ''}" data-ptab="${esc(s.id)}" title="${esc(s.name)}${on ? ' (tracking)' : ' (stopped: open it and press Resume to track again)'}">
  ${on ? '<span class="dot live"></span>' : '<span class="ptab-paused" aria-label="stopped"></span>'}<span class="ptab-name">${esc(label)}</span><span class="ptab-count">${(s.stats && s.stats.api) || 0}</span>
</button>`;
    })
    .slice(-12)
    .join('');
  el.hidden = false;
  el.innerHTML = `${tabs}<button class="ptab add" data-act="newtab" title="New tab: stop tracking the current one and start a clean log here">+</button>`;
}

/** Hopping to another panel tab stops the one that was tracking. */
async function hopToTab(id) {
  const t = S.tab;
  // Pick first, so the "sessions changed" refresh the stop triggers keeps this tab open.
  S.manualPick = true;
  S.sessionId = id;
  if (t && t.session && t.session.id !== id) {
    await chrome.runtime.sendMessage({ type: 'tab:stop', tabId: t.tabId });
  }
  await loadSessions();
  await selectSession(id);
  await refreshTabState();
}

/** The bar with Record / Screenshot / Pause for the current tab. */
function autoSwitch() {
  const on = !!(S.settings && S.settings.autoTrack);
  return `<label class="switch" title="When on, every website you open is tracked automatically">
  <input type="checkbox" class="auto-toggle"${on ? ' checked' : ''} />
  <span class="track"></span><span>Auto-track ${on ? 'on' : 'off'}</span>
</label>`;
}

function syncAutoToggles() {
  const on = !!(S.settings && S.settings.autoTrack);
  $$('.auto-toggle').forEach((el) => (el.checked = on));
}

async function setAutoTrack(on) {
  S.settings = await saveSettings({ autoTrack: on });
  syncAutoToggles();
  renderControls();
  toast(on ? 'Auto-tracking on: websites you open are tracked' : 'Auto-tracking off: no new sites are tracked');
  await refreshSessions();
}

function renderControls() {
  const bar = $('#controls');
  const t = S.tab;
  bar.hidden = false;
  syncAutoToggles();
  const clear = S.session
    ? `<button data-act="clear" title="Delete everything in this log${S.settings && S.settings.keepMediaOnClear ? ' except screenshots and video' : ''} and keep tracking">🗑 Clear</button>`
    : '';
  if (!t) {
    bar.innerHTML = `${autoSwitch()}${clear}<span class="spacer"></span>${IS_PANEL ? '<button data-act="open-full" class="ghost">Full view ↗</button>' : ''}`;
    renderPanelTabs();
    return;
  }
  const full = IS_PANEL ? '<button data-act="open-full" class="ghost" title="Open the full dashboard in a tab">Full view ↗</button>' : '';
  const viewingOld = S.session && t.trackable && (!t.session || t.session.id !== S.session.id) && (IS_PANEL ? S.session.tabId === t.tabId : true);
  if (!t.trackable) {
    bar.innerHTML = `${autoSwitch()}<span class="muted">Browser pages (edge://, chrome://, the extension store) can't be tracked. Open a website.</span><span class="spacer"></span>${full}`;
  } else if (viewingOld) {
    bar.innerHTML = `${autoSwitch()}<span class="muted">This tab is stopped.</span>
<button data-act="resume" class="primary" title="Track into this log again (the tab that is tracking now stops)">▶ Resume</button>
${clear}<span class="spacer"></span>${full}`;
  } else if (t.session) {
    bar.innerHTML = `${autoSwitch()}<span class="live-badge">● Tracking</span>
${clear}
<button data-act="${t.recording ? 'stoprec' : 'record'}" class="${t.recording ? 'recording' : ''}" ${t.recordingElsewhere ? 'disabled title="Another tab is being recorded"' : ''}>${t.recording ? '■ Stop recording' : '● Record video'}</button>
<button data-act="shot">Screenshot</button>
<button data-act="pause" title="Stop tracking until you press Resume">❚❚ Pause</button>
<span class="spacer"></span>${full}`;
  } else {
    const why = t.paused ? 'Tracking is paused on this tab.' : S.settings && !S.settings.autoTrack ? 'Auto-tracking is off.' : 'Not tracking this tab yet.';
    bar.innerHTML = `${autoSwitch()}<span class="muted">${why}</span>
<button data-act="track" class="primary">Track this tab</button>
<button data-act="track-reload" title="Reload so calls made while the page loads are captured too">Track &amp; reload</button>
<span class="spacer"></span>${full}`;
  }
  renderPanelTabs();
}

async function controlAction(act, button) {
  const t = S.tab;
  if (act === 'open-full') {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/dashboard/dashboard.html') + (S.sessionId ? `?session=${encodeURIComponent(S.sessionId)}` : '') });
    return;
  }
  if (act === 'clear') {
    if (!S.sessionId) return;
    if (button) button.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'dash:clear', sessionId: S.sessionId });
      if (!res || res.ok === false) toast((res && res.error) || 'Could not clear', true);
      else toast(res.keepMedia ? 'Cleared. Screenshots and video kept.' : 'Cleared.' + (isLive() ? ' Still tracking.' : ''));
    } finally {
      if (button) button.disabled = false;
    }
    return;
  }
  if (!t) return;
  const msg = {
    newtab: { type: 'tab:new', tabId: t.tabId },
    resume: { type: 'tab:resume', tabId: t.tabId, sessionId: S.sessionId },
    track: { type: 'tab:start', tabId: t.tabId },
    'track-reload': { type: 'tab:start', tabId: t.tabId, reload: true },
    pause: { type: 'tab:stop', tabId: t.tabId },
    record: { type: 'rec:start', tabId: t.tabId },
    stoprec: { type: 'rec:stop', tabId: t.tabId },
    shot: { type: 'tab:screenshot', tabId: t.tabId },
  }[act];
  if (!msg) return;
  if (button) button.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage(msg);
    if (!res || res.ok === false) toast((res && res.error) || 'Something went wrong', true);
    else if (res.warning) toast(res.warning, true);
    else if (act === 'shot') toast('Screenshot saved');
    else if (act === 'stoprec') toast('Recording saved. Open the Video view to watch it.');
    else if (act === 'newtab') toast('New tab started. The previous one is stopped.');
    else if (act === 'resume') toast('Resumed. Tracking into this tab again.');
    if (act === 'track' || act === 'track-reload' || act === 'newtab' || act === 'resume') S.manualPick = false;
    if (res && res.sessionId && (act === 'newtab' || act === 'resume')) {
      await loadSessions();
      await selectSession(res.sessionId);
    }
  } finally {
    if (button) button.disabled = false;
    await refreshSessions();
  }
}

function renderToolbar() {
  const s = S.session;
  const name = $('#sessionName');
  if (document.activeElement !== name) name.value = s ? s.name : '';
  name.disabled = !s;
  const recording = s && s.recording && s.recording.status === 'recording';
  $('#sessionMeta').innerHTML = s
    ? `${isLive() ? '<span class="live-badge">● LIVE</span>' : ''}${recording ? '<span class="rec-badge">● REC</span>' : ''}<span class="ellipsis" title="${esc(s.startUrl)}">${esc(s.startUrl)}</span><span>${fmtDate(s.startedAt)}</span><span>${fmtElapsed((s.endedAt || Date.now()) - s.startedAt)}</span>`
    : '';
  $$('#views button').forEach((b) => b.classList.toggle('on', b.dataset.view === S.view));
  $$('#statusFilter button').forEach((b) => b.classList.toggle('on', b.dataset.status === S.status));
  $$('#typeFilter button').forEach((b) => b.classList.toggle('on', b.dataset.type === S.type));
  $('#statusFilter').hidden = S.view === 'console' || S.view === 'video';
  $('#typeFilter').hidden = S.view === 'console' || S.view === 'video';
  $('#exportBtn').disabled = !s;
  $('[data-export="video"]').disabled = !(s && s.recording && s.recording.blobId);

  if (!s) {
    $('#summary').textContent = '';
    return;
  }
  const net = [...S.events.values()].filter((e) => e.kind === 'network');
  const done = net.filter((e) => e.phase === 'end' && !e.failed && e.duration != null);
  const errors = [...S.events.values()].filter(isError).length;
  const avg = done.length ? done.reduce((sum, e) => sum + e.duration, 0) / done.length : null;
  const api = net.filter((e) => categoryOf(e) === 'api').length;
  $('#summary').innerHTML = `<span><b>${api}</b> API</span><span>${net.length} requests</span><span>${S.steps.filter((x) => x.action).length} steps</span>${errors ? `<span class="bad">${errors} errors</span>` : ''}<span>avg ${fmtMs(avg)}</span>`;
}

function renderContent() {
  const c = $('#content');
  if (!S.session) {
    c.innerHTML = onboarding();
    S.videoFor = null;
    return;
  }
  if (S.view === 'video') return renderVideo();
  if (S.videoFor) {
    S.videoFor = null;
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    videoUrl = null;
  }
  const nearBottom = c.scrollHeight - c.scrollTop - c.clientHeight < 80;
  const top = c.scrollTop;
  c.innerHTML = S.view === 'network' ? renderNetwork() : S.view === 'console' ? renderConsole() : renderSteps();
  hydrateImages(c);
  c.scrollTop = nearBottom && isLive() ? c.scrollHeight : top;
}

function onboarding() {
  if (IS_PANEL && S.tab && S.tab.trackable) {
    return `<div class="empty-state small">${S.tab.paused ? 'Tracking is paused on this tab.' : 'This tab is not being tracked.'}<br>Press <b>Track this tab</b> above, or <b>Track &amp; reload</b> to also capture what the page loads at startup.</div>`;
  }
  return `<div class="empty-state">
  <h2>See every request and API call behind every click</h2>
  <ol>
    <li>Open any website. It is tracked automatically (you can turn this off in Settings).</li>
    <li>Click the <b>API Tracker</b> icon in the toolbar to open the live panel next to the page.</li>
    <li>Click any request to see its payload, response, headers and timing. Each click on the page becomes a <b>step</b> with the calls it triggered.</li>
    <li>Optional: <b>Record video</b> or turn on screenshots in Settings. Export an <b>HTML report</b> or <b>HAR</b> to share.</li>
  </ol>
  <p class="muted">Shortcut: <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> pauses / resumes tracking on the current tab.</p>
</div>`;
}

// ================================================================ shared pieces
function marks(action) {
  if (!action || !action.isTop || !action.viewport) return '';
  const { width: vw, height: vh } = action.viewport;
  if (!vw || !vh) return '';
  const pct = (n, d) => ((n / d) * 100).toFixed(2);
  let out = '';
  const r = action.rect;
  if (r && r.width && r.height) {
    out += `<div class="hl" style="left:${pct(r.x, vw)}%;top:${pct(r.y, vh)}%;width:${pct(r.width, vw)}%;height:${pct(r.height, vh)}%"></div>`;
  }
  if (action.pointer) out += `<div class="ptr" style="left:${pct(action.pointer.x, vw)}%;top:${pct(action.pointer.y, vh)}%"></div>`;
  return out;
}

function shotFigure(action, blobId, cls) {
  return `<figure class="shot ${cls}" data-lightbox="${esc(blobId)}" data-action-ref="${esc((action && action.id) || '')}"><img data-blob="${esc(blobId)}" alt="Screenshot" />${marks(action)}</figure>`;
}

function getImage(id) {
  if (!imageCache.has(id)) imageCache.set(id, db.get('blobs', id).then((b) => (b && b.dataUrl) || ''));
  return imageCache.get(id);
}

function hydrateImages(root) {
  for (const img of $$('img[data-blob]:not([src])', root)) {
    getImage(img.dataset.blob).then((src) => {
      if (src) img.src = src;
    });
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const durClass = (ms) => (ms >= 1000 ? 'slow' : ms >= 300 ? 'medium' : '');
const sel = (id) => (S.selected === id ? ' sel' : '');

function reqRow(ev, background) {
  const sc = statusClass(ev);
  return `<div class="req${background ? ' bg' : ''}${sel(ev.id)}" data-select="${esc(ev.id)}" title="${esc(`${ev.method} ${ev.url}`)}${background ? '\n(Not linked to this step: it started outside the link window after the action.)' : ''}">
  <span class="m m-${esc(ev.method)}">${esc(ev.method)}</span>
  <span class="st ${sc}">${esc(statusLabel(ev))}</span>
  <span class="u">${esc(shortUrl(ev.url))}</span>
  <span class="host">${esc(hostOf(ev.url))}</span>
  <span class="d ${durClass(ev.duration)}">${ev.phase === 'end' ? fmtMs(ev.duration) : '…'}</span>
  <span class="z">${fmtBytes(responseSize(ev))}</span>
</div>`;
}

function logRow(ev, background, withTime) {
  const step = S.stepNums.get(ev.actionId);
  return `<div class="log lvl-${esc(ev.level)}${background ? ' bg' : ''}${sel(ev.id)}" data-select="${esc(ev.id)}">
  ${withTime ? `<span class="time">${fmtClock(ev.ts)}</span>` : ''}<span class="lvl">${esc(ev.level)}</span>${withTime && step ? `<span class="step-chip">${step}</span>` : ''}<span class="txt">${esc(truncate((ev.args || []).join(' '), 600))}</span>
</div>`;
}

// ================================================================ view: steps
function renderSteps() {
  const origin = S.session.startedAt;
  const filtering = !!S.q || S.status !== 'all' || S.type !== 'all';
  const out = [];
  for (const st of S.steps) {
    if (!st.action && !st.items.length) continue;
    let items = st.items;
    if (filtering) {
      const actionHit = st.action && S.status === 'all' && S.type === 'all' && S.q && matchText(st.action);
      if (!actionHit) {
        items = st.items.filter(({ ev }) =>
          ev.kind === 'network' ? matchStatus(ev) && matchText(ev) : S.status === 'all' && S.type === 'all' && matchText(ev)
        );
        if (!items.length) continue;
      }
    }
    out.push(renderStep(st, items, origin));
  }
  if (!out.length) {
    return filtering
      ? '<div class="empty-state small">Nothing matches the filter.</div>'
      : `<div class="empty-state small">${isLive() ? 'Waiting for activity… use the page and each click will show up here as a step.' : 'This session has no events.'}</div>`;
  }
  return `<div class="steps">${out.join('')}</div>`;
}

function renderStep(st, items, origin) {
  const a = st.action;
  const rec = S.session.recording;
  const canSeek = a && rec && rec.blobId && a.ts >= rec.startedAt && a.ts <= (rec.stoppedAt || Infinity);
  const net = items.filter((i) => i.ev.kind === 'network');
  const apiCalls = net.filter((i) => categoryOf(i.ev) === 'api').length;
  const errors = items.filter((i) => isError(i.ev)).length;
  const head = a
    ? `<span class="badge t-${esc(a.type)}">${esc(a.type)}</span><span class="step-title">${esc(actionSummary(a))}</span>`
    : `<span class="badge t-load">load</span><span class="step-title">Page load / before the first interaction</span>`;
  // Static files (JS, CSS, images, fonts) are folded into one line unless expanded or filtered for.
  const key = st.id || '__load';
  const expanded = S.type !== 'all' || S.expanded.has(key);
  const statics = S.type === 'all' ? net.filter((i) => isStatic(i.ev)) : [];
  const shown = expanded ? items : items.filter((i) => !(i.ev.kind === 'network' && isStatic(i.ev)));
  let staticRow = '';
  if (statics.length) {
    const counts = {};
    for (const i of statics) counts[categoryOf(i.ev)] = (counts[categoryOf(i.ev)] || 0) + 1;
    const label = Object.entries(counts)
      .map(([k, n]) => `${n} ${k.toUpperCase()}`)
      .join(', ');
    staticRow = `<button class="static-row" data-static="${esc(key)}">${S.expanded.has(key) ? '▾ Hide' : '▸ Show'} ${plural(statics.length, 'static file')} <span class="muted">(${label})</span></button>`;
  }
  const body = shown
    .map(({ ev, attributed }) => {
      const bg = !!a && !attributed;
      if (ev.kind === 'network') return reqRow(ev, bg);
      if (ev.kind === 'console') return logRow(ev, bg, false);
      if (ev.kind === 'navigation') return `<div class="nav-row">↪ Navigated to <span title="${esc(ev.url)}">${esc(shortUrl(ev.url))}</span></div>`;
      if (ev.kind === 'screenshot') return `<div class="shot-row">${shotFigure(null, ev.blobId, 'mini')}<span class="muted small">Screenshot · ${fmtClock(ev.ts)}</span></div>`;
      return '';
    })
    .join('');
  const hasShot = a && a.screenshotId;
  return `<article class="step${a && S.selected === a.id ? ' sel' : ''}">
  <div class="rail"><span class="num">${st.index || '•'}</span></div>
  <div class="step-main">
    <header class="step-head"${a ? ` data-select="${esc(a.id)}"` : ''}>
      ${head}
      <span class="spacer"></span>
      <span class="step-meta">${plural(apiCalls, 'API call')}${net.length > apiCalls ? ` · ${plural(net.length - apiCalls, 'other request')}` : ''}${errors ? ` · <b class="bad">${errors} error${errors === 1 ? '' : 's'}</b>` : ''}${a ? ` · +${fmtElapsed(a.ts - origin)} · ${fmtClock(a.ts)}` : ''}</span>
      ${canSeek ? `<button class="mini" data-seek="${a.ts}" title="Play the video from this step">▶ ${fmtElapsed(a.ts - rec.startedAt)}</button>` : ''}
    </header>
    ${a ? `<div class="step-sel"><code>${esc((a.target && a.target.selector) || '')}</code>${a.isTop ? '' : ' <span class="muted small">(inside an iframe)</span>'}</div>` : ''}
    <div class="step-grid${hasShot ? '' : ' no-shot'}">
      ${hasShot ? shotFigure(a, a.screenshotId, 'thumb') : ''}
      <div class="items">${body || (statics.length ? '' : '<div class="muted small">No requests linked to this step.</div>')}${staticRow}</div>
    </div>
  </div>
</article>`;
}

// ================================================================ view: network
const SORTERS = {
  step: (e) => S.stepNums.get(e.actionId) || 0,
  method: (e) => e.method,
  status: (e) => (e.phase === 'end' ? (e.failed ? 0 : e.status || 0) : -1),
  url: (e) => shortUrl(e.url),
  type: (e) => e.type,
  duration: (e) => (e.duration == null ? -1 : e.duration),
  size: (e) => responseSize(e) || -1,
  ts: (e) => e.ts,
};

function renderNetwork() {
  const all = [...S.events.values()].filter((e) => e.kind === 'network');
  const reqs = all.filter((e) => matchStatus(e) && matchText(e));
  if (!reqs.length && all.length && S.type === 'api' && !S.q && S.status === 'all') {
    return '<div class="empty-state small">No API (fetch / XHR) calls on this page yet. Many sites, such as WordPress pages, load content as full pages instead. Choose <b>All</b> or <b>Doc</b> to see those requests.</div>';
  }
  const { key, dir } = S.sort;
  const val = SORTERS[key] || SORTERS.ts;
  reqs.sort((a, b) => {
    const x = val(a);
    const y = val(b);
    return (x < y ? -1 : x > y ? 1 : a.ts - b.ts) * dir;
  });
  if (!reqs.length) {
    return `<div class="empty-state small">${all.length ? 'Nothing matches the filter.' : 'No API calls captured yet.'}</div>`;
  }
  const origin = Math.min(S.session.startedAt, ...all.map((e) => e.ts));
  const end = Math.max(...all.map((e) => e.ts + (e.duration || 0)), origin + 1);
  const span = end - origin;
  const th = (label, k, cls = '') =>
    `<th data-sort="${k}" class="${cls}${S.sort.key === k ? (dir > 0 ? ' asc' : ' desc') : ''}">${label}</th>`;
  const rows = reqs
    .map((e) => {
      const step = S.stepNums.get(e.actionId);
      const action = step && S.events.get(e.actionId);
      const sc = statusClass(e);
      const left = ((e.ts - origin) / span) * 100;
      const width = Math.max(0.4, ((e.duration || 0) / span) * 100);
      return `<tr class="${sel(e.id)}${isError(e) ? ' err' : ''}" data-select="${esc(e.id)}">
  <td class="c-step">${step ? `<span class="step-chip" title="${esc(actionSummary(action))}">${step}</span>` : '<span class="muted">–</span>'}</td>
  <td><span class="m m-${esc(e.method)}">${esc(e.method)}</span></td>
  <td><span class="st ${sc}">${esc(statusLabel(e))}</span></td>
  <td class="c-url"><div class="u">${esc(shortUrl(e.url))}</div><div class="host">${esc(hostOf(e.url))}</div></td>
  <td class="c-type">${esc(e.type)}</td>
  <td class="c-num d ${durClass(e.duration)}">${e.phase === 'end' ? fmtMs(e.duration) : '…'}</td>
  <td class="c-num">${fmtBytes(responseSize(e))}</td>
  <td class="c-wf"><div class="wf"><div class="bar ${sc}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></div></div></td>
</tr>`;
    })
    .join('');
  return `<table class="net">
<thead><tr>${th('Step', 'step', 'c-step')}${th('Method', 'method')}${th('Status', 'status')}${th('URL', 'url')}${th('Type', 'type', 'c-type')}${th('Time', 'duration', 'c-num')}${th('Size', 'size', 'c-num')}${th('Waterfall', 'ts', 'c-wf')}</tr></thead>
<tbody>${rows}</tbody></table>`;
}

// ================================================================ view: console
function renderConsole() {
  const all = [...S.events.values()].filter((e) => e.kind === 'console');
  const logs = all.filter((e) => (S.level === 'all' || e.level === S.level) && matchText(e)).sort((a, b) => a.ts - b.ts);
  const count = (l) => all.filter((e) => e.level === l).length;
  const chips = ['all', 'error', 'warn', 'info', 'log', 'debug']
    .map((l) => `<button data-level="${l}" class="${S.level === l ? 'on' : ''}">${l}${l === 'all' ? '' : ` <span class="muted">${count(l)}</span>`}</button>`)
    .join('');
  return `<div class="chips console-chips">${chips}</div>${
    logs.length
      ? `<div class="console">${logs.map((e) => logRow(e, false, true)).join('')}</div>`
      : `<div class="empty-state small">${all.length ? 'Nothing matches the filter.' : 'No console output captured.'}</div>`
  }`;
}

// ================================================================ view: video
async function renderVideo() {
  const c = $('#content');
  const s = S.session;
  const r = s.recording;
  if (!r || r.status !== 'saved' || !r.blobId) {
    S.videoFor = null;
    const msg =
      r && r.status === 'recording'
        ? 'Recording in progress. Stop the recording (or the session) from the toolbar popup to watch it here.'
        : r && r.status === 'failed'
          ? `Recording failed: ${esc(r.error || 'unknown error')}`
          : 'No video for this session. Tick “Record a video of this tab” when starting, or press <b>Record</b> in the popup while tracking.';
    c.innerHTML = `<div class="empty-state small">${msg}</div>`;
    return;
  }
  if (S.videoFor === s.id && $('#vid')) {
    if (S.pendingSeek) seekVideo(S.pendingSeek);
    S.pendingSeek = null;
    return;
  }
  S.videoFor = s.id;
  const total = Math.max(1, r.stoppedAt - r.startedAt);
  const steps = S.steps.filter((x) => x.action && x.action.ts >= r.startedAt && x.action.ts <= r.stoppedAt);
  c.innerHTML = `<div class="video-view">
  <video id="vid" controls preload="auto"></video>
  <div class="vtrack" title="Steps on the video timeline">${steps
    .map(
      (st) =>
        `<button class="tick" style="left:${(((st.action.ts - r.startedAt) / total) * 100).toFixed(2)}%" data-seek="${st.action.ts}" title="Step ${st.index}: ${esc(actionSummary(st.action))}"></button>`
    )
    .join('')}</div>
  <ol class="vsteps">${steps
    .map(
      (st) =>
        `<li data-seek="${st.action.ts}" data-vts="${st.action.ts}"><span class="num">${st.index}</span><span class="vt">${fmtElapsed(st.action.ts - r.startedAt)}</span><span class="vlabel">${esc(actionSummary(st.action))}</span><span class="muted small">${plural(st.items.filter((i) => i.ev.kind === 'network').length, 'call')}</span></li>`
    )
    .join('')}</ol>
</div>`;
  const blob = await db.get('blobs', r.blobId);
  const v = $('#vid');
  if (!v || S.videoFor !== s.id) return;
  if (!blob || !blob.blob) {
    c.innerHTML = '<div class="empty-state small">The video file is missing.</div>';
    return;
  }
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  videoUrl = URL.createObjectURL(blob.blob);
  // MediaRecorder WebM files have no duration; seek to the end once so the browser computes it.
  v._ready = new Promise((resolve) => {
    v.addEventListener(
      'loadedmetadata',
      () => {
        if (v.duration !== Infinity) return resolve();
        v.currentTime = 1e101;
        v.addEventListener(
          'timeupdate',
          () => {
            v.currentTime = 0;
            resolve();
          },
          { once: true }
        );
      },
      { once: true }
    );
  });
  v.src = videoUrl;
  v.addEventListener('timeupdate', () => {
    const now = r.startedAt + v.currentTime * 1000;
    let current = null;
    for (const li of $$('.vsteps li')) {
      li.classList.remove('on');
      if (Number(li.dataset.vts) <= now) current = li;
    }
    if (current) current.classList.add('on');
  });
  if (S.pendingSeek) seekVideo(S.pendingSeek);
  S.pendingSeek = null;
}

function seekVideo(ts) {
  const v = $('#vid');
  const r = S.session && S.session.recording;
  if (!v || !r) return;
  const t = Math.max(0, (ts - r.startedAt) / 1000 - 0.3);
  (v._ready || Promise.resolve()).then(() => {
    v.currentTime = t;
    v.play().catch(() => {});
  });
}

// ================================================================ detail panel
function kvRows(rows) {
  return `<table class="kv">${rows
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`)
    .join('')}</table>`;
}

function kvTable(pairs, empty = 'None') {
  if (!pairs.length) return `<p class="muted small">${empty}</p>`;
  return `<table class="kv">${pairs.map(([k, v]) => `<tr><th>${esc(k)}</th><td class="mono">${esc(v)}</td></tr>`).join('')}</table>`;
}

function countNodes(v, cap) {
  let n = 0;
  const walk = (x) => {
    if (n > cap) return;
    n++;
    if (x && typeof x === 'object') for (const k in x) walk(x[k]);
  };
  walk(v);
  return n;
}

function jsonTree(v, key, depth) {
  const k =
    key === undefined
      ? ''
      : `<span class="jk">${esc(typeof key === 'number' ? key : JSON.stringify(key))}</span><span class="jp">: </span>`;
  if (v === null) return `<div class="jl">${k}<span class="jnull">null</span></div>`;
  if (typeof v === 'string') return `<div class="jl">${k}<span class="js">${esc(JSON.stringify(v))}</span></div>`;
  if (typeof v === 'number') return `<div class="jl">${k}<span class="jn">${v}</span></div>`;
  if (typeof v === 'boolean') return `<div class="jl">${k}<span class="jb">${v}</span></div>`;
  const arr = Array.isArray(v);
  const entries = arr ? v.map((x, i) => [i, x]) : Object.entries(v);
  if (!entries.length) return `<div class="jl">${k}<span class="jp">${arr ? '[]' : '{}'}</span></div>`;
  const label = arr ? `Array(${entries.length})` : `{ ${entries.length} key${entries.length === 1 ? '' : 's'} }`;
  return `<details class="jd"${depth < 2 ? ' open' : ''}><summary>${k}<span class="jsum">${label}</span></summary><div class="jc">${entries
    .map(([kk, vv]) => jsonTree(vv, kk, depth + 1))
    .join('')}</div></details>`;
}

function bodyView(b, empty = 'No body') {
  if (!b) return `<p class="muted small">${empty}</p>`;
  if (b.kind === 'formdata') {
    return kvTable(
      b.fields.map(([k, v]) => [k, typeof v === 'string' ? v : `[file] ${v.file} · ${fmtBytes(v.size)} · ${v.type || 'unknown type'}`])
    );
  }
  if (b.text != null) {
    if (b.text === '') return '<p class="muted small">Empty body</p>';
    const note = b.truncated
      ? `<p class="warn small">Truncated: showing ${fmtBytes(b.text.length)} of ${fmtBytes(b.size)}. Raise “Max body size” in Settings to keep more.</p>`
      : '';
    if (S.bodyMode === 'pretty') {
      const json = b.text.length <= 3_000_000 ? tryParseJson(b.text) : undefined;
      if (json !== null && typeof json === 'object' && countNodes(json, 6000) <= 6000) {
        return `${note}<div class="json">${jsonTree(json, undefined, 0)}</div>`;
      }
      if (b.kind === 'urlencoded') return note + kvTable(Array.from(new URLSearchParams(b.text)));
      return `${note}<pre class="code">${esc(prettyText(b.text))}</pre>`;
    }
    return `${note}<pre class="code">${esc(b.text)}</pre>`;
  }
  return `<p class="muted small">${esc(b.reason || b.error || `(${b.kind})`)}${b.size ? ` · ${fmtBytes(b.size)}` : ''}</p>`;
}

const modeToggle = () =>
  `<span class="seg-mini"><button data-mode="pretty" class="${S.bodyMode === 'pretty' ? 'on' : ''}">Pretty</button><button data-mode="raw" class="${S.bodyMode === 'raw' ? 'on' : ''}">Raw</button></span>`;

function triggerBlock(ev) {
  const action = ev.actionId && S.events.get(ev.actionId);
  if (!action) {
    return `<div class="trigger none"><b>Not linked to a UI action.</b><br><span class="muted small">It ran on page load, from a timer or polling, or started more than ${S.settings ? S.settings.actionWindowMs : 2000} ms after the last click.</span></div>`;
  }
  const how =
    ev.attribution === 'high' ? 'Started directly inside the event handler' : `Started ${fmtMs(ev.sinceActionMs)} after the action`;
  return `<div class="trigger" data-select="${esc(action.id)}">
  <div class="trigger-title"><span class="step-chip">${S.stepNums.get(action.id) || '?'}</span>${esc(actionSummary(action))}</div>
  <div class="muted small">${how} · <code>${esc((action.target && action.target.selector) || '')}</code></div>
  ${action.screenshotId ? shotFigure(action, action.screenshotId, 'thumb') : ''}
</div>`;
}

function timingView(ev) {
  if (ev.phase !== 'end') return '<p class="muted">Waiting for the response…</p>';
  const t = ev.timing;
  const total = ev.duration || 0;
  let phases;
  if (t && t.detailed) {
    phases = [
      ['Queued / stalled', t.stalled],
      ['Redirect', t.redirect],
      ['DNS lookup', t.dns],
      ['Initial connection', Math.max(0, (t.connect || 0) - (t.tls || 0))],
      ['TLS handshake', t.tls],
      ['Waiting for server (TTFB)', t.waiting],
      ['Content download', t.download],
    ].filter(([label, v]) => v > 0 || label.startsWith('Waiting'));
  } else {
    phases = [
      ['Waiting for response headers', ev.ttfb],
      ['Reading response body', ev.ttfb != null ? Math.max(0, total - ev.ttfb) : null],
    ].filter(([, v]) => v != null);
  }
  let offset = 0;
  const scale = Math.max(total, phases.reduce((s, [, v]) => s + (v || 0), 0), 1);
  const rows = phases
    .map(([label, v]) => {
      const row = `<tr><th>${label}</th><td class="tbar"><div class="tb" style="left:${((offset / scale) * 100).toFixed(2)}%;width:${Math.max(0.5, (v / scale) * 100).toFixed(2)}%"></div></td><td class="c-num">${fmtMs(v)}</td></tr>`;
      offset += v || 0;
      return row;
    })
    .join('');
  const server =
    t && t.serverTiming && t.serverTiming.length
      ? `<h4>Server timing</h4>${kvTable(t.serverTiming.map((s) => [s.name + (s.description ? ` (${s.description})` : ''), fmtMs(s.duration)]))}`
      : '';
  return `<div class="big-time ${durClass(total)}">${fmtMs(total)}<span class="muted small"> total response time</span></div>
<table class="timing">${rows}</table>
${t ? kvRows([
    ['Protocol', esc(t.protocol || '')],
    ['Transferred', fmtBytes(t.transferSize)],
    ['Body (encoded)', fmtBytes(t.encodedBodySize)],
    ['Body (decoded)', fmtBytes(t.decodedBodySize)],
  ]) : ''}
${server}
${t && t.detailed ? '' : '<p class="muted small">The browser hides detailed network phases (DNS, connect, TLS) for cross-origin requests unless the server sends a <code>Timing-Allow-Origin</code> header, so only the time measured from page code is shown.</p>'}`;
}

function networkDetail(ev) {
  const sc = statusClass(ev);
  const origin = S.session.startedAt;
  const tabs = [
    ['overview', 'Overview'],
    ['payload', 'Payload'],
    ['response', 'Response'],
    ['headers', 'Headers'],
    ['timing', 'Timing'],
    ['initiator', 'Initiator'],
  ];
  if (!tabs.some(([k]) => k === S.detailTab)) S.detailTab = 'overview';
  let body = '';
  if (S.detailTab === 'overview') {
    body = `${triggerBlock(ev)}
${kvRows([
  ['URL', `<span class="mono break">${esc(ev.url)}</span>`],
  ['Method', esc(ev.method)],
  ['Status', `<span class="st ${sc}">${esc(statusLabel(ev))}</span> ${esc(ev.statusText || '')}`],
  ['Error', ev.error ? `<span class="bad">${esc(ev.error)}</span>` : ''],
  ['Response time', `<b class="${durClass(ev.duration)}">${ev.phase === 'end' ? fmtMs(ev.duration) : 'pending…'}</b>`],
  ['Time to first byte', ev.ttfb != null ? fmtMs(ev.ttfb) : ''],
  ['Response size', fmtBytes(responseSize(ev))],
  ['Content type', esc(ev.mime || '')],
  ['Started', `${fmtClock(ev.ts)} <span class="muted">(+${fmtElapsed(ev.ts - origin)})</span>`],
  ['Sent with', esc(sentWith(ev))],
  ['Remote IP', esc(ev.remoteIp || ev.ip || '')],
  ['Served from cache', ev.fromCache ? 'yes' : ''],
  ['Redirected to', ev.redirected || ev.redirectUrl ? `<span class="mono break">${esc(ev.redirectUrl || ev.responseUrl)}</span>` : ''],
  ['Frame', ev.isTop ? '' : `<span class="mono break">${esc(ev.pageUrl)}</span>`],
])}
<div class="actions">
  <button data-copy="url">Copy URL</button>
  <button data-copy="curl">Copy as cURL</button>
  <button data-copy="fetch">Copy as fetch</button>
  <button data-copy="response">Copy response</button>
  <button data-replay="${esc(ev.id)}" ${isLive() ? '' : 'disabled title="Only available while the session is live"'}>Replay in tab</button>
</div>`;
  } else if (S.detailTab === 'payload') {
    const qp = queryParams(ev.url);
    body = `${qp.length ? `<h4>Query parameters</h4>${kvTable(qp)}` : ''}
<h4>Request body ${modeToggle()}</h4>${bodyView(ev.requestBody, /^(GET|HEAD)$/.test(ev.method) ? `${ev.method} requests have no body` : 'No body')}`;
  } else if (S.detailTab === 'response') {
    body =
      ev.phase !== 'end'
        ? '<p class="muted">Waiting for the response…</p>'
        : `<h4>Response body ${modeToggle()} <button class="mini" data-copy="response">Copy</button></h4>${bodyView(ev.responseBody, ev.failed ? `No response: ${esc(ev.error || 'failed')}` : 'No body')}`;
  } else if (S.detailTab === 'headers') {
    const browserSide = ev.source === 'webRequest' || ev.browserRequestHeaders;
    const reqHeaders = ev.browserRequestHeaders || ev.requestHeaders || {};
    body = `<h4>Request headers</h4>${kvTable(Object.entries(reqHeaders), browserSide ? 'None' : 'None set by the page')}
<p class="muted small">${
      browserSide
        ? 'As actually sent by the browser, including cookies.'
        : "Only headers set by the page's code are shown. The browser adds others (cookies, user agent and so on) that pages can't read."
    }</p>
${ev.browserRequestHeaders && Object.keys(ev.requestHeaders || {}).length ? `<h4>Set by the page's code</h4>${kvTable(Object.entries(ev.requestHeaders))}` : ''}
<h4>Response headers</h4>${kvTable(Object.entries(ev.responseHeaders || {}), ev.phase === 'end' ? 'None readable' : 'Waiting…')}
${ev.source === 'webRequest' ? '' : '<p class="muted small">For cross-origin calls the page can only read headers listed in <code>Access-Control-Expose-Headers</code>.</p>'}`;
  } else if (S.detailTab === 'timing') {
    body = timingView(ev);
  } else if (S.detailTab === 'initiator') {
    body = `${triggerBlock(ev)}<h4>Call stack</h4>${
      ev.initiator
        ? `<pre class="code">${esc(ev.initiator)}</pre>`
        : `<p class="muted small">${ev.source === 'webRequest' ? `Requested by the browser itself${ev.initiatorOrigin ? ` (initiator: ${esc(ev.initiatorOrigin)})` : ''}, so there is no JavaScript stack.` : 'No stack captured.'}</p>`
    }
${kvRows([['Page', `<span class="mono break">${esc(ev.pageUrl || '')}</span>`]])}`;
  }
  return `<div class="d-head">
  <div class="d-title"><span class="m m-${esc(ev.method)}">${esc(ev.method)}</span><span class="st ${sc}">${esc(statusLabel(ev))}</span><span class="d-dur ${durClass(ev.duration)}">${ev.phase === 'end' ? fmtMs(ev.duration) : '…'}</span><span class="spacer"></span><button class="icon" data-close title="Close (Esc)">✕</button></div>
  <div class="d-url mono" title="${esc(ev.url)}">${esc(ev.url)}</div>
</div>
<nav class="tabs">${tabs.map(([k, l]) => `<button data-tab="${k}" class="${S.detailTab === k ? 'on' : ''}">${l}</button>`).join('')}</nav>
<div class="d-body">${body}</div>`;
}

function actionDetail(a) {
  const t = a.target || {};
  const linked = [...S.events.values()].filter((e) => e.actionId === a.id).sort((x, y) => x.ts - y.ts);
  const calls = linked.filter((e) => e.kind === 'network');
  const logs = linked.filter((e) => e.kind === 'console');
  return `<div class="d-head">
  <div class="d-title"><span class="step-chip">${S.stepNums.get(a.id) || '?'}</span><span class="badge t-${esc(a.type)}">${esc(a.type)}</span><span class="spacer"></span><button class="icon" data-close title="Close (Esc)">✕</button></div>
  <div class="d-url">${esc(actionSummary(a))}</div>
</div>
<div class="d-body">
  ${a.screenshotId ? shotFigure(a, a.screenshotId, 'large') : '<p class="muted small">No screenshot for this step (screenshots are only possible while the tab is visible).</p>'}
  <h4>Element</h4>
  ${kvRows([
    ['Element', `${esc(elementKind(t))} <code>&lt;${esc(t.tag)}&gt;</code>`],
    ['Selector', `<code class="break">${esc(t.selector)}</code> <button class="mini" data-copy-text="${esc(t.selector)}">Copy</button>`],
    ['Text', esc(t.text || '')],
    ['Accessible name', esc(t.ariaLabel || '')],
    ['Test id', t.testId ? `<code>${esc(t.testId)}</code>` : ''],
    ['id / name', esc([t.id, t.name].filter(Boolean).join(' / '))],
    ['Value', t.value != null ? esc(t.value) : t.checked != null ? String(t.checked) : ''],
    ['Link', t.href ? `<span class="mono break">${esc(t.href)}</span>` : ''],
    ['Page', `<span class="mono break">${esc(a.url)}</span>`],
    ['Time', `${fmtClock(a.ts)} <span class="muted">(+${fmtElapsed(a.ts - S.session.startedAt)})</span>`],
  ])}
  <h4>API calls triggered (${calls.length})</h4>
  <div class="items">${calls.map((e) => reqRow(e, false)).join('') || '<p class="muted small">None linked.</p>'}</div>
  ${logs.length ? `<h4>Console (${logs.length})</h4>${logs.map((e) => logRow(e, false, false)).join('')}` : ''}
</div>`;
}

function consoleDetail(c) {
  const full = (c.args || []).map((x) => prettyText(x)).join('\n');
  return `<div class="d-head">
  <div class="d-title"><span class="lvl-pill lvl-${esc(c.level)}">${esc(c.level)}</span><span class="muted">${fmtClock(c.ts)}</span><span class="spacer"></span><button class="icon" data-close title="Close (Esc)">✕</button></div>
</div>
<div class="d-body">
  <pre class="code">${esc(full)}</pre>
  ${kvRows([
    ['Source', esc(c.source || '')],
    ['Location', c.location ? `<span class="mono break">${esc(c.location)}</span>` : ''],
    ['Page', `<span class="mono break">${esc(c.url || '')}</span>`],
  ])}
  ${c.stack ? `<h4>Stack</h4><pre class="code">${esc(c.stack)}</pre>` : ''}
  <h4>Linked step</h4>${triggerBlock(c)}
</div>`;
}

function renderDetail() {
  const panel = $('#detail');
  const ev = S.selected && S.events.get(S.selected);
  if (!ev) {
    panel.hidden = true;
    panel.innerHTML = '';
    document.body.classList.remove('has-detail');
    return;
  }
  const prevBody = $('.d-body', panel);
  const scroll = prevBody ? prevBody.scrollTop : 0;
  panel.innerHTML = ev.kind === 'network' ? networkDetail(ev) : ev.kind === 'action' ? actionDetail(ev) : consoleDetail(ev);
  panel.hidden = false;
  document.body.classList.add('has-detail');
  hydrateImages(panel);
  const body = $('.d-body', panel);
  if (body && panel.dataset.for === ev.id) body.scrollTop = scroll;
  panel.dataset.for = ev.id;
}

function select(id) {
  const ev = S.events.get(id);
  if (!ev) return;
  S.selected = id;
  for (const el of $$('.sel', $('#content'))) el.classList.remove('sel');
  for (const el of $$(`[data-select="${CSS.escape(id)}"]`, $('#content'))) {
    el.classList.add('sel');
    if (el.classList.contains('step-head')) el.closest('.step').classList.add('sel');
  }
  renderDetail();
}

function closeDetail() {
  S.selected = null;
  for (const el of $$('.sel', $('#content'))) el.classList.remove('sel');
  renderDetail();
}

// ================================================================ actions
function toast(text, isError = false) {
  const t = $('#toast');
  t.textContent = text;
  t.className = isError ? 'error' : '';
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    t.hidden = true;
  }, 2200);
}

async function copy(text, label = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    toast('Could not copy to the clipboard', true);
  }
}

function download(filename, data, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const slug = (s) =>
  String(s || 'session')
    .replace(/[^\w.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'session';

async function loadImages(events) {
  const ids = new Set();
  for (const e of events) {
    if (e.kind === 'screenshot' && e.blobId) ids.add(e.blobId);
    if (e.kind === 'action' && e.screenshotId) ids.add(e.screenshotId);
  }
  const map = new Map();
  for (const id of ids) {
    const src = await getImage(id);
    if (src) map.set(id, src);
  }
  return map;
}

async function doExport(kind) {
  const s = S.session;
  if (!s) return;
  const settings = await getSettings();
  let events = [...S.events.values()].sort((a, b) => a.ts - b.ts);
  if (settings.maskSecretsOnExport) events = maskEvents(events);
  const base = slug(s.name);
  if (kind === 'json') {
    download(`${base}.api-tracker.json`, JSON.stringify(toJsonExport(s, events, await loadImages(events))), 'application/json');
  } else if (kind === 'har') {
    download(`${base}.har`, JSON.stringify(toHar(s, events, chrome.runtime.getManifest().version), null, 2), 'application/json');
  } else if (kind === 'html') {
    download(`${base}.report.html`, toHtmlReport(s, events, await loadImages(events)), 'text/html');
  } else if (kind === 'video') {
    const rec = s.recording && s.recording.blobId && (await db.get('blobs', s.recording.blobId));
    if (!rec || !rec.blob) return toast('No video for this session', true);
    download(`${base}.webm`, rec.blob);
  }
  toast(settings.maskSecretsOnExport && kind !== 'video' ? 'Exported (secrets masked)' : 'Exported');
}

async function importFile(file) {
  try {
    const data = JSON.parse(await file.text());
    const { session, events, blobs } = parseImport(data, uid);
    await db.put('sessions', session);
    await db.putMany('events', events);
    await db.putMany('blobs', blobs);
    await loadSessions();
    await selectSession(session.id);
    toast('Session imported');
  } catch (e) {
    toast(`Import failed: ${e.message || e}`, true);
  }
}

function openLightbox(fig) {
  const action = fig.dataset.actionRef && S.events.get(fig.dataset.actionRef);
  const box = $('#lightbox');
  $('#lightboxFigure').innerHTML = `<img data-blob="${esc(fig.dataset.lightbox)}" alt="Screenshot" />${marks(action)}`;
  hydrateImages(box);
  box.showModal();
}

async function openSettings() {
  const s = await getSettings();
  const form = $('#settingsForm');
  for (const el of form.elements) {
    if (!el.name || !(el.name in s)) continue;
    if (el.type === 'checkbox') el.checked = !!s[el.name];
    else el.value = s[el.name];
  }
  $('#settings').showModal();
}

async function saveSettingsForm() {
  const form = $('#settingsForm');
  const patch = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    patch[el.name] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
  }
  S.settings = await saveSettings(patch);
  toast('Settings saved');
}

function moveSelection(delta) {
  const rows = $$('#content .req[data-select], #content tr[data-select], #content .log[data-select]');
  if (!rows.length) return;
  let i = rows.findIndex((r) => r.dataset.select === S.selected);
  i = i < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, i + delta));
  select(rows[i].dataset.select);
  rows[i].scrollIntoView({ block: 'nearest' });
}

// ================================================================ events
function bindUi() {
  document.addEventListener('click', async (e) => {
    if (!e.target.closest('.menu')) $('#exportMenu').hidden = true;
    const t = e.target.closest(
      '[data-act],[data-ptab],[data-static],[data-type],[data-seek],[data-lightbox],[data-delete],[data-session],[data-close],[data-tab],[data-mode],[data-copy],[data-copy-text],[data-replay],[data-sort],[data-view],[data-status],[data-level],[data-export],[data-select]'
    );
    if (!t) return;
    const d = t.dataset;
    if (d.act) controlAction(d.act, t);
    else if (d.ptab) {
      if (d.ptab !== S.sessionId || !isLive()) await hopToTab(d.ptab);
    } else if (d.static) {
      if (S.expanded.has(d.static)) S.expanded.delete(d.static);
      else S.expanded.add(d.static);
      renderContent();
    } else if (d.type) {
      S.type = d.type;
      renderToolbar();
      renderContent();
    } else if (d.seek) {
      S.pendingSeek = Number(d.seek);
      if (S.view !== 'video') {
        S.view = 'video';
        renderToolbar();
      }
      renderContent();
    } else if (d.lightbox) openLightbox(t);
    else if (d.delete) {
      e.stopPropagation();
      const s = S.sessions.find((x) => x.id === d.delete);
      if (!confirm(`Delete “${s ? s.name : 'this session'}” and all its screenshots and video?`)) return;
      await chrome.runtime.sendMessage({ type: 'dash:delete', sessionId: d.delete });
      if (S.sessionId === d.delete) {
        S.sessionId = null;
        S.session = null;
        S.events = new Map();
        S.selected = null;
      }
      await refreshSessions();
    } else if (d.session) {
      S.manualPick = IS_PANEL;
      await selectSession(d.session);
      refreshTabState();
    }
    else if ('close' in d) closeDetail();
    else if (d.tab) {
      S.detailTab = d.tab;
      renderDetail();
    } else if (d.mode) {
      S.bodyMode = d.mode;
      renderDetail();
    } else if (d.copy) {
      const ev = S.events.get(S.selected);
      if (!ev) return;
      if (d.copy === 'url') copy(ev.url, 'URL copied');
      else if (d.copy === 'curl') copy(toCurl(ev), 'cURL command copied');
      else if (d.copy === 'fetch') copy(toFetchSnippet(ev), 'fetch snippet copied');
      else if (d.copy === 'response') copy((ev.responseBody && ev.responseBody.text) || '', 'Response copied');
    } else if (d.copyText != null) copy(d.copyText);
    else if (d.replay) {
      t.disabled = true;
      const res = await chrome.runtime.sendMessage({ type: 'dash:replay', eventId: d.replay });
      t.disabled = false;
      if (res && res.ok) toast(`Replayed: ${res.status}. The new call appears in the list.`);
      else toast(`Replay failed: ${(res && res.error) || 'unknown error'}`, true);
    } else if (d.sort) {
      S.sort = { key: d.sort, dir: S.sort.key === d.sort ? -S.sort.dir : d.sort === 'duration' || d.sort === 'size' ? -1 : 1 };
      renderContent();
    } else if (d.view) {
      S.view = d.view;
      renderToolbar();
      renderContent();
    } else if (d.status) {
      S.status = d.status;
      renderToolbar();
      renderContent();
    } else if (d.level) {
      S.level = d.level;
      renderContent();
    } else if (d.export) {
      $('#exportMenu').hidden = true;
      doExport(d.export);
    } else if (d.select) select(d.select);
  });

  $('#exportBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('#exportMenu').hidden = !$('#exportMenu').hidden;
  });

  let searchTimer;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      S.q = e.target.value.trim().toLowerCase();
      renderContent();
    }, 150);
  });

  $('#sessionName').addEventListener('change', async (e) => {
    if (!S.session) return;
    await chrome.runtime.sendMessage({ type: 'dash:rename', sessionId: S.session.id, name: e.target.value });
  });
  $('#sessionName').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.target.blur();
  });

  $('#openSidebar').addEventListener('click', () => document.body.classList.toggle('sidebar-open'));
  $('#closeSidebar').addEventListener('click', () => document.body.classList.remove('sidebar-open'));
  $('#importBtn').addEventListener('click', () => $('#importFile').click());
  $('#importFile').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) importFile(f);
    e.target.value = '';
  });
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#settings').addEventListener('close', () => {
    if ($('#settings').returnValue === 'save') saveSettingsForm();
  });
  $('#clearAll').addEventListener('click', async () => {
    if (!confirm('Delete ALL sessions, screenshots and videos? This cannot be undone.')) return;
    await chrome.runtime.sendMessage({ type: 'dash:clearAll' });
    $('#settings').close();
    S.sessionId = null;
    S.session = null;
    S.events = new Map();
    S.selected = null;
    await refreshSessions();
  });
  $('#lightbox').addEventListener('click', () => $('#lightbox').close());

  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, textarea') || $('dialog[open]')) return;
    if (e.key === 'Escape') closeDetail();
    else if (e.key === 'ArrowDown' || e.key === 'j') {
      e.preventDefault();
      moveSelection(1);
    } else if (e.key === 'ArrowUp' || e.key === 'k') {
      e.preventDefault();
      moveSelection(-1);
    } else if (e.key === '/') {
      e.preventDefault();
      $('#search').focus();
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.target === 'offscreen') return;
    if (msg.type === 'live') {
      const s = S.sessions.find((x) => x.id === msg.sessionId);
      if (s && msg.stats) s.stats = msg.stats;
      if (msg.sessionId === S.sessionId) {
        for (const ev of msg.events) S.events.set(ev.id, ev);
        if (S.selected && msg.events.some((e) => e.id === S.selected || e.actionId === S.selected)) detailDirty = true;
        contentDirty = true;
      }
      scheduleRender();
    } else if (msg.type === 'sessions-changed') {
      refreshSessions();
    } else if (msg.type === 'cleared' && msg.sessionId === S.sessionId) {
      db.bySession('events', msg.sessionId).then((list) => {
        S.events = new Map(list.map((e) => [e.id, e]));
        S.selected = null;
        S.videoFor = null;
        render();
      });
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      S.settings = { ...S.settings, ...changes.settings.newValue };
      syncAutoToggles();
      renderControls();
    }
  });

  document.addEventListener('change', (e) => {
    if (e.target.classList && e.target.classList.contains('auto-toggle')) setAutoTrack(e.target.checked);
  });

  if (IS_PANEL) {
    chrome.tabs.onActivated.addListener(() => {
      S.manualPick = false;
      followActiveTab();
    });
  }

  // Keep the elapsed time of a live session ticking.
  setInterval(() => {
    if (isLive()) renderToolbar();
  }, 1000);
}

// ================================================================ boot
async function init() {
  bindUi();
  S.settings = await getSettings();
  await loadSessions();
  syncAutoToggles();
  if (IS_PANEL) {
    render();
    await followActiveTab();
    return;
  }
  let id = params.get('session');
  if (!id || !S.sessions.some((s) => s.id === id)) {
    id = null;
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab && S.active[tab.id]) id = S.active[tab.id];
    } catch {}
  }
  if (!id && S.sessions[0]) id = S.sessions[0].id;
  if (id) await selectSession(id);
  else render();
  refreshTabState();
}

init();
