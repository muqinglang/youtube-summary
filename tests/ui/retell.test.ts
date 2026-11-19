import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimLocalCopy } from '../../src/ui/notes';
import {
  addAttempt,
  readAllAttempts,
  readAttempts,
  syncAttempts,
  syncRetellIndex,
  type RetellAttempt,
} from '../../src/ui/retell';

const VIDEO = 'AAAAAAAAAAA';
const attempt = (id: string, createdAt: number): RetellAttempt => ({
  id,
  question: '',
  text: `Attempt ${id}`,
  review: { verdict: 'partial', feedback: 'ok', missed: [], corrections: [], better: '' },
  createdAt,
});

/** The server's rule in miniature: a copy no newer than the stored one is refused. */
function account(initial?: unknown) {
  const items = new Map<string, { value: unknown; updatedAt: number }>();
  if (initial) items.set(`retell:${VIDEO}`, { value: initial, updatedAt: 1 });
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
beforeEach(() => {
  data = {};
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

describe('retelling attempts', () => {
  it('keeps every attempt, newest first', async () => {
    await addAttempt(VIDEO, 'Title', attempt('a', 1));
    await addAttempt(VIDEO, 'Title', attempt('b', 2));
    expect((await readAttempts(VIDEO)).map((item) => item.id)).toEqual(['b', 'a']);
  });

  it('combines this machine’s attempts with the account’s, both ways', async () => {
    const { cloud, items } = account({ title: 'T', attempts: [attempt('remote', 5)], updatedAt: 1 });
    await addAttempt(VIDEO, 'Title', attempt('local', 3));
    const merged = await syncAttempts(VIDEO, cloud);
    expect(merged.map((item) => item.id)).toEqual(['remote', 'local']);
    expect((await readAttempts(VIDEO)).map((item) => item.id)).toEqual(['remote', 'local']);
    const sent = items.get(`retell:${VIDEO}`)!.value as { attempts: RetellAttempt[] };
    expect(sent.attempts.map((item) => item.id)).toEqual(['remote', 'local']);
  });

  it('drops malformed attempts from the account', async () => {
    const { cloud } = account({
      attempts: [{ id: 'x', question: '', text: 't', createdAt: 1, review: { verdict: 'pass' } }],
    });
    expect(await syncAttempts(VIDEO, cloud)).toEqual([]);
  });

  it('still returns this machine’s attempts offline, and sends nothing', async () => {
    await addAttempt(VIDEO, 'Title', attempt('a', 1));
    const cloud = { get: vi.fn().mockRejectedValue(new Error('offline')), put: vi.fn() };
    expect((await syncAttempts(VIDEO, cloud)).map((item) => item.id)).toEqual(['a']);
    expect(cloud.put).not.toHaveBeenCalled();
  });

  it('lists every video with retellings, and shares that list with the account', async () => {
    await addAttempt(VIDEO, 'Title', attempt('a', 1));
    const remote = { videoId: 'BBBBBBBBBBB', title: 'Elsewhere', count: 2, updatedAt: 9 };
    const cloud = {
      get: vi.fn(async () => ({ value: { videos: [remote] }, updatedAt: 1 })),
      put: vi.fn(async (_key: string, _value: unknown, _at: number) => true),
    };
    const known = await syncRetellIndex(cloud);
    expect(known.map((video) => video.videoId).sort()).toEqual([VIDEO, 'BBBBBBBBBBB']);
    const sent = cloud.put.mock.calls[0]![1] as { videos: { videoId: string }[] };
    expect(sent.videos.map((video) => video.videoId)).toContain(VIDEO);
    // The index is not a video of its own.
    expect((await readAllAttempts()).map((video) => video.videoId)).toEqual([VIDEO]);
  });

  it('is dropped when another account signs in on this machine', async () => {
    await claimLocalCopy('first');
    await addAttempt(VIDEO, 'Title', attempt('a', 1));
    await claimLocalCopy('second');
    expect(await readAttempts(VIDEO)).toEqual([]);
  });
});
