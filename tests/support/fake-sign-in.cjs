// Loaded into a real start of SideLink after alone.cjs. It stands in for Apple, and for a renewal
// that needs a sign-in. Each password that would go to Apple becomes a line in FAKE_APPLE_LOG.
const Module = require('node:module');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');

const refuse = childProcess.spawn;
childProcess.spawn = (command, args = [], options) => {
  // As a script, or as the finished program of a build.
  const line = [command, ...args].join(' ');
  const isSignIn = line.includes('gsa-auth');
  if (!isSignIn && !/identity-helper|sidelink-identity/.test(line)) return refuse(command, args, options);
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
  const answer = (said) => setImmediate(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(said))); child.emit('close', 0); });
  const read = (input) => {
    if (!isSignIn) return answer({ password: 'b3Rw', machine: 'bWFjaGluZQ==' });
    const { command: what, username } = JSON.parse(input);
    if (what === 'app_tokens') return answer({ error: false, token: 'token' });
    fs.appendFileSync(process.env.FAKE_APPLE_LOG, `${process.pid} ${what} ${username}\n`);
    // Without this Apple never answers.
    if (process.env.FAKE_APPLE_ANSWERS) answer({ error: false, adsid: 'adsid', idms_token: 'idms', sk: 'sk', c: 'c', auth_type: '' });
  };
  child.stdin = Object.assign(new EventEmitter(), { write: read, end(input) { if (input) read(input); } });
  return child;
};

const load = Module._load;
Module._load = function (name, ...rest) {
  const real = load.call(this, name, ...rest);
  if (name.endsWith('/mac-library')) return { ...real, getMacLibrary: async () => 'a made-up library' };
  if (name.endsWith('/developer-services')) {
    const { ProvisioningError } = load.call(this, '../utils/errors', ...rest);
    return { ...real, AppleDeveloperServicesClient: class {
      constructor(session) { this.session = session; }
      async listTeams() {
        if (this.session.sessionToken === 'old') throw new ProvisioningError('APPLE_SESSION_EXPIRED', 'expired');
        return [{ teamId: 'TEAM', name: 'Owner', type: 'Individual', memberships: [] }];
      }
    } };
  }
  if (name.endsWith('/context') && real.createAppContextAsync) {
    return { ...real, createAppContextAsync: async (options) => {
      const ctx = await real.createAppContextAsync(options);
      // What a renewal does first.
      for (const { id } of ctx.db.listAppleAccounts()) {
        ctx.appleAccounts.refreshAuth(id).then(() => console.log('renewal: signed in'), (error) => console.log(`renewal: ${error.code ?? error.stack}`));
      }
      return ctx;
    } };
  }
  return real;
};
