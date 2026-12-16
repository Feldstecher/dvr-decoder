/**
 * The field mark the recorder writes with every picture: one SEI message of type user_data_unregistered whose
 * payload is the identifier below and 19 characters,
 *
 *   1        the layout's version
 *   0|1|x    the picture's lines: 0 = the lines 2r of a frame (upper field), 1 = the lines 2r+1 (lower field),
 *            x = not the lines of one field
 *   n|r|b|i  n = a field the decoder produced, r = the previous picture again, b = a black picture,
 *            i = a notice card picture (left out of the output)
 *   8 hex    the decoder's number of the field
 *   8 hex    the decoder's epoch: numbers count on by one per field inside an epoch
 *
 * In a progressive H.264 recording the picture is full height, and the mark's lines are the ones that were
 * received: the lines in between were made up from them by the recorder.
 */
import { type Codec, eachNal, nalType } from './hevc.ts';
import { type Negative, parseNegative } from './negative.ts';

export const UPPER = 0;
export const LOWER = 1;
export const NOLINES = 2;
export type Lines = typeof UPPER | typeof LOWER | typeof NOLINES;

export const FIELD = 'n';
export const REPEAT = 'r';
export const BLACK = 'b';
export const NOTICE = 'i';
export type Kind = typeof FIELD | typeof REPEAT | typeof BLACK | typeof NOTICE;

export interface Mark {
  lines: Lines;
  kind: Kind;
  field: number;
  epoch: number;
  /** Absent on ordinary pictures, null on a damaged or unknown negative notice. */
  negative?: Negative | null;
}

// HEVC NAL and SEI constants (ITU-T H.265 Table 7-1 / Annex D).
const NAL_VCL_LIMIT = 32;            // NAL types 0..31 are coded slice segments (VCL)
const NAL_PREFIX_SEI = 39;           // PREFIX_SEI_NUT
const FIRST_SLICE_FLAG = 0x80;       // first_slice_segment_in_pic_flag (MSB of slice header)
const SEI_USER_DATA_UNREGISTERED = 5;
const HEVC_NAL_HEADER_BYTES = 2;

// H.264 NAL constants (ITU-T H.264 Table 7-1).
const AVC_NAL_TYPE_MASK = 31;
const AVC_NAL_SLICE = 1;             // coded slice of a non-IDR picture
const AVC_NAL_IDR_SLICE = 5;
const AVC_NAL_SEI = 6;
const AVC_FIRST_SLICE_FLAG = 0x80;   // first_mb_in_slice is 0: its code is the single bit 1
const AVC_NAL_HEADER_BYTES = 1;

// Visor field-mark SEI layout behind the NAL header: 2-byte SEI header + 16-byte UUID + 19-byte ASCII payload.
const SEI_HEADER_BYTES = 2;
const MARK_UUID_BYTES = 16;
const MARK_TEXT_BYTES = 19;
const MARK_PAYLOAD_BYTES = MARK_UUID_BYTES + MARK_TEXT_BYTES; // 35

const ASCII_ZERO = 0x30; // '0'
const ASCII_ONE = 0x31;  // '1'
const ASCII_NINE = 0x39; // '9'
const ASCII_A = 0x61;    // 'a'
const ASCII_B = 0x62;    // 'b'
const ASCII_F = 0x66;    // 'f'
const ASCII_I = 0x69;    // 'i'
const ASCII_R = 0x72;    // 'r'

const UUID = [0xa8, 0x96, 0xe9, 0x84, 0xe1, 0xf1, 0xd6, 0xe5, 0x9b, 0x9c, 0x78, 0xc1, 0xa7, 0x6d, 0x69, 0xaf];

function hexDigit(code: number): number {
  if (code >= ASCII_ZERO && code <= ASCII_NINE) return code - ASCII_ZERO;
  if (code >= ASCII_A && code <= ASCII_F) return code - ASCII_A + 10;
  return -1;
}

function hex8(nal: Uint8Array, at: number): number {
  let value = 0;
  for (let i = 0; i < 8; i++) {
    const digit = hexDigit(nal[at + i]!);
    if (digit < 0) return -1;
    value = value * 16 + digit;
  }
  return value;
}

