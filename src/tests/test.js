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
console.log("Passed");
