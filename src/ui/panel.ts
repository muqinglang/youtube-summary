import '../shared/zod-setup';
import { LineReader } from './line-reader';
import { openDictationTab } from './dictation-session';
import { createElement, Bookmark, Copy, Scissors, Repeat, Volume2, Sparkles, Eye, EyeOff, Settings2, Search, Captions, MessageCircle, Mic, X } from 'lucide';
import { LISTENER_ICON } from '../shared/listener-icon';
import { MASCOT_AVATAR, MASCOT_LOADING } from './mascot';
import { clipTime, cueAt, cueRange, practiceKey, validPick, validSegment, type Segment } from './practice';
import { buildSrt, buildSubtitleMarkdown, subtitleLines } from '../core/exports';
import { findCueIndex, formatTime, parseTranscript, studySentences } from '../core/transcript';
import { getOriginPattern } from '../shared/endpoint';
import { getProvider, PROVIDERS } from '../shared/providers';
import { isEnglish, NO_ENGLISH_CAPTIONS, TRANSLATION_LANGUAGE } from '../shared/subtitle-language';
import { SUBSCRIPTION_ENABLED } from '../shared/hosted';
import { watchUrl } from '../shared/youtube';
import type {
  AiRequest,
  AiProvider,
  AiResult,
  Answer,
  ChatTurn,
  Clip,
  Cue,
  ExplainMode,
  Explanation,
  Glossary,
  GlossaryTerm,
  Guide,
  GuideQuestion,
  JobProgress,
  LearningPreferences,
  ListeningPick,
  PlayerCommand,
  TermKind,
  PublicSettings,
  RetellVerdict,
  RunMode,
  RuntimeEvent,
  Transcript,
  VocabMark,
  WordSense,
  VideoInfo,
  LibraryMatch,
  DisplayMode,
} from '../shared/types';
import { cacheKey, clearCache, readCache, writeCache } from './cache';
import { highlightText, slangNotes, vocabHighlights, type Highlight } from './vocabulary';
import {
  accountCloud,
  MAX_CLIPS,
  pushClips,
  readClips,
  syncClips,
  syncNoteIndex,
  uploadLegacyClips,
  writeClips,
} from './notes';
import { downloadFile, element as $, errorMessage, escapeHtml as esc } from './dom';
import { addAttempt, readAttempts, syncAttempts, type RetellAttempt } from './retell';
import { runJob, send } from './runtime';
import { googleTranslateUrl, resolveTranslationEngine } from './google-translate';
import { lookupWord, translateCuesCloud, type WordEntry } from './cloud-translate';

const VIEWS = ['guide', 'transcript', 'glossary', 'notes', 'chat', 'retell'] as const;
type Tab = (typeof VIEWS)[number];
/**
 * Only these sit in the tab bar. Seven tabs overflowed at 360px, and the two that left are the
 * ones that hold what you produced rather than what the video is about, so they live in the
 * footer next to 导出笔记.
 */
const TABS = ['guide', 'transcript', 'chat', 'retell'] as const satisfies readonly Tab[];

const params = new URLSearchParams(location.search);
const workspace = params.has('workspace') && window.parent !== window;
if (workspace) document.body.classList.add('workspace-panel');
const rawTabId = params.get('tabId');
const tabId = rawTabId === null ? -1 : Number(rawTabId);
const WINDOW_SIZE = 100;
const LIST_MODE_KEY = 'sidenote:listMode';

function savedListMode(): DisplayMode {
  try {
    const mode = localStorage.getItem(LIST_MODE_KEY);
    if (mode === 'original' || mode === 'translated') return mode;
  } catch {
    // The list still works without local storage.
  }
  return 'bilingual';
}

const state: {
  video?: VideoInfo;
  transcript?: Transcript;
  settings?: PublicSettings;
  translations: Record<string, string>;
  guide?: Guide;
  picks?: ListeningPick[];
  glossary?: Glossary;
  clips: Clip[];
  /** Whether the notes view shows this video's notes or everything kept on this machine. */
  tab: Tab;
  query: string;
  follow: boolean;
  activeCue: number;
  windowStart: number;
  /** The caption under the video, set from the player's CC menu. */
  displayMode: DisplayMode;
  /** The subtitle list on the right, set apart: e.g. only English under the video, both here. */
  listMode: DisplayMode;
  loadVersion: number;
  loading: boolean;
  /** Whether the signed-in server offers cross-video retrieval at all. */
  librarySearch: boolean;
  askScope: 'video' | 'library';
  searching: boolean;
  job?: AbortController;
  jobTask?: AiRequest['task'];
} = {
  translations: {},
  tab: 'transcript',
  query: '',
  follow: true,
  activeCue: -1,
  windowStart: 0,
  displayMode: 'bilingual',
  listMode: savedListMode(),
  loadVersion: 0,
  loading: false,
  librarySearch: false,
  askScope: 'video',
  searching: false,
  clips: [],
};
let toastTimer = 0;
let lastOverlay = '';
let savingTranslationEngine = false;
const attemptedTrackSets = new Set<string>();
let lastPreferences = '';
let testingConnection = false;
let selectingModel = false;
let exportingSubtitles = false;
let connectionFormVersion = 0;
function connectionFormChanged(): void {
  connectionFormVersion++;
  $('#settings-error').hidden = true;
  updateConnectionTest();
}

function publishPreferences(): void {
  if (!workspace) return;
  const preferences: LearningPreferences = {
    overlayEnabled: $<HTMLInputElement>('#overlay-enabled').checked,
    displayMode: state.displayMode,
    busy: Boolean(state.job),
  };
  const identity = JSON.stringify(preferences);
  if (lastPreferences === identity) return;
  lastPreferences = identity;
  window.parent.postMessage(
    { type: 'sidenote:learning-preferences', preferences },
    location.origin,
  );
}

/**
 * Questions to hold in mind before watching. Answers stay collapsed on purpose: looking for the
 * answer while watching is what makes it stick, so revealing one is a deliberate second click.
 */
type GuideLanguage = 'en' | 'zh' | 'both';
const GUIDE_LANGUAGE_KEY = 'sidenote:guideLanguage';
/** How the guide is shown. Both languages come in one result, so switching costs nothing. */
let guideLanguage: GuideLanguage = (() => {
  try {
    const saved = localStorage.getItem(GUIDE_LANGUAGE_KEY);
    return saved === 'en' || saved === 'zh' ? saved : 'both';
  } catch {
    return 'both';
  }
})();

function setGuideLanguage(language: GuideLanguage): void {
  guideLanguage = language;
  try {
    localStorage.setItem(GUIDE_LANGUAGE_KEY, language);
  } catch {
    /* Remembering is a convenience; the choice still applies to this page. */
  }
  // Redrawing collapses every answer; the ones the reader had open stay open.
  const open = [...document.querySelectorAll<HTMLElement>('.guide-answer:not([hidden])')].map(
    (answer) => Number(answer.id.replace('guide-answer-', '')),
  );
  renderGuide();
  for (const index of open) toggleGuide(index);
}

/** One text in the chosen language(s): English first, the reader's language under it. */
function guideLines(english: string | undefined, native: string): HTMLElement[] {
  const line = (text: string, className: string, lang: string) => {
    const element = document.createElement('span');
    element.className = className;
    element.lang = lang;
    element.textContent = text;
    return element;
  };
  if (!english || guideLanguage === 'zh') return [line(native, 'guide-line', '')];
  if (guideLanguage === 'en') return [line(english, 'guide-line', 'en')];
  return [line(english, 'guide-line', 'en'), line(native, 'guide-native', '')];
}

function renderGuide(): void {
  const questions = state.guide?.questions ?? [];
  const english = questions.some((item) => item.questionEn);
  $('#guide-no-english').hidden = !questions.length || english;
  $('#guide-language').hidden = !english;
  document.querySelectorAll<HTMLButtonElement>('[data-guide-language]').forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.guideLanguage === guideLanguage));
  });
  const list = $('#guide-list');
  list.hidden = !questions.length;
  $('#guide-empty').hidden = Boolean(questions.length);
  $('#guide-refresh').hidden = !questions.length;
  list.replaceChildren(
    ...questions.map((item, index) => {
      const card = document.createElement('div');
      card.className = 'guide-card';

      const row = document.createElement('button');
      row.className = 'guide-row';
      row.dataset.guide = String(index);
      row.setAttribute('aria-expanded', 'false');
      row.setAttribute('aria-controls', `guide-answer-${index}`);
      const number = document.createElement('span');
      number.className = 'guide-index';
      number.textContent = String(index + 1).padStart(2, '0');
      const text = document.createElement('span');
      text.className = 'guide-text';
      text.append(...guideLines(item.questionEn, item.question));
      const caret = document.createElement('span');
      caret.className = 'guide-caret';
      caret.setAttribute('aria-hidden', 'true');
      caret.textContent = 'Answer';
      row.append(number, text, caret);

      const jump = document.createElement('button');
      jump.className = 'guide-jump';
      jump.dataset.seek = String(item.start);
      jump.textContent = `${formatTime(item.start)} ↗`;
      jump.title = 'Jump to where the video answers this';

      const answer = document.createElement('div');
      answer.className = 'guide-answer';
      answer.id = `guide-answer-${index}`;
      answer.hidden = true;
      if (item.answer)
        answer.append(...guideLines(item.answerEn, item.answer));
      else answer.textContent = 'The video does not answer this directly. Jump to this point and see.';

      card.append(row, jump, answer);
      return card;
    }),
  );
  renderRetellTargets();
}

function toggleGuide(index: number): void {
  const row = $('#guide-list').querySelector<HTMLButtonElement>(`[data-guide="${index}"]`);
  const answer = document.getElementById(`guide-answer-${index}`);
  if (!row || !answer) return;
  const open = answer.hidden;
  answer.hidden = !open;
  row.setAttribute('aria-expanded', String(open));
  row.querySelector('.guide-caret')!.textContent = open ? 'Hide' : 'Answer';
}

// ---- 复述: the Feynman loop. Explain it in English, see what was missed, explain it again. ----

const MIN_RETELL_WORDS = 5;
const VERDICT_LABELS: Record<RetellVerdict, string> = {
  clear: 'Clear',
  partial: 'Partly clear',
  unclear: 'Not clear yet',
};
let retellAttempts: RetellAttempt[] = [];
/** The guided question being retold, or empty for the whole video. */
let retellTarget = '';
/** The attempt shown under the form; the newest for this target when none was picked. */
let shownAttempt: string | undefined;
/**
 * The target that lists attempts at questions a regenerated guide no longer has. They can be read
 * but not answered again: the question they answered is gone.
 */
const OLDER = '__older__';
/** Unsent writing per target, so switching questions does not throw a draft away. */
const retellDrafts = new Map<string, string>();
/** While a review runs its waiting line sits where the review will appear; nothing redraws over it. */
let retellBusy = false;

function retellQuestion(): GuideQuestion | undefined {
  return retellTarget
    ? state.guide?.questions.find((item) => item.question === retellTarget)
    : undefined;
}

function englishWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function olderAttempts(): RetellAttempt[] {
  const questions = state.guide?.questions ?? [];
  return retellAttempts.filter(
    (attempt) => attempt.question && !questions.some((item) => item.question === attempt.question),
  );
}

function renderRetellTargets(): void {
  const questions = state.guide?.questions ?? [];
  const older = olderAttempts();
  if (
    retellTarget &&
    (retellTarget === OLDER
      ? !older.length
      : !questions.some((item) => item.question === retellTarget))
  ) {
    retellDrafts.set(retellTarget, $<HTMLTextAreaElement>('#retell-text').value);
    retellTarget = '';
    $<HTMLTextAreaElement>('#retell-text').value = retellDrafts.get('') ?? '';
  }
  const select = $<HTMLSelectElement>('#retell-target');
  select.replaceChildren(
    new Option('Whole video', ''),
    ...questions.map(
      (item, index) =>
        new Option(
          `${String(index + 1).padStart(2, '0')}  ${item.questionEn || item.question}`,
          item.question,
        ),
    ),
    ...(older.length ? [new Option(`Earlier questions (${older.length})`, OLDER)] : []),
  );
  select.value = retellTarget;
  $('#retell-guide-hint').hidden = questions.length > 0;
  renderRetell();
}

function updateRetellActions(): void {
  const words = englishWords($<HTMLTextAreaElement>('#retell-text').value);
  $('#retell-words').textContent = !words
    ? ''
    : words < MIN_RETELL_WORDS
      ? `${words} words · at least ${MIN_RETELL_WORDS}`
      : `${words} words`;
  const submit = $<HTMLButtonElement>('#retell-submit');
  submit.disabled = retellBusy || Boolean(state.job) || words < MIN_RETELL_WORDS;
  submit.textContent = retellBusy ? 'Reviewing…' : 'Get feedback';
}

function renderReview(attempt: RetellAttempt | undefined): void {
  const box = $('#retell-review');
  box.hidden = !attempt;
  if (!attempt) return box.replaceChildren();
  const { review } = attempt;
  const asked = attempt.question
    ? state.guide?.questions.find((item) => item.question === attempt.question)
    : undefined;
  const reference = asked ? asked.answerEn || asked.answer : undefined;
  const section = (title: string, body: string) => (body ? `<div><h4>${title}</h4>${body}</div>` : '');
  box.innerHTML = [
    section(
      'Question',
      retellTarget === OLDER && attempt.question ? `<p>${esc(attempt.question)}</p>` : '',
    ),
    `<div class="retell-verdict"><span class="verdict-badge is-${review.verdict}">${VERDICT_LABELS[review.verdict]}</span><time>${esc(new Date(attempt.createdAt).toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'short' }))}</time></div>`,
    section('Your retelling', `<p class="retell-mine" lang="en">${esc(attempt.text)}</p>`),
    section('Feedback', `<p>${esc(review.feedback)}</p>`),
    section(
      'Missed or wrong',
      review.missed.length
        ? `<ul class="retell-missed">${review.missed
            .map(
              (item) =>
                `<li><button class="guide-jump" data-seek="${item.start}" title="Watch this part again">${formatTime(item.start)} ↗</button><span>${esc(item.point)}</span></li>`,
            )
            .join('')}</ul>`
        : '',
    ),
    section(
      'English',
      review.corrections.length
        ? `<ul class="retell-fix">${review.corrections
            .map(
              (item) =>
                `<li lang="en"><del>${esc(item.original)}</del> → <ins>${esc(item.corrected)}</ins>${item.note ? `<small lang="zh-CN">${esc(item.note)}</small>` : ''}</li>`,
            )
            .join('')}</ul>`
        : '',
    ),
    section('Clearer version', review.better ? `<p class="retell-better" lang="en">${esc(review.better)}</p>` : ''),
    section("The video's answer", reference ? `<p class="retell-reference">${esc(reference)}</p>` : ''),
  ].join('');
}

function renderRetell(): void {
  const question = retellQuestion();
  const older = retellTarget === OLDER;
  const box = $('#retell-question');
  box.hidden = !question && !older;
  $('#retell-text').hidden = older;
  $<HTMLElement>('.retell-actions').hidden = older;
  if (older) {
    const note = document.createElement('span');
    note.textContent = 'The current guide no longer asks these questions. You can read these attempts, not resubmit them.';
    box.replaceChildren(note);
  } else if (question) {
    const text = document.createElement('span');
    text.textContent = question.questionEn || question.question;
    const jump = document.createElement('button');
    jump.className = 'guide-jump';
    jump.dataset.seek = String(question.start);
    jump.textContent = `${formatTime(question.start)} ↗`;
    jump.title = 'Watch where the video covers this';
    box.replaceChildren(text, jump);
  }
  updateRetellActions();
  const mine = older
    ? olderAttempts()
    : retellAttempts.filter((attempt) => attempt.question === retellTarget);
  const shown = mine.find((attempt) => attempt.id === shownAttempt) ?? mine[0];
  $('#retell-history-wrap').hidden = !mine.length;
  $('#retell-history').replaceChildren(
    ...mine.map((attempt) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.dataset.retellAttempt = attempt.id;
      button.setAttribute('aria-pressed', String(attempt === shown));
      const badge = document.createElement('span');
      badge.className = `verdict-badge is-${attempt.review.verdict}`;
      badge.textContent = VERDICT_LABELS[attempt.review.verdict];
      const text = document.createElement('span');
      text.className = 'history-text';
      text.lang = 'en';
      text.textContent = attempt.text;
      const time = document.createElement('time');
      time.textContent = new Date(attempt.createdAt).toLocaleDateString('en-US');
      button.append(badge, text, time);
      item.append(button);
      return item;
    }),
  );
  if (!retellBusy) renderReview(shown);
}

/** This machine's attempts at once, then the account's, which may hold another machine's. */
async function loadRetell(videoId: string): Promise<void> {
  const show = (attempts: RetellAttempt[]) => {
    if (state.video?.id !== videoId) return;
    retellAttempts = attempts;
    renderRetellTargets();
  };
  show(await readAttempts(videoId));
  show(await syncAttempts(videoId, cloud));
}

function resetRetell(): void {
  retellAttempts = [];
  retellTarget = '';
  shownAttempt = undefined;
  retellDrafts.clear();
  $<HTMLTextAreaElement>('#retell-text').value = '';
  renderRetellTargets();
}

function chooseRetellTarget(target: string): void {
  const text = $<HTMLTextAreaElement>('#retell-text');
  retellDrafts.set(retellTarget, text.value);
  retellTarget = target;
  text.value = retellDrafts.get(target) ?? '';
  shownAttempt = undefined;
  renderRetell();
}

async function submitRetell(): Promise<void> {
  const video = state.video;
  const text = $<HTMLTextAreaElement>('#retell-text').value.trim();
  if (!video || retellBusy || englishWords(text) < MIN_RETELL_WORDS) return;
  const question = retellQuestion();
  const request: AiRequest = {
    task: 'retell',
    ...aiContext(),
    question: question?.question ?? '',
    ...(question?.answerEn || question?.answer
      ? { reference: question.answerEn || question.answer }
      : {}),
    text,
  };
  retellBusy = true;
  const box = $('#retell-review');
  box.hidden = false;
  box.innerHTML =
    '<div class="pending is-pending" aria-busy="true"><span class="pending-label">Getting ready…</span><span class="pending-time" aria-hidden="true"></span><button type="button" class="text-button stop-answer">Stop</button></div>';
  box.querySelector('.stop-answer')?.addEventListener('click', () => state.job?.abort());
  updateRetellActions();
  try {
    const result = await run(request, true);
    if (result?.task !== 'retell' || state.video?.id !== video.id) return;
    const attempt: RetellAttempt = {
      id: crypto.randomUUID(),
      question: request.question,
      ...(question ? { start: question.start } : {}),
      text,
      review: result.review,
      createdAt: Date.now(),
    };
    await addAttempt(video.id, video.title, attempt);
    retellAttempts = [attempt, ...retellAttempts.filter((item) => item.id !== attempt.id)];
    shownAttempt = attempt.id;
    void syncAttempts(video.id, cloud).catch(() => undefined);
  } finally {
    retellBusy = false;
    if (state.video?.id === video.id) renderRetell();
  }
}

