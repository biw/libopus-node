import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import nodeGypBuild from "node-gyp-build";

const { OpusEncoder } =
  process.env.LIBOPUS_TEST_NATIVE === "1"
    ? nodeGypBuild(path.resolve(import.meta.dirname, "../.."))
    : await import("../../dist/index.js");

const frame = fs.readFileSync(path.join(import.meta.dirname, "frame.opus"));

const int16Decoder = new OpusEncoder(16_000, 1);
const decoded = int16Decoder.decode(frame);

assert(decoded.length === 640, "Decoded int16 frame length is not 640");

const floatDecoder = new OpusEncoder(16_000, 1);
const decodedFloat = floatDecoder.decodeFloat(frame);

assert(decodedFloat.length === 1_280, "Decoded float32 frame length is not 1280");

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

const stereoFloatDecoder = new OpusEncoder(16_000, 2);
const decodedStereoFloat = stereoFloatDecoder.decodeFloat(frame);

assert(decodedStereoFloat.length === 2_560, "Decoded stereo float32 frame length is not 2560");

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
