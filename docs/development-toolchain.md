# Development toolchain

Use the Node version in `.nvmrc` (22.23.1) and the npm version in
`package.json#packageManager` (11.17.0). The supported host runtime is Node
22.12 or newer within the Node 22 release line. `.npmrc` rejects unsupported
Node versions during installation instead of continuing with an incompatible
native dependency. Keep `package-lock.json`; it records the exact dependencies.

With nvm available:

```sh
nvm install
nvm use
npx --yes --package=npm@11.17.0 -c 'npm ci'
npm run node:preflight
```

The explicit npm package invocation avoids depending on the npm version bundled
with Node. Do not regenerate the lock with a different npm version to work around
an installation error. `npm ci` also runs the existing system preflight, which
creates the project-local Python environment from the checked-in hashed locks.
Read its output: a successful npm installation does not prove every external
device prerequisite is available.

For a JavaScript-only installation, `npm ci --ignore-scripts` deliberately skips
dependency installers and the Python/system preflight. It is not the complete
setup: Electron and other native dependencies may still need their installers.

## Node and Electron native modules

Host commands (`web`, tests and database scripts) run under Node. Desktop commands
run the service inside Electron. Their `better-sqlite3` bindings use different
ABIs even when both runtimes embed the same major version of Node.

The normal commands already select the appropriate binding:

```sh
npm test                     # runs node:preflight first
npm run desktop:dev           # runs desktop:preflight before Electron
npm run node:preflight        # restore Node after a desktop check
```

Each preflight opens an in-memory SQLite database in its actual target runtime.
If needed, it selects a bundled prebuild matching both the installed package
version and runtime ABI, then verifies it again. Bundles belong under
`prebuilds/better-sqlite3-<version>/<platform>-<arch>/`; old unversioned bundles
are not trusted merely because they load.

Otherwise Node runs the locked package's normal installer and Electron uses
`electron-builder install-app-deps` to target Electron. These installers try
upstream prebuilds before compiling. Platforms without a matching upstream
prebuild need a working C++ build toolchain. A successful host Node build is not
an Electron check.

Both runtimes currently share one binding location in `node_modules`. Run their
preflights sequentially; do not switch the binding while starting tests and a
desktop process concurrently from the same checkout. No custom loader or ABI
override is required.
