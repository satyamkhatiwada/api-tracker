// Export / import: HAR 1.2, self-contained HTML report, JSON session files,
// cURL / fetch snippets, and secret masking.

import {
  esc,
  fmtBytes,
  fmtMs,
  fmtClock,
  fmtDate,
  fmtElapsed,
  shortUrl,
  statusClass,
  statusLabel,
  responseSize,
  actionSummary,
  prettyText,
  truncate,
  isStatic,
} from './format.js';
import { buildSteps } from './steps.js';

// ------------------------------------------------------------------ masking
const SECRET_HEADER =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token|x-amz-security-token)$/i;
const SECRET_KEY =
  /(pass(word|wd|phrase)?|secret|token|api[-_]?key|authorization|credential|credit[-_]?card|card[-_]?number|cvv|cvc|ssn|otp|private[-_]?key)$/i;
export const MASK = '••• masked •••';

function maskHeaders(h) {
  if (!h) return h;
  const out = {};
  for (const [k, v] of Object.entries(h)) out[k] = SECRET_HEADER.test(k) ? MASK : v;
  return out;
}

function maskJson(v) {
  if (Array.isArray(v)) return v.map(maskJson);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = SECRET_KEY.test(k) && (x === null || typeof x !== 'object') ? MASK : maskJson(x);
    return out;
  }
  return v;
}

function maskParams(text) {
  const p = new URLSearchParams(text);
  let changed = false;
  for (const k of new Set(p.keys())) {
    if (SECRET_KEY.test(k)) {
      p.set(k, MASK);
      changed = true;
    }
  }
  return changed ? p.toString() : text;
}

function maskText(text) {
  if (!text) return text;
  try {
    return JSON.stringify(maskJson(JSON.parse(text)));
  } catch {}
  if (/^[^\s=&]+=[^&\s]*(&[^\s=&]+=[^&\s]*)*$/.test(text.trim())) return maskParams(text);
  return text;
}

function maskUrl(url) {
  try {
    const u = new URL(url);
    if (!u.search) return url;
    u.search = maskParams(u.search.slice(1));
    return u.href;
  } catch {
    return url;
  }
}

function maskBody(b) {
  if (!b) return b;
  if (b.kind === 'formdata') {
    return { ...b, fields: b.fields.map(([k, v]) => [k, typeof v === 'string' && SECRET_KEY.test(k) ? MASK : v]) };
  }
  return b.text != null ? { ...b, text: maskText(b.text) } : b;
}

export function maskEvents(events) {
  return events.map((ev) => {
    if (ev.kind === 'network') {
      return {
        ...ev,
        url: maskUrl(ev.url),
        responseUrl: ev.responseUrl && maskUrl(ev.responseUrl),
        requestHeaders: maskHeaders(ev.requestHeaders),
        browserRequestHeaders: maskHeaders(ev.browserRequestHeaders),
        responseHeaders: maskHeaders(ev.responseHeaders),
        requestBody: maskBody(ev.requestBody),
        responseBody: maskBody(ev.responseBody),
      };
    }
    if (ev.kind === 'action' && ev.target && ev.target.value != null && SECRET_KEY.test(ev.target.name || ev.target.id || '')) {
      return { ...ev, target: { ...ev.target, value: MASK } };
    }
    return ev;
  });
}

// ------------------------------------------------------------------ snippets
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function toCurl(ev) {
  const parts = [`curl ${sq(ev.url)}`];
  if (ev.method !== 'GET') parts.push(`-X ${ev.method}`);
  for (const [k, v] of Object.entries(ev.requestHeaders || {})) parts.push(`-H ${sq(`${k}: ${v}`)}`);
  const b = ev.requestBody;
  if (b && b.kind === 'formdata') {
    for (const [k, v] of b.fields) {
      parts.push(typeof v === 'string' ? `--form-string ${sq(`${k}=${v}`)}` : `-F ${sq(`${k}=@${v.file}`)}`);
    }
  } else if (b && b.text != null) {
    parts.push(`--data-raw ${sq(b.text)}`);
  }
  return parts.join(' \\\n  ');
}

