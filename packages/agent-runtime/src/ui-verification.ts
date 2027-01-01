import { type Browser, chromium } from 'playwright';
import { type ChatMessage, ModelError, type ModelProvider } from '@factory/model-provider';
import type { Job, ModelContext } from '@factory/shared';
import { z } from 'zod';
import type { HubClient } from './hub-client.js';
import type { JobTools } from './agent.js';
import { type UIScenario, uiScenario } from './projects.js';
import { verificationEnv } from './verification-process.js';

type RunnableScenario = UIScenario & { generated?: boolean };
type UIResult = { state: 'passed' | 'failed' | 'unavailable'; evidence: string };
const stepTimeout = 5_000;

// Runs in the page context inside locator.evaluate; this package compiles without the DOM lib.
declare function getComputedStyle(element: unknown): { getPropertyValue(property: string): string };

export async function runUIScenarios(
  config: { channel?: 'chrome' | 'msedge' | undefined; scenarios: RunnableScenario[] },
  origin: string,
  signal: AbortSignal,
): Promise<UIResult> {
  signal.throwIfAborted();
  if (config.scenarios.length === 0)
    return { state: 'passed', evidence: 'No browser checks ran; the model generated none.' };
  let browser: Browser;
  try {
    browser = await chromium.launch({
      ...(config.channel && { channel: config.channel }),
      headless: true,
      env: verificationEnv(),
      timeout: 15_000,
    });
  } catch {
    signal.throwIfAborted();
    return {
      state: 'unavailable',
      evidence: `Could not launch ${config.channel ?? 'Playwright Chromium'}. Install it on the verifier host or configure an installed Chromium channel.`,
    };
  }
  const stop = () => {
    void browser.close().catch(() => undefined);
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    const evidence: string[] = [];
    for (const scenario of config.scenarios) {
      signal.throwIfAborted();
      const kind = scenario.generated ? 'Generated UI check' : 'UI browser scenario';
      const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
      await context.route('**/*', (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      await context.routeWebSocket('**/*', (socket) => socket.close());
      let checkpoint = `open ${scenario.path}`;
      const actions = [checkpoint];
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(stepTimeout);
        page.setDefaultNavigationTimeout(20_000);
        const response = await page.goto(`${origin}${scenario.path}`, { waitUntil: 'domcontentloaded' });
        if (!response?.ok() || new URL(page.url()).origin !== origin) return failed(kind, scenario.name, checkpoint);
        for (const step of scenario.steps) {
          if (step.action === 'path') {
            checkpoint = `reach ${step.path}`;
            await page.waitForURL(`${origin}${step.path}`, { waitUntil: 'domcontentloaded' });
          } else if (step.action === 'text') {
            checkpoint = `visible text "${step.text}"`;
            await page.getByText(step.text).first().waitFor({ state: 'visible' });
          } else if (step.action === 'style') {
            checkpoint = `style ${step.property} of text "${step.text}"`;
            const element = page.getByText(step.text).first();
            await element.waitFor({ state: 'visible' });
            const actual = await element.evaluate(
              (node, property) => getComputedStyle(node).getPropertyValue(property), step.property,
            );
            if (actual.trim() !== step.value.trim())
              throw new Error(`expected ${step.property}: "${step.value}", got "${actual.trim()}"`);
          } else {
            checkpoint = `${step.action} ${step.role} "${step.name}"`;
            const target = page.getByRole(step.role, { name: step.name, exact: true });
            if (step.action === 'visible') await target.waitFor({ state: 'visible' });
            else if (step.action === 'click') await target.click();
            else await target.fill(step.value);
          }
          if (new URL(page.url()).origin !== origin) return failed(kind, scenario.name, checkpoint);
          actions.push(checkpoint);
        }
        evidence.push(`${kind} "${scenario.name}" passed: ${actions.join('; ')}.`);
      } catch (error) {
        signal.throwIfAborted();
        const detail = error instanceof Error && !error.message.includes('waiting for')
          ? ` — ${error.message.slice(0, 200)}` : '';
        return failed(kind, scenario.name, `${checkpoint}${detail}`);
      } finally {
        await context.close();
      }
    }
    return { state: 'passed', evidence: evidence.join('\n') };
  } finally {
    signal.removeEventListener('abort', stop);
    await browser.close();
  }
}

function failed(kind: string, scenario: string, step: string): UIResult {
  return { state: 'failed', evidence: `${kind} "${scenario}" failed at: ${step}.` };
}

/** The structured reply the verifier model must give when writing browser checks. */
export const generatedChecks = z.strictObject({ scenarios: z.array(uiScenario).max(5) });

const generatorPrompt = `You write browser checks that prove a UI change is real. From the story, its acceptance criteria, the approved plan and the code diff, produce up to 5 scenarios a headless browser runs against the app under test. The criteria decide what to check; the plan is the architect's proposal and only helps you find your way.

Each scenario: {"name":"...","path":"/start","steps":[...]}. The browser opens <origin><path> first. Every path starts with exactly one "/"; the app origin is added for you.
Steps (each is exactly one object):
- {"action":"path","path":"/x"} waits for the URL path (with optional query) to become /x
- {"action":"click","role":"button","name":"Log in"} clicks an element by ARIA role and accessible name
- {"action":"fill","role":"textbox","name":"Username","value":"..."} fills a field
- {"action":"visible","role":"heading","name":"..."} requires an element with that role and accessible name to be visible
- {"action":"text","text":"hello"} requires that text to be visible anywhere on the page
- {"action":"style","text":"hello","property":"background-color","value":"rgb(255, 0, 0)"} requires the element containing that text to have this computed CSS value. Values are browser-computed: "red" is "rgb(255, 0, 0)", lengths are in "px".
Allowed roles: alert, banner, button, checkbox, combobox, dialog, heading, img, link, listitem, main, menuitem, navigation, option, radio, region, status, switch, tab, textbox.
The app runs with any dependency apps the project configured (for example its real backend), so checks may rely on data the app loads over its API.
Every scenario must end with an assertion step (visible, text, style or path) that proves an acceptance criterion. Check only what the criteria ask; do not invent interactions. If no criterion is about rendered UI, return zero scenarios.`;

/**
 * Asks the verifier model to write story-specific browser checks, validated
 * against the same step schema as configured scenarios — data, never code.
 * Returns the scenarios marked `generated`; a malformed reply gets one retry.
 */
export async function generateUIScenarios(
  provider: ModelProvider, model: string, job: Job, hub: HubClient,
  signal: AbortSignal, tools: JobTools,
): Promise<RunnableScenario[]> {
  const { source: { repository }, commit } = z.object({
    source: z.object({ repository: z.string() }),
    commit: z.string(),
  }).parse(job.payload);
  const { sha, diff, truncated } = await hub.commitChange(repository, commit);
  const change = `\n\nChange under review: commit ${sha}.${truncated ? ' The diff is cut short.' : ''}\n${diff}`;
  const messages: ChatMessage[] = [
    { role: 'system', content: generatorPrompt },
    { role: 'user', content: `Reply with only the JSON checks.\n\n${JSON.stringify(job.payload)}${change}` },
  ];
  const ask = () => provider.structured(model, messages, z.toJSONSchema(generatedChecks), signal);
  let reply = await ask();
  for (let tries = 1; ; tries -= 1) {
    const check = generatedChecks.safeParse(reply);
    if (check.success) {
      await tools.reportContext({ model, messages, reply: reply as ModelContext['reply'] });
      return check.data.scenarios.map((scenario) => ({ ...scenario, generated: true as const }));
    }
    if (tries === 0)
      throw new ModelError(`The model could not produce valid UI checks: ${z.prettifyError(check.error)}`);
    messages.push({ role: 'assistant', content: JSON.stringify(reply) });
    messages.push({
      role: 'user',
      content: `That reply does not match the required shape: ${z.prettifyError(check.error)}. Reply again with only the JSON.`,
    });
    reply = await ask();
  }
}
