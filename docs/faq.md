# FAQ

## Does SideLink require AltServer?

No. SideLink is local-first and self-hosted.

## Is this only for macOS?

Server and signing are cross-platform, but full real device install support is currently macOS-first.

## Where is my Apple password?

Encrypted on your computer. SideLink signs in to Apple directly.

## Free Apple Account or paid?

Both work. With a free Apple Account an app lasts 7 days per install, a device can hold 3 apps, and you can create 10 new App IDs a week. The iPhone app counts as one of the 3 apps.

## Why did my older apps stop renewing after an update?

SideLink needs you to review each app an older version installed, once. Open Apps and choose **Review renewal settings**. See [getting-started](/getting-started#coming-from-an-older-version).

## How do updates work?

The desktop app looks for new versions on GitHub and offers them to you. With npx, `npx sidelink@latest` gets the newest one.

## Can I install apps from the official SideLink source?

Yes. Add the official feed URL from [official-source](/official-source), then refresh your sources. The current public catalog has SideLink's iPhone app, Contrail and Cortex.

## Can I use the iPhone app without the desktop app?

Yes, but not without SideLink on a computer: the iPhone app pairs with it. The desktop app is the easiest way to run it. [`npx sidelink`](/npx) works too.

## Why is the desktop release flow stricter now?

Because a successful build is not enough. SideLink validates packaged startup, the bundled programs that talk to Apple, and the iPhone app before publish, so a clean CI build is not mistaken for a usable desktop release.

## Where do the docs publish?

When GitHub Pages is enabled for GitHub Actions, the docs site publishes to `https://gabrielvuksani.github.io/sidelink/`.

## Where does the official source manifest publish?

The canonical source manifest is the raw GitHub file:

`https://raw.githubusercontent.com/gabrielvuksani/sidelink/main/docs/source/source.json`
