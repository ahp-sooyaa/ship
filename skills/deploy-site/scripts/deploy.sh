#!/usr/bin/env bash
# Deploy a project's changed files over FTP or SFTP with lftp.
# Flow: plan (dry run + conflict check) -> apply (backup + upload + log) -> rollback.
# Never deletes anything on the remote; files deleted in git are only listed.
#
# Usage:
#   deploy.sh check    <env>
#   deploy.sh plan     <env> [--since REF | --all] [--only PATH...]
#                            [--last-run | --since-ship | --session]
#     --last-run / --since-ship / --session add the files the agent changed in this
#     Claude Code session (latest editing turn / since the last pack or deploy / whole
#     session) to --only, read from the transcript by pack-deploy-changes/scripts/session-files.py
#   deploy.sh pending  <env>   (files a default plan would upload, one per line; local only, no server access)
#   deploy.sh unpacked <env>   (files deployed to <env> but not packed since, "path<TAB>same|changed|missing"
#                               for how the local copy compares with the deployed one; local only)
#   deploy.sh apply    <env> --plan ID   (keeps a copy of each uploaded file in .deploy/objects/<sha1>)
#   deploy.sh rollback <env> [BACKUP_ID] [--confirm [--include-later]]
#     rollback backs up the current server copies first (undo: rollback <env> <ID>-rb)
#     and refuses with --confirm when a later deploy changed the same files, unless
#     --include-later is given
#   deploy.sh rollback <env> --list
#
# plan and pending leave out files whose content is already on the server (the same
# sha1 the last applied plans for that env uploaded); --all keeps them.
#
# Config: <repo>/.deploy/config.json (override the path with DEPLOY_CONFIG).
# Secrets: password auth reads the macOS login keychain (keychainService + user);
# sftp key auth goes through ssh and ~/.ssh/config. No secret is printed or written.
# Compatible with macOS /bin/bash 3.2.

set -euo pipefail

PLAN_MAX_AGE=1800        # seconds a plan stays valid for apply
CONFLICT_TOLERANCE=120   # seconds of clock skew allowed in the conflict check
ALWAYS_EXCLUDE=".git/
.deploy/"

die() { echo "error: $*" >&2; exit 1; }

usage() { sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'; }

# ---------------------------------------------------------------- arguments

CMD="${1:-}"
case "$CMD" in
  check|plan|pending|unpacked|apply|rollback) ;;
  -h|--help|"") usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac
ENV_NAME="${2:-}"
[ -n "$ENV_NAME" ] || die "missing <env>"
shift 2

SINCE=""; ALL=0; PLAN_ID=""; BACKUP_ID=""; LIST=0; CONFIRM=0; INCLUDE_LATER=0; ONLY_RAW=""; ONLY_SET=0; SESSION_MODE=""
SESSION_FILES="$(cd "$(dirname "$0")/../.." && pwd)/pack-deploy-changes/scripts/session-files.py"
while [ $# -gt 0 ]; do
  case "$1" in
    --since) SINCE="${2:-}"; [ -n "$SINCE" ] || die "--since needs a git ref"; shift 2 ;;
    --all) ALL=1; shift ;;
    --only)
      ONLY_SET=1; shift
      while [ $# -gt 0 ] && [ "${1#--}" = "$1" ]; do ONLY_RAW="$ONLY_RAW$1"$'\n'; shift; done
      [ -n "$ONLY_RAW" ] || die "--only needs at least one path" ;;
    --last-run) SESSION_MODE=last; shift ;;
    --since-ship) SESSION_MODE=since-ship; shift ;;
    --session) SESSION_MODE=session; shift ;;
    --plan) PLAN_ID="${2:-}"; [ -n "$PLAN_ID" ] || die "--plan needs an id"; shift 2 ;;
    --list) LIST=1; shift ;;
    --confirm) CONFIRM=1; shift ;;
    --include-later) INCLUDE_LATER=1; shift ;;
    -*) die "unknown option: $1" ;;
    *) BACKUP_ID="$1"; shift ;;
  esac
done

for c in git jq lftp shasum; do
  command -v "$c" >/dev/null 2>&1 || die "'$c' is not installed$([ "$c" = lftp ] && echo ' (brew install lftp)')"
done

# ---------------------------------------------------------------- config

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || die "not inside a git repository"
CWD_PREFIX="$(git rev-parse --show-prefix)"   # where we were, relative to the repo root
cd "$REPO_ROOT"

