#!/usr/bin/env bash
# Ports the newest patch (patches/v<newest>.patch) to another Next.js release: applies it to
# vercel/next.js at v<version>, then writes patches/v<version>.patch, the same changes as a diff of that
# release's tree, and patches/v<version>.commit, the commit its tag names (build.sh checks both).
# When the patch does not apply, it writes nothing, prints what git could not apply and exits with 1:
# port those changes by hand. Any other failure exits with another status.
#
# Usage: port.sh <next.js version> [<vercel/next.js checkout at that version, without changes>]
# Without a checkout, it clones vercel/next.js at v<version>. Needs git.
set -euo pipefail

version=${1:?usage: port.sh <next.js version> [<checkout>]}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not a Next.js release: $version" >&2; exit 2; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
[[ ! -e $here/patches/v$version.patch ]] || { echo "patches/v$version.patch exists" >&2; exit 2; }
from=$(ls "$here/patches" | sed -n 's/^v\(.*\)\.patch$/\1/p' | sort -V | tail -n1)
[[ -n $from ]] || { echo "no patch in $here/patches to port" >&2; exit 2; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [[ -n ${2:-} ]]; then
  checkout=$(cd "$2" && pwd)
else
  checkout=$tmp/next.js
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "v$version" https://github.com/vercel/next.js "$checkout"
fi
cd "$checkout"
[[ -z $(git status --porcelain) ]] || { echo "$checkout has changes: port.sh needs a clean checkout" >&2; exit 2; }

if ! git apply --index "$here/patches/v$from.patch" 2> "$tmp/apply.err"; then
  echo "patches/v$from.patch does not apply to Next.js v$version ($(git rev-parse HEAD)):" >&2
  cat "$tmp/apply.err" >&2
  exit 1
fi
git diff --cached --abbrev=8 > "$here/patches/v$version.patch"
git rev-parse HEAD > "$here/patches/v$version.commit"
# A checkout of the caller's is left as it was.
git reset --quiet --hard
echo "wrote patches/v$version.patch (ported from v$from) and patches/v$version.commit"
