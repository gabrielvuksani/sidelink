# CLI Reference

This page is the practical command surface for local development, release prep, and recovery operations.

## Development

| Command | Description |
|---|---|
| `npm run setup` | Install dependencies and run the full verification suite |
| `npm run dev` | Start server in watch mode |
| `npm run web` | Start server once |
| `npm run desktop:easy` | One-command desktop launch |
| `npm run desktop:dev` | Build + preflight + Electron |
| `npm run desktop:smoke` | Launch packaged desktop build in smoke-test mode |

## Quality

| Command | Description |
|---|---|
| `npm run verify` | Run lint, tests, build, docs build, and doctor |
| `npm run lint` | Type-check project |
| `npm test` | Run the tests of the server, the website, the desktop app and the scripts |
| `npm run test:watch` | Run tests in watch mode |
| `npm run build` | Full production build |
| `npm run doctor` | Check the active runtime/toolchain state |

The Python programs have tests of their own, see [Contributing](/contributing). Those of the iPhone app run in the workflow `Native Verification`.

## Sources

| Command | Description |
|---|---|
| `npm run source:generate` | Regenerate the official source feed from `docs/source/apps/` |
| `npm run source:watch` | Watch `docs/source/apps/` and regenerate the official source feed automatically |

Use the source commands whenever you add or update a public IPA such as `Cortex.ipa`.

## Database

| Command | Description |
|---|---|
| `npm run db:bootstrap` | Bootstrap admin user |
| `npm run reset` | Delete the saved data of SideLink in this source folder |
| `npm run reset:fresh` | The same, and also that of the installed app |

Both name everything that goes and delete it only after you type `yes`. When nobody is at the keyboard, as in a script or on a build computer, they delete nothing. Add `-- --force` to do it without a question.

- `npm run reset` is about `tmp/desktop`. The installed app keeps its own data.
- `npm run reset:fresh` is also about the data folder of the installed app: `~/Library/Application Support/SideLink` on a Mac, `%APPDATA%\SideLink` on Windows and `~/.config/sidelink` on Linux.

Your SideLink login, accounts, apps, app files and saved sign-ins in there are gone then. Apps that are already on a phone stay there. Files that are not from SideLink stay, and so does what `npx sidelink` brought. Both commands leave a folder alone while SideLink runs on it, and when nothing in it shows that it is from SideLink. They do not touch another data folder that you chose.

The key that only such a folder has goes with it. When the key store does not let go of it, a note stays in the folder, and the next start or reset tries again. Folders from before 0.9.0 share one key. That one stays, because another folder may need it.

## iPhone App

| Command | Description |
|---|---|
| `npm run helper:build` | Build an archive of the iPhone app |
| `npm run helper:export` | Export a development-signed app file and local freshness receipt |
| `npm run helper:artifact` | Build an unsigned app file that can be signed again (release CI runs this from the verified tag commit) |
| `npm run icon:generate` | Generate desktop + iOS icons |

## Desktop Packaging

| Command | Description |
|---|---|
| `npm run desktop:package` | macOS directory package, on a Mac |
| `npm run desktop:package:win` | Windows directory package, on Windows |
| `npm run desktop:package:linux` | Linux directory package, on Linux |

Each one needs its own system, because the bundled Python programs are built for the computer they are made on. The release workflow builds all of them, each on a computer of its own.

## Packaging For npx

| Command | Description |
|---|---|
| `node scripts/npx/build-download.cjs` | Build what `npx sidelink` downloads, for the computer you are on. Its first lines say what it needs. One part is the iPhone app built from the same sources, with its receipt. Only a Mac can build that, with `npm run helper:artifact`, or you take both from the workflow run of that commit. On Linux it needs exactly Ubuntu 24.04 |
| `node scripts/npx/check-download.cjs <file>` | Get, start and remove that download in a folder of its own |
| `node scripts/npx/pack-starter.cjs <folder>` | Pack the npm package from the four downloads of a release |

## Release

| Command | Description |
|---|---|
| `bash scripts/release.sh vX.Y.Z --dry-run` | Make every check of a release, and change nothing |
| `bash scripts/release.sh vX.Y.Z` | Make the same checks, raise the version in `package.json` and `package-lock.json`, commit that and tag it. When both have the version already, only tag |

It does not push. Its last lines show the command for that, which sends `main` and this one tag.

## Recommended Release Sequence

1. `npm run verify`
2. Confirm `docs/source/apps/` contains the public IPAs you want uploaded
3. Run `npm run source:generate` if source metadata changed outside `verify`
4. Optionally run `npm run helper:export`, `npm run desktop:package`, and `npm run desktop:smoke` for a local packaging check
5. Push to `main` what belongs to the release. The next step stops when `main` is not the same here and on GitHub
6. Run `bash scripts/release.sh vX.Y.Z` with the new version, and then the push command that it shows. Only that push starts the release
7. When the release is out, put its `SidelinkHelper.ipa` and `SidelinkHelper.provenance.json` into `helper/`, write what is new in the iPhone app into `scripts/generate-source.cjs`, run `npm run source:generate` and push that to `main`
8. Start the `Docs` workflow on `main`
9. Download `npx-starter` from the workflow run of the release and publish it: `npm publish sidelink-X.Y.Z.tgz`

Installed SideLinks read the list of apps from `main`, and its link leads to the newest release. That is why step 7 comes after the release: before it, they would offer an iPhone app that nobody can download yet.

Step 9 comes after the release too. The npm package holds the checksums of the four `sidelink-npx` files, and `npx sidelink` gets them from there.

The local helper JSON sidecar is only a source/artifact freshness receipt and is never staged by the release script. The GitHub workflow validates the semver tag at the exact `origin/main` tip, builds a fresh helper on trusted macOS CI, and passes that IPA plus sidecar to every desktop build and the publisher.

Before building, CI integrity-checks official npm registry tarballs from `package-lock.json`, disables npm package lifecycle scripts, and installs Python inputs only from the hashes in `python-bundle/requirements-build.lock` and `python-bundle/requirements-identity-build.lock`, one for each bundled program. Source-runtime setup separately uses the hash-complete `python-bundle/requirements.lock` and verifies the resulting environment with `pip check`. CI then puts the publishable files into one folder, stops when an app would not find its update there (`scripts/check-update-files.cjs`), signs GitHub/Sigstore provenance for that folder and uploads it:

- the CI-built `SidelinkHelper.ipa`
- its `SidelinkHelper.provenance.json` freshness receipt
- every IPA under `docs/source/apps/`
- `sidelink-gnu-sources.zip`, the source packages of the bundled parts under a GNU license
- desktop artifacts for macOS, Windows, and Linux
- `sidelink-npx-<version>-<system>.tar.gz` for each of the four systems, which is what [`npx sidelink`](/npx) downloads
