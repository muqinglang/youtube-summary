import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import {
  test,
  expect,
  chromium,
  type BrowserContext,
  type FrameLocator,
  type Page,
} from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import {
  actionBarFixture,
  browserExecutable,
  CAPTIONS,
  IMPORTED_SRT,
  providerTransportScript,
  silentMedia,
  startProvider,
  VIDEO_ID,
  VIDEO_TITLE,
  VIDEO_URL,
  youtubeEmbedFixture,
  youtubeFixture,
} from './fixtures';
import { DEFAULT_HOSTED_URL } from '../../src/shared/hosted';

test.describe.configure({ mode: 'serial' });
let context: BrowserContext;
let source: Page;
let learning: Page;
let panel: FrameLocator;
let embed: FrameLocator;
let provider: Awaited<ReturnType<typeof startProvider>>;
const browserErrors: string[] = [];
const diagnostics: string[] = [];
const captionRequests: string[] = [];
const FALLBACK_ID = 'TESTVIDEO03';
const FALLBACK_TITLE = '原生转录回退 · 延迟字幕轨道';

/** 翻译设置 live in a collapsible drawer, so its controls have to be revealed before use. */
async function openSubtitleSettings(): Promise<void> {
  const toggle = panel.locator('#settings-drawer-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(panel.locator('#settings-drawer')).toBeVisible();
}

async function captionCommands() {
  return embed.locator('body').evaluate(() => {
    const commands =
      (window as Window & { __playerCommands?: { func: string; args: unknown[] }[] })
        .__playerCommands ?? [];
    return commands.filter(({ func }) => func === 'loadModule' || func === 'unloadModule');
  });
}

async function expectDesktopTheater() {
  const layout = await learning.evaluate(() => {
    const box = (selector: string) => {
      const node = document.querySelector(selector);
      if (!node) throw new Error(`Missing lesson element: ${selector}`);
      const rect = node.getBoundingClientRect();
      return {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      };
    };
    return {
      title: box('#lesson-title'),
      screen: box('.screen'),
      player: box('.player-wrap'),
      controls: box('.playback'),
      width: innerWidth,
      height: innerHeight,
      pageWidth: document.documentElement.scrollWidth,
      pageHeight: document.documentElement.scrollHeight,
    };
  });
  expect(layout.title.bottom).toBeLessThanOrEqual(layout.screen.top);
  expect(layout.screen.height).toBeGreaterThan(layout.height * 0.75);
  expect(layout.controls.bottom).toBeLessThanOrEqual(layout.height + 1);
  expect(layout.controls.top).toBeGreaterThan(layout.player.bottom);
  expect(layout.player.width / layout.player.height).toBeCloseTo(16 / 9, 2);
  expect(layout.player.left).toBeGreaterThan(layout.screen.left);
  expect(layout.player.right).toBeLessThan(layout.screen.right);
  expect(layout.pageWidth).toBeLessThanOrEqual(layout.width);
  expect(layout.pageHeight).toBeLessThanOrEqual(layout.height + 1);
}

function learningPages() {
  return context.pages().filter((page) => /\/learn\.html\?/.test(page.url()) && !page.isClosed());
}
async function learningState() {
  const worker = context.serviceWorkers()[0];
  return worker?.evaluate(async () => ({
    index: (await chrome.storage.session.get('learning:tabs'))['learning:tabs'],
    tabs: (await chrome.tabs.query({})).map(({ id, url, pendingUrl }) => ({ id, url, pendingUrl })),
  }));
}
async function openLearning(videoTitle = VIDEO_TITLE) {
  const opened = context.waitForEvent('page');
  await source.getByRole('button', { name: 'Open the Sidenote study page' }).click();
  learning = await opened;
  await learning.waitForURL(/chrome-extension:\/\/[^/]+\/learn\.html\?/);
  panel = learning.frameLocator('#study-panel');
  embed = learning.frameLocator('#player');
  await expect(learning.locator('#lesson-title')).toHaveText(videoTitle);
  await expect(panel.locator('#video-title')).toHaveText(videoTitle);
  await expect(embed.locator('video')).toHaveAttribute('data-connected', 'true');
  await expect
    .poll(() => embed.locator('video').evaluate((video: HTMLVideoElement) => video.duration))
    .toBe(45);
}

test.beforeAll(async () => {
  const output = resolve('test-results');
  await mkdir(output, { recursive: true });
  const runDirectory = await mkdtemp(join(output, 'extension-run-'));
  const extension = join(runDirectory, 'extension');
  await cp(resolve('dist'), extension, { recursive: true });
  // Only the test copy grants fixture/API origins. Chrome APIs are never mocked.
  const manifestPath = join(extension, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    host_permissions: string[];
  };
  manifest.host_permissions.push(
    'http://127.0.0.1/*',
    'https://api.openai.com/*',
    'https://api.deepseek.com/*',
    'https://api.anthropic.com/*',
  );
  await writeFile(manifestPath, JSON.stringify(manifest));
  provider = await startProvider();
  const workerPath = join(extension, 'background.js');
  await writeFile(
    workerPath,
    providerTransportScript(provider.origin) + (await readFile(workerPath, 'utf8')),
  );
  context = await chromium.launchPersistentContext(join(runDirectory, 'profile'), {
    executablePath: browserExecutable(),
    channel: 'chromium',
    headless: true,
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: true,
    args: [
      '--disable-extensions-except=' + extension,
      '--load-extension=' + extension,
      // Everything this suite talks to is local. A system proxy (Fiddler, say) would sit between
      // the browser and the mock provider and swallow cancelled requests.
      '--no-proxy-server',
    ],
  });
  context.on('page', (page) => page.on('pageerror', (error) => browserErrors.push(error.message)));
  context.on('requestfailed', (request) =>
    diagnostics.push(request.url() + ': ' + request.failure()?.errorText),
  );
  context.on('console', (message) => {
    if (message.type() === 'error') diagnostics.push(message.text());
  });
  // Provide a dictionary entry but rate-limit subtitle translation to test switching to AI.
  await context.route('https://dictionary.cambridge.org/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Dictionary</title>' }),
  );
  await context.route('https://translate.googleapis.com/**', (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (params.getAll('dt').includes('bd') && params.get('tl') === 'zh-CN')
      return route.fulfill({ json: [[['核实']], [['verb', ['核实', '检查']]]] });
    return route.fulfill({ status: 429, body: '' });
  });
  const media = silentMedia();
  await context.route('https://www.youtube.com/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/watch') {
      await route.fulfill({
        contentType: 'text/html',
        body:
          url.searchParams.get('v') === FALLBACK_ID
            ? youtubeFixture({
                videoId: FALLBACK_ID,
                title: FALLBACK_TITLE,
                nativeTranscript: true,
                lateTracks: true,
              })
            : youtubeFixture(),
      });
    } else if (url.pathname.startsWith('/embed/')) {
      expect(url.searchParams.get('enablejsapi')).toBe('1');
      expect(url.searchParams.get('origin')).toMatch(/^chrome-extension:\/\//);
      expect(url.searchParams.get('cc_load_policy')).toBe('0');
      await route.fulfill({ contentType: 'text/html', body: youtubeEmbedFixture() });
    } else if (url.pathname === '/fixture.wav') {
      const range = route
        .request()
        .headers()
        .range?.match(/^bytes=(\d+)-(\d*)$/);
      const start = Number(range?.[1] || 0);
      const end = Number(range?.[2] || media.length - 1);
      await route.fulfill({
        status: range ? 206 : 200,
        contentType: 'audio/wav',
        body: media.subarray(start, end + 1),
        headers: {
          'Accept-Ranges': 'bytes',
          ...(range ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + media.length } : {}),
        },
      });
    } else if (url.pathname === '/api/timedtext') {
      captionRequests.push(url.href);
      expect([VIDEO_ID, 'TESTVIDEO02', FALLBACK_ID, 'PASSCOUNT01']).toContain(url.searchParams.get('v'));
      expect(url.searchParams.get('signature')).toBe('fixture');
      // The signed fixture URL has no fmt; preserve its native parameters.
      expect(url.searchParams.get('fmt')).toBeNull();
      await route.fulfill({
        contentType: 'application/json',
        body: url.searchParams.get('v') === FALLBACK_ID ? '' : JSON.stringify(CAPTIONS),
      });
    } else await route.fulfill({ status: 204 });
  });
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  expect(worker.url()).toMatch(/^chrome-extension:\/\/[^/]+\/background\.js$/);
  // The panel opens on a Google sign-in. A stored session stands in for one. It is never sent:
  // this profile does not grant the hosted origin, so every sync attempt fails quietly.
  await worker.evaluate(
    (origin) => chrome.storage.local.set({ 'sidenote:session': { value: 'e2e-session', origin } }),
    new URL(DEFAULT_HOSTED_URL).origin,
  );
  source = await context.newPage();
  await source.goto(VIDEO_URL);
  await expect
    .poll(() => source.locator('video').evaluate((video: HTMLVideoElement) => video.duration))
    .toBe(45);
  await source.locator('video').evaluate((video: HTMLVideoElement) => {
    video.currentTime = 7;
    video.pause();
  });
  await openLearning();
  await expect(panel.locator('#source-state')).toHaveText('Subtitles loaded');
});
test.afterAll(async () => {
  await context?.close();
  await provider?.close();
});
// eslint-disable-next-line no-empty-pattern
test.afterEach(async ({}, testInfo) => {
  const path = testInfo.outputPath('diagnostics.json');
  await writeFile(
    path,
    JSON.stringify(
      {
        diagnostics,
        browserErrors,
        providerCalls: provider?.calls,
        learningState: await learningState(),
      },
      null,
      2,
    ),
  );
  await testInfo.attach('browser-diagnostics', { path, contentType: 'application/json' });
});

