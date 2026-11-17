import type { Cloud } from './notes';

/**
 * One list for every saved video, kept on this machine and in the account under one key. An entry
 * that was unsaved stays as a tombstone (`saved: false`), so another machine's older copy cannot
 * bring it back on the next sync.
 */
export const FAVORITES_KEY = 'favorites:list';
const MAX_ENTRIES = 500;

export interface Favorite {
  videoId: string;
  title: string;
  author: string;
  /** When it was last saved. */
  savedAt: number;
  /** When this entry last changed on any machine: what decides which copy wins. */
  updatedAt: number;
  saved: boolean;
}

/** The account is a trust boundary like any other: only well-formed entries are kept. */
function isFavorite(value: unknown): value is Favorite {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.videoId === 'string' &&
    /^[\w-]{11}$/.test(entry.videoId) &&
    typeof entry.title === 'string' &&
    typeof entry.author === 'string' &&
    Number.isFinite(entry.savedAt) &&
    Number.isFinite(entry.updatedAt) &&
    typeof entry.saved === 'boolean'
  );
}

function clean(list: unknown): Favorite[] {
  return Array.isArray(list)
    ? list.filter(isFavorite).map((entry) => ({
        ...entry,
        title: entry.title.slice(0, 500),
        author: entry.author.slice(0, 200),
      }))
    : [];
}

/** Newest change per video wins, so two machines saving different videos keep both. */
export function mergeFavorites(...lists: Favorite[][]): Favorite[] {
  const byId = new Map<string, Favorite>();
  for (const entry of lists.flat()) {
    const seen = byId.get(entry.videoId);
    if (!seen || entry.updatedAt > seen.updatedAt) byId.set(entry.videoId, entry);
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_ENTRIES);
}

async function readAll(): Promise<Favorite[]> {
  return clean((await chrome.storage.local.get(FAVORITES_KEY))[FAVORITES_KEY]);
}

async function writeAll(list: Favorite[]): Promise<void> {
  await chrome.storage.local.set({ [FAVORITES_KEY]: list });
}

/** Saved videos, most recently saved first. */
export async function readFavorites(): Promise<Favorite[]> {
  return (await readAll())
    .filter((entry) => entry.saved)
    .sort((a, b) => b.savedAt - a.savedAt);
}

export async function isSaved(videoId: string): Promise<boolean> {
  return (await readAll()).some((entry) => entry.videoId === videoId && entry.saved);
}

export async function setFavorite(
  video: { id: string; title: string; author: string },
  saved: boolean,
): Promise<void> {
  const now = Date.now();
  const list = await readAll();
  const previous = list.find((entry) => entry.videoId === video.id);
  const entry: Favorite = {
    videoId: video.id,
    // Unsaving keeps the title, so the tombstone still says what it was if anyone looks.
    title: video.title || previous?.title || '',
    author: video.author || previous?.author || '',
    savedAt: saved && !previous?.saved ? now : (previous?.savedAt ?? now),
    updatedAt: now,
    saved,
  };
  await writeAll(mergeFavorites(list, [entry]));
}

/**
 * Brings this machine's list in line with the account's and returns the saved videos. Offline or
 * signed out, this machine's own list is still what gets shown.
 */
export async function syncFavorites(cloud: Cloud): Promise<Favorite[]> {
  const local = await readAll();
  let remote: Favorite[] = [];
  let reachable = true;
  try {
    remote = clean((await cloud.get(FAVORITES_KEY))?.value);
  } catch {
    reachable = false;
  }
  const merged = mergeFavorites(local, remote);
  // Saving while the account answered must not be lost under the merge.
  if (JSON.stringify(await readAll()) === JSON.stringify(local)) await writeAll(merged);
  if (reachable && JSON.stringify(merged) !== JSON.stringify(remote))
    await cloud.put(FAVORITES_KEY, merged, Date.now()).catch(() => undefined);
  return readFavorites();
}
