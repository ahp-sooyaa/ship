---
name: pack-deploy-changes
description: >-
  Packs local git code changes into a zip for sharing via Slack or Productive.io,
  then posts a copy-paste handoff note in chat (paths, deletes, one-line summary).
  Use when the user asks to pack changes, zip deploy files, send changes via Slack,
  attach to Productive, or pack a zip of git diffs for handoff. Can pack only
  specific files, or only the files the agent changed in this session
  ("last run", "since last ship", "session").
disable-model-invocation: true
argument-hint: "[last run | since last | session | <paths...>]"
allowed-tools: Bash(${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/pack-changes.sh:*), Bash(${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/session-files.py:*), Bash(git status:*), Bash(git diff:*)
---

# Pack deploy changes

Zip changed project files (preserving paths) for **Slack** / **Productive.io**, then show a **handoff note in chat** the user can copy. Do not write note/manifest files into Downloads. Manual send — no API upload unless the user asks.

## Script

```bash
${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/pack-changes.sh
```

Run from any subdirectory of the git repo.

## Defaults

| Behavior | Default |
|----------|---------|
| File set | Working tree: tracked changes vs `HEAD` + untracked (gitignore honored) |
| Output | `~/Downloads/<project>-changes-<timestamp>.zip` only (no note file) |
| Secrets / tooling | Skip `.env*`, `*.pem`, keys, `credentials.json`, `.claude/`, `.cursor/`, `.deploy/` |
| Finder | Reveal zip (`open -R`) |
| Clipboard | Copy zip path (`pbcopy`) |
| Handoff | Chat output only |

## Choosing the file set (from the skill arguments)

| User says (`/pack-deploy-changes …`) | Flag |
|---|---|
| nothing | default (all working-tree changes) |
| `last run`, `last`, "what you just changed" | `--last-run` — files the agent changed in its most recent turn that edited files |
| `since last`, "since last pack/deploy" | `--since-ship` — files the agent changed since the previous `/pack-deploy-changes`, `/deploy-site` or `/pack-and-deploy` in this session |
| `session`, "everything you changed this session" | `--session` — every file the agent changed in this session |
| file or folder paths | `--only <path>...` — packs those paths as they are on disk, changed or not (folders = their non-ignored files) |
| `base main`, `staged` | `--base main`, `--staged` |
| `deployed`, "what I deployed", "not packed yet" (repo has `.deploy/`) | `--only` with the paths from `${CLAUDE_PLUGIN_ROOT}/skills/deploy-site/scripts/deploy.sh unpacked <first env>` — files deployed but not packed since. Lines marked `changed` (edited after the deploy) or `missing` mean the pack won't match the server: name them and ask before packing |

Session modes read this session's transcript (`$CLAUDE_CODE_SESSION_ID`) via `scripts/session-files.py`, which only sees **Edit / Write / NotebookEdit** calls. Before packing in a session mode:

1. Preview the set: `${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/session-files.py --mode last|since-ship|session`.
2. Add anything you changed **through Bash** in that same scope (files copied with `cp`, images, `sed -i` edits, generated files) with `--only <path>...` alongside the session flag — check `git status --short` for new untracked files you created.
3. If a selected file also has uncommitted edits that aren't yours, or depends on an unselected changed file (new CSS class, JS function, image), warn the user — the zip carries whole files.

## Workflow

1. Confirm the current working directory is the work project's git repo. If not, ask the user which project, or `cd` into it for the script call.
2. Skim changes for a one-line summary (`git status --short` and/or a brief `git diff` glance).
3. Pack:

```bash
${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/pack-changes.sh
```

Variants:

```bash
SCRIPT=${CLAUDE_PLUGIN_ROOT}/skills/pack-deploy-changes/scripts/pack-changes.sh
"$SCRIPT" --base main
"$SCRIPT" --base origin/main
"$SCRIPT" --staged
"$SCRIPT" --last-run
"$SCRIPT" --since-ship
"$SCRIPT" --session --only path/added-via-bash.png
"$SCRIPT" --only index.html css/site.css img/new-folder
"$SCRIPT" --keep-dir
"$SCRIPT" --no-open
"$SCRIPT" --manifest list.tsv --name proj-task-142-v2   # exact deployed copies ("path<TAB>sha1"), from .deploy/objects
```

Repos with `.deploy/tasks.json` pack **by task** in the ship mod's Deploys pane (PM approval, versioned zips from the copies `deploy.sh` kept). If the user asks to pack a task, point them there or run `/ship-task` to list tasks rather than packing the working tree.

4. Parse the script's `--- handoff ---` block (`PACKED`, `DELETED`, `ZIP`, and `NOT_FOUND` when `--only` named missing paths — tell the user about those).
5. **Always** end the reply with a copy-paste handoff note in chat (template below). No `CHANGES.txt` / manifest in Downloads.
6. Optionally `open -a Slack` or `open "https://app.productive.io/"` if the user wants help sending — do not invent channels or auto-post.

## Pack record

In a repo with `.deploy/` (deploy-site), each pack appends `epoch<TAB>path<TAB>sha1` per packed file to `.deploy/packs.log` (its first line, with no path, is the cutoff before which deploys count as already handed off) and a `pack stamp=<epoch>` line to `.deploy/deploy.log`. `deploy.sh unpacked <env>` and the ship mod's Pack read them. Don't edit these files by hand.

## Handoff note (chat only)

Use this shape. Fill **Summary** with one plain line of what changed (behavior/intent — not ticket/site). Use packed paths from the script; list deletes even though they are not in the zip. Omit empty sections.

````markdown
Changes — unzip into project root (paths preserved).

Summary: <one line: what changed>

Files:
- path/one.ts
- path/two.svelte

Deleted (not in zip — remove on deploy if needed):
- path/old.ts
````

If there are no deletes, omit the Deleted section. If zip was skipped (deletes only), say so and still list deletes. Mention skipped secrets briefly if any were excluded.

## Safety

- Never pack secrets; if a needed file was skipped, warn before forcing inclusion.
- Never commit or push as part of this skill.
- Do not write handoff notes into Downloads.

## Related

- `/deploy-site` — upload to a server (supports the same `--last-run / --since-ship / --session / --only`).
- `/pack-and-deploy` — do both for one file set in a single run.

## Out of scope

- Creating git commits or PRs
- Deploying to servers (use `/deploy-site` or `/pack-and-deploy`)
- Automated Slack/Productive API uploads (unless user provides tokens and explicitly requests)
