/** A recording as this tool sees it: its pictures, what each one's mark says, and how to hand them to a decoder. */
import { parseAvcC, parseSpsVui as parseAvcSpsVui } from './avc.ts';
import { annexB, type Codec, parseHvcC, parseSpsVui, type StreamConfig } from './hevc.ts';
import { FIELD, type Mark, MarkReader, NOLINES, REPEAT } from './marks.ts';
import { readVideoTrack, type VideoTrack } from './mp4.ts';
import { spansOf } from './plan.ts';
import { type ByteSource, RecordingError } from './source.ts';

/** Field pictures decoded at a time, when key pictures allow it: ~28 MB of 640x240 YUV420p fields. */
const BATCH_PICTURES = 120;
/** A GOP of more field pictures than this is rejected so decoding stays within browser Wasm memory. */
const MAX_RUN = 1800;
/** A progressive picture takes the memory of two field pictures, so half as many are decoded at a time. */
const FIELDS_PER_PROGRESSIVE_PICTURE = 2;

const NTSC_FIELD_HEIGHT = 240;
const PAL_FIELD_HEIGHT = 288;
const NTSC_FRAME_HEIGHT = 480;
const PAL_FRAME_HEIGHT = 576;
const H273_UNSPECIFIED = 2;

/** A run of pictures that starts at a key picture. */
export interface Batch {
  first: number;
  count: number;
}

/** Colour tags as numbers of ITU-T H.273, null where the stream leaves them open. `range`: 1 limited, 2 full. */
export interface Colour {
  matrix: number | null;
  primaries: number | null;
  transfer: number | null;
  range: number;
}

export interface Recording {
  track: VideoTrack;
  codec: Codec;
  config: StreamConfig;
  width: number;
  /** Lines of one field: the height of a picture, or half of it in a progressive recording. */
  height: number;
  /**
   * True when the pictures are full height (H.264, 640x480 or 640x576): each holds the lines of one field where
   * its mark says, and lines the recorder made up from them in between. False for field pictures (HEVC).
   */
  progressive: boolean;
  pictures: number;
  /** When it was made, in milliseconds since 1970: the date in the file's header. Where that holds none (null), the
   *  caller may put in the file's own date. The output is dated with it. */
  created: number | null;
  /** Per picture its mark, or null. */
  marks: (Mark | null)[];
  /** Field periods each picture lasts. */
  spans: number[];
  /** One field period, in units of `track.timescale`. */
  tick: number;
  /** Shape of a pixel of the pictures as recorded: [horizontal, vertical]. */
  sar: [number, number];
  colour: Colour;
  batches: Batch[];
}

const CODEC_NAMES: Record<string, string> = { avc1: 'H.264', avc3: 'H.264', av01: 'AV1', vp09: 'VP9', mp4v: 'MPEG-4' };

