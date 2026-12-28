# test-lane-fakes.sh -- the POSIX twins of a harness's .cmd fake helpers. Sourced, never executed.
# lane_posix_fakes <dir> <body>: writes <dir>/kgzclaude and kgqclaude running <body>, plus a `pa`
# shim for this checkout's build (an installed `pa` may reset PATH and reach the REAL helpers).
lane_posix_fakes() {
  case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) return 0;; esac
  local dir="$1" root; root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
  printf '#!/usr/bin/env bash\n%s\n' "$2" > "$dir/kgzclaude"
  cp "$dir/kgzclaude" "$dir/kgqclaude"
  printf '#!/usr/bin/env bash\nexec node "%s/pa/dist/bin/pa.js" "$@"\n' "${REPO:-$root}" > "$dir/pa"
  chmod +x "$dir/kgzclaude" "$dir/kgqclaude" "$dir/pa"
}
