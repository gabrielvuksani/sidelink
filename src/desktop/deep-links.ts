export interface DeepLink {
  action: string;
  params: Record<string, string>;
}

export const PROTOCOL = 'sidelink'; // sidelink:// deep links
const PREFIX = `${PROTOCOL}://`;

/** Windows and Linux start SideLink with the link as an argument. */
export function deepLinkIn(argv: string[]): string | undefined {
  return argv.find((arg) => arg.startsWith(PREFIX));
}

export function parseDeepLink(url: string): DeepLink | null {
  if (!url.startsWith(PREFIX) || !URL.canParse(url)) return null;
  const parsed = new URL(url);
  return {
    action: parsed.hostname || parsed.pathname.replace(/^\//, ''),
    params: Object.fromEntries(parsed.searchParams),
  };
}

/**
 * Links wait here until a page takes them. A page that is still loading or signed out takes
 * none, so `announce` can go unheard and the links stay.
 */
export function createDeepLinks(announce: () => void) {
  let waiting: DeepLink[] = [];
  return {
    add(link: DeepLink): void {
      waiting.push(link);
      announce();
    },
    take(): DeepLink[] {
      const links = waiting;
      waiting = [];
      return links;
    },
  };
}
