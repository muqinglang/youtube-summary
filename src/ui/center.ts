import { formatTime } from '../core/transcript';
import { element as $, errorMessage } from './dom';
import {
  FAVORITES_KEY,
  readFavorites,
  setFavorite,
  syncFavorites,
  type Favorite,
} from './favorites';
import { accountCloud, readAllClips, syncClips, syncNoteIndex, type VideoClips } from './notes';
import { clipTime, validPick } from './practice';
import {
  readAllAttempts,
  syncAttempts,
  syncRetellIndex,
  type RetellAttempt,
  type VideoAttempts,
} from './retell';
import { send } from './runtime';

let favorites: Favorite[] = [];
/** Unsaved from this page and still offered back, until the list is drawn afresh. */
const undoable = new Map<string, Favorite>();
let favoritesQuery = '';

let videos: VideoClips[] = [];
/** Titles the account's note index knows, for videos whose notes carry none. */
const indexTitles = new Map<string, string>();
/** Groups the reader opened, kept open across redraws. */
const expanded = new Set<string>();
let notesQuery = '';
let clipsQuery = '';
let notesStatus = '';
/** How many of the account's other videos one visit fetches. */
const NOTE_PULL_LIMIT = 30;

/** Long lists come a page at a time: a year of videos is too much to draw, or to scroll. */
const PAGE_SIZE = { favorites: 24, clips: 12, notes: 10, retell: 10 } as const;
type Section = keyof typeof PAGE_SIZE;
const pages: Record<Section, number> = { favorites: 0, clips: 0, notes: 0, retell: 0 };

/** This section's current page of `items`, with its pager drawn; out-of-range pages clamp. */
function paginate<T>(section: Section, items: T[]): T[] {
  const size = PAGE_SIZE[section];
  const count = Math.max(1, Math.ceil(items.length / size));
  const page = (pages[section] = Math.min(pages[section], count - 1));
  const pager = $(`#${section}-pager`);
  pager.hidden = count <= 1;
  const step = (label: string, by: number, disabled: boolean) => {
    const button = node('button', '', label);
    button.dataset.pageSection = section;
    button.dataset.pageStep = String(by);
    button.disabled = disabled;
    return button;
  };
  pager.replaceChildren(
    step('‹ Prev', -1, page === 0),
    node('span', '', `${page + 1} / ${count}`),
    step('Next ›', 1, page === count - 1),
  );
  return items.slice(page * size, (page + 1) * size);
}

let retells: VideoAttempts[] = [];
/** Retelling groups the reader opened; apart from `expanded`, since one video can be in both. */
const retellExpanded = new Set<string>();
let retellQuery = '';
let retellStatus = '';
const VERDICT_LABELS: Record<RetellAttempt['review']['verdict'], string> = {
  clear: 'Clear',
  partial: 'Partly clear',
  unclear: 'Not clear yet',
};

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text = '',
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text) element.textContent = text;
  return element;
}

function statusLine(): HTMLElement {
  const status = node('p', 'video-status');
  status.setAttribute('role', 'status');
  status.hidden = true;
  return status;
}

function titleOf(videoId: string, own = ''): string {
  return (
    own ||
    indexTitles.get(videoId) ||
    favorites.find((entry) => entry.videoId === videoId)?.title ||
    videoId
  );
}

function card(entry: Favorite): HTMLElement {
  const article = node('article', 'video-card');
  article.dataset.videoId = entry.videoId;
  const open = node('button', 'video-open');
  open.dataset.open = entry.videoId;
  const thumb = document.createElement('img');
  thumb.src = `https://i.ytimg.com/vi/${entry.videoId}/mqdefault.jpg`;
  thumb.alt = '';
  thumb.loading = 'lazy';
  // Offline, or a removed video: a plain box rather than the browser's broken-image icon.
  thumb.addEventListener('error', () => thumb.replaceWith(node('span', 'thumb-missing')), {
    once: true,
  });
  open.append(thumb, node('span', 'video-title', entry.title || entry.videoId));
  const notes = videos.find((video) => video.videoId === entry.videoId)?.clips.length ?? 0;
  const meta = [
    entry.author,
    `Starred ${new Date(entry.savedAt).toLocaleDateString('en-US')}`,
    notes ? `${notes} ${notes === 1 ? 'note' : 'notes'}` : '',
  ].filter(Boolean);
  const actions = node('div', 'video-actions');
  if (undoable.has(entry.videoId)) {
    article.classList.add('is-removed');
    const undo = node('button', 'text-btn', 'Undo');
    undo.dataset.undo = entry.videoId;
    actions.append(node('span', 'muted', 'Unstarred'), undo);
  } else {
    const unsave = node('button', 'text-btn', 'Unstar');
    unsave.dataset.unsave = entry.videoId;
    actions.append(unsave);
  }
  article.append(open, node('p', 'video-meta', meta.join(' · ')), statusLine(), actions);
  return article;
}