const TERM_LABELS: Record<TermKind, string> = {
  concept: 'Concept',
  person: 'Person',
  tool: 'Tool',
  work: 'Work',
  term: 'Term',
};

/** A reference list that doubles as navigation: every entry knows where it first appears. */
function renderGlossary(): void {
  const terms = state.glossary?.terms ?? [];
  const list = $('#glossary-list');
  list.hidden = !terms.length;
  $('#glossary-empty').hidden = Boolean(terms.length);
  $('#glossary-refresh').hidden = !terms.length;
  $('#glossary-count').textContent = terms.length ? `${terms.length}` : '';
  // The footer entry carries the count, because the view it opens is no longer visible in the bar.
  $('#glossary-badge').textContent = terms.length ? String(terms.length) : '';
  list.replaceChildren(
    ...terms.map((entry) => {
      const card = document.createElement('div');
      card.className = 'term-card';

      const head = document.createElement('div');
      head.className = 'term-head';
      const kind = document.createElement('span');
      kind.className = 'term-kind';
      kind.textContent = TERM_LABELS[entry.kind];
      const name = document.createElement('span');
      name.className = 'term-name';
      name.textContent = entry.term;
      head.append(kind, name);

      const jump = document.createElement('button');
      jump.className = 'term-jump';
      jump.dataset.seek = String(entry.start);
      jump.textContent = `${formatTime(entry.start)} ↗`;
      jump.title = 'Jump to where it first comes up';

      const meaning = document.createElement('p');
      meaning.className = 'term-meaning';
      meaning.textContent = entry.meaning || 'The subtitles do not explain it.';

      card.append(head, jump, meaning);
      return card;
    }),
  );
}

function renderClips(): void {
  publishClipStatus();
  syncPickButtons();
  const list = $('#notes-list');
  const clips = state.clips;
  list.hidden = !clips.length;
  $('#notes-empty').hidden = Boolean(clips.length);
  $('#notes-count').textContent = clips.length ? `${clips.length}` : '';
  $('#notes-badge').textContent = clips.length ? String(clips.length) : '';
  $<HTMLButtonElement>('#notes-clear').hidden = !clips.length;
  list.replaceChildren(
    ...clips.map((clip) => {
      const card = document.createElement('div');
      card.className = 'clip-card';

      const head = document.createElement('div');
      head.className = 'clip-head';
      const jump = document.createElement('button');
      jump.className = 'term-jump';
      jump.dataset.seek = String(clip.start);
      jump.textContent = `${formatTime(clip.start)} ↗`;
      if (workspace && clip.end !== undefined) {
        delete jump.dataset.seek;
        jump.dataset.playClip = clip.id;
        jump.textContent = `↻ Loop  ${clipTime(clip.start)} – ${clipTime(clip.end)}`;
      }
      const remove = document.createElement('button');
      remove.className = 'text-button clip-remove';
      remove.dataset.unclip = noteRef(state.video?.id ?? '', clip.id);
      remove.textContent = 'Delete';
      head.append(jump, remove);

      const body = document.createElement('button');
      body.className = 'clip-body';
      body.dataset.note = noteRef(state.video?.id ?? '', clip.id);
      const text = document.createElement('p');
      text.className = 'clip-text';
      text.textContent = clip.text;
      body.append(text);
      if (clip.translation) {
        const translation = document.createElement('p');
        translation.className = 'clip-translation';
        translation.textContent = clip.translation;
        body.append(translation);
      }
      card.append(head, body);

      // A two-row edit box turned every note into a form and a long AI explanation into a
      // scrollbar. The card reads; the drawer, which has the room, is where it is written.
      const comment = document.createElement('button');
      comment.className = clip.comment ? 'clip-comment-open' : 'clip-comment-open is-empty';
      comment.dataset.note = noteRef(state.video?.id ?? '', clip.id);
      comment.textContent = clip.comment || 'Write your thoughts…';
      card.append(comment);
      return card;
    }),
  );
}

const cloud = accountCloud;

/**
 * Clips belong to the video, not to a session, so they are reloaded whenever it changes: this
 * machine's copy first so the list paints at once, then the account's if that one is newer.
 */
async function loadClips(videoId: string): Promise<void> {
  let displayed = state.clips;
  const show = (clips: Clip[]) => {
    // Transcript loads are independent. Only replace the list if it hasn't been edited since.
    if (state.video?.id !== videoId || displayed !== state.clips) return;
    // Re-rendering an unchanged list would take focus from a comment being typed.
    if (JSON.stringify(clips) === JSON.stringify(state.clips)) return;
    displayed = state.clips = clips;
    renderClips();
  };
  show(await readClips(videoId));
  show(await syncClips(videoId, cloud));
}

/**
 * A note names the video it belongs to, so editing one from another video is the same work as
 * editing one from this video: read that video's notes, write them back, push them up.
 */
function noteRef(videoId: string, id: string): string {
  return `${videoId}|${id}`;
}

async function clipsOf(videoId: string): Promise<Clip[]> {
  return videoId === state.video?.id ? state.clips : await readClips(videoId);
}

async function saveClips(videoId: string, clips: Clip[]): Promise<void> {
  if (videoId === state.video?.id) {
    state.clips = clips;
    renderClips();
  }
  try {
    await writeClips(videoId, clips);
  } catch (error) {
    // A quota error can happen before the notes write or while updating the index.
    const saved = await readClips(videoId);
    if (videoId === state.video?.id && state.clips === clips) {
      state.clips = saved;
      renderClips();
    }
    throw error;
  }
  // Already safe on this machine. If the upload fails, the next sync finds these newer and retries.
  void pushClips(videoId, cloud).catch(() => undefined);
  // And the account's index learns what this video now holds, so another machine sees it too.
  void syncNoteIndex(cloud).catch(() => undefined);
}

async function removeClip(ref: string): Promise<void> {
  const [videoId = '', id = ''] = ref.split('|');
  if (!videoId || !id) return;
  const clips = await clipsOf(videoId);
  await saveClips(
    videoId,
    clips.filter((clip) => clip.id !== id),
  );
}

async function editComment(ref: string, comment: string): Promise<void> {
  const [videoId = '', id = ''] = ref.split('|');
  if (!videoId || !id) return;
  const clips = videoId === state.video?.id ? state.clips : await readClips(videoId);
  const clip = clips.find((item) => item.id === id);
  if (!clip || clip.comment === comment) return;
  await saveClips(
    videoId,
    clips.map((item) => (item === clip ? { ...item, comment } : item)),
  );
}

/** Keeps the line, its translation and where it came from, so a note stands on its own later. */
async function addClip(
  start: number,
  text: string,
  translation: string,
  comment = '',
  end?: number,
  pick?: ListeningPick,
): Promise<void> {
  if (!state.video || !text.trim()) return;
  const kept = end === undefined
    ? state.clips.find((clip) => clip.start === start && clip.end === undefined && clip.text === text)
    : savedRange({ start, end });
  if (kept) {
    // Explaining a line that is already a note is worth something: it fills in what was empty.
    if (!comment || kept.comment) {
      toast('Already in your notes');
      return;
    }
    await editComment(noteRef(state.video.id, kept.id), comment);
    toast('Added the AI explanation to this note');
    return;
  }
  if (state.clips.length >= MAX_CLIPS)
    throw new Error('This video has reached the note limit. Delete a note before saving a clip.');
  const clips = [
    ...state.clips,
    {
      id: crypto.randomUUID(),
      start,
      ...(end === undefined ? {} : {end}),
      ...(pick ? { pick } : {}),
      text: text.trim(),
      translation: translation.trim(),
      comment,
      createdAt: new Date().toISOString(),
      videoId: state.video.id,
      videoTitle: state.video.title,
    },
  ].sort((a, b) => a.start - b.start);
  await saveClips(state.video.id, clips);
  toast(end === undefined ? 'Saved to notes' : 'Saved to Learning center → Listening clips');
}

function savedRange(range: Segment) {
  return state.clips.find((clip) => clip.start === range.start && clip.end === range.end);
}

async function toggleBookmark(range: Segment) {
  const clip = savedRange(range);
  if (!clip) return saveRange(range);
  if (!state.video) return;

  if (clip.comment.trim()) {
    const note = { ...clip };
    delete note.end;
    delete note.pick;
    await saveClips(state.video.id, state.clips.map((item) => (item === clip ? note : item)));
    toast('Bookmark removed. Your note was kept.');
  } else {
    const editor = document.querySelector<HTMLTextAreaElement>('#explain-panel-body .note-comment');
    if (editor?.dataset.comment === noteRef(state.video.id, clip.id)) closeExplainPanel();
    await saveClips(state.video.id, state.clips.filter((item) => item !== clip));
    toast('Bookmark removed');
  }
}

async function saveRange(range: Segment) {
  const cues = state.transcript?.cues.filter((cue) => overlaps(cue, range)) ?? [];
  const text =
    cues.map((cue) => cue.text).join(' ') ||
    `Clip · ${clipTime(range.start)} – ${clipTime(range.end)}`;
  const translation = cues
    .map((cue) => state.translations[cue.id])
    .filter(Boolean)
    .join(' ');
  const pick = state.picks?.find(item => item.start === range.start && item.end === range.end);
  await addClip(range.start, text, translation, '', range.end, pick);
}

async function clipActiveCue(index = state.activeCue): Promise<void> {
  const cue = state.transcript?.cues[index];
  if (!cue) {
    notice('No subtitle is playing yet to save.');
    return;
  }
  await addClip(cue.start, cue.text, state.translations[cue.id] ?? '');
}

async function clipSelection(): Promise<void> {
  const cue = state.transcript?.cues[selectedCue];
  if (!cue || !selectedTerm) return;
  hideExplain();
  await addClip(cue.start, selectedTerm, state.translations[cue.id] ?? '');
}

async function generateGlossary(): Promise<void> {
  const context = aiContext();
  const result = await run({ task: 'glossary', ...context }, Boolean(state.glossary));
  if (result?.task !== 'glossary') return;
  state.glossary = result.glossary;
  renderGlossary();
  showTab('glossary');
  toast(`Found ${result.glossary.terms.length} terms`);
}

function guideMode(picks: boolean) {
  $('#question-view').hidden = picks;
  $('#pick-view').hidden = !picks;
  document.querySelectorAll<HTMLButtonElement>('[data-guide-mode]').forEach(button => {
    button.setAttribute('aria-pressed', String((button.dataset.guideMode === 'picks') === picks));
  });
}

function syncPickButtons() {
  document.querySelectorAll<HTMLButtonElement>('[data-save-pick]').forEach(button => {
    const pick = state.picks?.[Number(button.dataset.savePick)];
    if (!pick) return;
    const saved = Boolean(savedRange(pick));
    button.textContent = saved ? 'Saved' : 'Save';
    button.setAttribute('aria-pressed', String(saved));
    button.title = saved ? 'Remove clip bookmark' : 'Save to Learning center';
    button.closest('.pick-card')?.classList.toggle('is-selected',
      practiceRange?.start === pick.start && practiceRange.end === pick.end);
  });
}

function renderPicks() {
  const picks = state.picks ?? [];
  $('#pick-empty').hidden = picks.length > 0;
  $('#pick-tools').hidden = $('#pick-list').hidden = !picks.length;
  $('#pick-list').innerHTML = picks.map((pick, index) => `
    <article class="pick-card">
      <button class="pick-play" data-play-pick="${index}" title="Loop this clip">
        <span class="pick-time">${clipTime(pick.start)} – ${clipTime(pick.end)} <b>${esc(pick.level)}</b></span>
        <strong>${esc(pick.title)}</strong>
        <span class="pick-reason" lang="zh-CN">${esc(pick.reason)}</span>
        <span class="pick-phrases">${pick.phrases.map(p => '<span>' + esc(p) + '</span>').join('')}</span>
      </button>
      <button class="text-button pick-save" data-save-pick="${index}">Save</button>
    </article>`).join('');
  syncPickButtons();
}

async function generatePicks() {
  const result = await run({ task: 'picks', ...aiContext() }, Boolean(state.picks));
  if (result?.task !== 'picks') return;
  state.picks = result.picks;
  renderPicks();
}

async function generateGuide({ quiet = false } = {}): Promise<void> {
  const context = aiContext();
  const result = await run({ task: 'guide', ...context }, quiet ? false : Boolean(state.guide));
  if (result?.task !== 'guide') return;
  state.guide = result.guide;
  renderGuide();
  // An automatic run must not yank the viewer out of whatever they were reading.
  if (quiet) return;
  showTab('guide');
  toast(`Made ${result.guide.questions.length} guide questions`);
}

/**
 * Whatever was already generated for this video, put back on screen. Only reads: this machine's
 * cache first, then the account's copy, never a provider — opening a video must not spend anyone's
 * credits, and an automatic run would also hold the one job slot the next click needs.
 */
async function restoreSavedResults(version: number): Promise<void> {
  const settings = state.settings;
  const video = state.video;
  const transcript = state.transcript;
  if (!settings || !video || !transcript) return;
  const context = { video, transcript, language: TRANSLATION_LANGUAGE };
  const requests: AiRequest[] = [
    ...(workspace ? [{ task: 'picks' as const, ...context }] : []),
    { task: 'guide', ...context },
    { task: 'glossary', ...context },
  ];
  for (const request of requests) {
    if (version !== state.loadVersion) return;
    if (request.task !== 'picks' && !aiReady(settings)) continue;
    const found = await findSaved(request, settings).catch(() => undefined);
    if (!found || version !== state.loadVersion) continue;
    if (found.task === 'picks' && !state.picks) {
      state.picks = found.picks;
      renderPicks();
    } else if (found.task === 'guide') {
      state.guide = found.guide;
      renderGuide();
    } else if (found.task === 'glossary') {
      state.glossary = found.glossary;
      renderGlossary();
    }
  }
}

function trackFingerprint(video: VideoInfo): string {
  return JSON.stringify(
    video.tracks
      .map(({ id, language, automatic }) => JSON.stringify([id, language, automatic]))
      .sort(),
  );
}

/** Retry newly discovered tracks once; repeated player clock updates never trigger requests. */
function recoverTranscriptIfAvailable(): void {
  const video = state.video;
  if (!video?.tracks.length || state.loading || state.transcript?.cues.length) return;
  if (attemptedTrackSets.has(trackFingerprint(video))) return;
  void loadTranscript();
}

function toast(message: string): void {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').classList.add('visible');
  toastTimer = window.setTimeout(() => $('#toast').classList.remove('visible'), 3500);
}

function notice(message: string, error = false): void {
  const target = $('#notice');
  $('#notice-message').textContent = message;
  target.hidden = !message;
  target.classList.toggle('error', error);
}

function on(
  selector: string,
  event: string,
  handler: (event: Event) => void | Promise<void>,
): void {
  $(selector).addEventListener(event, (input) => {
    Promise.resolve()
      .then(() => handler(input))
      .catch((error: unknown) => notice(errorMessage(error), true));
  });
}

const reader = new LineReader(() => command({action:'pause'}));

async function command(command: PlayerCommand): Promise<void> {
  if (tabId < 0) return;
  await send({ type: 'player:command', tabId, command });
}

async function seek(time: number): Promise<void> {
  reader.close();
  resumeFollowing();
  await command({ action: 'seek', time });
  // The embedded player publishes the effective target, which may be clamped to the clip.
  if (workspace) return;
  if (state.video) state.video.currentTime = time;
  // The page clears the previous overlay on seek, even when the cue stays the same.
  lastOverlay = '';
  updatePlayback();
}

function showTab(tab: Tab): void {
  if (tab !== 'transcript') reader.close();
  state.tab = tab;
  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((button) => {
    const selected = button.dataset.tab === tab;
    // The footer entries are buttons, not tabs: aria-selected would be meaningless on them, and
    // taking them out of the tab order would strand them.
    if (button.classList.contains('footer-tab')) {
      button.setAttribute('aria-pressed', String(selected));
      button.classList.toggle('is-active', selected);
      return;
    }
    button.setAttribute('aria-selected', String(selected));
    if (button.getAttribute('role') === 'tab') button.tabIndex = selected ? 0 : -1;
  });
  for (const name of VIEWS) {
    $(`#view-${name}`).hidden = name !== tab;
  }
  closeExport();
  if (tab === 'transcript') resumeFollowing();
}

function resetResults(): void {
  state.picks = undefined;
  renderPicks();
  state.guide = undefined;
  state.glossary = undefined;
  renderGuide();
  renderGlossary();
  syncExportMenu();
}

function resetVideo(): void {
  reader.close();
  resetVocabulary();
  state.loadVersion++;
  closeExplainPanel();
  attemptedTrackSets.clear();
  state.job?.abort();
  cancelTranslator();
  state.transcript = undefined;
  state.translations = {};
  state.activeCue = -1;
  state.windowStart = 0;
  state.query = '';
  state.loading = false;
  $('#google-web-fallback').hidden = true;
  $<HTMLInputElement>('#search').value = '';
  $('#messages').innerHTML =
    `<div class="empty chat-welcome"><div class="empty-mark cat-mark">${MASCOT_AVATAR}</div><h2>What would you like to know about this video?</h2><p>AI answers from the subtitles, with times to jump back to.</p></div>`;
  resetResults();
  lastOverlay = '';
  void command({
    action: 'overlay',
    original: '',
    translated: '',
    visible: false,
    mode: state.displayMode,
    enabled: false,
    start: 0,
    end: 0,
  }).catch(() => {});
}

