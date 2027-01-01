import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ModelError, type ModelProvider, type ToolCall, type ToolDefinition, type ToolMessage, type ToolReply } from '@factory/model-provider';
import { decisions, type Job, type ModelContext, type WorkspaceView } from '@factory/shared';
import { z } from 'zod';
import type { JobTools } from './agent.js';
import type { Harness } from './harness.js';
import { checkMemory, confirmNotes, loadMemory, memorySection } from './memory.js';
import { schemaForModel } from './model-role.js';
import { globToRegExp, loadProject, projectConfig } from './projects.js';

const run = promisify(execFile);

const OUTPUT_LIMIT = 8000;
/** Leaves room under OUTPUT_LIMIT for the question that follows the diff. */
const DIFF_LIMIT = 6000;
/** Replies in a row that are no usable tool call before the job is given up. A new job starts with a clean conversation. */
const UNREADABLE_LIMIT = 3;

// Lines are never counted in lockfiles or binaries for the maxFileLines guard.
const countSkipped = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$|\.(png|jpe?g|gif|ico|pdf|zip|gz|woff2?|ttf|exe|dll|so|dylib|map)$/i;

const operations = {
  read: { description: 'Read a file in the worktree.', args: z.strictObject({ path: z.string().min(1) }) },
  write: { description: 'Write a whole file in the worktree.', args: z.strictObject({ path: z.string().min(1), content: z.string() }) },
  run: { description: 'Run one exact allowed command.', args: z.strictObject({ command: z.string().min(1) }) },
  question: { description: 'Pause the story and ask the human a question.', args: z.strictObject({ question: z.string().min(1) }) },
  finish: { description: 'Run the verify gate and hand back the finished change.', args: z.strictObject({ summary: z.string().min(1), decisions }) },
};
const toolDefinitions: ToolDefinition[] = Object.entries(operations).map(([name, { description, args }]) => ({
  name, description, parameters: schemaForModel(args),
}));
const toolCall = z.discriminatedUnion('action', [
  operations.read.args.extend({ action: z.literal('read') }),
  operations.write.args.extend({ action: z.literal('write') }),
  operations.run.args.extend({ action: z.literal('run') }),
  operations.question.args.extend({ action: z.literal('question') }),
  operations.finish.args.extend({ action: z.literal('finish') }),
]);

const shell = process.platform === 'win32' ? 'cmd' : 'sh';
const flag = process.platform === 'win32' ? '/c' : '-c';

async function output(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout, stderr } = await run(shell, [flag, command], {
      cwd,
      env,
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

async function git(cwd: string, env: NodeJS.ProcessEnv, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, env, timeout: 60_000, windowsHide: true });
  return stdout.trim();
}

/** The path a name really leads to: links followed, and the letter case the disk uses. Parts that do not exist yet stay as given. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

/** Cuts the output to the last OUTPUT_LIMIT characters. */
const tail = (text: string): string =>
  text.length <= OUTPUT_LIMIT ? text : `...(earlier output cut)...\n${text.slice(-OUTPUT_LIMIT)}`;

