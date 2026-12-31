/**
 * Reads the codecs and audio rate straight out of the MP4 boxes.
 *
 * TikTok wants H.264 video and AAC audio at 48 kHz; anything else gets
 * re-processed on their side and shows up as a laggy upload. The recorder's
 * MIME type is only a claim, so the finished file is inspected for real:
 * the `stsd` sample entries carry the codec fourcc, and the `mp4a` entry
 * carries the sample rate and channel count.
 *
 * `moov` is at the front of a faststart or fragmented file and at the *end* of
 * an ordinary one, so both ends are scanned.
 */

export interface Mp4Spec {
  video: string;
  audio: string;
  audioSampleRate: number;
  audioChannels: number;
  /** Fragmented MP4 — every player copes, but progressive is the safer upload. */
  fragmented: boolean;
}

const SCAN_BYTES = 2 * 1024 * 1024;

const VIDEO_FOURCCS = ['avc1', 'avc3', 'hvc1', 'hev1', 'vp09', 'av01'];

function findAscii(bytes: Uint8Array, needle: string, from = 0): number {
  const first = needle.charCodeAt(0);
  const limit = bytes.length - needle.length;
  for (let i = Math.max(0, from); i <= limit; i += 1) {
    if (bytes[i] !== first) continue;
    let hit = true;
    for (let j = 1; j < needle.length; j += 1) {
      if (bytes[i + j] !== needle.charCodeAt(j)) {
        hit = false;
        break;
      }
    }
    if (hit) return i;
  }
  return -1;
}

/** A fourcc only counts when it is the type of a plausible box header. */
function boxSizeAt(bytes: Uint8Array, fourccAt: number): number {
  const at = fourccAt - 4;
  if (at < 0 || at + 4 > bytes.length) return 0;
  return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function findBox(bytes: Uint8Array, fourcc: string, maxSize: number): number {
  let from = 0;
  for (;;) {
    const at = findAscii(bytes, fourcc, from);
    if (at === -1) return -1;
    const size = boxSizeAt(bytes, at);
    if (size >= 8 && size <= maxSize) return at;
    from = at + 1;
  }
}

function scan(bytes: Uint8Array): Mp4Spec {
  const spec: Mp4Spec = {
    video: '',
    audio: '',
    audioSampleRate: 0,
    audioChannels: 0,
    fragmented: findAscii(bytes, 'moof') !== -1,
  };

  for (const fourcc of VIDEO_FOURCCS) {
    if (findBox(bytes, fourcc, 8192) !== -1) {
      spec.video = fourcc;
      break;
    }
  }

  const audioAt = findBox(bytes, 'mp4a', 4096);
  if (audioAt !== -1) {
    spec.audio = 'mp4a';
    // Box header (8) + 6 reserved + 2 data_reference_index, then the audio
    // sample entry: 8 bytes of version/vendor, channels, sample size, two
    // reserved shorts, then the rate as 16.16 fixed point.
    const boxStart = audioAt - 4;
    const channelAt = boxStart + 24;
    const rateAt = boxStart + 32;
    if (rateAt + 4 <= bytes.length) {
      const raw =
        ((bytes[rateAt] << 24) | (bytes[rateAt + 1] << 16) | (bytes[rateAt + 2] << 8) | bytes[rateAt + 3]) >>> 0;
      const rate = raw >>> 16;
      if (rate > 8000 && rate < 192000) spec.audioSampleRate = rate;
      if (channelAt + 2 <= bytes.length) {
        spec.audioChannels = (bytes[channelAt] << 8) | bytes[channelAt + 1];
      }
    }
  }

  return spec;
}

async function readRange(blob: Blob, start: number, end: number): Promise<Uint8Array | null> {
  try {
    const slice = blob.slice(start, Math.min(end, blob.size));
    return new Uint8Array(await slice.arrayBuffer());
  } catch {
    return null;
  }
}

export async function inspectMp4(blob: Blob): Promise<Mp4Spec> {
  const empty: Mp4Spec = {
    video: '',
    audio: '',
    audioSampleRate: 0,
    audioChannels: 0,
    fragmented: false,
  };
  if (!blob.size) return empty;

  const head = await readRange(blob, 0, SCAN_BYTES);
  const tail = blob.size > SCAN_BYTES ? await readRange(blob, blob.size - SCAN_BYTES, blob.size) : null;

  const parts = [head, tail].filter((part): part is Uint8Array => Boolean(part));
  if (!parts.length) return empty;

  const merged = empty;
  for (const part of parts) {
    const spec = scan(part);
    merged.video ||= spec.video;
    merged.audio ||= spec.audio;
    merged.audioSampleRate ||= spec.audioSampleRate;
    merged.audioChannels ||= spec.audioChannels;
    merged.fragmented ||= spec.fragmented;
  }
  return merged;
}

const PRETTY: Record<string, string> = {
  avc1: 'H.264',
  avc3: 'H.264',
  hvc1: 'HEVC',
  hev1: 'HEVC',
  vp09: 'VP9',
  av01: 'AV1',
  mp4a: 'AAC',
};

export function describeSpec(spec: Mp4Spec): string {
  const video = PRETTY[spec.video] ?? (spec.video ? spec.video : 'unknown video');
  const audio = spec.audio
    ? `${PRETTY[spec.audio] ?? spec.audio}${spec.audioSampleRate ? ` ${Math.round(spec.audioSampleRate / 100) / 10} kHz` : ''}`
    : 'no audio';
  return `${video} · ${audio}`;
}

/** The TikTok-friendly combination: H.264 video, AAC audio at 48 kHz. */
export function isUploadReady(spec: Mp4Spec, expectAudio: boolean): boolean {
  if (spec.video !== 'avc1' && spec.video !== 'avc3') return false;
  if (!expectAudio) return true;
  return spec.audio === 'mp4a' && Math.round(spec.audioSampleRate) === 48000;
}
