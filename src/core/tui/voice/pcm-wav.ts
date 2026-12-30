export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_CHANNELS = 1;
export const VOICE_BITS_PER_SAMPLE = 16;
export const VOICE_BYTES_PER_SAMPLE = VOICE_BITS_PER_SAMPLE / 8;
export const VOICE_BYTES_PER_SECOND = VOICE_SAMPLE_RATE * VOICE_CHANNELS * VOICE_BYTES_PER_SAMPLE;
export const MIN_VALID_SPEECH_MS = 300;
export const SILENCE_PEAK_RMS_THRESHOLD = 0.002;
export const LIVE_SILENCE_WARNING_MS = 2_500;

const WAVE_HISTORY_LIMIT = 48;
const METER_WINDOW_BYTES = Math.floor(VOICE_BYTES_PER_SECOND / 25); // 40ms window (~25 Hz)
const METER_NOISE_FLOOR = 0.0025;

export interface PcmCaptureStats {
  readonly durationMs: number;
  readonly totalBytes: number;
  readonly peakRms: number;
  readonly currentLevel: number;
  readonly levels: readonly number[];
  readonly hasAudioData: boolean;
  readonly hasSpeechSignal: boolean;
  readonly isSilent: boolean;
  readonly truncated: boolean;
}

export function computePcm16Rms(pcm: Buffer): number {
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount <= 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount * 2; i += 2) {
    const sample = pcm.readInt16LE(i) / 32_768;
    sumSq += sample * sample;
  }
  return Math.sqrt(sumSq / sampleCount);
}

export function scaleRmsToMeterLevel(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 0) return 0;
  return Math.max(0, Math.min(1, Math.pow(rms * 6, 0.7)));
}

/**
 * Perceptual speech envelope combining RMS body with peak transients
 * (inspired by alma's `RMS*0.7 + peak*0.3` metering) plus a subtle noise gate.
 */
export function scaleEnvelopeToMeterLevel(rms: number, peak: number): number {
  if (!Number.isFinite(rms) || !Number.isFinite(peak)) return 0;
  const energy = Math.max(0, rms) * 0.7 + Math.max(0, peak) * 0.3;
  if (energy < METER_NOISE_FLOOR) return 0;
  return Math.max(0, Math.min(1, Math.pow((energy - METER_NOISE_FLOOR) * 5.6, 0.72)));
}

export function encodePcm16MonoToWavBuffer(rawPcm: Buffer): Buffer {
  const evenLength = rawPcm.length - (rawPcm.length % VOICE_BYTES_PER_SAMPLE);
  const data = evenLength === rawPcm.length ? rawPcm : rawPcm.subarray(0, evenLength);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM format chunk size
  header.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  header.writeUInt16LE(VOICE_CHANNELS, 22);
  header.writeUInt32LE(VOICE_SAMPLE_RATE, 24);
  header.writeUInt32LE(VOICE_BYTES_PER_SECOND, 28);
  header.writeUInt16LE(VOICE_CHANNELS * VOICE_BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(VOICE_BITS_PER_SAMPLE, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data], 44 + data.length);
}