function renderFavorites(): void {
  const shown = [...favorites, ...undoable.values()]
    .filter((entry, index, all) => all.findIndex((item) => item.videoId === entry.videoId) === index)
    .sort((a, b) => b.savedAt - a.savedAt)
    .filter(
      (entry) =>
        !favoritesQuery ||
        `${entry.title} ${entry.author}`.toLocaleLowerCase().includes(favoritesQuery),
    );
  $('#favorites-count').textContent = favorites.length ? `${favorites.length} videos` : '';
  $('#favorites-badge').textContent = favorites.length ? String(favorites.length) : '';
  $('#favorites-empty').hidden = favorites.length + undoable.size > 0;
  $('#favorites-nomatch').hidden = !favoritesQuery || shown.length > 0;
  $('#favorites-list').replaceChildren(...paginate('favorites', shown).map(card));
}

function noteItem(videoId: string, clip: VideoClips['clips'][number]): HTMLElement {
  const item = node('li', 'note');
  const time = node('button', 'note-time', formatTime(clip.start));
  time.dataset.open = videoId;
  time.dataset.start = String(clip.start);
  time.title = 'Open the study page at this second';
  if (clip.end !== undefined) {
    time.dataset.end = String(clip.end);
    time.textContent = `↻ ${clipTime(clip.start)} – ${clipTime(clip.end)}`;
    time.title = 'Open this clip for listening practice';
  }
  const body = node('div', 'note-body');
  body.append(node('p', 'note-text', clip.text));
  if (clip.translation) body.append(node('p', 'note-translation', clip.translation));
  if (clip.comment) body.append(node('p', 'note-comment', clip.comment));
  item.append(time, body);
  return item;
}

function renderNotes(): void {
  const total = videos.reduce((count, video) => count + video.clips.length, 0);
  const clipsOnly = $<HTMLInputElement>('#clips-only').checked;
  const groups = videos.flatMap((video) => {
    const title = titleOf(video.videoId, video.title);
    // A title that matches keeps every note of that video; otherwise only the notes that match.
    const visible = clipsOnly ? video.clips.filter(clip => clip.end !== undefined) : video.clips;
    const clips =
      !notesQuery || title.toLocaleLowerCase().includes(notesQuery)
        ? visible
        : visible.filter((clip) =>
            `${clip.text}\n${clip.translation}\n${clip.comment}`
              .toLocaleLowerCase()
              .includes(notesQuery),
          );
    if (!clips.length) return [];
    const group = node('details', 'note-group');
    group.dataset.videoId = video.videoId;
    group.open = clipsOnly || Boolean(notesQuery) || expanded.has(video.videoId);
    group.addEventListener('toggle', () => {
      if (notesQuery || clipsOnly) return;
      if (group.open) expanded.add(video.videoId);
      else expanded.delete(video.videoId);
    });
    const summary = node('summary', 'note-summary');
    const count =
      clips.length === video.clips.length
        ? `${clips.length}`
        : `${clips.length} / ${video.clips.length}`;
    summary.append(node('span', 'video-title', title), node('span', 'muted', count));
    const list = node('ol', 'note-list');
    list.append(...clips.map((clip) => noteItem(video.videoId, clip)));
    group.append(summary, statusLine(), list);
    return [group];
  });
  $('#notes-count').textContent =
    notesStatus || (total ? `${videos.length} videos · ${total} notes` : '');
  $('#notes-badge').textContent = total ? String(total) : '';
  $('#notes-empty').hidden = total > 0;
  $('#notes-nomatch').hidden = !total || groups.length > 0;
  $('#notes-nomatch').textContent = clipsOnly ? 'No matching clips.' : 'No matching notes.';
  $('#notes-list').replaceChildren(...paginate('notes', groups));
}

