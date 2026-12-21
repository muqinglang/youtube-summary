import '../shared/zod-setup';
import { type ProgressCallback } from './ai-service';
import { createRunner } from './runner';
import { selectModel } from './select-model';
import { HostedClient, SessionExpiredError } from './hosted';
import { googleAuthUrl, idTokenFromRedirect, isConfiguredClientId } from '../shared/google';
import { ITEM_KEY } from '../shared/hosted';
import { claimLocalCopy } from '../ui/notes';
import { AiError, safeError } from './client';
import {
  clearKey,
  clearSession,
  getPrivateSettings,
  getPublicSettings,
  restrictStorageAccess,
  saveSession,
  saveSettings,
} from './settings';
import { videoSchema } from './validation';
import {
  ensureEmbedIdentity,
  openLearningForVideo,
  openLearningFromSender,
  openLearningFromTab,
  youtubeVideoId,
} from './learning';
import { observeCaptionRequests, transcriptFromObserved, withObservedCaptions } from './captions';
import type { AiRequest, AiResult, Reply, RuntimeRequest } from '../shared/types';

const jobs = new Map<string, { controller: AbortController; owner: object }>();
const ready = restrictStorageAccess();
// Requests still wait on `ready` and fail if it failed; this only keeps the rejection from also
// surfacing as uncaught, e.g. "No SW" when the extension is reloaded mid-call.
ready.catch(() => undefined);
// Player identity setup is independent: a failure must not disable settings or AI.
void ensureEmbedIdentity().catch(() => undefined);
observeCaptionRequests();
const JOB_TIMEOUT_MS = 30 * 60_000;
/** Short: the panel already shows what this machine has, and a hung server must not stall a job. */
const SYNC_TIMEOUT_MS = 10_000;

function isExtensionSender(sender: chrome.runtime.MessageSender): boolean {
  return (
    sender.id === chrome.runtime.id && Boolean(sender.url?.startsWith(chrome.runtime.getURL('')))
  );
}

