#!/usr/bin/env bash
set -euo pipefail

if [ $# -gt 0 ]; then
  ORIG_ARGS=("$@")
else
  ORIG_ARGS=()
fi
REPO_SLUG="${HERDR_WORKBENCH_REPO:-chiyan171/herdr-workbench}"
REPO_REF="${HERDR_WORKBENCH_REF:-main}"
DEFAULT_TARGET="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
TARGET="$DEFAULT_TARGET"
INSTALL_DEPS=0
DRY_RUN=0
SKIP_TESTS=0
APPLY_UI_PRESET=0
AGENT_GUIDE="refresh"
ACTION="install"

while [ $# -gt 0 ]; do
  case "$1" in
    --install-deps) INSTALL_DEPS=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --skip-tests) SKIP_TESTS=1 ;;
    --apply-ui-preset) APPLY_UI_PRESET=1 ;;
    --agent-guide) AGENT_GUIDE="on" ;;
    --rollback) ACTION="rollback" ;;
    --uninstall) ACTION="uninstall" ;;
    --doctor) ACTION="doctor" ;;
    --target)
      shift
      TARGET="$1"
      ;;
    -h|--help)
      cat <<'EOF'
Herdr Workbench One-Command Installer (macOS-first: Apple Silicon & Intel)

Usage:
  curl -fsSL https://raw.githubusercontent.com/chiyan171/herdr-workbench/main/install.sh | bash -s -- [options]
  bash install.sh [options]

Options:
  --install-deps     Install Homebrew runtime dependencies (node, ripgrep, poppler, imagemagick, gh, glab, terminal-browser, libreoffice, hopback, and google-chrome when no Chromium browser is installed)
  --apply-ui-preset  Opt-in to apply the workbench light-theme/zoom UI preset to settings.json (default: preserve user settings)
  --agent-guide      Opt-in to add a skill for Claude Code, Codex and OpenCode (helpers, showing pages, schedules) and two hc roles to your home; files of yours with the same name stay (default: off; Power Tools Settings turns it on and off)
  --dry-run          Validate source & print planned actions without modifying target
  --skip-tests       Skip running the property & contract test suites after install
  --doctor           Run environment & capability health check (scripts/doctor.mjs)
  --rollback         Atomically restore the previous pre-install generation
  --uninstall        Remove workbench mods/layout and restore pre-install settings/keys (preserves personal data/)
  --target <dir>     Target Herdr config dir (default: ${HERDR_APP_HOME:-$HOME/.config/herdr-app})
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
LOCK_HELD=0
NODE_BIN=""
INSTALL_LIB=""
cleanup_on_exit() {
  if [ "$LOCK_HELD" -eq 1 ] && [ -n "$NODE_BIN" ] && [ -f "$INSTALL_LIB" ]; then
    "$NODE_BIN" "$INSTALL_LIB" release-lock --target "$TARGET" --lock-pid "$$" >/dev/null 2>&1 || true
  fi
  if [ -n "$CLEANUP_DIR" ]; then
    rm -rf "$CLEANUP_DIR"
  fi
}
trap cleanup_on_exit EXIT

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
INSTALL_LIB="$SOURCE_ROOT/scripts/install-lib.mjs"
DOCTOR_BIN="$SOURCE_ROOT/scripts/doctor.mjs"

if [ ! -d "$OVERLAY_DIR/mods" ] || [ ! -f "$OVERLAY_DIR/layouts/herdr-powertools.json" ]; then
  echo "ERROR: overlay/ not found in $SOURCE_ROOT" >&2
  exit 1
fi

find_bin() {
  local name="$1"
  local found=""
  found="$(command -v "$name" 2>/dev/null || true)"
  if [ -n "$found" ] && [ -x "$found" ]; then printf "%s" "$found"; return 0; fi
  for dir in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin" "$HOME/.volta/bin" "$HOME/.fnm/aliases/default/bin" "$HOME/.local/share/mise/shims" "$HOME/.asdf/shims" /Applications/LibreOffice.app/Contents/MacOS; do
    if [ -x "$dir/$name" ]; then printf "%s" "$dir/$name"; return 0; fi
  done
  if [ "$name" = "node" ]; then
    local nvm_node=""
    nvm_node="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$nvm_node" ] && [ -x "$nvm_node" ]; then printf "%s" "$nvm_node"; return 0; fi
  fi
  return 1
}

