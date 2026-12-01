/**
 * path.matchesGlob, as Node's (minimatch with Node's options on Linux): braces ({a,b}, {1..3}) are
 * expanded, `\` is a path separator, `!` and `#` are literal, `*`, `?`, `[...]` and the extglobs
 * (`+(a|b)` and the others) match within a path segment, `**` matches segments, and nothing magic
 * matches a name that starts with a dot unless the pattern spells the dot.
 */
import { received } from './process.ts';

/** `**` as a whole segment. */
const GLOBSTAR = Symbol('globstar');
type Segment = string | RegExp | typeof GLOBSTAR;

export function matchesGlob(path: string, pattern: string): boolean {
  for (const [name, v] of [['path', path], ['pattern', pattern]] as const) {
    if (typeof v !== 'string') throw Object.assign(new TypeError(`The "${name}" argument must be of type string. Received ${received(v)}`), { code: 'ERR_INVALID_ARG_TYPE' });
  }
  if (pattern === '') return path === '';
  const file = path.split(/\/+/);
  return expandBraces(pattern.replace(/\\/g, '/')).some((p) => matchSegments(file, p.split(/\/+/).map(segment)));
}

/** A pattern's segment: a literal, `**`, or a regular expression (with whether it may match a dot name). */
function segment(s: string): Segment {
  if (s === '**') return GLOBSTAR;
  const re = segmentSource(s);
  if (re === null) return s;
  // Magic matches no empty segment (but an extglob that may be empty, alone), and no dot name unless it starts with one.
  const mayBeEmpty = /^[*?]\(.*\)$/.test(s);
  const dot = s.startsWith('.') ? '' : '(?!\\.)';
  return new RegExp(`^${dot}${mayBeEmpty ? '' : '(?=.)'}(?:${re})$`);
}

/** A segment as a regular expression's source, or null when it has nothing magic. */
function segmentSource(s: string): string | null {
  let magic = false;
  let i = 0;
  const parse = (stop: string): string => {
    let out = '';
    while (i < s.length) {
      const c = s[i];
      if (stop.includes(c)) return out;
      const ext = '+*?@!'.includes(c) && s[i + 1] === '(' ? closing(s, i + 1) : -1;
      if (ext > 0) {
        magic = true;
        i += 2;
        const alts: string[] = [];
        for (;;) {
          alts.push(parse('|)'));
          if (s[i++] === ')') break;
        }
        const body = `(?:${alts.join('|')})`;
        out += c === '+' ? `${body}+` : c === '*' ? `${body}*` : c === '?' ? `${body}?` : c === '@' ? body : `(?:(?!${body}$)[^/]*?)`;
        continue;
      }
      i++;
      if (c === '*') {
        magic = true;
        out += '[^/]*?';
      } else if (c === '?') {
        magic = true;
        out += '[^/]';
      } else if (c === '[' && s.indexOf(']', i + 1) > 0) {
        const end = s.indexOf(']', i + 1);
        const body = s.slice(i, end).replace(/^[!^]/, '^').replace(/\\/g, '\\\\');
        out += `[${body}]`;
        magic = true;
        i = end + 1;
      } else out += c.replace(/[.+^$()|\\[\]{}*?]/g, '\\$&');
    }
    return out;
  };
  const re = parse('');
  return magic ? re : null;
}

/** Where the parenthesis at `open` closes, or -1. */
function closing(s: string, open: number): number {
  let depth = 0;
  for (let j = open; j < s.length; j++) {
    if (s[j] === '(') depth++;
    else if (s[j] === ')' && --depth === 0) return j;
  }
  return -1;
}

/** minimatch's matchOne: segments against segments, `**` swallowing any but dot names. */
function matchSegments(file: string[], pattern: Segment[]): boolean {
  let fi = 0;
  let pi = 0;
  for (; fi < file.length && pi < pattern.length; fi++, pi++) {
    const p = pattern[pi];
    const f = file[fi];
    if (p === GLOBSTAR) {
      const dotName = (name: string) => name.startsWith('.');
      if (pi + 1 === pattern.length) return file.slice(fi).every((name) => !dotName(name));
      for (let fr = fi; fr < file.length; fr++) {
        if (matchSegments(file.slice(fr), pattern.slice(pi + 1))) return true;
        if (dotName(file[fr])) break;
      }
      return false;
    }
    if (typeof p === 'string' ? f !== p : !p.test(f)) return false;
  }
  if (fi === file.length && pi === pattern.length) return true;
  // A path's trailing slash: its last, empty segment.
  return pi === pattern.length && fi === file.length - 1 && file[fi] === '';
}

/** Brace expansion, as brace-expansion does it: `{a,b}` and `{x..y[..step]}`; other braces are literal. */
function expandBraces(pattern: string): string[] {
  for (let open = pattern.indexOf('{'); open >= 0; open = pattern.indexOf('{', open + 1)) {
    let depth = 0;
    let close = -1;
    const commas: number[] = [];
    for (let j = open; j < pattern.length; j++) {
      if (pattern[j] === '{') depth++;
      else if (pattern[j] === '}' && --depth === 0) {
        close = j;
        break;
      } else if (pattern[j] === ',' && depth === 1) commas.push(j);
    }
    if (close < 0) return [pattern];
    const pre = pattern.slice(0, open);
    const body = pattern.slice(open + 1, close);
    const post = expandBraces(pattern.slice(close + 1));
    let alts: string[] | null = null;
    if (commas.length) {
      alts = [];
      let at = open + 1;
      for (const c of [...commas, close]) {
        alts.push(...expandBraces(pattern.slice(at, c)));
        at = c + 1;
      }
    } else alts = range(body);
    if (!alts) continue;
    return alts.flatMap((a) => post.map((rest) => pre + a + rest));
  }
  return [pattern];
}

/** A sequence's members: `1..3`, `01..10`, `a..e`, with an optional step; null when it is not one. */
function range(body: string): string[] | null {
  const m = /^(-?\d+|[a-zA-Z])\.\.(-?\d+|[a-zA-Z])(?:\.\.(-?\d+))?$/.exec(body);
  if (!m) return null;
  const numeric = /\d/.test(m[1]) && /\d/.test(m[2]);
  if (!numeric && (/\d/.test(m[1]) || /\d/.test(m[2]))) return null;
  const from = numeric ? Number(m[1]) : m[1].charCodeAt(0);
  const to = numeric ? Number(m[2]) : m[2].charCodeAt(0);
  const step = Math.max(1, Math.abs(Number(m[3] ?? 1)));
  const width = numeric && [m[1], m[2]].some((x) => /^-?0\d/.test(x)) ? Math.max(m[1].length, m[2].length) : 0;
  const out: string[] = [];
  for (let n = from; from <= to ? n <= to : n >= to; n += from <= to ? step : -step) {
    out.push(numeric ? (n < 0 ? '-' + String(-n).padStart(width - 1, '0') : String(n).padStart(width, '0')) : String.fromCharCode(n));
  }
  return out;
}