function updateVideo(video: VideoInfo): void {
  const changed = state.video?.id !== video.id;
  const resumed = state.video?.paused && !video.paused;
  if (resumed) reader.close();
  const jumped = Math.abs((state.video?.currentTime ?? video.currentTime) - video.currentTime) > 1.5;
  if (changed) resetVideo();
  const tracksChanged = JSON.stringify(state.video?.tracks) !== JSON.stringify(video.tracks);
  state.video = video;
  if (changed) {
    state.clips = [];
    renderClips();
    void loadClips(video.id).catch(() => undefined);
    resetRetell();
    void loadRetell(video.id).catch(() => undefined);
  }
  $('#video-title').textContent = video.title;
  $('#video-author').textContent = video.author || 'YouTube';
  $('#video-duration').textContent = video.duration > 0 ? formatTime(video.duration) : 'Length unknown';
  if (changed) void loadTranscript();
  else {
    updatePlayback();
    if (resumed || jumped) resumeFollowing();
    if (tracksChanged) recoverTranscriptIfAvailable();
  }
}

async function loadTranscript(): Promise<void> {
  const video = state.video;
  if (!video) return;
  if (video.tracks.length) attemptedTrackSets.add(trackFingerprint(video));
  const version = ++state.loadVersion;
  state.job?.abort();
  state.loading = true;
  updateActions();
  $('#source-state').textContent = 'Reading subtitles';
  notice('');
  if (!state.transcript)
    $('#transcript-list').innerHTML =
      '<div class="empty"><div class="empty-mark">CC</div><h2>Reading subtitles</h2><p>Reading the full subtitle track from this video…</p></div>';
  try {
    const transcript = await send<Transcript>({ type: 'transcript:get', tabId });
    if (version !== state.loadVersion || video.id !== state.video?.id) return;
    installTranscript(transcript);
  } catch (error) {
    if (version !== state.loadVersion) return;
    $('#source-state').textContent = state.transcript ? 'Kept the loaded subtitles' : 'No subtitles';
    notice(errorMessage(error), true);
    if (!state.transcript) {
      $('#transcript-list').innerHTML =
        `<div class="empty"><div class="empty-mark">CC</div><h2>Could not read the subtitles</h2><p>${esc(errorMessage(error))}</p><p>Try again later, or import an SRT / VTT file to keep going.</p><button class="button" data-retry-transcript>Read again</button><button class="button" data-import>Import subtitles</button></div>`;
    }
  } finally {
    if (version === state.loadVersion) state.loading = false;
    updateActions();
    // Track discovery can finish while the original empty-track request is still pending.
    if (version === state.loadVersion) recoverTranscriptIfAvailable();
  }
}

function installTranscript(transcript: Transcript): void {
  reader.close();
  if (!isEnglish(transcript.language)) throw new Error(NO_ENGLISH_CAPTIONS);
  if (transcript.source === 'youtube')
    transcript = { ...transcript, cues: studySentences(transcript.cues) };
  if (!transcript.cues.length) throw new Error('The subtitle file has no usable lines.');
  if (explainSubject) closeExplainPanel();
  state.transcript = transcript;
  resetVocabulary();
  selectingClip = false;
  clipAnchor = undefined;
  if (workspace) {
    $('#select-clip').hidden = false;
    practiceMessage({cues:transcript.cues.map(({start,end})=>({start,end}))});
  }
  syncListControls();
  state.translations = {};
  $('#google-web-fallback').hidden = true;
  state.query = '';
  state.windowStart = 0;
  state.activeCue = -1;
  $<HTMLInputElement>('#search').value = '';
  resetResults();
  clearTimeout(followTimer);
  browsing = false;
  paintFollow();
  $('#cue-count').textContent = String(transcript.cues.length);
  $('#source-state').textContent = transcript.source === 'import' ? 'Subtitles imported' : 'Subtitles loaded';
  const first = transcript.cues[0];
  const last = transcript.cues.at(-1);
  $('#caption-range').textContent =
    first && last ? `${formatTime(first.start)} - ${formatTime(last.end)}` : '';
  // Partial coverage is not worth a banner: it is jargon at the moment the viewer just wants to
  // read.
  notice('');
  renderTranscript();
  updatePlayback();
  updateActions();
  cancelTranslator();
  const version = state.loadVersion;
  void primeTranslations(version).finally(() => {
    if (version === state.loadVersion) maybeTranslate();
  });
  void restoreSavedResults(version).catch(() => undefined);
}

// A deliberate opt-out lasts for this session. Reading ahead is only a temporary hold.
let browsing = false;
let followTimer: number | undefined;
function paintFollow() {
  const button = $('#follow-btn');
  const following = state.follow && !browsing && !state.query && !selectingClip;
  button.classList.toggle('is-active', following);
  button.setAttribute('aria-pressed', String(following));
  button.textContent = following ? 'Follow' : 'Resume follow';
  button.title = following ? 'Turn off automatic following' : 'Jump to the current subtitle';
}

function browseSubtitles() {
  if (!state.follow || state.query || selectingClip) return;
  browsing = true;
  paintFollow();
  clearTimeout(followTimer);
  followTimer = window.setTimeout(() => {
    if (!state.video?.paused) resumeFollowing();
  }, 3500);
}

function resumeFollowing() {
  clearTimeout(followTimer);
  browsing = false;
  paintFollow();
  followCurrent();
}

/**
 * Where each glossary term first shows up, so marking costs one lookup per term instead of
 * scanning every rendered cue against every term.
 */
function glossaryMarks(cues: Cue[]): Map<number, GlossaryTerm[]> {
  const marks = new Map<number, GlossaryTerm[]>();
  for (const term of state.glossary?.terms ?? []) {
    const index = findCueIndex(cues, term.start);
    if (index < 0) continue;
    const at = marks.get(index);
    if (at) at.push(term);
    else marks.set(index, [term]);
  }
  return marks;
}

/**
 * Ranges are collected against the clean text and spliced in one pass. Wrapping them one at a
 * time would let a later term match inside an earlier term's title attribute.
 */
function markTerms(text: string, terms: GlossaryTerm[], lookup: string, vocab?: VocabMark[]): string {
  const haystack = text.toLocaleLowerCase();
  const ranges: Highlight[] = [];
  // The word just looked up is marked first, so a glossary term never takes its place.
  const needle = lookup.toLocaleLowerCase();
  const found = needle ? haystack.indexOf(needle) : -1;
  if (found >= 0)
    ranges.push({
      at: found,
      end: found + needle.length,
      className: 'word-hit',
      title: `Explaining “${lookup}”`,
    });
  ranges.push(...vocabHighlights(vocab));
  for (const term of terms) {
    const text = term.term.toLocaleLowerCase();
    if (!text) continue;
    const at = haystack.indexOf(text);
    if (at < 0) continue;
    const end = at + text.length;
    ranges.push({
      at,
      end,
      className: 'term-mark',
      title: `${TERM_LABELS[term.kind]} · ${term.meaning || 'The subtitles do not explain it.'}`,
    });
  }
  return highlightText(text, ranges);
}

let selectedTerm = '';
let selectedCue = -1;

function hideExplain(): void {
  $('#explain-bubble').hidden = true;
}

/** Anchors the bubble to the selection, kept inside the panel's own viewport. */
function placeExplain(rect: DOMRect): void {
  const bubble = $('#explain-bubble');
  bubble.hidden = false;
  const width = bubble.offsetWidth;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  const above = rect.top > bubble.offsetHeight + 16;
  bubble.style.left = `${left}px`;
  bubble.style.top = `${above ? rect.top - bubble.offsetHeight - 8 : rect.bottom + 8}px`;
}

/** True when the current selection lies inside this element, which means a drag ended here. */
function selectionInside(element: Element): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.toString().trim()) return false;
  const node = selection.anchorNode;
  const anchor = node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : node?.parentElement;
  return Boolean(anchor && element.contains(anchor));
}

async function copyText(text: string, label: string): Promise<void> {
  if (!text.trim()) throw new Error('Nothing to copy.');
  await navigator.clipboard.writeText(text);
  toast(label);
}

/** Both languages, because the pair is what makes the line worth keeping. */
async function copyCue(index: number): Promise<void> {
  const cue = state.transcript?.cues[index];
  if (!cue) throw new Error('That line is no longer in these subtitles.');
  const translation = state.translations[cue.id];
  await copyText([cue.text, translation].filter(Boolean).join('\n'), 'Copied the line');
}

function offerExplain(): void {
  const selection = window.getSelection();
  const text = selection?.toString().trim() ?? '';
  // Long selections are sentences, not terms; explaining them is what AI 问答 is for.
  if (!selection || selection.isCollapsed || !text || text.length > 80) return hideExplain();
  const node = selection.anchorNode;
  const element = node?.nodeType === Node.ELEMENT_NODE ? (node as Element) : node?.parentElement;
  const cue = element?.closest<HTMLElement>('[data-cue]');
  if (!cue || !$('#transcript-list').contains(cue)) return hideExplain();
  selectedTerm = text;
  selectedCue = Number(cue.dataset.cue);
  const trigger = document.createElement('button');
  trigger.className = 'explain-trigger';
  trigger.dataset.explain = 'true';
  trigger.textContent = `Explain “${text.length > 14 ? text.slice(0, 14) + '…' : text}”`;
  const copy = document.createElement('button');
  copy.className = 'explain-trigger';
  copy.textContent = 'Copy';
  copy.addEventListener('click', () => {
    void copyText(text, 'Copied').catch((error: unknown) => notice(errorMessage(error), true));
    hideExplain();
  });
  const clip = document.createElement('button');
  clip.className = 'explain-trigger';
  clip.dataset.clipSelection = 'true';
  clip.textContent = 'Save note';
  $('#explain-bubble').replaceChildren(trigger, copy, clip);
  placeExplain(selection.getRangeAt(0).getBoundingClientRect());
}

/** Occurrences are found locally: an exact search is both cheaper and more honest than asking. */
function occurrences(term: string): number[] {
  const cues = state.transcript?.cues ?? [];
  const needle = term.toLocaleLowerCase();
  const found: number[] = [];
  for (const cue of cues) {
    if (cue.text.toLocaleLowerCase().includes(needle)) found.push(cue.start);
    if (found.length >= 8) break;
  }
  return found;
}

/**
 * A word is read straight from the text node under the pointer, so the subtitle list keeps its
 * plain markup: no per-word spans to render, to search around, or to keep in step with term marks.
 * Intl.Segmenter also knows where a word ends in scripts that do not write spaces.
 */
const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

function wordAtPoint(x: number, y: number): string {
  const caret = document.caretPositionFromPoint(x, y);
  const node = caret?.offsetNode;
  if (!caret || node?.nodeType !== Node.TEXT_NODE) return '';
  const part = segmenter.segment(node.textContent ?? '').containing(caret.offset);
  return part?.isWordLike ? part.segment : '';
}

const SPEAKER_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2 4.6 5H2.4A.9.9 0 0 0 1.5 6v4a.9.9 0 0 0 .9.9h2.2L8 13.8zM11 5.4a3.6 3.6 0 0 1 0 5.2M12.9 3.3a6.3 6.3 0 0 1 0 9.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/></svg>';

/** Chrome speaks it on the machine: no service to call, no key, and it works offline. */
function speak(text: string, lang: string): void {
  reader.close();
  try {
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = lang;
    speechSynthesis.speak(utterance);
  } catch {
    // A machine with no installed voice simply stays quiet.
  }
}

/** Preserve the English accent when the source supplies a region. */
function speechLang(): string {
  const language = state.transcript?.language.replace('_', '-');
  return language?.includes('-') ? language : 'en-US';
}

function speakButton(text: string, label: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.className = 'speak-button';
  button.dataset.speak = text;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = SPEAKER_ICON;
  return button;
}

