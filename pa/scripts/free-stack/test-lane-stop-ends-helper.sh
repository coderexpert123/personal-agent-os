#!/usr/bin/env bash
# test-lane-stop-ends-helper.sh -- a stopped lane really stops (2026-12-16).
#
# Incident: stopping or timing out a lane left the helper working unseen; one such
# helper overwrote a finished report two hours later. Two causes:
#   1. `opencode run` hands the work to a shared background server, so killing the
#      client does not stop the session -> the lane must pass `--standalone`.
#   2. On Windows `timeout` kills only `pa hop`, so its child bash and the CLI
#      survive as orphans -> the lane must pass `--timeout <secs> --owner-pid <pid>`
#      to `pa hop`, whose own timer ends the tree.
#
# Runs the REAL lane script (lane-v2.sh and lane.sh by default) with a stub
# `opencode` first on PATH, a temp PA_HOME, temp queue and log dirs, no model:
#   (i)   the recorded run arguments start with `run --standalone --auto`
#   (ii)  candidate timeout reached -> the stub's heartbeat stops within 15 s and
#         invoke's exit code is still 124
#   (iii) the runner is killed from outside WITHOUT /T (taskkill //F //PID; posix
#         kill -KILL) -> the heartbeat stops within 15 s
#   (iv)  a stub whose `run --help` lacks --standalone gets `run --auto`
#   (v)   the probe and the brief run each got a non-empty OPENCODE_DB inside the
#         log dir, and the two differ (one private opencode store per run)
#   (vi)  after the lane ended on its own no oc-*.db* is left in the log dir
#   (vii) the probe's arguments start with `run --standalone --auto`
#   (viii) a stub without --standalone gets no OPENCODE_DB at all
#   (ix)  an oc-old.db two days old is pruned at start; a fresh foreign
#         oc-new.db stays
#
# Usage: bash pa/scripts/free-stack/test-lane-stop-ends-helper.sh
#   LANE_LIST="<lane1> <lane2>" runs other lane files (can-fail proof: the HEAD
#   copies of both scripts must FAIL cases (i)-(iii), (v), (vi), (vii) and (ix)).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
REPO="$(cygpath -m "$REPO" 2>/dev/null || printf '%s' "$REPO")"
LANE_LIST="${LANE_LIST:-$HERE/lane-v2.sh $HERE/lane.sh}"
BASE="$REPO/scratch/lane-stop-test-$$-$(date +%s)"
mkdir -p "$BASE/bin" || exit 1
FAILS=0; CASE=""; D=""; HB=""; LPID=""; LWIN=""
cleanup() {
  [ -n "$LWIN" ] && taskkill //F //T //PID "$LWIN" >/dev/null 2>&1
  [ -n "$LPID" ] && kill -KILL "$LPID" 2>/dev/null
  rm -rf "$BASE" 2>/dev/null
}
trap cleanup EXIT
pass() { echo "  ok   $CASE $1"; }
fail() { echo "  FAIL $CASE $1"; FAILS=$((FAILS+1)); }
report() { if [ "$1" = 0 ]; then pass "$2"; else fail "$2"; fi; }

# --- stub opencode -----------------------------------------------------------
# `run --help` advertises --standalone unless STUB_NO_STANDALONE is set. Every
# real run -- the probe too -- is recorded as "<args><TAB><OPENCODE_DB>"; when
# the lane handed it a store, that file plus its -wal/-shm siblings is created.
# The probe is answered, STUB_QUICK ends a run at once with a final verdict, and
# otherwise a background heartbeat beats every second until the stub is stopped
# (its whole tree, on Windows).
cat > "$BASE/bin/opencode" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = run ] && [ "${2:-}" = --help ]; then
  if [ -n "${STUB_NO_STANDALONE:-}" ]; then echo "stub opencode run [--auto] [message]"; else echo "stub opencode run [--auto] [--standalone] [message]"; fi
  exit 0
fi
printf '%s\t%s\n' "$*" "${OPENCODE_DB-}" >> "${STUB_RECORD:?}"
if [ -n "${OPENCODE_DB-}" ]; then : > "$OPENCODE_DB"; : > "$OPENCODE_DB-wal"; : > "$OPENCODE_DB-shm"; fi
last="${*: -1}"
if [ "$last" = "Reply with exactly: PROBE_OK" ]; then echo PROBE_OK; exit 0; fi
if [ -n "${STUB_QUICK:-}" ]; then echo "VERDICT: PASS"; exit 0; fi
( while :; do echo tick >> "${STUB_HEARTBEAT:?}"; sleep 1; done ) &
hb=$!
trap 'kill "$hb" 2>/dev/null' EXIT TERM INT HUP
echo "$$ $hb" > "${STUB_PIDS:?}"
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
  : > "$D/args.txt"; : > "$D/heartbeat.txt"
  HB="$D/heartbeat.txt"
}