function isYoutubeUrl(raw: string | undefined): boolean {
  try {
    const url = new URL(raw ?? '');
    return (
      url.protocol === 'https:' &&
      ['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

function validateJobId(jobId: unknown): asserts jobId is string {
  if (typeof jobId !== 'string' || !/^[\w-]{1,100}$/.test(jobId))
    throw new AiError('Invalid job id.');
}

async function executeJob(
  jobId: string,
  request: AiRequest,
  owner: object,
  onProgress: ProgressCallback,
): Promise<AiResult> {
  validateJobId(jobId);
  if (jobs.has(jobId)) throw new AiError('That task is already running.');
  if (jobs.size >= 2) throw new AiError('Two AI tasks are already running. Wait, or cancel one.');
  const controller = new AbortController();
  jobs.set(jobId, { controller, owner });
  const timer = setTimeout(() => controller.abort(), JOB_TIMEOUT_MS);
  try {
    await ready;
    const settings = await getPrivateSettings();
    return await createRunner(settings).run(request, controller.signal, onProgress);
  } finally {
    clearTimeout(timer);
    jobs.delete(jobId);
  }
}

function cancelJob(jobId: string, owner?: object): void {
  const job = jobs.get(jobId);
  if (job && (!owner || owner === job.owner)) job.controller.abort();
}

async function sendToYoutube(
  request: Extract<RuntimeRequest, { tabId: number }>,
): Promise<unknown> {
  if (!Number.isInteger(request.tabId) || request.tabId < 0) throw new AiError('Invalid video tab.');
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(request.tabId);
  } catch {
    throw new AiError('The video tab was closed. Open it again.');
  }
  if (!isYoutubeUrl(tab.url)) throw new AiError('Use this on a YouTube video page.');
  if (request.type === 'player:command') {
    const command = request.command;
    if (!command || typeof command.action !== 'string') throw new AiError('Invalid player command.');
    if (
      command.action === 'seek' &&
      (!Number.isFinite(command.time) || command.time < 0 || command.time > 604800)
    )
      throw new AiError('Invalid playback time.');
    if (
      command.action === 'speed' &&
      ![0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4].includes(command.speed)
    )
      throw new AiError('Invalid playback speed.');
    if (
      command.action === 'overlay' &&
      (typeof command.original !== 'string' ||
        typeof command.translated !== 'string' ||
        command.original.length + command.translated.length > 30000)
    )
      throw new AiError('The subtitle text is too long.');
  }
  let reply: Reply<unknown>;
  try {
    reply = (await chrome.tabs.sendMessage(request.tabId, request)) as Reply<unknown>;
  } catch {
    throw new AiError('Not connected to the video page. Refresh YouTube and try again.');
  }
  if (!reply?.ok) throw new AiError(reply?.error?.slice(0, 500) || 'The video page did not finish that.');
  return reply.data;
}

/**
 * The page reads captions its own way while any token-carrying URL the player fetched is tried
 * directly. Either is enough. The second also works once the source tab is gone, as long as the
 * learning page's player has requested the captions.
 */
function readTranscript(
  request: Extract<RuntimeRequest, { type: 'transcript:get' }>,
): Promise<unknown> {
  const videoId = request.videoId;
  if (!videoId || !/^[\w-]{11}$/.test(videoId)) return sendToYoutube(request);
  const tried = new Set<string>();
  return withObservedCaptions(sendToYoutube(request), () =>
    transcriptFromObserved(videoId, request.trackId, tried),
  );
}

/** The account's own notes and results. The panel names the item; only the worker holds the session. */
async function accountItems(key: unknown): Promise<HostedClient> {
  if (typeof key !== 'string' || !ITEM_KEY.test(key)) throw new AiError('Invalid sync data.');
  const settings = await getPrivateSettings();
  if (!settings.sessionToken) throw new AiError('Sign in first.');
  return new HostedClient(settings.serverUrl, settings.sessionToken, {});
}

async function dispatch(
  request: RuntimeRequest,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  await ready;
  if (request.type === 'learning:open') return openLearningFromSender(sender);
  if (request.type === 'tab:id') {
    if (!isYoutubeUrl(sender.url) || sender.tab?.id === undefined)
      throw new AiError('This page does not support that.');
    return sender.tab.id;
  }
  if (!isExtensionSender(sender)) throw new AiError('Only the extension panel can do that.');
  switch (request.type) {
    case 'settings:get':
      return getPublicSettings();
    case 'settings:save':
      try {
        return await saveSettings(request.settings);
      } catch (error) {
        // Our own checks already say what is wrong, in words. Anything else stays generic, so a
        // validator's raw output can never carry part of a key or an address into the panel.
        if (error instanceof AiError) throw error;
        throw new AiError('Settings were not saved. Check the address, model and language.');
      }
    case 'settings:clearKey':
      return clearKey();
    case 'ai:selectModel':
      return selectModel(await getPrivateSettings(), request.provider, request.apiKey);
    case 'ai:test': {
      const controller = new AbortController();
      return createRunner(await getPrivateSettings()).test(controller.signal);
    }
    case 'account:signIn': {
      if (!isConfiguredClientId())
        throw new AiError('This build has no Google sign-in configured. Set the OAuth client id first.');
      const settings = await getPrivateSettings();
      // Ties the token Google returns to this request, so one captured elsewhere is useless.
      const nonce = crypto.randomUUID();
      const redirect = await chrome.identity.launchWebAuthFlow({
        url: googleAuthUrl(chrome.identity.getRedirectURL(), nonce),
        interactive: true,
      });
      if (!redirect) throw new AiError('Sign-in cancelled.');
      const idToken = idTokenFromRedirect(redirect);
      const controller = new AbortController();
      const account = await new HostedClient(settings.serverUrl, '', {}).signInWithGoogle(
        idToken,
        nonce,
        controller.signal,
      );
      await claimLocalCopy(account.user.id);
      return saveSession(account.token, account.user.email);
    }
    case 'account:signOut':
      return clearSession();
    case 'account:status': {
      const settings = await getPrivateSettings();
      if (!settings.sessionToken) throw new AiError('Not signed in to the hosted service.');
      const controller = new AbortController();
      return new HostedClient(settings.serverUrl, settings.sessionToken, {}).me(controller.signal);
    }
    case 'library:search': {
      const settings = await getPrivateSettings();
      if (!settings.sessionToken) throw new AiError('Library search needs the hosted service; sign in first.');
      const query = typeof request.query === 'string' ? request.query.trim() : '';
      if (!query) throw new AiError('Enter something to search for.');
      const limit = Math.min(Math.max(1, Math.trunc(request.limit ?? 8)), 20);
      const controller = new AbortController();
      // The session token stays in the worker; the panel only ever sees the passages.
      return new HostedClient(settings.serverUrl, settings.sessionToken, {}).searchLibrary(
        query,
        limit,
        controller.signal,
      );
    }
    case 'learning:openVideo':
      return openLearningForVideo(request.videoId, request.start, request.view, request.end);
    case 'sync:get':
      return (await accountItems(request.key)).getItem(
        request.key,
        AbortSignal.timeout(SYNC_TIMEOUT_MS),
      );
    case 'sync:put':
      if (!Number.isSafeInteger(request.updatedAt)) throw new AiError('Invalid sync data.');
      return (await accountItems(request.key)).putItem(
        request.key,
        request.value,
        request.updatedAt,
        AbortSignal.timeout(SYNC_TIMEOUT_MS),
      );
    case 'ai:run':
      return executeJob(request.jobId, request.request, sender, (progress) => {
        void chrome.runtime
          .sendMessage({ type: 'ai:progress', progress: { jobId: request.jobId, ...progress } })
          .catch(() => undefined);
      });
    case 'ai:cancel':
      validateJobId(request.jobId);
      cancelJob(request.jobId);
      return null;
    case 'video:get':
    case 'player:command':
      return sendToYoutube(request);
    case 'transcript:get':
      return readTranscript(request);
    default:
      throw new AiError('Not supported.');
  }
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (
    sender.id !== chrome.runtime.id ||
    !message ||
    typeof message !== 'object' ||
    !('type' in message)
  )
    return false;
  if (message.type === 'video:update') {
    if (sender.tab?.id === undefined || !isYoutubeUrl(sender.url)) return false;
    const video = videoSchema.safeParse('video' in message ? message.video : undefined);
    if (video.success) {
      void chrome.runtime
        .sendMessage({ type: 'video:update', tabId: sender.tab.id, video: video.data })
        .catch(() => undefined);
    }
    return false;
  }
  if (message.type === 'ai:progress' || message.type === 'ai:result' || message.type === 'ai:error')
    return false;
  void dispatch(message as RuntimeRequest, sender)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error: unknown) => {
      // Forgetting a session the server refused is what brings the sign-in screen back.
      if (error instanceof SessionExpiredError) void clearSession().catch(() => undefined);
      sendResponse({ ok: false, error: safeError(error) });
    });
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sidenote-panel' || !port.sender || !isExtensionSender(port.sender)) {
    port.disconnect();
    return;
  }
  let connected = true;
  const post = (message: unknown) => {
    if (connected) {
      try {
        port.postMessage(message);
      } catch {
        connected = false;
      }
    }
  };
  port.onMessage.addListener((message: unknown) => {
    if (!message || typeof message !== 'object' || !('type' in message)) return;
    // Receiving an explicit heartbeat during an active job keeps MV3's idle timer alive.
    if (message.type === 'heartbeat') return;
    if (message.type === 'ai:cancel' && 'jobId' in message && typeof message.jobId === 'string') {
      cancelJob(message.jobId, port);
      return;
    }
    if (message.type !== 'ai:run' || !('jobId' in message) || !('request' in message)) return;
    const jobId = typeof message.jobId === 'string' ? message.jobId : '';
    void executeJob(jobId, message.request as AiRequest, port, (progress) =>
      post({ type: 'ai:progress', progress: { jobId, ...progress } }),
    )
      .then((result) => post({ type: 'ai:result', jobId, result }))
      .catch((error: unknown) => post({ type: 'ai:error', jobId, error: safeError(error) }));
  });
  port.onDisconnect.addListener(() => {
    connected = false;
    for (const job of jobs.values()) if (job.owner === port) job.controller.abort();
  });
});

chrome.action.onClicked.addListener((tab) => {
  if (tab.id === undefined) return;
  // Away from a YouTube video there is nothing to open a learning page for, so the icon opens
  // the learning center instead.
  if (!youtubeVideoId(tab.pendingUrl ?? tab.url)) {
    void chrome.tabs.create({ url: chrome.runtime.getURL('center.html') }).catch(() => undefined);
    return;
  }
  const tabId = tab.id;
  void chrome.tabs
    .get(tabId)
    .then((current) => ready.then(() => openLearningFromTab(current)))
    .then(() => chrome.action.setBadgeText({ tabId, text: '' }))
    .catch(() => {
      // The tab may be gone, or the worker reloading; a missed badge is not worth an error.
      void chrome.action.setBadgeText({ tabId, text: '!' }).catch(() => undefined);
      void chrome.action
        .setTitle({ tabId, title: 'Open a YouTube video, refresh it, then tap Sidenote again.' })
        .catch(() => undefined);
    });
});
