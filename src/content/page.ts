import '../shared/zod-setup';
import type { Reply, VideoInfo } from '../shared/types';
import { englishTracks, isEnglish, NO_ENGLISH_CAPTIONS } from '../shared/subtitle-language';
import { parseTranscript } from '../core/transcript';
import { installCaptionCapture } from './caption-capture';
import { readNativeTranscript } from './native-transcript';
import { captionsViaPlayer, type CaptionPlayer } from './player-captions';
import {
  parsePageRequest,
  parsePlayerResponse,
  RESPONSE_CHANNEL,
  videoIdFromUrl,
  type PageRequest,
  type PlayerSnapshot,
} from './protocol';

interface YouTubePlayer extends HTMLElement, CaptionPlayer {
  getPlayerResponse?: () => unknown;
}

const pageWindow = window as Window & {
  ytInitialPlayerResponse?: unknown;
  ytInitialData?: unknown;
  ytplayer?: { config?: { args?: { player_response?: unknown; raw_player_response?: unknown } } };
};
// Only the extension's own player may answer its parent. Watch pages keep their
// same-window bridge and never expose it to a site embedding YouTube.
const embedId = location.pathname.match(/^\/embed\/([\w-]{11})$/)?.[1];
const parameters = new URLSearchParams(location.search);
const parentOrigin = parameters.get('origin') ?? '';
const embedded = Boolean(
  embedId &&
  window.parent !== window &&
  /^chrome-extension:\/\/[a-p]{32}$/.test(parentOrigin) &&
  location.ancestorOrigins[0] === parentOrigin &&
  parameters.get('widget_referrer') === `https://sidenote.${new URL(parentOrigin).hostname}/`,
);
const currentId = () => embedded ? embedId ?? null : videoIdFromUrl(location.href);
const capture = (window === window.parent || embedded) && installCaptionCapture({ getVideoId: currentId });
const activeFetches = new Set<AbortController>();
let lastContentVideo: VideoInfo | null = null;
let lastSnapshot: { id: string; data: PlayerSnapshot } | undefined;

function isAdPlaying(): boolean {
  return Boolean(document.querySelector('#movie_player.ad-showing, #movie_player.ad-interrupting'));
}

function getSnapshot(): { id: string; data: PlayerSnapshot | null } {
  const id = currentId();
  if (!id) throw new Error('Open Sidenote on a YouTube watch page.');
  const player = document.querySelector<YouTubePlayer>('#movie_player, .html5-video-player');
  let playerData: unknown;
  try {
    playerData = player?.getPlayerResponse?.();
  } catch {
    /* Player can be between SPA states. */
  }
  const element = document.querySelector('ytd-player') as
    (Element & { playerResponse?: unknown; __data?: { playerResponse?: unknown } }) | null;
  const args = pageWindow.ytplayer?.config?.args;
  const candidates = [
    playerData,
    pageWindow.ytInitialPlayerResponse,
    args?.raw_player_response,
    args?.player_response,
    element?.playerResponse,
    element?.__data?.playerResponse,
  ]
    .map((value) => parsePlayerResponse(value, id))
    .filter((value): value is PlayerSnapshot => value !== null);
  const data =
    candidates.find((value) => value.tracks.some((track) => isEnglish(track.language))) ??
    candidates.find((value) => value.tracks.length) ??
    candidates[0];
  const previous = lastSnapshot?.id === id ? lastSnapshot.data : undefined;
  if (data)
    lastSnapshot = {
      id,
      data: {
        ...data,
        tracks: data.tracks.length ? data.tracks : previous?.tracks || [],
      },
    };
  else if (!previous) lastSnapshot = undefined;
  return { id, data: lastSnapshot?.id === id ? lastSnapshot.data : null };
}

function getVideo(): VideoInfo {
  const { id, data } = getSnapshot();
  const advertising = isAdPlaying();
  const previous = lastContentVideo?.id === id ? lastContentVideo : null;
  const video = document.querySelector<HTMLVideoElement>(
    '#movie_player video, video.html5-main-video',
  );
  const result: VideoInfo = {
    id,
    title: data?.title || previous?.title || (embedded ? '' : document.title.replace(/ - YouTube$/, '')),
    author: data?.author || previous?.author || '',
    url: `https://www.youtube.com/watch?v=${id}`,
    duration: advertising
      ? data?.duration || previous?.duration || 0
      : video && Number.isFinite(video.duration)
        ? video.duration
        : data?.duration || 0,
    currentTime: advertising
      ? previous?.currentTime || 0
      : video && Number.isFinite(video.currentTime)
        ? video.currentTime
        : 0,
    paused: advertising || (video?.paused ?? true),
    tracks: data
      ? englishTracks(data.tracks).map(({ baseUrl: _baseUrl, ...track }) => track)
      : previous?.tracks || [],
  };
  if (!advertising) lastContentVideo = result;
  return result;
}

