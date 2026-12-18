#!/usr/bin/env bash
# stop-lane.sh <label> — the ONE way to stop a free-stack lane on purpose.
# A bare kill or taskkill looks like a crash to the lane-silence-watchdog and
# it starts the lane again; this script FIRST marks the record cancelled
# (through lane-registry.mjs finish, under the same named lock
# lane-register.sh uses) and ONLY THEN ends the runner — so by the time the
# process dies the watchdog already sees a terminal record.
#
# Order and safety:
#   1. lane-launches.json[<label>] must exist; unknown label -> exit 2.
#      A record already in a terminal state (done / cancelled /
#      exhausted_retries) is a no-op: one line, exit 0.
#   2. LANE_REG_STATE=cancelled LANE_REG_OUTCOME=stopped via
#      lane-registry.mjs finish (node), under filelock.sh named lock
#      "lane-launches" — identical to the runner's own finish path.
#   3. THEN the runner ends. The pid and queue are read AGAIN after the mark:
#      the watchdog may have relaunched the lane in between, and the record
#      now is what matters. Ownership is verified BEFORE any signal: the
#      process must be a lane.sh / lane-v2.sh run of THIS queue, compared as
#      real paths (the launcher may record a C:/... queue while the process
#      was started with /tmp/...). A recycled pid is never killed.
#      Two pid spaces are never mixed: the record holds the WINDOWS pid on
#      Windows, so `kill` only ever gets the MSYS pid that owns it,
#      `taskkill //PID` only ever gets the Windows pid, and /proc/<n> only
#      ever gets an MSYS pid. Directly before taskkill both are re-checked.
#      TERM first (the lane's own trap marks it cancelled and cleans up the
#      children), up to 20 s, then the process tree is forced down.
#      After the runner is dead its helper children must be dead too, and the
#      record must still say cancelled (the runner's own ending may have
#      written done/halted over it: it is marked cancelled again).
#      A record with no usable pid is matched by its queue against live lane
#      runners (the relaunch may have replaced the pid); with no live runner
#      found there is nothing to stop. A record with an EMPTY queue is never
#      signalled: no runner can be verified against it.
#   Windows Git Bash and macOS bash 3.2.
#
#   stop-lane.sh <label>        exit 0 stopped (or already finished, or no live runner)
#                               exit 2 unknown label
#                               exit 3 registry could not be marked
#                               exit 4 the runner could not be verified or stopped
set -u
SL_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) SL_OS=windows;; *) SL_OS=posix;; esac

LABEL="${1:-}"
if [ -z "$LABEL" ]; then
  echo "usage: stop-lane.sh <label>" >&2
  exit 2
fi
HOME_DIR="${PA_HOME:-$HOME/.pa}"
REG_FILE="$HOME_DIR/lane-launches.json"

command -v node >/dev/null 2>&1 || { echo "stop-lane: node not on PATH" >&2; exit 3; }

_win() { cygpath -m "$1" 2>/dev/null || printf '%s' "$1"; }
REG_WIN="$(_win "$REG_FILE")"          # resolved once: each cygpath fork costs ~0.3 s in Git Bash
SL_HERE_WIN="$(_win "$SL_HERE")"

# --- 1. read the record (node: the file's writer is node anyway) -----------
read_rec() { # the label's record as JSON ("null" when absent/unreadable)
  SL_LABEL="$LABEL" SL_FILE="$REG_WIN" node -e '
    const fs = require("fs");
    const file = process.env.SL_FILE, label = process.env.SL_LABEL;
    let rec = null;
    try {
      const body = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
      const all = JSON.parse(body);
      if (all && typeof all === "object" && !Array.isArray(all)) rec = all[label] ?? null;
    } catch {}
    process.stdout.write(JSON.stringify(rec));
  '
}
rec_field() { # $1 = record JSON, $2 = field; pid is normalized to an integer, 0 when unusable
  SL_JSON="$1" SL_FIELD="$2" node -e '
    const r = JSON.parse(process.env.SL_JSON);
    const f = process.env.SL_FIELD;
    if (f === "pid") {
      const p = Number(r.pid);
      process.stdout.write(Number.isInteger(p) && p > 0 ? String(p) : "0");
    } else {
      process.stdout.write(String(r[f] || ""));
    }
  '
}

