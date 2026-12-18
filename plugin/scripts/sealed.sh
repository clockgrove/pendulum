#!/usr/bin/env bash
# The sealed start of a Pendulum entry script (lib/sealed-env.mjs, #1371): `sealed.sh <script.mjs> [args]`.
# Every name no child may see (lib/sealed.mjs sealedSplit) leaves the environment and goes to the script on a pipe,
# then this shell is replaced by node: the script's process, which lives as long as the stage, starts with no credential
# in its environment (/proc/<pid>/environ). This shell and the node it asks for the names hold them in theirs until the
# replacement, a fraction of a second: nothing for a first step of a job, a window for a step that starts after the
# repository's setup left processes running (the usage seal, a sandbox stage's token hand-over). Where a native program
# inherits no descriptor from this shell (Windows), the script starts with its environment as it is.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) exec node "$@" ;; esac
{
  IFS= read -r names
  IFS= read -r values
} < <(node "$here/lib/sealed.mjs" 4>&1 1>&2) # its two lines come on descriptor 4: anything it logs goes to stderr (#1408)
# shellcheck disable=SC2086
[ -z "$names" ] || unset $names
exec 3< <(printf '%s' "$values")
unset values
export PENDULUM_SEALED_FD=3
exec node "$@"
