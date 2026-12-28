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
#   (i)   the probe's arguments carry `--print-logs --log-level <ERROR|error>`, in the case the
#         stub's help advertises; the stub rejects the other case with the real CLI's error text
#   (ii)  the probe is skipped as rate-limited within 30 s (its cap is 420 s)
#   (iii) the stub's heartbeat stops within 15 s after that (the helper really ended)
#   (iv)  lane.sh benches the model with the 4 h quota class (verdict until - checked >= 14000 s)
#   (v)   a stub whose `run --help` lacks --print-logs gets no such flags (older CLIs unchanged)
#   (vi)  help advertises uppercase but the run rejects it: one rerun without the flags, none after
#   (vii) why a helper did not deliver (2026-12-28): not running / not installed / rate-limited /
#         mixed counts, in lane.status and in the operator sentences, with no 30 s pacing
#
# Usage: bash pa/scripts/free-stack/test-lane-oc-quota-stop.sh   (~3 min)
#   LANE_LIST="<lane1> <lane2>" runs other lane files (can-fail proof: the pre-fix copies of both
#   scripts FAIL (i)-(iv)).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
REPO="$(cygpath -m "$REPO" 2>/dev/null || printf '%s' "$REPO")"
LANE_LIST="${LANE_LIST:-$HERE/lane-v2.sh $HERE/lane.sh}"
BASE="$REPO/scratch/lane-ocquota-test-$$-$(date +%s)"
mkdir -p "$BASE/bin" || exit 1
FAILS=0; TASK=""; TOOK=0; CASE=""; D=""; HB=""; LPID=""; LWIN=""
cleanup() {
  [ -n "$LWIN" ] && taskkill //F //T //PID "$LWIN" >/dev/null 2>&1
  [ -n "$LPID" ] && kill -KILL -- "-$LPID" 2>/dev/null
  rm -rf "$BASE" 2>/dev/null
}
trap cleanup EXIT
pass() { echo "  ok   $CASE $1"; }
fail() { echo "  FAIL $CASE $1"; FAILS=$((FAILS+1)); }

# POSIX: an installed `pa` may reset PATH (the Mac's ~/.local/bin/pa does), so under `pa hop` the
# fakes would be lost and the REAL CLIs reached. This shim runs the checkout's build, PATH untouched.
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) WIN=1;; *) WIN=0;; esac
if [ "$WIN" = 0 ]; then
  printf '#!/usr/bin/env bash\nexec node "%s/pa/dist/bin/pa.js" "$@"\n' "$REPO" > "$BASE/bin/pa"
  chmod +x "$BASE/bin/pa"
fi

cat > "$BASE/bin/opencode" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = run ] && [ "${2:-}" = --help ]; then
  echo "stub opencode run [--auto] [message]"
  if [ -z "${STUB_NO_PRINTLOGS:-}" ]; then
    echo "  --print-logs  print logs to stderr"
    if [ "${STUB_HELP:-upper}" = upper ]; then echo '  --log-level   log level [string] [choices: "DEBUG", "INFO", "WARN", "ERROR"]'
    else echo "  --log-level   one of all, trace, debug, info, warn, warning, error, fatal, none"; fi
  fi
  exit 0
fi
printf '%s\n' "$*" >> "${STUB_RECORD:?}"
level=""; prev=""
for a in "$@"; do [ "$prev" = --log-level ] && level="$a"; prev="$a"; done
if [ -n "$level" ]; then
  want=ERROR; [ "${STUB_ACCEPT:-${STUB_HELP:-upper}}" = lower ] && want=error
  if [ "$level" != "$want" ]; then
    echo "Invalid value for flag --log-level: \"$level\". Expected: \"all\" | \"trace\" | \"debug\" | \"info\" | \"warn\" | \"warning\" | \"error\" | \"fatal\" | \"none\"" >&2
    exit 1
  fi
fi
last="${*: -1}"
# A brief that WORKS, then fails while its output quotes the refusal: slow = over the refusal's time
# limit with a tiny log, big = at once but with a work-sized log.
if [ -n "${STUB_WORK:-}" ] && [ "$last" != "Reply with exactly: PROBE_OK" ]; then
  echo work >> "${STUB_HEARTBEAT:?}.work"
  if [ "$STUB_WORK" = slow ]; then sleep 4
  else i=0; while [ $i -lt 400 ]; do echo "tool output line $i ............................................"; i=$((i+1)); done; fi
  echo 'the source says: Invalid value for flag --log-level'
  exit 1
