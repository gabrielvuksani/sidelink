# Release Notes

This page tracks the user-visible release surface and the release-engineering changes that matter when you publish SideLink.

## Unreleased

- After you update, open Apps on your computer and review each older app once, or it stops renewing. SideLink shows how many are waiting and by when.
- You can renew an app before it is due.
- SideLink makes the identity Apple asks for with Apple's library for the Mac. Apple refuses the one for Android, which SideLink used before. After you update, sign in once: Apple asks for one new code. Your apps and certificates stay.
- This computer keeps its identity at Apple, also when SideLink is updated, so Apple should ask for a code less often.
- The part that makes the identity never goes online. SideLink asks only Apple, also for the library. The server of somebody else is no longer needed.
- Apple locks accounts that sign in often, so SideLink signs in less. By itself it does so at most once a day, and not again when Apple refuses or does not answer. With your presses it is at most four times an hour and six times a day. A refused password is not sent again for a day. A new identity is tried without an account before your password goes out with it.
- When SideLink is cut off in the middle of a sign-in, for example by a power cut, it does not know what Apple said. It waits an hour, and asks you first whether Apple has locked the account.
- **Enter the code** only opens the code. When that is over, the page and the iPhone app say so, and signing in again is a press of your own.
- SideLink uses one Apple team for each Apple Account, and no longer renews an app of another team with it. It says so, and that the app you install in its place starts without its data.
- When Apple refuses a sign-in before it looks at the password, SideLink says so instead of blaming the password, says what to do, and does not try again by itself. An Apple Account that waits for you says why, on your computer and in the iPhone app.
- On Windows, a password or a user name with a letter such as é or ü no longer gets in the way of signing in. Before, Apple could get such a password garbled and call it wrong.
- SideLink repairs an App ID or device registration that exists at Apple but is missing here.
- The app now lists the open source parts it ships with, and their licenses.
- Signing needs no extra tools, and leaves your own keychain alone.
- Signing works on a Mac without Xcode. An app can take half a minute longer there.
- The Windows app can pair your device and read its details.
- The Windows and Linux apps sign an app like a Mac does. Before, they damaged its program.
- The Windows and Linux apps find the new version when they update themselves. Before, they asked for files that were not there.
- The Linux app needs a system as new as Ubuntu 24.04 or Debian 13.
- An install or renewal in the last two weeks of the signing certificate gets a new one first. When Apple has no room for both, the apps signed with the old one are renewed right after. When there is no new one, your apps use the one that still works, and SideLink tries again later. However many apps you have, it asks Apple only a few times a day, and it says when it asks again.
- When a part of an app cannot be signed, the install stops and names that part.
- SideLink tries to sign an app on your computer before it asks Apple for anything. A file that cannot be signed is stopped there. So is an app that is made for a simulator, locked for an App Store account, or too new for your device. Before, it could use up an App ID and a certificate.
- When the file of an app was changed after you uploaded it, SideLink installs nothing and says so. Before, it installed the other app under the old name.
- SideLink installs an app without its watch app or App Clip, because it cannot sign those, and says so. Before, a device could refuse the whole app.
- A file with more than one app in it is refused. Before, SideLink could sign another app than the one it showed.
- SideLink says when the computer has too little free space to sign an app, before it starts.
- Every program and library in an app is signed, wherever it lies. That includes a framework inside another one, and a library next to the program as in apps built for testing.
- A very large app has time enough to be signed, also on a slow or busy Mac. Before, unpacking stopped after a minute.
- The largest app file is 2 GB. The page said 4 GB, but a file above 2 GB was called broken after the upload. Unpacked, an app can take up to 4 GB.
- On Windows and Linux, signing a large app no longer takes several times its size in memory, and SideLink keeps answering meanwhile.
- When Apple wants a code or refuses your password, SideLink asks you once and waits, instead of trying again and again. One code works for every waiting app, a wrong one ends nothing, and you can ask for a new one or get it by text message.
- SideLink ends a certificate only when that helps: when Apple has no room for a new one, or when your app lasts longer without an older one of SideLink's own. Apps signed with it may not open until they are renewed.
- A cancelled install changes nothing more at Apple, and neither does one whose device has left in the middle.
- The certificate and the App IDs of an app that is being installed cannot be replaced or deleted until that is done.
- Setting the clock of your computer makes no wait shorter or longer.
- Apple decides how many App IDs you can make. SideLink only counts.
- An app file or Apple Account that is in use cannot be deleted. A broken app file says what is wrong with it.
- A renewal counts only when the app lasts longer than before, or when it replaces a certificate that has ended. An install that has started on the device can no longer be cancelled.
- Automatic renewal has one switch for your computer and all paired devices. You can change it on the computer or in the iPhone app. If you had turned it off in the iPhone app, the setting of your computer counts now, so check it after you update. The iPhone app also goes by the setting of a computer with an older SideLink.
- Automatic renewal checks soon after a device appears. An app whose renewal keeps failing is tried less often, and you hear about each problem once.
- The same app file, uploaded again after you deleted it, connects to its apps again.
- The desktop app stays on port 4010, so a paired iPhone finds it after a restart.
- The first login can only be made on the computer SideLink runs on, or with a code from its terminal. A reset ends every session and every iPhone's access, except one paired through `SIDELINK_HELPER_TOKEN`: that one stays until you change the setting.
- Signing out ends that browser's open pages. A new password ends all of them.
- Your saved Apple session is encrypted, and other users of the computer cannot read SideLink's data.
- Downloads follow links that move, but never to your computer or home network.
- SideLink asks Apple to make or end something only once. Without a clear answer it checks Apple's list before it asks again. It waits one minute for an answer, and then the next install goes on.
- When somebody else ended SideLink's certificate, SideLink says so before it installs anything. The page Apple Account and the iPhone app then call it "Not seen at Apple". Replace on the page Apple Account gets you out of that: SideLink goes by what Apple says about that one certificate, and you can press it again when Apple gave no clear answer.
- You can get a new certificate four times in an hour and six times in a day for each Apple Account. Replace counts, and so do Install and Renew when they need a new one. After that SideLink says when it works again. What it renews by itself does not count.
- When Apple ends your sign-in early, SideLink signs in again once and goes on, also for Replace, but only once a day and only when the last sign-in worked. Otherwise, or if Apple wants a code, the page Apple Account asks you at once.
- Once something is done, no page and no phone asks you for it again.
- When something does not work, the message on your computer also says what to do, and stays long enough to be read. When SideLink does not take an app file, the reason stays on the page until you choose another one.
- When a list does not load, the page says so, keeps what it had and has a button to try again. Before, Library could say that you have no app files.
- Install keeps to the app, the devices and the Apple Account you chose. When one of them is gone, it says so and waits for a new choice. Before, it could choose another one for you.
- Trying an install again takes only the devices where it failed. When SideLink's answer got lost, the app is not installed twice.
- What you type into your own source stays when the page reloads. Adding an app that is there already keeps its texts and its other versions.
- A question before something is removed names the app and the device, and says everything that is lost.
- When signing out does not work, SideLink says so, and that you are still signed in.
- Looking at the pairing code in a second window no longer replaces it, and a code that is over cannot be copied.
- An upload or an import that fails after you left Library says so, and its link is still there.
- The desktop app asks before it quits in the middle of an install or a renewal.
- When SideLink cannot look for devices, it says so. Before, it looked as if none were connected.
- Importing settings brings back your own source too, and says what was added, what was there already and what failed.
- An app whose file is gone from your computer asks for it, and takes the same file again.
- One source with a mistake no longer stops the others, and a beta is not offered over the finished version.
- Browse on Sources shows every app. Before, it stopped after 120.
- When your saved settings do not load, Settings says so and has a button to try again. Before, Save could then remove your webhook address.
- On your computer, Tab stays inside an open window, and the focus goes back to the button that opened it. Import on Sources works with the keyboard.
- A refused sign-in and a list that does not load are read out to people who use a screen reader.
- In the last day of an app whose iPhone or iPad is out of reach, Today and the notice on your computer say to bring it back.
- "Hide successful ones" in Activity leaves the renewals in which nothing was done.
- Long app names fit in the Install window on a narrow screen.
- On a narrow screen Install is in the bar at the bottom and covers nothing any more. The bar no longer hides "Delete selected" in Library.
- SideLink does not start with a key that cannot open your saved accounts. It says which key it needs.
- When the database is damaged, SideLink says so and what to do. Before, it could be only "file is not a database".
- Every app that is due says what happens next, in Apps, on Today and in the iPhone app: what it waits for, and when SideLink tries again. It also says when Apple has locked your account.
- When an older certificate cuts a renewal short, the app still gets the time it can, and SideLink tries for more later.
- Setup asks for your first app file only once, and you can choose it with the keyboard. Enter sends the sign-in to Apple, there and on the page Apple Account.
- SideLink's own source is there from the start, without a press on Refresh.
- A build number is no longer taken for a version, so you are not offered an older app as an update.
- When a device refuses an app, SideLink says why, and gets a new profile when the old one was the reason.
- The Sources page on your computer shows your sources and their apps. Before, it stayed empty.
- The desktop app shows more pictures of the apps in a source, and a sign of its own where one does not load.
- A source or a link on your home network works over https too.
- A certificate says "Ends soon" from a week before its end, on your computer and in the iPhone app.
- The iPhone app loads the pictures of a source only over https.
- SideLink says everything in plain words, and the same words on your computer and in the iPhone app. Renewing is always called renewing: the button Refresh on an app is now Renew.
- At the largest text sizes, buttons, badges and boxes in the iPhone app stand under each other, so every word can be read.
- The iPhone app from 0.8.6 has to be paired again once after you update it. It says so in Today. Your apps and Apple Accounts are still on your computer.
- In the iPhone app, a file or a link opens the page of that app first. It says which device and Apple Account will be used, and you change them in Settings. Before, it was installed at once.
- A large app file over slow Wi-Fi is no longer cut off after 5 minutes. An upload can take up to 3 hours.
- When your computer could not look for devices, the iPhone app says what helps. On Windows that can be iTunes.
- You can move or copy SideLink's data folder. It finds its app files in the new place, and a copy never deletes the files of the original.
- The iPhone app says at the top of Installed which apps need you and what to do. It asks Apple for your App IDs only when you press Check with Apple, and says so when that does not work. It shows each device's own dates, and offers Cancel only while something can still be cancelled. It says where Apple's code went, can ask for an SMS, and never stops an install because of its own count.
- In the iPhone app you can enter Apple's code for an install and for a renewal.
- When something you pressed in the iPhone app does not work, the top of the screen says why, and it stays there until you close it.
- `npx sidelink` runs SideLink without the desktop app, on Mac, Windows and Linux. It needs Node.js 18 or later. To reach an iPhone, Windows also needs iTunes and Linux needs `usbmuxd`. [More about it](/npx). SideLink goes into one folder, can start when you log in, and `npx sidelink remove` takes it away again.
- The desktop app and `npx sidelink` use the same accounts and apps, so only one of them runs at a time. The second one says so and offers the page of the first.
- SideLink does not start on a folder where it cannot make sure of that, for example on some network drives. Renewing one app from a terminal also waits until no other SideLink runs.
- Every new data folder has a key of its own, which goes when you delete its data. Copies and backups of the folder cannot be opened after that. When your computer does not let go of the key, SideLink says so and tries again at every start. Older folders go on with the one they share.
- Reset SideLink deletes only what SideLink saved. Before, it deleted the whole folder, also one you had chosen yourself. The window of the app keeps its size, and its copies of pages and pictures. When a reset is cut off in the middle, the next start finishes it.
- `SIDELINK_UPLOAD_DIR` needs a complete path now. Before, a shorter one was looked for in the folder where SideLink was started. Set the complete path of that same folder, and SideLink finds your files there. A folder that SideLink uses for something else is refused.
- An empty `SIDELINK_PORT`, `SIDELINK_HOST`, `SIDELINK_DATA_DIR` or `SIDELINK_UPLOAD_DIR` counts as not set. Only `npx sidelink` stops at an empty `SIDELINK_DATA_DIR`.
- What SideLink knows about your phones is in its own data folder on a new computer, not in a folder of its own in your home.
- While macOS waits for your answer about the key to your saved data, SideLink waits too, and you can quit it. Before, it gave up after 30 seconds and got stuck.

