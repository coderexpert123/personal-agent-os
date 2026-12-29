# lane-run.sh -- the run mechanics lane.sh and lane-v2.sh share: timestamps, pid liveness, bounded
# runs with early stops, and reading a brief's final verdict. Sourced, never executed.
# The verdict readers call ratelimited() and declared_report() of the sourcing runner.

# Helpers get no saved password (operator 2026-12-29): a lane started from a conversation inherits the
# assistant's whole secrets.env, and `pa hop` passes its environment on. Same name rule as worker-exec's
# CREDENTIAL_NAME_RE. Kept: the two keys the Claude wrappers log in and search with (without them zclaude
# loads all of secrets.env itself), and limits such as CLAUDE_CODE_MAX_OUTPUT_TOKENS.
LANE_CREDENTIAL_RE='KEY|TOKEN|SECRET|PASS|CREDENTIAL|PRIVATE'
lane_drop_credentials() {
  local n
  for n in $(compgen -e | grep -iE "$LANE_CREDENTIAL_RE"); do
    case "$n" in ZHIPU_API_KEY|TAVILY_API_KEY|*_TOKENS) ;; *) unset "$n" 2>/dev/null;; esac
  done
  return 0
}
lane_drop_credentials

pid_alive() { # $1 = pid; /proc where it exists (Git Bash MSYS pids), else kill -0 (macOS has no /proc)
  [ -n "${1:-}" ] || return 1
  if [ -d /proc/self ]; then [ -d "/proc/$1" ]; else kill -0 "$1" 2>/dev/null; fi
}
lane_ts_ms() { # YYYY-MM-DDTHH:MM:SS.mmmZ without relying on GNU %N
  local t; t="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ 2>/dev/null)"
  case "$t" in *[0-9].[0-9][0-9][0-9]Z) printf '%s' "$t"; return 0;; esac
  printf '%s.000Z' "$(date -u +%Y-%m-%dT%H:%M:%S)"
}
lane_descendants() { # every pid below $1 (`ps -ef` columns 2/3 = pid/ppid on macOS, Linux and Git Bash)
  ps -ef 2>/dev/null | awk -v root="$1" 'NR>1 {kids[$3]=kids[$3] " " $2}
    END {q=root; while (q!="") {n=split(q,a," "); q=""; for (i=1;i<=n;i++) {m=split(kids[a[i]],b," "); for (j=1;j<=m;j++) {print b[j]; q=q " " b[j]}}}}'
}
lane_net_bytes() { # "<pid> <bytes received>" per TCP socket; nothing where neither tool can say
  if command -v ss >/dev/null 2>&1; then
    ss -tinp 2>/dev/null | awk '/^[^ \t]/ {pid=0; if (match($0, /pid=[0-9]+/)) pid=substr($0, RSTART+4, RLENGTH-4); print pid, 0; next}
      match($0, /bytes_received:[0-9]+/) {print pid, substr($0, RSTART+15, RLENGTH-15)}'
  else # macOS: nettop rows are "<name>.<pid>,<bytes>,". Not netstat: `netstat -p tcp` listed no rows at all on 2026-12-29
    nettop -P -L 1 -x -n -J bytes_in 2>/dev/null | awk -F, 'NR>1 && NF>2 {pid=$(NF-2); sub(/.*\./, "", pid); print pid, $(NF-1)}'
  fi
}
lane_signs() { # $1 = pid; "<pids> <CPU seconds> <bytes received>" of it and everything below it; '' where this system cannot say
  local all cpu net; all=",$1,$(lane_descendants "$1" | sort -n | tr '\n' ',')"
  cpu="$(ps -A -o pid=,time= 2>/dev/null | awk -v all="$all" 'index(all, "," $1 ",") {
      t=$2; d=0; if (split(t,x,"-")==2) {d=x[1]; t=x[2]}
      n=split(t,p,":"); s=0; for (i=1;i<=n;i++) s=s*60+p[i]; sum+=s+d*86400; seen=1 }
    END {if (seen) printf "%.2f", sum}')"
  net="$(lane_net_bytes | awk -v all="$all" 'index(all, "," $1 ",") {sum+=$2} END {if (NR) printf "%.0f", sum}')"
  [ -n "$cpu" ] && [ -n "$net" ] && printf '%s %s %s' "$all" "$cpu" "$net"
}
lane_end_tree() { # TERM $1 and everything below it, KILL what is left after 5 s
  local pids; pids="$1 $(lane_descendants "$1" | tr '\n' ' ')"
  kill -TERM $pids 2>/dev/null; sleep 5; kill -KILL $pids 2>/dev/null
}
lane_timeout() { # $1 = seconds, rest = command; exit 124 on timeout (GNU timeout semantics)
  # LANE_STOP_LOG + LANE_STOP_RE, or LANE_IDLE_LOG, set by the caller for one call also end the
  # command early (lane_stop_watch); left unset, nothing changes.
  local tp rc
  if command -v timeout >/dev/null 2>&1; then timeout "$@" <&0 & tp=$!; lane_stop_watch "$tp"; wait "$tp"; rc=$?; lane_stop_reap; return $rc; fi
  if command -v gtimeout >/dev/null 2>&1; then gtimeout "$@" <&0 & tp=$!; lane_stop_watch "$tp"; wait "$tp"; rc=$?; lane_stop_reap; return $rc; fi
  local secs="$1"; shift
  "$@" &
  local cpid=$! flag="${TMPDIR:-/tmp}/lane-timeout.$$.$RANDOM" wpid
  lane_stop_watch "$cpid"
  ( sleep "$secs"; : > "$flag"; kill -TERM "$cpid" 2>/dev/null; sleep 5; kill -KILL "$cpid" 2>/dev/null ) >/dev/null 2>&1 &
  wpid=$!
  wait "$cpid"; rc=$?
  kill "$wpid" 2>/dev/null; wait "$wpid" 2>/dev/null
  lane_stop_reap
  if [ -f "$flag" ]; then rm -f "$flag"; return 124; fi
  return $rc
}
lane_stop_watch() { # $1 = pid; end it early on a matching log line, or when it has hung
  # Hung = for LANE_IDLE_SECS (default 15 min) the log did not grow, no process under it started or
  # ended, it used under 1% of one CPU AND it received under 50 bytes/s: four free helpers once sat
  # idle until the 90 min cap. The network counts because some helpers print only at the very end: a
  # slow model's long answer shows nowhere else (measured: 0.2% CPU at 10 words/s). Any sign of life
  # restarts the clock; where a sign cannot be read, nothing is judged hung.
  LANE_STOP_WPID=""
  [ -n "${LANE_IDLE_LOG:-}" ] || { [ -n "${LANE_STOP_LOG:-}" ] && [ -n "${LANE_STOP_RE:-}" ]; } || return 0
  ( limit="${LANE_IDLE_SECS:-900}"; every=$((limit / 10)); [ "$every" -gt 30 ] && every=30; [ "$every" -ge 1 ] || every=1
    step="$every"; [ -n "${LANE_STOP_RE:-}" ] && [ "$step" -gt 2 ] && step=2
    size0=""; pids0=""; cpu0=0; net0=0; idle=0; due=0
    while kill -0 "$1" 2>/dev/null; do
      if [ -n "${LANE_STOP_RE:-}" ] && grep -aqE "$LANE_STOP_RE" "$LANE_STOP_LOG" 2>/dev/null; then
        trap '' TERM; lane_end_tree "$1"; exit 0
      fi
      if [ -n "${LANE_IDLE_LOG:-}" ] && [ "$due" -le 0 ]; then
        due="$every"; size="$(wc -c < "$LANE_IDLE_LOG" 2>/dev/null | tr -d ' ')"
        read -r pids cpu net <<< "$(lane_signs "$1")"
        if [ -z "$net" ]; then idle=0
        elif [ "$size" != "$size0" ] || [ "$pids" != "$pids0" ] || awk -v c="$cpu0" -v d="$cpu" -v n="$net0" -v m="$net" -v w="$limit" \
            'BEGIN{exit !(d-c > w/100 || m-n > w*50 || n-m > w*50)}'; then
          size0="$size"; pids0="$pids"; cpu0="$cpu"; net0="$net"; idle=0
        else
          # Counted in checks made, not by the clock: a computer that slept is not a helper that hung.
          idle=$((idle + every))
          if [ "$idle" -ge "$limit" ]; then
            echo "$(date +%H:%M:%S) STALLED ${brief:-?} — no output and no activity for ${limit}s; run stopped" >> "$STATUS"
            trap '' TERM; lane_end_tree "$1"; exit 0
          fi
        fi
      fi
      sleep "$step"; due=$((due - step))
    done ) >/dev/null 2>&1 &
  LANE_STOP_WPID=$!
}
lane_stop_reap() { # ends the watcher lane_stop_watch started, if any (one already stopping a run finishes first)
  [ -n "${LANE_STOP_WPID:-}" ] && { kill "$LANE_STOP_WPID" 2>/dev/null; wait "$LANE_STOP_WPID" 2>/dev/null; }
  LANE_STOP_WPID=""; return 0
}