fi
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
    STUB_HELP="${STUB_HELP:-upper}" STUB_ACCEPT="${STUB_ACCEPT:-}" \
    LANE_TELEMETRY_SCRIPT="$BASE/fake_telemetry.py" FAKE_TEL_LOG="$D/tel.log" ${TASK:+LANE_TASK_ID=$TASK} \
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

case_quota() { # $1 = lane, $2 = upper|lower (the level case the stub advertises and accepts)
  setup "$1" "quota-$2"; STUB_NO_PRINTLOGS=""; STUB_QUICK=""; STUB_HELP="$2"
  local t0 waited=0 skipline="" lvl=ERROR; [ "$2" = lower ] && lvl=error
  t0=$(date +%s); launch "$1"
  while [ $waited -lt 60 ]; do
    skipline="$(grep -E 'SKIP B1 \(opencode stub/model-1\) .*probe rate-limited' "$D/logs/lane.status" 2>/dev/null | head -n 1)"
    [ -n "$skipline" ] && break
    sleep 1; waited=$(( $(date +%s) - t0 ))
  done
  local first; first="$(head -n 1 "$D/args.txt" 2>/dev/null)"
  case "$first" in
    *"--print-logs --log-level $lvl "*) pass "the probe's arguments carry --print-logs --log-level $lvl";;
    *) fail "the probe's arguments carry --print-logs --log-level $lvl (got: $(printf '%s' "$first" | cut -c1-100))";;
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

case_rejected() { # $1 = lane; the help says uppercase, the run takes only lowercase
  setup "$1" rejected; STUB_QUICK=1; STUB_HELP=upper; STUB_ACCEPT=lower; launch "$1"
  local waited=0
  while ! grep -qE ' (END   |ESCALATE )B1' "$D/logs/lane.status" 2>/dev/null && [ $waited -lt 60 ]; do sleep 1; waited=$((waited+1)); done
  local n flagged
  n="$(wc -l < "$D/args.txt" | tr -d ' ')"; flagged="$(grep -c -- '--log-level' "$D/args.txt")"
  if grep -qE ' END   B1' "$D/logs/lane.status" && [ "$n" = 3 ] && [ "$flagged" = 1 ] && head -n 1 "$D/args.txt" | grep -q -- '--log-level ERROR'; then
    pass "a rejected level is rerun once without the log flags and the brief ENDs with none"
  else
    fail "a rejected level is rerun once without the log flags and the brief ENDs with none (runs: $n, with flag: $flagged; status: $(tail -n 2 "$D/logs/lane.status" | cut -c1-160))"
  fi
  STUB_QUICK=""; STUB_ACCEPT=""
  stop_case
}

# --- (viii) no second run of a brief that worked; (ix) the file-lock wait does not kill the runner ---
case_worked() { # $1 = lane, $2 = slow|big; a brief that did work is never run a second time
  setup "$1" "worked-$2"; STUB_QUICK=1; STUB_HELP=upper
  export STUB_WORK="$2" LANE_OC_REJECT_SECS=2; [ "$2" = big ] && export LANE_OC_REJECT_SECS=60
  launch "$1"
  local waited=0 n
  while ! grep -qE ' (END   |ESCALATE )B1' "$D/logs/lane.status" 2>/dev/null && [ $waited -lt 60 ]; do sleep 1; waited=$((waited+1)); done
  n="$(wc -l < "$HB.work" 2>/dev/null | tr -d ' ')"
  if [ "${n:-0}" = 1 ]; then pass "a brief that worked and only quotes the refusal runs once"
  else fail "a brief that worked and only quotes the refusal runs once (ran ${n:-0} times)"; fi
  stop_case; unset STUB_WORK LANE_OC_REJECT_SECS; STUB_QUICK=""
}

