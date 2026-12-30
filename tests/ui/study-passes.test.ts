import { expect, it } from 'vitest';
import { changePasses, localDay, readPasses } from '../../src/ui/study-passes';

it('counts only manual completions and never undoes previous days', () => {
  const start = { date: 'today', today: 0, total: 4 };
  const once = changePasses(start, 1);
  const twice = changePasses(once, 1);
  expect(twice).toEqual({ date: 'today', today: 2, total: 6 });
  expect(changePasses(twice, -1)).toEqual(once);
  expect(changePasses(once, -1)).toEqual(start);
  expect(changePasses(start, -1)).toEqual(start);
});

it('preserves older counts but discards partial playback ranges', () => {
  const old = { date: 'today', today: 2, total: 5, ranges: [[0, 26]] };
  expect(readPasses(JSON.stringify(old), 'today')).toEqual({ date: 'today', today: 2, total: 5 });
});

it('resets only the daily count at local midnight', () => {
  const date = localDay(new Date(2026, 11, 31, 23, 59));
  const next = localDay(new Date(2027, 0, 1));
  expect(date).toBe('2026-12-31');
  expect(next).toBe('2027-1-1');
  const data = readPasses(JSON.stringify({ date, today: 3, total: 10 }), next);
  expect(data).toEqual({ date: next, today: 0, total: 10 });
  expect(changePasses(data, 1)).toEqual({ date: next, today: 1, total: 11 });
});

it('recovers from missing, corrupt or inconsistent counts', () => {
  for (const raw of [null, '{', 'null', '{"today":3,"total":2}', '{"today":-1,"total":0}', '{"today":0,"total":0.1}']) {
    expect(readPasses(raw, 'now')).toEqual({ date: 'now', today: 0, total: 0 });
  }
});
