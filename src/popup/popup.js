import { fmtElapsed } from '../shared/format.js';

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
let state = null;

function show(text, isError = false) {
  const el = $('message');
  el.hidden = !text;
  el.textContent = text || '';
  el.classList.toggle('error', isError);
}

function render() {
  $('pageTitle').textContent = state.title || tab.title || 'Untitled';
  $('pageUrl').textContent = state.url || tab.url || '';
  const s = state.session;
  $('blocked').hidden = state.trackable || !!s;
  $('idle').hidden = !state.trackable || !!s;
  $('live').hidden = !s;

  const status = $('status');
  status.className = 'pill' + (state.recording ? ' rec' : s ? ' live' : '');
  status.textContent = state.recording ? 'Recording' : s ? 'Tracking' : 'Idle';

  if (!s) {
    $('optShots').checked = !!state.settings.screenshotOnAction;
    $('optRecord').disabled = state.recordingElsewhere;
    return;
  }
  $('sessionName').textContent = s.name;
  $('sReq').textContent = s.stats.requests;
  $('sAct').textContent = s.stats.actions;
  $('sErr').textContent = s.stats.errors;
  $('sErr').classList.toggle('has', s.stats.errors > 0);
  $('sTime').textContent = fmtElapsed(Date.now() - s.startedAt);
  const rec = $('rec');
  rec.textContent = state.recording ? '■ Stop recording' : '● Record';
  rec.classList.toggle('recording', state.recording);
  rec.disabled = state.recordingElsewhere;
  rec.title = state.recordingElsewhere ? 'Another tab is being recorded' : '';
}

async function refresh() {
  state = await send({ type: 'popup:state', tabId: tab.id });
  render();
}

async function run(button, msg, after) {
  button.disabled = true;
  show('');
  try {
    const res = await send(msg);
    if (!res || res.ok === false) show((res && res.error) || 'Something went wrong', true);
    else if (res.warning) show(res.warning);
    if (after) after(res);
  } finally {
    button.disabled = false;
    await refresh();
  }
}

$('start').addEventListener('click', () =>
  run($('start'), {
    type: 'popup:start',
    tabId: tab.id,
    name: $('name').value,
    screenshots: $('optShots').checked,
    record: $('optRecord').checked,
    reload: $('optReload').checked,
  })
);
$('stop').addEventListener('click', () => run($('stop'), { type: 'popup:stop', tabId: tab.id }));
$('shot').addEventListener('click', () =>
  run($('shot'), { type: 'popup:screenshot', tabId: tab.id }, (r) => r && r.ok && show('Screenshot saved'))
);
$('rec').addEventListener('click', () =>
  run($('rec'), { type: state.recording ? 'rec:stop' : 'rec:start', tabId: tab.id })
);

$('openDash').addEventListener('click', () => {
  const s = state && state.session;
  const url = chrome.runtime.getURL('src/dashboard/dashboard.html') + (s ? `?session=${encodeURIComponent(s.id)}` : '');
  chrome.tabs.create({ url });
  window.close();
});

$('openPanel').addEventListener('click', async () => {
  try {
    await chrome.sidePanel.open({ tabId: tab.id });
    window.close();
  } catch (e) {
    show('Side panel is not available in this browser. Use “All sessions” instead.', true);
  }
});

await refresh();
setInterval(refresh, 1000);