NODE_BIN="$(find_bin node || true)"

# HTML and Mermaid previews use the same browsers as findChrome() in overlay/mods/file-editor/html-daemon.mjs.
find_browser() {
  local dir name
  for dir in /Applications "$HOME/Applications"; do
    for name in "Google Chrome" "Chromium" "Brave Browser" "Microsoft Edge"; do
      if [ -x "$dir/$name.app/Contents/MacOS/$name" ]; then printf "%s" "$dir/$name.app"; return 0; fi
    done
  done
  for name in google-chrome chromium chromium-browser msedge; do
    find_bin "$name" && return 0
  done
  return 1
}

canonical_target_path() {
  local p="$1"
  if [ -d "$p" ]; then
    (cd "$p" 2>/dev/null && pwd -P) || printf '%s\n' "$p"
  else
    local d b
    d="$(dirname "$p")"
    b="$(basename "$p")"
    if [ -d "$d" ]; then
      printf '%s/%s\n' "$(cd "$d" 2>/dev/null && pwd -P)" "$b"
    else
      printf '%s\n' "$p"
    fi
  fi
}

# Ends the programs of $TARGET that run the code from before. The mod that needs one starts it again.
# pkill reads a pattern, and a folder may be called "Herdr (old)" or "herdr.app".
end_program() {
  pkill -f "$(printf '%s' "$TARGET/$1" | sed 's/[][\.*^$+?(){}|]/\\&/g')" 2>/dev/null || true
}

stop_programs() {
  local daemon plist
  for daemon in \
    "browser-annotator/annotator-daemon.mjs" \
    "docview/docview-daemon.mjs" \
    "file-editor/html-daemon.mjs" \
    "session-manager/session-daemon.mjs"; do
    end_program "mods/$daemon"
  done
  end_program "data/web-viewer/herdr-webview"
  end_program "data/docview/herdr-docrender"
  end_program "data/docview/herdr-loconvert"
  rm -f "$TARGET/data/docview/daemon.json" "$TARGET/data/web-viewer/daemon.json" "$TARGET/data/session-manager/daemon.json" "$TARGET/data/file-editor-preview/html-daemon.json"
  # It ends well when told to, so launchd leaves it off. Without the login item Herdr starts it again within a minute.
  end_program "mods/scheduler/scheduler-daemon.mjs"
  # One login item per user: leave it alone when it is another Herdr's. It names its program by the real path.
  plist="$HOME/Library/LaunchAgents/dev.herdr.workbench.scheduler.plist"
  if grep -qF -e "$TARGET/mods/scheduler/" -e "$(canonical_target_path "$TARGET")/mods/scheduler/" "$plist" 2>/dev/null; then
    if [ -f "$TARGET/mods/scheduler/scheduler-daemon.mjs" ]; then
      launchctl kickstart -k "gui/$(id -u)/dev.herdr.workbench.scheduler" >/dev/null 2>&1 || true
    else
      rm -f "$plist"
      launchctl bootout "gui/$(id -u)/dev.herdr.workbench.scheduler" >/dev/null 2>&1 || true
    fi
  fi
}

LOCKED_FOR_TARGET=0
if [ "${HERDR_LOCKED_EXEC:-0}" = "1" ]; then
  CUR_TARGET_CANON="$(canonical_target_path "$TARGET")"
  LOCKED_TARGET_CANON="${HERDR_LOCKED_TARGET:-}"
  if [ -z "$LOCKED_TARGET_CANON" ] || [ "$CUR_TARGET_CANON" = "$LOCKED_TARGET_CANON" ] || [ "$TARGET" = "$LOCKED_TARGET_CANON" ]; then
    LOCKED_FOR_TARGET=1
  fi
fi

