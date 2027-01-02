# Desktop App

The desktop app has the same pages as SideLink in your browser. It also stays in the menu bar or tray, tells you when something needs you, and updates itself.

Closing the window only hides it. When you quit while SideLink installs or renews an app, or waits for a code from Apple, it asks first. The same happens when the computer shuts down: without an answer, SideLink quits after half a minute.

## Best Launch Command

```bash
npm run desktop:easy
```

Use this if you want the shortest reliable path into the full product.

Alternative development launch:

```bash
npm run desktop:dev
```

## What The Desktop App Handles

- Today, with what needs you, readiness and job state
- Installs and their history
- Apple Accounts, App IDs and certificates
- Finding and pairing devices
- Sources, and a source of your own
- The iPhone app and pairing it
- Updates

## Main Pages

| Page | What it is for |
| --- | --- |
| Today | What needs you, what runs now, and what is due next |
| Activity | Follow installs and renewals, enter a code from Apple, cancel one, and look back |
| Devices | See and pair your iPhones and iPads |
| Apps | The apps SideLink installed: when they end, renewing, reviewing older ones, and the App IDs they use |
| Library | Your app files: upload, import from a link, and install |
| Sources | Add sources, find popular ones, and edit your own |
| Apple Account | Sign in, sign in again, and see App IDs and certificates |
| Logs | What SideLink did, newest first |
| Settings | Automatic renewal, your password, updates, and starting again |

## Pairing Your iPhone

1. Choose **Pair iPhone**.
2. Open SideLink on your iPhone.
3. Enter the 6 digits, or scan the QR code.

## Local Commands

| Command | Use it when |
| --- | --- |
| `npm run desktop:easy` | You want the fastest local desktop loop |
| `npm run desktop:dev` | You want a full build, preflight, and Electron launch |
| `npm run desktop:preflight` | You want to validate Electron-native dependencies before packaging |
| `npm run desktop:smoke` | You want to prove a packaged build actually starts |

## Packaging

```bash
npm run desktop:package        # on a Mac
npm run desktop:package:win    # on Windows
npm run desktop:package:linux  # on Linux
```

Package on the system you package for: `npm run python:bundle`, which each of these runs, builds the Python programs for the computer it runs on. The release workflow builds every system on a computer of its own.

Packaging depends on:

- `build/icons/icon.icns` for macOS
- `build/icons/trayTemplate.png` and `trayTemplate@2x.png` for the menu bar of a Mac, which colours them itself
- `build/icons/icon.ico` for Windows
- `python-bundle/dist/<platform>-<arch>/` for the two bundled Python programs. `npm run python:bundle` makes them, with the Python from python.org. The one from uv has OpenSSL built in, which `sidelink-identity` may not contain, so the build stops
- `resources/helper/SidelinkHelper.ipa` if you want the iPhone app inside the desktop build
- `dist/client/` for the pages

If brand assets changed:

```bash
npm run icon:generate
```

## Release-Safe Desktop Validation

Before you trust a packaged desktop build, run:

```bash
npm run verify
npm run desktop:package
npm run desktop:smoke
```

Why this matters:

- a clean TypeScript build is not enough
- a packaged app can fail even when development works
- the bundled Python programs and native Electron modules need their own validation path

## Update Flow

Desktop releases use GitHub Releases as the update source.

Published artifacts include:

- `.dmg` and `.zip` for macOS
- `.exe` for Windows
- `.AppImage` and `.deb` for Linux
- `latest*.yml`, one for each system, where the app looks for a new version, and blockmaps

Current limitation:

- the in-app macOS update feed is published for the Apple silicon build
- on a Mac with an Intel chip SideLink cannot update itself. Download the newest version from GitHub Releases and put it in place of the old one

## Notes For Regular Users

- If the app launches but installs fail, check Apple Account and Devices first.
- If the app never gets to its first page, run `npm run desktop:preflight` or see [troubleshooting](/troubleshooting).
- If you only need SideLink apps, add the official source from [official-source](/official-source) instead of importing everything manually.