function retellReview(videoId: string, attempt: RetellAttempt): HTMLElement {
  const { review } = attempt;
  const box = node('div', 'retell-review');
  const heading = (text: string) => box.append(node('h4', '', text));
  if (review.feedback) {
    heading('Feedback');
    box.append(node('p', '', review.feedback));
  }
  if (review.missed.length) {
    heading('Missed');
    const list = node('ul', '');
    for (const item of review.missed) {
      const row = node('li', '');
      const time = node('button', 'note-time', `${formatTime(item.start)} ↗`);
      time.dataset.open = videoId;
      time.dataset.start = String(item.start);
      time.title = 'Open the study page at this second';
      row.append(time, node('span', '', item.point));
      list.append(row);
    }
    box.append(list);
  }
  if (review.corrections.length) {
    heading('English');
    const list = node('ul', '');
    for (const item of review.corrections) {
      const row = node('li', '');
      const line = node('span', '');
      line.lang = 'en';
      line.append(node('del', '', item.original), ' → ', node('ins', '', item.corrected));
      if (item.note) line.append(node('small', '', item.note));
      row.append(line);
      list.append(row);
    }
    box.append(list);
  }
  if (review.better) {
    heading('Clearer version');
    const better = node('p', '', review.better);
    better.lang = 'en';
    box.append(better);
  }
  return box;
}

function retellItem(videoId: string, attempt: RetellAttempt): HTMLElement {
  const item = node('li', 'note');
  const verdict = node(
    'span',
    `verdict is-${attempt.review.verdict}`,
    VERDICT_LABELS[attempt.review.verdict],
  );
  const body = node('div', 'note-body');
  body.append(
    node(
      'p',
      'retell-question',
      `${attempt.question || 'Whole video'} · ${new Date(attempt.createdAt).toLocaleDateString('en-US')}`,
    ),
  );
  const text = node('p', 'note-text', attempt.text);
  text.lang = 'en';
  body.append(text);
  body.append(retellReview(videoId, attempt));
  item.append(verdict, body);
  return item;
}

function renderRetells(): void {
  const total = retells.reduce((count, video) => count + video.attempts.length, 0);
  const groups = retells.flatMap((video) => {
    const title = titleOf(video.videoId, video.title);
    const attempts =
      !retellQuery || title.toLocaleLowerCase().includes(retellQuery)
        ? video.attempts
        : video.attempts.filter((attempt) =>
            `${attempt.question}\n${attempt.text}\n${attempt.review.feedback}\n${attempt.review.better}`
              .toLocaleLowerCase()
              .includes(retellQuery),
          );
    if (!attempts.length) return [];
    const group = node('details', 'note-group');
    group.dataset.videoId = video.videoId;
    group.open = Boolean(retellQuery) || retellExpanded.has(video.videoId);
    group.addEventListener('toggle', () => {
      if (retellQuery) return;
      if (group.open) retellExpanded.add(video.videoId);
      else retellExpanded.delete(video.videoId);
    });
    const summary = node('summary', 'note-summary');
    const count =
      attempts.length === video.attempts.length
        ? `${attempts.length} · latest: ${VERDICT_LABELS[video.attempts[0]!.review.verdict]}`
        : `${attempts.length} / ${video.attempts.length}`;
    summary.append(node('span', 'video-title', title), node('span', 'muted', count));
    const open = node('button', 'text-btn retell-open', 'Retell ↗');
    open.dataset.open = video.videoId;
    open.dataset.view = 'retell';
    open.title = 'Open this video on the Retell tab';
    const list = node('ol', 'note-list');
    list.append(...attempts.map((attempt) => retellItem(video.videoId, attempt)));
    group.append(summary, statusLine(), open, list);
    return [group];
  });
  $('#retell-count').textContent =
    retellStatus || (total ? `${retells.length} videos · ${total} attempts` : '');
  $('#retell-badge').textContent = total ? String(total) : '';
  $('#retell-empty').hidden = total > 0;
  $('#retell-nomatch').hidden = !retellQuery || groups.length > 0;
  $('#retell-list').replaceChildren(...paginate('retell', groups));
}

