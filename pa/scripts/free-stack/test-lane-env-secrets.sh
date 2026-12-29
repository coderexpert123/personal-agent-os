#!/usr/bin/env bash
# test-lane-env-secrets.sh -- a free-stack helper must not inherit the assistant's saved passwords.
# Runs a brief through each runner with a stub opencode that records which names reached it.
# Usage: bash pa/scripts/free-stack/test-lane-env-secrets.sh [<free-stack dir>]
#   Pass another checkout's free-stack dir to prove the cases FAIL without the rule.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; DIR="$(cd "${1:-$HERE}" && pwd)"; ROOT="$(cd "$DIR/../../.." && pwd)"
fails=0; TMP="$(mktemp -d /tmp/lane-env.XXXXXX)"; trap 'rm -rf "$TMP"' EXIT
check() { if [ "$2" = "$3" ]; then echo "ok   - $1"; else echo "FAIL - $1 (want '$3', got '$2')"; fails=$((fails + 1)); fi; }
mkdir -p "$TMP/bin"
cat > "$TMP/bin/opencode" <<'EOF'
#!/usr/bin/env bash
msg="${*: -1}"
if [ "$msg" = "Reply with exactly: PROBE_OK" ]; then env | sed 's/=.*//' > "$SEEN.probe"; echo PROBE_OK; exit 0; fi
env | sed 's/=.*//' > "$SEEN.run"
echo "VERDICT: PASS"
EOF
chmod +x "$TMP/bin/opencode"
printf 'VERIFIERS="opencode:opencode/stub-free"\nBUILDERS="opencode:opencode/stub-free"\n' > "$TMP/chains.sh"
DROP="COROS_PASSWORD CREDIT_CARD_PASSWORDS PA_BACKUP_PASSPHRASE GROQ_API_KEY STRAVA_REFRESH_TOKEN GEMINI_OAUTH_CLIENT_SECRET CLAUDE_CODE_MESSAGING_TOKEN"
KEEP="ZHIPU_API_KEY TAVILY_API_KEY CLAUDE_CODE_MAX_OUTPUT_TOKENS PA_BRIEFS_DIR PA_FREE_STACK_LANE PA_HOME"
for lane in lane.sh lane-v2.sh; do
  C="$TMP/$lane"; mkdir -p "$C/briefs" "$C/home" "$C/logs"
  echo "Do the stub work." > "$C/briefs/envb.md"; echo envb > "$C/queue"
  (
    for n in $DROP ZHIPU_API_KEY TAVILY_API_KEY CLAUDE_CODE_MAX_OUTPUT_TOKENS PA_BRIEFS_DIR; do export "$n=fake"; done
    export PATH="$TMP/bin:$(dirname "$(command -v node)"):/bin:/usr/bin" SEEN="$C/seen" PA_REPO_ROOT="$ROOT" PA_HOME="$C/home" \
      LANE_LOG_DIR="$C/logs" LANE_QUEUE_LOCK_DIR="$C/home" BRIEFS_DIR="$C/briefs" LANE_CHAINS="$TMP/chains.sh"
    unset LANE_PICK
    bash "$DIR/$lane" "$C/queue"
  ) > "$C/out.log" 2>&1
  for phase in probe run; do
    [ -s "$C/seen.$phase" ] || { echo "FAIL - $lane $phase: the helper never ran"; fails=$((fails + 1)); tail -5 "$C/out.log" "$C/logs/lane.status"; continue; }
    left=""; for n in $DROP; do grep -qx "$n" "$C/seen.$phase" && left="$left $n"; done
    check "$lane $phase: no saved password reaches the helper" "$left" ""
    lost=""; for n in $KEEP; do grep -qx "$n" "$C/seen.$phase" || lost="$lost $n"; done
    check "$lane $phase: settings and wrapper keys stay" "$lost" ""
  done
done
want="$(sed -nE 's/^export const CREDENTIAL_NAME_RE = \/(.*)\/i;/\1/p' "$ROOT/pa/src/worker-exec.ts")"
check "same name rule as worker-exec.ts" "$(sed -nE "s/^LANE_CREDENTIAL_RE='(.*)'/\1/p" "$DIR/lane-run.sh")" "$want"
[ "$fails" -eq 0 ] && echo "ALL PASS" || echo "$fails FAILED"
exit "$((fails > 0))"