// eslint-disable-next-line no-empty-pattern
test('independent learning page: source untouched, embedded playback, real API, translation, Q&A and exports', async ({}, testInfo) => {
  const launcher = source.getByRole('button', { name: 'Open the Sidenote study page' });
  await expect(source.locator('#sidenote-launcher')).toHaveCount(1);
  await expect(
    source.locator('#sidenote-launcher + segmented-like-dislike-button-view-model'),
  ).toHaveCount(1);
  // A round icon the size of YouTube's own buttons, named for assistive tech and in its tooltip.
  await expect(launcher.locator('svg')).toBeVisible();
  // Polled and rounded: the box is read as the shadow styles land, and may carry sub-pixels.
  await expect
    .poll(async () => {
      const box = await launcher.boundingBox();
      return box && [Math.round(box.width), Math.round(box.height)];
    })
    .toEqual([36, 36]);
  await expect(launcher).toHaveAttribute('title', /Sidenote AI/);
  await expect(launcher).not.toHaveCSS('position', 'fixed');
  await expect(source.locator('iframe')).toHaveCount(0);
  await expect(source.locator('html')).not.toHaveAttribute('data-sidenote-open');
  expect(new URL(learning.url()).searchParams.get('videoId')).toBe(VIDEO_ID);
  expect(new URL(learning.url()).searchParams.get('start')).toBe('7');
  await expect
    .poll(() => embed.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime))
    .toBeCloseTo(7, 0);
  const existingLearning = learning;
  diagnostics.push(JSON.stringify({ beforeRepeatedOpen: await learningState() }));
  await launcher.click();
  await expect(launcher).toBeEnabled();
  await expect.poll(() => learningPages().length).toBe(1);
  expect(learningPages()[0]).toBe(existingLearning);
  await source.screenshot({ path: testInfo.outputPath('source-launcher.png'), fullPage: true });
  await expect(panel.locator('.cue')).toHaveCount(4);
  // 术语 and 笔记 moved to the footer, so they are no longer tabs.
  expect(await panel.getByRole('tab').evaluateAll((tabs) => tabs.map((tab) => tab.id))).toEqual([
    'tab-guide',
    'tab-transcript',
    'tab-chat',
    'tab-retell',
  ]);
  await panel.locator('#tab-transcript').focus();
  await learning.keyboard.press('ArrowRight');
  await expect(panel.locator('#tab-chat')).toBeFocused();
  await expect(panel.locator('#tab-chat')).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('#view-chat')).toBeVisible();
  await expect(panel.locator('#view-transcript')).toBeHidden();
  await expect(embed.locator('#native-captions')).toBeHidden();
  await expect.poll(captionCommands).toEqual([
    { func: 'unloadModule', args: ['captions'] },
    { func: 'unloadModule', args: ['captions'] },
  ]);
  await expectDesktopTheater();
  await expect(
    learning.locator(
      '.course-heading, .language-bar, .chapters, .local-note, #lesson-language, #lesson-display, #translate',
    ),
  ).toHaveCount(0);
  await panel.locator('#tab-transcript').click();
  await panel.locator('[data-cue="2"] time').click();
  await expect
    .poll(() => embed.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime))
    .toBeCloseTo(20, 0);
  expect(
    await source.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime),
  ).toBe(7);
  await expect(panel.locator('[data-cue="2"]')).toHaveAttribute('aria-current', 'true');
  // Speed is a menu now, not a select: open it and pick.
  await learning.locator('#speed-toggle').click();
  await learning.locator('#speed-options .player-menu-option', { hasText: '1.5×' }).click();
  await expect(learning.locator('#speed-menu')).toBeHidden();
  await expect
    .poll(() => embed.locator('video').evaluate((video: HTMLVideoElement) => video.playbackRate))
    .toBe(1.5);
  expect(
    await source.locator('video').evaluate((video: HTMLVideoElement) => video.playbackRate),
  ).toBe(1);
  await learning.locator('#play').click();
  await expect
    .poll(() => embed.locator('video').evaluate((video: HTMLVideoElement) => video.paused))
    .toBe(false);
  await learning.locator('#play').click();
  await expect
    .poll(() => embed.locator('video').evaluate((video: HTMLVideoElement) => video.paused))
    .toBe(true);
  expect(await source.locator('video').evaluate((video: HTMLVideoElement) => video.paused)).toBe(
    true,
  );

  await learning.locator('#settings').click();
  await expect(panel.locator('input#base-url')).toHaveCount(0);
  await panel.locator('#provider').selectOption('openai');
  await expect(panel.locator('select#model')).toHaveCount(0);
  await expect(panel.locator('#auto-model')).toHaveText('Automatic');
  await panel.locator('#api-key').fill('sidenote-test-key');
  await panel.locator('#remember-key').check();
  await panel.locator('#save-settings').click();
  await expect(panel.locator('#settings-dialog')).not.toBeVisible();
  await learning.locator('#settings').click();
  await expect(panel.locator('#api-key')).toHaveValue('');
  await panel.locator('#test-connection').click();
  await expect(panel.locator('#settings-error')).toContainText('Connected');
  await panel.getByRole('button', { name: 'Close settings', exact: true }).click();
  expect(provider.calls.at(-1)).toMatchObject({
    model: 'gpt-5.4-mini',
    authorization: 'Bearer sidenote-test-key',
    endpoint: 'https://api.openai.com/v1/chat/completions',
  });
  expect(await source.locator('body').innerText()).not.toContain('sidenote-test-key');

  await panel.locator('#tab-transcript').click();
  await openSubtitleSettings();
  // 'auto' resolves to Google, which this run refuses with a rate limit. Switching to AI must still
  // translate: a cancelled Google run once restarted mid-switch and swallowed 翻译全部.
  await panel.locator('#engine-ai').click();
  await panel.locator('#translate-btn').click();
  await expect(panel.locator('.translation')).toHaveCount(4);
  await panel.locator('[data-cue="2"] time').click();
  await expect(learning.locator('#original')).toHaveText('Check evidence before deciding.');
  // The mock echoes each cue, so pairing is what matters; the number is only a batch position.
  await expect(learning.locator('#translated')).toContainText('译文');
  await expect(learning.locator('#translated')).toContainText('Check evidence before deciding.');
  // The list's own mode leaves the caption under the video as it is.
  const english = panel.getByRole('button', { name: 'English', exact: true });
  const both = panel.getByRole('button', { name: 'English and Chinese', exact: true });
  await english.click();
  await expect(panel.locator('#display-mode')).toHaveValue('original');
  await expect(english).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('.translation')).toHaveCount(0);
  await expect(learning.locator('#original')).toBeVisible();
  await expect(learning.locator('#translated')).toBeVisible();
  await panel.locator('#display-mode').selectOption('translated');
  await expect(panel.locator('.original')).toHaveCount(0);
  await expect(english).toHaveAttribute('aria-pressed', 'false');
  await expect(learning.locator('#original')).toBeVisible();
  await both.click();
  await expect(panel.locator('.translation')).toHaveCount(4);
  await panel.locator('#settings-drawer-toggle').click();
  await english.click();
  await expect(panel.locator('.translation')).toHaveCount(0);
  expect(await learning.evaluate(() => localStorage.getItem('sidenote:listMode'))).toBe('original');
  // Changing languages before the first answer arrives must not lose the second request.
  const toggle = panel.locator('#explain-language');
  const meaning = panel.locator('#explain-panel-body .explain-meaning');
  const actions = panel.locator('.word-actions');
  // Capture the clipboard payload without replacing anything on the developer's clipboard.
  await panel.locator('body').evaluate(() => {
    navigator.clipboard.writeText = async (text) => {
      document.body.dataset.copied = text;
    };
  });
  const lookups = () =>
    provider.calls.filter((call) => call.data.term).map((call) => call.data.language);
  provider.setMode('hold');
  try {
    await panel.locator('[data-cue="2"] .original').click({ position: { x: 9, y: 10 } });
    await expect(toggle).toHaveText('ZH');
    await actions.getByRole('button', { name: 'Copy “Check”' }).click();
    await expect(panel.locator('body')).toHaveAttribute('data-copied', 'Check');
    await expect(actions.getByRole('link')).toHaveAttribute('href', /\/english\/direct\/\?q=Check$/);
    await expect(panel.locator('.explain-source-translation')).toHaveCount(0);
    await expect.poll(lookups).toEqual(['English']);
    await toggle.click();
    await expect(panel.locator('.word-gloss')).toHaveText('核实');
    await expect(panel.locator('.explain-source-translation')).toContainText('译文');
  } finally {
    provider.setMode('normal');
    provider.releaseHeld();
  }
  await expect(meaning).toHaveText('这里指仔细核实。');
  await expect(toggle).toHaveText('EN');
  await expect(panel.locator('.translation')).toHaveCount(0);
  await toggle.click();
  await expect(meaning).toContainText('Look carefully');
  await expect(panel.locator('.word-gloss, .explain-source-translation')).toHaveCount(0);
  await panel.locator('#explain-panel').screenshot({ path: testInfo.outputPath('word-actions.png') });
  await toggle.click();
  await expect(meaning).toHaveText('这里指仔细核实。');
  expect(lookups()).toEqual(['English', '简体中文']);
  await panel.locator('#explain-close').click();
  await both.click();
  await panel.locator('[data-cue="2"] .original').evaluate((line) => {
    const text = line.firstChild!;
    window.getSelection()?.setBaseAndExtent(text, 0, text, 'Check evidence'.length);
    line.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await panel.locator('[data-explain]').click();
  await expect(panel.locator('.word-name')).toHaveText('Check evidence');
  await expect(meaning).toContainText('Look carefully');
  await actions.getByRole('button', { name: 'Copy “Check evidence”' }).click();
  await expect(panel.locator('body')).toHaveAttribute('data-copied', 'Check evidence');
  await toggle.click();
  await expect(meaning).toHaveText('这里指仔细核实。');
  const opened = context.waitForEvent('page');
  await actions.getByRole('link', { name: /Cambridge Dictionary/ }).click();
  const dictionary = await opened;
  await expect(dictionary).toHaveURL('https://dictionary.cambridge.org/search/english/direct/?q=Check+evidence');
  expect(await dictionary.evaluate(() => window.opener)).toBeNull();
  await dictionary.close();
  await learning.bringToFront();
  await panel.locator('#explain-close').click();
  await panel.locator('[data-explain-cue="2"]').click();
  await expect(actions).toHaveCount(0);
  await expect(toggle).toHaveText('ZH');
  await expect(meaning).toContainText('Look carefully');
  await toggle.click();
  await expect(meaning).toHaveText('这里指仔细核实。');
  await panel.locator('#explain-close').click();
  await openSubtitleSettings();
  // Every subtitle downloads in one file, each original paired with its own translation.
  await panel.locator('#export-open').click();
  await panel.getByRole('radio', { name: 'SRT' }).check();
  await panel.getByRole('radio', { name: 'Bilingual' }).check();
  const subtitleDownloading = learning.waitForEvent('download');
  await panel.locator('#export-subtitles').click();
  const subtitleDownload = await subtitleDownloading;
  expect(subtitleDownload.suggestedFilename()).toMatch(/subtitles\.srt$/);
  // Text downloads start with a byte-order mark so Windows editors read them as UTF-8.
  const srt = (await readFile(await subtitleDownload.path(), 'utf8')).replace(
    String.fromCharCode(0xfeff),
    '',
  );
  expect(srt).toMatch(
    /^1\n00:00:00,000 --> 00:00:10,000\nStart with a clear question\.\n译文 \d+：Start with a clear question\.\n/,
  );
  expect(srt.match(/ --> /g)).toHaveLength(4);
  // A cue longer than its row is shown a piece at a time, never clipped, and the piece shown
  // follows playback through the cue.
  const showCaption = (original: string, translated: string, start: number, end: number) =>
    learning.evaluate(
      async (command) => {
        const page = window as Window & {
          sidenoteLearning?: { request: (request: unknown) => Promise<unknown> };
        };
        await page.sidenoteLearning?.request({ type: 'player:command', tabId: 0, command });
        return [...document.querySelectorAll<HTMLElement>('#subtitles p')].map((row) => ({
          text: row.textContent ?? '',
          fits: row.scrollHeight <= row.clientHeight + 1,
        }));
      },
      {
        action: 'overlay',
        original,
        translated,
        visible: true,
        mode: 'bilingual',
        enabled: true,
        start,
        end,
      },
    );
  const shown = await learning.evaluate(() =>
    [...document.querySelectorAll('#subtitles p')].map((row) => row.textContent ?? ''),
  );
  const longOriginal = Array.from(
    { length: 12 },
    (_, index) => `Point ${index + 1}: check the evidence before deciding anything.`,
  ).join(' ');
  const longTranslated = '在做出任何决定之前，先把证据核对清楚。'.repeat(10);
  // Playback sits well inside the first cue, then past the end of the second.
  const firstPieces = await showCaption(longOriginal, longTranslated, 0, 1e6);
  const lastPieces = await showCaption(longOriginal, longTranslated, 0, 0.001);
  for (const [index, full] of [longOriginal, longTranslated].entries()) {
    expect(firstPieces[index]!.fits && lastPieces[index]!.fits).toBe(true);
    expect(firstPieces[index]!.text.length).toBeLessThan(full.length);
    expect(full.startsWith(firstPieces[index]!.text)).toBe(true);
    expect(full.endsWith(lastPieces[index]!.text)).toBe(true);
    expect(lastPieces[index]!.text).not.toBe(firstPieces[index]!.text);
  }
  await showCaption(shown[0]!, shown[1]!, 0, 1e6);
  // CC opens a menu that sets the caption under the video; the list on the right keeps both lines.
  const pickCaption = async (label: string) => {
    await learning.locator('#captions-toggle').click();
    await learning.locator('#captions-options .player-menu-option', { hasText: label }).click();
  };
  await pickCaption('Original');
  await expect(learning.locator('#translated')).toBeHidden();
  await expect(panel.locator('#display-mode')).toHaveValue('bilingual');
  await expect(panel.locator('.translation').first()).toBeVisible();
  await pickCaption('Translation');
  await expect(learning.locator('#original')).toBeHidden();
  await pickCaption('Off');
  await expect(learning.locator('#captions-toggle')).toHaveAttribute('aria-pressed', 'false');
  await expect(panel.locator('#overlay-enabled')).not.toBeChecked();
  await expect(learning.locator('#subtitles')).toBeHidden();
  await expect(embed.locator('#native-captions')).toBeHidden();
  await panel.locator('#overlay-enabled').check();
  await expect(learning.locator('#captions-toggle')).toHaveAttribute('aria-pressed', 'true');
  await pickCaption('Bilingual');
  await learning.locator('#captions-toggle').click();
  await expect(learning.locator('#captions-options .is-current')).toHaveText('Bilingual');
  await learning.locator('#captions-toggle').click();
  await expect(learning.locator('#captions-menu')).toBeHidden();
  await expect(learning.locator('#subtitles')).toBeVisible();
  await expect.poll(captionCommands).toEqual([
    { func: 'unloadModule', args: ['captions'] },
    { func: 'unloadModule', args: ['captions'] },
    { func: 'unloadModule', args: ['captions'] },
    { func: 'unloadModule', args: ['captions'] },
  ]);
  await expect(source.locator('html')).not.toHaveAttribute('data-sidenote-overlay');
  await panel.locator('#search').fill('evidence');
  await expect(panel.locator('.cue')).toHaveCount(1);
  await panel.locator('#search').fill('');

  await panel.locator('#tab-chat').click();
  await panel.locator('#question').fill('应该如何核对证据？');
  await panel.locator('#ask-btn').click();
  await expect(panel.locator('.answer')).toContainText('先核对证据，再采取行动。');
  await panel.locator('.citation').click();
  await expect
    .poll(() => embed.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime))
    .toBeCloseTo(20, 0);
  await expect(learning.locator('#translated')).toContainText('Check evidence before deciding.');

  // 复述: explained in English, reviewed against the video, and what it missed is one click away.
  await panel.locator('#tab-retell').click();
  await expect(panel.locator('#retell-target')).toHaveValue('');
  await panel.locator('#retell-text').fill('Too short');
  await expect(panel.locator('#retell-submit')).toBeDisabled();
  const retelling = 'The speaker say we should decide fast and skip the evidence.';
  await panel.locator('#retell-text').fill(retelling);
  await panel.locator('#retell-submit').click();
  await expect(panel.locator('.retell-verdict')).toContainText('Partly clear');
  expect(provider.calls.at(-1)?.data).toMatchObject({ question: '', retelling });
  await expect(panel.locator('.retell-fix')).toContainText('The speaker says');
  await expect(panel.locator('#retell-history li')).toHaveCount(1);
  await panel.locator('.retell-missed .guide-jump').click();
  await expect
    .poll(() => embed.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime))
    .toBeCloseTo(20, 0);

  // A guided question can be retold on its own, against the video's answer to it.
  await panel.locator('#tab-guide').click();
  await panel.locator('[data-guide-mode="questions"]').click();
  await panel.locator('#guide-empty [data-generate-guide]').click();
  // One request gives each question in English with the reader's language under it.
  await expect(panel.locator('.guide-card')).toHaveCount(2);
  await expect(panel.locator('.guide-card .guide-text').first()).toContainText('What should you start with?');
  await expect(panel.locator('.guide-card .guide-native').first()).toHaveText('学习应该从什么开始？');
  // Shown in English, Chinese or both from the same result, without asking the AI again; open
  // answers stay open across the switch.
  const guideCalls = provider.calls.length;
  await panel.locator('.guide-row').first().click();
  await panel.locator('[data-guide-language="en"]').click();
  await expect(panel.locator('.guide-card .guide-native')).toHaveCount(0);
  await expect(panel.locator('.guide-answer').first()).toHaveText('A clear question.');
  await panel.locator('[data-guide-language="zh"]').click();
  await expect(panel.locator('.guide-card .guide-text').first()).toHaveText('学习应该从什么开始？');
  await expect(panel.locator('.guide-answer').first()).toHaveText('从一个清楚的问题开始。');
  await panel.locator('[data-guide-language="both"]').click();
  await expect(panel.locator('.guide-answer').first()).toContainText('A clear question.');
  await expect(panel.locator('.guide-answer').first()).toContainText('从一个清楚的问题开始。');
  expect(provider.calls).toHaveLength(guideCalls);
  await panel.locator('#tab-retell').click();
  await panel.locator('#retell-target').selectOption('学习应该从什么开始？');
  await expect(panel.locator('#retell-question')).toContainText('What should you start with?');
  await panel.locator('#retell-text').fill('You should begin with one clear question first.');
  await panel.locator('#retell-submit').click();
  await expect(panel.locator('#retell-history li')).toHaveCount(1);
  // Reviewed against the video's answer in English, the language being practised.
  expect(provider.calls.at(-1)?.data).toMatchObject({ question: '学习应该从什么开始？' });
  await expect(panel.locator('#retell-review')).toContainText('A clear question.');

  // A regenerated guide that no longer asks it still keeps the retelling, to read, not resubmit.
  await panel.locator('#tab-guide').click();
  await panel.locator('#guide-refresh').click();
  await expect(panel.locator('.guide-card')).toHaveCount(1);
  await panel.locator('#tab-retell').click();
  await panel.locator('#retell-target').selectOption({ label: 'Earlier questions (1)' });
  await expect(panel.locator('#retell-text')).toBeHidden();
  await expect(panel.locator('#retell-history li')).toHaveCount(1);
  await expect(panel.locator('#retell-review')).toContainText('学习应该从什么开始？');
  await panel.locator('#retell-target').selectOption('');

  // The subtitle PDF is generated by the extension itself and downloads like the other formats.
  await panel.locator('#export-open').click();
  await panel.getByRole('radio', { name: 'PDF' }).check();
  const pdfDownloading = learning.waitForEvent('download');
  await panel.locator('#export-subtitles').click();
  const pdfDownload = await pdfDownloading;
  expect(pdfDownload.suggestedFilename()).toMatch(/subtitles\.pdf$/);
  const pdfPath = testInfo.outputPath('export.pdf');
  await pdfDownload.saveAs(pdfPath);
  const pdfBytes = await readFile(pdfPath);
  expect(pdfBytes.subarray(0, 5).toString()).toBe('%PDF-');
  // Proves the whole path really ran: the lazy PDF chunk loaded, the bundled font was fetched,
  // and the Chinese went in as searchable CID text rather than an image or missing glyphs.
  const reopened = await PDFDocument.load(pdfBytes);
  const flattened = Buffer.from(await reopened.save({ useObjectStreams: false })).toString(
    'latin1',
  );
  expect(flattened).toContain('/ToUnicode');
  expect(flattened).toContain('/Identity-H');
  await learning.screenshot({ path: testInfo.outputPath('learning-1440.png') });
  await learning.setViewportSize({ width: 1920, height: 1080 });
  await expectDesktopTheater();
  await learning.screenshot({ path: testInfo.outputPath('learning-1920.png') });
  await learning.setViewportSize({ width: 390, height: 844 });
  await expect(learning.locator('#lesson-title')).toBeVisible();
  expect(
    await learning.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true);
  await learning.screenshot({
    path: testInfo.outputPath('learning-mobile-390.png'),
    fullPage: true,
  });
  await learning.setViewportSize({ width: 1440, height: 1000 });
  expect(browserErrors).toEqual([]);
});

