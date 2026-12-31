import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubClient, loadHarness, type JobTools, projectConfig, verifierRole } from '@factory/agent-runtime';
import type { ModelProvider } from '@factory/model-provider';
import type { Job } from '@factory/shared';
import { chromium } from 'playwright';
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
const browserChannel = process.env.FACTORY_TEST_BROWSER_CHANNEL;
const browserAvailable = browserChannel === 'chrome' || browserChannel === 'msedge' || existsSync(chromium.executablePath());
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
    storyBranches: () => Promise.resolve([]),
    createStoryBranch: () => Promise.reject(new Error('Unexpected branch')),
    roleStatus: () => Promise.resolve([]),
    startRole: () => Promise.reject(new Error('Unexpected spawn')),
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

it('gives the developer the end of the output of a failing suite', async () => {
  const { handle, tools } = fixture();
  writeFileSync(join(directory, 'test.cjs'), `
    console.log('start-of-output');
    console.log('x'.repeat(50_000));
    console.log('\\u001b[31mexpected 2 to be 3\\u001b[0m');
    console.error('at sum.test.ts:7');
    process.exitCode = 1;
  `);
  const result = await handle(job, new AbortController().signal, tools) as { outcome: string; findings: string[] };
  expect(result.outcome).toBe('reject');
  const [finding = ''] = result.findings;
  expect(finding.split('\n')[0]).toBe('Independent tests (node test.cjs) exited 1.');
  expect(finding).toContain('expected 2 to be 3');
  expect(finding).toContain('at sum.test.ts:7');
  expect(finding).not.toContain('\u001b');
  expect(finding).not.toContain('start-of-output');
  expect(finding.length).toBeLessThan(5_000);
});

it('gives the developer the output of an app that cannot start', async () => {
  const { handle, tools } = fixture();
  writeFileSync(join(directory, 'app.cjs'), "console.error('Cannot find module ./routes'); process.exitCode = 3;");
  await expect(handle(job, new AbortController().signal, tools)).resolves.toMatchObject({
    outcome: 'reject',
    findings: [expect.stringMatching(/^Smoke check \(node app\.cjs\): exited during startup \(exited 3\)\.\n[^]*Cannot find module \.\/routes/)],
  });
});

it('does not wait for a process a finished suite left behind', async () => {
  const { handle, tools } = fixture();
  writeFileSync(join(directory, 'test.cjs'), `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'inherit' });
    child.unref();
    console.log('left one behind');
    process.exit(1);
  `);
  const started = Date.now();
  await expect(handle(job, new AbortController().signal, tools)).resolves.toMatchObject({
    outcome: 'reject', findings: [expect.stringContaining('left one behind')],
  });
  expect(Date.now() - started).toBeLessThan(10_000);
}, 20_000);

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

