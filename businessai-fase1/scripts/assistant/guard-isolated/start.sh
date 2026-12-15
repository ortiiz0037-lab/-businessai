#!/usr/bin/env bash
# Starts the FROZEN guard as the ba-guard user with an EMPTY environment (env -i): the only secret it gets is
# the key file it reads itself. Run by the owner with sudo; the cap is fixed here (4.50; the code refuses > 5).
#   sudo /opt/ba-guard/start.sh        (the root-owned copy installed by setup-linux.sh — never the repository file)
#
# Nothing from the caller's environment passes through: an HTTPS proxy or an extra CA file chosen by an
# unprivileged user would let them intercept the key (a CA they control + a proxy they run). This launcher is
# meant for a machine with direct HTTPS access to api.anthropic.com.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 2; }
[ "$(readlink -f "$0")" = /opt/ba-guard/start.sh ] || { echo "run the installed copy: sudo /opt/ba-guard/start.sh"; exit 2; }

# every file and directory the guard runs from must be root-owned and not writable by group/others,
# all the way up to / (a writable ancestor would let its owner swap the file)
root_only() {
  local p="$1"
  while :; do
    [ -L "$p" ] && { echo "REFUSED: $p is a symbolic link"; exit 2; }
    [ "$(stat -c %u "$p")" = 0 ] || { echo "REFUSED: $p is not owned by root"; exit 2; }
    [ $(( 0$(stat -c %a "$p") & 022 )) -eq 0 ] || { echo "REFUSED: $p is writable by group/others"; exit 2; }
    [ "$p" = / ] && break
    p="$(dirname "$p")"
  done
}
root_only /opt/ba-guard/spend-guard.mjs
root_only /opt/ba-guard/node-path
NODE="$(cat /opt/ba-guard/node-path)"
root_only "$NODE"

exec sudo -u ba-guard env -i PATH=/usr/bin:/bin HOME=/var/lib/ba-guard \
  BA_SPEND_ISOLATED=1 BA_SPEND_CAP_USD=4.50 BA_SPEND_PORT=3599 \
  "$NODE" /opt/ba-guard/spend-guard.mjs
