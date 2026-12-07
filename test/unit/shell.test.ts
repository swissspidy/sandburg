/** The node runtime's shell (src/node-runtime/shell.ts): how it splits a script into commands and runs them. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runScript, type ShellHost } from '../../src/node-runtime/shell.ts';

type Ran = { argv: string[]; cwd: string; env: Record<string, string>; exit(code: number): void };

/**
 * A script run on a host whose files are `files`: each Node program it starts is recorded and exits
 * with `code(argv)` (null: not until the test says, with its `exit`).
 */
function run(script: string, { files = {}, env = {}, code = () => 0 }: { files?: Record<string, string>; env?: Record<string, string>; code?: (argv: string[]) => number | null } = {}) {
  const ran: Ran[] = [];
  const out: string[] = [];
  const err: string[] = [];
  let exited!: (code: number) => void;
  const exit = new Promise<number>((r) => (exited = r));
  const host: ShellHost = {
    node(argv, opts) {
      const program = { argv, cwd: opts.cwd, env: opts.env, exit: (c: number) => opts.onExit(c) };
      ran.push(program);
      const c = code(argv);
      if (c !== null) queueMicrotask(() => program.exit(c));
      return { kill() {} };
    },
    readFile: (path) => files[path] ?? null,
    exists: (path) => Object.keys(files).some((f) => f === path || f.startsWith(`${path}/`)),
    write: (fd, text) => (fd === 1 ? out : err).push(text),
    onExit: (c) => exited(c),
  };
  const handle = runScript(script, '/app', env, host);
  return { ran, out, err, exit, kill: () => handle.kill(), argv: () => ran.map((r) => r.argv.slice(1).join(' ')) };
}

const fails = (argv: string[]) => (argv[1].startsWith('fail') ? 1 : 0);

test('&& runs the next command if the last succeeded, || if it failed, ; either way; the script exits as its last command did', async () => {
  const a = run('node a.js && node fail.js && node b.js; node c.js || node d.js; node fail2.js || node e.js', { code: fails });
  assert.equal(await a.exit, 0);
  assert.deepEqual(a.argv(), ['a.js', 'fail.js', 'c.js', 'fail2.js', 'e.js']);
  const b = run('node a.js; node fail.js', { code: fails });
  assert.equal(await b.exit, 1);
  // A command skipped leaves the code of the last one that ran.
  const c = run('node fail.js && node b.js', { code: fails });
  assert.equal(await c.exit, 1);
  assert.deepEqual(c.argv(), ['fail.js']);
  assert.equal(await run('true && false').exit, 1);
  assert.equal(await run('false || exit 3').exit, 3);
});

test('& runs a command in the background: the script goes on, and ends once its background commands end too', async () => {
  const s = run('node seed.js & node server.js', { code: () => null });
  // Both started, the server without waiting for the seed.
  await Promise.resolve();
  assert.deepEqual(s.argv(), ['seed.js', 'server.js']);
  let ended = false;
  void s.exit.then(() => (ended = true));
  s.ran[1].exit(0);
  await new Promise((r) => setImmediate(r));
  assert.equal(ended, false, 'the seed still runs');
  s.ran[0].exit(1);
  // The foreground command's code, not the background one's.
  assert.equal(await s.exit, 0);
});

test('quotes and backslashes keep words whole; variables expand, except in single quotes', async () => {
  const s = run(`node 'a b.js' "x $HOME \\"q\\"" 'y $HOME' c\\ d '' "\${PORT:-3000}" \${HOST}x $NONE end`, { env: { HOME: '/root', HOST: 'h' } });
  await s.exit;
  assert.deepEqual(s.ran[0].argv, ['node', 'a b.js', 'x /root "q"', 'y $HOME', 'c d', '', '3000', 'hx', 'end']);
  // A word that is only an unset variable is no word at all; a lone $ is kept.
  const e = run('echo $ $NONE ${HOME}', { env: { HOME: '/root' } });
  await e.exit;
  assert.deepEqual(e.out, ['$ /root\n']);
});

