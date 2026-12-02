---
'sandburg': patch
---

Redirections are taken out of a command's arguments: `node server.js 2>&1`, `> /dev/null 2>&1` and `2>/dev/null` no longer pass `2` to the app or try to run a command named `1`. No file is opened: the output goes to the run's log, as before, and a redirection to or from a file (`> app.log`) says so in a note. Before a pipe too: `node server.js 2>&1 | pino-pretty` runs the server alone, with a note. `export X=1 && node a.js $X` passes `1`, `${PORT:-3000}` uses 3000 when `PORT` is empty (and `${PORT-3000}` only when it is unset), `npm run build` runs `postbuild` after a successful build (and stops after a failing `prebuild`; `--ignore-scripts` runs neither), `# comments` and newlines end commands, and `( … )` runs a subshell whose variables and `cd` stay in it. `$( … )` and here-documents are reported as unsupported instead of being passed along or run line by line.