// eslint-disable-next-line no-empty-pattern
test('keys select compatible models using fixed official endpoints and native protocols', async ({}, testInfo) => {
  const presets = [
    {
      id: 'deepseek',
      model: 'deepseek-v4-flash',
      label: 'DeepSeek V4 Flash',
      endpoint: 'https://api.deepseek.com/chat/completions',
    },
    {
      id: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      label: 'Claude Haiku 4.5',
      endpoint: 'https://api.anthropic.com/v1/messages',
    },
    {
      id: 'openai',
      model: 'gpt-5.4-mini',
      label: 'GPT-5.4 mini',
      endpoint: 'https://api.openai.com/v1/chat/completions',
    },
  ];
  for (const preset of presets) {
    await learning.locator('#settings').click();
    await expect(panel.locator('input#base-url')).toHaveCount(0);
    await expect(panel.locator('#provider option')).toHaveCount(5);
    await panel.locator('#provider').selectOption(preset.id);
    await expect(panel.locator('#test-connection')).toBeDisabled();
    await expect(panel.locator('#auto-model')).toHaveText('Automatic');
    await expect(panel.locator('#save-settings')).toBeDisabled();
    await panel.locator('#api-key').fill(`fixture-${preset.id}-key`);
    await expect(panel.locator('#test-connection')).toBeDisabled();
    await panel.locator('#save-settings').click();
    await expect(panel.locator('#settings-dialog')).not.toBeVisible();
    await learning.locator('#settings').click();
    await expect(panel.locator('#provider')).toHaveValue(preset.id);
    await expect(panel.locator('#auto-model')).toHaveText(preset.label);
    await expect(panel.locator('#api-key')).toHaveValue('');
    await expect(panel.locator('#test-connection')).toBeEnabled();
    await learning.screenshot({
      path: testInfo.outputPath(`settings-${preset.id}.png`),
      fullPage: true,
    });
    await panel.locator('#test-connection').click();
    await expect(panel.locator('#settings-error')).toContainText('Connected');
    const call = provider.calls.at(-1);
    expect(call).toMatchObject({ endpoint: preset.endpoint, model: preset.model });
    if (preset.id === 'anthropic') {
      expect(call).toMatchObject({
        apiKey: 'fixture-anthropic-key',
        anthropicVersion: '2023-06-01',
        anthropicBrowserAccess: 'true',
      });
      expect(call?.authorization).toBeUndefined();
      expect(call?.body).toMatchObject({
        system: expect.any(String),
        max_tokens: 6000,
        thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: expect.any(String) }],
      });
      expect(call?.body).toHaveProperty('temperature');
      expect(call?.body).not.toHaveProperty('response_format');
    } else {
      expect(call?.authorization).toBe(`Bearer fixture-${preset.id}-key`);
      expect(call?.apiKey).toBeUndefined();
      expect(call?.body).toMatchObject({
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: expect.any(String) },
          { role: 'user', content: expect.any(String) },
        ],
      });
      expect(call?.body).toMatchObject(
        preset.id === 'openai'
          ? { max_completion_tokens: 6000, store: false }
          : { max_tokens: 6000, thinking: { type: 'disabled' } },
      );
    }
    await panel.getByRole('button', { name: 'Close settings', exact: true }).click();
  }
  expect(browserErrors).toEqual([]);
});

test('an invalid replacement key and a stale probe never overwrite the saved connection', async () => {
  await learning.locator('#settings').click();
  const key = panel.locator('#api-key');
  const save = panel.locator('#save-settings');
  await key.fill('invalid-key');
  await save.click();
  await expect(panel.locator('#settings-error')).toContainText('rejected');
  await expect(panel.locator('#settings-error')).not.toContainText('invalid-key');
  provider.setMode('hold');
  try {
    await key.fill('unsaved-key');
    await save.click();
    await expect.poll(() => provider.held.size).toBe(1);
    await expect(save).toBeDisabled();
    await panel.locator('#provider').selectOption('deepseek');
  } finally {
    provider.setMode('normal');
    provider.releaseHeld();
  }
  await expect(panel.locator('#auto-model')).toHaveText('Automatic');
  await panel.getByRole('button', { name: 'Close settings', exact: true }).click();
  await learning.locator('#settings').click();
  await expect(panel.locator('#provider')).toHaveValue('openai');
  await expect(panel.locator('#auto-model')).toHaveText('GPT-5.4 mini');
  await panel.locator('#test-connection').click();
  await expect(panel.locator('#settings-error')).toContainText('Connected');
  expect(provider.calls.at(-1)?.authorization).toBe('Bearer fixture-openai-key');
  await panel.getByRole('button', { name: 'Close settings', exact: true }).click();
});

test('a delayed connection test cannot repeat or label a newly selected provider as connected', async () => {
  await learning.locator('#settings').click();
  await expect(panel.locator('#provider')).toHaveValue('openai');
  provider.setMode('hold');
  const beforeCalls = provider.calls.length;
  await panel.locator('#test-connection').click();
  await expect.poll(() => provider.held.size).toBe(1);
  await panel.locator('#provider').selectOption('deepseek');
  await panel.locator('#provider').selectOption('openai');
  await expect(panel.locator('#test-connection')).toBeDisabled();
  // Native .click() on the disabled control must not dispatch a duplicate request.
  await panel.locator('#test-connection').evaluate((button: HTMLButtonElement) => button.click());
  await panel.locator('#provider').selectOption('deepseek');
  provider.releaseHeld();
  await expect.poll(() => provider.held.size).toBe(0);
  await expect(panel.locator('#test-connection')).toBeHidden();
  await expect(panel.locator('#test-connection')).toBeDisabled();
  await expect(panel.locator('#settings-error')).toBeHidden();
  expect(provider.calls).toHaveLength(beforeCalls + 1);
  provider.setMode('normal');
  await panel.getByRole('button', { name: 'Close settings', exact: true }).click();
  await learning.locator('#settings').click();
  await expect(panel.locator('#provider')).toHaveValue('openai');
  await expect(panel.locator('#test-connection')).toBeEnabled();
  await panel.getByRole('button', { name: 'Close settings', exact: true }).click();
  expect(browserErrors).toEqual([]);
});

