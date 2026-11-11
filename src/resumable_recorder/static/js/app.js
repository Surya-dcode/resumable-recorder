/**
 * Page wiring: connects the recorder, local storage, upload queue and
 * tracker to the DOM. The logic worth testing lives in the other modules.
 */
import { formatBytes, formatDuration } from './format.js';
import { newSessionId } from './ids.js';
import { PieceStore } from './piece-store.js';
import { AudioRecorder } from './recorder.js';
import { SessionTracker } from './tracker.js';
import { UploadQueue } from './upload-queue.js';

const LOCK_PREFIX = 'resumable-recorder:';
const TIMESLICE_KEY = 'resumable-recorder:timeslice';

const els = {
  record: document.getElementById('record'),
  recordLabel: document.getElementById('record-label'),
  timer: document.getElementById('timer'),
  meter: document.getElementById('meter-fill'),
  status: document.getElementById('status'),
  statusText: document.getElementById('status-text'),
  recorded: document.getElementById('stat-recorded'),
  uploaded: document.getElementById('stat-uploaded'),
  pending: document.getElementById('stat-pending'),
  notice: document.getElementById('notice'),
  timeslice: document.getElementById('timeslice'),
  sessions: document.getElementById('sessions'),
  refresh: document.getElementById('refresh'),
};

const tracker = new SessionTracker();
let store = null;
let queue = null;
let recorder = null;
let current = null; // { id, nextIndex, saves, startedAt, releaseLock }
let timerHandle = 0;
let wakeLock = null;

// ----- small helpers ------------------------------------------------------

function storageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode or blocked storage. The setting just is not remembered.
  }
}

function showNotice(text, kind = 'info') {
  els.notice.textContent = text;
  els.notice.dataset.kind = kind;
  els.notice.hidden = !text;
}

function setLevel(level) {
  els.meter.style.transform = `scaleX(${level.toFixed(3)})`;
}

/** Sessions held by a recorder in another tab of this browser. */
async function sessionsActiveElsewhere() {
  if (!navigator.locks?.query) return new Set();
  try {
    const { held = [] } = await navigator.locks.query();
    return new Set(
      held.map((lock) => lock.name).filter((n) => n?.startsWith(LOCK_PREFIX)).map((n) => n.slice(LOCK_PREFIX.length)),
    );
  } catch {
    return new Set();
  }
}

function holdLock(sessionId) {
  if (!navigator.locks?.request) return () => {};
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  navigator.locks.request(LOCK_PREFIX + sessionId, () => held).catch(() => {});
  return release;
}

async function keepAwake(on) {
  try {
    if (on && navigator.wakeLock && !wakeLock) wakeLock = await navigator.wakeLock.request('screen');
    if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    wakeLock = null;
  }
}

// ----- rendering ----------------------------------------------------------

function render() {
  const s = tracker.summary();
  els.recorded.textContent = String(s.recorded);
  els.uploaded.textContent = String(s.uploaded);
  els.pending.textContent = String(s.pending);
  els.status.dataset.state = s.state;
  els.statusText.textContent = s.message;

  els.record.classList.toggle('is-recording', s.recording);
  els.record.setAttribute('aria-pressed', String(s.recording));
  els.recordLabel.textContent = s.recording ? 'Stop' : 'Record';
  els.timeslice.disabled = s.recording;

  document.title = s.recording
    ? 'Recording - Resumable Recorder'
    : s.safeToClose
      ? 'Resumable Recorder'
      : 'Uploading - Resumable Recorder';
}

function tickTimer() {
  if (current) els.timer.textContent = formatDuration(performance.now() - current.startedAt);
}

function sessionStatus(server, local) {
  if (server?.finished) return { label: 'Ready', kind: 'ok' };
  if (local) return { label: local.stopped ? 'Waiting to upload' : 'Recording', kind: 'pending' };
  if (server?.expected && server.missing.length) {
    return { label: `Missing pieces ${server.missing.slice(0, 8).join(', ')}`, kind: 'bad' };
  }
  return { label: 'Receiving', kind: 'pending' };
}

