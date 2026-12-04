'use strict';
/**
 * WebAssembly cannot start processes, and Turbopack's Go support runs Go (`go list`, `go build`) and
 * the executables it builds. The module calls this to run one (wasiSetExec, see the patch's
 * turbopack-go/src/process.rs): the command's whole environment is `env`, its stdin `input` (or none).
 */
const { spawn } = require('node:child_process');

module.exports = function exec({ program, args, env, cwd, input }) {
  return new Promise((resolve) => {
    const stdout = [];
    const stderr = [];
    let child;
    try {
      child = spawn(program, args, { cwd: cwd ?? undefined, env, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: 127, stdout: Buffer.alloc(0), stderr: Buffer.from(`${program}: ${error.message}\n`) });
      return;
    }
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    // A command that cannot start (ENOENT) reports an error and then closes, without an exit code.
    child.on('error', (error) => stderr.push(Buffer.from(`${program}: ${error.message}\n`)));
    if (input) child.stdin.end(input);
    child.on('close', (code, signal) => {
      resolve({ code: code ?? (signal ? null : 127), stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
  });
};
