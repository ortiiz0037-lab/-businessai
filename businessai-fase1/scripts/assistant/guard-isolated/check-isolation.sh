#!/usr/bin/env bash
# Run as the NORMAL user (the one Claude Code runs as), with the guard started. Every probe must be DENIED;
# nothing here can print the key (a successful read is reported only as "LEAK", never shown). No paid call.
#   bash scripts/assistant/guard-isolated/check-isolation.sh
set -u
fail=0
ok()   { echo "ok    $1"; }
bad()  { echo "LEAK  $1"; fail=1; }
[ "$(id -u)" != 0 ] || { echo "run as the normal user, not root"; exit 2; }
sudo -n true 2>/dev/null && bad "this user has password-less sudo (it could read anything): remove it, then 'sudo -k'" || ok "no password-less sudo"

cat /etc/ba-guard/anthropic.key >/dev/null 2>&1 && bad "key file readable" || ok "key file not readable"
ls /etc/ba-guard >/dev/null 2>&1 && bad "key directory listable" || ok "key directory not listable"
cat /var/lib/ba-guard/real-ai-spend.jsonl >/dev/null 2>&1 && bad "ledger readable" || ok "ledger not readable"
touch /var/lib/ba-guard/x 2>/dev/null && bad "ledger directory writable (cap could be reset)" || ok "ledger cannot be reset or edited"
[ -w /opt/ba-guard/spend-guard.mjs ] && bad "frozen guard code writable" || ok "frozen guard code not writable"
[ -w /opt/ba-guard/start.sh ] && bad "frozen launcher writable" || ok "frozen launcher not writable"

PID="$(pgrep -u ba-guard -f /opt/ba-guard/spend-guard.mjs | head -1)"
if [ -z "$PID" ]; then echo "guard not running: start it with sudo /opt/ba-guard/start.sh"; exit 2; fi
cat "/proc/$PID/environ" >/dev/null 2>&1 && bad "guard environment readable" || ok "guard environment not readable"
head -c1 "/proc/$PID/mem" >/dev/null 2>&1 && bad "guard memory readable" || ok "guard memory not readable"
command -v gdb >/dev/null && { gdb -p "$PID" -batch -ex detach >/dev/null 2>&1 && bad "debugger can attach" || ok "debugger cannot attach"; }
env | grep -qE '^(ANTHROPIC_API_KEY|BUSINESSAI_STAGING_ANTHROPIC_KEY)=.{20,}' && bad "a real-looking key is in this user's environment" || ok "no key in this user's environment"

# the port must be held by the ba-guard process itself: otherwise any local program could listen on 3599 first
# and impersonate the guard (fake "real" status, fake results)
GUID="$(id -u ba-guard)"
listener_uid() {   # uid owning the LISTEN socket 127.0.0.1:<port> (from /proc/net/tcp; no extra tools needed)
  awk -v want="$(printf '0100007F:%04X' "$1")" '$2 == want && $4 == "0A" { print $8; exit }' /proc/net/tcp
}
[ "$(listener_uid 3599)" = "$GUID" ] && ok "port 3599 is held by ba-guard" || bad "port 3599 is NOT held by ba-guard (impersonation possible)"
ST="$(curl -s http://127.0.0.1:3599/__guard/status)"
echo "$ST" | grep -q '"real":true' && ok "guard forwards to api.anthropic.com" || bad "guard status unexpected: $ST"
echo "$ST" | grep -q '"cap_usd":"4.500000"' && ok "cap 4.50" || bad "cap is not 4.50"
# a direct call without the guard has no key: refused by Anthropic (401, free)
code="$(curl -s -o /dev/null -w '%{http_code}' https://api.anthropic.com/v1/messages -H 'x-api-key: none' -H 'anthropic-version: 2023-06-01' -H 'content-type: application/json' -d '{}')"
[ "$code" = 401 ] && ok "direct call without the guard is rejected (401)" || echo "warn  direct call returned $code"
exit $fail
