#!/bin/sh
# Builds program.wasm (needs Rust with the wasm32-wasip1 target).
set -e
cd "$(dirname "$0")"
cargo build --release --target wasm32-wasip1
cp target/wasm32-wasip1/release/wasi-program.wasm program.wasm
rm -rf target Cargo.lock
