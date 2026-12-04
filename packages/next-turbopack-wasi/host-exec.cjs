'use strict';
/**
 * WebAssembly cannot start processes, and Turbopack's Go support runs Go (`go list`, `go build`) and
 * the executables it builds. The module calls `exec` to run one (wasiSetExec, see the patch's
 * turbopack-go/src/process.rs): the command's whole environment is `env`, its stdin `input` (or none).
 * It calls `cancel` with the request's id when its build no longer waits for the command: that kills
 * the command and what it started (go build's compiler), as Turbopack does natively. The kill is sent,
 * not awaited: the module's side drops its request without waiting for the process to be reaped.
 */
const { spawn } = require('node:child_process');

/** @type {Map<number, import('node:child_process').ChildProcess>} */
const running = new Map();
// Its own process group, which cancel kills as one (not on Windows, where detached opens a console).
const detached = process.platform !== 'win32';

exports.exec = function exec({ id, program, args, env, cwd, input }) {
  return new Promise((resolve) => {
    const stdout = [];
    const stderr = [];
    let child;
    let inputFailed = false;
    try {
      child = spawn(program, args, { cwd: cwd ?? undefined, env, detached, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: 127, stdout: Buffer.alloc(0), stderr: Buffer.from(`${program}: ${error.message}\n`) });
      return;
    }
    running.set(id, child);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    // A command that cannot start (ENOENT) reports an error and then closes, without an exit code.
    child.on('error', (error) => stderr.push(Buffer.from(`${program}: ${error.message}\n`)));
    if (input) {
      // A command that did not get all of its input (EPIPE) has failed, whatever its exit code says.
      child.stdin.on('error', (error) => {
        inputFailed = true;
        stderr.push(Buffer.from(`${program}: writing its input: ${error.message}\n`));
        exports.cancel(id);
      });
      child.stdin.end(input);
    }
    child.on('close', (code, signal) => {
      running.delete(id);
      const status = code ?? (signal ? null : 127);
      resolve({ code: inputFailed && status === 0 ? 1 : status, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
  });
};

exports.cancel = function cancel(id) {
  const child = running.get(id);
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
    // Windows has no process groups: taskkill /T ends the command's whole tree.
    else if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill('SIGKILL'));
    else child.kill('SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
};