if [ "$ACTION" = "doctor" ]; then
  if [ -z "$NODE_BIN" ]; then
    echo "ERROR: node is required to run doctor.mjs (install Node >= 22.5 via 'brew install node')." >&2
    exit 1
  fi
  exec "$NODE_BIN" "$DOCTOR_BIN" --target "$TARGET"
fi

if [ "$ACTION" = "rollback" ]; then
  if [ -z "$NODE_BIN" ]; then
    echo "ERROR: node is required for --rollback." >&2
    exit 1
  fi
  if [ "$LOCKED_FOR_TARGET" -ne 1 ]; then
    "$NODE_BIN" "$INSTALL_LIB" run-locked --target "$TARGET" -- bash "$SOURCE_ROOT/install.sh" ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}
    exit $?
  fi
  LOCK_OWNER_PID="${HERDR_LOCK_OWNER_PID:-$$}"
  echo "==> Rolling back latest generation in $TARGET ..."
  "$NODE_BIN" "$INSTALL_LIB" rollback --target "$TARGET" --lock-pid "$LOCK_OWNER_PID"
  stop_programs
  exit 0
fi

if [ "$ACTION" = "uninstall" ]; then
  if [ -z "$NODE_BIN" ]; then
    echo "ERROR: node is required for --uninstall." >&2
    exit 1
  fi
  if [ "$LOCKED_FOR_TARGET" -ne 1 ]; then
    "$NODE_BIN" "$INSTALL_LIB" run-locked --target "$TARGET" -- bash "$SOURCE_ROOT/install.sh" ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}
    exit $?
  fi
  LOCK_OWNER_PID="${HERDR_LOCK_OWNER_PID:-$$}"
  echo "==> Uninstalling Herdr Workbench from $TARGET (preserving personal data/; scheduled tasks stay there and no longer run) ..."
  "$NODE_BIN" "$INSTALL_LIB" uninstall --target "$TARGET" --overlay "$OVERLAY_DIR" --lock-pid "$LOCK_OWNER_PID"
  stop_programs
  "$NODE_BIN" "$OVERLAY_DIR/mods/powertools-settings/agent-guide.mjs" off "$TARGET"
  exit 0
fi

echo "==> Target Herdr home: $TARGET"

