# SideLink

Put your own apps on your iPhone from your computer, and keep them working.

```sh
npx sidelink
```

The first time, this downloads SideLink into one folder on your computer and opens its page. You need no Python, no Xcode and no administrator password.

| Command | What it does |
| --- | --- |
| `npx sidelink` | Starts SideLink and opens its page |
| `npx sidelink login on` | Starts SideLink by itself when you log in to your computer. `off` ends that |
| `npx sidelink stop` | Stops SideLink |
| `npx sidelink password` | Sets a new password for your SideLink login. Run `npx sidelink stop` before it, and `npx sidelink` after it |
| `npx sidelink remove` | Takes SideLink off this computer. It asks before it deletes your accounts and apps |
| `npx sidelink@latest` | Gets the newest version |

## Good to know

- Apps renew only while SideLink runs.
- It works on Macs with macOS 13 or later, on Windows 10 and 11, and on Linux from Ubuntu 24.04 or Debian 13. Windows and Linux need an Intel or AMD processor.
- Windows also needs iTunes from Apple, and Linux needs `usbmuxd`.
- It uses the same accounts and apps as the SideLink desktop app. Only one of the two can run at a time.

More about SideLink, its limits and your Apple Account: https://github.com/gabrielvuksani/sidelink
