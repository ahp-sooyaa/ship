---
name: deploy-site
description: >-
  Deploys a project's changed files to a remote server over FTP (password in the
  macOS keychain) or SFTP (SSH key), with split routes per folder, a dry run,
  conflict check, backup, upload, log and rollback. Never deletes remote files.
  Use when the user asks to deploy, upload or push files to staging/production,
  replace a FileZilla upload, check a deploy config, or roll back a deploy.
  Can deploy only the files the agent changed in this session ("last run").
disable-model-invocation: true
argument-hint: "[env] [last run | since last | session | <paths...>]"
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/skills/deploy-site/scripts/deploy.sh:*), Bash(${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/session-files.py:*), Bash(git status:*), Bash(git diff:*), Bash(git log:*)
---

# Deploy site

Replaces manual FileZilla uploads. All server access goes through one script:

```bash
${CLAUDE_PLUGIN_ROOT}/skills/deploy-site/scripts/deploy.sh <check|plan|apply|rollback> <env> [options]
```

Run it from anywhere inside the project's git repo. It reads `<repo>/.deploy/config.json`.

## Workflow

1. **Find the config.** Read `.deploy/config.json`. If it's missing, offer to create one from `${CLAUDE_PLUGIN_ROOT}/skills/deploy-site/templates/config.example.json`, asking the user for protocol, host, user and remote paths. Never guess them. If there are several environments and the user didn't name one, ask.
2. **New or changed config:** run `deploy.sh check <env>` first. It confirms the connection and that each mapping's remote folder exists.
3. **Dry run:** `deploy.sh plan <env>`. Variants:
   - default: changes since the last deploy to that env, plus uncommitted and untracked files
   - `--since <ref>`: changes since a commit, tag or branch
   - `--all`: every tracked and untracked file (first deploy or full resync)
   - `--only <path>...`: keep only these files (or folders) from the set above. Combine with `--all` to re-upload files that haven't changed. Names that matched nothing are listed under "Not included from --only".
   - `--last-run`: only files the agent changed in its most recent turn that edited files (`/deploy-site last run`)
   - `--since-ship`: files the agent changed since the previous pack/deploy in this session (`/deploy-site since last`)
   - `--session`: every file the agent changed in this session (`/deploy-site session`)
   `deploy.sh pending <env>` prints the files a default plan would upload, without contacting the server (the ship mod uses it).
   `deploy.sh unpacked <env>` prints the files deployed to `<env>` but not packed since (`path<TAB>same|changed|missing`, from `.deploy/packs.log`), also without the server.
   These read this session's transcript via `${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/session-files.py` and only see Edit / Write / NotebookEdit calls. Add files you changed through Bash (copied images, `sed -i`, generated files) with `--only <path>...` in the same command.
3a. **"Deploy what you just changed"** (or "the files you edited", "last run"): use `--last-run` (or `--since-ship` / `--session` for a wider scope), plus `--only` for Bash-made changes. Otherwise pass `--only` with exactly the files you created or edited **in this session**, repo-relative. Don't include files changed by the user or by earlier work. If you're unsure which files are yours, list them and ask. Before showing the plan, check the diffs (`git diff -- <file>`) and warn the user if:
   - a selected file also has uncommitted edits that aren't yours (they'll upload too, since uploads are whole files), or
   - a selected file uses something that exists only in an unselected uncommitted file (a new function, class, template part, asset or block), so deploying it alone could break the site.
4. **Show the plan to the user.** Keep the script's grouping by destination. Call out:
   - **CONFLICT**: the remote file changed after the last deploy (someone edited it on the server). The upload would overwrite their edit. Name each file and ask about it separately.
   - **Deleted in git**: these stay on the remote. The user deletes them by hand.
   - Anything skipped as a secret, or not covered by a mapping.
5. **Wait for an explicit yes** for this plan. A yes for an earlier plan doesn't count.
6. **Apply:** `deploy.sh apply <env> --plan <ID>`. Report the file count, the backup folder and the undo command.
   - If apply refuses (files changed since the plan, plan too old, another deploy ran), run `plan` again and show the new plan. Never work around the check.