## v0.8.0

### Highlights

- Closed the remaining 8 CRITICAL and ~20 HIGH findings from the 0.7 deep-dive audit across server, iOS helper, React client, scripts, and docs.
- Added an AltStore-compatible source consumer: any third-party `{name, identifier, sourceURL, apps[]}` JSON feed can now be imported and combined with the official SideLink source.
- Hardened the iOS deep-link source-import flow so `sidelink://source?url=…` requires https, blocks private network hosts, strips control characters, and presents the resolved origin in bold on the confirmation sheet.
- Re-architected the Electron internal auth token so it lives only in the main-process memory and is never written to `process.env`, preventing spawned Python helpers from reading an authenticated token for the local HTTP server.
- Expanded `docs/api-reference.md` to cover every registered route (including the previously undocumented ~30 endpoints) and documented `bundleIdStrategy` / `customDisplayName` on the install body schema.

### Security & Correctness

| Area | Change | Why it matters |
| --- | --- | --- |
| iOS deep-link import | Requires https, rejects private hosts, sanitises control characters, displays origin in bold on the confirmation sheet | A Safari redirect can no longer silently import an attacker-controlled source |
| iOS `AnyCodable` | Unknown JSON shape throws instead of coercing to `NSNull` | A malformed server manifest can no longer hide entitlements from the helper UI |
| iOS image decode | Base64 icons are bounded to 1 MiB and decoded through `SidelinkImageDecoder`; `SidelinkAsyncImage` rejects non-https URLs | Memory-exhaustion by oversized or attacker-scheme images is no longer possible |
| Server `device-registrar` | Per-(accountId, udid) in-process mutex + idempotent DB upsert | Two concurrent pipelines for the same device no longer race the Apple portal |
| Server `/install/apps/:id DELETE` | Now performs best-effort on-device uninstall and signed-IPA cleanup before deleting the row; `?force=1` skips device uninstall | Removing an app from the dashboard actually uninstalls it from the device |
| Server `internalToken` | Never written to `process.env`; passed explicitly to `createApp(ctx, { internalToken })` | Spawned Python / system tools can't inherit a valid session token |
| Server source-fetch SSRF | DNS resolution on fetch; rejects hostnames that resolve to private IPs | A malicious source URL can no longer smuggle in a LAN fetch via DNS rebinding |
| Server scheduler | `retryBackoff` map persisted alongside `refreshErrors` | Process restart no longer produces an immediate Apple-auth retry storm |
| Server `auth.setupAdmin` | Wrapped in a transaction; returns `409` on duplicate instead of `500` | Concurrent setup-wizard tabs produce a deterministic conflict |
| Server migrations | `ADD COLUMN` now tolerates "duplicate column" errors | Reused dev databases that already have the columns no longer crash on startup |
| Server version detection | Dropped `require(package.json)`; prefer `SIDELINK_APP_VERSION` and `npm_package_version` | Packaged/asar builds no longer silently skip the auth version-change migration |
| Server update-check | Uses `semver.gt` on coerced versions | `"1.10.0"` is correctly newer than `"1.9.0"` |
| Server source dedup | Highest semver wins per bundleId | Newer versions published in a later-ordered source no longer get masked |
| React | `HelperPairingPanel` only rotates the pairing code when no warm snapshot exists | Route toggling no longer invalidates a code the user is still entering |
| React | `useDesktopHealth` broadcasts only to pollers matching the snapshot key | Unrelated dashboards no longer receive each others' state |
| React | `InstallModal` SSE handler reads `activeJobRef` instead of the render closure | The first job update delivered immediately after `install()` is no longer dropped |
| React | Apple password is mirrored to a ref and cleared from state the instant the credential step succeeds | 2FA challenge step no longer retains the plaintext password in React state |
| React | Source manifest images pass through `safeHttpsUrl()` and render with `referrerPolicy="no-referrer"` + `crossOrigin="anonymous"` | Attacker-controlled source manifest URLs can't load non-https or leak the referrer |
| React | `SelfHostedEditor.parseManifestText` validates shape instead of blind-casting | Pasted malformed JSON yields a clean validation error, not a runtime throw |
| React | `TimeAgo` / `useTimeSince` share a single `setInterval` ticker | Per-card timers no longer multiply with dashboard row count |
| CI / scripts | `postinstall` brew install is gated behind `SIDELINK_AUTO_INSTALL=1`; `gsa-auth-helper.py` stderr no longer prints raw tracebacks; `generate-source.cjs` enforces https on companion iconURLs; `release.sh` anchors the tag check to `refs/tags/$TAG$`; `python-bundle/requirements.txt` pinning aligned with preflight | Surprise-install, credential leakage, feed poisoning, and release-blocking false positives are all gone |
| Docs | `api-reference.md` enumerates every live route; all v0.3.1 references updated; `bundleIdStrategy` documented | Users following the docs can actually use the API surface |

