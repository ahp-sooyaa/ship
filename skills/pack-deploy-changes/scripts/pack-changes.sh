#!/usr/bin/env bash
# Pack git working-tree (or base-branch) changes into a zip for Slack / Productive.
# Usage:
#   pack-changes.sh [--base REF | --staged | --only PATH... | --last-run | --since-ship | --session]
#                   [--no-open] [--no-copy] [--keep-dir]
#   pack-changes.sh --manifest FILE [--name NAME]   (exact copies a deploy uploaded; see --help)
# Defaults: all current changes (staged + unstaged + untracked), reveal in Finder, copy path.
# Compatible with macOS /bin/bash 3.2.
# Prints a --- handoff --- block for the agent to turn into a chat note (no note file on disk).

set -euo pipefail

BASE_REF=""
STAGED_ONLY=0
DO_OPEN=1
DO_COPY=1
KEEP_DIR=0
ONLY_RAW=""
SESSION_MODE=""
MANIFEST=""
ZIP_NAME=""
SESSION_FILES="$(cd "$(dirname "$0")" && pwd)/session-files.py"

usage() {
  cat <<'EOF'
Usage: pack-changes.sh [options]

  --base REF    Pack files changed vs REF (e.g. main, origin/main)
  --staged      Pack only staged files
  --only PATH.. Pack only these files/folders, as they are on disk (changed or not).
                Folders include their non-ignored files. Missing paths that git
                shows as deleted are listed as deletes.
  --last-run    Pack files the agent changed in its most recent turn that edited files
  --since-ship  Pack files the agent changed since the last pack/deploy in this session
  --session     Pack every file the agent changed in this Claude Code session
                (the three session modes read the transcript via session-files.py;
                they can be combined with --only to add extra paths)
  --manifest F  Pack exactly the file versions listed in F, one "path<TAB>sha1" per line:
                each from .deploy/objects/<sha1> (the copy deploy.sh kept when it
                uploaded it), else the local file when its content still matches.
                Used by the ship mod to pack a task as it was deployed.
  --name NAME   Name the zip ~/Downloads/NAME.zip
  --no-open     Do not reveal the zip in Finder
  --no-copy     Do not copy the zip path to the clipboard
  --keep-dir    Keep the unpacked staging folder under Downloads
  -h, --help    Show help

Run from inside a git repository (any subdirectory).
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base)
      BASE_REF="${2:-}"
      if [[ -z "$BASE_REF" ]]; then
        echo "error: --base requires a ref" >&2
        exit 2
      fi
      shift 2
      ;;
    --staged) STAGED_ONLY=1; shift ;;
    --no-open) DO_OPEN=0; shift ;;
    --no-copy) DO_COPY=0; shift ;;
    --keep-dir) KEEP_DIR=1; shift ;;
    --only)
      shift
      while [[ $# -gt 0 && "$1" != --* ]]; do
        ONLY_RAW="${ONLY_RAW}${1}"$'\n'
        shift
      done
      if [[ -z "$ONLY_RAW" ]]; then
        echo "error: --only needs at least one path" >&2
        exit 2
      fi
      ;;
    --manifest)
      MANIFEST="${2:-}"
      [[ -n "$MANIFEST" && -f "$MANIFEST" ]] || { echo "error: --manifest needs an existing file" >&2; exit 2; }
      case "$MANIFEST" in /*) ;; *) MANIFEST="$PWD/$MANIFEST" ;; esac
      shift 2
      ;;
    --name)
      ZIP_NAME="$(printf '%s' "${2:-}" | tr -c 'A-Za-z0-9._-' '-')"
      [[ -n "$ZIP_NAME" ]] || { echo "error: --name needs a name" >&2; exit 2; }
      shift 2
      ;;
    --last-run) SESSION_MODE="last"; shift ;;
    --since-ship) SESSION_MODE="since-ship"; shift ;;
    --session) SESSION_MODE="session"; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "error: not inside a git repository" >&2
  exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"

if [[ -n "$MANIFEST" && ( -n "$SESSION_MODE" || -n "$ONLY_RAW" || -n "$BASE_REF" || "$STAGED_ONLY" -eq 1 ) ]]; then
  echo "error: --manifest can't be combined with other file selections" >&2
  exit 2
fi

if [[ -n "$SESSION_MODE" ]]; then
  if [[ -n "$BASE_REF" || "$STAGED_ONLY" -eq 1 ]]; then
    echo "error: --last-run/--since-ship/--session can't be combined with --base or --staged" >&2
    exit 2
  fi
  SESSION_LIST="$(python3 "$SESSION_FILES" --mode "$SESSION_MODE" --include-missing)" || exit 1
  if [[ -z "$SESSION_LIST" && -z "$ONLY_RAW" ]]; then
    echo "No files changed by the agent for this selection (--${SESSION_MODE/last/last-run})."
    echo "Note: edits made through Bash aren't tracked; pass them with --only."
    exit 0
  fi
  # session-files.py prints repo-relative paths
  while IFS= read -r f; do
    if [[ -n "$f" ]]; then ONLY_RAW="${ONLY_RAW}${REPO_ROOT}/${f}"$'\n'; fi
  done <<< "$SESSION_LIST"
fi

if [[ -n "$ONLY_RAW" && ( -n "$BASE_REF" || "$STAGED_ONLY" -eq 1 ) ]]; then
  echo "error: --only can't be combined with --base or --staged" >&2
  exit 2
fi

# --only paths -> repo-relative (accepts paths relative to the caller's cwd, or absolute)
ONLY=""
if [[ -n "$ONLY_RAW" ]]; then
  while IFS= read -r raw; do
    [[ -n "$raw" ]] || continue
    case "$raw" in /*) abs="$raw" ;; *) abs="$PWD/$raw" ;; esac
    d="$(dirname "$abs")"
    # resolve the parent dir (path itself may be deleted); fall back to the raw string
    if [[ -d "$d" ]]; then abs="$(cd "$d" && pwd -P)/$(basename "$abs")"; fi
    root_real="$(cd "$REPO_ROOT" && pwd -P)"
    case "$abs" in
      "$root_real"/*) rel="${abs#"$root_real"/}" ;;
      "$REPO_ROOT"/*) rel="${abs#"$REPO_ROOT"/}" ;;
      *) echo "error: path is outside this repo: $raw" >&2; exit 2 ;;
    esac
    rel="${rel%/}"
    [[ "$rel" == "." || -z "$rel" ]] && { echo "error: --only $raw is the whole repo; run without --only" >&2; exit 2; }
    ONLY="${ONLY}${rel}"$'\n'
  done <<< "$ONLY_RAW"
  ONLY="$(printf '%s' "$ONLY" | sort -u)"
fi

cd "$REPO_ROOT"
PROJECT="$(basename "$REPO_ROOT")"
STAMP="$(date +%Y%m%d-%H%M%S)"
ZIP_BASE="${ZIP_NAME:-${PROJECT}-changes-${STAMP}}"
ZIP_PATH="${HOME}/Downloads/${ZIP_BASE}.zip"
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/${PROJECT}-changes.XXXXXX")"
KEEP_DIR_PATH="${HOME}/Downloads/${ZIP_BASE}"

# --manifest: the sha1 a path is packed at
manifest_sha() { awk -F'\t' -v p="$1" '$1 == p { print $2; exit }' "$MANIFEST"; }

# The file a path is copied from: the working tree, or for --manifest the kept
# deploy copy of that exact content (else the local file if it still matches).
source_of() {
  local f="$1" sha
  if [[ -z "$MANIFEST" ]]; then
    [[ -f "$f" ]] && echo "$f"
    return 0
  fi
  sha="$(manifest_sha "$f")"
  if [[ -n "$sha" && -f "$REPO_ROOT/.deploy/objects/$sha" ]]; then
    echo "$REPO_ROOT/.deploy/objects/$sha"
  elif [[ -f "$f" && "$(shasum -a 1 "$f" | cut -d' ' -f1)" == "$sha" ]]; then
    echo "$f"
  fi
}

cleanup() {
  if [[ "$KEEP_DIR" -eq 0 ]]; then
    rm -rf "$STAGE_DIR"
  fi
}
trap cleanup EXIT

should_skip() {
  local f="$1"
  local base
  base="$(basename "$f")"
  case "$base" in
    .env|.env.*|*.pem|*.p12|*.key|id_rsa|id_ed25519|credentials.json|service-account*.json)
      return 0
      ;;
  esac
  case "$f" in
    .env|.env.*|*/.env|*/.env.*)
      return 0
      ;;
    .claude/*|.cursor/*|.deploy/*)
      return 0
      ;;
  esac
  return 1
}

NOT_FOUND_LINES=""

list_files() {
  if [[ -n "$MANIFEST" ]]; then
    cut -f1 "$MANIFEST" | sed '/^$/d' | sort -u
    return
  fi
  if [[ -n "$ONLY" ]]; then
    while IFS= read -r p; do
      [[ -n "$p" ]] || continue
      if [[ -d "$p" ]]; then
        git ls-files -co --exclude-standard -- "$p"
      elif [[ -f "$p" ]]; then
        echo "$p"
      fi
    done <<< "$ONLY" | sort -u
    return
  fi
  if [[ -n "$BASE_REF" ]]; then
    git diff --name-only --diff-filter=ACMRTUXB "${BASE_REF}...HEAD"
    return
  fi
  if [[ "$STAGED_ONLY" -eq 1 ]]; then
    git diff --cached --name-only --diff-filter=ACMRTUXB
    return
  fi
  {
    git diff --name-only --diff-filter=ACMRTUXB HEAD
    git diff --cached --name-only --diff-filter=ACMRTUXB
    git ls-files --others --exclude-standard
  } | sort -u
}

list_deletes() {
  if [[ -n "$MANIFEST" ]]; then
    return
  fi
  if [[ -n "$ONLY" ]]; then
    while IFS= read -r p; do
      [[ -n "$p" && ! -e "$p" ]] || continue
      git diff --name-only --diff-filter=D HEAD -- "$p"
    done <<< "$ONLY" | sort -u
    return
  fi
  if [[ -n "$BASE_REF" ]]; then
    git diff --name-only --diff-filter=D "${BASE_REF}...HEAD"
    return
  fi
  if [[ "$STAGED_ONLY" -eq 1 ]]; then
    git diff --cached --name-only --diff-filter=D
    return
  fi
  {
    git diff --name-only --diff-filter=D HEAD
    git diff --cached --name-only --diff-filter=D
  } | sort -u
}

FILE_LIST="$(list_files | sed '/^$/d' || true)"
DELETE_LIST="$(list_deletes | sed '/^$/d' || true)"

if [[ -n "$ONLY" ]]; then
  while IFS= read -r p; do
    [[ -n "$p" && ! -e "$p" ]] || continue
    if ! printf '%s\n' "$DELETE_LIST" | grep -q -e "^$p\(/\|\$\)"; then
      NOT_FOUND_LINES="${NOT_FOUND_LINES}${p}"$'\n'
      echo "skip (not found): $p"
    fi
  done <<< "$ONLY"
fi

if [[ -z "$FILE_LIST" && -z "$DELETE_LIST" ]]; then
  echo "No changed files to pack."
  exit 0
fi

COPIED=0
SKIPPED=0
PACKED_LINES=""
SKIPPED_LINES=""
DELETED_LINES=""

while IFS= read -r file; do
  [[ -n "$file" ]] || continue
  if should_skip "$file"; then
    echo "skip (secret/env/tooling): $file"
    SKIPPED=$((SKIPPED + 1))
    SKIPPED_LINES="${SKIPPED_LINES}${file}"$'\n'
    continue
  fi
  src="$(source_of "$file")"
  if [[ -z "$src" ]]; then
    if [[ -n "$MANIFEST" ]]; then
      echo "skip (deployed copy not kept, local file differs): $file"
      NOT_FOUND_LINES="${NOT_FOUND_LINES}${file}"$'\n'
    else
      echo "skip (missing/deleted): $file"
    fi
    continue
  fi
  mkdir -p "$STAGE_DIR/$(dirname "$file")"
  cp "$src" "$STAGE_DIR/$file"
  COPIED=$((COPIED + 1))
  PACKED_LINES="${PACKED_LINES}${file}"$'\n'
  echo "  + $file"
done <<< "$FILE_LIST"

while IFS= read -r file; do
  [[ -n "$file" ]] || continue
  DELETED_LINES="${DELETED_LINES}${file}"$'\n'
  echo "  - $file (deleted)"
done <<< "$DELETE_LIST"

if [[ "$COPIED" -eq 0 && -z "$DELETE_LIST" ]]; then
  echo "Nothing to zip (all skipped or missing)."
  exit 0
fi

if [[ "$COPIED" -gt 0 ]]; then
  rm -f "$ZIP_PATH"
  (
    cd "$STAGE_DIR"
    zip -qr "$ZIP_PATH" .
  )
else
  ZIP_PATH=""
  echo "No files to zip (deletes only)."
fi

if [[ "$KEEP_DIR" -eq 1 && "$COPIED" -gt 0 ]]; then
  rm -rf "$KEEP_DIR_PATH"
  cp -R "$STAGE_DIR" "$KEEP_DIR_PATH"
  echo "Folder: $KEEP_DIR_PATH"
fi

if [[ -n "$ZIP_PATH" ]]; then
  echo "Created: $ZIP_PATH"
fi

# Repos deployed with deploy-site keep a pack record: "epoch<TAB>path<TAB>sha1" per
# packed file, so `deploy.sh unpacked <env>` knows what was deployed but not packed.
if [[ -d "$REPO_ROOT/.deploy" && -n "$PACKED_LINES" ]]; then
  NOW="$(date +%s)"
  # The first line, with no path, keeps the cutoff deploy.sh used before any record:
  # deploys before it count as handed off (the newest earlier zip, else 7 days ago).
  if [[ ! -s "$REPO_ROOT/.deploy/packs.log" ]]; then
    PREV_ZIP="$(ls -t "${HOME}/Downloads/${PROJECT}-"*.zip 2>/dev/null | grep -vxF "$ZIP_PATH" | head -1 || true)"
    if [[ -n "$PREV_ZIP" ]]; then BASE="$(stat -f %m "$PREV_ZIP")"; else BASE=$(( NOW - 7 * 86400 )); fi
    printf '%s\t\t\n' "$BASE" >> "$REPO_ROOT/.deploy/packs.log"
  fi
  while IFS= read -r file; do
    [[ -n "$file" ]] || continue
    if [[ -n "$MANIFEST" ]]; then sha="$(manifest_sha "$file")"; else sha="$(shasum -a 1 "$file" | cut -d' ' -f1)"; fi
    printf '%s\t%s\t%s\n' "$NOW" "$file" "$sha"
  done <<< "$PACKED_LINES" >> "$REPO_ROOT/.deploy/packs.log"
  # and a line in deploy.log for the history ("-" where deploy lines have the env)
  printf '%s  -  pack  stamp=%s  files=%s  zip=%s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$NOW" "$COPIED" \
    "$(basename "${ZIP_PATH:-none}")" >> "$REPO_ROOT/.deploy/deploy.log"
fi
echo "Files:   $COPIED packed, $SKIPPED skipped (secrets)"

if [[ -n "$ZIP_PATH" && "$DO_COPY" -eq 1 ]] && command -v pbcopy >/dev/null 2>&1; then
  printf '%s' "$ZIP_PATH" | pbcopy
  echo "Clipboard: zip path copied"
fi

if [[ -n "$ZIP_PATH" && "$DO_OPEN" -eq 1 ]]; then
  open -R "$ZIP_PATH"
fi

# Structured block for the agent chat handoff note (not written to Downloads)
echo "--- handoff ---"
echo "PROJECT: $PROJECT"
if [[ -n "$ZIP_PATH" ]]; then
  echo "ZIP: $ZIP_PATH"
else
  echo "ZIP: (none — deletes only)"
fi
echo "PACKED:"
if [[ -n "$PACKED_LINES" ]]; then
  printf '%s' "$PACKED_LINES"
else
  echo "(none)"
fi
echo "DELETED:"
if [[ -n "$DELETED_LINES" ]]; then
  printf '%s' "$DELETED_LINES"
else
  echo "(none)"
fi
echo "SKIPPED_SECRETS:"
if [[ -n "$SKIPPED_LINES" ]]; then
  printf '%s' "$SKIPPED_LINES"
else
  echo "(none)"
fi
if [[ -n "$NOT_FOUND_LINES" ]]; then
  echo "NOT_FOUND:"
  printf '%s' "$NOT_FOUND_LINES"
fi
echo "--- end ---"
if [[ -n "$ZIP_PATH" ]]; then
  echo "$ZIP_PATH"
fi
