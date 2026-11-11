/**
 * Upload queue for recorded pieces.
 *
 * Every piece is already in local storage before it reaches this queue, so
 * the queue never holds the only copy of anything. It uploads pieces one at
 * a time, in (session, index) order, retries transient failures with
 * backoff, and deletes a piece from local storage only after the server has
 * confirmed it. When a stopped session has no pieces left in the queue, the
 * queue asks the server to assemble it.
 *
 * Everything with side effects is injected (store, fetch, sleep, random), so
 * the logic runs under Node's test runner with fakes.
 *
 * The store must provide:
 *   listSessions()                 -> [{ id, createdAt, stopped, pieceCount, piecesRecorded }]
 *   listPieces()                   -> [{ sessionId, index, data, mimeType }]
 *   deletePiece(sessionId, index)
 *   updateSession(id, patch)
 *   deleteSession(id)              also removes any pieces left for that session
 */
import { backoffDelay } from './backoff.js';
import { uploadContentType } from './mime.js';

/** Statuses worth retrying. Everything else in 4xx is a permanent answer. */
export function isRetryable(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function pieceKey(sessionId, index) {
  return `${sessionId}:${index}`;
}

/** setTimeout-based sleep that ends early when `signal` aborts. */
export function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export class UploadQueue {
  constructor({
    store,
    fetch: fetchFn = globalThis.fetch?.bind(globalThis),
    baseUrl = '',
    sleep = defaultSleep,
    backoff = {},
    random = Math.random,
    maxAttempts = Infinity,
    onEvent = () => {},
  }) {
    this.store = store;
    this.fetch = fetchFn;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.sleep = sleep;
    this.backoff = backoff;
    this.random = random;
    this.maxAttempts = maxAttempts;
    this.onEvent = onEvent;

    this.jobs = []; // waiting jobs, in upload order
    this.current = null; // the job being uploaded or waiting to retry
    this.seen = new Set(); // piece keys queued, in flight or done on this page
    this.finishQueued = new Set(); // session ids with a finish job
    this.running = false;
    this.wakeController = null;
    this.idleWaiters = [];
  }

  /** Number of jobs not yet done, including the one in flight. */
  get size() {
    return this.jobs.length + (this.current ? 1 : 0);
  }

  /**
   * Queue a piece. Returns false if this piece is already queued, in flight
   * or uploaded, so recording code and resume code can both call it safely.
   */
  add(piece) {
    const key = pieceKey(piece.sessionId, piece.index);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.insert({ kind: 'piece', key, sessionId: piece.sessionId, index: piece.index, piece, attempts: 0 });
    this.start();
    return true;
  }

  /** Queue the finish call for a session. It runs after that session's queued pieces. */
  finish(sessionId, pieceCount) {
    if (this.finishQueued.has(sessionId)) return false;
    this.finishQueued.add(sessionId);
    this.jobs.push({ kind: 'finish', sessionId, pieceCount, attempts: 0 });
    this.start();
    return true;
  }

  /**
   * Pick up whatever earlier page loads left behind: unsent pieces, and
   * sessions that were stopped (or cut off) but never finished.
   *
   * `isActive(sessionId)` says whether some live recorder still owns a
   * session (for example another tab). A session that is not stopped and
   * not active was cut off by a closed tab or a crash; it is finished with
   * the pieces that made it to local storage.
   */
  async resume({ isActive = () => false } = {}) {
    const [sessions, pieces] = await Promise.all([this.store.listSessions(), this.store.listPieces()]);
    const ordered = [...sessions].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    const rank = new Map(ordered.map((s, i) => [s.id, i]));
    const sortedPieces = [...pieces].sort(
      (a, b) =>
        (rank.get(a.sessionId) ?? Infinity) - (rank.get(b.sessionId) ?? Infinity) ||
        String(a.sessionId).localeCompare(String(b.sessionId)) ||
        a.index - b.index,
    );

    const resumed = { pieces: [], finishing: [], interrupted: [], dropped: [] };
    for (const piece of sortedPieces) {
      if (isActive(piece.sessionId)) continue;
      if (this.add(piece)) resumed.pieces.push(piece);
    }
    for (const session of ordered) {
      if (isActive(session.id)) continue;
      let { stopped, pieceCount } = session;
      if (!stopped) {
        pieceCount = session.piecesRecorded ?? 0;
        if (pieceCount === 0) {
          await this.store.deleteSession(session.id);
          resumed.dropped.push(session.id);
          continue;
        }
        await this.store.updateSession(session.id, { stopped: true, interrupted: true, pieceCount });
        resumed.interrupted.push(session.id);
      }
      if (this.finish(session.id, pieceCount)) resumed.finishing.push(session.id);
    }
    return resumed;
  }

  /** Skip the current backoff wait, for example when the browser comes back online. */
  wake() {
    this.wakeController?.abort();
  }

  /** Resolves when nothing is left to do. */
  idle() {
    if (!this.running && this.jobs.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  // ----- internals ------------------------------------------------------

  /** Keep pieces of one session in index order and ahead of its finish job. */
  insert(job) {
    const pos = this.jobs.findIndex(
      (j) => j.sessionId === job.sessionId && (j.kind === 'finish' || j.index > job.index),
    );
    if (pos === -1) this.jobs.push(job);
    else this.jobs.splice(pos, 0, job);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.run().catch((err) => this.onEvent({ type: 'error', error: err }));
  }

  async run() {
    try {
      while (this.jobs.length > 0) {
        const job = this.jobs.shift();
        this.current = job;
        for (;;) {
          const outcome = await this.attempt(job);
          if (outcome !== 'retry') break;
          job.attempts += 1;
          if (job.attempts >= this.maxAttempts) {
            this.giveUp(job);
            break;
          }
          const delay = backoffDelay(job.attempts, { ...this.backoff, random: this.random });
          this.onEvent({ type: 'retry', job: describe(job), attempts: job.attempts, delay });
          this.wakeController = new AbortController();
          await this.sleep(delay, this.wakeController.signal);
          this.wakeController = null;
        }
        this.current = null;
      }
    } finally {
      this.current = null;
      this.running = false;
      const waiters = this.idleWaiters.splice(0);
      for (const resolve of waiters) resolve();
    }
  }

  giveUp(job) {
    if (job.kind === 'piece') {
      this.onEvent({ type: 'failed', sessionId: job.sessionId, index: job.index, status: null, reason: 'gave_up' });
    } else {
      this.finishQueued.delete(job.sessionId);
      this.onEvent({ type: 'finish-failed', sessionId: job.sessionId, status: null, detail: { error: 'gave_up' } });
    }
  }

  async attempt(job) {
    return job.kind === 'piece' ? this.uploadPiece(job) : this.finishSession(job);
  }

  async uploadPiece(job) {
    const { sessionId, index, piece } = job;
    const url = `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/pieces/${index}`;
    let response;
    try {
      response = await this.fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': uploadContentType(piece.mimeType) },
        body: piece.data,
      });
    } catch (error) {
      this.onEvent({ type: 'network-error', job: describe(job), error });
      return 'retry';
    }

    if (response.ok) {
      // Confirmed by the server: 201 for new bytes, 200 if it already had them.
      try {
        await this.store.deletePiece(sessionId, index);
      } catch (error) {
        // The upload stands. Worst case the piece is re-sent later and the server answers 200.
        this.onEvent({ type: 'error', error });
      }
      this.onEvent({ type: 'uploaded', sessionId, index, status: response.status });
      return 'done';
    }
    if (isRetryable(response.status)) {
      this.onEvent({ type: 'server-error', job: describe(job), status: response.status });
      return 'retry';
    }
    const body = await readJson(response);
    this.onEvent({
      type: 'failed',
      sessionId,
      index,
      status: response.status,
      reason: body?.detail?.error ?? `http_${response.status}`,
    });
    return 'failed';
  }

  async finishSession(job) {
    const { sessionId, pieceCount } = job;
    const url = `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}/finish`;
    let response;
    try {
      response = await this.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expected_pieces: pieceCount }),
      });
    } catch (error) {
      this.onEvent({ type: 'network-error', job: describe(job), error });
      return 'retry';
    }

    const body = await readJson(response);
    if (response.ok) {
      try {
        await this.store.deleteSession(sessionId);
      } catch (error) {
        this.onEvent({ type: 'error', error });
      }
      this.onEvent({ type: 'finished', sessionId, result: body });
      return 'done';
    }
    if (isRetryable(response.status)) {
      this.onEvent({ type: 'server-error', job: describe(job), status: response.status });
      return 'retry';
    }
    this.finishQueued.delete(sessionId);
    this.onEvent({ type: 'finish-failed', sessionId, status: response.status, detail: body?.detail ?? null });
    return 'failed';
  }
}

function describe(job) {
  return job.kind === 'piece'
    ? { kind: 'piece', sessionId: job.sessionId, index: job.index }
    : { kind: 'finish', sessionId: job.sessionId };
}
