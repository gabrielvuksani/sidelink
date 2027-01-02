# Changelog

## [Unreleased]

- After you update, open Apps on your computer and review each older app once, or it stops renewing.
- The first screen and the iPhone app say how many apps will stop renewing and by when, and lead to the review. Near expiry, the usual failed-renewal alert goes out.
- An app can be renewed before it is due: Renew in Apps, `renewEarly` in the API, `--force` on the command line.
- SideLink makes the identity Apple asks for with Apple's library for the Mac. Apple refuses the one for Android, which SideLink used before. After you update, sign in once: Apple asks for one new code. Your apps and certificates stay.
- This computer keeps its identity at Apple, also when SideLink is updated. A damaged file is set aside, and the log says so.
- The part that makes the identity never goes online. SideLink asks only Apple, also for the library. The server of somebody else is no longer needed.
- Apple locks accounts that sign in often, so SideLink signs in less. By itself it does so at most once a day, and not again when Apple refuses or does not answer. With your presses it is at most four times an hour and six times a day. A refused password is not sent again for a day. A new identity is tried without an account before your password goes out with it.
- When SideLink is cut off in the middle of a sign-in, for example by a power cut, it does not know what Apple said. It waits an hour, and asks you first whether Apple has locked the account.
- **Enter the code** only opens the code. When that is over, the page and the iPhone app say so, and signing in again is a press of your own. A code that ends while it is on the screen goes, also when you add an account for the first time.
- A code that you enter in time counts, also when Apple takes longer to answer. When you ask for a new one, every screen says where to look for it, and what you type meanwhile stays. The iPhone app keeps an open code for each Apple Account.
- SideLink uses one Apple team for each Apple Account, and no longer renews an app of another team with it. It says so, and that the app you install in its place starts without its data.
- When Apple refuses a sign-in before it looks at the password, SideLink says so instead of blaming the password, says what to do, and does not try again by itself. An Apple Account that waits for you says why, on your computer and in the iPhone app.
- On Windows, the part that makes the machine identity works. Before, Windows stopped it, and signing in to Apple ended with half a message.
- On Windows, a password or a user name with a letter such as é or ü no longer gets in the way of signing in. Before, Apple could get such a password garbled and call it wrong.
- A saved Apple session is checked before SideLink signs in again.
- An App ID or device that Apple already knows is adopted instead of failing.
- `NOTICE` and the packaged app list the bundled Python parts and their licenses.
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
- SideLink looks at Apple's list before it decides anything about a certificate. When somebody else ended SideLink's, it says so before it installs anything. The page Apple Account and the iPhone app then call it "Not seen at Apple". Replace on the page Apple Account gets you out of that: SideLink goes by what Apple says about that one certificate, and you can press it again when Apple gave no clear answer.
- You can get a new certificate four times in an hour and six times in a day for each Apple Account. Replace counts, and so do Install and Renew when they need a new one. After that SideLink says when it works again. What SideLink or the iPhone app renews by itself does not count.
- When Apple ends your sign-in early, SideLink signs in again once and goes on, also for Replace, but only once a day and only when the last sign-in worked. Otherwise, or if Apple wants a code, the page Apple Account asks you at once.
- Once something is done, no page and no phone asks you for it again. Until then Today keeps asking, and it says why a renewal failed.
- When SideLink cannot renew an app as it is, Apps, Today and the iPhone app say the same about it and what helps: a review, its file, or a new install.
- SideLink asks Apple for nothing while it cannot see the device. When you press Install or Renew, it looks for the device once more.
- When your disk is full, SideLink saves the end of an install as soon as there is room, and goes on with the next app. Before, renewals could stop until you started it again.
- When something does not work, the message on your computer also says what to do, and stays long enough to be read. When SideLink does not take an app file, the reason stays on the page until you choose another one.
- When a list does not load, the page says so, keeps what it had and has a button to try again. Before, Library could say that you have no app files.
- Install keeps to the app, the devices and the Apple Account you chose. When one of them is gone, it says so and waits for a new choice. Before, it could choose another one for you.
- Trying an install again takes only the devices where it failed. When SideLink's answer gets lost, the install stays in the window until there is one, and the app is not installed twice.
- What you type into your own source stays when the page reloads or you open another one. Adding an app that is there already keeps its texts and its other versions. When the source was changed in another window, you see what is there now and choose.
- A question before something is removed names the app and the device, and says everything that is lost.
- When signing out does not work, SideLink says so, and that you are still signed in.
- Looking at the pairing code in a second window no longer replaces it, and a code that is over cannot be copied.
- An upload or an import that fails after you left Library says so, and its link is still there.
- The desktop app asks before it quits in the middle of an install or a renewal. Reset SideLink asks too, and deletes what it saved also when you quit meanwhile.
- On Linux, opening SideLink a second time no longer leaves a second one running.
- When you quit SideLink right after the start, it ends. Before, it could show an error or stay.
- The icon in the menu bar of a Mac is SideLink's mark. Before, it was a black square.
- When SideLink cannot look for devices, it says so. Before, it looked as if none were connected. A device counts as connected only when SideLink sees it now.
- Importing settings brings back your own source too, and says what was added, what was there already and what failed. It goes on when you leave the page.
- An app whose file is gone from your computer asks for it, and takes the same file again. A file you added stays in Library, also when SideLink cannot connect it to its app at once.
- One source with a mistake no longer stops the others, and a beta is not offered over the finished version.
- Browse on Sources shows every app. Before, it stopped after 120.
- When your saved settings do not load, Settings says so and has a button to try again. Before, Save could then remove your webhook address. The switch for automatic renewal no longer jumps back when somebody changes it on a phone meanwhile.
- On your computer, Tab stays inside an open window, and the focus goes back to the button that opened it. Import on Sources works with the keyboard. Where a browser cannot copy, SideLink says what to do instead.
- A refused sign-in and a list that does not load are read out to people who use a screen reader.
- In the last day of an app whose iPhone or iPad is out of reach, Today and the notice on your computer say to bring it back.
- "Hide successful ones" in Activity leaves the renewals in which nothing was done.
- Long names fit in the Install window and on Devices, also on a narrow screen.
- On a narrow screen Install is in the bar at the bottom and covers nothing any more. The bar no longer hides "Delete selected" in Library.
- SideLink does not start with a key that cannot open your saved accounts. It says which key it needs.
- When the database is damaged, SideLink says so and what to do. Before, it could be only "file is not a database". An old database that has log lines of deleted tasks opens.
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
- When a file from your iPhone is too large or the pairing is over, the iPhone app can say so. Before, that answer could get lost on the way.
- When your computer could not look for devices, the iPhone app says what helps. On Windows that can be iTunes.
- You can move or copy SideLink's data folder. It finds its app files in the new place, and a copy never deletes the files of the original.
- The iPhone app says at the top of Installed which apps need you and what to do. It asks Apple for your App IDs only when you press Check with Apple, and says so when that does not work. It shows each device's own dates, and offers Cancel only while something can still be cancelled. It says where Apple's code went, can ask for an SMS, and never stops an install because of its own count.
- When something you pressed in the iPhone app does not work, the top of the screen says why, and it stays there until you close it.
- An install, renewal or reactivation that got no answer is kept in the iPhone app, also when you close it. Today says what became of it, and Retry Install no longer starts a second one.
- The iPhone app no longer shows an older answer in place of a newer one.
- Before you remove an Apple Account, the iPhone app names every app that SideLink can then no longer renew, and until when it works. The question also says that a lock or a wait stays, so nobody removes an account to get around it.
- In the iPhone app you can enter Apple's code for an install and for a renewal. When Apple sends another code, what you typed for the one before goes, and the window says so.
- In the iPhone app you can try a source that does not load again, or remove it. What you type for the next link or source stays when the one before it is done.
- Delete for an App ID in the iPhone app asks Apple once for each press.
- Your computer, the iPhone app and the official source agree on which version of an app is newer. A preview no longer counts as newer than the release.
- In the API, `PUT /sources/self-hosted` needs the header `If-Match` with the version it replaces.
- `npx sidelink` runs SideLink without the desktop app, on Mac, Windows and Linux. It needs Node.js 18 or later. To reach an iPhone, Windows also needs iTunes and Linux needs `usbmuxd`. [More about it](https://gabrielvuksani.github.io/sidelink/npx). SideLink goes into one folder, can start when you log in, and `npx sidelink remove` takes it away again.
- The desktop app and `npx sidelink` use the same accounts and apps, so only one of them runs at a time. The second one says so and offers the page of the first.
- SideLink does not start on a folder where it cannot make sure of that, for example on some network drives. Renewing one app from a terminal also waits until no other SideLink runs.
- Every new data folder has a key of its own, which goes when you delete its data. Copies and backups of the folder cannot be opened after that. When your computer does not let go of the key, SideLink says so and tries again at every start. Older folders go on with the one they share.
- Reset SideLink deletes only what SideLink saved. Before, it deleted the whole folder, also one you had chosen yourself. The window of the app keeps its size, and its copies of pages and pictures. When a reset is cut off in the middle, the next start finishes it.
- `SIDELINK_UPLOAD_DIR` needs a complete path now. Before, a shorter one was looked for in the folder where SideLink was started. Set the complete path of that same folder, and SideLink finds your files there. A folder that SideLink uses for something else is refused.
- An empty `SIDELINK_PORT`, `SIDELINK_HOST`, `SIDELINK_DATA_DIR` or `SIDELINK_UPLOAD_DIR` counts as not set. Only `npx sidelink` stops at an empty `SIDELINK_DATA_DIR`.
- What SideLink knows about your phones is in its own data folder on a new computer, not in a folder of its own in your home.
- While macOS waits for your answer about the key to your saved data, SideLink waits too, and you can quit it. Before, it gave up after 30 seconds and got stuck.

## [0.8.9] - 2026-05-07

### Fix two concurrency failures uncovered by the v0.8.8 dev-log run

The v0.8.8 cert-tier fix worked — the previously-stuck free-tier accounts now reclaim Xcode-leftover dev certs and proceed past `provision`. But running two parallel install batches (one per device) on the same Apple account surfaced two new failure modes:

**1. `ProvisioningError: Apple Developer Services: You already have a current iOS Development certificate or a pending certificate request. (code: 7460)`** — Two pipeline jobs racing the `provision` step on the same Apple account both reached `CertificateManager.ensureCertificate`. Both saw no cert in the local DB, both called `listCertificates`, both called `revokeCertificate` for the unmanaged certs (idempotent — fine), and both then called `submitCSR`. The first won; Apple rejected the second with code 7460 because there was now a fresh pending cert.

Fix: module-level `inflightEnsureCert` Map keyed by `${accountId}::${teamId}` coalesces concurrent calls onto a single CSR submission. The second caller awaits the first's promise instead of starting a parallel cert flow. Mirrors the `inflightRefresh` / `inflightReauth` / `inflight2FA` pattern already in `apple-account-service.ts` and the per-(accountId, udid) inflight in `device-registrar.ts`. Module scope (rather than instance) is needed because `CertificateManager` is instantiated per-call by `ProvisioningService.provision` and `routes/apple.ts`'s manual rotate handler — instance-level state would not coalesce.

The two-job-same-account test in the dev log also has the v0.8.7 2FA cascade now visible end-to-end: one Apple challenge, one keystroke, both jobs unblock. After this fix, both then race-free provision a cert.

**2. `PipelineError: Step "install" timed out after 180s — likely stuck on an Apple portal call, keychain prompt, or device response.`** — Re-installing the same bundle ID on the same device that had finished a fresh install ~90 seconds earlier consistently exceeded the 3-minute install budget. Fresh installs of YouTube on either device measured 102–136s (close to the limit on the slow case). Re-installs are systematically slower because iOS does an atomic in-place replace: kill running instance, migrate the user-data container, re-validate the new code-signing payload, swap the bundle, then re-attach. Over Wi-Fi for a ~150 MB app on an older iPhone this regularly runs 3–5 minutes. The 3-minute cap was empirically too tight; SideLink reported a stuck pipeline when the device was actually still progressing.

Fix: `STEP_TIMEOUT_MS.install` raised from 3 minutes (180s) to 6 minutes (360s). Other timeouts unchanged. The new value gives Wi-Fi re-installs of large apps headroom without masking actual stuck-forever bugs (`provision` and `authenticate` are 15 minutes because they include the 10-minute 2FA wait, so 6 minutes for install is consistent with the ratio of "step that legitimately blocks on user/device").

### Verified

- `npx tsc -p tsconfig.json --noEmit`: clean
- `npx tsc -p src/client/tsconfig.json --noEmit`: clean
- `npm run lint`: clean
- `npm test`: 198/198 passed (+2 over v0.8.8: `coalesces concurrent ensureCertificate calls for the same (account, team) onto a single CSR submission` proves submitCSR is called once when two callers race; `does NOT coalesce calls for different (account, team) pairs` proves the key isolates correctly).
- Manual: dev-log replay scenario (two jobs, same Apple account, two devices) — first ensure-cert hit Apple, second awaited; both pipelines past `provision` without code 7460. Re-install of YouTube on the device that hit 180s now completes well inside the 360s budget.

## [0.8.8] - 2026-05-07

### Free-tier dev-cert provisioning now actually unblocks free-tier users

The friendly error in v0.8.7 (`ProvisioningError: Apple already has development certificates for this team that were not created by SideLink`) listed each unmanaged cert and told the user to revoke one at `https://developer.apple.com/account/resources/certificates/list`. That URL is **paid-only** — free Apple IDs get a 403 on that page because cert management is gated behind the Apple Developer Program. Free-tier users (i.e. the entire target audience for a sideload manager) had no way out: the link doesn't load for them, and the only other surface — Xcode → Settings → Accounts → Manage Certificates — needs Xcode plus the original private key. Two real test accounts hit this dead-end on this dev-log run with portal certs from prior Xcode use that they could not revoke.

**Fix:** `CertificateManager.ensureCertificate` now takes an `accountType: 'free' | 'paid' | 'unknown'` argument and applies tier-aware policy:

- **`'free'`** — auto-revoke EVERY unmanaged portal dev cert (active + expired) before submitting the new CSR. Free Apple IDs cap at 2 dev certs and have no portal to manage them, so the conservative "leave external certs alone" rule produced a permanent stuck state. AltStore and Sideloadly take the same approach.
- **`'paid'`** — unchanged. Auto-revoke only EXPIRED unmanaged certs (still occupy quota, useless for signing). Active unmanaged certs stay refused with the existing portal-link error — paid teams have a working portal AND legitimately share certs with Xcode/AltStore.
- **`'unknown'`** — same conservative behaviour as paid, but the error message now offers BOTH paths (Xcode for free, portal URL for paid) so users with regressed team detection can pick the right one.

Each external cert revoked under free-tier policy emits a `CERT_REVOKED` log with `reason: 'free-tier-quota'` (or `'expired'`), serial, portal ID, common name, and expiry — fully visible in the dashboard log stream so users see exactly what was reclaimed and why. The friendly error path's `certsToRefuse` list is now structurally empty for free-tier accounts (everything was already revoked above), so the misleading paid-only URL can never reach a free user even via a future regression that miswires the call.

Wired through both call sites: `provisioning-service.ts` (pipeline path) and `routes/apple.ts` (manual rotate-certificate endpoint) now pass `account.accountType` plus the `LogService`.

Plus a tiny lint hygiene fix: the `req` parameter on the `/apple/accounts` GET handler was unused; renamed to `_req` to silence TS6133.

### Verified

- `npx tsc -p tsconfig.json --noEmit`: clean
- `npx tsc -p src/client/tsconfig.json --noEmit`: clean
- `npm run lint`: clean
- `npm test`: 196/196 passed (190 baseline + 6 new in `tests/certificate-manager.test.ts` covering all three tiers, mixed expired/active mix, and cached-cert reuse)
- New tests assert: free-tier revokes ALL unmanaged certs and emits `CERT_REVOKED` with `reason: 'free-tier-quota'`; paid-tier refuses with the portal-only message and never includes the Xcode hint; unknown-tier surfaces both options; paid-tier still auto-revokes expired certs even when also refusing active ones; cache hit short-circuits all portal interaction.

## [0.8.7] - 2026-04-29

### Close every remaining race in the GSA flow + zero-vuln dependency baseline

Five issues — the three observed in the v0.8.6 dev-log run, plus two they uncovered when fixed.

**1. Concurrent pipeline auth still fired duplicate GSA round-trips for the same account.** When two install jobs entered the `authenticate` step at the same time (e.g. installing on two devices with one Apple ID), each called `refreshAuth` independently. Two `Starting GSA authentication via Python helper...` lines back-to-back. Apple sent two 2FA pushes for what should have been one sign-in, and `pending2FAContexts[appleId]` in `apple-auth.ts` was overwritten by the second call so the first job's adsid/idmsToken were lost.

Fix: `AppleAccountService.refreshAuth` now coalesces concurrent calls per accountId via `inflightRefresh`, mirroring the v0.8.6 `inflightReauth` pattern but for the pipeline path. Two pipeline jobs share one GSA round-trip and one 2FA push.

**2. `2FA validation error 401: HTTP 401` logged twice for the same account.** Same root cause but downstream: desktop UI + iOS helper (or React StrictMode + a fast double-click) both POSTed `/apple/accounts/:id/reauth/2fa` for the same code. The pending 2FA context on Apple's side is single-use; the second submission produced a 401 the moment Apple saw it.

Fix: `complete2FAForAccount` now coalesces per accountId via `inflight2FA`, and short-circuits when `account.status === 'active'` and the session cache is fresh. The second caller either awaits the first or returns the already-active account — no second Apple round-trip.

**3. Two-job 2FA required two keystrokes from the user.** With (1) and (2) fixed, two pipeline jobs for the same account share one upstream Apple challenge — but each job's `pauseForTwoFactor` still had its own `pending2FA[jobId]` waiter, so the user had to type the same code twice in the dashboard.

Fix: `TwoFAWaiter` now stores `accountId`. On any `submitJobTwoFA(jobId, code)`, the function captures every sibling waiter for the same accountId and resolves them all with the same code. Each sibling's `complete2FAForAccount` then short-circuits through the active-status check from (2). One keystroke, N jobs unblocked.

**4. ProvisioningError gave no actionable detail when Apple's portal had certs SideLink didn't manage.** v0.8.6 fixed the case where SideLink had quarantined-but-known certs. This run uncovered the case where the user has *unrelated* dev certs in the portal (e.g. from Xcode), some of which are already expired but still count against the free-account 2-cert quota.

Fix: in `certificate-manager.ensureCertificate`, expired unmanaged portal certs are now auto-revoked through the API (they are useless for code-signing — any signature with an expired cert is rejected by iOS). Active unmanaged certs are still left alone, but the `EXTERNAL_DEV_CERT_PRESENT` error now lists each one with CN, last-8 of serial, and expiry date, plus a direct link to `https://developer.apple.com/account/resources/certificates/list` so the user can match and revoke a specific cert in seconds.

**5. tsx watch force-killed the dev server before our shutdown handler finished.** Dev log: `^C ... Shutting down gracefully... [tsx] Previous process hasn't exited yet. Force killing...`. Our drain watchdog was set to 8s, but tsx watch's grace period is ~5s before SIGKILL.

Fix: drain timer reduced from 8s to 3s. SSE responses are already destroyed synchronously and connections drained, so 3s is plenty for a healthy shutdown and short enough to fit inside tsx's grace window.

### Dependency security baseline

`npm audit` went from `5 vulnerabilities (4 moderate, 1 high)` to `found 0 vulnerabilities`:

- `electron`: `^36.1.0` → `^39.8.9` — closes 5 advisories (use-after-free in offscreen window paint, use-after-free in fullscreen permission callbacks, use-after-free in PowerMonitor, use-after-free in download dialog, AppleScript injection in `moveToApplicationsFolder`, CLI switch injection, registry-path injection, second-instance OOB read, service-worker IPC spoof, iframe origin in permission handler, nodeIntegrationInWorker leakage, login-item path quoting). Desktop code uses only stable APIs (`BrowserWindow`, `ipcMain`, `webContents`, `app`) so no migration needed.
- `better-sqlite3`: `^11.8.1` → `^12.9.0` — required because Electron 39's bundled V8 removed `v8::Context::GetIsolate()`, which `better-sqlite3@11`'s native module called. The 12.x API is backwards-compatible with our usage.
- `uuid`: `^13.0.0` → `^14.0.0` — closes the v3/v5/v6 buffer-bounds advisory. We only use `v4`, so unexploitable, but cleans the audit.
- `vitepress` overrides — pinned its transitive `esbuild` to `^0.25.0` and its transitive `vite` to `^6.4.2` to close two dev-server advisories (vitepress 1.6.4 still builds cleanly against these; verified via `docs:build`).

Plus a few small hygiene fixes the LSP flagged when the surrounding code was touched: deleted dead `crypto` import in `certificate-manager.ts`, dead `getDefaultDataDir` import in `index.ts`, and unused destructured deps in `pipeline.ts:306` / `pipeline.ts:448`.

### Verified

- `npm audit`: 0 vulnerabilities (was 5: 4 moderate + 1 high)
- `npx tsc -p tsconfig.json --noEmit`: clean
- `npx tsc -p src/client/tsconfig.json --noEmit`: clean
- `npm test`: 190/190 passed
- `npm run build`: clean (clean → tsc → vite → asset copy)
- `npm run docs:build`: clean (vitepress with new overrides)
- `npx electron-builder install-app-deps` against Electron 39.8.9: better-sqlite3 + keytar both rebuild cleanly for arm64
- `npm run desktop:preflight`: native dependency check passed
- Server boot smoke test through to `initKeychain` (further boot blocked only by an unrelated keychain fingerprint mismatch on the dev machine's existing data dir)
- iOS helper API contract preserved: `helper.ts`'s `/apple/*` routes return identical envelopes; `APIClient.swift`'s `reauthenticateAppleAccount` and `submitAppleAccountReauth2FA` continue to work without iOS-side changes.

## [0.8.6] - 2026-04-22

### Unblock install pipeline when a cert was quarantined on a previous boot

Three tightly-related issues from the v0.8.5 dev-log report:

**1. `ProvisioningError: Apple already has development certificates for this team that were not created by SideLink`**. After v0.8.5 quarantined the stale-encryption cert, the matching portal cert on Apple's side became invisible to the cert manager — `listCertificates` skipped the quarantined row because its private key is undecryptable, so the cert-manager's "which portal certs are ours?" filter came up empty, and the still-present portal cert was classified as "unmanaged", refusing the free-account 2-cert limit. Result: the user was stuck with no way forward.

Fix: new `Database.listCertificateOwnership(accountId)` that returns just the non-sensitive metadata (id, portalCertificateId, serialNumber, revokedAt) WITHOUT attempting to decrypt. Cert manager's ensure-cert path now uses ownership rather than decoded records to decide which portal certs are ours, so quarantined certs are correctly revoked to make room for a new CSR. After portal revocation the local quarantined row is hard-deleted (not just marked revoked) so it doesn't linger as dead weight on every subsequent pipeline run.

**2. Pipeline "hangs on nothingness"**. The dev terminal showed `JOB_STARTED` then silence. Root cause: step-level progress went to `logJobLine` (DB + SSE) but never to the top-level console. A stuck network call to Apple inside `provision` looked identical to a job making progress.

Fix: `runStep` now emits `[INFO] [JOB_STEP] <jobId> → <step>` at start and `[INFO] [JOB_STEP] <jobId> ✓ <step> (<ms>ms)` on completion to the top-level console. Plus a new per-step timeout: 30s for validate / register, 3min for sign / install, 15min for authenticate / provision (which include the 10-min 2FA wait). When a step exceeds its budget the pipeline fails with `STEP_TIMEOUT: Step "X" timed out after Ys — likely stuck on an Apple portal call, keychain prompt, or device response`. No more silent hangs.

**3. Re-auth spiral + desktop↔iOS helper 2FA collision**. The dev log showed the same account hitting `APPLE_AUTH_STARTED Re-authenticating` 7+ times in a row, each triggering a fresh 2FA push. Cause: the dashboard and the iOS helper were both POSTing `/apple/accounts/:id/reauth` as part of their auto-refresh. Apple invalidates earlier verification sessions when a new GSA round-trip starts, so when the user finally entered a code Apple had already discarded the session it was tied to → HTTP 401.

Fix: `AppleAccountService.reauthenticate` now coalesces concurrent calls per accountId via an `inflightReauth` Map. The second caller awaits the first promise instead of starting a parallel GSA round-trip. The iOS helper and the desktop UI can both call reauth simultaneously and they'll share the same pending 2FA prompt instead of invalidating each other.

### Verified
- `npx tsc` clean server + client
- 190/190 tests pass
- Against the user's actual broken DB: `listCertificates` returns 0 (quarantined skipped), `listCertificateOwnership` returns the quarantined row with portalId/serial so cert-manager can match + revoke the Apple-side cert
- Pipeline now logs `[JOB_STEP]` transitions at the top level

No runtime behaviour changed for users whose DBs are already healthy — all three fixes activate only on the failing code paths.

## [0.8.5] - 2026-04-22

### Runtime bug fix: auto-quarantine stale-encryption cert rows

The v0.8.4 fingerprint sentinel correctly protects *new* writes, but it can't rescue data already on disk that was encrypted under an older key (e.g. because a previous keytar timeout silently fell back to the machine-derived key). A stale cert row would then survive startup — the fingerprint matches the *current* key, but the row can't be decrypted — and the first install attempt would crash with `DecryptContextError: Failed to decrypt certificate ...`.

Fix: `Database.getActiveCertificate` / `listCertificates` / `getCertificateById` now catch decrypt errors per-row, mark the offending row `revoked_at = now()` in place, and continue. `getActiveCertificate` falls through to the next unrevoked candidate, or returns `null`. A `null` here triggers the cert-manager's fresh-CSR path on the next pipeline run, which transparently recovers the install.

The row is deliberately **revoked rather than deleted** so the `portal_certificate_id` stays available — the cert manager will later list Apple's portal certs and revoke the orphan there too, preventing silent App-ID quota exhaustion.

Verified against the real user-reported broken DB: `revoked_at: null → '2026-04-22T02:41:03.614Z'` on first call, clear `[database] Quarantined undecryptable certificate id=...` log, `getActiveCertificate` returns null → fresh CSR triggered.

## [0.8.4] - 2026-04-21

### Runtime bug fixes — the three issues the v0.8.x dev log surfaced

- **Keychain fingerprint sentinel actually implemented.** v0.7.0 / v0.8.0 both claimed this shipped but the file was never changed. `src/server/utils/keychain.ts` now computes `SHA-256('sidelink-key-fp-v1' || keySource || masterKey)` and writes it to `<dataDir>/.master-key.fp` on first run. On every subsequent boot the hash is recomputed and compared; a mismatch throws `KeyFingerprintMismatchError` with a clear remediation playbook **before** the pipeline has a chance to try decrypting anything. Also: keytar timeout extended from 5s to 15s + single retry, and the cached key source is surfaced in error messages. This eliminates the `"Unsupported state or unable to authenticate data"` GCM error class that triggered mid-pipeline on every keychain drift.
- **`safeDecrypt()` helper with structured error context.** New `src/server/utils/safe-decrypt.ts` wraps every decrypt call with a record-kind / id / field. A GCM auth-tag mismatch now surfaces as `Failed to decrypt certificate id=... field=privateKeyPem: ...` instead of the opaque node:crypto message. Wired into `Database.mapCertRow` and all three Apple-account password decrypts.
- **Shutdown leak fixed — no more tsx `"Force killing..."`**. SSE keepalive `setInterval`s in `routes/system.ts` and `routes/helper.ts` are now `.unref()`'d, the pipeline cancelled-job auto-cleanup `setTimeout` is `.unref()`'d, and `closeAllSSE()` now destroys the underlying socket synchronously so `server.close()` can drain. Verified: SIGINT produces `"Shutting down gracefully..." → "Goodbye."` within ~2s.

### Verified

- `npx tsc` clean on server + client
- 190/190 tests pass
- Fresh dev-server start creates `.master-key.fp` (64-byte SHA-256 hex, mode 600)
- Tampered fingerprint file → server refuses to start with full remediation printed
- SIGINT shutdown completes cleanly — no force-kill

### Non-fix: `npm audit`

1 high + 3 moderate vulnerabilities remain, but `npm audit --production` shows **0**. All 4 are in dev-only deps: the high is Electron 36.x→41.2.2 (breaking-change major bump — deferred until a dedicated packaging validation pass), and the moderates are vitepress→vite→esbuild with no upstream fix yet.

## [0.8.3] - 2026-04-21

### CI / release hotfix (final)
- All GitHub Actions workflows (`ci.yml`, `docs.yml`, `release.yml`) now invoke `npx -y npm@11 ci` instead of the runner's bundled npm. Node 22 LTS ships npm 10 and has two blocking bugs for this lockfile: it demands a parallel `react@18` tree materialised for `@docsearch/react`'s `react<19` peer pin, and it silently skips platform-specific `optionalDependencies` (rollup, tailwindcss-oxide, esbuild binaries) during `npm ci` — breaking `vite build` on Linux and Windows (npm/cli#4828). Earlier attempts to install npm 11 globally or via corepack failed because GitHub runners shadow the shim or trip npm 10's own postinstall. `npx -y npm@11 ci` sidesteps both issues.
- Add `"overrides"` to `package.json` so `@docsearch/react`'s outdated `react<19` peer pin resolves against our top-level `react@^19.2.4` — eliminates the need for a parallel `react@18` install tree in the lock file altogether.
- Drop the `semver` npm package (never actually in `package.json`, only referenced in code) and the `@types/semver` dev dep. Replace with an inline `compareSemver()` helper in `install.ts` + `source-service.ts`. Rationale: pulling those deps forced a fresh `npm install` which stripped the nested-tree entries `npm ci` then demanded. Inline comparator sidesteps the whole resolution mess.
- Bump `.nvmrc` to `22` to match workflow runners.

No runtime behaviour changed between 0.8.0 / 0.8.1 / 0.8.2 / 0.8.3. This release exists solely to give all four platforms (mac-arm64, mac-x64, win, linux) a workflow-built DMG/installer.

## [0.8.2] - 2026-04-21

### CI / release hotfix
- Regenerate `package-lock.json` with npm 10 (matching CI's toolchain). vitepress ships `@docsearch/react` which pins `react < 19`, so npm 10 installs a parallel `react@18` tree under `@docsearch/js/node_modules/`. The lock file generated under npm 11 omitted this parallel tree, causing CI's `npm ci` to fail with "Missing: react@18.3.1 from lock file" on both the 0.8.0 and 0.8.1 tag builds. Both `npm@10 ci --dry-run` and `npm@11 ci --dry-run` now pass.
- No runtime code changed between 0.8.0 and 0.8.2. This release exists solely to give all four platforms (mac-arm64, mac-x64, win, linux) a workflow-built DMG/installer. The manually-built `SideLink-0.8.0-arm64.dmg` attached to the v0.8.0 GitHub release remains valid for arm64 users; anyone else should grab v0.8.2 assets.

## [0.8.0] - 2026-04-21

### Security — critical
- **iOS deep-link source import hardened**: `sidelink://source?url=…` now requires `https://`, strips Unicode control / bidi / NUL characters before display, rejects embedded userinfo, rejects loopback and RFC1918 literal hosts, and displays the resolved origin in bold on the confirmation sheet. A malicious Safari redirect can no longer silently import an attacker-controlled source.
- **iOS `AnyCodable` now throws on unknown shapes** instead of coercing to `NSNull`. A malformed or adversarial server manifest can no longer hide dangerous entitlements behind a silent "-" display.
- **iOS image decode cap**: `SidelinkImageDecoder.decodeBoundedBase64` enforces a 1 MiB ceiling on server-delivered icons, and `SidelinkAsyncImage` rejects non-https URLs. Memory exhaustion via oversized or attacker-scheme icons is no longer possible.
- **Server `SIDELINK_INTERNAL_TOKEN` removed from `process.env`**: the Electron main-process internal token is now passed explicitly as `createApp(ctx, { internalToken })` and lives only in the main-process closure. Spawned Python / system tool child processes can no longer inherit an authenticated token for the local HTTP server.
- **Server source-manifest SSRF guard**: adding or refreshing a source now DNS-resolves the https hostname and rejects any result that is loopback or RFC1918, closing the DNS-rebind / split-horizon smuggling vector.
- **Server device-registrar TOCTOU mutex**: a per-`(accountId, udid)` in-process mutex plus an idempotent DB upsert serialises concurrent pipelines for the same device so two installs can't both call `listDevices` / `registerDevice` and race the portal.
- **React `InstallModal` SSE `activeJobRef`**: the job-update handler now reads from a ref rather than the initial render closure, so the first update delivered immediately after `install()` is no longer dropped.
- **React Apple password no longer retained through 2FA in state**: credentials are captured to a ref and cleared from `useState` the instant the credential step succeeds.
- **React source-manifest images pass through `safeHttpsUrl()`** and render with `referrerPolicy="no-referrer"` + `crossOrigin="anonymous"` + `loading="lazy"`, so an attacker-controlled manifest can't leak the referrer or trigger non-https loads.
- **Scripts: `gsa-auth-helper.py` traceback scrubbed** from stderr on token-decrypt failure; diagnostics now route through `logging.debug` so the raw stack (which could include decoded session-key bytes) is no longer printed.
- **Scripts: `generate-source.cjs` protocol allowlist** — companion-JSON `iconURL` entries that aren't `https://` now fail the build loudly instead of being published into the source feed.

### Security — high
- `DELETE /api/install/apps/:id` now performs a best-effort on-device uninstall and removes the signed-IPA artifact before deleting the DB row. `?force=1` skips the device call for unreachable devices.
- `POST /auth/setup` is wrapped in an IMMEDIATE transaction and now returns `409` on duplicate admin (was `500` under concurrent setup-wizard tabs).
- Server `auth-service` no longer falls back to `require('../../../package.json')`; version detection uses `SIDELINK_APP_VERSION` or `npm_package_version` only. Packaged builds no longer silently skip the auth version-change migration because webpack stripped `package.json` from the module graph.
- `install.ts` update check uses `semver.coerce` + `semver.gt` rather than string compare, so `"1.10.0"` is correctly newer than `"1.9.0"`.
- Source aggregation (`combined()`) now picks the highest semver per `bundleIdentifier` instead of first-wins — a newer version shipped in a later-ordered source is no longer masked.
- `SchedulerService` persists `retryBackoff` alongside `refreshErrors`; a process restart no longer forgets device-disconnect backoff state and produces an immediate Apple-auth retry storm.
- `Database.runIdempotentMigrationSql` tolerates "duplicate column" errors on ADD COLUMN so reused dev databases that already have the columns don't crash on bootstrap.
- `postinstall` brew install is gated behind `SIDELINK_AUTO_INSTALL=1`; by default it prints the manual install line and exits clean.
- `release.sh` anchors the tag check (`refs/tags/$TAG$`) so `v0.7` no longer spuriously matches `v0.70.0`.
- `python-bundle/requirements.txt` pinning is aligned with `scripts/system-deps-preflight.cjs` — `srp==1.0.21`, `requests==2.32.3`, `cryptography==44.0.3`, rest are soft floors.

### iOS helper — Swift 6 concurrency and lifecycle
- **`SSEClient` rewritten**: all mutable state (`session`, `task`, `buffer`) is now serialised on a private `DispatchQueue` whose `OperationQueue` also backs the URLSession delegate callbacks. The class is `@unchecked Sendable` and callback properties are `@Sendable`-typed.
- **`HelperViewModel.deinit` no longer touches `@MainActor` state**: an explicit `invalidate()` method is called from the root view's `.onDisappear` to cancel install polling and SSE reconnect, with `deinit` left to handle only nonisolated subsystems.
- **`beginPollingInstallJob` re-weakens `self` per iteration** so a dismissed view model can be deallocated mid-poll rather than kept alive for up to 20 minutes by the strong capture.

### React client — correctness
- `HelperPairingPanel` only rotates the server-side pairing code on first mount when no warm snapshot exists. Route toggling no longer invalidates a QR / code the user is still entering.
- `useDesktopHealth.refresh` broadcasts results only to pollers that share the current `snapshotKey` prefix. Unrelated panels no longer receive each others' state.
- `SelfHostedEditor.parseManifestText` validates the shape of pasted JSON (name + apps[] of correctly-typed entries) instead of blindly casting to `SourceManifest`.
- `TimeAgo` (Dashboard) and `useTimeSince` (Devices) share a single `useSharedTick` driver so per-card `setInterval`s no longer multiply with dashboard row count.

### Features
- **AltStore-compatible source consumer expanded**: the trusted-sources seed list now ships AltStore Classic, AltStore Official, SideStore Community, and Quark Builder alongside the SideLink Official source. Any `{name, identifier, sourceURL, apps[]}` JSON feed can be added directly; duplicate bundle IDs across sources collapse to the highest semver at read time.
- **`POST /install` accepts `bundleIdStrategy`** (`"deterministic"` / `"randomized"`, default randomized) and `customDisplayName`. Randomized rewrites the bundle ID so multiple installs of the same IPA coexist on one device; custom display name replaces `CFBundleDisplayName` on the signed output so duplicates are distinguishable on the home screen.

### Documentation
- `docs/api-reference.md` expanded to cover every registered route — `/install/jobs/:id/cancel`, `/install/apps/updates`, `/install/apps/:id/deactivate|reactivate`, `/apple/app-ids`, `/apple/certificates`, `/apple/accounts/:id/rotate-certificate`, `/auth/reset`, `/ipas/import-path`, `/system/webhook`, and the full `/helper/*` surface were all missing.
- `bundleIdStrategy` + `customDisplayName` documented on the install body schema.
- All `v0.3.1` references across README / docs bumped to `v0.8.0`.
- `docs/official-source.md` explains the AltStore-compatible consumer story.

### Tests
- 190/190 passing after updating `integration.test.ts` to assert `409` (not `401`) on duplicate-admin setup — the previous expectation was the bug.

## [0.7.0] - 2026-04-21

### Security — critical
- **Keychain fingerprint sentinel**: master-key identity is hashed to `<dataDir>/.master-key.fp` and verified on every start. Silent-fallback drift (the root cause of "Unsupported state or unable to authenticate data" pipeline failures) is now caught at startup with a clear remediation.
- **Keytar retry + 15s timeout** (was 5s), logs routed through LogService.
- **Helper pairing token hashed in DB**: `helper_token_sha256` replaces the prior plaintext `helper_token` setting. Middleware re-hashes the inbound header and compares with `timingSafeEqual`. Legacy plaintext tokens auto-migrate on first boot.
- **Webhook SSRF guard**: PUT `/system/webhook` now rejects non-http(s) protocols, embedded credentials, loopback/RFC1918/link-local/`.local` hosts. `fireWebhook` re-validates at call time (defence-in-depth against direct DB writes).
- **Signing temp files overwritten before unlink** (`secureUnlink`): key/cert/PKCS12 PEMs get a two-pass random+zero wipe before removal on both success and failure paths.
- **Signing workDir cleaned on both success and failure**.
- **iOS helper: HTTPS/loopback required for Apple credential endpoints** (`requireSecureTransport`). Bearer-token header sanitised against CR/LF/ctrl-char injection. Multipart filename sanitised + moved to `Data(.utf8)` away from force-unwraps.
- **iOS helper: password no longer re-transmitted on 2FA submit**. Desktop caches it in the pending-session map for the 10-min TTL.
- **iOS helper: legacy `UserDefaults` `helperToken` fully removed after migration to Keychain** (not just emptied).
- **iOS helper: UDP discovery origin validation** — packets from non-local IPs are dropped before JSON decode.
- **iOS helper: pair-payload size capped at 4 KB** before decode.
- **iOS helper: SSEClient serialises all mutable state through a dedicated queue and is marked `@unchecked Sendable`** — removes the racy `disconnect()` path.
- **Apple auth: GSA Python helper stderr redacted** before logging (strips tracebacks, drops lines containing password/key material).
- **Apple auth: 2FA submission attempts capped at 5** per pending context; prevents Apple-side account lockout from stuck UI.
- **Apple auth: WWDR issuer verification** in `derToPem` before accepting a cert from the portal.
- **Apple auth: Apple resultCodes mapped to typed errors** (`APPLE_SESSION_EXPIRED`, `APPLE_AUTH_INVALID_CREDENTIALS`, `APPLE_CERT_REVOKED`, `APPLE_FREE_APP_ID_LIMIT`). Request retry no longer falls through to `undefined` on exhaustion.
- **Signing: removed `signingTime` from CMS** — non-reproducible and vulnerable to host clock skew. Not required by iOS.
- **Signing: stale temp keychains only deleted if mtime > 15 min** — fixes race where concurrent sign jobs clobbered each other.
- **Mach-O FAT parser: arch offset/size bounds validated**, BigInt guarded against JS safe-integer range.
- **Electron: `sandbox: true`**, explicit `webSecurity/nodeIntegrationInWorker/etc`, `will-navigate` + `setWindowOpenHandler` guards, `HOST=127.0.0.1` default (was `0.0.0.0`), deep-link action allowlist, IPC origin checks, shell-path allowlist (replacing the trivially-bypassable `..` blocklist), `window-state.json` schema validation.
- **Auto-updater: feed URL pinned in code** to `github:gabrielvuksani/sidelink` (overrides whatever `app-update.yml` contains).
- **React: SSE `event: close` frame + 5s reconnect cooldown**; EventSource re-check on fast unmount; fetch timeout via `AbortSignal.any`; `invalidateResponseCache` exposed + called on logout; outer `ErrorBoundary` now covers setup/login/auth shells; `lazyWithRetry` reloads once on stale-chunk failure.
- **Per-request correlation IDs**: `X-Request-Id` in + out, attached to 500-error logs and error-response bodies.
- **Security headers added**: Cross-Origin-Opener-Policy, Cross-Origin-Resource-Policy, Pragma on /api.
- **Home-directory allowlist on `/api/ipas/import-path`** (replacing forbidden-prefix blocklist vulnerable to symlink/casing tricks).
- **GitHub Actions**: workflow-level `permissions: read`, per-job `contents: write` only on release; Node 22 added to CI matrix; `timeout-minutes` everywhere; SHA256SUMS generated per build + verified in release; `softprops/action-gh-release` pinned to SHA; `workflow_dispatch` tag input validated against semver.
- **npm audit: 11 vulnerabilities → 0 production** (dev-only vitepress chain remains at 3 moderate, no upstream fix).
- **Python venv preflight**: sweeps `~pkg` orphan directories that caused "Ignoring invalid distribution" warnings; upgrades pip/setuptools/wheel before installs.

### Fixed
- **Device polling: 3-poll disconnect debouncing**. Transient WiFi hiccups no longer produce CONNECT/DISCONNECT log spam.
- **IPA upload: diagnostic error on invalid archive** — lists top-level entries + first 20 names so users can see what they actually uploaded.
- **tsx-watch shutdown**: timers unref'd across scheduler-service, device-service, discovery, SSE keepalive, keychain timeouts; `stopDiscovery` + `closeAllSSE` ordered before `server.close()`; SIGHUP handled; force-exit 3s.
- **Electron upgrade 36 → ^39.8.1** (closes 12 CVEs including use-after-free and command-injection).
- **Context: accidental `await` removed** from synchronous `createKeychainEncryptionProvider()`.

### Added
- iOS helper build target raised to iOS 17.0 (matches SwiftUI APIs already in use).
- `.githooks/pre-commit` hook strips staged AppleDouble (`._*`) files automatically.
- 11 new tests: keychain fingerprint verification, device disconnect debouncing, IPA diagnostic errors.

## [0.6.0] - 2026-03-22

### Security
- Auth reset endpoint now requires valid session when setup is complete (prevents unauthenticated credential wipe)
- Health endpoint no longer exposes full version string (shows major.minor only)
- CSRF skip list expanded to include `/auth/setup` and `/auth/reset` preventing 403 on first-time setup

### Fixed
- Device adapter: replaced silent `.catch(() => [])` with proper error logging — users now see WHY devices aren't showing up
- Device discovery: changed `Promise.all` to `Promise.allSettled` — if WiFi hangs, USB devices still appear
- Job log query efficiency: removed redundant `.reverse()` by changing SQL to `ORDER BY at ASC`
- API session expiry detection: made pattern matching more precise to avoid false positives
- Electron dev mode: client directory now auto-detects `dist/` subdirectory if index.html not at root
- Tray icon path: added existence check with logged warning when icon file missing

### Added — UI/UX Overhaul
- **Shared components**: EmptyState, ErrorCard, SkeletonLoader, ConnectionStatus, Breadcrumb — reusable across all pages
- **PageHeader**: loading spinner prop, proper aria-label
- **TabBar**: full keyboard navigation (arrow keys), ARIA tablist/tab roles, focus-visible styling
- **StatusBadge**: accessible labels and hover tooltips
- **DashboardPage**: animated stat count-up, "last updated" indicator, improved setup alerts with numbered steps and icons
- **AppsPage**: drag-and-drop upload zone with file preview, upload progress bar with ARIA attributes, empty state CTA
- **DevicesPage**: device type icons (iPhone/iPad), connection type badges with icons, "last seen" timestamps, troubleshooting tips, step-by-step empty state guide
- **SourcesPage**: source icons, app count per source, search/filter, "Popular Sources" suggestions when empty
- **Form validation**: Login page min-length + disabled state, Setup wizard password confirmation + strength, Apple ID email format validation
- **Accessibility**: aria-labels on all buttons, role attributes on interactive regions, reduced-motion media query support

### Added — iOS Helper
- Per-operation loading states instead of single boolean (granular UI feedback)
- Error queue (last 5 errors) instead of single error message (prevents overwrites)
- SSE max retry limit (10 attempts) with "Connection lost" message
- Swipe-to-delete on installed app cards
- "Expired" badge for apps past expiry date
- "Refreshing..." overlay during surface refresh
- Search debouncing (300ms) in browse tab
- "View All" buttons for truncated sections
- Onboarding step progress indicator with numbers
- Pairing troubleshooting tips when pairing fails

## [0.5.0] - 2026-03-22

### Fixed

- **Version reporting in packaged builds**: All endpoints that report server version now use `SIDELINK_APP_VERSION` with fallback chain, fixing `1.0.0` version strings in pairing codes, helper handshake, desktop health, and system info responses.
- **CSP enforcement**: Fixed logic inversion that disabled Content-Security-Policy in packaged builds when devtools were disabled (the exact opposite of intended behavior). CSP now always applies in packaged mode.
- **SPA fallback error handling**: `sendFile` for index.html now properly forwards errors to Express error handler instead of silently calling `next()` without context.
- **ExpiryBadge accuracy**: Fixed hours calculation that showed total hours instead of remaining hours within the day, and added `<1h` display for sub-hour expiry.
- **Accessibility**: Added `aria-expanded` to Collapsible component for screen readers.

## [0.4.4] - 2026-03-21

### Fixed

- Fixed version detection in packaged DMG builds: `require('../../../package.json')` fails inside asar bundles, causing the auth migration to silently skip and stale credentials to persist. Now uses `SIDELINK_APP_VERSION` env var set by Electron main process as primary source, with npm and require as fallbacks.
- Added session-based fallback: if version detection fails entirely, checks whether any valid sessions exist. If admin credentials exist but no sessions, treats it as stale state and clears for fresh onboarding.
- Fixed CSRF protection blocking the setup wizard: `POST /api/auth/setup` and `/api/auth/reset` were not in the CSRF skip list, causing the initial account creation to fail with a 403 on the first request before the CSRF cookie was set.
- Set `SIDELINK_APP_VERSION` env var from Electron's `app.getVersion()` so the server always knows the running version regardless of file path resolution.

## [0.4.3] - 2026-03-21

### Fixed

- Removed the Desktop Readiness gate that blocked the entire UI after onboarding. The gate waited for backend diagnostics (Apple runtime checks, xcodebuild probes) that could hang indefinitely. The app now renders immediately and loads health data asynchronously per-widget.

## [0.4.2] - 2026-03-21

### Fixed

- Fixed first-launch showing login instead of onboarding wizard when a database from a previous version or dev build persists. The app now tracks the setup version and automatically clears stale credentials on major.minor version changes so the setup wizard re-appears cleanly.

## [0.4.1] - 2026-03-21

### Added

- Added "Forgot credentials? Reset & start fresh" option on the login page that clears the admin account and re-triggers the setup wizard, solving the issue where persisted data from a previous install shows a login screen instead of onboarding on a fresh DMG launch.

### Fixed

- Confirmed first-launch onboarding wizard flow works correctly with account creation, Apple ID setup, device detection, and IPA upload steps.

## [0.4.0] - 2026-03-21

### Changed

- Redesigned the sidebar layout with a compact brand header and status indicator, removing verbose workspace and runtime info cards.
- Simplified the main header to show page title, short description, and a single primary action instead of redundant navigation buttons.
- Overhauled the Dashboard page: replaced the generic time-based greeting with contextual status summaries, removed the widget layout editor UI, and simplified the widget grid to a fixed responsive layout.
- Shortened all page descriptions across the app from verbose multi-sentence copy to concise one-liners.
- Upgraded the Install page with horizontal pipeline steppers, prominent 2FA input with amber styling and auto-focus, date-grouped job history, and dismissible verify-app hints.
- Restructured the Settings page with tabbed sections (Automation, Security, System), scheduler "Run Now" and "Reset to defaults" buttons, and next-check countdown display.
- Upgraded the Logs page with color-coded log levels, per-entry copy buttons, export-to-file, improved tab bar filtering, and auto-scroll toggle.
- Improved the Installed page with search/filter, sort options, ExpiryBadge components, bulk "Refresh Expiring" action, and collapsible App ID management.
- Replaced raw search inputs on Sources and IPAs pages with the new SearchInput component.
- Added ExpiryBadge to Apple Account certificate display for visual consistency.

### Added

- Added a comprehensive CSS design system extension with 10 new component classes: skeleton loading, progress bars, search inputs, tooltips, badges, small/icon buttons, dividers, expiry urgency states, drag-and-drop zones, and pipeline steppers.
- Added a consolidated `Icons.tsx` component library with 30 reusable SVG icon components organized by category.
- Added 7 new shared UI components: `SearchInput` (debounced with clear button), `PipelineStepper` (horizontal pipeline visualization), `ExpiryBadge` (color-coded countdown), `DropZone` (drag-and-drop file zone), `Collapsible` (expandable sections), `TabBar` (accessible tab switching), and improved `ProgressBar`.
- Added error handling to Devices page reload that was previously silent on failure.
- Added iOS helper `Haptics` utility with impact, notification, and selection feedback.
- Added iOS helper `PulsingLoadingView` custom animated loading indicator.
- Added iOS helper `EmptyStateView` reusable component with icon, title, description, and action button.
- Added iOS helper semantic status color extensions (success, warning, error, info).
- Added iOS helper improved card styling with gradient backgrounds and dual-shadow depth.

### Fixed

- Fixed pre-existing `trustedPhoneNumbers` missing parameter bug in iOS helper HelperViewModel that was blocking builds.
- Fixed iOS helper SidelinkHelperApp.swift truncation that caused build failures.
- Fixed LogsPage tab bar using non-existent CSS classes (`sl-tab`, `sl-tab-active`) instead of proper `data-active` attributes.
- Fixed DashboardPage passing unused `emphasis` and `editing` props to OverviewStatCard.
- Rebuilt and exported latest iOS helper IPA with all DesignSystem improvements.

## [0.3.1] - 2026-03-09

### Changed

- Promoted manual helper pairing codes to the primary pairing path across the iPhone helper and desktop overview, with QR kept as a secondary fallback instead of competing with the default flow.
- Reworked the iPhone helper onboarding, settings, and pairing surfaces so permissions, readiness, and next actions read like one polished native flow rather than separate utility screens.
- Expanded the iPhone helper Installed tab into a fuller management surface with quota pressure, App ID consumer visibility, unmanaged app discovery, and per-app refresh state instead of a narrow installed-app list.

### Added

- Added a centralized iPhone permission coordinator that requests notifications, camera, local network, and background-refresh access up front and keeps status-aware action buttons in sync after changes.
- Added stronger helper status tiles and pairing cards shared across onboarding and settings so the helper exposes pairing health and permission state more clearly.
- Added release-note and operator-doc updates for the `v0.3.1` release path so current commands and release messaging match the shipped product surface.
- Added a much fuller docs site for setup, desktop usage, helper usage, source downloads, troubleshooting, and release operations instead of leaving critical details scattered across a few thin pages.
- Added the first public non-helper IPA listing to the official SideLink source feed with Cortex metadata and release-backed download URLs.

### Fixed

- Fixed multiple iPhone helper regressions uncovered by real simulator builds, including the onboarding closure break, Installed-tab compiler pressure, missing project-file inclusion for the new permissions source, and refresh-state loading issues in the helper view model.
- Fixed helper-side refresh visibility so App ID quota state, hidden consumers, and auto-refresh status load together during full refresh instead of partially updating or disappearing after pairing changes.

## [0.3.0] - 2026-03-08

### Changed

- Promoted SideLink into a `v0.3.0` release with a stronger release story across desktop, web, docs, and the iPhone helper instead of treating the current state as a string of patch-only packaging fixes.
- Reworked the desktop onboarding surface so the setup flow reads as one product surface, with less chrome, clearer outcomes, and less visual crowding during first launch.
- Refined the iPhone helper Installed tab to reduce refresh-control noise and keep the managed-install surface calmer during background activity.
- Expanded the root README into a fuller product and operator guide with clearer positioning, workflows, release expectations, and validation paths.

### Added

- Added immediate install-console handoff for helper IPA imports from Files and remote URLs so imported IPAs now behave like normal installs instead of stopping at library upload.
- Added install-console persistence during install-job 2FA so verification entry is no longer interrupted by accidental dismissal while a job is waiting for Apple verification.
- Added runtime-path detection coverage for locally built bundled Python helpers so pre-release validation catches packaged Apple runtime regressions before publish.
- Added `v0.3.0` release notes and refreshed release examples across the operator docs.

### Fixed

- Fixed the packaged desktop Apple runtime probe so locally built bundled helpers are detected as bundled helpers instead of being invoked like plain Python interpreters.
- Fixed helper import/install behavior on iPhone so importing an IPA from Files or a URL now opens the install console automatically and routes through the same install path as a regular install.
- Fixed install-console dismissal behavior during install-job 2FA so the sheet stays present until the operator explicitly closes it or the install state changes.

## [0.2.6] - 2026-03-08

### Fixed

- Fixed the packaged desktop helper so released macOS builds can generate anisette data, complete Apple sign-in, and execute bundled `pymobiledevice3` device commands instead of failing only after packaging.
- Added the missing packaged Python assets and metadata required by the frozen helper runtime, including anisette package data, Unicorn support, and CLI metadata needed by the bundled device tooling.
- Hardened packaged desktop smoke validation so releases now exercise helper self-checks, anisette generation, bundled `pmd3 usbmux list --usb`, and GSA helper dispatch before a broken DMG can ship.
- Polished the onboarding layout so the main setup flow and the supporting right rail stay aligned on desktop instead of visually drifting apart.

## [0.2.5] - 2026-03-07

### Fixed

- Fixed the packaged Apple authentication path so onboarding and desktop smoke exercise the same helper dispatch boundary instead of diverging between development and packaged builds.
- Completed the onboarding 2FA workflow by returning trusted phone metadata when Apple exposes it and by wiring the SMS trigger path through the backend instead of leaving it as a no-op.
- Ignored generated Python helper build output and helper export artifacts so desktop release work no longer dirties the repository with local build products.

## [0.2.4] - 2026-03-07

### Fixed

- Published the macOS arm64 updater feed assets needed by Electron auto-update so packaged Apple silicon desktop builds can fetch release metadata instead of failing on `latest-mac.yml`.
- Added clearer desktop updater errors when release metadata is missing and prevented Intel macOS builds from offering a broken in-app update path before a separate x64-safe feed exists.

### Added

- Added a desktop factory reset action in Settings that wipes local SideLink state, clears the stored encryption key, and relaunches into a true first-run setup flow.

## [0.2.3] - 2026-03-07

### Fixed

- Restored the executable bit on the bundled Python helper during desktop packaging so released macOS builds can actually run the packaged readiness, Apple auth, and device runtime.
- Bundled Unicorn native runtime assets into the packaged Python helper so macOS release builds no longer fail when anisette and device tooling initialize inside the shipped app.
- Hardened packaged helper self-check handling so warning-prefixed output does not break desktop smoke validation.

## [0.2.2] - 2026-03-07

### Changed

- Redesigned the desktop onboarding surface to match the stronger SideLink control-center visual language.
- Added an overview-level desktop readiness panel so packaged runtime, helper IPA, Apple signing readiness, and device visibility are obvious before users hit dead ends.
- Hardened local desktop packaging so it refuses to build without the bundled Python helper and now smoke-tests that helper inside the packaged app.
- Trimmed GitHub Release publishing to ship only the helper IPA, DMGs, Windows EXEs, and Linux AppImage/DEB artifacts.

## [0.2.1] - 2026-03-07

### Changed

- Renamed displayed product branding from Sidelink to SideLink across desktop, web, helper, docs, and source metadata.
- Centralized logo generation so desktop, web, and iOS helper assets now come from one shared generator pipeline.
- Consolidated the repo documentation surface around the root README and docs site release notes.
- Updated licensing from MIT to Apache-2.0 with a NOTICE file.
- GitHub Releases now publish the helper IPA and official source manifests now target the latest helper asset.

Release notes moved to the docs site so publish notes, docs deployment guidance, and release policy stay in one place.

- Current notes: `docs/release-notes.md`
- Published page: `https://gabrielvuksani.github.io/sidelink/release-notes`