norm_path() { # lexical cleanup of "." and ".."; fails if the path climbs above the repo root
  local p="$1" out="" part
  while [ -n "$p" ]; do
    part="${p%%/*}"
    if [ "$part" = "$p" ]; then p=""; else p="${p#*/}"; fi
    case "$part" in
      ""|.) ;;
      ..) case "$out" in */*) out="${out%/*}" ;; "") return 1 ;; *) out="" ;; esac ;;
      *) out="${out:+$out/}$part" ;;
    esac
  done
  echo "$out"
}

# --last-run / --since-ship / --session: agent-changed files from this session's transcript
if [ -n "$SESSION_MODE" ]; then
  [ "$CMD" = plan ] || die "--$SESSION_MODE works with plan"
  [ -f "$SESSION_FILES" ] || die "missing $SESSION_FILES"
  SESSION_LIST="$(python3 "$SESSION_FILES" --mode "$SESSION_MODE" --include-missing)" || die "could not read the session transcript"
  if [ -z "$SESSION_LIST" ] && [ "$ONLY_SET" -eq 0 ]; then
    die "no files changed by the agent for this selection (edits made through Bash aren't tracked; pass them with --only)"
  fi
  while IFS= read -r f; do
    if [ -n "$f" ]; then ONLY_RAW="$ONLY_RAW$REPO_ROOT/$f"$'\n'; fi
  done <<< "$SESSION_LIST"
  ONLY_SET=1
fi

# --only paths become repo-relative (accepts paths relative to the caller's cwd or absolute)
ONLY=""
if [ "$ONLY_SET" -eq 1 ]; then
  [ "$CMD" = plan ] || die "--only works with plan"
  while IFS= read -r o; do
    [ -n "$o" ] || continue
    case "$o" in
      "$REPO_ROOT"/*) o="${o#"$REPO_ROOT"/}" ;;
      /*) die "--only path is outside this repo: $o" ;;
      *) o="$CWD_PREFIX$o" ;;
    esac
    raw="$o"
    o="$(norm_path "$o")" || die "--only path is outside this repo: $raw"
    [ -n "$o" ] || die "--only $raw is the whole repo; run plan without --only"
    ONLY="$ONLY$o"$'\n'
  done <<< "$ONLY_RAW"
fi
CONFIG="${DEPLOY_CONFIG:-$REPO_ROOT/.deploy/config.json}"
[ -f "$CONFIG" ] || die "no config at $CONFIG (start from the deploy-site skill's templates/config.example.json)"
jq empty "$CONFIG" 2>/dev/null || die "invalid JSON in $CONFIG"

DEPLOY_DIR="$(cd "$(dirname "$CONFIG")" && pwd)"
STATE_DIR="$DEPLOY_DIR/state"
STATE_FILE="$STATE_DIR/$ENV_NAME.json"
BACKUP_ROOT="$DEPLOY_DIR/backups/$ENV_NAME"
LOG_FILE="$DEPLOY_DIR/deploy.log"

jq -e --arg e "$ENV_NAME" '.environments[$e] | type == "object"' "$CONFIG" >/dev/null \
  || die "unknown env '$ENV_NAME' (available: $(jq -r '.environments // {} | keys | join(", ")' "$CONFIG"))"

envv() {
  jq -r --arg e "$ENV_NAME" --arg k "$1" \
    '.environments[$e][$k] | if . == null then empty else tostring end' "$CONFIG"
}

PROTOCOL="$(envv protocol)"; PROTOCOL="${PROTOCOL:-ftp}"
AUTH="$(envv auth)"
HOST="$(envv host)"
PORT="$(envv port)"
USER_NAME="$(envv user)"
KC_SERVICE="$(envv keychainService)"
REMOTE_ROOT="$(envv remoteRoot)"
FTPS="$(envv ftps)"; FTPS="${FTPS:-auto}"
VERIFY_CERT="$(envv verifyCertificate)"; VERIFY_CERT="${VERIFY_CERT:-true}"
PASSIVE="$(envv passive)"; PASSIVE="${PASSIVE:-true}"

case "$PROTOCOL" in
  ftp)  AUTH="${AUTH:-password}"; [ "$AUTH" = password ] || die "ftp supports auth \"password\" only" ;;
  sftp) AUTH="${AUTH:-key}" ;;
  *)    die "protocol must be \"ftp\" or \"sftp\"" ;;
esac
case "$AUTH" in password|key) ;; *) die "auth must be \"password\" or \"key\"" ;; esac
case "$FTPS" in auto|require|off) ;; *) die "ftps must be \"auto\", \"require\" or \"off\"" ;; esac
[ -n "$HOST" ] || die "environments.$ENV_NAME.host is required"
case "$REMOTE_ROOT" in /*) ;; *) die "environments.$ENV_NAME.remoteRoot must be an absolute path" ;; esac
REMOTE_ROOT="${REMOTE_ROOT%/}"
if [ "$AUTH" = password ] && { [ -z "$USER_NAME" ] || [ -z "$KC_SERVICE" ]; }; then
  die "password auth needs \"user\" and \"keychainService\" in environments.$ENV_NAME"
fi
case "$HOST $USER_NAME $REMOTE_ROOT" in
  *PLACEHOLDER*) die "config still has placeholders for '$ENV_NAME': fill in host, user and remoteRoot in $CONFIG" ;;
esac

M_COUNT="$(jq '.mappings // [] | length' "$CONFIG")"
[ "$M_COUNT" -gt 0 ] || die "config needs at least one entry in \"mappings\""
M_LOCAL=(); M_REMOTE=(); M_EXCL=()
i=0
while [ "$i" -lt "$M_COUNT" ]; do
  l="$(jq -r ".mappings[$i].local // \".\"" "$CONFIG")"
  l="${l#./}"; l="${l%/}"
  if [ "$l" = "." ]; then l=""; fi
  r="$(jq -r ".mappings[$i].remote // \"\"" "$CONFIG")"; r="${r%/}"
  case "$r" in /*) ;; *) r="$REMOTE_ROOT${r:+/$r}" ;; esac
  M_LOCAL[$i]="$l"
  M_REMOTE[$i]="$r"
  M_EXCL[$i]="$(jq -r ".mappings[$i].exclude // [] | .[]" "$CONFIG")"
  i=$((i + 1))
done
GLOBAL_EXCL="$ALWAYS_EXCLUDE
$(jq -r '.exclude // [] | .[]' "$CONFIG")"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/deploy.XXXXXX")"
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

# ---------------------------------------------------------------- helpers

# Exclude patterns: "dir/" matches that directory at any depth, "/dir/" only at
# the top; "*.map" matches a file name; a pattern with "/" matches the whole path.
pattern_match() { # <pattern> <path>
  local pat="$1" p="$2" anchored=0 d
  case "$pat" in /*) anchored=1; pat="${pat#/}" ;; esac
  case "$pat" in
    */)
      d="${pat%/}"
      if [ "$anchored" -eq 1 ]; then
        case "$p" in "$d"/*) return 0 ;; esac
      else
        case "/$p" in */"$d"/*) return 0 ;; esac
      fi ;;
    */*)
      # shellcheck disable=SC2254
      case "$p" in $pat) return 0 ;; esac ;;
    *)
      if [ "$anchored" -eq 1 ]; then
        # shellcheck disable=SC2254
        case "$p" in $pat) return 0 ;; esac
      else
        # shellcheck disable=SC2254
        case "${p##*/}" in $pat) return 0 ;; esac
      fi ;;
  esac
  return 1
}

excluded_by() { # <newline-separated patterns> <path>
  local pat
  while IFS= read -r pat; do
    [ -n "$pat" ] || continue
    if pattern_match "$pat" "$2"; then return 0; fi
  done <<< "$1"
  return 1
}

