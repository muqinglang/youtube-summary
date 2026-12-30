import '../shared/zod-setup';
import { formatTime } from '../core/transcript';
import { videoInfoSchema } from '../content/protocol';
import { isEnglish, NO_ENGLISH_CAPTIONS } from '../shared/subtitle-language';
import type { LearningPreferences, RuntimeRequest, Transcript, VideoInfo, VocabMark } from '../shared/types';
import { highlightText, vocabHighlights } from './vocabulary';
import { element as $, errorMessage } from './dom';
import { isSaved, readFavorites, setFavorite, syncFavorites } from './favorites';
import { EmbeddedSource } from './embedded-source';
import { accountCloud, OWNER_KEY } from './notes';
import { send } from './runtime';
import { YoutubePlayer } from './youtube-player';
import type { DictationControls, DictationData, DictationFrame } from './dictation-session';
import { cueAt, practiceKey, validSegment, type Segment } from './practice';
import { practiceControls, type PublishRange } from './practice-controls';
import { studyMeter } from './study-passes';
import { studyLayout } from './study-layout';

const params = new URLSearchParams(location.search);
const videoId = params.get('videoId') || '';
const direct = params.get('source') === 'embed' && !params.has('tabId');
// Workspace commands stay inside the page. Direct links have no source tab to message.
const sourceTabId = direct ? 0 : params.has('tabId') ? Number(params.get('tabId')) : NaN;
let embeddedSource: EmbeddedSource | undefined;
const start = Math.max(0, Math.min(604800, Number(params.get('start')) || 0));
const panel = $<HTMLIFrameElement>('#study-panel');
let dictation: DictationFrame | undefined;
let draftKey = '';
let dictationControls: DictationControls | undefined;
let video: VideoInfo;
let player: YoutubePlayer;
let loops: ReturnType<typeof practiceControls>;
let playerReady = false;
let pendingRepeat: Segment | undefined;
let loadingMetadata: Promise<void>;
let sourcePoll = 0;
let fetchingMetadata = false;
let savedTranscript: { trackId?: string; transcript: Transcript } | undefined;
let transcriptRequestId = 0;
let timelinePointerId: number | undefined;
let preferences: LearningPreferences | undefined;
/** The cue the panel last asked to show, and when it is spoken. */
let caption: { start: number; end: number; original: string; translated: string; vocab?: VocabMark[] } | undefined;
let paintedPage = -1;
/** That cue cut into pieces that fit each row, at the width they were measured at. */
let captionPieces = { width: -1, original: [''], translated: [''] };
const words = new Intl.Segmenter(undefined, { granularity: 'word' });

/** What the CC menu offers. Picked from a list rather than cycled: four states is too many to step through. */
const CAPTION_MODES = [
  { value: 'bilingual', label: 'Bilingual' },
  { value: 'original', label: 'Original' },
  { value: 'translated', label: 'Translation' },
  { value: 'off', label: 'Off' },
] as const;
const SPEEDS = [0.25, 0.75, 1, 1.25, 1.5, 2] as const;

/** Both menus behave the same way, so they are built and closed the same way. */
function buildMenu(
  container: string,
  items: readonly { value: string; label: string }[],
  onPick: (value: string) => void,
) {
  const host = $(container);
  host.replaceChildren(
    ...items.map((item) => {
      const button = document.createElement('button');
      button.className = 'player-menu-option';
      button.dataset.value = item.value;
      button.textContent = item.label;
      button.addEventListener('click', () => {
        onPick(item.value);
        closeMenus();
      });
      return button;
    }),
  );
}

function markMenu(container: string, value: string) {
  for (const option of $(container).querySelectorAll<HTMLElement>('.player-menu-option'))
    option.classList.toggle('is-current', option.dataset.value === value);
}

function closeMenus(except?: string) {
  for (const [menu, toggle] of [
    ['#repeat-menu', '#repeat-toggle'],
    ['#speed-menu', '#speed-toggle'],
    ['#volume-menu', '#volume-toggle'],
    ['#captions-menu', '#captions-toggle'],
    ['#loop-menu', '#loop-edit'],
  ]) {
    if (menu === except) continue;
    $(menu!).hidden = true;
    $(toggle!).setAttribute('aria-expanded', 'false');
  }
}