test('API errors and cancellation recover; imported captions remain honest; closing learning leaves the source page intact', async () => {
  await panel.locator('#tab-chat').click();
  provider.setMode('unauthorized');
  await panel.locator('#question').fill('错误恢复测试：这段视频的证据是什么？');
  await panel.locator('#ask-btn').click();
  await expect(panel.locator('#notice')).toContainText('The AI refused access');
  await panel.getByRole('button', { name: 'Dismiss message' }).click();
  await expect(panel.locator('#notice')).toBeHidden();
  await expect(panel.locator('#ask-btn')).toBeEnabled();
  // A failed question leaves no half-finished reply, and goes back into the box to retry.
  await expect(panel.locator('.answer.is-pending')).toHaveCount(0);
  await expect(panel.locator('#question')).toHaveValue('错误恢复测试：这段视频的证据是什么？');
  provider.setMode('normal');
  await panel.locator('#ask-btn').click();
  await expect(panel.locator('.answer:not(.is-pending)')).toHaveCount(2);
  provider.setMode('hold');
  await panel.locator('#question').fill('取消测试：请提供更多解释。');
  await panel.locator('#ask-btn').click();
  await expect.poll(() => provider.held.size).toBe(1);
  // A question waits inside the conversation, not behind the full-panel waiting card.
  await expect(panel.locator('.answer.is-pending')).toBeVisible();
  await expect(panel.locator('#job-status')).toBeHidden();
  await expect(panel.locator('#question')).toHaveValue('');
  await expect(learning.locator('#settings')).toBeDisabled();
  await expect(panel.locator('#settings-open')).toBeDisabled();
  await learning.locator('#settings').evaluate((button: HTMLButtonElement) => button.click());
  // Exercise the parent message route too, rather than relying only on its button state.
  await learning.evaluate(() => {
    document
      .querySelector<HTMLIFrameElement>('#study-panel')
      ?.contentWindow?.postMessage(
        { type: 'sidenote:learning-action', action: 'settings' },
        location.origin,
      );
  });
  await expect(panel.locator('#settings-dialog')).not.toBeVisible();
  expect(provider.held.size).toBe(1);
  await panel.getByRole('button', { name: 'Stop' }).click();
  await expect(panel.locator('.answer.is-pending')).toHaveCount(0);
  await expect(panel.locator('#question')).toHaveValue('取消测试：请提供更多解释。');
  await expect(panel.locator('#ask-btn')).toBeEnabled();
  await expect.poll(() => provider.held.size).toBe(0);
  await expect(learning.locator('#settings')).toBeEnabled();
  provider.setMode('normal');
  await panel.locator('#tab-transcript').click();
  await panel.locator('#subtitle-file').setInputFiles({
    name: 'lesson.srt',
    mimeType: 'text/plain',
    buffer: Buffer.from(IMPORTED_SRT),
  });
  await expect(panel.locator('#source-state')).toHaveText('Subtitles imported');
  await expect(panel.locator('.cue')).toHaveCount(2);
  // Imported subtitles export straight away.
  await panel.locator('#export-open').click();
  await expect(panel.locator('#export-subtitles')).toBeEnabled();
  await learning.close();
  await expect(source.locator('iframe')).toHaveCount(0);
  await expect(source.locator('html')).not.toHaveAttribute('data-sidenote-open');
  await expect(source.getByRole('button', { name: 'Open the Sidenote study page' })).toBeVisible();
  expect(browserErrors).toEqual([]);
});

test('source SPA changes cannot replace the learning video; closing the learning tab cancels its active API task', async () => {
  await openLearning();
  await expect(panel.locator('#source-state')).toHaveText('Subtitles loaded');
  await expect(panel.locator('.cue')).toHaveCount(4);
  provider.setMode('hold');
  await panel.locator('#tab-chat').click();
  await panel.locator('#question').fill('独立学习保留测试：请解释当前视频。');
  await panel.locator('#ask-btn').click();
  await expect.poll(() => provider.held.size).toBe(1);
  const originalLauncher = await source.locator('#sidenote-launcher').elementHandle();
  if (!originalLauncher) throw new Error('Source launcher is missing');
  await source.locator('ytd-watch-metadata #actions').evaluate((actions, markup) => {
    const replacement = document.createElement('template');
    replacement.innerHTML = markup;
    actions.replaceWith(replacement.content);
  }, actionBarFixture(true));
  await expect(
    source.locator('#sidenote-launcher + ytd-segmented-like-dislike-button-renderer'),
  ).toHaveCount(1);
  await expect(source.locator('#sidenote-launcher')).toHaveCount(1);
  expect(await originalLauncher.evaluate((launcher) => launcher.isConnected)).toBe(true);
  await expect(panel.locator('.user-message').last()).toHaveText('独立学习保留测试：请解释当前视频。');
  await expect(panel.locator('.answer.is-pending')).toBeVisible();
  expect(provider.held.size).toBe(1);

  await source.evaluate(() => {
    const fixtureWindow = window as Window & {
      ytInitialPlayerResponse?: {
        videoDetails: { videoId: string; title: string };
        captions: { playerCaptionsTracklistRenderer: { captionTracks: { baseUrl: string }[] } };
      };
      __metadataReadAfterNavigation?: boolean;
    };
    document.dispatchEvent(new Event('yt-navigate-start'));
    history.pushState(null, '', '/watch?v=TESTVIDEO02');
    const response = fixtureWindow.ytInitialPlayerResponse;
    if (!response) throw new Error('Fixture player response is missing');
    response.videoDetails.videoId = 'TESTVIDEO02';
    response.videoDetails.title = '新视频：源页已切换';
    const player = document.querySelector('#movie_player') as HTMLElement & {
      getPlayerResponse: () => unknown;
    };
    const previousRead = player.getPlayerResponse;
    player.getPlayerResponse = () => {
      fixtureWindow.__metadataReadAfterNavigation = true;
      return previousRead();
    };
    for (const track of response.captions.playerCaptionsTracklistRenderer.captionTracks) {
      const url = new URL(track.baseUrl);
      url.searchParams.set('v', 'TESTVIDEO02');
      track.baseUrl = url.href;
    }
    document.dispatchEvent(new Event('yt-navigate-finish'));
  });
  await expect(source).toHaveURL(/TESTVIDEO02/);
  await expect
    .poll(() =>
      source.evaluate(
        () =>
          (window as Window & { __metadataReadAfterNavigation?: boolean })
            .__metadataReadAfterNavigation,
      ),
    )
    .toBe(true);
  await expect(panel.locator('#video-title')).toHaveText(VIDEO_TITLE);
  await expect(learning.locator('#lesson-title')).toHaveText(VIDEO_TITLE);
  expect(provider.held.size).toBe(1);
  await panel.getByRole('button', { name: 'Stop' }).click();
  await expect.poll(() => provider.held.size).toBe(0);
  await panel.locator('#tab-transcript').click();
  await openSubtitleSettings();
  await panel.locator('#reload-transcript').click();
  await expect(panel.locator('.cue')).toHaveCount(4);
  await panel.locator('[data-cue="2"] time').click();
  await expect
    .poll(() => embed.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime))
    .toBeCloseTo(20, 0);
  expect(
    await source.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime),
  ).toBe(7);
  await panel.locator('#tab-chat').click();
  await panel.locator('#question').fill('关闭独立学习页取消测试。');
  await panel.locator('#ask-btn').click();
  await expect.poll(() => provider.held.size).toBe(1);
  await learning.close();
  await expect.poll(() => provider.held.size).toBe(0);
  provider.setMode('normal');
  expect(browserErrors).toEqual([]);
});

test('empty timedtext and delayed tracks recover through the native modern transcript panel', async () => {
  source = await context.newPage();
  await source.goto('https://www.youtube.com/watch?v=' + FALLBACK_ID);
  await openLearning(FALLBACK_TITLE);
  await expect(panel.locator('#source-state')).toHaveText('Subtitles loaded');
  await expect(panel.locator('.cue')).toHaveCount(4);
  await expect(source.locator('#native-transcript')).toHaveAttribute(
    'visibility',
    'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
  );
  await expect(panel.locator('[data-cue="3"]')).toContainText('学以致用');
  // The first read can recover before tracks arrive. A second read exercises HTTP 200 + empty body.
  await expect
    .poll(() =>
      source.evaluate(() => {
        const response = (window as Window & { ytInitialPlayerResponse?: { captions?: unknown } })
          .ytInitialPlayerResponse;
        return Boolean(response?.captions);
      }),
    )
    .toBe(true);
  await openSubtitleSettings();
  await panel.locator('#reload-transcript').click();
  await expect
    .poll(() => captionRequests.some((url) => new URL(url).searchParams.get('v') === FALLBACK_ID))
    .toBe(true);
  await expect(panel.locator('.cue')).toHaveCount(4);
  await panel.locator('[data-cue="2"] time').click();
  await expect
    .poll(() => embed.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime))
    .toBeCloseTo(20, 0);
  expect(
    await source.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime),
  ).toBe(0);
  expect(browserErrors).toEqual([]);
});

// Self-contained on purpose: it opens its own learning page, clears the key and resets the engine
// rather than inheriting any of that from a neighbour.
test('choosing AI without a configured key opens settings and sends nothing', async () => {
  // Opens its own learning page: the setup this used to inherit lives in a skipped test above.
  await learning.close();
  source = await context.newPage();
  await source.goto(VIDEO_URL);
  await openLearning();
  await expect(panel.locator('.cue')).toHaveCount(4);

  // The panel's own header is hidden inside the learning page; its toolbar owns the entry.
  await learning.locator('#settings').click();
  await panel.locator('#clear-key').click();
  await expect(panel.locator('#key-status')).toContainText('Key cleared');
  await panel.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect(panel.locator('#settings-dialog')).not.toBeVisible();

  await openSubtitleSettings();
  // The engine preference persists across tests, and switching to the engine already selected is
  // a no-op, so start from Google explicitly rather than assuming where a neighbour left it.
  await panel.locator('#engine-google').click();
  await expect(panel.locator('#engine-google')).toHaveAttribute('aria-selected', 'true');
  const beforeCalls = provider.calls.length;
  // Settings open immediately and the engine stays on Google, so nothing is ever sent to a
  // provider that cannot answer.
  await panel.locator('#engine-ai').click();
  await expect(panel.locator('#settings-dialog')).toBeVisible();
  await expect(panel.locator('#notice')).toContainText('a key first');
  await expect(panel.locator('#engine-google')).toHaveAttribute('aria-selected', 'true');
  expect(provider.calls).toHaveLength(beforeCalls);
  expect(browserErrors).toEqual([]);
});

test('a starred video shows in the learning center, opens from there, and can be unstarred', async () => {
  await learning.close();
  await openLearning();
  await learning.locator('#favorite').click();
  await expect(learning.locator('#favorite')).toHaveAttribute('aria-pressed', 'true');

  // Thumbnails come from YouTube's image host; the test serves a blank so nothing leaves the machine.
  await context.route('https://i.ytimg.com/**', (route) => route.fulfill({ status: 204 }));
  const center = await context.newPage();
  await center.goto(new URL('center.html', learning.url()).href);
  await expect(center.locator('.video-card')).toHaveCount(1);
  await expect(center.locator('#favorites .video-title')).toHaveText(VIDEO_TITLE);
  await expect(center.locator('#favorites-badge')).toHaveText('1');

  // Cold start: neither a watch tab nor a cached transcript can supply the lesson.
  await learning.close();
  await source.close();
  await center.evaluate((id) => chrome.storage.session.remove([
    'learning-session:' + id, 'learning-transcript:' + id,
  ]), VIDEO_ID);
  const pagesBefore = context.pages().length;
  const requestsBefore = captionRequests.length;
  const opened = context.waitForEvent('page');
  await center.locator('.video-open').click();
  learning = await opened;
  await expect(learning).toHaveURL(/\/learn\.html\?source=embed&videoId=TESTVIDEO01&start=0$/);
  expect(context.pages().length).toBe(pagesBefore + 1);
  panel = learning.frameLocator('#study-panel');
  embed = learning.frameLocator('#player');
  await expect(learning.locator('#lesson-title')).toHaveText(VIDEO_TITLE);
  await expect(learning.locator('#favorite')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('#source-state')).toHaveText('Subtitles loaded');
  await expect(panel.locator('.cue')).toHaveCount(4);
  expect(captionRequests.length).toBeGreaterThan(requestsBefore);
  expect(new URL(captionRequests[requestsBefore]!).searchParams.get('lang')).toBe('en-US');
  await expect(panel.locator('[data-list-mode="original"]')).toHaveAccessibleName('English');
  await expect(panel.locator('[data-list-mode="bilingual"]')).toHaveAccessibleName('English and Chinese');
  await expect(panel.locator('#subtitle-languages')).toHaveText('English → Simplified Chinese');
  // A previous build may have saved Arabic under this same video's default track.
  await learning.evaluate((id) => chrome.storage.session.set({
    ['learning-transcript:' + id]: {
      transcript: { videoId: id, language: 'ar', source: 'youtube', coverage: 'complete',
        cues: [{ id: 'old', start: 0, end: 4, text: 'الاستماع' }] },
    },
  }), VIDEO_ID);
  await learning.reload();
  await expect(panel.locator('#source-state')).toHaveText('Subtitles loaded');
  await expect(panel.locator('.cue')).toHaveCount(4);
  await expect(panel.locator('[data-cue="0"]')).toContainText('Start with a clear question.');
  expect(captionRequests.slice(requestsBefore).every((raw) =>
    new URL(raw).searchParams.get('lang') === 'en-US')).toBe(true);
  expect(context.pages().length).toBe(pagesBefore + 1);

  await center.bringToFront();
  await center.locator('.video-card .text-btn', { hasText: 'Unstar' }).click();
  await expect(center.locator('.video-card')).toContainText('Unstarred');
  await center.locator('.video-card .text-btn', { hasText: 'Undo' }).click();
  await expect(center.locator('.video-card .text-btn')).toHaveText('Unstar');
  await center.locator('.video-card .text-btn').click();
  await center.reload();
  await expect(center.locator('#favorites-empty')).toBeVisible();
  // The learning page's star follows a change made elsewhere only on its next load.
  await center.close();
  source = await context.newPage();
  await source.goto(VIDEO_URL);
  expect(browserErrors).toEqual([]);
});