function parseLines(code: number): Lines {
  if (code === ASCII_ZERO) return UPPER;
  if (code === ASCII_ONE) return LOWER;
  return NOLINES;
}

function parseKind(code: number): Kind {
  if (code === ASCII_R) return REPEAT;
  if (code === ASCII_B) return BLACK;
  if (code === ASCII_I) return NOTICE;
  return FIELD;
}

function isSei(nal: Uint8Array, codec: Codec): boolean {
  return codec === 'h264' ? (nal[0]! & AVC_NAL_TYPE_MASK) === AVC_NAL_SEI : nalType(nal) === NAL_PREFIX_SEI;
}

/** The mark in one NAL (without start code or length) of a stream of `codec`, or null. */
export function parseMark(nal: Uint8Array, codec: Codec = 'hevc'): Mark | null {
  // The message is the same in both codecs; only the NAL header in front of it differs in length.
  const sei = codec === 'h264' ? AVC_NAL_HEADER_BYTES : HEVC_NAL_HEADER_BYTES;
  const uuid = sei + SEI_HEADER_BYTES;
  const text = uuid + MARK_UUID_BYTES;
  if (nal.length < text + MARK_TEXT_BYTES) return null;
  if (!isSei(nal, codec)) return null;
  if (nal[sei] !== SEI_USER_DATA_UNREGISTERED || nal[sei + 1] !== MARK_PAYLOAD_BYTES) return null;

  for (let i = 0; i < MARK_UUID_BYTES; i++) {
    if (nal[uuid + i] !== UUID[i]) return null;
  }
  if (nal[text] !== ASCII_ONE) return null;

  const field = hex8(nal, text + 3);
  const epoch = hex8(nal, text + 11);
  if (field < 0 || epoch < 0) return null;

  return {
    lines: parseLines(nal[text + 1]!),
    kind: parseKind(nal[text + 2]!),
    field,
    epoch,
  };
}

/**
 * Collects the marks of a stream, picture by picture. Feed it the samples in file order; `marks` then holds
 * one entry per picture: its mark or null. A mark belongs to the next picture that starts after it.
 */
export class MarkReader {
  readonly marks: (Mark | null)[] = [];
  private pending: Mark | null = null;
  private negative: Negative | null | undefined;
  private readonly lengthSize: number;
  private readonly codec: Codec;
  private readonly picture?: { width: number; height: number };

  constructor(lengthSize: number, codec: Codec = 'hevc', picture?: { width: number; height: number }) {
    this.lengthSize = lengthSize;
    this.codec = codec;
    this.picture = picture;
  }

  /** False when the sample's NAL lengths do not fit it. */
  sample(sample: Uint8Array): boolean {
    return eachNal(sample, this.lengthSize, (nal) => {
      if (nal.length < 3) return;
      if (isSei(nal, this.codec)) {
        const mark = parseMark(nal, this.codec);
        if (mark) this.pending = mark;
        else if (this.codec === 'h264' && this.picture) {
          const mask = parseNegative(nal, this.picture.width, this.picture.height);
          // Two instructions for the same picture are ambiguous. Leave it alone.
          if (mask !== undefined) this.negative = this.negative === undefined ? mask : null;
        }
        return;
      }
      if (this.isFirstSlice(nal)) {
        if (this.pending && this.negative !== undefined) this.pending.negative = this.negative;
        this.marks.push(this.pending);
        this.pending = null;
        this.negative = undefined;
      }
    });
  }

  /** Whether this NAL is the slice a picture starts with. */
  private isFirstSlice(nal: Uint8Array): boolean {
    if (this.codec === 'h264') {
      const type = nal[0]! & AVC_NAL_TYPE_MASK;
      return (type === AVC_NAL_SLICE || type === AVC_NAL_IDR_SLICE) && (nal[1]! & AVC_FIRST_SLICE_FLAG) !== 0;
    }
    return nalType(nal) < NAL_VCL_LIMIT && (nal[2]! & FIRST_SLICE_FLAG) !== 0;
  }
}
