# Set a new SideLink password

This changes the password of your SideLink login. Your apps, Apple Accounts,
certificates, paired iPhones and settings stay. The login is signed out in every
browser and can be used again at once if it was locked. Other logins stay as they
are. It does not change your Apple password, and it does not help when the key to
SideLink's saved data is missing.

## Desktop app

On SideLink's login page, choose **Forgot your password?**, enter your username
and a new password, and confirm. Then sign in with the new password.

This works only in the SideLink desktop app on the computer it runs on, never
from a browser or another computer. Anybody who can use your unlocked computer
can do it too, so lock your computer.

## With npx

On the computer SideLink runs on:

```sh
npx sidelink stop
npx sidelink password
npx sidelink
```

The second one asks for your username, and then twice for the new password. The
third one starts SideLink again.

## From the source code

On the computer running SideLink, quit SideLink and stop its web server. From the
matching SideLink source checkout, run:

```sh
npm run auth:recover -- --db "/absolute/path/to/sidelink.sqlite" --username owner
```

Replace the path and username with those of the existing installation. The CLI
requires an explicit absolute path and never creates a database. In a source
checkout, the normal database is `<checkout>/tmp/desktop/sidelink.sqlite`, not
`<checkout>/tmp/sidelink.sqlite`. `SIDELINK_DATA_DIR`/`DATA_DIR` can change the
running service's data directory. The desktop app normally uses Electron's user
data directory; use the data location shown by that installation or its configured
`SIDELINK_DATA_DIR`, rather than guessing from another checkout.

Enter the new password twice at the hidden terminal prompts. Use a unique
passphrase of 8–128 characters, without leading/trailing whitespace or control
characters. The command does not accept a password argument or read a password
environment variable. For a trusted password manager that writes directly to a
pipe, `--password-stdin` accepts exactly one password line; avoid typing passwords
into a shell command, where history can retain them.

Restart SideLink and sign in. The CLI opens only the selected existing database,
does not start services or run migrations, and never initializes, replaces, or
derives an encryption key. Encrypted Apple state remains byte-for-byte unchanged.
It refuses unsupported newer schemas and failed integrity checks. Use the matching
SideLink release if the file belongs to a newer version. Back up and investigate
damaged databases instead of deleting them.

`db:bootstrap` only creates the first admin. The old
`SIDELINK_ADMIN_RESET_ON_BOOT=1` option now stops with recovery instructions,
instead of deleting an existing admin. **Reset SideLink** in Settings is not a way
to a new password: it deletes everything.