7. **Rollback** (only when asked): `deploy.sh rollback <env> [BACKUP_ID]` shows what would be restored, without changing anything. Show that, get a yes, then run it again with `--confirm`. Use `--list` to see backups.
   - If the preview lists **LATER CHANGES** (a later deploy or rollback touched the same files), `--confirm` refuses: restoring would replace those newer versions. Tell the user, suggest rolling back the newest change first, and add `--include-later` only on their explicit yes.
   - `--confirm` backs up the current server copies first and prints `Undo with: deploy.sh rollback <env> <ID>-rb`. Report that undo command.

## Related

- `/pack-deploy-changes` — zip the same file set for Slack / Productive.
- `/pack-and-deploy` — deploy and zip one file set in a single run.

## What the script guarantees

| Step | Behavior |
|------|----------|
| Routing | Each file goes to the mapping with the longest matching `local` prefix |
| Skip unchanged | Files whose sha1 matches what this env's applied plans last uploaded are listed under "Already on the server" and left out (files of rolled-back plans count as unknown). `--all` re-uploads them |
| Conflict check | Remote modified time vs last deploy time (120 s tolerance) |
| Backup | Every remote file about to be replaced is downloaded to `.deploy/backups/<env>/<plan-id>/` first. If the backup fails, nothing is uploaded |
| Upload | Temp file, then rename, so the site never serves a half-written file |
| Rollback | Restores the backed-up files; backs up the current server copies first (`<ID>-rb`, itself rollback-able); refuses over later changes to the same files without `--include-later` |
| Deletes | Never. No remote file is ever removed, including on rollback |
| Log | `.deploy/deploy.log` (pack-deploy-changes adds `pack` lines, which deploy.sh ignores); last deploy per env in `.deploy/state/<env>.json` |

## Config reference (`.deploy/config.json`)

```json
{
  "environments": {
    "staging": {
      "protocol": "ftp",              // "ftp" or "sftp"
      "auth": "password",             // ftp: password only. sftp: "key" (default) or "password"
      "host": "ftp.example.com",      // for sftp+key, a Host alias from ~/.ssh/config
      "port": 21,                     // optional
      "user": "ftpuser",              // optional for sftp+key (ssh config supplies it)
      "keychainService": "deploy-myproj-staging", // password auth only
      "remoteRoot": "/public_html/wp-content",
      "ftps": "auto",                 // ftp only: "auto" | "require" | "off"
      "verifyCertificate": true,      // ftp only
      "passive": true                 // ftp only
    }
  },
  "mappings": [
    { "local": "plugins/my-plugin", "remote": "plugins/my-plugin" },
    { "local": ".", "remote": "themes/my-theme", "exclude": ["/plugins/"] }
  ],
  "exclude": [".claude/", ".cursor/", ".DS_Store", "node_modules/", "*.map"]
}
```

- `remote` is relative to `remoteRoot`, unless it starts with `/`.
- Exclude patterns: `dir/` matches that folder at any depth, `/dir/` only at the top of the mapping, `*.ext` matches file names, and a pattern containing `/` matches the whole path. `.git/` and `.deploy/` are always excluded.
- `.deploy/.gitignore` should contain `state/`, `backups/` and `deploy.log`. The config itself has no secrets and can be committed.

## Credentials (the user sets these up, never Claude)

- **Password (FTP or SFTP):** stored in the macOS login keychain. Give the user this command and let them run it themselves (it prompts for the password):
  ```bash
  security add-generic-password -s <keychainService> -a <user> -T /usr/bin/security -U -w
  ```
- **SSH key (SFTP):** a `Host` alias in `~/.ssh/config` with `IdentityFile`. The first time, the user runs `ssh <alias>` themselves to check and accept the host key. The script never auto-accepts unknown host keys.

## Safety

- Never read, print or ask for a password or private key. Never run `security find-generic-password` yourself. Only the script reads the keychain.
- Never connect to the server outside this script (no raw `lftp`, `ftp`, `sftp`, `scp`, `rsync` or `curl` to it).
- Never add delete behavior, and never edit the script to skip the plan, sha or backup checks.
- If the script reports a certificate or host-key problem, explain the hint to the user. Don't change `verifyCertificate` or `ftps` without their OK.
- Never commit or push as part of a deploy.
