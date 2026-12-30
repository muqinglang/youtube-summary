import { parseTranscript } from '../core/transcript';
import type { Cue } from '../shared/types';
import { element as $, errorMessage } from './dom';
import { clipTime, cueAt } from './practice';
import { YoutubePlayer, type PlaybackState } from './youtube-player';
import { checkLine, dictationText } from './dictation-check';
import type { DictationData, DictationFrame } from './dictation-session';
import { createElement, ChevronLeft, ChevronRight, Check, Play, Square, X } from 'lucide';

const inline = (window.frameElement as DictationFrame | null)?.session;
const media = document.createElement('video');
media.playsInline = true;
media.preload = 'metadata';
const line = $<HTMLInputElement>('#line');
const list = $('#sentences');
const feedback = $('#feedback');
let answer: HTMLTextAreaElement;
let listen: HTMLButtonElement | undefined;
const result = $('#result');
const speed = $<HTMLSelectElement>('#speed');
const picture = $('#picture');
const showPicture = $<HTMLInputElement>('#show-picture');
const repeat = $<HTMLInputElement>('#repeat');
let youtube: Pick<YoutubePlayer, 'play' | 'pause' | 'seek' | 'speed'> | undefined;
let standalonePlayer: YoutubePlayer | undefined;
let videoId = '';
let local = true;
let videoFile = false;
let cues: Cue[] = [];
let index = 0;
let phase: 'idle' | 'seeking' | 'playing' | 'waiting' = 'idle';
let timer: number | undefined;
let generation = 0;
let duration = 0;
let paused = true;
let seekTime = 0;
let boundaryTime = -1;
let hints = 0;
const checked = new Map<number, boolean>();
const drafts = new Map<number, { text: string; start: number; end: number; checked: boolean }>();
let draftTimer: number | undefined;
function saveDrafts() {
  if (!inline || draftTimer === undefined) return;
  clearTimeout(draftTimer);
  draftTimer = undefined;
  try {
    if (drafts.size) localStorage.setItem(inline.draftKey, JSON.stringify([...drafts]));
    else localStorage.removeItem(inline.draftKey);
  } catch {
    message('Could not save your dictation in this browser.');
  }
}
function remember() {
  const cue = cues[index];
  if (!inline || !cue) return;
  if (answer.value) drafts.set(index, { text: answer.value, start: cue.start, end: cue.end, checked: checked.has(index) });
  else drafts.delete(index);
  $('#clear-drafts').hidden = !drafts.size;
  clearTimeout(draftTimer);
  draftTimer = window.setTimeout(saveDrafts, 300);
}

function restoreDrafts() {
  if (!inline) return;
  try {
    const saved = JSON.parse(localStorage.getItem(inline.draftKey) ?? '[]') as [number, {text:string; start:number; end:number; checked:boolean}][];
    for (const [i, draft] of saved) {
      const cue = cues[i];
      if (!cue || draft.start !== cue.start || draft.end !== cue.end || typeof draft.text !== 'string') continue;
      drafts.set(i, draft);
      list.children[i]!.querySelector('textarea')!.value = draft.text;
      if (draft.checked) markAnswer(checkLine(cue.text, draft.text)?.perfect, i);
    }
    $('#clear-drafts').hidden = !drafts.size;
    progress();
  } catch {
    message('Some dictation answers could not be restored.');
  }
}
const playIcon = createElement(Play, { width:'13', height:'13', fill:'currentColor' });
const stopIcon = createElement(Square, { width:'12', height:'12', fill:'currentColor' });
$('#prev').replaceChildren(createElement(ChevronLeft, {width:'15',height:'15'}));
$('#next').replaceChildren(createElement(ChevronRight, {width:'15',height:'15'}));

function progress() {
  const bar = $<HTMLProgressElement>('#checked-progress');
  bar.max = Math.max(1, cues.length);
  bar.value = checked.size;
  $('#checked-count').textContent = 'Checked ' + checked.size + ' / ' + cues.length;
  const right = [...checked.values()].filter(Boolean).length;
  const review = checked.size - right;
  const button = $<HTMLButtonElement>('#correct-count');
  button.textContent = 'Correct ' + right + (review ? ' · Review ' + review : '');
  button.disabled = !review;
}

