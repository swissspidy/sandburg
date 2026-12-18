#!/usr/bin/env bash
# Ports the newest patch (patches/v<newest>.patch) to another Next.js release: applies it to
# vercel/next.js at v<version>, then writes patches/v<version>.patch, the same changes as a diff of that
# release's tree, and patches/v<version>.commit, the commit its tag names (build.sh checks both).
#
# Exit status: 0 when it wrote both files. 3 when the patch does not apply: it prints what git could not
# apply, and writes nothing; port those changes by hand. 2 for a usage error. Any other status is
# another failure (a clone, a write), after which it leaves nothing written either.
# A checkout passed in is left as it was, whatever the outcome.
#
# Usage: port.sh <next.js version> [<vercel/next.js checkout at that version, without changes>]
# Without a checkout, it clones vercel/next.js at v<version>. Needs git.
# NEXT_TURBOPACK_WASI_PATCHES names another patches directory (for tests).
set -euo pipefail

version=${1:?usage: port.sh <next.js version> [<checkout>]}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "not a Next.js release: $version" >&2; exit 2; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
patches=$(cd "${NEXT_TURBOPACK_WASI_PATCHES:-$here/patches}" && pwd)
patch=$patches/v$version.patch
commit=$patches/v$version.commit
[[ ! -e $patch && ! -e $commit ]] || { echo "patches/v$version.patch or .commit exists" >&2; exit 2; }
# shellcheck disable=SC2012 # patches/ holds v<x.y.z>.patch and .commit files only
from=$(ls "$patches" | sed -n 's/^v\(.*\)\.patch$/\1/p' | awk -v v="$version" '$0 != v' | sort -V | tail -n1)
[[ -n $from ]] || { echo "no patch in $patches to port" >&2; exit 2; }

tmp=$(mktemp -d)
checkout=
done=
# On any failure once the checkout is known: put it back as it was and remove what was written.
# Each step is tried whatever the one before did: a removal that fails does not keep the reset from running.
cleanup() {
  set +e
  if [[ -z $done ]]; then
    rm -f "$patch" "$commit"
    [[ -z $checkout ]] || git -C "$checkout" reset --quiet --hard
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

if [[ -n ${2:-} ]]; then
  dir=$(cd "$2" && pwd)
else
  dir=$tmp/next.js
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "v$version" https://github.com/vercel/next.js "$dir"
fi
[[ -z $(git -C "$dir" status --porcelain) ]] || { echo "$dir has changes: port.sh needs a clean checkout" >&2; exit 2; }
checkout=$dir
cd "$checkout"

if ! git apply --index "$patches/v$from.patch" 2> "$tmp/apply.err"; then
  echo "patches/v$from.patch does not apply to Next.js v$version ($(git rev-parse HEAD)):" >&2
  cat "$tmp/apply.err" >&2
  exit 3
fi
# The form build.sh applies, whatever the checkout's configuration (diff.noprefix, diff.external, color).
git diff --cached --no-ext-diff --no-textconv --no-color --no-relative --src-prefix=a/ --dst-prefix=b/ --abbrev=8 > "$patch"
git rev-parse HEAD > "$commit"
git reset --quiet --hard
done=1
echo "wrote patches/v$version.patch (ported from v$from) and patches/v$version.commit"
