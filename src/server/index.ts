// ─── Server Entry Point ──────────────────────────────────────────────
// Bootstrap the HTTP server, start background services, handle shutdown.

import { createAppContextAsync } from './context';
import { createApp } from './app';
import { DatabaseDamagedError, DatabaseQuarantinedError, OtherDatabaseError } from './state/database';
import { recoverStalledJobs } from './pipeline';
import { closeAllSSE } from './routes';
import { removeSigningLeftovers } from './signing';
import { getDefaultDataDir, getPlatformDisplayName, MissingPartsError, throwWhenPartsAreMissing } from './utils/paths';
import { DEFAULTS } from '../shared/constants';
import type * as net from 'node:net';
import os from 'node:os';
import { startDiscoveryBroadcaster } from './utils/discovery';
import { KeychainUnansweredError, SavedKeyError } from './utils/keychain';
import { listenOnFreePort } from './utils/listen';
import { createWebServer } from './utils/web-server';
import { OldAppError, RunsAlreadyError, throwWhenRemoved, type DataFolderHold } from './utils/only-one';
import { FolderError, readSetting } from '../shared/folder';

const PREFERRED_PORT = parseInt(readSetting(['SIDELINK_PORT', 'PORT']) ?? String(DEFAULTS.port), 10);
const HOST = readSetting(['SIDELINK_HOST', 'HOST']) ?? '0.0.0.0';

// Ensure SIDELINK_APP_VERSION is always populated so auth-service migrations
// key off the correct app version. Prefer a value already set by a caller
// (Electron main process), then npm_package_version, then the package.json
// resolved at runtime — which works in dev but not in webpack/esbuild bundles
// where package.json is stripped from the graph.
if (!process.env.SIDELINK_APP_VERSION) {
  if (process.env.npm_package_version) {
    process.env.SIDELINK_APP_VERSION = process.env.npm_package_version;
  } else {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const pkg = require('../../package.json') as { version?: string };
      if (pkg?.version) process.env.SIDELINK_APP_VERSION = pkg.version;
    } catch {
      // Bundled build: caller must set SIDELINK_APP_VERSION explicitly.
      console.warn('[server] SIDELINK_APP_VERSION unset and package.json unresolved; auth migrations will skip version tracking.');
    }
  }
}

if (Number.isNaN(PREFERRED_PORT) || PREFERRED_PORT < 1 || PREFERRED_PORT > 65535) {
  console.error(`Invalid port: ${readSetting(['SIDELINK_PORT', 'PORT'])}`);
  process.exit(1);
}

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  process.exit(1);
});

/** For `npx sidelink`, which says these things in its own words. When it is gone already, nobody has to hear them. */
function tellStarter(message: { page: string; takenPort: number | null } | { setupCode: string } | { stopping: true }, then = () => {}): void {
  if (process.connected) process.send?.(message, undefined, undefined, then);
  else then();
}

let hold: DataFolderHold | undefined;