should_skip() { # secrets never leave the machine
  local f="$1" base
  base="$(basename "$f")"
  case "$base" in
    .env|.env.*|*.pem|*.p12|*.key|id_rsa|id_ed25519|credentials.json|service-account*.json|.netrc|auth.json)
      return 0 ;;
  esac
  return 1
}

route() { # <path> -> index of the mapping with the longest matching local prefix, or -1
  local p="$1" best=-1 bestlen=-1 i=0 l
  while [ "$i" -lt "$M_COUNT" ]; do
    l="${M_LOCAL[$i]}"
    if [ -z "$l" ] || [ "$p" = "$l" ] || [ "${p#"$l"/}" != "$p" ]; then
      if [ "${#l}" -gt "$bestlen" ]; then best=$i; bestlen=${#l}; fi
    fi
    i=$((i + 1))
  done
  echo "$best"
}

rel_in_mapping() { # <path> <mapping index>
  local l="${M_LOCAL[$2]}"
  if [ -z "$l" ]; then echo "$1"; else echo "${1#"$l"/}"; fi
}

only_match() { # <only entry> <path>: the file itself, or a file inside that folder
  [ "$2" = "$1" ] || [ "${2#"$1"/}" != "$2" ]
}

in_only() { # <path>: true when --only isn't used or a --only entry covers the path
  local o
  [ "$ONLY_SET" -eq 1 ] || return 0
  while IFS= read -r o; do
    [ -n "$o" ] || continue
    if only_match "$o" "$1"; then return 0; fi
  done <<< "$ONLY"
  return 1
}

q() { printf '"%s"' "$(printf '%s' "$1" | sed -e 's/[\\"]/\\&/g')"; } # lftp string quoting

fmt_time() { if [ -n "$1" ]; then date -r "$1" '+%Y-%m-%d %H:%M'; fi; }

mapping_label() {
  local l="${M_LOCAL[$1]}"
  echo "${l:-(project root)} -> ${M_REMOTE[$1]}"
}

PASSWORD=""
load_password() {
  [ "$AUTH" = password ] || return 0
  if ! PASSWORD="$(security find-generic-password -s "$KC_SERVICE" -a "$USER_NAME" -w 2>/dev/null)"; then
    echo "error: no keychain item for service '$KC_SERVICE', account '$USER_NAME'." >&2
    echo "Add it yourself (it prompts for the password, so nothing lands in shell history):" >&2
    echo "  security add-generic-password -s $KC_SERVICE -a $USER_NAME -T /usr/bin/security -U -w" >&2
    exit 1
  fi
}

lftp_open() { # connection preamble for an lftp script (contains no secret)
  local ssh open
  echo "set cmd:fail-exit yes"
  echo "set net:max-retries 2"
  echo "set net:reconnect-interval-base 3"
  echo "set net:timeout 20"
  if [ "$PROTOCOL" = ftp ]; then
    case "$FTPS" in
      off)     echo "set ftp:ssl-allow no" ;;
      auto)    echo "set ftp:ssl-allow yes" ;;
      require) echo "set ftp:ssl-allow yes"; echo "set ftp:ssl-force yes"; echo "set ftp:ssl-protect-data yes" ;;
    esac
    if [ "$VERIFY_CERT" = false ]; then echo "set ssl:verify-certificate no"; else echo "set ssl:verify-certificate yes"; fi
    if [ "$PASSIVE" = false ]; then echo "set ftp:passive-mode no"; else echo "set ftp:passive-mode yes"; fi
  else
    ssh="ssh -a -x"
    if [ "$AUTH" = key ]; then ssh="$ssh -o BatchMode=yes"; fi
    if [ -n "${DEPLOY_SSH_CONFIG:-}" ]; then ssh="$ssh -F $DEPLOY_SSH_CONFIG"; fi  # test hooks
    if [ -n "${DEPLOY_SFTP_PROGRAM:-}" ]; then ssh="$DEPLOY_SFTP_PROGRAM"; fi
    echo "set sftp:auto-confirm no"
    echo "set sftp:connect-program $(q "$ssh")"
  fi
  open="open"
  if [ -n "$PORT" ]; then open="$open -p $PORT"; fi
  if [ "$AUTH" = password ]; then
    open="$open -u $(q "$USER_NAME") --env-password"
  elif [ -n "$USER_NAME" ]; then
    open="$open -u $(q "$USER_NAME,")"
  fi
  echo "$open $(q "$PROTOCOL://$HOST")"
  echo 'cd "/"'  # lftp connects lazily; fail here, not inside a "|| echo" probe
}

run_lftp() { # <script> <stdout file> <stderr file>
  local rc=0
  if [ "$AUTH" = password ]; then
    LFTP_PASSWORD="$PASSWORD" lftp -f "$1" </dev/null >"$2" 2>"$3" || rc=$?
  else
    lftp -f "$1" </dev/null >"$2" 2>"$3" || rc=$?
  fi
  return "$rc"
}

lftp_fail() { # <stderr file> <what failed>
  echo "error: $2 (lftp output below)" >&2
  sed 's/^/  /' "$1" >&2
  if grep -qi 'certificate' "$1"; then
    echo "hint: the server's TLS certificate failed verification. If you trust this host, set \"verifyCertificate\": false (or \"ftps\": \"off\") for $ENV_NAME." >&2
  fi
  if grep -qi 'host key verification' "$1"; then
    echo "hint: unknown SSH host key. Run 'ssh $HOST' once yourself, check the fingerprint, and accept it." >&2
  fi
  exit 1
}

confirm_tty() { # extra prompt only when a person runs the script in a terminal
  local ans
  if [ -t 0 ] && [ -t 1 ]; then
    printf '%s\nType the env name (%s) to continue: ' "$1" "$ENV_NAME"
    read -r ans
    [ "$ans" = "$ENV_NAME" ] || die "cancelled"
  fi
}

state_json() { if [ -f "$STATE_FILE" ]; then cat "$STATE_FILE"; else echo null; fi; }

