// Offscreen document that turns a tab-capture stream id into a video file.
// The service worker has no DOM, so getUserMedia and MediaRecorder live here.
// Encoded chunks are streamed incrementally into IndexedDB so long recordings
// keep O(1) RAM overhead; the worker closes this document once stored.
import { appendChunk, finalizeChunkedShot, deleteChunks } from '../lib/store.js';
import { filenameFor } from '../lib/filename.js';

let session = null;
let starting = false;

// Candidate MIME types in order of preference. MP4/H.264 has been available
// in MediaRecorder since Chrome 126; WebM is the fallback everywhere.
const MIME = {
  mp4: {
    video: ['video/mp4;codecs=avc1.640034', 'video/mp4;codecs=avc1', 'video/mp4'],
    av: [
      'video/mp4;codecs=avc1.640034,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4;codecs=avc1,opus', 'video/mp4'
    ]
  },
  webm: {
    video: ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'],
    av: ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
  }
};

function pickMimeType(format, withAudio) {
  const kind = withAudio ? 'av' : 'video';
  const order = format === 'webm' ? ['webm', 'mp4'] : ['mp4', 'webm'];
  for (const container of order) {
    const hit = MIME[container][kind].find((t) => MediaRecorder.isTypeSupported(t));
    if (hit) return hit;
  }
  return '';
}

// About 0.1 bit per pixel per frame: ~12 Mbps for 1080p60, capped at 40 Mbps
// so 4K60 stays crisp without overwhelming disk quota or encoder bandwidth.
function bitrateFor(width, height, fps) {
  return Math.min(40e6, Math.max(2e6, Math.round(width * height * fps * 0.1)));
}

async function start(msg) {
  if (session || starting) throw new Error('A recording is already in progress.');
  starting = true;
  let stream = null;
  let audioCtx = null;
  let recorder;
  try {
    const tabSource = { chromeMediaSource: 'tab', chromeMediaSourceId: msg.streamId };
    // min === max pins the output size, so a window resize mid-recording is
    // scaled into the frame instead of changing the stream's resolution, which
    // MP4 players handle badly.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: msg.audio ? { mandatory: { ...tabSource } } : false,
      video: {
        mandatory: {
          ...tabSource,
          minWidth: msg.width,
          maxWidth: msg.width,
          minHeight: msg.height,
          maxHeight: msg.height,
          maxFrameRate: msg.fps
        }
      }
    });
    const withAudio = stream.getAudioTracks().length > 0;

    // Capturing a tab's audio silences it for the user; route it back out so
    // the page sounds the same while it records. Resume explicitly in case the
    // offscreen AudioContext starts suspended.
    if (withAudio) {
      audioCtx = new AudioContext();
      audioCtx.createMediaStreamSource(stream).connect(audioCtx.destination);
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    }
    const mimeType = pickMimeType(msg.format, withAudio);
    const options = {
      videoBitsPerSecond: bitrateFor(msg.width, msg.height, msg.fps)
    };
    if (withAudio) options.audioBitsPerSecond = 128000;
    if (mimeType) options.mimeType = mimeType;
    recorder = new MediaRecorder(stream, options);

    const s = {
      msg, stream, audioCtx, recorder, withAudio,
      chunkSeq: 0,
      totalBytes: 0,
      writeQueue: Promise.resolve(),
      writeError: null,
      startedAt: Date.now(),
      stopRequested: false,
      error: null
    };
    s.done = new Promise((resolve) => { s.resolveDone = resolve; });

    recorder.ondataavailable = (e) => {
      if (!e.data || !e.data.size || s.writeError) return;
      const chunk = e.data;
      const seq = s.chunkSeq++;
      s.totalBytes += chunk.size;
      s.writeQueue = s.writeQueue
        .then(() => appendChunk(s.msg.id, seq, chunk))
        .catch((err) => {
          if (!s.writeError) s.writeError = err;
          if (s.recorder.state !== 'inactive') {
            try { s.recorder.stop(); } catch {}
          }
        });
    };
    recorder.onerror = (e) => {
      s.error = (e.error && e.error.message) || 'The video encoder failed.';
    };
    // The recorder also stops on its own when the tab closes (its track ends),
    // so every teardown path hangs off onstop rather than the stop request.
    recorder.onstop = () => finalize(s);
    recorder.start(1000);
    session = s;
    return { ok: true, mimeType: recorder.mimeType };
  } catch (err) {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (audioCtx) audioCtx.close().catch(() => {});
    await deleteChunks(msg.id).catch(() => {});
    throw err;
  } finally {
    starting = false;
  }
}

async function finalize(s) {
  let result = { ok: false, error: 'Recording failed.' };
  try {
    const stoppedAt = Date.now();
    s.stream.getTracks().forEach((t) => t.stop());
    if (s.audioCtx) s.audioCtx.close().catch(() => {});

    // Wait for every chunk emitted before onstop to land in IndexedDB.
    await s.writeQueue;

    const type = s.recorder.mimeType || 'video/webm';
    const baseMime = type.split(';')[0];
    if (s.writeError) {
      await deleteChunks(s.msg.id).catch(() => {});
      result = { ok: false, error: `Could not store the recording: ${s.writeError.message || s.writeError}` };
    } else if (s.error) {
      await deleteChunks(s.msg.id).catch(() => {});
      result = { ok: false, error: s.error };
    } else if (!s.totalBytes) {
      await deleteChunks(s.msg.id).catch(() => {});
      result = { ok: false, error: 'Nothing was recorded.' };
    } else {
      const meta = {
        id: s.msg.id,
        createdAt: s.startedAt,
        mode: 'video',
        format: /mp4/.test(type) ? 'mp4' : 'webm',
        mimeType: baseMime,
        codec: type,
        width: s.msg.width,
        height: s.msg.height,
        fps: s.msg.fps,
        audio: s.withAudio,
        duration: (stoppedAt - s.startedAt) / 1000,
        dpr: s.msg.meta.dpr,
        title: s.msg.meta.title,
        url: s.msg.meta.url,
        size: s.totalBytes
      };
      meta.filename = filenameFor(meta);
      try {
        await finalizeChunkedShot(meta);
        result = { ok: true, meta };
      } catch (err) {
        await deleteChunks(s.msg.id).catch(() => {});
        result = { ok: false, error: `Could not store the recording: ${err.message}` };
      }
    }
  } catch (err) {
    await deleteChunks(s.msg.id).catch(() => {});
    result = { ok: false, error: err && err.message ? err.message : String(err) };
  } finally {
    if (session === s) session = null;
    s.resolveDone(result);
    // An explicit stop is answered through its own response; anything else (tab
    // closed, encoder failure) has to wake the worker up itself.
    if (!s.stopRequested) chrome.runtime.sendMessage({ type: 'rec-finished', result }).catch(() => {});
  }
}

function stop() {
  if (!session) return { ok: false, error: 'No recording is in progress.' };
  const s = session;
  s.stopRequested = true;
  if (s.recorder.state !== 'inactive') s.recorder.stop();
  return s.done;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false;
  (async () => {
    switch (msg.type) {
      case 'rec-start':
        return start(msg);
      case 'rec-stop':
        return stop();
      case 'rec-ping':
        return { ok: true, recording: !!session };
      default:
        throw new Error(`Unknown message: ${msg.type}`);
    }
  })()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));
  return true;
});
