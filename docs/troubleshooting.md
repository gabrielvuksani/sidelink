# Troubleshooting

What to try when something does not work.

## The iPhone App Does Not Pair

- Put your iPhone on the same network as your computer.
- Make a new pairing code and enter all 6 digits.
- Check that both clocks are right.
- If the QR code does not work, enter the 6 digits instead.
- If the iPhone app does not find your computer, allow **Local Network** for SideLink in iOS Settings.

## Device Not Detected

- Connect the cable again and unlock the device.
- Choose **Trust** when the device asks.
- Run `pymobiledevice3 usbmux list --usb` from `.venv`.
- Choose **Find devices** on the page Devices.
- If it does not show up over Wi-Fi, try it on a cable first.

## Apple Sign-In Fails

- Use your normal Apple password. App-specific passwords do not work here.
- No code on your devices? Choose **Send a new code**, or a phone number to get it by SMS. Only the newest code works.
- After a wrong code, enter the right one. The request stays open for ten minutes.
- Check the time and timezone of your computer.
- If sign-in works in development but not in a packaged app, the packaged programs that talk to Apple are the likely cause, not your password.

## Apple Asks For A Code Every Time

Apple remembers this computer by a small file, `anisette.provisioning`, in the SideLink data folder. Apple asks for a new code when that file is deleted or replaced, so keep it when you move or restore the folder.

If the file is damaged, SideLink keeps it as `anisette.provisioning.damaged-<time>`, creates a new one and says so in the log. Expect one new code after that.

SideLink also keeps Apple's library there, as `anisette-library-<version>`. It is fetched again when it is missing.

## macOS Asks About The Keychain, Or SideLink Does Not Open

SideLink keeps the key to its saved data in the keychain. If macOS asks, enter your Mac password and choose **Always Allow**. Without an answer SideLink stops and says so. Your apps, Apple Accounts and settings stay as they are, so do not delete them. Open SideLink again and answer the question.

## The iPhone Cannot Reach SideLink After A Restart

Paired iPhones look for SideLink on port 4010. When another program has that port, SideLink uses another one and says so on Today. Quit that program, then restart SideLink.

## Source Feed Or Downloads Look Wrong

- Run `npm run source:generate` and confirm `docs/source/source.json` changed as expected.
- If an app name, subtitle, developer, or description is generic, add a same-name JSON override in `docs/source/apps/`.
- If the source manifest points at the wrong app name, verify the app file's `Info.plist` and the companion JSON basename match exactly.
- If a release asset is missing, check that the app file exists under `docs/source/apps/` before the release tag is pushed.

## Official Source App Does Not Install

- Confirm the release exists on GitHub and the app file was uploaded.
- Open the direct `latest/download/...ipa` URL in a browser to verify the asset resolves.
- Confirm the source feed URL is the raw GitHub manifest, not the docs page URL.
- Re-add the source if AltStore or SideStore cached an older version.

## Build Errors

- Run `npm install` again to refresh dependencies.
- Run `npm run doctor`. It checks that Node.js, npm, Python and Git are there, and that the database module loads. It does not try the Python programs that talk to Apple and to your device.
- Use Node.js 22 (22.12 or later). Other versions are rejected.

## Downloaded DMG App Crashes On Launch

- Download the newest release and try that first.
- Check that the release workflow completed the packaged smoke test.
- Reproduce locally with `npm run desktop:package` followed by `npm run desktop:smoke`.
- If signing in to Apple or finding devices fails only in the packaged app, check the two bundled Python programs first.
- If macOS is blocking launch for Gatekeeper reasons, treat that separately from an actual runtime crash.

## Unable To Verify App

iOS shows this when it could not check an app with Apple, or does not trust who signed it. SideLink cannot see the reason from your computer, so go through these in order.

1. **Internet.** Connect the device to Wi-Fi or mobile data and open the app again. Turn off a VPN, a content blocker or a DNS filter while you try: iOS has to reach Apple for this check.
2. **Trust.** On the device, open Settings → General → VPN & Device Management and trust the Apple Account the app was signed with. You do this once for each certificate.
3. **Dates.** Check the date and time on the device. Then look in Apps on your computer: an app whose date is over does not open until it is renewed.
4. **The certificate.** Open the page Apple Account and find Certificates. When one says "Expired", "Ended early" or "Not seen at Apple", choose **Replace**. Every app signed with the old one is then due at once, so keep your device connected. When it says "Valid", leave it: a new one makes every app due, and there is no sign that it would help.

## A Message Asks You To Replace The Certificate

SideLink cannot see its signing certificate at Apple. Most often another tool, such as Xcode, has ended it. Nothing is installed with it, because the app would not open.

Open the page Apple Account, find Certificates, and choose **Replace**. SideLink asks Apple to end the old certificate and gets a new one. Your apps are renewed after that, so keep your device connected.

When Apple gives no clear answer, SideLink makes no new certificate and says so. Choose Replace again a few minutes later.

That works four times in an hour and six times in a day for each Apple Account. After that SideLink says when it works again.

## Building The iPhone App Fails

- Confirm full Xcode is installed.
- Install `xcodegen` and set `SIDELINK_TEAM_ID`.
- Re-run `npm run helper:build` then `npm run helper:export`.
- If new Swift files were added, regenerate the project from `project.yml` before debugging further.

## Docs Site Looks Stale

- Build locally with `npm run docs:build`.
- Confirm GitHub Pages is configured to use GitHub Actions.
- Make sure the docs workflow ran on `main` after the docs change landed.
- If the docs page is new, confirm it was added to the VitePress sidebar/nav so users can actually find it.