case_filelock() { # $1 = lane; a brief whose declared file another lane holds waits, then runs
  setup "$1" filelock; STUB_QUICK=1; STUB_HELP=upper
  printf '# B1\n\nFILES: %s/held.txt\n' "$D" > "$D/briefs/B1.md"
  local key waited=0; key="$( . "$HERE/filelock.sh" >/dev/null 2>&1; FILELOCKDIR="$D/filelocks"; lockkey "$D/held.txt" )"
  mkdir -p "$D/filelocks/$key"; echo $$ > "$D/filelocks/$key/pid"; date +%s > "$D/filelocks/$key/ts"
  export FILELOCKWAIT=30; launch "$1"
  while ! grep -q ' FILELOCK B1' "$D/logs/lane.status" 2>/dev/null && [ $waited -lt 40 ]; do sleep 1; waited=$((waited+1)); done
  rm -rf "$D/filelocks/$key"; waited=0
  while ! grep -qE ' END   B1' "$D/logs/lane.status" 2>/dev/null && [ $waited -lt 45 ]; do sleep 1; waited=$((waited+1)); done
  if grep -qE ' END   B1' "$D/logs/lane.status" && ! grep -q 'unbound variable' "$D/lane.out"; then
    pass "a file held by another lane is waited for, then the brief ENDs"
  else
    fail "a file held by another lane is waited for, then the brief ENDs (status: $(tail -n 1 "$D/logs/lane.status" | cut -c1-120); out: $(grep -m1 'unbound' "$D/lane.out" | cut -c1-160))"
  fi
  stop_case; unset FILELOCKWAIT; STUB_QUICK=""
}

# --- (vii) why a helper did not deliver -------------------------------------------------------
cat > "$BASE/fake_telemetry.py" <<'EOT'
import json, os, sys
with open(os.environ["FAKE_TEL_LOG"], "a", encoding="utf-8") as f:
    f.write(json.dumps(sys.argv[1:], ensure_ascii=False) + "\n")
print(json.dumps({"ok": True}))
EOT
# One fake, one reason per model name: */down-* prints the kg resolver's own "not running" line,
# anything else a real quota refusal. A kilo stub, because lane-v2.sh runs kg CLIs only on Windows.
cat > "$BASE/bin/kilo" <<'EOT'
#!/usr/bin/env bash
case "$*" in
  *down-*) echo "kgclaude: the session (stub/kernel) has posted no events yet - it may still be queued" >&2;;
  *) echo "Free usage limit reached";;
esac
exit 1
EOT
chmod +x "$BASE/bin/kilo"

has() { # $1 = description, $2 = fixed string, $3 = file
  if grep -qF -- "$2" "$3" 2>/dev/null; then pass "$1"; else fail "$1 (missing '$2' in $(basename "$3"): $(tail -n 3 "$3" 2>/dev/null | cut -c1-200))"; fi
}
run_reason() { # $1 = lane, $2 = label, $3 = chain; runs one brief to QUEUE DONE, sets TOOK
  setup "$1" "$2"; : > "$D/tel.log"
  printf 'BUILDERS="%s"\nVERIFIERS="%s"\n' "$3" "$3" > "$D/chains.sh"
  local t0; t0=$(date +%s); TASK=vi-aaaaaaaaaaaa; launch "$1"; TASK=""
  while ! grep -q 'QUEUE DONE' "$D/logs/lane.status" 2>/dev/null && [ $(( $(date +%s) - t0 )) -lt 90 ]; do sleep 1; done
  TOOK=$(( $(date +%s) - t0 ))
  stop_case
}
no_limit_word() {
  if grep -q 'rate-limited' "$D/logs/lane.status" "$D/tel.log"; then fail "nothing says rate-limited ($(grep -h 'rate-limited' "$D/logs/lane.status" "$D/tel.log" | head -n 1 | cut -c1-200))"
  else pass "nothing says rate-limited"; fi
}
quick() { # an escalation with no started worker does not sleep the 30 s pacing
  if grep -q 'QUEUE DONE' "$D/logs/lane.status" && [ "$TOOK" -lt 28 ]; then pass "QUEUE DONE without the 30 s pacing (${TOOK} s)"
  else fail "QUEUE DONE without the 30 s pacing (took ${TOOK} s)"; fi
}
esc() { printf 'ESCALATE B1 — free stack exhausted (%s; no reset <= 300s advertised); orchestrator: fall back to the global waterfall' "$1"; }
stuck() { printf 'Stuck: B1 could not get a free helper — %s. Flagged for a different approach.' "$1"; }