/** Keep the user's selection available even while the explanation is loading or unavailable. */
function wordHead(term: string): HTMLElement {
  const head = document.createElement('div');
  head.className = 'word-head';
  const name = document.createElement('h2');
  name.className = 'word-name';
  name.textContent = term;
  const actions = document.createElement('span');
  actions.className = 'word-actions';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.title = `Copy “${term}”`;
  copy.setAttribute('aria-label', copy.title);
  copy.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${cueIcons['copy-cue']}</svg>`;
  copy.addEventListener('click', () => {
    void copyText(term, 'Copied').catch(() => toast('Could not copy. Select the text and copy it manually.'));
  });
  const link = document.createElement('a');
  const url = new URL('https://dictionary.cambridge.org/search/english/direct/');
  url.searchParams.set('q', term);
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.title = `Look up “${term}” in Cambridge Dictionary (new tab)`;
  link.setAttribute('aria-label', link.title);
  link.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6m0-6L10 14m0-9H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5"/></svg>';
  actions.append(speakButton(term, `Read “${term}” aloud`), copy, link);
  head.append(name, actions);
  return head;
}

type ExplainLanguage = 'English' | '简体中文';
interface ExplainSubject {
  term: string;
  cue: number;
  mode: ExplainMode;
  language: ExplainLanguage;
  answers: Partial<Record<ExplainLanguage, Explanation>>;
  failure?: string;
  /** The Chinese dictionary is fetched on demand. Null means it is still loading. */
  entry?: WordEntry | null;
}
let explainSubject: ExplainSubject | undefined;

/** One mark per kind of answer, so the drawer says what it is before its content loads. */
const DRAWER_HEADS = {
  word: {
    title: 'AI dictionary',
    icon: '<path d="M3 3.6h5.2A2.8 2.8 0 0 1 11 6.4v8.2a2.2 2.2 0 0 0-2.2-2.2H3zM19 3.6h-5.2A2.8 2.8 0 0 0 11 6.4v8.2a2.2 2.2 0 0 1 2.2-2.2H19z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  },
  sentence: {
    title: 'AI explains this line',
    icon: '<path d="M8 2.4q1.5 4.1 5.6 5.6-4.1 1.5-5.6 5.6-1.5-4.1-5.6-5.6Q6.5 6.5 8 2.4z" fill="currentColor"/><path d="M15 11.4q.8 2.2 3 3-2.2.8-3 3-.8-2.2-3-3 2.2-.8 3-3z" fill="currentColor" opacity="0.7"/>',
  },
  note: {
    title: 'Notes',
    icon: '<path d="M14.2 2.8 17.2 5.8 7.4 15.6l-4 1 1-4z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  },
} as const;

function setDrawerHead(kind: keyof typeof DRAWER_HEADS): void {
  const head = DRAWER_HEADS[kind];
  $('#explain-language').hidden = kind === 'note';
  $('#explain-panel-title').textContent = head.title;
  $('#explain-panel-icon').innerHTML = `<svg viewBox="0 0 20 20">${head.icon}</svg>`;
}

function closeExplainPanel(): void {
  $('#explain-panel').classList.remove('is-open');
  const marked = explainSubject;
  explainSubject = undefined;
  // The mark says which word the drawer is explaining, so it goes when the drawer does.
  if (marked && state.transcript) renderTranscript();
}

/** The line it came from: what makes this a video dictionary rather than a dictionary. */
function sourceQuote(cue: Cue): HTMLElement {
  const quote = document.createElement('button');
  quote.className = 'explain-source';
  quote.dataset.seek = String(cue.start);
  const time = document.createElement('time');
  time.textContent = formatTime(cue.start);
  const text = document.createElement('span');
  text.className = 'explain-source-text';
  text.textContent = cue.text;
  quote.append(time, text);
  const translation =
    explainSubject?.language === TRANSLATION_LANGUAGE && state.translations[cue.id];
  if (translation) {
    const line = document.createElement('span');
    line.className = 'explain-source-translation';
    line.textContent = translation;
    quote.append(line);
  }
  return quote;
}

function explainSection(label: string, text: string): HTMLElement {
  const block = document.createElement('section');
  block.className = 'explain-section';
  const heading = document.createElement('h3');
  heading.textContent = label;
  const body = document.createElement('p');
  body.className = 'explain-meaning';
  body.textContent = text;
  block.append(heading, body);
  return block;
}

function renderSense(sense: WordSense): HTMLElement {
  const card = document.createElement('div');
  card.className = 'sense-card';
  const head = document.createElement('div');
  head.className = 'sense-head';
  if (sense.pos) {
    const pos = document.createElement('span');
    pos.className = 'sense-pos';
    pos.textContent = sense.pos;
    head.append(pos);
  }
  const gloss = document.createElement('span');
  gloss.className = 'sense-gloss';
  gloss.textContent = sense.gloss;
  head.append(gloss);
  card.append(head);
  for (const [className, value] of [
    ['sense-definition', sense.definition],
    ['sense-example', sense.example],
    ['sense-example-translation', sense.exampleTranslation],
  ] as const) {
    if (!value) continue;
    const line = document.createElement('p');
    line.className = className;
    line.textContent = value;
    if (className === 'sense-example') line.append(speakButton(value, 'Read this example aloud'));
    card.append(line);
  }
  return card;
}

function occurrenceRow(spots: number[]): HTMLElement {
  const row = document.createElement('div');
  row.className = 'explain-spots';
  const label = document.createElement('span');
  label.textContent = `Comes up ${spots.length}${spots.length >= 8 ? '+' : ''} times`;
  row.append(label);
  for (const start of spots) {
    const jump = document.createElement('button');
    jump.className = 'term-jump';
    jump.dataset.seek = String(start);
    jump.textContent = formatTime(start);
    row.append(jump);
  }
  return row;
}

function renderExplanation(
  explanation: Explanation,
  cue: Cue | undefined,
  { mode, term }: ExplainSubject,
): void {
  const parts: HTMLElement[] = [];
  if (mode !== 'sentence') {
    const head = wordHead(term);
    if (explanation.phonetic) {
      const phonetic = document.createElement('span');
      phonetic.className = 'word-phonetic';
      phonetic.textContent = explanation.phonetic;
      head.append(phonetic);
    }
    const kind = document.createElement('span');
    kind.className = 'term-kind';
    kind.textContent = TERM_LABELS[explanation.kind];
    head.append(kind);
    parts.push(head);
  }
  if (cue) parts.push(sourceQuote(cue));
  parts.push(
    explainSection(mode === 'sentence' ? 'What this line says' : 'In this line', explanation.meaning),
  );
  const points = explanation.points ?? [];
  if (points.length) {
    const block = document.createElement('section');
    block.className = 'explain-section';
    const heading = document.createElement('h3');
    heading.textContent = 'Key points';
    const list = document.createElement('dl');
    list.className = 'explain-points';
    for (const point of points) {
      const label = document.createElement('dt');
      label.textContent = point.label;
      const text = document.createElement('dd');
      text.textContent = point.text;
      list.append(label, text);
    }
    block.append(heading, list);
    parts.push(block);
  }
  const senses = explanation.senses ?? [];
  if (senses.length) {
    const block = document.createElement('section');
    block.className = 'explain-section';
    const heading = document.createElement('h3');
    heading.textContent = 'Dictionary';
    block.append(heading, ...senses.map(renderSense));
    parts.push(block);
  }
  const spots = mode === 'sentence' ? [] : occurrences(term);
  if (spots.length > 1) parts.push(occurrenceRow(spots));
  $('#explain-panel-body').replaceChildren(...parts);
}

function skeletonLine(width: string): HTMLElement {
  const line = document.createElement('div');
  line.className = 'skeleton skeleton-line';
  line.style.width = width;
  return line;
}

function waitingLine(label: string): HTMLElement {
  const line = document.createElement('p');
  line.className = 'explain-waiting';
  line.textContent = label;
  return line;
}

function explainBlock(label: string, ...body: HTMLElement[]): HTMLElement {
  const block = document.createElement('section');
  block.className = 'explain-section';
  const heading = document.createElement('h3');
  heading.textContent = label;
  block.append(heading, ...body);
  return block;
}

/** The Chinese dictionary and the contextual explanation can arrive in either order. */
function renderWordCard(subject: ExplainSubject, cue: Cue | undefined): void {
  const { term, language, failure } = subject;
  const explanation = subject.answers[language];
  const entry = language === '简体中文' ? subject.entry : undefined;
  const parts: HTMLElement[] = [];
  const head = wordHead(term);
  if (entry?.phonetic) {
    const phonetic = document.createElement('span');
    phonetic.className = 'word-phonetic';
    phonetic.textContent = `/${entry.phonetic}/`;
    head.append(phonetic);
  }
  if (entry?.translation) {
    const gloss = document.createElement('span');
    gloss.className = 'word-gloss';
    gloss.textContent = entry.translation;
    head.append(gloss);
  }
  parts.push(head);
  if (cue) parts.push(sourceQuote(cue));
  const meaning = explanation?.meaning || failure;
  parts.push(
    meaning
      ? explainSection('In this line', meaning)
      : explainBlock('In this line', waitingLine('AI is reading how this line uses it')),
  );
  const senses = entry?.senses ?? [];
  if (senses.length)
    parts.push(
      explainBlock(
        'Dictionary',
        ...senses.map((sense) => {
          const card = document.createElement('div');
          card.className = 'sense-card';
          const line = document.createElement('div');
          line.className = 'sense-head';
          if (sense.pos) {
            const pos = document.createElement('span');
            pos.className = 'sense-pos';
            pos.textContent = sense.pos;
            line.append(pos);
          }
          const gloss = document.createElement('span');
          gloss.className = 'sense-gloss';
          gloss.textContent = sense.glosses.join('；');
          line.append(gloss);
          card.append(line);
          return card;
        }),
      ),
    );
  else if (entry === null)
    parts.push(explainBlock('Dictionary', skeletonLine('70%'), skeletonLine('52%')));
  const spots = occurrences(term);
  if (spots.length > 1) parts.push(occurrenceRow(spots));
  $('#explain-panel-body').replaceChildren(...parts);
}

/**
 * The shape of the answer, sweeping while it is fetched: for a word, its own name is already
 * known, so it is shown for real and only what is still unknown is drawn as a placeholder.
 */
function explainSkeleton(mode: ExplainMode): HTMLElement[] {
  const parts: HTMLElement[] = [];
  parts.push(waitingLine(mode === 'sentence' ? 'Explaining this line' : 'Looking it up'));
  const body = document.createElement('div');
  body.append(skeletonLine('100%'), skeletonLine('92%'), skeletonLine('60%'));
  parts.push(body);
  if (mode !== 'sentence') {
    for (const width of ['100%', '78%']) {
      const card = document.createElement('div');
      card.className = 'skeleton-card';
      card.append(skeletonLine('40%'), skeletonLine(width), skeletonLine('66%'));
      parts.push(card);
    }
  }
  return parts;
}

function renderSubject(subject: ExplainSubject): void {
  const { mode, term, language, answers, failure } = subject;
  const cue = state.transcript?.cues[subject.cue];
  const answer = answers[language];
  if (mode === 'word') renderWordCard(subject, cue);
  else if (answer) renderExplanation(answer, cue, subject);
  else {
    const parts = failure ? [explainSection('Explanation', failure)] : explainSkeleton(mode);
    if (cue) parts.unshift(sourceQuote(cue));
    if (mode !== 'sentence') parts.unshift(wordHead(term));
    $('#explain-panel-body').replaceChildren(...parts);
  }
}

// The panel runs one AI job at a time. A quick language switch can show the dictionary
// immediately, then use the job slot when the previous explanation finishes.
let explanationQueue = Promise.resolve();

async function loadExplanation(subject: ExplainSubject, language: ExplainLanguage): Promise<void> {
  const { video, transcript } = state;
  if (!video || !transcript || explainSubject !== subject) return;
  if (subject.language !== language || subject.answers[language]) return;
  const centre = Math.max(0, subject.cue);
  const result = await run({
    task: 'explain',
    video,
    transcript: { ...transcript, cues: transcript.cues.slice(Math.max(0, centre - 8), centre + 9) },
    term: subject.term.slice(0, 600),
    mode: subject.mode,
    language,
  });
  if (explainSubject !== subject) return;
  if (result?.task === 'explain') subject.answers[language] = result.explanation;
  if (subject.language !== language) return;
  if (!subject.answers[language])
    subject.failure = state.job
      ? 'Another task is running. Try again when it finishes.'
      : 'No explanation this time. Try again.';
  renderSubject(subject);
}

function showExplanation(subject: ExplainSubject, language: ExplainLanguage): Promise<void> {
  subject.language = language;
  subject.failure = undefined;
  const chinese = language === '简体中文';
  const toggle = $('#explain-language');
  toggle.textContent = chinese ? 'EN' : 'ZH';
  toggle.title = chinese ? 'Show English explanation' : 'Show Chinese translation and explanation';
  toggle.setAttribute('aria-label', toggle.title);
  if (chinese && subject.mode === 'word' && subject.entry === undefined) {
    subject.entry = null;
    void lookupWord(subject.term, language, new AbortController().signal)
      .catch(() => ({ translation: '', phonetic: '', senses: [] }))
      .then((entry) => {
        subject.entry = entry;
        if (explainSubject === subject && subject.language === language) renderSubject(subject);
      });
  }
  renderSubject(subject);
  $('#explain-panel-body').scrollTop = 0;
  if (subject.answers[language]) return Promise.resolve();
  explanationQueue = explanationQueue
    .then(() => loadExplanation(subject, language))
    .catch((error: unknown) => {
      if (explainSubject !== subject || subject.language !== language) return;
      subject.failure = errorMessage(error);
      renderSubject(subject);
    });
  return explanationQueue;
}

async function explainInPanel(term: string, cueIndex: number, mode: ExplainMode): Promise<void> {
  if (!state.video || !state.transcript || !term.trim()) return;
  hideExplain();
  explainSubject = { term, cue: cueIndex, mode, language: 'English', answers: {} };
  renderTranscript();
  $('#explain-panel').classList.add('is-open');
  setDrawerHead(mode === 'sentence' ? 'sentence' : 'word');
  await showExplanation(explainSubject, 'English');
}

async function explainSelection(): Promise<void> {
  // Only single words use the inline bilingual dictionary.
  await explainInPanel(selectedTerm, selectedCue, /\s/.test(selectedTerm) ? 'term' : 'word');
}

/**
 * One note in the drawer: the line it came from, then everything written about it, in a box with
 * the room to read and to write. Saving is the same debounce the list used.
 */
async function openNote(ref: string): Promise<void> {
  const [videoId = '', id = ''] = ref.split('|');
  const clip = (await clipsOf(videoId)).find((item) => item.id === id);
  if (!clip) return;
  const here = videoId === state.video?.id;
  explainSubject = undefined;
  $('#explain-panel').classList.add('is-open');
  setDrawerHead('note');
  const quote = document.createElement(here ? 'button' : 'div');
  quote.className = 'explain-source';
  // Another video's note cannot seek this player, so it links out to where it was taken instead.
  if (here) quote.dataset.seek = String(clip.start);
  const time = document.createElement('time');
  time.textContent = formatTime(clip.start);
  const text = document.createElement('span');
  text.className = 'explain-source-text';
  text.textContent = clip.text;
  quote.append(time, text);
  if (clip.translation) {
    const line = document.createElement('span');
    line.className = 'explain-source-translation';
    line.textContent = clip.translation;
    quote.append(line);
  }
  const label = document.createElement('h3');
  label.textContent = 'My thoughts and the AI explanation';
  const comment = document.createElement('textarea');
  comment.className = 'note-comment';
  comment.maxLength = 2000;
  comment.placeholder = 'Write your thoughts…';
  comment.value = clip.comment;
  comment.dataset.comment = ref;
  // Each editor owns its pending write. Flush it before focus moves to another note or bookmark.
  let pending: number | undefined;
  const flush = () => {
    if (pending === undefined) return;
    clearTimeout(pending);
    pending = undefined;
    void editComment(ref, comment.value).catch((error: unknown) => notice(errorMessage(error), true));
  };
  comment.addEventListener('input', () => {
    clearTimeout(pending);
    pending = window.setTimeout(flush, 600);
  });
  comment.addEventListener('blur', flush);
  const remove = document.createElement('button');
  remove.className = 'text-button clip-remove';
  remove.dataset.unclip = ref;
  remove.textContent = 'Delete note';
  const parts: HTMLElement[] = [quote, label, comment, remove];
  if (!here) {
    const url = watchUrl(videoId, clip.start);
    if (url) {
      const open = document.createElement('a');
      open.className = 'term-jump';
      open.href = url;
      open.target = '_blank';
      open.rel = 'noreferrer noopener';
      open.textContent = `Open on YouTube ${formatTime(clip.start)} ↗`;
      parts.splice(1, 0, open);
    }
  }
  $('#explain-panel-body').replaceChildren(...parts);
  $('#explain-panel-body').scrollTop = 0;
  comment.focus();
}

/** The explanation is the reason the note is worth keeping, so it is what the note carries. */
function explanationNote(explanation: Explanation, mode: ExplainMode): string {
  const lines: string[] = [];
  if (mode !== 'sentence')
    lines.push(`${explanation.term}${explanation.phonetic ? ` ${explanation.phonetic}` : ''}`);
  lines.push(explanation.meaning);
  for (const sense of explanation.senses ?? [])
    lines.push(
      `${sense.pos ? `${sense.pos} ` : ''}${sense.gloss}${sense.definition ? ` · ${sense.definition}` : ''}`,
    );
  return lines.join('\n');
}

/** A bare word is no use in a notebook, so a sentence is kept as the line it was. */
async function clipExplained(): Promise<void> {
  const subject = explainSubject;
  const cue = state.transcript?.cues[subject?.cue ?? -1];
  if (!subject || !cue) return;
  const answer = subject.answers[subject.language];
  await addClip(
    cue.start,
    subject.mode === 'sentence' ? cue.text : subject.term,
    state.translations[cue.id] ?? '',
    answer ? explanationNote(answer, subject.mode) : '',
  );
}

/** The caption under the video. */
function applyDisplayMode(mode: DisplayMode): void {
  state.displayMode = mode;
  updatePlayback();
  publishPreferences();
}

let blind = false;
let peek = -1;
function listenOnly(enabled: boolean) {
  blind = enabled;
  peek = -1;
  reader.close();
  if (enabled) {
    closeExplainPanel();
    state.query = '';
    $<HTMLInputElement>('#search').value = '';
  }
  $<HTMLInputElement>('#search').disabled = enabled;
  $('#listen-only').setAttribute('aria-pressed', String(enabled));
  window.parent.postMessage({ type: 'sidenote:listen', enabled }, location.origin);
  syncListControls();
  renderTranscript();
  resumeFollowing();
}

function syncListControls(): void {
  for (const button of document.querySelectorAll<HTMLElement>('[data-list-mode]'))
    button.setAttribute('aria-pressed', String(!blind && button.dataset.listMode === state.listMode));
  $<HTMLSelectElement>('#display-mode').value = state.listMode;
}

/** The subtitle list on the right, independent of the caption under the video. */
function applyListMode(mode: DisplayMode): void {
  if (blind) listenOnly(false);
  state.listMode = mode;
  try {
    localStorage.setItem(LIST_MODE_KEY, mode);
  } catch {
    // Apply the choice for this page even when it cannot be remembered.
  }
  syncListControls();
  renderTranscript();
  followCurrent();
}

let selectingClip = false;
let clipAnchor: number | undefined;
let practiceRange: Segment | undefined;

function practiceMessage(message: {
  repeat?: boolean;
  cues?: Segment[];
  range?: Segment;
  key?: string;
  anchor?: number;
  saved?: boolean;
}) {
  if (workspace)
    window.parent.postMessage({ type: 'sidenote:practice', ...message }, location.origin);
}

function publishClipStatus() {
  if (!workspace || !practiceRange) return;
  practiceMessage({ saved: Boolean(savedRange(practiceRange)) });
}

function overlaps(cue: Cue, range: Segment) {
  return cue.end > range.start && cue.start < range.end;
}

function paintSelection() {
  const button = $('#select-clip');
  button.setAttribute('aria-pressed', String(selectingClip));
  button.textContent = selectingClip ? 'Cancel' : 'Select';
  const hint = $('#select-hint');
  const cues = state.transcript?.cues;
  const first = clipAnchor === undefined ? undefined : cues?.[clipAnchor];
  hint.hidden = !selectingClip && !practiceRange;
  hint.textContent = !selectingClip
    ? 'Clip selected. Tap the scissors again to cancel.'
    : first
      ? `A · ${clipTime(first.start)}   Choose the last line, or tap the same line again.`
      : 'Choose the first line of your clip.';
  const label =
    selectingClip && first
      ? 'Set end and loop'
      : !selectingClip && practiceRange
        ? 'Cancel clip'
        : 'Set clip start';
  for (const line of document.querySelectorAll<HTMLElement>('.cue[data-cue]')) {
    const index = Number(line.dataset.cue);
    const cue = cues?.[index];
    const selected = selectingClip
      ? index === clipAnchor
      : Boolean(cue && practiceRange && overlaps(cue, practiceRange));
    line.classList.toggle('in-clip', selected);
    const scissors = line.parentElement?.querySelector<HTMLButtonElement>('[data-cut]');
    if (scissors) {
      scissors.title = label;
      scissors.setAttribute('aria-label', label);
    }
    const number = line.querySelector<HTMLElement>('.cue-number');
    if (number && cue) {
      const a = selected && (selectingClip || (practiceRange && cue.start <= practiceRange.start));
      const b = selected && !selectingClip && practiceRange && cue.end >= practiceRange.end;
      number.classList.toggle('boundary', Boolean(a || b));
      number.textContent = a ? (b ? 'A–B' : 'A') : b ? 'B' : String(index + 1);
    }
  }
}

function cutLine(index: number) {
  if (!selectingClip && practiceRange) {
    clipAnchor = undefined;
    practiceMessage({ key: 'escape' });
    return;
  }
  if (!selectingClip) {
    selectingClip = true;
    clipAnchor = undefined;
    hideExplain();
    window.getSelection()?.removeAllRanges();
    paintFollow();
  }
  loopLines(index, false);
}

function loopLines(index: number, extend: boolean) {
  const cues = state.transcript?.cues;
  if (!cues?.[index]) return;
  if (selectingClip && clipAnchor === undefined) {
    clipAnchor = index;
    paintSelection();
    practiceMessage({ anchor: cues[index].start });
    return;
  }
  const from =
    selectingClip || extend
      ? (clipAnchor ?? (state.activeCue >= 0 ? state.activeCue : index))
      : index;
  const range = cueRange(cues, from, index);
  if (!range) return;
  selectingClip = false;
  clipAnchor = from;
  practiceRange = range;
  window.getSelection()?.removeAllRanges();
  paintSelection();
  clearTimeout(followTimer);
  browsing = false;
  paintFollow();
  practiceMessage({ range });
}

const paths = (icon: typeof Copy) => createElement(icon).innerHTML;
const cueIcons = {
  'read-line': paths(Volume2), cut: paths(Scissors), loop: paths(Repeat),
  'copy-cue': paths(Copy), 'explain-cue': paths(Sparkles), 'save-cue': paths(Bookmark),
  peek: paths(Eye), conceal: paths(EyeOff),
};

function cueAction(icon: keyof typeof cueIcons, index: number, label: string) {
  return `<button data-${icon}="${index}" title="${label}" aria-label="${label}">
    <svg viewBox="0 0 24 24" aria-hidden="true">${cueIcons[icon]}</svg>
  </button>`;
}

const vocabByLine = new Map<number, VocabMark[]>();
let vocabReady = false;

function resetVocabulary() {
  vocabByLine.clear();
  vocabReady = false;
  $('#vocab-bar').hidden = true;
  $('#vocab-toggle').setAttribute('aria-pressed', 'false');
  $('#vocab-status').textContent = '';
}

function visibleVocabulary(index: number) {
  return $('#vocab-bar').hidden ? undefined : vocabByLine.get(index);
}

function showVocabulary(marks: VocabMark[], complete: boolean) {
  if (complete) vocabByLine.clear();
  for (const mark of marks) {
    const row = vocabByLine.get(mark.line) ?? [];
    row.push(mark);
    vocabByLine.set(mark.line, row);
  }
  vocabReady = complete;
  if (complete) {
    $('#vocab-prompt').hidden = true;
    $('#vocab-status').textContent = marks.length ? marks.length + ' marks' : 'No highlights found';
  }
  renderTranscript();
  updatePlayback();
}

async function toggleVocabulary() {
  const bar = $('#vocab-bar');
  bar.hidden = !bar.hidden;
  $('#vocab-toggle').setAttribute('aria-pressed', String(!bar.hidden));
  renderTranscript();
  updatePlayback();
  const transcript = state.transcript;
  if (bar.hidden || vocabReady || !transcript || !state.settings) return;
  $('#vocab-prompt').hidden = true;
  $('#vocab-status').textContent = 'Checking saved marks…';
  const saved = await findSaved({ task: 'vocab', ...aiContext() }, state.settings).catch(() => undefined);
  if (transcript !== state.transcript || bar.hidden || vocabReady || state.jobTask === 'vocab') return;
  if (saved?.task === 'vocab') showVocabulary(saved.marks, true);
  else {
    $('#vocab-status').textContent = '';
    $('#vocab-prompt').hidden = false;
  }
}

async function analyzeVocabulary() {
  if (state.job || vocabReady) return;
  vocabByLine.clear();
  const transcript = state.transcript;
  const result = await run({ task: 'vocab', ...aiContext() });
  if (transcript !== state.transcript) return;
  if (result?.task === 'vocab') showVocabulary(result.marks, true);
  else if (!vocabReady) {
    $('#vocab-status').textContent = '';
    $('#vocab-prompt').hidden = false;
    vocabByLine.clear();
    renderTranscript();
    updatePlayback();
  }
}

function renderTranscript(): void {
  const cues = state.transcript?.cues;
  if (!cues) return;
  const query = state.query.toLocaleLowerCase();
  const indices = cues.flatMap((cue, index) =>
    !query || `${cue.text}\n${state.translations[cue.id] || ''}`.toLocaleLowerCase().includes(query)
      ? [index]
      : [],
  );
  state.windowStart = Math.max(0, Math.min(state.windowStart, Math.max(0, indices.length - 1)));
  const visible = indices.slice(state.windowStart, state.windowStart + WINDOW_SIZE);
  const marks = glossaryMarks(cues);
  const parts: string[] = [];
  if (state.windowStart > 0)
    parts.push('<button class="button wide" data-page="previous">Earlier subtitles ↑</button>');
  for (const index of visible) {
    const cue = cues[index];
    if (!cue) continue;
    const marked = marks.get(index);
    const lookup =
      explainSubject?.mode === 'word' && explainSubject.cue === index ? explainSubject.term : '';
    const vocab = visibleVocabulary(index);
    // Peeking in Listen mode should never reveal a glossary or vocabulary translation.
    const source =
      !blind && (marked || lookup || vocab) ? markTerms(cue.text, marked ?? [], lookup, vocab) : esc(cue.text);
    const masked = blind && peek !== index;
    const original = masked ? '<span class="blind-placeholder">Listen and recall</span>' :
      blind || state.listMode !== 'translated' ? `<span class="original">${source}</span>` : '';
    const translated =
      !blind && state.listMode !== 'original' && state.translations[cue.id]
        ? `<span class="translation">${esc(state.translations[cue.id] || '')}</span>`
        : '';
    const pending =
      !original && !translated
        ? '<span class="translation">No translation yet. Use Translate all in the subtitle settings.</span>'
        : '';
    const time = formatTime(cue.start);
    const active = index === state.activeCue;
    const practice = workspace
      ? cueAction('cut', index, 'Set clip start') +
        cueAction('loop', index, 'Loop line at ' + time)
      : '';
    parts.push(
      `<div class="cue-row">
        <button class="cue${active ? ' active' : ''}" data-cue="${index}" data-seek="${cue.start}"${active ? ' aria-current="true"' : ''}>
          <span class="cue-number" aria-hidden="true">${index + 1}</span>
          <time>${time} – ${formatTime(cue.end)}</time>
          ${original}${!blind && original && vocab ? slangNotes(cue.text, vocab) : ''}${translated}${pending}
        </button>
        <div class="cue-actions">
          ${practice}
          ${blind ? cueAction(masked ? 'peek' : 'conceal', index, masked ? 'Reveal this line' : 'Hide this line') :
            cueAction('read-line', index, 'Read aloud · normal then slow') +
            cueAction('copy-cue', index, 'Copy this line') +
            cueAction('save-cue', index, 'Save this line to notes') +
            cueAction('explain-cue', index, 'Ask AI to explain this line')}
        </div>
      </div>`,
    );
  }
  if (state.windowStart + WINDOW_SIZE < indices.length)
    parts.push('<button class="button wide" data-page="next">Later subtitles ↓</button>');
  $('#transcript-list').innerHTML =
    parts.join('') ||
    '<div class="empty"><h2>No matching subtitles</h2><p>Try another word, or clear the search to see them all.</p><button class="button" data-search-clear>Clear search</button></div>';
  if (workspace) paintSelection();
  reader.paint();
  scheduleFollow();
}

let followFrame = 0;
function scheduleFollow() {
  if (followFrame) return;
  followFrame = requestAnimationFrame(() => {
    followFrame = 0;
    followCurrent();
  });
}

function followCurrent(): void {
  if (
    reader.index !== undefined ||
    !state.follow ||
    browsing ||
    selectingClip ||
    state.query ||
    state.activeCue < 0 ||
    state.tab !== 'transcript'
  )
    return;
  let target = document.querySelector<HTMLElement>(`[data-cue="${state.activeCue}"]`);
  if (!target) {
    state.windowStart = Math.max(0, state.activeCue - 12);
    renderTranscript();
    target = document.querySelector<HTMLElement>(`[data-cue="${state.activeCue}"]`);
  }
  if (!target) return;
  const container = $('#transcript-list');
  const rect = target.getBoundingClientRect();
  const parent = container.getBoundingClientRect();
  const offset = rect.top - parent.top - Math.max(0, (container.clientHeight - rect.height) * 0.36);
  if (Math.abs(offset) > 3) {
    container.scrollTo({
      top: container.scrollTop + offset,
      behavior:
        Math.abs(offset) > container.clientHeight ||
        matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth',
    });
  }
}

function updatePlayback(): void {
  publishPreferences();
  const cues = state.transcript?.cues;
  if (!cues || !state.video) return;
  const index = findCueIndex(cues, state.video.currentTime);
  if (index !== state.activeCue) {
    document.querySelector('.cue.active')?.classList.remove('active');
    document.querySelector('.cue[aria-current]')?.removeAttribute('aria-current');
    state.activeCue = index;
    if (blind && peek !== -1) {
      peek = -1;
      renderTranscript();
    }
    const current = document.querySelector(`[data-cue="${index}"]`);
    current?.classList.add('active');
    current?.setAttribute('aria-current', 'true');
    followCurrent();
  }
  const cue = cues[index];
  const enabled = $<HTMLInputElement>('#overlay-enabled').checked;
  const overlay = {
    vocab: workspace && enabled && state.displayMode !== 'translated' ? visibleVocabulary(index) : undefined,
    original: state.displayMode === 'translated' ? '' : cue?.text || '',
    translated: state.displayMode === 'original' ? '' : state.translations[cue?.id || ''] || '',
    visible: enabled && Boolean(cue),
    // Sent even when there is nothing to show: the overlay sizes itself from the mode, not from
    // the text, which is what keeps the video still.
    mode: state.displayMode,
    enabled,
    start: cue?.start ?? 0,
    end: cue?.end ?? 0,
  };
  const identity = JSON.stringify(overlay);
  if (identity !== lastOverlay) {
    lastOverlay = identity;
    void command({ action: 'overlay', ...overlay }).catch(() => {});
  }
  maybeTranslate();
}

function updateActions(): void {
  const unavailable =
    !state.transcript?.cues.length ||
    state.loading ||
    Boolean(state.job) ||
    savingTranslationEngine;
  $<HTMLButtonElement>('#translate-btn').disabled = unavailable;
  $<HTMLButtonElement>('#dictation-open').disabled = !state.transcript?.cues.length || state.loading;
  const marking = state.jobTask === 'vocab';
  $<HTMLButtonElement>('#vocab-toggle').disabled = !state.transcript || state.loading || marking;
  $<HTMLButtonElement>('#vocab-start').disabled = unavailable;
  $('#vocab-stop').hidden = !marking;
  if (marking) $('#vocab-prompt').hidden = true;
  document.querySelectorAll<HTMLButtonElement>('[data-find-picks]').forEach(button => {
    button.disabled = unavailable;
    button.title = state.transcript ? 'Uses your connected AI' : 'Load English subtitles first';
  });
  // Searching the library reads no transcript from this tab, so it stays available on a video
  // whose subtitles never loaded.
  $<HTMLButtonElement>('#ask-btn').disabled =
    state.askScope === 'library' ? state.searching || Boolean(state.job) : unavailable;
  document
    .querySelectorAll<HTMLButtonElement>('.scope-chip')
    .forEach((chip) => (chip.disabled = state.searching || Boolean(state.job)));
  const translateButton = $<HTMLButtonElement>('#translate-btn');
  const engine = resolveTranslationEngine(state.settings || { hasApiKey: false, model: '' });
  translateButton.textContent = translator ? 'Translating…' : 'Translate all';
  translateButton.title =
    engine === 'google'
      ? 'Uses Google Translate, no API key needed; translates every line now.'
      : 'Sends every line to your AI to translate; normally lines are translated as the video plays.';
  const autoNote = autoTranslateOn() ? 'translating as it plays' : 'auto-translate is off; use Translate all';
  $('#translation-hint').textContent =
    engine === 'google'
      ? `Default · Google Translate, no key, nothing to download, instant; ${autoNote}.`
      : state.settings?.hasApiKey && state.settings.model
        ? `AI · your model and API credit, nearest lines first; ${autoNote}.`
        : 'AI subtitles need a provider and a key first.';
  const engineBusy = Boolean(state.job) || savingTranslationEngine;
  const googleTab = $<HTMLButtonElement>('#engine-google');
  const aiTab = $<HTMLButtonElement>('#engine-ai');
  googleTab.setAttribute('aria-selected', String(engine === 'google'));
  aiTab.setAttribute('aria-selected', String(engine === 'ai'));
  googleTab.disabled = engineBusy;
  aiTab.disabled = engineBusy;
  $<HTMLButtonElement>('#reload-transcript').disabled = state.loading;
  $<HTMLButtonElement>('#settings-open').disabled = Boolean(state.job);
  // Translation paints subtitles as it goes, an explanation is a two-second aside, and a question
  // is answered inside the conversation; none of them belongs behind the full-panel waiting card.
  $('#job-status').dataset.task = state.jobTask ?? 'guide';
  $('#job-status').hidden =
    !state.job ||
    marking ||
    state.jobTask === 'translate' ||
    state.jobTask === 'explain' ||
    state.jobTask === 'ask' ||
    state.jobTask === 'retell';
  updateRetellActions();
  syncExportMenu();
  publishPreferences();
}

let jobTicker = 0;
let jobStartedAt = 0;
let jobDone = 0;
let jobTotal = 0;

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Deliberately coarse: an estimate from a handful of segments is not worth a precise-looking number. */
function formatRemaining(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${Math.max(10, Math.ceil(seconds / 10) * 10)} s`;
  return `${Math.max(1, Math.round(seconds / 60))} min`;
}
/** Past this, the number stops being information and starts being a threat. */
const LONG_WAIT_MS = 55 * 60_000;