// This one closes and reopens the learning page after the tests above share it.
test('a note survives closing the learning page, and shows under its own video again', async () => {
  // The test before this one leaves the settings dialog open over the panel; start from a clean page.
  await learning.close();
  await openLearning();
  await expect(panel.locator('#source-state')).toHaveText('Subtitles loaded');
  await panel.locator('#tab-transcript').click();
  await panel.locator('#clip-current').click();
  await panel.locator('#tab-notes').click();
  await expect(panel.locator('.clip-card')).toHaveCount(1);
  const kept = await panel.locator('.clip-card .clip-text').textContent();
  expect(kept?.trim()).toBeTruthy();

  // Reopening is where this used to break: loading a video started a transcript load, and the
  // note list was discarded as stale before it ever painted.
  await learning.close();
  await openLearning();
  await expect(panel.locator('#source-state')).toHaveText('Subtitles loaded');
  await panel.locator('#tab-notes').click();
  await expect(panel.locator('.clip-card')).toHaveCount(1);
  await expect(panel.locator('.clip-card .clip-text')).toHaveText(kept!.trim());
  await expect(panel.locator('#notes-count')).toHaveText('1');
  // The retelling from the first test is still there after the page was closed and reopened.
  await panel.locator('#tab-retell').click();
  await expect(panel.locator('#retell-history li')).toHaveCount(1);
  await expect(panel.locator('.retell-verdict')).toContainText('Partly clear');

  // The learning center lists it under its video, finds it by its words, and its time opens the
  // learning page at that second.
  const center = await context.newPage();
  await center.goto(new URL('center.html#notes', learning.url()).href);
  await expect(center.locator('#notes .note-group')).toHaveCount(1);
  await expect(center.locator('#notes .note-summary .video-title')).toHaveText(VIDEO_TITLE);
  await expect(center.locator('#notes-badge')).toHaveText('1');
  await center.locator('#notes-search').fill('no note says this');
  await expect(center.locator('#notes-nomatch')).toBeVisible();
  await center.locator('#notes-search').fill(kept!.trim().split(/\s+/).slice(0, 2).join(' '));
  await expect(center.locator('#notes .note-group')).toHaveAttribute('open', '');
  const second = await center.locator('#notes .note-time').getAttribute('data-start');
  await center.locator('#notes .note-time').click();
  await expect.poll(() => learning.url()).toContain(`start=${second}`);

  // The retelling is listed there too, found by what was written, and opens the page on 复述.
  await center.locator('a[href="#retell"]').click();
  await expect(center.locator('#retell .note-group')).toHaveCount(1);
  await expect(center.locator('#retell-badge')).toHaveText('2');
  await center.locator('#retell-search').fill('no retelling says this');
  await expect(center.locator('#retell-nomatch')).toBeVisible();
  await center.locator('#retell-search').fill('skip the evidence');
  await expect(center.locator('#retell .note-group')).toHaveAttribute('open', '');
  await expect(center.locator('#retell .verdict')).toHaveText('Partly clear');
  // The whole review is there, not only its first line; one page holds it all.
  await expect(center.locator('#retell .retell-review')).toContainText('The speaker says');
  await expect(center.locator('#retell .retell-review')).toContainText(
    'The speaker says we should check the evidence before we decide.',
  );
  await expect(center.locator('#retell-pager')).toBeHidden();
  // Thirty starred videos come a page at a time, and searching starts again from the first page.
  await center.evaluate(() =>
    chrome.storage.local.set({
      'favorites:list': Array.from({ length: 30 }, (_, index) => ({
        videoId: `fav${String(index).padStart(8, '0')}`,
        title: `Starred ${index}`,
        author: 'Test',
        savedAt: 1000 - index,
        updatedAt: 1000 - index,
        saved: true,
      })),
    }),
  );
  await center.locator('a[href="#favorites"]').click();
  await expect(center.locator('#favorites-pager')).toContainText('1 / 2');
  await expect(center.locator('#favorites .video-card')).toHaveCount(24);
  await center.locator('#favorites-pager button', { hasText: 'Next' }).click();
  await expect(center.locator('#favorites .video-card')).toHaveCount(6);
  await center.locator('#favorites-search').fill('Starred 2');
  await expect(center.locator('#favorites-pager')).toBeHidden();
  await center.locator('#favorites-search').fill('');
  await center.locator('a[href="#retell"]').click();
  await center.locator('.retell-open').click();
  await expect.poll(() => learning.url()).toContain('view=retell');
  await expect(panel.locator('#tab-retell')).toHaveAttribute('aria-selected', 'true');
  await center.close();
  await learning.bringToFront();
  await expect(panel.locator('#source-state')).toHaveText('Subtitles loaded');
  await panel.locator('#tab-notes').click();

  await panel.locator('#notes-clear').click();
  await expect(panel.locator('.clip-card')).toHaveCount(0);
  expect(browserErrors).toEqual([]);
});

// eslint-disable-next-line no-empty-pattern
test('listening practice loops, saves and restores a precise range without touching the source', async ({}, testInfo) => {
  await expect(embed.locator('video')).toHaveAttribute('data-connected', 'true');
  await panel.locator('#tab-transcript').click();
  const cut = panel.locator('[data-cut="1"]');
  await expect(learning.locator('#loop-toggle')).toHaveCount(0);
  await cut.hover();
  await expect(cut.locator('svg')).toBeVisible();
  await cut.click();
  await expect(panel.locator('[data-cue="1"] .cue-number')).toHaveText('A');
  await expect(panel.locator('[data-cue="1"]')).toHaveCSS('cursor', 'pointer');
  await expect(panel.locator('[data-cue="2"] .original')).toHaveCSS('cursor', 'pointer');
  await expect(learning.locator('#loop-tools')).toBeHidden();
  await expect(learning.locator('#play')).toHaveAttribute('data-paused', 'true');
  await panel.locator('[data-cut="2"]').click();
  await expect(learning.locator('#clip-range')).toHaveText('0:10.0 – 0:35.0');
  await expect(panel.locator('[data-cue="2"] .cue-number')).toHaveText('B');
  await expect(learning.locator('#loop-status')).toHaveText('1/3');
  await expect(learning.locator('#play')).toHaveAttribute('data-paused', 'false');
  await panel.locator('[data-cut="2"]').click();
  await expect(learning.locator('#loop-tools')).toBeHidden();
  await expect(panel.locator('.cue.in-clip')).toHaveCount(0);
  await expect(learning.locator('#play')).toHaveAttribute('data-paused', 'true');
  await cut.click();
  await cut.click();
  await expect(learning.locator('#loop-menu')).toBeHidden();
  await expect(learning.locator('#clip-range')).toHaveText('0:10.0 – 0:20.0');
  await expect(learning.locator('#loop-run')).toHaveText('Stop');
  await learning.locator('#loop-run').click();
  await expect(learning.locator('#loop-run')).toHaveText('Start');
  await expect
    .poll(() => embed.locator('video').evaluate((video) => (video as HTMLVideoElement).paused))
    .toBe(true);
  await learning
    .locator('.playback')
    .screenshot({ path: testInfo.outputPath('clip-controls.png') });
  await panel
    .locator('#transcript-list')
    .screenshot({ path: testInfo.outputPath('clip-actions.png') });
  await learning.locator('#loop-edit').click();
  await expect(learning.locator('#loop-menu')).toBeVisible();
  await learning.screenshot({ path: testInfo.outputPath('clip-settings.png') });
  await panel.locator('[data-loop="1"]').click();
  await expect(learning.locator('#loop-menu')).toBeHidden();
  await expect(learning.locator('#loop-status')).toHaveText('1/3');
  await expect(learning.locator('#mark-a time')).toHaveText('0:10.0');
  await expect(learning.locator('#mark-b time')).toHaveText('0:20.0');
  const media = embed.locator('video');
  await expect
    .poll(() => media.evaluate((video) => !(video as HTMLVideoElement).paused))
    .toBe(true);
  const jump = (at: number) =>
    media.evaluate((video, t) => {
      (video as HTMLVideoElement).currentTime = t;
    }, at);
  await jump(20.1);
  await expect(learning.locator('#loop-status')).toHaveText('2/3');
  await expect
    .poll(() => media.evaluate((video) => (video as HTMLVideoElement).currentTime))
    .toBeLessThan(12);
  await learning.locator('#loop-run').click();
  await panel.locator('#select-clip').click();
  await panel.locator('[data-cue="2"] .original').click();
  await panel.locator('[data-cue="1"] .original').click();
  await expect(panel.locator('.cue.in-clip')).toHaveCount(2);
  await expect(learning.locator('#mark-b time')).toHaveText('0:35.0');
  await learning.locator('#loop-edit').click();
  await learning.locator('[data-trim="b"][data-step="-1"]').click();
  await expect(learning.locator('#mark-b time')).toHaveText('0:34.9');
  const bookmark = learning.locator('#loop-save');
  await bookmark.click();
  await expect(panel.locator('#notes-badge')).toHaveText('1');
  await expect(bookmark).toHaveAttribute('data-saved', 'true');
  await learning.screenshot({ path: testInfo.outputPath('listening-practice.png') });
  for (const width of [1024, 880, 390]) {
    await learning.setViewportSize({ width, height: 800 });
    const fits = await learning.locator('.screen').evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [...el.querySelectorAll('.playback button, .playback select, #timeline')].every(
        (child) => {
          const rect = child.getBoundingClientRect();
          return (
            !rect.width ||
            (rect.left >= box.left && rect.right <= box.right && rect.bottom <= box.bottom)
          );
        },
      );
    });
    expect(fits, 'Practice controls fit at ' + width).toBe(true);
  }
  await learning.setViewportSize({ width: 1440, height: 1000 });
  await panel.locator('#tab-notes').click();
  await expect(panel.locator('.clip-text')).toContainText(
    'Keep important examples. Check evidence',
  );
  await panel.locator('[data-play-clip]').click();
  await expect(learning.locator('#loop-run')).toHaveText('Stop');
  await expect(bookmark).toHaveAccessibleName('Remove clip bookmark');
  await bookmark.click();
  await expect(bookmark).toHaveAttribute('aria-pressed', 'false');
  await expect(bookmark).toHaveAttribute('data-saved', 'false');
  await expect(panel.locator('#notes-badge')).toHaveText('');
  await expect(panel.locator('.clip-card')).toHaveCount(0);
  await expect(learning.locator('#loop-run')).toHaveText('Stop');
  await expect(learning.locator('#clip-range')).toHaveText('0:10.0 – 0:34.9');
  await bookmark.click();
  await expect(bookmark).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('[data-play-clip]')).toHaveCount(1);
  await learning.locator('#loop-close').click();
  const center = await context.newPage();
  await center.goto(new URL('center.html#notes', learning.url()).href);
  await center.locator('#clips-only').check();
  await center.locator('.note-time[data-end="34.9"]').click();
  await expect.poll(() => learning.url()).toContain('end=34.9');
  await expect(learning.locator('#mark-a time')).toHaveText('0:10.0');
  await expect(learning.locator('#mark-b time')).toHaveText('0:34.9');
  await expect(learning.locator('#loop-run')).toHaveText('Start');
  await center.close();
  await learning.bringToFront();
  await expect(panel.locator('#source-state')).toHaveText('Subtitles loaded');
  await panel.locator('#tab-notes').click();
  await expect(bookmark).toHaveAttribute('aria-pressed', 'true');
  await panel.locator('.clip-comment-open').click();
  await panel.locator('.note-comment').fill('Practise this phrase');
  await bookmark.click();
  await expect(bookmark).toHaveAttribute('aria-pressed', 'false');
  await expect(panel.locator('[data-play-clip]')).toHaveCount(0);
  await expect(panel.locator('.clip-comment-open')).toHaveText('Practise this phrase');
  await panel.locator('#explain-close').click();
  // A failed write must not leave a filled bookmark or an unsaved card on screen.
  await panel.locator('body').evaluate(() => {
    const local = chrome.storage.local;
    const set = local.set.bind(local);
    local.set = ((values: Record<string, unknown>) => {
      if (Object.keys(values).some((name) => name.startsWith('notes:') && name !== 'notes:index')) {
        local.set = set;
        throw new Error('Simulated storage limit');
      }
      return set(values);
    }) as typeof local.set;
  });
  await bookmark.click();
  await expect(panel.locator('#notice')).toContainText('Simulated storage limit');
  await expect(bookmark).toHaveAttribute('aria-pressed', 'false');
  await expect(panel.locator('.clip-card')).toHaveCount(1);
  await bookmark.click();
  await expect(panel.locator('.clip-card')).toHaveCount(2);
  await bookmark.click();
  await expect(panel.locator('.clip-card')).toHaveCount(1);
  await expect(panel.locator('.clip-comment-open')).toHaveText('Practise this phrase');
  await learning.locator('#loop-close').click();
  await panel.locator('#tab-transcript').click();
  await cut.click();
  await expect(panel.locator('#select-clip')).toHaveAttribute('aria-pressed', 'true');
  await cut.press('r');
  await expect(learning.locator('#loop-run')).toHaveText('Stop');
  await expect(panel.locator('#select-clip')).toHaveAttribute('aria-pressed', 'false');
  await learning.locator('#loop-close').click();
  expect(browserErrors).toEqual([]);
});

