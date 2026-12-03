import type { NextConfig } from 'next';

// Turbopack's wasm32-wasip1-threads build: no child-process plugin runtime, no inotify (poll the
// files), and no persistent cache yet (its threads do not share WASI file descriptors).
const nextConfig: NextConfig = {
  watchOptions: { pollIntervalMs: 300 },
  experimental: { turbopackPluginRuntimeStrategy: 'forceWorkerThreads', turbopackFileSystemCacheForDev: false },
};

export default nextConfig;