### New Features

- **AltStore source feed consumer** — adding a third-party source URL now fetches and normalises any `{name, identifier, sourceURL, apps[]}` manifest. Sources combine with the official feed in the browse tabs and are deduplicated by `bundleIdentifier` picking the highest semver.
- **Install payload options** — `POST /install` now accepts `bundleIdStrategy` (`"deterministic"` or `"randomized"`) and `customDisplayName`. `randomized` rewrites the bundle ID so duplicate installs don't collide on one device; `customDisplayName` replaces `CFBundleDisplayName` so the duplicates are distinguishable on the home screen.

## v0.3.1

### Highlights

- Made manual pairing codes the default helper pairing path on both iPhone and desktop, while keeping QR available as a secondary option instead of the first decision point.
- Upgraded iPhone onboarding and settings so permissions are requested immediately, current permission state stays visible, and every permission row exposes a live status-aware action.
- Brought the iPhone Installed tab closer to the desktop management surface with App ID quota visibility, hidden-consumer counts, unmanaged installed apps, and refresh-state insight.
- Tightened helper polish and stability with shared native status cards, a cleaner pairing hero, and simulator-build-driven fixes for onboarding, refresh loading, and Installed-tab composition.
- Expanded the docs site into a fuller user-and-operator guide, including a dedicated official-source page and clearer setup, desktop, helper, and troubleshooting guidance.
- Added the first non-helper public IPA listing to the official source so users can download Cortex directly from the source feed or the matching release asset.