test('NAME=value before a command sets it for that command; with export, for the rest of the script', async () => {
  const s = run('PORT=4000 node server.js; node other.js; A=1; export A; export B=2; node last.js', { env: { HOME: '/root' } });
  await s.exit;
  assert.equal(s.ran[0].env.PORT, '4000');
  assert.equal(s.ran[0].env.HOME, '/root');
  assert.equal(s.ran[1].env.PORT, undefined);
  assert.deepEqual([s.ran[2].env.A, s.ran[2].env.B], ['1', '2']);
  // cross-env and env do the same.
  const c = run('cross-env NODE_ENV=production node a.js && env DEBUG=1 node b.js');
  await c.exit;
  assert.deepEqual([c.ran[0].env.NODE_ENV, c.ran[1].env.DEBUG], ['production', '1']);
  // What a command is run with reaches the script it runs, over the environment the shell started with.
  const files = { '/app/package.json': JSON.stringify({ scripts: { serve: 'node server.js' } }) };
  for (const script of ['NODE_ENV=production PORT=4000 npm run serve', 'cross-env NODE_ENV=production PORT=4000 npm run serve', 'NODE_ENV=production PORT=4000 sh -c "node server.js"']) {
    const n = run(script, { files, env: { NODE_ENV: 'development', PORT: '3000' } });
    await n.exit;
    assert.deepEqual([n.ran[0].env.NODE_ENV, n.ran[0].env.PORT], ['production', '4000'], script);
  }
  // An exported assignment sets that variable alone: the next command list still has its own.
  const b = run('export A=1; NODE_ENV=production npm run serve', { files, env: { NODE_ENV: 'development' } });
  await b.exit;
  assert.deepEqual([b.ran[0].env.A, b.ran[0].env.NODE_ENV], ['1', 'production']);
});

test('a bare NAME=value is a shell variable, as in sh: $NAME has it, a command\'s environment only once it is exported', async () => {
  const files = { '/app/package.json': JSON.stringify({ scripts: { show: 'node show.js' } }) };
  const s = run('A=1; node a.js $A && B=2 && node b.js; (node c.js "$A"); sh -c "node d.js"; npm run show; export A; node e.js; export C; C=3; node f.js; HOME=/x; node g.js', {
    files,
    env: { HOME: '/root' },
  });
  await s.exit;
  const env = (i: number) => [s.ran[i].env.A, s.ran[i].env.B, s.ran[i].env.C];
  assert.deepEqual(s.ran[0].argv, ['node', 'a.js', '1']);
  assert.deepEqual(s.ran[2].argv, ['node', 'c.js', '1']);
  // Not in the environment of a command, a ( subshell )'s, sh -c's or an npm script's.
  for (const i of [0, 1, 2, 3, 4]) assert.deepEqual(env(i), [undefined, undefined, undefined], s.ran[i].argv[1]);
  // export A: in it from then on, with B still not; export C before C=3: once it is set.
  assert.deepEqual(env(5), ['1', undefined, undefined]);
  assert.deepEqual(env(6), ['1', undefined, '3']);
  // One that came in the environment stays in it, with its new value.
  assert.equal(s.ran[7].env.HOME, '/x');
  // A ( subshell ) gets the shell variables, and may export them for its commands alone.
  const sub = run('A=1; (export A; node a.js); node b.js');
  await sub.exit;
  assert.deepEqual([sub.ran[0].env.A, sub.ran[1].env.A], ['1', undefined]);
  // So does a background command's: it runs in a subshell.
  const bg = run('A=1; export A & export B=2 & C=3 & node a.js "${B-unset}" "${C-unset}"');
  await bg.exit;
  assert.deepEqual([bg.ran[0].argv.slice(2), bg.ran[0].env.A, bg.ran[0].env.B, bg.ran[0].env.C], [['unset', 'unset'], undefined, undefined, undefined]);
});

test('NAME=value before export, a special builtin, stays set in the shell, and is exported with it, as in sh', async () => {
  const s = run('A=1 export A; node a.js; B=2 export C; node b.js "$B"; D=4 node c.js; node d.js "${D-unset}"');
  await s.exit;
  assert.equal(s.ran[0].env.A, '1');
  // B is a shell variable from then on, not exported.
  assert.deepEqual([s.ran[1].argv[2], s.ran[1].env.B], ['2', undefined]);
  // Before any other command, for that command alone.
  assert.equal(s.ran[2].env.D, '4');
  assert.deepEqual([s.ran[3].argv[2], s.ran[3].env.D], ['unset', undefined]);
});

test('cd with no directory goes to $HOME: one the script set, exported or not', async () => {
  const files = { '/tmp/p.js': '', '/home/me/p.js': '' };
  const s = run('HOME=/tmp; cd; node p.js', { files });
  await s.exit;
  assert.equal(s.ran[0].cwd, '/tmp');
  const e = run('cd; node p.js', { files, env: { HOME: '/home/me' } });
  await e.exit;
  assert.equal(e.ran[0].cwd, '/home/me');
});

test('sh -c and bash -c run their script in this shell', async () => {
  const s = run(`sh -c "node a.js && node b.js" && bash -c 'cd server; node c.js'`, { files: { '/app/server/c.js': '' } });
  assert.equal(await s.exit, 0);
  assert.deepEqual(s.argv(), ['a.js', 'b.js', 'c.js']);
  assert.equal(s.ran[2].cwd, '/app/server');
  assert.equal(await run(`bash -c 'exit 2'`).exit, 2);
});

