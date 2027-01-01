/**
 * The voice model, in a process of its own (voice-check.ts). One JSON line in, { id, pcm }, 16 kHz mono 16 bit in base64;
 * one out, { id, score | null }. It ends when its input closes. A missing package or a bad model means no score.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

interface Stream { acceptWaveform(wave: { sampleRate: number; samples: Float32Array }): void; inputFinished(): void }
interface Extractor { createStream(): Stream; isReady(stream: Stream): boolean; compute(stream: Stream): Float32Array }
type Made = new (config: { model: string; numThreads: number; provider: string }) => Extractor;

const [folder, pack] = process.argv.slice(2);

/** Loaded by name at run time: the package is optional, and without it there is only no check. */
const extractor = (async (): Promise<Extractor> => {
  const loaded = await import(pack) as { default?: { SpeakerEmbeddingExtractor: Made }; SpeakerEmbeddingExtractor: Made };
  const Model = (loaded.default ?? loaded).SpeakerEmbeddingExtractor;
  return new Model({ model: join(folder, 'model.onnx'), numThreads: 2, provider: 'cpu' });
})().catch(() => null);

/** The cosine of the sound's voiceprint with his. */
function scoreOf(model: Extractor, pcm: Buffer): number | null {
  const samples = new Float32Array(pcm.length >> 1);
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  const stream = model.createStream();
  stream.acceptWaveform({ sampleRate: 16_000, samples });
  stream.inputFinished();
  if (!model.isReady(stream)) return null;
  const made = model.compute(stream);
  // Read each time: a new enrolment counts at once.
  const { vector } = JSON.parse(readFileSync(join(folder, 'print.json'), 'utf8')) as { vector: number[] };
  if (vector.length !== made.length) return null;
  let dot = 0;
  let square = 0;
  for (let i = 0; i < made.length; i++) { dot += made[i] * vector[i]; square += made[i] * made[i]; }
  return square > 0 ? dot / Math.sqrt(square) : null;
}

const lines = createInterface({ input: process.stdin });
lines.on('line', async (line) => {
  let id: number | undefined;
  let score: number | null = null;
  try {
    const asked = JSON.parse(line) as { id: number; pcm: string };
    id = asked.id;
    const model = await extractor;
    if (model) score = scoreOf(model, Buffer.from(asked.pcm, 'base64'));
  } catch { /* no score */ }
  process.stdout.write(JSON.stringify({ id, score }) + '\n');
});
lines.on('close', () => process.exit(0));
