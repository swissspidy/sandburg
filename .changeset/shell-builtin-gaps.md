---
'sandburg': patch
---

In the node runtime's shell, a piped command (`export A=1 | cat`, `cd dist | cat`) runs in a subshell, as in `sh`: what it sets, exports or changes to stays in it. `unset NAME` (and `unset -v`; `unset -f` does nothing) removes a variable, and keeps one that came in the environment (`unset HOME`) out of the environment of the commands after it. `export -p` prints what is exported as `sh` does (`export NAME='value'`), `export -n NAME` un-exports it, and another option is an error. `env A=1` with no command prints the environment and sets nothing in the shell, and in `A=1 B=$A cmd`, `B` is `1`, as in `sh`.

`exit`, and an error in `export` or `unset` (`unset 1a`), end the script there, as in `sh` (in a `( subshell )`, a pipe or the background, that alone); `A=1 unset B` and `A=1 :` keep `A` set in the shell, as `A=1 export B` does; and `cd` with `HOME` unset or empty stays where it is.

`export 1a=x` is an error that ends the script, `A=1 export -p` prints `A`'s new value, and the `NAME=value` words before a command expand after its other words, as in `sh`.
