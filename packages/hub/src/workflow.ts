import {
  answerer,
  askReason,
  type Job,
  jobOutcome,
  modelContext,
  stage,
  stageResults,
  storyQuestion,
  storySource,
  type StoryEvent,
  type VerificationCheck,
  type WorkStage,
  workStage,
} from '@factory/shared';
import { z } from 'zod';
import { type Limits, limitsSchema } from './limits.js';

/** The role that works on each stage. */
export const stageRole: Record<WorkStage, string> = {
  triage: 'chief-of-staff',
  planning: 'architect',
  'plan-review': 'critic',
  development: 'developer',
  verification: 'verifier',
};

/** What a story's events add up to. Stored with the run, and always equal to replaying the events. */
export const storyState = z.strictObject({
  stage,
  title: z.string(),
  description: z.string(),
  /** The criteria as the human entered them. */
  submittedCriteria: z.array(z.string()),
  /** Where the story came from. States saved before this field existed have none. */
  source: storySource.nullable().default(null),
  /** The limits in force when the run started. */
  limits: limitsSchema.nullable(),
  /** The job that is queued or being worked on. */
  openJob: z.number().nullable(),
  question: storyQuestion.nullable(),
  /** The human's answers. `reason` and `stage` are those of the question. */
  answers: z.array(z.strictObject({ question: z.string(), answer: z.string(), reason: askReason, stage: workStage })),
  /** Send-backs since the start or the last answered limit question. */
  planReworks: z.number(),
  verifierRejections: z.number(),
  /** Failed jobs in a row at this stage. States saved before this field existed have none. */
  failures: z.number().default(0),
  /** The working criteria from triage. */
  criteria: z.array(z.string()),
  plan: z.string().nullable(),
  /** The commit the developer produced. States saved before this field existed have none. */
  commit: z.string().nullable().default(null),
  /** The remote branch the story's work lands on. States saved before this field existed have none. */
  branch: z.string().nullable().default(null),
  /** The worktree the Hub checked out for development. Kept after a failure so the change can be inspected. */
  worktree: z.string().nullable().default(null),
  /** Why the plan was last sent back. */
  lastReview: z.array(z.string()).nullable(),
  /** Why the change was last rejected. */
  findings: z.array(z.string()).nullable(),
});
export type StoryState = z.infer<typeof storyState>;

export const initialState: StoryState = {
  stage: 'triage',
  title: '',
  description: '',
  submittedCriteria: [],
  source: null,
  limits: null,
  openJob: null,
  question: null,
  answers: [],
  planReworks: 0,
  verifierRejections: 0,
  failures: 0,
  criteria: [],
  plan: null,
  commit: null,
  branch: null,
  worktree: null,
  lastReview: null,
  findings: null,
};

const jobId = z.number().int().positive();
const attempt = z.number().int().positive();

/** The payload of each event type. A released shape never changes; new needs mean an optional field or a new type. */
export const eventPayloads = {
  StorySubmitted: z.strictObject({
    title: z.string(),
    description: z.string(),
    criteria: z.array(z.string()),
    source: storySource.optional(),
  }),
  RunStarted: z.strictObject({ runNumber: z.number().int().positive(), limits: limitsSchema }),
  JobQueued: z.strictObject({ jobId, stage: workStage }),
  JobClaimed: z.strictObject({
    jobId,
    stage: workStage,
    attempt,
    role: z.string(),
    model: z.string().nullable(),
    configHash: z.string(),
  }),
  JobReleased: z.strictObject({ jobId, stage: workStage, attempt, dead: z.boolean() }),
  WorkspaceReady: z.strictObject({ jobId, stage: workStage, path: z.string().min(1) }),
  ModelJobContext: z.strictObject({ jobId, stage: workStage, attempt, ...modelContext.shape }),
  JobFinished: z.strictObject({ jobId, stage: workStage, attempt, outcome: jobOutcome }),
  HumanAsked: z.strictObject({ reason: askReason, text: z.string(), stage: workStage }),
  /** The question was posted as a comment on the story's GitHub issue. `question` is the HumanAsked sequence. */
  QuestionPosted: z.strictObject({ question: z.number().int().positive(), url: z.string() }),
  /** The Hub gave the story a remote branch at `base`. `adopted` means the branch already existed. */
  BranchCreated: z.strictObject({ branch: z.string().min(1), base: z.string().min(1), adopted: z.boolean() }),
  /** The Hub pushed the story's branch forward to `sha`. */
  BranchUpdated: z.strictObject({ branch: z.string().min(1), sha: z.string().min(1) }),
  /** The Hub opened a pull request for the story's branch. It stays open; merging is human. */
  PullRequestOpened: z.strictObject({ branch: z.string().min(1), url: z.string() }),
  /**
   * `url` is the comment the answer was given in; an answer given on the Hub has none. `by` is who gave it.
   * Answers from before these fields have neither.
   */
  HumanAnswered: z.strictObject({
    sequence: z.number().int().positive(),
    answer: z.string(),
    url: z.string().exactOptional(),
    by: answerer.exactOptional(),
  }),
  RunFinished: z.strictObject({ stage }),
};
export type EventType = keyof typeof eventPayloads;
export type EventPayload<T extends EventType> = z.infer<(typeof eventPayloads)[T]>;