### Release Engineering Changes

| Area | Change | Why it matters |
| --- | --- | --- |
| Pairing flow | iPhone onboarding, settings pairing, desktop overview messaging, and helper control surfaces now lead with the 6-digit pairing code and demote QR to a supporting action | The product now has one obvious pairing path instead of splitting attention between two equally weighted entry points |
| Helper permissions | `PermissionsCoordinator` centralizes notification, camera, local-network, and background-refresh status plus request flows | Permission prompts, status chips, and follow-up actions stay consistent between startup, onboarding, and settings |
| Installed management | The helper Installed tab now surfaces free-account quotas, hidden App ID consumers, unmanaged apps, and auto-refresh state | Operators can see capacity pressure and refresh risk on-device instead of switching back to desktop to understand why installs stall |
| Build validation | The helper project was regenerated from `project.yml`, and the final simulator build passed after fixing view-model refresh orchestration and SwiftUI composition issues | The shipped iPhone helper changes are backed by a real Xcode build rather than editor-only diagnostics |
| Release docs | README, changelog, release notes, and release-command examples now align on `v0.3.1` | The release surface reads consistently for maintainers and users following the current cut |
| Official source | The docs now explain the public source feed, direct IPA downloads, and release-hosted app assets, and the source catalog now includes Cortex | Users can discover and download public IPAs without digging through repo internals |