function renderListening(): void {
  const filter = $<HTMLSelectElement>('#clips-filter').value;
  const all = videos.flatMap(video => video.clips.flatMap(clip => {
    if (clip.end === undefined) return [];
    const title = titleOf(video.videoId, video.title);
    const pick = validPick(clip.pick) ? clip.pick : undefined;
    return [{ clip, pick, title, videoId: video.videoId, end: clip.end }];
  }));
  const matches = all.filter(({clip, pick, title}) => {
    if (filter && filter !== (pick ? 'ai' : 'manual') && filter !== pick?.level) return false;
    return !clipsQuery || [title, clip.text, clip.translation, clip.comment, pick?.title,
      pick?.reason, pick?.level, pick?.phrases?.join(' ')].join(' ').toLocaleLowerCase().includes(clipsQuery);
  }).sort((a, b) => b.clip.createdAt.localeCompare(a.clip.createdAt));
  $('#clips-badge').textContent = all.length ? String(all.length) : '';
  const seconds = matches.reduce((sum, item) => sum + item.end - item.clip.start, 0);
  $('#clips-count').textContent = matches.length ? `${matches.length} ${matches.length === 1 ? 'clip' : 'clips'} · ${formatTime(seconds)} total` : '';
  $('#clips-empty').hidden = all.length > 0;
  $('#clips-nomatch').hidden = !all.length || matches.length > 0;
  $('#clips-list').replaceChildren(...paginate('clips', matches).map(({clip, pick, end, videoId, title}) => {
    const row = node('article', 'listening-clip');
    row.dataset.videoId = videoId;
    const button = node('button', 'listen-open');
    button.dataset.open = videoId;
    button.dataset.start = String(clip.start);
    button.dataset.end = String(end);
    button.dataset.view = 'practice';
    const thumbnail = node('img', 'listen-cover');
    thumbnail.alt = '';
    thumbnail.loading = 'lazy';
    thumbnail.src = `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
    thumbnail.addEventListener('error', () => thumbnail.replaceWith(
      node('span', 'listen-cover', formatTime(end - clip.start))), {once: true});
    const info = node('span', 'listen-copy');
    const tag = pick ? 'AI Pick · ' + pick.level : 'Manual clip';
    info.append(
      node('span', 'listen-time', `${tag}   ·   ${clipTime(clip.start)} – ${clipTime(end)}`),
      node('strong', '', pick?.title || clip.text),
      node('span', 'muted', title),
    );
    if (pick) info.append(node('span', 'listen-phrases', pick.phrases.join('   ·   ')));
    button.append(thumbnail, info, node('span', 'listen-loop', '↻ Loop'));
    row.append(button, statusLine());
    return row;
  }));
}

function render(): void {
  renderFavorites();
  renderListening();
  renderNotes();
  renderRetells();
}

async function openVideo(button: HTMLButtonElement): Promise<void> {
  const videoId = button.dataset.open ?? '';
  const start = button.dataset.start === undefined ? undefined : Number(button.dataset.start);
  const end = button.dataset.end === undefined ? undefined : Number(button.dataset.end);
  const view = button.dataset.view === 'retell' || button.dataset.view === 'practice' ? button.dataset.view : undefined;
  const status = button.closest('[data-video-id]')?.querySelector<HTMLElement>('.video-status');
  if (status) {
    status.textContent = 'Opening Sidenote…';
    status.classList.remove('is-error');
    status.hidden = false;
  }
  button.disabled = true;
  try {
    await send({ type: 'learning:openVideo', videoId, start, end, view });
    if (status) status.hidden = true;
  } catch (error) {
    if (status) {
      status.textContent = errorMessage(error);
      status.classList.add('is-error');
    }
  } finally {
    button.disabled = false;
  }
}

async function unsave(videoId: string, saved: boolean): Promise<void> {
  const entry = favorites.find((item) => item.videoId === videoId) ?? undoable.get(videoId);
  if (!entry) return;
  await setFavorite({ id: videoId, title: entry.title, author: entry.author }, saved);
  if (saved) undoable.delete(videoId);
  else undoable.set(videoId, entry);
  favorites = await readFavorites();
  renderFavorites();
  void syncFavorites(accountCloud).catch(() => undefined);
}

async function refreshFavorites(): Promise<void> {
  favorites = await readFavorites();
  render();
}

async function refreshNotes(): Promise<void> {
  videos = await readAllClips();
  render();
}

/**
 * This machine's notes paint first, then the account's index says which other videos have notes
 * and those are fetched. The account stores one item per video and cannot list them, so the index
 * is the only way a machine that never opened a video knows there is anything to ask for.
 */
async function pullNotes(): Promise<void> {
  const known = await syncNoteIndex(accountCloud, { includeEmpty: true }).catch(() => []);
  for (const video of known) if (video.title) indexTitles.set(video.videoId, video.title);
  const local = new Map(videos.map((video) => [video.videoId, video.updatedAt]));
  const updates = known
    .filter(({ videoId, updatedAt, count }) => {
      const held = local.get(videoId);
      return held === undefined ? count > 0 : updatedAt > held;
    })
    .slice(0, NOTE_PULL_LIMIT);
  if (updates.length) {
    notesStatus = 'Updating notes from your account…';
    renderNotes();
    // One unreachable video must not stop the rest from arriving.
    for (const video of updates) await syncClips(video.videoId, accountCloud).catch(() => undefined);
    notesStatus = '';
  }
  await refreshNotes();
}

async function refreshRetells(): Promise<void> {
  retells = await readAllAttempts();
  renderRetells();
}

/** As with notes: this machine's first, then whatever the account's index says is elsewhere. */
async function pullRetells(): Promise<void> {
  const known = await syncRetellIndex(accountCloud).catch(() => []);
  for (const video of known) if (video.title) indexTitles.set(video.videoId, video.title);
  const missing = known
    .filter((video) => !retells.some((held) => held.videoId === video.videoId))
    .slice(0, NOTE_PULL_LIMIT);
  if (missing.length) {
    retellStatus = `Loading retellings for ${missing.length} more videos from your account…`;
    renderRetells();
    for (const video of missing)
      await syncAttempts(video.videoId, accountCloud).catch(() => undefined);
    retellStatus = '';
  }
  await refreshRetells();
}

const SECTIONS = Object.keys(PAGE_SIZE);

function route(): void {
  const asked = location.hash.slice(1);
  const name = SECTIONS.includes(asked) ? asked : 'favorites';
  for (const id of SECTIONS) $(`#${id}`).hidden = id !== name;
  document.querySelectorAll('.center-nav a').forEach((link) => {
    if (link.getAttribute('href') === `#${name}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

async function start(): Promise<void> {
  route();
  videos = await readAllClips();
  retells = await readAllAttempts();
  await refreshFavorites();
  favorites = await syncFavorites(accountCloud).catch(() => favorites);
  render();
  await Promise.all([pullNotes(), pullRetells()]);
}

window.addEventListener('hashchange', route);
$('#clips-filter').addEventListener('change', () => {
  pages.clips = 0;
  renderListening();
});
$('#clips-search').addEventListener('input', (event) => {
  clipsQuery = (event.target as HTMLInputElement).value.trim().toLocaleLowerCase();
  pages.clips = 0;
  renderListening();
});
$('#favorites-search').addEventListener('input', (event) => {
  favoritesQuery = (event.target as HTMLInputElement).value.trim().toLocaleLowerCase();
  pages.favorites = 0;
  renderFavorites();
});
$('#clips-only').addEventListener('change', () => {
  pages.notes = 0;
  renderNotes();
});
$('#notes-search').addEventListener('input', (event) => {
  notesQuery = (event.target as HTMLInputElement).value.trim().toLocaleLowerCase();
  pages.notes = 0;
  renderNotes();
});
$('#retell-search').addEventListener('input', (event) => {
  retellQuery = (event.target as HTMLInputElement).value.trim().toLocaleLowerCase();
  pages.retell = 0;
  renderRetells();
});
document.querySelector('main')!.addEventListener('click', (event) => {
  const target = (event.target as Element).closest<HTMLButtonElement>('button');
  if (!target) return;
  const data = target.dataset;
  const failed = (error: unknown) => {
    const status = target.closest('[data-video-id]')?.querySelector<HTMLElement>('.video-status');
    if (!status) return;
    status.textContent = errorMessage(error);
    status.classList.add('is-error');
    status.hidden = false;
  };
  if (data.pageSection && data.pageSection in pages) {
    const section = data.pageSection as Section;
    pages[section] += Number(data.pageStep);
    render();
    $(`#${section}`).scrollIntoView({ block: 'start' });
  }
  if (data.open) void openVideo(target);
  if (data.unsave) void unsave(data.unsave, false).catch(failed);
  if (data.undo) void unsave(data.undo, true).catch(failed);
});
// A star or a note made on a learning page in another tab shows up here without a reload.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (FAVORITES_KEY in changes) void refreshFavorites();
  if (Object.keys(changes).some((name) => name.startsWith('notes:'))) void refreshNotes();
  if (Object.keys(changes).some((name) => name.startsWith('retell:'))) void refreshRetells();
});
void start();
