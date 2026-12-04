// Prints the package's package.json: package-json.mjs <go version> <package version>.
const [go, version] = process.argv.slice(2);
if (!go || !version) throw new Error('usage: package-json.mjs <go version> <package version>');

const pkg = {
  name: '@swissspidy/go-wasi',
  version,
  description: `Go ${go}'s toolchain built for WebAssembly (wasip1): go env, list and mod, and go build for wasip1, under Node.js's WASI`,
  // Go's toolchain and standard library, and Sandburg's driver and scripts.
  license: '(BSD-3-Clause AND MIT)',
  repository: { type: 'git', url: 'git+https://github.com/swissspidy/sandburg.git', directory: 'packages/go-wasi' },
  bin: { go: 'go.cjs' },
  files: ['go.cjs', 'bin', 'goroot', 'LICENSE', 'README.md'],
  engines: { node: '>=24' },
  sandburg: { go, target: 'wasip1/wasm' },
};
process.stdout.write(`${JSON.stringify(pkg, null, 2)}\n`);
