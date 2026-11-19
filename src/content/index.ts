import '../shared/zod-setup';
import { z } from 'zod';
import { parseTranscript } from '../core/transcript';
import type { Reply, Transcript } from '../shared/types';
import { LearningLauncher } from './surface';
import {
  captionResultSchema,
  parsePageResponse,
  playbackCommandSchema,
  REQUEST_CHANNEL,
  videoIdFromUrl,
  videoInfoSchema,
  type PageRequest,
} from './protocol';

const runtimeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('video:get'), tabId: z.number().int() }),
  z.object({
    type: z.literal('transcript:get'),
    tabId: z.number().int(),
    trackId: z.string().max(200).optional(),
  }),
  z.object({
    type: z.literal('player:command'),
    tabId: z.number().int(),
    command: playbackCommandSchema,
  }),
]);
const pending = new Map<
  string,
  {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }
>();
const launcher = new LearningLauncher(() => {
  void openLearning();
});
let opening = false;

async function openLearning() {
  if (opening) return;
  opening = true;
  launcher.setBusy(true);
  try {
    const reply: Reply<unknown> = await chrome.runtime.sendMessage({ type: 'learning:open' });
    if (!reply?.ok)
      throw new Error(reply && !reply.ok ? reply.error : 'Lost the connection to the extension. Refresh YouTube.');
    launcher.clearError();
  } catch (error) {
    // After the extension updates, an open page still runs the old copy, which can no longer reach
    // it. Retrying cannot help; only reloading the page brings in the new one.
    if (!chrome.runtime?.id)
      launcher.reportError('Sidenote was updated. Refresh YouTube to use it.', 'Sidenote · refresh the page');
    else
      launcher.reportError(
        error instanceof Error ? error.message : 'Could not open the study page. Refresh YouTube and try again.',
      );
  } finally {
    opening = false;
    launcher.setBusy(false);
  }
}
function requestPage(request: PageRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    const timeout = setTimeout(
      () => {
        pending.delete(id);
        reject(new Error('YouTube did not respond. Refresh the video page and try again.'));
      },
      request.type === 'transcript:get' ? 32_000 : 5_000,
    );
    pending.set(id, { resolve, reject, timeout });
    window.postMessage({ channel: REQUEST_CHANNEL, id, request }, location.origin);
  });
}
function onPageMessage(event: MessageEvent<unknown>) {
  if (event.source !== window || event.origin !== location.origin) return;
  const parsed = parsePageResponse(event.data);
  if (!parsed.success) return;
  const { id, reply } = parsed.data;
  const task = pending.get(id);
  if (!task) return;
  clearTimeout(task.timeout);
  pending.delete(id);
  if (reply.ok) task.resolve(reply.data);
  else task.reject(new Error(reply.error));
}
async function handle(request: z.infer<typeof runtimeSchema>): Promise<unknown> {
  if (request.type === 'video:get') {
    const video = videoInfoSchema.parse(await requestPage({ type: 'video:get' }));
    if (video.id !== videoIdFromUrl(location.href)) throw new Error('The video changed. Open Sidenote again.');
    return video;
  }
  if (request.type === 'transcript:get') {
    const data = captionResultSchema.parse(
      await requestPage({ type: 'transcript:get', trackId: request.trackId }),
    );
    if (data.videoId !== videoIdFromUrl(location.href))
      throw new Error('The video changed. Read the subtitles again.');
    const result: Transcript = {
      videoId: data.videoId,
      language: data.language,
      source: 'youtube',
      coverage: data.coverage,
      cues: parseTranscript(data.raw),
    };
    return result;
  }
  return requestPage({ type: 'player:command', command: request.command });
}
function onRuntimeMessage(
  message: unknown,
  sender: chrome.runtime.MessageSender,
  respond: (reply: Reply<unknown>) => void,
) {
  if (sender.id !== chrome.runtime.id) return false;
  const parsed = runtimeSchema.safeParse(message);
  if (!parsed.success) return false;
  void handle(parsed.data).then(
    (data) => respond({ ok: true, data }),
    (error: unknown) =>
      respond({
        ok: false,
        error: error instanceof Error ? error.message : 'Reading subtitles did not finish. Try again.',
      }),
  );
  return true;
}
function attach() {
  launcher.attach(Boolean(videoIdFromUrl(location.href)));
}
window.addEventListener('message', onPageMessage);
chrome.runtime.onMessage.addListener(onRuntimeMessage);
document.addEventListener('yt-navigate-finish', attach);
const poll = setInterval(attach, 1000);
attach();
window.addEventListener('pagehide', (event) => {
  if (event.persisted) return;
  clearInterval(poll);
  window.removeEventListener('message', onPageMessage);
  document.removeEventListener('yt-navigate-finish', attach);
  chrome.runtime.onMessage.removeListener(onRuntimeMessage);
  for (const task of pending.values()) {
    clearTimeout(task.timeout);
    task.reject(new Error('The original video page was closed.'));
  }
  pending.clear();
  launcher.destroy();
});