async function main() {
  console.log('─── SideLink ─────────────────────────────────────');
  console.log(`  System: ${getPlatformDisplayName()}`);

  const dataDir = getDefaultDataDir();
  // A removal takes the parts away too, so this comes first.
  throwWhenRemoved();
  throwWhenPartsAreMissing();

  // Until it runs, there is nothing to stop in order.
  let stop: () => void = () => tellStarter({ stopping: true }, () => hold?.endProgram());
  // Started by `npx sidelink`, it ends when that one does.
  process.once('disconnect', () => stop());

  let signalled = false;
  const onSignal = () => {
    if (signalled) {
      // Second signal → force exit immediately
      console.log('Stopped at once.');
      process.exit(1);
    }
    signalled = true;
    stop();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  // The window it runs in was closed.
  process.on('SIGHUP', onSignal);

  // Create context (DI container) — async for keychain-backed encryption
  const ctx = await createAppContextAsync({
    dataDir,
    starter: { version: process.env.SIDELINK_APP_VERSION ?? '0.0.0', startedBy: process.env.SIDELINK_STARTED_BY === 'npx' ? 'npx' : 'web' },
    onHold(taken) {
      hold = taken;
      process.once('exit', () => taken.release());
      taken.onStopRequest(() => stop());
    },
  });

  const purged = await removeSigningLeftovers();
  if (purged > 0) {
    console.log(`  Deleted ${purged} old signing folder${purged === 1 ? '' : 's'}`);
  }

  // Recover any jobs that were interrupted by a restart
  const recovered = recoverStalledJobs(ctx.db, ctx.logs);
  if (recovered > 0) {
    console.log(`  SideLink was stopped while ${recovered} task${recovered === 1 ? '' : 's'} ran. Start ${recovered === 1 ? 'it' : 'them'} again`);
  }

  // Start background services
  ctx.devices.startPolling();
  ctx.scheduler.start();
  void ctx.sources.fetchOwnOnce();
  void ctx.ipas.reconnectApps();

  // Create Express app
  const app = createApp(ctx);

  // Track open connections for graceful drain
  const connections = new Set<net.Socket>();

  // Start HTTP server
  const server = createWebServer(app);
  const { port, taken } = await listenOnFreePort(server, PREFERRED_PORT, HOST);

  // Stopping has to work before anybody hears that SideLink runs.
  const stopDiscovery = startDiscoveryBroadcaster({
    name: `SideLink (${os.hostname()})`,
    port,
  });

  server.on('connection', (socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });

  // Graceful shutdown with connection draining
  let shuttingDown = false;

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    tellStarter({ stopping: true });
    console.log('\nStopping...');

    // Close all SSE connections cleanly before stopping the server
    closeAllSSE();
    stopDiscovery();

    // Stop accepting new connections; finish in-flight requests
    server.close(() => {
      ctx.shutdown();
      console.log('Stopped.');
      process.exit(0);
    });

    // Destroy idle keep-alive connections so server.close() can finish
    for (const socket of connections) {
      // If the socket has no outstanding response, destroy it now.
      // Active responses will finish naturally, then the socket closes.
      if (!socket.writableLength) {
        socket.destroy();
      }
    }

    // Force exit after 3 seconds if drain hasn't completed. tsx watch
    // sends SIGINT and waits ~5s before SIGKILL, so an 8-second watchdog
    // would always lose the race ("Previous process hasn't exited yet.
    // Force killing..." in the dev log). Three seconds is enough time
    // for SSE socket destroys + server.close drain on a healthy shutdown.
    setTimeout(() => {
      console.error('Stopping took too long, so SideLink ended at once.');
      process.exit(1);
    }, 3_000).unref();
  };

  stop = shutdown;

  if (taken) {
    ctx.portTaken = PREFERRED_PORT;
    console.log(`  Another program uses port ${PREFERRED_PORT}, so SideLink uses ${port}.`);
    console.log(`  Paired iPhones cannot connect until ${PREFERRED_PORT} is free and SideLink is restarted.`);
  }
  const isEveryAddress = HOST === '0.0.0.0' || HOST === '::';
  const page = `http://${isEveryAddress ? 'localhost' : HOST.includes(':') ? `[${HOST}]` : HOST}:${port}`;
  console.log(`  SideLink runs on ${page}`);
  console.log(`  Its data is in ${ctx.dataDir}`);
  hold?.announce(page);
  tellStarter({ page, takenPort: taken ? PREFERRED_PORT : null });
  ctx.auth.offerSetupCode((code) => {
    tellStarter({ setupCode: code });
    console.log(`  No login yet. Open http://localhost:${port} on this computer to create it,`);
    console.log(`  or use this setup code from another computer: ${code}`);
  });
  console.log('──────────────────────────────────────────────────');
}

main().catch(err => {
  // These already say everything the person needs to know.
  const isDamaged = err instanceof DatabaseQuarantinedError || err instanceof DatabaseDamagedError;
  if (isDamaged || err instanceof OtherDatabaseError || err instanceof SavedKeyError || err instanceof RunsAlreadyError || err instanceof OldAppError || err instanceof MissingPartsError || err instanceof FolderError) console.error(`\n${err.message}\n`);
  else console.error('Fatal error:', err);
  // A removal never goes through a link.
  if (isDamaged && !(err instanceof DatabaseDamagedError && err.isLinked) && process.env.SIDELINK_STARTED_BY === 'npx') console.error('If you have no such copy, npx sidelink remove --with-data deletes what is left. The next start then begins again.\n');
  if (err instanceof KeychainUnansweredError) hold?.endProgram();
  process.exit(1);
});
