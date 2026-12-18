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

/**
 * The most a command may write to stdout, and to stderr, in bytes. The output is the app's (its Go
 * code, the programs built from it) and is copied into the module's memory, which WebAssembly caps at
 * 4 GiB: a command that writes more is stopped and fails, where native Turbopack would keep it all.
 * `go list -deps -json`, the largest, writes a few MB for a large module.
 */
exports.maxOutput = 256 * 1024 * 1024;

/** @type {Map<number, import('node:child_process').ChildProcess>} */
const running = new Map();
/** @type {Set<number>} */
const cancelled = new Set();
const MAX_CANCELLED = 1000;
// Its own process group, which cancel kills as one (not on Windows, where detached opens a console).
const detached = process.platform !== 'win32';

exports.exec = function exec({ id, program, args, env, cwd, input }) {
  if (cancelled.delete(id)) {
    return Promise.resolve({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
  }
  return new Promise((resolve) => {
    const stdout = [];
    const stderr = [];
    let child;
    let inputFailed = false;
    let overflowed = false;
    try {
      child = spawn(program, args, { cwd: cwd ?? undefined, env, detached, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: 127, stdout: Buffer.alloc(0), stderr: Buffer.from(`${program}: ${error.message}\n`) });
      return;
    }
    running.set(id, child);
    const collect = (name, chunks) => {
      let size = 0;
      return (chunk) => {
        if (overflowed) return;
        size += chunk.length;
        if (size <= exports.maxOutput) {
          chunks.push(chunk);
          return;
        }
        overflowed = true;
        stderr.push(Buffer.from(`${program}: stopped, its ${name} passed ${exports.maxOutput} bytes\n`));
        exports.cancel(id);
        // What the command started can hold the pipes after it: closed here, so the command closes.
        child.stdout.destroy();
        child.stderr.destroy();
      };
    };
    child.stdout.on('data', collect('stdout', stdout));
    child.stderr.on('data', collect('stderr', stderr));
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
      // A command stopped for its output, or that did not get its input, has failed whatever its exit code says.
      resolve({ code: (inputFailed || overflowed) && status === 0 ? 1 : status, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
  });
};

exports.cancel = function cancel(id) {
  const child = running.get(id);
  if (!child) {
    if (cancelled.size >= MAX_CANCELLED) cancelled.delete(cancelled.values().next().value);
    cancelled.add(id);
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    // The command has exited, and been reaped: its process group's id is reserved only while a member
    // lives, so it may name another process's group by now, and is not signalled. What the command
    // started and still holds its pipes (so it has not closed) loses them: exec returns, and the next
    // write of whatever still writes to them fails.
    child.stdout?.destroy();
    child.stderr?.destroy();
    return;
  }
  try {
    if (detached && child.pid) {
      process.kill(-child.pid, 'SIGKILL');
      // In runtimes where process.kill(-pid) is a no-op (e.g. Sandburg's browser runtime), also kill the child directly.
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    } else if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill('SIGKILL'));
    } else child.kill('SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
  }
};
