// Prints the package's package.json: build.sh <next.js version> <package version> <next.js commit>.
const [next, version, commit] = process.argv.slice(2);
if (!next || !version || !commit) throw new Error('usage: package-json.mjs <next.js version> <package version> <next.js commit>');

const pkg = {
  name: '@swissspidy/next-turbopack-wasi',
  version,
  description: `Next.js ${next}'s Turbopack and SWC built for WebAssembly (wasm32-wasip1-threads), for next dev where native bindings cannot load`,
  license: 'MIT',
  repository: { type: 'git', url: 'git+https://github.com/swissspidy/sandburg.git', directory: 'packages/next-turbopack-wasi' },
  main: 'index.cjs',
  files: ['index.cjs', 'shared.cjs', 'wasi-fs.cjs', 'wasi-fs-server.mjs', 'wasi-worker.mjs', 'host-exec.cjs', 'loader-worker.cjs', 'next-napi-bindings.wasm', 'LICENSE', 'README.md'],
  engines: { node: '>=24' },
  // The emnapi runtime the module was linked against: 2.0.0-alpha.4 links, beta.3 is the first that
  // @napi-rs/wasm-runtime 1.2 accepts as a peer, and both run it.
  dependencies: {
    '@napi-rs/wasm-runtime': '1.2.7',
    '@emnapi/core': '2.0.0-beta.3',
    '@emnapi/runtime': '2.0.0-beta.3',
  },
  peerDependencies: { next: next },
  // Where the module came from: vercel/next.js at this commit, with patches/v<next>.patch.
  sandburg: { next, nextCommit: commit, target: 'wasm32-wasip1-threads' },
};
process.stdout.write(`${JSON.stringify(pkg, null, 2)}\n`);
