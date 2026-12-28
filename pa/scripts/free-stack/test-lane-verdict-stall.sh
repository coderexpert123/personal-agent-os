#!/usr/bin/env bash
# test-lane-verdict-stall.sh -- a finished brief counts as finished, and a hung helper is stopped.
# Runs the REAL lane.sh and lane-v2.sh with fake helpers, a scratch PA_HOME and scratch locks; no
# model. POSIX only (the fakes are shell scripts). Pins:
#   R1 a PASS written only into the REPORT file ends the brief, without trying a second helper;
#   R2 a FAIL written only into the REPORT file HALTs the queue (rc 3);
#   R3 a verdict left over from an earlier run does not count, also when this run adds a note below it;
#   Q1 a finished run whose log merely quotes a rate-limit text is not benched and repeated;
#   S1 a helper that prints nothing and uses no CPU is stopped early and the next one takes over;
#   S2 a helper that prints nothing but is busy is left to finish;
#   S3 so is one that did a long build first and small steps after it;
#   S4 so is one that only waits for a slow model's answer to trickle in;
#   S5 a computer that slept does not turn a waiting helper into a hung one.
# Usage: bash pa/scripts/free-stack/test-lane-verdict-stall.sh   (REPO=<tree> runs another tree's lanes)
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) echo "skip - POSIX only"; exit 0;; esac
REPO="${REPO:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
SCR="$REPO/scratch/laneverdict-test-$$-$(date +%s)"
mkdir -p "$SCR/home" "$SCR/fakebin" "$SCR/briefs" "$SCR/qlocks"
export PA_HOME="$SCR/home" LANE_QUEUE_LOCK_DIR="$SCR/qlocks"
unset PA_MODEL_CONCURRENCY PA_MODEL_CAP_DEFAULT PA_ALLOW_GIT_STASH LANE_LABEL LANE_TASK_ID LANE_REGISTER LANE_RESUME FAIL_BRIEF
FAILS=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1"; FAILS=$((FAILS+1)); }

. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/test-lane-fakes.sh"
# One body for both fakes; the brief name in the prompt picks the behaviour.
lane_posix_fakes "$SCR/fakebin" 'case "$*" in *PROBE_OK*) echo PROBE_OK; exit 0;; esac
B="'"$SCR"'/briefs"
case "$*" in
  *zz-rpass*) printf "work done\n\nVERDICT: PASS\n" > "$B/zz-rpass-REPORT.md"; echo "see the report" ;;
  *zz-rfail*) printf "broke\n\nVERDICT: FAIL\n" > "$B/zz-rfail-REPORT.md"; echo "see the report" ;;
  *zz-stale*) echo "gave up" ;;
  *zz-added*) echo "started again, nothing done yet" >> "$B/zz-added-REPORT.md"; echo "gave up" ;;
  *zz-quote*) echo "the handler returns HTTP 429 Too Many Requests"; for i in 1 2 3 4 5 6; do echo "checked case $i"; done; echo "VERDICT: PASS" ;;
  *zz-idle*) case "$0" in *kgzclaude) sleep 40; echo late ;; *) echo "VERDICT: PASS" ;; esac ;;
  *zz-busy*) end=$((SECONDS + 20)); while [ $SECONDS -lt $end ]; do :; done; echo "VERDICT: PASS" ;;
  *zz-steps*) ( end=$((SECONDS + 6)); while [ $SECONDS -lt $end ]; do :; done ); for i in $(seq 1 16); do sleep 1; ls / > /dev/null; done; echo "VERDICT: PASS" ;;
  *zz-slow*) node "$B/slow-model.mjs" ask; echo "VERDICT: PASS" ;;
esac'
# A stand-in model: "serve" streams a slow answer (about 10 words a second), "ask" reads it for 20 s, silently.
cat > "$SCR/briefs/slow-model.mjs" <<'EOT'
import http from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
const portFile = new URL('./port', import.meta.url);
if (process.argv[2] === 'serve') {
  const server = http.createServer((q, r) => { const t = setInterval(() => r.write(`data: ${'x'.repeat(120)}\n\n`), 100); r.on('close', () => clearInterval(t)); });
  server.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(server.address().port)));
} else {
  http.get({ host: '127.0.0.1', port: Number(readFileSync(portFile, 'utf8')) }, (r) => { r.resume(); setTimeout(() => process.exit(0), 20_000); });
}
EOT
node "$SCR/briefs/slow-model.mjs" serve & SLOW_PID=$!
trap 'kill "$SLOW_PID" 2>/dev/null' EXIT
printf 'BUILDERS="kgzclaude:x kgqclaude:x"\nVERIFIERS="kgzclaude:x kgqclaude:x"\n' > "$SCR/chains.sh"
for b in rpass rfail stale added quote idle busy steps slow; do printf 'brief\nReport: `%s/briefs/zz-%s-REPORT.md`\n' "$SCR" "$b" > "$SCR/briefs/zz-$b.md"; done

