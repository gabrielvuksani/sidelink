// A SideLink that answers the real calls of the page by hand, in any order.
import { vi } from 'vitest';

export interface Asked {
  /** Such as "GET /devices". */
  what: string;
  body: unknown;
  headers: Record<string, string>;
  answer: (data: unknown, more?: { version?: string }) => Promise<void>;
  refuse: (status: number, error: string) => Promise<void>;
  /** No answer comes at all. */
  lose: () => Promise<void>;
}

// Kept, because a test may stop the clock.
const soon = setImmediate;
/** Lets everything that waits for an answer go on. */
export const settle = async () => { for (let turn = 0; turn < 3; turn += 1) await new Promise((done) => { soon(done); }); };

export function answerByHand() {
  const asked: Asked[] = [];
  vi.stubGlobal('document', { cookie: '', visibilityState: 'visible' });
  vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
    const send = (status: number, content: unknown, version?: string) => {
      resolve(new Response(JSON.stringify(content), { status, headers: { 'Content-Type': 'application/json', ...(version ? { ETag: version } : {}) } }));
      return settle();
    };
    const path = url.replace(/^\/api/, '');
    asked.push({
      what: `${init.method} ${path}`,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
      headers: (init.headers ?? {}) as Record<string, string>,
      // This one address gives its content without anything around it.
      answer: (data, { version } = {}) => send(200, path === '/sources/self-hosted' && init.method === 'GET' ? data : { ok: true, data }, version),
      refuse: (status, error) => send(status, { ok: false, error }),
      lose: () => { reject(new TypeError('Failed to fetch')); return settle(); },
    });
  }));
  /** The requests of one kind, the oldest first. */
  const of = (what: string) => asked.filter((request) => request.what === what);
  return { asked, of };
}