function toggleMenu(menu: string, toggle: string) {
  const open = $(menu).hidden;
  closeMenus(open ? menu : undefined);
  $(menu).hidden = !open;
  $(toggle).setAttribute('aria-expanded', String(open));
}

function applyPreferences(next: LearningPreferences) {
  const previous = preferences;
  preferences = next;
  $<HTMLButtonElement>('#settings').disabled = next.busy;
  $('#subtitles').hidden = Boolean(dictation) || !next.overlayEnabled;
  const showing = next.overlayEnabled ? next.displayMode : 'off';
  const label = CAPTION_MODES.find((mode) => mode.value === showing) ?? CAPTION_MODES[0];
  $('#captions-toggle').setAttribute('aria-pressed', String(next.overlayEnabled));
  $('#captions-toggle').title = `Captions: ${label.label}`;
  markMenu('#captions-options', showing);
  if (next.overlayEnabled && previous?.overlayEnabled === false)
    player.setExternalCaptions(true, true);
}

function error(message: string) {
  $('#player-error').textContent = message;
  $('#player-error').hidden = false;
}
function publishVideo() {
  if (!video) return;
  const currentTime = heldSentence ?? loops?.practice.captionTime(video) ?? video.currentTime;
  panel.contentWindow?.postMessage({ type: 'sidenote:learning-video', video: {...video, currentTime} }, location.origin);
  $('#elapsed').textContent = formatTime(video.currentTime);
  $('#duration').textContent = formatTime(video.duration);
  $<HTMLInputElement>('#timeline').max = String(Math.max(1, video.duration));
  if (timelinePointerId === undefined)
    $<HTMLInputElement>('#timeline').value = String(video.currentTime);
  paintTimeline();
  loops?.paintRegion();
  $('#play').dataset.paused = String(video.paused);
  $('#play').title = video.paused ? 'Play' : 'Pause';
  paintCaption();
}
/** The played portion is drawn by the track gradient, so the fill ratio has to reach CSS. */
function paintTimeline() {
  const timeline = $<HTMLInputElement>('#timeline');
  const max = Number(timeline.max) || 1;
  const ratio = Math.min(1, Math.max(0, Number(timeline.value) / max));
  timeline.style.setProperty('--progress', String(ratio));
}

/**
 * Cuts text into pieces that each fit the row, breaking only before a word so punctuation stays
 * with what it follows. Measured against the row itself, so it holds for any script, font and width.
 */
function paginate(row: HTMLElement, text: string): string[] {
  row.style.removeProperty('font-size');
  // A hidden row has no box to measure against; it is cut again once it has one.
  if (!text || !row.clientHeight) return [text];
  row.textContent = text;
  if (row.scrollHeight <= row.clientHeight + 1) return [text];
  // Prefer a slightly smaller whole sentence to a page turn for the last few words.
  const size = parseFloat(getComputedStyle(row).fontSize);
  for (const scale of [0.94, 0.88]) {
    row.style.fontSize = Math.max(15, size * scale) + 'px';
    if (row.scrollHeight <= row.clientHeight + 1) return [text];
  }
  row.style.removeProperty('font-size');
  const pieces: string[] = [];
  let piece = '';
  for (const { segment, isWordLike } of words.segment(text)) {
    row.textContent = piece + segment;
    if (isWordLike && piece.trim() && row.scrollHeight > row.clientHeight + 1) {
      pieces.push(piece.trim());
      piece = segment;
    } else piece += segment;
  }
  pieces.push(piece.trim());
  return pieces;
}

/** Weighted by length, so a short last piece is not held on screen as long as a full one. */
function pieceAt(pieces: string[], progress: number): number {
  const total = pieces.reduce((sum, piece) => sum + piece.length, 0);
  let offset = Math.min(Math.max(progress, 0), 1) * total;
  for (const [index, piece] of pieces.entries()) {
    if (offset < piece.length) return index;
    offset -= piece.length;
  }
  return pieces.length - 1;
}