export function toFetchSnippet(ev) {
  const init = { method: ev.method, headers: ev.requestHeaders || {}, credentials: 'include' };
  const b = ev.requestBody;
  if (b && b.text != null) init.body = b.text;
  let pre = '';
  if (b && b.kind === 'formdata') {
    pre = 'const body = new FormData();\n';
    for (const [k, v] of b.fields) {
      pre += typeof v === 'string' ? `body.append(${JSON.stringify(k)}, ${JSON.stringify(v)});\n` : `// file field "${k}": ${v.file}\n`;
    }
    init.body = '__BODY__';
  }
  return `${pre}const res = await fetch(${JSON.stringify(ev.url)}, ${JSON.stringify(init, null, 2).replace('"__BODY__"', 'body')});\nconsole.log(res.status, await res.text());`;
}

// ------------------------------------------------------------------ HAR 1.2
const toNv = (obj) => Object.entries(obj || {}).map(([name, value]) => ({ name, value: String(value) }));
const nn = (n) => (typeof n === 'number' && n >= 0 ? n : -1);

export function toHar(session, events, version = '0.1.0') {
  const entries = events
    .filter((e) => e.kind === 'network')
    .sort((a, b) => a.ts - b.ts)
    .map((e) => {
      const t = e.timing || {};
      const reqCt = (e.requestHeaders || {})['content-type'] || '';
      let postData;
      const b = e.requestBody;
      if (b && b.kind === 'formdata') {
        postData = {
          mimeType: 'multipart/form-data',
          params: b.fields.map(([name, v]) =>
            typeof v === 'string' ? { name, value: v } : { name, fileName: v.file, contentType: v.type }
          ),
        };
      } else if (b && b.text != null) {
        postData = { mimeType: reqCt || (b.kind === 'urlencoded' ? 'application/x-www-form-urlencoded' : ''), text: b.text };
      }
      let query = [];
      try {
        query = Array.from(new URL(e.url).searchParams.entries()).map(([name, value]) => ({ name, value }));
      } catch {}
      const wait = t.detailed ? t.waiting : e.ttfb;
      const receive = t.detailed ? t.download : e.ttfb != null && e.duration != null ? e.duration - e.ttfb : 0;
      return {
        startedDateTime: new Date(e.ts).toISOString(),
        time: e.duration || 0,
        request: {
          method: e.method,
          url: e.url,
          httpVersion: t.protocol || 'HTTP/1.1',
          cookies: [],
          headers: toNv(e.browserRequestHeaders || e.requestHeaders),
          queryString: query,
          postData,
          headersSize: -1,
          bodySize: b && b.size != null ? b.size : -1,
        },
        response: {
          status: e.status || 0,
          statusText: e.statusText || (e.failed ? e.error || 'failed' : ''),
          httpVersion: t.protocol || 'HTTP/1.1',
          cookies: [],
          headers: toNv(e.responseHeaders),
          content: {
            size: nn(e.responseBody && e.responseBody.size),
            mimeType: e.mime || '',
            ...(e.responseBody && e.responseBody.text != null ? { text: e.responseBody.text } : {}),
          },
          redirectURL: '',
          headersSize: -1,
          bodySize: nn(t.encodedBodySize),
        },
        cache: {},
        timings: {
          blocked: nn(t.stalled),
          dns: nn(t.dns),
          connect: nn(t.connect),
          ssl: nn(t.tls),
          send: 0,
          wait: Math.max(0, wait || 0),
          receive: Math.max(0, receive || 0),
        },
        pageref: 'page_1',
        _apiTracker: {
          type: e.type,
          actionId: e.actionId,
          attribution: e.attribution,
          initiator: e.initiator,
          error: e.error,
        },
      };
    });
  return {
    log: {
      version: '1.2',
      creator: { name: 'API Tracker', version },
      pages: [
        {
          startedDateTime: new Date(session.startedAt).toISOString(),
          id: 'page_1',
          title: session.name,
          pageTimings: {},
        },
      ],
      entries,
    },
  };
}