BREW_BIN="$(find_bin brew || true)"
if [ "$LOCKED_FOR_TARGET" -ne 1 ]; then
  NEEDED=""
  BLOCKED=0
  if ! find_bin herdr-app >/dev/null; then
    NEEDED="$NEEDED
  - Herdr Desktop: https://herdr.dev/download/ (install it and open it once)"
  fi
  if [ "$INSTALL_DEPS" -eq 1 ] && [ -z "$BREW_BIN" ]; then
    NEEDED="$NEEDED
  - Homebrew: https://brew.sh"
    BLOCKED=1
  elif [ "$INSTALL_DEPS" -eq 0 ] && [ -z "$NODE_BIN" ]; then
    NEEDED="$NEEDED
  - Node.js >= 22.5: run this installer again with --install-deps, or see https://nodejs.org"
    BLOCKED=1
  fi
  if [ -n "$NEEDED" ]; then
    echo "==> Install these yourself:$NEEDED" >&2
  fi
  if [ "$BLOCKED" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
    echo "ERROR: Nothing was installed or changed. Run the same command again once they are in place." >&2
    exit 1
  fi
fi

if [ "$INSTALL_DEPS" -eq 1 ] && [ "$LOCKED_FOR_TARGET" -ne 1 ]; then
  BROWSER_BIN="$(find_browser || true)"
  echo "==> Installing Homebrew runtime dependencies..."
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[dry-run] brew install node ripgrep poppler imagemagick gh glab"
    echo "[dry-run] brew install --cask terminal-browser || true"
    echo "[dry-run] brew install --cask libreoffice || true"
    echo "[dry-run] brew install avgvi/tap/hopback || true"
    [ -n "$BROWSER_BIN" ] || echo "[dry-run] brew install --cask google-chrome || true"
  else
    # Under `curl | bash` this script is stdin, so brew must not read from it.
    "$BREW_BIN" install node ripgrep poppler imagemagick gh glab </dev/null
    "$BREW_BIN" install --cask terminal-browser </dev/null || true
    "$BREW_BIN" install --cask libreoffice </dev/null || true
    "$BREW_BIN" install avgvi/tap/hopback </dev/null || true
    [ -n "$BROWSER_BIN" ] || "$BREW_BIN" install --cask google-chrome </dev/null || true
    NODE_BIN="$(find_bin node || true)"
  fi
fi

TB_BIN="$(find_bin terminal-browser || true)"

echo "==> Checking runtime tools:"
for bin in node rg terminal-browser pdftoppm soffice sips gh glab herdr-app hc hb; do
  if p="$(find_bin "$bin" 2>/dev/null)"; then
    echo "  [OK] $bin -> $p"
  else
    echo "  [MISSING] $bin (pass --install-deps on a fresh macOS setup)"
  fi
done
if p="$(find_browser)"; then
  echo "  [OK] browser -> $p"
else
  echo "  [MISSING] browser for HTML and Mermaid previews: Chrome, Chromium, Brave or Edge (pass --install-deps)"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  MOD_COUNT="$(find "$OVERLAY_DIR/mods" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')"
  FILE_COUNT="$(find "$OVERLAY_DIR" -type f | wc -l | tr -d ' ')"
  echo "[dry-run] Would snapshot existing configs to $TARGET/data/herdr-recovery/generations/<ts>/"
  echo "[dry-run] Would install $MOD_COUNT mods + layout ($FILE_COUNT files) and non-destructively merge settings.json & keys.json into $TARGET"
  if [ "$AGENT_GUIDE" = "on" ]; then
    echo "[dry-run] Would add ~/.claude/skills/herdr-workbench, ~/.agents/skills/herdr-workbench and the hc roles reviewer and implementer, unless they exist"
  fi
  if [ -n "$TB_BIN" ]; then
    echo "[dry-run] terminal-browser detected ($TB_BIN) -> default Web/HTML mode: builtin"
  else
    echo "[dry-run] terminal-browser not found -> default Web/HTML mode: external (system default browser)"
  fi
  exit 0
fi

mkdir -p "$TARGET/mods" "$TARGET/layouts" "$TARGET/data/herdr-recovery"

if [ -z "$NODE_BIN" ] || [ ! -f "$INSTALL_LIB" ]; then
  echo "Error: Node.js (>=20) and scripts/install-lib.mjs are required for transactional install/recovery." >&2
  exit 1
fi

if [ "$LOCKED_FOR_TARGET" -ne 1 ]; then
  "$NODE_BIN" "$INSTALL_LIB" run-locked --target "$TARGET" -- bash "$SOURCE_ROOT/install.sh" ${ORIG_ARGS[@]+"${ORIG_ARGS[@]}"}
  exit $?
fi
LOCK_OWNER_PID="${HERDR_LOCK_OWNER_PID:-$$}"

SNAP_JSON="$("$NODE_BIN" "$INSTALL_LIB" snapshot --target "$TARGET" --overlay "$OVERLAY_DIR" --lock-pid "$LOCK_OWNER_PID" --begin-install-tx)"
SNAP_GEN_ID="$("$NODE_BIN" -e 'console.log(JSON.parse(process.argv[1]).id || "")' "$SNAP_JSON")"
echo "==> Generation snapshot saved: $SNAP_JSON"

# Sync mods and layouts without blindly overwriting user's settings.json or keys.json
rsync -rc --exclude=".DS_Store" --exclude="settings.json" --exclude="keys.json" "$OVERLAY_DIR/" "$TARGET/"

MERGE_ARGS=(merge-config --target "$TARGET" --overlay "$OVERLAY_DIR")
[ "$APPLY_UI_PRESET" -eq 1 ] && MERGE_ARGS+=(--apply-ui-preset)
[ -n "$TB_BIN" ] && MERGE_ARGS+=(--has-terminal-browser)
MERGE_OUT="$("$NODE_BIN" "$INSTALL_LIB" "${MERGE_ARGS[@]}")"
echo "==> Config merge: $MERGE_OUT"

RT_ARGS=(write-runtime --target "$TARGET" --node-bin "$NODE_BIN")
[ -n "$TB_BIN" ] && RT_ARGS+=(--tb-bin "$TB_BIN")
"$NODE_BIN" "$INSTALL_LIB" "${RT_ARGS[@]}" >/dev/null

if [ -n "$TB_BIN" ]; then
  echo "==> terminal-browser ready ($TB_BIN): built-in Web/HTML preview enabled (unless customized)."
else
  echo "==> terminal-browser not installed: defaulting Web/HTML preview to system external browser."
  echo "    (Install later anytime via: brew install --cask terminal-browser)"
fi

for script in \
  "$TARGET/mods/session-manager/session-index.mjs" \
  "$TARGET/mods/session-manager/session-suspend.mjs" \
  "$TARGET/mods/session-manager/session-restart.mjs" \
  "$TARGET/mods/session-manager/session-daemon.mjs" \
  "$TARGET/mods/session-manager/space-sessions.mjs" \
  "$TARGET/mods/prompt-manager/store.mjs" \
  "$TARGET/mods/scheduler/scheduler-daemon.mjs" \
  "$TARGET/mods/scheduler/sched-cli.mjs" \
  "$TARGET/mods/browser-annotator/annotator-daemon.mjs" \
  "$TARGET/mods/docview/docview-daemon.mjs" \
  "$TARGET/mods/file-explorer/doc-index.mjs" \
  "$TARGET/mods/file-editor/html-daemon.mjs"; do
  [ -f "$script" ] && chmod +x "$script"
done

rm -f "$TARGET/layout.error"

if [ "$(uname -s)" = "Darwin" ] && [ -f "$TARGET/mods/web-viewer/native/herdr-webview.swift" ]; then
  WV_SRC="$TARGET/mods/web-viewer/native/herdr-webview.swift"
  WV_BIN="$TARGET/data/web-viewer/herdr-webview"
  SWIFTC_BIN="$(command -v swiftc 2>/dev/null || echo /usr/bin/swiftc)"
  if [ -x "$SWIFTC_BIN" ]; then
    mkdir -p "$TARGET/data/web-viewer"
    if [ ! -x "$WV_BIN" ] || [ "$WV_SRC" -nt "$WV_BIN" ]; then
      echo "==> Building native macOS WKWebView host ($WV_BIN)..."
      WV_TMP="$WV_BIN.tmp.$$"
      if "$SWIFTC_BIN" -O "$WV_SRC" -o "$WV_TMP" -framework AppKit -framework WebKit -framework CoreGraphics -framework Security; then
        mv -f "$WV_TMP" "$WV_BIN"
        echo "==> Native WKWebView ready (120 FPS Metal GPU)."
      else
        rm -f "$WV_TMP"
        echo "==> Native WKWebView compile failed; falling back to terminal-browser / external browser."
      fi
    else
      echo "==> Native WKWebView up-to-date ($WV_BIN)."
    fi
  fi
fi

if [ "$(uname -s)" = "Darwin" ] && [ -f "$TARGET/mods/docview/native/herdr-docrender.swift" ]; then
  DR_SRC="$TARGET/mods/docview/native/herdr-docrender.swift"
  DR_BIN="$TARGET/data/docview/herdr-docrender"
  SWIFTC_BIN="$(command -v swiftc 2>/dev/null || echo /usr/bin/swiftc)"
  if [ -x "$SWIFTC_BIN" ]; then
    mkdir -p "$TARGET/data/docview"
    if [ ! -x "$DR_BIN" ] || [ "$DR_SRC" -nt "$DR_BIN" ]; then
      echo "==> Building native macOS DocView renderer ($DR_BIN)..."
      DR_TMP="$DR_BIN.tmp.$$"
      if "$SWIFTC_BIN" -O "$DR_SRC" -o "$DR_TMP" -framework CoreGraphics -framework ImageIO -framework UniformTypeIdentifiers -framework QuickLookThumbnailing; then
        mv -f "$DR_TMP" "$DR_BIN"
        echo "==> Native DocView renderer ready (CoreGraphics + QuickLook)."
      else
        rm -f "$DR_TMP"
        echo "==> Native DocView renderer compile failed; falling back to Poppler / sips."
      fi
    else
      echo "==> Native DocView renderer up-to-date ($DR_BIN)."
    fi
  fi
fi

if [ -f "$TARGET/mods/docview/native/herdr-loconvert.c" ]; then
  LOK_SRC="$TARGET/mods/docview/native/herdr-loconvert.c"
  LOK_BIN="$TARGET/data/docview/herdr-loconvert"
  CLANG_BIN="$(command -v clang 2>/dev/null || echo /usr/bin/clang)"
  if [ -x "$CLANG_BIN" ]; then
    mkdir -p "$TARGET/data/docview"
    if [ ! -x "$LOK_BIN" ] || [ "$LOK_SRC" -nt "$LOK_BIN" ]; then
      echo "==> Building persistent LibreOfficeKit converter ($LOK_BIN)..."
      LOK_TMP="$LOK_BIN.tmp.$$"
      if "$CLANG_BIN" -O2 "$LOK_SRC" -o "$LOK_TMP" -ldl; then
        mv -f "$LOK_TMP" "$LOK_BIN"
        echo "==> Persistent LibreOfficeKit converter ready (in-memory Office->PDF)."
      else
        rm -f "$LOK_TMP"
        echo "==> Persistent LibreOfficeKit converter compile failed; falling back to soffice pool."
      fi
    else
      echo "==> Persistent LibreOfficeKit converter up-to-date ($LOK_BIN)."
    fi
  fi
fi

"$NODE_BIN" "$INSTALL_LIB" commit-install --target "$TARGET" --gen-id "$SNAP_GEN_ID" --lock-pid "$LOCK_OWNER_PID" >/dev/null

if GUIDE_OUT="$("$NODE_BIN" "$TARGET/mods/powertools-settings/agent-guide.mjs" "$AGENT_GUIDE" "$TARGET" 2>&1)"; then
  [ "$AGENT_GUIDE" = "refresh" ] || echo "==> Guide for agents: $GUIDE_OUT"
else
  echo "==> The guide for agents was not updated: $GUIDE_OUT" >&2
fi

# Reconcile stale background daemons scoped strictly to $TARGET (never affects parallel test daemons)
if [ "$TARGET" = "$DEFAULT_TARGET" ] && [ "${HERDR_SKIP_CHECK:-0}" -ne 1 ]; then
  stop_programs
fi

if [ "${HERDR_SKIP_CHECK:-0}" -ne 1 ] && command -v herdr-app >/dev/null 2>&1; then
  echo "==> Running herdr-app check on all installed overlay mods..."
  for d in "$OVERLAY_DIR"/mods/*/; do
    m="$(basename "$d")"
    [ -d "$TARGET/mods/$m" ] && herdr-app check "$TARGET/mods/$m"
  done
  if [ "$TARGET" = "$DEFAULT_TARGET" ]; then
    echo "==> Current herdr-app status:"
    herdr-app status || true
  fi
fi

if [ "$SKIP_TESTS" -eq 0 ] && [ -n "$NODE_BIN" ]; then
  if [ -f "$SOURCE_ROOT/scripts/lint-invariants.mjs" ]; then
    echo "==> Running static invariant lint gate..."
    "$NODE_BIN" "$SOURCE_ROOT/scripts/lint-invariants.mjs"
  fi
  if [ -d "$TESTS_DIR" ]; then
    echo "==> Running property test suites..."
    (cd "$SOURCE_ROOT" && env -u HERDR_LOCKED_EXEC -u HERDR_LOCKED_TARGET -u HERDR_LOCK_OWNER_PID "$NODE_BIN" --test --test-concurrency=4 tests/*.property.test.mjs)
  fi
fi

if [ -n "$NODE_BIN" ] && [ -f "$DOCTOR_BIN" ]; then
  echo "==> Running capability doctor:"
  "$NODE_BIN" "$DOCTOR_BIN" --target "$TARGET" || true
fi

echo ""
echo "Herdr Workbench installed successfully."
echo "Herdr is locked to the 'herdr-powertools' (Power Tools) layout."
echo "Rollback anytime: bash install.sh --rollback | Health check: bash install.sh --doctor"
