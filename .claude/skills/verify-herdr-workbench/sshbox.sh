#!/bin/bash
# A test "SSH machine": sshd on 127.0.0.1 with its own key, home and core, so neither ~/.ssh nor the real home is touched.
# Usage: sshbox.sh up | add | cut | restore | run <command> | down     (add needs a window opened with verify.mjs)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
B="${WBV_BOX:-$HOME/.cache/wb-verify/box}"; PORT="${WBV_BOX_PORT:-2222}"
SSH=(/usr/bin/ssh -F "$B/ssh_config" box)
listen() { /usr/sbin/sshd -f "$B/sshd_config" -E "$B/sshd.log"; }
# Everything of ours carries the box folder in its command line; never match by name.
pids() { /bin/ps -axo pid=,command= | /usr/bin/grep -F "$B/" | /usr/bin/grep -vF -e grep -e sshbox.sh | /usr/bin/awk '{print $1}' || true; }
# sshd's child for an open connection does not carry the folder, so it is found through its parent.
cut_now() {
  local main; main="$(cat "$B/sshd.pid" 2>/dev/null || true)"; [ -n "$main" ] || return 0
  local kids; kids="$(/usr/bin/pgrep -P "$main" || true)"
  kill "$main" 2>/dev/null || true
  for k in $kids; do /usr/bin/pkill -P "$k" 2>/dev/null || true; kill "$k" 2>/dev/null || true; done
  rm -f "$B/sshd.pid"
}
case "${1:-}" in
  up)
    [ ! -e "$B" ] || { echo "$B exists: run down first" >&2; exit 1; }
    mkdir -p "$B/home/remote-demo/中文目录" "$B/bin" "$B/s"; chmod 700 "$B"
    ssh-keygen -q -t ed25519 -N '' -C wbv -f "$B/id"; ssh-keygen -q -t ed25519 -N '' -C wbv -f "$B/hostkey"; cp "$B/id.pub" "$B/authorized_keys"
    for n in hc herdr-core node; do ln -s "$(/usr/bin/which $n)" "$B/bin/$n"; done
    /usr/bin/clang "$HERE/stub-agent.c" -o "$B/bin/claude"
    cat > "$B/remote.sh" <<R
#!/bin/sh
exec /usr/bin/env -i HOME="$B/home" USER="\$USER" LOGNAME="\$USER" SHELL=/bin/zsh LANG=en_US.UTF-8 TERM="\${TERM:-xterm-256color}" PATH="$B/bin:/usr/bin:/bin:/usr/sbin:/sbin" XDG_STATE_HOME="$B/s" XDG_CONFIG_HOME="$B/home/.config" XDG_DATA_HOME="$B/home/.local/share" XDG_CACHE_HOME="$B/home/.cache" /bin/sh -c "cd; \${SSH_ORIGINAL_COMMAND:-/bin/zsh -l}"
R
    chmod +x "$B/remote.sh"
    printf '%s\n' "Port $PORT" "ListenAddress 127.0.0.1" "HostKey $B/hostkey" "AuthorizedKeysFile $B/authorized_keys" "PasswordAuthentication no" "KbdInteractiveAuthentication no" "UsePAM no" "StrictModes no" "PidFile $B/sshd.pid" "ForceCommand $B/remote.sh" > "$B/sshd_config"
    printf '%s\n' "Host box" "  HostName 127.0.0.1" "  Port $PORT" "  User $(id -un)" "  IdentityFile $B/id" "  IdentitiesOnly yes" "  UserKnownHostsFile $B/known_hosts" "  StrictHostKeyChecking accept-new" "  BatchMode yes" > "$B/ssh_config"
    printf 'remote readme\n' > "$B/home/remote-demo/README.md"; printf '远端\n' > "$B/home/remote-demo/中文目录/说明 文件.md"
    git -C "$B/home/remote-demo" init -q -b main; git -C "$B/home/remote-demo" -c core.quotepath=off add .
    git -C "$B/home/remote-demo" -c user.name=Verify -c user.email=verify@example.invalid commit -qm seed
    listen; sleep 1; "${SSH[@]}" 'test "$HOME" = "'"$B"'/home" && herdr-core --version' && echo "folder: $B/home/remote-demo" ;;
  add) node "$HERE/verify.mjs" hc machine add --name box --via "/usr/bin/ssh -F $B/ssh_config box" ;;
  cut) cut_now ;;
  restore) listen ;;
  run) shift; "${SSH[@]}" "$@" ;;
  down)
    [ -f "$B/sshd_config" ] || { echo "nothing to stop"; exit 0; }
    "${SSH[@]}" 'hc server stop' >/dev/null 2>&1 || true
    cut_now; for p in $(pids); do kill "$p" 2>/dev/null || true; done; sleep 1
    left="$(pids)"; [ -z "$left" ] || { echo "still running: $left; $B is kept" >&2; exit 1; }
    rm -rf "$B"; echo stopped ;;
  *) echo "usage: sshbox.sh up | add | cut | restore | run <command> | down" >&2; exit 2 ;;
esac
