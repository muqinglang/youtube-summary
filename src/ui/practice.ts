import type { Cue, ListeningPick } from '../shared/types';
import type { PlaybackState } from './youtube-player';
import { findCueIndex, formatTime } from '../core/transcript';

export type Segment = Pick<Cue, 'start' | 'end'>;

export function clipTime(seconds: number) {
  const ticks = Math.round(seconds * 10);
  return formatTime(Math.floor(ticks / 10)) + '.' + (ticks % 10);
}

export function practiceKey(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.repeat ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    event.isComposing ||
    (event.target as Element | null)?.closest('input, textarea, select, [contenteditable], dialog')
  )
    return;
  const key = event.key.toLowerCase();
  if (['a', 'b', 'l', 'r', 's', 'escape'].includes(key)) return key;
}

export function validSegment(range: Segment): boolean {
  return (
    Number.isFinite(range.start) &&
    Number.isFinite(range.end) &&
    range.start >= 0 &&
    range.end > range.start &&
    range.end <= 604800
  );
}

export function validPick(value: unknown): value is ListeningPick {
  if (!value || typeof value !== 'object') return false;
  const pick = value as ListeningPick;
  return validSegment(pick) && pick.end - pick.start <= 120 &&
    typeof pick.title === 'string' && typeof pick.reason === 'string' &&
    typeof pick.level === 'string' && /^[ABC][12]$/.test(pick.level) &&
    Array.isArray(pick.phrases) && pick.phrases.length > 0 && pick.phrases.length <= 5 &&
    pick.phrases.every(phrase => typeof phrase === 'string');
}

export function cueRange(cues: Segment[], a: number, b = a): Segment | undefined {
  const first = cues[Math.min(a, b)];
  const last = cues[Math.max(a, b)];
  if (!first || !last) return;
  return { start: first.start, end: last.end };
}

export function cueAt(cues: Segment[], time: number): number {
  const current = findCueIndex(cues, time);
  if (current !== -1) return current;
  const next = cues.findIndex((cue) => cue.start > time);
  return next < 0 ? cues.length - 1 : next;
}

export interface LoopOptions {
  repeats: number;
  gap: number;
  advance: boolean;
}

interface Transport {
  seek(time: number): void;
  play(): void;
  pause(): void;
}

/** Counts completed passes using the embedded player's clock, never wall time.
 * A separate timer runs only during the silent gap between passes. */
export class Practice {
  range?: Segment;
  cues: Segment[] = [];
  pass = 0;
  phase: 'idle' | 'seeking' | 'playing' | 'gap' | 'done' = 'idle';
  options: LoopOptions = { repeats: 3, gap: 0, advance: false };
  private timer?: ReturnType<typeof setTimeout>;
  private next?: Segment;
  private wasPaused = true;
  private seekStarted = 0;
  private correctEnd = false;

  constructor(
    private player: Transport,
    private render: () => void,
    private error: (cause: unknown) => void,
  ) {}

  get active() {
    return this.phase === 'seeking' || this.phase === 'playing' || this.phase === 'gap';
  }

  private clear(range?: Segment) {
    clearTimeout(this.timer);
    this.next = undefined;
    this.correctEnd = false;
    this.range = range;
    this.pass = 0;
    this.phase = 'idle';
  }

  reset(range?: Segment) {
    this.clear(range);
    this.render();
  }

  start(range = this.range) {
    if (!range || !validSegment(range)) return;
    this.clear(range);
    this.playPass();
  }

  private playPass() {
    clearTimeout(this.timer);
    if (this.next) {
      this.range = this.next;
      this.next = undefined;
      this.pass = 0;
    }
    if (!this.range) return;
    this.pass++;
    this.rewind();
  }

  private rewind() {
    if (!this.range) return;
    this.phase = 'seeking';
    this.correctEnd = false;
    this.seekStarted = Date.now();
    try {
      this.player.seek(this.range.start);
      this.player.play();
      this.render();
    } catch (cause) {
      this.reset(this.range);
      this.error(cause);
    }
  }

  skipGap() {
    if (this.phase === 'gap') this.playPass();
  }

  /** A toolbar seek must not silently cancel a running loop. While editing,
   * the paused playhead remains free so it can be used to mark a new A or B. */
  seekTarget(time: number) {
    if (!this.range) return time;
    if (this.phase === 'gap' || this.phase === 'done') this.reset(this.range);
    if (!this.active) return time;
    return time >= this.range.start && time < this.range.end ? time : this.range.start;
  }

  private hold() {
    this.correctEnd = true;
    this.player.pause();
    this.render();
  }

  /** The first clock packet past B often belongs to the next subtitle. Keep the
   * practiced line visible during shadowing, and ignore stale packets on rewind. */
  captionTime(state: PlaybackState) {
    if (!this.range) return state.currentTime;
    if (this.phase === 'seeking') return this.range.start;
    if (this.phase === 'gap' || this.phase === 'done') {
      const end = state.duration > 0 ? Math.min(this.range.end, state.duration) : this.range.end;
      return Math.max(this.range.start, end - 0.01);
    }
    return state.currentTime;
  }

  tick(state: PlaybackState) {
    const started = this.wasPaused && !state.paused;
    this.wasPaused = state.paused;
    if (!this.range) return;
    const { start, end } = this.range;
    const at = state.currentTime;
    const limit = state.duration > 0 ? Math.min(end, state.duration) : end;
    // Native play is delivered by the iframe, without a toolbar click. Only
    // react to a transition so in-flight clock updates cannot restart Stop.
    if (!this.active || this.phase === 'gap') {
      if (started) {
        if (this.phase === 'gap') this.skipGap();
        else this.start();
      } else if (this.correctEnd && state.paused) {
        // A clock sample can arrive slightly beyond B. Correct it once the
        // player acknowledges pause, keeping the final video frame in range.
        this.correctEnd = false;
        if (at >= limit && limit < state.duration) this.player.seek(Math.max(start, limit - 0.01));
      }
      return;
    }
    // A delayed packet for the previous B must never complete the next pass.
    if (this.phase === 'seeking') {
      if (at >= start - 0.15 && at < limit) this.phase = 'playing';
      else if (!state.paused && Date.now() - this.seekStarted > 1500) {
        this.player.pause();
        this.reset(this.range);
        this.error(new Error('The player missed the clip start. Try again or extend the clip.'));
      }
      return;
    }
    if (at < start - 0.15 && !state.paused) {
      this.rewind();
      return;
    }
    // A manual pause near B must not start the next pass. The media end itself
    // is reported as paused too, and still counts as a completed pass.
    if (at < limit - 0.015 || (state.paused && at < limit)) return;
    if (this.pass >= this.options.repeats) {
      if (this.options.advance) {
        // Adjacent captions can overlap. A range snapped to a subtitle's end
        // advances by index so that the next line is not accidentally skipped.
        const last = this.cues.findIndex((c) => c.start >= start && c.end === end);
        const next = last >= 0 ? this.cues[last + 1] : this.cues.find((c) => c.start >= end);
        if (next && (!state.duration || next.start < state.duration)) this.next = next;
      }
      if (!this.next) {
        this.phase = 'done';
        this.hold();
        return;
      }
    }
    if (!this.options.gap) {
      this.playPass();
      return;
    }
    this.phase = 'gap';
    this.hold();
    this.timer = setTimeout(() => this.skipGap(), this.options.gap * 1000);
  }
}
