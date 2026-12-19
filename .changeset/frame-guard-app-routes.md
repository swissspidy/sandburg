---
"sandburg": patch
---

`guardAppFrame()` from `sandburg/browser-runtime` reports an app route that starts with the app's own path (`/app/settings` for an app served at `/app`) as it is, instead of without that prefix.