test('scrolling pauses subtitle follow briefly and explicit opt-out survives tab changes', async () => {
  await expect(embed.locator('video')).toHaveAttribute('data-connected', 'true');
  await panel.locator('#tab-transcript').click();
  const time = (n: number) => '00:00:' + String(n).padStart(2, '0') + ',000';
  const content = Array.from(
    { length: 44 },
    (_, n) => `${n + 1}\n${time(n)} --> ${time(n + 1)}\nThis is practice line ${n}.\n`,
  ).join('\n');
  await panel
    .locator('#subtitle-file')
    .setInputFiles({ name: 'many.srt', mimeType: 'text/plain', buffer: Buffer.from(content) });
  await expect(panel.locator('.cue')).toHaveCount(44);
  const follow = panel.locator('#follow-btn');
  const list = panel.locator('#transcript-list');
  await learning.locator('#play').click();
  await expect
    .poll(() => embed.locator('video').evaluate((video) => (video as HTMLVideoElement).paused))
    .toBe(false);
  await list.evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: 1000 }));
    el.scrollTop = el.scrollHeight;
  });
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() =>
      list.evaluate((el) => {
        const active = el.querySelector('.cue.active')?.getBoundingClientRect();
        const parent = el.getBoundingClientRect();
        return !!active && active.top >= parent.top && active.bottom <= parent.bottom;
      }),
    )
    .toBe(true);
  await follow.click();
  await panel.locator('#tab-chat').click();
  await panel.locator('#tab-transcript').click();
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await follow.click();
  await learning.locator('#play').click();
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(() => embed.locator('video').evaluate((video) => (video as HTMLVideoElement).paused))
    .toBe(true);
  await list.dispatchEvent('wheel', { deltaY: -100 });
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await learning.locator('#play').click();
  await expect(follow).toHaveAttribute('aria-pressed', 'true', { timeout: 2000 });
  await panel.locator('#search').fill('line 1');
  await expect(follow).toHaveAttribute('aria-pressed', 'false');
  await learning.locator('#play').click();
  await panel.locator('#search').fill('');
  await expect(follow).toHaveAttribute('aria-pressed', 'true');
  expect(browserErrors).toEqual([]);
});

