/** The recorder's second AVC SEI describes just the next picture. No font, previous keyframe or clock needed. */
const UUID = [0x9c, 0x23, 0x57, 0xf6, 0x98, 0xfa, 0x4e, 0xe5, 0xa7, 0x4a, 0x27, 0x42, 0x93, 0x3a, 0x8f, 0x24];
const HEADER = 17; // ASCII '1' and four 4-digit hex numbers
const CHECKSUM = 8;

export interface Negative {
  left: number;
  top: number;
  cols: number;
  rows: number;
  bits: Uint8Array;
}

/** CRC-32 of the version, geometry and packed mask, as in Python's zlib.crc32. */
function crc32(data: Uint8Array): number {
  let crc = -1;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

/** undefined for unrelated SEI, null for a recognisable notice we cannot safely undo. */
export function parseNegative(nal: Uint8Array, width: number, height: number): Negative | null | undefined {
  if (nal[0] !== 6) return;
  let pos = 2;
  while (nal[pos] === 255) pos++;
  if (pos >= nal.length) return;
  const size = 255 * (pos - 2) + nal[pos++]!;
  const hasId = (at: number) => UUID.every((v, i) => nal[at + i] === v);
  if (!hasId(pos)) {
    // A corrupt size continuation can hide the UUID. Each 0xff and the
    // 255 bytes it counts take 256 bytes together. Recognize, never apply.
    return hasId(2 + Math.ceil((nal.length - 3) / 256)) ? null : undefined;
  }
  if (nal[1] !== 5 || pos + size + 1 !== nal.length || nal.at(-1) !== 0x80 || size <= UUID.length + HEADER + CHECKSUM) return null;

  const body = nal.subarray(pos + UUID.length, -1 - CHECKSUM);
  const header = String.fromCharCode(...body.subarray(0, HEADER));
  const check = String.fromCharCode(...nal.subarray(-1 - CHECKSUM, -1));
  if (!/^1[0-9a-f]{16}$/.test(header) || check !== crc32(body).toString(16).padStart(8, '0')) return null;
  const left = parseInt(header.slice(1, 5), 16);
  const bottom = parseInt(header.slice(5, 9), 16);
  const cols = parseInt(header.slice(9, 13), 16);
  const rows = parseInt(header.slice(13, 17), 16);
  const top = height - bottom - 2 * rows;
  if (!cols || !rows || left + 2 * cols > width || top < 0) return null;
  // Seven bits per byte keep every byte nonzero. Unused low bits are zero.
  const bits = body.subarray(HEADER);
  const padding = bits.length * 7 - cols * rows;
  if (padding < 0 || padding >= 7 || bits.some((b) => b < 128) || (bits.at(-1)! & ((1 << padding) - 1))) return null;
  // The reader can reuse its input window as soon as the sample has been scanned.
  return { left, top, cols, rows, bits: new Uint8Array(bits) };
}

/** Undo the binary negative before extracting either parity. Chroma follows the luma plane and is untouched. */
export function restoreNegative(picture: Uint8Array, width: number, mask: Negative): void {
  const { top, left, cols, rows, bits } = mask;
  let bit = 0;
  for (let y = 0; y < rows; y++) {
    let at = (top + 2 * y) * width + left;
    for (let x = 0; x < cols; x++, bit++, at += 2) {
      if (bits[Math.floor(bit / 7)]! & (0x40 >> (bit % 7))) {
        picture[at] ^= 255;
        picture[at + 1] ^= 255;
        picture[at + width] ^= 255;
        picture[at + width + 1] ^= 255;
      }
    }
  }
}