/** Only unusually long cues need to advance through multiple pages while playing. */
function paintCaption() {
  if (!caption || dictation) return;
  const original = $('#original');
  const translated = $('#translated');
  const width = $('#subtitles').clientWidth;
  if (width !== captionPieces.width) {
    paintedPage = -1;
    captionPieces = {
      width,
      original: paginate(original, caption.original),
      translated: paginate(translated, caption.translated),
    };
  }
  const span = caption.end - caption.start;
  const progress = span > 0 ? (video.currentTime - caption.start) / span : 0;
  const page = pieceAt(captionPieces.original, progress);
  const nextTranslated = captionPieces.translated[pieceAt(captionPieces.translated, progress)] ?? '';
  // Only on change: this runs on every playback update, and rewriting the same text still lays out.
  if (paintedPage !== page) {
    paintedPage = page;
    const piece = captionPieces.original[page] ?? '';
    if (caption.vocab?.length && piece) {
      // Pagination trims whitespace. Locate each page in order, including repeated phrases.
      let offset = 0;
      for (const part of captionPieces.original.slice(0, page))
        offset = caption.original.indexOf(part, offset) + part.length;
      offset = caption.original.indexOf(piece, offset);
      original.innerHTML = highlightText(piece, vocabHighlights(caption.vocab, offset));
    } else original.textContent = piece;
  }
  if (translated.textContent !== nextTranslated) translated.textContent = nextTranslated;
}

function mergeMetadata(next: VideoInfo) {
  if (next.id !== videoId) return;
  video = { ...next, currentTime: video?.currentTime ?? start, paused: video?.paused ?? true };
  document.title = `${video.title} · Sidenote`;
  $('#lesson-title').textContent = video.title;
  $('#lesson-title').title = video.title;
  $('#lesson-author').textContent = video.author || 'YouTube';
  publishVideo();
}
async function refreshMetadata() {
  if (fetchingMetadata) return;
  fetchingMetadata = true;
  try {
    if (embeddedSource) {
      const next = await embeddedSource.metadata();
      if (player.matchesVideo) {
        mergeMetadata({
          ...next,
          url: video.url,
          title: next.title || video.title,
          author: next.author || video.author,
          duration: next.duration || video.duration,
          tracks: next.tracks.length ? next.tracks : video.tracks,
        });
      }
    } else {
      const next = await send<VideoInfo>({ type: 'video:get', tabId: sourceTabId });
      if (next.id === videoId) mergeMetadata(videoInfoSchema.parse(next));
    }
  } catch {
    /* The original tab may be closed after its transcript has been read. */
  } finally {
    fetchingMetadata = false;
  }
}
const publishRange: PublishRange = (range, action) => {
  panel.contentWindow?.postMessage({ type: 'sidenote:practice-range', range, action }, location.origin);
};

