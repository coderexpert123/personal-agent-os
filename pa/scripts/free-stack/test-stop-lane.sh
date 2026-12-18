#!/usr/bin/env bash
# test-stop-lane.sh — E2E for stop-lane.sh, the staged dclaude fix, and the
# launch-lane.ps1 LogDir creation (brief 01-alerts-that-clear, 2026-12-17).
#
#   S1  a real lane.sh (fake CLIs, scratch repo, temp PA_HOME) is stopped by
#       stop-lane.sh: the record is marked cancelled FIRST, the process and
#       its helper children are gone, and a lane-silence-watchdog pass on
#       that PA_HOME does NOT relaunch it.
#   S2  CONTROL: the SAME lane ended by a plain force-kill IS relaunched by
#       the SAME watchdog call (proves the test can fail — a bare kill reads
#       as a crash; only stop-lane marks the record first). The record is
#       aged past DEAD_PID_GRACE_MS in both cases, or a dead pid is ignored.
#   S3  an unknown label exits 2; an already-finished lane exits 0.
#   S4  a record whose pid is a live process that is NOT a lane runner (a
#       plain sleep) is refused: exit 4, the process survives.
#   S5  the record's queue and the process argument spell the same path
#       differently (Windows C:/... against /tmp/...; macOS /private/tmp
#       against /tmp): the lane is still recognised and stopped.
#   S6  the record names ANOTHER queue than the live lane under its pid: the
#       process survives, exit 4.
#   S7  the record's pid is 0 while the runner is alive: it is found by its
#       queue and stopped.
#   S8  the record's queue is empty: nothing is signalled, exit 4, the process
#       survives.
#   D1  lane.sh: the pick dclaude:swe2 invokes dclaude with --swe2
#       (a fake `pa` records argv; a bare `swe2` word never appears).
#   E1  (Windows only) launch-lane.ps1 creates a missing -LogDir before the
#       launch. Proven without any launch: a temp copy whose ONLY change is
#       the Invoke-CimMethod statement replaced by a stub (ReturnValue 0,
#       fake ProcessId) is run with PA_HOME in the temp home — the nested
#       -LogDir appears afterwards, and does not with -PrintCmdOnly. The
#       replacement itself is checked (the copy differs, holds no
#       Invoke-CimMethod). The real ~/.pa is never touched.
#
# Env: STOP_LANE_UNDER_TEST=<path> runs the S cases against another
# stop-lane.sh (the can-fail proof: a copy without the pre-mark step).
#
# Portable: Windows Git Bash and macOS bash 3.2. `timeout` is not required.
# Every wait is bounded (a hanging helper can never park the script).
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) TEST_OS=windows;; *) TEST_OS=posix;; esac
STOP_LANE="${STOP_LANE_UNDER_TEST:-$HERE/stop-lane.sh}"
[ -f "$STOP_LANE" ] || { echo "FAIL: no stop-lane at $STOP_LANE"; exit 1; }
T="$(mktemp -d "${TMPDIR:-/tmp}/stop-lane.XXXXXX")" || exit 1
T="$(cd "$T" && pwd -P)"
LPID=""; LANE_GROUP=""
cleanup() {
  for g in "$LPID" "$LANE_GROUP"; do [ -n "$g" ] && kill -KILL -- "-$g" 2>/dev/null; done
  rm -rf "$T" 2>/dev/null
}
trap cleanup EXIT

FAILS=0; CASE=""
check() { # $1 = description, rest = command that must succeed
  local d="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "  ok   $CASE $d"; else echo "  FAIL $CASE $d"; FAILS=$((FAILS+1)); fi
}
not() { ! "$@"; }   # check "x is gone" not kill -0 <pid>

