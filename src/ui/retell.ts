import type { RetellReview } from '../shared/types';
import { isNoteVideo, mergeIndex, type Cloud, type NoteVideo } from './notes';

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
/**
 * Which videos have retellings, for the learning center on a machine that never opened them. Same
 * shape and rules as the notes index: the account cannot list its items, only fetch known keys.
 */
const INDEX_KEY = `${PREFIX}index`;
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

async function readIndex(): Promise<NoteVideo[]> {
  const stored: unknown = (await chrome.storage.local.get(INDEX_KEY))[INDEX_KEY];
  const videos = (stored as { videos?: unknown } | undefined)?.videos;
  return Array.isArray(videos) ? videos.filter(isNoteVideo) : [];
}

async function index(videoId: string, stored: Stored): Promise<void> {
  const entry = {
    videoId,
    title: stored.title,
    count: stored.attempts.length,
    updatedAt: stored.updatedAt,
  };
  await chrome.storage.local.set({ [INDEX_KEY]: { videos: mergeIndex(await readIndex(), [entry]) } });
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
  await index(videoId, next);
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
    if (ids(now?.attempts) === ids(local?.attempts)) {
      await chrome.storage.local.set({ [key(videoId)]: merged });
      await index(videoId, merged);
    }
  }
  if (ids(merged.attempts) !== ids(remote?.attempts))
    await cloud.put(key(videoId), merged, merged.updatedAt).catch(() => undefined);
  return merged.attempts;
}

/** One video's retellings as this machine holds them, newest video first. */
export interface VideoAttempts {
  videoId: string;
  title: string;
  attempts: RetellAttempt[];
  updatedAt: number;
}

export async function readAllAttempts(): Promise<VideoAttempts[]> {
  const names = (await chrome.storage.local.getKeys()).filter(
    (name) => name.startsWith(PREFIX) && name !== INDEX_KEY,
  );
  const stored = await chrome.storage.local.get(names);
  return names
    .flatMap((name) => {
      const value = parse(stored[name]);
      return value?.attempts.length ? [{ videoId: name.slice(PREFIX.length), ...value }] : [];
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Brings the index in line with the account's and returns every video with retellings. Offline,
 * this machine's own index is still returned.
 */
export async function syncRetellIndex(cloud: Cloud): Promise<NoteVideo[]> {
  const held = (await readAllAttempts()).map((video) => ({
    videoId: video.videoId,
    title: video.title,
    count: video.attempts.length,
    updatedAt: video.updatedAt,
  }));
  const local = mergeIndex(await readIndex(), held);
  let remote: NoteVideo[] = [];
  let reachable = true;
  try {
    const found = (await cloud.get(INDEX_KEY))?.value as { videos?: unknown } | undefined;
    remote = Array.isArray(found?.videos) ? found.videos.filter(isNoteVideo) : [];
  } catch {
    reachable = false;
  }
  const merged = mergeIndex(local, remote);
  await chrome.storage.local.set({ [INDEX_KEY]: { videos: merged } });
  if (reachable && JSON.stringify(merged) !== JSON.stringify(remote))
    await cloud.put(INDEX_KEY, { videos: merged }, Date.now()).catch(() => undefined);
  return merged.filter((video) => video.count > 0);
}
