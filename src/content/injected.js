/*
 * API Tracker: page-world instrumentation.
 *
 * Runs in the page's MAIN world at document_start, in every frame. It wraps fetch,
 * XMLHttpRequest and sendBeacon, records user actions (click / submit / change / Enter),
 * links each API call to the action that most likely triggered it, and captures
 * console output and uncaught errors.
 *
 * Nothing leaves the page unless the tab is being tracked. Until the bridge script
 * says whether this tab is tracked, events are buffered; after that they are either
 * forwarded or dropped, and when off the wrappers pass straight through.
 */
(() => {
  'use strict';
  if (window.__apiTrackerInstalled) return;
  try {
    Object.defineProperty(window, '__apiTrackerInstalled', { value: true });
  } catch {
    return;
  }

  const TO_BRIDGE = '__api_tracker_to_bridge';
  const TO_PAGE = '__api_tracker_to_page';

  // Keep references to natives in case the page patches them later.
  const _dispatch = EventTarget.prototype.dispatchEvent;
  const _listen = EventTarget.prototype.addEventListener;
  const _CustomEvent = window.CustomEvent;
  const _stringify = JSON.stringify;
  const _parse = JSON.parse;
  const _dateNow = Date.now;
  const _setTimeout = window.setTimeout;
  const _TextDecoder = window.TextDecoder;
  const _perfNow = () => performance.now();
  const isTop = (() => {
    try {
      return window.top === window;
    } catch {
      return false;
    }
  })();

  /** 'pending' until the bridge tells us; then 'on' or 'off'. */
  let state = 'pending';
  const cfg = {
    captureBodies: true,
    captureConsole: true,
    maxBodySize: 1048576,
    actionWindowMs: 2000,
    ignorePatterns: [],
  };
  let ignoreRules = [];
  const buffer = [];
  const bodyWaits = new WeakMap();

  _setTimeout(() => {
    if (state === 'pending') {
      state = 'off';
      buffer.length = 0;
    }
  }, 15000);

  const uid = (p) => p + _dateNow().toString(36) + Math.random().toString(36).slice(2, 8);

  // ---------------------------------------------------------------- transport
  function post(ev) {
    try {
      _dispatch.call(window, new _CustomEvent(TO_BRIDGE, { detail: _stringify(ev) }));
    } catch {
      /* unserializable: drop */
    }
  }

  function emit(ev) {
    if (state === 'on') post(ev);
    else if (state === 'pending' && buffer.length < 2000) buffer.push(ev);
  }

  _listen.call(window, TO_PAGE, (e) => {
    let msg;
    try {
      msg = _parse(e.detail);
    } catch {
      return;
    }
    if (!msg || msg.type !== 'config') return;
    if (msg.settings) {
      Object.assign(cfg, msg.settings);
      ignoreRules = compileIgnore(cfg.ignorePatterns);
    }
    state = msg.enabled ? 'on' : 'off';
    const pending = buffer.splice(0);
    if (state === 'on') pending.forEach(post);
  });

  function compileIgnore(list) {
    return (list || [])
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

  function ignored(url) {
    for (const rule of ignoreRules) {
      if (typeof rule === 'string' ? url.includes(rule) : rule.test(url)) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- actions
  let lastAction = null; // { id, perf, sameTask }

  function setAction(id) {
    const a = { id, perf: _perfNow(), sameTask: true };
    lastAction = a;
    // Anything started before this timer fires ran synchronously in the event
    // handler (or its microtasks): a high-confidence link.
    _setTimeout(() => {
      a.sameTask = false;
    }, 0);
  }

  function attribution() {
    if (!lastAction) return { actionId: null };
    const age = Math.round(_perfNow() - lastAction.perf);
    if (lastAction.sameTask) return { actionId: lastAction.id, confidence: 'high', sinceActionMs: age };
    if (age <= cfg.actionWindowMs) return { actionId: lastAction.id, confidence: 'medium', sinceActionMs: age };
    return { actionId: null };
  }

  const INTERACTIVE =
    'a,button,input,select,textarea,label,summary,option,[role="button"],[role="link"],[role="tab"],' +
    '[role="menuitem"],[role="checkbox"],[role="radio"],[role="switch"],[role="option"],[onclick],' +
    '[data-testid],[data-test],[data-cy]';

  function pickTarget(e) {
    let el = (e.composedPath && e.composedPath()[0]) || e.target;
    if (el && el.nodeType !== 1) el = el.parentElement;
    if (!el || el.nodeType !== 1) return null;
    return (el.closest && el.closest(INTERACTIVE)) || el;
  }

  const attrQuote = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  function unique(root, sel) {
    try {
      return root.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  }

  function selectorOf(el) {
    try {
      const root = el.getRootNode ? el.getRootNode() : document;
      const tag = el.tagName.toLowerCase();
      if (el.id && unique(root, '#' + CSS.escape(el.id))) return '#' + CSS.escape(el.id);
      for (const attr of ['data-testid', 'data-test', 'data-cy', 'data-qa', 'name', 'aria-label']) {
        const v = el.getAttribute(attr);
        if (v) {
          const sel = `${tag}[${attr}="${attrQuote(v)}"]`;
          if (unique(root, sel)) return sel;
        }
      }
      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && parts.length < 6) {
        let part = cur.tagName.toLowerCase();
        if (cur.id) {
          parts.unshift(part + '#' + CSS.escape(cur.id));
          break;
        }
        const classes = Array.from(cur.classList)
          .filter((c) => !/\d{3,}|^(css|sc|jsx|emotion|_)-|[:[\]/]/.test(c))
          .slice(0, 2);
        if (classes.length) part += '.' + classes.map((c) => CSS.escape(c)).join('.');
        const parent = cur.parentElement;
        if (parent) {
          const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
          if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`;
        }
        parts.unshift(part);
        if (parent && parent === document.body) {
          parts.unshift('body');
          break;
        }
        cur = parent;
      }
      return parts.join(' > ');
    } catch {
      return el.tagName ? el.tagName.toLowerCase() : '?';
    }
  }

  function isSensitive(el) {
    const type = (el.getAttribute('type') || '').toLowerCase();
    const hint = `${el.name || ''} ${el.id || ''} ${el.getAttribute('autocomplete') || ''}`;
    return type === 'password' || /pass|secret|token|cvv|cvc|card|otp|one-time|ssn/i.test(hint);
  }

  function textOf(el) {
    const t = (el.textContent || '').slice(0, 400).replace(/\s+/g, ' ').trim();
    return t.slice(0, 120);
  }

  function describe(el) {
    const tag = el.tagName.toLowerCase();
    const attr = (n) => el.getAttribute(n) || undefined;
    const d = {
      tag,
      selector: selectorOf(el),
      text: textOf(el) || undefined,
      id: el.id || undefined,
      role: attr('role'),
      name: attr('name'),
      type: attr('type'),
      ariaLabel: attr('aria-label'),
      placeholder: attr('placeholder'),
      title: attr('title'),
      testId: attr('data-testid') || attr('data-test') || attr('data-cy'),
      href: tag === 'a' ? el.href : undefined,
    };
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (el.type === 'checkbox' || el.type === 'radio') d.checked = !!el.checked;
      else if (el.type !== 'file') d.value = isSensitive(el) ? '••••••' : String(el.value ?? '').slice(0, 200);
      if (el.type === 'file' && el.files) d.files = Array.from(el.files).map((f) => f.name);
      if (tag === 'select' && el.selectedOptions && el.selectedOptions[0]) {
        d.selectedText = (el.selectedOptions[0].textContent || '').trim().slice(0, 100);
      }
    }
    return d;
  }

  function recordAction(type, e, el) {
    if (state === 'off' || !el) return;
    const id = uid('a_');
    setAction(id);
    let rect = null;
    try {
      const r = el.getBoundingClientRect();
      rect = { x: r.left, y: r.top, width: r.width, height: r.height };
    } catch {}
    emit({
      kind: 'action',
      id,
      type,
      ts: _dateNow(),
      url: location.href,
      isTop,
      target: describe(el),
      rect,
      pointer: typeof e.clientX === 'number' && (e.clientX || e.clientY) ? { x: e.clientX, y: e.clientY } : null,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: window.devicePixelRatio,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
      },
    });
  }

  _listen.call(
    window,
    'click',
    (e) => {
      if (!e.isTrusted) return;
      // Pressing Enter in a form makes the browser "click" the submit button in the
      // same task: that is still the Enter step, not a new one.
      if (lastAction && lastAction.sameTask && e.detail === 0) return;
      recordAction('click', e, pickTarget(e));
    },
    true
  );
  _listen.call(
    window,
    'submit',
    (e) => {
      if (!e.isTrusted) return;
      // A submit caused by clicking a submit button or pressing Enter belongs to that step.
      if (lastAction && lastAction.sameTask) return;
      recordAction('submit', e, e.target);
    },
    true
  );
  _listen.call(
    window,
    'change',
    (e) => {
      if (!e.isTrusted) return;
      const el = pickTarget(e);
      if (el && /^(input|select|textarea)$/i.test(el.tagName)) recordAction('change', e, el);
    },
    true
  );
  _listen.call(
    window,
    'keydown',
    (e) => {
      if (!e.isTrusted || e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      const el = pickTarget(e);
      if (el && /^(input|textarea)$/i.test(el.tagName)) recordAction('enter', e, el);
    },
    true
  );

  // ---------------------------------------------------------------- helpers
  function absUrl(u) {
    try {
      return new URL(u, location.href).href;
    } catch {
      return String(u);
    }
  }

  function headersObj(h) {
    const out = {};
    try {
      h.forEach((v, k) => {
        out[k] = v;
      });
    } catch {}
    return out;
  }

  function parseRawHeaders(raw) {
    const out = {};
    (raw || '')
      .trim()
      .split(/[\r\n]+/)
      .forEach((line) => {
        const i = line.indexOf(':');
        if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      });
    return out;
  }

  function stack() {
    const s = new Error().stack || '';
    return s
      .split('\n')
      .slice(1)
      .map((l) => l.trim())
      .filter((l) => l && !/chrome-extension:|moz-extension:|injected\.js/.test(l))
      .slice(0, 12)
      .join('\n');
  }

  function clip(text) {
    const max = cfg.maxBodySize;
    const size = text.length;
    return size > max ? { text: text.slice(0, max), size, truncated: true } : { text, size };
  }

  const TEXTUAL = /json|text\/|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|csv|yaml|html/i;
  const isTextual = (ct) => !ct || TEXTUAL.test(ct);

  /** Turns any fetch/XHR body into something JSON-safe. May return a Promise. */
  function serializeBody(body) {
    if (body == null) return null;
    try {
      if (typeof body === 'string') return { kind: 'text', ...clip(body) };
      if (body instanceof URLSearchParams) return { kind: 'urlencoded', ...clip(body.toString()) };
      if (typeof FormData !== 'undefined' && body instanceof FormData) {
        const fields = [];
        body.forEach((v, k) =>
          fields.push([k, typeof v === 'string' ? v.slice(0, 5000) : { file: v.name, size: v.size, type: v.type }])
        );
        return { kind: 'formdata', fields };
      }
      if (typeof Blob !== 'undefined' && body instanceof Blob) {
        const small = body.size <= cfg.maxBodySize && (body.type ? isTextual(body.type) : body.size <= 65536);
        if (small) {
          return body.text().then(
            (t) => ({ kind: 'text', mime: body.type || undefined, ...clip(t) }),
            () => ({ kind: 'blob', size: body.size, mime: body.type })
          );
        }
        return { kind: 'blob', size: body.size, mime: body.type };
      }
      if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
        const size = body.byteLength;
        if (size <= cfg.maxBodySize) {
          try {
            return { kind: 'text', binary: true, ...clip(new _TextDecoder('utf-8', { fatal: true }).decode(body)) };
          } catch {}
        }
        return { kind: 'binary', size };
      }
      if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return { kind: 'stream' };
      if (typeof Document !== 'undefined' && body instanceof Document) {
        return { kind: 'text', ...clip(new XMLSerializer().serializeToString(body)) };
      }
      return { kind: 'text', ...clip(String(body)) };
    } catch (e) {
      return { kind: 'error', error: String((e && e.message) || e) };
    }
  }

  function applyBody(rec, value, field) {
    if (value && typeof value.then === 'function') {
      const prev = bodyWaits.get(rec);
      bodyWaits.set(
        rec,
        Promise.all([
          prev,
          value.then((v) => {
            rec[field] = v;
          }),
        ])
      );
    } else {
      rec[field] = value;
    }
  }

  // ---------------------------------------------------------------- network records
  function newRec(type, method, url, headers) {
    const att = attribution();
    return {
      kind: 'network',
      id: uid('n_'),
      phase: 'start',
      type,
      method: String(method || 'GET').toUpperCase(),
      url,
      pageUrl: location.href,
      isTop,
      requestHeaders: headers || {},
      requestBody: null,
      ts: _dateNow(),
      perfStart: _perfNow(),
      status: null,
      actionId: att.actionId,
      attribution: att.confidence || null,
      sinceActionMs: att.sinceActionMs,
      initiator: stack(),
    };
  }

  const usedTimings = new WeakSet();
  const r0 = (n) => (typeof n === 'number' && isFinite(n) ? Math.max(0, Math.round(n * 10) / 10) : undefined);

  function resourceTiming(rec) {
    try {
      const list = performance.getEntriesByName(rec.responseUrl || rec.url, 'resource');
      let best = null;
      for (const e of list) {
        if (usedTimings.has(e)) continue;
        if (e.startTime < rec.perfStart - 10 || e.startTime > rec.endPerf + 10) continue;
        best = e;
        break;
      }
      if (!best) return null;
      usedTimings.add(best);
      const t = {
        protocol: best.nextHopProtocol || undefined,
        transferSize: best.transferSize,
        encodedBodySize: best.encodedBodySize,
        decodedBodySize: best.decodedBodySize,
        total: r0(best.duration),
        detailed: false,
      };
      if (best.serverTiming && best.serverTiming.length) {
        t.serverTiming = Array.from(best.serverTiming).map((s) => ({
          name: s.name,
          duration: r0(s.duration),
          description: s.description,
        }));
      }
      if (best.requestStart > 0) {
        t.redirect = r0(best.redirectEnd - best.redirectStart);
        t.dns = r0(best.domainLookupEnd - best.domainLookupStart);
        t.connect = r0(best.connectEnd - best.connectStart);
        t.tls = best.secureConnectionStart > 0 ? r0(best.connectEnd - best.secureConnectionStart) : 0;
        t.stalled = r0(best.requestStart - best.startTime - (t.redirect + t.dns + t.connect));
        t.waiting = r0(best.responseStart - best.requestStart);
        t.download = r0(best.responseEnd - best.responseStart);
        t.detailed = true;
      }
      return t;
    } catch {
      return null;
    }
  }

  function finishRec(rec) {
    rec.endPerf = _perfNow();
    rec.duration = Math.round(rec.endPerf - rec.perfStart);
    Promise.resolve(bodyWaits.get(rec))
      .catch(() => {})
      .then(() => new Promise((r) => _setTimeout(r, 0)))
      .then(() => {
        rec.phase = 'end';
        rec.timing = resourceTiming(rec);
        emit({ ...rec });
      });
  }

  function failRec(rec, err) {
    rec.failed = true;
    rec.error = String((err && (err.message || err)) || 'Request failed');
    if (err && err.name === 'AbortError') rec.aborted = true;
    finishRec(rec);
  }

  // ---------------------------------------------------------------- fetch
  const _fetch = window.fetch;
  if (typeof _fetch === 'function') {
    const beginFetch = (input, init) => {
      const isReq = typeof Request !== 'undefined' && input instanceof Request;
      let url;
      let method = 'GET';
      let headers = {};
      if (isReq) {
        url = input.url;
        method = input.method;
        headers = headersObj(input.headers);
      } else {
        url = input && typeof input === 'object' && 'href' in input ? input.href : String(input);
      }
      if (init) {
        if (init.method) method = String(init.method);
        if (init.headers) {
          try {
            Object.assign(headers, headersObj(new Headers(init.headers)));
          } catch {}
        }
      }
      const absolute = absUrl(url);
      if (ignored(absolute)) return null;
      const rec = newRec('fetch', method, absolute, headers);
      if (init && init.body != null) {
        applyBody(rec, serializeBody(init.body), 'requestBody');
      } else if (isReq && !/^(GET|HEAD)$/i.test(input.method)) {
        try {
          applyBody(
            rec,
            input
              .clone()
              .text()
              .then(
                (t) => (t ? { kind: 'text', ...clip(t) } : null),
                () => null
              ),
            'requestBody'
          );
        } catch {}
      }
      emit({ ...rec });
      return rec;
    };

    const endFetch = (rec, res) => {
      rec.ttfb = Math.round(_perfNow() - rec.perfStart);
      rec.status = res.status;
      rec.statusText = res.statusText;
      rec.responseType = res.type;
      rec.redirected = res.redirected || undefined;
      rec.responseUrl = res.url || undefined;
      rec.responseHeaders = headersObj(res.headers);
      const ct = res.headers.get('content-type') || '';
      rec.mime = ct;
      let reading = null;
      if (!cfg.captureBodies) rec.responseBody = { kind: 'skipped', reason: 'Body capture is turned off in settings' };
      else if (res.type === 'opaque' || res.type === 'opaqueredirect')
        rec.responseBody = { kind: 'skipped', reason: 'Opaque (no-cors) response: the browser hides its body' };
      else if (/event-stream/i.test(ct)) rec.responseBody = { kind: 'skipped', reason: 'Streaming (SSE) response' };
      else if (!isTextual(ct)) {
        rec.responseBody = {
          kind: 'skipped',
          reason: `Binary content (${ct})`,
          size: Number(res.headers.get('content-length')) || undefined,
        };
      } else {
        try {
          // clone() must happen synchronously, before the page reads the body.
          reading = res.clone().text();
        } catch (e) {
          rec.responseBody = { kind: 'error', error: String(e && e.message) };
        }
      }
      if (!reading) return finishRec(rec);
      reading.then(
        (text) => {
          rec.responseBody = { kind: 'text', ...clip(text) };
          finishRec(rec);
        },
        (e) => {
          rec.responseBody = { kind: 'error', error: String(e && e.message) };
          finishRec(rec);
        }
      );
    };

    const wrapped = function fetch(input, init) {
      if (state === 'off') return _fetch.apply(this, arguments);
      let rec = null;
      try {
        rec = beginFetch(input, init);
      } catch {}
      const p = _fetch.apply(this, arguments);
      if (!rec) return p;
      // Return a derived promise so unhandled-rejection behaviour stays the same.
      return p.then(
        (res) => {
          try {
            endFetch(rec, res);
          } catch {}
          return res;
        },
        (err) => {
          failRec(rec, err);
          throw err;
        }
      );
    };
    window.fetch = wrapped;
  }

  // ---------------------------------------------------------------- XMLHttpRequest
  const XHR = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (XHR) {
    const _open = XHR.open;
    const _send = XHR.send;
    const _setHeader = XHR.setRequestHeader;
    const meta = new WeakMap();

    XHR.open = function (method, url) {
      try {
        meta.set(this, { method: String(method), url: String(url), headers: {} });
      } catch {}
      return _open.apply(this, arguments);
    };

    XHR.setRequestHeader = function (name, value) {
      try {
        const m = meta.get(this);
        if (m) {
          const k = String(name).toLowerCase();
          m.headers[k] = m.headers[k] ? `${m.headers[k]}, ${value}` : String(value);
        }
      } catch {}
      return _setHeader.apply(this, arguments);
    };

    const endXhr = (xhr, rec, outcome) => {
      try {
        rec.status = xhr.status;
        rec.statusText = xhr.statusText;
        rec.responseUrl = xhr.responseURL || undefined;
        rec.responseHeaders = parseRawHeaders(xhr.getAllResponseHeaders());
        rec.mime = xhr.getResponseHeader('content-type') || '';
        if (outcome || xhr.status === 0) {
          rec.failed = true;
          rec.aborted = outcome === 'abort' || undefined;
          rec.error =
            outcome === 'abort'
              ? 'Aborted'
              : outcome === 'timeout'
                ? 'Timed out'
                : 'Network error (offline, CORS or blocked)';
        } else if (!cfg.captureBodies) {
          rec.responseBody = { kind: 'skipped', reason: 'Body capture is turned off in settings' };
        } else {
          const rt = xhr.responseType;
          if (rt === '' || rt === 'text') rec.responseBody = { kind: 'text', ...clip(xhr.responseText || '') };
          else if (rt === 'json') rec.responseBody = { kind: 'text', ...clip(_stringify(xhr.response) || '') };
          else if (rt === 'document' && xhr.responseXML) {
            rec.responseBody = { kind: 'text', ...clip(new XMLSerializer().serializeToString(xhr.responseXML)) };
          } else if (xhr.response) applyBody(rec, serializeBody(xhr.response), 'responseBody');
        }
      } catch (e) {
        rec.responseBody = { kind: 'error', error: String(e && e.message) };
      }
      finishRec(rec);
    };

    XHR.send = function (body) {
      let rec = null;
      if (state !== 'off') {
        try {
          const m = meta.get(this);
          const url = m && absUrl(m.url);
          if (m && !ignored(url)) {
            rec = newRec('xhr', m.method, url, { ...m.headers });
            applyBody(rec, serializeBody(body), 'requestBody');
            emit({ ...rec });
            const xhr = this;
            const r = rec;
            let outcome = null;
            for (const t of ['error', 'abort', 'timeout']) {
              _listen.call(xhr, t, () => {
                outcome = t;
              });
            }
            _listen.call(xhr, 'readystatechange', () => {
              if (xhr.readyState === 2 && r.ttfb == null) r.ttfb = Math.round(_perfNow() - r.perfStart);
            });
            _listen.call(xhr, 'loadend', () => endXhr(xhr, r, outcome));
          }
        } catch {}
      }
      try {
        return _send.apply(this, arguments);
      } catch (e) {
        if (rec) failRec(rec, e);
        throw e;
      }
    };
  }

  // ---------------------------------------------------------------- sendBeacon
  if (navigator.sendBeacon) {
    const _beacon = navigator.sendBeacon;
    navigator.sendBeacon = function (url, data) {
      let rec = null;
      if (state !== 'off') {
        try {
          const u = absUrl(url);
          if (!ignored(u)) {
            rec = newRec('beacon', 'POST', u, {});
            applyBody(rec, serializeBody(data), 'requestBody');
            emit({ ...rec });
          }
        } catch {}
      }
      const ok = _beacon.apply(this, arguments);
      if (rec) {
        rec.queued = ok;
        rec.responseBody = { kind: 'skipped', reason: 'Beacons have no readable response' };
        if (!ok) {
          rec.failed = true;
          rec.error = 'Beacon rejected by the browser';
        }
        finishRec(rec);
      }
      return ok;
    };
  }

  // ---------------------------------------------------------------- console + errors
  function nodeLabel(n) {
    if (n.nodeType !== 1) return `#${n.nodeName.toLowerCase()}`;
    return `<${n.tagName.toLowerCase()}${n.id ? '#' + n.id : ''}${n.classList.length ? '.' + Array.from(n.classList).slice(0, 2).join('.') : ''}>`;
  }

  function toSafe(v, depth, seen) {
    if (v === undefined) return 'undefined';
    if (v === null || (typeof v !== 'object' && typeof v !== 'function')) {
      if (typeof v === 'bigint') return v + 'n';
      if (typeof v === 'symbol') return v.toString();
      if (typeof v === 'number' && !isFinite(v)) return String(v);
      return v;
    }
    if (typeof v === 'function') return `ƒ ${v.name || 'anonymous'}()`;
    if (v instanceof Error) return { [v.name || 'Error']: v.message, stack: String(v.stack || '').split('\n').slice(0, 6).join('\n') };
    if (typeof Node !== 'undefined' && v instanceof Node) return nodeLabel(v);
    if (seen.has(v)) return '[Circular]';
    if (depth >= 4) return Array.isArray(v) ? `[Array(${v.length})]` : '[Object]';
    seen.add(v);
    if (Array.isArray(v)) return v.slice(0, 100).map((x) => toSafe(x, depth + 1, seen));
    if (v instanceof Map) return { '[Map]': Array.from(v.entries()).slice(0, 50).map((x) => toSafe(x, depth + 1, seen)) };
    if (v instanceof Set) return { '[Set]': Array.from(v).slice(0, 50).map((x) => toSafe(x, depth + 1, seen)) };
    const out = {};
    const keys = Object.keys(v);
    for (const k of keys.slice(0, 60)) {
      let val;
      try {
        val = v[k];
      } catch {
        val = '[getter threw]';
      }
      out[k] = toSafe(val, depth + 1, seen);
    }
    if (keys.length > 60) out['…'] = `${keys.length - 60} more keys`;
    return out;
  }

  function preview(v) {
    try {
      const s = typeof v === 'string' ? v : _stringify(toSafe(v, 0, new WeakSet()));
      return s.length > 10000 ? s.slice(0, 10000) + '…' : s;
    } catch {
      try {
        return String(v);
      } catch {
        return '[unserializable]';
      }
    }
  }

  function emitConsole(level, args, extra) {
    const att = attribution();
    emit({
      kind: 'console',
      id: uid('c_'),
      level,
      ts: _dateNow(),
      url: location.href,
      isTop,
      args: args.map(preview),
      actionId: att.actionId,
      attribution: att.confidence || null,
      ...extra,
    });
  }

  let inConsole = false;
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level];
    if (typeof orig !== 'function') continue;
    console[level] = function () {
      if (state !== 'off' && cfg.captureConsole && !inConsole) {
        inConsole = true;
        try {
          emitConsole(level, Array.from(arguments), { source: 'console' });
        } catch {}
        inConsole = false;
      }
      return orig.apply(this, arguments);
    };
  }

  _listen.call(
    window,
    'error',
    (e) => {
      if (state === 'off' || !cfg.captureConsole) return;
      const t = e.target;
      if (t && t !== window && t.tagName) {
        emitConsole('error', [`Failed to load <${t.tagName.toLowerCase()}>: ${t.currentSrc || t.src || t.href || ''}`], {
          source: 'resource',
        });
        return;
      }
      emitConsole('error', [e.message || 'Uncaught error'], {
        source: 'uncaught',
        location: e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : undefined,
        stack: e.error && e.error.stack ? String(e.error.stack).slice(0, 4000) : undefined,
      });
    },
    true
  );

  _listen.call(window, 'unhandledrejection', (e) => {
    if (state === 'off' || !cfg.captureConsole) return;
    const r = e.reason;
    emitConsole('error', ['Unhandled promise rejection: ' + (r && r.message ? r.message : preview(r))], {
      source: 'unhandledrejection',
      stack: r && r.stack ? String(r.stack).slice(0, 4000) : undefined,
    });
  });
})();
