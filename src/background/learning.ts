import { z } from 'zod';
import type { VideoInfo } from '../shared/types';
import { AiError } from './client';
import { videoSchema } from './validation';

const EMBED_RULE_ID = 23001;
const INDEX_KEY = 'learning:tabs';
const MAX_SESSIONS = 10;
const videoIdSchema = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
const indexSchema = z
  .array(z.object({ videoId: videoIdSchema, tabId: z.number().int().min(0).optional() }))
  .max(MAX_SESSIONS);
const sessionSchema = z.object({ video: videoSchema, sourceTabId: z.number().int().min(0) });
type LearningSession = z.infer<typeof sessionSchema>;
type LearningIndex = z.infer<typeof indexSchema>;

let embedIdentity: Promise<void> | undefined;
let opening = Promise.resolve();

function youtubePage(raw: string | undefined): URL | null {
  try {
    const url = new URL(raw ?? '');
    return url.protocol === 'https:' &&
      ['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.port
      ? url
      : null;
  } catch {
    return null;
  }
}

export function youtubeVideoId(raw: string | undefined): string | null {
  const url = youtubePage(raw);
  if (!url) return null;
  const id =
    url.pathname === '/watch'
      ? url.searchParams.get('v')
      : url.pathname.match(/^\/(?:shorts|live)\/([A-Za-z0-9_-]{11})\/?$/)?.[1];
  return id && videoIdSchema.safeParse(id).success ? id : null;
}

/** Identify only our own embedded player requests with our real extension identity. */
export function ensureEmbedIdentity(): Promise<void> {
  if (!embedIdentity) {
    embedIdentity = Promise.resolve()
      .then(() =>
        chrome.declarativeNetRequest.updateDynamicRules({
          removeRuleIds: [EMBED_RULE_ID],
          addRules: [
            {
              id: EMBED_RULE_ID,
              priority: 1,
              action: {
                type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
                requestHeaders: [
                  {
                    header: 'Referer',
                    operation: chrome.declarativeNetRequest.HeaderOperation.SET,
                    value: `https://sidenote.${chrome.runtime.id}/`,
                  },
                ],
              },
              condition: {
                initiatorDomains: [chrome.runtime.id],
                urlFilter: '|https://www.youtube.com/embed/',
                resourceTypes: [chrome.declarativeNetRequest.ResourceType.SUB_FRAME],
              },
            },
          ],
        }),
      )
      .catch(() => {
        embedIdentity = undefined;
        throw new AiError('The study player failed to start. Reload the extension and try again.');
      });
  }
  return embedIdentity;
}

function sessionKey(videoId: string): string {
  return `learning-session:${videoId}`;
}

type View = 'retell' | undefined;

function learningUrl(video: VideoInfo, sourceTabId: number, view?: View): string {
  const url = new URL(chrome.runtime.getURL('learn.html'));
  url.search = new URLSearchParams({
    tabId: String(sourceTabId),
    videoId: video.id,
    start: String(Math.max(0, video.currentTime)),
    ...(view ? { view } : {}),
  }).toString();
  return url.href;
}

function storedPageSource(raw: string | undefined, videoId: string): number | null {
  try {
    const url = new URL(raw ?? '');
    if (
      url.protocol !== 'chrome-extension:' ||
      url.hostname !== chrome.runtime.id ||
      url.pathname !== '/learn.html' ||
      url.searchParams.get('videoId') !== videoId
    )
      return null;
    const value = url.searchParams.get('tabId');
    const source = value === null ? NaN : Number(value);
    return Number.isInteger(source) && source >= 0 ? source : null;
  } catch {
    return null;
  }
}

async function learningPageSource(
  tab: chrome.tabs.Tab | undefined,
  videoId: string,
): Promise<number | null> {
  if (tab?.id === undefined) return null;
  const url = tab.pendingUrl ?? tab.url;
  if (url) return storedPageSource(url, videoId);
  // Chrome can hide even our own tab URL without the broad tabs permission.
  // Extension contexts identify only our pages and preserve the same URL checks.
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['TAB'],
      tabIds: [tab.id],
      frameIds: [0],
    });
    for (const context of contexts) {
      if (context.tabId !== tab.id || context.frameId !== 0 || context.contextType !== 'TAB')
        continue;
      const source = storedPageSource(context.documentUrl, videoId);
      if (source !== null) return source;
    }
  } catch {
    // A closed or unloaded context must not cause a different page to be reused.
  }
  return null;
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new AiError('The video page did not respond. Refresh and try again.')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function getTab(tabId: number): Promise<chrome.tabs.Tab | undefined> {
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return undefined;
  }
}

