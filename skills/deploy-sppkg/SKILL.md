---
name: deploy-sppkg
description: Build an SPFx solution package (.sppkg) and upload + deploy it to the SharePoint tenant app catalog. Use when the user asks to package, release, ship, upload or deploy the SPFx solution / sppkg / app to the app catalog.
argument-hint: "[info|bump|build|deploy|release]"
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/skills/deploy-sppkg/scripts/deploy-sppkg.sh info:*), Bash(${CLAUDE_PLUGIN_ROOT}/skills/deploy-sppkg/scripts/deploy-sppkg.sh build:*), Bash(git status:*)
---

# Deploy SPFx package to the tenant app catalog

All mechanics live in one script (also on PATH as `deploy-sppkg`), runnable from anywhere inside an SPFx project:

```bash
${CLAUDE_PLUGIN_ROOT}/skills/deploy-sppkg/scripts/deploy-sppkg.sh <info|bump|build|deploy|release|set-catalog> [options]
```

`--help` lists options. Uploading changes the **live tenant**: always get an explicit "yes" from the user before `deploy`.

## Workflow

1. **Preflight**: run `deploy-sppkg.sh info` and report the key lines. Warn if `UNCOMMITTED_FILES` > 0 (they'd be packaged) or the branch doesn't look like the release branch.
   - The app catalog comes from the `default` entry in `~/.config/sppkg-deploy/catalogs.json`, so it's the same for every project. A project can override it with `set-catalog <url>`, and `set-catalog <url> --default` changes the default. `APP_CATALOG=unset` → ask the user for the URL. A pasted manage-apps page URL is trimmed to the site URL automatically.
   - `PNP_POWERSHELL=not-installed` → tell the user to run `pwsh -Command 'Install-Module PnP.PowerShell -Scope CurrentUser'` (don't install it yourself).
2. **Version**: show `VERSION` and ask whether to bump (recommend bumping the last segment each release). On yes: `deploy-sppkg.sh bump` (or `bump --set x.y.z.w`).
3. **Build**: `deploy-sppkg.sh build` with `run_in_background` (takes minutes). It fails if no fresh .sppkg was produced; on failure show the error lines and stop. Success prints `BUILD_OK <path> (<size>)`.
4. **Confirm**: tell the user the package, solution + version, app catalog and tenant-wide flag (all from `info`/`BUILD_OK`). Wait for a clear yes.
5. **Deploy** in the user's terminal tab (`run_in_terminal`) so they can complete sign-in:
   ```
   ${CLAUDE_PLUGIN_ROOT}/skills/deploy-sppkg/scripts/deploy-sppkg.sh deploy --yes
   ```
   Add `--device-login` if browser sign-in doesn't work. `-SkipFeatureDeployment` is added automatically from package-solution.json.
6. **Verify**: `read_terminal` until `SPPKG_DEPLOY_RESULT` and report Title, AppCatalogVersion, Deployed. Flag a version mismatch or `Deployed: False`. On errors quote them and stop; never retry uploads in a loop.
7. Suggest committing the version bump if one was made.

## Troubleshooting

- **"No Entra app ClientId found"** (`CLIENT_ID=missing`): PnP.PowerShell 3.x needs an Entra app. Ask the user for an existing ClientId (`--client-id`, or `ENTRAID_CLIENT_ID`), or deploy once with `--bootstrap` to register `SPFx-Deploy-PnP` (needs rights to register apps / grant consent). It's cached in `~/.config/sppkg-deploy/<tenant>.clientid`.
- **Bootstrap stuck at "launch consent flow"**: the app already exists once the terminal prints `App SPFx-Deploy-PnP with id <guid> created.` Stop the tab, write `<guid>` to `~/.config/sppkg-deploy/<tenant>.clientid`, rerun `deploy --yes` without `--bootstrap`; the browser sign-in asks for consent itself.
- Users sign in with their normal Microsoft account. A device code only exists when the terminal prints one; tell the user exactly which code to enter.
- Wrong build command detected: pass `--build-cmd "<cmd>"`.

## From the terminal (no Claude)

```bash
deploy-sppkg release --bump
```

Bumps, builds, shows a summary and asks `Deploy? [y/N]` before uploading.