# ---- a brief's final verdict: in the run log, or in the REPORT file this run wrote ------------
LANE_VERDICT_LINE_RE='^\*{0,2}(VERDICT|Verdict)\*{0,2}: *\*{0,2}(PASS|FAIL)|^\*{0,2}(BUILD DONE|BUILD BLOCKED|NOT READY TO BUILD|READY TO BUILD|NOT SAFE)'
brief_report() { # $1 = brief; its declared REPORT path, else <brief>-REPORT.md beside the brief
  local r; r="$(declared_report "$1")"; printf '%s' "${r:-$BRIEFS/$1-REPORT.md}"
}
report_mark() { # $1 = report path; changes whenever the content does ('' while absent)
  [ -f "$1" ] && cksum < "$1"; return 0
}
brief_verdict() { # $1 = run log, $2 = report, $3 = report_mark before the run; prints the file holding the verdict, 1 = none
  if tail -n 150 "$1" | grep -qE "^(\*\*)?(VERDICT|Verdict)[:*]|^## VERDICT|^## FINAL|BUILD DONE|BUILD BLOCKED|READY TO BUILD|NOT READY|VERDICT: (PASS|FAIL)"; then
    # A finished brief may quote a rate-limit text; a run the limit actually cut off does not END on its verdict.
    if ! ratelimited "$1" || grep -v '^[[:space:]]*$' "$1" | tail -n 5 | grep -qE "$LANE_VERDICT_LINE_RE"; then printf '%s' "$1"; return 0; fi
  fi
  # Some helpers write the verdict only into the report. A report left over from an earlier run does not count.
  # (when this run only added to it, the verdict must stand in the added part: a cancelled run leaves "VERDICT: FAIL" there).
  local old="${3##* }"
  [ -f "$2" ] && [ "$(report_mark "$2")" != "$3" ] || return 1
  [ -n "$old" ] && [ "$(head -c "$old" "$2" | cksum)" = "$3" ] || old=0
  tail -c "+$((old + 1))" "$2" | tail -n 20 | grep -qE "$LANE_VERDICT_LINE_RE" || return 1
  printf '%s' "$2"
}
verdict_failing() { # $1 = the file brief_verdict named, $2 = run log
  if [ "$1" = "$2" ]; then tail -n 150 "$1" | grep -qE "^\*{0,2}(VERDICT: FAIL|BUILD BLOCKED|NOT READY TO BUILD|NOT SAFE)"
  else grep -E "$LANE_VERDICT_LINE_RE" "$1" | tail -n 1 | grep -qE "FAIL|BLOCKED|NOT READY|NOT SAFE"; fi
}