log_line() { mkdir -p "$DEPLOY_DIR"; echo "$(date '+%Y-%m-%dT%H:%M:%S%z')  $ENV_NAME  $*" >> "$LOG_FILE"; }

remote_dirs_of() { # remote paths on stdin -> unique parent dirs
  while IFS= read -r p; do dirname "$p"; done | sort -u
}

# ---------------------------------------------------------------- check

cmd_check() {
  local s="$WORK/check.lftp" i=0
  load_password
  lftp_open > "$s"
  while [ "$i" -lt "$M_COUNT" ]; do
    printf 'echo "@@M %d"\ncls -d -1 %s || echo "@@MISSING"\n' "$i" "$(q "${M_REMOTE[$i]}")" >> "$s"
    i=$((i + 1))
  done
  run_lftp "$s" "$WORK/out" "$WORK/err" || lftp_fail "$WORK/err" "could not connect to $PROTOCOL://$HOST"
  echo "Connected: $PROTOCOL://$HOST (auth: $AUTH)"
  i=0
  while [ "$i" -lt "$M_COUNT" ]; do
    if awk -v m="@@M $i" '$0==m{f=1;next} /^@@M /{f=0} f&&/^@@MISSING/{x=1} END{exit !x}' "$WORK/out"; then
      echo "  MISSING  $(mapping_label "$i")  (created on first upload; check the path is right)"
    else
      echo "  OK       $(mapping_label "$i")"
    fi
    i=$((i + 1))
  done
}

# ---------------------------------------------------------------- plan

list_candidates() {
  if [ "$ALL" -eq 1 ]; then git ls-files -co --exclude-standard; return; fi
  {
    if [ -n "$SINCE" ]; then git diff --name-only --no-renames --diff-filter=ACMRTUXB "$SINCE"; fi
    git diff --name-only --no-renames --diff-filter=ACMRTUXB HEAD
    git ls-files --others --exclude-standard
  } | sort -u
}

deploy_events() { # this env's apply / rollback lines from deploy.log, oldest first, as a JSON array
  {
    [ -f "$LOG_FILE" ] && awk -v env="$ENV_NAME" '
      $2 == env && ($3 == "apply" || $3 == "rollback") {
        id = ""; undo = ""
        for (i = 4; i <= NF; i++) {
          if ($3 == "apply" && $i ~ /^plan=/) id = substr($i, 6)
          if ($3 == "rollback" && $i ~ /^backup=/) id = substr($i, 8)
          if ($i ~ /^undo=/) undo = substr($i, 6)
        }
        st = "ok"
        if ($0 ~ /FAILED during backup|nothing restored/) st = "none"; else if ($0 ~ /FAILED/) st = "failed"
        if (id != "") print $3 "\t" id "\t" st "\t" undo
      }' "$LOG_FILE" || true
  } | jq -R -s 'split("\n") | map(select(length > 0) | split("\t") | { kind: .[0], id: .[1], status: .[2], undo: .[3] })'
}

