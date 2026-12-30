import { dictionary } from 'cmu-pronouncing-dictionary';
import { escapeHtml as esc } from './dom';

// Suggest neutral sentence stress, not a transcription of the speaker's performance.
const weak = new Set(
  'a an the and or but if so as of to in for from at on out off up by with than that which who how where when there here just it he she they i you we them his her him me my your their its this these those our us be am is are was were been being have has had do did does would could can will may might should must shall'.split(
    ' ',
  ),
);
const vowel = /[012]$/;

export function pronunciationGuide(text: string): string {
  let result = '';
  let cursor = 0;
  let consonant = false;
  for (const match of text.matchAll(/[a-z]+(?:['’][a-z]+)*/gi)) {
    const word = match[0];
    const key = word.toLowerCase().replaceAll('’', "'");
    const sounds = Object.hasOwn(dictionary, key) ? dictionary[key]!.split(' ') : [];
    const separator = text.slice(cursor, match.index);
    const link = consonant && vowel.test(sounds[0] ?? '') && /^\s+$/.test(separator);
    result += link ? '<span class="sound-link" title="Linking">‿</span>' : esc(separator);
    const syllables = sounds.filter((phone) => vowel.test(phone));
    const primary = syllables.findIndex((phone) => phone.endsWith('1'));
    const stress =
      primary >= 0 &&
      !weak.has(key) &&
      !/^(?:i|you|we|he|she|it|they|that|there|what|who)'(?:d|ve|ll|m|re|s)$/.test(key);
    const hint = syllables.length > 1 ? 'Stress syllable ' + (primary + 1) : 'Suggested stress';
    result += stress ? '<strong title="' + hint + '">' + esc(word) + '</strong>' : esc(word);
    consonant = sounds.length > 0 && !vowel.test(sounds.at(-1)!);
    cursor = match.index + word.length;
  }
  return result + esc(text.slice(cursor));
}