function markAnswer(perfect?: boolean, i = index) {
  const row = list.children[i]!;
  const label = row.querySelector('.number')!;
  label.textContent = String(i + 1);
  if (perfect === undefined) {
    checked.delete(i);
    row.removeAttribute('data-score');
  } else {
    checked.set(i, perfect);
    row.setAttribute('data-score', perfect ? 'correct' : 'retry');
    if (perfect) label.prepend(createElement(Check, {width:'14',height:'14'}));
    else label.prepend('Review · ');
  }
}

function message(text = '') {
  $('#message').textContent = text;
  $('#message').hidden = !text;
}

function showPlayback(button: HTMLButtonElement, lineIndex: number, idle: boolean) {
  button.querySelector('.play-icon')!.replaceChildren((idle ? playIcon : stopIcon).cloneNode(true));
  button.title = idle ? 'Play line ' + (lineIndex + 1) : 'Stop playback';
  button.setAttribute('aria-label', button.title + ', ' + button.querySelector('time')!.textContent);
}

function updateTransport() {
  if (!listen) return;
  const cue = cues[index];
  listen.disabled = !cue || !duration || cue.start >= duration;
  repeat.disabled = listen.disabled;
  showPlayback(listen, index, phase === 'idle');
  if (cue && duration && cue.start >= duration) message('This line starts after the media ends. Check the subtitle timing.');
}

function stop(waitForRepeat = false) {
  generation++;
  clearTimeout(timer);
  phase = waitForRepeat ? 'waiting' : 'idle';
  if (!waitForRepeat) repeat.checked = false;
  if (local) media.pause();
  else youtube?.pause();
  updateTransport();
}

function failed(text: string) {
  stop();
  message(text);
}

function play() {
  const cue = cues[index];
  if (!cue || !listen || listen.disabled) return;
  message();
  clearTimeout(timer);
  const run = ++generation;
  phase = 'seeking';
  seekTime = performance.now();
  boundaryTime = -1;
  updateTransport();
  timer = window.setTimeout(() => {
    if (phase === 'seeking') failed('Playback did not start. Try again.');
  }, 8000);
  try {
    if (local) {
      media.currentTime = cue.start;
      media.playbackRate = Number(speed.value);
      void media.play().catch(() => {
        if (generation === run) failed('Playback failed. Check the file format and audio track.');
      });
    } else if (youtube) {
      youtube.speed(Number(speed.value));
      youtube.seek(cue.start);
      youtube.play();
    }
  } catch (error) {
    failed(errorMessage(error));
  }
}

function finishPass() {
  const again = repeat.checked && !document.hidden;
  stop(again);
  if (again) timer = window.setTimeout(play, 650);
}

function clock(state: PlaybackState) {
  if (state.duration > 0 && duration !== state.duration) {
    duration = state.duration;
    updateTransport();
  }
  const started = paused && !state.paused;
  paused = state.paused;
  const cue = cues[index];
  if (!cue) return;
  const at = state.currentTime;
  const end = Math.min(cue.end, duration);
  if (phase === 'idle' || phase === 'waiting') {
    // The native YouTube play button bypasses both extension toolbars.
    if (!local && started) {
      if (document.hidden || !listen || listen.disabled) youtube?.pause();
      else play();
    }
    return;
  }
  if (phase === 'seeking') {
    if (state.paused) return;
    if (at < cue.start - 0.15 || at >= end) {
      // Ignore the previous pass's last packets, but never let a missed seek
      // turn into continuous playback of the following sentences.
      if (performance.now() - seekTime > 450) failed('Could not jump to this line. Try playing it again.');
      return;
    }
    clearTimeout(timer);
    phase = 'playing';
  }
  if (at >= end - 0.015) {
    finishPass();
  } else if (state.paused) {
    clearTimeout(timer);
    boundaryTime = -1;
    if (!state.buffering) {
      phase = 'idle';
      repeat.checked = false;
      updateTransport();
    }
  } else if (at < cue.start - 0.15) {
    play();
  } else if (!local && at !== boundaryTime) {
    // A YouTube clock packet can be several hundred milliseconds apart.
    // Estimate the next boundary using the last *advancing* sample only.
    boundaryTime = at;
    clearTimeout(timer);
    timer = window.setTimeout(finishPass, (end - at) * 1000 / Number(speed.value));
  }
}

