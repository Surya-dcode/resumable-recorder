/**
 * Microphone capture: MediaRecorder with a timeslice, plus an AnalyserNode
 * for the level meter.
 *
 * With `start(timesliceMs)`, MediaRecorder fires `dataavailable` every
 * timeslice with the next chunk of one continuous stream. The first chunk
 * holds the container header; the rest only make sense after it. That is
 * why the server rebuilds the file by concatenating pieces in order.
 */
import { levelFromSamples } from './level.js';
import { pickMimeType } from './mime.js';

export class AudioRecorder {
  constructor({ timesliceMs = 10_000, onPiece, onStop, onLevel = () => {}, onError = () => {} }) {
    this.timesliceMs = timesliceMs;
    this.onPiece = onPiece;
    this.onStop = onStop;
    this.onLevel = onLevel;
    this.onError = onError;
    this.recorder = null;
    this.stream = null;
    this.audioContext = null;
    this.frame = 0;
  }

  static isSupported() {
    return Boolean(globalThis.MediaRecorder && navigator.mediaDevices?.getUserMedia);
  }

  get mimeType() {
    return this.recorder?.mimeType ?? '';
  }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const preferred = pickMimeType((t) => MediaRecorder.isTypeSupported(t));
    this.recorder = new MediaRecorder(this.stream, preferred ? { mimeType: preferred } : undefined);

    this.recorder.addEventListener('dataavailable', (event) => {
      // Browsers can emit an empty chunk, for example right at stop. Skip it,
      // so piece indexes stay dense.
      if (event.data && event.data.size > 0) this.onPiece(event.data);
    });
    this.recorder.addEventListener('stop', () => {
      this.cleanup();
      this.onStop?.();
    });
    this.recorder.addEventListener('error', (event) => this.onError(event.error ?? event));

    // If the microphone goes away (unplugged, permission revoked), stop cleanly
    // so the last piece is flushed and saved.
    for (const track of this.stream.getAudioTracks()) {
      track.addEventListener('ended', () => this.stop());
    }

    this.recorder.start(this.timesliceMs);
    this.startMeter();
  }

  /** Ask for the data recorded so far, without stopping. */
  flush() {
    if (this.recorder?.state === 'recording') this.recorder.requestData();
  }

  stop() {
    if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
  }

  startMeter() {
    const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!Context) return;
    this.audioContext = new Context();
    const source = this.audioContext.createMediaStreamSource(this.stream);
    const analyser = this.audioContext.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const tick = () => {
      analyser.getFloatTimeDomainData(samples);
      this.onLevel(levelFromSamples(samples));
      this.frame = requestAnimationFrame(tick);
    };
    tick();
  }

  cleanup() {
    cancelAnimationFrame(this.frame);
    this.onLevel(0);
    this.audioContext?.close().catch(() => {});
    this.audioContext = null;
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
  }
}
