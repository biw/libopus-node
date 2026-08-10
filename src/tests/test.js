import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const packageRoot = process.env.LIBOPUS_TEST_PACKAGE_ROOT;
const { OpusEncoder } = packageRoot
  ? await loadPackage(packageRoot)
  : process.env.LIBOPUS_TEST_NATIVE === "1"
    ? (await import("node-gyp-build")).default(path.resolve(import.meta.dirname, "../.."))
    : await import("../../dist/index.js");

async function loadPackage(root) {
  return import(pathToFileURL(path.join(root, "dist/index.js")).href);
}

const sampleRate = 16_000;
const channels = 1;
const frameSize = 320;
const expectedPcmBytes = frameSize * channels * Int16Array.BYTES_PER_ELEMENT;

const frame = fs.readFileSync(path.join(import.meta.dirname, "frame.opus"));

function pcmEnergy(pcm) {
  return new Int16Array(
    pcm.buffer,
    pcm.byteOffset,
    pcm.byteLength / Int16Array.BYTES_PER_ELEMENT,
  ).reduce((total, sample) => total + Math.abs(sample), 0);
}

function assertStereoInterleaving(pcm, message) {
  const samples = new Int16Array(
    pcm.buffer,
    pcm.byteOffset,
    pcm.byteLength / Int16Array.BYTES_PER_ELEMENT,
  );
  assert.strictEqual(samples.length % 2, 0, `${message}: expected interleaved stereo samples`);
  for (let index = 0; index < samples.length; index += 2) {
    assert.strictEqual(
      samples[index],
      samples[index + 1],
      `${message}: channels differ at frame ${index / 2}`,
    );
  }
}

function createFloatPcm(samplesPerChannel, channelCount) {
  const pcm = Buffer.alloc(samplesPerChannel * channelCount * Float32Array.BYTES_PER_ELEMENT);
  for (let frameIndex = 0; frameIndex < samplesPerChannel; frameIndex++) {
    for (let channel = 0; channel < channelCount; channel++) {
      const period = channel === 0 ? 40 : 57;
      const amplitude = channel === 0 ? 0.5 : 0.35;
      pcm.writeFloatLE(
        amplitude * Math.sin((2 * Math.PI * frameIndex) / period),
        (frameIndex * channelCount + channel) * Float32Array.BYTES_PER_ELEMENT,
      );
    }
  }
  return pcm;
}

function assertFiniteNonSilentFloatPcm(pcm, channelCount, message) {
  assert.strictEqual(
    pcm.byteLength % Float32Array.BYTES_PER_ELEMENT,
    0,
    `${message}: byte length is not float32-aligned`,
  );

  const energyByChannel = Array.from({ length: channelCount }, () => 0);
  for (
    let byteOffset = 0;
    byteOffset < pcm.byteLength;
    byteOffset += Float32Array.BYTES_PER_ELEMENT
  ) {
    const sample = pcm.readFloatLE(byteOffset);
    assert(Number.isFinite(sample), `${message}: contains a non-finite sample`);
    energyByChannel[(byteOffset / Float32Array.BYTES_PER_ELEMENT) % channelCount] +=
      Math.abs(sample);
  }

  for (let channel = 0; channel < channelCount; channel++) {
    assert(energyByChannel[channel] > 5, `${message}: channel ${channel} is silent`);
  }
}

// The one-argument API remains the normal packet decode path.
const opus = new OpusEncoder(sampleRate, channels);
const decoded = opus.decode(frame);
assert.strictEqual(decoded.length, expectedPcmBytes, "Decoded frame length is not 640");

// A null packet invokes packet loss concealment for the requested missing
// duration. Decoding one valid packet first gives the decoder PLC history.
const plcDecoder = new OpusEncoder(sampleRate, channels);
plcDecoder.decode(frame);
const concealed = plcDecoder.decode(null, { frameSize });
assert.strictEqual(concealed.length, expectedPcmBytes, "PLC frame length is not 640");
assert(pcmEnergy(concealed) > 10_000, "PLC should produce non-silent audio after decoder history");

