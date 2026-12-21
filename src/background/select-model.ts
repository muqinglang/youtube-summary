import { getOriginPattern } from '../shared/endpoint';
import { getProvider } from '../shared/providers';
import type { AiProvider, Settings } from '../shared/types';
import { testConnection } from './ai-service';
import { AiError, IncompatibleModelError, readBounded } from './client';

/** Some project keys can use text generation but cannot list models. In that case
 * we can still probe the curated text presets. Never use a remote ID as a URL. */
async function openAiModels(apiKey: string): Promise<Set<string> | undefined> {
  const { baseUrl } = getProvider('openai')!;
  if (!(await chrome.permissions.contains({ origins: [getOriginPattern(baseUrl)] })))
    throw new AiError('Allow access to OpenAI to check this key.');
  try {
    const response = await fetch(baseUrl + '/models', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + apiKey },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
    });
    if (response.status === 401)
      throw new AiError('OpenAI rejected this API key. Check it and try again.');
    if (response.status === 429)
      throw new AiError('OpenAI is rate-limiting this key. Check your balance or try later.');
    if (!response.ok) return;
    const data: unknown = JSON.parse(await readBounded(response));
    if (!data || typeof data !== 'object' || !('data' in data) || !Array.isArray(data.data)) return;
    const ids = new Set<string>();
    for (const item of data.data) {
      if (item && typeof item.id === 'string') ids.add(item.id);
    }
    return ids;
  } catch (error) {
    if (error instanceof AiError) throw error;
    return;
  }
}

/** Verify before saving. Only the selected model ID goes back to the panel. */
export async function selectModel(
  current: Settings,
  providerId: AiProvider,
  newKey?: string,
): Promise<string> {
  const provider = getProvider(providerId);
  if (!provider) throw new AiError('Choose a supported AI provider.');
  const sameProvider = current.provider === provider.id && current.baseUrl === provider.baseUrl;
  const apiKey = newKey?.trim() || (sameProvider ? current.apiKey : '');
  if (!apiKey || apiKey.length > 8192 || /\s/.test(apiKey))
    throw new AiError('Enter a valid API key for this provider.');
  const available = provider.id === 'openai' ? await openAiModels(apiKey) : undefined;
  const candidates = provider.models.filter((model) => !available || available.has(model.id));
  if (!candidates.length)
    throw new AiError('This key has no supported text model. Check its model permissions.');

  // Retain a working selection when rechecking a saved key. A replacement key
  // always starts fresh, regardless of the previous account's permissions.
  if (!newKey && sameProvider)
    candidates.sort((a, b) => Number(b.id === current.model) - Number(a.id === current.model));
  const signal = AbortSignal.timeout(22_000);
  let reason = '';
  for (const model of candidates.slice(0, 3)) {
    try {
      await testConnection(
        { ...current, provider: provider.id, baseUrl: provider.baseUrl, apiKey, model: model.id },
        signal,
        true,
      );
      return model.id;
    } catch (error) {
      if (signal.aborted) throw new AiError('Model check timed out. Try again.');
      if (!(error instanceof IncompatibleModelError)) throw error;
      reason = error.message;
    }
  }
  throw new AiError(`No tested model worked. ${reason}`);
}