test('cd changes the directory of the commands after it; to a directory that is not there, it fails', async () => {
  const s = run('cd server && node index.js; cd .. && node root.js', { files: { '/app/server/index.js': '' } });
  await s.exit;
  assert.deepEqual(
    s.ran.map((r) => r.cwd),
    ['/app/server', '/app'],
  );
  const missing = run('cd nowhere && node a.js');
  assert.equal(await missing.exit, 1);
  assert.deepEqual(missing.ran, []);
  assert.match(missing.err.join(''), /cd: nowhere: No such file or directory/);
});

test('a pipe is dropped with a note: the command before it runs alone, without the rest as arguments', async () => {
  const s = run('node a.js | grep ready > out.log && node b.js; node server.js | pino-pretty; node c.js |& tee log');
  assert.equal(await s.exit, 0);
  assert.deepEqual(
    s.ran.map((r) => r.argv),
    [['node', 'a.js'], ['node', 'b.js'], ['node', 'server.js'], ['node', 'c.js']],
  );
  assert.deepEqual(s.err, [
    'sh: pipes are not supported; running "node a.js" alone\n',
    'sh: pipes are not supported; running "node server.js" alone\n',
    'sh: pipes are not supported; running "node c.js" alone\n',
  ]);
});

test('a piped command runs in a subshell, as in sh: what it sets, exports or cds to stays in it', async () => {
  const files = { '/app/dist/p.js': '' };
  const s = run('export A=1 | true; B=2 | true; cd dist | true; node p.js "${B-unset}"', { files });
  await s.exit;
  assert.deepEqual([s.ran[0].env.A, s.ran[0].argv[2], s.ran[0].cwd], [undefined, 'unset', '/app']);
});

test('export -p prints what is exported as sh does; export -n un-exports; another option is an error', async () => {
  const p = run(`B=2; export B C; export Q="it's"; export -p`, { env: { HOME: '/root' } });
  await p.exit;
  // dash: sorted, each value single-quoted, one not set by name alone.
  assert.deepEqual(p.out, [`export B='2'\nexport C\nexport HOME='/root'\nexport Q='it'"'"'s'\n`]);
  // bash's export -n: still a variable, no longer in the environment, even one that came in it.
  const n = run('export A=1; export -n A HOME; node a.js "$A" "$HOME"', { env: { HOME: '/root' } });
  await n.exit;
  assert.deepEqual([n.ran[0].argv.slice(2), n.ran[0].env.A, n.ran[0].env.HOME], [['1', '/root'], undefined, undefined]);
  const x = run('export -x A');
  assert.equal(await x.exit, 2);
  assert.deepEqual(x.err, ['sh: export: Illegal option -x\n']);
  // With the values NAME=value before it gives them.
  const a = run('export A=old; A=new export -p');
  await a.exit;
  assert.deepEqual(a.out, [`export A='new'\n`]);
  // A name that is not one is an error that ends the script.
  const bad = run('export 1a=value; node a.js');
  assert.equal(await bad.exit, 2);
  assert.deepEqual([bad.ran, bad.err], [[], ['sh: export: 1a: bad variable name\n']]);
});

test('env with no command prints the environment it would pass, and sets nothing in the shell', async () => {
  const s = run('env A=1; node a.js "${A-unset}"', { env: { HOME: '/root' } });
  assert.equal(await s.exit, 0);
  assert.deepEqual(s.out, ['HOME=/root\nA=1\n']);
  assert.deepEqual([s.ran[0].argv[2], s.ran[0].env.A], ['unset', undefined]);
});

test('NAME=value words before a command expand in turn, each with the ones before it set, as in sh', async () => {
  const s = run('A=0; A=1 B=$A node a.js $A; C=1 D=$C; node b.js "$D"');
  await s.exit;
  // The command's own words with the shell's A, not the one set for it.
  assert.deepEqual([s.ran[0].env.A, s.ran[0].env.B, s.ran[0].argv[2]], ['1', '1', '0']);
  assert.equal(s.ran[1].argv[2], '1');
  // After the command's words, as in dash: a ${A:=2} in them sets A for the command alone if it is one
  // of them, else in the shell.
  const d = run('A=old; A= B=${A:=2} node a.js "$A"; node b.js "$A"; B=${C:=3} node c.js "$C"; node d.js "$C"');
  await d.exit;
  assert.deepEqual(
    d.ran.map((r) => [r.argv[2], r.env.A, r.env.B]),
    [['old', '2', '2'], ['old', undefined, undefined], ['', undefined, '3'], ['3', undefined, undefined]],
  );
});

