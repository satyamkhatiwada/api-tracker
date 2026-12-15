// Formatting helpers shared by the dashboard and the HTML report.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

export const truncate = (s, n) => {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

export function fmtBytes(n) {
  if (n == null || isNaN(n) || n < 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}

export function fmtMs(ms) {
  if (ms == null || isNaN(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

export function fmtClock(ts) {
  const d = new Date(ts);
  return `${d.toLocaleTimeString([], { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

export const fmtDate = (ts) => (ts ? new Date(ts).toLocaleString() : '—');

/** 83500 -> "1:23" */
export function fmtElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function shortUrl(url) {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

export function statusClass(ev) {
  if (ev.phase !== 'end') return 'pending';
  if (ev.aborted) return 'sx';
  if (ev.failed) return 'failed';
  const s = ev.status || ev.browserStatus;
  if (ev.type === 'beacon' && !s) return 's2';
  if (s >= 500) return 's5';
  if (s >= 400) return 's4';
  if (s >= 300) return 's3';
  if (s >= 200) return 's2';
  return 'sx';
}

export function statusLabel(ev) {
  if (ev.phase !== 'end') return 'pending';
  if (ev.failed) return ev.aborted ? 'aborted' : 'failed';
  const s = ev.status || ev.browserStatus;
  if (ev.type === 'beacon' && !s) return 'sent';
  if (!s && ev.responseType === 'opaque') return 'opaque';
  return String(s ?? '—');
}

export const isError = (ev) =>
  (ev.kind === 'network' && ev.phase === 'end' && ((ev.failed && !ev.aborted) || ev.status >= 400)) ||
  (ev.kind === 'console' && ev.level === 'error');

/** Groups request types into filter categories. */
export function categoryOf(ev) {
  switch (ev.type) {
    case 'fetch':
    case 'xhr':
    case 'beacon':
    case 'ping':
    case 'websocket':
      return 'api';
    case 'document':
      return 'doc';
    case 'script':
      return 'js';
    case 'stylesheet':
      return 'css';
    case 'image':
      return 'img';
    case 'font':
      return 'font';
    case 'media':
      return 'media';
    default:
      return 'other';
  }
}

/** Static files that are collapsed by default in the Steps view and the report. */
export const isStatic = (ev) => ['js', 'css', 'img', 'font', 'media'].includes(categoryOf(ev));

export function sentWith(ev) {
  if (ev.type === 'fetch') return 'fetch()';
  if (ev.type === 'beacon') return 'navigator.sendBeacon()';
  if (ev.type === 'xhr') return ev.source === 'webRequest' ? 'Browser request outside page code (e.g. a Web Worker)' : 'XMLHttpRequest';
  if (ev.type === 'document') return ev.isTop ? 'Page load (navigation / form post)' : 'Iframe load';
  return `Loaded by the browser (${ev.type})`;
}

export function responseSize(ev) {
  const t = ev.timing;
  if (t && t.encodedBodySize) return t.encodedBodySize;
  if (ev.responseBody && ev.responseBody.size != null) return ev.responseBody.size;
  const len = ev.responseHeaders && Number(ev.responseHeaders['content-length']);
  return len >= 0 && !isNaN(len) ? len : null;
}

const VERBS = { click: 'Clicked', change: 'Changed', submit: 'Submitted', enter: 'Pressed Enter in' };

export function elementKind(t = {}) {
  if (t.tag === 'a') return 'link';
  if (t.tag === 'button' || t.role === 'button' || t.type === 'submit' || t.type === 'button') return 'button';
  if (t.tag === 'input') return `${t.type || 'text'} field`;
  if (t.tag === 'select') return 'dropdown';
  if (t.tag === 'textarea') return 'text area';
  if (t.tag === 'form') return 'form';
  if (t.role) return t.role;
  return `<${t.tag || 'element'}>`;
}

export function elementName(t = {}) {
  return t.ariaLabel || t.text || t.placeholder || t.title || t.name || t.testId || t.id || '';
}

/** "Clicked button “Save changes”" */
export function actionSummary(a) {
  const t = a.target || {};
  const name = elementName(t);
  let s = `${VERBS[a.type] || a.type} ${elementKind(t)}${name ? ` “${truncate(name, 60)}”` : ''}`;
  if (a.type === 'change') {
    if (t.checked != null) s += t.checked ? ' → checked' : ' → unchecked';
    else if (t.selectedText) s += ` → “${truncate(t.selectedText, 40)}”`;
    else if (t.files) s += ` → ${t.files.join(', ')}`;
    else if (t.value != null && t.value !== '') s += ` → “${truncate(t.value, 40)}”`;
  }
  return s;
}

export function tryParseJson(text) {
  if (typeof text !== 'string') return undefined;
  const s = text.trim();
  if (!s || !/^[[{"]|^(true|false|null|-?\d)/.test(s)) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

export function prettyText(text) {
  const v = tryParseJson(text);
  return v === undefined ? String(text ?? '') : JSON.stringify(v, null, 2);
}

export function queryParams(url) {
  try {
    return Array.from(new URL(url).searchParams.entries());
  } catch {
    return [];
  }
}
