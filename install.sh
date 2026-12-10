#!/usr/bin/env bash
set -euo pipefail

REPO_SLUG="${HERDR_WORKBENCH_REPO:-chiyan171/herdr-workbench}"
REPO_REF="${HERDR_WORKBENCH_REF:-main}"
TARGET="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
INSTALL_DEPS=0
DRY_RUN=0
SKIP_TESTS=0

while [ $# -gt 0 ]; do
  case "$1" in
    --install-deps) INSTALL_DEPS=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --target)
      shift
      TARGET="$1"
      ;;
    -h|--help)
      cat <<'EOF'
Herdr Workbench One-Command Installer

Usage:
  curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- [options]
  bash install.sh [options]

Options:
  --install-deps   Install Homebrew runtime dependencies (node, ripgrep, poppler, imagemagick, libreoffice, hopback)
  --dry-run        Validate source & print planned actions without modifying target
  --skip-tests     Skip running the property & contract test suites after install
  --target <dir>   Target Herdr config dir (default: ${HERDR_APP_HOME:-$HOME/.config/herdr-app})
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

CLEANUP_DIR=""
trap '[ -n "$CLEANUP_DIR" ] && rm -rf "$CLEANUP_DIR"' EXIT

if [ -n "$SCRIPT_DIR" ] && [ -d "$SCRIPT_DIR/overlay/mods" ] && [ -f "$SCRIPT_DIR/overlay/layouts/herdr-powertools.json" ]; then
  SOURCE_ROOT="$SCRIPT_DIR"
else
  CLEANUP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/herdr-workbench.XXXXXX")"
  TAR_URL="https://github.com/${REPO_SLUG}/archive/refs/heads/${REPO_REF}.tar.gz"
  echo "==> Downloading ${TAR_URL} ..."
  curl -fsSL "$TAR_URL" -o "$CLEANUP_DIR/repo.tar.gz"
  tar -xzf "$CLEANUP_DIR/repo.tar.gz" -C "$CLEANUP_DIR"
  SOURCE_ROOT="$(find "$CLEANUP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
fi

OVERLAY_DIR="$SOURCE_ROOT/overlay"
TESTS_DIR="$SOURCE_ROOT/tests"

if [ ! -d "$OVERLAY_DIR/mods" ] || [ ! -f "$OVERLAY_DIR/layouts/herdr-powertools.json" ]; then
  echo "ERROR: overlay/ not found in $SOURCE_ROOT" >&2
  exit 1
fi

echo "==> Target Herdr home: $TARGET"

if [ "$INSTALL_DEPS" -eq 1 ]; then
  if ! command -v brew >/dev/null 2>&1; then
    echo "ERROR: Homebrew not found. Install Homebrew first: https://brew.sh" >&2
    exit 1
  fi
  echo "==> Installing Homebrew runtime dependencies..."
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[dry-run] brew install node ripgrep poppler imagemagick"
    echo "[dry-run] brew install --cask libreoffice"
    echo "[dry-run] brew install avgvi/tap/hopback || true"
  else
    brew install node ripgrep poppler imagemagick
    brew install --cask libreoffice || true
    brew install avgvi/tap/hopback || true
  fi
fi

echo "==> Checking runtime tools:"
for bin in node rg pdftoppm soffice sips herdr-app hc hb; do
  if p="$(command -v "$bin" 2>/dev/null)"; then
    echo "  [OK] $bin -> $p"
  else
    echo "  [MISSING] $bin (pass --install-deps on a fresh macOS setup)"
  fi
done

if [ "$DRY_RUN" -eq 1 ]; then
  MOD_COUNT="$(find "$OVERLAY_DIR/mods" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
  FILE_COUNT="$(find "$OVERLAY_DIR" -type f | wc -l | tr -d ' ')"
  echo "[dry-run] Would backup existing configs to $TARGET/data/herdr-recovery/pre-install-<ts>/"
  echo "[dry-run] Would install $MOD_COUNT mods + layout + keys + settings ($FILE_COUNT files) into $TARGET"
  exit 0
fi

TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$TARGET/data/herdr-recovery/pre-install-$TS"
mkdir -p "$TARGET/mods" "$TARGET/layouts" "$BACKUP_DIR"

for rel in layouts/herdr-powertools.json keys.json settings.json; do
  if [ -f "$TARGET/$rel" ]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$rel")"
    cp "$TARGET/$rel" "$BACKUP_DIR/$rel"
  fi
done
echo "==> Pre-install backup saved: $BACKUP_DIR"

rsync -rc --exclude=".DS_Store" "$OVERLAY_DIR/" "$TARGET/"

for script in \
  "$TARGET/mods/session-park/park.mjs" \
  "$TARGET/mods/session-manager/session-index.mjs" \
  "$TARGET/mods/prompt-manager/store.mjs" \
  "$TARGET/mods/scheduler/scheduler-daemon.mjs" \
  "$TARGET/mods/scheduler/sched-cli.mjs" \
  "$TARGET/mods/browser-annotator/annotator-daemon.mjs" \
  "$TARGET/mods/docview/docview-daemon.mjs" \
  "$TARGET/mods/file-explorer/doc-index.mjs" \
  "$TARGET/mods/file-editor/html-daemon.mjs"; do
  [ -f "$script" ] && chmod +x "$script"
done

# Prepend detected node path in session-park/main.js if node lives in nvm/custom dir
NODE_BIN="$(command -v node || true)"
if [ -n "$NODE_BIN" ] && [ "$NODE_BIN" != "/opt/homebrew/bin/node" ] && [ "$NODE_BIN" != "/usr/local/bin/node" ] && [ -f "$TARGET/mods/session-park/main.js" ]; then
  node -e '
  const fs = require("fs");
  const f = process.argv[1], nb = process.argv[2];
  let s = fs.readFileSync(f, "utf8");
  if (!s.includes(nb)) {
    s = s.replace("const NODE_CANDIDATES = [\n", "const NODE_CANDIDATES = [\n  " + JSON.stringify(nb) + ",\n");
    fs.writeFileSync(f, s);
  }
  ' "$TARGET/mods/session-park/main.js" "$NODE_BIN"
  echo "==> Added local node path to session-park: $NODE_BIN"
fi

rm -f "$TARGET/layout.error"
pkill -f "browser-annotator/annotator-daemon.mjs" 2>/dev/null || true

if command -v herdr-app >/dev/null 2>&1; then
  echo "==> Running herdr-app check on core customized mods..."
  for m in file-explorer docview docview-slots file-editor git-panel git-diff spaces-sidebar new-menu mark-agents-unread agent-orchestrator tabs-names pane-names go-to-file editor-links project-search session-park session-manager prompt-manager scheduler browser-annotator agent-usage; do
    [ -d "$TARGET/mods/$m" ] && herdr-app check "$TARGET/mods/$m"
  done
  echo "==> Current herdr-app status:"
  herdr-app status || true
fi

if [ "$SKIP_TESTS" -eq 0 ] && command -v node >/dev/null 2>&1; then
  if [ -f "$SOURCE_ROOT/scripts/lint-invariants.mjs" ]; then
    echo "==> Running static invariant lint gate..."
    node "$SOURCE_ROOT/scripts/lint-invariants.mjs"
  fi
  if [ -d "$TESTS_DIR" ]; then
    echo "==> Running property test suites..."
    node --test "$TESTS_DIR/"*.property.test.mjs
  fi
fi

echo ""
echo "Herdr Workbench installed successfully."
echo "In Herdr: press Cmd+Shift+L (layout.switch) and select 'herdr-powertools'."