test('unset removes a variable and its place in the environment, one that came in it too', async () => {
  const s = run('export A=1; unset A HOME; node a.js "${A-unset}" "${HOME-unset}"; HOME=/x; node b.js; export HOME; node c.js; unset -v B; unset -f f', { env: { HOME: '/root' } });
  assert.equal(await s.exit, 0);
  assert.deepEqual([s.ran[0].argv.slice(2), s.ran[0].env.A, s.ran[0].env.HOME], [['unset', 'unset'], undefined, undefined]);
  // Set again, it is a shell variable until it is exported again.
  assert.equal(s.ran[1].env.HOME, undefined);
  assert.equal(s.ran[2].env.HOME, '/x');
  // In a ( subshell ) too, and for sh -c.
  const sub = run('unset HOME; (node a.js); sh -c "node b.js"', { env: { HOME: '/root' } });
  await sub.exit;
  assert.deepEqual(sub.ran.map((r) => r.env.HOME), [undefined, undefined]);
  const bad = run('unset 1a');
  assert.equal(await bad.exit, 2);
  assert.deepEqual(bad.err, ['sh: unset: 1a: bad variable name\n']);
  // The last of -f and -v counts, as in dash.
  const fv = run('unset -fv A; unset -vf B; node a.js "${A-unset}" "${B-unset}"', { env: { A: '1', B: '2' } });
  await fv.exit;
  assert.deepEqual(fv.ran[0].argv.slice(2), ['unset', '2']);
});

test('unset in a pipe, a background command or a ( subshell ) stays in it', async () => {
  const s = run('unset HOME | true; (unset X); unset X & node a.js "$HOME" "$X"', { env: { HOME: '/root', X: 'inh' } });
  await s.exit;
  assert.deepEqual([s.ran[0].argv.slice(2), s.ran[0].env.HOME, s.ran[0].env.X], [['/root', 'inh'], '/root', 'inh']);
});

test('exit, or an error in a special builtin (export, unset), ends the script, as in sh; in a subshell, a pipe or the background, that alone', async () => {
  for (const [script, code] of [['exit 3; node a.js', 3], ['unset 1a; node a.js', 2], ['export -x A; node a.js', 2], ['false || exit 4 && node a.js; node b.js', 4]] as const) {
    const s = run(script);
    assert.equal(await s.exit, code, script);
    assert.deepEqual(s.ran, [], script);
  }
  const sub = run('(unset 1a; node a.js); export -x A | true; exit 3 | true; unset 1a & node b.js');
  assert.equal(await sub.exit, 0);
  assert.deepEqual(sub.argv(), ['b.js']);
});

test('NAME=value before unset or :, special builtins, stays set in the shell, as in sh', async () => {
  const s = run('A=1 unset B; C=2 :; node a.js "${A-u}" "${C-u}"');
  await s.exit;
  assert.deepEqual([s.ran[0].argv.slice(2), s.ran[0].env.A, s.ran[0].env.C], [['1', '2'], undefined, undefined]);
});

test('cd with no HOME, or an empty one, stays where it is', async () => {
  const files = { '/app/dist/p.js': '' };
  const s = run('cd dist; unset HOME; cd; node p.js; HOME=; cd; node p.js', { files, env: { HOME: '/root' } });
  assert.equal(await s.exit, 0);
  assert.deepEqual([s.ran.map((r) => r.cwd), s.err], [['/app/dist', '/app/dist'], []]);
  const missing = run('cd', { env: { HOME: '/nowhere' } });
  assert.equal(await missing.exit, 1);
  assert.deepEqual(missing.err, ['sh: cd: /nowhere: No such file or directory\n']);
});

test('redirections are not arguments: an fd before > < >> is part of it, and /dev/null or another fd is ignored (the output goes to the log)', async () => {
  // As sh: `2>&1` is one redirection, its 2 and 1 no argument or command; `2 >x` (a space) keeps the 2.
  const cases: [string, string[][]][] = [
    ['node server.js 2>&1', [['node', 'server.js']]],
    ['node server.js > /dev/null 2>&1', [['node', 'server.js']]],
    ['node server.js >/dev/null 2>/dev/null', [['node', 'server.js']]],
    ['node a.js &>/dev/null; node b.js &>> /dev/null', [['node', 'a.js'], ['node', 'b.js']]],
    ['node a.js 1>&2 >>/dev/null <&0 x', [['node', 'a.js', 'x']]],
    ['node a.js 2 >&2', [['node', 'a.js', '2']]],
    ['node a.js "2">&1', [['node', 'a.js', '2']]],
    ['node a.js 2>&1 | pino-pretty', [['node', 'a.js']]],
  ];
  for (const [script, argvs] of cases) {
    const s = run(script);
    assert.equal(await s.exit, 0, script);
    assert.deepEqual(
      s.ran.map((r) => r.argv),
      argvs,
      script,
    );
    if (!script.includes('|')) assert.deepEqual(s.err, [], script);
  }
  // `||` still sees the command's own code.
  const f = run('node fail.js 2>/dev/null || node b.js', { code: fails });
  assert.equal(await f.exit, 0);
  assert.deepEqual(
    f.ran.map((r) => r.argv),
    [['node', 'fail.js'], ['node', 'b.js']],
  );
  // To or from a file: the command runs, with a note that its output stays in the log.
  const file = run('node c.js > c.log 2> /dev/null && node d.js < in.txt');
  assert.equal(await file.exit, 0);
  assert.deepEqual(file.argv(), ['c.js', 'd.js']);
  assert.deepEqual(file.err, ['sh: redirection to c.log is not supported; the output goes to the log\n', 'sh: redirection from in.txt is not supported\n']);
});

