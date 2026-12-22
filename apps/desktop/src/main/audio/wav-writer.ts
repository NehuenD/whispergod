import { closeSync, openSync, writeSync } from 'node:fs';

/**
 * Streaming 16-bit PCM WAV writer. Writes a placeholder header, appends mono
 * samples as they arrive, and patches the RIFF/data sizes on close so a crash
 * mid-meeting cannot corrupt already-written audio beyond the final chunk.
 */
export class WavStreamWriter {
  private fd: number | null = null;
  private dataBytes = 0;
  private scratch: Buffer = Buffer.allocUnsafe(0);
  private sizeScratch: Buffer = Buffer.allocUnsafe(4);

  constructor(
    private readonly path: string,
    private readonly sampleRate: number,
  ) {}

  get filePath(): string {
    return this.path;
  }

  open(): void {
    if (this.fd !== null) return;
    const fd = openSync(this.path, 'w');
    try {
      const header = Buffer.alloc(44);
      header.write('RIFF', 0);
      header.writeUInt32LE(0, 4);
      header.write('WAVE', 8);
      header.write('fmt ', 12);
      header.writeUInt32LE(16, 16); // fmt chunk size
      header.writeUInt16LE(1, 20); // PCM
      header.writeUInt16LE(1, 22); // mono
      header.writeUInt32LE(this.sampleRate, 24);
      header.writeUInt32LE(this.sampleRate * 2, 28); // byte rate
      header.writeUInt16LE(2, 32); // block align
      header.writeUInt16LE(16, 34); // bits per sample
      header.write('data', 36);
      header.writeUInt32LE(0, 40);
      writeSync(fd, header);
      this.dataBytes = 0;
      this.fd = fd;
    } catch (err) {
      // Never leak the descriptor if the header write fails.
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      this.fd = null;
      throw err;
    }
  }

  write(samples: Float32Array): void {
    if (this.fd === null || samples.length === 0) return;
    const byteLen = samples.length * 2;
    if (this.scratch.length < byteLen) {
      this.scratch = Buffer.allocUnsafe(byteLen);
    }
    const buf = this.scratch;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i] ?? 0;
      const clamped = s < -1 ? -1 : s > 1 ? 1 : s;
      buf.writeInt16LE(Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff), i * 2);
    }
    writeSync(this.fd, buf, 0, byteLen);
    this.dataBytes += byteLen;
  }

  close(): void {
    if (this.fd === null) return;
    const fd = this.fd;
    try {
      this.sizeScratch.writeUInt32LE(36 + this.dataBytes, 0);
      writeSync(fd, this.sizeScratch, 0, 4, 4);
      this.sizeScratch.writeUInt32LE(this.dataBytes, 0);
      writeSync(fd, this.sizeScratch, 0, 4, 40);
    } finally {
      // Patch writes may throw; the descriptor must still be released.
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
      this.fd = null;
      this.scratch = Buffer.allocUnsafe(0);
    }
  }
}
