import { z } from 'zod';
import { chunkCues } from '../core/transcript';
import type { AiRequest, AiResult, VocabMark } from '../shared/types';
import type { JsonClient, ProgressCallback } from './ai-service';
import { assertNotAborted } from './client';

const instructions =
  'Return {"marks":[{"line":0,"phrase":"exact English span","kind":"slang","gloss":"简短中文释义"}]}. ' +
  'Help a B1–B2 learner understand spoken English in context. Be selective. Leave most words untouched. ' +
  'Choose up to 36 highlights in this batch, at most two per line. An empty array is fine. ' +
  'Copy the supplied line number and an exact contiguous phrase from that line. Never paraphrase the phrase. ' +
  'Use "slang" for slang and nonliteral idioms only when used figuratively. Explain what it means here and flag rude or dated usage. ' +
  'Use "focus" for high-value everyday phrases, collocations and reusable sentence patterns worth imitating, e.g. "wouldn’t have" with a past participle. ' +
  'Use "optional" sparingly for incidental proper names and obscure jargon that can safely be skipped. Never downplay a key topic, negation or common grammar. ' +
  'Prefer whole expressions. Avoid repeated highlights. Give each a brief Simplified Chinese gloss in context (under 24 characters).';

const candidate = z.object({
  line: z.number().int().nonnegative(),
  phrase: z.string().trim().min(1).max(100),
  kind: z.enum(['slang', 'focus', 'optional']),
  gloss: z.string().trim().min(1).max(64),
});
const response = z.object({ marks: z.array(candidate.nullable().catch(null)).max(150) });
const priority = { slang: 0, focus: 1, optional: 2 };

function locate(text: string, phrase: string) {
  const literal = phrase
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/['’]/g, "['’]")
    .replace(/\s+/g, '\\s+');
  return new RegExp("(?<![\\p{L}\\p{N}_'’])" + literal + "(?![\\p{L}\\p{N}_'’])", 'iu').exec(text);
}

export async function markVocabulary(
  request: Extract<AiRequest, { task: 'vocab' }>,
  client: JsonClient,
  signal: AbortSignal,
  progress: ProgressCallback,
  boundary: string,
): Promise<AiResult> {
  const cues = request.transcript.cues;
  let nextLine = 0;
  const batches = chunkCues(cues, 6500)
    .flatMap((chunk) =>
      Array.from({ length: Math.ceil(chunk.length / 60) }, (_, i) =>
        chunk.slice(i * 60, i * 60 + 60),
      ),
    )
    .map((batch) => {
      const offset = nextLine;
      nextLine += batch.length;
      return { batch, offset };
    });
  // Start with the current passage, then wrap around. Indices stay relative to the full video.
  const first = batches.findIndex(
    ({ batch }) => (batch.at(-1)?.end ?? 0) > request.video.currentTime,
  );
  if (first > 0) batches.push(...batches.splice(0, first));
  const marks: VocabMark[] = [];
  for (const [index, { batch, offset }] of batches.entries()) {
    assertNotAborted(signal);
    const label = 'Marking vocabulary…';
    progress({ label, completed: index, total: batches.length });
    const data = { sourceCues: batch.map(({ text }, i) => ({ line: offset + i, text })) };
    const result = await client.json(boundary + '\n' + instructions, data, response, signal, {
      timeoutMs: 60000,
      maxTokens: 3500,
    });
    assertNotAborted(signal);
    const accepted: VocabMark[] = [];
    const sorted = result.marks
      .filter((m) => m !== null)
      .sort((a, b) => priority[a.kind] - priority[b.kind] || b.phrase.length - a.phrase.length);
    for (const { line, phrase, kind, gloss } of sorted) {
      const cue = batch[line - offset];
      if (!cue || !/[a-z]/i.test(phrase) || !/\p{Script=Han}/u.test(gloss)) continue;
      const match = locate(cue.text, phrase);
      if (!match) continue;
      const at = match.index;
      const end = at + match[0].length;
      const existing = accepted.filter((item) => item.line === line);
      if (existing.length >= 2 || existing.some((item) => at < item.end && item.at < end)) continue;
      accepted.push({ line, at, end, kind, gloss });
      if (accepted.length === 36) break;
    }
    marks.push(...accepted);
    progress({ label, completed: index + 1, total: batches.length, vocab: accepted });
  }
  return { task: 'vocab', marks };
}
