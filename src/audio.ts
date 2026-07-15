export function mulawToPcmSample(value: number) {
  const mu = (~value) & 0xff;
  const sign = mu & 0x80;
  const exponent = (mu >> 4) & 0x07;
  const mantissa = mu & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  return sign ? -sample : sample;
}

export function pcmToMulawSample(sample: number) {
  const BIAS = 0x84;
  const CLIP = 32635;
  const sign = sample < 0 ? 0x80 : 0;
  let magnitude = Math.min(Math.abs(sample), CLIP) + BIAS;
  let exponent = 7;
  for (let mask = 0x4000; exponent > 0 && (magnitude & mask) === 0; exponent--, mask >>= 1) { /* scan */ }
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

export function mulawToPcm(input: Buffer) {
  const output = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) output[i] = mulawToPcmSample(input[i] ?? 0xff);
  return output;
}

export function pcmToMulaw(input: Int16Array) {
  const output = Buffer.allocUnsafe(input.length);
  for (let i = 0; i < input.length; i++) output[i] = pcmToMulawSample(input[i] ?? 0);
  return output;
}

export function resamplePcm(input: Int16Array, fromRate: number, toRate: number) {
  if (fromRate === toRate) return input;
  const length = Math.max(1, Math.floor(input.length * toRate / fromRate));
  const output = new Int16Array(length);
  const ratio = fromRate / toRate;
  for (let i = 0; i < length; i++) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, input.length - 1);
    const mix = position - left;
    output[i] = Math.round((input[left] ?? 0) * (1 - mix) + (input[right] ?? 0) * mix);
  }
  return output;
}

export function pcm16Wav(input: Int16Array, sampleRate: number) {
  const dataSize = input.length * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + dataSize, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < input.length; i++) wav.writeInt16LE(input[i] ?? 0, 44 + i * 2);
  return wav;
}

export function pcmFromBuffer(buffer: Buffer) {
  return new Int16Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength));
}

export function averageAmplitude(mulaw: Buffer) {
  if (!mulaw.length) return 0;
  let total = 0;
  for (const byte of mulaw) total += Math.abs(mulawToPcmSample(byte));
  return total / mulaw.length;
}
