import { z } from 'zod';

export * from './stories.js';

const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'use lowercase letters, digits and hyphens');
export const gitCommitSha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);

export const registerRequest = z.strictObject({
  id: name,
  role: name,
  model: z.string().min(1).optional(),
  configHash: z.string().min(1),
});
export type RegisterRequest = z.infer<typeof registerRequest>;

export const registerResponse = z.object({
  sessionId: z.string(),
  heartbeatIntervalMs: z.number().int().positive(),
});
export type RegisterResponse = z.infer<typeof registerResponse>;

export const sessionRequest = z.strictObject({ sessionId: z.string().min(1) });

/** A job claim. The attempt number tells a current claim apart from an earlier, expired one. */
export const claimRef = z.strictObject({ jobId: z.number().int().positive(), attempt: z.number().int().positive() });
export type ClaimRef = z.infer<typeof claimRef>;

export const heartbeatRequest = z.strictObject({ ...sessionRequest.shape, claim: claimRef.nullable() });

/** `claimActive` is false when the agent no longer owns the job it reported and must stop working on it. */
export const heartbeatResponse = z.object({ claimActive: z.boolean() });
export type HeartbeatResponse = z.infer<typeof heartbeatResponse>;

export const agentView = z.object({
  id: z.string(),
  role: z.string(),
  model: z.string().nullable(),
  configHash: z.string(),
  status: z.enum(['online', 'offline']),
  registeredAt: z.number(),
  lastSeen: z.number(),
});
export type AgentView = z.infer<typeof agentView>;

export const roleView = z.object({ name: z.string(), description: z.string() });
export type RoleView = z.infer<typeof roleView>;

export const enqueueRequest = z.strictObject({
  role: name,
  type: z.string().min(1).max(100),
  payload: z.json(),
});
export type EnqueueRequest = z.infer<typeof enqueueRequest>;

/**
 * pending: waiting for an agent. claimed: leased to one agent. done / failed: reported by the agent.
 * dead: the claim was lost too many times.
 */
export const jobState = z.enum(['pending', 'claimed', 'done', 'failed', 'dead']);
export type JobState = z.infer<typeof jobState>;

export const job = z.object({
  id: z.number(),
  storyId: z.string().nullable(),
  role: z.string(),
  type: z.string(),
  payload: z.json(),
  state: jobState,
  attempt: z.number(),
  claimedBy: z.string().nullable(),
  leaseExpiresAt: z.number().nullable(),
  result: z.json(),
  error: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Job = z.infer<typeof job>;

export const claimResponse = z.object({ job: job.nullable() });
export type ClaimResponse = z.infer<typeof claimResponse>;

export const jobOutcome = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('done'), result: z.json() }),
  z.strictObject({ state: z.literal('failed'), error: z.string().min(1) }),
]);
export type JobOutcome = z.infer<typeof jobOutcome>;

export const reportRequest = z.strictObject({
  sessionId: z.string().min(1),
  attempt: z.number().int().positive(),
  outcome: jobOutcome,
});
export type ReportRequest = z.infer<typeof reportRequest>;

/** What an agent sent a model for one job, and the model's reply. Recorded in the story's events. */
export const modelContext = z.strictObject({
  model: z.string().min(1),
  messages: z.array(z.strictObject({ role: z.string(), content: z.string() })),
  reply: z.json(),
});
export type ModelContext = z.infer<typeof modelContext>;

/** A read-only snapshot of one repository commit the Hub gives to roles (Q15). */
export const repoContext = z.object({
  repository: z.string(),
  sha: z.string(),
  branch: z.string(),
  tree: z.array(z.string()),
  files: z.array(z.object({ path: z.string(), content: z.string() })),
  truncated: z.boolean(),
});
export type RepoContext = z.infer<typeof repoContext>;

/** One commit's diff, as the Hub serves it to the verifier. Never the commit message, which holds the developer's claims. */
export const commitChange = z.object({
  sha: z.string(),
  diff: z.string(),
  truncated: z.boolean(),
});
export type CommitChange = z.infer<typeof commitChange>;

export const workspaceRequest = z.strictObject({
  sessionId: z.string().min(1),
  attempt: z.number().int().positive(),
});
export type WorkspaceRequest = z.infer<typeof workspaceRequest>;

/** A worktree the Hub created for a development job, at a commit. */
export const workspaceView = z.object({ path: z.string(), repository: z.string(), sha: z.string() });
export type WorkspaceView = z.infer<typeof workspaceView>;

export const workspaceCommitRequest = z.strictObject({ ...workspaceRequest.shape, sha: z.string().min(1) });
export type WorkspaceCommitRequest = z.infer<typeof workspaceCommitRequest>;

/** The chief of staff asks the Hub to give its story a remote branch. The Hub validates the name, never the agent. */
export const storyBranchRequest = z.strictObject({ ...workspaceRequest.shape, name: z.string().min(1).max(80) });
export type StoryBranchRequest = z.infer<typeof storyBranchRequest>;

/** The branch a story's work lands on, and the commit it started from. `adopted` means the branch already existed. */
export const storyBranchView = z.object({ branch: z.string(), base: z.string(), adopted: z.boolean() });
export type StoryBranchView = z.infer<typeof storyBranchView>;

export const factoryBranchesView = z.object({ branches: z.array(z.string()) });
export type FactoryBranchesView = z.infer<typeof factoryBranchesView>;

/** The chief of staff asks the Hub to bring a role's agent up. A role name only — the Hub resolves the config and owns the process. */
export const startRoleRequest = z.strictObject({ ...workspaceRequest.shape, role: name });
export type StartRoleRequest = z.infer<typeof startRoleRequest>;

/** What the Hub did with a start-role request: an agent is online, one is registering (recently spawned), or one was just spawned. */
export const startRoleView = z.object({
  role: z.string(),
  state: z.enum(['already-online', 'starting', 'started']),
  agent: z.string().nullable(),
});
export type StartRoleView = z.infer<typeof startRoleView>;

export const jobContextRequest = z.strictObject({
  sessionId: z.string().min(1),
  attempt: z.number().int().positive(),
  context: modelContext,
});
export type JobContextRequest = z.infer<typeof jobContextRequest>;