// ------------------------------------------------------------------ JSON session
export const EXPORT_FORMAT = 'api-tracker/session';

export function toJsonExport(session, events, images) {
  const { recording, ...rest } = session;
  return {
    format: EXPORT_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    session: rest,
    events,
    images: Array.from(images.entries()).map(([id, dataUrl]) => ({ id, dataUrl })),
  };
}

/** Validates an export and gives everything new ids so it can be imported many times. */
export function parseImport(data, newId) {
  if (!data || data.format !== EXPORT_FORMAT || !Array.isArray(data.events) || !data.session) {
    throw new Error('Not an API Tracker session file');
  }
  const prefix = newId('i') + '_';
  const rid = (id) => (id ? prefix + id : id);
  const sessionId = newId('s_');
  const session = {
    ...data.session,
    id: sessionId,
    tabId: null,
    imported: true,
    name: `${data.session.name || 'Session'} (imported)`,
    endedAt: data.session.endedAt || data.session.startedAt,
    recording: null,
  };
  const events = data.events.map((e) => ({
    ...e,
    id: rid(e.id),
    sessionId,
    actionId: rid(e.actionId),
    screenshotId: rid(e.screenshotId),
    blobId: rid(e.blobId),
  }));
  const blobs = (data.images || [])
    .filter((i) => i && typeof i.dataUrl === 'string' && i.dataUrl.startsWith('data:image/'))
    .map((i) => ({ id: rid(i.id), sessionId, kind: 'image', dataUrl: i.dataUrl, ts: 0 }));
  return { session, events, blobs };
}

// ------------------------------------------------------------------ HTML report
const REPORT_BODY_LIMIT = 100_000;

