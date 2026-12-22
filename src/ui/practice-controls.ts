import type { VideoInfo } from '../shared/types';
import { element as $, errorMessage } from './dom';
import { clipTime, cueAt, Practice, validSegment, type Segment } from './practice';
import type { YoutubePlayer } from './youtube-player';

const tenths = (time: number) => Math.round(time * 10) / 10;

export type PublishRange = (range?: Segment, action?: 'save' | 'toggle') => void;

export function practiceControls(
  player: YoutubePlayer,
  video: () => VideoInfo,
  publish: PublishRange,
  error: (message: string) => void,
) {
  const count = $<HTMLSelectElement>('#loop-count');
  const gap = $<HTMLSelectElement>('#loop-gap');
  const advance = $<HTMLInputElement>('#loop-next');
  const region = $('#loop-region');
  let published: Segment | undefined;
  const practice = new Practice(player, render, (cause) => error(errorMessage(cause)));
  const duration = () => video().duration || 604800;
  const current = () => video().currentTime;

  function settings() {
    const repeats = Number(count.value);
    advance.disabled = !Number.isFinite(repeats) || !practice.cues.length;
    if (advance.disabled) advance.checked = false;
    practice.options = { repeats, gap: Number(gap.value), advance: advance.checked };
  }
  function paintRegion() {
    const range = practice.range;
    region.hidden = !range || !video().duration;
    if (!range || region.hidden) return;
    region.style.left = Math.min(100, (range.start / duration()) * 100) + '%';
    region.style.right = Math.max(0, 100 - (range.end / duration()) * 100) + '%';
  }
  function render() {
    const { range, phase, pass, options } = practice;
    $('#loop-tools').hidden = !range;
    if (!range) {
      $('#loop-menu').hidden = true;
      $('#loop-edit').setAttribute('aria-expanded', 'false');
    }
    const total = Number.isFinite(options.repeats) ? options.repeats : '∞';
    $('#loop-status').textContent =
      phase === 'done'
        ? 'Done'
        : practice.active
          ? (phase === 'gap' ? 'Wait ' : '') + pass + '/' + total
          : total === '∞'
            ? '∞'
            : total + (total === 1 ? ' play' : ' plays');
    $('#clip-prefs').textContent = [
      options.gap ? options.gap + 's gap' : '',
      options.advance ? 'Auto-next' : '',
    ]
      .filter(Boolean)
      .join(' · ');
    $('#loop-run').dataset.running = String(practice.active);
    $('#loop-run').textContent = practice.active ? 'Stop' : phase === 'done' ? 'Replay' : 'Start';
    if (range) {
      $('#clip-range').textContent = clipTime(range.start) + ' – ' + clipTime(range.end);
      $('#clip-length').textContent = (range.end - range.start).toFixed(1) + 's';
      $('#mark-a time').textContent = clipTime(range.start);
      $('#mark-b time').textContent = clipTime(range.end);
    }
    paintRegion();
    // Play counts and gaps change frequently without moving either boundary.
    if (published !== range) {
      published = range;
      publish(range);
    }
  }
  function currentRange(): Segment | undefined {
    const cue = practice.cues[cueAt(practice.cues, current())];
    if (cue) return cue;
    const start = Math.min(current(), Math.max(0, duration() - 5));
    return { start, end: Math.min(start + 5, duration()) };
  }
  function open(range: Segment | undefined, play = false) {
    if (!range) return;
    const bounded = { start: range.start, end: Math.min(range.end, duration()) };
    if (!validSegment(bounded)) return error('Choose a start before the end of the clip.');
    if (play) practice.start(bounded);
    else {
      if (!video().paused || practice.active) player.pause();
      practice.reset(bounded);
    }
  }
  function stop(close = false) {
    if (practice.active) player.pause();
    practice.reset(close ? undefined : practice.range);
  }
  function run() {
    if (practice.active) stop();
    else open(practice.range ?? currentRange(), true);
  }
  function bookmark(action: 'save' | 'toggle') {
    const range = practice.range ?? (action === 'save' ? currentRange() : undefined);
    if (range && validSegment(range)) publish(range, action);
  }
  function setEdge(edge: string, time: number, mark = false) {
    const value = Math.max(0, Math.min(duration(), time));
    const base = practice.range ?? currentRange();
    if (!base) return;
    const next = { ...base };
    if (edge === 'a') {
      next.start = value;
      if (mark && value >= base.end) next.end = Math.min(duration(), value + 5);
    } else next.end = value;
    if (!validSegment(next) || next.end - next.start < 0.099) {
      if (mark) error('Set A before B and leave at least 0.1 seconds.');
      return;
    }
    open(next);
  }
  function adjust(edge: string, step: number) {
    if (!practice.range) return;
    const at = edge === 'a' ? practice.range.start : practice.range.end;
    setEdge(edge, Math.round((at + step * 0.1) * 1000) / 1000);
  }
  for (const el of [count, gap, advance])
    el.addEventListener('change', () => {
      settings();
      render();
    });
  $('#loop-close').addEventListener('click', () => stop(true));
  $('#loop-run').addEventListener('click', run);
  $('#loop-save').addEventListener('click', () => bookmark('toggle'));
  $('#mark-a').addEventListener('click', () => setEdge('a', current(), true));
  $('#mark-b').addEventListener('click', () => setEdge('b', current(), true));
  for (const button of document.querySelectorAll<HTMLElement>('[data-trim]'))
    button.addEventListener('click', () =>
      adjust(button.dataset.trim!, Number(button.dataset.step)),
    );
  for (const handle of region.querySelectorAll<HTMLElement>('[data-edge]')) {
    let offset = 0;
    handle.addEventListener('pointerdown', (event) => {
      const bounds = handle.getBoundingClientRect();
      offset = event.clientX - (handle.dataset.edge === 'a' ? bounds.right : bounds.left);
      handle.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    handle.addEventListener('pointermove', (event) => {
      if (!handle.hasPointerCapture(event.pointerId)) return;
      const track = $('#timeline').getBoundingClientRect();
      setEdge(
        handle.dataset.edge!,
        tenths(((event.clientX - offset - track.left) / track.width) * duration()),
      );
    });
  }

  function shortcut(key: string) {
    if (key === 'a' || key === 'b') setEdge(key, current(), true);
    if (key === 'l') run();
    if (key === 'r') open(currentRange(), true);
    if (key === 's') bookmark('save');
    if (key === 'escape' && practice.range) stop(true);
  }
  settings();
  return {
    practice,
    open,
    repeat(range: Segment) {
      if (count.value === '1') count.value = '3';
      advance.checked = false;
      settings();
      open(range, true);
    },
    shortcut,
    paintRegion,
    setCues(cues: Segment[]) {
      if (practice.cues.length) stop(true);
      practice.cues = cues;
      settings();
      render();
    },
    interrupt() {
      if (practice.active || practice.phase === 'done') practice.reset(practice.range);
    },
    togglePlay() {
      if (practice.phase === 'gap') practice.skipGap();
      else if (practice.range && !practice.active) open(practice.range, true);
      else player.toggle();
    },
  };
}