case_reasons() { # $1 = lane
  local S first=0; [ "$(basename "$1")" = lane.sh ] && first=1

  run_reason "$1" not-running "kilo:stub/down-1"; S="$D/logs/lane.status"
  has "SKIP names not running" 'SKIP B1 (kilo stub/down-1) — probe failed: not running on this machine' "$S"
  has "ESCALATE counts it" "$(esc '1 not running')" "$S"
  has "Stuck sentence" "$(stuck '1 not running')" "$D/tel.log"
  [ "$first" = 0 ] || has "first-skip sentence" 'Building: the first free helper is not available, trying the next one.' "$D/tel.log"
  no_limit_word; quick

  # The class stored in the dead verdict must reach the next run's counts (no class = "no reply").
  local prev="$D" seed; seed="$BASE/$(basename "$1" .sh)-shared/verdicts"; mkdir -p "$seed"
  if [ "$first" = 1 ]; then cp "$prev/verdicts"/*.json "$seed"/ # lane.sh wrote it itself
  else ( PA_MODEL_VERDICT_DIR="$seed"; . "$HERE/model-verdicts.sh"; verdict_write_dead kilo-stub_down-1 "$prev/logs/probe-B1-kilo-stub_down-1.txt" seed ); fi
  run_reason "$1" shared "kilo:stub/down-1"; S="$D/logs/lane.status"
  has "skipped on the shared verdict, no probe" 'SKIP B1 (kilo stub/down-1) — shared verdict' "$S"
  has "ESCALATE counts the stored class" "$(esc '1 not running')" "$S"
  has "Stuck sentence from the stored class" "$(stuck '1 not running')" "$D/tel.log"

  if [ "$WIN" = 0 ]; then
    run_reason "$1" not-installed "zz-nosuchcli:x"; S="$D/logs/lane.status"
    has "SKIP names not installed" 'SKIP B1 (zz-nosuchcli x) — not installed on this machine' "$S"
    has "ESCALATE counts it" "$(esc '1 not installed')" "$S"
    has "Stuck sentence" "$(stuck '1 not installed')" "$D/tel.log"
    if ls "$D/verdicts"/*.json >/dev/null 2>&1; then fail "no dead verdict for a missing CLI"; else pass "no dead verdict for a missing CLI"; fi
    no_limit_word; quick
  else
    echo "  SKIP $(basename "$1" .sh)-not-installed (POSIX-only: Windows keeps the probe flow)"
  fi

  run_reason "$1" limit "kilo:stub/model-2"; S="$D/logs/lane.status"
  has "SKIP names the limit" 'SKIP B1 (kilo stub/model-2) — probe rate-limited' "$S"
  has "ESCALATE counts it" "$(esc '1 rate-limited')" "$S"
  has "Stuck sentence" 'Stuck: B1 could not get free capacity — every free helper is rate-limited. Flagged for a different approach.' "$D/tel.log"
  [ "$first" = 0 ] || has "first-skip sentence" 'Building: the first free helper is rate-limited, trying the next one.' "$D/tel.log"

  run_reason "$1" mixed "kilo:stub/model-2 kilo:stub/down-1 kilo:stub/down-2"; S="$D/logs/lane.status"
  has "mixed ESCALATE counts" "$(esc '2 not running, 1 rate-limited')" "$S"
  has "mixed Stuck sentence" "$(stuck '2 not running, 1 rate-limited')" "$D/tel.log"
}

for LANE in $LANE_LIST; do
  [ -f "$LANE" ] || { echo "FAIL: no lane at $LANE"; FAILS=$((FAILS+1)); continue; }
  echo "== $(basename "$LANE") =="
  case_quota "$LANE" upper
  case_quota "$LANE" lower
  STUB_HELP=upper
  case_noflags "$LANE"
  case_rejected "$LANE"
  case_worked "$LANE" slow
  case_worked "$LANE" big
  case_filelock "$LANE"
  case_reasons "$LANE"
done
if [ "$FAILS" = 0 ]; then echo "ALL PASS"; exit 0; fi
echo "$FAILS FAILED"; exit 1
