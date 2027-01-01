import { z } from 'zod';

const nonBlank = z.string().regex(/\S/, 'must not be blank');

/** The stages a story moves through. Each one except the last is also a job type. */
export const stage = z.enum(['triage', 'planning', 'plan-review', 'development', 'verification', 'ready-for-review']);
export type Stage = z.infer<typeof stage>;

/** The stages an agent works on. */
export const workStage = stage.exclude(['ready-for-review']);
export type WorkStage = z.infer<typeof workStage>;

/** A story as a human submits it. The Hub stores the text exactly as entered. */
export const storySubmitRequest = z.strictObject({
  title: z.string().min(1),
  description: z.string().min(1),
  criteria: z.array(z.string()).optional(),
});
export type StorySubmitRequest = z.infer<typeof storySubmitRequest>;

/** The GitHub issue a story came from. Its repository, as `owner/name`, holds the code to modify. */
const githubIssueSource = z.strictObject({
  type: z.literal('github-issue'),
  id: z.string().min(1),
  url: z.url(),
  repository: z.string().min(1),
  number: z.number().int().positive(),
});
/** A monday.com item. `item` is its numeric id as text; `repository` names the code to modify, or null. */
const mondayItemSource = z.strictObject({
  type: z.literal('monday-item'),
  id: z.string().min(1),
  url: z.url(),
  board: z.string().min(1),
  item: z.string().min(1),
  repository: z.string().min(1).nullable(),
});
/** An Azure DevOps work item. `repository` names the code to modify, or null. */
const azureWorkItemSource = z.strictObject({
  type: z.literal('azure-workitem'),
  id: z.string().min(1),
  url: z.url(),
  organization: z.string().min(1),
  project: z.string().min(1),
  workItem: z.number().int().positive(),
  repository: z.string().min(1).nullable(),
});
/** Where a story came from — a GitHub issue, a monday.com item or an Azure DevOps work item. */
export const storySource = z.discriminatedUnion('type', [githubIssueSource, mondayItemSource, azureWorkItemSource]);
export type StorySource = z.infer<typeof storySource>;

/** A story as the API shows it. */
export const storyView = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  criteria: z.array(z.string()),
  stage,
  needsHuman: z.boolean(),
  source: storySource.nullable(),
  createdAt: z.number(),
});
export type StoryView = z.infer<typeof storyView>;

/** One row of a story's history. The shape of `payload` depends on `type`. */
export const storyEvent = z.object({
  sequence: z.number().int().positive(),
  type: z.string(),
  actor: z.string(),
  payload: z.json(),
  createdAt: z.number(),
});
export type StoryEvent = z.infer<typeof storyEvent>;

/** Why a story asks the human. */
export const askReason = z.enum(['question', 'failure', 'dead', 'limit']);
export type AskReason = z.infer<typeof askReason>;

/** An open question, named by the sequence of its event. The answer reruns `stage`. */
export const storyQuestion = z.object({
  sequence: z.number().int().positive(),
  reason: askReason,
  text: z.string(),
  stage: workStage,
});
export type StoryQuestion = z.infer<typeof storyQuestion>;

/** A story, its open question and its events so far. */
export const storyDetail = z.object({
  story: storyView,
  question: storyQuestion.nullable(),
  events: z.array(storyEvent),
});
export type StoryDetail = z.infer<typeof storyDetail>;

/** An answer to a story's open question. The Hub has no sign-in, so `answeredBy` is only what the sender says. */
export const storyAnswerRequest = z.strictObject({ sequence: z.number().int().positive(), answer: nonBlank, answeredBy: nonBlank });
export type StoryAnswerRequest = z.infer<typeof storyAnswerRequest>;

/**
 * Who answered a question, for an audit. This is personal data that stays in the story's history: no email
 * address, and never in a prompt, a log or a pull request.
 */
export const answerer = z.strictObject({
  via: z.enum(['github', 'monday', 'azure-devops', 'hub']),
  /** The account's id in that system. It stays the same when the person changes their name. */
  id: z.string().min(1).exactOptional(),
  name: nonBlank,
  /** Whether the system had the person sign in. False on the Hub, which has no sign-in. */
  verified: z.boolean(),
});
export type Answerer = z.infer<typeof answerer>;

/** A verifier's check of one acceptance criterion, numbered from 1 (Q27). */
export const verificationCheck = z.strictObject({
  criterion: z.number().int().positive(),
  passed: z.boolean(),
  evidence: nonBlank,
});
export type VerificationCheck = z.infer<typeof verificationCheck>;

/** A field the chief of staff inferred, with its confidence (Q10). */
export const inferredField = z.strictObject({
  field: nonBlank,
  value: z.json(),
  confidence: z.number().min(0).max(1),
  reason: nonBlank,
  /** The project memory note it came from, as `<folder>/<file>`. */
  note: z.string().exactOptional(),
});
export type InferredField = z.infer<typeof inferredField>;

/** A small question an agent settled itself instead of asking the human. Shown on the pull request. */
export const decision = z.strictObject({
  question: nonBlank,
  answer: nonBlank,
  reason: nonBlank,
  /** The project memory note it came from, as `<folder>/<file>`. */
  note: z.string().exactOptional(),
});
export type Decision = z.infer<typeof decision>;

/** Every choice an agent made for the human. Optional, because results from before this field have none. */
export const decisions = z
  .array(decision)
  .describe('Every choice you made that the story, criteria, plan and answers did not specify, such as a text, color or default. Empty when there was none.')
  .exactOptional();
const questionResult = z.strictObject({ outcome: z.literal('question'), question: nonBlank });
const reasons = z.array(nonBlank);
const verification = { findings: z.array(nonBlank), checks: z.array(verificationCheck) };

/** The outcome of the latest look at the GitHub project; `skipped` says why ready items were not taken. */
export const intakePull = z.object({
  at: z.number(),
  imported: z.array(z.string()),
  skipped: z.array(z.object({ title: z.string(), url: z.string().nullable(), reason: z.string() })),
  error: z.string().nullable(),
});
export type IntakePull = z.infer<typeof intakePull>;

export const intakeStatus = z.object({ configured: z.boolean(), lastPull: intakePull.nullable() });
export type IntakeStatus = z.infer<typeof intakeStatus>;

/** What the agent on each stage may report. Any stage may ask the human a question. */
export const stageResults = {
  triage: z.discriminatedUnion('outcome', [
    z.strictObject({
      outcome: z.literal('ready'),
      acceptanceCriteria: z.array(nonBlank).min(1),
      reasons,
      inferred: z.array(inferredField),
    }),
    questionResult,
  ]),
  planning: z.discriminatedUnion('outcome', [
    z.strictObject({ outcome: z.literal('ready'), plan: nonBlank, decisions }),
    questionResult,
  ]),
  'plan-review': z.discriminatedUnion('outcome', [
    z.strictObject({ outcome: z.literal('approve'), reasons, decisions }),
    z.strictObject({ outcome: z.literal('rework'), reasons: reasons.min(1), decisions }),
    questionResult,
  ]),
  development: z.discriminatedUnion('outcome', [
    z.strictObject({ outcome: z.literal('ready'), summary: nonBlank, commit: z.string().min(40), decisions }),
    questionResult,
  ]),
  verification: z.discriminatedUnion('outcome', [
    z.strictObject({ outcome: z.literal('pass'), ...verification, decisions }),
    z.strictObject({ outcome: z.literal('reject'), ...verification, findings: verification.findings.min(1), decisions }),
    questionResult,
  ]),
};
export type StageResult<S extends WorkStage = WorkStage> = z.infer<(typeof stageResults)[S]>;
