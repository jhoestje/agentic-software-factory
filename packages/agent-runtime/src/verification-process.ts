import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { VerificationApp } from './projects.js';

const windows = process.platform === 'win32';
const exec = promisify(execFile);
const commandTimeoutMs = 10 * 60_000;
/** How much of a command's output a finding carries. Test runners put the failures and the summary at the end. */
const outputLimit = 4_000;
const toolchainEnv = [
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'SYSTEMROOT',
  'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'JAVA_HOME',
  'MAVEN_HOME', 'M2_HOME', 'PNPM_HOME',
];

export function verificationEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of toolchainEnv) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function launch(command: string, cwd: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const env = verificationEnv();
  const child = spawn(windows ? 'cmd.exe' : 'sh', [...(windows ? ['/d', '/c'] : ['-c']), command], {
    cwd,
    env: { ...env, ...extraEnv },
    detached: !windows,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  let cut = false;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      const all = output + chunk;
      // Keeps more than the limit, because colour codes are removed only when the output is read.
      cut ||= all.length > outputLimit * 4;
      output = all.slice(-outputLimit * 4);
    });
  }
  // The last output can arrive just after the exit. A process left behind may hold the pipe open, so do not wait long.
  const drained = new Promise<void>((resolve) => child.once('close', () => { resolve(); }));
  const done = new Promise<string | undefined>((resolve) => {
    child.once('error', (error: NodeJS.ErrnoException) => {
      resolve(`could not start (${error.code ?? 'unknown error'})`);
    });
    child.once('exit', (code, signal) => {
      const ended = code === 0 ? undefined : code === null ? `stopped by ${signal ?? 'a signal'}` : `exited ${String(code)}`;
      void Promise.race([drained, delay(500, undefined, { ref: false })]).then(() => { resolve(ended); });
    });
  });
  return {
    done,
    /** The end of what the process wrote so far. */
    output(): string {
      const text = stripVTControlCharacters(output).trim();
      return cut || text.length > outputLimit ? `...(earlier output cut)...\n${text.slice(-outputLimit)}` : text;
    },
    async stop() {
      if (child.pid === undefined) return;
      if (windows) {
        if (child.exitCode === null && child.signalCode === null) {
          await exec('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
            env,
            timeout: 5_000,
            windowsHide: true,
          }).catch(() => {
            if (child.exitCode === null && child.signalCode === null) throw new Error('Could not stop the verification process');
          });
        }
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      await done;
      child.stdout.destroy();
      child.stderr.destroy();
    },
  };
}

export interface CheckFailure {
  /** What went wrong in a few words, e.g. `exited 1`. */
  reason: string;
  /** The end of the command's output; may be empty. */
  output: string;
}

/** Runs one command to its end. Returns undefined when it succeeds. */
export async function runCheck(command: string, cwd: string, signal: AbortSignal): Promise<CheckFailure | undefined> {
  signal.throwIfAborted();
  const proc = launch(command, cwd);
  const timer = new AbortController();
  try {
    const reason = await Promise.race([
      proc.done,
      delay(commandTimeoutMs, 'timed out', { signal: AbortSignal.any([timer.signal, signal]), ref: false }),
    ]);
    return reason === undefined ? undefined : { reason, output: proc.output() };
  } finally {
    timer.abort();
    await proc.stop();
  }
}

type AppResult<T> = { ok: true; evidence: string; result: T } | { ok: false; evidence: string; output: string };

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((error) => {
        if (error) reject(error);
        else if (address && typeof address !== 'string') resolve(address.port);
        else reject(new Error('Could not allocate a verifier port'));
      });
    });
  });
}

interface Started {
  origin: string;
  proc: ReturnType<typeof launch>;
}

