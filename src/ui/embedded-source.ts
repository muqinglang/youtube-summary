import { parseTranscript } from '../core/transcript';
import {
  captionResultSchema,
  parsePageResponse,
  REQUEST_CHANNEL,
  videoInfoSchema,
  type PageRequest,
} from '../content/protocol';
import type { Transcript, VideoInfo } from '../shared/types';

const origin = 'https://www.youtube.com';

/** A center link has no watch tab. Only ask the player in this page for read-only data. */
export class EmbeddedSource {
  private readonly loaded: Promise<void>;

  constructor(private frame: HTMLIFrameElement, private videoId: string) {
    this.loaded = new Promise((resolve) => {
      frame.addEventListener('load', () => resolve(), { once: true });
    });
  }

  private read(request: Exclude<PageRequest, { type: 'player:command' }>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const controller = new AbortController();
      const timer = window.setTimeout(() => {
        controller.abort();
        reject(new Error('The video player did not respond. Try again or open the original video.'));
      }, request.type === 'video:get' ? 5000 : 32000);
      const receive = (event: MessageEvent) => {
        if (event.source !== this.frame.contentWindow || event.origin !== origin || event.data?.id !== id)
          return;
        const parsed = parsePageResponse(event.data);
        if (!parsed.success) return;
        clearTimeout(timer);
        controller.abort();
        const { reply } = parsed.data;
        if (reply.ok) resolve(reply.data);
        else reject(new Error(reply.error));
      };
      window.addEventListener('message', receive, { signal: controller.signal });
      void this.loaded.then(() => {
        if (!controller.signal.aborted)
          this.frame.contentWindow?.postMessage({ channel: REQUEST_CHANNEL, id, request }, origin);
      });
    });
  }

  async metadata(): Promise<VideoInfo> {
    const video = videoInfoSchema.parse(await this.read({ type: 'video:get' }));
    if (video.id !== this.videoId) throw new Error('The player changed videos.');
    return video;
  }

  async transcript(trackId?: string): Promise<Transcript> {
    const data = captionResultSchema.parse(await this.read({ type: 'transcript:get', trackId }));
    if (data.videoId !== this.videoId) throw new Error('The player changed videos.');
    return {
      videoId: data.videoId,
      language: data.language,
      source: 'youtube',
      coverage: data.coverage,
      cues: parseTranscript(data.raw),
    };
  }
}
