import { element as $, errorMessage } from './dom';
import {
  FAVORITES_KEY,
  readFavorites,
  setFavorite,
  syncFavorites,
  type Favorite,
} from './favorites';
import { accountCloud, readAllClips } from './notes';
import { send } from './runtime';

let favorites: Favorite[] = [];
/** Unsaved from this page and still offered back, until the list is drawn afresh. */
const undoable = new Map<string, Favorite>();
let noteCounts = new Map<string, number>();
let query = '';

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
  const notes = noteCounts.get(entry.videoId) ?? 0;
  const meta = [
    entry.author,
    `收藏于 ${new Date(entry.savedAt).toLocaleDateString('zh-CN')}`,
    notes ? `${notes} 条笔记` : '',
  ].filter(Boolean);
  const status = node('p', 'video-status');
  status.setAttribute('role', 'status');
  status.hidden = true;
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
  article.append(open, node('p', 'video-meta', meta.join(' · ')), status, actions);
  return article;
}

function render(): void {
  const shown = [...favorites, ...undoable.values()]
    .filter((entry, index, all) => all.findIndex((item) => item.videoId === entry.videoId) === index)
    .sort((a, b) => b.savedAt - a.savedAt)
    .filter(
      (entry) => !query || `${entry.title} ${entry.author}`.toLocaleLowerCase().includes(query),
    );
  $('#favorites-count').textContent = favorites.length ? `${favorites.length} 个视频` : '';
  $('#favorites-badge').textContent = favorites.length ? String(favorites.length) : '';
  $('#favorites-empty').hidden = favorites.length + undoable.size > 0;
  $('#favorites-nomatch').hidden = !query || shown.length > 0;
  $('#favorites-list').replaceChildren(...shown.map(card));
}

function statusOf(videoId: string): HTMLElement | null {
  return document.querySelector(`.video-card[data-video-id="${videoId}"] .video-status`);
}

async function openVideo(videoId: string): Promise<void> {
  const status = statusOf(videoId);
  const button = document.querySelector<HTMLButtonElement>(`[data-open="${videoId}"]`);
  if (status) {
    status.textContent = '正在打开 YouTube 页面，读取后进入学习页…';
    status.classList.remove('is-error');
    status.hidden = false;
  }
  if (button) button.disabled = true;
  try {
    await send({ type: 'learning:openVideo', videoId });
    if (status) status.hidden = true;
  } catch (error) {
    if (status) {
      status.textContent = errorMessage(error);
      status.classList.add('is-error');
    }
  } finally {
    if (button) button.disabled = false;
  }
}

async function unsave(videoId: string, saved: boolean): Promise<void> {
  const entry = favorites.find((item) => item.videoId === videoId) ?? undoable.get(videoId);
  if (!entry) return;
  await setFavorite({ id: videoId, title: entry.title, author: entry.author }, saved);
  if (saved) undoable.delete(videoId);
  else undoable.set(videoId, entry);
  favorites = await readFavorites();
  render();
  void syncFavorites(accountCloud).catch(() => undefined);
}

async function refresh(): Promise<void> {
  favorites = await readFavorites();
  render();
}

async function start(): Promise<void> {
  const clips = await readAllClips();
  noteCounts = new Map(clips.map((video) => [video.videoId, video.clips.length]));
  await refresh();
  favorites = await syncFavorites(accountCloud).catch(() => favorites);
  render();
}

$('#favorites-search').addEventListener('input', (event) => {
  query = (event.target as HTMLInputElement).value.trim().toLocaleLowerCase();
  render();
});
$('#favorites-list').addEventListener('click', (event) => {
  const target = (event.target as Element).closest<HTMLElement>('button');
  if (!target) return;
  const data = target.dataset;
  const failed = (error: unknown) => {
    const status = statusOf(data.open ?? data.unsave ?? data.undo ?? '');
    if (!status) return;
    status.textContent = errorMessage(error);
    status.classList.add('is-error');
    status.hidden = false;
  };
  if (data.open) void openVideo(data.open);
  if (data.unsave) void unsave(data.unsave, false).catch(failed);
  if (data.undo) void unsave(data.undo, true).catch(failed);
});
// A star clicked on a learning page in another tab shows up here without a reload.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && FAVORITES_KEY in changes) void refresh();
});
void start();
