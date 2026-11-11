/**
 * Bookkeeping for what the page shows: how many pieces were recorded,
 * uploaded and are still pending, and whether it is safe to close the tab.
 *
 * It is a plain state machine fed by recorder and upload-queue events. Each
 * piece is tracked by (session, index) in sets, so a repeated event never
 * counts twice.
 *
 * "Safe to close" means: not recording, every piece uploaded, and every
 * stopped session assembled by the server. Closing earlier does not lose
 * audio (it is in local storage and resumes on the next visit), but the
 * recording is not on the server yet.
 */
export class SessionTracker {
  constructor() {
    this.sessions = new Map();
    this.recordingSessionId = null;
    this.online = true;
    this.retrying = false;
  }

  session(id) {
    let s = this.sessions.get(id);
    if (!s) {
      s = {
        recorded: new Set(),
        uploaded: new Set(),
        failed: new Set(),
        restored: new Set(),
        finishing: false,
        finished: false,
        finishFailed: false,
      };
      this.sessions.set(id, s);
    }
    return s;
  }

  recordingStarted(id) {
    this.session(id);
    this.recordingSessionId = id;
  }

  recordingStopped(id) {
    if (this.recordingSessionId === id) this.recordingSessionId = null;
    this.finishQueued(id);
  }

  /** A recording that produced no audio at all. Forget it. */
  discard(id) {
    if (this.recordingSessionId === id) this.recordingSessionId = null;
    this.sessions.delete(id);
  }

  pieceRecorded(id, index) {
    this.session(id).recorded.add(index);
  }

  /** A piece from an earlier page load, found in local storage. */
  pieceRestored(id, index) {
    const s = this.session(id);
    s.recorded.add(index);
    s.restored.add(index);
  }

  pieceUploaded(id, index) {
    const s = this.session(id);
    s.recorded.add(index);
    s.failed.delete(index);
    s.uploaded.add(index);
    this.retrying = false;
  }

  pieceFailed(id, index) {
    const s = this.session(id);
    s.recorded.add(index);
    if (!s.uploaded.has(index)) s.failed.add(index);
  }

  finishQueued(id) {
    const s = this.session(id);
    if (!s.finished) {
      s.finishing = true;
      s.finishFailed = false;
    }
  }

  sessionFinished(id) {
    const s = this.session(id);
    s.finishing = false;
    s.finished = true;
    s.finishFailed = false;
    this.retrying = false;
  }

  sessionFailed(id) {
    const s = this.session(id);
    s.finishing = false;
    s.finishFailed = true;
  }

  setOnline(online) {
    this.online = Boolean(online);
  }

  setRetrying(retrying) {
    this.retrying = Boolean(retrying);
  }

  summary() {
    let recorded = 0;
    let uploaded = 0;
    let failed = 0;
    let restored = 0;
    let finishing = 0;
    let finishFailed = 0;
    for (const s of this.sessions.values()) {
      recorded += s.recorded.size;
      uploaded += s.uploaded.size;
      failed += s.failed.size;
      restored += s.restored.size;
      if (s.finishing && !s.finished) finishing += 1;
      if (s.finishFailed) finishFailed += 1;
    }
    const pending = recorded - uploaded - failed;
    const recording = this.recordingSessionId !== null;
    const safeToClose = !recording && pending === 0 && finishing === 0 && failed === 0 && finishFailed === 0;
    return {
      recording,
      recorded,
      uploaded,
      pending,
      failed,
      restored,
      finishing,
      finishFailed,
      safeToClose,
      ...describeState({
        recording,
        pending,
        finishing,
        failed,
        finishFailed,
        online: this.online,
        retrying: this.retrying,
        anything: this.sessions.size > 0,
      }),
    };
  }
}

/** Turn counts into one state name and a sentence for the status line. */
export function describeState({ recording, pending, finishing, failed, finishFailed, online, retrying, anything }) {
  const waiting = pending > 0 || finishing > 0;
  if (recording) {
    if (!online) return { state: 'recording', message: 'Recording. Offline, so pieces are kept on this device for now.' };
    return { state: 'recording', message: 'Recording. Pieces are saved on this device and uploaded as you go.' };
  }
  if (failed > 0 || finishFailed > 0) {
    return { state: 'attention', message: 'Some pieces were refused by the server. See the session list.' };
  }
  if (waiting && !online) {
    return { state: 'offline', message: 'Offline. Your recording is saved on this device and will upload when you reconnect.' };
  }
  if (waiting && retrying) {
    return { state: 'retrying', message: 'Server not reachable. Retrying. Your recording is saved on this device.' };
  }
  if (pending > 0) {
    return { state: 'uploading', message: `Uploading ${pending} ${pending === 1 ? 'piece' : 'pieces'}. Keep this tab open.` };
  }
  if (finishing > 0) {
    return { state: 'uploading', message: 'Assembling the recording on the server.' };
  }
  if (anything) return { state: 'safe', message: 'Everything is uploaded. Safe to close this tab.' };
  return { state: 'idle', message: 'Ready to record.' };
}