async function request(request: RuntimeRequest): Promise<unknown> {
  await loadingMetadata;
  if (request.type === 'video:get') {
    // A clip opened from Notes can be ready before the study panel starts listening.
    if (loops.practice.range) publishRange(loops.practice.range);
    return video;
  }
  if (request.type === 'transcript:get') {
    const requestId = ++transcriptRequestId;
    if (
      embeddedSource &&
      requestId === 1 &&
      savedTranscript?.transcript.cues.length &&
      savedTranscript.trackId === request.trackId
    ) return savedTranscript.transcript;
    try {
      const transcript = embeddedSource
        ? await embeddedSource.transcript(request.trackId)
        : await send<Transcript>({ ...request, tabId: sourceTabId, videoId });
      if (transcript.videoId !== videoId || !player.matchesVideo)
        throw new Error('The original tab moved to another video. Go back to this one and reload.');
      if (!isEnglish(transcript.language)) throw new Error(NO_ENGLISH_CAPTIONS);
      if (requestId === transcriptRequestId) {
        savedTranscript = { trackId: request.trackId, transcript };
        if (JSON.stringify(transcript).length < 1_500_000) {
          void chrome.storage.session
            .set({ [`learning-transcript:${videoId}`]: savedTranscript })
            .catch(() => {});
        }
      }
      return transcript;
    } catch (cause) {
      if (savedTranscript && savedTranscript.trackId === request.trackId) {
        return savedTranscript.transcript;
      }
      throw cause;
    }
  }
  if (request.type !== 'player:command') throw new Error('The study page does not support this.');
  const command = request.command;
  if (command.action === 'seek') {
    if (dictation) {
      dictationControls?.seek(command.time);
      return null;
    }
    const target = loops.practice.seekTarget(command.time);
    player.seek(target);
    video.currentTime = Math.min(target, video.duration || target);
    publishVideo();
  } else if (command.action === 'togglePlay') togglePlayback();
  else if (command.action === 'pause') {
    if (loops.practice.phase === 'gap') loops.interrupt();
    player.pause();
  }
  else if (command.action === 'speed') player.speed(command.speed);
  else if (command.action === 'overlay') {
    const visible = command.visible && player.matchesVideo;
    // The mode reserves space even during gaps and while a translation is pending.
    const box = $('#subtitles');
    box.dataset.mode = command.mode;
    box.dataset.enabled = String(command.enabled && player.matchesVideo);
    caption = {
      start: command.start,
      end: command.end,
      original: visible ? command.original : '',
      vocab: visible ? command.vocab : undefined,
      translated: visible ? command.translated : '',
    };
    captionPieces.width = -1;
    paintCaption();
  } else if (command.action === 'close') window.close();
  return null;
}

function paintFavorite(saved: boolean) {
  const button = $('#favorite');
  button.setAttribute('aria-pressed', String(saved));
  const label = saved ? 'Starred. Tap to unstar' : 'Star this video';
  button.title = label;
  button.setAttribute('aria-label', label);
}

async function toggleFavorite() {
  const saved = !(await isSaved(videoId));
  await setFavorite(
    { id: videoId, title: video?.title ?? '', author: video?.author ?? '' },
    saved,
  );
  paintFavorite(saved);
  // Already kept here; the account catches up now, or on the next sync if this fails.
  void syncFavorites(accountCloud).catch(() => undefined);
}

function on(selector: string, handler: () => void | Promise<unknown>, event = 'click') {
  $(selector).addEventListener(event, () => {
    Promise.resolve()
      .then(handler)
      .catch((cause: unknown) => error(errorMessage(cause)));
  });
}
/**
 * The word under the pointer, read from the text node itself so the caption stays plain text.
 * The same technique the subtitle list uses, and the same segmenter it is paginated with.
 */
function wordAtPoint(x: number, y: number): string {
  const caret = document.caretPositionFromPoint(x, y);
  const node = caret?.offsetNode;
  if (!caret || node?.nodeType !== Node.TEXT_NODE) return '';
  const part = words.segment(node.textContent ?? '').containing(caret.offset);
  return part?.isWordLike ? part.segment : '';
}

function panelAction(action: string, value?: string | boolean) {
  panel.contentWindow?.postMessage(
    { type: 'sidenote:learning-action', action, value },
    location.origin,
  );
}

let pauseEnd: number | undefined;
let heldSentence: number | undefined;
function enableSentenceControls() {
  for (const id of ['#previous-line', '#next-line', '#auto-pause', '#replay-line'])
    $<HTMLButtonElement>(id).disabled = !playerReady || !loops.practice.cues.length;
}
function pauseAtSentenceEnd(wasPaused = video.paused) {
  const { cues, active } = loops.practice;
  if (!cues.length || active || player.loopVideo || dictation || $('#auto-pause').getAttribute('aria-pressed') !== 'true') {
    pauseEnd = heldSentence = undefined;
    return;
  }
  // The iframe can still report "playing" between pauseVideo and its acknowledgement.
  // Keep the finished line until playback actually resumes or the position changes.
  if (heldSentence !== undefined && Math.abs(heldSentence - video.currentTime) > 0.7) heldSentence = undefined;
  if (video.paused || (heldSentence !== undefined && !wasPaused)) return;
  heldSentence = undefined;
  if (pauseEnd !== undefined && video.currentTime >= pauseEnd) {
    const overshoot = video.currentTime - pauseEnd;
    pauseEnd = undefined;
    if (overshoot < 0.7) {
      heldSentence = video.currentTime - overshoot - 0.01;
      player.pause();
      return;
    }
  }
  const i = cueAt(cues, video.currentTime);
  const cue = cues[i];
  if (cue && cue.end > video.currentTime)
    pauseEnd = Math.min(cue.end, cues[i+1]?.start ?? cue.end);
}

