import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isRetryable, UploadQueue } from '../../src/resumable_recorder/static/js/upload-queue.js';
import { FakeClock, fakeFetch, MemoryStore, piece, settle } from './fakes.js';

function makeQueue({ store = new MemoryStore(), fetch = fakeFetch(), clock = new FakeClock(), ...rest } = {}) {
  const events = [];
  const queue = new UploadQueue({
    store,
    fetch,
    sleep: clock.sleep,
    random: () => 1, // no jitter, so delays are exact
    backoff: { baseMs: 1000, maxMs: 8000 },
    onEvent: (e) => events.push(e),
    ...rest,
  });
  return { queue, store, fetch, clock, events };
}

const uploads = (fetch) => fetch.calls.filter((c) => c.method === 'PUT').map((c) => c.path);

describe('UploadQueue: uploading', () => {
  it('uploads pieces in order and deletes each one only after the server confirms', async () => {
    const store = new MemoryStore({ pieces: [piece('s1', 0), piece('s1', 1)] });
    const deletedWhenCalled = [];
    const fetch = fakeFetch(() => {
      deletedWhenCalled.push([...store.deleted]);
      return 201;
    });
    const { queue } = makeQueue({ store, fetch });

    queue.add(piece('s1', 0));
    queue.add(piece('s1', 1));
    await queue.idle();

    assert.deepEqual(uploads(fetch), ['/sessions/s1/pieces/0', '/sessions/s1/pieces/1']);
    // Piece 0 was still in the store while it was being uploaded.
    assert.deepEqual(deletedWhenCalled[0], []);
    assert.deepEqual(store.deleted, ['s1:0', 's1:1']);
  });

  it('sends the piece mime type as Content-Type', async () => {
    let headers;
    const fetch = async (url, init) => {
      headers = init.headers;
      return { status: 201, ok: true, json: async () => ({}) };
    };
    const { queue } = makeQueue({ fetch });
    queue.add({ ...piece('s1', 0), mimeType: 'audio/mp4' });
    await queue.idle();
    assert.equal(headers['Content-Type'], 'audio/mp4');
  });

  it('treats 200 (server already had the bytes) as confirmed', async () => {
    const store = new MemoryStore({ pieces: [piece('s1', 0)] });
    const { queue, events } = makeQueue({ store, fetch: fakeFetch(() => 200) });
    queue.add(piece('s1', 0));
    await queue.idle();
    assert.equal(store.pieces.size, 0);
    assert.deepEqual(events.filter((e) => e.type === 'uploaded').map((e) => e.status), [200]);
  });

  it('url-encodes the session id', async () => {
    const { queue, fetch } = makeQueue();
    queue.add(piece('a b', 0));
    await queue.idle();
    assert.equal(fetch.calls[0].url, '/sessions/a%20b/pieces/0');
  });
});