export class PcmCaptureBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private peakRms = 0;
  private currentLevel = 0;
  private levels: number[] = [];
  private truncated = false;
  private carryByte: number | null = null;
  private windowSumSq = 0;
  private windowPeak = 0;
  private windowSamples = 0;

  constructor(maxSeconds: number) {
    const safeSeconds = Math.max(1, Math.min(300, Math.floor(maxSeconds)));
    this.maxBytes = safeSeconds * VOICE_BYTES_PER_SECOND;
  }

  push(chunk: Buffer): { readonly truncated: boolean; readonly levelUpdated: boolean } {
    if (chunk.length === 0 || this.truncated) {
      return { truncated: this.truncated, levelUpdated: false };
    }
    const remaining = this.maxBytes - this.totalBytes;
    const take = remaining >= chunk.length ? chunk : chunk.subarray(0, Math.max(0, remaining));
    if (take.length < chunk.length) this.truncated = true;
    if (take.length === 0) return { truncated: this.truncated, levelUpdated: false };

    // Copy slice so retaining the buffer does not pin larger underlying Node stream slabs.
    const copied = Buffer.from(take);
    this.chunks.push(copied);
    this.totalBytes += copied.length;
    const levelUpdated = this.observeSamples(copied);
    return { truncated: this.truncated, levelUpdated };
  }

  private observeSamples(buf: Buffer): boolean {
    let offset = 0;
    let updated = false;
    if (this.carryByte !== null && buf.length > 0) {
      const sampleInt = (buf[0]! << 8) | this.carryByte;
      const signed = sampleInt >= 0x8000 ? sampleInt - 0x10000 : sampleInt;
      this.accumulateSample(signed / 32_768);
      this.carryByte = null;
      offset = 1;
    }
    for (; offset + 1 < buf.length; offset += 2) {
      const signed = buf.readInt16LE(offset);
      this.accumulateSample(signed / 32_768);
      if (this.windowSamples * VOICE_BYTES_PER_SAMPLE >= METER_WINDOW_BYTES) {
        this.flushWindow();
        updated = true;
      }
    }
    if (offset < buf.length) {
      this.carryByte = buf[offset]!;
    }
    return updated;
  }

  private accumulateSample(normalized: number): void {
    const abs = Math.abs(normalized);
    if (abs > this.windowPeak) this.windowPeak = abs;
    this.windowSumSq += normalized * normalized;
    this.windowSamples += 1;
  }

  private flushWindow(): void {
    if (this.windowSamples <= 0) return;
    const rms = Math.sqrt(this.windowSumSq / this.windowSamples);
    if (rms > this.peakRms) this.peakRms = rms;
    const level = scaleEnvelopeToMeterLevel(rms, this.windowPeak);
    this.currentLevel = level;
    this.levels.push(level);
    if (this.levels.length > WAVE_HISTORY_LIMIT) {
      this.levels.splice(0, this.levels.length - WAVE_HISTORY_LIMIT);
    }
    this.windowSumSq = 0;
    this.windowPeak = 0;
    this.windowSamples = 0;
  }

  getStats(): PcmCaptureStats {
    const windowRms = this.windowSamples > 0 ? Math.sqrt(this.windowSumSq / this.windowSamples) : 0;
    const peakRms = Math.max(this.peakRms, windowRms);
    const durationMs = Math.round((this.totalBytes / VOICE_BYTES_PER_SECOND) * 1000);
    const hasSpeechSignal = peakRms >= SILENCE_PEAK_RMS_THRESHOLD;
    const liveLevel = this.windowSamples > 0
      ? Math.max(this.currentLevel * 0.85, scaleEnvelopeToMeterLevel(windowRms, this.windowPeak))
      : this.currentLevel;
    return {
      durationMs,
      totalBytes: this.totalBytes,
      peakRms,
      currentLevel: liveLevel,
      levels: [...this.levels],
      hasAudioData: this.totalBytes > 0,
      hasSpeechSignal,
      isSilent: durationMs < MIN_VALID_SPEECH_MS || !hasSpeechSignal,
      truncated: this.truncated,
    };
  }

  toWavBuffer(): Buffer {
    this.flushWindow();
    const combined = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.totalBytes);
    return encodePcm16MonoToWavBuffer(combined);
  }

  clear(): void {
    for (const chunk of this.chunks) chunk.fill(0);
    this.chunks = [];
    this.totalBytes = 0;
    this.peakRms = 0;
    this.currentLevel = 0;
    this.levels = [];
    this.truncated = false;
    this.carryByte = null;
    this.windowSumSq = 0;
    this.windowPeak = 0;
    this.windowSamples = 0;
  }
}
