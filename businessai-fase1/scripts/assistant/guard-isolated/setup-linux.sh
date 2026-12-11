#!/usr/bin/env bash
# ISOLATED SPEND GUARD — one-time setup, run BY THE OWNER, on the OWNER'S computer (Linux), with sudo.
#
#   sudo bash scripts/assistant/guard-isolated/setup-linux.sh <normal-user>
#
# Result (nothing here prints, logs or transmits the key):
#   user  ba-guard        system user, no login shell, no sudo
#   /opt/ba-guard/        root:root 755 — FROZEN copy of spend-guard.mjs (the guard runs this copy, never the
#                         repository file, so nobody without root can change the code that holds the key)
#   /etc/ba-guard/        ba-guard 700 — anthropic.key (600), read only by the guard process
#   /var/lib/ba-guard/    ba-guard 700 — spend ledger (600): the cumulative US$ of the phase; the normal user
#                         can neither read the key nor reset or edit the ledger
# The key is typed by the owner in this terminal (hidden input) — never in a chat, never in an env variable.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 2; }
NORMAL_USER="${1:?usage: sudo bash setup-linux.sh <normal-user that runs Claude Code>}"
id "$NORMAL_USER" >/dev/null
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/../spend-guard.mjs"

NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "node not found"; exit 2; }
NODE="$(readlink -f "$NODE")"
# the node binary and EVERY directory above it must be root-owned and not writable by group/others
# (e.g. not inside ~/.nvm): a writable file or ancestor would let its owner replace what the guard runs
p="$NODE"
while :; do
  if [ "$(stat -c %u "$p")" != 0 ] || [ $(( 0$(stat -c %a "$p") & 022 )) -ne 0 ]; then
    echo "REFUSED: $p is not root-only; install Node system-wide (root-owned) first"; exit 2
  fi
  [ "$p" = / ] && break
  p="$(dirname "$p")"
done
# pre-existing paths must not be symbolic links (they would redirect what root writes below)
for d in /opt/ba-guard /etc/ba-guard /var/lib/ba-guard /etc/ba-guard/anthropic.key /var/lib/ba-guard/real-ai-spend.jsonl; do
  [ -L "$d" ] && { echo "REFUSED: $d is a symbolic link"; exit 2; }
done

id ba-guard >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /var/lib/ba-guard --shell /usr/sbin/nologin ba-guard
install -d -o root -g root -m 755 /opt/ba-guard
install -o root -g root -m 644 "$SRC" /opt/ba-guard/spend-guard.mjs
# the launcher is installed root-owned too: the owner runs /opt/ba-guard/start.sh with sudo, never a repository
# file (the normal user can edit the repository; a repository script run with sudo would run their code as root)
install -o root -g root -m 755 "$HERE/start.sh" /opt/ba-guard/start.sh
printf '%s\n' "$NODE" > /opt/ba-guard/node-path; chmod 644 /opt/ba-guard/node-path
install -d -o ba-guard -g ba-guard -m 700 /etc/ba-guard /var/lib/ba-guard

if [ ! -s /etc/ba-guard/anthropic.key ]; then
  echo "Paste the Anthropic key of the 'BusinessAI Staging' workspace (input hidden), then Enter:"
  IFS= read -rs KEY; echo
  [ -n "$KEY" ] || { echo "empty key"; exit 2; }
  rm -f /etc/ba-guard/anthropic.key
  ( umask 077; set -o noclobber; printf '%s\n' "$KEY" > /etc/ba-guard/anthropic.key )
  unset KEY
  chown ba-guard:ba-guard /etc/ba-guard/anthropic.key; chmod 600 /etc/ba-guard/anthropic.key
fi

# the ledger exists from the start and is APPEND-ONLY at the filesystem level where supported (chattr +a):
# not even the guard process can truncate or rewrite it; only root can remove the attribute
LEDGER=/var/lib/ba-guard/real-ai-spend.jsonl
[ -e "$LEDGER" ] || install -o ba-guard -g ba-guard -m 600 /dev/null "$LEDGER"
if chattr +a "$LEDGER" 2>/dev/null; then echo "ledger: append-only (chattr +a)"; else echo "ledger: chattr not supported here (permissions 600/700 still apply)"; fi

echo "frozen guard sha256:    $(sha256sum /opt/ba-guard/spend-guard.mjs | cut -d' ' -f1)"
echo "frozen launcher sha256: $(sha256sum /opt/ba-guard/start.sh | cut -d' ' -f1)"
echo "compare both with the reviewed versions (sha256sum of the reviewed commit's files), not with the working copy"
echo "start the guard (owner, each session):  sudo /opt/ba-guard/start.sh"
