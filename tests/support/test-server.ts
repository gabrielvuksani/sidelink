// The whole server on a free port, with the three kinds of visitors it knows:
// a signed-in page, a paired phone and SideLink's own desktop window.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { createApp } from '../../src/server/app';
import { createAppContext, type AppContext } from '../../src/server/context';
import { consumePairingCode, createPairingCode } from '../../src/server/services/helper-pairing-service';
import { localRequest } from './local-request';
import { createEncryptionProvider } from './encryption';

type Headers = Record<string, string>;

export interface TestServer {
  ctx: AppContext;
  root: string;
  request: Awaited<ReturnType<typeof localRequest>>;
  /** Signs in again and gives the headers a page of that session sends. */
  signIn(): Promise<Headers>;
  page: Headers;
  phone: Headers;
  desktop: Headers;
  password: string;
  close(): void;
}

export async function startTestServer(): Promise<TestServer> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidelink-test-server-'));
  const ctx = createAppContext({ dataDir: root, encryption: createEncryptionProvider('a made-up secret'), allowPhysicalDeviceIO: false });
  const desktopToken = crypto.randomBytes(32).toString('hex');
  // The page token is only asked for outside tests.
  vi.stubEnv('NODE_ENV', 'production');
  const app = createApp(ctx, { internalToken: desktopToken });
  vi.unstubAllEnvs();
  const request = await localRequest(app);
  const password = 'made-up password';
  await ctx.auth.setupAdmin('owner', password);

  const signIn = async (): Promise<Headers> => {
    const answer = await request.post('/api/auth/login').send({ username: 'owner', password });
    const session = String(answer.headers['set-cookie']).match(/sidelink_session=[^;]+/)![0];
    const token = String((await request.get('/api/system/scheduler').set('Cookie', session)).headers['set-cookie']).match(/_csrf=([^;]+)/)![1];
    return { Cookie: `${session}; _csrf=${token}`, 'x-csrf-token': token };
  };

  return {
    ctx, root, request, signIn, password,
    page: await signIn(),
    phone: { 'x-sidelink-helper-token': consumePairingCode(ctx, createPairingCode(ctx).code)!.token },
    desktop: { Authorization: `Bearer ${desktopToken}` },
    close() {
      ctx.shutdown();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
