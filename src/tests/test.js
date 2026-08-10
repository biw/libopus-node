import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import nodeGypBuild from "node-gyp-build";

const { OpusEncoder } =
  process.env.LIBOPUS_TEST_NATIVE === "1"
    ? nodeGypBuild(path.resolve(import.meta.dirname, "../.."))
    : await import("../../dist/index.js");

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

// Exercise the encoder's non-silent path. This reaches the SILK NEON routines
// used by arm64 builds, which must all be present in the native addon.
const pcm = Buffer.alloc(320 * Int16Array.BYTES_PER_ELEMENT); // 20 ms @ 16 kHz mono
for (let i = 0; i < 320; i++) {
  pcm.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * i) / 40)), i * 2);
}

const encoder = new OpusEncoder(16_000, 1);
const encoded = encoder.encode(pcm);
assert(encoded.length > 0, "Non-silent frame did not produce an Opus packet");
console.log("Passed");