// The existing fixture is a mono packet. A stereo decoder must upmix it into
// interleaved matching channels, including when recovering a lost packet.
const stereoChannels = 2;
const stereoExpectedPcmBytes = expectedPcmBytes * stereoChannels;
const stereoPlcDecoder = new OpusEncoder(sampleRate, stereoChannels);
const stereoDecoded = stereoPlcDecoder.decode(frame);
assert.strictEqual(
  stereoDecoded.length,
  stereoExpectedPcmBytes,
  "Stereo decoded frame length is not 1280",
);
assertStereoInterleaving(stereoDecoded, "Stereo decode");
const stereoConcealed = stereoPlcDecoder.decode(null, { frameSize });
assert.strictEqual(
  stereoConcealed.length,
  stereoExpectedPcmBytes,
  "Stereo PLC frame length is not 1280",
);
assert(
  pcmEnergy(stereoConcealed) > 20_000,
  "Stereo PLC should produce non-silent audio after decoder history",
);
assertStereoInterleaving(stereoConcealed, "Stereo PLC");

assert.throws(
  () => new OpusEncoder(sampleRate, channels).decode(null),
  /frameSize is required/,
  "PLC must require an explicit missing frame size",
);
assert.throws(
  () => new OpusEncoder(sampleRate, channels).decode(null, { frameSize: frameSize + 1 }),
  /multiple of 2.5 ms/,
  "PLC frame size must be a 2.5 ms multiple",
);
assert.throws(
  () => new OpusEncoder(sampleRate, channels).decode(null, { frameSize: 1_921 }),
  /maximum 120 ms frame size/,
  "PLC frame size must not exceed 120 ms",
);

// This is the second packet of a 48 kHz, 20 ms libopus stream encoded with
// in-band FEC. It lets the native regression test exercise FEC without using
// the addon encoder, which keeps the decoder test isolated from encoder logic.
const fecSampleRate = 48_000;
const fecFrameSize = 960;
const packetWithFec = Buffer.from(
  "SMKIXWwRO6ADspF8O/7m+usoApNXAq1y8zuwT35zZOoKLJ9sEFflSpMONnQHCvAu1wl0SxsCLPt6dJKA",
  "base64",
);

const fecDecoder = new OpusEncoder(fecSampleRate, channels);
const recovered = fecDecoder.decode(packetWithFec, { fec: true, frameSize: fecFrameSize });
assert.strictEqual(
  recovered.length,
  fecFrameSize * Int16Array.BYTES_PER_ELEMENT,
  "FEC frame length is not 1920",
);
assert(
  new Int16Array(recovered.buffer, recovered.byteOffset, recovered.byteLength / 2).some(
    (sample) => sample !== 0,
  ),
  "FEC did not recover the previous non-silent packet",
);

// FEC consumes the redundant data; decode the same packet normally to advance
// the decoder to the current packet.
const current = fecDecoder.decode(packetWithFec);
assert.strictEqual(
  current.length,
  fecFrameSize * Int16Array.BYTES_PER_ELEMENT,
  "Current frame length is not 1920",
);
assert.notDeepStrictEqual(
  recovered,
  current,
  "FEC must decode the preceding frame, not the current packet",
);

const stereoFecDecoder = new OpusEncoder(fecSampleRate, stereoChannels);
const stereoRecovered = stereoFecDecoder.decode(packetWithFec, {
  fec: true,
  frameSize: fecFrameSize,
});
assert.strictEqual(
  stereoRecovered.length,
  fecFrameSize * stereoChannels * Int16Array.BYTES_PER_ELEMENT,
  "Stereo FEC frame length is not 3840",
);
assert(pcmEnergy(stereoRecovered) > 20_000, "Stereo FEC should recover non-silent audio");
assertStereoInterleaving(stereoRecovered, "Stereo FEC");

assert.throws(
  () => new OpusEncoder(fecSampleRate, channels).decode(packetWithFec, { fec: true }),
  /frameSize is required/,
  "FEC must require an explicit missing frame size",
);
assert.throws(
  () =>
    new OpusEncoder(fecSampleRate, channels).decode(null, { fec: true, frameSize: fecFrameSize }),
  /requires a packet Buffer/,
  "FEC must reject a null packet",
);

const floatDecoder = new OpusEncoder(sampleRate, channels);
const decodedFloat = floatDecoder.decodeFloat(frame);

assert.strictEqual(decodedFloat.length, 1_280, "Decoded float32 frame length is not 1280");