/** What follows an event. */
export type WorkflowAction =
  | { readonly kind: 'none' | 'finish' }
  | { readonly kind: 'queue'; readonly stage: WorkStage }
  | ({ readonly kind: 'ask' } & EventPayload<'HumanAsked'>);

/**
 * Produces the state after an event. Reads no database, clock or files, so live
 * work and replay follow the same rules. Throws when the history is not valid.
 */
export function apply(state: StoryState, { type, sequence, payload }: StoryEvent): StoryState {
  switch (type as EventType) {
    case 'StorySubmitted': {
      const { title, description, criteria, source = null } = eventPayloads.StorySubmitted.parse(payload);
      return { ...state, title, description, submittedCriteria: criteria, source };
    }
    case 'RunStarted':
      return { ...state, limits: eventPayloads.RunStarted.parse(payload).limits };
    case 'JobQueued':
      return { ...state, openJob: eventPayloads.JobQueued.parse(payload).jobId };
    case 'WorkspaceReady':
      return { ...state, worktree: eventPayloads.WorkspaceReady.parse(payload).path };
    case 'BranchCreated': {
      const { branch } = eventPayloads.BranchCreated.parse(payload);
      if (state.branch !== null && state.branch !== branch)
        throw new Error(`Event ${String(sequence)} gives the story a second branch`);
      return { ...state, branch };
    }
    case 'JobClaimed':
    case 'ModelJobContext':
    case 'QuestionPosted':
    case 'BranchUpdated':
    case 'PullRequestOpened':
    case 'RunFinished':
      return state;
    case 'JobReleased':
      return eventPayloads.JobReleased.parse(payload).dead ? { ...state, openJob: null } : state;
    case 'JobFinished': {
      const { stage, outcome } = eventPayloads.JobFinished.parse(payload);
      return {
        ...state,
        openJob: null,
        failures: outcome.state === 'failed' ? state.failures + 1 : 0,
        ...(outcome.state === 'done' && resultChanges(state, stage, outcome.result)),
      };
    }
    case 'HumanAsked':
      return { ...state, question: { sequence, ...eventPayloads.HumanAsked.parse(payload) } };
    case 'HumanAnswered': {
      const answered = eventPayloads.HumanAnswered.parse(payload);
      const { question } = state;
      if (question?.sequence !== answered.sequence) throw new Error(`Event ${String(sequence)} answers no open question`);
      return {
        ...state,
        question: null,
        answers: [
          ...state.answers,
          { question: question.text, answer: answered.answer, reason: question.reason, stage: question.stage },
        ],
        ...(question.reason === 'failure' && { failures: 0 }),
        ...(question.reason === 'limit' && (question.stage === 'planning' ? { planReworks: 0 } : { verifierRejections: 0 })),
      };
    }
    default:
      throw new Error(`Unknown story event type: ${type}`);
  }
}

function resultChanges(state: StoryState, worked: WorkStage, value: unknown): Partial<StoryState> {
  switch (worked) {
    case 'triage': {
      const result = stageResults.triage.parse(value);
      return result.outcome === 'ready' ? { stage: 'planning', criteria: result.acceptanceCriteria } : {};
    }
    case 'planning': {
      const result = stageResults.planning.parse(value);
      return result.outcome === 'ready' ? { stage: 'plan-review', plan: result.plan } : {};
    }
    case 'plan-review': {
      const result = stageResults['plan-review'].parse(value);
      if (result.outcome === 'approve') return { stage: 'development' };
      return result.outcome === 'rework'
        ? { stage: 'planning', planReworks: state.planReworks + 1, lastReview: result.reasons }
        : {};
    }
    case 'development': {
      const result = stageResults.development.parse(value);
      return result.outcome === 'ready' ? { stage: 'verification', commit: result.commit } : {};
    }
    case 'verification': {
      const result = stageResults.verification.parse(value);
      if (result.outcome === 'pass') return { stage: 'ready-for-review' };
      return result.outcome === 'reject'
        ? { stage: 'development', verifierRejections: state.verifierRejections + 1, findings: result.findings }
        : {};
    }
  }
}

/** Decides what follows an event, given the state after it. */
export function next(state: StoryState, { type, payload }: StoryEvent): WorkflowAction {
  switch (type) {
    case 'RunStarted':
    case 'HumanAnswered':
      return proceed(state);
    case 'JobReleased': {
      const { dead, attempt, stage } = eventPayloads.JobReleased.parse(payload);
      if (!dead) return { kind: 'none' };
      return { kind: 'ask', reason: 'dead', text: `The ${stage} job was lost ${String(attempt)} times.`, stage };
    }
    case 'JobFinished': {
      const { stage, outcome } = eventPayloads.JobFinished.parse(payload);
      if (outcome.state === 'failed') {
        const { failures } = state;
        if (failures <= (limitsOf(state).job_retries ?? 0)) return { kind: 'queue', stage };
        const text = failures === 1 ? outcome.error : `The ${stage} job failed ${String(failures)} times. Last error: ${outcome.error}`;
        return { kind: 'ask', reason: 'failure', text, stage };
      }
      const result = stageResults[stage].parse(outcome.result);
      return result.outcome === 'question'
        ? { kind: 'ask', reason: 'question', text: result.question, stage }
        : proceed(state);
    }
    default:
      return { kind: 'none' };
  }
}