function localClock() {
  if (!local || !media.src) return;
  clock({ duration: media.duration, currentTime: media.currentTime, paused: media.paused });
}
for (const name of ['loadedmetadata', 'playing', 'seeked', 'timeupdate', 'ended'])
  media.addEventListener(name, localClock);
media.addEventListener('error', () => {
  if (local && media.src) failed('Cannot open this file. Choose a video or audio format your browser supports.');
});
// timeupdate alone can lag the end of a spoken line by a quarter second.
function checkBoundary() {
  if (!local || media.paused) return;
  localClock();
  if (!media.paused) requestAnimationFrame(checkBoundary);
}
media.addEventListener('playing', checkBoundary);

function showLocalPicture() {
  picture.hidden = !(videoFile && showPicture.checked);
  // Removing a playing local media element interrupts its audio in Chromium.
  if (media.parentElement !== picture) picture.replaceChildren(media);
}

function changeSource(useLocal: boolean) {
  stop();
  standalonePlayer?.dispose();
  standalonePlayer = undefined;
  youtube = undefined;
  picture.replaceChildren();
  local = useLocal;
  duration = 0;
  message();
  $('#files').hidden = !local;
  $('#youtube').setAttribute('aria-pressed', String(!local));
  $('#local').setAttribute('aria-pressed', String(local));
  if (local) {
    showPicture.checked = false;
    showLocalPicture();
    localClock();
  } else {
    const frame = document.createElement('iframe');
    frame.allow = 'autoplay; encrypted-media; fullscreen';
    frame.title = 'YouTube player';
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    picture.hidden = false;
    picture.append(frame);
    standalonePlayer = new YoutubePlayer(frame, videoId, cues[index]?.start ?? 0, clock, failed);
    youtube = standalonePlayer;
  }
  updateTransport();
}

function selectLine(next: number, focus = false) {
  const target = Math.max(0, Math.min(next, cues.length - 1));
  const row = list.children[target] as HTMLElement | undefined;
  if (!row) return;
  if (!row.hasAttribute('aria-current')) {
    stop();
    list.querySelector('[aria-current]')?.removeAttribute('aria-current');
    listen?.removeAttribute('id');
    if (listen) listen.disabled = false;
    answer?.removeAttribute('id');
    index = target;
    row.setAttribute('aria-current', 'true');
    answer = row.querySelector('textarea')!;
    listen = row.querySelector('button')!;
    answer.id = 'answer';
    listen.id = 'listen';
    line.value = String(index + 1);
    hideResult();
    row.append(feedback);
    $<HTMLButtonElement>('#prev').disabled = index === 0;
    $<HTMLButtonElement>('#next').disabled = index === cues.length - 1;
    message();
    updateTransport();
  } else line.value = String(index + 1);
  if (focus) answer.focus({ preventScroll: true });
  // Keep the player and toolbar fixed when selecting a sentence far down the list.
  const box = row.getBoundingClientRect();
  const viewport = list.getBoundingClientRect();
  if (box.top < viewport.top || box.bottom > viewport.bottom)
    list.scrollTop += box.top - viewport.top - Math.max(0, (viewport.height - box.height) / 2);
}

function install(lines: Cue[], start: number) {
  const selected = lines[start];
  const usable = lines.filter((c) => c.end > c.start && /[a-z]/i.test(dictationText(c.text)));
  if (!usable.length) throw new Error('No English subtitles are available for dictation.');
  stop();
  cues = usable;
  checked.clear();
  progress();
  line.max = String(cues.length);
  $('#count').textContent = line.max;
  const template = $<HTMLTemplateElement>('#sentence');
  const rows = document.createDocumentFragment();
  for (const [i, cue] of cues.entries()) {
    const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    row.dataset.index = String(i);
    row.querySelector('time')!.textContent = clipTime(cue.start) + ' – ' + clipTime(cue.end);
    row.querySelector('.number')!.textContent = String(i + 1);
    showPlayback(row.querySelector('button')!, i, true);
    row.querySelector('textarea')!.setAttribute('aria-label', 'Dictation for line ' + (i + 1));
    rows.append(row);
  }
  list.replaceChildren(rows);
  $('#exercise').hidden = false;
  const exact = selected ? cues.indexOf(selected) : -1;
  selectLine(exact >= 0 ? exact : cueAt(cues, selected?.start ?? 0));
}