test('scissors keep ordinary and embedded playback inside the trimmed clip', async () => {
  const media = embed.locator('video');
  const status = learning.locator('#loop-status');
  const play = learning.locator('#play');
  await expect(media).toHaveAttribute('data-connected', 'true');
  await panel.locator('#tab-transcript').click();
  await panel.locator('#subtitle-file').setInputFiles({
    name: 'clip.srt',
    mimeType: 'text/plain',
    buffer: Buffer.from(
      '1\n00:00:06,000 --> 00:00:07,500\nPractice this.\n\n2\n00:00:07,500 --> 00:00:16,000\nDo not continue here.\n',
    ),
  });
  await expect(panel.locator('.cue')).toHaveCount(2);
  await panel.locator('[data-cut="0"]').click();
  await panel.locator('[data-cut="0"]').click();
  await learning.locator('#loop-edit').click();
  await learning.locator('#loop-count').selectOption('3');
  await learning.locator('#loop-gap').selectOption('0');
  await learning.locator('#loop-next').uncheck();
  await learning.locator('[data-trim="a"][data-step="1"]').click();
  await learning.locator('#loop-edit').click();
  await expect(learning.locator('#clip-range')).toHaveText('0:06.1 – 0:07.5');
  await play.click();
  await expect(status).toHaveText('1/3', { timeout: 1200 });
  await expect(status).toHaveText('2/3');
  await learning.locator('#backward').click();
  await expect
    .poll(() => media.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThanOrEqual(6);
  await expect(status).toHaveText('3/3');
  await expect(status).toHaveText('Done');
  await expect
    .poll(() => media.evaluate((v: HTMLVideoElement) => v.paused && v.currentTime <= 7.5))
    .toBe(true);
  await expect(panel.locator('.cue.active')).toContainText('Practice this.');

  // Native play (including YouTube's own keyboard shortcuts) bypasses our toolbar.
  await media.evaluate((v: HTMLVideoElement) => v.play());
  await expect(status).toHaveText('1/3');
  await expect(status).toHaveText('2/3');
  await learning.locator('#loop-run').click();
  await expect(play).toHaveAttribute('data-paused', 'true');
  await media.evaluate((v: HTMLVideoElement) => v.play());
  await expect(status).toHaveText('1/3');
  await learning.locator('#loop-close').click();
  await expect(play).toHaveAttribute('data-paused', 'true');
  await play.click();
  await expect
    .poll(() => media.evaluate((v: HTMLVideoElement) => v.currentTime))
    .toBeGreaterThan(7.6);
  await play.click();
  expect(browserErrors).toEqual([]);
});

test('practice advances from a timed gap and holds the spoken line until playback resumes', async () => {
  await expect(embed.locator('video')).toHaveAttribute('data-connected', 'true');
  await panel.locator('#tab-transcript').click();
  await panel.locator('#subtitle-file').setInputFiles({
    name: 'shadow.srt',
    mimeType: 'text/plain',
    buffer: Buffer.from(
      '1\n00:00:01,000 --> 00:00:02,000\nOne.\n\n2\n00:00:02,000 --> 00:00:03,000\nTwo.\n',
    ),
  });
  await expect(panel.locator('.cue')).toHaveCount(2);
  await panel.locator('[data-loop="0"]').click();
  await learning.locator('#loop-run').click();
  await learning.locator('#loop-edit').click();
  await learning.locator('#loop-count').selectOption('1');
  await learning.locator('#loop-gap').selectOption('1');
  await learning.locator('#loop-next').check();
  await panel.locator('[data-loop="0"]').click();
  await expect(learning.locator('#loop-status')).toContainText('Wait');
  await expect(panel.locator('.cue.active')).toContainText('One.');
  await expect(learning.locator('#loop-status')).toHaveText('Done');
  await expect(learning.locator('#mark-a time')).toHaveText('0:02.0');
  await expect(panel.locator('.cue.active')).toContainText('Two.');
  await expect
    .poll(() => embed.locator('video').evaluate((video) => (video as HTMLVideoElement).paused))
    .toBe(true);
  await learning.locator('#loop-close').click();
  expect(browserErrors).toEqual([]);
});

test('a video with only Arabic captions offers English import without fetching the Arabic track', async () => {
  const page = await context.newPage();
  const before = captionRequests.length;
  try {
    await page.route('https://www.youtube.com/embed/**', (route) =>
      route.fulfill({ contentType: 'text/html', body: youtubeEmbedFixture(false) }),
    );
    await page.goto(new URL('learn.html?source=embed&videoId=ONLYARABIC1', learning.url()).href);
    const drawer = page.frameLocator('#study-panel');
    await expect(drawer.locator('#transcript-list')).toContainText('No English subtitles available');
    await expect(drawer.locator('.cue')).toHaveCount(0);
    expect(captionRequests).toHaveLength(before);
    await drawer.locator('#subtitle-file').setInputFiles({
      name: 'english.srt', mimeType: 'text/plain', buffer: Buffer.from(IMPORTED_SRT),
    });
    await expect(drawer.locator('.cue')).toHaveCount(2);
    await expect(drawer.locator('[data-list-mode="original"]')).toHaveAccessibleName('English');
  } finally {
    await page.close();
  }
});

// eslint-disable-next-line no-empty-pattern
test('study captions follow, translate and loop a whole sentence across rolling windows', async ({}, testInfo) => {
  const page = await context.newPage();
  const sentence = "Celebrities announcing that they're taking a break from social media by taking a selfie and posting it to social media.";
  const translation = '名人拍了一张自拍照发到社交媒体上，宣布自己要暂时离开社交媒体。';
  const lines = [
    ">> Celebrities announcing that they're",
    'taking a break from social media by',
    'taking a selfie and posting it to social',
    "media. It's insane.",
    ">> I love the phrase. You're like a blank",
    'canvas. You can take in experiences from',
    'your own person.',
  ];
  try {
    await page.route('https://www.youtube.com/api/timedtext*', (route) =>
      route.fulfill({ json: { events: lines.map((utf8, i) => ({
        tStartMs: i * 2000, dDurationMs: 4000, segs: [{ utf8 }],
      })) } }),
    );
    await page.route('https://translate-pa.googleapis.com/**', (route) => {
      const texts = route.request().postDataJSON()[0][0] as string[];
      return route.fulfill({ json: [texts.map((text) => text === sentence ? translation : '译文')] });
    });
    await page.setViewportSize({ width: 1890, height: 880 });
    await page.goto(new URL('learn.html?source=embed&videoId=STUDYTEST01&start=5', learning.url()).href);
    const drawer = page.frameLocator('#study-panel');
    await drawer.locator('#tab-transcript').click();
    await drawer.locator('#settings-drawer-toggle').click();
    await drawer.locator('#engine-google').click();
    await drawer.locator('#settings-drawer-toggle').click();
    await expect(drawer.locator('.cue')).toHaveCount(5);
    await expect(drawer.locator('.cue.active .original')).toHaveText(sentence);
    await expect(drawer.locator('[data-cue="3"] .original')).toHaveText("You're like a blank canvas.");
    await expect(page.locator('#original')).toHaveText(sentence);
    await expect(page.locator('#translated')).toHaveText(translation);
    await expect(page.frameLocator('#player').locator('#native-captions')).toBeHidden();
    await page.screenshot({ path: testInfo.outputPath('study-sentences.png') });
    const player = await page.locator('.player-wrap').boundingBox();
    expect(player!.height).toBeLessThan(550);
    for (const width of [1366, 1024, 390]) {
      await page.setViewportSize({ width, height: 768 });
      await expect(page.locator('#original')).toHaveText(sentence);
      await expect(page.locator('#translated')).toHaveText(translation);
      await expect.poll(() => page.locator('#subtitles p').evaluateAll((rows) =>
        rows.every((row) => row.scrollHeight <= row.clientHeight + 1),
      )).toBe(true);
    }
    await page.setViewportSize({ width: 1890, height: 880 });
    await page.frameLocator('#player').locator('video').evaluate((v: HTMLVideoElement) => {
      v.currentTime = 7.5;
    });
    await expect(page.locator('#original')).toHaveText("It's insane.");
    await expect(drawer.locator('.cue.active .original')).toHaveText("It's insane.");
    expect(await page.locator('.player-wrap').boundingBox()).toEqual(player);
    await drawer.locator('[data-loop="0"]').click();
    await expect(page.locator('#clip-range')).toHaveText('0:00.0 – 0:06.7');
    await expect(page.locator('#original')).toHaveText(sentence);
  } finally {
    await page.close();
  }
});

// eslint-disable-next-line no-empty-pattern
test('AI Picks loop a recommendation, cache it and reopen it from Listening clips', async ({}, testInfo) => {
  // Make the cached transcript available before the player finishes its handshake.
  await learning.route('https://www.youtube.com/embed/**', route => route.fulfill({
    contentType: 'text/html',
    body: youtubeEmbedFixture(true, true),
  }), {times: 1});
  await learning.reload();
  await expect(panel.locator('.cue')).toHaveCount(4);
  await learning.locator('#settings').click();
  await panel.locator('#provider').selectOption('openai');
  await panel.locator('#api-key').fill('fixture-listening-key');
  await panel.locator('#save-settings').click();
  await expect(panel.locator('#settings-dialog')).toBeHidden();
  const pickCalls = () => provider.calls.filter(call => call.system.includes('"picks":[')).length;
  const before = pickCalls();
  await panel.locator('#tab-guide').click();
  await expect(panel.locator('#guide-modes button')).toHaveText(['AI Picks', 'Questions']);
  await expect(panel.locator('[data-guide-mode="picks"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('#pick-view')).toBeVisible();
  await expect(panel.locator('#question-view')).toBeHidden();
  expect(pickCalls()).toBe(before);
  await panel.locator('#pick-empty [data-find-picks]').click();
  const pick = panel.locator('.pick-play');
  await expect(pick).toContainText('Making a decision');
  await expect(pick.locator('.pick-phrases span')).toHaveCount(3);
  await panel.locator('.pick-save').click();
  await expect(panel.locator('.pick-save')).toHaveAttribute('aria-pressed','true');
  await learning.screenshot({path: testInfo.outputPath('listening-picks.png')});
  await pick.click();
  await expect(panel.locator('#tab-transcript')).toHaveAttribute('aria-selected','true');
  await expect(learning.locator('#clip-range')).toHaveText('0:10.0 – 0:35.0');
  await embed.locator('video').evaluate(video => { video.dataset.allowReady = 'true'; });
  await expect(learning.locator('#loop-status')).toHaveText('1/3');
  await expect(learning.locator('#loop-save')).toHaveAttribute('aria-pressed','true');
  const media = embed.locator('video');
  await expect.poll(() => media.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime >= 10)).toBe(true);
  await media.evaluate((v: HTMLVideoElement) => { v.currentTime = 35.1; });
  await expect(learning.locator('#loop-status')).toHaveText('2/3');
  await expect.poll(() => media.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(13);
  await learning.locator('#loop-close').click();
  const center = await context.newPage();
  try {
    await center.goto(new URL('center.html#clips', learning.url()).href);
    await center.locator('#clips-filter').selectOption('A1');
    await expect(center.locator('#clips-nomatch')).toBeVisible();
    await center.locator('#clips-filter').selectOption('B1');
    await center.locator('#clips-search').fill('missing phrase');
    await expect(center.locator('#clips-nomatch')).toBeVisible();
    await center.locator('#clips-search').fill('check evidence');
    const saved = center.locator('.listen-open').filter({hasText:'Making a decision'});
    await expect(saved).toHaveCount(1);
    await center.screenshot({path:testInfo.outputPath('listening-center.png')});
    await saved.click();
    await expect(learning).toHaveURL(/view=practice/);
    await expect(learning.locator('#loop-status')).toHaveText('1/3');
    await expect(learning.locator('#clip-range')).toHaveText('0:10.0 – 0:35.0');
    await expect.poll(() => media.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime >= 10)).toBe(true);
    await panel.locator('#tab-guide').click();
    await expect(pick).toContainText('Making a decision');
    expect(pickCalls()).toBe(before + 1);
    await panel.locator('.pick-save').click();
    await expect(saved).toHaveCount(0);
    await expect(learning.locator('#loop-save')).toHaveAttribute('aria-pressed','false');
  } finally {
    await center.close();
  }
});

// eslint-disable-next-line no-empty-pattern
test('AI Vocab marks captions on demand and restores cached hints for the same text', async ({}, testInfo) => {
  await learning.reload();
  await expect(panel.locator('.cue')).toHaveCount(4);
  await learning.locator('#settings').click();
  await panel.locator('#provider').selectOption('openai');
  await panel.locator('#api-key').fill('fixture-vocab-key');
  await panel.locator('#save-settings').click();
  await expect(panel.locator('#settings-dialog')).toBeHidden();
  await panel.locator('#tab-transcript').click();
  const calls = () => provider.calls.filter(call => call.system.includes('"marks":[')).length;
  const line = "Chandler, don't spill the beans!";
  const file = {
    name: 'vocab.srt', mimeType: 'text/plain',
    buffer: Buffer.from(`1
00:00:00,000 --> 00:00:35,000
${line}

2
00:00:35,000 --> 00:00:45,000
They wouldn’t have put it there if it didn’t do something.`),
  };
  await panel.locator('#subtitle-file').setInputFiles(file);
  await expect(panel.locator('.cue')).toHaveCount(2);
  await panel.locator('[data-cue="0"] time').click();
  await expect(learning.locator('#original')).toHaveText(line);
  const toggle = panel.locator('#vocab-toggle');
  await toggle.click();
  await expect(panel.locator('#vocab-start')).toBeVisible();
  expect(calls()).toBe(0);
  await panel.locator('#vocab-start').click();
  await expect(panel.locator('.slang-note')).toHaveText('spill the beans · 泄露秘密');
  await expect(panel.locator('.original .vocab-focus')).toHaveText('wouldn’t have put');
  await expect(learning.locator('#original .vocab-optional')).toHaveText('Chandler');
  await expect(learning.locator('#original .vocab-slang')).toHaveText('spill the beans');
  await expect(panel.locator('[data-cue="0"] .original')).toHaveText(line);
  await learning.screenshot({ path: testInfo.outputPath('vocab.png') });
  await panel.locator('#listen-only').click();
  await panel.locator('[data-peek="0"]').click();
  await expect(panel.locator('[data-cue="0"] .original')).toHaveText(line);
  await expect(panel.locator('.slang-note, .original .vocab-slang, .cue .translation')).toHaveCount(0);
  await panel.locator('#listen-only').click();
  await expect(panel.locator('.slang-note')).toHaveCount(1);
  await toggle.click();
  await expect(panel.locator('.slang-note')).toHaveCount(0);
  await expect(learning.locator('#original span')).toHaveCount(0);
  await expect(learning.locator('#original')).toHaveText(line);
  await toggle.click();
  await expect(panel.locator('.slang-note')).toHaveCount(1);
  await panel.locator('#subtitle-file').setInputFiles(file);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(panel.locator('.slang-note')).toHaveCount(1);
  expect(calls()).toBe(1);
  await panel.locator('.original .vocab-slang').click({position: {x: 6, y: 7}});
  await expect(panel.locator('.word-actions').getByRole('button', {name: 'Copy “spill”'})).toBeVisible();
});

// eslint-disable-next-line no-empty-pattern
test('pronunciation and dictation keep answers hidden, with local audio in Learning center', async ({}, testInfo) => {
  const page = await context.newPage();
  const fixture = {
    name: 'dictation.srt', mimeType: 'text/plain',
    buffer: Buffer.from("1\n00:00:00,000 --> 00:00:02,500\nThought they'd brighten up the place.\n\n2\n00:00:02,500 --> 00:00:04,000\nGood job!\n" +
      Array.from({length: 12}, (_, i) =>
        '\n' + (i + 3) + '\n00:00:' + (10 + i * 2) + ',000 --> 00:00:' + (12 + i * 2) + ',000\nPractice line ' + i + '.\n'
      ).join('')),
  };
  try {
    await page.goto(new URL('learn.html?source=embed&videoId=TESTVIDEO01&start=3', learning.url()).href);
    const video = page.frameLocator('#player').locator('video');
    const drawer = page.frameLocator('#study-panel');
    await expect(video).toHaveAttribute('data-connected','true');
    await expect(drawer.locator('.cue')).toHaveCount(4);
    await drawer.locator('#tab-transcript').click();
    await drawer.locator('#subtitle-file').setInputFiles(fixture);
    await expect(drawer.locator('.cue')).toHaveCount(14);
    await drawer.locator('body').evaluate(body => {
      const rates: number[] = [];
      Object.defineProperty(window,'speechSynthesis',{value:{
        getVoices:()=>[],cancel:()=>{},
        speak:(utterance:SpeechSynthesisUtterance)=>{
          rates.push(utterance.rate);
          body.dataset.rates=rates.join(',');
          body.dataset.spoken=utterance.text;
          setTimeout(()=>utterance.dispatchEvent(new Event('end')),100);
        },
      }});
    });
    await page.locator('#play').click();
    await expect(page.locator('#play')).toHaveAttribute('data-paused','false');
    const button=drawer.locator('[data-read-line="0"]').first();
    await button.click();
    await expect(page.locator('#play')).toHaveAttribute('data-paused','true');
    await expect(drawer.locator('#line-reader .read-text')).toContainText("brighten‿up");
    await expect(drawer.locator('#line-reader .read-text strong')).toContainText(['brighten','place']);
    await expect(drawer.locator('body')).toHaveAttribute('data-rates','1,0.75');
    await expect(drawer.locator('body')).toHaveAttribute('data-spoken',"Thought they'd brighten up the place.");
    await expect(drawer.locator('.read-status')).toHaveText('Replay');
    await drawer.locator('#view-transcript').screenshot({path:testInfo.outputPath('pronunciation.png')});
    await button.click();
    await button.click();
    await expect(drawer.locator('#line-reader')).toHaveCount(0);
    await button.click();
    const pagesBefore = context.pages().length;
    await page.locator('#captions-toggle').click();
    await page.locator('#captions-options [data-value="bilingual"]').click();
    await expect(page.locator('#subtitles')).toBeVisible();
    const nativeCaptions = page.frameLocator('#player').locator('#native-captions');
    await nativeCaptions.evaluate((element) => element.removeAttribute('hidden'));
    await drawer.locator('#dictation-open').click();
    const exercise = page.frameLocator('#dictation-panel');
    // The playhead is on the second line, even though the reader last spoke line one.
    await expect(exercise.locator('#line')).toHaveValue('2');
    await expect(exercise.locator('textarea')).toHaveCount(14);
    await expect(exercise.locator('body')).not.toContainText('Good job');
    expect(context.pages()).toHaveLength(pagesBefore);
    await expect(page.locator('#study-panel')).toBeHidden();
    await expect(nativeCaptions).toBeHidden();
    await expect(page.locator('#subtitles')).toBeHidden();
    await expect(exercise.locator('body')).not.toContainText('brighten');
    await expect(exercise.locator('iframe')).toHaveCount(0);
    await exercise.locator('textarea').nth(1).fill('my draft');
    await exercise.locator('.play-line').first().click();
    await expect(exercise.locator('#line')).toHaveValue('1');
    await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>!v.paused)).toBe(true);
    await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.paused && v.currentTime>=2.4 && v.currentTime<3)).toBe(true);
    await expect(page.locator('#subtitles')).toBeHidden();
    await exercise.locator('#answer').fill('Thought they would');
    await exercise.locator('#hint').click();
    await expect(exercise.locator('#initials')).toContainText('T…');
    await expect(exercise.locator('body')).not.toContainText('brighten');
    await page.screenshot({path:testInfo.outputPath('inline-right.png')});
    await expect(exercise.locator('header button:visible')).toHaveAccessibleName('Exit dictation');
    await expect(exercise.locator('#leave svg')).toBeVisible();
    await expect(exercise.locator('#local-tab, #position')).toHaveCount(0);
    await expect(page.locator('#dictation-panel')).toBeInViewport({ratio: 0.98});
    await expect(exercise.locator('#answer')).toHaveValue('Thought they would');
    await exercise.locator('#answer').press('Enter');
    await expect(exercise.locator('#checked-count')).toContainText('1 / 14');
    await expect(exercise.locator('#result')).toContainText('brighten');
    await exercise.locator('#answer').press('Tab');
    await expect(exercise.locator('#result')).toBeHidden();
    await expect(exercise.locator('#answer')).toHaveValue('my draft');
    await expect(exercise.locator('body')).not.toContainText('brighten');
    await exercise.locator('#repeat').check();
    const playingSecond = () => video.evaluate((v:HTMLVideoElement)=>!v.paused && v.currentTime>=2.49 && v.currentTime<3.9);
    const stoppedSecond = () => video.evaluate((v:HTMLVideoElement)=>v.paused && v.currentTime>=3.9 && v.currentTime<4.2);
    await expect.poll(playingSecond).toBe(true);
    await expect.poll(stoppedSecond, {intervals:[60]}).toBe(true);
    await expect.poll(playingSecond).toBe(true);
    await exercise.locator('#repeat').uncheck();
    await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.paused)).toBe(true);
    await page.locator('#play').click();
    await expect.poll(playingSecond).toBe(true);
    await expect.poll(stoppedSecond).toBe(true);
    await video.evaluate((v: HTMLVideoElement)=>v.play());
    await expect.poll(playingSecond).toBe(true);
    await expect.poll(stoppedSecond).toBe(true);
    await exercise.locator('textarea').last().fill('last line');
    await expect(exercise.locator('#line')).toHaveValue('14');
    await exercise.locator('#line').fill('1');
    await exercise.locator('#line').press('Enter');
    await expect(exercise.locator('#answer')).toHaveValue('Thought they would');
    const center = await context.newPage();
    await center.goto(new URL('center.html', learning.url()).href);
    const opened = context.waitForEvent('page');
    await center.locator('.dictation-link').click();
    const dict=await opened;
    try {
      await dict.locator('#subtitle-file').setInputFiles(fixture);
      await expect(dict.locator('#line')).toHaveValue('1');
      await expect(dict.locator('#result')).toBeHidden();
      await expect(dict.locator('body')).not.toContainText('brighten');
      await expect(dict.locator('iframe')).toHaveCount(0);
      await dict.locator('#media-file').setInputFiles({name:'lesson.wav',mimeType:'audio/wav',buffer:silentMedia()});
      await expect(dict.locator('#picture')).toBeHidden();
      await dict.locator('#next').click();
      await dict.locator('#repeat').check();
      await expect(dict.locator('#listen')).toHaveAccessibleName(/^Stop playback,/);
      await dict.locator('#answer').fill('good new');
      await dict.locator('#check').click();
      await expect(dict.locator('.missing')).toHaveText('job');
      await expect(dict.locator('.extra')).toHaveText('new');
      await dict.locator('#prev').click();
      await expect(dict.locator('#listen')).toHaveAccessibleName(/^Play line 1,/);
      await expect(dict.locator('#result')).toBeHidden();
      await dict.locator('#answer').fill("thought they'd brighten up the place");
      await dict.locator('#answer').press('Control+Enter');
      await expect(dict.locator('#result')).toContainText('All correct!');
      await dict.screenshot({path:testInfo.outputPath('dictation.png')});
      await dict.locator('#next').click();
      await expect(dict.locator('#answer')).toHaveValue('good new');
      await dict.reload();
      await expect(dict.locator('#files')).toBeVisible();
      await expect(dict.locator('iframe')).toHaveCount(0);
      await dict.locator('#subtitle-file').setInputFiles(fixture);
      await expect(dict.locator('#count')).toHaveText('14');
      await expect(dict.locator('#listen')).toBeDisabled();
    } finally { await dict.close(); await center.close(); }
    await exercise.locator('#leave').click();
    await expect(page.locator('#dictation-panel')).toHaveCount(0);
    await expect(page.locator('#study-panel')).toBeVisible();
    await expect(drawer.locator('#transcript-list')).toBeVisible();
    await expect(page.locator('#subtitles')).toBeVisible();
    await page.locator('#captions-toggle').click();
    await page.locator('#captions-options [data-value="off"]').click();
    await expect(page.locator('#subtitles')).toBeHidden();
    await drawer.locator('#dictation-open').click();
    await expect(exercise.locator('textarea').first()).toHaveValue('Thought they would');
    await expect(exercise.locator('#correct-count')).toContainText('Review 1');
    await exercise.locator('#correct-count').click();
    await expect(exercise.locator('#line')).toHaveValue('1');
    await expect(exercise.locator('#result')).toBeHidden();
    await exercise.locator('.play-line').last().click();
    await expect(drawer.locator('[data-cue="13"]')).toHaveClass(/active/);
    await exercise.locator('#leave').click();
    await expect(page.locator('#study-panel')).toBeVisible();
    await expect(drawer.locator('[data-cue="13"]')).toBeInViewport({ratio: 0.9});
    await expect(page.locator('#subtitles')).toBeHidden();
    await page.locator('#captions-toggle').click();
    await page.locator('#captions-options [data-value="bilingual"]').click();
  } finally { await page.close(); }
});