run_lane() { # $1 = lane script, $2 = case; leaves $D
  D="$SCR/$2-${1%.sh}"; printf 'zz-%s\n' "$2" > "$SCR/q-$2.txt"
  rm -f "$SCR"/briefs/zz-*-REPORT.md
  printf 'old run\n\nVERDICT: PASS\n' > "$SCR/briefs/zz-stale-REPORT.md"
  printf 'old run\n\nVERDICT: FAIL cancelled\n' > "$SCR/briefs/zz-added-REPORT.md"
  for b in quote idle busy steps slow; do echo "notes" > "$SCR/briefs/zz-$b-REPORT.md"; done
  rm -rf "$PA_HOME"; mkdir -p "$PA_HOME"
  ( export PATH="$SCR/fakebin:$PATH" PA_MODEL_VERDICT_DIR="$D-verdicts"
    BRIEFS_DIR="$SCR/briefs" LANE_LOG_DIR="$D" LANE_CHAINS="$SCR/chains.sh" LANE_FILELOCK_DIR="$SCR/filelocks" \
      LANE_IDLE_SECS=10 LANE_CANDIDATE_TIMEOUT=90 bash "$REPO/pa/scripts/free-stack/$1" "$SCR/q-$2.txt" >"$D.out" 2>&1 )
}
has() { grep -qaE "$1" "$D/lane.status"; }

for LANE in ${LANES:-lane.sh lane-v2.sh}; do
  for CASE in ${CASES:-rpass rfail stale added quote idle busy steps slow}; do
    run_lane "$LANE" "$CASE"; rc=$?
    case "$CASE" in
      rpass) has "END +zz-rpass \(kgzclaude" && ! has INCOMPLETE && [ $rc -eq 0 ] && ok "$LANE R1 report-only PASS ends the brief" || bad "$LANE R1 report-only PASS was not accepted (rc $rc)" ;;
      rfail) has "HALT zz-rfail" && [ $rc -eq 3 ] && ok "$LANE R2 report-only FAIL halts" || bad "$LANE R2 report-only FAIL did not halt (rc $rc)" ;;
      stale) has "INCOMPLETE zz-stale" && ! has "END +zz-stale" && ok "$LANE R3 a left-over report does not count" || bad "$LANE R3 a left-over report was accepted" ;;
      added) has "INCOMPLETE zz-added" && ! has "HALT" && ok "$LANE R3 a note added below an old verdict does not count" || bad "$LANE R3 the old verdict was read as this run's" ;;
      quote) has "END +zz-quote \(kgzclaude" && ! has RATELIMIT && ok "$LANE Q1 a quoted limit text is not a limit" || bad "$LANE Q1 the finished run was treated as rate-limited" ;;
      idle) has "STALLED zz-idle" && has "END +zz-idle \(kgqclaude" && ok "$LANE S1 a hung helper is stopped and the next one finishes" || bad "$LANE S1 the hung helper was not stopped" ;;
      busy) has "END +zz-busy \(kgzclaude" && ! has STALLED && ok "$LANE S2 a busy silent helper is left alone" || bad "$LANE S2 a busy helper was stopped or lost" ;;
      steps) has "END +zz-steps \(kgzclaude" && ! has STALLED && ok "$LANE S3 small steps after a long build are activity" || bad "$LANE S3 a working helper was stopped after its build" ;;
      slow) has "END +zz-slow \(kgzclaude" && ! has STALLED && ok "$LANE S4 waiting for a slow model is not hanging" || bad "$LANE S4 a helper waiting for a slow model was stopped" ;;
    esac
  done
done
# S5: freeze the helper and its watch together for longer than the limit, as a sleeping computer does.
cat > "$SCR/asleep.sh" <<'EOT'
. "$1/pa/scripts/free-stack/lane-run.sh"
STATUS="$2/asleep.status"; brief=zz-asleep; LANE_IDLE_SECS=10; LANE_IDLE_LOG="$2/asleep.log"; : > "$LANE_IDLE_LOG"
lane_timeout 60 sleep 20 > "$LANE_IDLE_LOG" 2>&1
EOT
. "$REPO/pa/scripts/free-stack/lane-run.sh"
bash "$SCR/asleep.sh" "$REPO" "$SCR" & P=$!; sleep 3
tree="$P $(lane_descendants "$P" | tr '\n' ' ')"; kill -STOP $tree; sleep 13; kill -CONT $tree; wait "$P"; rc=$?
[ "$rc" = 0 ] && [ ! -f "$SCR/asleep.status" ] && ok "S5 time asleep is not idle time" || bad "S5 a helper was stopped because the computer slept"
if [ "$FAILS" -eq 0 ]; then rm -rf "$SCR"; echo "ALL TESTS PASSED"; else echo "$FAILS failed (scratch left at $SCR)"; exit 1; fi