/** The developer: an agent loop with read/write/run/question/finish tools inside the Hub's worktree (Q15, Q23, Q32). */
export function developerRole(harness: Harness, provider: ModelProvider, model: string, projectsDir: string, apiKeyEnv?: string, memoryDir?: string) {
  const system = `${harness.systemPrompt}\n\nUse exactly one of the provided tools per turn. If native tool calls are unavailable, reply with exactly one JSON object:\n- {"action":"read","path":"src/app.ts"} reads a file.\n- {"action":"write","path":"src/app.ts","content":"..."} writes a whole file.\n- {"action":"run","command":"pnpm verify"} runs an allowed command in the worktree.\n- {"action":"question","question":"..."} asks your manager for an answer.\n- {"action":"finish","summary":"...","decisions":[{"question":"...","answer":"...","reason":"...","note":"<folder>/<file>"}]} finishes: the verify command runs, and a pass commits your changes.\nRead the code before changing it. Keep changes small. finish only passes when verify passes.`;

  return async (job: Job, signal: AbortSignal, tools: JobTools): Promise<Job['result']> => {
    if (job.type !== 'development') throw new Error(`A developer only takes development jobs; this is ${job.type}`);
    const parsed = z
      .object({ source: z.object({ repository: z.string() }), project: projectConfig.optional() })
      .safeParse(job.payload);
    if (!parsed.success) throw new Error(`This development job has no repository: ${z.prettifyError(parsed.error)}`);
    const repository = parsed.data.source.repository;
    const project = parsed.data.project ?? loadProject(projectsDir, repository);
    const secretNames = new Set(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'HUB_GITHUB_TOKEN', 'HUB_MONDAY_TOKEN', 'HUB_ADO_TOKEN']);
    if (apiKeyEnv) secretNames.add(apiKeyEnv.toUpperCase());
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !secretNames.has(key.toUpperCase())));

    const workspace: WorkspaceView = await tools.workspace();
    const worktree = workspace.path;
    const { rules, commands, protected: guarded, scope, maxFileLines, verify } = project;
    const allowed = new Set([...commands, verify].map((command) => command.trim().replace(/\s+/g, ' ')));
    // Letter case is ignored: on Windows and macOS `agents.md` and `AGENTS.md` are the same file.
    const denied = ['.git', '.git/**', ...guarded].map((glob) => globToRegExp(glob, 'i'));
    const isProtected = (path: string) => denied.some((pattern) => pattern.test(path));
    const writable = scope.map((glob) => globToRegExp(glob));
    const rulesText = rules.length
      ? `\nProject rules:\n${rules.map((rule) => `- ${rule}`).join('\n')}`
      : '';
    const user =
      `The job payload:\n${JSON.stringify(job.payload, null, 2)}\n\n` +
      `Worktree: ${worktree}\nAllowed commands: ${[...allowed].join('; ')}\n` +
      `Protected paths: ${guarded.join(', ') || 'none'}\n` +
      `Write scope: ${scope.join(', ') || 'anywhere'}\n` +
      `Max file lines: ${String(maxFileLines ?? 'none')}\nVerify: ${verify}${rulesText}`;

    const memory = memoryDir === undefined ? [] : loadMemory(memoryDir, repository);
    let checkedMemory = memory.length === 0;
    const messages: ToolMessage[] = [
      { role: 'system', content: system + memorySection(memory) },
      { role: 'user', content: user },
    ];
    const say = (content: string, call?: ToolCall) => {
      messages.push(call
        ? { role: 'tool', content: tail(content), toolCall: call }
        : { role: 'user', content: `Tool result:\n${tail(content)}` });
    };
    const context = (): ModelContext['messages'] => messages.map((message) => ({
      role: message.role,
      content: 'toolCalls' in message ? JSON.stringify({ content: message.content, tool_calls: message.toolCalls })
        : message.content,
    }));
    const report = async (reply: unknown) => {
      const json = z.json().safeParse(reply);
      await tools.reportContext({ model, messages: context(), reply: json.success ? json.data : 'Invalid model reply' });
    };

    const root = realPath(resolve(worktree));
    /** Where a path the model named really is, or undefined outside the worktree. `rel` is what the path rules look at. */
    const inside = (path: string): { full: string; rel: string } | undefined => {
      const full = realPath(resolve(root, path));
      const rel = relative(root, full);
      return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? undefined : { full, rel: rel.replaceAll(sep, '/') };
    };

    let askedForDecisions = false;
    let unreadable = 0;
    const countUnreadable = (problem: string) => {
      unreadable += 1;
      if (unreadable >= UNREADABLE_LIMIT)
        throw new Error(`The model gave ${String(unreadable)} unreadable replies in a row. Last problem: ${problem}`);
    };

    for (let turn = 0; turn < project.turns; turn++) {
      signal.throwIfAborted();
      let reply: ToolReply;
      try {
        reply = await provider.toolTurn(model, messages, toolDefinitions, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof ModelError)) throw error;
        await report(`error: ${error.message}`);
        countUnreadable(error.message);
        say(`Your reply could not be read: ${error.message}\nCall exactly one tool or return one JSON action.`);
        continue;
      }
      signal.throwIfAborted();
      const native = reply.toolCalls[0];
      let value: unknown;
      if (native) {
        const { thinking, ...turnReply } = reply;
        messages.push({ role: 'assistant', ...turnReply, ...(thinking ? { thinking } : {}) });
        await report({ content: reply.content, tool_calls: reply.toolCalls });
        if (reply.toolCalls.length !== 1) {
          for (const tool of reply.toolCalls) say('Call exactly one tool per turn. No actions were taken.', tool);
          continue;
        }
        const args = z.record(z.string(), z.unknown()).safeParse(native.arguments);
        value = args.success ? { ...args.data, action: native.name } : native.arguments;
      } else {
        try {
          value = JSON.parse(reply.content);
        } catch {
          value = reply.content;
        }
        messages.push({ role: 'assistant', content: reply.content });
        await report(value);
      }
      const result = (content: string) => { say(content, native); };

      const call = toolCall.safeParse(value);
      if (!call.success) {
        countUnreadable(`not a tool call: ${z.prettifyError(call.error)}`);
        result(`Not a tool call: ${z.prettifyError(call.error)}\nCall exactly one supported tool with valid arguments.`);
        continue;
      }
      unreadable = 0;
      const action = call.data;
      switch (action.action) {
        case 'read': {
          const file = inside(action.path);
          if (!file) result('That path leaves the worktree.');
          else {
            try {
              result(readFileSync(file.full, 'utf8'));
            } catch {
              result(`No such file: ${action.path}`);
            }
          }
          break;
        }
        case 'write': {
          const file = inside(action.path);
          if (!file) result('That path leaves the worktree.');
          else if (isProtected(file.rel))
            result(`${action.path} is protected and cannot be changed.`);
          else if (writable.length > 0 && !writable.some((pattern) => pattern.test(file.rel)))
            result(`${action.path} is outside this job's write scope: ${scope.join(', ')}.`);
          else {
            mkdirSync(dirname(file.full), { recursive: true });
            writeFileSync(file.full, action.content);
            result(`Wrote ${action.path}.`);
          }
          break;
        }
        case 'run': {
          const command = action.command.trim().replace(/\s+/g, ' ');
          if (!allowed.has(command)) {
            result(`Not allowed: ${action.command}\nAllowed commands: ${[...allowed].join('; ')}`);
          } else {
            result(await output(command, worktree, env));
          }
          break;
        }
        case 'question':
          // Not on the last turn: a question beats a failed job.
          if (!checkedMemory && turn < project.turns - 1) {
            checkedMemory = true;
            result(checkMemory('go on with the work, and list it in decisions when you finish.'));
            break;
          }
          return { outcome: 'question', question: action.question };
        case 'finish': {
          const verifyOutput = await output(verify, worktree, env);
          if (verifyOutput.startsWith('exited') || verifyOutput.startsWith('timed out')) {
            result(`Verify failed:\n${verifyOutput}\nFix the problem and finish again, or ask a question.`);
            break;
          }
          await git(worktree, env, ['add', '-A']);
          // The write tool is not the only way to change a file: an allowed command, or verify itself, can too.
          const changed = await git(worktree, env, ['diff', '--cached', '--name-only', '--no-renames', '-z', workspace.sha]);
          const touched = changed.split('\0').filter((path) => path !== '' && isProtected(path));
          if (touched.length > 0) {
            await git(worktree, env, [
              '--literal-pathspecs', 'restore', `--source=${workspace.sha}`, '--staged', '--worktree', '--', ...touched,
            ]);
            result(
              `A command changed protected files: ${touched.join(', ')}. They have been put back. ` +
                'Finish again so verify runs without those changes, or ask a question if the work needs them.',
            );
            break;
          }
          const status = await git(worktree, env, ['status', '--porcelain']);
          if (!status) {
            result('There is nothing to commit. Make your change, or finish explains nothing.');
            break;
          }
          if (maxFileLines !== undefined) {
            const over: string[] = [];
            for (const line of status.split('\n')) {
              const file = line.slice(3).split(' -> ').at(-1) ?? '';
              if (file === '' || line[1] === 'D' || countSkipped.test(file)) continue;
              try {
                const lines = readFileSync(join(worktree, file), 'utf8').split('\n').length;
                if (lines > maxFileLines) over.push(`${file} (${String(lines)} lines)`);
              } catch {
                // Unreadable files cannot be counted; the verifier can still see them in the diff.
              }
            }
            if (over.length > 0) {
              result(
                `Changed files over the ${String(maxFileLines)}-line limit: ${over.join(', ')}. ` +
                  'Split them into smaller modules and finish again.',
              );
              break;
            }
          }
          // Small models send an empty list next to texts and colors they made up. Ask once, with the change in view.
          if (!action.decisions?.length && !askedForDecisions && turn < project.turns - 1) {
            askedForDecisions = true;
            const diff = await git(worktree, env, ['diff', '--cached', '--no-ext-diff', workspace.sha]);
            result(
              `${diff.length > DIFF_LIMIT ? `${diff.slice(0, DIFF_LIMIT)}\n...(rest of the change cut)...` : diff}\n\n` +
                'Verify passed, but you listed no decisions. Above is your change. Which texts, colors, sizes, names a user ' +
                'sees, or defaults in it did the story, criteria, plan and answers not specify? Finish again with each one ' +
                'in decisions, or with an empty list when there are none.',
            );
            break;
          }
          await git(worktree, env, [
            '-c', 'user.name=software-factory',
            '-c', `user.email=dev-${String(job.id)}@factory.local`,
            'commit', '-m', `story ${String(job.storyId)} job ${String(job.id)}: ${action.summary}`,
          ]);
          const sha = await git(worktree, env, ['rev-parse', 'HEAD']);
          await tools.pinCommit(sha);
          return {
            outcome: 'ready', summary: action.summary, commit: sha,
            ...(action.decisions && { decisions: confirmNotes(action.decisions, memory) }),
          };
        }
      }
    }
    throw new Error(`The developer made ${String(project.turns)} moves without finishing`);
  };
}
