export function validateBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('Enter a valid API address.');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('The API address must use HTTPS; localhost / 127.0.0.1 may use HTTP.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('The API address may not contain a user, password, query or fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

/** Chrome match patterns intentionally omit ports. */
export function getOriginPattern(baseUrl: string): string {
  const url = new URL(validateBaseUrl(baseUrl));
  return `${url.protocol}//${url.hostname}/*`;
}
