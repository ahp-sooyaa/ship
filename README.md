# ship

A Claude Code mod for shipping web projects. It adds:

- the current git branch above the prompt
- a deploy pane with one-click buttons: dry run, deploy, rollback, pack changes into a zip, release an SPFx package to SharePoint
- a production guard that holds `deploy.sh apply` / `rollback --confirm` on a production environment until you confirm

It bundles four skills that do the actual work, under `skills/`:

| Skill | What it does |
| --- | --- |
| `deploy-site` | Uploads changed files to a server over FTP/FTPS (password in the macOS keychain) or SFTP (SSH key), with a dry run, backups and rollback |
| `pack-deploy-changes` | Zips the changed files with a copy-paste handoff note |
| `pack-and-deploy` | Runs the two above on the same file set |
| `deploy-sppkg` | Builds an SPFx `.sppkg` and uploads it to a SharePoint tenant app catalog |

In Claude they show up as `/ship:deploy-site`, `/ship:pack-deploy-changes` and so on.

## Install (from the zip)

1. Unzip so the folder is `~/.claude/mods/ship` (the folder that holds `.claude-plugin/plugin.json`).
2. Add these two lines under `"env"` in `~/.claude/settings.json`:

   ```json
   "CLAUDE_CODE_PLUGIN_DIRS": "~/.claude/mods/ship",
   "CLAUDE_CODE_PLUGIN_DIR_WATCH": "1"
   ```

   The first loads the mod in every session; the second reloads it whenever you edit its files.
3. Restart Claude.

You can change anything in the folder: the hooks are in `hooks/`, the skills in `skills/`.

## Requirements

- `git`, `jq`, `python3`
- **deploy-site:** a `.deploy/config.json` in each project; start from `skills/deploy-site/templates/config.example.json`. FTP passwords live in the macOS keychain; SFTP uses a `Host` alias in `~/.ssh/config`.
- **deploy-sppkg:** PowerShell (`brew install powershell/tap/powershell`) and PnP.PowerShell (`pwsh -c "Install-Module PnP.PowerShell -Scope CurrentUser"`).

## SharePoint sign-in

`deploy-sppkg` signs in through PnP.PowerShell (`Connect-PnPOnline -Interactive -PersistLogin`): the first release opens Microsoft's sign-in page in your browser, and PnP keeps the login for later releases. You sign in with your own account; the mod stores no password or token.

PnP.PowerShell 3.x needs an Entra app ClientId for your tenant. Run the first release with `--bootstrap` to register one (`SPFx-Deploy-PnP`); it is cached in `~/.config/sppkg-deploy/<tenant>.clientid`. Or set `ENTRAID_CLIENT_ID`, or put the id in `<project>/scripts/.local/entra-client-id`.
