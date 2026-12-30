import type { Cue } from '../shared/types';
import type { PlaybackState, YoutubePlayer } from './youtube-player';

export interface DictationData {
  videoId: string;
  index: number;
  cues: Cue[];
}

// The exercise and the learning page are same-origin extension documents.
// Keep one visible player, with its original clock and playback position.
export interface DictationFrame extends HTMLIFrameElement {
  session: DictationData & {
    draftKey: string;
    player: Pick<YoutubePlayer, 'speed' | 'pause' | 'seek' | 'play'>;
    connect: (controls: DictationControls) => void;
    close: () => void;
  };
}

export interface DictationControls {
  leave(): void;
  clock(state: PlaybackState): void;
  togglePlayback(): void;
  seek(time: number): void;
}

export async function openDictationTab(data: DictationData) {
  const id = crypto.randomUUID();
  const key = 'dictation:' + id;
  await chrome.storage.session.set({ [key]: data });
  try {
    const url = chrome.runtime.getURL('dictation.html#' + id);
    await chrome.tabs.create({ url });
  } catch (error) {
    await chrome.storage.session.remove(key);
    throw error;
  }
}
