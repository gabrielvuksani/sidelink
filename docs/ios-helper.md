# iPhone App

SideLink on your iPhone works with SideLink on your computer, for when you are away from your desk. You can:

- see which apps are due and what needs you
- look through your sources and app files
- start installs and renewals, and follow them
- read what SideLink did

## Pairing

1. In SideLink on your computer, choose **Pair iPhone**.
2. Open SideLink on your iPhone.
3. Allow what it asks for.
4. Enter the 6 digits, or scan the QR code.

The camera is only needed for the QR code. If you do not allow it, or it does not start, enter the 6 digits.

**If your iPhone was paired with version 1.0.0, pair it again after the update.** That version did not save which computer the pairing belongs to, so the new one does not take it over. Your apps and Apple Accounts stay on your computer. Before you install an app, check the Apple Account and the device that stand above Install.

## Permissions

The iPhone app asks for the camera when you scan the QR code, and for the others when you set it up. Settings lists those three. The camera is in the settings of iOS.

| Permission | What it is for |
| --- | --- |
| Notifications | Telling you when the iPhone app asked your computer to renew apps in the background, or could not reach it |
| Camera | Scanning the QR code, if you want to |
| Local Network | Finding your computer |
| Background Refresh | Looking for due apps while SideLink is closed |

If you said no to one, the app takes you to iOS Settings to change it. iOS never tells an app that Local Network is allowed. It says "Allowed" once SideLink has found your computer, and "Not confirmed" until then.

## Pages

| Tab | What it does |
| --- | --- |
| Today | See what needs you, which apps are due, and ask your computer to renew |
| Search | Find apps in your sources |
| Sources | Look through the sources SideLink has on your computer |
| Installed | Your installed apps, when they end, your App IDs and your app files |
| Settings | Pair, permissions, Apple Accounts and why one waits for you, automatic renewal, the device for new installs, and your computer |

## Installed

It shows:

- apps that need you before SideLink can renew them, and what to do
- active apps, each with its own dates, and with its device when your computer looks after several
- deactivated apps
- your app files
- your App IDs, with Check with Apple to ask Apple for the current list
- other apps on the device for new installs that did not come from SideLink
- whether automatic renewal is on, and which apps are due
- what happens next with each app that is due, or what its renewal waits for

With a free Apple Account the iPhone app warns when a device already has as many apps as Apple allows. It never stops an install: Apple decides.

Deactivate and Stop Tracking ask first, and name the device they are about.

## Installing

Choose an app file in Files, paste a link, or open an app in Library, Search or Sources. Its page says which Apple Account and device it will use. You change both in Settings. Nothing is installed before you press Install there.

An app file can have up to 2 GB. Keep the iPhone app open until your computer has it.

If the Apple Account or the device changes while your computer gets the file, nothing is installed, and you press Install again. When your computer does not see the device for new installs, SideLink waits for it and takes no other one.

While it installs, a step can say what you should know, for example that SideLink left out a part it cannot sign.

Search shows each app once, from the source with its newest version.

## When Apple Asks for a Code

You have ten minutes, and you can enter the code in the iPhone app or in SideLink on your computer.

- For an install or a renewal, open it from Today or Activity. The window says where Apple sent the code. To get another one, ask for it in SideLink on your computer.
- For an Apple Account, open Settings. There you can also ask for a new code or an SMS.

When Apple sends another code, what you typed before goes, because only the newest one works.

The first sign-in on a computer can take some minutes on a slow connection. You can close its window and use the rest of the app meanwhile, and the sign-in goes on. When you open it again, it shows how things stand. You can also leave the app. When you are back, it looks at what your computer says before it asks you to sign in again.

## When Something Does Not Work

The top of the screen says what went wrong, wherever you pressed. It stays there until you close it or press something else.

A list that did not load says so, with a button to try again. What was known before stays, marked as out of date. A number that is not known is a dash.

## Automatic Renewal

One switch counts for your computer and all paired devices. You can change it in SideLink on your computer or in the iPhone app, both under Settings, and each shows a change made on the other. While it is off, SideLink renews nothing by itself and the iPhone app asks for nothing in the background. Apps then stop opening when they expire, unless you renew them yourself.

When the iPhone app cannot reach your computer, it shows what it knew last and says so.

## Build And Export It

You need a Mac with the full Xcode and `xcodegen`, which makes the Xcode project. Your Team ID is in Xcode, in Settings under Accounts.

```bash
export SIDELINK_TEAM_ID=YOUR_TEAM_ID
npm run helper:build
npm run helper:export
```

Expected output:

- `tmp/helper/SidelinkHelper.ipa`
- `tmp/helper/SidelinkHelper.provenance.json`

The sidecar hashes the sources and the exported app file so local tooling can reject a stale or mismatched build. It is a freshness receipt only; it is not a developer-signed claim that the artifact is an official release.

If you add new Swift files, remember that the Xcode project is generated from `ios-helper/SidelinkHelper/project.yml`, so the project may need regeneration before Xcode sees the new files.

You do not have to build it: SideLink on your computer can add the iPhone app to your Library, and you install it from there.

## Known Issues

- The iPhone app sends no notification when a renewal waits for a code. You see it when you open the app.
- Version 1.0.0 of the iPhone app cannot enter a code for an install or a renewal. Enter it in SideLink on your computer. After a wrong code for an Apple Account it says "Unauthorized. Check helper token." The pairing is fine, so enter the newest code. Newer versions do both right.

## Public Download

The iPhone app is also in the official SideLink source and on GitHub Releases. Release CI verifies that the semver tag is the exact `origin/main` tip, builds an unsigned, resignable app file in trusted macOS CI, and forwards that same file and receipt into desktop packages and the publisher.

GitHub/Sigstore build provenance is the signed trust proof for the published app file; the JSON sidecar remains its freshness receipt. You can verify a downloaded release with `gh attestation verify SidelinkHelper.ipa -R gabrielvuksani/sidelink`. CI also integrity-gates official npm registry tarballs and installs Python build inputs from exact hashes, one lock for each bundled program.

See [official-source](/official-source) for the source URL and direct download links.
