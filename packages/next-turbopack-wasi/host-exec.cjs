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
/**
 * Commands whose process group had no member left when they exited. A group's id is reserved only while
 * a member lives: such a group's id can name another process's group by now, so it is never signalled.
 * @type {WeakSet<import('node:child_process').ChildProcess>}
 */
const emptyGroups = new WeakSet();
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
    child.on('exit', () => {
      if (!detached || !child.pid) return;
      try {
        process.kill(-child.pid, 0);
      } catch {
        emptyGroups.add(child);
      }
    });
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
        // A process it started can hold the pipes open after it exits: close them here, so that the
        // command closes, and the writer's next write fails if the kill did not reach it.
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
  // What the command started can outlive it, in its process group, and hold its pipes (so it has not
  // closed): the group is killed after the command exits too, while it had members then (their group's
  // id stays reserved while one lives). A process that left the group is not reached: an overflow
  // closes its pipes.
  const exited = child.exitCode !== null || child.signalCode !== null;
  if (exited && (!detached || emptyGroups.has(child))) return;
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