REC_JSON="$(read_rec)"
[ "$REC_JSON" = "null" ] && { echo "stop-lane: unknown lane label '$LABEL'"; exit 2; }
[ -n "$REC_JSON" ] || { echo "stop-lane: unknown lane label '$LABEL'"; exit 2; }

STATE="$(rec_field "$REC_JSON" state)"
case "$STATE" in
  done|cancelled|exhausted_retries)
    echo "stop-lane: lane '$LABEL' already finished (state $STATE); nothing to stop"
    exit 0
    ;;
esac
PID="$(rec_field "$REC_JSON" pid)"
QUEUE="$(rec_field "$REC_JSON" queue)"

# --- 2. FIRST mark the record cancelled (same lock + writer the runner uses)
. "$SL_HERE/filelock.sh"
mark_cancelled_now() {
  local rc=0
  if ! named_lock_acquire "lane-launches" 10; then
    echo "stop-lane: registry lock busy >10s; lane '$LABEL' NOT stopped" >&2
    return 3
  fi
  LANE_REG_FILE="$REG_WIN" LANE_REG_LABEL="$LABEL" \
  LANE_REG_STATE="cancelled" LANE_REG_OUTCOME="stopped" \
    node "$SL_HERE_WIN/lane-registry.mjs" finish || rc=$?
  named_lock_release
  if [ "$rc" -ne 0 ]; then
    echo "stop-lane: could not mark lane '$LABEL' cancelled (rc=$rc); NOT stopping it" >&2
    return 3
  fi
  return 0
}

# Re-assert cancelled AFTER the runner is dead: its own ending may have
# written done / halted over the pre-mark (it did not know it was stopped).
remark_cancelled_if_needed() {
  local st rc=0
  st="$(SL_FILE="$REG_WIN" SL_LABEL="$LABEL" node -e '
    const fs = require("fs");
    try {
      const all = JSON.parse(fs.readFileSync(process.env.SL_FILE, "utf8").replace(/^﻿/, ""));
      const r = all && all[process.env.SL_LABEL];
      process.stdout.write(r ? String(r.state || "") : "missing");
    } catch { process.stdout.write("missing"); }
  ')"
  [ "$st" = "cancelled" ] && return 0
  if ! named_lock_acquire "lane-launches" 10; then
    echo "stop-lane: registry lock busy >10s; record left as '$st'" >&2
    return 3
  fi
  LANE_REG_FILE="$REG_WIN" LANE_REG_LABEL="$LABEL" \
  LANE_REG_STATE="cancelled" LANE_REG_OUTCOME="stopped" \
    node "$SL_HERE_WIN/lane-registry.mjs" finish || rc=$?
  named_lock_release
  [ "$rc" -eq 0 ] || { echo "stop-lane: could not re-mark lane '$LABEL' cancelled (rc=$rc)" >&2; return 3; }
  return 0
}

mark_cancelled_now || exit $?

# H1: the watchdog may have relaunched the lane while the record was being
# marked. Read pid and queue AGAIN and use THESE: the record now is the run
# that has to end, not the copy read before the mark.
REC_JSON="$(read_rec)"
[ "$REC_JSON" = "null" ] && REC_JSON="{}"
PID="$(rec_field "$REC_JSON" pid)"
QUEUE="$(rec_field "$REC_JSON" queue)"

# --- 3. THEN end the runner -------------------------------------------------
RUNNER_DEAD=0
STOPPED_MSG=""   # every ending sets it; still empty at the end = the stop broke off midway

pid_alive() { # $1 = MSYS pid on Windows, native pid on posix (NEVER a Windows pid)
  [ -n "${1:-}" ] || return 1
  if [ "$SL_OS" = windows ]; then [ -d "/proc/$1" ]; else kill -0 "$1" 2>/dev/null; fi
}

sl_descendants() { # every pid below $1 (ps -ef cols 2/3 = pid/ppid on macOS, Linux, Git Bash)
  ps -ef 2>/dev/null | awk -v root="$1" 'NR>1 {kids[$3]=kids[$3] " " $2}
    END {q=root; while (q!="") {n=split(q,a," "); q=""; for (i=1;i<=n;i++) {m=split(kids[a[i]],b," "); for (j=1;j<=m;j++) {print b[j]; q=q " " b[j]}}}}'
}

