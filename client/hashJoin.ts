const JOIN_HASH_REGEX = /^#?\/?join\/([A-Za-z0-9]{4,12})$/i;

/**
 * Extract a lobby invite code from a URL hash like `#join/AB3K7P`.
 */
export function parseJoinHash(hash: string | null | undefined): string | null {
  const raw = String(hash ?? '').trim();
  const match = raw.match(JOIN_HASH_REGEX);
  return match?.[1] ? match[1].toUpperCase() : null;
}

/**
 * Format a shareable `#join/<CODE>` hash or full invite URL.
 */
export function formatJoinHash(code: string, baseUrl?: string): string {
  const clean = String(code ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const hash = `#join/${clean}`;
  if (!baseUrl) return hash;
  return `${baseUrl.replace(/\/+$/, '')}/${hash}`;
}
