# SideLink With npx

`npx sidelink` runs SideLink without the desktop app. You use it in your browser, with the same pages, accounts and apps.

You need [Node.js](https://nodejs.org) 18 or later. You need no Python, no Xcode and no administrator password. Run it without `sudo`. SideLink refuses that, because its files would then belong to the administrator.

```bash
npx sidelink
```

The first time, it downloads SideLink into one folder (110 to 150 MB, then up to 400 MB on your disk, and 550 MB while it installs), asks once whether it should start by itself when you log in, and opens its page. Apps renew only while SideLink runs, so leave that window open or let it start at login.

It works on Macs with macOS 13 or later, on Windows 10 and 11, and on Linux from Ubuntu 24.04 or Debian 13. Windows and Linux need an Intel or AMD processor. Windows also needs iTunes from Apple, and Linux needs `usbmuxd`.

## Commands

| Command | What it does |
| --- | --- |
| `npx sidelink` | Starts SideLink and opens its page. When one already runs, it opens that one's page |
| `npx sidelink login on` | Starts SideLink by itself from your next login on, without a window |
| `npx sidelink login off` | Ends that |
| `npx sidelink stop` | Stops SideLink, also one that started at login |
| `npx sidelink password` | [Sets a new password](/dashboard-recovery) for your SideLink login. Run `npx sidelink stop` before it, and `npx sidelink` after it |
| `npx sidelink remove` | Takes SideLink off your computer |
| `npx sidelink@latest` | Gets the newest version and starts it |

SideLink does nothing when it does not know a word or an option behind a command. To use another folder than the usual one, set [`SIDELINK_DATA_DIR`](#settings) first.

## What It Puts On Your Computer

Everything is in one folder, the one the desktop app uses too:

| System | Folder |
| --- | --- |
| Mac | `~/Library/Application Support/sidelink` |
| Windows | `%APPDATA%\sidelink` |
| Linux | `~/.config/sidelink` |

SideLink itself is in the folder `programs` there, with its own Node.js and Python programs. The rest is yours: accounts, apps and settings.

Only two things are elsewhere, because the system wants them there:

- **The start at login,** when you turn it on: `~/Library/LaunchAgents/com.sidelink.login.plist` on a Mac, an entry named SideLink among the startup apps on Windows, and `~/.config/autostart/com.sidelink.login.desktop` on Linux. That one needs a Linux with a desktop. A login over SSH does not start it. If the folder `LaunchAgents` or `autostart` was not there yet, SideLink makes it. It belongs to the system, so it stays, empty, when you turn this off or remove SideLink.
- **The key to your saved data,** in the key store of your computer, as `com.sidelink.secrets`. A computer without one, such as some Linux computers, keeps nothing there, and SideLink makes the key from details of the computer. Every new data folder has a key of its own, and a copy or backup of the folder has the same one. When you delete the data or reset SideLink, that key goes too, and SideLink cannot open the copies any more. If your computer does not let go of the key, SideLink says so, notes it in the folder and tries again at the next start. New data never gets an old key. Folders from before 0.9.0 share one key, which stays.

It changes nothing about your PATH, your shell, Node.js, npm or Python, and it is there only for you, not for other users of the computer. npm keeps a small copy of the starter in its own cache.

## What macOS Asks

SideLink looks for your iPhone on your network, so macOS can ask whether it may. When you start SideLink in a terminal, the question can name the app your terminal is in. With the start at login it names SideLink. If you say no, SideLink and your iPhone may not find each other over Wi-Fi. You can change it in System Settings, under Privacy & Security, Local Network.

macOS also asks whether SideLink may use the key to your saved data. That happens in these cases:

- **You used the desktop app first.** macOS asks at the first start with npx.
- **An update brings a new Node.js.** The terminal says so before macOS asks. An update that keeps the Node.js you have brings no question.
- **You open the desktop app after npx.** It is another program, so macOS asks for it too.

Look at the name in the question first. If it says that SideLink wants to use `com.sidelink.secrets`, enter the password of your Mac and choose **Always Allow**. If it names another program, such as node, choose **Deny**: something else wants your key. SideLink waits for your answer.

## Together With The Desktop App

Both use the same accounts and apps, so only one of them runs at a time. The second one says so and offers the page of the first. A desktop app older than 0.9.0 does not notice that, so update it before you open it again. While such an old one is open, `npx sidelink` does not start, whichever folder it uses. If it says so and you do not see the app, open the app once and quit it.

Somebody else on the same computer can use SideLink too, with accounts and apps of their own. `npx sidelink` only ever opens and stops yours.

## Settings

The [settings for running SideLink](/configuration#core-runtime-variables), such as `SIDELINK_PORT`, work with `npx sidelink` too. The start at login does not know what you set in a terminal and uses the usual ones.

- **`SIDELINK_DATA_DIR`:** a new or an empty folder. SideLink does not begin in one with other things in it, such as your home folder or the top of a disk. A folder that has SideLink's data already works anywhere, also behind a link, so you can move it to another disk. When it is set but empty, `npx sidelink` stops, so a removal never takes another folder than you meant.
- **`SIDELINK_UPLOAD_DIR`:** the complete path of a folder for your app files. They stay there when you remove SideLink, and who may open that folder stays as it was. It cannot be one that SideLink uses for something else, such as `programs`, and not the data folder itself.

Another program can be called sidelink too, and then its files are in the usual folder. SideLink looks at what is in the files, not at their names. When it cannot tell whose they are, it changes nothing and says what you can do.

## Updating

Run `npx sidelink@latest`. The new version comes next to the old one, and SideLink switches when it is complete. If SideLink runs at that moment, stop it first with `npx sidelink stop`.

## When A Part Is Missing

`npx sidelink` uses only the programs it brought, never a Python of your computer. Virus scanners sometimes take one of them away. Then SideLink does not start and says which one is missing. Run `npx sidelink remove` and then `npx sidelink` to get it again. Your accounts and apps stay. If it goes missing once more, allow the folder `programs` in your virus scanner.

## Removing

`npx sidelink remove` says what it deletes and where, stops SideLink and takes it away with its start at login. Your accounts, apps and keys stay, unless you type `delete` when it asks. You can also delete them later, with the same command. SideLink itself is gone then, so that needs Node.js 22.13 or later, and on Linux `secret-tool` for the key. It comes with the package `libsecret-tools`, or with `libsecret` on Fedora and Arch. When a deletion is cut off in the middle, the next start or removal finishes it.

If you only ever used npx, nothing of SideLink is left after that. What stays is named at the end:

- **Your own files.** SideLink deletes only what it wrote itself. It knows your app files by the list in its database. A file in `uploads` that is not on that list stays, such as half a file from an older version. Keep nothing of yours in `programs`, because each version there goes as a whole.
- **The window of the desktop app.** Its folders, such as `Cache`, belong to the app. If you do not have the app any more, delete the folder yourself.
- **A key that your computer did not let go of.** SideLink says how to delete it, and the next `npx sidelink remove` tries again. On Windows and Linux, the folder `programs` stays too until the key is gone, because sometimes only SideLink itself can delete it.
- **The key that folders from before 0.9.0 share.** Another one, or a backup of one, could still need it. Once you need none of them, delete it yourself: on a Mac with `security delete-generic-password -s com.sidelink.secrets -a master-key`, on Windows with `cmdkey /delete:com.sidelink.secrets/master-key`, on Linux with `secret-tool clear service com.sidelink.secrets account master-key`.
