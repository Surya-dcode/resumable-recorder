/**
 * Test doubles for the upload queue: a manual clock, an in-memory store,
 * and a scripted fetch.
 */

/** A clock whose sleeps only end when the test calls advance(). */
export class FakeClock {
  constructor() {
    this.now = 0;
    this.timers = [];
    this.sleeps = []; // every requested delay, in order
  }

  sleep = (ms, signal) => {
    this.sleeps.push(ms);
    return new Promise((resolve) => {
      const timer = { at: this.now + ms, resolve };
      this.timers.push(timer);
      signal?.addEventListener('abort', () => {
        this.timers = this.timers.filter((t) => t !== timer);
        resolve();
      });
    });
  };

  get pending() {
    return this.timers.length;
  }

  async advance(ms) {
    this.now += ms;
    const due = this.timers.filter((t) => t.at <= this.now);
    this.timers = this.timers.filter((t) => t.at > this.now);
    for (const t of due) t.resolve();
    await settle();
  }
}

/** Let queued promise callbacks run. */
export async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** In-memory version of PieceStore with the same method names. */
export class MemoryStore {
  constructor({ sessions = [], pieces = [] } = {}) {
    this.sessions = new Map(sessions.map((s) => [s.id, { ...s }]));
    this.pieces = new Map(pieces.map((p) => [`${p.sessionId}:${p.index}`, { ...p }]));
    this.deleted = [];
  }

  async listSessions() {
    return [...this.sessions.values()].map((s) => ({ ...s }));
  }

  async listPieces() {
    return [...this.pieces.values()].map((p) => ({ ...p }));
  }

  async updateSession(id, patch) {
    const s = this.sessions.get(id);
    if (s) this.sessions.set(id, { ...s, ...patch });
  }

  async deletePiece(sessionId, index) {
    this.deleted.push(`${sessionId}:${index}`);
    this.pieces.delete(`${sessionId}:${index}`);
  }

  async deleteSession(id) {
    this.sessions.delete(id);
    for (const key of [...this.pieces.keys()]) if (key.startsWith(`${id}:`)) this.pieces.delete(key);
  }
}

function response(status, body = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  };
}

/**
 * fetch double. `script(call)` decides each answer: return a status number,
 * { status, body }, or throw to simulate a network failure. Every call is
 * recorded as { method, url, path, body }.
 */
export function fakeFetch(script = () => 201) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const call = { method: init.method ?? 'GET', url, path: new URL(url, 'http://test').pathname, body: init.body };
    calls.push(call);
    const answer = await script(call, calls);
    if (typeof answer === 'number') return response(answer);
    return response(answer.status, answer.body);
  };
  fn.calls = calls;
  return fn;
}

export function piece(sessionId, index, text = `${sessionId}-${index}`) {
  return { sessionId, index, data: new TextEncoder().encode(text).buffer, mimeType: 'audio/webm;codecs=opus' };
}