function playLine(offset: number) {
  const { cues } = loops.practice;
  const i = cueAt(cues, heldSentence ?? video.currentTime);
  const cue = cues[i];
  if (!cue || dictation) return;
  const delta = video.currentTime < cue.start && offset > 0 ? 0 : offset;
  const target = cues[Math.max(0, Math.min(i + delta, cues.length - 1))]!;
  pendingRepeat = undefined;
  if (loops.practice.range || player.loopVideo) loops.selectRepeat('off', playerReady);
  player.seek(target.start);
  player.play();
}

function togglePlayback() {
  if (dictation) dictationControls?.togglePlayback();
  else loops.togglePlay();
}

function openDictation(data: DictationData) {
  if (dictation || data.videoId !== videoId || !data.cues.length) return;
  closeMenus();
  pendingRepeat = undefined;
  const priorRange = loops.practice.range;
  const priorSpeed = Number($('#speed-toggle').textContent?.replace('×', '')) || 1;
  loops.selectRepeat('off', playerReady);
  player.pause();
  player.setExternalCaptions(true, true);
  const frame = document.createElement('iframe') as DictationFrame;
  dictation = frame;
  document.body.classList.add('dictating');
  $('#subtitles').hidden = true;
  frame.id = 'dictation-panel';
  frame.title = 'Dictation';
  frame.session = {
    ...data,
    draftKey,
    player,
    connect(controls) {
      dictationControls = controls;
      if (playerReady) controls.clock(video);
    },
    close() {
      dictationControls = undefined;
      dictation = undefined;
      frame.remove();
      document.body.classList.remove('dictating');
      $('#subtitles').hidden = preferences?.overlayEnabled === false;
      paintCaption();
      panel.contentDocument?.getElementById('dictation-open')?.focus();
      panelAction('panel-visible');
      if (playerReady && player.matchesVideo) {
        player.pause();
        player.speed(priorSpeed);
        if (priorRange) loops.open(priorRange);
      }
    },
  };
  frame.src = chrome.runtime.getURL('dictation.html');
  panel.after(frame);
}

