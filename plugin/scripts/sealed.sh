#!/usr/bin/env bash
# The sealed start of a Pendulum entry script (lib/sealed-env.mjs, #1371): `sealed.sh <script.mjs> [args]`.
# Every name no child may see (lib/sealed.mjs sealedSplit) leaves the environment and goes to the script on a pipe,
# then this shell is replaced by node: no process is left whose /proc/<pid>/environ holds a credential while the
# repository's setup, its install or anything they start runs. Where a native program inherits no descriptor from this
# shell (Windows), the script starts with its environment as it is.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
case "$(uname -s)" in MINGW* | MSYS* | CYGWIN*) exec node "$@" ;; esac
{
  IFS= read -r names
  IFS= read -r values
} < <(node "$here/lib/sealed.mjs")
# shellcheck disable=SC2086
[ -z "$names" ] || unset $names
exec 3< <(printf '%s' "$values")
unset values
export PENDULUM_SEALED_FD=3
exec node "$@"
