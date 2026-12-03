#!/usr/bin/env bash
# Builds Next.js 16.5.0's napi bindings (Turbopack and SWC) for wasm32-wasip1-threads, with the
# spike's patch. Usage: build.sh <a checkout of vercel/next.js at v16.5.0>
# The output is <checkout>/target/wasm32-wasip1-threads/release/next_napi_bindings.wasm (~100 MB).
set -euo pipefail
checkout=$(cd "$1" && pwd)
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
cd "$checkout"
git apply --check "$here/next.js-v16.5.0.patch" 2>/dev/null && git apply "$here/next.js-v16.5.0.patch"
# Provisions wasi-sdk, emnapi 2.0.0-alpha.4 and the cross-compilation variables (needs pnpm).
source scripts/setup-wasi-env.sh
# Release without LTO: ~9 minutes on 4 cores from cold, ~25 s after a change to next-napi-bindings.
export CARGO_PROFILE_RELEASE_LTO=false CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 CARGO_PROFILE_RELEASE_DEBUG=false
cargo build -p next-napi-bindings --target wasm32-wasip1-threads --release