test('variables expand when their command runs: after an assignment or export before it', async () => {
  const s = run('export X=1 && node a.js $X; Y=2; node b.js "$Y" ${Y}; X=3 node c.js $X', { env: { X: '0' } });
  await s.exit;
  assert.deepEqual(
    s.ran.map((r) => r.argv),
    // `X=3 node c.js $X`: sh expands $X before the assignment, as here.
    [
      ['node', 'a.js', '1'],
      ['node', 'b.js', '2', '2'],
      ['node', 'c.js', '1'],
    ],
  );
});

test('${VAR-word} uses word if VAR is unset, ${VAR:-word} if unset or empty; = also assigns it, + uses word if set', async () => {
  const s = run('node a.js ${E:-3000} ${E-3000} ${U:-1} ${U-2} "${S:-x}" ${S-y} ${U:-$S} ${N:-${S}z}; node b.js ${A=4} $A ${E:=5} $E ${S:+on} ${E+on} ${U+on}.', { env: { E: '', S: 's' } });
  await s.exit;
  assert.deepEqual(s.ran[0].argv, ['node', 'a.js', '3000', '1', '2', 's', 's', 's', 'sz']);
  assert.deepEqual(s.ran[1].argv, ['node', 'b.js', '4', '4', '5', '5', 'on', 'on', '.']);
  // The word's quotes are removed.
  const q = run(`node a.js \${U:-"a b"} \${U:-'x y'} "\${U:-"c d"}" \${U:-"$S"z} \${S:+'on'}`, { env: { S: 's' } });
  await q.exit;
  assert.deepEqual(q.ran[0].argv, ['node', 'a.js', 'a b', 'x y', 'c d', 'sz', 'on']);
});

test('a word starting with # starts a comment, to the end of the line; a newline ends a command, a backslash before it continues the line', async () => {
  const s = run('node a.js #start it\nnode b#c.js "#q" && \\\n  node c.js\n\nnode d.js &&\n node e.js # done');
  assert.equal(await s.exit, 0);
  assert.deepEqual(
    s.ran.map((r) => r.argv),
    [['node', 'a.js'], ['node', 'b#c.js', '#q'], ['node', 'c.js'], ['node', 'd.js'], ['node', 'e.js']],
  );
});

test('( list ) runs in a subshell: its cd stays in it; $( ) is said to be unsupported', async () => {
  const s = run('(cd client && node c.js) & node s.js; (node t.js 2>&1)', { files: { '/app/client/c.js': '' } });
  assert.equal(await s.exit, 0);
  // (The subshell runs in the background, beside s.js: in either order.)
  assert.deepEqual(
    s.ran.map((r) => [r.argv[1], r.cwd]).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ['c.js', '/app/client'],
      ['s.js', '/app'],
      ['t.js', '/app'],
    ],
  );
  const sub = run('node a.js $(cat port)');
  assert.equal(await sub.exit, 2);
  assert.deepEqual(sub.ran, []);
  assert.deepEqual(sub.err, ['sh: command substitution $( ) is not supported in the browser runtime\n']);
  const open = run('(node a.js');
  assert.equal(await open.exit, 2);
  assert.match(open.err.join(''), /syntax error/);
  // A here-document's lines are not commands: it is said to be unsupported.
  const here = run('node s.js <<EOF\nhello\nEOF');
  assert.equal(await here.exit, 2);
  assert.deepEqual(here.ran, []);
  assert.deepEqual(here.err, ['sh: here-documents (<<) are not supported in the browser runtime\n']);
  // A piped subshell is named in the note.
  const piped = run('(node a.js) | pino-pretty');
  await piped.exit;
  assert.deepEqual(piped.err, ['sh: pipes are not supported; running "(node a.js)" alone\n']);
});

test("what a subshell, sh -c or npm script sets stays in it, as in sh: the shell that runs it doesn't see it", async () => {
  const files = { '/app/package.json': JSON.stringify({ scripts: { setx: 'export X=1' } }) };
  const s = run(`(export X=1); node a.js $X; (X=1); node b.js "$X"; sh -c 'export X=1'; npm run setx; node c.js "\${X-unset}"`, { files });
  await s.exit;
  assert.deepEqual(
    s.ran.map((r) => r.argv),
    [
      ['node', 'a.js'],
      ['node', 'b.js', ''],
      ['node', 'c.js', 'unset'],
    ],
  );
  // What the shell set reaches the subshell.
  const into = run('X=2; (node a.js $X)');
  await into.exit;
  assert.deepEqual(into.ran[0].argv, ['node', 'a.js', '2']);
});

