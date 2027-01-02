const MAX_REDIRECT_LENGTH = 200;

/**
 * Validates that a post-login/register redirect target is a strictly relative
 * in-app path, blocking open redirects (e.g. "https://evil.com", "//evil.com", "/\\evil.com").
 */
export function safeRedirectPath(raw: string | null | undefined, fallback = '/'): string {
  if (!raw || typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_REDIRECT_LENGTH) return fallback;
  if (!trimmed.startsWith('/')) return fallback;
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return fallback;
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return fallback;
  // Reject any accidental scheme injection like "/javascript:..." or encoded bypasses
  try {
    const parsed = new URL(trimmed, 'https://zandogo.local');
    if (parsed.origin !== 'https://zandogo.local') return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}