it('starts a dependency app first, injects its origin as ALSO_1_ORIGIN, and stops both after', async () => {
  writeFileSync(join(directory, 'dep.cjs'), `
    const server = require('node:http').createServer((req, res) => {
      res.statusCode = req.url === '/health' ? 200 : 404;
      res.end();
    });
    server.listen(Number(process.env.PORT), process.env.HOST, () => {
      require('node:fs').writeFileSync('dep-port', String(server.address().port));
    });
  `);
  writeFileSync(join(directory, 'app-env.cjs'), `
    const server = require('node:http').createServer((req, res) => {
      res.statusCode = req.url === '/health' ? 200 : 404;
      res.end();
    });
    server.listen(Number(process.env.PORT), process.env.HOST, () => {
      require('node:fs').writeFileSync('also-origin', String(process.env.ALSO_1_ORIGIN));
    });
  `);
  const { handle, tools } = fixture(`verification:
  setup: [node setup.cjs]
  smoke:
    start: node app-env.cjs
    path: /health
    also:
      - start: node dep.cjs
        path: /health
        timeoutMs: 5000
`);
  await expect(handle(job, new AbortController().signal, tools)).resolves.toEqual(pass);
  const depPort = readFileSync(join(directory, 'dep-port'), 'utf8');
  expect(readFileSync(join(directory, 'also-origin'), 'utf8')).toBe(`http://127.0.0.1:${depPort}`);
  await expect(fetch(`http://127.0.0.1:${depPort}/health`, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
});

it('rejects without starting the checked app when a dependency never becomes healthy', async () => {
  writeFileSync(join(directory, 'dep.cjs'), `
    require('node:http').createServer((req, res) => { res.statusCode = 404; res.end(); })
      .listen(Number(process.env.PORT), process.env.HOST);
  `);
  const { handle, tools, structured } = fixture(`verification:
  setup: [node setup.cjs]
  smoke:
    start: node app.cjs
    path: /health
    also:
      - start: node dep.cjs
        path: /health
        timeoutMs: 500
`);
  await expect(handle(job, new AbortController().signal, tools)).resolves.toMatchObject({
    outcome: 'reject',
    findings: [expect.stringContaining('Dependency app (node dep.cjs)')],
  });
  expect(structured).not.toHaveBeenCalled();
  expect(() => readFileSync(join(directory, 'port'))).toThrow('ENOENT');
});

it('allows dependency apps in the schema but no nesting or out-of-range ports', () => {
  const base = { verify: 'x', commands: ['x'] };
  const parse = (also: object) => projectConfig.safeParse({
    ...base,
    verification: { smoke: { start: 'x', path: '/', also: [also] } },
  });
  expect(parse({ start: 'y', path: '/' }).success).toBe(true);
  expect(parse({ start: 'y', path: '/', port: 8080 }).success).toBe(true);
  expect(parse({ start: 'y', path: '/', port: 70000 }).success).toBe(false);
  expect(parse({ start: 'y', path: '/', also: [] }).success).toBe(false);
});

function uiFixture(heading = 'Signed in', generate = false, scenarios = true) {
  const channel = browserChannel ? `    channel: ${browserChannel}\n` : '';
  const generated = generate ? '    generate: true\n' : '';
  const configured = scenarios ? `    scenarios:
      - name: Continue from the landing page
        path: /
        steps:
          - { action: fill, role: textbox, name: Username, value: fixture-user }
          - { action: click, role: button, name: Continue }
          - { action: path, path: '/done?username=fixture-user' }
          - { action: visible, role: heading, name: ${heading} }
` : '';
  writeFileSync(join(directory, 'ui.cjs'), `
    const [host, port] = process.argv.slice(2);
    const server = require('node:http').createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(new URL(req.url, 'http://127.0.0.1').pathname === '/done' ? '<h1>Signed in</h1>' : \`
        <div id="banner" style="background-color: red; color: white">fixture-banner</div>
        <form action="/done">
          <label>Username <input name="username" required></label>
          <button>Continue</button>
        </form>
      \`);
    });
    server.listen(Number(port), host, () => require('node:fs').writeFileSync('port', port));
  `);
  return fixture(`verification:
  setup: [node setup.cjs]
  ui:
    start: 'node ui.cjs {host} {port}'
    path: /
${channel}${generated}${configured}`);
}

it('requires each configured browser scenario to assert an observable result', () => {
  expect(projectConfig.safeParse({
    verify: 'node test.cjs',
    commands: ['node test.cjs'],
    verification: { ui: {
      start: 'node ui.cjs',
      path: '/',
      scenarios: [{ name: 'no assertion', path: '/', steps: [{ action: 'click', role: 'button', name: 'Continue' }] }],
    } },
  }).success).toBe(false);
});

it('asks for browser setup rather than passing or rejecting the change if the browser cannot start', async () => {
  const { handle, tools, structured } = uiFixture();
  const launch = vi.spyOn(chromium, 'launch').mockRejectedValueOnce(new Error('Browser missing'));
  try {
    await expect(handle(job, new AbortController().signal, tools)).resolves.toMatchObject({ outcome: 'question' });
    expect(structured).not.toHaveBeenCalled();
  } finally {
    launch.mockRestore();
  }
  const port = readFileSync(join(directory, 'port'), 'utf8');
  await expect(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
});

it.runIf(browserAvailable)('runs the app and drives a real browser through the configured UI, then stops the app', async () => {
  const { handle, tools } = uiFixture();
  await expect(handle(job, new AbortController().signal, tools)).resolves.toEqual(pass);
  const content = tools.reportContext.mock.calls[0]?.[0].messages[1]?.content;
  expect(content).toContain('UI browser scenario "Continue from the landing page" passed');
  expect(content).toContain('visible heading "Signed in"');
  const port = readFileSync(join(directory, 'port'), 'utf8');
  await expect(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
}, 25_000);

it.runIf(browserAvailable)('rejects a failed browser assertion without asking the model and stops the app', async () => {
  const { handle, tools, structured } = uiFixture('Missing title');
  await expect(handle(job, new AbortController().signal, tools)).resolves.toEqual({
    outcome: 'reject',
    findings: ['UI browser scenario "Continue from the landing page" failed at: visible heading "Missing title".'],
    checks: [],
  });
  expect(structured).not.toHaveBeenCalled();
  const port = readFileSync(join(directory, 'port'), 'utf8');
  await expect(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
}, 25_000);

it('allows generated checks without configured scenarios, but not an empty ui block', () => {
  const base = { verify: 'x', commands: ['x'], verification: { ui: { start: 'x', path: '/' } } };
  expect(projectConfig.safeParse(base).success).toBe(false);
  expect(projectConfig.safeParse({
    ...base,
    verification: { ui: { start: 'x', path: '/', generate: true } },
  }).success).toBe(true);
});

it('fails the job when the model cannot produce valid browser checks', async () => {
  const { handle, tools, structured } = uiFixture('Signed in', true);
  structured.mockResolvedValue({ scenarios: 'nope' });
  await expect(handle(job, new AbortController().signal, tools)).rejects.toThrow('valid UI checks');
  expect(structured).toHaveBeenCalledTimes(2);
});

it('records that no browser checks ran when the model generates none', async () => {
  const { handle, tools, structured } = uiFixture('Signed in', true, false);
  structured.mockResolvedValueOnce({ scenarios: [] });
  await expect(handle(job, new AbortController().signal, tools)).resolves.toEqual(pass);
  expect(structured).toHaveBeenCalledTimes(2);
  const content = tools.reportContext.mock.calls[1]?.[0].messages[1]?.content;
  expect(content).toContain('No browser checks ran');
});

it.runIf(browserAvailable)('runs browser checks the model generates for the story', async () => {
  const { handle, tools, structured } = uiFixture('Signed in', true);
  structured.mockResolvedValueOnce({
    scenarios: [{
      name: 'Red banner is visible',
      path: '/',
      steps: [
        { action: 'text', text: 'fixture-banner' },
        { action: 'style', text: 'fixture-banner', property: 'background-color', value: 'rgb(255, 0, 0)' },
      ],
    }],
  });
  await expect(handle(job, new AbortController().signal, tools)).resolves.toEqual(pass);
  expect(structured).toHaveBeenCalledTimes(2);
  const generated = tools.reportContext.mock.calls[0]?.[0];
  expect(generated?.messages[0]?.content).toContain('browser checks');
  const content = tools.reportContext.mock.calls[1]?.[0].messages[1]?.content;
  expect(content).toContain('Generated UI check "Red banner is visible" passed');
  expect(content).toContain('style background-color of text "fixture-banner"');
  const port = readFileSync(join(directory, 'port'), 'utf8');
  await expect(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
}, 25_000);

it.runIf(browserAvailable)('rejects a failed generated check without asking for a verdict and stops the app', async () => {
  const { handle, tools, structured } = uiFixture('Signed in', true);
  structured.mockResolvedValueOnce({
    scenarios: [{ name: 'Missing banner', path: '/', steps: [{ action: 'text', text: 'no-such-text' }] }],
  });
  await expect(handle(job, new AbortController().signal, tools)).resolves.toEqual({
    outcome: 'reject',
    findings: ['Generated UI check "Missing banner" failed at: visible text "no-such-text".'],
    checks: [],
  });
  expect(structured).toHaveBeenCalledTimes(1);
  const port = readFileSync(join(directory, 'port'), 'utf8');
  await expect(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) })).rejects.toThrow();
}, 25_000);
