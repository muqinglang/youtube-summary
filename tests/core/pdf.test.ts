import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { buildSubtitlePdf } from '../../src/core/pdf';
import type { VideoInfo } from '../../src/shared/types';

const font = new Uint8Array(readFileSync('extension/fonts/NotoSansSC-Subset.otf'));

const video: VideoInfo = {
  id: 'QLLuZbuTIRc',
  title: 'How to Think Clearly In The Era Of AI: Full Course (5 Hours)',
  author: 'Nick Saraev',
  url: 'https://www.youtube.com/watch?v=QLLuZbuTIRc',
  duration: 18_139,
  currentTime: 0,
  paused: true,
  tracks: [],
};

function entries(count: number, line = (index: number) => `这是第 ${index} 句的译文。`) {
  return Array.from({ length: count }, (_, index) => ({
    start: index * 7,
    end: index * 7 + 6,
    lines: [`Sentence number ${index} of the transcript.`, line(index)],
  }));
}

/** Production output uses object streams, so re-save without them to inspect the structure. */
async function reopen(bytes: Uint8Array): Promise<{ raw: string; pages: number }> {
  const loaded = await PDFDocument.load(bytes);
  const flat = await loaded.save({ useObjectStreams: false });
  return { raw: Buffer.from(flat).toString('latin1'), pages: loaded.getPageCount() };
}

describe('subtitle PDF', () => {
  it('embeds the Chinese font as searchable CID text rather than an image', async () => {
    const bytes = await buildSubtitlePdf(video, entries(20), { font });
    expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe('%PDF-');
    const { raw } = await reopen(bytes);
    // /ToUnicode is what makes the Chinese selectable, copyable and searchable in a reader.
    expect(raw).toContain('/ToUnicode');
    expect(raw).toContain('/Type0');
    expect(raw).toContain('/Identity-H');
    // Subsetting keeps a few pages far below the 1.5 MB source font.
    expect(bytes.length).toBeLessThan(400_000);
  });

  it('lays out every subtitle beside a linked timestamp, over as many pages as it takes', async () => {
    const { raw, pages } = await reopen(await buildSubtitlePdf(video, entries(120), { font }));
    expect(raw).toContain('/Subtype /Link');
    // The last of 120 subtitles starts at 833 s.
    expect(raw).toContain('t=833s');
    expect(pages).toBeGreaterThan(2);
  });

  it('drops glyphs the subset lacks instead of failing the export', async () => {
    // Emoji and rare CJK are plausible in translations and are not in the bundled subset.
    await expect(
      buildSubtitlePdf(video, entries(3, () => '完成 🎬 𠀋 ✅'), { font }),
    ).resolves.toBeInstanceOf(Uint8Array);
  });
});
