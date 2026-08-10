import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import nodeGypBuild from "node-gyp-build";

const { OpusEncoder } =
  process.env.LIBOPUS_TEST_NATIVE === "1"
    ? nodeGypBuild(path.resolve(import.meta.dirname, "../.."))
    : await import("../../dist/index.js");

const opus = new OpusEncoder(16_000, 1);

const frame = fs.readFileSync(path.join(import.meta.dirname, "frame.opus"));

const decoded = opus.decode(frame);

assert(decoded.length === 640, "Decoded frame length is not 640");

// Exercise the encoder's non-silent path. This reaches the SILK NEON routines
// used by arm64 builds, which must all be present in the native addon.
const pcm = Buffer.alloc(320 * Int16Array.BYTES_PER_ELEMENT); // 20 ms @ 16 kHz mono
for (let i = 0; i < 320; i++) {
  pcm.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * i) / 40)), i * 2);
}

const encoded = opus.encode(pcm);
assert(encoded.length > 0, "Non-silent frame did not produce an Opus packet");
console.log("Passed");