/**
 * The only thing worth telling someone who is waiting is how much longer. How the work is divided
 * up, and what it does when a part of it fails, is the code's business, not theirs.
 */
function waitingHint(elapsed: number): string {
  if (jobTotal > 1 && jobDone >= jobTotal) return 'Putting it together, almost done';
  // Sitting on "estimating" for a minute is worse than a rough number, so one finished piece is
  // enough to quote from — rounded hard enough that being a little off does not show.
  if (jobTotal <= 1 || jobDone < 1) return 'Reading the video…';
  const remaining = (elapsed / jobDone) * (jobTotal - jobDone);
  // "116 分钟" reads as a wrong number rather than as a long wait, and it is not that precise.
  if (remaining >= LONG_WAIT_MS) return 'Processing this video may take over an hour.';
  return `About ${formatRemaining(remaining)} left`;
}

function tickJob(): void {
  const elapsed = Date.now() - jobStartedAt;
  $('#job-elapsed').textContent = `${formatElapsed(elapsed)} elapsed`;
  const pendingTime = document.querySelector('.is-pending .pending-time');
  if (pendingTime) pendingTime.textContent = formatElapsed(elapsed);
  $('#job-hint').textContent = waitingHint(elapsed);
}
function startJobTicker(): void {
  jobStartedAt = Date.now();
  jobDone = 0;
  jobTotal = 0;
  clearInterval(jobTicker);
  tickJob();
  jobTicker = window.setInterval(tickJob, 1000);
}
function stopJobTicker(): void {
  clearInterval(jobTicker);
  jobTicker = 0;
}

function updateProgress(progress: JobProgress): void {
  $('#job-label').textContent = progress.label;
  const pendingLabel = document.querySelector('.is-pending .pending-label');
  if (pendingLabel) pendingLabel.textContent = progress.label;
  const total = Math.max(1, progress.total);
  const completed = Math.min(Math.max(0, progress.completed), total);
  jobTotal = progress.total;
  jobDone = completed;
  // Before the first batch reports back there is no real ratio to show.
  const unknown = progress.total <= 1;
  const ratio = unknown ? 0 : completed / total;
  $('#job-progress').classList.toggle('is-indeterminate', unknown);
  $('#job-progress').setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
  $('#job-bar').style.width = unknown ? '' : `${(ratio * 100).toFixed(1)}%`;
  $('#job-step').textContent = unknown ? '' : `${Math.round(ratio * 100)}%`;
}

/**
 * What makes two requests the same piece of work. The video, its subtitles, the language and the
 * prompt decide that — not the model that happened to run it. A result belongs to the account and
 * the video: changing model, or moving to another machine, must not hide what is already there.
 */
function resultKey(request: AiRequest, settings: PublicSettings, legacy = false): Promise<string> {
  // The watch tab and Learning center may supply different URLs, titles or track IDs.
  if (request.task === 'picks' || request.task === 'vocab') return cacheKey({
    task: request.task, videoId: request.video.id, language: request.language,
    cues: request.transcript.cues.map(({start, end, text}) => [start, end, text]),
  });
  const identity =
    'video' in request
      ? {
          ...request,
          video: {
            id: request.video.id,
            title: request.video.title,
            url: request.video.url,
            duration: request.video.duration,
          },
        }
      : request;
  return cacheKey({
    request: identity,
    // Guides gained an English copy of each question; ones kept before that are not reused.
    // Version 2: some version-1 guides came back with Chinese in their English fields.
    ...(request.task === 'guide' ? { bilingual: 2 } : {}),
    // Results kept before this were filed under the model too, and are still found under it once.
    ...(legacy
      ? {
          model: settings.model,
          baseUrl: settings.baseUrl,
          temperature: settings.temperature,
        }
      : {}),
    version: 3,
  });
}

/**
 * What the account already holds for this request, under the current key or the one used before
 * the model stopped being part of it. Anything found under the old key is re-filed under the new
 * one, so the next lookup is direct and the result survives the next model change.
 */
async function findSaved(
  request: AiRequest,
  settings: PublicSettings,
): Promise<AiResult | undefined> {
  const key = await resultKey(request, settings);
  const found = await savedResult(key, request.task);
  if (request.task === 'vocab') {
    if (found?.task !== 'vocab' || !Array.isArray(found.marks) || !found.marks.every(mark =>
      mark && Number.isInteger(mark.line) && Number.isInteger(mark.at) && Number.isInteger(mark.end) &&
      mark.at >= 0 && mark.end > mark.at && mark.end <= (request.transcript.cues[mark.line]?.text.length ?? 0) &&
      ['slang', 'focus', 'optional'].includes(mark.kind) && typeof mark.gloss === 'string' && mark.gloss.length <= 64
    )) return;
    return found;
  }
  if (request.task === 'picks') {
    if (found?.task !== 'picks' || !Array.isArray(found.picks) || !found.picks.length ||
        found.picks.length > 5 || !found.picks.every(validPick)) return;
    return found;
  }
  if (found) return found;
  const older = await savedResult(await resultKey(request, settings, true), request.task);
  if (older) {
    await writeCache(key, older).catch(() => undefined);
    void cloud.put(key, older, Date.now()).catch(() => undefined);
  }
  return older;
}

/** This machine's cache first; failing that, a copy the account kept from another machine. */
async function savedResult(key: string, task: AiRequest['task']): Promise<AiResult | undefined> {
  const cached = await readCache<AiResult>(key);
  if (cached) return cached;
  try {
    const found = await cloud.get(key);
    const result = found?.value as AiResult | undefined;
    if (result?.task !== task) return undefined;
    await writeCache(key, result).catch(() => undefined);
    return result;
  } catch {
    // Offline, or the session lapsed: generating it again is the fallback either way.
    return undefined;
  }
}

async function run(request: AiRequest, force = false): Promise<AiResult | undefined> {
  const version = state.loadVersion;
  if (state.job || state.loading || savingTranslationEngine) return;
  state.settings = await send<PublicSettings>({ type: 'settings:get' });
  if (state.job || state.loading || savingTranslationEngine || version !== state.loadVersion)
    return;
  const settings = state.settings;
  if (!aiReady(settings)) {
    openSettings();
    notice(
      settings.mode === 'hosted'
        ? 'Sign in to the hosted service to use AI.'
        : 'Connect your provider with an API key to use AI.',
    );
    return;
  }
  const controller = new AbortController();
  state.job = controller;
  state.jobTask = request.task;
  updateActions();
  updateProgress({ jobId: '', completed: 0, total: 1, label: 'Getting ready…' });
  startJobTicker();
  notice('');
  $('#google-web-fallback').hidden = true;
  try {
    const key = await resultKey(request, settings);
    const cached = force ? undefined : await findSaved(request, settings);
    if (cached && !controller.signal.aborted && version === state.loadVersion) {
      toast('Used the saved result');
      if (cached.notice) notice(cached.notice);
      return cached;
    }
    if (controller.signal.aborted || version !== state.loadVersion) return;
    const result = await runJob(request, controller.signal, progress => {
      if (controller.signal.aborted || version !== state.loadVersion) return;
      if (request.task === 'vocab') {
        $('#vocab-status').textContent = `Marking… ${progress.completed}/${progress.total}`;
        if (progress.vocab?.length) showVocabulary(progress.vocab, false);
      } else updateProgress(progress);
    });
    if (controller.signal.aborted || version !== state.loadVersion) return;
    const currentSettings = await send<PublicSettings>({ type: 'settings:get' });
    const sameProvider =
      currentSettings.baseUrl === settings.baseUrl &&
      currentSettings.model === settings.model &&
      currentSettings.temperature === settings.temperature;
    if (
      sameProvider &&
      request.task !== 'retell' &&
      !controller.signal.aborted &&
      version === state.loadVersion
    ) {
      try {
        await writeCache(key, result);
      } catch {
        toast('Done, but the local cache is full.');
      }
      void cloud.put(key, result, Date.now()).catch(() => undefined);
    }
    if (controller.signal.aborted || version !== state.loadVersion) return undefined;
    // Partial coverage is reported alongside the result instead of discarding it.
    if (result.notice) notice(result.notice);
    return result;
  } catch (error) {
    if (!controller.signal.aborted && version === state.loadVersion) {
      notice(errorMessage(error), true);
    } else toast('Cancelled');
    return;
  } finally {
    if (state.job === controller) {
      state.job = undefined;
      state.jobTask = undefined;
      stopJobTicker();
    }
    updateActions();
  }
}

