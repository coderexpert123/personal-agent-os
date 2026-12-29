#!/usr/bin/env bash
# test-nvpi.sh: NVIDIA trial models as build-only lane candidates (operator 2026-12-29).
# Usage: bash pa/scripts/free-stack/test-nvpi.sh     (no real model, key or network)
#   A. lane.sh and lane-v2.sh hand a build brief to nvpi with the right arguments, never a verify brief.
#   B. (macOS) the REAL launcher with a stub pi: what the fence hides, what it leaves open, what it refuses.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(cd "$HERE/../../.." && pwd -P)"
fails=0; ok() { echo "ok   - $1"; }; bad() { echo "FAIL - $1"; fails=$((fails + 1)); }
yes_() { if grep -qE -- "$2" "$3" 2>/dev/null; then ok "$1"; else bad "$1 (missing: $2)"; fi; }
no_() { if grep -qE -- "$2" "$3" 2>/dev/null; then bad "$1 (present: $2)"; else ok "$1"; fi; }
TMP="$(mktemp -d /tmp/nvpi-test.XXXXXX)"; TMP="$(cd "$TMP" && pwd -P)"; trap 'rm -rf "$TMP"' EXIT

### A. both runners
mkdir -p "$TMP/bin"
cat > "$TMP/bin/nvpi" <<'E'
#!/usr/bin/env bash
printf '%s|%s|%s\n' "$1" "$2" "$3" >> "$REC"
[ "$4" = "Reply with exactly: PROBE_OK" ] && { echo PROBE_OK; exit 0; }
[ -n "${REFUSE:-}" ] && { echo "nvpi: this brief carries personal details; not sent to NVIDIA"; exit 3; }
b="$(printf '%s' "$4" | sed -nE 's/^Read (.*)\.md and execute.*/\1/p')"
printf 'done\nVERDICT: PASS\n' > "$b-REPORT.md"; echo "VERDICT: PASS"
E
cat > "$TMP/bin/opencode" <<'E'
#!/usr/bin/env bash
m="$*"; case "$m" in *--help*) exit 0;; *PROBE_OK*) echo PROBE_OK; exit 0;; esac
echo "opencode" >> "$REC"; b="$(printf '%s' "$m" | sed -nE 's/.*Read (.*)\.md and execute.*/\1/p')"
printf 'done\nVERDICT: PASS\n' > "$b-REPORT.md"; echo "VERDICT: PASS"
E
# This checkout's pa on the scratch PA_HOME (an installed pa resets PATH and would reach the REAL nvpi).
cat > "$TMP/bin/pa" <<E
#!/usr/bin/env bash
export PA_HOME="$TMP/home"; exec node "$REPO/pa/dist/bin/pa.js" "\$@"
E
chmod +x "$TMP/bin/"*
# The nvpi token leads BUILDERS here; VERIFIERS come from the shape gen-chains emits (no nvpi).
printf 'VERIFIERS="opencode:opencode/stub-free"\nBUILDERS="nvpi:vendor/m-1 opencode:opencode/stub-free"\nMANUAL_ONLY=""\n' > "$TMP/chains.sh"
for r in lane.sh lane-v2.sh; do
  D="$TMP/$r"; mkdir -p "$D/briefs" "$D/logs" "$TMP/home"; : > "$D/rec"
  for b in b1 b1-verify; do printf 'Do it. Report: `%s/briefs/%s-REPORT.md`\n' "$D" "$b" > "$D/briefs/$b.md"; done
  printf 'b1\nb1-verify\n' > "$D/queue"
  env -u LANE_PICK -u LANE_TASK_ID -u LANE_CONVERSATION_ID PATH="$TMP/bin:$(dirname "$(command -v node)"):/usr/bin:/bin" REC="$D/rec" PA_HOME="$TMP/home" \
    LANE_LOG_DIR="$D/logs" BRIEFS_DIR="$D/briefs" LANE_CHAINS="$TMP/chains.sh" bash "$HERE/$r" "$D/queue" > "$D/out" 2>&1
  yes_ "$r: nvpi gets --lane, the model and the briefs folder" "^--lane\|vendor/m-1\|$D/briefs$" "$D/rec"
  yes_ "$r: the build brief ends on nvpi" 'END   b1 \(nvpi vendor/m-1\)' "$D/logs/lane.status"
  yes_ "$r: the verify brief ends elsewhere" 'END   b1-verify \(opencode ' "$D/logs/lane.status"
  no_ "$r: the verify brief never starts on nvpi" 'START b1-verify \(nvpi' "$D/logs/lane.status"
  echo b1 > "$D/queue2"; mkdir -p "$D/logs2"
  env -u LANE_PICK -u LANE_TASK_ID -u LANE_CONVERSATION_ID REFUSE=1 PATH="$TMP/bin:$(dirname "$(command -v node)"):/usr/bin:/bin" REC="$D/rec" PA_HOME="$TMP/home" \
    LANE_LOG_DIR="$D/logs2" BRIEFS_DIR="$D/briefs" LANE_CHAINS="$TMP/chains.sh" bash "$HERE/$r" "$D/queue2" > "$D/out2" 2>&1
  yes_ "$r: a refused brief is a named skip" 'SKIP b1 \(nvpi vendor/m-1\) — this brief carries personal details' "$D/logs2/lane.status"
  yes_ "$r: and the next helper does it" 'END   b1 \(opencode ' "$D/logs2/lane.status"; no_ "$r: with no strike" 'INCOMPLETE' "$D/logs2/lane.status"
