#!/usr/bin/env bash
# Builds the package for one Next.js release: its napi bindings (Turbopack and SWC) for
# wasm32-wasip1-threads, with patches/v<version>.patch, beside the loader.
#
# Usage: build.sh <next.js version> <output directory> [<vercel/next.js checkout at that version>]
# Without a checkout, it clones vercel/next.js at v<version>. Needs git, pnpm, rustup and Node.js 24.
# PACKAGE_VERSION sets the package's version (default: <next.js version>-sandburg.1).
set -euo pipefail

version=${1:?usage: build.sh <next.js version> <output directory> [<checkout>]}
out=${2:?usage: build.sh <next.js version> <output directory> [<checkout>]}
# Relative to where it was run from, not to the checkout it changes into.
mkdir -p "$out"
out=$(cd "$out" && pwd)
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
patch="$here/patches/v$version.patch"
[[ -f $patch ]] || { echo "no patch for Next.js $version in $here/patches: copy the closest one and fix it" >&2; exit 1; }
# The vercel/next.js commit the patch is for: the build stops if the tag names another one.
expected=$(cat "$here/patches/v$version.commit")

if [[ -n ${3:-} ]]; then
  checkout=$(cd "$3" && pwd)
else
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  checkout=$tmp/next.js
  git clone --quiet --depth 1 --branch "v$version" https://github.com/vercel/next.js "$checkout"
fi
cd "$checkout"
commit=$(git rev-parse HEAD)
[[ $commit == "$expected" ]] || { echo "v$version is $commit in $checkout, not $expected (patches/v$version.commit)" >&2; exit 1; }
if git apply --check "$patch" 2>/dev/null; then
  git apply "$patch"
elif ! git apply --check --reverse "$patch" 2>/dev/null; then
  echo "patches/v$version.patch does not apply to $checkout" >&2; exit 1
fi

# The checkout's toolchain (rust-toolchain.toml, a nightly), with the standard library's source:
# build-std rebuilds it with unwinding.
rustup component add rust-src --target wasm32-wasip1-threads
# wasi-sdk, the emnapi it links against, and the cross-compilation variables (needs pnpm).
source scripts/setup-wasi-env.sh

# Release without LTO: ~10 minutes on 4 cores. LTO makes a smaller module, for a build over an hour.
export CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 CARGO_PROFILE_RELEASE_DEBUG=false
# Panics unwind, as they do natively: turbo-tasks catches a task's panic and reports it as the task's
# error, where panic=abort (wasm's default) ends the dev server. Unwinding on wasm needs WebAssembly
# exception handling and a standard library built with it. --config adds to .cargo/config.toml's
# rustflags for the target, where RUSTFLAGS would replace them. SIMD (simd128): hashing, memchr and
# the persistent cache's compression run on 128-bit vectors, as natively.
export CARGO_TARGET_DIR="$checkout/target/sandburg"
cargo build -p next-napi-bindings --target wasm32-wasip1-threads --release -Zbuild-std=std,panic_unwind \
  --config 'target.wasm32-wasip1-threads.rustflags = ["-Cpanic=unwind", "-Ctarget-feature=+exception-handling,+simd128"]'

cp "$CARGO_TARGET_DIR/wasm32-wasip1-threads/release/next_napi_bindings.wasm" "$out/next-napi-bindings.wasm"
cp "$here/index.cjs" "$here/shared.cjs" "$here/wasi-fs.cjs" "$here/wasi-fs-server.mjs" "$here/wasi-worker.mjs" "$here/README.md" "$out/"
cp "$checkout/license.md" "$out/LICENSE"
node "$here/package-json.mjs" "$version" "${PACKAGE_VERSION:-$version-sandburg.1}" "$commit" > "$out/package.json"
echo "built $out ($(du -h "$out/next-napi-bindings.wasm" | cut -f1))"
