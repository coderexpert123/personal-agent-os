#!/usr/bin/env bash
# test-lane-oc-quota-stop.sh -- a spent OpenCode free model is skipped in seconds (2026-12-22).
#
# Incident: `opencode run` (1.18) retries "Free usage limit reached" out of sight and never
# exits. The lane saw an empty log until the 420 s probe cap, benched the model for the plain
# failure's 30 min (not the quota class's 4 h) and probed it again every half hour: five spent
# free models meant over half an hour of silence per brief before a working helper got the work.
#
# Runs the REAL lane scripts (lane-v2.sh and lane.sh by default) with a stub `opencode` first on
# PATH, a temp PA_HOME, temp queue/log/verdict dirs, no model. The stub's `run --help` advertises
# --print-logs; given it, a run writes OpenCode's ERROR line for the refusal to stderr, then beats
# a heartbeat until stopped (without it, it only beats: the old silent hang).
#   (i)   the probe's arguments carry `--print-logs --log-level ERROR`
#   (ii)  the probe is skipped as failed/rate-limited within 30 s (its cap is 420 s)
#   (iii) the stub's heartbeat stops within 15 s after that (the helper really ended)
#   (iv)  lane.sh benches the model with the 4 h quota class (verdict until - checked >= 14000 s)
#   (v)   a stub whose `run --help` lacks --print-logs gets no such flags (older CLIs unchanged)
#
# Usage: bash pa/scripts/free-stack/test-lane-oc-quota-stop.sh   (~2 min)
#   LANE_LIST="<lane1> <lane2>" runs other lane files (can-fail proof: the pre-fix copies of both
#   scripts FAIL (i)-(iv)).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
REPO="$(cygpath -m "$REPO" 2>/dev/null || printf '%s' "$REPO")"
LANE_LIST="${LANE_LIST:-$HERE/lane-v2.sh $HERE/lane.sh}"
BASE="$REPO/scratch/lane-ocquota-test-$$-$(date +%s)"
mkdir -p "$BASE/bin" || exit 1
FAILS=0; CASE=""; D=""; HB=""; LPID=""; LWIN=""
cleanup() {
  [ -n "$LWIN" ] && taskkill //F //T //PID "$LWIN" >/dev/null 2>&1
  [ -n "$LPID" ] && kill -KILL -- "-$LPID" 2>/dev/null
  rm -rf "$BASE" 2>/dev/null
}
trap cleanup EXIT
pass() { echo "  ok   $CASE $1"; }
fail() { echo "  FAIL $CASE $1"; FAILS=$((FAILS+1)); }

cat > "$BASE/bin/opencode" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = run ] && [ "${2:-}" = --help ]; then
  if [ -n "${STUB_NO_PRINTLOGS:-}" ]; then echo "stub opencode run [--auto] [message]"; else echo "stub opencode run [--auto] [--print-logs] [--log-level] [message]"; fi
  exit 0
fi
printf '%s\n' "$*" >> "${STUB_RECORD:?}"
last="${*: -1}"
if [ -n "${STUB_QUICK:-}" ]; then
  if [ "$last" = "Reply with exactly: PROBE_OK" ]; then echo PROBE_OK; else echo "VERDICT: PASS"; fi
  exit 0
fi
case " $* " in
  *" --print-logs "*) echo 'timestamp=2026-12-22T15:37:01.773Z level=ERROR run=stub message="stream error" providerID=opencode modelID=stub agent=build error.error="AI_APICallError: Free usage limit reached. Free models work in OpenCode; subscribe to OpenCode Go to keep going"' >&2;;
esac
( while :; do echo tick >> "${STUB_HEARTBEAT:?}"; sleep 1; done ) &
hb=$!
trap 'kill "$hb" 2>/dev/null' EXIT TERM INT HUP
wait "$hb"
STUB
chmod +x "$BASE/bin/opencode"
BIN_U="$(cygpath -u "$BASE/bin" 2>/dev/null || printf '%s' "$BASE/bin")"

setup() { # $1 = lane path, $2 = case label
  CASE="$(basename "$1" .sh)-$2"
  D="$BASE/$CASE"; mkdir -p "$D/briefs" "$D/pahome" "$D/logs" "$D/qlock" "$D/filelocks" "$D/verdicts"
  printf '# B1\n\nFixture brief: do nothing.\n' > "$D/briefs/B1.md"
  printf 'BUILDERS="opencode:stub/model-1"\nVERIFIERS="opencode:stub/model-1"\n' > "$D/chains.sh"
  printf 'B1\n' > "$D/queue.txt"
  : > "$D/args.txt"; : > "$D/heartbeat.txt"; : > "$D/logs/lane.status"
  HB="$D/heartbeat.txt"
}

launch() { # $1 = lane path; leads its own process group (set -m)
  set -m
  env -u LANE_PICK -u LANE_RESUME -u LANE_CONVERSATION_ID -u PA_MODEL_CONCURRENCY -u LANE_TASK_ID -u OPENCODE_DB \
    PATH="$BIN_U:$PATH" PA_REPO_ROOT="$REPO" PA_HOME="$D/pahome" BRIEFS_DIR="$D/briefs" \
    LANE_LOG_DIR="$D/logs" LANE_CHAINS="$D/chains.sh" LANE_QUEUE_LOCK_DIR="$D/qlock" \
    LANE_FILELOCK_DIR="$D/filelocks" PA_MODEL_VERDICT_DIR="$D/verdicts" LANE_REGISTER=0 \
    STUB_RECORD="$D/args.txt" STUB_HEARTBEAT="$HB" \
    ${STUB_NO_PRINTLOGS:+STUB_NO_PRINTLOGS=1} ${STUB_QUICK:+STUB_QUICK=1} \
    bash "$1" "$D/queue.txt" </dev/null >"$D/lane.out" 2>&1 &
  LPID=$!
  set +m
  LWIN="$(cat "/proc/$LPID/winpid" 2>/dev/null | tr -d ' \r\n')"
}

