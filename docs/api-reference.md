# API Reference

Base URL: `http://localhost:4010/api`

This is the practical HTTP surface, organised by operational use rather than generated-schema noise. Every currently-registered route is listed — if you find a route in the codebase that isn't here, that's a documentation bug.

## Overview

- Response envelope: authenticated JSON APIs return `{ ok: boolean, data?: T, error?: string }`.
- Auth modes:
  - `Public`: no auth required.
  - `Session`: `sidelink_session` cookie (or `Authorization: Bearer <internalToken>` for the trusted in-process Electron caller).
  - `Helper Token`: `x-sidelink-helper-token` header. Tokens are SHA-256 hashed at rest; the server never stores the plaintext after the pairing exchange.
- CSRF: cookie-authenticated routes under `/api` require an `x-csrf-token` header matching the `_csrf` cookie. `/auth/status`, `/auth/login`, `/auth/setup`, pairing, SSE and helper routes are exempt, and so is a request with the internal token in its `Authorization` header.
- Request bodies are JSON, except file uploads. Form posts are not read.
- Validation source of truth: `src/server/utils/validators.ts`.

## Rate Limits

- Auth tier: `20/min` (`/api/auth/*`)
- Apple auth tier: `5/min` (session-authenticated Apple sign-in operations)
- Upload tier: `10/5min` (session-authenticated IPA uploads)
- General tier: `240/min` (all other authenticated `/api/*` routes)
- Pairing abuse admission: `60/min` per IP for every method/case/trailing-slash variant of `/api/system/pair`
- Pair-code redemption: `8/5min` per IP, charged only to admitted `POST /api/system/pair` requests
- Invalid helper-token probing: `240/min` per IP; verified tokens do not consume this bucket
- Authenticated helper reads: `600/min` per verified helper-token digest
- Authenticated helper mutations: `60/min` per verified helper-token digest
- Helper SSE: one authenticated-read token on admission plus at most `4` concurrent streams per verified helper-token digest

