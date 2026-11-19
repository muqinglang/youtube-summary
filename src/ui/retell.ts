import type { RetellReview } from '../shared/types';
import type { Cloud } from './notes';

/** One retelling and how it was reviewed. Never edited after it is made, only added to. */
export interface RetellAttempt {
  id: string;
  /** The guided question answered, or empty for the whole video. */
  question: string;
  /** Where the video answers the question, so it can be watched again. */
  start?: number;
  text: string;
  review: RetellReview;
  createdAt: number;
}

interface Stored {
  title: string;
  attempts: RetellAttempt[];
  updatedAt: number;
}

const PREFIX = 'retell:';
const MAX_ATTEMPTS = 200;

function key(videoId: string): string {
  return `${PREFIX}${videoId}`;
}

/** The account is a trust boundary: only well-formed attempts reach the page. */
function isAttempt(value: unknown): value is RetellAttempt {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  const review = entry.review as Record<string, unknown> | null;
  return (
    typeof entry.id === 'string' &&
    typeof entry.question === 'string' &&
    typeof entry.text === 'string' &&
    Number.isFinite(entry.createdAt) &&
    typeof review === 'object' &&
    review !== null &&
    ['clear', 'partial', 'unclear'].includes(review.verdict as string) &&
    typeof review.feedback === 'string' &&
    Array.isArray(review.missed) &&
    Array.isArray(review.corrections) &&
    typeof review.better === 'string'
  );
}

function parse(value: unknown): Stored | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const stored = value as Partial<Stored>;
  if (!Array.isArray(stored.attempts)) return undefined;
  return {
    title: typeof stored.title === 'string' ? stored.title : '',
    attempts: stored.attempts.filter(isAttempt),
    updatedAt: Number.isFinite(stored.updatedAt) ? stored.updatedAt! : 0,
  };
}

/** Attempts are only ever added, so two machines' lists combine by id without conflict. */
function merge(...lists: RetellAttempt[][]): RetellAttempt[] {
  const byId = new Map<string, RetellAttempt>();
  for (const attempt of lists.flat()) byId.set(attempt.id, attempt);
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_ATTEMPTS);
}

async function readStored(videoId: string): Promise<Stored | undefined> {
  return parse((await chrome.storage.local.get(key(videoId)))[key(videoId)]);
}

/** Newest first. */
export async function readAttempts(videoId: string): Promise<RetellAttempt[]> {
  return (await readStored(videoId))?.attempts ?? [];
}

export async function addAttempt(
  videoId: string,
  title: string,
  attempt: RetellAttempt,
): Promise<void> {
  const stored = await readStored(videoId);
  const next: Stored = {
    title: title || stored?.title || '',
    attempts: merge(stored?.attempts ?? [], [attempt]),
    updatedAt: Date.now(),
  };
  await chrome.storage.local.set({ [key(videoId)]: next });
}

/**
 * Brings one video's attempts in line with the account's copy, both ways, and returns them.
 * Offline, this machine's attempts are still returned.
 */
export async function syncAttempts(videoId: string, cloud: Cloud): Promise<RetellAttempt[]> {
  const local = await readStored(videoId);
  let remote: Stored | undefined;
  try {
    remote = parse((await cloud.get(key(videoId)))?.value);
  } catch {
    return local?.attempts ?? [];
  }
  const merged: Stored = {
    title: local?.title || remote?.title || '',
    attempts: merge(local?.attempts ?? [], remote?.attempts ?? []),
    updatedAt: Date.now(),
  };
  const ids = (list?: RetellAttempt[]) => JSON.stringify((list ?? []).map((item) => item.id));
  // Written only if nothing was added here while the account was asked.
  if (ids(merged.attempts) !== ids(local?.attempts)) {
    const now = await readStored(videoId);
    if (ids(now?.attempts) === ids(local?.attempts))
      await chrome.storage.local.set({ [key(videoId)]: merged });
  }
  if (ids(merged.attempts) !== ids(remote?.attempts))
    await cloud.put(key(videoId), merged, merged.updatedAt).catch(() => undefined);
  return merged.attempts;
}