# ---------------------------------------------------------------------------
# Shared fixtures: a fake `pa` (argv recorder + PROBE/VERDICT writer), a fake
# `opencode`, scratch repo with the REAL lane.sh / helpers, a hanging brief.
# ---------------------------------------------------------------------------
mkdir -p "$T/bin"
cat > "$T/bin/pa" <<'FAKE'
#!/usr/bin/env bash
# Fake `pa`: records argv (one line per call), answers the probe and emits a
# passing verdict. The "build" writes a partial file then hangs.
[ "${1:-}" = "hop" ] || exit 0
printf '%s\n' "$*" >> "${FAKE_ARGV:-/dev/null}"
args=("$@"); n=${#args[@]}; log=""; i=0; probe=0
while [ $i -lt $((n-1)) ]; do [ "${args[$i]}" = "--log" ] && log="${args[$((i+1))]}"; i=$((i+1)); done
for a in "${args[@]}"; do [ "$a" = "Reply with exactly: PROBE_OK" ] && probe=1; done
if [ "$probe" = 1 ]; then printf 'PROBE_OK\n' > "$log"; exit 0; fi
if [ "${FAKE_MODE:-hang}" = pass ]; then
  mkdir -p "$PA_REPO_ROOT/plans"; printf 'fixture report\n' > "$PA_REPO_ROOT/plans/B1-REPORT.md"
  printf 'VERDICT: PASS\n' > "$log"; exit 0
fi
mkdir -p "$PA_REPO_ROOT/src"; echo partial > "$PA_REPO_ROOT/src/touched-by-build.txt"
sleep 300 &
echo "$$ $!" > "$FAKE_PIDS"
wait
FAKE
printf '#!/usr/bin/env bash\nexit 0\n' > "$T/bin/opencode"   # posix runner skips a CLI absent from PATH
printf 'print("{\\"ok\\": true}")\n' > "$T/telemetry.py"     # never the real ledger writer
chmod +x "$T/bin/pa" "$T/bin/opencode"

REPO_TEMPLATE=""
setup() { # $1 = case name, $2 = runner file (default lane.sh)
  CASE="$1"; D="$T/$1"; R="$D/repo"; REPORT="$R/plans/B1-REPORT.md"
  mkdir -p "$D/briefs" "$D/pahome"
  if [ -z "$REPO_TEMPLATE" ]; then
    # Every case's scratch repo is identical: build and commit it ONCE, then
    # copy it (git init/add/commit per case costs seconds on Windows).
    REPO_TEMPLATE="$T/repo-template"
    mkdir -p "$REPO_TEMPLATE/pa/scripts/free-stack"
    cp "$HERE"/*.sh "$HERE"/*.mjs "$REPO_TEMPLATE/pa/scripts/free-stack/"
    git -C "$REPO_TEMPLATE" init -q && git -C "$REPO_TEMPLATE" add -A \
      && git -C "$REPO_TEMPLATE" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -qm base || exit 1
  fi
  cp -r "$REPO_TEMPLATE" "$R"
  [ -n "${2:-}" ] && cp "$HERE/$2" "$R/pa/scripts/free-stack/lane.sh"
  printf '# B1\n\nREPORT: `plans/B1-REPORT.md`\n' > "$D/briefs/B1.md"
  printf 'BUILDERS="opencode:fake/model-1"\nVERIFIERS="opencode:fake/model-1"\n' > "$D/chains.sh"
  printf 'B1\n' > "$D/queue.txt"
}

launch() { # launch the lane (own process group via set -m)
  set -m
  env -u LANE_PICK -u LANE_RESUME -u LANE_CONVERSATION_ID -u PA_MODEL_CONCURRENCY \
    PATH="$T/bin:$PATH" PA_REPO_ROOT="$R" PA_HOME="$D/pahome" BRIEFS_DIR="$D/briefs" LANE_LOG_DIR="$D/logs-$CASE" \
    LANE_CHAINS="$D/chains.sh" LANE_QUEUE_LOCK_DIR="$D/qlock" LANE_FILELOCK_DIR="$D/filelocks" \
    PA_MODEL_VERDICT_DIR="$D/verdicts" LANE_TELEMETRY_SCRIPT="$T/telemetry.py" \
    LANE_TASK_ID=vi-0000000000ab LANE_REGISTER=1 LANE_LABEL=stoptest FAKE_MODE="${FAKE_MODE:-hang}" \
    FAKE_PIDS="$D/cli.pids" FAKE_ARGV="$D/pa.argv" \
    bash "$R/pa/scripts/free-stack/lane.sh" "$D/queue.txt" </dev/null >"$D/lane.out" 2>&1 &
  LPID=$!
  set +m
}

wait_for() { # $1 = grep pattern in lane.status (bounded: 60 s)
  local i=0
  while ! grep -q "$1" "$D/logs-$CASE/lane.status" 2>/dev/null; do
    [ $i -ge 300 ] && { check "reached '$1'" false; cat "$D/logs-$CASE/lane.status" "$D/lane.out" 2>/dev/null; return 1; }
    sleep 0.2; i=$((i+1))
  done
}

lane_record_state() { node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")).stoptest;process.stdout.write(r?String(r.state):"missing")' < "$D/pahome/lane-launches.json"; }

wait_for_record() { # the case's launch record exists (bounded: 60 s) — the
  # lane registers within seconds, long before its first brief STARTs
  local i=0
  while [ ! -s "$D/pahome/lane-launches.json" ]; do
    [ $i -ge 300 ] && { check "the lane registered" false; return 1; }
    sleep 0.2; i=$((i+1))
  done
}

age_launch_record() { # backdate launchedAt past DEAD_PID_GRACE_MS (a dead pid is ignored for 2 min)
  LAUNCHES="$D/pahome/lane-launches.json" node -e '
    const fs = require("fs");
    const f = process.env.LAUNCHES;
    const all = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    for (const k of Object.keys(all)) if (all[k] && typeof all[k] === "object") all[k].launchedAt = old;
    fs.writeFileSync(f, JSON.stringify(all, null, 2) + "\n");
  '
}

WATCHDOG_DIST="$HERE/../../dist/src/lib/maintenance/jobs/lane-silence-watchdog.js"
watchdog_pass() { # one REAL lane-silence-watchdog pass over this case's PA_HOME; prints the relaunch calls
  PA_HOME="$D/pahome" WATCHDOG_DIST="$WATCHDOG_DIST" node -e '
    const w = require(process.env.WATCHDOG_DIST);
    let called = 0;
    w.runLaneSilenceWatchdog(Date.now(), {
      isPidAlive: () => false,
      statusFiles: () => [],
      notifyUser: async () => {},
      readQuotaStates: async () => ({}),
      relaunch: async () => { called++; return 424242; },
      killPid: () => true,
      pidStartMs: () => null,
      terminalTaskIds: () => new Set(),
      log: () => {},
    }).then(() => process.stdout.write(String(called)))
     .catch((e) => { console.error(e); process.stdout.write("ERR"); });
  '
}

finish_lane() { # bounded wait for the lane, then reap it; keeps $LANE_GROUP for the final cleanup
  local i=0
  LANE_GROUP="$LPID"
  while kill -0 "$LPID" 2>/dev/null && [ $i -lt 150 ]; do sleep 0.2; i=$((i+1)); done
  if kill -0 "$LPID" 2>/dev/null; then
    check "the lane process is gone" false
    kill -KILL -- "-$LPID" 2>/dev/null
  else
    check "the lane process is gone" true
  fi
  wait "$LPID" 2>/dev/null
  LPID=""
}

helpers_gone() { # every pid the fake CLI recorded must die (bounded: 10 s each)
  local p i
  for p in $(cat "$D/cli.pids" 2>/dev/null); do
    i=0
    while kill -0 "$p" 2>/dev/null && [ $i -lt 50 ]; do sleep 0.2; i=$((i+1)); done
    check "child helper process $p is gone" not kill -0 "$p"
  done
}

kill_case_lane() { # the case is over: end the lane now and reap it (bounded: wait returns)
  kill -KILL -- "-$LPID" 2>/dev/null
  wait "$LPID" 2>/dev/null
  LPID=""
}

set_record() { # $1 = a JS statement over `r`, the case's launch record
  LAUNCHES="$D/pahome/lane-launches.json" EXPR="$1" node -e '
    const fs = require("fs");
    const f = process.env.LAUNCHES;
    const all = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
    for (const k of Object.keys(all)) {
      if (!all[k] || typeof all[k] !== "object") continue;
      const r = all[k];
      eval(process.env.EXPR);
    }
    fs.writeFileSync(f, JSON.stringify(all, null, 2) + "\n");
  '
}

# ---------------------------------------------------------------------------
if [ ! -f "$WATCHDOG_DIST" ]; then
  echo "  FAIL the watchdog dist is missing: $WATCHDOG_DIST (build pa first)"
  FAILS=$((FAILS+1))
fi

echo "S1: a lane stopped by stop-lane.sh is cancelled, dead and never relaunched"
setup S1; launch
if wait_for 'START B1'; then
  sleep 1  # let the runner settle into the build + register 'healthy'
  age_launch_record
  PA_HOME="$D/pahome" bash "$STOP_LANE" stoptest > "$D/stop.out" 2>&1
  src=$?
  check "stop-lane exits 0" [ "$src" = 0 ]
  check "prints what it stopped" grep -qi "stoptest" "$D/stop.out"
  finish_lane
  check "record is cancelled" [ "$(lane_record_state)" = "cancelled" ]
  RELAUNCH_CALLED="$(watchdog_pass)"
  check "a watchdog pass does not relaunch it" [ "$RELAUNCH_CALLED" = "0" ]
  helpers_gone
  kill -KILL -- "-$LANE_GROUP" 2>/dev/null; LANE_GROUP=""
else
  kill -KILL -- "-$LPID" 2>/dev/null; LPID=""
fi

echo "S2: CONTROL — the same lane force-killed IS relaunched (the test can fail)"
setup S2; launch
if wait_for 'START B1'; then
  sleep 1
  kill -KILL -- "-$LPID" 2>/dev/null   # a bare kill: looks like a crash, no trap fires
  finish_lane
  age_launch_record
  RELAUNCH_CALLED="$(watchdog_pass)"
  check "a bare kill IS relaunched by the watchdog" [ "$RELAUNCH_CALLED" = "1" ]
  kill -KILL -- "-$LANE_GROUP" 2>/dev/null; LANE_GROUP=""
else
  kill -KILL -- "-$LPID" 2>/dev/null; LPID=""
fi

echo "S3: unknown label and already-finished lane"
CASE=S3
D="$T/S3"; mkdir -p "$D/pahome"
cat > "$D/pahome/lane-launches.json" <<JSON
{"ghost":{"label":"ghost","briefs":"b","queue":"q","pid":0,"statusFile":"","initialLines":0,"launchedAt":"2026-12-17T00:00:00Z","relaunchCount":0,"state":"done"}}
JSON
PA_HOME="$D/pahome" bash "$STOP_LANE" nope > "$D/u.out" 2>&1; rc_u=$?
check "unknown label exits 2" [ "$rc_u" = 2 ]
PA_HOME="$D/pahome" bash "$STOP_LANE" ghost > "$D/g.out" 2>&1; rc_g=$?
check "already-finished lane exits 0" [ "$rc_g" = 0 ]
check "record untouched" [ "$(node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")).ghost;process.stdout.write(String(r.state))' < "$D/pahome/lane-launches.json")" = "done" ]

echo "S4: a record whose pid is a live NON-runner is refused (exit 4)"
CASE=S4
D="$T/S4"; mkdir -p "$D/pahome"
sleep 60 & SLEEP_PID=$!
if [ "$TEST_OS" = windows ]; then
  REC_PID="$(cat "/proc/$SLEEP_PID/winpid" 2>/dev/null | tr -d ' \r\n')"
else
  REC_PID="$SLEEP_PID"
fi
REC_FILE="$D/pahome/lane-launches.json" REC_PID="$REC_PID" REC_QUEUE="$D/queue.txt" node -e '
  const fs = require("fs");
  const rec = { label: "s4", briefs: "", queue: process.env.REC_QUEUE, pid: Number(process.env.REC_PID),
    statusFile: "", initialLines: 0, launchedAt: new Date().toISOString(), relaunchCount: 0, state: "healthy" };
  fs.writeFileSync(process.env.REC_FILE, JSON.stringify({ s4: rec }, null, 2) + "\n");
'
PA_HOME="$D/pahome" bash "$STOP_LANE" s4 > "$D/s4.out" 2>&1; rc_s4=$?
check "refuses a foreign process (exit 4)" [ "$rc_s4" = 4 ]
check "the foreign process survives" kill -0 "$SLEEP_PID"
check "says it is not a lane runner" grep -qi "not a lane runner" "$D/s4.out"
kill -KILL "$SLEEP_PID" 2>/dev/null; wait "$SLEEP_PID" 2>/dev/null

echo "S5: the record and the process spell the same queue path differently"
setup S5; launch
if wait_for 'START B1'; then
  sleep 1
  if [ "$TEST_OS" = windows ]; then
    ALT_QUEUE="$(cygpath -m "$D/queue.txt" 2>/dev/null)"
    [ "$ALT_QUEUE" = "$D/queue.txt" ] && ALT_QUEUE="$(cygpath -u "$D/queue.txt" 2>/dev/null)"
  else
    ALT_QUEUE="$(cd "$D" && pwd -P)/queue.txt"
    [ "$ALT_QUEUE" = "$D/queue.txt" ] && ALT_QUEUE="$(cd "$D" && pwd -L)/queue.txt"
  fi
  check "the spellings really differ" [ "$ALT_QUEUE" != "$D/queue.txt" ]
  LAUNCHES="$D/pahome/lane-launches.json" ALT_QUEUE="$ALT_QUEUE" node -e '
    const fs = require("fs");
    const f = process.env.LAUNCHES;
    const all = JSON.parse(fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""));
    for (const k of Object.keys(all)) if (all[k] && typeof all[k] === "object") all[k].queue = process.env.ALT_QUEUE;
    fs.writeFileSync(f, JSON.stringify(all, null, 2) + "\n");
  '
  PA_HOME="$D/pahome" bash "$STOP_LANE" stoptest > "$D/stop.out" 2>&1; src5=$?
  check "stop-lane exits 0 across queue spellings" [ "$src5" = 0 ]
  finish_lane
  check "record is cancelled" [ "$(lane_record_state)" = "cancelled" ]
  helpers_gone
  kill -KILL -- "-$LANE_GROUP" 2>/dev/null; LANE_GROUP=""
else
  kill -KILL -- "-$LPID" 2>/dev/null; LPID=""
fi

echo "S6: a live lane of ANOTHER queue under the recorded pid survives (exit 4)"
setup S6; launch
if wait_for_record; then
  sleep 1  # let the lane's early record writes settle before rewriting it
  set_record 'r.queue = r.queue + ".other"'   # the record no longer names the queue the lane runs
  PA_HOME="$D/pahome" bash "$STOP_LANE" stoptest > "$D/stop.out" 2>&1; rc6=$?
  check "refuses a lane of another queue (exit 4)" [ "$rc6" = 4 ]
  check "the lane process survives" kill -0 "$LPID"
  kill_case_lane
else
  kill -KILL -- "-$LPID" 2>/dev/null; LPID=""
fi

echo "S7: recorded pid 0 with the runner alive -> found by queue and stopped"
setup S7; launch
if wait_for_record; then
  sleep 1
  set_record 'r.pid = 0'
  PA_HOME="$D/pahome" bash "$STOP_LANE" stoptest > "$D/stop.out" 2>&1; rc7=$?
  check "exit 0 (the runner was found by its queue)" [ "$rc7" = 0 ]
  check "the runner was stopped" not kill -0 "$LPID"
  check "record is cancelled" [ "$(lane_record_state)" = "cancelled" ]
  finish_lane
  helpers_gone
  kill -KILL -- "-$LANE_GROUP" 2>/dev/null; LANE_GROUP=""
else
  kill -KILL -- "-$LPID" 2>/dev/null; LPID=""
fi

echo "S8: an empty recorded queue -> the process survives (exit 4)"
setup S8; launch
if wait_for_record; then
  sleep 1
  set_record 'r.queue = ""'
  PA_HOME="$D/pahome" bash "$STOP_LANE" stoptest > "$D/stop.out" 2>&1; rc8=$?
  check "never signals without a queue (exit 4)" [ "$rc8" = 4 ]
  check "the lane process survives" kill -0 "$LPID"
  check "says the runner could not be verified" grep -qi "could not be verified" "$D/stop.out"
  kill_case_lane
else
  kill -KILL -- "-$LPID" 2>/dev/null; LPID=""
fi

echo "D1: lane.sh promotes a bare dclaude model word to --swe2"
setup D1
printf 'BUILDERS="dclaude:swe2"\nVERIFIERS="dclaude:swe2"\n' > "$D/chains.sh"
FAKE_MODE=pass; launch
if wait_for 'END   B1'; then
  sleep 1
  kill -KILL -- "-$LPID" 2>/dev/null
  finish_lane
else
  kill -KILL -- "-$LPID" 2>/dev/null; LPID=""
fi
if [ -f "$D/pa.argv" ]; then
  check "dclaude got --swe2" grep -q -- "--swe2" "$D/pa.argv"
  check "no bare swe2 word survives" not grep -qE ' swe2( |$)' "$D/pa.argv"
else
  check "fake pa recorded argv" false
fi

if [ "$TEST_OS" = windows ]; then
  echo "E1: launch-lane.ps1 creates a missing -LogDir before the launch (stubbed launch)"
  CASE=E1
  D="$T/E1"; mkdir -p "$D/briefs" "$D/pahome"
  PS_SRC="$HERE/launch-lane.ps1"; PS_COPY="$D/launch-lane-stub.ps1"
  node -e '
    const fs = require("fs");
    const src = process.argv[1], dst = process.argv[2];
    let s = fs.readFileSync(src, "utf8");
    const re = /\$r = Invoke-CimMethod[\s\S]*?\r?\n\}\r?\n/;
    if (!re.test(s)) { console.error("no Invoke-CimMethod statement found"); process.exit(1); }
    s = s.replace(re, "$r = [pscustomobject]@{ ReturnValue = 0; ProcessId = 424242 }\n");
    if (/Invoke-CimMethod/.test(s)) { console.error("replacement left an Invoke-CimMethod"); process.exit(1); }
    fs.writeFileSync(dst, s);
  ' "$PS_SRC" "$PS_COPY" || exit 1
  check "the copy was really changed" not cmp -s "$PS_SRC" "$PS_COPY"
  check "the copy holds no Invoke-CimMethod" not grep -q Invoke-CimMethod "$PS_COPY"

  E1_LABEL="stoplane-e2e-$$"
  E1_LOGDIR="$D/newlog/nested"
  E1_PS_LOGDIR="$(cygpath -w "$E1_LOGDIR" 2>/dev/null || printf '%s' "$E1_LOGDIR")"
  E1_PS_QUEUE="$(cygpath -w "$D/briefs/queue-missing.txt" 2>/dev/null || printf '%s' "$D/briefs/queue-missing.txt")"
  E1_PS_BRIEFS="$(cygpath -w "$D/briefs" 2>/dev/null || printf '%s' "$D/briefs")"
  E1_PS_COPY="$(cygpath -w "$PS_COPY" 2>/dev/null || printf '%s' "$PS_COPY")"
  PA_HOME="$D/pahome" powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$E1_PS_COPY" \
    -Briefs "$E1_PS_BRIEFS" -Queue "$E1_PS_QUEUE" -Label "$E1_LABEL" -LogDir "$E1_PS_LOGDIR" \
    > "$D/launch.out" 2> "$D/launch.err"
  check "the log dir was created" [ -d "$E1_LOGDIR" ]
  check "the stubbed launcher printed its pid" grep -qE '^424242$' "$D/launch.out"
  check "the record says the launch happened" grep -q "$E1_LABEL" "$D/pahome/lane-launches.json"

  E1_LOGDIR2="$D/printonly/nested"
  E1_PS_LOGDIR2="$(cygpath -w "$E1_LOGDIR2" 2>/dev/null || printf '%s' "$E1_LOGDIR2")"
  PA_HOME="$D/pahome" powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$E1_PS_COPY" \
    -Briefs "$E1_PS_BRIEFS" -Queue "$E1_PS_QUEUE" -Label "$E1_LABEL" -LogDir "$E1_PS_LOGDIR2" -PrintCmdOnly \
    > "$D/print.out" 2> "$D/print.err"
  check "-PrintCmdOnly does NOT create the log dir" not test -d "$E1_LOGDIR2"
  check "-PrintCmdOnly still prints the command" grep -q "lane-v2.sh" "$D/print.out"
else
  echo "E1: skipped (launch-lane.ps1 is Windows-only)"
fi

[ "$FAILS" = 0 ] && { echo "ALL TESTS PASSED"; exit 0; }
echo "$FAILS CHECK(S) FAILED"; exit 1