descendant_pairs() { # "MSYS_PID:WINPID" for every pid below $1 (WINPID empty off Windows)
  local k w
  for k in $(sl_descendants "$1"); do
    w=""
    [ "$SL_OS" = windows ] && w="$(winpid_of "$k")"
    printf '%s:%s\n' "$k" "$w"
  done
}

proc_cmdline_args() { # $1 = MSYS pid; one argument per line (NUL-separated on Git Bash)
  local p="$1" f="/proc/$p/cmdline" arg
  if [ -r "$f" ]; then
    # bash's own read: no fork per process (a Git Bash fork is ~0.1 s)
    while IFS= read -r -d '' arg; do printf '%s\n' "$arg"; done < "$f"
    return 0
  fi
  ps -p "$p" -o args= 2>/dev/null | tr ' ' '\n'
}

winpid_of() { # $1 = MSYS pid -> its Windows pid ('' when unknown); no fork
  local w=""
  read -r w < "/proc/$1/winpid" 2>/dev/null || true
  printf '%s' "${w%$'\r'}"
}

proc_cwd() { readlink "/proc/$1/cwd" 2>/dev/null || true; }

cmp_path() { # $1 = path, $2 = cwd for relative paths; ONE comparable lowercase form
  local path="$1" cwd="${2:-}" d b
  case "$path" in
    /*|[A-Za-z]:/*|[A-Za-z]:\\*) ;;
    *) [ -n "$cwd" ] && path="$cwd/$path" ;;
  esac
  if [ "$SL_OS" = windows ]; then
    path="$(cygpath -am "$path" 2>/dev/null || printf '%s' "$path")"
  else
    # absolute PHYSICAL directory: /tmp and /private/tmp are the same place
    b="${path##*/}"; d="${path%/*}"; [ "$d" = "$path" ] && d="."
    path="$( (cd "$d" 2>/dev/null && printf '%s/%s' "$(pwd -P)" "$b") || printf '%s' "$path" )"
  fi
  printf '%s' "$path" | tr '\\' '/' | tr 'A-Z' 'a-z'
}

is_lane_runner() { # $1 = MSYS/native pid; must BE a lane runner of THIS queue
  local p="$1" cwd arg base want="" found_lane=0
  local -a argv=()   # must be set: under `set -u` the length of an unset array aborts the script
  [ -n "$p" ] || return 1
  if [ "$SL_OS" = windows ]; then
    [ -d "/proc/$p" ] || return 1
  else
    kill -0 "$p" 2>/dev/null || return 1
  fi
  # The argv, read ONCE with bash builtins: no command substitution and no
  # fork per process (find_live_runner calls this for every pid on the box).
  if [ "$SL_OS" = windows ] && [ -r "/proc/$p/cmdline" ]; then
    while IFS= read -r -d '' arg; do argv[${#argv[@]}]="$arg"; done < "/proc/$p/cmdline"
  else
    while IFS= read -r arg; do argv[${#argv[@]}]="$arg"; done <<EOF
$(ps -p "$p" -o args= 2>/dev/null | tr ' ' '\n')
EOF
  fi
  # Cheapest test first: a lane script must be among the arguments at all.
  # (The queue compare below forks cygpath per argument on Windows, ~0.3 s
  # each, so it must never run for every process on the machine.)
  for arg in ${argv[@]+"${argv[@]}"}; do
    [ -n "$arg" ] || continue
    base="${arg##*[\\/]}"
    case "$base" in
      [Ll][Aa][Nn][Ee].[Ss][Hh]|[Ll][Aa][Nn][Ee]-[Vv]2.[Ss][Hh]) found_lane=1 ;;
    esac
  done
  [ "$found_lane" = 1 ] || return 1
  [ -n "$QUEUE" ] || return 0
  want="$(cmp_path "$QUEUE" "")"
  cwd="$(proc_cwd "$p")"
  for arg in ${argv[@]+"${argv[@]}"}; do
    [ -n "$arg" ] || continue
    [ "$(cmp_path "$arg" "$cwd")" = "$want" ] && return 0
  done
  return 1
}

list_pids() { # every pid in this platform's pid space (MSYS pids on Windows)
  if [ "$SL_OS" = windows ]; then
    local d
    for d in /proc/[0-9]*; do printf '%s\n' "${d#/proc/}"; done
  else
    ps -ef 2>/dev/null | awk 'NR>1 {print $2}'
  fi
}

find_live_runner() { # the OLDEST live lane runner of $QUEUE ('' if none)
  local p best=""
  for p in $(list_pids); do
    is_lane_runner "$p" || continue
    if [ -z "$best" ] || [ "$p" -lt "$best" ]; then best="$p"; fi
  done
  printf '%s' "$best"
}

msys_of_winpid() { # $1 = a WINDOWS pid; prints the MSYS pid that owns it ('' if none)
  local w="$1" d m v
  for d in /proc/[0-9]*/winpid; do
    [ -r "$d" ] || continue
    v=""
    read -r v < "$d" 2>/dev/null || continue   # builtin: no fork per process
    [ "${v%$'\r'}" = "$w" ] || continue
    m="${d#/proc/}"; m="${m%/winpid}"; printf '%s' "$m"; return 0
  done
  return 0
}