## v0.3.0

### Highlights

- Polished the first-run desktop experience so onboarding feels like the product instead of a crowded setup screen.
- Made iPhone helper IPA imports first-class installs: importing from Files or a URL now opens the install console immediately and continues through the normal signing flow.
- Stabilized install-job 2FA handling on the helper so the install console stays present while Apple verification is in progress.
- Closed the last packaged Apple runtime gap by correctly treating locally built bundled helpers as bundled runtimes during diagnostics and release validation.
- Rewrote the root README into a stronger launch document for users, operators, and contributors.

### Release Engineering Changes

| Area | Change | Why it matters |
| --- | --- | --- |
| Desktop onboarding | `SetupWizard` now uses a tighter, less fragmented desktop layout with compact step context inside the primary surface | First launch reads like one deliberate control center instead of multiple competing panels |
| iPhone helper import flow | Helper URL and Files imports now route directly into `startInstall(...)` and the install console | Imported IPAs no longer stall in the library without showing live install state |
| Helper 2FA resilience | Install-console presentation now guards against dismissal while an install job is waiting on 2FA | Users can enter Apple verification codes without losing the active install context |
| Packaged Apple runtime | Bundled-helper detection now recognizes local `python-bundle/dist/<platform>-<arch>/` helpers as bundled runtimes | Release diagnostics stop misclassifying the packaged helper and avoid the `--command` invocation failure |
| Release docs | README, changelog, release notes, and operator examples now align on `v0.3.0` | The release surface is coherent for both end users and maintainers |

