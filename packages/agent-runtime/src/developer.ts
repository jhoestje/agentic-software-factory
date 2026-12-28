import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { type ChatMessage, ModelError, type ModelProvider } from '@factory/model-provider';
import type { Job, ModelContext, WorkspaceView } from '@factory/shared';
import { z } from 'zod';
import type { JobTools } from './agent.js';
import type { Harness } from './harness.js';
import { globToRegExp, loadProject, projectConfig } from './projects.js';

const run = promisify(execFile);

const TURNS = 60;
const OUTPUT_LIMIT = 8000;

const toolCall = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read'), path: z.string().min(1) }),
  z.strictObject({ action: z.literal('write'), path: z.string().min(1), content: z.string() }),
  z.strictObject({ action: z.literal('run'), command: z.string().min(1) }),
  z.strictObject({ action: z.literal('question'), question: z.string().min(1) }),
  z.strictObject({ action: z.literal('finish'), summary: z.string().min(1) }),
]);

const shell = process.platform === 'win32' ? 'cmd' : 'sh';
const flag = process.platform === 'win32' ? '/c' : '-c';

async function output(command: string, cwd: string): Promise<string> {
  try {
    const { stdout, stderr } = await run(shell, [flag, command], {
      cwd,
      timeout: 10 * 60_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return `${stdout}${stderr}`.trim() || '(no output)';
  } catch (error) {
    const failed = error as { code?: number; killed?: boolean; stdout?: string; stderr?: string; message: string };
    const text = `${failed.stdout ?? ''}${failed.stderr ?? ''}`.trim();
    const why = failed.killed ? 'timed out' : `exited ${String(failed.code ?? '?')}`;
    return `${why}\n${text || failed.message}`;
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, timeout: 60_000, windowsHide: true });
  return stdout.trim();
}

/** Cuts the output to the last OUTPUT_LIMIT characters. */
const tail = (text: string): string =>
  text.length <= OUTPUT_LIMIT ? text : `...(earlier output cut)...\n${text.slice(-OUTPUT_LIMIT)}`;

/** The developer: an agent loop with read/write/run/question/finish tools inside the Hub's worktree (Q15, Q23, Q32). */
export function developerRole(harness: Harness, provider: ModelProvider, model: string, projectsDir: string) {
  const system = `${harness.systemPrompt}\n\nWork one tool call at a time, as a JSON object:\n- {"action":"read","path":"src/app.ts"} reads a file.\n- {"action":"write","path":"src/app.ts","content":"..."} writes a whole file.\n- {"action":"run","command":"pnpm verify"} runs an allowed command in the worktree.\n- {"action":"question","question":"..."} asks your manager for an answer.\n- {"action":"finish","summary":"..."} finishes: the verify command runs, and a pass commits your changes.\nRead the code before changing it. Keep changes small. finish only passes when verify passes.`;

  return async (job: Job, signal: AbortSignal, tools: JobTools): Promise<Job['result']> => {
    if (job.type !== 'development') throw new Error(`A developer only takes development jobs; this is ${job.type}`);
    const parsed = z
      .object({ source: z.object({ repository: z.string() }), project: projectConfig.optional() })
      .safeParse(job.payload);
    if (!parsed.success) throw new Error(`This development job has no repository: ${z.prettifyError(parsed.error)}`);
    const repository = parsed.data.source.repository;
    const project = parsed.data.project ?? loadProject(projectsDir, repository);

    const workspace: WorkspaceView = await tools.workspace();
    const worktree = workspace.path;
    const { rules, commands, protected: guarded, verify } = project;
    const allowed = new Set([...commands, verify].map((command) => command.trim().replace(/\s+/g, ' ')));
    const denied = guarded.map(globToRegExp);
    const rulesText = rules.length
      ? `\nProject rules:\n${rules.map((rule) => `- ${rule}`).join('\n')}`
      : '';
    const user =
      `The job payload:\n${JSON.stringify(job.payload, null, 2)}\n\n` +
      `Worktree: ${worktree}\nAllowed commands: ${[...allowed].join('; ')}\n` +
      `Protected paths: ${guarded.join(', ') || 'none'}\nVerify: ${verify}${rulesText}`;

    const messages: ChatMessage[] = [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
    const say = (content: string) => messages.push({ role: 'user', content: `Tool result:\n${tail(content)}` });
    const ask = () => {
      const schema = z.toJSONSchema(toolCall);
      return provider.structured(model, messages, schema, signal);
    };

    const inside = (path: string): string | undefined => {
      const full = resolve(worktree, path);
      return full === worktree || full.startsWith(worktree + sep) ? full : undefined;
    };

    for (let turn = 0; turn < TURNS; turn++) {
      let reply: unknown;
      try {
        reply = await ask();
      } catch (error) {
        if (!(error instanceof ModelError)) throw error;
        await tools.reportContext({ model, messages, reply: `error: ${error.message}` });
        say(`Your reply could not be read: ${error.message}\nAnswer with exactly one JSON tool call.`);
        continue;
      }
      messages.push({ role: 'assistant', content: JSON.stringify(reply) });
      await tools.reportContext({ model, messages, reply: reply as ModelContext['reply'] });

      const call = toolCall.safeParse(reply);
      if (!call.success) {
        say(`Not a tool call: ${z.prettifyError(call.error)}\nAnswer with exactly one JSON tool call.`);
        continue;
      }
      const action = call.data;
      switch (action.action) {
        case 'read': {
          const full = inside(action.path);
          if (!full) say('That path leaves the worktree.');
          else {
            try {
              say(readFileSync(full, 'utf8'));
            } catch {
              say(`No such file: ${action.path}`);
            }
          }
          break;
        }
        case 'write': {
          const full = inside(action.path);
          if (!full) say('That path leaves the worktree.');
          else if (denied.some((pattern) => pattern.test(action.path.replaceAll(sep, '/'))))
            say(`${action.path} is protected and cannot be changed.`);
          else {
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, action.content);
            say(`Wrote ${action.path}.`);
          }
          break;
        }
        case 'run': {
          const command = action.command.trim().replace(/\s+/g, ' ');
          if (!allowed.has(command)) {
            say(`Not allowed: ${action.command}\nAllowed commands: ${[...allowed].join('; ')}`);
          } else {
            say(await output(command, worktree));
          }
          break;
        }
        case 'question':
          return { outcome: 'question', question: action.question };
        case 'finish': {
          const verifyOutput = await output(verify, worktree);
          if (verifyOutput.startsWith('exited') || verifyOutput.startsWith('timed out')) {
            say(`Verify failed:\n${verifyOutput}\nFix the problem and finish again, or ask a question.`);
            break;
          }
          await git(worktree, ['add', '-A']);
          const status = await git(worktree, ['status', '--porcelain']);
          if (!status) {
            say('There is nothing to commit. Make your change, or finish explains nothing.');
            break;
          }
          await git(worktree, [
            '-c', 'user.name=software-factory',
            '-c', `user.email=dev-${String(job.id)}@factory.local`,
            'commit', '-m', `story ${String(job.storyId)} job ${String(job.id)}: ${action.summary}`,
          ]);
          const sha = await git(worktree, ['rev-parse', 'HEAD']);
          await tools.pinCommit(sha);
          return { outcome: 'ready', summary: action.summary, commit: sha };
        }
      }
    }
    throw new Error(`The developer made ${String(TURNS)} moves without finishing`);
  };
}
