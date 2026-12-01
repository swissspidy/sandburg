---
'sandburg': patch
---

Projects load as they were written on any OS. A package.json saved with a byte order mark (Windows editors) is read as npm reads it, so the framework is detected. A directory leaves out every framework's build directory (`.angular`, `.svelte-kit`, `.nuxt`, `.output`, `.astro`, `.vinxi`, as `.next` already was), `.vercel`, `.netlify`, `.parcel-cache`, a root `coverage/` and the OS's `.DS_Store`, `Thumbs.db` and `desktop.ini`: a large Angular cache file no longer fails the load with "file too large", and local dev runs no longer change the snapshot id. A zip from Linux's `zip -r` keeps its UTF-8 file names (they are no longer garbled), a zip from Windows PowerShell's `Compress-Archive` (backslash separators) and one with a stray `.DS_Store` beside the app's folder have that folder stripped, so package.json lands at the root.
