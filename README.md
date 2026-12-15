# API Tracker

A browser extension that shows **every request and API call a web page makes**, which **UI click triggered it**, and the **payload, response, headers and response time**, like the DevTools Network tab but always on, linked to your clicks, and shareable. Screenshots and video recording are optional.

Works in every Chromium browser: **Chrome, Edge, Brave, Opera, Vivaldi and Arc** (Manifest V3, Chrome 116+).

**Steps view:** each click is a step with the requests it triggered (optional screenshot, with the clicked element highlighted).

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

- **Automatic**: every website you open is tracked straight away. No Start button. Click the toolbar icon to open the live side panel. Pause per tab, or exclude sites in Settings.
- **Every request**: page loads, form posts, scripts, CSS, images, fonts and API calls, with status, the browser's real request headers (including cookies), response headers, remote IP and cache status.
- **API calls in full**: `fetch`, `XMLHttpRequest` and `navigator.sendBeacon`, with request and response **bodies**.
- **Type filters**: All / API / Doc / JS / CSS / Img / Font / Media / Other. In the Steps view, static files are folded into one line per step so API calls stand out.
- **Click → API linking.** Every click, form submit, field change and Enter press becomes a *step*. Calls are linked to the step that triggered them:
  - **high confidence**: the call started inside the event handler
  - **medium**: it started within 2 s of the action (configurable)
  - calls from page load, timers and polling stay unlinked, so they don't pollute your steps
- **Optional screenshots** on every step (off by default, turn on in Settings), with the clicked element outlined and the pointer position marked. A **Screenshot** button takes one on demand.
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
- Keyboard: `Alt+Shift+T` pause / resume tracking, `Alt+Shift+K` screenshot, `Alt+Shift+A` open the panel. In the dashboard: `↑/↓` or `j/k` move through calls, `/` search, `Esc` closes details.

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

1. Open any website. It is tracked automatically, and the badge shows how many API calls it has made.
2. Click the **API Tracker** icon. The live panel opens next to the page.
3. Click any request to see **Overview, Payload, Response, Headers, Timing and Initiator**. Use the type chips (API / Doc / JS…) to narrow the list.
4. Use the page: each click becomes a **step** with the requests it triggered.
5. Optional, from the bar at the top of the panel: **Record video**, **Screenshot**, or **Pause** tracking for this tab. **Full view ↗** opens the dashboard with all sessions in a tab.
6. **Export** an HTML report, a HAR file, session JSON or the video.

**Clear** (🗑 in the panel) empties the current log and keeps tracking. Screenshots and video are deleted too, unless you tick **Settings → Keep screenshots and video when I press Clear**.

**Tabs inside the panel** work like browser tabs for your logs:
- Press **+** to start a fresh log on the same page. The previous tab stops tracking and is kept as it is.
- Only one tab tracks at a time (green dot). Stopped tabs show a pause mark.
- Opening another tab stops the one that was tracking. A stopped tab only tracks again when you open it and press **▶ Resume**.

**Turn auto-tracking on or off** with the **Auto-track** switch at the top of the panel (or in the sidebar). When it is off, no new sites are tracked and the automatic sessions that are running are stopped. Your manual sessions keep going.

If a page was already open before you installed the extension, opening the panel attaches to it. Use **Track & reload** to also capture what it loads at startup.

Each website gets its own session. Automatic sessions are cleaned up after 30 (configurable), but sessions you **rename** or **record** are kept.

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

- **Response bodies** are captured for API calls (fetch / XHR). For page loads, scripts, CSS and images you get the URL, status, headers, timing and size, but not the body: browsers don't let extensions read those without the debugger API (see "Deep capture" in the roadmap).
- Requests made by a page's **service worker** are not attributed to the tab.
- **Cross-origin response headers and detailed timings** are limited unless the server sends `Access-Control-Expose-Headers` / `Timing-Allow-Origin`.
- **Opaque (`no-cors`) responses** have no readable body.
- **Screenshots** only work while the tracked tab is visible (that's how `captureVisibleTab` works).
- **Recording**: browsers only allow tab capture right after you click the extension's toolbar icon on that tab. Click the icon, then press **Record video**.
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

API Tracker stores everything locally in your browser and has no server. Auto-tracking records requests (including bodies of API calls) on every site you visit: add sensitive sites such as banking and email to **Settings → Never auto-track these sites**, or turn auto-tracking off. Exports mask common secrets by default, but **review exports before sharing**: response bodies can still contain personal data.

## License

MIT