async function remember(
  index: LearningIndex,
  session: LearningSession,
  tabId?: number,
): Promise<LearningIndex> {
  const videoId = session.video.id;
  const others = index.filter((entry) => entry.videoId !== videoId);
  const discarded = others.slice(0, Math.max(0, others.length - MAX_SESSIONS + 1));
  const next = [
    ...others.slice(-(MAX_SESSIONS - 1)),
    { videoId, ...(tabId === undefined ? {} : { tabId }) },
  ];
  if (discarded.length)
    await chrome.storage.session.remove(
      discarded.flatMap((entry) => [
        sessionKey(entry.videoId),
        `learning-transcript:${entry.videoId}`,
      ]),
    );
  await chrome.storage.session.set({ [INDEX_KEY]: next, [sessionKey(videoId)]: session });
  return next;
}

async function openFromSource(
  sourceTabId: number,
  expectedVideoId: string,
  /** A second asked for, e.g. a note's time; otherwise wherever the YouTube page is. */
  start?: number,
  view?: View,
): Promise<{ tabId: number; reused: boolean }> {
  const source = await getTab(sourceTabId);
  if (youtubeVideoId(source?.pendingUrl ?? source?.url) !== expectedVideoId)
    throw new AiError('The original video page moved or closed. Open Sidenote again from the current video.');
  let response: unknown;
  try {
    response = await within(
      chrome.tabs.sendMessage(sourceTabId, { type: 'video:get', tabId: sourceTabId }),
      6000,
    );
  } catch {
    throw new AiError('Not connected to the video page. Refresh YouTube and try again.');
  }
  const parsed = z.object({ ok: z.literal(true), data: videoSchema }).safeParse(response);
  if (
    !parsed.success ||
    parsed.data.data.id !== expectedVideoId ||
    youtubeVideoId(parsed.data.data.url) !== expectedVideoId
  )
    throw new AiError('The video is not ready or has changed. Try again shortly.');
  const video =
    start === undefined ? parsed.data.data : { ...parsed.data.data, currentTime: start };
  await ensureEmbedIdentity();
  const latestSource = await getTab(sourceTabId);
  if (youtubeVideoId(latestSource?.pendingUrl ?? latestSource?.url) !== expectedVideoId)
    throw new AiError('The original video page moved. Open Sidenote again.');
  // A source that cannot pause must not prevent opening the independent learning page.
  await within(
    chrome.tabs.sendMessage(sourceTabId, {
      type: 'player:command',
      tabId: sourceTabId,
      command: { action: 'pause' },
    }),
    2000,
  ).catch(() => undefined);
  const saved = await chrome.storage.session.get([INDEX_KEY, sessionKey(expectedVideoId)]);
  const entries = indexSchema.safeParse(saved[INDEX_KEY]);
  let index = entries.success ? entries.data : [];
  const entry = index.find((item) => item.videoId === expectedVideoId);
  const previous = sessionSchema.safeParse(saved[sessionKey(expectedVideoId)]);
  const existing = entry?.tabId === undefined ? undefined : await getTab(entry.tabId);
  const existingSource = await learningPageSource(existing, expectedVideoId);
  if (existing?.id !== undefined && existingSource !== null) {
    const oldSource = await getTab(existingSource);
    // A page already open is only brought forward, unless a second or a tab was asked for: then it
    // reloads there.
    const retainedSession =
      start === undefined &&
      view === undefined &&
      previous.success &&
      previous.data.sourceTabId === existingSource &&
      previous.data.video.id === expectedVideoId &&
      youtubeVideoId(oldSource?.pendingUrl ?? oldSource?.url) === expectedVideoId
        ? previous.data
        : undefined;
    index = await remember(index, retainedSession ?? { video, sourceTabId }, existing.id);
    try {
      await chrome.tabs.update(
        existing.id,
        retainedSession
          ? { active: true }
          : { url: learningUrl(video, sourceTabId, view), active: true },
      );
      return { tabId: existing.id, reused: true };
    } catch {
      /* The learning tab may close between lookup and activation; create it again. */
    }
  }
  index = await remember(index, { video, sourceTabId });
  let created: chrome.tabs.Tab;
  try {
    created = await chrome.tabs.create({
      url: learningUrl(video, sourceTabId, view),
      active: true,
    });
    if (created.id === undefined) throw new Error('Tab id missing');
  } catch {
    await chrome.storage.session.remove(sessionKey(expectedVideoId));
    await chrome.storage.session.set({
      [INDEX_KEY]: index.filter((item) => item.videoId !== expectedVideoId),
    });
    throw new AiError('Could not open the study page. Try again later.');
  }
  await remember(index, { video, sourceTabId }, created.id);
  return { tabId: created.id, reused: false };
}

