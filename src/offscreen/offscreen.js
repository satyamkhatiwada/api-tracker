// Offscreen document: records the tracked tab with MediaRecorder and stores the
// video in IndexedDB. Manifest V3 service workers cannot use media APIs themselves.

import { db } from '../shared/db.js';
import { uid } from '../shared/util.js';

let rec = null; // { recorder, stream, audioCtx, chunks, sessionId, startedAt, mime, stopping }

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  const job = msg.type === 'rec-start' ? start(msg) : msg.type === 'rec-stop' ? stop() : null;
  if (!job) return false;
  job.then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

async function start({ streamId, sessionId }) {
  if (rec) await stop();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
        maxWidth: 1920,
        maxHeight: 1080,
        maxFrameRate: 30,
      },
    },
  });

  // Capturing a tab mutes it for the user; route the audio back to the speakers.
  let audioCtx = null;
  if (stream.getAudioTracks().length) {
    audioCtx = new AudioContext();
    audioCtx.createMediaStreamSource(stream).connect(audioCtx.destination);
  }

  const mime =
    ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((m) =>
      MediaRecorder.isTypeSupported(m)
    ) || 'video/webm';
  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 2_500_000 });
  const state = { recorder, stream, audioCtx, chunks: [], sessionId, startedAt: 0, mime, stopping: null };
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) state.chunks.push(e.data);
  };

  // If the tab closes or capture is revoked, save what we have and tell the worker.
  const video = stream.getVideoTracks()[0];
  if (video) {
    video.addEventListener('ended', async () => {
      if (rec !== state) return;
      const result = await stop().catch((e) => ({ ok: false, error: String(e) }));
      chrome.runtime.sendMessage({ type: 'rec-ended', sessionId: state.sessionId, ...result }).catch(() => {});
    });
  }

  state.startedAt = await new Promise((resolve) => {
    recorder.onstart = () => resolve(Date.now());
    recorder.start(1000);
  });
  rec = state;
  return { ok: true, startedAt: state.startedAt };
}

function stop() {
  if (!rec) return Promise.resolve({ ok: false, error: 'Not recording' });
  const state = rec;
  if (state.stopping) return state.stopping;
  state.stopping = (async () => {
    const stopped = new Promise((resolve) => {
      state.recorder.onstop = resolve;
    });
    if (state.recorder.state !== 'inactive') state.recorder.stop();
    await stopped;
    const stoppedAt = Date.now();
    state.stream.getTracks().forEach((t) => t.stop());
    if (state.audioCtx) state.audioCtx.close().catch(() => {});
    rec = null;
    const blob = new Blob(state.chunks, { type: state.mime });
    const id = uid('vid_');
    await db.put('blobs', { id, sessionId: state.sessionId, kind: 'video', blob, mime: state.mime, ts: stoppedAt });
    return { ok: true, blobId: id, startedAt: state.startedAt, stoppedAt, size: blob.size, mime: state.mime };
  })();
  return state.stopping;
}