## v0.2.6

### Highlights

- Fixed the released desktop app's packaged Apple sign-in and device detection paths by repairing the bundled Python helper instead of relying on development-only behavior.
- Bundled the missing anisette assets, `pymobiledevice3` submodules, and CLI metadata the frozen helper needs inside the shipped macOS app.
- Strengthened packaged smoke coverage so release validation now catches broken anisette generation and bundled device-command regressions before publish.
- Tightened the onboarding layout so the main wizard column and right-hand support rail align cleanly on desktop.

### Release Engineering Changes

| Area | Change | Why it matters |
| --- | --- | --- |
| Packaged desktop runtime | `python-bundle/entry.py` now uses the current anisette API, preserves option-style `pmd3` arguments, and dispatches through the packaged `pymobiledevice3` entrypoint | The downloaded DMG now exercises the same Apple auth and device flows that work in development instead of failing behind generic server errors |
| Frozen helper build | `python-bundle/build.py` now collects anisette package data, Unicorn pieces, `pymobiledevice3` submodules, and CLI package metadata | PyInstaller no longer drops runtime resources the packaged helper needs after local tests have already passed |
| Release smoke | `scripts/smoke-packaged-app.cjs` now validates helper self-check, anisette generation, bundled `pmd3 usbmux list --usb`, and GSA dispatch | Broken packaged auth or device flows are blocked before a release tag publishes a DMG |
| Onboarding polish | `SetupWizard` now top-aligns its content and keeps the desktop support rail sticky and aligned | First-run setup reads as one composed surface instead of two misaligned panes |

## v0.2.5

### Highlights