const floatSamples = new Float32Array(
  decodedFloat.buffer,
  decodedFloat.byteOffset,
  decodedFloat.byteLength / Float32Array.BYTES_PER_ELEMENT,
);

assert(floatSamples.every(Number.isFinite), "Decoded float32 frame contains a non-finite sample");
assert(
  floatSamples.some((sample) => sample !== 0),
  "Decoded float32 frame contains only silence",
);
assert(
  floatSamples.every(
    (sample, index) =>
      Math.abs(sample - decoded.readInt16LE(index * Int16Array.BYTES_PER_ELEMENT) / 32_768) <=
      1 / 32_768,
  ),
  "Decoded float32 samples do not match the signed 16-bit decode",
);

const stereoFloatDecoder = new OpusEncoder(sampleRate, stereoChannels);
const decodedStereoFloat = stereoFloatDecoder.decodeFloat(frame);

assert.strictEqual(
  decodedStereoFloat.length,
  2_560,
  "Decoded stereo float32 frame length is not 2560",
);

const stereoFloatSamples = new Float32Array(
  decodedStereoFloat.buffer,
  decodedStereoFloat.byteOffset,
  decodedStereoFloat.byteLength / Float32Array.BYTES_PER_ELEMENT,
);

assert(
  stereoFloatSamples.every(Number.isFinite),
  "Decoded stereo float32 frame contains a non-finite sample",
);
assert(
  stereoFloatSamples.every(
    (sample, index) => index % 2 === 0 || sample === stereoFloatSamples[index - 1],
  ),
  "Decoded stereo float32 frame is not interleaved as matching left/right samples",
);

assert.throws(
  () => floatDecoder.decodeFloat(null),
  /Argument must be a Buffer/,
  "decodeFloat should reject null",
);
assert.throws(
  () => floatDecoder.decodeFloat("not a buffer"),
  /Argument must be a Buffer/,
  "decodeFloat should reject non-Buffer values",
);

// Float encoding mirrors float decoding and accepts interleaved IEEE 754
// float32 PCM. The round trip is lossy, so assert frame size plus finite,
// non-silent output instead of comparing individual samples exactly.
const floatPcm = createFloatPcm(frameSize, channels);
for (const [duration, samplesPerChannel] of [
  [2.5, 40],
  [5, 80],
  [10, 160],
  [20, 320],
  [40, 640],
  [60, 960],
]) {
  const input = createFloatPcm(samplesPerChannel, channels);
  const encoder = new OpusEncoder(sampleRate, channels);
  const decoder = new OpusEncoder(sampleRate, channels);

  // Opus has algorithmic lookahead. Prime both stateful sides before testing
  // the packet so even a 2.5 ms frame contains recovered audio, not startup
  // delay silence.
  for (let index = 0; index < 4; index++) {
    decoder.decodeFloat(encoder.encodeFloat(input));
  }

  const packet = encoder.encodeFloat(input);
  assert(packet.length > 0, `Float ${duration} ms frame did not produce an Opus packet`);
  const output = decoder.decodeFloat(packet);
  assert.strictEqual(
    output.length,
    input.length,
    `Float ${duration} ms round trip returned the wrong frame length`,
  );
  assertFiniteNonSilentFloatPcm(output, channels, `Float ${duration} ms round trip`);
}

const stereoFloatPcm = createFloatPcm(frameSize, stereoChannels);
const stereoFloatEncoder = new OpusEncoder(sampleRate, stereoChannels);
const encodedStereoFloat = stereoFloatEncoder.encodeFloat(stereoFloatPcm);
assert(encodedStereoFloat.length > 0, "Float stereo frame did not produce an Opus packet");
const stereoFloatRoundTrip = new OpusEncoder(sampleRate, stereoChannels).decodeFloat(
  encodedStereoFloat,
);
assert.strictEqual(
  stereoFloatRoundTrip.length,
  stereoFloatPcm.length,
  "Float stereo round trip returned the wrong frame length",
);
assertFiniteNonSilentFloatPcm(stereoFloatRoundTrip, stereoChannels, "Float stereo round trip");