function aiContext(): { video: VideoInfo; transcript: Transcript; language: string } {
  if (!state.video || !state.transcript) throw new Error('Load or import subtitles first.');
  return {
    video: state.video,
    transcript: state.transcript,
    language: TRANSLATION_LANGUAGE,
  };
}

// ---- Progressive, playback-driven translation (Trancy-style bilingual subtitles) ----
const AI_CHUNK = 24;
/** Google answers a whole group in one request, so its batches are worth filling. */
const GOOGLE_CHUNK = 100;
const LOOKAHEAD = 60;
const MIN_BATCH = 12;
let translator: AbortController | undefined;
let translateAll = false;
let translationHalted = false;
/** Cues Google still refused after retrying, left out until the viewer asks for everything again. */
const skippedTranslations = new Set<string>();
let cachePersistTimer = 0;
let lastTranslatePaint = 0;

function autoTranslateOn(): boolean {
  return $<HTMLInputElement>('#auto-translate').checked;
}

function currentEngine(): 'google' | 'ai' {
  return resolveTranslationEngine(state.settings || { hasApiKey: false, model: '' });
}

function engineReady(engine: 'google' | 'ai'): boolean {
  return engine === 'google' || aiReady(state.settings);
}

function setTranslateStatus(message: string, error = false): void {
  const el = $('#translate-status');
  el.textContent = message;
  el.hidden = !message;
  el.classList.toggle('error', error);
}

/** Cache key for the whole translation map, scoped so language/engine changes never mix. */
function translationCacheInput(): Record<string, unknown> | undefined {
  const transcript = state.transcript;
  if (!transcript) return undefined;
  const engine = currentEngine();
  return {
    kind: 'progressive-translate',
    videoId: transcript.videoId,
    source: transcript.source,
    sourceLanguage: transcript.language,
    cues: transcript.cues,
    language: TRANSLATION_LANGUAGE,
    engine,
    model: engine === 'ai' ? state.settings?.model || '' : 'google-chrome',
  };
}

async function primeTranslations(version: number): Promise<void> {
  const input = translationCacheInput();
  if (!input) return;
  try {
    const cached = await readCache<Record<string, string>>(await cacheKey(input));
    const cues = state.transcript?.cues;
    if (!cached || !cues || version !== state.loadVersion) return;
    let added = 0;
    for (const cue of cues) {
      if (typeof cached[cue.id] === 'string' && !state.translations[cue.id]) {
        state.translations[cue.id] = cached[cue.id]!;
        added += 1;
      }
    }
    if (added) {
      renderTranscript();
      lastOverlay = '';
      updatePlayback();
    }
  } catch {
    /* Cached progress is best-effort and never blocks fresh translation. */
  }
}

function persistTranslations(): void {
  clearTimeout(cachePersistTimer);
  cachePersistTimer = window.setTimeout(() => {
    const input = translationCacheInput();
    const snapshot = { ...state.translations };
    if (!input || !Object.keys(snapshot).length) return;
    void cacheKey(input)
      .then((key) => writeCache(key, snapshot))
      .catch(() => undefined);
  }, 1500);
}

function needsTranslation(cue: Cue | undefined): cue is Cue {
  return Boolean(cue && !state.translations[cue.id] && !skippedTranslations.has(cue.id));
}

function batchSize(): number {
  return currentEngine() === 'google' ? GOOGLE_CHUNK : AI_CHUNK;
}

function collectUntranslated(cues: Cue[], from: number, to: number): Cue[] {
  const out: Cue[] = [];
  const end = Math.min(cues.length, to);
  const limit = batchSize();
  for (let index = Math.max(0, from); index < end && out.length < limit; index += 1) {
    const cue = cues[index];
    if (needsTranslation(cue)) out.push(cue);
  }
  return out;
}

/** Prefer the window just ahead of the playhead; only sweep the whole video on demand. */
function nextBatch(): Cue[] | undefined {
  const cues = state.transcript?.cues;
  if (!cues?.length) return undefined;
  const active = Math.max(0, state.activeCue);
  const span = Math.max(LOOKAHEAD, batchSize());
  const ahead = collectUntranslated(cues, active, active + span);
  if (ahead.length) return ahead;
  const behind = collectUntranslated(cues, active - 40, active);
  if (behind.length) return behind;
  // Free cloud Google fills the whole video (like Trancy); paid AI stays near the playhead.
  if (!translateAll && currentEngine() !== 'google') return undefined;
  const first = cues.findIndex((cue) => needsTranslation(cue));
  return first < 0 ? undefined : collectUntranslated(cues, first, first + span);
}

function untranslatedInWindow(): number {
  const cues = state.transcript?.cues;
  if (!cues?.length) return 0;
  const active = Math.max(0, state.activeCue);
  let count = 0;
  const end = Math.min(cues.length, active + LOOKAHEAD);
  for (let index = active; index < end; index += 1) {
    if (needsTranslation(cues[index])) count += 1;
  }
  return count;
}

function mergeTranslations(map: Record<string, string>, force = false): void {
  Object.assign(state.translations, map);
  const now = performance.now();
  if (force || now - lastTranslatePaint >= 120) {
    lastTranslatePaint = now;
    renderTranscript();
    lastOverlay = '';
    updatePlayback();
  }
  persistTranslations();
}

function maybeTranslate(): void {
  // Mid-switch the settings still name the engine being left, and a run started now (a cancelled
  // run restarting, a playback tick) would keep translating with it after the switch.
  if (translator || !state.transcript || translationHalted || savingTranslationEngine) return;
  if (!autoTranslateOn() && !translateAll) return;
  if (!engineReady(currentEngine())) return;
  const activeMissing = needsTranslation(state.transcript.cues[state.activeCue]);
  if (!translateAll && !activeMissing && untranslatedInWindow() < MIN_BATCH) return;
  // runTranslator() calls back here from its finally block. Starting a run with nothing to do
  // would return through that block synchronously and re-enter, overflowing the stack.
  if (!nextBatch()) return;
  void runTranslator();
}

async function translateBatchAi(cues: Cue[], signal: AbortSignal, version: number): Promise<void> {
  const transcript = state.transcript!;
  const result = await runJob(
    {
      task: 'translate',
      transcript: {
        videoId: transcript.videoId,
        language: transcript.language,
        source: transcript.source,
        coverage: 'unknown',
        cues,
      },
      language: TRANSLATION_LANGUAGE,
    },
    signal,
    () => undefined,
  );
  if (signal.aborted || version !== state.loadVersion || result.task !== 'translate') return;
  mergeTranslations(result.translations, true);
}

async function runTranslator(): Promise<void> {
  if (translator) return;
  const controller = new AbortController();
  translator = controller;
  const version = state.loadVersion;
  const engine = currentEngine();
  updateActions();
  try {
    // Both engines translate progressively around the playhead (Trancy-style):
    // Google uses the instant cloud endpoint, AI uses the configured model in small batches.
    const total = state.transcript!.cues.length;
    const label = engine === 'ai' ? 'AI translating' : 'Google translating';
    while (
      !controller.signal.aborted &&
      version === state.loadVersion &&
      (autoTranslateOn() || translateAll) &&
      engineReady(engine)
    ) {
      const batch = nextBatch();
      // 翻译全部 is a one-shot sweep: leaving the flag set keeps every later idle check
      // believing there is work to do.
      if (!batch) {
        translateAll = false;
        break;
      }
      setTranslateStatus(`${label} · ${Object.keys(state.translations).length} / ${total} lines`);
      if (engine === 'ai') {
        await translateBatchAi(batch, controller.signal, version);
      } else {
        const { translations, failed } = await translateCuesCloud(
          batch,
          TRANSLATION_LANGUAGE,
          controller.signal,
        );
        if (controller.signal.aborted || version !== state.loadVersion) return;
        // A sentence Google keeps refusing must neither stop the rest of the video nor be asked
        // for again on every pass.
        for (const id of failed) skippedTranslations.add(id);
        mergeTranslations(translations, true);
      }
    }
    if (version === state.loadVersion && !controller.signal.aborted) setTranslateStatus('');
  } catch (error) {
    if (!controller.signal.aborted && version === state.loadVersion) {
      // Stop retrying on failure so a broken model/network can't hammer the API in a loop.
      translationHalted = true;
      const message = errorMessage(error);
      notice(engine === 'ai' ? `${message} (switch to Default to use Google Translate)` : message, true);
      setTranslateStatus('');
      if (engine === 'google') $('#google-web-fallback').hidden = false;
    }
  } finally {
    if (translator === controller) translator = undefined;
    if (version === state.loadVersion) {
      updateActions();
      // The playhead may have advanced into untranslated territory during the batch.
      if (!translationHalted) maybeTranslate();
    }
  }
}

function cancelTranslator(): void {
  translator?.abort();
  translator = undefined;
  translateAll = false;
  translationHalted = false;
  skippedTranslations.clear();
  clearTimeout(cachePersistTimer);
  setTranslateStatus('');
}

/** The manual button forces the entire remaining video to translate now. */
function forceTranslateAll(): void {
  if (!state.transcript?.cues.length) {
    notice('Load or import subtitles first.', true);
    return;
  }
  if (currentEngine() === 'ai' && !engineReady('ai')) {
    openSettings();
    notice('AI translation needs a provider and a key first.');
    return;
  }
  translateAll = true;
  translationHalted = false;
  // Asking for everything is also asking to try the sentences that failed before.
  skippedTranslations.clear();
  setTranslateStatus('');
  if (!translator) void runTranslator();
  else updateActions();
}

/** Trancy-style engine switch: "默认字幕" = Google (instant), "AI 字幕" = configured model. */
async function setEngine(engine: 'google' | 'ai'): Promise<void> {
  if (currentEngine() === engine && !translationHalted) return;
  if (engine === 'ai' && !engineReady('ai')) {
    openSettings();
    notice('AI translation needs a provider and a key first.');
    return;
  }
  savingTranslationEngine = true;
  cancelTranslator();
  updateActions();
  try {
    state.settings = await send<PublicSettings>({
      type: 'settings:save',
      settings: { translationEngine: engine },
    });
    state.translations = {};
    $('#google-web-fallback').hidden = true;
    renderTranscript();
    updatePlayback();
  } finally {
    savingTranslationEngine = false;
    updateActions();
    const version = state.loadVersion;
    void primeTranslations(version).finally(() => {
      if (version === state.loadVersion) maybeTranslate();
    });
  }
}

/**
 * Only offered when the server says it has an embedding provider. Hiding it beats showing a
 * control that answers with a configuration error.
 */
async function refreshLibrarySearch(): Promise<void> {
  const settings = state.settings;
  const eligible = settings?.mode === 'hosted' && settings.hasSession;
  state.librarySearch = false;
  if (eligible) {
    try {
      const status = await send<{ features?: { librarySearch?: boolean } }>({
        type: 'account:status',
      });
      state.librarySearch = Boolean(status.features?.librarySearch);
    } catch {
      // Offline, or an older server with no feature list: the surface stays hidden either way.
      state.librarySearch = false;
    }
  }
  if (!state.librarySearch) state.askScope = 'video';
  renderAskScope();
}

function renderAskScope(): void {
  $('#ask-scope').hidden = !state.librarySearch;
  document.querySelectorAll<HTMLButtonElement>('.scope-chip').forEach((chip) => {
    chip.setAttribute('aria-pressed', String(chip.dataset.scope === state.askScope));
  });
  $<HTMLTextAreaElement>('#question').placeholder =
    state.askScope === 'library' ? 'Search every video you have watched…' : 'What would you like to know about this video?';
}

async function searchLibrary(query: string): Promise<void> {
  query = query.trim();
  if (!query || state.searching || state.job) return;
  state.searching = true;
  updateActions();
  try {
    const matches = await send<LibraryMatch[]>({ type: 'library:search', query });
    document.querySelector('.chat-welcome')?.remove();
    appendLibraryResults(query, matches);
    $<HTMLTextAreaElement>('#question').value = '';
  } finally {
    state.searching = false;
    updateActions();
  }
}

function appendLibraryResults(query: string, matches: LibraryMatch[]): void {
  const item = document.createElement('section');
  item.innerHTML = userTurn(query);
  const answer = document.createElement('div');
  answer.className = 'answer';
  const label = document.createElement('span');
  label.className = 'answer-label';
  label.textContent = 'Library search';
  answer.append(label);
  if (!matches.length) {
    const empty = document.createElement('p');
    empty.textContent = 'Nothing related in your library. Only videos processed in hosted mode are included.';
    answer.append(empty);
  }
  for (const match of matches) {
    const url = watchUrl(match.videoId, match.start);
    const current = match.videoId === state.video?.id;
    const card = document.createElement(current || !url ? 'button' : 'a');
    card.className = 'library-result';
    if (card instanceof HTMLAnchorElement && url) {
      card.href = url;
      card.target = '_blank';
      card.rel = 'noopener noreferrer';
    } else if (card instanceof HTMLButtonElement) {
      card.type = 'button';
      // Same video: jump in place rather than opening a second copy of it.
      if (current) card.addEventListener('click', () => void seek(match.start));
      else card.disabled = true;
    }
    const title = document.createElement('h4');
    title.textContent = current ? 'This video' : match.title || 'Untitled video';
    const text = document.createElement('p');
    text.textContent = match.text;
    const where = document.createElement('span');
    where.className = 'library-where';
    where.textContent = [match.author, `${formatTime(match.start)} ↗`].filter(Boolean).join(' · ');
    card.append(title, text, where);
    answer.append(card);
  }
  item.append(answer);
  $('#messages').append(item);
  $('#messages').scrollTo({ top: $('#messages').scrollHeight, behavior: 'smooth' });
}

/** Earlier exchanges sent along with a question, so a follow-up can refer back to them. */
const HISTORY_TURNS = 4;
/** The mascot's head gives answers a face; while a reply is pending it blinks faster. */
const ANSWER_HEAD = `<div class="answer-head"><span class="ai-avatar" aria-hidden="true">${LISTENER_ICON}</span><span class="answer-label">Sidenote AI</span></div>`;

/**
 * The viewer's side of an exchange, as in any chat: who asked, then what. The name sits outside
 * the bubble because the bubble's text is what goes back to the model as history.
 */
function userTurn(question: string): string {
  const name = state.settings?.accountEmail.split('@')[0] || 'Me';
  return `<div class="user-turn"><div class="user-head"><span class="user-name">${esc(name)}</span><span class="user-avatar" aria-hidden="true">${esc([...name][0]!.toUpperCase())}</span></div><div class="user-message">${esc(question)}</div></div>`;
}

async function ask(question: string): Promise<void> {
  question = question.trim();
  if (!question || state.job) return;
  const history = chatHistory();
  const request: AiRequest = {
    task: 'ask',
    ...aiContext(),
    question,
    ...(history.length ? { history } : {}),
  };
  const messages = $('#messages');
  const welcome = messages.querySelector('.chat-welcome');
  welcome?.remove();
  // As in any conversation, the question and a reply visibly being worked on appear at once.
  const item = appendExchange(question);
  const input = $<HTMLTextAreaElement>('#question');
  if (input.value.trim() === question) input.value = '';
  const result = await run(request);
  if (result?.task === 'ask') {
    fillAnswer(item, result.answer);
    return;
  }
  // A new video reset the conversation while this waited: nothing of it is on screen any more.
  if (!item.isConnected) return;
  // Failed, cancelled or never started: take the exchange back and return the question to the box.
  item.remove();
  if (welcome && !messages.querySelector('section')) messages.prepend(welcome);
  if (!input.value.trim()) input.value = question;
}

function appendExchange(question: string): HTMLElement {
  const item = document.createElement('section');
  item.innerHTML = `${userTurn(question)}<div class="answer is-pending" aria-busy="true">${ANSWER_HEAD}<div class="pending"><span class="pending-label">Getting ready…</span><span class="pending-time" aria-hidden="true"></span><button type="button" class="text-button stop-answer">Stop</button></div></div>`;
  item.querySelector('.stop-answer')?.addEventListener('click', () => state.job?.abort());
  $('#messages').append(item);
  $('#messages').scrollTo({ top: $('#messages').scrollHeight, behavior: 'smooth' });
  return item;
}

function fillAnswer(item: HTMLElement, answer: Answer): void {
  item.classList.add('exchange');
  const reply = item.querySelector('.answer');
  if (reply)
    reply.outerHTML = `<div class="answer">${ANSWER_HEAD}<p>${esc(answer.text)}</p>${answer.citations.map((citation) => `<button class="citation" data-seek="${citation.start}">${formatTime(citation.start)} · ${esc(citation.label)} ↗</button>`).join('')}</div>`;
  $('#messages').scrollTo({ top: $('#messages').scrollHeight, behavior: 'smooth' });
}

/** The answered exchanges on screen, oldest first; answers are trimmed to keep the call small. */
function chatHistory(): ChatTurn[] {
  return [...document.querySelectorAll('#messages .exchange')]
    .slice(-HISTORY_TURNS)
    .map((item) => ({
      question: item.querySelector('.user-message')?.textContent ?? '',
      answer: (item.querySelector('.answer p')?.textContent ?? '').slice(0, 2000),
    }));
}

/** Stands on its own: every clip keeps its timestamp, its source line and what you wrote. */
function clipsMarkdown(): string {
  const video = state.video;
  const lines = [`# ${video?.title ?? 'Video'} · Notes`, ''];
  if (video?.url) lines.push(`Source: ${video.url}`, '');
  for (const clip of state.clips) {
    const time = clip.end !== undefined ? clipTime(clip.start) + ' – ' + clipTime(clip.end) : formatTime(clip.start);
    lines.push(`## ${time}`, '', clip.text, '');
    if (clip.translation) lines.push(`> ${clip.translation}`, '');
    if (clip.comment.trim()) lines.push(clip.comment.trim(), '');
  }
  return lines.join('\n');
}