describe('UploadQueue: retry with backoff', () => {
  it('retries network errors with exponential backoff, then succeeds', async () => {
    let failures = 3;
    const fetch = fakeFetch(() => {
      if (failures > 0) {
        failures -= 1;
        throw new TypeError('Failed to fetch');
      }
      return 201;
    });
    const store = new MemoryStore({ pieces: [piece('s1', 0)] });
    const { queue, clock, events } = makeQueue({ store, fetch });

    queue.add(piece('s1', 0));
    await settle();
    assert.equal(fetch.calls.length, 1);
    assert.deepEqual(clock.sleeps, [1000]);

    await clock.advance(999);
    assert.equal(fetch.calls.length, 1, 'does not retry before the delay is over');
    await clock.advance(1);
    assert.equal(fetch.calls.length, 2);
    assert.deepEqual(clock.sleeps, [1000, 2000]);

    await clock.advance(2000);
    assert.deepEqual(clock.sleeps, [1000, 2000, 4000]);
    await clock.advance(4000);
    await queue.idle();

    assert.equal(fetch.calls.length, 4);
    assert.equal(store.pieces.size, 0);
    assert.deepEqual(events.filter((e) => e.type === 'retry').map((e) => e.delay), [1000, 2000, 4000]);
  });

  it('caps the delay at maxMs', async () => {
    let failures = 6;
    const fetch = fakeFetch(() => (failures-- > 0 ? 503 : 201));
    const { queue, clock } = makeQueue({ fetch });
    queue.add(piece('s1', 0));
    await settle();
    for (let i = 0; i < 6; i += 1) await clock.advance(10_000);
    await queue.idle();
    assert.deepEqual(clock.sleeps, [1000, 2000, 4000, 8000, 8000, 8000]);
  });

  it('retries 5xx, 408 and 429 but not other 4xx', () => {
    for (const s of [408, 429, 500, 502, 503, 504]) assert.equal(isRetryable(s), true, String(s));
    for (const s of [400, 404, 409, 413, 415, 422]) assert.equal(isRetryable(s), false, String(s));
  });

  it('gives up on a 409 conflict and keeps the piece in local storage', async () => {
    const store = new MemoryStore({ pieces: [piece('s1', 0), piece('s1', 1)] });
    const fetch = fakeFetch((call) =>
      call.path.endsWith('/0') ? { status: 409, body: { detail: { error: 'piece_conflict' } } } : 201,
    );
    const { queue, events, clock } = makeQueue({ store, fetch });
    queue.add(piece('s1', 0));
    queue.add(piece('s1', 1));
    await queue.idle();

    assert.equal(clock.sleeps.length, 0, 'no retry for a permanent answer');
    assert.ok(store.pieces.has('s1:0'));
    assert.ok(!store.pieces.has('s1:1'), 'later pieces still go through');
    const failed = events.find((e) => e.type === 'failed');
    assert.equal(failed.index, 0);
    assert.equal(failed.reason, 'piece_conflict');
  });

  it('wake() cuts a backoff wait short', async () => {
    let failures = 1;
    const fetch = fakeFetch(() => (failures-- > 0 ? 503 : 201));
    const { queue, clock } = makeQueue({ fetch, backoff: { baseMs: 60_000, maxMs: 60_000 } });
    queue.add(piece('s1', 0));
    await settle();
    assert.equal(clock.pending, 1);
    queue.wake();
    await queue.idle();
    assert.equal(fetch.calls.length, 2);
    assert.equal(clock.now, 0, 'no time had to pass');
  });

  it('stops after maxAttempts when one is set', async () => {
    const { queue, clock, events } = makeQueue({ fetch: fakeFetch(() => 500), maxAttempts: 3 });
    queue.add(piece('s1', 0));
    await settle();
    for (let i = 0; i < 5; i += 1) await clock.advance(10_000);
    await queue.idle();
    assert.equal(events.filter((e) => e.type === 'failed' && e.reason === 'gave_up').length, 1);
  });
});

describe('UploadQueue: dedupe', () => {
  it('ignores a piece that is already queued, in flight or uploaded', async () => {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const fetch = fakeFetch(async () => {
      await gate;
      return 201;
    });
    const { queue } = makeQueue({ fetch });

    assert.equal(queue.add(piece('s1', 0)), true);
    assert.equal(queue.add(piece('s1', 1)), true);
    assert.equal(queue.add(piece('s1', 0)), false, 'in flight');
    assert.equal(queue.add(piece('s1', 1)), false, 'queued');
    release();
    await queue.idle();
    assert.equal(queue.add(piece('s1', 0)), false, 'already uploaded');
    await queue.idle();
    assert.deepEqual(uploads(fetch), ['/sessions/s1/pieces/0', '/sessions/s1/pieces/1']);
  });

  it('queues the finish call for a session only once', async () => {
    const { queue, fetch } = makeQueue({ fetch: fakeFetch(() => 200) });
    assert.equal(queue.finish('s1', 2), true);
    assert.equal(queue.finish('s1', 2), false);
    await queue.idle();
    assert.equal(fetch.calls.filter((c) => c.method === 'POST').length, 1);
  });
});

describe('UploadQueue: finish', () => {
  it('finishes a session after its pieces and removes it from local storage', async () => {
    const store = new MemoryStore({ sessions: [{ id: 's1', createdAt: 1, stopped: true, pieceCount: 2 }] });
    const fetch = fakeFetch((call) => (call.method === 'POST' ? { status: 200, body: { file: 'recording.webm' } } : 201));
    const { queue, events } = makeQueue({ store, fetch });

    queue.add(piece('s1', 0));
    queue.finish('s1', 2);
    queue.add(piece('s1', 1)); // arrives after finish was queued, still goes first
    await queue.idle();

    assert.deepEqual(
      fetch.calls.map((c) => `${c.method} ${c.path}`),
      ['PUT /sessions/s1/pieces/0', 'PUT /sessions/s1/pieces/1', 'POST /sessions/s1/finish'],
    );
    assert.deepEqual(JSON.parse(fetch.calls[2].body), { expected_pieces: 2 });
    assert.equal(store.sessions.size, 0);
    assert.equal(events.find((e) => e.type === 'finished').result.file, 'recording.webm');
  });

  it('reports missing pieces when the server refuses to finish', async () => {
    const fetch = fakeFetch(() => ({ status: 409, body: { detail: { error: 'missing_pieces', missing: [3, 4] } } }));
    const { queue, events } = makeQueue({ fetch });
    queue.finish('s1', 5);
    await queue.idle();
    const failed = events.find((e) => e.type === 'finish-failed');
    assert.deepEqual(failed.detail.missing, [3, 4]);
  });

  it('retries finish on a server error', async () => {
    let failures = 1;
    const fetch = fakeFetch(() => (failures-- > 0 ? 502 : 200));
    const { queue, clock } = makeQueue({ fetch });
    queue.finish('s1', 1);
    await settle();
    await clock.advance(1000);
    await queue.idle();
    assert.equal(fetch.calls.length, 2);
  });
});

