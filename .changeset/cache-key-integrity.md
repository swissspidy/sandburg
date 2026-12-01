---
'sandburg': patch
---

Two different projects never share a dev-server cache, the host's compiles or a Vite seed: their keys encode each file's kind, path and bytes with their lengths, so a file whose content spells other files (`x\0src/b.js\0y`) or a text file holding a binary file's JSON (`{"base64":"AA=="}`) no longer has another project's key. Old caches are not used again; a run builds a new one. Snapshot ids are injective too (a JSON `[path, blob]` line per file), so a path holding a NUL and a newline cannot give two trees one id; JSON and zip projects with control characters in a path are refused. Snapshots stored before keep their ids and still load; storing the same tree again gives it a new id. A temp file left by a crash in the middle of a store no longer makes `snapshot:<prefix>` ambiguous or resolve to a bogus id, and puts of the same tree at once keep the first stored record's name instead of the last one's.