/** Polls `origin + path` until it answers 2xx; fails after `timeoutMs`. */
async function probe(origin: string, path: string, timeoutMs: number, stop: AbortSignal): Promise<{ ok: boolean; evidence: string }> {
  const url = `${origin}${path}`;
  const polling = AbortSignal.any([stop, AbortSignal.timeout(timeoutMs)]);
  let status: number | undefined;
  while (!polling.aborted) {
    try {
      const response = await fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.any([polling, AbortSignal.timeout(1_000)]),
      });
      await response.body?.cancel();
      status = response.status;
      if (response.ok) break;
    } catch {
      // The server may still be starting.
    }
    await delay(200, undefined, { signal: polling }).catch(() => undefined);
  }
  stop.throwIfAborted();
  if (status === undefined || status < 200 || status >= 300) return {
    ok: false,
    evidence: `GET ${path} did not return 2xx before the timeout${status === undefined ? '' : ` (last HTTP ${String(status)})`}`,
  };
  return { ok: true, evidence: `GET ${path} returned HTTP ${String(status)}` };
}

/** Launches one app and waits for its probe to succeed, or says why it never became healthy. */
async function startApp(
  app: Omit<VerificationApp, 'also'>, cwd: string, stop: AbortSignal, extraEnv: NodeJS.ProcessEnv = {},
): Promise<AppResult<Started>> {
  const port = String(app.port ?? (await freePort()));
  const host = '127.0.0.1';
  const origin = `http://${host}:${port}`;
  const command = app.start.replaceAll('{host}', host).replaceAll('{port}', port);
  const proc = launch(command, cwd, { HOST: host, PORT: port, SERVER_ADDRESS: host, SERVER_PORT: port, ...extraEnv });
  try {
    const outcome = await Promise.race([
      probe(origin, app.path, app.timeoutMs, stop).then((check): AppResult<Started> =>
        check.ok ? { ok: true, evidence: check.evidence, result: { origin, proc } } : { ok: false, evidence: check.evidence, output: proc.output() },
      ),
      proc.done.then((failure): AppResult<Started> => ({
        ok: false,
        evidence: `exited during startup (${failure ?? 'clean exit'})`,
        output: proc.output(),
      })),
    ]);
    if (!outcome.ok) await proc.stop();
    return outcome;
  } catch (error) {
    await proc.stop();
    throw error;
  }
}

/**
 * Starts the app's dependency apps (`also`) in order — each probed healthy
 * before the next — then the app itself, then runs the check. The checked app's
 * environment gets the dependency origins as `ALSO_1_ORIGIN`, `ALSO_2_ORIGIN`…
 * Everything is stopped afterwards; a process that dies mid-check fails it.
 */
export async function withApp<T>(
  app: VerificationApp, cwd: string, signal: AbortSignal,
  run: (origin: string, signal: AbortSignal) => Promise<T>,
): Promise<AppResult<T>> {
  signal.throwIfAborted();
  const started: { start: string; proc: ReturnType<typeof launch> }[] = [];
  const origins: string[] = [];
  const finished = new AbortController();
  const stop = AbortSignal.any([signal, finished.signal]);
  try {
    for (const dep of app.also) {
      const up = await startApp(dep, cwd, stop);
      if (!up.ok) return { ok: false, evidence: `Dependency app (${dep.start}): ${up.evidence}`, output: up.output };
      started.push({ start: dep.start, proc: up.result.proc });
      origins.push(up.result.origin);
    }
    const main = await startApp(
      app, cwd, stop,
      Object.fromEntries(origins.map((origin, index) => [`ALSO_${String(index + 1)}_ORIGIN`, origin])),
    );
    if (!main.ok) return { ok: false, evidence: main.evidence, output: main.output };
    started.push({ start: app.start, proc: main.result.proc });
    const running = run(main.result.origin, stop);
    const outcome = await Promise.race([
      running.then((result): AppResult<T> => ({ ok: true, evidence: main.evidence, result })),
      ...started.map(({ start, proc }) => proc.done.then((failure): AppResult<T> => ({
        ok: false,
        evidence: `App (${start}) ${failure ?? 'exited'} before verification completed`,
        output: proc.output(),
      }))),
    ]);
    await running.catch(() => undefined);
    return outcome;
  } finally {
    finished.abort();
    await Promise.all(started.map(({ proc }) => proc.stop()));
  }
}
