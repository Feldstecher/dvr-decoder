/** What this tool needs from an H.264 stream as it lies in an MP4: its parameter sets and its colour tags. */
import { Bits, rbsp, readVui, type StreamConfig, type Vui } from './hevc.ts';
import { RecordingError } from './source.ts';

// ISO/IEC 14496-15 AVCDecoderConfigurationRecord & ITU-T H.264 constants.
const AVCC_HEADER_BYTES = 5;
const NAL_HEADER_BYTES = 1;
const CHROMA_444 = 3;
// profile_idc values whose sequence parameter set says more about its format before the frame numbers.
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

export function parseAvcC(data: Uint8Array): StreamConfig {
  const damaged = new RecordingError("This file's video header looks corrupted.");
  if (data.length <= AVCC_HEADER_BYTES) throw damaged;
  const lengthSize = (data[4]! & 3) + 1;
  const parameterSets: Uint8Array[] = [];
  let pos = AVCC_HEADER_BYTES;
  const sets = (count: number) => {
    for (let i = 0; i < count; i++) {
      if (pos + 2 > data.length) throw damaged;
      const length = (data[pos]! << 8) | data[pos + 1]!;
      pos += 2;
      if (pos + length > data.length) throw damaged;
      parameterSets.push(data.subarray(pos, pos + length));
      pos += length;
    }
  };
  sets(data[pos++]! & 31);                         // sequence parameter sets
  const sps = parameterSets[0] ?? null;
  if (pos >= data.length) throw damaged;
  sets(data[pos++]!);                              // picture parameter sets
  return { lengthSize, parameterSets, sps };
}

/** What the sequence parameter set says about colour and pixel shape; null when it says nothing or cannot be read. */
export function parseSpsVui(sps: Uint8Array): Vui | null {
  try {
    const r = new Bits(rbsp(sps, NAL_HEADER_BYTES));
    const profile = r.u(8);
    r.skip(16);                                    // constraint flags, level_idc
    r.ue();                                        // seq_parameter_set_id
    if (HIGH_PROFILES.has(profile)) {
      const chroma = r.ue();                       // chroma_format_idc
      if (chroma === CHROMA_444) r.skip(1);        // separate_colour_plane_flag
      r.ue();
      r.ue();                                      // bit depths
      r.skip(1);                                   // qpprime_y_zero_transform_bypass_flag
      if (r.u(1)) {                                // seq_scaling_matrix_present_flag
        for (let list = 0; list < (chroma === CHROMA_444 ? 12 : 8); list++) {
          if (!r.u(1)) continue;
          let last = 8;
          let next = 8;
          for (let i = 0; i < (list < 6 ? 16 : 64); i++) {
            if (next !== 0) next = (last + r.se() + 256) % 256;
            if (next !== 0) last = next;
          }
        }
      }
    }
    r.ue();                                        // log2_max_frame_num_minus4
    const orderType = r.ue();                      // pic_order_cnt_type
    if (orderType === 0) {
      r.ue();
    } else if (orderType === 1) {
      r.skip(1);
      r.se();
      r.se();
      const cycle = r.ue();
      for (let i = 0; i < cycle; i++) r.se();
    }
    r.ue();                                        // max_num_ref_frames
    r.skip(1);                                     // gaps_in_frame_num_value_allowed_flag
    r.ue();
    r.ue();                                        // width and height in macroblocks
    if (!r.u(1)) r.skip(1);                        // frame_mbs_only_flag, mb_adaptive_frame_field_flag
    r.skip(1);                                     // direct_8x8_inference_flag
    if (r.u(1)) for (let i = 0; i < 4; i++) r.ue();   // frame cropping
    if (!r.u(1)) return null;                      // vui_parameters_present_flag
    return readVui(r);
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