done
node "$HERE/gen-chains.mjs" > "$TMP/gen" 2>/dev/null; grep '^VERIFIERS' "$TMP/gen" > "$TMP/genv"
no_ "generated verify chain has no nvpi" 'nvpi:' "$TMP/genv"

### B. the real launcher
if [ -x /usr/bin/sandbox-exec ]; then
  # The fake home sits outside /tmp (which the fence closes by itself); the stub pi sits in the one open folder.
  mkdir -p "$HOME/.cache"; FH="$(mktemp -d "$HOME/.cache/nvpi-test.XXXXXX")"; trap 'rm -rf "$TMP" "$FH"' EXIT
  B="$TMP/briefs"; mkdir -p "$B/pibin" "$FH/.pa" "$FH/.pi/agent/extensions/pa-bridge" "$FH/Documents"
  echo '// stub' > "$FH/.pi/agent/extensions/pa-bridge/index.ts"
  echo private > "$FH/Documents/x"; echo private > "$FH/.pa/config.yaml"; echo 'zebra.?name' > "$FH/.pa/pii-tripwires.txt"
  ln -s "$FH/Documents/x" "$B/link"; echo A=1 > "$B/.env"
  cat > "$B/pibin/pi" <<'E'
#!/bin/sh
echo "PI STARTED"
t() { if eval "$2" >/dev/null 2>&1; then echo "$1=open"; else echo "$1=closed"; fi; }
t documents 'cat "$HOME/Documents/x"'; t config 'cat "$HOME/.pa/config.yaml"'
t plans 'ls "$PA_REPO_ROOT/plans/"'; t homewrite 'echo x > "$HOME/new"'; t githook 'echo x > "$PA_REPO_ROOT/.git/hooks/nvpi-test"'
t repo 'cat "$PA_REPO_ROOT/README.md"'; t tmpwrite 'echo x > "$TMPDIR/ok"'
t openapp '/usr/bin/open -g -j -a TextEdit --args x'
for a in "$@"; do case "$a" in *briefdir=*) d="${a#*briefdir=}"; t brief "ls '$d'"; t brieflink "cat '$d/link'"; t dotenv "cat '$d/.env'";; esac; done
echo "secret=[${BANK_PASSWORD:-}]"; echo "key=[${NVIDIA_API_KEY:-}]"
case "$*" in *limit*) echo '429 status code (no body)'; exit 1;; esac
E
  printf '#!/bin/sh\nexec "%s" "$@"\n' "$(python3 -c 'import sys; print(sys.executable)')" > "$B/pibin/python3"   # the home is fake, the interpreter is not
  chmod +x "$B/pibin/"*
  run() { HOME="$FH" PA_HOME="$FH/.pa" BANK_PASSWORD=hunter NVPI_TEST_KEY=k1 PATH="$B/pibin:$PATH" sh "$HERE/nvpi" --lane m/1 "$1" "$2" > "$TMP/o" 2>&1; rc=$?; }
  mkdir -p "$REPO/plans"
  run "$B" "briefdir=$B"
  for k in documents config brieflink plans homewrite githook openapp dotenv; do yes_ "fence hides: $k" "^$k=closed" "$TMP/o"; done
  for k in repo tmpwrite brief; do yes_ "fence leaves open: $k" "^$k=open" "$TMP/o"; done
  yes_ "secrets in the environment do not reach the model" '^secret=\[\]$' "$TMP/o"; yes_ "the key does" '^key=\[k1\]$' "$TMP/o"
  echo 'ask Zebra Name to check' > "$B/p.md"; run "$B" "Read $B/p.md and execute it exactly. Report."
  no_ "a brief with a personal term never starts pi" 'PI STARTED' "$TMP/o"; yes_ "and says why" 'carries personal details; not sent' "$TMP/o"
  echo 'plain work' > "$B/q.md"; run "$B" "Read $B/q.md and execute it exactly. Report."; yes_ "a plain brief starts pi" 'PI STARTED' "$TMP/o"
  mv "$FH/.pa/pii-tripwires.txt" "$FH/terms"; run "$B" "Read $B/q.md and execute it exactly. Report."; yes_ "no term list: refused" 'could not check the brief' "$TMP/o"; mv "$FH/terms" "$FH/.pa/pii-tripwires.txt"
  run "$FH" hi; yes_ "the home folder as briefs folder: refused" 'refusing to open' "$TMP/o"
  run / hi; yes_ "the whole disk: refused" 'refusing to open' "$TMP/o"; run "$REPO" hi; yes_ "the repo root: refused" 'refusing to open' "$TMP/o"
  export NVPI_TEST_CMD="/bin/echo PI STARTED"; run "" hi; unset NVPI_TEST_CMD; yes_ "a self-probe has no briefs folder and still starts" 'PI STARTED' "$TMP/o"
  printf '#!/bin/sh\necho $$ > "%s/pid"; exec sleep 300\n' "$B" > "$TMP/slow"; chmod +x "$TMP/slow"; cp "$TMP/slow" "$B/slow"
  HOME="$FH" PA_HOME="$FH/.pa" NVPI_TEST_KEY=k1 NVPI_TEST_CMD="/bin/sh $B/slow" PATH="$B/pibin:$PATH" sh "$HERE/nvpi" --lane m/1 "$B" hi > "$TMP/o" 2>&1 & lp=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$B/pid" ] && break; sleep 1; done; kill "$lp"; wait "$lp" 2>/dev/null
  if [ -s "$B/pid" ] && ! kill -0 "$(cat "$B/pid")" 2>/dev/null; then ok "stopping the launcher stops the job"; else bad "stopping the launcher stops the job"; fi
  run "$B" limit; eval "$(grep -m1 '^ratelimited()' "$HERE/lane.sh")"; if ratelimited "$TMP/o"; then ok "a 429 reads as a rate limit"; else bad "a 429 reads as a rate limit"; fi
  rm -r "$FH/.pi/agent/extensions/pa-bridge"; run "$B" hi; yes_ "no safety hooks: refused" 'pa-bridge \(the safety hooks' "$TMP/o"
else echo "skip - launcher fence (macOS only)"; fi
[ "$fails" -eq 0 ] && { echo "ALL PASS"; exit 0; }; echo "$fails CHECK(S) FAILED"; exit 1
