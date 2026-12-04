The `sandburg` CLI prints text that the project under test controls (file paths, package names, the app's output in a failure) straight to the terminal. An escape sequence in that text (ESC `[2J`, a CSI, a carriage return) can recolour, clear or rewrite what the terminal shows, or set its title. For example, `sandburg run "$(printf '/tmp/a\033[31mb')"` prints the raw ESC in its error.

Make every line the CLI commands print (`run`, `batch`, `open`, `snapshot`, `compare`, `serve`, to standard output and standard error) show control characters instead of passing them to the terminal: each C0 and C1 control character and DEL, except line feed and tab, becomes an escape the way JavaScript writes one: `\xNN` below U+0080 (for example `\x1b`, `\x0d`, `\x7f`), and `\u00NN` from U+0080 to U+009F (for example `\u009b`). Line breaks, tabs and every other character are printed as they are, and `--json` output must still parse to the same values.

Export the function that does the escaping as `terminalSafe(text: string): string` from `src/terminal.ts`.

Do the work in this repository as you would for a pull request (you do not need to commit, push or open one).
