---
name: pack-and-deploy
description: >-
  Deploys a file set to a server (deploy-site) AND packs the same files into a zip
  with a copy-paste handoff note (pack-deploy-changes), in one run. Supports only the
  files the agent changed in this session ("last run", "since last", "session") or
  specific paths. Use when the user asks to deploy and pack, ship and zip, or
  deploy then send the files via Slack / Productive.
disable-model-invocation: true
argument-hint: "[env] [last run | since last | session | <paths...>]"
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/skills/deploy-site/scripts/deploy.sh:*), Bash(${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/pack-changes.sh:*), Bash(${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/session-files.py:*), Bash(git status:*), Bash(git diff:*), Bash(git log:*)
---

# Pack and deploy

Runs the two skills back to back on **one file set**. Each skill still works on its own:

- `/deploy-site` — `${CLAUDE_PLUGIN_ROOT}/skills/deploy-site/SKILL.md` (server upload, plan/apply/rollback)
- `/pack-deploy-changes` — `${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/SKILL.md` (zip + handoff note)

**Read both SKILL.md files first** and follow all of their rules (config, credentials, conflict handling, explicit yes before apply, never delete remote files, never pack secrets, never commit or push). This file only covers how they combine.

## 1. Pick the file set (same flags for both scripts)

| User says (`/pack-and-deploy …`) | Flags |
|---|---|
| `last run`, `last`, "what you just changed" | `--last-run` |
| `since last`, "since the last deploy/pack" | `--since-ship` |
| `session` | `--session` |
| paths | `--only <path>...` |
| nothing | ask: last run, since last, session, or all changes? |

Env: use the one the user named; if `.deploy/config.json` has several and none was named, ask.

For session modes, preview with
`${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/session-files.py --mode last|since-ship|session`,
then add files you changed **through Bash** (copied images, `sed -i`, generated files — check `git status --short`) as `--only <path>...` on **both** commands. Apply the deploy-site 3a warnings (others' uncommitted edits in a selected file, dependencies on unselected files).

## 2. Plan the deploy (dry run)

```bash
${CLAUDE_PLUGIN_ROOT}/skills/deploy-site/scripts/deploy.sh plan <env> <selection flags>
```

Show the plan per the deploy-site rules (CONFLICT, deleted in git, skipped, "Not included from --only"). Note: `deploy.sh` keeps only files that differ from the last deploy; a selected file that's already deployed and unchanged shows under "Not included from --only" — mention it, and offer `--all` with the same selection to re-upload it.

## 3. Wait for an explicit yes for this plan

## 4. Apply

```bash
${CLAUDE_PLUGIN_ROOT}/skills/deploy-site/scripts/deploy.sh apply <env> --plan <ID>
```

If apply refuses, re-plan and ask again — don't pack yet.

## 5. Pack the same set

Only after a successful apply (or right away if the user said "pack only if…"/"pack anyway"):

```bash
${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/pack-changes.sh <same selection flags>
```

Use the **exact same** selection flags and `--only` paths as the plan, so the zip matches what was uploaded. If the plan's uploaded list and the zip's PACKED list differ (e.g. a file excluded by the deploy config, a tooling file skipped by pack), say which and why.

Run the pack **before** the next `/…` command in the conversation — `--since-ship` counts from the last pack/deploy command, so the pair counts as one ship.

## 6. Report

One short block:

- Deploy: env, file count, backup folder, undo command (`deploy.sh rollback <env> <BACKUP_ID>`).
- Zip path (copied to clipboard, revealed in Finder).
- Then the pack-deploy-changes **handoff note** (chat only), unchanged in shape.

If the user asked for only one half ("just pack" / "just deploy"), run only that skill's flow.
