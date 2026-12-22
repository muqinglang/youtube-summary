import { z } from 'zod';
import type { AiRequest, AiResult, Cue, ListeningPick } from '../shared/types';
import type { JsonClient, ProgressCallback } from './ai-service';
import { AiError, assertNotAborted } from './client';

const prompt = `Choose the best English listening passages from sourceCues, in order of usefulness.
Each row is [index, start seconds, end seconds, English sentence]. Return JSON only:
{"picks":[{"first":0,"last":10,"title":"...","level":"B1","reason":"...","phrases":["...","...","..."],"score":90}]}
first and last are inclusive row indices, never seconds. Choose 3–5 non-overlapping, self-contained
conversations or stories, each 60–120 seconds (prefer nearly two minutes). Use fewer for short
videos, even a single shorter passage if necessary. Avoid introductions, ads, music and long silences.
Prefer practical exchanges, useful expressions and manageable speech density. You only have text,
so never claim to hear the audio. Use a short specific English title, estimated CEFR A1–C2,
one short sentence in Simplified Chinese explaining what to listen for, and 3–5 distinct reusable
English phrases copied VERBATIM from the chosen rows. Score learning value from 0 to 100.`;

const response = z.object({
  picks: z
    .array(
      z.object({
        first: z.coerce.number().int().nonnegative(),
        last: z.coerce.number().int().nonnegative(),
        title: z.string().trim().min(1).max(120),
        level: z.enum(['A1', 'A2', 'B1', 'B2', 'C1', 'C2']),
        reason: z.string().trim().min(1).max(350),
        phrases: z.array(z.string().trim().min(1).max(100)).min(1).max(8),
        score: z.number().min(0).max(100).catch(50),
      }),
    )
    .min(1)
    .max(10),
});

type Candidate = z.infer<typeof response>['picks'][number];
type Row = [number, number, number, string];

// Work from actual sentences throughout, even for videos too long for one context.
function batches(cues: Cue[], limit: number): Row[][] {
  const result: Row[][] = [];
  let rows: Row[] = [];
  let size = 0;
  cues.forEach(({ start, end, text }, index) => {
    const row: Row = [index, +start.toFixed(2), +end.toFixed(2), text];
    const length = JSON.stringify(row).length + 1;
    if (rows.length && size + length > limit) {
      result.push(rows);
      rows = [];
      size = 0;
    }
    rows.push(row);
    size += length;
  });
  if (rows.length) result.push(rows);
  return result;
}

function normalized(text: string): string {
  return (
    ' ' +
    text
      .toLowerCase()
      .replace(/[’‘]/g, "'")
      .replace(/[^a-z0-9']+/g, ' ')
      .trim() +
    ' '
  );
}

function resolvePick(
  item: Candidate,
  cues: Cue[],
  rows: Row[],
  duration: number,
): ListeningPick | undefined {
  const { first, last, title, level, reason } = item;
  const final = rows.at(-1)![0];
  if (first < rows[0]![0] || last < first || last > final) return;
  const start = cues[first]!.start;
  const minimum = rows.at(-1)![2] - rows[0]![1] >= 60 ? 60 : 0;
  let end = start;
  let text = '';
  // Repair overlong or short model selections at sentence boundaries, never mid-word.
  for (let i = first; i <= final && (i <= last || end - start < minimum); i++) {
    const cue = cues[i]!;
    const until = Math.min(cue.end, duration || Infinity);
    if (cue.start - end > 8 || until - start > 120 || until <= cue.start) break;
    end = Math.max(end, until);
    text += ' ' + cue.text;
  }
  if (end <= start || end - start < minimum) return;
  const spoken = normalized(text);
  const phrases = new Map<string, string>();
  for (const phrase of item.phrases) {
    const key = normalized(phrase);
    if (/[a-z]/.test(key) && spoken.includes(key) && !phrases.has(key)) phrases.set(key, phrase);
  }
  if (!phrases.size) return;
  return { start, end, title, level, reason, phrases: [...phrases.values()].slice(0, 5) };
}

export async function recommendListening(
  request: Extract<AiRequest, { task: 'picks' }>,
  client: JsonClient,
  signal: AbortSignal,
  progress: ProgressCallback,
  custom: boolean,
  boundary: string,
): Promise<AiResult> {
  const { cues } = request.transcript;
  const groups = batches(cues, custom ? 28000 : 140000);
  const candidates: { pick: ListeningPick; score: number }[] = [];
  for (const [index, rows] of groups.entries()) {
    assertNotAborted(signal);
    progress({ completed: index, total: groups.length, label: 'Finding listening clips' });
    const result = await client.json(
      boundary + '\n' + prompt,
      {
        videoTitle: request.video.title,
        sourceCues: rows,
      },
      response,
      signal,
      { timeoutMs: 90000, maxTokens: 2400 },
    );
    assertNotAborted(signal);
    for (const item of result.picks) {
      const pick = resolvePick(item, cues, rows, request.video.duration);
      if (pick) candidates.push({ pick, score: item.score });
    }
  }
  const picks: ListeningPick[] = [];
  for (const { pick } of candidates.sort((a, b) => b.score - a.score)) {
    if (!picks.some((other) => other.start < pick.end && pick.start < other.end)) picks.push(pick);
    if (picks.length === 5) break;
  }
  if (!picks.length)
    throw new AiError(
      'No usable listening clips matched the subtitles. Try again or select a clip manually.',
    );
  progress({ completed: groups.length, total: groups.length, label: 'Listening clips ready' });
  return { task: 'picks', picks };
}
