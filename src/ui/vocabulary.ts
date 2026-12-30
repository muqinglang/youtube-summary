import type { VocabMark } from '../shared/types';
import { escapeHtml as esc } from './dom';

const labels = { slang: 'Slang & idioms', focus: 'Key phrases', optional: 'Optional' };
export type Highlight = { at: number; end: number; className: string; title: string };

export function vocabHighlights(marks: VocabMark[] = [], offset = 0): Highlight[] {
  return marks.map(({ at, end, kind, gloss }) => ({
    at: at - offset,
    end: end - offset,
    className: 'vocab-' + kind,
    title: labels[kind] + ' · ' + gloss,
  }));
}

// All offsets refer to the original subtitle. Escape only after slicing, including partial
// ranges when a long caption spans two pages. Earlier entries take precedence on overlap.
export function highlightText(text: string, ranges: Highlight[]): string {
  const selected: Highlight[] = [];
  for (const range of ranges) {
    const at = Math.max(0, range.at);
    const end = Math.min(text.length, range.end);
    if (at >= end || selected.some((other) => at < other.end && other.at < end)) continue;
    selected.push({ ...range, at, end });
  }
  let cursor = 0;
  let output = '';
  for (const { at, end, className, title } of selected.sort((a, b) => a.at - b.at)) {
    output +=
      esc(text.slice(cursor, at)) +
      `<span class="${esc(className)}" title="${esc(title)}">${esc(text.slice(at, end))}</span>`;
    cursor = end;
  }
  return output + esc(text.slice(cursor));
}

export function slangNotes(text: string, marks: VocabMark[] = []): string {
  return marks
    .filter((mark) => mark.kind === 'slang')
    .map(
      ({ at, end, gloss }) =>
        `<span class="slang-note"><b>${esc(text.slice(at, end))}</b> · ${esc(gloss)}</span>`,
    )
    .join('');
}
