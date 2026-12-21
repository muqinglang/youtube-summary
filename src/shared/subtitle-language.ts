import type { CaptionTrack } from './types';

export const TRANSLATION_LANGUAGE = '简体中文';
export const NO_ENGLISH_CAPTIONS =
  'No English subtitles available. Try again or import an English SRT or VTT file.';

export function isEnglish(language: string | undefined): boolean {
  return typeof language === 'string' && /^en(?:[-_][a-z0-9]{1,8})*$/i.test(language);
}

/** Filter by language before preferring a human transcript over speech recognition. */
export function englishTracks<T extends CaptionTrack>(tracks: readonly T[], trackId?: string): T[] {
  return tracks
    .filter((track) => isEnglish(track.language) && (!trackId || track.id === trackId))
    .sort((a, b) => Number(a.automatic) - Number(b.automatic));
}
