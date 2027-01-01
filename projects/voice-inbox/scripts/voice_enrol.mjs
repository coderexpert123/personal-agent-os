#!/usr/bin/env node
/**
 * Makes the operator's voiceprint for live mode (src/voice-check.ts):
 *   node scripts/voice_enrol.mjs --model <onnx> --out <dir>/voice <wav files or folders...>
 * 16 kHz mono 16-bit WAV only. Prints counts and the spread of scores, nothing about what was said.
 */
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const RATE = 16_000;
const WINDOW = 5 * RATE;
const LEAST = 2 * RATE;
/** A file scoring under this against them all is left out: noise, or somebody else. */
const OUTLIER = 0.5;

const fail = (why) => { console.error(why); process.exit(1); };
const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};
const model = option('--model');
const out = option('--out');
if (!model || !out || args.length === 0) fail('usage: node scripts/voice_enrol.mjs --model <onnx> --out <dir>/voice <wav files or folders...>');

const found = (path) => (statSync(path).isDirectory()
  ? readdirSync(path, { recursive: true }).map((name) => join(path, String(name))).filter((file) => /\.wav$/i.test(file) && statSync(file).isFile())
  : [path]);

/** The samples of a 16 kHz mono 16-bit WAV; null for anything else. */
function samplesOf(wav) {
  if (wav.length < 12 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE') return null;
  let right = false;
  for (let at = 12; at + 8 <= wav.length;) {
    const name = wav.toString('latin1', at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    if (name === 'fmt ') right = wav.readUInt16LE(at + 8) === 1 && wav.readUInt16LE(at + 10) === 1 && wav.readUInt32LE(at + 12) === RATE && wav.readUInt16LE(at + 22) === 16;
    if (name === 'data') {
      if (!right) return null;
      const data = wav.subarray(at + 8, Math.min(wav.length, at + 8 + size));
      const samples = new Float32Array(data.length >> 1);
      for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2) / 32768;
      return samples;
    }
    at += 8 + size + (size % 2);
  }
  return null;
}

const files = args.flatMap(found);
const sounds = files.map((file) => ({ file, samples: samplesOf(readFileSync(file)) }));
const refused = sounds.filter((one) => one.samples === null).map((one) => one.file);
if (refused.length) fail('not 16 kHz mono 16-bit WAV:\n' + refused.join('\n'));

const sherpa = (await import('sherpa-onnx-node')).default;
const extractor = new sherpa.SpeakerEmbeddingExtractor({ model: resolve(model), numThreads: 2, provider: 'cpu' });

const unit = (vector) => {
  const length = Math.hypot(...vector) || 1;
  return vector.map((x) => x / length);
};
const mean = (vectors) => unit(vectors[0].map((_, i) => vectors.reduce((sum, vector) => sum + vector[i], 0) / vectors.length));
function printOf(samples) {
  const stream = extractor.createStream();
  stream.acceptWaveform({ sampleRate: RATE, samples });
  stream.inputFinished();
  return extractor.isReady(stream) ? unit(Array.from(extractor.compute(stream))) : null;
}

const prints = [];
let short = 0;
for (const { samples } of sounds) {
  const windows = [];
  for (let at = 0; samples.length - at >= LEAST; at += WINDOW) {
    const made = printOf(samples.subarray(at, Math.min(samples.length, at + WINDOW)));
    if (made) windows.push(made);
  }
  if (windows.length) prints.push(mean(windows));
  else short++;
}
if (prints.length === 0) fail('no file with 2 s of sound or more');

const scoreWith = (vector) => (print) => print.reduce((sum, x, i) => sum + x * vector[i], 0);
const first = mean(prints);
const kept = prints.filter((print) => scoreWith(first)(print) >= OUTLIER);
if (kept.length === 0) fail('the files do not sound like one voice: nothing written');
const vector = mean(kept);

mkdirSync(out, { recursive: true, mode: 0o700 });
chmodSync(out, 0o700);
copyFileSync(model, join(out, 'model.onnx'));
writeFileSync(join(out, 'print.json'), JSON.stringify({ vector, made: new Date().toISOString().slice(0, 10), clips: kept.length }), { mode: 0o600 });
for (const name of ['model.onnx', 'print.json']) chmodSync(join(out, name), 0o600);

const scores = kept.map(scoreWith(vector)).sort((a, b) => a - b);
const at = (share) => scores[Math.round(share * (scores.length - 1))].toFixed(2);
console.log(`files ${files.length}, used ${kept.length}, too short ${short}, left out ${prints.length - kept.length}`);
console.log(`scores: lowest ${at(0)}, tenth ${at(0.1)}, middle ${at(0.5)}, highest ${at(1)}`);
