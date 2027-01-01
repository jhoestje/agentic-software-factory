import { type AskReason, type StoryEvent, type StoryQuestion, type StoryView, stageResults, type WorkStage } from '@factory/shared';
import { type EventPayload, eventPayloads, type StoryState } from './workflow.js';

/**
 * What the Hub adds to the messages it leaves on remote systems, so a person or an
 * agent can get from a comment or pull request back to the story, job and agent
 * behind it. These messages may be public: only ids, names, times and the questions
 * and decisions of a story belong here, never tokens, local paths, command output
 * or what a model was sent.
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

const TEXT_LIMIT = 300;
const LIST_LIMIT = 30;

/** One entry, ready to print. */
interface Settled {
  question: string;
  answer: string;
  from: string;
}

const PRIVATE = 'kept private';
const onHub = (sequence: number) => `${PRIVATE}; see event ${String(sequence)} on the hub`;
const link = (label: string, url: string) => `[${label}](${url.replaceAll(' ', '%20').replaceAll(')', '%29')})`;

/** Only a GitHub issue is as open as the pull request. Comments on monday.com and Azure DevOps are not. */
const fromGitHub = (events: readonly StoryEvent[]): boolean =>
  events.some(({ type, payload }) => type === 'StorySubmitted' && eventPayloads.StorySubmitted.parse(payload).source?.type === 'github-issue');

const plain = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

/** Tells whether a text repeats an answer that is not on the GitHub issue, or a whole line or sentence of one. */
function repeatsPrivateAnswer(events: readonly StoryEvent[]): (text: string) => boolean {
  const open = fromGitHub(events);
  const parts = events.flatMap(({ type, payload }) => {
    if (type !== 'HumanAnswered') return [];
    const { answer, url } = eventPayloads.HumanAnswered.parse(payload);
    return open && url !== undefined ? [] : [answer, ...answer.split(/\n|[.!?;](?=\s|$)/)].map(plain).filter((part) => part.length > 2);
  });
  const patterns = parts.map((part) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${part.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u'));
  return (text) => patterns.some((pattern) => pattern.test(plain(text)));
}

/** What the agents settled themselves. A new result replaces the stage's earlier one, except that developers add to each other's work. */
function agentDecisions(events: readonly StoryEvent[], branch: string): Settled[] {
  const isPrivate = repeatsPrivateAnswer(events);
  const byStage = new Map<WorkStage, (Settled & { key: string })[]>();
  for (const { type, payload, sequence } of events) {
    if (type !== 'JobFinished') continue;
    const { jobId, stage, outcome } = eventPayloads.JobFinished.parse(payload);
    const result = outcome.state === 'done' ? stageResults[stage].safeParse(outcome.result).data : undefined;
    if (!result || result.outcome === 'question') continue;
    const made = 'inferred' in result
      ? result.inferred
        // The branch's name is the Hub's business, not a choice about the story.
        .filter(({ value }) => value !== branch)
        .map(({ field, value, ...rest }) => ({ question: field, answer: typeof value === 'string' ? value : JSON.stringify(value), ...rest }))
      : result.decisions ?? [];
    const role = lastWork(events, { before: sequence, stage })?.role ?? stage;
    byStage.set(stage, [
      ...(stage === 'development' ? byStage.get(stage) ?? [] : []),
      ...made.map(({ question, answer, reason, note }) => {
        const key = plain(question);
        const who = `the ${role} in job ${String(jobId)}`;
        const hidden = `${PRIVATE}; it repeats a private answer`;
        // All of it: what is left would hint at the rest.
        if ([question, answer, reason].some(isPrivate)) return { key, question: hidden, answer: hidden, from: who };
        return {
          key, question: quote(question, events), answer: quote(answer, events),
          from: `${who}, ${note ? `note ${code(note)}` : `no note: ${quote(reason, events)}`}`,
        };
      }),
    ]);
  }
  // Asked twice, the later answer is the one in the code.
  const latest = new Map<string, Settled>();
  for (const settled of [...byStage.values()].flat()) latest.set(settled.key, settled);
  return [...latest.values()];
}

/**
 * Questions a human answered. The pull request shows only what is on the GitHub issue already; the rest is named by its
 * event, so a person with access to the Hub can look it up. Errors and limits put to the human are left out: they may quote
 * command output.
 */
function humanAnswers(events: readonly StoryEvent[]): Settled[] {
  const open = fromGitHub(events);
  return events.flatMap(({ type, payload, sequence: answeredAt }) => {
    if (type !== 'HumanAnswered') return [];
    const { sequence, answer, url } = eventPayloads.HumanAnswered.parse(payload);
    const asked = eventPayloads.HumanAsked.parse(events.find((event) => event.sequence === sequence)?.payload);
    if (asked.reason !== 'question') return [];
    const work = lastWork(events, { before: sequence });
    const posted = events
      .flatMap((event) => (event.type === 'QuestionPosted' ? [eventPayloads.QuestionPosted.parse(event.payload)] : []))
      .find(({ question }) => question === sequence)?.url;
    const links = open ? [...(posted ? [link('question', posted)] : []), ...(url ? [link('answer', url)] : [])] : [];
    return [{
      question: open && posted ? quote(asked.text, events) : onHub(sequence),
      answer: open && url ? quote(answer, events) : onHub(answeredAt),
      from: `a human${work ? `, asked by the ${work.role} in job ${String(work.jobId)}` : ''}${links.length > 0 ? ` (${links.join(', ')})` : ''}`,
    }];
  });
}

/** Text written by a model or a human, on one line. As code, a name in it notifies nobody and "closes #12" closes nothing. */
function quote(text: string, events: readonly StoryEvent[]): string {
  const line = withoutWorktreePaths(text, events).trim().replace(/\s+/g, ' ');
  return code(line.length > TEXT_LIMIT ? `${line.slice(0, TEXT_LIMIT)}…` : line);
}

/** The questions that came up in a story, how each was settled and by whom. */
export function decisionsSection(events: readonly StoryEvent[], branch: string): string {
  const list = (title: string, all: readonly Settled[]) => (all.length === 0 ? [] : [
    '', title, '',
    ...all.slice(0, LIST_LIMIT).flatMap(({ question, answer, from }) => [
      `- **Question:** ${question}`, `  **Answer:** ${answer}`, `  **From:** ${from}`,
    ]),
    ...(all.length > LIST_LIMIT ? ['', `${String(all.length - LIST_LIMIT)} more are in the story’s history.`] : []),
  ]);
  const lines = [...list('Answered by a human:', humanAnswers(events)), ...list('Settled without asking you:', agentDecisions(events, branch))];
  return ['## Questions and decisions', ...(lines.length > 0 ? lines : ['', 'No agent reported a question or a decision of its own.'])].join('\n');
}

export function pullRequestTrace({ id, source }: StoryView, state: StoryState, branch: string, events: readonly StoryEvent[]): string {
  const built = lastWork(events, { stage: 'development' });
  const checked = lastWork(events, { stage: 'verification' });
  return [
    ...(source ? [`Story: ${source.url}`, ''] : []),
    ...(built ? [`Built by ${describe(built)}.`] : []),
    ...(checked ? [`Checked by ${describe(checked)}.`] : []),
    '',
    decisionsSection(events, branch),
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