deploy_records() { # every plan and backup manifest of this env, as one JSON array
  local f
  for f in "$STATE_DIR"/plan-*.json "$BACKUP_ROOT"/*/manifest.json; do
    [ -f "$f" ] || continue
    cat "$f"
  done | jq -s --arg env "$ENV_NAME" '[ .[] | select(.env == $env) ]'
}

# jq over $ev (deploy_events) and $rec (deploy_records): plans and backups by id,
# and the events in order (applied plans by time when there is no log).
JQ_DEPLOYS='
  ($rec[0] | map(select(.applied != null)) | map({ key: .id, value: . }) | from_entries) as $plans
  | ($rec[0] | map(select(.applied == null)) | map({ key: .id, value: . }) | from_entries) as $backups
  | (if ($ev[0] | length) > 0 then $ev[0]
     else [ $plans[] | select(.applied == true) ] | sort_by(.created) | map({ kind: "apply", id: .id, status: "ok", undo: "" }) end) as $events
'

deployed_index() { # "local<TAB>sha1" of what is on the server, replaying applies and rollbacks in order
  # (with "at", a third column: the epoch of the plan that uploaded it)
  deploy_events > "$WORK/events.json"
  deploy_records > "$WORK/records.json"
  # an apply records what it uploaded; a failed apply or any rollback leaves its files unknown
  # (a rollback restores pre-deploy content; files that were NEW stay as they were)
  jq -r -n --slurpfile ev "$WORK/events.json" --slurpfile rec "$WORK/records.json" --arg at "${1:-}" "$JQ_DEPLOYS"'
    | reduce $events[] as $e ({};
        if $e.kind == "apply" then
          ($plans[$e.id]) as $p
          | if $p == null or $e.status == "none" then .
            elif $e.status == "ok" then reduce $p.files[] as $f (.; .[$f.local] = [$f.sha1, ($p.created | tostring)])
            else reduce $p.files[] as $f (.; del(.[$f.local])) end
        else
          ($backups[$e.id]) as $b
          | if $b == null or $e.status == "none" then . else reduce ($b.files[] | select(.backup != null)) as $f (.; del(.[$f.local])) end
        end)
    | to_entries[] | if $at == "" then "\(.key)\t\(.value[0])" else "\(.key)\t\(.value[0])\t\(.value[1])" end'
}

cmd_unpacked() {
  local deployed="$WORK/deployed.tsv" packs="$DEPLOY_DIR/packs.log" base zip f sha cur
  deployed_index at > "$deployed"
  # Deploys before the pack record starts count as handed off: its first line (written
  # by pack-changes.sh with no path), else the newest pack zip in Downloads, else 7 days ago.
  if [ -s "$packs" ]; then
    base="$(head -1 "$packs" | cut -f1)"
  else
    zip="$(ls -t "$HOME/Downloads/$(basename "$REPO_ROOT")-changes-"*.zip 2>/dev/null | head -1 || true)"
    if [ -n "$zip" ]; then base="$(stat -f %m "$zip")"; else base=$(( $(date +%s) - 7 * 86400 )); fi
  fi
  # a file is unpacked when its deployed content differs from what it was last packed with,
  # or, never packed, when it was deployed after the baseline
  awk -F'\t' -v base="$base" -v packs="$packs" '
    BEGIN { while ((getline line < packs) > 0) { split(line, p, "\t"); if (p[2] != "") packed[p[2]] = p[3] } }
    (($1 in packed) ? (packed[$1] != $2) : ($3 > base)) { print $1 "\t" $2 }
  ' "$deployed" | sort | while IFS=$'\t' read -r f sha; do
    if [ ! -f "$f" ]; then echo "$f"$'\t'missing; continue; fi
    cur="$(shasum -a 1 "$f" | cut -d' ' -f1)"
    if [ "$cur" = "$sha" ]; then echo "$f"$'\t'same; else echo "$f"$'\t'changed; fi
  done
}

later_overlaps() { # <backup id>: later deploys (not since rolled back) that changed files this backup restores
  deploy_events > "$WORK/events.json"
  deploy_records > "$WORK/records.json"
  jq -r -n --slurpfile ev "$WORK/events.json" --slurpfile rec "$WORK/records.json" --arg x "$1" "$JQ_DEPLOYS"'
    | ($events | to_entries) as $E
    | ([ $E[] | select(.value.id == $x or .value.undo == $x) ][0].key // -1) as $pos
    | [ ($backups[$x].files // [])[] | select(.backup != null) | .local ] as $targets
    | $E[] | select($pos >= 0 and .key > $pos) | .value | select(.status != "none") | . as $a
    # a later deploy not since rolled back, or any later rollback (it may have put newer files back)
    | if .kind == "apply" then
        select([ $E[] | select(.key > $pos and .value.kind == "rollback" and .value.id == $a.id) ] | length == 0)
        | { label: $a.id, files: [ ($plans[$a.id].files // [])[] | .local ] }
      else
        { label: "rollback of \($a.id)", files: [ ($backups[$a.id].files // [])[] | select(.backup != null) | .local ] }
      end
    | { label, hit: [ .files[] | select(. as $l | $targets | index($l)) ] }
    | select(.hit | length > 0)
    | "  \(.label): \(.hit | join(", "))"'
}

list_deleted() {
  if [ "$ALL" -eq 1 ]; then return; fi
  git diff --name-only --no-renames --diff-filter=D "${SINCE:-HEAD}"
}

cmd_plan() {
  local base_desc prev_commit prev_ts="" rows="$WORK/rows.tsv" excluded=0 skipped="" unrouted="" unchanged=""
  local f idx rel n s id plan sha deployed="$WORK/deployed.tsv"

  if [ "$ALL" -eq 1 ] && [ -n "$SINCE" ]; then die "use either --all or --since, not both"; fi
  if [ -f "$STATE_FILE" ]; then prev_ts="$(jq -r '.deployedAt // empty' "$STATE_FILE")"; fi
  if [ "$ALL" -eq 1 ]; then
    base_desc="all files (--all)"
  elif [ -n "$SINCE" ]; then
    git rev-parse --verify --quiet "$SINCE^{commit}" >/dev/null || die "unknown git ref: $SINCE"
    base_desc="changes since $SINCE (--since), plus uncommitted and untracked files"
  else
    prev_commit=""
    if [ -f "$STATE_FILE" ]; then prev_commit="$(jq -r '.commit // empty' "$STATE_FILE")"; fi
    if [ -n "$prev_commit" ] && git rev-parse --verify --quiet "$prev_commit^{commit}" >/dev/null; then
      SINCE="$prev_commit"
      base_desc="changes since last $ENV_NAME deploy (commit ${prev_commit:0:7}, $(fmt_time "$prev_ts")), plus uncommitted and untracked files"
    else
      base_desc="uncommitted and untracked files vs HEAD (no previous deploy recorded; use --since REF or --all to include committed work)"
    fi
  fi

  # --only: keep just the named files/folders, and report names that matched nothing
  local candidates only_missing="" o c hit
  candidates="$(list_candidates)"
  if [ "$ONLY_SET" -eq 1 ]; then
    base_desc="$base_desc; limited to --only ($(printf '%s' "$ONLY" | grep -c .) path(s))"
    while IFS= read -r o; do
      [ -n "$o" ] || continue
      hit=0
      while IFS= read -r c; do
        if [ -n "$c" ] && [ -f "$c" ] && only_match "$o" "$c"; then hit=1; break; fi
      done <<< "$candidates"
      [ "$hit" -eq 1 ] && continue
      if [ ! -e "$o" ]; then
        if git diff --name-only --diff-filter=D "${SINCE:-HEAD}" -- "$o" 2>/dev/null | grep -q .; then
          only_missing="$only_missing  $o  (deleted, see below)"$'\n'
        else
          only_missing="$only_missing  $o  (does not exist)"$'\n'
        fi
      else
        only_missing="$only_missing  $o  (no changes in this file set; add --all to upload it anyway)"$'\n'
      fi
    done <<< "$ONLY"
  fi

  deployed_index > "$deployed"
  : > "$rows"
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    [ -f "$f" ] || continue
    in_only "$f" || continue
    if excluded_by "$GLOBAL_EXCL" "$f"; then excluded=$((excluded + 1)); continue; fi
    if should_skip "$f"; then skipped="$skipped  $f"$'\n'; continue; fi
    idx="$(route "$f")"
    if [ "$idx" -lt 0 ]; then unrouted="$unrouted  $f"$'\n'; continue; fi
    rel="$(rel_in_mapping "$f" "$idx")"
    if excluded_by "${M_EXCL[$idx]}" "$rel"; then excluded=$((excluded + 1)); continue; fi
    sha="$(shasum -a 1 "$f" | cut -d' ' -f1)"
    if [ "$ALL" -eq 0 ] && grep -qxF "$f"$'\t'"$sha" "$deployed"; then unchanged="$unchanged  $f"$'\n'; continue; fi
    printf '%s\t%s\t%s\t%s\n' "$idx" "$f" "${M_REMOTE[$idx]}/$rel" "$sha" >> "$rows"
  done <<< "$candidates"

  if [ "$CMD" = pending ]; then cut -f2 "$rows"; return 0; fi

  echo "Deploy plan for $ENV_NAME ($PROTOCOL://$HOST)"
  echo "Files: $base_desc"
  echo
  if [ -n "$only_missing" ]; then printf 'Not included from --only:\n%s\n' "$only_missing"; fi

  if [ -s "$rows" ]; then
    s="$WORK/stat.lftp"
    load_password
    lftp_open > "$s"
    n=0
    while IFS=$'\t' read -r idx f rel _; do
      printf 'echo "@@F %d"\ncls -1 --date --time-style=+%%s %s || echo "@@MISSING"\n' "$n" "$(q "$rel")" >> "$s"
      n=$((n + 1))
    done < "$rows"
    run_lftp "$s" "$WORK/out" "$WORK/err" || lftp_fail "$WORK/err" "could not read the remote"
    printf 'x\tx\n' > "$WORK/mtimes"
    awk '/^@@F /{cur=$2; next} /^@@MISSING/{next}
         cur!="" && !(cur in m) && $1 ~ /^[0-9]+$/ {m[cur]=$1}
         END{for (k in m) print k "\t" m[k]}' "$WORK/out" >> "$WORK/mtimes"
    awk -F'\t' -v OFS='\t' -v last="$prev_ts" -v tol="$CONFLICT_TOLERANCE" '
      FNR==NR { m[$1]=$2; next }
      { i=FNR-1; mt=((i "") in m) ? m[i ""] : ""
        if (mt=="") st="NEW"; else if (last!="" && mt+0 > last+tol) st="CONFLICT"; else st="OVERWRITE"
        print st, $1, $2, $3, $4, mt }' "$WORK/mtimes" "$rows" > "$WORK/classified"

    i=0
    while [ "$i" -lt "$M_COUNT" ]; do
      if awk -F'\t' -v m="$i" '$2==m{x=1} END{exit !x}' "$WORK/classified"; then
        echo "[$(mapping_label "$i")]"
        while IFS=$'\t' read -r s idx f rel _ mt; do
          [ "$idx" = "$i" ] || continue
          case "$s" in
            CONFLICT) printf '  %-9s  %s   <- remote changed %s, after last deploy %s\n' "$s" "$(rel_in_mapping "$f" "$i")" "$(fmt_time "$mt")" "$(fmt_time "$prev_ts")" ;;
            *)        printf '  %-9s  %s\n' "$s" "$(rel_in_mapping "$f" "$i")" ;;
          esac
        done < "$WORK/classified"
        echo
      fi
      i=$((i + 1))
    done
  else
    : > "$WORK/classified"
    echo "Nothing to upload."
    echo
  fi

  local deleted="" d di
  while IFS= read -r d; do
    [ -n "$d" ] || continue
    in_only "$d" || continue
    di="$(route "$d")"
    if [ "$di" -ge 0 ]; then deleted="$deleted  $d  (remote: ${M_REMOTE[$di]}/$(rel_in_mapping "$d" "$di"))"$'\n'
    else deleted="$deleted  $d"$'\n'; fi
  done <<< "$(list_deleted)"
  if [ -n "$deleted" ]; then printf 'Deleted in git, LEFT on the remote (delete by hand if needed):\n%s\n' "$deleted"; fi
  if [ -n "$unrouted" ]; then printf 'Not deployed, no mapping covers them:\n%s\n' "$unrouted"; fi
  if [ -n "$skipped" ]; then printf 'Skipped, look like secrets:\n%s\n' "$skipped"; fi
  if [ -n "$unchanged" ]; then printf 'Already on the server (unchanged since last upload; --all re-uploads):\n%s\n' "$unchanged"; fi
  if [ "$excluded" -gt 0 ]; then echo "Excluded by patterns: $excluded file(s)"; fi

  local c_new c_ow c_cf
  c_new="$(awk -F'\t' '$1=="NEW"' "$WORK/classified" | wc -l | tr -d ' ')"
  c_ow="$(awk -F'\t' '$1=="OVERWRITE"' "$WORK/classified" | wc -l | tr -d ' ')"
  c_cf="$(awk -F'\t' '$1=="CONFLICT"' "$WORK/classified" | wc -l | tr -d ' ')"
  echo "Summary: $c_new new, $c_ow overwrite, $c_cf conflict"
  if [ -z "$prev_ts" ] && [ -s "$WORK/classified" ]; then
    echo "Conflict check: no previous $ENV_NAME deploy is recorded, so edits made directly on the server can't be detected this time. Overwritten files are backed up first."
  fi

  [ -s "$WORK/classified" ] || return 0

  mkdir -p "$STATE_DIR"
  id="$(date +%Y%m%d-%H%M%S)"
  n=2
  while [ -e "$STATE_DIR/plan-$id.json" ]; do id="$(date +%Y%m%d-%H%M%S)-$n"; n=$((n + 1)); done
  plan="$STATE_DIR/plan-$id.json"
  jq -R -s --arg id "$id" --arg env "$ENV_NAME" --arg base "$base_desc" \
     --argjson created "$(date +%s)" --argjson prev "$(state_json)" '
    { id: $id, env: $env, created: $created, base: $base, prevState: $prev, applied: false,
      files: (split("\n") | map(select(length > 0) | split("\t") |
        { status: .[0], mapping: (.[1] | tonumber), local: .[2], remote: .[3], sha1: .[4],
          remoteMtime: (if .[5] == "" then null else (.[5] | tonumber) end) })) }' \
    "$WORK/classified" > "$plan"
  echo
  echo "Plan ID: $id (valid for $((PLAN_MAX_AGE / 60)) minutes)"
  echo "Apply with: deploy.sh apply $ENV_NAME --plan $id"
}

# ---------------------------------------------------------------- apply

upload_script() { # <tsv of local\tremote> <script out>
  local src remote d
  lftp_open > "$2"
  echo "set xfer:use-temp-file yes" >> "$2"
  cut -f2 "$1" | remote_dirs_of | while IFS= read -r d; do
    printf 'mkdir -p -f %s || echo "@@MKDIR %s"\n' "$(q "$d")" "$d" >> "$2"
  done
  while IFS=$'\t' read -r src remote; do
    printf 'put %s -o %s\necho "@@OK %s"\n' "$(q "$src")" "$(q "$remote")" "$remote" >> "$2"
  done < "$1"
}

cmd_apply() {
  local plan changed="" f sha cur prev_now prev_plan count id bdir s n_ok
  [ -n "$PLAN_ID" ] || die "apply needs --plan ID (run: deploy.sh plan $ENV_NAME)"
  plan="$STATE_DIR/plan-$PLAN_ID.json"
  [ -f "$plan" ] || die "no plan $PLAN_ID for this project"
  [ "$(jq -r .env "$plan")" = "$ENV_NAME" ] || die "plan $PLAN_ID was made for env '$(jq -r .env "$plan")'"
  [ "$(jq -r .applied "$plan")" = false ] || die "plan $PLAN_ID was already applied; run plan again"
  [ $(( $(date +%s) - $(jq -r .created "$plan") )) -le "$PLAN_MAX_AGE" ] || die "plan $PLAN_ID is too old; run plan again"

  while IFS=$'\t' read -r f sha; do
    if [ ! -f "$f" ]; then changed="$changed  $f (missing)"$'\n'; continue; fi
    cur="$(shasum -a 1 "$f" | cut -d' ' -f1)"
    if [ "$cur" != "$sha" ]; then changed="$changed  $f"$'\n'; fi
  done <<< "$(jq -r '.files[] | [.local, .sha1] | @tsv' "$plan")"
  [ -z "$changed" ] || die "files changed since plan $PLAN_ID; run plan again:"$'\n'"$changed"

  # keep a copy of each file as uploaded, by content (.deploy/objects/<sha1>), so a
  # pack can hand off exactly what this env got even after the local file changes
  mkdir -p "$DEPLOY_DIR/objects"
  while IFS=$'\t' read -r f sha; do
    if [ -n "$sha" ] && [ ! -f "$DEPLOY_DIR/objects/$sha" ]; then cp "$f" "$DEPLOY_DIR/objects/$sha"; fi
  done <<< "$(jq -r '.files[] | [.local, .sha1] | @tsv' "$plan")"

  prev_now="$(state_json | jq -r '.deployedAt // "none"' 2>/dev/null || echo none)"
  prev_plan="$(jq -r '.prevState.deployedAt // "none"' "$plan")"
  [ "$prev_now" = "$prev_plan" ] || die "another $ENV_NAME deploy ran after plan $PLAN_ID was made; run plan again"

  count="$(jq '.files | length' "$plan")"
  confirm_tty "About to upload $count file(s) to $ENV_NAME ($PROTOCOL://$HOST)."
  load_password

  id="$PLAN_ID"
  bdir="$BACKUP_ROOT/$id"
  mkdir -p "$bdir/files"

  # progress log for the ship mod's live view: @@START, @@BACKUP, @@OK <remote> per upload, @@DONE / @@FAILED
  local progress="$STATE_DIR/progress-$id.log"
  find "$STATE_DIR" -name 'progress-*.log' -mtime +7 -delete 2>/dev/null || true
  echo "@@START $count" > "$progress"

  # 1. backup every remote file about to be replaced
  jq -r '.files[] | select(.status != "NEW") | .remote' "$plan" > "$WORK/to_backup"
  if [ -s "$WORK/to_backup" ]; then
    echo "@@BACKUP" >> "$progress"
    s="$WORK/backup.lftp"
    lftp_open > "$s"
    while IFS= read -r f; do
      mkdir -p "$(dirname "$bdir/files$f")"
      printf 'get %s -o %s\n' "$(q "$f")" "$(q "$bdir/files$f")" >> "$s"
    done < "$WORK/to_backup"
    run_lftp "$s" "$WORK/out" "$WORK/err" || {
      log_line "apply  plan=$id  FAILED during backup, nothing uploaded"
      echo "@@FAILED 0/$count" >> "$progress"
      lftp_fail "$WORK/err" "backup failed, nothing was uploaded"
    }
    echo "@@BACKUP_OK" >> "$progress"
  fi
  jq --arg commit "$(git rev-parse HEAD)" '
    { id, env, created, prevState, commit: $commit,
      files: [ .files[] | { status, local, remote,
        backup: (if .status == "NEW" then null else ("files" + .remote) end) } ] }' \
    "$plan" > "$bdir/manifest.json"

  # 2. upload (temp name, then rename, so the site never serves a half-written file)
  jq -r '.files[] | [.local, .remote] | @tsv' "$plan" > "$WORK/to_upload"
  s="$WORK/upload.lftp"
  upload_script "$WORK/to_upload" "$s"
  if ! run_lftp "$s" "$progress.up" "$WORK/err"; then
    cat "$progress.up" >> "$progress"; rm -f "$progress.up"
    n_ok="$(grep -c '^@@OK ' "$progress" || true)"
    echo "@@FAILED $n_ok/$count" >> "$progress"
    log_line "apply  plan=$id  FAILED after $n_ok/$count uploads  backup=${bdir#"$REPO_ROOT"/}"
    echo "Uploaded $n_ok of $count before the failure. Restore with: deploy.sh rollback $ENV_NAME $id" >&2
    lftp_fail "$WORK/err" "upload failed"
  fi

  cat "$progress.up" >> "$progress"; rm -f "$progress.up"
  echo "@@DONE" >> "$progress"

  # 3. record state and log
  local dirty=false now commit
  if [ -n "$(git status --porcelain)" ]; then dirty=true; fi
  now="$(date +%s)"
  commit="$(git rev-parse HEAD)"
  jq -n --arg commit "$commit" --argjson dirty "$dirty" --argjson at "$now" --arg plan "$id" \
    '{ commit: $commit, dirty: $dirty, deployedAt: $at, planId: $plan }' > "$STATE_FILE"
  jq '.applied = true' "$plan" > "$plan.tmp" && mv "$plan.tmp" "$plan"
  local c_new c_ow c_cf
  c_new="$(jq '[.files[] | select(.status == "NEW")] | length' "$plan")"
  c_ow="$(jq '[.files[] | select(.status == "OVERWRITE")] | length' "$plan")"
  c_cf="$(jq '[.files[] | select(.status == "CONFLICT")] | length' "$plan")"
  log_line "apply  plan=$id  commit=${commit:0:7}$([ "$dirty" = true ] && echo '+uncommitted')  new=$c_new overwrite=$c_ow conflict=$c_cf  backup=${bdir#"$REPO_ROOT"/}"

  echo "Deployed $count file(s) to $ENV_NAME ($PROTOCOL://$HOST)."
  echo "Backup of replaced files: ${bdir#"$REPO_ROOT"/}"
  echo "Undo with: deploy.sh rollback $ENV_NAME $id"
}

# ---------------------------------------------------------------- rollback

cmd_rollback() {
  local id m n_restore n_new s later undo ubdir f
  [ -d "$BACKUP_ROOT" ] || die "no backups for $ENV_NAME yet"
  if [ "$LIST" -eq 1 ]; then
    echo "Backups for $ENV_NAME (newest first):"
    for d in $(ls -1 "$BACKUP_ROOT" | sort -r); do
      m="$BACKUP_ROOT/$d/manifest.json"
      [ -f "$m" ] || continue
      jq -r --arg d "$d" '"  \($d)  commit \(.commit[0:7])  \([.files[] | select(.backup != null)] | length) replaced, \([.files[] | select(.status == "NEW")] | length) new"' "$m"
    done
    return 0
  fi

  id="${BACKUP_ID:-$(ls -1 "$BACKUP_ROOT" | sort | tail -1)}"
  m="$BACKUP_ROOT/$id/manifest.json"
  [ -f "$m" ] || die "no backup '$id' for $ENV_NAME (see: deploy.sh rollback $ENV_NAME --list)"
  n_restore="$(jq '[.files[] | select(.backup != null)] | length' "$m")"
  n_new="$(jq '[.files[] | select(.status == "NEW")] | length' "$m")"

  echo "Rollback $ENV_NAME to before deploy $id ($PROTOCOL://$HOST)"
  echo "Restores $n_restore file(s):"
  jq -r '.files[] | select(.backup != null) | "  " + .remote' "$m"
  if [ "$n_new" -gt 0 ]; then
    echo "These $n_new file(s) were NEW in that deploy and stay on the remote (delete by hand if needed):"
    jq -r '.files[] | select(.status == "NEW") | "  " + .remote' "$m"
  fi
  later="$(later_overlaps "$id")"
  if [ -n "$later" ]; then
    echo "LATER CHANGES to these files (deploys or rollbacks after $id); restoring replaces them with the pre-$id versions:"
    echo "$later"
  fi
  if [ "$CONFIRM" -eq 0 ]; then
    echo
    echo "Nothing changed yet. Run with --confirm to restore: deploy.sh rollback $ENV_NAME $id --confirm$([ -n "$later" ] && echo ' --include-later')"
    return 0
  fi
  [ "$n_restore" -gt 0 ] || { echo "Nothing to restore."; return 0; }
  if [ -n "$later" ] && [ "$INCLUDE_LATER" -eq 0 ]; then
    die "later deploys or rollbacks changed the same files (listed above); add --include-later to restore anyway, or roll back the newest change first"
  fi

  confirm_tty "About to restore $n_restore file(s) on $ENV_NAME."
  load_password

  # back up what is on the server now, so this rollback can be undone the same way
  undo="$(date +%Y%m%d-%H%M%S)-rb"
  ubdir="$BACKUP_ROOT/$undo"
  mkdir -p "$ubdir/files"
  s="$WORK/undo.lftp"
  lftp_open > "$s"
  while IFS= read -r f; do
    mkdir -p "$(dirname "$ubdir/files$f")"
    printf 'get %s -o %s\n' "$(q "$f")" "$(q "$ubdir/files$f")" >> "$s"
  done <<< "$(jq -r '.files[] | select(.backup != null) | .remote' "$m")"
  run_lftp "$s" "$WORK/out" "$WORK/err" || {
    log_line "rollback  backup=$id  FAILED backing up current files, nothing restored"
    lftp_fail "$WORK/err" "could not back up the current server files; nothing was restored"
  }
  jq --arg id "$undo" --argjson at "$(date +%s)" --argjson prev "$(state_json)" --arg commit "$(git rev-parse HEAD)" '
    { id: $id, env, created: $at, prevState: $prev, commit: $commit,
      files: [ .files[] | select(.backup != null) | { status: "OVERWRITE", local, remote, backup: ("files" + .remote) } ] }' \
    "$m" > "$ubdir/manifest.json"
  jq -r --arg b "$BACKUP_ROOT/$id/" '.files[] | select(.backup != null) | [$b + .backup, .remote] | @tsv' "$m" > "$WORK/to_restore"
  s="$WORK/restore.lftp"
  upload_script "$WORK/to_restore" "$s"
  run_lftp "$s" "$WORK/out" "$WORK/err" || {
    log_line "rollback  backup=$id  FAILED"
    lftp_fail "$WORK/err" "rollback failed partway; run it again"
  }
  mkdir -p "$STATE_DIR"
  jq --argjson at "$(date +%s)" --arg id "$id" \
    '(.prevState // { commit: null }) + { deployedAt: $at, rolledBack: $id }' "$m" > "$STATE_FILE"
  log_line "rollback  backup=$id  restored=$n_restore  undo=$undo"
  echo "Restored $n_restore file(s) on $ENV_NAME."
  echo "Undo with: deploy.sh rollback $ENV_NAME $undo"
}

case "$CMD" in
  check) cmd_check ;;
  plan|pending) cmd_plan ;;
  unpacked) cmd_unpacked ;;
  apply) cmd_apply ;;
  rollback) cmd_rollback ;;
esac
