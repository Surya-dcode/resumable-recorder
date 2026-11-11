import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { describeState, SessionTracker } from '../../src/resumable_recorder/static/js/tracker.js';

describe('SessionTracker: pending bookkeeping', () => {
  it('counts recorded, uploaded and pending pieces', () => {
    const t = new SessionTracker();
    t.recordingStarted('s1');
    t.pieceRecorded('s1', 0);
    t.pieceRecorded('s1', 1);
    t.pieceRecorded('s1', 2);
    t.pieceUploaded('s1', 0);
    const s = t.summary();
    assert.equal(s.recorded, 3);
    assert.equal(s.uploaded, 1);
    assert.equal(s.pending, 2);
  });

  it('does not double count repeated events', () => {
    const t = new SessionTracker();
    t.pieceRecorded('s1', 0);
    t.pieceRecorded('s1', 0);
    t.pieceUploaded('s1', 0);
    t.pieceUploaded('s1', 0);
    assert.deepEqual([t.summary().recorded, t.summary().uploaded, t.summary().pending], [1, 1, 0]);
  });

  it('keeps sessions separate', () => {
    const t = new SessionTracker();
    t.pieceRecorded('a', 0);
    t.pieceRecorded('b', 0);
    t.pieceUploaded('a', 0);
    assert.equal(t.summary().pending, 1);
  });

  it('counts restored pieces from an earlier visit as pending', () => {
    const t = new SessionTracker();
    t.pieceRestored('old', 4);
    t.pieceRestored('old', 5);
    const s = t.summary();
    assert.equal(s.restored, 2);
    assert.equal(s.pending, 2);
    assert.equal(s.safeToClose, false);
  });

  it('an upload confirmation for an unknown piece still balances', () => {
    const t = new SessionTracker();
    t.pieceUploaded('x', 7);
    const s = t.summary();
    assert.equal(s.recorded, 1);
    assert.equal(s.pending, 0);
  });

  it('a failed piece is not pending, and an upload later clears the failure', () => {
    const t = new SessionTracker();
    t.pieceRecorded('s1', 0);
    t.pieceFailed('s1', 0);
    assert.equal(t.summary().pending, 0);
    assert.equal(t.summary().failed, 1);
    t.pieceUploaded('s1', 0);
    assert.equal(t.summary().failed, 0);
  });

  it('discard forgets an empty recording', () => {
    const t = new SessionTracker();
    t.recordingStarted('s1');
    t.discard('s1');
    const s = t.summary();
    assert.equal(s.recording, false);
    assert.equal(s.state, 'idle');
  });
});

describe('SessionTracker: safe to close', () => {
  it('walks from idle to recording to uploading to safe', () => {
    const t = new SessionTracker();
    assert.equal(t.summary().state, 'idle');

    t.recordingStarted('s1');
    t.pieceRecorded('s1', 0);
    t.pieceUploaded('s1', 0);
    assert.equal(t.summary().state, 'recording');
    assert.equal(t.summary().safeToClose, false, 'never safe while recording');

    t.pieceRecorded('s1', 1);
    t.recordingStopped('s1');
    assert.equal(t.summary().state, 'uploading');
    assert.equal(t.summary().safeToClose, false);

    t.pieceUploaded('s1', 1);
    assert.equal(t.summary().state, 'uploading', 'still waiting for the server to assemble');
    assert.equal(t.summary().safeToClose, false);

    t.sessionFinished('s1');
    const s = t.summary();
    assert.equal(s.state, 'safe');
    assert.equal(s.safeToClose, true);
    assert.match(s.message, /Safe to close/);
  });

  it('is not safe while offline with pending pieces, and says the audio is on this device', () => {
    const t = new SessionTracker();
    t.pieceRestored('s1', 0);
    t.setOnline(false);
    const s = t.summary();
    assert.equal(s.state, 'offline');
    assert.equal(s.safeToClose, false);
    assert.match(s.message, /saved on this device/);
  });

  it('shows retrying until an upload succeeds', () => {
    const t = new SessionTracker();
    t.pieceRecorded('s1', 0);
    t.setRetrying(true);
    assert.equal(t.summary().state, 'retrying');
    t.pieceUploaded('s1', 0);
    assert.notEqual(t.summary().state, 'retrying');
  });

  it('needs attention when the server refuses a piece or a finish', () => {
    const t = new SessionTracker();
    t.pieceRecorded('s1', 0);
    t.pieceFailed('s1', 0);
    assert.equal(t.summary().state, 'attention');
    assert.equal(t.summary().safeToClose, false);

    const u = new SessionTracker();
    u.finishQueued('s2');
    u.sessionFailed('s2');
    assert.equal(u.summary().state, 'attention');
    assert.equal(u.summary().safeToClose, false);
  });

  it('a fresh page with nothing to do is safe to close', () => {
    const s = new SessionTracker().summary();
    assert.equal(s.safeToClose, true);
    assert.equal(s.state, 'idle');
  });

  it('describeState pluralises the pending count', () => {
    const base = { recording: false, finishing: 0, failed: 0, finishFailed: 0, online: true, retrying: false, anything: true };
    assert.match(describeState({ ...base, pending: 1 }).message, /1 piece\./);
    assert.match(describeState({ ...base, pending: 3 }).message, /3 pieces\./);
  });
});