async function getTranscript(trackId?: string) {
  if (!capture) throw new Error('Open this video in Sidenote.');
  const snapshot = getSnapshot();
  const { id } = snapshot;
  let { data } = snapshot;
  if (embedded) {
    // The frame loads before the player publishes its caption tracks.
    const deadline = Date.now() + 8000;
    while (!data?.tracks.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      data = getSnapshot().data;
    }
  }
  const tracks = englishTracks(data?.tracks ?? [], trackId);
  const controller = new AbortController();
  activeFetches.add(controller);
  const timeout = setTimeout(() => controller.abort(), 28_000);
  try {
    if (!tracks.length && !trackId) {
      const cached = capture.get(id);
      if (cached && isEnglish(cached.language)) return cached;
    }
    for (const track of tracks) {
      const cached = capture.get(id, track);
      if (cached && isEnglish(cached.language)) return cached;
      try {
        // Preserve YouTube's signed URL. Format changes can invalidate a native request.
        const response = await fetch(track.baseUrl, {
          credentials: 'same-origin',
          redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
        });
        if (!response.ok || Number(response.headers.get('content-length')) > 10_000_000)
          throw new Error('The subtitle endpoint returned nothing usable');
        const raw = await response.text();
        if (!raw.trim() || raw.length > 10_000_000 || !parseTranscript(raw).length)
          throw new Error('The subtitle endpoint returned an empty body');
        if (currentId() !== id) throw new Error('The video changed');
        return {
          videoId: id,
          language: track.language,
          raw,
          coverage: data?.isLive ? 'unknown' : 'complete',
        };
      } catch {
        // An empty 200 is what a fetch without the player's proof-of-origin token now gets.
        if (controller.signal.aborted || currentId() !== id)
          throw new Error('The video changed, or reading was cancelled');
      }
      // The player's own request carries that token. Asking it beats scraping the transcript
      // panel, which a background tab may never render.
      const played = await captionsViaPlayer(
        document.querySelector<YouTubePlayer>('#movie_player, .html5-video-player'),
        capture,
        id,
        track,
        controller.signal,
      );
      if (played && currentId() === id) return played;
    }
    if (embedded) throw new Error(NO_ENGLISH_CAPTIONS);
    return await readNativeTranscript(id, trackId, controller.signal);
  } catch (error) {
    if (controller.signal.aborted)
      throw new Error('Reading subtitles timed out or the video changed. Try again, or import a file.');
    throw error;
  } finally {
    clearTimeout(timeout);
    activeFetches.delete(controller);
  }
}

async function run(request: PageRequest): Promise<unknown> {
  if (request.type === 'video:get') return getVideo();
  if (request.type === 'transcript:get') return getTranscript(request.trackId);
  if (isAdPlaying()) {
    throw new Error('A YouTube ad is playing. Try again when it ends.');
  }
  const video = document.querySelector<HTMLVideoElement>(
    '#movie_player video, video.html5-main-video',
  );
  if (!video) throw new Error('The player is not ready. Wait for the video to load.');
  const command = request.command;
  if (command.action === 'seek') {
    video.currentTime = Math.min(
      command.time,
      Number.isFinite(video.duration) ? video.duration : command.time,
    );
  } else if (command.action === 'speed') {
    video.playbackRate = command.speed;
  } else if (command.action === 'pause') {
    video.pause();
  } else if (video.paused) {
    await video.play();
  } else {
    video.pause();
  }
  return null;
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  const peer = embedded ? window.parent : window;
  const origin = embedded ? parentOrigin : location.origin;
  if (event.source !== peer || event.origin !== origin) return;
  const result = parsePageRequest(event.data);
  if (!result.success) return;
  const { id, request } = result.data;
  if (embedded && request.type === 'player:command') return;
  void run(request).then(
    (data) => send({ ok: true, data }),
    (error: unknown) =>
      send({ ok: false, error: error instanceof Error ? error.message : 'The player command failed.' }),
  );
  function send(reply: Reply<unknown>) {
    peer.postMessage({ channel: RESPONSE_CHANNEL, id, reply }, origin);
  }
});

document.addEventListener('yt-navigate-start', () => {
  for (const controller of activeFetches) controller.abort();
});
window.addEventListener('pagehide', (event) => {
  if (event.persisted) return;
  for (const controller of activeFetches) controller.abort();
  if (capture) capture.dispose();
});