function renderSessions(serverSessions, localSessions, serverError) {
  const byId = new Map();
  for (const s of serverSessions) byId.set(s.session_id, { server: s, local: null, at: s.created_at * 1000 });
  for (const l of localSessions) {
    const entry = byId.get(l.id) ?? { server: null, local: null, at: l.createdAt };
    entry.local = l;
    byId.set(l.id, entry);
  }
  const entries = [...byId.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, 20);

  els.sessions.replaceChildren();
  if (serverError) {
    const li = document.createElement('li');
    li.className = 'session session-note';
    li.textContent = 'Could not reach the server. Showing sessions saved on this device.';
    els.sessions.append(li);
  }
  if (entries.length === 0) {
    const li = document.createElement('li');
    li.className = 'session session-note';
    li.textContent = 'No recordings yet.';
    els.sessions.append(li);
    return;
  }

  for (const [id, { server, local, at }] of entries) {
    const li = document.createElement('li');
    li.className = 'session';

    const head = document.createElement('div');
    head.className = 'session-head';
    const title = document.createElement('span');
    title.className = 'session-title';
    title.textContent = new Date(at).toLocaleString();
    const badge = document.createElement('span');
    const status = sessionStatus(server, local);
    badge.className = `badge badge-${status.kind}`;
    badge.textContent = status.label;
    head.append(title, badge);

    const meta = document.createElement('div');
    meta.className = 'session-meta';
    const parts = [];
    if (server) parts.push(`${server.pieces} ${server.pieces === 1 ? 'piece' : 'pieces'}`, formatBytes(server.bytes));
    if (local && !server) parts.push(`${local.piecesRecorded ?? 0} pieces on this device`);
    if (local?.interrupted) parts.push('cut off early, recovered');
    parts.push(id.slice(0, 8));
    meta.textContent = parts.join(' · ');

    li.append(head, meta);

    if (server?.finished) {
      const audioUrl = `/sessions/${encodeURIComponent(id)}/audio`;
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.src = audioUrl;
      const link = document.createElement('a');
      link.href = `${audioUrl}?download=1`;
      link.className = 'download';
      link.textContent = 'Download';
      const row = document.createElement('div');
      row.className = 'session-audio';
      row.append(audio, link);
      li.append(row);
    }
    els.sessions.append(li);
  }
}

async function refreshSessions() {
  let serverSessions = [];
  let serverError = false;
  try {
    const res = await fetch('/sessions?limit=20');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    serverSessions = (await res.json()).sessions;
  } catch {
    serverError = true;
  }
  const localSessions = store ? await store.listSessions().catch(() => []) : [];
  renderSessions(serverSessions, localSessions, serverError);
}

// ----- queue events -------------------------------------------------------

function handleQueueEvent(event) {
  switch (event.type) {
    case 'uploaded':
      tracker.pieceUploaded(event.sessionId, event.index);
      break;
    case 'failed':
      tracker.pieceFailed(event.sessionId, event.index);
      showNotice(`The server refused piece ${event.index} (${event.reason}). It is kept on this device.`, 'error');
      break;
    case 'finished':
      tracker.sessionFinished(event.sessionId);
      refreshSessions();
      break;
    case 'finish-failed': {
      tracker.sessionFailed(event.sessionId);
      const missing = event.detail?.missing;
      showNotice(
        missing?.length
          ? `The server is missing pieces ${missing.join(', ')} of a recording.`
          : `The server could not finish a recording (${event.detail?.error ?? event.status}).`,
        'error',
      );
      refreshSessions();
      break;
    }
    case 'retry':
      tracker.setRetrying(true);
      break;
    case 'error':
      console.error(event.error);
      break;
    default:
      break;
  }
  render();
}

// ----- recording ----------------------------------------------------------

function handlePiece(session, blob) {
  // The index is taken synchronously, in event order, before any await.
  const index = session.nextIndex;
  session.nextIndex += 1;
  tracker.pieceRecorded(session.id, index);
  render();

  const save = (async () => {
    const piece = {
      sessionId: session.id,
      index,
      data: await blob.arrayBuffer(),
      mimeType: blob.type || recorder?.mimeType || '',
    };
    try {
      await store.savePiece(piece);
    } catch (err) {
      // Local storage is full or blocked. Still upload from memory.
      showNotice(`Could not save a piece on this device (${err.message}). Uploading it directly.`, 'error');
    }
    queue.add(piece);
  })();
  session.saves.push(save);
}

async function handleStop(session) {
  clearInterval(timerHandle);
  keepAwake(false);
  session.releaseLock();
  await Promise.allSettled(session.saves);

  const pieceCount = session.nextIndex;
  if (pieceCount === 0) {
    await store.deleteSession(session.id).catch(() => {});
    tracker.discard(session.id);
    showNotice('Nothing was recorded.', 'info');
  } else {
    await store.updateSession(session.id, { stopped: true, pieceCount }).catch(() => {});
    tracker.recordingStopped(session.id);
    queue.finish(session.id, pieceCount);
  }
  recorder = null;
  current = null;
  els.record.disabled = false;
  render();
  refreshSessions();
}

