import { mkdir, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from './process.js';
import { ytdlpPath } from './config.js';
import { ytdlpArgs } from './ytdlp.js';
import type { Source } from './types.js';

export async function prepareAudio(source: Source, directory: string, signal: AbortSignal) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let input = source.location;
  if (source.kind !== 'file') {
    await run(ytdlpPath(), [...ytdlpArgs(), '--no-playlist', '--no-progress',
      ...(source.referer ? ['--referer', source.referer] : []),
      '--retries', '3', '--fragment-retries', '3', '--match-filter', '!is_live',
      '-f', 'bestaudio/best', '-o', join(directory, 'source.%(ext)s'), '--', source.mediaUrl ?? source.location], { signal });
    const downloaded = (await readdir(directory)).find(name => /^source\./.test(name) && !/\.(part|ytdl|temp)$/.test(name));
    if (!downloaded) throw new Error('No audio was downloaded. This video may be live or unavailable.');
    input = join(directory, downloaded);
  }
  const wav = join(directory, 'audio.wav');
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', input,
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav], { signal });
  const raw = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', wav], { signal });
  const duration = Number(raw);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('The file contains no readable audio.');
  return { path: wav, duration, directory };
}
export async function sliceAudio(input: string, output: string, start: number, length: number, signal: AbortSignal) {
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-ss', String(start), '-i', input,
    '-t', String(length), '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', output], { signal });
}

const SAMPLE_RATE = 16000;
const FRAME = 800; // 50 ms
const SMOOTH = 6; // loudness is averaged over 300 ms, so a cut lands in a pause rather than between syllables
const SEARCH_SHARE = 8; // a cut is looked for in the last eighth of a part

export function quietestSample(samples: Int16Array, lo: number, hi: number): number {
  const frames = Math.floor(samples.length / FRAME);
  const energy = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * FRAME; i < (f + 1) * FRAME; i++) sum += samples[i]! * samples[i]!;
    energy[f] = sum;
  }
  let best = Math.floor(lo / FRAME), lowest = Infinity;
  for (let f = Math.floor(lo / FRAME); f < Math.min(frames, Math.floor(hi / FRAME)); f++) {
    let sum = 0;
    // Frames outside the recording are left out instead of counted as silence, which would pull a cut to its edges.
    const from = Math.max(0, f - SMOOTH / 2), to = Math.min(frames, f + SMOOTH / 2);
    for (let k = from; k < to; k++) sum += energy[k]!;
    if (sum / (to - from) < lowest) { lowest = sum / (to - from); best = f; }
  }
  return best * FRAME + FRAME / 2;
}

// Times at which to cut a recording into parts of at most chunkSeconds, each cut at the quietest moment shortly
// before the limit. Parts cut in a pause need no overlap, so no word is transcribed twice or dropped at a cut.
export async function cutPoints(path: string, duration: number, chunkSeconds: number): Promise<number[]> {
  const cuts: number[] = [];
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(4096);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    let data = -1;
    if (bytesRead >= 44 && header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WAVE') {
      for (let at = 12; at + 8 <= bytesRead; at += 8 + header.readUInt32LE(at + 4) + (header.readUInt32LE(at + 4) % 2)) {
        if (header.toString('latin1', at, at + 4) === 'data') { data = at + 8; break; }
      }
    }
    const search = chunkSeconds / SEARCH_SHARE;
    for (let start = 0; duration - start > chunkSeconds + 0.02;) {
      let cut = start + chunkSeconds;
      if (data >= 0) {
        // The window plus a little audio on both sides for the loudness average.
        const first = Math.max(0, Math.round((cut - search) * SAMPLE_RATE) - SMOOTH * FRAME);
        const bytes = Buffer.alloc((Math.round(search * SAMPLE_RATE) + 2 * SMOOTH * FRAME) * 2);
        const read = (await file.read(bytes, 0, bytes.length, data + first * 2)).bytesRead;
        const samples = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(read / 2));
        const lo = Math.round((cut - search) * SAMPLE_RATE) - first;
        cut = (first + quietestSample(samples, lo, lo + Math.round(search * SAMPLE_RATE))) / SAMPLE_RATE;
      }
      cuts.push(cut);
      start = cut;
    }
  } finally {
    await file.close();
  }
  return cuts;
}
