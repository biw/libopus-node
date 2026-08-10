import type { Buffer } from "node:buffer";
import path from "node:path";
import { fileURLToPath } from "node:url";
import nodeGypBuild from "node-gyp-build";

export interface OpusFecDecodeOptions {
  /**
   * Decode in-band FEC from this packet for the immediately preceding lost
   * packet. Requires `frameSize`.
   */
  fec: true;
  /**
   * The exact number of samples per channel in the missing packet. Required
   * for FEC and packet loss concealment; it must be a 2.5 ms multiple.
   */
  frameSize: number;
}

export interface OpusPlcDecodeOptions {
  /**
   * The exact number of samples per channel in the missing packet. It must be
   * a 2.5 ms multiple.
   */
  frameSize: number;
}

export interface OpusEncoder {
  encode(buf: Buffer): Buffer;
  /**
   * Encodes interleaved, finite 32-bit floating-point little-endian PCM.
   * The frame must be 2.5, 5, 10, 20, 40, or 60 ms long.
   */
  encodeFloat(buf: Buffer): Buffer;
  /**
   * Decodes the given Opus buffer to PCM signed 16-bit little-endian
   * @param buf Opus buffer
   */
  decode(buf: Buffer): Buffer;
  /**
   * Decodes in-band FEC from an Opus packet, or uses packet loss concealment
   * when `packet` is null. FEC and packet loss concealment require the exact
   * missing frame size, in samples per channel.
   */
  decode(packet: Buffer, options: OpusFecDecodeOptions): Buffer;
  decode(packet: null, options: OpusPlcDecodeOptions): Buffer;
  /**
   * Decodes the given Opus buffer to PCM 32-bit floating-point little-endian.
   * @param buf Opus buffer
   */
  decodeFloat(buf: Buffer): Buffer;
  applyEncoderCTL(ctl: number, value: number): void;
  applyDecoderCTL(ctl: number, value: number): void;
  setBitrate(bitrate: number): void;
  getBitrate(): number;
}

export interface OpusBinding {
  OpusEncoder: new (rate: number, channels: number) => OpusEncoder;
}

// Pass the **package root** to node-gyp-build, not lib/
const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const binding = nodeGypBuild(path.resolve(moduleDir, "..")) as OpusBinding;

export const { OpusEncoder } = binding;
export default binding;
