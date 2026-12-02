import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_SETTINGS, MODELS, modelFilename, requirePinnedRevision, settingsFor } from '../src/config.js';
import { cues, render, timestamp, exportTranscript } from '../src/export.js';
import { cacheKey, cleanTerminal, safeName } from '../src/util.js';
import { localSources } from '../src/sources.js';
import { mediaUrl } from '../src/feeds.js';
import { parseRecognition } from '../src/engine.js';
import { cutPoints } from '../src/media.js';
import { offsetWords } from '../src/pipeline.js';
import { acquireLock } from '../src/lock.js';
import type { Transcript } from '../src/types.js';

const transcript: Transcript = { schemaVersion: 1, source: { id: 'youtube:abc', kind: 'url', title: '../../Hej: Sverige', location: 'https://youtube.com/watch?v=abc', fingerprint: 'abc' },
  model: { id: DEFAULT_SETTINGS.model, revision: DEFAULT_SETTINGS.revision, license: 'CC-BY-4.0' },
  settings: DEFAULT_SETTINGS, duration: 4, processingSeconds: 1, createdAt: '2026-09-23T12:00:00.000Z',
  text: 'Hej Sverige. Tack!', words: [ { start: 0, end: 0.4, text: 'Hej' }, { start: 0.5, end: 1, text: 'Sverige.' }, { start: 3, end: 4, text: 'Tack!' } ] };

test('subtitle exports preserve timestamps, sentence breaks, and Unicode', () => {
  assert.equal(timestamp(3599.9996, ','), '01:00:00,000');
  assert.equal(timestamp(366100.05), '101:41:40.050');
  assert.deepEqual(cues(transcript.words), [ { start: 0, end: 1, text: 'Hej Sverige.' }, { start: 3, end: 4, text: 'Tack!' } ]);
  assert.match(render(transcript, 'srt'), /1\n00:00:00,000 --> 00:00:01,000\nHej Sverige\./);
  assert.match(render(transcript, 'vtt'), /^WEBVTT\n\n00:00:00.000/);
  assert.equal(render({ ...transcript, text: '', words: [] }, 'vtt'), 'WEBVTT\n\n');
  const words = Array.from({ length: 40 }, (_, i) => ({ start: i * 0.25, end: (i + 1) * 0.25, text: 'inspelningar' }));
  for (const cue of cues(words)) { assert.ok(cue.text.split('\n').length <= 2); assert.ok(cue.end - cue.start <= 6); }
});

test('canonical JSON is always exported and filenames stay in the output directory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pianissimo-export-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = await exportTranscript(transcript, dir, ['txt', 'srt'], 'a'.repeat(64));
  assert.equal(files.length, 3);
  for (const file of files) assert.equal(dirname(file), dir);
  assert.equal(JSON.parse(await readFile(files[0]!, 'utf8')).model.revision, DEFAULT_SETTINGS.revision);
  assert.ok(!safeName('../bad\\name:*').includes('/'));
});

test('cache separates revisions, input content, and inference settings', () => {
  const key = cacheKey(transcript.source, DEFAULT_SETTINGS);
  assert.notEqual(key, cacheKey(transcript.source, { ...DEFAULT_SETTINGS, revision: 'b'.repeat(40) }));
  assert.notEqual(key, cacheKey(transcript.source, { ...DEFAULT_SETTINGS, chunkSeconds: 60 }));
  assert.notEqual(key, cacheKey({ ...transcript.source, fingerprint: 'changed' }, DEFAULT_SETTINGS));
});

test('Swedish settings and cache keys are unchanged; Danish uses its own model and pieces', () => {
  assert.equal(JSON.stringify(settingsFor('sv')), JSON.stringify(DEFAULT_SETTINGS));
  const danish = settingsFor('da');
  assert.equal(danish.model, 'KlangAI/pianissimo-da');
  assert.equal(danish.chunkSeconds, 120);
  assert.equal(modelFilename(danish.model), 'pianissimo-da.nemo');
  assert.equal(modelFilename(DEFAULT_SETTINGS.model), 'pianissimo-sv.nemo');
  assert.notEqual(cacheKey(transcript.source, danish), cacheKey(transcript.source, DEFAULT_SETTINGS));
});

