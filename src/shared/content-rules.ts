/**
 * What a page of SideLink may load. The same for the server and the desktop app, with one
 * difference: only the desktop app shows the pictures of a source. In a browser the page
 * shows a sign of its own there, so opening it tells nobody's server about it.
 */
export function contentRules({ showsSourcePictures }: { showsSourcePictures: boolean }): string {
  return [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data:${showsSourcePictures ? ' https:' : ''}`,
    "connect-src 'self'", "font-src 'self'", "object-src 'none'", "frame-ancestors 'none'", "base-uri 'self'", "form-action 'self'",
  ].join('; ');
}

/**
 * The headers of an answer for the desktop app. Two rules would both count, and the stricter
 * one of the server would hide the pictures. So that one goes, however its name is written.
 * The host of a picture gets no cookie either, so it cannot know the same computer again.
 */
export function withDesktopRules(headers: Record<string, string[]> | undefined, isFromSideLink: boolean): Record<string, string[]> {
  const left = isFromSideLink ? ['content-security-policy'] : ['content-security-policy', 'set-cookie'];
  const others = Object.entries(headers ?? {}).filter(([name]) => !left.includes(name.toLowerCase()));
  return { ...Object.fromEntries(others), 'Content-Security-Policy': [contentRules({ showsSourcePictures: true })] };
}
