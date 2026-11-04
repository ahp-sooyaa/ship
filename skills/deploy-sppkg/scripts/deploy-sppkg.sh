#!/usr/bin/env bash
# deploy-sppkg — build an SPFx .sppkg and upload + deploy it to the tenant app catalog.
# Run from anywhere inside an SPFx project. See `deploy-sppkg --help`.
set -euo pipefail

CONFIG_DIR="$HOME/.config/sppkg-deploy"
CATALOGS_FILE="$CONFIG_DIR/catalogs.json"

# Resolve this script's real directory (works through the ~/.local/bin symlink).
src="${BASH_SOURCE[0]}"
while [ -L "$src" ]; do
  dir="$(cd -P "$(dirname "$src")" && pwd)"
  src="$(readlink "$src")"
  case "$src" in /*) ;; *) src="$dir/$src" ;; esac
done
SCRIPT_DIR="$(cd -P "$(dirname "$src")" && pwd)"
PS1_SCRIPT="$SCRIPT_DIR/deploy-sppkg.ps1"

usage() {
  cat <<'EOF'
Usage: deploy-sppkg [command] [options]

Commands:
  info                 Preflight summary as KEY=value lines (default)
  bump [--set X]       Bump the last version segment (or set an exact version)
  build                Build the .sppkg and verify it is fresh
  deploy               Upload + publish the .sppkg to the app catalog
  release [--bump]     [bump] -> build -> deploy
  set-catalog <url> [--default]
                       Remember the app catalog URL for this solution,
                       or for every project with --default

Options:
  --catalog <url>      App catalog URL (else $SPPKG_APP_CATALOG, else saved per
                       solution, else the saved default)
  --build-cmd "<cmd>"  Override the detected build command
  --yes, -y            Don't ask for confirmation before deploying
  --device-login       Sign in with a device code instead of the browser
  --client-id <id>     Entra app ClientId (else env / cached per tenant)
  --bootstrap          Register the SPFx-Deploy-PnP Entra app if no ClientId exists
  -h, --help           Show this help
EOF
}

die() { echo "deploy-sppkg: $*" >&2; exit 1; }
is_tty() { [ -t 0 ] && [ -t 1 ]; }
file_mtime() { stat -f %m "$1" 2>/dev/null || stat -c %Y "$1"; }
file_size() { du -h "$1" | cut -f1 | tr -d ' '; }

# ---------- args ----------
CMD="info"
case "${1:-}" in
  info|bump|build|deploy|release|set-catalog) CMD="$1"; shift ;;
  -h|--help|help) usage; exit 0 ;;
esac

CATALOG="${SPPKG_APP_CATALOG:-}"; BUILD_CMD=""; YES=0; DEVICE=0; CLIENT_ID=""
BOOTSTRAP=0; DO_BUMP=0; AS_DEFAULT=0; SET_VERSION=""; POSITIONAL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --catalog) CATALOG="${2:?--catalog needs a URL}"; shift 2 ;;
    --build-cmd) BUILD_CMD="${2:?--build-cmd needs a command}"; shift 2 ;;
    --yes|-y) YES=1; shift ;;
    --device-login) DEVICE=1; shift ;;
    --client-id) CLIENT_ID="${2:?--client-id needs a value}"; shift 2 ;;
    --bootstrap) BOOTSTRAP=1; shift ;;
    --bump) DO_BUMP=1; shift ;;
    --default) AS_DEFAULT=1; shift ;;
    --set) SET_VERSION="${2:?--set needs a version}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *) POSITIONAL="$1"; shift ;;
  esac
done

# ---------- project ----------
ROOT="$PWD"
while [ ! -f "$ROOT/config/package-solution.json" ]; do
  [ "$ROOT" = "/" ] && die "not inside an SPFx project (no config/package-solution.json found)"
  ROOT="$(dirname "$ROOT")"
done
cd "$ROOT"
PS_JSON="$ROOT/config/package-solution.json"
command -v node >/dev/null || die "node is required"

# Read solution fields in one node call.
eval "$(node -e '
  const s = require(process.argv[1]);
  const q = v => "\x27" + String(v ?? "").replace(/\x27/g, "\x27\\\x27\x27") + "\x27";
  const sol = s.solution || {}, p = s.paths || {};
  console.log([
    "SOL_NAME=" + q(sol.name), "SOL_TITLE=" + q(sol.title), "SOL_ID=" + q(sol.id),
    "SOL_VERSION=" + q(sol.version), "SKIP_FEATURE=" + q(sol.skipFeatureDeployment === true),
    "ZIPPED=" + q(p.zippedPackage),
  ].join("\n"));
' "$PS_JSON")"
[ -n "$ZIPPED" ] || die "paths.zippedPackage missing in config/package-solution.json"
PKG="$ROOT/sharepoint/$ZIPPED"

detect_build() {
  if [ -n "$BUILD_CMD" ]; then echo "$BUILD_CMD"; return; fi
  if [ -f package.json ] && node -e 'const b=(require("./package.json").scripts||{}).build||""; process.exit(/package-solution/.test(b)?0:1)'; then
    echo "npm run build"
  elif [ -f gulpfile.js ]; then
    echo "npx gulp bundle --ship && npx gulp package-solution --ship"
  else
    echo "npx heft build --clean --production && npx heft package-solution --production"
  fi
}

saved_catalog() {
  [ -f "$CATALOGS_FILE" ] || return 0
  node -e 'try{const c=require(process.argv[1]);process.stdout.write(c[process.argv[2]]||c.default||"")}catch(e){}' "$CATALOGS_FILE" "$SOL_ID"
}

save_catalog() {
  mkdir -p "$CONFIG_DIR"
  node -e '
    const fs=require("fs"), [f,id,url,name]=process.argv.slice(1);
    let c={}; try{c=JSON.parse(fs.readFileSync(f,"utf8"))}catch(e){}
    c[id]=url; if(id!=="default") c[id+":name"]=name;
    fs.writeFileSync(f, JSON.stringify(c,null,2)+"\n");
  ' "$CATALOGS_FILE" "${2:-$SOL_ID}" "$1" "$SOL_NAME"
  echo "Saved app catalog for ${2:-$SOL_NAME}: $1"
}

resolve_catalog() {
  [ -n "$CATALOG" ] || CATALOG="$(saved_catalog)"
  if [ -z "$CATALOG" ] && [ "${1:-}" = "required" ]; then
    if is_tty; then
      read -r -p "App catalog URL (e.g. https://contoso.sharepoint.com/sites/appcatalog): " CATALOG
      [ -n "$CATALOG" ] || die "no app catalog URL given"
      save_catalog "$CATALOG"
    else
      die "no app catalog URL for $SOL_NAME. Run: deploy-sppkg set-catalog <url>  (or pass --catalog)"
    fi
  fi
  CATALOG="$(echo "$CATALOG" | sed -E 's#^(https://[^/]+/sites/[^/?]+).*#\1#')"
  case "$CATALOG" in ""|https://*.sharepoint.com/*) ;; *) die "app catalog URL looks wrong: $CATALOG" ;; esac
}

# ---------- commands ----------
cmd_info() {
  resolve_catalog
  local branch dirty pnp clientid="" tenant pkg_state="missing"
  branch="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "-")"
  dirty="$( (git status --porcelain 2>/dev/null || true) | wc -l | tr -d ' ')"
  if command -v pwsh >/dev/null; then
    pnp="$(pwsh -NoProfile -Command '(Get-Module -ListAvailable PnP.PowerShell | Sort-Object Version -Descending | Select-Object -First 1).Version.ToString()' 2>/dev/null || true)"
    [ -n "$pnp" ] || pnp="not-installed"
  else
    pnp="no-pwsh"
  fi
  if [ -n "$CATALOG" ]; then
    tenant="$(echo "$CATALOG" | sed -E 's#https://([^.]+)\..*#\1#')"
    [ -f "$CONFIG_DIR/$tenant.clientid" ] && clientid="cached"
  fi
  [ -n "${ENTRAID_CLIENT_ID:-}${ENTRAID_APP_ID:-}" ] && clientid="env"
  [ -f scripts/.local/entra-client-id ] && clientid="project"
  if [ -f "$PKG" ]; then
    pkg_state="$(date -r "$(file_mtime "$PKG")" '+%Y-%m-%d %H:%M') $(file_size "$PKG")"
  fi
  cat <<EOF
PROJECT_ROOT=$ROOT
BRANCH=$branch
UNCOMMITTED_FILES=$dirty
SOLUTION=$SOL_NAME ($SOL_TITLE)
SOLUTION_ID=$SOL_ID
VERSION=$SOL_VERSION
PACKAGE=$PKG
PACKAGE_STATE=$pkg_state
TENANT_WIDE=$SKIP_FEATURE
BUILD_CMD=$(detect_build)
APP_CATALOG=${CATALOG:-unset}
PNP_POWERSHELL=$pnp
CLIENT_ID=${clientid:-missing}
EOF
}

cmd_bump() {
  local new="$SET_VERSION"
  if [ -z "$new" ]; then
    new="$(node -e 'const p=process.argv[1].split(".");p[p.length-1]=String(+p[p.length-1]+1);console.log(p.join("."))' "$SOL_VERSION")"
  fi
  echo "$new" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' || die "version must be x.y.z.w, got: $new"
  # Replace only "version": "<old>" occurrences (solution + matching features), keeping formatting.
  node -e '
    const fs=require("fs"), [f,o,n]=process.argv.slice(1);
    const esc=o.replace(/\./g,"\\.");
    const t=fs.readFileSync(f,"utf8").replace(new RegExp("(\"version\"\\s*:\\s*\")"+esc+"\"","g"), "$1"+n+"\"");
    fs.writeFileSync(f,t);
  ' "$PS_JSON" "$SOL_VERSION" "$new"
  echo "VERSION $SOL_VERSION -> $new"
  SOL_VERSION="$new"
}

cmd_build() {
  local cmd start
  cmd="$(detect_build)"
  start="$(date +%s)"
  echo "Building $SOL_NAME $SOL_VERSION: $cmd"
  bash -c "$cmd" || die "build failed"
  [ -f "$PKG" ] || die "build finished but $PKG was not produced"
  [ "$(file_mtime "$PKG")" -ge "$start" ] || die "$PKG is older than this build (stale package)"
  echo "BUILD_OK $PKG ($(file_size "$PKG"))"
}

cmd_deploy() {
  resolve_catalog required
  command -v pwsh >/dev/null || die "pwsh not found. Install: brew install powershell/tap/powershell"
  [ -f "$PKG" ] || die "no package at $PKG. Run: deploy-sppkg build"
  echo "About to deploy:"
  echo "  Package:     $PKG ($(file_size "$PKG"), built $(date -r "$(file_mtime "$PKG")" '+%Y-%m-%d %H:%M'))"
  echo "  Solution:    $SOL_NAME $SOL_VERSION"
  echo "  App catalog: $CATALOG"
  echo "  Tenant-wide: $SKIP_FEATURE"
  if [ "$YES" -ne 1 ]; then
    is_tty || die "not a terminal; pass --yes to deploy without a prompt"
    read -r -p "Deploy? [y/N] " ans
    case "$ans" in y|Y|yes|YES) ;; *) echo "Cancelled."; exit 1 ;; esac
  fi
  local args=(-NoProfile -File "$PS1_SCRIPT" -AppCatalogUrl "$CATALOG" -PackagePath "$PKG" -ProjectRoot "$ROOT")
  [ "$SKIP_FEATURE" = "true" ] && args+=(-SkipFeatureDeployment)
  [ "$DEVICE" -eq 1 ] && args+=(-DeviceLogin)
  [ "$BOOTSTRAP" -eq 1 ] && args+=(-BootstrapEntraApp)
  [ -n "$CLIENT_ID" ] && args+=(-ClientId "$CLIENT_ID")
  pwsh "${args[@]}"
}

case "$CMD" in
  info) cmd_info ;;
  bump) cmd_bump ;;
  build) cmd_build ;;
  deploy) cmd_deploy ;;
  release)
    resolve_catalog required   # fail fast before a long build
    [ "$DO_BUMP" -eq 1 ] && cmd_bump
    cmd_build
    cmd_deploy ;;
  set-catalog)
    [ -n "$POSITIONAL" ] || die "usage: deploy-sppkg set-catalog <url>"
    CATALOG="$POSITIONAL"; resolve_catalog
    if [ "$AS_DEFAULT" -eq 1 ]; then save_catalog "$CATALOG" default; else save_catalog "$CATALOG"; fi ;;
esac
