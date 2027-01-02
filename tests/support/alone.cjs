// Loaded into a real start of SideLink, before anything else. That start may ask no
// keychain, start no other program and send nothing to the network.
const Module = require('node:module');
const childProcess = require('node:child_process');
const dgram = require('node:dgram');
const dns = require('node:dns/promises');
const net = require('node:net');
const { EventEmitter } = require('node:events');

const load = Module._load;
Module._load = function (name, ...rest) {
  if (name === 'keytar') throw new Error('The keychain must not be asked in a test.');
  return load.call(this, name, ...rest);
};
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const real = childProcess[name];
  childProcess[name] = (command, ...rest) => {
    if (/esbuild/.test(String(command))) return real(command, ...rest);
    throw new Error(`No other program in a test: ${command}`);
  };
}
// It listens, but it reaches nobody. The line is there so that a test can see that it tried.
dns.lookup = async (name) => { console.log(`No network in a test: ${name}`); throw new Error('No network in a test'); };
net.Socket.prototype.connect = () => { throw new Error('No network in a test'); };
dgram.createSocket = () => Object.assign(new EventEmitter(), { bind() {}, send() {}, close() {}, setBroadcast() {} });