Rate-limit response headers include `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `Retry-After` on `429`.

Notes:

- Pairing abuse and code-redemption buckets are independent: alternate methods do not consume the eight redemption attempts. Pairing requests have a `1 KiB` body ceiling before parsers; unsupported methods return `405` with `Allow: POST` after bounded body handling.
- Valid helper read, mutation, invalid-token, and SSE-concurrency limits are independent. `GET`/`HEAD /helper/app-ids?sync=true` is mutation-only; ordinary reads remain available after mutation exhaustion. An established SSE stream consumes no further read tokens.
- At the helper SSE concurrency cap, `X-RateLimit-Limit: 4`, `X-RateLimit-Remaining: 0`, `Retry-After: 1`, and `X-Sidelink-SSE-Connection-Limit: 4` describe reconnect admission rather than the separate read bucket.
- `GET /api/events` remains outside the general burst bucket. `GET /api/helper/events` uses the dedicated helper-read admission and concurrency cap above.

## Public Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Process health, uptime, memory, setup status |
| `POST` | `/system/pair` | Exchange 6-digit pairing code for helper token |
| `GET` | `/sources/self-hosted` | Public self-hosted source manifest. The `ETag` header says which version it is |

### `POST /system/pair`

- Auth: `Public` (rate-limited)
- Request body:
  - `code: string` (exactly 6 digits)
- Success `200`:
  - `data.token` helper token (plaintext, returned once)
  - `data.serverName`, `data.serverVersion`, `data.backendUrl`, `data.apiBasePath` (or `null`)
- Errors:
  - `400` invalid code format
  - `401` code expired or already consumed
  - `405` non-`POST` method (`Allow: POST`)
  - `413` body exceeds `1 KiB`
  - `429` pairing abuse or code-redemption limit exhausted

## Auth Endpoints

| Method | Path | Auth | Request Body |
| --- | --- | --- | --- |
| `GET` | `/auth/status` | Public | none |
| `POST` | `/auth/setup` | This computer, or a setup code | `{ username, password, setupCode? }` |
| `POST` | `/auth/login` | Public | `{ username, password }` |
| `POST` | `/auth/logout` | Session | none |
| `POST` | `/auth/password` | Session | `{ currentPassword, newPassword }` |
| `POST` | `/auth/reset` | Session | none |

Notes:
- `setup` works from the computer SideLink runs on. From another computer it needs the code that `npm run web` prints in its terminal while there is no login, and answers `403` without it. `status` says which applies: `setup` is `here`, `code` or `elsewhere`.
- `setup` returns `409` when an admin already exists — a concurrent setup-wizard tab cannot crash the server.
- `setup` and `login` set the `sidelink_session` cookie. It is marked secure only when the request came over https. Any first answer sets the `_csrf` cookie.
- `password` clears the session cookie on success and ends every session of the user, with their open event streams.
- `logout` ends that session's open event streams.
- `reset` removes the login and ends every session, every open event stream and every phone's access, so the first-run wizard appears again. A phone paired through `SIDELINK_HELPER_TOKEN` stays until that setting is changed, and the answer then says `phoneStillPaired: true`.

## Apple Account Endpoints

| Method | Path | Auth | Request Body |
| --- | --- | --- | --- |
| `POST` | `/apple/signin` | Session | `{ appleId, password }` |
| `POST` | `/apple/2fa` | Session | `{ appleId, password, code }` |
| `POST` | `/apple/2fa/sms` | Session | `{ appleId, phoneNumberId }` |
| `POST` | `/apple/2fa/resend` | Session | `{ appleId }` |
| `GET` | `/apple/accounts` | Session | none |
| `GET` | `/apple/accounts/:id` | Session | none |
| `GET` | `/apple/accounts/:id/code-request` | Session | none |
| `POST` | `/apple/accounts/:id/reauth` | Session | none, SideLink uses the saved password |
| `POST` | `/apple/accounts/:id/reauth/2fa` | Session | `{ code }` |
| `DELETE` | `/apple/accounts/:id` | Session | none |
| `POST` | `/apple/accounts/:id/rotate-certificate` | Session | optional `{ certificateId }`. When that one has already ended, or an app is being installed with it, nothing is changed and the answer is `409`. After four presses in an hour or six in a day it is `429`, and `error` says when it works again. Installs and renewals that need a new certificate count as well, except those SideLink starts itself |
| `GET` | `/apple/app-ids` | Session | optional query: `sync=true`, `signIn=true` |
| `GET` | `/apple/app-ids/usage` | Session | none |
| `DELETE` | `/apple/app-ids/:id` | Session | none. `409` while an app on a device uses it or is being installed with it |
| `GET` | `/apple/certificates` | Session | none |

Notes:
- When Apple wants a code, `signin` and `reauth` return `{ requires2FA: true, appleId, authType, trustedPhoneNumbers, sentTo, problem }`. `sentTo` is `"devices"`, the ID of a phone, or `null` when nothing was sent. `problem` then says why.
- Each Apple Account has one open request for a code, shared by every sign-in and every waiting job, for ten minutes. Signing in again does not send another code. `2fa/sms` and `2fa/resend` do, and return the request as it is then. `code-request` returns it, or `null`.
- After a wrong code the request stays open. A refused code answers with `data`: the request, or `null` when it is over.
- `app-ids/usage` returns `weeklyCreated`, what SideLink made in the last 7 days, and `weeklyLimit`, a number only for accounts known to be free. SideLink does not stop at it. `maxWeekly` and `maxActive` are there for older phone apps.
- An account that a job is using cannot be removed: `409`, and `error` names the app.
- `app-ids?sync=true` forces a round-trip to Apple's dev portal; omitting the flag returns the locally cached set. When Apple cannot be asked for one of the accounts, `problem` beside `data` says why, and the list has what SideLink had saved. Without `signIn=true` SideLink only uses the session it has. With it, SideLink may sign in again, which can send a code, so it is only for a press.

## Device Endpoints

| Method | Path | Auth | Request Body |
| --- | --- | --- | --- |
| `GET` | `/devices` | Session | none |
| `POST` | `/devices/refresh` | Session | none |
| `POST` | `/devices/:udid/pair` | Session | none |
| `GET` | `/devices/:udid/capabilities` | Session | none |

Notes:
- `/capabilities` returns `{ hasLiveContainer, liveContainerBundleId, totalAppsInstalled }` used by the install modal to surface upgrade paths. It answers with `422` when the device does not say which apps are on it.
- An empty list means that there is no device. When SideLink could not find out, `GET /devices` and `POST /devices/refresh` answer with `422` instead. `GET /devices` still lists the devices it knew before, with a `problem` beside `data` that says why some may be missing or gone.

## IPA Library Endpoints

| Method | Path | Auth | Request Body |
| --- | --- | --- | --- |
| `POST` | `/ipas/upload` | Session | multipart form (`ipa` file) |
| `GET` | `/ipas` | Session | none |
| `GET` | `/ipas/:id` | Session | none |
| `DELETE` | `/ipas/:id` | Session | none |
| `POST` | `/ipas/import-url` | Session | `{ url }` |
| `POST` | `/ipas/import-path` | Session (internal token only) | `{ path }` |

Validation highlights:
- Only `.ipa` extension accepted for uploads.
- Upload size cap: 2 GB, for uploads and for links. An app can take up to 4 GB when unpacked, with up to 65,000 files. A larger one answers `400`.
- An upload, also from the iPhone app, may take up to 3 hours. SideLink closes the connection when nothing arrives for 5 minutes. Every other request has to arrive within 5 minutes.
- A broken file, a file without an app and one with several apps answer `400`, and `error` says which.
- `import-url` takes https links, and http links to a computer at home. At home means a private address, `localhost` or a name that ends in `.local`. Every other link must lead to a public address, also after a redirect. So must any link that a public source names. A source at home may name addresses at home.
- `import-path` answers `403` to everyone but the desktop app, which uses it for files opened from Finder.
- An app file that a job is using cannot be deleted: `409`, and `error` names the app.

## Install Pipeline Endpoints

| Method | Path | Auth | Request Body |
| --- | --- | --- | --- |
| `POST` | `/install` | Session | see body schema below |
| `GET` | `/install/new-app-ids` | Session | query: `accountId`, `ipaId`, `deviceUdid` once for each device, optional `includeExtensions=true` and `bundleIdStrategy` |
| `GET` | `/install/jobs` | Session | query filters: `accountId`, `deviceUdid`, `status` |
| `GET` | `/install/jobs/:id` | Session | none |
| `GET` | `/install/jobs/:id/logs` | Session | none |
| `POST` | `/install/jobs/:id/cancel` | Session | `{ expectedRevision, expectedUpdatedAt }` |
| `POST` | `/install/jobs/:id/2fa` | Session | `{ code, expectedRevision, expectedUpdatedAt }` |
| `GET` | `/install/apps` | Session | optional query: `deviceUdid` |
| `GET` | `/install/apps/updates` | Session | none |
| `DELETE` | `/install/apps/:id` | Session | optional query: `force=1` |
| `POST` | `/install/apps/:id/deactivate` | Session | none |
| `POST` | `/install/apps/:id/reactivate` | Session | none |
| `GET` | `/install/apps/:id/repair` | Session | Preview the original artifact and preserved installation identity |
| `POST` | `/install/apps/:id/repair` | Session | `{ includeExtensions: boolean, artifactSha256: string }` |

### `POST /install` body schema

| Field | Type | Notes |
| --- | --- | --- |
| `accountId` | string | Apple Account id to sign with |
| `ipaId` | string | IPA artifact id from `/ipas` |
| `deviceUdid` | string | Target device UDID |
| `includeExtensions` | boolean (optional) | Sign bundled `.appex` plug-ins too |
| `bundleIdStrategy` | `"deterministic"` or `"randomized"` (optional) | Default `"randomized"`. `"deterministic"` generates a stable SideLink namespace from the original ID and Apple team. `"randomized"` generates a random ID for the first mapping. Both reuse the saved effective ID thereafter; this option does not create duplicate installations of an existing mapping. |
| `customDisplayName` | string (optional) | Rewrites `CFBundleDisplayName` and `CFBundleName` on the signed output. Renewal preserves this choice. |

Notes:
- `GET /install/new-app-ids` says in `newAppIds` how many new App IDs an install would need, as far as SideLink knows. It starts nothing and asks Apple nothing. `null` means that SideLink does not know the team of this Apple Account yet. When the account or the app file is gone, the answer is `404`.
- `POST /install`, `POST /install/apps/:id/reactivate`, and `POST /install/apps/:id/repair` accept an optional `Idempotency-Key` header and return `202` with the queued job. A successful response confirms acceptance only; poll the job endpoint or consume `job-update` events for the terminal outcome.
- Job cancellation and job 2FA are compare-and-command operations. Clients must echo the exact rendered receipt's `revision` and `updatedAt`; the host returns `409` with `code: "JOB_VERSION_MISMATCH"` when that receipt has changed.
- `DELETE /install/apps/:id` defaults to best-effort on-device uninstall before deleting the DB row. `?force=1` skips the physical uninstall; dashboard **Remove from tracking** uses this flag so the installed app and its device data remain untouched. Both modes wait up to 10 seconds for an active device operation, then reread the record under the same device lock. If the device stays busy (for example, a renewal waiting for a verification code), they return `409` with `code: "DEVICE_BUSY"` and change nothing; they are never queued to run after the request has ended. Deactivation and the helper's removal routes follow the same rule. Uninstall failures return warnings with the successful local removal. `POST /install/apps/:id/deactivate` is the explicit physical removal action that retains tracking for later reactivation.
- `GET /install/apps/updates` looks in the combined source and returns apps with a newer version there: `installedAppId`, `appName`, `bundleId`, `installedVersion`, `installedBuild`, `availableVersion` and `downloadURL`. `1.10.0` is newer than `1.9.0`. For an app that an older SideLink installed only the build is known. Then `installedVersion` is `null`, and the app is listed unless the source names the same build.

### Renewal outcomes and saved recipes

A job's existing `status` remains `queued | running | waiting_2fa | completed | failed`. The additive `outcome` field is `null | installed | renewed | reactivated | not_needed`. Treat `completed` as a terminal receipt, then inspect `outcome` before displaying an installation or renewal success. `outcomeReason` is `not_due | deactivated | active | too_early | null`. `active` means that a reactivation found the app active already, for example because the button was pressed twice. A client that meets a reason it does not know can say that nothing was done.

Refreshes resolve their options from the original installation under the device lock. If the active app is outside the renewal window (48 hours by default, configurable by `refreshThresholdMs`), or the app is deactivated, the durable job completes with `outcome: "not_needed"`. A refresh sent with `renewEarly: true` skips the window check, but not the deactivated check, and must still end with a later expiry. An app whose signing certificate has ended is due at once, whatever its date, and any valid new date counts for it. No authentication, signing, installation, installed-app timestamp/counter update, or refresh webhook is performed. Automatic scheduling excludes deactivated apps and records that need renewal repair; those wait for the owner's explicit repair.

A refresh, repair or reactivation that comes while the app waits for the time all apps of an account share (`certificate-retry` or `old-certificate`) completes with `outcome: "not_needed"` and `outcomeReason: "too_early"`. It is no failure: Apple was asked for nothing new, nothing was installed, and no webhook is sent. A refresh goes on by itself, and `nextStep` in `GET /system/scheduler/states` says when. A repair or a reactivation has to be sent again, and the log of the job says from when on.

Deactivation uses that same in-process device lock and rereads the installed
record after acquiring it. A renewal already installing completes before
deactivation uninstalls the app; a renewal waiting behind deactivation sees the
new status and skips. Repeated deactivation requests do not uninstall twice.
Both admin deletion modes and helper tracking removal share this lock and
reread the record after acquiring it; a waiting renewal cannot recreate a
removed tracking record.

Each verified installed app stores an internal version-1 `installRecipe`: account/team/device scope, original and effective main/extension bundle IDs, bundle-ID strategy, extension choice, effective/custom display name, the versioned `profile-constrained-v1` entitlement policy, and original artifact ID/SHA-256/build/marketing version. Refresh and reactivation reuse that recipe. Invalid, missing, unknown-version or identity-mismatched recipes require explicit repair rather than default options. The admin installed-app record exposes `renewalRepairRequired`; helper projections expose this flag without the raw recipe.

Whether SideLink can renew an app as it is has one answer, and every list, the review and the scheduler give the same one. `GET /install/apps` has it in three fields:

- `renewalRepairRequired`: SideLink cannot renew the app until its owner does something. Alone it means a review.
- `sourceFileMissing`: the app needs the file it was installed from. It is no longer in Library, it is gone from the disk, or another version lies in its place. Uploading the same file again settles it.
- `mustInstallAgain`: `null`, or why SideLink can never sign the same app again. `"account-gone"`: its Apple Account is no longer in SideLink. `"other-team"`: it belongs to another Apple team than the one SideLink uses now. `"unclear-team"`: what was saved about it names two teams. It can only be installed again, and the new app starts without its data.

The team comes from the saved settings and from the certificate and the profile the app was signed with. A job asks again before the sign-in and right before the first change at Apple. When it finds another file than the one the app was installed from, that is noted with the app, and nothing is tried again until the file changes, the same file is uploaded or the app is reviewed. When version 0.8.6 has written the app again with another file, its saved settings no longer count.

Before successful registration, the pipeline requires successful installation output and exact target-device main bundle, marketing version, build version and boolean `ProfileValidated: true` readback. RSD connections first check the endpoint's actual UDID and use that endpoint for installation and readback. The pipeline uses the earliest date among the new main and extension profiles and the signing certificate. A due renewal must move that date forward, except when the app's old certificate has ended. The app record and successful job outcome commit in one database transaction. Failed readback preserves the prior app record. `verification.profileExpirySource: "issued-profile"` explicitly means host-side profile bytes: the current device query does **not** measure the embedded installed profile's UUID or expiry, prove app launch, or establish app-data/keychain preservation.

Once committed, completion is not rewritten as failure if publishing an app
update or completion diagnostic fails. The host records a separate
`JOB_PUBLICATION_FAILED` warning (with a console fallback if logging also fails),
and clients can refetch the durable receipt.

A job changes in the database first. Only then do events and clients hear of it. When the disk takes nothing before the phone has the app, the job stops. The end of a job, and everything after the phone has the app, is tried again until it is saved. Until then the job stays as it was, its device and its Apple Account stay in use, and nothing is done twice on the phone.

Recipes and outcomes use database schema 17. Schema 18 adds `renew_early` to jobs. Schemas 19 to 23 keep what SideLink knows about sign-ins, certificates and requests to Apple. Schema 24 adds the note that the file of an app is another one now. The current schema is 24. Log lines whose job is gone are left out at schema 15, and the log says how many. The deferred Inbox branch also introduced unrelated versions 17 to 20. Startup checks the renewal-specific schema columns before migration and rejects a database from that branch as well as any higher unknown version; switching between those branches requires an explicitly reviewed migration, not opening either branch’s production database in the other. Confirmed database corruption is preserved and stops startup, including subsequent unattended launches, rather than creating an empty account store.

### Explicit repair of legacy installations

`GET /install/apps/:id/repair` returns:

- `installedAppId`, preserved `appName` and effective `bundleId`;
- `deviceUdid`, known `deviceName` or `null`, `accountId`, and `accountAppleId` or `null`;
- `installedVersion`: `{ version, build }`, with `version: null` when only the build is known;
- `repairRequired`, `olderVersion` (whether an older SideLink installed it), and `unavailableReason` (`null` when review can proceed, otherwise what helps instead);
- `artifact`: `null`, or `{ id, name, bundleId, version, build, sha256, extensions: [{ bundleId, name }], replacesDeletedFile, hasChanged }` for the original matching artifact. `replacesDeletedFile` is true for a file uploaded again after the first one was deleted. `hasChanged` is true when it is still the same app and version, but no longer the same file.

The client must display the target app, device and account, ask the user explicitly whether to preserve all bundled extensions, and submit `{ includeExtensions, artifactSha256 }` with a request key. No extension choice is inferred for a legacy record. The digest is an optimistic check on the reviewed artifact, not a value the user needs to type. The server derives account/device/effective bundle identity from its installed record and rejects missing, mismatched or changed source artifacts. A verified repair persists the recipe and returns a job with `operation: "repair"`; the existing installed record changes only after verification. Missing original artifacts remain a restoration task, not an automatic substitute download. Repeating the same keyed request replays its durable job; reusing its key for different choices is rejected.

## Source Endpoints

| Method | Path | Auth | Request Body |
| --- | --- | --- | --- |
| `GET` | `/sources` | Session | none |
| `POST` | `/sources` | Session | `{ url }` |
| `POST` | `/sources/:id/refresh` | Session | none |
| `DELETE` | `/sources/:id` | Session | none |
| `GET` | `/sources/:id/apps` | Session | none |
| `GET` | `/sources/:id/manifest` | Session | none |
| `GET` | `/sources/combined` | Session | none |
| `GET` | `/sources/community` | Session | none |
| `GET` | `/sources/self-hosted` | Public + Session | none |
| `PUT` | `/sources/self-hosted` | Session | full manifest payload, and the header `If-Match` with the `ETag` of the version it replaces |
| `GET` | `/sources/trusted-sources` | Session | none |

A source can be on the Internet over https, or at home over https or http. At home means a private address, `localhost` or a name that ends in `.local`. Any other name is looked up first and must lead to a public address, also after a redirect.

When aggregated into the combined source, duplicate `bundleIdentifier` entries are reduced to the highest semver rather than first-wins, so a later-ordered source shipping a newer version doesn't get masked by an older first entry.

## System Endpoints

| Method | Path | Auth | Request Body |
| --- | --- | --- | --- |
| `GET` | `/system/today` | Session | none |
| `GET` | `/system/dashboard` | Session | none |
| `GET` | `/system/logs` | Session | query: `limit`, `level` |
| `DELETE` | `/system/logs` | Session | none |
| `GET` | `/system/scheduler` | Session | none |
| `POST` | `/system/scheduler` | Session | `{ enabled?, checkIntervalMs?, refreshThresholdMs? }` |
| `POST` | `/system/scheduler/refresh/:id` | Session | optional `{ renewEarly }` |
| `POST` | `/system/scheduler/refresh-all` | Session | optional `{ onlyDue }` |
| `GET` | `/system/scheduler/states` | Session | none |
| `GET` | `/system/auto-refresh-states` | Session | none |
| `GET` | `/system/desktop-health` | Session | none |
| `GET` | `/system/export-config` | Session | none |
| `POST` | `/system/import-config` | Session | what `export-config` returned |
| `GET` | `/system/webhook` | Session | none |
| `PUT` | `/system/webhook` | Session | `{ url }` (empty string unsets) |
| `GET` | `/system/helper/doctor` | Session | none |
| `POST` | `/system/helper/pairing-code` | Session | none |
| `POST` | `/system/helper/ensure` | Session | optional `{ teamId }` |
| `POST` | `/system/helper/ensure-ipa` | Session | optional `{ teamId }` |

Notes:
- `GET /system/today` returns the fleet-wide daily-operations projection: active work, expiry pressure, fleet summary, and actionable attention items. `renewalWindowMs` is the renewal window as it is set. `expiryHorizonDays` is the same in whole days, rounded up, for older phone apps. An app in `expiryPressure` with `certificateEnded: true` may not open, whatever `daysRemaining` says. `dueNextSteps` says what the apps in `expiryPressure` wait for, in sentences that are ready to show. Apps that come next or have an entry in `actions` are not in it.
- `GET /system/scheduler/states` returns one entry for each installed app. `waitsFor` says what holds a due renewal up: `"sign-in"`, `"certificate"` when the signing certificate has to be replaced first, `"phone"` while SideLink does not see the device, also when it could not look just now, `"owner"` while automatic renewal is off, `"retry"` after a failure, `"certificate-retry"` when the app already lasts as long as the certificate in use and Apple gave no new one, `"old-certificate"` when Apple ends every new profile with an older certificate, or `"apple-answer"` for some minutes after Apple was asked to end the certificate in use and gave no clear answer. The last four have the time in `nextTryAt`, and the last three have the same time for all apps of an account. `waitsFor` is `null` when the renewal runs or comes next. `nextStep` is a sentence that is ready to show, for every app that is due. `failureReason` says why the last try failed. It is `null` when `nextStep` says the same already; `lastError` always has it.
- `PUT /system/webhook` rejects an address that is not http(s), has a name or password in it, or names this computer or a private IP. A hostname is looked up when the webhook is sent, not when it is saved. If it then leads to a private or loopback IP, nothing is sent.
- `GET /install/jobs` and `GET /install/jobs/:id` say `isSettled` for each task. It is `true` for a failure when what its message asks for has been done since, or when the app was renewed since. The message itself stays as it was. It is worked out for each answer, so it can change while `revision` and `updatedAt` stay the same. `job-update` events do not have it.
- `GET /apple/certificates` returns `notSeenSince` for a certificate SideLink cannot see at Apple. It is set when Apple gave a profile without it and its list does not show it, or when SideLink asked Apple to end it and got no answer. SideLink then uses another certificate of its own first, if it has one. It is `null` again when Apple shows it. It does not mean that the certificate has ended: that is `revokedAt`.
- The webhook also sends `refresh.failed` with `errorCode: "review_required"` once for each app that is due and still needs a renewal review. Due means inside the saved renewal window, or signed with a certificate that has ended.
- `errorCode: "app_file_missing"` is sent the same way for an app that needs its file, and `"account_gone"`, `"other_team"` or `"unclear_team"` for one that can only be installed again.
- A refresh or reactivation that SideLink cannot even start for such an app answers with `409` and `code: "RENEWAL_BLOCKED"`. `error` says what helps.
- `errorCode: "certificate_missing"` means that SideLink can no longer sign with its certificate, most often because Apple no longer shows it. SideLink then starts no renewal by itself until someone replaces it on the page Apple Account, or until Apple's list shows it again. It reads that list with every regular check, and never signs in for it.
- `POST /system/scheduler/refresh/:id` accepts an optional `Idempotency-Key` and returns `202` with `{ disposition: "accepted" | "already_running" | "waiting", job }`. The job remains authoritative; acceptance is never a success claim. `waiting` means too many jobs run right now: `job` is `null`, and the renewal starts by itself when there is room. `renewEarly` must be a boolean; anything else returns `400`.
- `POST /system/scheduler/refresh-all` returns `202` with `{ triggered, alreadyRunning, skipped, needsReview, errors[], receipts[] }` across active installs. `onlyDue: true` takes only the apps in their renewal window. `triggered` includes the ones waiting for room.
- `PUT /sources/self-hosted` replaces only the version in `If-Match`. Without that header it returns `428`, and with an older version `412`. Both change nothing. Sending what is saved already always works, so a request without an answer can be sent again. The answer has the source as it was saved, and its new version in `ETag`.
- `export-config` gives the sources, the renewal settings and a list of installed apps, without accounts or secrets. `import-config` adds the sources and takes over the renewal settings. It returns `{ sourcesImported, added[], existing[], failed[], ownSource, renewalSettings }`: the names of the sources it added and of those that were there already, and `{ name, reason }` for each one it could not fetch. A source that was off in the file is added as off. `ownSource` says what became of the self-hosted source: `added`, `same`, or `different` when another one is here. That one stays, and `version` says which one it is. To replace it, send the one from the file to `PUT /sources/self-hosted` with that version in `If-Match`. A damaged file returns `400` and changes nothing.
- A `teamId` for `/system/helper/ensure` has to have 10 letters and numbers, or the answer is `400`. SideLink tries no other team then, and `422` says what Xcode has against it. Without one SideLink chooses.
- `/system/helper/ensure` and `/system/helper/ensure-ipa` are aliases for a local helper build/import operation; they do not create the published release artifact. Local helper provenance JSON is a freshness receipt, while GitHub/Sigstore provenance is the signed trust proof for CI-built releases.

## Events (Session)

| Method | Path | Auth | Type |
| --- | --- | --- | --- |
| `GET` | `/events` | Session | Server-Sent Events |

Event types:

- `job-update` — any install / refresh job state transition
- `job-log` — a new log line appended to a job
- `device-update` — device connect/disconnect/trust status
- `app-update` — installed-app list changed
- `account-update` — an Apple Account was added, removed or changed
- `scheduler-update` — scheduler snapshot changed (timer, last error, pending count)
- `log` — system log event (debug/info/warn/error)
- `close` — SideLink is stopping

The stream ends when its session does.

## Helper API Endpoints (Companion App)

All `/helper/*` routes require helper token auth via `x-sidelink-helper-token`. The server stores only `SHA-256(token)` in the DB; the plaintext is returned exactly once from `POST /system/pair`.

| Method | Path | Request Body / Notes |
| --- | --- | --- |
| `GET` | `/helper/today` | Fleet-wide daily-operations projection |
| `GET` | `/helper/status` | query `deviceId?` |
| `GET` | `/helper/config` | none |
| `GET` | `/helper/auto-refresh-states` | none |
| `POST` | `/helper/automatic-renewal` | `{ enabled }`, only on or off. Returns what is saved now |
| `GET` | `/helper/accounts` | none |
| `POST` | `/helper/apple/signin` | `{ appleId, password }` |
| `POST` | `/helper/apple/2fa` | `{ appleId, password, code }` |
| `POST` | `/helper/apple/2fa/sms` | `{ appleId, phoneNumberId }` |
| `POST` | `/helper/apple/2fa/resend` | `{ appleId }`, sends a new code |
| `POST` | `/helper/apple/accounts/:id/reauth` | none |
| `POST` | `/helper/apple/accounts/:id/reauth/2fa` | `{ code }` |
| `GET` | `/helper/apple/accounts/:id/removal` | Returns `message` and `losses`, what goes for good with this Apple Account, or `null` when it is not in SideLink |
| `DELETE` | `/helper/apple/accounts/:id` | none |
| `GET` | `/helper/devices` | none |
| `GET` | `/helper/ipas` | none |
| `GET` | `/helper/jobs` | none |
| `GET` | `/helper/jobs/by-key/:key` | Returns the job that was made for this `Idempotency-Key`, or `null` when there is none now. That does not prove that nothing was started, because a job goes with its Apple Account. It starts nothing |
| `GET` | `/helper/jobs/:id` | none |
| `GET` | `/helper/jobs/:id/logs` | none |
| `GET` | `/helper/apps` | query `deviceUdid?` |
| `POST` | `/helper/apps/:id/deactivate` | none |
| `POST` | `/helper/apps/:id/reactivate` | none |
| `GET` | `/helper/apps/:id/repair` | Same scoped repair preview as the admin route |
| `POST` | `/helper/apps/:id/repair` | `{ includeExtensions, artifactSha256 }`; returns an allowlisted helper job |
| `DELETE` | `/helper/apps/:id` | Forget tracking only; no device uninstall or artifact cleanup |
| `POST` | `/helper/jobs/:id/commands/cancel` | `{ expectedRevision, expectedUpdatedAt }` |
| `POST` | `/helper/jobs/:id/commands/2fa` | `{ code, expectedRevision, expectedUpdatedAt }` |
| `POST` | `/helper/ipas/import-url` | `{ url }` |
| `POST` | `/helper/ipas/upload` | multipart form (`ipa` file) |
| `POST` | `/helper/install` | same body schema as `POST /install` |
| `POST` | `/helper/refresh` | `{ installId }`, and `inBackground: true` when nobody pressed a button |
| `POST` | `/helper/refresh-all` | none |
| `GET` | `/helper/logs` | query `limit`, `level` |
| `GET` | `/helper/app-ids` | optional `sync=true`, `signIn=true` |
| `GET` | `/helper/app-ids/usage` | none |
| `DELETE` | `/helper/app-ids/:id` | none |
| `GET` | `/helper/certificates` | none |
| `GET` | `/helper/trusted-sources` | none |
| `GET` | `/helper/devices/:udid/all-apps` | Lists managed + unmanaged bundle ids on the device |
| `GET` | `/helper/doctor` | none |
| `GET` | `/helper/sources` | none |
| `POST` | `/helper/sources` | `{ url }` |
| `POST` | `/helper/sources/:id/refresh` | none |
| `DELETE` | `/helper/sources/:id` | none |
| `GET` | `/helper/events` | Projected SSE allowlist / invalidation channel |

Helper SSE never mirrors raw desktop payloads. Its explicit projected event vocabulary is:

- `ready` — connection timestamp
- `close` — server-shutdown signal
- `authority-revoked` — paired helper token was rotated or revoked
- `job-update` — allowlisted job identity, revision, and status
- `job-log` — allowlisted durable job-log entry
- `device-update`, `scheduler-update`, `app-update`, `account-update` — timestamped invalidation signals; refetch the corresponding helper REST projection

Notes:
- When Apple wants a code, `signin` and `reauth` return `requires2FA`, `authType`, `trustedPhoneNumbers`, `codeHint` and `codeProblem`. The last two are ready to show: where the code went, and why none was sent. `2fa/sms` and `2fa/resend` return the same.
- A refused code or a refused request for one answers with `data`: the request, or `null` when it is over and only a new sign-in helps.
- `apps` returns `appVersion` as an empty string when only the build is known. `installedBuild` has the build. `certificateEndedAt` is set when the app may not open any more. `mustInstallAgain` has the same values as in `GET /install/apps`, and then the app can be neither renewed nor reactivated. `installAgainText` is the sentence about what helps, or `null`. It is there on every day, also while the app is not due. Show it for a reason you do not know too.
- `auto-refresh-states` has `waitsFor`, as in `/system/scheduler/states`, and `nextStep`, a sentence that is ready to show.
- Automatic renewal has one setting, `enabled` in `/system/scheduler`. It counts for the computer and every paired phone, and `automatic-renewal` changes the same one. `config` has it as `schedulerEnabled`. Every open page and phone gets a `scheduler-update` after a change.
- While it is off, a phone renews nothing in the background. `mayRenewInBackground` in `auto-refresh-states` says so for each app, and `needsRefresh` is `false` for older phone apps that go by it. Both are also `false` while a renewal runs or waits for something. `isDue` still says whether an app is due. A `refresh` with `inBackground: true` gets `409` with the `code` `AUTOMATIC_RENEWAL_OFF`. Without it, a renewal is by hand and always works.
- A `refresh` with `inBackground: true` goes by the same rules as SideLink's own checks, ends no wait and does not count as a press. When nothing may start now, the answer is `202` with `disposition: "waiting"` and a job whose `outcome` is `not_needed`. Its `detail` says why and when it goes on. There is no task behind it, so its `id` leads nowhere.
- `app-ids` has `usedBy`, the installed app that needs the App ID, and `inUse`. Its `problem` is ready to show where there is no field for a code. When Apple does not delete one, the answer is `502` with the `code` `APP_ID_NOT_DELETED`, and `error` also says why.
- `certificates` has `notSeenSince`, as in `/apple/certificates`.
- Older phone apps ignore the fields they do not know.

## Error Semantics

| Status | Meaning |
| --- | --- |
| `202` | Command accepted; inspect the returned job for its eventual outcome |
| `400` | Validation error or malformed input |
| `401` | Authentication required / invalid credentials or token. Also when Apple refuses a password or a code. To a phone, the `code` then starts with `APPLE_` |
| `403` | Pre-setup or forbidden operation |
| `404` | Missing resource |
| `409` | State conflict (e.g. job not awaiting 2FA, admin already exists, a file or account in use) |
| `413` | Upload size exceeded |
| `429` | Rate-limited, or too many jobs at once |
| `500` | Unexpected server failure |

Non-2xx responses include `{ ok: false, error: string, code?: string }`. `error` says what went wrong and, where SideLink knows it, what to do. Outside the helper routes, most answers have no `code`. Shared helper/pairing exception projection uses a fixed phone-safe `code`; route-local legacy validation/state responses can still omit it, so clients must retain status-based fallback handling. Pairing/helper admission `429` responses always use `code: "RATE_LIMITED"`.

The fixed helper exception vocabulary is: `APPLE_AUTH_FAILED`, `APPLE_NOT_REACHED`, `APPLE_AUTH_RESTART_REQUIRED`, `APPLE_2FA_REQUIRED`, `APPLE_2FA_FAILED`, `APPLE_2FA_INVALID_CODE`, `APPLE_2FA_ASKED_AGAIN`, `APPLE_2FA_NOT_CHECKED`, `APPLE_2FA_DELIVERY_FAILED`, `APPLE_2FA_SEND_UNANSWERED`, `APPLE_ACCOUNT_UNAVAILABLE`, `APPLE_ACCOUNT_IN_USE`, `APP_FILE_BROKEN`, `APP_FILE_NO_APP`, `APP_FILE_SEVERAL_APPS`, `APPLE_REAUTH_REQUIRED`, `APPLE_TEAM_UNAVAILABLE`, `APP_ID_LIMIT_REACHED`, `APP_ID_WEEKLY_LIMIT_REACHED`, `APP_ID_NOT_DELETED`, `SOURCE_EXISTS`, `SOURCE_NOT_FOUND`, `SOURCE_LOCKED`, `SOURCE_INVALID`, `REMOTE_RESOURCE_UNAVAILABLE`, `COMMAND_CONFLICT`, `HOST_BUSY`, `INSTALL_REPAIR_REQUIRED`, `RENEWAL_BLOCKED`, `NOT_FOUND`, `INVALID_REQUEST`, `PAYLOAD_TOO_LARGE`, `REQUEST_CONFLICT`, `RATE_LIMITED`, `AUTH_REQUIRED`, `DEVICE_UNAVAILABLE`, `DEVICE_LIST_FAILED`, `DEVICE_LIST_NEEDS_ITUNES`, `OPERATION_CANCELLED`, `OPERATION_FAILED`, `REQUEST_REJECTED`, and `INTERNAL_ERROR`. Pairing method admission additionally uses `METHOD_NOT_ALLOWED`.

## Operator Notes

- `/auth/setup` is only meant for first-run bootstrap before the first admin exists. It returns `409` (not `401`) if an admin is already set up — this is a state conflict, not an authentication failure.
- `/auth/setup` and `/auth/login` place the session token only in an HttpOnly cookie. Their JSON bodies return safe session metadata and never expose the bearer token.
- Helper-token routes are intentionally narrower than dashboard session routes: some sensitive flows (rotate-certificate, password change, admin reset) are session-only.
- Install and refresh behaviour is modelled around explicit state transitions (`queued → running → waiting_2fa → running → completed | failed`). Each persisted job update has a monotonic `revision`; observers order by revision before `updatedAt`, so equal-millisecond transitions remain visible. Refresh endpoints return acceptance receipts; success timestamps, counters, webhooks, and notifications require the corresponding verified outcome; a terminal `not_needed` job is not a renewal success. Dashboard 2FA uses `POST /install/jobs/:id/2fa`; helper 2FA uses the capability-gated `POST /helper/jobs/:id/commands/2fa`. Both require the rendered receipt version, and there is no side-channel for code entry.
- `/helper/today` publishes `jobCommandPreconditionVersion: 1` when the host supports exact-version helper commands. Phone clients must keep receipt mutations disabled when that capability is absent, including when paired to an older host.
- The internal token used by the Electron main process is never written to `process.env`; it is passed as an explicit `internalToken` option to `createApp(ctx, { internalToken })` at boot so spawned child processes can't read it.
