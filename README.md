# API Tracker

A browser extension that shows **every API call a web page makes**, which **UI click triggered it**, the **payload, response, headers and response time**, plus a **screenshot of each step** and an optional **video of the tab**.

Works in every Chromium browser: **Chrome, Edge, Brave, Opera, Vivaldi and Arc** (Manifest V3, Chrome 116+).

**Steps view:** each click is a step with a screenshot (clicked element highlighted) and the API calls it triggered.

![Steps view](docs/steps.png)

**Network view and request detail:** payload, response (JSON tree), headers, timing breakdown, initiator stack, and the step that triggered the call.

![Network view](docs/network.png)

<details>
<summary>Video view and HTML report</summary>

![Video view](docs/video.png)

![HTML report](docs/report.png)

</details>

---

## Features

- **Live capture** of `fetch`, `XMLHttpRequest` and `navigator.sendBeacon`, including request and response **bodies**, headers, status, errors and aborts.
- **Click → API linking.** Every click, form submit, field change and Enter press becomes a *step*. Calls are linked to the step that triggered them:
  - **high confidence**: the call started inside the event handler
  - **medium**: it started within 2 s of the action (configurable)
  - calls from page load, timers and polling stay unlinked, so they don't pollute your steps
- **Screenshots on every step**, with the clicked element outlined and the pointer position marked.
- **Video recording** of the tab (WebM). Each step is a marker on the video timeline: click a step to jump to that moment.
- **Response time**: total, time to first byte, and a full DNS / connect / TLS / waiting / download breakdown when the browser allows it, plus `Server-Timing` values.
- **Console capture**: `console.*`, uncaught errors, unhandled promise rejections and failed resource loads, each linked to a step.
- **Views**: Steps (timeline), Network (sortable table and waterfall), Console, Video.
- **Filters**: free-text search (URL, body, element, log text), status chips (2xx / 4xx / 5xx / errors / pending).
- **Exports**:
  - **HTML report**: one self-contained file with summary, failed and slowest calls, and every step with its screenshot. Good for bug tickets.
  - **HAR 1.2**: open in Chrome DevTools, Postman, Insomnia or Charles.
  - **Session JSON**: re-import on another machine with *Import*.
  - **Video** (.webm)
- **Secret masking** in exports (on by default): `Authorization`, cookies and API-key headers, plus `password` / `token` / `secret`-style fields in JSON, form and query strings.
- **Copy as cURL / fetch** and **Replay in tab** (re-sends the request from the page, with its cookies).
- **Side panel** mode: keep the tracker open next to the page.
- Keyboard: `Alt+Shift+T` start / stop tracking, `Alt+Shift+K` screenshot, `Alt+Shift+A` open popup. In the dashboard: `↑/↓` or `j/k` move through calls, `/` search, `Esc` closes details.

## Install (developer mode)

1. Download this repo (`git clone https://github.com/satyamkhatiwada/api-tracker.git` or **Code → Download ZIP** and unzip it).
2. Open the extensions page:
   - Chrome / Brave / Arc: `chrome://extensions`
   - Edge: `edge://extensions`
   - Opera: `opera://extensions`
3. Turn on **Developer mode**.
4. Click **Load unpacked** and pick the repo folder (the one containing `manifest.json`).
5. Pin **API Tracker** from the puzzle-piece menu.

No build step is needed: the extension is plain JavaScript.

## Use it

1. Open the site you want to inspect and click the **API Tracker** icon.
2. Optionally name the session, then tick **Record a video** and/or **Reload the page** (to capture calls made during page load).
3. Press **Start tracking**, then use the site normally. The badge shows how many calls were captured.
4. Click **Open side panel** or **All sessions** to watch it live, drill into any call, and export.

### Try it on the demo site

```bash
npm run demo        # http://localhost:4321
```

The demo shop has buttons for GET, POST JSON, XHR, FormData uploads, 401 / 404 / 500 errors, a slow endpoint, parallel calls, a `pushState` navigation, a JS error and a background poll.

## How it works

```mermaid
flowchart LR
  subgraph Page tab
    A[injected.js<br/>MAIN world<br/>wraps fetch / XHR / beacon / console<br/>records clicks] -- CustomEvent --> B[bridge.js<br/>isolated world<br/>batches events]
  end
  B -- runtime message --> C[Service worker<br/>sessions, IndexedDB,<br/>screenshots, badge]
  C -- captureVisibleTab --> C
  C -- tabCapture stream id --> D[Offscreen document<br/>MediaRecorder → WebM]
  C -- live updates --> E[Dashboard / side panel]
  E <-- IndexedDB --> F[(sessions · events · blobs)]
  C <--> F
  D --> F
```

