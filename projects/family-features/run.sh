#!/bin/sh
# Usage: run.sh <script name> [args...]  -- runs scripts/<name>.py with a suitable Python.
# "vault" and "mail-gate" are the names outside scripts/ (the account's password vault; the one way mail leaves).
dir=$(cd -P "$(dirname "$0")" && pwd)
name=$1
case $name in
  ''|*/*) echo "family-features: unknown script" >&2; exit 2 ;;
  vault) script=$dir/../../pa/scripts/credential_vault.py ;;
  mail-gate) script=$dir/../../pa/scripts/mail_gate.py ;;
  *) script=$dir/scripts/$name.py ;;
esac
if [ ! -f "$script" ]; then
  echo "family-features: unknown script" >&2
  exit 2
fi
shift
home=${PA_HOME:-$HOME/.pa}
if [ -z "$PA_PYTHON" ] || [ ! -x "$PA_PYTHON" ]; then
  envfile="$home/service-env.sh"
  if [ -f "$envfile" ]; then
    . "$envfile" >&2
  fi
fi
PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"
export PATH
# The Mac's own python3 cannot read Google, so `sync` notes one that can.
noted=$(cat "$home/family-features/python" 2>/dev/null)
if [ -n "$PA_PYTHON" ] && [ -x "$PA_PYTHON" ]; then
  PY=$PA_PYTHON
elif [ -n "$noted" ] && [ -x "$noted" ]; then
  PY=$noted
else
  PY=python3
fi
exec "$PY" "$script" "$@"