/** The bundled subset font is ~1.5 MB, so it is fetched only when a PDF is actually exported. */
async function pdfFont(): Promise<Uint8Array> {
  const response = await fetch(chrome.runtime.getURL('fonts/NotoSansSC-Subset.otf'));
  if (!response.ok) throw new Error('Could not load the CJK font, so the PDF was not made.');
  return new Uint8Array(await response.arrayBuffer());
}

/** Subtitles export as soon as there are any; notes whenever some are kept. */
function syncExportMenu(): void {
  const cues = Boolean(state.transcript?.cues.length);
  $<HTMLButtonElement>('#export-open').disabled = !cues && !state.clips.length;
  $<HTMLButtonElement>('#export-subtitles').disabled = !cues || exportingSubtitles;
}

function subtitleChoice(name: 'subtitle-format' | 'subtitle-content'): string {
  return document.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value ?? '';
}

function untranslatedCount(): number {
  return state.transcript?.cues.filter((cue) => !state.translations[cue.id]).length ?? 0;
}

/** Says before the click what exporting translations involves, so the wait is no surprise. */
function describeSubtitleExport(): void {
  if (exportingSubtitles) return;
  const missing = subtitleChoice('subtitle-content') === 'original' ? 0 : untranslatedCount();
  const status = $('#export-subtitles-status');
  status.textContent = missing
    ? `${missing} lines have no translation yet; ${currentEngine() === 'ai' ? 'AI' : 'Google'} will fill them in before export.`
    : '';
  status.hidden = !missing;
}

async function exportSubtitles(): Promise<void> {
  const { transcript, video } = state;
  if (!transcript?.cues.length || !video || exportingSubtitles) return;
  const content = subtitleChoice('subtitle-content') as DisplayMode;
  const format = subtitleChoice('subtitle-format');
  const status = $('#export-subtitles-status');
  exportingSubtitles = true;
  syncExportMenu();
  try {
    if (content !== 'original' && untranslatedCount()) {
      if (!engineReady(currentEngine())) {
        // Opens settings and says what is missing; there is no translation to wait for.
        forceTranslateAll();
        return;
      }
      forceTranslateAll();
      // 翻译全部 runs on the panel's own translator: wait out its sweep, however it ends.
      while (translator && state.transcript === transcript) {
        const total = transcript.cues.length;
        status.hidden = false;
        status.textContent = `Translating ${total - untranslatedCount()} / ${total} lines; it downloads when done…`;
        await new Promise((resolve) => window.setTimeout(resolve, 400));
      }
      if (state.transcript !== transcript) return;
    }
    const entries = transcript.cues.map((cue) => ({
      start: cue.start,
      end: cue.end,
      lines: subtitleLines(cue.text, state.translations[cue.id], content),
    }));
    const name = `${video.title} subtitles`;
    if (format === 'pdf') {
      const [{ buildSubtitlePdf }, font] = await Promise.all([import('../core/pdf'), pdfFont()]);
      const pdf = await buildSubtitlePdf(video, entries, { font });
      downloadFile(`${name}.pdf`, pdf, 'application/pdf');
    } else if (format === 'md') {
      const markdown = buildSubtitleMarkdown(video, entries);
      downloadFile(`${name}.md`, markdown, 'text/markdown;charset=utf-8');
    } else downloadFile(`${name}.srt`, buildSrt(entries), 'application/x-subrip;charset=utf-8');
    const missing = content === 'original' ? 0 : untranslatedCount();
    if (missing) notice(`${missing} lines could not be translated; they are exported in the original only.`, true);
    closeExport();
  } finally {
    exportingSubtitles = false;
    syncExportMenu();
    describeSubtitleExport();
  }
}

function exportNotes(): void {
  closeExport();
  if (!state.clips.length) throw new Error('No notes yet.');
  downloadFile(
    `${state.video?.title ?? 'Video'} notes.md`,
    clipsMarkdown(),
    'text/markdown;charset=utf-8',
  );
}
function closeExport(): void {
  $('#export-menu').hidden = true;
  $('#export-open').setAttribute('aria-expanded', 'false');
}

function openSettings(): void {
  const settings = state.settings;
  if (!settings || state.job) return;
  connectionFormVersion++;
  const provider = $<HTMLSelectElement>('#provider');
  provider.replaceChildren(...PROVIDERS.map((item) => new Option(item.label, item.id)));
  if (settings.provider === 'custom') {
    const legacy = new Option('Old setup · choose a provider to update', 'custom');
    legacy.disabled = true;
    provider.add(legacy, 0);
  }
  provider.value = settings.provider;
  $<HTMLInputElement>('#api-key').value = '';
  $<HTMLInputElement>('#remember-key').checked = settings.rememberKey;
  $('#key-status').textContent = settings.hasApiKey
    ? 'Key set, used only in the background. A new provider needs its own key.'
    : 'The key is never shown on the video page.';
  $('#settings-error').hidden = true;
  renderSettingsMode(settings.mode);
  $<HTMLDialogElement>('#settings-dialog').showModal();
}

/**
 * Hidden required controls block form submission and cannot be focused to report the error, so
 * the inactive half is disabled as well as hidden.
 */
function renderSettingsMode(mode: RunMode): void {
  const hosted = mode === 'hosted';
  // Hidden while everyone brings their own key; the markup and the flow stay for its return.
  $('#mode-toggle').hidden = !SUBSCRIPTION_ENABLED;
  $('#mode-byok').setAttribute('aria-selected', String(!hosted));
  $('#mode-hosted').setAttribute('aria-selected', String(hosted));
  const hostedFields = $<HTMLFieldSetElement>('#hosted-fields');
  const byokFields = $<HTMLFieldSetElement>('#byok-fields');
  hostedFields.hidden = !hosted;
  hostedFields.disabled = !hosted;
  byokFields.hidden = hosted;
  byokFields.disabled = hosted;
  $('#byok-actions').hidden = hosted;
  $('#account-email').textContent = state.settings?.accountEmail || '';
  $('#account-summary').textContent = 'Tap Refresh to see your plan and today’s usage.';
  $('#mode-hint').textContent = hosted
    ? 'Sign in with Google, no API key needed: every AI feature works out of the box, plus My library across videos. Invite-only beta for now.'
    : 'The extension is free; you pay your provider for what you use. Subtitles and questions go only to the provider you choose.';
  updateConnectionTest();
}

async function switchMode(mode: RunMode): Promise<void> {
  if (state.job) throw new Error('Wait for the current task, or cancel it, before switching how AI runs.');
  if (state.settings?.mode === mode) return;
  if (mode === 'hosted' && state.settings) {
    // Requesting host access needs the user gesture this click already provides.
    const origin = getOriginPattern(state.settings.serverUrl);
    if (!(await chrome.permissions.request({ origins: [origin] })))
      throw new Error('Access to the hosted service was not granted, so nothing changed.');
  }
  state.settings = await send<PublicSettings>({ type: 'settings:save', settings: { mode } });
  renderSettingsMode(mode);
  updateActions();
  void refreshLibrarySearch();
}

let signingIn = false;

/**
 * Google is the only way in. The token never touches this page: the worker runs the flow and
 * hands back only the resulting session, so a compromised panel has nothing to steal.
 */
async function signIn(): Promise<void> {
  if (signingIn || !state.settings) return;
  signingIn = true;
  const button = $<HTMLButtonElement>('#sign-in');
  button.disabled = true;
  $('#sign-in-error').hidden = true;
  try {
    // Asked inside the click, the only moment Chrome allows it.
    const origin = getOriginPattern(state.settings.serverUrl);
    if (!(await chrome.permissions.request({ origins: [origin] })))
      throw new Error('Allow access to the Sidenote service to save notes to your account.');
    await send<PublicSettings>({ type: 'account:signIn' });
    // The workspace reloads its panel on session changes, including in other open tabs.
    if (!workspace) location.reload();
  } catch (error) {
    $('#sign-in-error').textContent = errorMessage(error);
    $('#sign-in-error').hidden = false;
    signingIn = false;
    button.disabled = false;
  }
}

/** Hosted mode has no key or model of its own; a signed-in session is what makes it usable. */
function aiReady(settings: PublicSettings | undefined): boolean {
  if (!settings) return false;
  return settings.mode === 'hosted'
    ? settings.hasSession
    : Boolean(settings.hasApiKey && settings.model.trim());
}

function selectedProvider() {
  return getProvider($<HTMLSelectElement>('#provider').value as AiProvider);
}

function updateConnectionTest(): void {
  const saved = state.settings;
  const test = $<HTMLButtonElement>('#test-connection');
  if (saved?.mode === 'hosted') {
    test.hidden = false;
    test.disabled = testingConnection || !saved.hasSession;
    test.textContent = testingConnection
      ? 'Checking account…'
      : saved.hasSession
        ? 'Check account status'
        : 'Sign in to check';
    return;
  }

  const provider = selectedProvider();
  const input = $<HTMLInputElement>('#api-key');
  const hasKey = saved?.hasApiKey && saved.provider === provider?.id;
  const usingSaved = hasKey && !input.value.trim();
  input.placeholder = hasKey ? 'Key saved; leave empty to keep it' : 'Enter API key';
  $('#provider-hint').textContent = provider
    ? (provider.note ?? 'Connects directly to the official service.')
    : 'Choose a provider to update your old setup.';
  const label = provider?.models.find(item => item.id === saved?.model)?.label;
  $('#auto-model').textContent = selectingModel
    ? 'Checking models…'
    : usingSaved && label ? label : 'Automatic';
  const save = $<HTMLButtonElement>('#save-settings');
  save.disabled = selectingModel || testingConnection || !provider || (!hasKey && !input.value.trim());
  save.textContent = selectingModel ? 'Checking…' : usingSaved ? 'Recheck & save' : 'Connect & save';
  test.hidden = !usingSaved;
  test.disabled = testingConnection || selectingModel || !usingSaved;
  test.textContent = testingConnection ? 'Testing…' : 'Test the saved connection';
  $<HTMLButtonElement>('#clear-key').disabled = selectingModel || testingConnection;
}

async function saveSettings(): Promise<void> {
  if (selectingModel || testingConnection || state.settings?.mode === 'hosted') return;
  const provider = selectedProvider();
  if (!provider) return;
  const input = $<HTMLInputElement>('#api-key');
  const apiKey = input.value.trim();
  const dialog = $<HTMLDialogElement>('#settings-dialog');
  const version = ++connectionFormVersion;
  const current = () => dialog.open && version === connectionFormVersion;
  const rememberKey = $<HTMLInputElement>('#remember-key').checked;
  selectingModel = true;
  $('#settings-error').hidden = true;
  updateConnectionTest();
  try {
    if (state.job) throw new Error('Wait for the current task before changing AI settings.');
    if (!apiKey && !(state.settings?.hasApiKey && state.settings.provider === provider.id))
      throw new Error('Enter an API key first.');
    const allowed = await chrome.permissions.request({ origins: [getOriginPattern(provider.baseUrl)] });
    if (!current()) return;
    if (!allowed) throw new Error('Access to the API was not granted, so settings were not saved.');
    const credentials = { provider: provider.id, ...(apiKey ? { apiKey } : {}) };
    const model = await send<string>({ type: 'ai:selectModel', ...credentials });
    // Never apply a late check to an edited key, another provider or a reopened dialog.
    if (!current()) return;
    const selected = provider.models.find(item => item.id === model);
    if (!selected) throw new Error('Model check failed. Reload the extension and try again.');
    state.settings = await send<PublicSettings>({
      type: 'settings:save',
      settings: { ...credentials, model, rememberKey },
    });
    if (current()) {
      input.value = '';
      dialog.close();
    }
    resetResults();
    updateActions();
    translationHalted = false;
    maybeTranslate();
    toast('Connected · ' + selected.label);
  } catch (error) {
    if (!current()) return;
    $('#settings-error').hidden = false;
    $('#settings-error').textContent = errorMessage(error);
  } finally {
    selectingModel = false;
    updateConnectionTest();
  }
}

async function importTranscript(): Promise<void> {
  const input = $<HTMLInputElement>('#subtitle-file');
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!state.video) throw new Error('Open a YouTube video first, then import its subtitles.');
  if (file.size > 8 * 1024 * 1024) throw new Error('Subtitle files must be 8 MB or smaller.');
  const videoId = state.video.id;
  const version = ++state.loadVersion;
  state.job?.abort();
  state.loading = true;
  updateActions();
  try {
    const cues = parseTranscript(
      await file.text(),
      file.name.toLowerCase().endsWith('.vtt') ? 'vtt' : 'srt',
    );
    if (version !== state.loadVersion || state.video?.id !== videoId) return;
    installTranscript({ videoId, language: 'en', source: 'import', coverage: 'unknown', cues });
    toast(`Imported ${cues.length} lines`);
  } finally {
    if (version === state.loadVersion) state.loading = false;
    updateActions();
  }
}

