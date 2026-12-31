#!/usr/bin/env bash
# Exercise the readback contract without registry credentials or a daemon.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export PATH="$tmp:$PATH" LOG="$tmp/events" DOCKER_BIN="$tmp/mock-docker"
export PROFILE_IMAGE
PROFILE_IMAGE="ghcr.io/example/jcloud-runner-python@sha256:$(printf '%064d' 1)"
export VERIFY_COMMAND='python --version && pip --version'
cat >"$DOCKER_BIN" <<'EOF'
#!/usr/bin/env bash
set -eu
echo "$1" >>"$LOG"
case $1 in
  pull)
    [[ $2 == --quiet && $3 == "$PROFILE_IMAGE" ]]
    [[ $(grep -c '^pull$' "$LOG") -gt $FAILS ]]
    ;;
  run)
    [[ $2 == --pull=never && $6 == "$PROFILE_IMAGE" && $7 == -c && $8 == "$VERIFY_COMMAND" ]]
    exit "$RESULT"
    ;;
  *) exit 3 ;;
esac
EOF
printf '#!/usr/bin/env bash\nexit 0\n' >"$tmp/sleep"
chmod +x "$DOCKER_BIN" "$tmp/sleep"

check() {
  : >"$LOG"
  local status=0
  FAILS=$1 RESULT=$2 bash "$here/verify-published.sh" >/dev/null 2>&1 || status=$?
  [[ $status == "$3" && $(paste -sd, "$LOG") == "$4" ]] || {
    echo "Unexpected status or invocations ($status)" >&2
    cat "$LOG" >&2
    exit 1
  }
}
check 0 0 0 pull,run
check 2 0 0 pull,pull,pull,run
check 7 0 1 pull,pull,pull,pull,pull,pull
check 0 42 42 pull,run
PROFILE_IMAGE=ghcr.io/example/jcloud-runner-python:latest check 0 0 2 ''
echo "Runner Profile readback tests passed"
