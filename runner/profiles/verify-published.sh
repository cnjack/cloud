#!/usr/bin/env bash
# Read the exact manifest emitted by BuildKit. A successful push can precede
# the availability of the manifest or its layers at the consumer's endpoint.
set -euo pipefail

: "${PROFILE_IMAGE:?missing profile image}"
: "${VERIFY_COMMAND:?missing toolchain command}"
if [[ ! $PROFILE_IMAGE =~ ^ghcr\.io/[-a-zA-Z0-9_.]+/jcloud-runner-(go-node|python|rust|polyglot)@sha256:[a-f0-9]{64}$ ]]; then
  echo "Expected a published Runner Profile digest" >&2
  exit 2
fi
docker_bin="${DOCKER_BIN:-docker}"
for delay in 0 3 8 15 30 60; do
  if ((delay)); then
    echo "Image not yet readable. Retrying in ${delay}s." >&2
    sleep "$delay"
  fi
  if "$docker_bin" pull --quiet "$PROFILE_IMAGE"; then
    # The verification is never retried or allowed to implicitly pull a tag.
    exec "$docker_bin" run --pull=never --rm --entrypoint /bin/sh "$PROFILE_IMAGE" -c "$VERIFY_COMMAND"
  fi
done

echo "Runner Profile could not be read back after six pulls" >&2
exit 1
