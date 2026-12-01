---
'sandburg': patch
---

Scripts with redirections run as they do in a terminal: `node server.js 2>&1`, `> /dev/null 2>&1` and `2>/dev/null` no longer pass `2` to the app or try to run a command named `1` (the output goes to the run's log, as before). A pipe (`node server.js | pino-pretty`) runs the left side alone, with a note, and no longer hands the rest to it as arguments. `export X=1 && node a.js $X` passes `1`, `${PORT:-3000}` uses 3000 when `PORT` is empty (and `${PORT-3000}` only when it is unset), `npm run build` runs `postbuild` after a successful build (and stops after a failing `prebuild`), `# comments` and newlines end commands, `( … )` runs a subshell, and `$( … )` is reported as unsupported instead of being passed along.
