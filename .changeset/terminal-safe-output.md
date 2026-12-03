---
"sandburg": patch
---

The CLI (`run`, `batch`, `open`, `snapshot`, `compare`, `serve`) now prints control characters as escapes (`\x1b`, `\u009b`) instead of passing them to the terminal. Its output holds text the project controls, such as file paths, dependency names and the app's output, and an escape sequence in that text could recolour or rewrite what the terminal showed. Line breaks and tabs are unchanged, and `--json` output parses to the same values.