win_task_present() { # $1 = WINDOWS pid; 0 = present, 1 = gone, 2 = could not ask
  local out
  out="$(tasklist //FI "PID eq $1" //NH //FO CSV 2>/dev/null)" || return 2
  case "$out" in *"\"$1\""*) return 0;; esac
  return 1
}

wait_dead() { # $1 = MSYS/native pid; wait up to ~20 s for it to die
  local i=0
  while pid_alive "$1" && [ $i -lt 100 ]; do sleep 0.2; i=$((i+1)); done
  pid_alive "$1" && return 1 || return 0
}

stop_helpers() { # $1 = "MSYS:WINPID" pairs captured before the signal
  local pair k w cur i
  for pair in $1; do
    k="${pair%%:*}"; w="${pair#*:}"
    pid_alive "$k" || continue
    if [ "$SL_OS" = windows ] && [ -n "$w" ]; then
      # the pid must still be the same process before it is touched
      cur="$(cat "/proc/$k/winpid" 2>/dev/null | tr -d ' \r\n')"
      [ "$cur" = "$w" ] || continue
    fi
    i=0; while pid_alive "$k" && [ $i -lt 25 ]; do sleep 0.2; i=$((i+1)); done
    pid_alive "$k" || continue
    if [ "$SL_OS" = windows ] && [ -n "$w" ]; then
      # H4: re-check DIRECTLY before the taskkill that this MSYS pid still owns
      # the captured Windows pid (a recycled pid must never be killed).
      cur="$(cat "/proc/$k/winpid" 2>/dev/null | tr -d ' \r\n')"
      [ "$cur" = "$w" ] || continue
      taskkill //T //F //PID "$w" >/dev/null 2>&1 || true
    fi
    kill -KILL "$k" 2>/dev/null || true
    i=0; while pid_alive "$k" && [ $i -lt 25 ]; do sleep 0.2; i=$((i+1)); done
    if pid_alive "$k"; then
      STOPPED_MSG="marked cancelled; the runner is gone but helper pid $k is still alive"
      return 1
    fi
  done
  return 0
}

stop_windows() {
  local win="$PID" mp kids pr
  mp="$(msys_of_winpid "$win")"
  if [ -z "$mp" ]; then
    win_task_present "$win"; pr=$?
    case "$pr" in
      1) RUNNER_DEAD=1; STOPPED_MSG="marked cancelled; the recorded pid $win is already gone"; return 0;;
      2) STOPPED_MSG="marked cancelled, but pid $win could not be verified (tasklist failed) — no signal sent"; return 4;;
      *) STOPPED_MSG="marked cancelled, but pid $win is alive and no shell process owns it — cannot verify it is this lane's runner, no signal sent"; return 4;;
    esac
  fi
  if ! is_lane_runner "$mp"; then
    STOPPED_MSG="marked cancelled; pid $win (shell pid $mp) is not a lane runner of this label — refusing to signal a foreign process"
    return 4
  fi
  kids="$(descendant_pairs "$mp")"
  kill -TERM "$mp" 2>/dev/null || true
  if wait_dead "$mp"; then
    RUNNER_DEAD=1
    STOPPED_MSG="stopped the runner (pid $win) after TERM"
    stop_helpers "$kids" || return 4
    return 0
  fi
  # still alive: re-verify BOTH pid spaces, then force the WINDOWS tree
  if [ "$(winpid_of "$mp")" != "$win" ] || ! is_lane_runner "$mp"; then
    STOPPED_MSG="marked cancelled, but pid $win could not be re-verified as this lane's runner — not forced"
    return 4
  fi
  taskkill //T //F //PID "$win" >/dev/null 2>&1 || true
  wait_dead "$mp" || true
  if pid_alive "$mp"; then kill -KILL "$mp" 2>/dev/null || true; wait_dead "$mp" || true; fi
  if pid_alive "$mp"; then
    STOPPED_MSG="marked cancelled, but the runner (pid $win) is still alive"
    return 4
  fi
  RUNNER_DEAD=1
  STOPPED_MSG="stopped the runner (pid $win) with a forced kill"
  stop_helpers "$kids" || return 4
  return 0
}