describe('UploadQueue: resume', () => {
  it('uploads leftovers ordered by session age, then index, and finishes stopped sessions', async () => {
    const store = new MemoryStore({
      sessions: [
        { id: 'newer', createdAt: 200, stopped: true, pieceCount: 3 },
        { id: 'older', createdAt: 100, stopped: true, pieceCount: 2 },
      ],
      // Stored in a scrambled order, as getAll() could return them.
      pieces: [piece('newer', 2), piece('older', 1), piece('newer', 0), piece('older', 0)],
    });
    const fetch = fakeFetch((call) => (call.method === 'POST' ? 200 : 201));
    const { queue } = makeQueue({ store, fetch });

    const resumed = await queue.resume();
    await queue.idle();

    assert.equal(resumed.pieces.length, 4);
    assert.deepEqual(
      fetch.calls.map((c) => `${c.method} ${c.path}`),
      [
        'PUT /sessions/older/pieces/0',
        'PUT /sessions/older/pieces/1',
        'PUT /sessions/newer/pieces/0',
        'PUT /sessions/newer/pieces/2',
        'POST /sessions/older/finish',
        'POST /sessions/newer/finish',
      ],
    );
    assert.equal(store.pieces.size, 0);
    assert.equal(store.sessions.size, 0);
  });

  it('finishes a session cut off by a closed tab using the pieces it saved', async () => {
    const store = new MemoryStore({
      sessions: [{ id: 'cut', createdAt: 1, stopped: false, piecesRecorded: 3 }],
      pieces: [piece('cut', 2)], // 0 and 1 were uploaded before the tab closed
    });
    const fetch = fakeFetch((call) => (call.method === 'POST' ? 200 : 201));
    const { queue } = makeQueue({ store, fetch });

    const resumed = await queue.resume();
    assert.deepEqual(resumed.interrupted, ['cut']);
    assert.equal(store.sessions.get('cut').interrupted, true);
    await queue.idle();
    const post = fetch.calls.find((c) => c.method === 'POST');
    assert.deepEqual(JSON.parse(post.body), { expected_pieces: 3 });
  });

  it('drops a cut-off session that never saved a piece', async () => {
    const store = new MemoryStore({ sessions: [{ id: 'empty', createdAt: 1, stopped: false, piecesRecorded: 0 }] });
    const { queue, fetch } = makeQueue({ store });
    const resumed = await queue.resume();
    await queue.idle();
    assert.deepEqual(resumed.dropped, ['empty']);
    assert.equal(fetch.calls.length, 0);
    assert.equal(store.sessions.size, 0);
  });

  it('leaves sessions that another tab is still recording alone', async () => {
    const store = new MemoryStore({
      sessions: [{ id: 'live', createdAt: 1, stopped: false, piecesRecorded: 2 }],
      pieces: [piece('live', 1)],
    });
    const { queue, fetch } = makeQueue({ store });
    await queue.resume({ isActive: (id) => id === 'live' });
    await queue.idle();
    assert.equal(fetch.calls.length, 0);
    assert.equal(store.sessions.get('live').stopped, false);
  });

  it('does not upload a piece twice when resume overlaps with live recording', async () => {
    const store = new MemoryStore({ pieces: [piece('s1', 0)] });
    const { queue, fetch } = makeQueue({ store });
    queue.add(piece('s1', 0));
    await queue.resume();
    await queue.idle();
    assert.equal(uploads(fetch).length, 1);
  });

  it('keeps everything in local storage while offline, and sends it once back online', async () => {
    let online = false;
    const fetch = fakeFetch(() => {
      if (!online) throw new TypeError('offline');
      return 201;
    });
    const store = new MemoryStore({ pieces: [piece('s1', 0), piece('s1', 1)] });
    const { queue, clock } = makeQueue({ store, fetch });
    await queue.resume();
    await settle();
    await clock.advance(1000);
    await clock.advance(2000);
    assert.equal(store.pieces.size, 2, 'nothing is deleted while uploads fail');

    online = true;
    queue.wake();
    await queue.idle();
    assert.equal(store.pieces.size, 0);
  });
});
