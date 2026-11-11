import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { backoffDelay } from '../../src/resumable_recorder/static/js/backoff.js';
import { formatBytes, formatDuration } from '../../src/resumable_recorder/static/js/format.js';
import { newSessionId } from '../../src/resumable_recorder/static/js/ids.js';
import { levelFromSamples } from '../../src/resumable_recorder/static/js/level.js';
import { containerFor, pickMimeType, uploadContentType } from '../../src/resumable_recorder/static/js/mime.js';

describe('backoffDelay', () => {
  it('doubles per attempt and caps at maxMs', () => {
    const opts = { baseMs: 500, maxMs: 4000, random: () => 1 };
    assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => backoffDelay(n, opts)), [500, 1000, 2000, 4000, 4000, 4000]);
  });

  it('jitter only shortens the delay, by at most the jitter share', () => {
    const opts = { baseMs: 1000, jitter: 0.5 };
    assert.equal(backoffDelay(1, { ...opts, random: () => 0 }), 500);
    assert.equal(backoffDelay(1, { ...opts, random: () => 1 }), 1000);
  });
});

describe('mime types', () => {
  it('picks the first type the browser supports', () => {
    const chrome = (t) => t.startsWith('audio/webm');
    const safari = (t) => t.startsWith('audio/mp4');
    assert.equal(pickMimeType(chrome), 'audio/webm;codecs=opus');
    assert.equal(pickMimeType(safari), 'audio/mp4;codecs=mp4a.40.2');
    assert.equal(pickMimeType(() => false), '');
    assert.equal(pickMimeType(undefined), '');
  });

  it('survives isTypeSupported throwing', () => {
    const picky = (t) => {
      if (t.includes('opus')) throw new Error('nope');
      return t === 'audio/webm';
    };
    assert.equal(pickMimeType(picky), 'audio/webm');
  });

  it('maps mime types to containers', () => {
    assert.equal(containerFor('audio/webm;codecs=opus'), 'webm');
    assert.equal(containerFor('audio/mp4'), 'mp4');
    assert.equal(containerFor('video/mp4;codecs=avc1'), 'mp4');
    assert.equal(containerFor('audio/ogg;codecs=opus'), 'ogg');
    assert.equal(containerFor(''), 'webm');
  });

  it('falls back to audio/webm when the browser gives no type', () => {
    assert.equal(uploadContentType(''), 'audio/webm');
    assert.equal(uploadContentType('audio/mp4'), 'audio/mp4');
  });
});

describe('levelFromSamples', () => {
  it('is 0 for silence and 1 for a full-scale signal', () => {
    assert.equal(levelFromSamples(new Float32Array(128)), 0);
    assert.equal(levelFromSamples(new Float32Array(128).fill(1)), 1);
  });

  it('maps -30 dBFS to the middle of a 60 dB range', () => {
    const amplitude = 10 ** (-30 / 20);
    const level = levelFromSamples(new Float32Array(128).fill(amplitude));
    assert.ok(Math.abs(level - 0.5) < 1e-6);
  });
});

describe('format helpers', () => {
  it('formats durations', () => {
    assert.equal(formatDuration(0), '0:00');
    assert.equal(formatDuration(75_000), '1:15');
    assert.equal(formatDuration(3_725_000), '1:02:05');
  });

  it('formats sizes', () => {
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(25 * 1024 * 1024), '25 MB');
  });
});

describe('newSessionId', () => {
  it('uses randomUUID when present and hex otherwise; both pass the server pattern', () => {
    const pattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
    const withUuid = newSessionId({ randomUUID: () => '3f2b8c1e-9d4a-4f6b-8e2a-1c5d7e9f0a3b' });
    const withoutUuid = newSessionId({ getRandomValues: (b) => b.fill(171) });
    assert.match(withUuid, pattern);
    assert.equal(withoutUuid, 'ab'.repeat(16));
    assert.match(withoutUuid, pattern);
  });
});
