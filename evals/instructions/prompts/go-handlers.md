Next.js 16.5 added request handlers written in Go: a `route.go` in the app directory, and a `proxy.go` beside the app directory that Next.js only uses when `experimental.goRoutes` is set in the Next.js config. They need Turbopack and the Go toolchain, and Sandburg's node runtime has no Go toolchain. Today such an app installs and starts, and the route answers 500 at the first request, which wastes the install and is reported as the app's own failure.

Make Sandburg say so up front: a Next.js app with a Go handler should be reported as unsupported by the node runtime's probe, before anything is installed, with a reason that starts with the handler's path relative to the project and a colon (for example `app/api/hello/route.go: …`), so the run fails as `runtime-unsupported`.

What counts, as Next.js decides it:
- Only the app directory Next.js actually uses: `app/` at the project root, or `src/app/` when the root has neither `app/` nor `pages/`. Folders whose name starts with `_` are private and hold no routes.
- `proxy.go` (beside that app directory) counts only when `goRoutes` is set to something other than `false` in `next.config.*`; a `goRoutes` that is only mentioned in a comment is not set.
- Apps on a Next.js older than 16.5 have no Go handlers.
- Projects that are not Next.js apps are not affected.

Do the work in this repository as you would for a pull request (you do not need to commit, push or open one).
