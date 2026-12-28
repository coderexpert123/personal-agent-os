# Saved passwords and login codes

Your assistant can keep logins in a small encrypted store on your own computer. It can hold usernames, passwords, other details such as a membership number, and the six-digit codes that some sites ask for at sign-in.

You can see what is saved in the app, under **Settings, Passwords**. The page shows names first. **Show** opens one entry for 30 seconds.

## Switch it on

The store needs one Python package that the basic setup does not install. Run the command for your computer:

```bash
python3 -m pip install cryptography     # Mac and Linux
python -m pip install cryptography      # Windows
```

If a Mac or Linux computer answers `externally-managed-environment`, use this instead:

```bash
python3 -m pip install --user --break-system-packages cryptography
```

Then open **Settings, Passwords**. It should say **No saved passwords**. If it says it could not load them, the app uses a different Python from your terminal. Put the full path of the terminal's Python in the `PA_PYTHON` environment variable and start the app again from that window.

## Tell your AI tool that the store exists

Jobs that you start in the app already know about the store. The lines below are only needed when you use an AI tool directly in a terminal. Add them to the file that tool reads at the start of every job. For Claude Code that is `~/.claude/CLAUDE.md`, and for Codex it is `~/.codex/AGENTS.md`. Use the folder where you put the project:

```text
Saved logins are in an encrypted store. Before asking me for a login, run:
  python3 ~/personal-agent-os/pa/scripts/credential_vault.py list
Read one with "get --service NAME" and save one with "set --service NAME".
For a six-digit login code, run:
  python3 ~/personal-agent-os/pa/scripts/totp_code.py --service NAME
Ask for a new password in a separate secret field, and never repeat one in the chat.
```

On Windows, write `python` instead of `python3`, and the full folder path instead of `~`.

In the app you can say: "Save my login for the library site." It should ask for the password in a separate field, so the password does not appear in the conversation. In a terminal there is no such field, so save it yourself as below.

## Save a login yourself

The Passwords page has no add button. You can add an entry in a terminal, in the project's main folder. On Windows, type `python` instead of `python3`.

```bash
python3 pa/scripts/credential_vault.py set --service library-site --username sam --password 'the-password'
python3 pa/scripts/credential_vault.py list
python3 pa/scripts/credential_vault.py delete --service library-site
```

Use only letters, numbers, dots, dashes and underscores in the name, or the app cannot open the entry. Your terminal may keep the command in its history, so clear that afterwards.

## Add login codes

When a site sets up an authenticator app, it shows a QR code and usually a link such as "enter this key by hand". Save that key in a field called `totp_secret`:

```bash
python3 pa/scripts/credential_vault.py set --service library-site --field totp_secret=THEKEY
```

The current code then appears under **Login codes** on the Passwords page, and changes every 30 seconds. The code must have six digits and change every 30 seconds. Keys of 16 characters or more work, with or without spaces and dashes if you put quotes around them.

Keep the site's recovery codes somewhere else too. A password and its code in the same place protect you less than two separate places.

## What it protects, and what it does not

- **The files are encrypted, but the key is next to them.** Both are in `~/.pa/vault`. This protects a stray copy of the password file. It does not protect against someone who can use your account on this computer.
- **Your AI tool sees a password when it uses one.** The tool reads it to type it, so it can reach the company behind that tool and the tool's own records. Before an answer is saved, the app checks it for saved passwords of six characters or more and refuses it if it finds one.
- **There is no master password.** Anyone signed in to the app as you, on your private connection, can press **Show**.
- **The page does not open over the Cloudflare address.** Use the computer itself or Tailscale.
- **Other people you add to the app** cannot open the Passwords page, and the store refuses their jobs. This is not a hard barrier, because their jobs run on your computer under your account.

For your most important accounts, keep using a dedicated password manager.

## Back it up

Copy the whole `~/.pa/vault` folder somewhere private. It holds the key and the passwords together, so treat the copy like the passwords themselves.

Each save also tries to copy the encrypted file, without the key, to a backup folder. By default that is `G:/My Drive/PA Password Vault Backup`, so on Windows with Google Drive on `G:` a copy goes to your Drive. To choose another place, set `PA_VAULT_BACKUP_DIR` as a permanent environment variable; the folder above it must exist. If you have set up a private data repository, each save also copies the key into its `vault-key-backup` folder, so keep that repository private. A message that the backup was skipped or refused does not mean the save failed: look for `"ok": true`.
