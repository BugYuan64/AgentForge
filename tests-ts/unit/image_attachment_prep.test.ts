import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  pngHasAlpha,
  prepareVisionAttachment,
} from "../../platform/media-utils/imageAttachmentPrep.js";

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);

  const contents = Buffer.concat([Buffer.from(type, "ascii"), data]);
  let crc = 0xffffffff;
  for (const byte of contents) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, contents, checksum]);
}

function writePng(filePath: string, edge: number, alpha = false): void {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(edge, 0);
  header.writeUInt32BE(edge, 4);
  header[8] = 8;
  header[9] = alpha ? 6 : 2;

  const channels = alpha ? 4 : 3;
  const rowBytes = edge * channels;
  const stride = rowBytes + 1;
  const scanlines = Buffer.alloc(edge * stride);
  const pixels = randomBytes(edge * rowBytes);
  for (let row = 0; row < edge; row++) {
    const firstPixel = row * stride + 1; // The leading zero selects the None filter.
    pixels.copy(scanlines, firstPixel, row * rowBytes, (row + 1) * rowBytes);
    if (alpha) scanlines[firstPixel + 3] = 0;
  }

  fs.writeFileSync(
    filePath,
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", header),
      pngChunk("IDAT", deflateSync(scanlines)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

describe("prepareVisionAttachment", () => {
  let tempDir: string;
  let stagingDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-attachment-"));
    stagingDir = path.join(tempDir, "staging");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("keeps the compressed JPEG on disk or copies the PNG when no encoder is available", () => {
    const source = path.join(tempDir, "rgb.png");
    writePng(source, 512);
    expect(fs.statSync(source).size).toBeGreaterThan(220 * 1024);
    expect(pngHasAlpha(source)).toBe(false);

    const hasEncoder = ["ffmpeg", "magick"].some(
      (command) =>
        spawnSync(command, ["-version"], { stdio: "ignore", windowsHide: true, timeout: 5000 })
          .status === 0,
    );
    const result = prepareVisionAttachment(source, { stagingDir, maxEdge: 256 });

    expect(result.compressed).toBe(hasEncoder);
    expect(fs.existsSync(result.preparedPath)).toBe(true);
    if (hasEncoder) {
      expect(path.extname(result.preparedPath)).toBe(".jpg");
      expect(fs.statSync(result.preparedPath).size).toBeGreaterThan(0);
      expect(result.preparedBytes).toBeLessThan(result.originalBytes);
    } else {
      expect(result.preparedPath).toBe(path.join(stagingDir, "rgb.png"));
      expect(fs.readFileSync(result.preparedPath)).toEqual(fs.readFileSync(source));
    }
  });

  it("preserves alpha in the staged copy of an oversized RGBA PNG", () => {
    const source = path.join(tempDir, "rgba.png");
    writePng(source, 512, true);
    expect(fs.statSync(source).size).toBeGreaterThan(350 * 1024);
    expect(pngHasAlpha(source)).toBe(true);

    const result = prepareVisionAttachment(source, { stagingDir, maxEdge: 256 });

    expect(fs.existsSync(result.preparedPath)).toBe(true);
    expect(pngHasAlpha(result.preparedPath)).toBe(true);
  });

  it("copies a small PNG verbatim", () => {
    const source = path.join(tempDir, "small.png");
    writePng(source, 8);

    const result = prepareVisionAttachment(source, { stagingDir });

    expect(result.compressed).toBe(false);
    expect(result.preparedPath).toBe(path.join(stagingDir, "small.png"));
    expect(fs.existsSync(result.preparedPath)).toBe(true);
    expect(fs.readFileSync(result.preparedPath)).toEqual(fs.readFileSync(source));
  });
});
