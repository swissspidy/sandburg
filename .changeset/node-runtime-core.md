---
"sandburg": patch
---

Fix bugs and improve performance across the browser Node.js runtime core:

- **Threads & IPC**: enforce release/acquire atomic ordering and reuse shared VFS RPC buffers in `RemoteVfs`, roll back `MessagePort` mailbox entries on `postMessage` errors, prevent `receiveMessageOnPort` from dropping transferred `MessagePort`s, fix `{ once: true }` listener handling and `hasRef()`, and bound `jsonSafe` traversal.
- **Fetch, Async Context & Buffers**: preserve auto-generated `Content-Type` headers in `Request`/`Response`, fix `AsyncLocalStorage.bind()`/`AsyncResource.bind()` empty-context restoration and `disable()`/`run()` semantics, and handle `SharedArrayBuffer` views, `NaN` slice bounds, and invalid write offsets in `Buffer` patches.
- **WebSocket, WASI, Loader & Builtins**: use a linear-time sliding buffer and fix close state transitions in `WsClientCodec`, clamp long `poll_oneoff` timers and clear closed fds in `wasi-program`, transfer copied buffers in `compile-ahead`, fix `exports` pattern tie-breaking, trailing-slash subpaths, `file://` percent-encoding, and `package.json` cache invalidation in the module loader, clean up request body maps on early responses, and fix edge cases in `stream`, `util`, `url`, `crypto`, `zlib.crc32`, `events`, `shell`, `child_process`, and `Vfs.rmdir('/')`.