test("npm run runs a script's pre and post scripts, the post one only if the script succeeded; arguments go to the script", async () => {
  const files = {
    '/app/package.json': JSON.stringify({
      scripts: { prebuild: 'node pre.js', build: 'node build.js', postbuild: 'node post.js', fail: 'node fail.js', postfail: 'node post.js', prex: 'node fail-pre.js', x: 'node fail-x.js || node y.js' },
    }),
  };
  const s = run('npm run build -- --fast', { files, code: fails });
  assert.equal(await s.exit, 0);
  assert.deepEqual(
    s.ran.map((r) => r.argv),
    [['node', 'pre.js'], ['node', 'build.js', '--fast'], ['node', 'post.js']],
  );
  assert.deepEqual(
    s.ran.map((r) => r.env.npm_lifecycle_event),
    ['prebuild', 'build', 'postbuild'],
  );
  const f = run('npm run fail', { files, code: fails });
  assert.equal(await f.exit, 1);
  assert.deepEqual(f.argv(), ['fail.js']);
  // A pre script that fails stops there: the script's own || is not reached.
  const p = run('npm run x', { files, code: fails });
  assert.equal(await p.exit, 1);
  assert.deepEqual(p.argv(), ['fail-pre.js']);
  // --ignore-scripts, before or after the name: the script alone, without the flag.
  for (const script of ['npm run build --ignore-scripts', 'npm run --ignore-scripts build']) {
    const i = run(script, { files });
    assert.equal(await i.exit, 0, script);
    assert.deepEqual(i.argv(), ['build.js'], script);
  }
  // After --, it is the script's.
  const a = run('npm run build -- --ignore-scripts', { files });
  await a.exit;
  assert.deepEqual(
    a.ran.map((r) => r.argv),
    [['node', 'pre.js'], ['node', 'build.js', '--ignore-scripts'], ['node', 'post.js']],
  );
  // npm takes only the first --: a later one is the script's (as are the words without one).
  for (const [script, argv] of [['npm run build --ignore-scripts -- a -- b', ['build.js a -- b']], ['npm run build --ignore-scripts a b', ['build.js a b']]] as const) {
    const d = run(script, { files });
    await d.exit;
    assert.deepEqual(d.argv(), argv, script);
  }
});

test('a command that is not a Node program exits with 127, as sh does for one it cannot find', async () => {
  const s = run('python3 app.py || node fallback.js');
  assert.equal(await s.exit, 0);
  assert.deepEqual(s.argv(), ['fallback.js']);
  assert.match(s.err.join(''), /sh: python3: not found/);
  assert.equal(await run('make').exit, 127);
});

test('npx, bunx and bun x run a package\'s binary with Node; bunx\'s --bun is dropped', async () => {
  const files = { '/app/node_modules/.sandburg-bins.json': JSON.stringify({ vite: 'node_modules/vite/bin/vite.js' }) };
  for (const script of ['npx vite --port 3000', 'bunx --bun vite --port 3000', 'bun x vite --port 3000']) {
    const r = run(script, { files });
    assert.equal(await r.exit, 0, script);
    assert.deepEqual(r.argv(), ['/app/node_modules/vite/bin/vite.js --port 3000'], script);
  }
});

test('a workspace package\'s script runs in its directory: npm -w, pnpm --filter, yarn workspace (by name from the workspace file, or by path)', async () => {
  const files = {
    '/app/package.json': JSON.stringify({ scripts: { dev: 'npm run dev --workspace=web' } }),
    '/app/.sandburg/workspace.json': JSON.stringify({ links: {}, packages: { web: 'apps/web', '@acme/api': 'services/api' } }),
    '/app/apps/web/package.json': JSON.stringify({ scripts: { dev: 'node web.js' } }),
    '/app/services/api/package.json': JSON.stringify({ scripts: { start: 'node api.js' } }),
  };
  for (const script of ['npm run dev', 'npm run dev -w web', 'npm -w apps/web run dev', 'pnpm --filter web dev', 'pnpm -F ./apps/web dev', 'yarn workspace web dev']) {
    const s = run(script, { files });
    assert.equal(await s.exit, 0, script);
    assert.deepEqual(s.ran.map((r) => [r.argv.slice(1).join(' '), r.cwd]), [['web.js', '/app/apps/web']], script);
  }
  const api = run('npm start -w @acme/api', { files });
  assert.equal(await api.exit, 0);
  assert.deepEqual(api.ran.map((r) => r.cwd), ['/app/services/api']);
});

test('every workspace\'s script (npm --workspaces, pnpm -r) is not run, and does not run the root\'s again', async () => {
  const files = { '/app/package.json': JSON.stringify({ scripts: { dev: 'npm run dev --workspaces' } }) };
  const s = run('npm run dev', { files });
  assert.equal(await s.exit, 127);
  assert.deepEqual(s.ran, []);
  assert.equal(await run('pnpm -r dev', { files }).exit, 127);
  assert.equal(await run('npm run dev -w missing', { files }).exit, 1);
});