async function startRecording() {
  els.record.disabled = true;
  showNotice('');
  const timesliceMs = Number(els.timeslice.value) * 1000;
  const session = { id: newSessionId(), nextIndex: 0, saves: [], startedAt: 0, releaseLock: () => {} };

  await store.putSession({
    id: session.id,
    createdAt: Date.now(),
    mimeType: '',
    timesliceMs,
    piecesRecorded: 0,
    stopped: false,
  });

  recorder = new AudioRecorder({
    timesliceMs,
    onPiece: (blob) => handlePiece(session, blob),
    onStop: () => handleStop(session),
    onLevel: setLevel,
    onError: (err) => showNotice(`Recorder error: ${err?.message ?? err}`, 'error'),
  });

  try {
    await recorder.start();
  } catch (err) {
    recorder = null;
    await store.deleteSession(session.id).catch(() => {});
    els.record.disabled = false;
    showNotice(
      err?.name === 'NotAllowedError'
        ? 'Microphone access was denied. Allow it in the browser settings and try again.'
        : `Could not start recording: ${err?.message ?? err}`,
      'error',
    );
    return;
  }

  await store.updateSession(session.id, { mimeType: recorder.mimeType }).catch(() => {});
  session.startedAt = performance.now();
  session.releaseLock = holdLock(session.id);
  current = session;
  tracker.recordingStarted(session.id);
  timerHandle = setInterval(tickTimer, 250);
  tickTimer();
  keepAwake(true);
  els.record.disabled = false;
  render();
}

function stopRecording() {
  els.record.disabled = true;
  recorder?.stop();
}

// ----- start up -----------------------------------------------------------

function initTimeslice() {
  const fromQuery = new URLSearchParams(location.search).get('timeslice');
  const wanted = fromQuery ?? storageGet(TIMESLICE_KEY);
  if (wanted && !Array.from(els.timeslice.options).some((o) => o.value === wanted) && Number(wanted) > 0) {
    els.timeslice.add(new Option(`${wanted} s`, wanted));
  }
  if (wanted && Number(wanted) > 0) els.timeslice.value = wanted;
  els.timeslice.addEventListener('change', () => storageSet(TIMESLICE_KEY, els.timeslice.value));
}

async function init() {
  initTimeslice();
  render();

  // The button starts disabled in the HTML and is enabled once storage is open.
  const canRecord = AudioRecorder.isSupported();
  if (!canRecord) {
    showNotice('This browser does not support MediaRecorder, so it cannot record here.', 'error');
  }

  try {
    store = await PieceStore.open();
  } catch (err) {
    showNotice(`Local storage (IndexedDB) is not available, so recording is turned off: ${err.message}`, 'error');
    refreshSessions();
    return;
  }

  // Ask the browser not to evict our storage under pressure. Best effort.
  navigator.storage?.persist?.().catch(() => {});

  queue = new UploadQueue({ store, onEvent: handleQueueEvent });
  tracker.setOnline(navigator.onLine);
  window.addEventListener('online', () => {
    tracker.setOnline(true);
    queue.wake();
    render();
  });
  window.addEventListener('offline', () => {
    tracker.setOnline(false);
    render();
  });
  window.addEventListener('beforeunload', (event) => {
    if (!tracker.summary().safeToClose) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  // When the tab is hidden (lid closing, switching apps) save what we have
  // right now instead of waiting for the end of the timeslice.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') recorder?.flush();
  });

  els.record.addEventListener('click', () => (recorder ? stopRecording() : startRecording()));
  els.refresh.addEventListener('click', refreshSessions);
  els.record.disabled = !canRecord;

  const elsewhere = await sessionsActiveElsewhere();
  const resumed = await queue.resume({ isActive: (id) => elsewhere.has(id) });
  for (const piece of resumed.pieces) tracker.pieceRestored(piece.sessionId, piece.index);
  for (const id of resumed.finishing) tracker.finishQueued(id);
  if (resumed.pieces.length > 0 || resumed.finishing.length > 0) {
    const n = resumed.pieces.length;
    showNotice(
      n > 0
        ? `Found ${n} unsent ${n === 1 ? 'piece' : 'pieces'} from an earlier visit. Uploading now.`
        : 'Finishing a recording from an earlier visit.',
      'info',
    );
  }
  render();
  refreshSessions();
}

init();