function reveal(check: boolean) {
  const cue = cues[index];
  if (!cue) return;
  if (!check && !result.hidden) {
    hideResult();
    return;
  }
  if (check && !answer.value.trim()) {
    message('Type what you hear or select “Show answer”.');
    answer.focus();
    return;
  }
  message();
  result.replaceChildren();
  if (check) {
    try {
      const score = checkLine(cue.text, answer.value);
      if (!score) return;
      markAnswer(score.perfect);
      progress();
      remember();
      const summary = document.createElement('strong');
      summary.textContent = score.perfect
        ? 'All correct!'
        : score.correct + ' / ' + score.total + ' words matched. Missing words are green. Extra words are red.';
      result.append(summary);
      if (!score.perfect) {
        const diff = document.createElement('p');
        diff.lang = 'en';
        for (const part of score.parts) {
          const span = document.createElement('span');
          span.className = part.kind;
          span.textContent = part.word;
          diff.append(span, ' ');
        }
        result.append(diff);
      }
    } catch (error) {
      message(errorMessage(error));
      return;
    }
  }
  const original = document.createElement('p');
  original.lang = 'en';
  original.textContent = dictationText(cue.text);
  result.append(original);
  result.hidden = false;
  $('#reveal').textContent = 'Hide answer';
  list.scrollTop += Math.max(0, result.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom + 10);
}

function hideResult() {
  hints = 0;
  $('#initials').hidden = true;
  $('#initials').textContent = '';
  result.hidden = true;
  result.replaceChildren();
  $('#reveal').textContent = 'Show answer';
}

