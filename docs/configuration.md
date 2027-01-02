# Configuration

This page covers the settings, paths, and environment variables that matter for running SideLink locally, building the iPhone app, publishing docs, and shipping releases.

## Core Runtime Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `SIDELINK_PORT` | `4010` | The port SideLink uses, also in the desktop app. Paired iPhones look for SideLink on this port. When another program has it, SideLink takes the next free one and says so |
| `SIDELINK_HOST` | `0.0.0.0` | Address SideLink listens on. `127.0.0.1` keeps it to this computer, and then no iPhone can reach it |
| `SIDELINK_DATA_DIR` | `tmp/desktop` in a source checkout, the user data folder in the packaged app and [with npx](/npx) | Local database, sessions, uploads, and runtime state. It has to be a new or an empty folder, or one SideLink used before |
| `SIDELINK_UPLOAD_DIR` | `uploads` in the data directory | Where app files are kept, as a complete path. SideLink does not start with one that is not complete, or with a folder that it uses for something else, such as `programs` |
| `SIDELINK_CLIENT_DIR` | auto-detected | Built client path when serving production assets |
| `SIDELINK_SERVER_NAME` | `SideLink` | Name a paired iPhone shows for this computer |
| `SIDELINK_SIGNING_STRATEGY` | `auto` | `native` signs with `codesign` on a Mac, `typescript` with SideLink's own signer. `auto` picks one |

Up to 0.8.6, a `SIDELINK_UPLOAD_DIR` such as `archive` was looked for in the folder where SideLink was started. Set it to the complete path of that same folder, and SideLink finds the files there.

App files belong to the folder SideLink uses now. When you move the data directory, or choose another `SIDELINK_UPLOAD_DIR` and put the files there, SideLink finds them at its next start. A file you leave in the old folder still works. Delete it there yourself when you no longer need it, because SideLink deletes only in its own folder. While an app file is on its way, it is in the folder `unfinished` there, which SideLink makes and empties. A copy of the data directory uses its own files too, unless both use the same `SIDELINK_UPLOAD_DIR`.

An empty `SIDELINK_PORT`, `SIDELINK_HOST`, `SIDELINK_DATA_DIR` or `SIDELINK_UPLOAD_DIR` counts as not set. Only `npx sidelink` stops at an empty `SIDELINK_DATA_DIR`, so a removal never takes another folder than you meant.

## Apple And iPhone App Variables

| Variable | Purpose |
| --- | --- |
| `SIDELINK_TEAM_ID` | Preferred Apple team for building the iPhone app |
| `SIDELINK_HELPER_PROJECT_DIR` | Another folder for the project of the iPhone app |
| `SIDELINK_HELPER_SCHEME` | Another Xcode scheme for building the iPhone app |
| `SIDELINK_HELPER_TOKEN` | A fixed token for a paired iPhone. A reset does not end it: change or remove this setting |
| `SIDELINK_HELPER_BACKEND_URL` | Address given to an iPhone when it pairs, instead of the one SideLink works out |
| `SIDELINK_HELPER_IPA_PATH` | Use this app file for the iPhone app instead of the packaged or exported one |
| `SIDELINK_HELPER_BUNDLE_ID` | Bundle ID for your own build of the iPhone app |
| `SIDELINK_HELPER_EXPORT_OPTIONS_PLIST` | Your own export options for that build |

## Security And Bootstrap

| Variable | Purpose |
| --- | --- |
| `SIDELINK_ADMIN_USERNAME` | Bootstrap username for the manual `npm run db:bootstrap` flow |
| `SIDELINK_ADMIN_PASSWORD` | Bootstrap password for the manual `npm run db:bootstrap` flow |
| `SIDELINK_ENCRYPTION_KEY` | At least 16 characters. SideLink locks saved data with this instead of the key in the keychain, whatever else is set. Keep it: with another key SideLink does not start, because it could not open your saved Apple Accounts. A shorter key works only for data it has locked before |
| `ENCRYPTION_SECRET` | The older name of that setting. SideLink uses it only for data it has locked before |
| `SIDELINK_DISABLE_KEYCHAIN` | `1` never asks the keychain and uses a key made from this computer's details. Meant for tests. It cannot open data that was locked with the keychain's key |

## Important Paths

| Path | What it is for |
| --- | --- |
| `tmp/desktop/` | Local database, uploads, sessions, and runtime data during development |
| `programs/` in the data directory | SideLink itself, when `npx sidelink` brought it. Everything else there is data |
| `running.lock` and `running.json` in the data directory | Keep a second SideLink from starting on the same data, and say where the page of the first one is |
| `apple-identity.json` in the data directory | How Apple recognises this computer. Keep it private and keep it with the database |
| `tmp/helper/` | The exported iPhone app |
| `helper/` | Local packaging fallback plus JSON freshness receipt; release CI rebuilds the published iPhone app from the verified tag |
| `docs/source/apps/` | Public app drop zone for the official source feed |
| `docs/source/source.json` | Canonical generated source manifest |
| `docs/source.json` | Copy of the generated source manifest at the docs root |

## Official Source Configuration

The official source feed is generated from `docs/source/apps/`.

Important rules:

1. Drop each `.ipa` into `docs/source/apps/`.
2. Add an optional same-name JSON override for human-friendly metadata.
3. Run `npm run source:generate`.
4. Tag and release.
5. GitHub Actions uploads every app file in `docs/source/apps/` as release assets.

Canonical feed URL:

`https://raw.githubusercontent.com/gabrielvuksani/sidelink/main/docs/source/source.json`

## Docs Publishing

The docs site is a GitHub Pages project site.

- local preview uses `/`
- GitHub Actions builds use the repository sub-path automatically
- published URL: `https://gabrielvuksani.github.io/sidelink/`

::: tip Required repository setting
In GitHub repository Settings -> Pages, set `Build and deployment > Source` to `GitHub Actions`.
:::

## The iPhone App's Project

Its Xcode project is generated from:

- `ios-helper/SidelinkHelper/project.yml`

If you add Swift files and Xcode does not see them, regenerate the project before assuming the code is broken.
