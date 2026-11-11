/**
 * Choosing a recording format.
 *
 * Chrome, Edge and Firefox record WebM with Opus. Safari records MP4 (AAC),
 * and older Safari versions report no support for WebM at all. We ask the
 * browser which types it supports, in order of preference, and then use
 * whatever MediaRecorder actually reports in `recorder.mimeType`.
 */
export const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/ogg;codecs=opus',
];

/** First supported type, or '' to let the browser pick its default. */
export function pickMimeType(isTypeSupported, candidates = PREFERRED_MIME_TYPES) {
  if (typeof isTypeSupported !== 'function') return '';
  for (const type of candidates) {
    try {
      if (isTypeSupported(type)) return type;
    } catch {
      // Some browsers throw for unknown types instead of returning false.
    }
  }
  return '';
}

/** Container name for a MIME type: 'webm', 'mp4' or 'ogg'. */
export function containerFor(mimeType) {
  const base = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (base.endsWith('/mp4') || base === 'audio/x-m4a') return 'mp4';
  if (base.endsWith('/ogg')) return 'ogg';
  return 'webm';
}

/** Content-Type to send with a piece. Falls back to WebM when the browser gave none. */
export function uploadContentType(mimeType) {
  return mimeType && mimeType.trim() ? mimeType : 'audio/webm';
}