- Fixed the packaged Apple sign-in path so the released desktop app exercises the same GSA helper dispatch boundary that local smoke validation checks.
- Completed the onboarding 2FA flow by propagating trusted phone metadata through the API and wiring SMS delivery requests to the backend helper instead of leaving them as a stub.
- Cleaned up helper and desktop build hygiene so local release preparation no longer spills generated Python and helper export files into git status.

### Release Engineering Changes

| Area | Change | Why it matters |
| --- | --- | --- |
| Packaged Apple auth | Desktop smoke and packaged runtime continue through the bundled GSA helper entrypoint instead of a dev-only path | Prevents released macOS builds from regressing into generic onboarding auth failures |
| 2FA contract | Backend 2FA responses now surface trusted phone metadata when Apple provides it, and SMS triggers now execute the helper request path | Keeps onboarding and account sign-in aligned with the server behavior instead of showing dead-end UI affordances |
| Repo hygiene | `.gitignore` now excludes Python helper build output, bytecode caches, and helper export worktrees | Keeps release commits focused on source changes instead of generated artifacts |

## v0.2.4

### Highlights

- Restored packaged desktop auto-update for Apple silicon macOS releases by publishing the updater manifest, matching zip, and blockmap assets GitHub Releases was missing.
- Added a factory reset action in Desktop Settings so you can wipe local data, secrets, and cached runtime state without manually hunting through SideLink support directories.
- Hardened the updater UX so missing release metadata shows a concrete operator-facing error, and Intel macOS builds now fall back to manual DMG updates instead of advertising a broken in-app path.

### Release Engineering Changes

| Area | Change | Why it matters |
| --- | --- | --- |
| GitHub release assets | `release.yml` now publishes the arm64 macOS updater zip, `latest-mac.yml`, and blockmap files alongside the DMG | `electron-updater` can now resolve the live Apple silicon macOS feed instead of failing with a 404 on missing metadata |
| Desktop recovery | Electron main/preload/IPC now support a relaunch-driven factory reset from Settings | Operators can recover a corrupted local desktop install without manual filesystem or keychain cleanup |
| macOS update policy | Intel macOS builds now explicitly use manual updates until the pipeline can publish a separate x64-safe manifest | Prevents ambiguous `latest-mac.yml` feeds from sending Intel builds down a broken in-app update path |

## v0.2.3

### Highlights

- Fixed the packaged macOS desktop build so the bundled Python helper keeps executable permissions after the CI artifact handoff.
- Bundled the native Unicorn runtime required by the packaged Python helper so Apple auth and device flows can actually start inside the released app.
- Preserved the tighter public release surface from `v0.2.2`: helper IPA, DMGs, Windows EXEs, and Linux AppImage/DEB files only.

### Release Engineering Changes

| Area | Change | Why it matters |
| --- | --- | --- |
| Packaged mac runtime | `beforePack` now restores execute permissions on the bundled `sidelink-python` helper before Electron packages the app | Prevents released DMGs from failing packaged smoke checks with `EACCES` when Apple auth and device tooling start |
| Bundled Python helper | `python-bundle/build.py` now explicitly collects Unicorn native libraries and the helper entrypoint suppresses dependency-warning noise | Prevents packaged Apple auth and device commands from failing or corrupting JSON responses inside the shipped app |
| Release asset surface | GitHub Releases still publish only `.ipa`, `.dmg`, `.exe`, `.AppImage`, and `.deb` assets | Keeps the release page limited to directly usable installer/download artifacts |

## v0.2.2

### Highlights

- Reworked the first-run desktop onboarding so it feels like the actual product instead of a placeholder setup form.
- Added an overview-level readiness panel that exposes runtime health, helper availability, Apple signing readiness, and device visibility in one place.
- Tightened local desktop packaging and smoke testing around the bundled Python helper used by Apple auth and device tooling.
- Reduced the public release surface to the files users actually need: helper IPA, DMGs, Windows EXEs, and Linux desktop artifacts.

