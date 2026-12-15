/*
 * API Tracker: bridge (isolated world).
 *
 * Relays between the page-world script (injected.js) and the extension:
 *   page  -> window CustomEvent '__api_tracker_to_bridge' -> here -> service worker (batched)
 *   SW    -> chrome.tabs.sendMessage {type:'config'} -> here -> CustomEvent '__api_tracker_to_page'
 */
(() => {
  'use strict';
  const prev = window.__apiTrackerBridge;
  if (prev && prev.alive()) return;

  const contextAlive = () => {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  };
  window.__apiTrackerBridge = { alive: contextAlive };

  const MAX_BATCH_BYTES = 8 * 1024 * 1024;
  let enabled = false;
  let queue = [];
  let queuedBytes = 0;
  let timer = null;

  const toPage = (msg) => {
    window.dispatchEvent(new CustomEvent('__api_tracker_to_page', { detail: JSON.stringify(msg) }));
  };

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!queue.length) return;
    const events = queue;
    queue = [];
    queuedBytes = 0;
    if (!contextAlive()) return;
    try {
      chrome.runtime.sendMessage({ type: 'events', events }).catch(() => {});
    } catch {
      /* extension was reloaded: this bridge is orphaned */
    }
  }

  window.addEventListener('__api_tracker_to_bridge', (e) => {
    if (!enabled || typeof e.detail !== 'string') return;
    let ev;
    try {
      ev = JSON.parse(e.detail);
    } catch {
      return;
    }
    queue.push(ev);
    queuedBytes += e.detail.length;
    // Actions go out right away so the screenshot is taken as close to the click as possible.
    if (ev.kind === 'action' || queuedBytes > MAX_BATCH_BYTES) flush();
    else if (!timer) timer = setTimeout(flush, 150);
  });

  function apply(msg) {
    if (!msg || msg.type !== 'config') return;
    enabled = !!msg.enabled;
    if (!enabled) {
      queue = [];
      queuedBytes = 0;
    }
    toPage({ type: 'config', enabled, settings: msg.settings });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'config') {
      apply(msg);
      sendResponse({ ok: true });
    } else if (msg && msg.type === 'ping') {
      sendResponse({ ok: true });
    }
  });

  chrome.runtime
    .sendMessage({ type: 'hello' })
    .then(apply)
    .catch(() => toPage({ type: 'config', enabled: false }));

  window.addEventListener('pagehide', flush);
})();