// The native implementation must not reinterpret an unaligned Buffer pointer
// as float*. A Buffer view offset by one byte reproduces that case.
const paddedFloatPcm = Buffer.allocUnsafeSlow(floatPcm.length + 1);
floatPcm.copy(paddedFloatPcm, 1);
const unalignedFloatPcm = paddedFloatPcm.subarray(1);
assert.notStrictEqual(
  unalignedFloatPcm.byteOffset % Float32Array.BYTES_PER_ELEMENT,
  0,
  "Float regression input must be unaligned",
);
const unalignedEncodedFloat = new OpusEncoder(sampleRate, channels).encodeFloat(unalignedFloatPcm);
assert(unalignedEncodedFloat.length > 0, "Unaligned float frame did not produce an Opus packet");
const unalignedRoundTrip = new OpusEncoder(sampleRate, channels).decodeFloat(unalignedEncodedFloat);
assert.strictEqual(
  unalignedRoundTrip.length,
  floatPcm.length,
  "Unaligned float round trip returned the wrong frame length",
);
assertFiniteNonSilentFloatPcm(unalignedRoundTrip, channels, "Unaligned float round trip");

assert.throws(
  () => new OpusEncoder(sampleRate, channels).encodeFloat(null),
  /Argument must be a Buffer containing 32-bit float PCM/,
  "encodeFloat should reject null",
);
assert.throws(
  () => new OpusEncoder(sampleRate, channels).encodeFloat("not a buffer"),
  /Argument must be a Buffer containing 32-bit float PCM/,
  "encodeFloat should reject non-Buffer values",
);
assert.throws(
  () => new OpusEncoder(sampleRate, channels).encodeFloat(Buffer.alloc(0)),
  /must contain at least one frame/,
  "encodeFloat should reject an empty buffer",
);
assert.throws(
  () => new OpusEncoder(sampleRate, channels).encodeFloat(Buffer.alloc(floatPcm.length - 1)),
  /multiple of \(channels\*4 bytes\)/,
  "encodeFloat should reject a mono buffer with a partial float sample",
);
assert.throws(
  () => new OpusEncoder(sampleRate, stereoChannels).encodeFloat(Buffer.alloc(7)),
  /multiple of \(channels\*4 bytes\)/,
  "encodeFloat should reject a stereo buffer with a partial frame",
);
assert.throws(
  () => new OpusEncoder(sampleRate, channels).encodeFloat(Buffer.alloc(240 * 4)),
  /must be one of 2.5, 5, 10, 20, 40, or 60 ms/,
  "encodeFloat should reject an unsupported 15 ms frame",
);
assert.throws(
  () => new OpusEncoder(sampleRate, channels).encodeFloat(Buffer.alloc((960 + 1) * 4)),
  /maximum 60 ms Opus encode duration/,
  "encodeFloat should reject a frame longer than 60 ms",
);
const nanFloatPcm = Buffer.from(floatPcm);
nanFloatPcm.writeFloatLE(Number.NaN, 0);
assert.throws(
  () => new OpusEncoder(sampleRate, channels).encodeFloat(nanFloatPcm),
  /samples must be finite/,
  "encodeFloat should reject NaN PCM samples",
);
const infiniteFloatPcm = Buffer.from(floatPcm);
infiniteFloatPcm.writeFloatLE(Number.POSITIVE_INFINITY, 0);
assert.throws(
  () => new OpusEncoder(sampleRate, channels).encodeFloat(infiniteFloatPcm),
  /samples must be finite/,
  "encodeFloat should reject infinite PCM samples",
);

// Exercise the encoder's non-silent path. This reaches the SILK NEON routines
// used by arm64 builds, which must all be present in the native addon.
const pcm = Buffer.alloc(320 * Int16Array.BYTES_PER_ELEMENT); // 20 ms @ 16 kHz mono
for (let i = 0; i < 320; i++) {
  pcm.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * i) / 40)), i * 2);
}

const encoder = new OpusEncoder(16_000, 1);
const encoded = encoder.encode(pcm);
assert(encoded.length > 0, "Non-silent frame did not produce an Opus packet");
const decodedInt16RoundTrip = new OpusEncoder(16_000, 1).decode(encoded);
assert.strictEqual(
  decodedInt16RoundTrip.length,
  pcm.length,
  "Int16 round trip returned the wrong frame length",
);
assert(
  pcmEnergy(decodedInt16RoundTrip) > 10_000,
  "Int16 round trip should produce non-silent audio",
);
console.log("Passed");
