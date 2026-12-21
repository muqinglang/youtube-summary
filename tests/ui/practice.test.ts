import { afterEach, describe, expect, it, vi } from 'vitest';
import { cueAt, cueRange, Practice, validSegment } from '../../src/ui/practice';

const cues = [
  { start: 1, end: 2 },
  { start: 2.3, end: 4 },
  { start: 4, end: 6 },
];
function setup() {
  const player = { play: vi.fn(), pause: vi.fn(), seek: vi.fn() };
  const error = vi.fn();
  const loop = new Practice(player, vi.fn(), error);
  loop.cues = cues;
  const at = (currentTime: number, paused = false) =>
    loop.tick({ currentTime, paused, duration: 6 });
  return { player, loop, at, error };
}
afterEach(() => {
  vi.useRealTimers();
});
describe('listening practice', () => {
  it('selects ordered, reversed and single lines and rejects unsafe bounds', () => {
    expect(cueRange(cues, 2, 0)).toEqual({ start: 1, end: 6 });
    expect(cueRange(cues, 1)).toEqual(cues[1]);
    expect(cueRange(cues, -1)).toBeUndefined();
    for (const [start, end] of [
      [0, 0],
      [4, 1],
      [-1, 1],
      [1, Infinity],
      [NaN, 2],
      [1, 604801],
    ] as const)
      expect(validSegment({ start, end })).toBe(false);
  });
  it('uses the active subtitle when a shorter overlapping cue has already ended', () => {
    const overlapping = [{ start: 1, end: 5 }, { start: 2, end: 3 }, { start: 6, end: 7 }];
    expect(cueAt(overlapping, 2.5)).toBe(1);
    expect(cueAt(overlapping, 3.5)).toBe(0);
    expect(cueAt(overlapping, 5.5)).toBe(2);
    expect(cueAt([], 0)).toBe(-1);
  });
  it('does not restart when manually paused immediately before B', () => {
    const { loop, player, at } = setup();
    loop.start(cues[0]);
    at(1);
    at(1.99, true);
    expect(player.play).toHaveBeenCalledOnce();
    at(2);
    expect(player.play).toHaveBeenCalledTimes(2);
  });
  it('counts actual playback and ignores old end reports after a rewind', () => {
    const { loop, player, at } = setup();
    loop.start(cues[0]);
    for (let n = 1; n <= 3; n++) {
      at(2.1);
      expect(loop.pass).toBe(n);
      at(1);
      at(1.8, true);
      at(2.1);
    }
    expect(player.seek).toHaveBeenCalledTimes(3);
    expect(player.pause).toHaveBeenCalledTimes(1);
    expect(loop.phase).toBe('done');
  });
  it('arms native play after trimming and replays at A after the final pause', () => {
    const { loop, player, at } = setup();
    loop.options.repeats = 1;
    loop.reset(cues[0]);
    at(4, true);
    at(4);
    expect(player.seek).toHaveBeenLastCalledWith(1);
    at(1.1);
    at(2.15);
    at(2.2);
    expect(loop.phase).toBe('done');
    expect(player.play).toHaveBeenCalledOnce();
    at(2.2, true);
    expect(player.seek).toHaveBeenLastCalledWith(1.99);
    at(1.99);
    expect(player.seek).toHaveBeenLastCalledWith(1);
    expect(player.play).toHaveBeenCalledTimes(2);
  });
  it('keeps a pass on pause, resume and scrubbing, and releases it on exit', () => {
    const { loop, player, at } = setup();
    loop.start(cues[1]);
    at(2.3);
    at(3, true);
    at(3);
    expect(player.seek).toHaveBeenCalledOnce();
    expect(loop.seekTarget(3.5)).toBe(3.5);
    expect(loop.seekTarget(5)).toBe(2.3);
    at(1);
    expect(player.seek).toHaveBeenCalledTimes(2);
    expect(loop.pass).toBe(1);
    loop.reset();
    at(3, true);
    at(4.5);
    expect(loop.seekTarget(5)).toBe(5);
    expect(loop.active).toBe(false);
  });
  it('stops instead of playing past B when YouTube never confirms the seek', () => {
    vi.useFakeTimers();
    const { loop, player, at, error } = setup();
    loop.start(cues[0]);
    at(2.01);
    vi.advanceTimersByTime(1600);
    at(3.61);
    expect(player.pause).toHaveBeenCalledOnce();
    expect(loop.active).toBe(false);
    expect(error).toHaveBeenCalledOnce();
  });
  it('pauses to shadow, advances across silence and finishes on the final line', () => {
    vi.useFakeTimers();
    const { loop, player, at } = setup();
    loop.options = { repeats: 1, gap: 2, advance: true };
    loop.start(cues[0]);
    at(1);
    at(2);
    expect(loop.phase).toBe('gap');
    vi.advanceTimersByTime(1999);
    expect(player.play).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(player.seek).toHaveBeenLastCalledWith(2.3);
    at(2.4);
    at(4);
    loop.skipGap();
    expect(loop.range).toEqual(cues[2]);
    at(4);
    at(6, true);
    vi.advanceTimersByTime(5000);
    expect(player.play).toHaveBeenCalledTimes(3);
    expect(loop.phase).toBe('done');
  });
  it('cancels pending repeats when stopped or another clip takes over', () => {
    vi.useFakeTimers();
    const { loop, player, at } = setup();
    loop.options = { repeats: Infinity, gap: 1, advance: false };
    loop.start(cues[0]);
    at(1);
    at(2);
    loop.start(cues[1]);
    at(2.3);
    at(4);
    loop.reset();
    vi.advanceTimersByTime(5000);
    expect(player.play).toHaveBeenCalledTimes(2);
    expect(loop.active).toBe(false);
  });
  it('advances to overlapping lines without dropping one', () => {
    const { loop, at } = setup();
    loop.cues = [{ start: 1, end: 2.5 }, ...cues.slice(1)];
    loop.options = { repeats: 1, gap: 0, advance: true };
    loop.start(loop.cues[0]);
    at(1);
    at(2.55);
    expect(loop.range).toEqual(cues[1]);
  });
  it('returns to idle on player failure', () => {
    const { loop, player, error } = setup();
    player.seek.mockImplementation(() => {
      throw new Error('player unavailable');
    });
    loop.start(cues[0]);
    expect(loop.active).toBe(false);
    expect(error).toHaveBeenCalledOnce();
  });
});