launch() { # $1 = lane path; leads its own process group (set -m)
  set -m
  env -u LANE_PICK -u LANE_RESUME -u LANE_CONVERSATION_ID -u PA_MODEL_CONCURRENCY -u LANE_TASK_ID -u OPENCODE_DB \
    PATH="$BIN_U:$PATH" PA_REPO_ROOT="$REPO" PA_HOME="$D/pahome" BRIEFS_DIR="$D/briefs" \
    LANE_LOG_DIR="$D/logs" LANE_CHAINS="$D/chains.sh" LANE_QUEUE_LOCK_DIR="$D/qlock" \
    LANE_FILELOCK_DIR="$D/filelocks" PA_MODEL_VERDICT_DIR="$D/verdicts" LANE_REGISTER=0 \
    LANE_CANDIDATE_TIMEOUT=5 STUB_RECORD="$D/args.txt" STUB_HEARTBEAT="$HB" STUB_PIDS="$D/stub.pids" \
    ${STUB_NO_STANDALONE:+STUB_NO_STANDALONE=1} ${STUB_QUICK:+STUB_QUICK=1} \
    bash "$1" "$D/queue.txt" </dev/null >"$D/lane.out" 2>&1 &
  LPID=$!
  set +m
  LWIN="$(cat "/proc/$LPID/winpid" 2>/dev/null | tr -d ' \r\n')"
}

wait_lines() { # $1 file, $2 lines, $3 seconds
  local i=0 max=$(( $3 * 5 ))
  while [ "$(wc -l < "$1" 2>/dev/null || echo 0)" -lt "$2" ]; do
    [ $i -ge $max ] && return 1
    sleep 0.2; i=$((i+1))
  done
  return 0
}

wait_exit() { # $1 = seconds; true once the lane process ended on its own
  local i=0 max=$(( $1 * 5 ))
  while kill -0 "$LPID" 2>/dev/null; do
    [ $i -ge $max ] && return 1
    sleep 0.2; i=$((i+1))
  done
  return 0
}