function bindEvents(): void {
  $('#guide-modes').hidden = !workspace;
  $('#listen-only').hidden = !workspace;
  if (workspace) $('#tab-guide').textContent = 'AI Picks';
  for (const [id, icon] of Object.entries({
    'tab-guide': Sparkles, 'tab-transcript': Captions, 'tab-chat': MessageCircle, 'tab-retell': Mic,
    'settings-drawer-toggle': Settings2, 'clip-current': Bookmark, 'notice-close': X,
  })) {
    if (id === 'settings-drawer-toggle' || id === 'clip-current') $('#' + id).textContent = '';
    $('#' + id).prepend(createElement(icon, { width:'16',height:'16','stroke-width':'1.7' }));
  }
  $('#clip-current').setAttribute('aria-label', 'Save note');
  on('#notice-close', 'click', () => notice(''));
  $('#search').before(createElement(Search, {width:'15',height:'15'}));
  on('#listen-only','click', () => listenOnly(!blind));
  guideMode(workspace);
  on('#select-clip', 'click', () => {
    selectingClip = !selectingClip;
    clipAnchor = undefined;
    if (selectingClip) {
      if (practiceRange) practiceMessage({ key: 'escape' });
      paintFollow();
      hideExplain();
      window.getSelection()?.removeAllRanges();
    }
    paintSelection();
    if (!selectingClip) resumeFollowing();
  });
  if (workspace)
    document.addEventListener('keydown', (event) => {
      if (
        document.querySelector('dialog[open], #explain-panel.is-open') ||
        state.tab !== 'transcript'
      )
        return;
      const key = practiceKey(event);
      if (key === 'escape' && selectingClip) $('#select-clip').click();
      else if (key) practiceMessage({ key });
    });
  on('#provider', 'change', () => {
    $<HTMLInputElement>('#api-key').value = '';
    $('#key-status').textContent =
      state.settings?.provider === selectedProvider()?.id
        ? 'The key is used only for this provider.'
        : 'Enter this provider’s key; saving clears the previous provider’s key.';
    connectionFormChanged();
  });
  on('#remember-key', 'change', connectionFormChanged);
  on('#settings-dialog', 'close', () => {
    connectionFormVersion++;
    $<HTMLInputElement>('#api-key').value = '';
  });
  on('#api-key', 'input', connectionFormChanged);
  document.body.addEventListener('click', (event) => {
    const target = (event.target as Element).closest<HTMLElement>('button');
    if (!target) return;
    const data = target.dataset;
    if (data.peek !== undefined || data.conceal !== undefined) {
      peek = data.peek !== undefined ? Number(data.peek) : -1;
      renderTranscript();
      return;
    }
    if (data.saveCue !== undefined) {
      void clipActiveCue(Number(data.saveCue)).catch((cause: unknown) => notice(errorMessage(cause),true));
      return;
    }
    if (data.tab) showTab(data.tab as Tab);
    if (data.guideMode) guideMode(data.guideMode === 'picks');
    if ('findPicks' in data) {
      void generatePicks().catch((error: unknown) => notice(errorMessage(error), true));
      return;
    }
    if (data.playPick !== undefined || data.savePick !== undefined) {
      const pick = state.picks?.[Number(data.playPick ?? data.savePick)];
      if (!pick) return;
      const range = { start: pick.start, end: pick.end };
      if (data.savePick !== undefined) {
        void toggleBookmark(range).catch((error: unknown) => notice(errorMessage(error), true));
      } else {
        selectingClip = false;
        clipAnchor = undefined;
        showTab('transcript');
        practiceMessage({ range, repeat: true });
      }
      return;
    }
    if (data.goto) showTab(data.goto as Tab);
    if (data.close) $<HTMLDialogElement>(`#${data.close}`).close();
    if (data.playClip) {
      const clip = state.clips.find(item => item.id === data.playClip);
      if (clip?.end !== undefined) practiceMessage({range:{start:clip.start,end:clip.end}});
      return;
    }
    if (data.cut !== undefined) {
      reader.close();
      cutLine(Number(data.cut));
      return;
    }
    if (data.loop !== undefined) {
      reader.close();
      selectingClip = false;
      loopLines(Number(data.loop), event.shiftKey);
      return;
    }
    if (data.seek !== undefined) {
      // A click that finished a text selection inside this element was a drag to select, not a
      // request to jump; seeking there would fight the viewer trying to copy a line.
      if (selectionInside(target)) return;
      if(data.cue !== undefined) clipAnchor = Number(data.cue);
      void seek(Number(data.seek)).catch((error: unknown) => notice(errorMessage(error), true));
    }
    if (data.readLine !== undefined || data.readControl !== undefined) {
      const index = Number(data.readLine ?? data.readControl);
      const line = state.transcript?.cues[index];
      if (line) void reader.toggle(index, line.text).catch((error: unknown) => notice(errorMessage(error), true));
      return;
    }
    if ('readClose' in data) {
      reader.close();
      return;
    }
    if (data.copyCue !== undefined) {
      void copyCue(Number(data.copyCue)).catch((error: unknown) =>
        notice(errorMessage(error), true),
      );
      return;
    }
    if ('clipSelection' in data)
      void clipSelection().catch((error: unknown) => notice(errorMessage(error), true));
    if (data.note) {
      void openNote(data.note).catch((error: unknown) => notice(errorMessage(error), true));
      return;
    }
    if (data.unclip) {
      if (explainSubject === undefined) closeExplainPanel();
      void removeClip(data.unclip).catch((error: unknown) => notice(errorMessage(error), true));
    }
    if ('explain' in data) {
      void explainSelection().catch((error: unknown) => {
        hideExplain();
        notice(errorMessage(error), true);
      });
    }
    if (data.speak) {
      speak(data.speak, speechLang());
      return;
    }
    if (data.explainCue !== undefined) {
      const index = Number(data.explainCue);
      const cue = state.transcript?.cues[index];
      if (cue)
        void explainInPanel(cue.text, index, 'sentence').catch((error: unknown) =>
          notice(errorMessage(error), true),
        );
      return;
    }
    if (data.question) {
      showTab('chat');
      void ask(data.question).catch((error: unknown) => notice(errorMessage(error), true));
    }
    if (data.guide !== undefined) toggleGuide(Number(data.guide));
    if (data.guideLanguage) setGuideLanguage(data.guideLanguage as GuideLanguage);
    if (data.listMode) applyListMode(data.listMode as DisplayMode);
    if (data.retellAttempt) {
      shownAttempt = data.retellAttempt;
      renderRetell();
    }
    if ('generateGlossary' in data) {
      showTab('glossary');
      void generateGlossary().catch((error: unknown) => notice(errorMessage(error), true));
    }
    if ('generateGuide' in data) {
      guideMode(false);
      showTab('guide');
      void generateGuide().catch((error: unknown) => notice(errorMessage(error), true));
    }
    if (data.export) {
      try {
        exportNotes();
      } catch (error) {
        notice(errorMessage(error), true);
      }
    }
    if ('import' in data) $<HTMLInputElement>('#subtitle-file').click();
    if ('retryTranscript' in data) void loadTranscript();
    if ('searchClear' in data) {
      state.query = '';
      $<HTMLInputElement>('#search').value = '';
      state.windowStart = 0;
      renderTranscript();
      resumeFollowing();
    }
    if (data.page) {
      browseSubtitles();
      state.windowStart = Math.max(0, state.windowStart + (data.page === 'next' ? 80 : -80));
      renderTranscript();
      $('#transcript-list').scrollTop = 0;
    }
    if (!target.closest('.export-wrap')) closeExport();
  });

  on('#reload-transcript', 'click', loadTranscript);
  on('#dictation-open', 'click', async () => {
    const { video, transcript } = state;
    if (!video || !transcript) return;
    const index = cueAt(transcript.cues, video.currentTime);
    reader.close();
    await command({ action: 'pause' });
    const data = { videoId: video.id, index, cues: transcript.cues };
    if (!workspace) return openDictationTab(data);
    if (selectingClip) $('#select-clip').click();
    window.parent.postMessage({ type: 'sidenote:dictation', data }, location.origin);
  });
  on('#import-open', 'click', () => $<HTMLInputElement>('#subtitle-file').click());
  on('#subtitle-file', 'change', importTranscript);
  on('#translate-btn', 'click', () => forceTranslateAll());
  on('#vocab-toggle', 'click', toggleVocabulary);
  on('#vocab-start', 'click', analyzeVocabulary);
  on('#vocab-stop', 'click', () => state.job?.abort());
  on('#auto-translate', 'change', async () => {
    const autoTranslate = $<HTMLInputElement>('#auto-translate').checked;
    if (!autoTranslate) cancelTranslator();
    state.settings = await send<PublicSettings>({
      type: 'settings:save',
      settings: { autoTranslate },
    });
    updateActions();
    if (autoTranslate) {
      translationHalted = false;
      maybeTranslate();
    }
  });
  // A pointer release is when a selection is finished; selectionchange fires mid-drag.
  $('#transcript-list').addEventListener('mouseup', () => window.setTimeout(offerExplain, 0));
  $('#transcript-list').addEventListener('scroll', hideExplain, { passive: true });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if ($('#explain-panel').classList.contains('is-open')) closeExplainPanel();
    hideExplain();
  });
  on('#explain-close', 'click', closeExplainPanel);
  on('#explain-language', 'click', () => {
    if (!explainSubject) return;
    const next = explainSubject.language === 'English' ? '简体中文' : 'English';
    return showExplanation(explainSubject, next);
  });
  on('#explain-panel-clip', 'click', () =>
    clipExplained().catch((error: unknown) => notice(errorMessage(error), true)),
  );
  // Capture: a word beats the row's own seek, which is still what the rest of the row does.
  $('#transcript-list').addEventListener(
    'click',
    (event) => {
      const line = (event.target as Element | null)?.closest<HTMLElement>('[data-cue]');
      if (workspace && line && (selectingClip || event.shiftKey)) {
        event.stopPropagation();
        event.preventDefault();
        loopLines(Number(line.dataset.cue),event.shiftKey);
        return;
      }
      const original = (event.target as Element | null)?.closest<HTMLElement>('.cue .original');
      const row = original?.closest<HTMLElement>('[data-cue]');
      if (!row || !(window.getSelection()?.isCollapsed ?? true)) return;
      const word = wordAtPoint(event.clientX, event.clientY);
      if (!word) return;
      event.stopPropagation();
      event.preventDefault();
      void explainInPanel(word, Number(row.dataset.cue), 'word').catch((error: unknown) =>
        notice(errorMessage(error), true),
      );
    },
    true,
  );
  document.addEventListener('mousedown', (event) => {
    const target = event.target as Element | null;
    if (!target?.closest('#explain-bubble')) hideExplain();
  });
  on('#clip-current', 'click', () => clipActiveCue());
  on('#retell-target', 'change', () => chooseRetellTarget($<HTMLSelectElement>('#retell-target').value));
  on('#retell-text', 'input', () => updateRetellActions());
  on('#retell-submit', 'click', () => submitRetell());
  on('#notes-clear', 'click', async () => {
    if (!state.video) return;
    await saveClips(state.video.id, []);
    toast('Notes cleared');
  });
  on('#engine-google', 'click', () => setEngine('google'));
  on('#engine-ai', 'click', () => setEngine('ai'));
  on('#settings-drawer-toggle', 'click', () => {
    const drawer = $('#settings-drawer');
    const open = drawer.hidden;
    drawer.hidden = !open;
    $('#settings-drawer-toggle').setAttribute('aria-expanded', String(open));
  });
  on('#google-web-open', 'click', () => {
    const cues = state.transcript?.cues;
    const cue = cues?.[state.activeCue] || cues?.[0];
    if (!cue) return;
    window.open(
      googleTranslateUrl(cue.text, TRANSLATION_LANGUAGE),
      '_blank',
      'noopener,noreferrer',
    );
  });
  on('#cancel-job', 'click', () => state.job?.abort());
  on('#search', 'input', () => {
    reader.close();
    state.query = $<HTMLInputElement>('#search').value.trim();
    state.windowStart = 0;
    renderTranscript();
    if (!state.query) resumeFollowing();
    else paintFollow();
  });
  on('#follow-btn', 'click', () => {
    if (state.follow && !browsing && !state.query && !selectingClip) {
      state.follow = false;
      paintFollow();
      return;
    }
    state.follow = true;
    selectingClip = false;
    state.query = '';
    $<HTMLInputElement>('#search').value = '';
    renderTranscript();
    resumeFollowing();
  });
  const transcriptList = $('#transcript-list');
  for (const event of ['wheel', 'touchmove'])
    transcriptList.addEventListener(event, browseSubtitles, { passive: true });
  transcriptList.addEventListener('pointermove', (event) => {
    if (event.buttons === 1 && event.target === transcriptList) browseSubtitles();
  });
  transcriptList.addEventListener('keydown', (event) => {
    if (['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'].includes(event.key))
      browseSubtitles();
  });
  new ResizeObserver(scheduleFollow).observe(transcriptList);
  on('#display-mode', 'change', () =>
    applyListMode($<HTMLSelectElement>('#display-mode').value as DisplayMode),
  );
  on('#font-size', 'change', () => {
    $('#transcript-list').classList.toggle(
      'large-captions',
      $<HTMLSelectElement>('#font-size').value === 'large',
    );
  });
  on('#overlay-enabled', 'change', updatePlayback);
  $('#question-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const text = $<HTMLTextAreaElement>('#question').value;
    const submit = state.askScope === 'library' ? searchLibrary(text) : ask(text);
    void submit.catch((error: unknown) => notice(errorMessage(error), true));
  });
  $('#question').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $<HTMLFormElement>('#question-form').requestSubmit();
    }
  });
  on('#settings-open', 'click', openSettings);
  $('#settings-form').addEventListener('submit', (event) => {
    event.preventDefault();
    void saveSettings();
  });
  document.querySelectorAll<HTMLButtonElement>('.scope-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const scope = chip.dataset.scope === 'library' ? 'library' : 'video';
      if (scope === state.askScope) return;
      state.askScope = scope;
      renderAskScope();
      updateActions();
    });
  });
  on('#mode-byok', 'click', () => switchMode('byok'));
  on('#mode-hosted', 'click', () => switchMode('hosted'));
  on('#account-signout', 'click', async () => {
    await send<PublicSettings>({ type: 'account:signOut' });
    // Back to the sign-in screen. Nothing is deleted, from the account or from this machine.
    if (!workspace) location.reload();
  });
  on('#account-refresh', 'click', async () => {
    const status = await send<{ usage: { jobsToday: number; dailyJobLimit: number } }>({
      type: 'account:status',
    });
    const left = Math.max(0, status.usage.dailyJobLimit - status.usage.jobsToday);
    $('#account-summary').textContent =
      status.usage.dailyJobLimit === 0
        ? // Zero is not an exhausted day: it is an account the subscription has not been opened for.
          `Signed in as ${state.settings?.accountEmail || ''}. This account has no plan; use your own key for AI.`
        : `Signed in as ${state.settings?.accountEmail || ''}. ${left} tasks left today.`;
  });
  on('#test-connection', 'click', async () => {
    if (testingConnection) return;
    testingConnection = true;
    const version = connectionFormVersion;
    updateConnectionTest();
    const displayResult = (message: string) => {
      if (version !== connectionFormVersion || !$<HTMLDialogElement>('#settings-dialog').open)
        return;
      $('#settings-error').hidden = false;
      $('#settings-error').textContent = message;
    };
    try {
      await send({ type: 'ai:test' });
      displayResult('Connected. The model responds.');
    } catch (error) {
      displayResult(errorMessage(error));
    } finally {
      testingConnection = false;
      updateConnectionTest();
    }
  });
  on('#clear-key', 'click', async () => {
    connectionFormChanged();
    state.settings = await send<PublicSettings>({ type: 'settings:clearKey' });
    $<HTMLInputElement>('#api-key').value = '';
    $('#key-status').textContent = 'Key cleared.';
    updateConnectionTest();
    updateActions();
  });
  on('#clear-cache', 'click', async () => {
    await clearCache();
    toast('Local cache cleared; results in your account are untouched');
  });
  on('#export-open', 'click', () => {
    const menu = $('#export-menu');
    menu.hidden = !menu.hidden;
    $('#export-open').setAttribute('aria-expanded', String(!menu.hidden));
    describeSubtitleExport();
  });
  on('#export-menu', 'change', describeSubtitleExport);
  on('#export-subtitles', 'click', exportSubtitles);
  on('#panel-close', 'click', async () => {
    state.job?.abort();
    if (tabId < 0) window.close();
    else await command({ action: 'close' });
  });
  document.querySelector('.tabs')?.addEventListener('keydown', (input) => {
    const event = input as KeyboardEvent;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const current = TABS.indexOf(state.tab as (typeof TABS)[number]);
    const index =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? TABS.length - 1
          : (current + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length;
    event.preventDefault();
    const tab = TABS[index];
    if (tab) {
      showTab(tab);
      $(`#tab-${tab}`).focus();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeExport();
  });
  window.addEventListener('pagehide', () => {
    reader.close();
    document.querySelector<HTMLTextAreaElement>('.note-comment:focus')?.blur();
    state.job?.abort();
    cancelTranslator();
  });
  chrome.runtime.onMessage.addListener((event: RuntimeEvent) => {
    if (!workspace && event.type === 'video:update' && event.tabId === tabId)
      updateVideo(event.video);
  });
  if (workspace)
    window.addEventListener('message', (event) => {
      if (event.source !== window.parent || event.origin !== location.origin) return;
      if (event.data?.type === 'sidenote:practice-range') {
        const range = event.data.range as Segment | undefined;
        if (range && !validSegment(range)) return;
        const action = event.data.action;
        if (range && (action === 'save' || action === 'toggle')) {
          const change = action === 'toggle' ? toggleBookmark(range) : saveRange(range);
          void change.catch((cause: unknown) => notice(errorMessage(cause), true));
        } else {
          if (range && selectingClip) {
            selectingClip = false;
            clipAnchor = undefined;
            resumeFollowing();
          }
          practiceRange = range;
          syncPickButtons();
          paintSelection();
          publishClipStatus();
        }
      }
      if (event.data?.type === 'sidenote:learning-video')
        updateVideo(event.data.video as VideoInfo);
      if (event.data?.type === 'sidenote:learning-action') {
        if (event.data.action === 'panel-visible') scheduleFollow();
        if (event.data.action === 'cancel-selection' && selectingClip) $('#select-clip').click();
        if (event.data.action === 'settings') $('#settings-open').click();
        if (event.data.action === 'guide') $('#guide-open').click();
        if (event.data.action === 'lookup' && typeof event.data.value === 'string')
          void explainInPanel(event.data.value, state.activeCue, 'word').catch((error: unknown) =>
            notice(errorMessage(error), true),
          );
        if (event.data.action === 'explain-line') {
          const cue = state.transcript?.cues[state.activeCue];
          if (cue)
            void explainInPanel(cue.text, state.activeCue, 'sentence').catch((error: unknown) =>
              notice(errorMessage(error), true),
            );
        }
        // The CC menu sets the caption under the video only; the list keeps its own mode.
        if (event.data.action === 'captions-mode' && typeof event.data.value === 'string') {
          const wanted = event.data.value;
          const showing = wanted !== 'off';
          $<HTMLInputElement>('#overlay-enabled').checked = showing;
          if (showing) applyDisplayMode(wanted as DisplayMode);
          else {
            updatePlayback();
            publishPreferences();
          }
        }
        if (event.data.action === 'captions' && typeof event.data.value === 'boolean') {
          $<HTMLInputElement>('#overlay-enabled').checked = event.data.value;
          updatePlayback();
        }
      }
    });
}

function bindGuide(): void {
  const steps = [
    [
      'Translated from the start, no key',
      'Default uses Google Translate: no key, no language packs, bilingual as soon as subtitles load. To use your own model, switch to AI in the subtitles.',
    ],
    [
      'Subtitles follow the video',
      'Tap the scissors on the first and last lines to start looping. Tap the scissors again to cancel. Use the repeat icon to loop one line immediately.',
    ],
    [
      'Bilingual, as it plays',
      'Lines are translated as the video plays, under the video and in the list, with the current line highlighted. AI translates the nearest lines first to save credit; use Translate all, or Google, for everything at once. The video and the list each choose original, translation or both.',
    ],
    [
      'Watch with questions, ask until it is clear',
      'Choose a provider and enter your key in AI settings. A compatible model is selected automatically. Guide lists key questions in English and your language. Tap a time to jump there.',
    ],
    [
      'Explain it back, keep what you learn',
      'Retell the video in English and get feedback. Notes, terms and retellings are kept in your account; subtitles export as SRT, Markdown or PDF, made on this computer.',
    ],
  ];
  let index = 0;
  const render = () => {
    const step = steps[index];
    if (!step) return;
    $('#guide-title').textContent = step[0] || '';
    $('#guide-copy').textContent = step[1] || '';
    $('#guide-count').textContent = `0${index + 1} / 05`;
    $<HTMLButtonElement>('#guide-prev').disabled = index === 0;
    $('#guide-next').textContent = index === 4 ? 'Start' : 'Next';
  };
  on('#guide-open', 'click', () => {
    index = 0;
    render();
    $<HTMLDialogElement>('#guide-dialog').showModal();
  });
  on('#guide-prev', 'click', () => {
    index = Math.max(0, index - 1);
    render();
  });
  on('#guide-next', 'click', () => {
    if (index === 4) $<HTMLDialogElement>('#guide-dialog').close();
    else {
      index++;
      render();
    }
  });
}

async function initialize(): Promise<void> {
  if (params.get('view') === 'retell') showTab('retell');
  $('#job-mascot').innerHTML = MASCOT_LOADING;
  for (const mark of document.querySelectorAll('.cat-mark')) mark.innerHTML = MASCOT_AVATAR;
  state.settings = await send<PublicSettings>({ type: 'settings:get' });
  // Notes and results are kept in the account, so there is nothing to use until there is one.
  if (workspace)
    window.parent.postMessage({ type: 'sidenote:account', signedIn: state.settings.hasSession }, location.origin);
  if (!state.settings.hasSession) {
    document.body.classList.add('signed-out');
    on('#sign-in', 'click', signIn);
    return;
  }
  try {
    bindEvents();
    bindGuide();
  } catch (error) {
    // A control this panel needs is missing, which means panel.html and panel.js came from
    // different builds. Every button would be dead and the header would sit on its placeholder,
    // looking like a video that never connects. Raw DOM here: the helpers are what just failed.
    const title = document.querySelector('#video-title');
    if (title) title.textContent = 'Extension files do not match';
    const list = document.querySelector('#transcript-list');
    if (list)
      list.textContent = 'The panel and its code come from different builds. Reload the extension at chrome://extensions.';
    throw error;
  }
  $<HTMLInputElement>('#auto-translate').checked = state.settings.autoTranslate !== false;
  updateActions();
  syncListControls();
  publishPreferences();
  // Deliberately not awaited: it is one request to the hosted server, and the panel must paint
  // whether or not that server answers.
  void refreshLibrarySearch();
  // Notes from before accounts go up once; with none left this never reaches the network.
  void uploadLegacyClips(cloud).catch(() => undefined);
  if (params.has('settings') || !Number.isInteger(tabId) || tabId < 0) {
    $('#video-title').textContent = 'Open a YouTube video to start';
    $('#transcript-list').innerHTML =
      '<div class="empty"><h2>Use Sidenote on a video page</h2><p>Open a YouTube video, then tap the Sidenote icon in the toolbar.</p></div>';
    openSettings();
    return;
  }
  try {
    updateVideo(await send<VideoInfo>({ type: 'video:get', tabId }));
  } catch (error) {
    $('#video-title').textContent = 'Not connected to a video';
    notice(errorMessage(error), true);
  }
}

void initialize().catch((error: unknown) => notice(errorMessage(error), true));