| File | Role |
| --- | --- |
| `src/content/injected.js` | Runs in the page itself at `document_start`. Hooks the network APIs, measures timing (and reads `PerformanceResourceTiming`), records user actions and links calls to them. It passes everything straight through unless the tab is being tracked. |
| `src/content/bridge.js` | Content script that relays between the page and the extension, and batches events. |
| `src/background/service-worker.js` | Session lifecycle, storage, screenshot queue (Chrome allows about 2 captures a second), recording control, replay, badge, keyboard shortcuts. |
| `src/offscreen/` | Records the tab with `MediaRecorder` (MV3 service workers can't use media APIs). |
| `src/dashboard/` | The UI, used both as a full tab and in the side panel. |
| `src/shared/` | IndexedDB wrapper, formatting, step grouping, HAR / HTML / JSON exports, masking. |

Data stays **local** in the browser (IndexedDB). Nothing is sent anywhere.

## Known limitations

These come from browser security rules, not from bugs:

- **Requests made outside page JavaScript** are not captured: images, scripts, CSS, full page navigations, and requests from service workers or Web Workers. (See the roadmap for a "Deep capture" mode that covers these.)
- **Request headers** only include those the page set itself. The browser adds cookies and the user agent later, where pages can't see them.
- **Cross-origin response headers and detailed timings** are limited unless the server sends `Access-Control-Expose-Headers` / `Timing-Allow-Origin`.
- **Opaque (`no-cors`) responses** have no readable body.
- **Screenshots** only work while the tracked tab is visible (that's how `captureVisibleTab` works).
- **Recording** must be started from the popup, because Chrome requires a click on the extension for tab capture.
- Internal pages (`chrome://`, the Web Store) can't be tracked.
- Link detection is time-based for async code: a timer or poll that fires shortly after a click can be linked to that click at *medium* confidence. Check the confidence label and the initiator stack.

## Roadmap: what we can add next

**Capture depth**
- [ ] **Deep capture mode** using the `chrome.debugger` (DevTools Protocol) API: every request including images, workers, service workers, redirects and real request headers and cookies. Trade-off: Chrome shows a "being debugged" bar.
- [ ] **DevTools panel** (a tab inside F12) built on `chrome.devtools.network`, with full HAR data.
- [ ] **WebSocket, EventSource (SSE) and GraphQL awareness**: show messages, and label GraphQL calls by operation name.
- [ ] **Firefox build** (needs a separate manifest, and a different recording approach since `tabCapture`/`offscreen` are Chrome-only).

**Analysis**
- [ ] **Session diff**: compare two runs (before / after a deploy) and highlight new, missing, slower or changed calls.
- [ ] **Performance budgets and alerts**: flag calls over N ms, duplicate calls, N+1 patterns, over-fetching (large responses).
- [ ] **JSON schema inference** per endpoint, and contract checks against an OpenAPI spec.
- [ ] **Endpoint catalogue**: every unique endpoint seen across sessions, with stats (p50 / p95 latency, error rate).

**Testing and automation**
- [ ] **Generate tests from a session**: export Playwright / Cypress scripts that replay the clicks and assert the API calls.
- [ ] **Mock / edit and replay**: rewrite a response to test UI error states without touching the backend.
- [ ] **Export to Postman collection / OpenAPI**.

**Team**
- [ ] One-click **"Share bug report"** to Jira / Linear / GitHub Issues with the HTML report and video attached.
- [ ] Optional self-hosted **sync server** so a team shares sessions.
- [ ] Per-site **redaction rules** and PII detection before export.

## Development

```bash
npm run check   # syntax check + manifest consistency
npm run icons   # regenerate icons/*.png
npm run demo    # demo site on :4321
npm run zip     # dist/api-tracker-<version>.zip for the Chrome Web Store / Edge Add-ons
```

After editing files, click the reload icon on the extension card in `chrome://extensions`, then reload the pages you're testing.

## Privacy

API Tracker stores everything locally in your browser and has no server. It reads pages only while you are tracking a tab. Exports mask common secrets by default, but **review exports before sharing**: response bodies can still contain personal data.

## License

MIT