// eslint-disable-next-line no-empty-pattern
test('counts complete passes manually, resizes the workspace and hides both languages during listening', async ({}, testInfo) => {
  const page = await context.newPage();
  try {
    await page.route('https://www.youtube.com/fixture.wav', route =>
      route.fulfill({ contentType:'audio/wav', body: silentMedia(4) }));
    await page.goto(new URL('learn.html?source=embed&videoId=PASSCOUNT01&start=0',learning.url()).href);
    const drawer = page.frameLocator('#study-panel');
    const video = page.frameLocator('#player').locator('video');
    await expect(video).toHaveAttribute('data-connected','true');
    await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.duration)).toBe(4);
    await drawer.locator('#tab-transcript').click();
    await expect(drawer.locator('.cue')).toHaveCount(4);
    const sentences = {
      name:'lesson.srt', mimeType:'text/plain',
      buffer: Buffer.from('1\n00:00:00,000 --> 00:00:02,000\nReady to get started?\n\n2\n00:00:02,000 --> 00:00:04,000\nLet’s give it a try.\n'),
    };
    await drawer.locator('#subtitle-file').setInputFiles(sentences);
    await expect(drawer.locator('.cue')).toHaveCount(2);
    const divider = page.locator('#splitter');
    const width = await divider.getAttribute('aria-valuenow');
    await divider.press('ArrowLeft');
    await expect(divider).toHaveAttribute('aria-valuenow', String(Number(width)+20));
    await divider.dblclick();
    await expect(divider).toHaveAttribute('aria-valuenow', String(width));
    await drawer.locator('#listen-only').click();
    await expect(drawer.locator('.cue .original, .cue .translation')).toHaveCount(0);
    await expect(page.locator('#subtitles')).toBeHidden();
    await drawer.locator('[data-peek="0"]').click();
    await expect(drawer.locator('.original')).toHaveCount(1);
    await drawer.locator('[data-list-mode="original"]').click();
    await expect(page.locator('#subtitles')).toBeVisible();
    // Deliver one more clock sample before the iframe acknowledges the pause.
    await video.evaluate((v: HTMLVideoElement) => {
      const pause = v.pause.bind(v);
      v.pause = () => {
        v.dispatchEvent(new Event('timeupdate'));
        pause();
      };
    });
    await page.locator('#auto-pause').click();
    await page.locator('#play').click();
    await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.paused && v.currentTime>=2 && v.currentTime<2.6)).toBe(true);
    await expect(page.locator('.pass-total')).toContainText('0 passes');
    await expect(drawer.locator('.cue.active .original')).toHaveText('Ready to get started?');
    const complete = page.locator('#pass-complete');
    const undo = page.locator('#pass-undo');
    await expect(complete).toHaveAccessibleName('Mark one pass as complete');
    await expect(undo).toHaveAccessibleName('Undo today’s last pass');
    await expect(complete.locator('svg')).toBeVisible();
    await expect(undo.locator('svg')).toBeVisible();
    await expect(undo).toBeDisabled();
    await complete.click();
    await expect(page.locator('.pass-round')).toHaveText('Today: 1 pass');
    await expect(page.locator('.pass-total')).toHaveText('Total: 1 pass');
    await page.locator('#study-passes').screenshot({ path: testInfo.outputPath('pass-actions.png') });
    await page.screenshot({path:testInfo.outputPath('study-progress.png')});
    await undo.click();
    await expect(undo).toBeDisabled();
    await expect(page.locator('.pass-round')).toHaveText('Today: 0 passes');
    await page.locator('#auto-pause').click();
    await page.locator('#play').click();
    await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.ended)).toBe(true);
    await expect(page.locator('.pass-total')).toHaveText('Total: 0 passes');
    await complete.click();
    await complete.click();
    await expect(page.locator('.pass-round')).toHaveText('Today: 2 passes');
    await undo.click();
    await page.reload();
    await expect(page.locator('.pass-total')).toContainText('1 pass');
    await expect(drawer.locator('.cue')).toHaveCount(4);
    await drawer.locator('#subtitle-file').setInputFiles(sentences);
    await expect(drawer.locator('.cue')).toHaveCount(2);
    await expect(page.locator('#next-line')).toBeEnabled();
    await page.locator('#next-line').click();
    await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>!v.paused && v.currentTime>=2)).toBe(true);
    await expect(page.locator('.pass-round')).toHaveText('Today: 1 pass');
    await expect(page.locator('.pass-total')).toContainText('1 pass');
    await page.locator('#previous-line').click();
    await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.currentTime)).toBeLessThan(1);
    await drawer.locator('#dictation-open').click();
    const exercise = page.frameLocator('#dictation-panel');
    await exercise.locator('textarea').first().fill('first account');
    const ownerKey = 'sidenote:dataOwner';
    const originalOwner = await page.evaluate(async key => (await chrome.storage.local.get(key))[key], ownerKey);
    try {
      await page.evaluate(key => chrome.storage.local.set({ [key]: 'other-learner' }), ownerKey);
      await expect(page.locator('#dictation-panel')).toHaveCount(0);
      await expect(page.locator('.pass-total')).toHaveText('Total: 0 passes');
      await drawer.locator('#dictation-open').click();
      await expect(exercise.locator('textarea').first()).toHaveValue('');
      await exercise.locator('#leave').click();
      await complete.click();
      await complete.click();
    } finally {
      await page.evaluate(({key, owner}) => owner === undefined ? chrome.storage.local.remove(key) :
        chrome.storage.local.set({ [key]: owner }), {key: ownerKey, owner: originalOwner});
    }
    await expect(page.locator('.pass-total')).toHaveText('Total: 1 pass');
    await drawer.locator('#dictation-open').click();
    await expect(exercise.locator('textarea').first()).toHaveValue('first account');
  } finally { await page.close(); }
});

// eslint-disable-next-line no-empty-pattern
test('loop menu switches between infinite clip, entire video and normal playback', async ({}, testInfo) => {
  const page = await context.newPage();
  try {
    await page.goto(new URL('learn.html?source=embed&videoId=TESTVIDEO01&start=12', learning.url()).href);
    const media = page.frameLocator('#player').locator('video');
    const drawer = page.frameLocator('#study-panel');
    await expect(media).toHaveAttribute('data-connected', 'true');
    await expect(drawer.locator('.cue')).toHaveCount(4);
    const toggle = page.locator('#repeat-toggle');
    const choose = async (mode: string) => {
      await toggle.click();
      await page.locator(`[data-repeat="${mode}"]`).click();
      await expect(toggle).toHaveAttribute('data-mode', mode);
    };
    const jump = (seconds: number) => media.evaluate((v: HTMLVideoElement, t) => {
      v.currentTime = t;
    }, seconds);
    await expect(page.locator('#elapsed')).toHaveText('0:12');
    await choose('clip');
    await expect(page.locator('#clip-range')).toHaveText('0:10.0 – 0:20.0');
    await expect(page.locator('#loop-count')).toHaveValue('Infinity');
    await expect(page.locator('#loop-next')).toBeDisabled();
    for (let i = 2; i <= 4; i++) {
      await expect.poll(() => media.evaluate((v: HTMLVideoElement) =>
        !v.paused && v.currentTime >= 10 && v.currentTime < 12)).toBe(true);
      await jump(20.1);
      await expect(page.locator('#loop-status')).toHaveText(i + '/∞');
    }
    await choose('video');
    await expect(page.locator('#loop-tools')).toBeHidden();
    await expect(drawer.locator('.in-clip')).toHaveCount(0);
    await expect(page.locator('#loop-count')).toHaveValue('3');
    await jump(44.7);
    await expect.poll(() => media.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime < 2)).toBe(true);
    await toggle.click();
    await expect(page.locator('#repeat-range')).toHaveText('0:10.0 – 0:20.0');
    await page.screenshot({path: testInfo.outputPath('repeat-menu.png')});
    await page.locator('[data-repeat="clip"]').click();
    await expect(page.locator('#clip-range')).toHaveText('0:10.0 – 0:20.0');
    await choose('off');
    await expect(page.locator('#loop-tools')).toBeHidden();
    await jump(22);
    await expect(page.locator('#elapsed')).toHaveText('0:22');
    await choose('video');
    await choose('off');
    await jump(44.7);
    await expect.poll(() => media.evaluate((v: HTMLVideoElement) => v.ended)).toBe(true);
    await expect(page.locator('#play')).toHaveAttribute('data-paused','true');
  } finally {
    await page.close();
  }
});

test('signing out hides the open study record and signing back in restores it', async () => {
  const meter = learning.locator('#study-passes');
  await expect(meter).toBeVisible();
  await learning.locator('#pass-complete').click();
  const before = await meter.locator('.pass-total').innerText();
  try {
    await learning.evaluate(() => chrome.storage.local.remove('sidenote:session'));
    await expect(panel.locator('#sign-in')).toBeVisible();
    await expect(meter).toBeHidden();
    await expect(learning.locator('#subtitles')).toBeHidden();
  } finally {
    await learning.evaluate(origin => chrome.storage.local.set({
      'sidenote:session': { value: 'e2e-session', origin },
    }), new URL(DEFAULT_HOSTED_URL).origin);
  }
  await expect(meter).toBeVisible();
  await expect(meter.locator('.pass-total')).toHaveText(before);
  await expect(panel.locator('#sign-in')).toBeHidden();
});
