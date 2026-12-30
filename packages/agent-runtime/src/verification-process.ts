import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { VerificationApp } from './projects.js';

const windows = process.platform === 'win32';
const exec = promisify(execFile);
const commandTimeoutMs = 10 * 60_000;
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
    stdio: 'ignore',
    windowsHide: true,
  });
  const done = new Promise<string | undefined>((resolve) => {
    child.once('error', (error: NodeJS.ErrnoException) => {
      resolve(`could not start (${error.code ?? 'unknown error'})`);
    });
    child.once('exit', (code, signal) => {
      resolve(code === 0 ? undefined : code === null ? `stopped by ${signal ?? 'a signal'}` : `exited ${String(code)}`);
    });
  });
  return {
    done,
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
    },
  };
}

export async function runCheck(command: string, cwd: string, signal: AbortSignal): Promise<string | undefined> {
  signal.throwIfAborted();
  const proc = launch(command, cwd);
  const timer = new AbortController();
  try {
    return await Promise.race([
      proc.done,
      delay(commandTimeoutMs, 'timed out', { signal: AbortSignal.any([timer.signal, signal]), ref: false }),
    ]);
  } finally {
    timer.abort();
    await proc.stop();
  }
}

type AppResult<T> = { ok: true; evidence: string; result: T } | { ok: false; evidence: string };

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

export async function withApp<T>(
  app: VerificationApp, cwd: string, signal: AbortSignal,
  run: (origin: string, signal: AbortSignal) => Promise<T>,
): Promise<AppResult<T>> {
  const port = String(await freePort());
  signal.throwIfAborted();
  const host = '127.0.0.1';
  const origin = `http://${host}:${port}`;
  const command = app.start.replaceAll('{host}', host).replaceAll('{port}', port);
  const proc = launch(command, cwd, { HOST: host, PORT: port, SERVER_ADDRESS: host, SERVER_PORT: port });
  const finished = new AbortController();
  const stop = AbortSignal.any([signal, finished.signal]);
  const running = check();
  try {
    return await Promise.race([running,
      proc.done.then((failure): AppResult<T> => ({
        ok: false,
        evidence: `App ${failure ?? 'exited'} before verification completed`,
      })),
    ]);
  } finally {
    finished.abort();
    try {
      await proc.stop();
    } finally {
      await running.catch(() => undefined);
    }
  }

  async function check(): Promise<AppResult<T>> {
    const url = `${origin}${app.path}`;
    const polling = AbortSignal.any([stop, AbortSignal.timeout(app.timeoutMs)]);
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
      evidence: `GET ${app.path} did not return 2xx before the timeout${status === undefined ? '' : ` (last HTTP ${String(status)})`}`,
    };
    return { ok: true, evidence: `GET ${app.path} returned HTTP ${String(status)}`, result: await run(origin, stop) };
  }
}