async function initialize() {
  if (!/^[\w-]{11}$/.test(videoId) || !Number.isInteger(sourceTabId) || sourceTabId < 0)
    throw new Error('This study link is invalid. Open it again from Sidenote AI on the YouTube video.');
  $<HTMLAnchorElement>('#source-link').href = `https://www.youtube.com/watch?v=${videoId}`;
  video = {
    id: videoId,
    title: 'YouTube video',
    author: '',
    url: `https://www.youtube.com/watch?v=${videoId}`,
    duration: 0,
    currentTime: start,
    paused: true,
    tracks: [],
  };
  const stored = await chrome.storage.session.get([
    `learning-session:${videoId}`,
    `learning-transcript:${videoId}`,
  ]);
  const session = stored[`learning-session:${videoId}`] as { video?: unknown } | undefined;
  const metadata = videoInfoSchema.safeParse(session?.video);
  if (metadata.success && metadata.data.id === videoId) mergeMetadata(metadata.data);
  const previous = stored[`learning-transcript:${videoId}`] as typeof savedTranscript;
  if (previous?.transcript?.videoId === videoId && isEnglish(previous.transcript.language) &&
      Array.isArray(previous.transcript.cues))
    savedTranscript = previous;
  (window as Window & { sidenoteLearning?: { request: typeof request } }).sidenoteLearning = {
    request,
  };
  const frame = $<HTMLIFrameElement>('#player');
  const studyOwner = (value: unknown) => typeof value === 'string' ? value : 'local';
  const owner = studyOwner((await chrome.storage.local.get(OWNER_KEY))[OWNER_KEY]);
  const keyForDrafts = (id: string) => 'sidenote:dictation:' + id + ':' + videoId;
  draftKey = keyForDrafts(owner);
  const switchPasses = studyMeter(videoId, owner, $('#study-passes'));
  studyLayout(() => {
    captionPieces.width = -1;
    paintCaption();
  });
  const preset = { start, end: Number(params.get('end')) };
  let playOnReady = validSegment(preset) && params.get('view') === 'practice';
  if (direct) embeddedSource = new EmbeddedSource(frame, videoId);
  player = new YoutubePlayer(
    frame,
    videoId,
    start,
    (state) => {
      const wasPaused = video.paused;
      video = {
        ...video,
        currentTime: state.currentTime,
        duration: state.duration || video.duration,
        paused: state.paused,
      };
      $('#player-error').hidden = true;
      if (!playerReady && player.matchesVideo && state.duration > 0) {
        playerReady = true;
        enableSentenceControls();
        // Cached picks can be clickable before the embed accepts seek/play. A closed or
        // edited selection no longer has the same range object and must not start later.
        if (pendingRepeat && pendingRepeat === loops.practice.range) loops.repeat(pendingRepeat);
        else if (!dictation && playOnReady && !loops.practice.range && !player.loopVideo) loops.repeat(preset);
        pendingRepeat = undefined;
      }
      if (player.matchesVideo) {
        loops.practice.tick(video);
        pauseAtSentenceEnd(wasPaused);
      }
      if (playerReady && player.matchesVideo) dictationControls?.clock(state);
      publishVideo();
    },
    (message) => {
      pendingRepeat = undefined;
      playOnReady = false;
      loops.interrupt();
      if (!player.matchesVideo) {
        caption = undefined;
        $('#original').textContent = '';
        $('#translated').textContent = '';
      }
      error(message);
    },
  );
  player.onSeek = () => {
    pauseEnd = heldSentence = undefined;
  };
  loops = practiceControls(player, () => video, publishRange, error);
  if (!playOnReady && validSegment(preset)) loops.open(preset);
  loadingMetadata = direct ? Promise.resolve() : refreshMetadata();
  if (direct) void refreshMetadata();
  // Width decides where a long cue is cut, and it can change while paused, when no playback update
  // would come along to cut it again.
  new ResizeObserver(paintCaption).observe($('#subtitles'));
  panel.src = chrome.runtime.getURL(
    `panel.html?workspace=1&tabId=${sourceTabId}${params.get('view') === 'retell' ? '&view=retell' : ''}`,
  );
  // Sign-in happens in the panel. The parent can outlive several accounts.
  chrome.storage.local.onChanged.addListener((changes) => {
    if (!(OWNER_KEY in changes) && !('sidenote:session' in changes)) return;
    if (dictationControls) dictationControls.leave();
    else dictation?.session.close();
    if (changes[OWNER_KEY]) {
      const next = studyOwner(changes[OWNER_KEY].newValue);
      draftKey = keyForDrafts(next);
      switchPasses(next);
    }
    if ('sidenote:session' in changes) {
      $('#study-passes').hidden = true;
      document.body.classList.remove('listen-only');
      caption = undefined;
      $('#subtitles').hidden = true;
      $('#original').textContent = '';
      $('#translated').textContent = '';
      pendingRepeat = undefined;
      loops.selectRepeat('off', playerReady);
      loops.setCues([]);
      enableSentenceControls();
      panel.contentWindow?.location.reload();
    }
  });
  sourcePoll = window.setInterval(() => {
    if (direct && video.tracks.length && video.title !== 'YouTube video') clearInterval(sourcePoll);
    else void refreshMetadata();
  }, 5000);
  on('#play', togglePlayback);
  on('#previous-line', () => playLine(-1));
  on('#next-line', () => playLine(1));
  on('#auto-pause', () => {
    pauseEnd = undefined;
    $('#auto-pause').setAttribute('aria-pressed', String($('#auto-pause').getAttribute('aria-pressed') !== 'true'));
    pauseAtSentenceEnd();
  });
  $('#timeline').addEventListener('pointerdown', (event) => {
    timelinePointerId = event.pointerId;
  });
  $('#timeline').addEventListener('input', paintTimeline);
  const endTimelineDrag = (event: PointerEvent) => {
    if (event.pointerId === timelinePointerId) timelinePointerId = undefined;
  };
  window.addEventListener('pointerup', endTimelineDrag);
  window.addEventListener('pointercancel', endTimelineDrag);
  window.addEventListener('blur', () => {
    timelinePointerId = undefined;
  });
  on('#backward', () =>
    request({
      type: 'player:command',
      tabId: sourceTabId,
      command: { action: 'seek', time: Math.max(0, video.currentTime - 10) },
    }),
  );
  on('#forward', () =>
    request({
      type: 'player:command',
      tabId: sourceTabId,
      command: { action: 'seek', time: Math.min(video.duration, video.currentTime + 10) },
    }),
  );
  on(
    '#timeline',
    () =>
      request({
        type: 'player:command',
        tabId: sourceTabId,
        command: { action: 'seek', time: Number($<HTMLInputElement>('#timeline').value) },
      }),
    'change',
  );
  buildMenu(
    '#speed-options',
    SPEEDS.map((rate) => ({ value: String(rate), label: `${rate}×` })),
    (value) => {
      player.speed(Number(value));
      $('#speed-now').textContent = `${value}×`;
      $('#speed-toggle').textContent = `${value}×`;
      markMenu('#speed-options', value);
    },
  );
  markMenu('#speed-options', '1');
  buildMenu('#captions-options', CAPTION_MODES, (value) => panelAction('captions-mode', value));
  const volume = $<HTMLInputElement>('#volume');
  const paintVolume = () => {
    const level = Number(volume.value);
    volume.style.setProperty('--progress', String(level / 100));
    $('#volume-now').textContent = String(level);
    // A muted player still shows its own icon, so the waves say what this control did.
    $('#volume-waves').setAttribute('opacity', level ? '1' : '0.25');
  };
  on(
    '#volume',
    () => {
      paintVolume();
      player.volume(Number(volume.value));
    },
    'input',
  );
  // Only paints: the player is not ready while these are being bound, and asking it then would
  // throw and leave every binding after this one unregistered.
  paintVolume();
  on('#speed-toggle', () => toggleMenu('#speed-menu', '#speed-toggle'));
  on('#repeat-toggle', () => {
    loops.paintRepeat();
    toggleMenu('#repeat-menu', '#repeat-toggle');
  });
  $('#repeat-options').addEventListener('click', (event) => {
    const mode = (event.target as Element).closest<HTMLElement>('[data-repeat]')?.dataset.repeat;
    if (mode !== 'off' && mode !== 'clip' && mode !== 'video') return;
    closeMenus();
    playOnReady = false;
    pendingRepeat = undefined;
    if (mode !== 'clip') panelAction('cancel-selection');
    loops.selectRepeat(mode, playerReady);
    if (mode === 'clip' && !playerReady) pendingRepeat = loops.practice.range;
    $('#repeat-toggle').focus();
  });
  on('#volume-toggle', () => toggleMenu('#volume-menu', '#volume-toggle'));
  on('#captions-toggle', () => toggleMenu('#captions-menu', '#captions-toggle'));
  on('#loop-edit', () => toggleMenu('#loop-menu', '#loop-edit'));
  window.addEventListener('blur', () => {
    if (document.activeElement === panel) closeMenus();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!(event.target as Element | null)?.closest('.menu-wrap')) closeMenus();
  });
  document.addEventListener('keydown', (event) => {
    if (dictation) return;
    if (event.key === 'Escape' && document.querySelector('.player-menu:not([hidden])')) {
      closeMenus();
      return;
    }
    const key = practiceKey(event);
    if (key === 'escape') panelAction('cancel-selection');
    if (key) loops.shortcut(key);
  });
  on('#settings', () => panelAction('settings'));
  on('#guide', () => panelAction('guide'));
  on('#favorite', toggleFavorite);
  // This machine's answer paints at once; the account's, if it differs, a moment later.
  void readFavorites().then((list) => {
    const entry = list.find((item) => item.videoId === videoId);
    paintFavorite(Boolean(entry));
    if (direct && entry && video.title === 'YouTube video')
      mergeMetadata({ ...video, title: entry.title, author: entry.author });
  });
  void syncFavorites(accountCloud)
    .then((list) => paintFavorite(list.some((entry) => entry.videoId === videoId)))
    .catch(() => undefined);

  // A word here is as good a place to ask about as one in the list beside it.
  $('#original').addEventListener('click', (event) => {
    if (!(window.getSelection()?.isCollapsed ?? true)) return;
    const word = wordAtPoint(event.clientX, event.clientY);
    if (word) panelAction('lookup', word);
    else playLine(0);
  });
  on('#replay-line', () => playLine(0));
  on('#translated', () => {
    if (!window.getSelection()?.toString()) playLine(0);
  });
  on('#explain-caption', () => panelAction('explain-line'));
  on('#focus-toggle', () => {
    const focused = document.body.classList.toggle('focus-mode');
    $('#focus-toggle').setAttribute('aria-pressed', String(focused));
    if (!focused) panelAction('panel-visible');
    $('#focus-toggle').title = focused ? 'Show the panel and subtitle bar again' : 'Focus: hide the side panel and subtitle bar for now';
  });
  on('#fullscreen', () =>
    document.fullscreenElement
      ? document.exitFullscreen()
      : document.documentElement.requestFullscreen(),
  );
  publishVideo();
}
window.addEventListener('message', (event) => {
  if (event.source !== panel.contentWindow || event.origin !== location.origin) return;
  if (event.data?.type === 'sidenote:account') $('#study-passes').hidden = !event.data.signedIn;
  if (event.data?.type === 'sidenote:dictation' && loops) openDictation(event.data.data);
  if (event.data?.type === 'sidenote:listen') {
    document.body.classList.toggle('listen-only', event.data.enabled);
    if (event.data.enabled) player.setExternalCaptions(true, true);
  }
  if (event.data?.type === 'sidenote:practice' && loops) {
    const { cues, range, key, anchor, saved } = event.data;
    if (Array.isArray(cues)) {
      loops.setCues(cues);
      pauseEnd = heldSentence = undefined;
      enableSentenceControls();
    }
    if (typeof anchor === 'number' && Number.isFinite(anchor) && anchor >= 0 && anchor <= 604800) {
      closeMenus();
      try {
        player.pause();
        player.seek(anchor);
      } catch (cause) {
        error(errorMessage(cause));
      }
    }
    if (range && validSegment(range)) {
      closeMenus();
      if (event.data.repeat === true && !playerReady && player.matchesVideo) {
        loops.open(range);
        pendingRepeat = loops.practice.range;
      } else if (event.data.repeat === true) loops.repeat(range);
      else loops.open(range, true);
    }
    if (typeof saved === 'boolean') {
      const bookmark = $('#loop-save');
      bookmark.dataset.saved = String(saved);
      bookmark.setAttribute('aria-pressed', String(saved));
      bookmark.setAttribute('aria-label', saved ? 'Remove clip bookmark' : 'Save clip');
      bookmark.title = saved ? 'Remove clip bookmark' : 'Save clip to Notes (S)';
    }
    if (typeof key === 'string') loops.shortcut(key);
  }
  if (event.data?.type === 'sidenote:learning-preferences')
    applyPreferences(event.data.preferences as LearningPreferences);
});
window.addEventListener('pagehide', () => {
  clearInterval(sourcePoll);
  loops?.interrupt();
  player?.dispose();
});
void initialize().catch((cause: unknown) => {
  error(errorMessage(cause));
  $('#lesson-title').textContent = 'The study page could not open';
});