$('#youtube').onclick = () => {
  if (local) changeSource(false);
};
$('#local').onclick = () => {
  if (!local) changeSource(true);
};
$('#choose-media').onclick = () => $('#media-file').click();
$('#choose-subtitles').onclick = () => $('#subtitle-file').click();
showPicture.onchange = showLocalPicture;
const input = $<HTMLInputElement>('#media-file');
input.onchange = () => {
  const file = input.files?.[0];
  if (!file) return;
  stop();
  message();
  duration = 0;
  if (media.src) URL.revokeObjectURL(media.src);
  media.src = URL.createObjectURL(file);
  videoFile = file.type.startsWith('video/') || /\.(mp4|webm|mkv|mov)$/i.test(file.name);
  $('#media-name').textContent = file.name;
  $('#picture-option').hidden = !videoFile;
  showPicture.checked = false;
  showLocalPicture();
  updateTransport();
  input.value = '';
};
const subs = $<HTMLInputElement>('#subtitle-file');
subs.onchange = async () => {
  const file = subs.files?.[0];
  if (!file) return;
  subs.value = '';
  try {
    if (file.size > 8 * 1024 * 1024) throw new Error('Choose a subtitle file up to 8 MB.');
    const lines = parseTranscript(await file.text(), /\.vtt$/i.test(file.name) ? 'vtt' : 'srt');
    if (!local) return;
    install(lines, 0);
    $('#subtitle-name').textContent = file.name;
  } catch (error) {
    message(errorMessage(error));
  }
};
function togglePlayback() {
  if (phase === 'idle') play();
  else stop();
}
list.addEventListener('focusin', (event) => {
  if (event.target instanceof HTMLTextAreaElement) {
    const row = event.target.closest<HTMLElement>('.sentence')!;
    if (!row.hasAttribute('aria-current')) selectLine(Number(row.dataset.index));
  }
});
list.addEventListener('click', (event) => {
  const button = (event.target as Element).closest('.play-line');
  if (!button) return;
  const row = button.closest<HTMLElement>('.sentence')!;
  selectLine(Number(row.dataset.index), true);
  togglePlayback();
});
speed.onchange = () => {
  if (local) media.playbackRate = Number(speed.value);
  else if (duration) {
    youtube?.speed(Number(speed.value));
    if (phase === 'playing') {
      clearTimeout(timer);
      boundaryTime = -1;
    }
  }
};
repeat.onchange = () => {
  if (!repeat.checked) stop();
  else if (phase === 'idle') play();
};
$('#prev').onclick = () => selectLine(index - 1, true);
$('#next').onclick = () => selectLine(index + 1, true);
line.onchange = () => selectLine(Math.trunc(Number(line.value)) - 1, true);
list.addEventListener('input', () => {
  if (checked.has(index)) {
    markAnswer();
    progress();
  }
  remember();
  hideResult();
  message();
});
list.addEventListener('keydown', (event) => {
  if (event.target !== answer || event.isComposing) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    reveal(true);
  } else if (event.key === 'Tab' && !event.shiftKey && index < cues.length - 1) {
    event.preventDefault();
    selectLine(index + 1, true);
  } else if (event.code === 'Space' && event.ctrlKey && !event.repeat) {
    event.preventDefault();
    play();
  }
});
$('#hint').onclick = () => {
  if (!result.hidden) hideResult();
  const words = dictationText(cues[index]!.text).match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
  hints = Math.min(words.length, hints + 1);
  $('#initials').textContent = words.map((word, i) => i < hints ? word[0] + '…' : '___').join('  ');
  $('#initials').hidden = false;
  answer.focus();
};
$('#check').onclick = () => reveal(true);
$('#correct-count').onclick = () => {
  for (let offset = 1; offset <= cues.length; offset++) {
    const i = (index + offset) % cues.length;
    if (checked.get(i) === false) return selectLine(i, true);
  }
};
$('#clear-drafts').onclick = () => {
  if (!inline || !confirm('Clear all dictation answers and results for this video?')) return;
  stop();
  for (const i of drafts.keys()) {
    list.children[i]!.querySelector('textarea')!.value = '';
    markAnswer(undefined, i);
  }
  drafts.clear();
  remember();
  saveDrafts();
  progress();
  hideResult();
};
$('#reveal').onclick = () => reveal(false);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stop();
});
window.addEventListener('pagehide', () => {
  saveDrafts();
  stop();
  standalonePlayer?.dispose();
  if (media.src) URL.revokeObjectURL(media.src);
});

async function initialize() {
  if (inline) {
    local = false;
    youtube = inline.player;
    document.body.classList.add('inline');
    $('#leave').replaceChildren(createElement(X, { width: '18', height: '18' }));
    $('#leave').hidden = false;
    const leave = () => {
      saveDrafts();
      stop();
      inline.close();
    };
    $('#leave').onclick = leave;
    install(inline.cues, inline.index);
    restoreDrafts();
    inline.connect({
      leave,
      clock,
      togglePlayback,
      seek(time) {
        const running = phase !== 'idle';
        stop();
        selectLine(cueAt(cues, time));
        if (running) play();
        else youtube?.seek(cues[index]!.start);
      },
    });
    answer.focus({ preventScroll: true });
    return;
  }
  const id = location.hash.slice(1);
  if (!/^[a-f0-9-]{36}$/i.test(id)) {
    changeSource(true);
    return;
  }
  const key = 'dictation:' + id;
  const data = (await chrome.storage.session.get(key))[key] as DictationData | undefined;
  await chrome.storage.session.remove(key);
  history.replaceState(null, '', location.pathname);
  if (!data || !/^[\w-]{11}$/.test(data.videoId))
    throw new Error('Open dictation from the Subtitles tab or choose local files here.');
  videoId = data.videoId;
  install(data.cues, data.index);
  $('#subtitle-name').textContent = 'Using subtitles from the study page';
  $('#sources').hidden = false;
  changeSource(false);
}
void initialize().catch((error) => {
  if (!inline) changeSource(true);
  message(errorMessage(error));
});
