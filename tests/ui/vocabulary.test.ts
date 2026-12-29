import { expect, it } from 'vitest';
import { highlightText, slangNotes, vocabHighlights } from '../../src/ui/vocabulary';

it('renders text and glosses as plain content even for imported captions and quoted HTML', () => {
  const text = '<a> & it’s on me';
  const marks = [{ line: 0, at: 6, end: 16, kind: 'slang' as const, gloss: '我请客"><img>' }];
  const html = highlightText(text, vocabHighlights(marks));
  expect(html).toContain('&lt;a&gt; &amp; <span');
  expect(html).toContain('我请客&quot;&gt;&lt;img&gt;');
  expect(slangNotes(text, marks)).not.toContain('<img>');
  expect(highlightText('on me', vocabHighlights(marks, 11))).toContain('>on me</span>');
});
