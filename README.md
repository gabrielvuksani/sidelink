<p align="center">
	<img src="src/client/public/brandmark.svg" alt="SideLink logo" width="96" height="96">
</p>

<h1 align="center">SideLink</h1>

<p align="center">
	Put your own apps on your iPhone from your computer, and keep them working.
</p>

<p align="center">
	<a href="https://github.com/gabrielvuksani/sidelink/releases">Download</a>
	·
	<a href="https://gabrielvuksani.github.io/sidelink/getting-started">Getting started</a>
	·
	<a href="https://gabrielvuksani.github.io/sidelink/">Docs</a>
</p>

## What it does

Apps you install yourself, outside the App Store, stop opening after a while. With a free Apple Account that is 7 days.

SideLink signs an app file (.ipa) with your own Apple Account, installs it on your iPhone or iPad, and renews it before it runs out. You use it from a desktop app or your browser. An optional iPhone app shows what is due, starts installs and asks for a renewal when you are away from the desk.

## What you need

- A computer. A Mac with macOS 12 or later is the best tested. Windows and Linux builds exist and get less testing. Windows also needs iTunes from Apple. Linux needs `usbmuxd`, and must be as new as Ubuntu 24.04 or Debian 13.
- An iPhone or iPad. The iPhone app needs iOS 17 or later.
- An Apple Account. A free one works.
- The app files you want to install, or the address of a source that lists them.

## Install

1. Download SideLink for your computer from [Releases](https://github.com/gabrielvuksani/sidelink/releases).
2. Open it. The builds are not signed with a paid Apple developer account, so macOS stops the first launch. Allow it in System Settings, under Privacy & Security.
3. Create your SideLink login. It stays on your computer.
4. Add your Apple Account, connect your iPhone or iPad and choose an app file.
5. The first time, trust your Apple Account on the device in Settings, General, VPN & Device Management. If the device asks for Developer Mode, turn it on in Settings, Privacy & Security.

### Without the desktop app

If you have [Node.js](https://nodejs.org) 18 or later, one command brings SideLink to your computer and opens it in your browser:

```bash
npx sidelink
```

SideLink goes into one folder, and `npx sidelink remove` takes it away again. Windows also needs iTunes, and Linux needs `usbmuxd`. More in [SideLink with npx](https://gabrielvuksani.github.io/sidelink/npx).

## How renewing works

SideLink checks every 30 minutes and renews an app in its last 48 hours. For that to work:

- automatic renewal is on in Settings, as it is from the start
- your computer is awake and SideLink is running
- your device is plugged in, or on the same network
- your Apple Account is still signed in. If Apple asks for a code, you have ten minutes to enter it, in SideLink on your computer or in the iPhone app

A renewal counts only once the device confirms the new version is there. If it fails, Today and Activity say why and what to do. Most often the app on your device still works until its date, but do not count on it: when SideLink had to replace the certificate first, the old app can stop opening sooner. Keep the device in reach, so SideLink can try again.

To renew sooner, choose Renew on the Apps page and confirm.

**Coming from an older version?** Review each app once on the Apps page. SideLink cannot renew it until you do, and the first screen tells you by when.

## What it cannot do

- Get around Apple's limits. A free Apple Account gets 7 days per install, 3 apps on a device (the iPhone app counts as one) and 10 new App IDs a week. An app's extensions, such as widgets, use App IDs too.
- Share a free Apple Account's certificate slots with other tools. When Apple says they are full, SideLink replaces one. It can be one made by another tool, such as Xcode or AltStore, and then the apps that tool installed stop opening until it signs them again.
- Renew while your computer is off, asleep or out of reach of your device.
- Keep an app's data if the app is deleted. SideLink does not back it up.

## Your Apple Account

Your Apple password is encrypted and stays on your computer. SideLink signs in to Apple directly.

Apple wants to know which computer signs in. For that SideLink downloads a small library from Apple once, and Apple gives your computer an identity of its own. Nobody else is asked.

Apple locks accounts that sign in too often. By itself, SideLink signs in at most once a day, and it stops when Apple refuses. With your presses it is at most four times an hour and six times a day. It does not send a refused password again for a day.

The browser page and the iPhone app reach your computer over plain HTTP. Use SideLink on a network you trust.

## Build it yourself

You need Node.js 22 (22.12 or later) and Python 3.11 to 3.14.

```bash
git clone https://github.com/gabrielvuksani/sidelink.git
cd sidelink
npm install
npm run desktop:easy
```

That builds and opens the desktop app. To use it in your browser instead, run `npm run build`, then `npm run web`, and open `http://localhost:4010`.

| Command | What it does |
| --- | --- |
| `npm test` | Runs the tests |
| `npm run verify` | Runs every check: types, tests, build and docs |
| `npm run desktop:package` | Packages the desktop app for your Mac |

More in the [development guide](https://gabrielvuksani.github.io/sidelink/contributing).

## License

SideLink is [Apache-2.0](LICENSE).

The packaged app comes with two separate programs. SideLink starts each as its own process.

- `sidelink-python` signs in to Apple and talks to your device. It is built around [pymobiledevice3 11.16.3](https://pypi.org/project/pymobiledevice3/11.16.3/), which is GPL-3.0-or-later.
- `sidelink-identity` makes the machine identity Apple asks for. It is built around [unicorn 2.1.4](https://pypi.org/project/unicorn/2.1.4/), which is GPL-2.0.

[NOTICE](NOTICE) says what is in which, and where to get the source.
