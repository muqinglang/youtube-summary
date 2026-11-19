import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, PDFString, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { VideoInfo } from '../shared/types';
import { sourceUrl, type SubtitleEntry } from './exports';
import { formatTime } from './transcript';

// A4 at 72dpi, matching the print stylesheet's `@page { size: A4 }`.
const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = { top: 58, bottom: 56, left: 54, right: 54 };
const CONTENT_WIDTH = PAGE.width - MARGIN.left - MARGIN.right;

const INK = rgb(0.125, 0.137, 0.149);
const MUTED = rgb(0.325, 0.361, 0.38);
const RULE = rgb(0.792, 0.827, 0.851);
const LINK = rgb(0.192, 0.365, 0.471);

/** A line may not open with these, so a break before one is pushed back a token. */
const NO_LINE_START = '。，、；：！？）〕］｝」』》〉】…—·%‰"\'’”,.;:!?)]}>';
/** A line may not end with these, so a break after one is pulled forward a token. */
const NO_LINE_END = '（〔［｛「『《〈【“‘"\'([{<';

/**
 * Chinese has no word spaces, so wrapping happens per character; Latin runs and numbers stay
 * whole. Returning tokens rather than characters keeps `2026-09-08` and `GPT-4.1` intact.
 */
function tokenize(text: string): string[] {
  return text.match(/[A-Za-z0-9]+(?:[.'’\-/][A-Za-z0-9]+)*|[^\S\n]+|[\s\S]/g) ?? [];
}

interface Style {
  size: number;
  lineHeight: number;
  color?: ReturnType<typeof rgb>;
  bold?: boolean;
}

export interface PdfOptions {
  /** Bytes of an OpenType/TrueType font that covers the document's characters. */
  font: Uint8Array;
}

class Writer {
  private page: PDFPage;
  private y: number;
  private readonly pages: PDFPage[] = [];
  private supported = new Set<number>();

  constructor(
    private readonly pdf: PDFDocument,
    private readonly font: PDFFont,
  ) {
    for (const code of font.getCharacterSet()) this.supported.add(code);
    this.page = this.newPage();
    this.y = PAGE.height - MARGIN.top;
  }

  private newPage(): PDFPage {
    const page = this.pdf.addPage([PAGE.width, PAGE.height]);
    this.pages.push(page);
    return page;
  }

  /** A glyph the subset lacks would render as tofu; dropping it is the lesser evil. */
  private clean(text: string): string {
    let output = '';
    for (const character of text) {
      const code = character.codePointAt(0)!;
      if (character === '\n' || this.supported.has(code)) output += character;
    }
    return output;
  }

  private width(text: string, size: number): number {
    return this.font.widthOfTextAtSize(text, size);
  }

  /** Greedy fill with the standard CJK line-start / line-end punctuation corrections. */
  private wrap(text: string, size: number, maxWidth: number): string[] {
    const lines: string[] = [];
    for (const paragraph of text.split('\n')) {
      const tokens = tokenize(paragraph);
      let line = '';
      for (const token of tokens) {
        const candidate = line + token;
        if (line && this.width(candidate, size) > maxWidth) {
          let head = line;
          let carry = token;
          const last = [...head].at(-1) ?? '';
          if (NO_LINE_START.includes(token) && [...head].length > 1) {
            head = head.slice(0, head.length - last.length);
            carry = last + token;
          } else if (NO_LINE_END.includes(last) && [...head].length > 1) {
            head = head.slice(0, head.length - last.length);
            carry = last + token;
          }
          lines.push(head.trimEnd());
          line = carry.trimStart();
        } else line = candidate;
      }
      lines.push(line.trimEnd());
    }
    return lines;
  }

  private ensure(height: number): void {
    if (this.y - height >= MARGIN.bottom) return;
    this.page = this.newPage();
    this.y = PAGE.height - MARGIN.top;
  }

  gap(height: number): void {
    this.y -= height;
  }

  rule(): void {
    this.ensure(12);
    this.y -= 8;
    this.page.drawLine({
      start: { x: MARGIN.left, y: this.y },
      end: { x: PAGE.width - MARGIN.right, y: this.y },
      thickness: 0.8,
      color: RULE,
    });
    this.y -= 12;
  }

  /** `onRow` draws the first line on a row the caller already reserved with `row()`. */
  text(
    raw: string,
    style: Style,
    options: { indent?: number; width?: number; link?: string; onRow?: boolean } = {},
  ): void {
    const text = this.clean(raw);
    if (!text.trim()) return;
    const indent = options.indent ?? 0;
    const maxWidth = options.width ?? CONTENT_WIDTH - indent;
    const color = style.color ?? INK;
    for (const [index, line] of this.wrap(text, style.size, maxWidth).entries()) {
      if (index || !options.onRow) {
        this.ensure(style.lineHeight);
        this.y -= style.lineHeight;
      }
      const x = MARGIN.left + indent;
      this.page.drawText(line, { x, y: this.y, size: style.size, font: this.font, color });
      // One font weight is bundled, so headings are emboldened by a hairline second pass.
      if (style.bold)
        this.page.drawText(line, {
          x: x + 0.28,
          y: this.y,
          size: style.size,
          font: this.font,
          color,
        });
      if (options.link) {
        const width = this.width(line, style.size);
        this.annotate(x, this.y - 2, x + width, this.y + style.size, options.link);
      }
    }
  }

  /** Draws a label inline and returns the x offset just after it. */
  inline(raw: string, style: Style, x: number, link?: string): number {
    const text = this.clean(raw);
    const width = this.width(text, style.size);
    this.page.drawText(text, {
      x,
      y: this.y,
      size: style.size,
      font: this.font,
      color: style.color ?? INK,
    });
    if (link) this.annotate(x, this.y - 2, x + width, this.y + style.size, link);
    return x + width;
  }

  /** Reserves one line and returns its baseline, for rows built from several runs. */
  row(lineHeight: number): number {
    this.ensure(lineHeight);
    this.y -= lineHeight;
    return this.y;
  }

  private annotate(x1: number, y1: number, x2: number, y2: number, uri: string): void {
    const annotation = this.pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [x1, y1, x2, y2],
      Border: [0, 0, 0],
      A: { Type: 'Action', S: 'URI', URI: PDFString.of(uri) },
    });
    this.page.node.addAnnot(this.pdf.context.register(annotation));
  }

  /** Page numbers can only be written once the total is known. */
  paginate(): void {
    const total = this.pages.length;
    this.pages.forEach((page, index) => {
      const label = `${index + 1} / ${total}`;
      const size = 8.5;
      page.drawText(label, {
        x: PAGE.width - MARGIN.right - this.width(label, size),
        y: MARGIN.bottom - 22,
        size,
        font: this.font,
        color: MUTED,
      });
    });
    const note = 'Made with Sidenote · tap a time to return to that point in the video';
    this.pages.forEach((page) => {
      page.drawText(this.clean(note), {
        x: MARGIN.left,
        y: MARGIN.bottom - 22,
        size: 8.5,
        font: this.font,
        color: MUTED,
      });
    });
  }
}

const TITLE: Style = { size: 21, lineHeight: 29, bold: true };
const BRAND: Style = { size: 8.5, lineHeight: 13, color: MUTED };
const META: Style = { size: 9.5, lineHeight: 15, color: MUTED };
const BODY: Style = { size: 10.5, lineHeight: 18 };
const STAMP: Style = { size: 9.5, lineHeight: 18, color: LINK };

function writeSource(writer: Writer, source: string | undefined): void {
  if (!source) {
    writer.text('Source: no valid video link', META);
    return;
  }
  writer.row(META.lineHeight);
  const after = writer.inline('Source: ', META, MARGIN.left);
  writer.inline(source, { ...META, color: LINK }, after, source);
}

/** Room left of each subtitle for its timestamp: `1:02:03` at STAMP size fits. */
const GUTTER = 52;

/** Every subtitle beside its linked timestamp, with any translation below it in grey. */
export async function buildSubtitlePdf(
  video: VideoInfo,
  entries: SubtitleEntry[],
  options: PdfOptions,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(options.font, { subset: true });
  pdf.setTitle(`${video.title} · Subtitles`);
  pdf.setAuthor(video.author || 'YouTube');
  pdf.setCreator('Sidenote');

  const writer = new Writer(pdf, font);
  writer.text('SIDENOTE · Video subtitles', BRAND);
  writer.gap(6);
  writer.text(video.title, TITLE);
  writer.gap(8);
  writer.text(`Author: ${video.author || 'YouTube'}`, META);
  writeSource(writer, sourceUrl({ video }));
  writer.rule();
  for (const entry of entries) {
    writer.gap(4);
    writer.row(BODY.lineHeight);
    writer.inline(formatTime(entry.start), STAMP, MARGIN.left, sourceUrl({ video }, entry.start));
    entry.lines.forEach((line, index) =>
      writer.text(line, index ? { ...BODY, color: MUTED } : BODY, {
        indent: GUTTER,
        onRow: index === 0,
      }),
    );
  }
  writer.paginate();
  return pdf.save();
}
