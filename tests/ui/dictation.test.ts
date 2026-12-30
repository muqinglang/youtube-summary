import { expect, it } from 'vitest';
import { pronunciationGuide } from '../../src/ui/pronunciation';
import { checkLine, dictationText } from '../../src/ui/dictation-check';

it('marks likely links using sounds, not spelling, and respects punctuation', () => {
  const sentence = pronunciationGuide("Thought they'd brighten up the place.");
  expect(sentence).toContain('>brighten</strong><span class="sound-link"');
  expect(sentence).toContain('>‿</span>up the');
  expect(sentence).toContain('>place</strong>');
  expect(pronunciationGuide('an hour')).toContain('‿');
  expect(pronunciationGuide('a university')).not.toContain('‿');
  expect(pronunciationGuide('an, apple')).not.toContain('‿');
  expect(pronunciationGuide('take one')).not.toContain('‿');
  expect(pronunciationGuide('<img onerror=boom>')).not.toContain('<img');
});

it('scores dictation case-insensitively without counting subtitle cues or punctuation', () => {
  expect(dictationText('>> [Music] Look up!')).toBe('Look up!');
  expect(
    checkLine(">> Thought they'd brighten up the place.", 'thought they’d brighten up the place'),
  ).toMatchObject({ perfect: true, correct: 6, total: 6 });
  expect(checkLine('Hi, Jane.', 'hi jane again')).toMatchObject({
    perfect: false,
    correct: 2,
    total: 2,
  });
  const diff = checkLine('We could take a walk.', 'we take another walk');
  expect(diff?.parts.filter((p) => p.kind === 'missing').map((p) => p.word)).toEqual([
    'could',
    'a',
  ]);
  expect(diff?.parts.filter((p) => p.kind === 'extra').map((p) => p.word)).toEqual(['another']);
  expect(diff?.correct).toBe(3);
  expect(checkLine('the the sky', 'the sky')?.correct).toBe(2);
});
