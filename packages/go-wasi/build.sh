#!/usr/bin/env bash
# Builds @swissspidy/go-wasi: Go's toolchain for wasip1 (cmd/go, the compiler and the linker, built with
# the go on PATH), the standard library's sources and its packages compiled for wasip1/wasm, beside the
# driver (go.cjs).
#
# Usage: build.sh <output directory>
# PACKAGE_VERSION sets the package's version (default: <go version>-sandburg.1).
set -euo pipefail

out=${1:?usage: build.sh <output directory>}
mkdir -p "$out"
out=$(cd "$out" && pwd)
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
goroot=$(go env GOROOT)
version=$(go env GOVERSION)
version=${version#go}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export GOTOOLCHAIN=local GOFLAGS= CGO_ENABLED=0 GOENV=off GOWORK=off

# cmd/go needs file locks, which wasip1 does not have: build it from a copy of GOROOT with a no-op
# lock (an independent copy: the original is not touched).
cp -R "$goroot" "$work/goroot"
chmod -R u+w "$work/goroot"
cp "$here/filelock_other.go" "$work/goroot/src/cmd/go/internal/lockedfile/internal/filelock/filelock_other.go"
# go in bin/, the compiler and the linker where Go keeps its tools (GOROOT/pkg/tool/<os>_<arch>), which
# is also what Turbopack fingerprints the toolchain by, with GOROOT/src and GOROOT/pkg/include.
mkdir -p "$out/bin" "$out/goroot/pkg/tool/wasip1_wasm" "$out/goroot/pkg/include"
for tool in go compile link; do
  (cd "$work/goroot/src" && GOROOT="$work/goroot" GOOS=wasip1 GOARCH=wasm "$work/goroot/bin/go" build -trimpath -ldflags=-s -o "$work/$tool.wasm" "./cmd/$tool")
  if [ "$tool" = go ]; then dest="$out/bin"; else dest="$out/goroot/pkg/tool/wasip1_wasm"; fi
  # Uncompressed: the npm tarball compresses it, and gunzipping it on every run of a tool took longer
  # than compiling it (~0.45 s of each go command in the browser).
  cp "$work/$tool.wasm" "$dest/$tool.wasm"
done
# No cgo: no C headers. A file, so that the directory is in the package (npm leaves out empty ones).
echo 'go-wasi builds without cgo: no C headers.' > "$out/goroot/pkg/include/README"

# GOROOT as cmd/go reads it: the standard library's sources (no commands, tests or test data), go.env
# and VERSION.
mkdir -p "$out/goroot"
cp "$goroot/go.env" "$goroot/VERSION" "$out/goroot/"
(cd "$goroot" && find src -path src/cmd -prune -o -type f ! -name '*_test.go' ! -path '*/testdata/*' -print) |
  while read -r file; do mkdir -p "$out/goroot/$(dirname "$file")" && cp "$goroot/$file" "$out/goroot/$file"; done

# The standard library compiled for wasip1/wasm, each package gzipped (the driver unpacks those a
# build needs into GOCACHE), and std.txt: one import path per line.
mkdir -p "$out/goroot/pkg/wasip1_wasm"
GOOS=wasip1 GOARCH=wasm go list -export -trimpath -f '{{if .Export}}{{.ImportPath}} {{.Export}}{{end}}' std > "$work/std"
while read -r pkg archive; do
  mkdir -p "$out/goroot/pkg/wasip1_wasm/$(dirname "$pkg")"
  gzip -9 -c "$archive" > "$out/goroot/pkg/wasip1_wasm/$pkg.a.gz"
done < "$work/std"
cut -d' ' -f1 "$work/std" > "$out/goroot/pkg/wasip1_wasm/std.txt"

cp "$here/go.cjs" "$here/README.md" "$out/"
cp "$goroot/LICENSE" "$out/LICENSE"
node "$here/package-json.mjs" "$version" "${PACKAGE_VERSION:-$version-sandburg.1}" > "$out/package.json"
echo "built $out ($(du -sh "$out" | cut -f1))"
