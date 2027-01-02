// What a page may load. The desktop app gets the server's page with the server's rule on it,
// and a browser goes by every rule it gets, so there must be only one.
import { describe, expect, it } from 'vitest';
import { contentRules, withDesktopRules } from '../src/shared/content-rules';

const REST = "connect-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const SERVER = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; ${REST}`;
const DESKTOP = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; ${REST}`;

describe('what a page may load', () => {
  it('is the same for both, but only the desktop app shows the pictures of a source', () => {
    expect(contentRules({ showsSourcePictures: false })).toBe(SERVER);
    expect(contentRules({ showsSourcePictures: true })).toBe(DESKTOP);
  });

  it.each(['Content-Security-Policy', 'content-security-policy', 'CONTENT-SECURITY-POLICY'])('the desktop app leaves only its own rule when the server writes %s', (name) => {
    expect(withDesktopRules({ [name]: [SERVER], 'X-Frame-Options': ['DENY'] }, true)).toEqual({ 'Content-Security-Policy': [DESKTOP], 'X-Frame-Options': ['DENY'] });
  });

  it('gives a page without headers its rule too', () => {
    expect(withDesktopRules(undefined, true)).toEqual({ 'Content-Security-Policy': [DESKTOP] });
  });

  it.each(['Set-Cookie', 'set-cookie'])('keeps the cookies of SideLink, and none of the host of a picture that writes %s', (name) => {
    expect(withDesktopRules({ [name]: ['a=1'] }, true)).toHaveProperty([name], ['a=1']);
    expect(withDesktopRules({ [name]: ['a=1'] }, false)).toEqual({ 'Content-Security-Policy': [DESKTOP] });
  });
});