function enqueueOpen(
  sourceTabId: number,
  expectedVideoId: string,
  start?: number,
  view?: View,
): Promise<{ tabId: number; reused: boolean }> {
  const result = opening.then(() => openFromSource(sourceTabId, expectedVideoId, start, view));
  opening = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function openLearningFromSender(
  sender: chrome.runtime.MessageSender,
): Promise<{ tabId: number; reused: boolean }> {
  // YouTube moves between videos without reloading the page, and sender.url keeps naming whatever
  // the page first loaded, sometimes not a video at all. The tab's URL is what is on screen;
  // sender.url only has to show that the message came from YouTube.
  const id = youtubeVideoId(sender.tab?.url);
  const sourceTabId = sender.tab?.id;
  if (
    sender.id !== chrome.runtime.id ||
    !youtubePage(sender.url) ||
    !id ||
    sourceTabId === undefined ||
    !Number.isInteger(sourceTabId) ||
    sourceTabId < 0 ||
    (sender.frameId !== undefined && sender.frameId !== 0)
  ) {
    return Promise.reject(new AiError('Open Sidenote from a YouTube video page.'));
  }
  return enqueueOpen(sourceTabId, id);
}

export function openLearningFromTab(
  tab: chrome.tabs.Tab,
  start?: number,
  view?: View,
): Promise<{ tabId: number; reused: boolean }> {
  const id = youtubeVideoId(tab.pendingUrl ?? tab.url);
  if (!id || tab.id === undefined)
    return Promise.reject(new AiError('Open a YouTube video page first.'));
  return enqueueOpen(tab.id, id, start, view);
}

/** Resolves once the tab has finished loading, or after `ms` either way. */
function loaded(tabId: number, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listen);
      resolve();
    };
    const listen = (id: number, change: { status?: string }) => {
      if (id === tabId && change.status === 'complete') done();
    };
    const timer = setTimeout(done, ms);
    chrome.tabs.onUpdated.addListener(listen);
  });
}

/**
 * Opens a video from the learning center, where there is no YouTube tab yet. Subtitles are read
 * through the YouTube page, so one is opened first, then the learning page from it once the page
 * answers — the same path as clicking 旁听 AI there.
 */
export async function openLearningForVideo(
  videoId: unknown,
  start?: unknown,
  view?: unknown,
): Promise<{ tabId: number; reused: boolean }> {
  const parsed = videoIdSchema.safeParse(videoId);
  if (!parsed.success) throw new AiError('Invalid video address.');
  const at = z.number().finite().min(0).max(604800).optional().safeParse(start);
  if (!at.success) throw new AiError('Invalid time.');
  const landing = z.literal('retell').optional().safeParse(view);
  if (!landing.success) throw new AiError('Invalid place to open.');
  // A tab already showing this video is used as it is; only otherwise is a new one opened.
  const open = await chrome.tabs.query({
    url: ['https://www.youtube.com/watch*', 'https://m.youtube.com/watch*'],
  });
  const source =
    open.find((tab) => youtubeVideoId(tab.pendingUrl ?? tab.url) === parsed.data) ??
    (await chrome.tabs.create({
      url: `https://www.youtube.com/watch?v=${parsed.data}`,
      active: true,
    }));
  if (source.id === undefined) throw new AiError('Could not open YouTube. Try again later.');
  if (source.status !== 'complete') await loaded(source.id, 20_000);
  let failure: unknown;
  // The content script and the player data arrive a moment after the page reports complete.
  // Opening before the player knows the video would carry an empty title into the learning page.
  for (let attempt = 0; attempt < 15; attempt += 1) {
    try {
      const tab = await getTab(source.id);
      if (!tab) throw new AiError('The YouTube page was closed.');
      const reply = z
        .object({ ok: z.literal(true), data: videoSchema })
        .safeParse(await chrome.tabs.sendMessage(source.id, { type: 'video:get', tabId: source.id }));
      if (!reply.success || !(reply.data.data.duration > 0))
        throw new AiError('YouTube is still loading the video.');
      return await openLearningFromTab(tab, at.data, landing.data);
    } catch (error) {
      failure = error;
      if (error instanceof AiError && error.message === 'The YouTube page was closed.') break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  throw failure instanceof AiError
    ? failure
    : new AiError('YouTube did not respond. Open it from Sidenote AI on that page.');
}