test('parts are cut in a pause and their words keep global timestamps', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pianissimo-cuts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // 50 seconds of tone with one second of silence from 18 s and from 36 s.
  const samples = new Int16Array(50 * 16000).map((_, i) => Math.round(8000 * Math.sin(i / 5)));
  samples.fill(0, 18 * 16000, 19 * 16000); samples.fill(0, 36 * 16000, 37 * 16000);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + samples.byteLength, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
  header.writeUInt32LE(samples.byteLength, 40);
  const wav = join(dir, 'audio.wav');
  await writeFile(wav, Buffer.concat([header, Buffer.from(samples.buffer)]));
  const cuts = await cutPoints(wav, 50, 20);
  assert.equal(cuts.length, 2);
  assert.ok(cuts[0]! > 18.1 && cuts[0]! < 18.9, `first cut at ${cuts[0]}`);
  assert.ok(cuts[1]! > 36.1 && cuts[1]! < 36.9, `second cut at ${cuts[1]}`);
  assert.deepEqual(await cutPoints(wav, 20.01, 20), []);
  assert.deepEqual(offsetWords([{ text: 'ett', start: 1, end: 2 }, { text: 'två', start: 2, end: 3.5 }], 17.5, 18.5, 20.8),
    [{ text: 'ett', start: 18.5, end: 19.5 }, { text: 'två', start: 19.5, end: 20.8 }]);
  // A cut inside a word: both parts hear it whole, and only the part holding its midpoint keeps it.
  const left = offsetWords([{ text: 'ett', start: 118.8, end: 119.6 }, { text: 'två', start: 119.7, end: 120.4 }], 0, 0, 119.95);
  const right = offsetWords([{ text: 'två', start: 0.75, end: 1.45 }, { text: 'tre', start: 1.5, end: 2 }], 118.95, 119.95, 240);
  assert.deepEqual([...left, ...right].map(word => word.text), ['ett', 'två', 'tre']);
  assert.throws(() => parseRecognition({ text: 'hi', words: [] }), /no word timestamps/);
  assert.throws(() => parseRecognition({ text: 'hi', words: [{ text: 'hi', start: NaN, end: 2 }] }), /invalid word timestamps/);
});

test('local folders ignore symlink loops, hash content, and respect recursion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pianissimo-sources-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'sub'));
  await writeFile(join(dir, 'clip.wav'), 'first'); await writeFile(join(dir, 'notes.txt'), 'ignore');
  await writeFile(join(dir, 'sub', 'clip.MP3'), 'second');
  await symlink(dir, join(dir, 'sub', 'loop'));
  const signal = new AbortController().signal;
  const shallow = await localSources(dir, false, signal);
  assert.equal(shallow.length, 1);
  assert.equal((await localSources(dir, true, signal)).length, 2);
  await writeFile(join(dir, 'clip.wav'), 'other');
  assert.notEqual((await localSources(dir, false, signal))[0]!.fingerprint, shallow[0]!.fingerprint);
});

test('media URLs reject unexpected protocols and credentials', () => {
  assert.equal(mediaUrl('http://youtu.be/abc'), 'http://youtu.be/abc');
  for (const value of ['file:///tmp/a', 'https://user:pass@youtube.com/a', '--exec=evil']) assert.throws(() => mediaUrl(value));
  assert.equal(cleanTerminal('\x1b[31mhello\x1b[0m\x1b]0;title\x07\nworld'), 'hello world');
});

test('run lock excludes concurrent runners and releases cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pianissimo-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const unlock = await acquireLock(dir);
  await assert.rejects(acquireLock(dir), /Another Pianissimo/);
  await unlock();
  await (await acquireLock(dir))();
});

test('Unicode export names fit byte-limited filesystems and retain whole code points', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pianissimo-unicode-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const title of ['語'.repeat(90), '🎙'.repeat(90), 'å'.repeat(90)]) {
    const name = safeName(title);
    assert.ok(Buffer.byteLength(name) <= 160);
    assert.equal(Buffer.from(name).toString('utf8'), name);
    const files = await exportTranscript({ ...transcript, source: { ...transcript.source, title } }, dir, ['txt'], 'b'.repeat(64));
    for (const file of files) {
      assert.ok(Buffer.byteLength(file.slice(dir.length + 1)) <= 255);
      assert.ok((await readFile(file, 'utf8')).length > 0);
    }
  }
});

test('Bokmål and Nynorsk share the Norwegian model but never share cached transcripts', () => {
  const bokmal = settingsFor('nb'), nynorsk = settingsFor('nn');
  assert.equal(bokmal.model, 'KlangAI/pianissimo-no');
  assert.equal(nynorsk.model, bokmal.model);
  assert.equal(bokmal.revision, nynorsk.revision);
  assert.equal(modelFilename(bokmal.model), 'pianissimo-no.nemo');
  assert.equal(bokmal.chunkSeconds, 120);
  assert.equal(bokmal.targetLang, 'nb'); assert.equal(nynorsk.targetLang, 'nn');
  assert.equal(settingsFor('da').targetLang, undefined);
  assert.notEqual(cacheKey(transcript.source, bokmal), cacheKey(transcript.source, nynorsk));
  assert.match(render({ ...transcript, settings: nynorsk }, 'md'), /Model: .*, nn\)/);
});

test('unpinned model revisions are refused before anything is downloaded', () => {
  assert.throws(() => requirePinnedRevision('KlangAI/pianissimo-no', 'main'), /no published revision/);
  requirePinnedRevision(MODELS.sv.id, MODELS.sv.revision);
});

test('every model is pinned to a published commit', () => {
  for (const model of Object.values(MODELS)) assert.match(model.revision, /^[a-f0-9]{40}$/, model.id);
});