test('a pnpm --filter selector other than a name or a directory is said to be unsupported, by name', async () => {
  const files = { '/app/.sandburg/workspace.json': JSON.stringify({ links: {}, packages: { web: 'apps/web' } }), '/app/apps/web/package.json': JSON.stringify({ scripts: { dev: 'node web.js' } }) };
  for (const selector of ['web...', './apps/*', '@scope/*', '...^web', '!web']) {
    const s = run(`pnpm --filter ${selector} dev`, { files });
    assert.equal(await s.exit, 1, selector);
    assert.match(s.err.join(''), new RegExp(`--filter ${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: .*not supported`), selector);
  }
  const missing = run('npm run dev -w nope', { files });
  assert.equal(await missing.exit, 1);
  assert.match(missing.err.join(''), /no workspace package "nope"/);
});

test('workspace names an object has from its prototype are not workspaces; several --filter are said to be unsupported', async () => {
  const files = { '/app/.sandburg/workspace.json': JSON.stringify({ links: {}, packages: { web: 'apps/web' } }), '/app/apps/web/package.json': JSON.stringify({ scripts: { dev: 'node web.js' } }) };
  for (const name of ['constructor', '__proto__', 'toString']) {
    const s = run(`npm run dev -w ${name}`, { files });
    assert.equal(await s.exit, 1, name);
    assert.match(s.err.join(''), new RegExp(`no workspace package "${name}"`));
  }
  const two = run('pnpm --filter web --filter api dev', { files });
  assert.equal(await two.exit, 1);
  assert.match(two.err.join(''), /several --filter .*not supported/);
});

test('selectors after -- are the script\'s arguments; several selectors are named with their values', async () => {
  const files = {
    '/app/.sandburg/workspace.json': JSON.stringify({ links: {}, packages: { web: 'apps/web', api: 'apps/api' } }),
    '/app/apps/web/package.json': JSON.stringify({ scripts: { dev: 'node web.js' } }),
  };
  const npm = run('npm run dev -w web -- -w foo', { files });
  assert.equal(await npm.exit, 0);
  assert.deepEqual(npm.argv(), ['web.js -w foo']);
  const pnpm = run('pnpm --filter web dev -- --filter x', { files });
  assert.equal(await pnpm.exit, 0);
  assert.deepEqual(pnpm.argv(), ['web.js --filter x']);
  const two = run('npm run dev -w web -w api', { files });
  assert.equal(await two.exit, 1);
  assert.match(two.err.join(''), /npm -w web -w api: several/);
  const eq = run('pnpm --filter=web --filter api dev', { files });
  assert.match(eq.err.join(''), /pnpm --filter=web --filter api: several/);
});

test("scripts and binaries an object has from its prototype are not a package's", async () => {
  const files = { '/app/package.json': JSON.stringify({ scripts: { dev: 'node a.js' } }), '/app/node_modules/.sandburg-bins.json': JSON.stringify({ vite: 'node_modules/vite/bin/vite.js' }) };
  for (const script of ['npm run constructor', 'npm run toString', 'hasOwnProperty', 'toString --x']) {
    const s = run(script, { files });
    assert.equal(await s.exit, 127, script);
    assert.deepEqual(s.ran, [], script);
  }
});

test("a script's own arguments after -- may look like the package manager's (-r, --workspaces)", async () => {
  const files = { '/app/package.json': JSON.stringify({ scripts: { test: 'node t.js' } }) };
  const s = run('npm test -- -r dotenv/config --workspaces', { files });
  assert.equal(await s.exit, 0);
  assert.deepEqual(s.argv(), ['t.js -r dotenv/config --workspaces']);
});

test("a script stopped in its sleep ends at once, as killed: the sleep's timer does not hold it", async () => {
  const s = run('sleep 600 && node server.js');
  s.kill();
  assert.equal(await s.exit, 143);
  assert.deepEqual(s.argv(), []);
});

test('a script stopped with a sleep in the background ends as killed, not with the code of the command before', async () => {
  const s = run('sleep 600 & true');
  await Promise.resolve();
  await Promise.resolve();
  s.kill();
  assert.equal(await s.exit, 143);
});

test('${VAR:-word} ends at its own }: not at one in quotes or escaped, nor at a nested ${ }\'s', async () => {
  const s = run(`node a.js \${A:-"x}y"} \${A:-'p}q'} \${A:-a\\}b} \${A:-\${B:-\${C:-ok}}} "\${A:-\${B:-in}}"`);
  await s.exit;
  assert.deepEqual(s.ran[0].argv, ['node', 'a.js', 'x}y', 'p}q', 'a}b', 'ok', 'in']);
  // An unused nested fallback assigns nothing.
  const lazy = run('node a.js ${S:-${B:=1}} "${B-unset}"', { env: { S: 's' } });
  await lazy.exit;
  assert.deepEqual(lazy.ran[0].argv, ['node', 'a.js', 's', 'unset']);
});

