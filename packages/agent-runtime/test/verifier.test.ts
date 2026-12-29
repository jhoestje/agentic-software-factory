import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubClient, loadHarness, type JobTools, verifierRole } from '@factory/agent-runtime';
import type { ModelProvider } from '@factory/model-provider';
import type { Job } from '@factory/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const repository = 'chef/tasks';
const commit = 'a'.repeat(40);
const job: Job = {
  id: 1,
  role: 'verifier',
  type: 'verification',
  storyId: 'story-1',
  payload: { source: { repository }, commit, criteria: ['health endpoint responds'] },
  attempt: 1,
  state: 'claimed',
  claimedBy: 'verifier-1',
  leaseExpiresAt: null,
  result: null,
  error: null,
  createdAt: 0,
  updatedAt: 0,
};
const pass = { outcome: 'pass', findings: [], checks: [{ criterion: 1, passed: true, evidence: 'GET /health returned HTTP 200' }] };
const harness = loadHarness(fileURLToPath(new URL('../../../agents/verifier', import.meta.url)));
const smoke = '  smoke:\n    start: node app.cjs\n    path: /health\n    timeoutMs: 2000\n';
let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'verifier-'));
  writeFileSync(join(directory, 'setup.cjs'), `require('node:fs').writeFileSync('setup.ok', 'yes');`);
  writeFileSync(join(directory, 'test.cjs'), `
    if (process.env.HUB_GITHUB_TOKEN || !require('node:fs').existsSync('setup.ok')) process.exit(1);
  `);
  writeFileSync(join(directory, 'app.cjs'), `
    const server = require('node:http').createServer((req, res) => {
      res.statusCode = req.url === '/health' ? 200 : 404;
      res.end();
    });
    server.listen(Number(process.env.PORT), process.env.HOST, () => {
      require('node:fs').writeFileSync('port', String(server.address().port));
    });
  `);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true });
});

function fixture(verification = `verification:\n  setup: [node setup.cjs]\n${smoke}`) {
  writeFileSync(join(directory, 'chef--tasks.yaml'), `verify: node test.cjs\ncommands: [node test.cjs]\n${verification}`);
  const hub = new HubClient('http://127.0.0.1:1');
  vi.spyOn(hub, 'repoContext').mockResolvedValue({ repository, sha: 'b'.repeat(40), branch: 'main', tree: [], files: [], truncated: false });
  vi.spyOn(hub, 'commitChange').mockResolvedValue({ sha: commit, subject: 'work', diff: '+actual change', truncated: false });
  const structured = vi.fn<ModelProvider['structured']>(() => Promise.resolve(pass));
  const tools = {
    workspace: vi.fn(() => Promise.resolve({ path: directory, repository, sha: commit })),
    pinCommit: vi.fn(() => Promise.resolve()),
    reportContext: vi.fn<JobTools['reportContext']>(() => Promise.resolve()),
  };
  const provider: ModelProvider = { structured, toolTurn: () => Promise.reject(new Error('Unexpected tool turn')) };
  return { handle: verifierRole(harness, provider, 'm', hub, directory), tools, structured };
}

it('runs setup, tests and a real loopback smoke check at the job checkout before asking for a verdict', async () => {
  vi.stubEnv('HUB_GITHUB_TOKEN', 'fake-fixture-value');
  const { handle, tools, structured } = fixture();
  await expect(handle(job, new AbortController().signal, tools)).resolves.toEqual(pass);
  expect(structured).toHaveBeenCalledTimes(1);
  const message = tools.reportContext.mock.calls[0]?.[0].messages[1]?.content;
  expect(message).toContain(`Independent checks at ${commit}`);
  expect(message).toContain('Tests passed: node test.cjs.');
  expect(message).toContain('GET /health returned HTTP 200');
  expect(message).toContain('+actual change');
  expect(tools.pinCommit).not.toHaveBeenCalled();
  const port = readFileSync(join(directory, 'port'), 'utf8');
  await expect(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
});

it('rejects a failing suite without starting the app or asking the model', async () => {
  const { handle, tools, structured } = fixture();
  writeFileSync(join(directory, 'test.cjs'), 'process.exit(2);');
  await expect(handle(job, new AbortController().signal, tools)).resolves.toMatchObject({
    outcome: 'reject', findings: ['Independent tests (node test.cjs) exited 2.'],
  });
  expect(structured).not.toHaveBeenCalled();
  expect(() => readFileSync(join(directory, 'port'))).toThrow('ENOENT');
});

it('rejects when the app starts but the configured path never succeeds, and stops the app', async () => {
  const { handle, tools, structured } = fixture(`verification:\n  setup: [node setup.cjs]\n${smoke.replace('/health', '/missing')}`);
  await expect(handle(job, new AbortController().signal, tools)).resolves.toMatchObject({
    outcome: 'reject', findings: [expect.stringContaining('last HTTP 404')],
  });
  expect(structured).not.toHaveBeenCalled();
  const port = readFileSync(join(directory, 'port'), 'utf8');
  await expect(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
});

it('does not run a project without operator opt-in or a workspace at the expected commit', async () => {
  const disabled = fixture('');
  await expect(disabled.handle(job, new AbortController().signal, disabled.tools)).resolves.toMatchObject({ outcome: 'question' });
  expect(disabled.tools.workspace).not.toHaveBeenCalled();
  const mismatch = fixture();
  mismatch.tools.workspace.mockResolvedValue({ path: directory, repository, sha: 'c'.repeat(40) });
  await expect(mismatch.handle(job, new AbortController().signal, mismatch.tools)).rejects.toThrow('did not check out');
  expect(() => readFileSync(join(directory, 'setup.ok'))).toThrow('ENOENT');
});

it('stops a running app when the verification claim is cancelled', async () => {
  const { handle, tools, structured } = fixture(
    `verification:\n  setup: [node setup.cjs]\n${smoke.replace('/health', '/missing').replace('2000', '10000')}`,
  );
  const stop = new AbortController();
  const running = handle(job, stop.signal, tools);
  const result = expect(running).rejects.toThrow('claim lost');
  try {
    await vi.waitFor(() => {
      expect(existsSync(join(directory, 'port'))).toBe(true);
    }, { timeout: 2_000 });
  } finally {
    stop.abort(new Error('claim lost'));
    await result;
  }
  expect(structured).not.toHaveBeenCalled();
  const port = readFileSync(join(directory, 'port'), 'utf8');
  await expect(fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
});