/** Reads the file's index and every picture's mark. `progress` is called with bytes read so far and in all. */
export function openRecording(src: ByteSource, progress?: (done: number, total: number) => void): Recording {
  const track = readVideoTrack(src);
  const { width } = track;
  const hevc = track.codec === 'hvc1' || track.codec === 'hev1';
  const fullHeight = track.height === NTSC_FRAME_HEIGHT || track.height === PAL_FRAME_HEIGHT;
  // The recorder's two kinds of file: field pictures in HEVC, or full-height pictures in H.264.
  const progressive = (track.codec === 'avc1' || track.codec === 'avc3') && fullHeight;
  const processed = new RecordingError(
    `Expected a recording from the goggles, but got ${CODEC_NAMES[track.codec] ?? track.codec} video without field marks — ` +
      `this file looks like it's already been processed.`,
  );
  if (!hevc && !progressive) {
    if (fullHeight) throw processed;
    throw new RecordingError(`Expected a recording from the goggles, but got ${CODEC_NAMES[track.codec] ?? track.codec} video.`);
  }
  if (hevc && track.height !== NTSC_FIELD_HEIGHT && track.height !== PAL_FIELD_HEIGHT) {
    throw new RecordingError(`Got ${width}×${track.height} video, but expected raw field recordings (240 or 288 pixels tall).`);
  }
  const header = progressive ? track.avcC : track.hvcC;
  if (!header) throw new RecordingError("This file's video header looks corrupted.");
  if (!track.sampleCount) throw new RecordingError('This file contains no video frames.');
  const codec: Codec = progressive ? 'h264' : 'hevc';
  const config = progressive ? parseAvcC(header) : parseHvcC(header);
  const height = progressive ? track.height / FIELDS_PER_PROGRESSIVE_PICTURE : track.height;

  if (progressive) {
    // Only its mark says which lines of a progressive picture were received, so every one needs it. A file whose
    // first picture has none is not one of the recorder's: most likely a video this tool made.
    const first = new MarkReader(config.lengthSize, codec);
    if (!first.sample(src.read(track.offsets[0]!, track.sizes[0]!))) throw new RecordingError('Frame 1 looks corrupted.');
    if (!first.marks[0]) throw processed;
  }
  if (track.reordered) {
    throw new RecordingError("This video uses reordered frames, which Visor DVR recordings don't produce.");
  }

  const reader = new MarkReader(config.lengthSize, codec, track);
  const last = track.sampleCount - 1;
  const total = track.offsets[last]! + track.sizes[last]!;
  for (let i = 0; i < track.sampleCount; i++) {
    if (!reader.sample(src.read(track.offsets[i]!, track.sizes[i]!))) {
      throw new RecordingError(`Frame ${i + 1} looks corrupted.`);
    }
    if (progress && (i & 255) === 0) progress(track.offsets[i]!, total);
  }
  if (reader.marks.length !== track.sampleCount) {
    throw new RecordingError(`Found ${reader.marks.length} frames in the video stream, but the MP4 lists ${track.sampleCount}.`);
  }
  if (progressive) {
    const lost = reader.marks.findIndex((m) => m === null || ((m.kind === FIELD || m.kind === REPEAT) && m.lines === NOLINES));
    if (lost >= 0) {
      throw new RecordingError(
        `Frame ${lost + 1} doesn't say which of its lines were received, so this recording can't be improved here — it plays as it is.`,
      );
    }
  }

  const { spans, tick } = spansOf(track.deltas);
  const vui = config.sps ? (progressive ? parseAvcSpsVui : parseSpsVui)(config.sps) : null;
  const tag = (v: number | null | undefined) => (v === null || v === undefined || v === H273_UNSPECIFIED ? null : v);
  const colour: Colour = {
    matrix: tag(vui?.matrix),
    primaries: tag(vui?.primaries),
    transfer: tag(vui?.transfer),
    range: vui?.fullRange ? 2 : 1,
  };
  const declared = track.pasp ?? vui?.sar ?? null;
  const sar: [number, number] = declared && declared[0] > 0 && declared[1] > 0 ? declared : progressive ? [1, 1] : [1, 2];

  return {
    track, codec, config, width, height, progressive, pictures: track.sampleCount, created: track.created, marks: reader.marks,
    spans, tick, sar, colour, batches: batchesOf(track, progressive ? FIELDS_PER_PROGRESSIVE_PICTURE : 1),
  };
}

/** Bytes of one picture of the recording as a decoder gives it (planar 4:2:0). */
export function pictureBytes(recording: Recording): number {
  return (recording.width * recording.track.height * 3) / 2;
}

/** `weight`: how many field pictures one picture of the recording takes the memory of. */
function batchesOf(track: VideoTrack, weight: number): Batch[] {
  if (!track.sync[0]) throw new RecordingError("This recording doesn't start with a keyframe.");
  const batches: Batch[] = [];
  let first = 0;
  let count = 0;
  let run = 0;
  for (let i = 0; i < track.sampleCount; i++) {
    if (track.sync[i]) {
      if (count && (count + runLength(track, i)) * weight > BATCH_PICTURES) {
        batches.push({ first, count });
        first = i;
        count = 0;
      }
      run = 0;
    }
    if (++run * weight > MAX_RUN) throw new RecordingError('Keyframes in this file are too far apart to decode in the browser.');
    count++;
  }
  if (count) batches.push({ first, count });
  return batches;
}

/** Pictures from the key picture `at` up to the next one. */
function runLength(track: VideoTrack, at: number): number {
  let n = 1;
  while (at + n < track.sampleCount && !track.sync[at + n]) n++;
  return n;
}

/** The pictures of one batch as a stream a decoder can take: parameter sets, then the NALs behind start codes. */
export function batchStream(recording: Recording, src: ByteSource, batch: Batch): Uint8Array {
  const { track } = recording;
  const samples: Uint8Array[] = [];
  for (let i = batch.first; i < batch.first + batch.count; i++) samples.push(src.read(track.offsets[i]!, track.sizes[i]!).slice());
  return annexB(recording.config, samples);
}