test('$( ) in a ${VAR:-word} or a skipped ( subshell ) is said to be unsupported too; quoted or escaped, it is text', async () => {
  for (const script of ['node a.js ${PORT:-$(cat port)}', 'node a.js "${PORT:-$(cat port)}"', 'true || (node a.js $(cat port))', 'false && (node a.js "x)']) {
    const s = run(script);
    assert.equal(await s.exit, 2, script);
    assert.deepEqual(s.ran, [], script);
  }
  const text = run(`node a.js \${PORT:-'$(x)'} \${PORT:-\\$(y)}`);
  assert.equal(await text.exit, 0);
  assert.deepEqual(text.ran[0].argv, ['node', 'a.js', '$(x)', '$(y)']);
});

test("a comment in a ( subshell ) is not its end: a ) in it is the comment's", async () => {
  const s = run('(node a.js # )\n)');
  assert.equal(await s.exit, 0);
  assert.deepEqual(s.argv(), ['a.js']);
});

test('in a ( subshell ), a comment after a line continuation is still a comment', async () => {
  const s = run('(node a.js; \\\n# ) comment\nnode b.js)');
  assert.equal(await s.exit, 0);
  assert.deepEqual(
    s.ran.map((r) => r.argv),
    [
      ['node', 'a.js'],
      ['node', 'b.js'],
    ],
  );
});

test('in a ( subshell ), a # inside a word is literal, even after an escaped space or a quote', async () => {
  const s = run("(node a.js x\\ #) && (node b.js 'y'#)");
  assert.equal(await s.exit, 0);
  assert.deepEqual(
    s.ran.map((r) => r.argv),
    [
      ['node', 'a.js', 'x #'],
      ['node', 'b.js', 'y#'],
    ],
  );
});

test("a background command's ${VAR:=word} and assignments stay in it, as in sh", async () => {
  const s = run('node a.js ${PORT:=8000} & node b.js "${PORT-unset}"; X=1 & node c.js "${X-unset}"');
  assert.equal(await s.exit, 0);
  const argvs = s.ran.map((r) => r.argv);
  assert.deepEqual(argvs[0], ['node', 'a.js', '8000']);
  assert.deepEqual(argvs.slice(1), [
    ['node', 'b.js', 'unset'],
    ['node', 'c.js', 'unset'],
  ]);
});

test("a pre script's background command does not hold the script: it starts when the pre script's foreground ends", async () => {
  const files = { '/app/package.json': JSON.stringify({ scripts: { predev: 'node watch.js & node setup.js', dev: 'node dev.js', prebad: 'node w.js & node fail.js', bad: 'node no.js' } }) };
  const s = run('npm run dev', { files, code: (argv) => (argv[1] === 'watch.js' ? null : 0) });
  let ended = false;
  void s.exit.then(() => (ended = true));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(s.argv(), ['watch.js', 'setup.js', 'dev.js']);
  // The command ends once the watcher does too.
  assert.equal(ended, false);
  s.ran[0].exit(1);
  assert.equal(await s.exit, 0);
  // A failing foreground still stops it.
  const b = run('npm run bad', { files, code: fails });
  assert.equal(await b.exit, 1);
  assert.deepEqual(b.argv(), ['w.js', 'fail.js']);
});

test('npm run run passes args after script name, exit defaults to $? and rejects non-numeric args, sleep inf is killable, and cross-env/env do not leak scope', async () => {
  const files = { '/app/package.json': JSON.stringify({ scripts: { run: 'node runner.js' } }) };
  const s = run('npm run run -- --flag', { files });
  assert.equal(await s.exit, 0);
  assert.deepEqual(s.argv(), ['runner.js --flag']);

  assert.equal(await run('false; exit').exit, 1);
  assert.equal(await run('true; exit').exit, 0);
  assert.equal(await run('exit -1').exit, 255);
  assert.equal(await run('exit +5').exit, 5);
  assert.equal(await run('exit 9007199254740993').exit, 1);
  const badExit = run('exit nope');
  assert.equal(await badExit.exit, 2);
  assert.match(badExit.err.join(''), /numeric argument required/);

  const inf = run('sleep inf && node never.js');
  inf.kill();
  assert.equal(await inf.exit, 143);
  assert.deepEqual(inf.argv(), []);

  const scoped = run('cross-env FOO=1; env BAR=2 export BAZ=3; node a.js "${FOO-unset}" "${BAR-unset}" "${BAZ-unset}"');
  assert.equal(await scoped.exit, 0);
  assert.deepEqual(scoped.ran[0].argv, ['node', 'a.js', 'unset', 'unset', 'unset']);
});
