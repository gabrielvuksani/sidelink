import net, { type AddressInfo } from 'node:net';
import type { Server } from 'node:http';

const MAX_PORTS = 20;

/**
 * Starts the server on `wanted`, or on the next free port when another program
 * has that one. `taken` says so, because paired iPhones only know `wanted`.
 * Port 0 means any free port.
 */
export async function listenOnFreePort(server: Server, wanted: number, host: string): Promise<{ port: number; taken: boolean }> {
  for (let port = wanted; port < wanted + MAX_PORTS && port <= 65_535; port += 1) {
    // macOS lets us listen on every address while another program has this port
    // on 127.0.0.1 only. That program would then get this computer's requests.
    if (port !== 0 && !(await tryListen(net.createServer(), port, '127.0.0.1', true))) continue;
    if (await tryListen(server, port, host)) {
      return { port: (server.address() as AddressInfo).port, taken: port !== wanted };
    }
  }
  throw new Error(`Other programs use every port from ${wanted} to ${wanted + MAX_PORTS - 1}. Quit one of them, then start SideLink again`);
}

function tryListen(server: net.Server, port: number, host: string, onlyCheck = false): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const failed = (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || (onlyCheck && error.code === 'EACCES')) resolve(false);
      else reject(error);
    };
    server.once('error', failed);
    server.listen(port, host, () => {
      server.off('error', failed);
      if (onlyCheck) server.close(() => resolve(true));
      else resolve(true);
    });
  });
}