function reportBody(b) {
  if (!b) return '<p class="muted">No body</p>';
  if (b.kind === 'formdata') {
    return `<table>${b.fields
      .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(typeof v === 'string' ? v : `[file] ${v.file} (${fmtBytes(v.size)})`)}</td></tr>`)
      .join('')}</table>`;
  }
  if (b.text != null) {
    const text = prettyText(b.text);
    const cut = text.length > REPORT_BODY_LIMIT;
    return `<pre>${esc(cut ? text.slice(0, REPORT_BODY_LIMIT) : text)}</pre>${cut || b.truncated ? '<p class="muted">Truncated</p>' : ''}`;
  }
  return `<p class="muted">${esc(b.reason || b.error || b.kind)}${b.size ? ` · ${fmtBytes(b.size)}` : ''}</p>`;
}

const headerTable = (h) =>
  h && Object.keys(h).length
    ? `<table>${Object.entries(h).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>`
    : '<p class="muted">None captured</p>';

function reportRequest(e, origin) {
  return `<details class="req ${statusClass(e)}">
  <summary><span class="m">${esc(e.method)}</span><span class="st ${statusClass(e)}">${esc(statusLabel(e))}</span><span class="u" title="${esc(e.url)}">${esc(shortUrl(e.url))}</span><span class="d">${fmtMs(e.duration)}</span><span class="z">${fmtBytes(responseSize(e))}</span><span class="t">+${fmtElapsed(e.ts - origin)}</span></summary>
  <div class="req-body">
    <p><b>URL</b> ${esc(e.url)}</p>
    ${e.error ? `<p class="err"><b>Error</b> ${esc(e.error)}</p>` : ''}
    <p><b>Type</b> ${esc(e.type)} · <b>TTFB</b> ${fmtMs(e.ttfb)} · <b>Total</b> ${fmtMs(e.duration)}${e.attribution ? ` · <b>Linked to step</b> (${esc(e.attribution)} confidence, ${fmtMs(e.sinceActionMs)} after action)` : ''}</p>
    <h4>Payload</h4>${reportBody(e.requestBody)}
    <h4>Response</h4>${reportBody(e.responseBody)}
    <details><summary>Request headers</summary>${headerTable(e.requestHeaders)}</details>
    <details><summary>Response headers</summary>${headerTable(e.responseHeaders)}</details>
    ${e.initiator ? `<details><summary>Initiator stack</summary><pre>${esc(e.initiator)}</pre></details>` : ''}
  </div>
</details>`;
}

function reportShot(action, dataUrl) {
  if (!dataUrl) return '';
  let marks = '';
  if (action && action.isTop && action.rect && action.viewport) {
    const { width: vw, height: vh } = action.viewport;
    const r = action.rect;
    marks = `<div class="hl" style="left:${(r.x / vw) * 100}%;top:${(r.y / vh) * 100}%;width:${(r.width / vw) * 100}%;height:${(r.height / vh) * 100}%"></div>`;
  }
  return `<figure class="shot"><img src="${dataUrl}" alt="Screenshot">${marks}</figure>`;
}

export function toHtmlReport(session, events, images) {
  const origin = session.startedAt;
  const steps = buildSteps(events);
  const net = events.filter((e) => e.kind === 'network' && e.phase === 'end');
  const failed = net.filter((e) => (e.failed && !e.aborted) || e.status >= 400);
  const slow = net.filter((e) => !isStatic(e)).sort((a, b) => (b.duration || 0) - (a.duration || 0)).slice(0, 5);
  const consoleErrors = events.filter((e) => e.kind === 'console' && e.level === 'error');
  const end = session.endedAt || Math.max(origin, ...events.map((e) => e.ts));

  const stepHtml = steps
    .filter((s) => s.action || s.items.length)
    .map((s) => {
      const a = s.action;
      const netItems = s.items.filter((i) => i.ev.kind === 'network');
      const staticCount = netItems.filter((i) => isStatic(i.ev)).length;
      const reqs = netItems.filter((i) => !isStatic(i.ev)).map((i) => reportRequest(i.ev, origin));
      if (staticCount) reqs.push(`<p class="muted">+ ${staticCount} static files (JS, CSS, images, fonts) not shown</p>`);
      const logs = s.items
        .filter((i) => i.ev.kind === 'console')
        .map((i) => `<div class="log ${esc(i.ev.level)}"><b>${esc(i.ev.level)}</b> ${esc(truncate(i.ev.args.join(' '), 2000))}</div>`);
      const navs = s.items
        .filter((i) => i.ev.kind === 'navigation')
        .map((i) => `<div class="nav">↪ Navigated to ${esc(i.ev.url)}</div>`);
      const shots = s.items
        .filter((i) => i.ev.kind === 'screenshot')
        .map((i) => reportShot(null, images.get(i.ev.blobId)));
      const shotHtml = (a ? reportShot(a, images.get(a.screenshotId)) : '') + shots.join('');
      const title = a ? esc(actionSummary(a)) : 'Before the first interaction (page load)';
      return `<section class="step">
  <h3><span class="num">${s.index || '•'}</span>${title}<span class="muted"> ${a ? `+${fmtElapsed(a.ts - origin)} · ${fmtClock(a.ts)}` : ''}</span></h3>
  ${a ? `<p class="muted sel"><code>${esc(a.target && a.target.selector)}</code> on ${esc(shortUrl(a.url))}</p>` : ''}
  <div class="grid${shotHtml ? '' : ' one'}">
    ${shotHtml ? `<div>${shotHtml}</div>` : ''}
    <div>${navs.join('')}${reqs.join('') || '<p class="muted">No API calls</p>'}${logs.length ? `<h4>Console</h4>${logs.join('')}` : ''}</div>
  </div>
</section>`;
    })
    .join('\n');

  const listRows = (list) =>
    list.length ? list.map((e) => reportRequest(e, origin)).join('') : '<p class="muted">None 🎉</p>';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(session.name)} · API Tracker report</title>
<style>
:root{--bg:#0f1117;--panel:#171a23;--line:#2a2f3d;--text:#e6e8ee;--muted:#8b93a7;--accent:#818cf8;--ok:#22c55e;--warn:#f59e0b;--bad:#ef4444}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--text)}
main{max-width:1200px;margin:0 auto;padding:32px 20px}h1{margin:0 0 4px;font-size:24px}h2{margin:32px 0 12px;font-size:18px}h3{margin:0 0 4px;font-size:16px;display:flex;gap:10px;align-items:baseline;flex-wrap:wrap}h4{margin:12px 0 6px;font-size:13px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.muted{color:var(--muted)}.err{color:var(--bad)}code,pre{font:12px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace}pre{background:#0b0d12;border:1px solid var(--line);border-radius:6px;padding:10px;overflow:auto;max-height:420px;white-space:pre-wrap;word-break:break-all}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-top:20px}.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px}.card b{display:block;font-size:22px}
.step{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:16px;margin:14px 0}.num{display:inline-grid;place-items:center;min-width:26px;height:26px;border-radius:13px;background:var(--accent);color:#0f1117;font-weight:700;font-size:13px}
.sel{margin:0 0 10px}.grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr);gap:16px}.grid.one{grid-template-columns:1fr}@media(max-width:800px){.grid{grid-template-columns:1fr}}
.shot{position:relative;margin:0 0 10px;border:1px solid var(--line);border-radius:8px;overflow:hidden}.shot img{display:block;width:100%}.hl{position:absolute;border:2px solid #f43f5e;background:rgba(244,63,94,.15);border-radius:3px;box-shadow:0 0 0 2px rgba(0,0,0,.4)}
details.req{border:1px solid var(--line);border-radius:8px;margin:6px 0;background:#12151d}details.req>summary{display:flex;gap:10px;align-items:center;padding:8px 10px;cursor:pointer;list-style:none}details.req>summary::-webkit-details-marker{display:none}
.req-body{padding:4px 12px 12px;border-top:1px solid var(--line)}.req-body p{margin:6px 0;word-break:break-all}.m{font-weight:700;font-size:12px;min-width:48px}.u{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,Consolas,monospace;font-size:12px}.d,.z,.t{color:var(--muted);font-size:12px;white-space:nowrap}
.st{font-size:12px;font-weight:700;padding:1px 7px;border-radius:10px;background:#263043}.st.s2{color:var(--ok)}.st.s3{color:#38bdf8}.st.s4{color:var(--warn)}.st.s5,.st.failed{color:var(--bad)}.st.pending{color:var(--muted)}
table{border-collapse:collapse;width:100%;font-size:12px}th,td{border-bottom:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top;word-break:break-all}th{color:var(--muted);width:30%;font-weight:500}
.log{font:12px ui-monospace,Consolas,monospace;padding:4px 8px;border-left:3px solid var(--line);margin:3px 0;white-space:pre-wrap;word-break:break-all}.log.error{border-color:var(--bad);color:#fca5a5}.log.warn{border-color:var(--warn);color:#fcd34d}.nav{color:#38bdf8;font-size:13px;margin:4px 0}
footer{margin:40px 0 0;color:var(--muted);font-size:12px}
</style></head><body><main>
<h1>${esc(session.name)}</h1>
<div class="muted">${esc(session.startUrl)}<br>${fmtDate(session.startedAt)} · duration ${fmtElapsed(end - origin)}${session.userAgent ? ` · ${esc(session.userAgent)}` : ''}</div>
<div class="cards">
  <div class="card"><b>${steps.filter((s) => s.action).length}</b><span class="muted">UI steps</span></div>
  <div class="card"><b>${net.length}</b><span class="muted">API calls</span></div>
  <div class="card"><b style="color:${failed.length ? 'var(--bad)' : 'inherit'}">${failed.length}</b><span class="muted">Failed calls</span></div>
  <div class="card"><b>${consoleErrors.length}</b><span class="muted">Console errors</span></div>
  <div class="card"><b>${net.length ? fmtMs(net.reduce((s, e) => s + (e.duration || 0), 0) / net.length) : '—'}</b><span class="muted">Avg response time</span></div>
</div>
<h2>Failed calls</h2>${listRows(failed)}
<h2>Slowest calls</h2>${listRows(slow)}
<h2>Step by step</h2>
${stepHtml || '<p class="muted">No events recorded.</p>'}
<footer>Generated by API Tracker on ${esc(new Date().toLocaleString())}. Secrets may be masked depending on export settings.</footer>
</main></body></html>`;
}