hb_growing() {
  local a b
  a=$(wc -c < "$HB" 2>/dev/null || echo 0); sleep 1.2; b=$(wc -c < "$HB" 2>/dev/null || echo 0)
  [ "$b" != "$a" ]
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

stop_case() { # ends what this case started; never kills a process this test did not start
  if [ -n "$D" ] && [ -n "$HB" ] && hb_growing; then
    local hbpid; hbpid="$(awk '{print $2}' "$D/stub.pids" 2>/dev/null)"
    [ -n "$hbpid" ] && kill -KILL "$hbpid" 2>/dev/null
    sleep 1
  fi
  [ -n "$LWIN" ] && taskkill //F //T //PID "$LWIN" >/dev/null 2>&1
  LWIN=""; LPID=""
}

# one recorded stub run per line: "<args><TAB><OPENCODE_DB>"
rec_args() { sed -n "$1p" "$D/args.txt" | cut -f1; }
rec_db()   { sed -n "$1p" "$D/args.txt" | cut -f2; }
probe_line() { grep -n 'PROBE_OK' "$D/args.txt" 2>/dev/null | head -n 1 | cut -d: -f1; }
brief_line() { grep -vn 'PROBE_OK' "$D/args.txt" 2>/dev/null | head -n 1 | cut -d: -f1; }
inside_logs() { case "$1" in "$D/logs"/*) return 0;; *) return 1;; esac; }

case_args() { # $1 = lane, $2 = no-standalone ('' = the stub advertises it)
  setup "$1" "args${2:+-nostd}"; STUB_NO_STANDALONE="${2:-}"; STUB_QUICK=""; launch "$1"
  if wait_lines "$D/args.txt" 2 60; then
    local pl bl first want pdb bdb
    pl="$(probe_line)"; bl="$(brief_line)"
    first="$(rec_args "$bl")"
    want="run --auto"; [ -z "${2:-}" ] && want="run --standalone --auto"
    case "$first" in
      "$want"*) pass "recorded run args start with '$want'";;
      *) fail "recorded run args start with '$want' (got: $(printf '%s' "$first" | cut -c1-80))";;
    esac
    if [ -z "${2:-}" ]; then
      # (vii) the probe goes through the same standalone form
      case "$(rec_args "$pl")" in
        "run --standalone --auto"*) pass "the probe's arguments start with 'run --standalone --auto'";;
        *) fail "the probe's arguments start with 'run --standalone --auto' (got: $(rec_args "$pl" | cut -c1-80))";;
      esac
      # (v) one private store per run: non-empty, inside the log dir, distinct
      pdb="$(rec_db "$pl")"; bdb="$(rec_db "$bl")"
      if [ -n "$pdb" ] && inside_logs "$pdb" && [ -n "$bdb" ] && inside_logs "$bdb" && [ "$pdb" != "$bdb" ]; then
        pass "probe and brief run each got their own non-empty OPENCODE_DB inside the log dir"
      else
        fail "probe and brief run each got their own non-empty OPENCODE_DB inside the log dir (probe: '$pdb', brief: '$bdb')"
      fi
    else
      # (viii) no --standalone support -> no store is set at all
      if [ -z "$(rec_db "$pl")" ] && [ -z "$(rec_db "$bl")" ]; then
        pass "a stub without --standalone gets no OPENCODE_DB"
      else
        fail "a stub without --standalone gets no OPENCODE_DB (probe: '$(rec_db "$pl")', brief: '$(rec_db "$bl")')"
      fi
    fi
  else
    fail "a run reached the stub (lane.out: $(tail -n 1 "$D/lane.out" 2>/dev/null | cut -c1-120))"
  fi
  stop_case
}

case_timeout() { # $1 = lane
  setup "$1" timeout; STUB_NO_STANDALONE=""; STUB_QUICK=""; launch "$1"
  if wait_lines "$HB" 2 60; then
    report "$(hb_stable_within 15 && echo 0 || echo 1)" "candidate timeout stops the heartbeat within 15 s"
    if grep -qE 'INCOMPLETE B1 .*rc=124' "$D/logs/lane.status" 2>/dev/null; then
      pass "invoke still sees the timeout as rc=124"
    else
      fail "invoke still sees the timeout as rc=124 (status: $(grep -E 'INCOMPLETE|RATELIMIT|END ' "$D/logs/lane.status" 2>/dev/null | tail -n 1))"
    fi
  else
    fail "heartbeat started (lane.out: $(tail -n 1 "$D/lane.out" 2>/dev/null | cut -c1-120))"
  fi
  stop_case
}

case_kill() { # $1 = lane; kills ONLY the runner, like an outside taskkill without /T
  setup "$1" kill; STUB_NO_STANDALONE=""; STUB_QUICK=""; launch "$1"
  if wait_lines "$HB" 2 60; then
    case "$(uname -s)" in
      MINGW*|MSYS*|CYGWIN*) taskkill //F //PID "$LWIN" >/dev/null 2>&1;;
      *) kill -KILL "$LPID" 2>/dev/null;;
    esac
    LWIN=""; LPID=""
    report "$(hb_stable_within 15 && echo 0 || echo 1)" "runner killed from outside (no /T) stops the heartbeat within 15 s"
  else
    fail "heartbeat started (lane.out: $(tail -n 1 "$D/lane.out" 2>/dev/null | cut -c1-120))"
  fi
  stop_case
}

case_store() { # $1 = lane; the lane ends on its own and leaves no store behind
  setup "$1" store; STUB_NO_STANDALONE=""; STUB_QUICK=1; launch "$1"
  if wait_exit 120; then
    wait "$LPID" 2>/dev/null; local rc=$? left rec
    LPID=""; LWIN=""
    rec="$(awk -F'\t' '$2 != ""' "$D/args.txt" 2>/dev/null | wc -l | tr -d ' ')"
    left="$(ls "$D/logs"/oc-*.db* 2>/dev/null | wc -l | tr -d ' ')"
    if [ "$rc" = 0 ] && [ "$rec" -gt 0 ] && [ "$left" = 0 ]; then
      pass "after the lane ended no oc-*.db* is left in the log dir ($rec store(s) were created)"
    else
      fail "after the lane ended no oc-*.db* is left in the log dir (rc=$rc, stores recorded=$rec, left=$left)"
    fi
  else
    fail "the lane ended on its own (lane.out: $(tail -n 1 "$D/lane.out" 2>/dev/null | cut -c1-120))"
  fi
  stop_case
}

case_prune() { # $1 = lane; a stale store is pruned at start, a fresh foreign one stays
  setup "$1" prune; STUB_NO_STANDALONE=""; STUB_QUICK=""
  : > "$D/logs/oc-old.db"
  node -e 'const fs=require("fs"),t=Date.now()/1000-2*86400;fs.utimesSync(process.argv[1],t,t)' "$D/logs/oc-old.db" 2>/dev/null
  : > "$D/logs/oc-new.db"
  launch "$1"
  if wait_lines "$D/args.txt" 1 60; then
    if [ -e "$D/logs/oc-old.db" ]; then fail "an oc-old.db older than a day is pruned at start"; else pass "an oc-old.db older than a day is pruned at start"; fi
    if [ -e "$D/logs/oc-new.db" ]; then pass "a fresh foreign oc-new.db stays"; else fail "a fresh foreign oc-new.db stays"; fi
  else
    fail "a run reached the stub (lane.out: $(tail -n 1 "$D/lane.out" 2>/dev/null | cut -c1-120))"
  fi
  stop_case
}

for LANE in $LANE_LIST; do
  [ -f "$LANE" ] || { echo "FAIL: no lane at $LANE"; FAILS=$((FAILS+1)); continue; }
  echo "== $(basename "$LANE") =="
  case_args "$LANE" ""
  case_args "$LANE" 1
  case_timeout "$LANE"
  case_kill "$LANE"
  case_store "$LANE"
  case_prune "$LANE"
done

echo
if [ "$FAILS" -eq 0 ]; then echo "ALL TESTS PASSED"; exit 0; fi
echo "$FAILS CHECK(S) FAILED"; exit 1
