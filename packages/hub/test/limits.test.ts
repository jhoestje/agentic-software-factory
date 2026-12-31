import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubStore, LimitsWatcher, loadLimits } from '@factory/hub';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const shippedLimits = fileURLToPath(new URL('../../../config/policies/limits.yaml', import.meta.url));
const server = fileURLToPath(new URL('../dist/server.js', import.meta.url));

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'limits-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true });
});

const limitsFile = () => join(directory, 'limits.yaml');

/** Writes a complete limits file; `overrides` replaces single values. */
const writeLimits = (overrides: Record<string, number> = {}) => {
  const values: Record<string, number> = {
    plan_reworks: 2,
    verifier_rejections: 2,
    crash_retries: 2,
    developer_attempts: 5,
    plan_reworks_with_two_architects: 1,
    ...overrides,
  };
  const text = Object.entries(values)
    .map(([name, value]) => `${name}: ${String(value)}`)
    .join('\n');
  writeFileSync(limitsFile(), text);
};

describe('the limits file', () => {
  it('names the path when the file is missing', () => {
    expect(() => loadLimits(limitsFile())).toThrow(/limits\.yaml/);
  });

  it('rejects content that is not valid YAML', () => {
    writeFileSync(limitsFile(), 'crash_retries: [oops');
    expect(() => loadLimits(limitsFile())).toThrow(/limits\.yaml/);
  });

  it('rejects a file that misses a limit', () => {
    writeFileSync(limitsFile(), 'crash_retries: 2\n');
    expect(() => loadLimits(limitsFile())).toThrow(/limits\.yaml/);
  });

  it('rejects a limit that is not a usable count', () => {
    writeLimits({ crash_retries: -1 });
    expect(() => loadLimits(limitsFile())).toThrow(/limits\.yaml/);
  });

  it('rejects a limit the Hub does not know', () => {
    writeLimits({ crash_retries_max: 3 });
    expect(() => loadLimits(limitsFile())).toThrow(/limits\.yaml/);
  });

  it('reads the limits the factory ships', () => {
    expect(loadLimits(shippedLimits)).toEqual({
      plan_reworks: 2,
      verifier_rejections: 2,
      crash_retries: 2,
      job_retries: 2,
      developer_attempts: 5,
      plan_reworks_with_two_architects: 1,
    });
  });

  it('keeps the last valid limits and warns when the file becomes unusable', () => {
    writeLimits();
    const warnings: string[] = [];
    const watcher = new LimitsWatcher(limitsFile(), (message) => warnings.push(message));
    const valid = watcher.current;
    expect(valid.crash_retries).toBe(2);
    writeFileSync(limitsFile(), 'crash_retries: [oops');
    expect(watcher.current).toEqual(valid);
    rmSync(limitsFile());
    expect(watcher.current).toEqual(valid);
    expect(warnings).toHaveLength(2);
    for (const warning of warnings) expect(warning).toMatch(/limits/i);
  });
});

describe('crash retries in force', () => {
  it('makes a job dead after the lost claims the file allows', () => {
    writeLimits({ crash_retries: 1 });
    let now = 1_000;
    const store = new HubStore(join(directory, 'queue.sqlite'), {
      leaseMs: 100,
      crashRetries: loadLimits(limitsFile()).crash_retries,
      now: () => now,
    });
    try {
      const sessionId = store.register({ id: 'echo-1', role: 'echo', configHash: 'abc' });
      const job = store.enqueue({ role: 'echo', type: 'test', payload: null });
      store.claim('echo-1', sessionId);
      now += 100;
      store.claim('echo-1', sessionId);
      now += 100;
      expect(store.claim('echo-1', sessionId)).toBeNull();
      expect(store.getJob(job.id)).toMatchObject({ state: 'dead', attempt: 2 });
    } finally {
      store.close();
    }
  });
});

describe('Hub startup', () => {
  it('refuses to start when the limits file is unusable, and says why', async () => {
    writeFileSync(limitsFile(), 'crash_retries: [oops');
    const stopped = await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
      execFile(
        process.execPath,
        [server],
        { env: { ...process.env, HUB_LIMITS: limitsFile(), HUB_DB: join(directory, 'hub.sqlite') } },
        (error, _stdout, stderr) => {
          if (error) resolve({ code: typeof error.code === 'number' ? error.code : 1, stderr });
          else reject(new Error('The Hub started although the limits file is unusable'));
        },
      );
    });
    expect(stopped.code).toBe(1);
    expect(stopped.stderr).toMatch(/limits\.yaml/);
  });
});