function proceed(state: StoryState): WorkflowAction {
  const { plan_reworks, verifier_rejections } = limitsOf(state);
  if (state.stage === 'ready-for-review') return { kind: 'finish' };
  if (state.stage === 'planning' && state.planReworks > plan_reworks)
    return askAtLimit('The plan', state.planReworks, plan_reworks, state.lastReview, 'planning');
  if (state.stage === 'development' && state.verifierRejections > verifier_rejections)
    return askAtLimit('The change', state.verifierRejections, verifier_rejections, state.findings, 'development');
  return { kind: 'queue', stage: state.stage };
}

function askAtLimit(
  what: string,
  count: number,
  limit: number,
  reasons: readonly string[] | null,
  stage: WorkStage,
): WorkflowAction {
  // The question may be posted on a public issue. Only the first line of a reason goes there; command output follows it.
  const quoted = (reasons ?? []).map((reason) => reason.trimStart().split('\n', 1)[0]).join('; ');
  const text = `${what} was sent back ${String(count)} times; the limit is ${String(limit)}. Last reasons: ${quoted}`;
  return { kind: 'ask', reason: 'limit', text, stage };
}

/** The limits recorded when the run started. */
export function limitsOf({ limits }: StoryState): Limits {
  if (!limits) throw new Error('The run has not started');
  return limits;
}

/** Says why the Hub must refuse a result, or returns undefined when it is acceptable. */
export function resultProblem(state: StoryState, worked: WorkStage, value: unknown): string | undefined {
  const parsed = stageResults[worked].safeParse(value);
  if (!parsed.success) return `The ${worked} result has the wrong format: ${z.prettifyError(parsed.error)}`;
  if (parsed.data.outcome === 'pass' && !provesAll(state.criteria, parsed.data.checks))
    return 'The verifier passed the change without a passed check for every acceptance criterion';
  return undefined;
}

/** Q27: every criterion has a check with evidence, and no check failed. */
function provesAll(criteria: readonly string[], checks: readonly VerificationCheck[]): boolean {
  return (
    checks.every(({ passed }) => passed) &&
    criteria.every((_, index) => checks.some(({ criterion }) => criterion === index + 1))
  );
}

/** A criterion counts as the human's only when the chief of staff kept its words; spacing does not matter. */
function handOverCriteria(submitted: readonly string[], criteria: readonly string[]) {
  const words = (text: string) => text.trim().replace(/\s+/g, ' ');
  const own = new Set(submitted.map(words));
  return criteria.map((text, index) => ({
    number: index + 1,
    from: own.has(words(text)) ? 'human' : stageRole.triage,
    text,
  }));
}

/**
 * An answer as the role on `target` sees it. The Hub's own questions quote reviews and errors, so only the role
 * they are about gets their text; another role would take over that judgement.
 */
function handOverAnswer({ question, answer, reason, stage }: StoryState['answers'][number], target: WorkStage) {
  if (reason === 'question') return { askedBy: stageRole[stage], question, answer };
  const shown = stage === target ? question : `The work stopped at ${stage}. How should it go on?`;
  return { askedBy: 'hub', question: shown, answer };
}

/**
 * The payload of a stage's job: only what its role needs, with `from` or `askedBy` naming who wrote each part.
 * The critic and the verifier judge independently, so they get no earlier verdict and no claim by the maker.
 */
export function jobPayload(state: StoryState, target: WorkStage): Job['payload'] {
  const { title, description, source } = state;
  const answers = state.answers.map((given) => handOverAnswer(given, target));
  const base = { title, description, answers, ...(source && { source }) };
  const criteria = handOverCriteria(state.submittedCriteria, state.criteria);
  const plan = state.plan === null ? null : { from: stageRole.planning, text: state.plan };
  const lastReview = state.lastReview && { from: stageRole['plan-review'], reasons: state.lastReview };
  const findings = state.findings && { from: stageRole.verification, findings: state.findings };
  switch (target) {
    case 'triage':
      return { ...base, criteria: handOverCriteria(state.submittedCriteria, state.submittedCriteria) };
    case 'planning':
      return { ...base, criteria, ...(lastReview && { lastReview, previousPlan: plan }) };
    case 'plan-review':
      return { ...base, criteria, plan };
    case 'verification':
      return { ...base, criteria, plan, ...(state.commit && { commit: state.commit }) };
    case 'development':
      return { ...base, criteria, plan, ...(findings && { findings }), ...(state.branch && { branch: state.branch }) };
  }
}
