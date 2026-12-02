---
'sandburg': patch
---

In the node runtime's shell, a piped command (`export A=1 | cat`, `cd dist | cat`) runs in a subshell, as in `sh`: what it sets, exports or changes to stays in it. `unset NAME` (and `unset -v`; `unset -f` does nothing) removes a variable, and keeps one that came in the environment (`unset HOME`) out of the environment of the commands after it. `export -p` prints what is exported as `sh` does (`export NAME='value'`), `export -n NAME` un-exports it, and another option is an error. `env A=1` with no command prints the environment and sets nothing in the shell, and in `A=1 B=$A cmd`, `B` is `1`, as in `sh`.
