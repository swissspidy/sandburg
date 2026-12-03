/**
 * Text for a terminal, with its control characters shown rather than obeyed. What the CLI prints holds
 * text a project controls (its file paths, its dependencies' names, its app's output in a failure),
 * and an escape sequence in it would otherwise move the cursor, recolour or rewrite what came before,
 * or set the window's title. Line breaks and tabs stay. Each other C0 and C1 control character (ESC,
 * CSI U+009B among them) and DEL become `\xNN` or `\u00NN`, as JavaScript writes them.
 */
export function terminalSafe(text: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (c) => {
    const code = c.charCodeAt(0);
    return code < 0x80 ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
  });
}

/** A line for standard output, made safe for a terminal. */
export function say(text: string): void {
  console.log(terminalSafe(text));
}

/** A line for standard error, made safe for a terminal. */
export function warn(text: string): void {
  console.error(terminalSafe(text));
}
