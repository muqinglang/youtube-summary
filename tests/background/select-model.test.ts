import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectModel } from '../../src/background/select-model';
import { DEFAULT_SETTINGS } from '../../src/background/settings';

const list = (...ids: string[]) => Response.json({ data: ids.map((id) => ({ id })) });
const chat = (content = '{"ok":true}') =>
  Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
const current = { ...DEFAULT_SETTINGS, apiKey: 'previous-key' };

describe('automatic model selection', () => {
  const transport = vi.fn<typeof fetch>();
  const contains = vi.fn();
  beforeEach(() => {
    transport.mockReset();
    contains.mockReset().mockResolvedValue(true);
    vi.stubGlobal('chrome', { permissions: { contains } });
    vi.stubGlobal('fetch', transport);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('checks the new key against the fixed endpoint and prefers a compatible mini model', async () => {
    transport
      .mockResolvedValueOnce(list('gpt-image-1', 'gpt-4.1', 'gpt-5.4-mini'))
      .mockResolvedValueOnce(chat());
    expect(await selectModel(current, 'openai', 'replacement')).toBe('gpt-5.4-mini');
    expect(transport.mock.calls[0]).toEqual([
      'https://api.openai.com/v1/models',
      {
        method: 'GET',
        headers: { Authorization: 'Bearer replacement' },
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        signal: expect.any(AbortSignal),
      },
    ]);
    const [url, init] = transport.mock.calls[1]!;
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer replacement' });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'gpt-5.4-mini',
      max_completion_tokens: 256,
      store: false,
    });
    expect(init?.body).not.toContain('temperature');
  });

  it('keeps an existing working model when rechecking a saved key', async () => {
    transport
      .mockResolvedValueOnce(list('gpt-5.4-mini', current.model))
      .mockResolvedValueOnce(chat());
    expect(await selectModel(current, 'openai')).toBe(current.model);
  });

  it('tries the next candidate on unavailable models or incorrect JSON', async () => {
    transport
      .mockResolvedValueOnce(list('gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-4.1'))
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(chat('wrong'))
      .mockResolvedValueOnce(chat());
    expect(await selectModel(current, 'openai', 'new-key')).toBe('gpt-4.1');
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it('limits a connection to three short model checks even if more are available', async () => {
    transport
      .mockResolvedValueOnce(list('gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-4.1-mini', 'gpt-4.1'))
      .mockImplementation(() => Promise.resolve(chat('invalid')));
    await expect(selectModel(current, 'openai', 'new-key')).rejects.toThrow(/No tested model/);
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it('allows keys with generation permission but no list permission', async () => {
    transport
      .mockResolvedValueOnce(new Response('', { status: 403 }))
      .mockResolvedValueOnce(chat());
    expect(await selectModel(current, 'openai', 'new-key')).toBe('gpt-5.4-mini');
  });

  it.each([401, 429])('stops immediately on HTTP %i', async (status) => {
    transport.mockResolvedValueOnce(new Response('previous-key', { status }));
    await expect(selectModel(current, 'openai')).rejects.not.toThrow('previous-key');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('stops on a missing endpoint permission and reports the reason', async () => {
    transport
      .mockResolvedValueOnce(list('gpt-5.4-mini', 'gpt-4.1'))
      .mockResolvedValueOnce(Response.json({ error: { message: 'Missing write scope' } }, { status: 403 }));
    await expect(selectModel(current, 'openai')).rejects.toThrow(/Missing write scope/);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('still tries another model when access is denied for one specific model', async () => {
    transport
      .mockResolvedValueOnce(list('gpt-5.4-mini', 'gpt-4.1'))
      .mockResolvedValueOnce(Response.json({ error: { message: 'No access to this model' } }, { status: 403 }))
      .mockResolvedValueOnce(chat());
    expect(await selectModel(current, 'openai', 'replacement')).toBe('gpt-4.1');
  });

  it('stops on rate limits during a check and never tries more expensive models', async () => {
    transport
      .mockResolvedValueOnce(list('gpt-5.4-mini', 'gpt-4.1'))
      .mockResolvedValueOnce(new Response('', { status: 429 }));
    await expect(selectModel(current, 'openai', 'new-key')).rejects.toThrow(/rate-limiting/);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not probe unrelated models or reuse another provider’s key', async () => {
    transport.mockResolvedValueOnce(list('gpt-image-1', 'whisper-1', 'text-embedding-3-large'));
    await expect(selectModel(current, 'openai')).rejects.toThrow(/no supported text model/);
    await expect(selectModel(current, 'deepseek')).rejects.toThrow(/API key/);
    await expect(selectModel(current, 'custom')).rejects.toThrow(/supported AI provider/);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when permission is missing', async () => {
    contains.mockResolvedValueOnce(false);
    await expect(selectModel(current, 'openai')).rejects.toThrow(/Allow access/);
    expect(transport).not.toHaveBeenCalled();
  });
});