### Release Engineering Changes

| Area | Change | Why it matters |
| --- | --- | --- |
| Onboarding UI | Setup wizard now uses the same stronger desktop visual language and macOS titlebar inset spacing | First launch feels deliberate and leaves room for the traffic-light controls on macOS |
| Runtime diagnostics | Overview now includes a desktop readiness panel backed by health + helper diagnostics | Packaged-app failures are surfaced as concrete readiness gaps instead of vague broken behavior |
| Local packaging | `npm run desktop:package` now builds the bundled Python helper first and `beforePack` fails if it is missing | Prevents shipping a desktop build that cannot perform Apple auth or device discovery |
| Release assets | GitHub Releases now publish only `.ipa`, `.dmg`, `.exe`, `.AppImage`, and `.deb` assets | Keeps the release page focused on directly usable installer/download artifacts |

## v0.2.1

### Highlights

- Renamed the user-facing product brand to SideLink across the desktop app, control center, iPhone helper, and docs.
- Moved logo generation to one shared pipeline so brand updates can propagate across web, desktop, and iOS helper assets from one place.
- Promoted the helper IPA to a first-class release artifact and pointed the official source feed at the latest published helper asset.
- Reworked the repository surface with a stronger single README and an Apache-2.0 license + NOTICE distribution.

### Release Engineering Changes

| Area | Change | Why it matters |
| --- | --- | --- |
| Branding assets | `scripts/generate-icon-assets.py` now emits desktop, web, and iOS helper brand assets | Future logo updates only need one source change |
| Release assets | GitHub release publishing began including the helper IPA; current CI rebuilds it from the verified tag | Users can install the helper directly from release assets without trusting a developer-staged binary |
| Packaging | Desktop packaging can bundle either a freshly exported or committed helper IPA for local checks | Local packaging remains flexible while published packages use the CI-built artifact |
| License surface | Project metadata now ships under Apache-2.0 with a `NOTICE` file | The legal surface is clearer for redistribution and derivative work |

## v0.2.0

### Highlights

- Hardened desktop release packaging for macOS with architecture-specific build jobs
- Added packaged-app smoke testing so release builds must prove they can start before artifacts are published
- Refreshed the docs site with a stronger visual system and GitHub Pages-ready VitePress configuration
- Clarified first-run authentication so desktop launch no longer relies on seeded credentials

### Release Engineering Changes

| Area | Change | Why it matters |
| --- | --- | --- |
| macOS builds | Separate `mac-arm64` and `mac-x64` release jobs | Prevents cross-arch native module mismatches from slipping into DMG artifacts |
| Packaged startup | `desktop:smoke` launches the packaged app in smoke-test mode | Catches startup regressions before GitHub Release upload |
| Docs hosting | VitePress base path now matches GitHub Pages project hosting | Prevents broken asset URLs on `https://gabrielvuksani.github.io/sidelink/` |
| First-run auth | Desktop first launch now requires explicit admin creation | Removes shipped default credentials from the release path |

### Release Checklist

1. Confirm `package.json` version and `CHANGELOG.md` match the target release.
2. Run `npm run verify` locally.
3. Optionally run `npm run helper:export`, `npm run desktop:package`, and `npm run desktop:smoke` for a local packaging check.
4. Push the tagged release from the exact `origin/main` tip so GitHub Actions can rebuild, attest, and publish the helper and desktop artifacts.
5. Confirm the docs workflow deployed successfully to GitHub Pages.

### Tag Policy

- Cut release tags only from the exact `origin/main` tip you intend to publish.
- Treat published semver tags as immutable. Do not force-move a tag after assets are released.
- If release automation or docs publishing needs a follow-up fix after publish, land that fix on `main` and roll it into the next version instead of rewriting the existing release tag.

::: tip Release URL
Once GitHub Pages is enabled with `Source = GitHub Actions`, the docs site publishes to `https://gabrielvuksani.github.io/sidelink/`.
:::