stop_posix() {
  local kids k
  if ! is_lane_runner "$PID"; then
    STOPPED_MSG="marked cancelled; pid $PID is not a lane runner of this label — refusing to signal a foreign process"
    return 4
  fi
  kids="$(descendant_pairs "$PID")"
  kill -TERM "$PID" 2>/dev/null || true
  if wait_dead "$PID"; then
    RUNNER_DEAD=1
    STOPPED_MSG="stopped the runner (pid $PID) after TERM"
    stop_helpers "$kids" || return 4
    return 0
  fi
  is_lane_runner "$PID" || { STOPPED_MSG="marked cancelled, but pid $PID could not be re-verified as this lane's runner — not forced"; return 4; }
  for k in $(sl_descendants "$PID"); do kill -KILL "$k" 2>/dev/null || true; done
  kill -KILL "$PID" 2>/dev/null || true
  if ! wait_dead "$PID"; then
    STOPPED_MSG="marked cancelled, but the runner (pid $PID) is still alive"
    return 4
  fi
  RUNNER_DEAD=1
  STOPPED_MSG="stopped the runner (pid $PID) with a forced kill"
  stop_helpers "$kids" || return 4
  return 0
}

# Success is only ever set explicitly: a shell error aborts this block midway
# and must not leave a success code behind.
RC_STOP=4
if [ -z "$QUEUE" ]; then
  # H3: with no recorded queue, no runner can be verified against the record.
  STOPPED_MSG="marked cancelled; the runner could not be verified (the record holds no queue) — no signal sent"
  RC_STOP=4
elif [ "$PID" -le 0 ]; then
  # H2: the recorded pid is missing/unusable. A relaunched runner may still be
  # alive: find it by the queue it was started with, and stop it as usual.
  # A search that broke off is not "nothing found" (an abort here once read as success).
  if ! RUNNER_MSYS="$(find_live_runner)"; then
    STOPPED_MSG="marked cancelled, but the search for a live runner failed — no signal sent"
    RC_STOP=4
  elif [ -z "$RUNNER_MSYS" ]; then
    STOPPED_MSG="marked cancelled; no live runner found"
    RC_STOP=0
  elif [ "$SL_OS" = windows ]; then
    PID="$(winpid_of "$RUNNER_MSYS")"
    if [ -z "$PID" ]; then
      STOPPED_MSG="marked cancelled; the live runner (shell pid $RUNNER_MSYS) has no Windows pid — no signal sent"
      RC_STOP=4
    else
      stop_windows; RC_STOP=$?
    fi
  else
    PID="$RUNNER_MSYS"
    stop_posix; RC_STOP=$?
  fi
elif [ "$SL_OS" = windows ]; then
  stop_windows; RC_STOP=$?
else
  stop_posix; RC_STOP=$?
fi

if [ "$RUNNER_DEAD" = 1 ]; then
  if ! remark_cancelled_if_needed; then
    [ "$RC_STOP" -eq 0 ] && RC_STOP=3
  fi
fi

if [ -z "$STOPPED_MSG" ]; then
  # A shell error aborts a function without an exit code of its own: never report that as stopped.
  STOPPED_MSG="marked cancelled, but the stop broke off midway — check whether its runner is still alive"
  RC_STOP=4
fi
echo "stop-lane: lane '$LABEL' $STOPPED_MSG"
exit "$RC_STOP"