hb_stable_within() { # $1 = seconds; true once the heartbeat file stopped growing for 3 s
  local deadline=$(( $(date +%s) + $1 )) cur last stable=0
  last=$(wc -c < "$HB" 2>/dev/null || echo 0)
  while [ "$(date +%s)" -lt "$deadline" ]; do
    sleep 1
    cur=$(wc -c < "$HB" 2>/dev/null || echo 0)
    if [ "$cur" = "$last" ]; then stable=$((stable+1)); [ $stable -ge 3 ] && return 0
    else stable=0; last=$cur; fi
  done
  return 1
}

stop_case() { # ends what this case started; never touches a process this test did not start
  if [ -n "$LWIN" ]; then taskkill //F //T //PID "$LWIN" >/dev/null 2>&1
  elif [ -n "$LPID" ]; then { kill -TERM -- "-$LPID"; sleep 1; kill -KILL -- "-$LPID"; wait "$LPID"; } 2>/dev/null; fi
  LWIN=""; LPID=""
}

case_quota() { # $1 = lane
  setup "$1" quota; STUB_NO_PRINTLOGS=""; STUB_QUICK=""
  local t0 waited=0 skipline=""
  t0=$(date +%s); launch "$1"
  while [ $waited -lt 60 ]; do
    skipline="$(grep -E 'SKIP B1 \(opencode stub/model-1\) .*probe failed/rate-limited' "$D/logs/lane.status" 2>/dev/null | head -n 1)"
    [ -n "$skipline" ] && break
    sleep 1; waited=$(( $(date +%s) - t0 ))
  done
  local first; first="$(head -n 1 "$D/args.txt" 2>/dev/null)"
  case "$first" in
    *"--print-logs --log-level ERROR"*) pass "the probe's arguments carry --print-logs --log-level ERROR";;
    *) fail "the probe's arguments carry --print-logs --log-level ERROR (got: $(printf '%s' "$first" | cut -c1-100))";;
  esac
  if [ -n "$skipline" ] && [ "$waited" -le 30 ]; then pass "the spent model's probe is skipped within 30 s (took ${waited} s)"
  else fail "the spent model's probe is skipped within 30 s (waited ${waited} s; status: $(tail -n 1 "$D/logs/lane.status" 2>/dev/null | cut -c1-120))"; fi
  if hb_stable_within 15; then pass "the stub's heartbeat stops within 15 s (the helper really ended)"
  else fail "the stub's heartbeat stops within 15 s (the helper really ended)"; fi
  case "$(basename "$1")" in
    lane.sh)
      local vf="$D/verdicts/opencode-stub_model-1.json" st u c
      st="$(grep -o '"state":"[a-z]*"' "$vf" 2>/dev/null | head -n 1)"
      u="$(grep -o '"until":[0-9]*' "$vf" 2>/dev/null | head -n 1 | tr -cd '0-9')"
      c="$(grep -o '"checked":[0-9]*' "$vf" 2>/dev/null | head -n 1 | tr -cd '0-9')"
      if [ "$st" = '"state":"dead"' ] && [ -n "$u" ] && [ -n "$c" ] && [ $(( u - c )) -ge 14000 ]; then
        pass "the model is benched with the 4 h quota class"
      else
        fail "the model is benched with the 4 h quota class (verdict: $(cut -c1-160 "$vf" 2>/dev/null))"
      fi;;
  esac
  stop_case
}

case_noflags() { # $1 = lane; an opencode without --print-logs keeps the old arguments
  setup "$1" noflags; STUB_NO_PRINTLOGS=1; STUB_QUICK=1; launch "$1"
  local waited=0
  while [ "$(wc -l < "$D/args.txt" 2>/dev/null | tr -d ' ')" -lt 2 ] && [ $waited -lt 60 ]; do sleep 1; waited=$((waited+1)); done
  if [ "$(wc -l < "$D/args.txt" | tr -d ' ')" -ge 2 ] && ! grep -q -- '--print-logs' "$D/args.txt"; then
    pass "a stub without --print-logs gets no error-log flags (probe and brief run)"
  else
    fail "a stub without --print-logs gets no error-log flags (runs: $(wc -l < "$D/args.txt" | tr -d ' '); $(head -n 1 "$D/args.txt" | cut -c1-100))"
  fi
  STUB_NO_PRINTLOGS=""; STUB_QUICK=""
  stop_case
}

for LANE in $LANE_LIST; do
  [ -f "$LANE" ] || { echo "FAIL: no lane at $LANE"; FAILS=$((FAILS+1)); continue; }
  echo "== $(basename "$LANE") =="
  case_quota "$LANE"
  case_noflags "$LANE"
done
if [ "$FAILS" = 0 ]; then echo "ALL PASS"; exit 0; fi
echo "$FAILS FAILED"; exit 1
