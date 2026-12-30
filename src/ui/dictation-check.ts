export function dictationText(raw: string) {
  return raw
    .replace(/>>|♪+|\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function words(line: string) {
  return line.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
}

const normalize = (word: string) => word.toLowerCase().replaceAll('’', "'");

// Align by word so one skipped word does not mark every subsequent word wrong.
export function checkLine(expected: string, answer: string) {
  const original = words(dictationText(expected));
  const typed = words(answer);
  if (!original.length) return;
  if (original.length > 500 || typed.length > 500)
    throw new Error('This line exceeds 500 words. Split it into shorter subtitle lines.');
  const a = original.map(normalize),
    b = typed.map(normalize);
  const scores = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = 1; i <= a.length; i++) {
    const row = scores[i]!,
      prev = scores[i - 1]!;
    for (let j = 1; j <= b.length; j++)
      row[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, row[j - 1]!);
  }
  let i = a.length,
    j = b.length;
  const correct = scores[i]![j]!;
  const parts: { word: string; kind: 'match' | 'missing' | 'extra' }[] = [];
  while (i || j) {
    if (i && j && a[i - 1] === b[j - 1]) {
      parts.push({ word: original[--i]!, kind: 'match' });
      --j;
    } else if (j && (!i || scores[i]![j - 1]! >= scores[i - 1]![j]!)) {
      parts.push({ word: typed[--j]!, kind: 'extra' });
    } else parts.push({ word: original[--i]!, kind: 'missing' });
  }
  return {
    correct,
    total: a.length,
    perfect: correct === a.length && correct === b.length,
    parts: parts.reverse(),
  };
}
