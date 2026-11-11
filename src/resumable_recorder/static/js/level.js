/**
 * Turn a block of time-domain samples (-1..1) into a meter level (0..1).
 * The level is the RMS in decibels, mapped from `floorDb`..0 dBFS onto 0..1.
 */
export function levelFromSamples(samples, floorDb = -60) {
  if (!samples || samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  const rms = Math.sqrt(sum / samples.length);
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, (db - floorDb) / -floorDb));
}
