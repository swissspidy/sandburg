#!/bin/sh
# Builds program.wasm (needs Rust with the wasm32-wasip1 target).
set -e
cd "$(dirname "$0")"
# Its own target directory, whatever CARGO_TARGET_DIR says: the copy reads the build it just made.
cargo build --release --target wasm32-wasip1 --target-dir target
cp target/wasm32-wasip1/release/wasi-program.wasm program.wasm
rm -rf target Cargo.lock
