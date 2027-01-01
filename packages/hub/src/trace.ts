import type { AskReason, StoryEvent, StoryQuestion, StoryView, WorkStage } from '@factory/shared';
import { type EventPayload, eventPayloads, type StoryState } from './workflow.js';

/**
 * What the Hub adds to the messages it leaves on remote systems, so a person or an
 * agent can get from a comment or pull request back to the story, job and agent
 * behind it. These messages may be public: only ids, names and times belong here,
 * never tokens, local paths, command output or what a model was sent.
 */

type Value = string | number | null | undefined;

const code = (value: string): string => `\`${value.replaceAll('`', "'")}\``;
const at = (time: number): string => new Date(time).toISOString();

/** One line of `key=value` pairs, easy to search for and to parse. Unknown values are left out. */
export function traceLine(event: 'question' | 'answer-picked-up' | 'pull-request', fields: Record<string, Value>): string {
  const pairs = Object.entries<Value>({ event, ...fields }).flatMap(([key, value]) => {
    if (value === null || value === undefined) return [];
    const text = String(value);
    return [`${key}=${/[\s"=]/.test(text) ? JSON.stringify(text) : text}`];
  });
  return code(`sf-trace ${pairs.join(' ')}`);
}

interface Work extends EventPayload<'JobClaimed'> {
  agent: string;
}

/** The last claim of a job, optionally of one stage or before one event. */
function lastWork(events: readonly StoryEvent[], { stage, before = Infinity }: { stage?: WorkStage; before?: number }): Work | undefined {
  for (const { type, actor, payload, sequence } of events.toReversed()) {
    if (type !== 'JobClaimed' || sequence >= before) continue;
    const claim = eventPayloads.JobClaimed.parse(payload);
    if (stage === undefined || claim.stage === stage) return { ...claim, agent: actor.replace(/^agent:/, '') };
  }
  return undefined;
}

const describe = ({ role, agent, model, jobId, attempt }: Work): string =>
  `the ${role} (agent ${code(agent)}${model === null ? '' : `, model ${code(model)}`}) in job ${String(jobId)}, attempt ${String(attempt)}`;

const worktrees = (events: readonly StoryEvent[]) =>
  events.flatMap(({ type, payload }) => {
    if (type !== 'WorkspaceReady') return [];
    const { jobId, path } = eventPayloads.WorkspaceReady.parse(payload);
    return [{ jobId, path, folder: path.split(/[\\/]/).at(-1) ?? '' }];
  });

/** Names a worktree by its folder only: the full path shows how the Hub's computer is set up. */
export const withoutWorktreePaths = (text: string, events: readonly StoryEvent[]): string =>
  worktrees(events).reduce((result, { path, folder }) => result.replaceAll(path, folder), text);

const why: Record<AskReason, string> = {
  question: 'the agent has a question',
  failure: 'the job failed',
  dead: 'the job was lost too often',
  limit: 'the work was sent back too often',
};

export function questionTrace(storyId: string, question: StoryQuestion, events: readonly StoryEvent[], hub: string): string {
  const work = lastWork(events, { before: question.sequence });
  const asked = events.find(({ sequence }) => sequence === question.sequence);
  return [
    `Why: ${why[question.reason]}.${work ? ` Last worked on by ${describe(work)}.` : ''}`,
    '',
    `Full history on the hub: ${code(`GET /stories/${storyId}`)}`,
    '',
    traceLine('question', {
      story: storyId,
      question: question.sequence,
      reason: question.reason,
      stage: question.stage,
      job: work?.jobId,
      job_stage: work?.stage,
      attempt: work?.attempt,
      role: work?.role,
      agent: work?.agent,
      model: work?.model,
      config: work?.configHash.slice(0, 8),
      worktree: worktrees(events).findLast(({ jobId }) => jobId === work?.jobId)?.folder,
      hub,
      at: asked && at(asked.createdAt),
    }),
  ].join('\n');
}

/** `events` is the history right after the answer was saved. */
export function answerTrace(storyId: string, question: number, answerUrl: string, events: readonly StoryEvent[], hub: string): string {
  const answered = events.findLast(({ type }) => type === 'HumanAnswered');
  const queued = events.findLast(({ type, sequence }) => type === 'JobQueued' && sequence > (answered?.sequence ?? 0));
  const job = queued && eventPayloads.JobQueued.parse(queued.payload);
  return [
    ...(job ? [`Next: job ${String(job.jobId)} (${job.stage}) is queued.`, ''] : []),
    traceLine('answer-picked-up', {
      story: storyId,
      question,
      answer: answered?.sequence,
      answer_url: answerUrl,
      job: job?.jobId,
      job_stage: job?.stage,
      hub,
      at: answered && at(answered.createdAt),
    }),
  ].join('\n');
}

export function pullRequestTrace({ id, source }: StoryView, state: StoryState, branch: string, events: readonly StoryEvent[]): string {
  const built = lastWork(events, { stage: 'development' });
  const checked = lastWork(events, { stage: 'verification' });
  return [
    ...(source ? [`Story: ${source.url}`, ''] : []),
    ...(built ? [`Built by ${describe(built)}.`] : []),
    ...(checked ? [`Checked by ${describe(checked)}.`] : []),
    '',
    `Full history on the hub: ${code(`GET /stories/${id}`)}`,
    '',
    traceLine('pull-request', {
      story: id,
      branch,
      commit: state.commit,
      development_job: built?.jobId,
      verification_job: checked?.jobId,
      rejections: state.verifierRejections,
    }),
  ].join('\n');
}
