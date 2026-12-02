---
'sandburg': patch
---

In the node runtime's shell, a bare `FOO=1` (in `FOO=1; node a.js` or `FOO=1 && npm run dev`) is a shell variable, as in `sh`: `$FOO` expands to it later in the script, but the programs, `sh -c` scripts and npm scripts it runs only get `FOO` in their environment once it is exported (`export FOO`, before or after it is set, or `export FOO=1`) or if it came in the environment. `FOO=1 cmd` still sets it for `cmd` alone, except on `export`, where it stays set (`FOO=1 export FOO`), as in `sh`; `cd` with no directory goes to a `HOME` the script set, exported or not; and a `( subshell )` sees the shell's variables and keeps what it exports to itself.
