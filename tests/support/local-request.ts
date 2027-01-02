import http, { type RequestListener } from 'node:http';
import supertest from 'supertest';
import { createWebServer } from '../../src/server/utils/web-server';

type Client = ReturnType<typeof supertest>;

// Some tests send 300 requests at once, and macOS resets connections once 128
// wait for one server. The rest take turns.
const agent = new http.Agent({ maxSockets: 64 });

/**
 * supertest listens on every address by default. macOS can then hand it a port
 * another program already holds on 127.0.0.1, and that program answers the test.
 */
export async function localRequest(app: RequestListener): Promise<Client> {
  const server = createWebServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  return new Proxy(supertest(server), {
    get(client, name: keyof Client) {
      const send = client[name];
      return typeof send === 'function' ? (url: string) => (send as Client['get'])(url).agent(agent) : send;
    },
  });
}
