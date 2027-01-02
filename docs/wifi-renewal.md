# Renew one app from the command line

On macOS, SideLink discovers authenticated devices through Apple's native
device tunnel using pymobiledevice3 11.16.3 or newer. Installation selects the
exact UDID and needs no administrator password. USB devices take precedence
when both transports are present.

Quit SideLink first, also one that runs without a window. This command does not
notice a SideLink that uses the same data: its lock only keeps a second run of
the command away. While SideLink runs, renew on its Apps page instead.

Then run it for one installed app:

```sh
npx tsx scripts/renew-installed-app.ts \
  --app-id INSTALLED_APP_ID \
  --udid DEVICE_UDID \
  --device-name DEVICE_NAME \
  --ipa-sha256 ORIGINAL_IPA_SHA256
```

The command checks the installed app, the signing identity, the checksum of the
app file, and the name and UDID of the connected device before it starts. It uses
the saved settings, including the choice about extensions and the bundle ID. An
app from an older version needs a review on the Apps page before this command can
renew it. Look at an unfinished job before you try again.

Outside the renewal window, it returns `not_due` without starting
authentication or installation. The window is the one saved in SideLink, 48
hours unless you changed it. Add `--force` to renew before then. A profile that
ends soon is not used again.

A renewal counts only when the app lasts longer than before. The one exception is
an app whose certificate has ended. It may not open any more, so any date that is
still ahead counts, even an earlier one. The device also has to confirm the app,
its version and build, and that its profile is valid.

The end date is the earliest of three: the app's profile, the profiles of its
extensions and the signing certificate. An app stops with whichever ends first.

After the install SideLink compares the profile on the device with the one it
installed. When the device cannot list its profiles, or does not name this one,
SideLink goes by the one it installed, and the log of that renewal says so. A
different profile on the device is a failure.

It returns `not_needed` with the reason `too_early` when the app already lasts as
long as anything Apple gives now. The log of that renewal says when to try again.

Your Apple password stays encrypted in SideLink. If Apple asks for a code, keep
the command running and enter the newest code. It is not shown or written to a
file. After a wrong code the command asks again, for ten minutes.

After a forced process termination, inspect the PID in
`tmp/desktop/renew-installed-app.lock` and the associated job. Remove the stale
lock only after confirming its process has exited and resolving the unfinished
job. Do not start a second renewal while the first is active.

The Mac has to be awake and the paired device in reach.
