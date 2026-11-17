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
let notesStatus = '';
/** How many of the account's other videos one visit fetches. */
const NOTE_PULL_LIMIT = 30;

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
    `收藏于 ${new Date(entry.savedAt).toLocaleDateString('zh-CN')}`,
    notes ? `${notes} 条笔记` : '',
  ].filter(Boolean);
  const actions = node('div', 'video-actions');
  if (undoable.has(entry.videoId)) {
    article.classList.add('is-removed');
    const undo = node('button', 'text-btn', '撤销');
    undo.dataset.undo = entry.videoId;
    actions.append(node('span', 'muted', '已取消收藏'), undo);
  } else {
    const unsave = node('button', 'text-btn', '取消收藏');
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
  $('#favorites-count').textContent = favorites.length ? `${favorites.length} 个视频` : '';
  $('#favorites-badge').textContent = favorites.length ? String(favorites.length) : '';
  $('#favorites-empty').hidden = favorites.length + undoable.size > 0;
  $('#favorites-nomatch').hidden = !favoritesQuery || shown.length > 0;
  $('#favorites-list').replaceChildren(...shown.map(card));
}

function noteItem(videoId: string, clip: VideoClips['clips'][number]): HTMLElement {
  const item = node('li', 'note');
  const time = node('button', 'note-time', formatTime(clip.start));
  time.dataset.open = videoId;
  time.dataset.start = String(clip.start);
  time.title = '在学习页从这一秒开始';
  const body = node('div', 'note-body');
  body.append(node('p', 'note-text', clip.text));
  if (clip.translation) body.append(node('p', 'note-translation', clip.translation));
  if (clip.comment) body.append(node('p', 'note-comment', clip.comment));
  item.append(time, body);
  return item;
}

function renderNotes(): void {
  const total = videos.reduce((count, video) => count + video.clips.length, 0);
  const groups = videos.flatMap((video) => {
    const title = titleOf(video.videoId, video.title);
    // A title that matches keeps every note of that video; otherwise only the notes that match.
    const clips =
      !notesQuery || title.toLocaleLowerCase().includes(notesQuery)
        ? video.clips
        : video.clips.filter((clip) =>
            `${clip.text}\n${clip.translation}\n${clip.comment}`
              .toLocaleLowerCase()
              .includes(notesQuery),
          );
    if (!clips.length) return [];
    const group = node('details', 'note-group');
    group.dataset.videoId = video.videoId;
    group.open = Boolean(notesQuery) || expanded.has(video.videoId);
    group.addEventListener('toggle', () => {
      if (notesQuery) return;
      if (group.open) expanded.add(video.videoId);
      else expanded.delete(video.videoId);
    });
    const summary = node('summary', 'note-summary');
    const count =
      clips.length === video.clips.length
        ? `${clips.length} 条`
        : `${clips.length} / ${video.clips.length} 条`;
    summary.append(node('span', 'video-title', title), node('span', 'muted', count));
    const list = node('ol', 'note-list');
    list.append(...clips.map((clip) => noteItem(video.videoId, clip)));
    group.append(summary, statusLine(), list);
    return [group];
  });
  $('#notes-count').textContent =
    notesStatus || (total ? `${videos.length} 个视频 · ${total} 条` : '');
  $('#notes-badge').textContent = total ? String(total) : '';
  $('#notes-empty').hidden = total > 0;
  $('#notes-nomatch').hidden = !notesQuery || groups.length > 0;
  $('#notes-list').replaceChildren(...groups);
}

function render(): void {
  renderFavorites();
  renderNotes();
}

async function openVideo(button: HTMLButtonElement): Promise<void> {
  const videoId = button.dataset.open ?? '';
  const start = button.dataset.start === undefined ? undefined : Number(button.dataset.start);
  const status = button.closest('[data-video-id]')?.querySelector<HTMLElement>('.video-status');
  if (status) {
    status.textContent = '正在打开 YouTube 页面，读取后进入学习页…';
    status.classList.remove('is-error');
    status.hidden = false;
  }
  button.disabled = true;
  try {
    await send({ type: 'learning:openVideo', videoId, start });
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
  const known = await syncNoteIndex(accountCloud).catch(() => []);
  for (const video of known) if (video.title) indexTitles.set(video.videoId, video.title);
  const missing = known
    .filter((video) => !videos.some((held) => held.videoId === video.videoId))
    .slice(0, NOTE_PULL_LIMIT);
  if (missing.length) {
    notesStatus = `正在从账号载入另外 ${missing.length} 个视频的笔记…`;
    renderNotes();
    // One unreachable video must not stop the rest from arriving.
    for (const video of missing) await syncClips(video.videoId, accountCloud).catch(() => undefined);
    notesStatus = '';
  }
  await refreshNotes();
}

function route(): void {
  const name = location.hash === '#notes' ? 'notes' : 'favorites';
  for (const id of ['favorites', 'notes']) $(`#${id}`).hidden = id !== name;
  document.querySelectorAll('.center-nav a').forEach((link) => {
    if (link.getAttribute('href') === `#${name}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

async function start(): Promise<void> {
  route();
  videos = await readAllClips();
  await refreshFavorites();
  favorites = await syncFavorites(accountCloud).catch(() => favorites);
  render();
  await pullNotes();
}

window.addEventListener('hashchange', route);
$('#favorites-search').addEventListener('input', (event) => {
  favoritesQuery = (event.target as HTMLInputElement).value.trim().toLocaleLowerCase();
  renderFavorites();
});
$('#notes-search').addEventListener('input', (event) => {
  notesQuery = (event.target as HTMLInputElement).value.trim().toLocaleLowerCase();
  renderNotes();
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
  if (data.open) void openVideo(target);
  if (data.unsave) void unsave(data.unsave, false).catch(failed);
  if (data.undo) void unsave(data.undo, true).catch(failed);
});
// A star or a note made on a learning page in another tab shows up here without a reload.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (FAVORITES_KEY in changes) void refreshFavorites();
  if (Object.keys(changes).some((name) => name.startsWith('notes:'))) void refreshNotes();
});
void start();
