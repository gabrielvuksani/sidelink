# Getting Started

Use this page if you want the shortest reliable path from install to a real SideLink session.

## Who This Page Is For

- New users who want to run SideLink locally
- Operators who want the fastest verified setup path
- Anyone who needs to understand the order: SideLink login, Apple Account, device, app file or source, then install

## What You Need

| Requirement | Why it matters |
| --- | --- |
| Node.js 22 (22.12 or later) | Builds the server, desktop shell, web client, and docs |
| Python 3.11 to 3.14 | Runs the programs that talk to Apple and to your devices |
| macOS 12+ | The best tested, and needed to build the iPhone app |
| Apple Account | SideLink signs your apps with it |
| iPhone or iPad | Your apps go on it, and the iPhone app too |

## Without Building Anything

Download the desktop app from [Releases](https://github.com/gabrielvuksani/sidelink/releases), or run [`npx sidelink`](/npx) to use SideLink in your browser. Then go on with [the first run](#first-run-checklist). The table above and the next part are for the source code.

## Fastest Local Start

```bash
git clone https://github.com/gabrielvuksani/sidelink.git
cd sidelink
npm install
npm run desktop:easy
```

Use `npm run desktop:easy` if you want the closest thing to the real product loop.

If you only want SideLink in your browser, build the page once first:

```bash
npm run build
npm run dev
```

Then open `http://localhost:4010`.

## First-Run Checklist

1. Create your SideLink login, on the computer SideLink runs on. No screen there? Open the page from another computer and use the setup code from the terminal.
2. Sign in with your Apple Account.
3. Connect your iPhone or iPad.
4. Add an app file or a source.
5. Start the install from Library, Sources, or the iPhone app.

::: tip No default login
SideLink comes without a login. You create it the first time you open SideLink.
:::

## The First Product Loop

If you want the shortest path to proving the stack works, use this exact order:

1. Launch SideLink.
2. Create your SideLink login.
3. Open Apple Account and sign in.
4. Open Devices and wait until your iPhone appears.
5. Add one app file or the official source.
6. Start an install.
7. If Apple asks for a code, enter it in SideLink on your computer.

## Coming From An Older Version

SideLink cannot renew an app that an older version installed until you review it once. The first screen says how many apps are waiting and when the first one stops working.

1. Choose **Review settings** there, or open Apps.
2. Check the app, device and Apple Account, choose whether to keep the app's extensions, and confirm.

SideLink then installs the app again over the copy on your device and renews it by itself from there, unless you turn automatic renewal off. If an app is due for renewal and still waiting, SideLink sends the same alert it sends for a failed renewal. That is two days before its end, unless you changed it.

## Add The Official Source

If you want SideLink apps to show up as a source instead of adding app files yourself, use the public feed:

`https://raw.githubusercontent.com/gabrielvuksani/sidelink/main/docs/source/source.json`

That feed currently includes:

- SideLink Helper, the iPhone app
- Contrail
- Cortex

Full instructions live on [official-source](/official-source).

## Pair Your iPhone

The iPhone app is optional. With it you follow installs, see what is due and enter Apple's codes when you are away from your computer.

Current pairing flow:

1. In SideLink on your computer, choose **Pair iPhone**.
2. Open SideLink on your iPhone.
3. Allow what it asks for.
4. Enter the 6 digits, or scan the QR code.

More about the iPhone app is on [ios-helper](/ios-helper).

## Validate Your Setup

Use the full verification path before packaging or releasing:

```bash
npm run verify
```

`npm run verify` runs:

- TypeScript checks
- Vitest test suite
- Official source regeneration
- Production build
- Docs build
- Runtime doctor checks

## Useful Commands

| Command | When to use it |
| --- | --- |
| `npm run desktop:easy` | Open the desktop app |
| `npm run dev` | Run SideLink in your browser, without the desktop app |
| `npm run verify` | Validate the full repo before release or major changes |
| `npm run source:generate` | Regenerate the official source feed after adding app files |
| `npm run helper:export` | Export the iPhone app on a Mac |

## Where To Go Next

- Want the desktop workflow: [desktop-app](/desktop-app)
- The iPhone app: [ios-helper](/ios-helper)
- Want the public source and download links: [official-source](/official-source)
- Need runtime and env settings: [configuration](/configuration)
- Need recovery steps: [troubleshooting](/troubleshooting)
