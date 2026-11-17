import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FAVORITES_KEY,
  isSaved,
  readFavorites,
  setFavorite,
  syncFavorites,
  type Favorite,
} from '../../src/ui/favorites';
import { claimLocalCopy } from '../../src/ui/notes';

const VIDEO_A = { id: 'AAAAAAAAAAA', title: 'Video A', author: 'Channel' };
const VIDEO_B = { id: 'BBBBBBBBBBB', title: 'Video B', author: 'Channel' };

/** The server's rule in miniature: a copy no newer than the stored one is refused. */
function account(initial?: Favorite[], updatedAt = 0) {
  const items = new Map<string, { value: unknown; updatedAt: number }>();
  if (initial) items.set(FAVORITES_KEY, { value: initial, updatedAt });
  return {
    items,
    cloud: {
      get: vi.fn(async (name: string) => items.get(name) ?? null),
      put: vi.fn(async (name: string, value: unknown, at: number) => {
        const current = items.get(name);
        if (current && current.updatedAt >= at) return false;
        items.set(name, { value: structuredClone(value), updatedAt: at });
        return true;
      }),
    },
  };
}

let data: Record<string, unknown>;
let now = 0;
beforeEach(() => {
  data = {};
  now = 1000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (keys: string | string[]) =>
          Object.fromEntries(
            [keys]
              .flat()
              .filter((name) => name in data)
              .map((name) => [name, structuredClone(data[name])]),
          ),
        ),
        getKeys: vi.fn(async () => Object.keys(data)),
        set: vi.fn(async (values: Record<string, unknown>) => {
          Object.assign(data, structuredClone(values));
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          for (const name of [keys].flat()) delete data[name];
        }),
      },
    },
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('favorites', () => {
  it('saves, lists newest first, and unsaves', async () => {
    await setFavorite(VIDEO_A, true);
    now = 2000;
    await setFavorite(VIDEO_B, true);
    expect((await readFavorites()).map((entry) => entry.videoId)).toEqual([VIDEO_B.id, VIDEO_A.id]);
    now = 3000;
    await setFavorite(VIDEO_A, false);
    expect(await isSaved(VIDEO_A.id)).toBe(false);
    expect((await readFavorites()).map((entry) => entry.videoId)).toEqual([VIDEO_B.id]);
  });

  it('merges with the account so each machine keeps the other one’s saves', async () => {
    const { cloud, items } = account([
      { videoId: VIDEO_B.id, title: 'B', author: '', savedAt: 500, updatedAt: 500, saved: true },
    ]);
    await setFavorite(VIDEO_A, true);
    now = 4000;
    const list = await syncFavorites(cloud);
    expect(list.map((entry) => entry.videoId).sort()).toEqual([VIDEO_A.id, VIDEO_B.id]);
    expect((items.get(FAVORITES_KEY)!.value as Favorite[]).length).toBe(2);
  });

  it('keeps an unsave even when the account still holds the older save', async () => {
    const { cloud } = account([
      { videoId: VIDEO_A.id, title: 'A', author: '', savedAt: 500, updatedAt: 500, saved: true },
    ]);
    await setFavorite(VIDEO_A, false);
    expect(await syncFavorites(cloud)).toEqual([]);
  });

  it('ignores malformed entries from the account', async () => {
    const { cloud } = account([{ videoId: 'not-an-id', saved: true } as unknown as Favorite]);
    expect(await syncFavorites(cloud)).toEqual([]);
  });

  it('still shows this machine’s list when the account cannot be reached', async () => {
    await setFavorite(VIDEO_A, true);
    const cloud = { get: vi.fn().mockRejectedValue(new Error('offline')), put: vi.fn() };
    expect((await syncFavorites(cloud)).map((entry) => entry.videoId)).toEqual([VIDEO_A.id]);
    expect(cloud.put).not.toHaveBeenCalled();
  });

  it('is dropped when another account signs in on this machine', async () => {
    await claimLocalCopy('first');
    await setFavorite(VIDEO_A, true);
    await claimLocalCopy('second');
    expect(await readFavorites()).toEqual([]);
  });
});
