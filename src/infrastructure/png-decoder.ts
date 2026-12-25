/**
 * codeloop - PNG decoder for visual parity (issue #613)
 *
 * Minimal dependency-free PNG reader: 8-bit RGB (color type 2) and RGBA
 * (color type 6), non-interlaced, filters 0-4, via Node's zlib.
 */

import * as zlib from 'zlib';
import type { RgbaImage } from '../domain';

const PNG_SIGNATURE: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function readUInt32(buffer: Buffer, offset: number): number {
  return (
    ((buffer[offset] << 24) >>> 0) +
    (buffer[offset + 1] << 16) +
    (buffer[offset + 2] << 8) +
    buffer[offset + 3]
  );
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decodes a PNG buffer to RGBA pixels, or returns null when unsupported/invalid. */
export function decodePng(input: Buffer | Uint8Array): RgbaImage | null {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buffer.length < PNG_SIGNATURE.length + 12) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buffer[i] !== PNG_SIGNATURE[i]) return null;
  }

  let width = 0;
  let height = 0;
  let bytesPerPixel = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks: Buffer[] = [];

  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= buffer.length) {
    const length = readUInt32(buffer, offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buffer.length) return null;

    if (type === 'IHDR') {
      if (length !== 13) return null;
      width = readUInt32(buffer, dataStart);
      height = readUInt32(buffer, dataStart + 4);
      const bitDepth = buffer[dataStart + 8];
      const colorType = buffer[dataStart + 9];
      const compression = buffer[dataStart + 10];
      const filter = buffer[dataStart + 11];
      const interlace = buffer[dataStart + 12];
      if (
        width <= 0 ||
        height <= 0 ||
        bitDepth !== 8 ||
        (colorType !== 2 && colorType !== 6) ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0
      ) {
        return null;
      }
      bytesPerPixel = colorType === 6 ? 4 : 3;
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatChunks.push(buffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }

    offset = crcEnd;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) return null;

  const rowBytes = width * bytesPerPixel;
  const expectedLength = height * (rowBytes + 1);
  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }
  if (inflated.length !== expectedLength) return null;

  const raw = Buffer.alloc(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (rowBytes + 1);
    const filterType = inflated[rowStart];
    const dataStart = rowStart + 1;
    const currentRow = y * rowBytes;
    const previousRow = (y - 1) * rowBytes;

    for (let x = 0; x < rowBytes; x++) {
      const rawByte = inflated[dataStart + x];
      const left = x >= bytesPerPixel ? raw[currentRow + x - bytesPerPixel] : 0;
      const up = y > 0 ? raw[previousRow + x] : 0;
      const upLeft =
        y > 0 && x >= bytesPerPixel ? raw[previousRow + x - bytesPerPixel] : 0;

      let value: number;
      switch (filterType) {
        case 0:
          value = rawByte;
          break;
        case 1:
          value = rawByte + left;
          break;
        case 2:
          value = rawByte + up;
          break;
        case 3:
          value = rawByte + Math.floor((left + up) / 2);
          break;
        case 4:
          value = rawByte + paethPredictor(left, up, upLeft);
          break;
        default:
          return null;
      }
      raw[currentRow + x] = value & 0xff;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel++) {
    const src = pixel * bytesPerPixel;
    const dst = pixel * 4;
    rgba[dst] = raw[src];
    rgba[dst + 1] = raw[src + 1];
    rgba[dst + 2] = raw[src + 2];
    rgba[dst + 3] = bytesPerPixel === 4 ? raw[src + 3] : 255;
  }

  return { width, height, data: rgba };
}
