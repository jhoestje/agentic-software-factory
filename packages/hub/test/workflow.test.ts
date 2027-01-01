import { apply, initialState, jobPayload, type Limits, next, resultProblem, type StoryState } from '@factory/hub';
import type { Job, WorkStage } from '@factory/shared';
import { describe, expect, it } from 'vitest';

const limits = {
  plan_reworks: 2,
  verifier_rejections: 2,
  crash_retries: 2,
  developer_attempts: 5,
  plan_reworks_with_two_architects: 1,
} satisfies Limits;
const at = (stage: StoryState['stage'], changes: Partial<StoryState> = {}): StoryState => ({
  ...initialState,
  stage,
  limits,
  criteria: ['one', 'two'],
  openJob: 1,
  ...changes,
});

const step = (state: StoryState, type: string, payload: Job['payload'], sequence = 9) => {
  const event = { sequence, type, actor: 'test', payload, createdAt: 0 };
  const after = apply(state, event);
  return { after, action: next(after, event) };
};
const finish = (state: StoryState, result: Job['payload']) =>
  step(state, 'JobFinished', { jobId: 1, stage: state.stage, attempt: 1, outcome: { state: 'done', result } });

const check = (criterion: number, passed = true) => ({ criterion, passed, evidence: 'saw it' });
const good: Record<WorkStage, Job['payload']> = {
  triage: { outcome: 'ready', acceptanceCriteria: ['one'], reasons: [], inferred: [] },
  planning: { outcome: 'ready', plan: 'the plan' },
  'plan-review': { outcome: 'approve', reasons: [] },
  development: { outcome: 'ready', summary: 'done', commit: 'a'.repeat(40) },
  verification: { outcome: 'pass', findings: [], checks: [check(1), check(2)] },
};
const rework = { outcome: 'rework', reasons: ['too vague'] };
const reject = { outcome: 'reject', findings: ['crashes'], checks: [check(1, false)] };
const workStages = Object.keys(good) as WorkStage[];

describe('a finished job', () => {
  it.each([
    ['triage', 'planning'],
    ['planning', 'plan-review'],
    ['plan-review', 'development'],
    ['development', 'verification'],
  ] as const)('moves %s on to %s', (from, to) => {
    const { after, action } = finish(at(from), good[from]);
    expect(after).toMatchObject({ stage: to, openJob: null });
    expect(action).toEqual({ kind: 'queue', stage: to });
  });

  it('ends the run when verification passes', () => {
    const { after, action } = finish(at('verification'), good.verification);
    expect(after.stage).toBe('ready-for-review');
    expect(action).toEqual({ kind: 'finish' });
  });

  it.each(workStages)('asks the human when %s has a question, and stays there', (stage) => {
    const { after, action } = finish(at(stage), { outcome: 'question', question: 'Which one?' });
    expect(after.stage).toBe(stage);
    expect(action).toEqual({ kind: 'ask', reason: 'question', text: 'Which one?', stage });
  });

  it.each(workStages)('asks the human when %s fails, and stays there', (stage) => {
    const outcome = { state: 'failed', error: 'burnt' };
    const { after, action } = step(at(stage), 'JobFinished', { jobId: 1, stage, attempt: 1, outcome });
    expect(after.stage).toBe(stage);
    expect(action).toEqual({ kind: 'ask', reason: 'failure', text: 'burnt', stage });
  });
});

describe('a failed job', () => {
  const retrying = { ...limits, job_retries: 2 };
  const fail = (state: StoryState) =>
    step(state, 'JobFinished', { jobId: 1, stage: state.stage, attempt: 1, outcome: { state: 'failed', error: 'burnt' } });

  it.each(workStages)('runs %s again until the retries are used up, then asks the human', (stage) => {
    let state = at(stage, { limits: retrying });
    for (const failures of [1, 2]) {
      const { after, action } = fail(state);
      expect(after).toMatchObject({ stage, failures, openJob: null });
      expect(action).toEqual({ kind: 'queue', stage });
      state = after;
    }
    expect(fail(state).action).toEqual({
      kind: 'ask', reason: 'failure', text: `The ${stage} job failed 3 times. Last error: burnt`, stage,
    });
  });

  it('starts counting again after a finished job', () => {
    expect(finish(at('planning', { limits: retrying, failures: 2 }), good.planning).after.failures).toBe(0);
  });

  it.each([['failure', 0], ['question', 2]] as const)('has %s answers leave %i failures', (reason, failures) => {
    const question = { sequence: 4, reason, text: 'What now?', stage: 'planning' as const };
    const state = at('planning', { limits: retrying, question, failures: 2 });
    expect(step(state, 'HumanAnswered', { sequence: 4, answer: 'Go on' }).after.failures).toBe(failures);
  });
});

describe('limits', () => {
  it('leaves command output out of the question to the human', () => {
    const findings = ['Independent tests (pnpm verify) exited 1.\nOutput:\nFAIL C:\\Users\\someone\\app.test.ts', 'Second finding.'];
    const { after, action } = finish(at('verification', { verifierRejections: 2 }), { ...reject, findings });
    expect(after.findings).toEqual(findings); // the developer still gets all of it
    expect(action).toMatchObject({
      kind: 'ask', text: expect.stringMatching(/Last reasons: Independent tests \(pnpm verify\) exited 1\.; Second finding\.$/) as string,
    });
  });

  it.each([
    ['plan-review', rework, 'planning', 'planReworks', 'too vague'],
    ['verification', reject, 'development', 'verifierRejections', 'crashes'],
  ] as const)('%s may send work back twice before the human is asked', (from, result, to, counter, reason) => {
    for (const count of [0, 1])
      expect(finish(at(from, { [counter]: count }), result)).toMatchObject({
        after: { stage: to, [counter]: count + 1 },
        action: { kind: 'queue', stage: to },
      });
    const { after, action } = finish(at(from, { [counter]: 2 }), result);
    expect(after.stage).toBe(to);
    expect(action).toMatchObject({ kind: 'ask', reason: 'limit', stage: to });
    expect(action).toHaveProperty('text', expect.stringContaining(`3 times; the limit is 2. Last reasons: ${reason}`));
  });

  it.each([
    ['planning', 'limit', 0, 2],
    ['development', 'limit', 2, 0],
    ['planning', 'question', 2, 2],
  ] as const)('answering at %s about a %s leaves %i reworks and %i rejections', (stage, reason, reworks, rejections) => {
    const question = { sequence: 4, reason, text: 'What now?', stage };
    const state = at(stage, { question, planReworks: 2, verifierRejections: 2 });
    const { after, action } = step(state, 'HumanAnswered', { sequence: 4, answer: 'Go on' });
    expect(after).toMatchObject({
      question: null,
      planReworks: reworks,
      verifierRejections: rejections,
      answers: [{ question: 'What now?', answer: 'Go on', reason, stage }],
    });
    expect(action).toEqual({ kind: 'queue', stage });
  });
});

describe('other events', () => {
  it('starts with triage', () => {
    expect(step({ ...initialState }, 'RunStarted', { runNumber: 1, limits }).action).toEqual({ kind: 'queue', stage: 'triage' });
  });

  it('asks the human about a dead job, but not about a job that will be retried', () => {
    const release = (dead: boolean) => step(at('planning'), 'JobReleased', { jobId: 1, stage: 'planning', attempt: 3, dead });
    expect(release(false)).toMatchObject({ after: { openJob: 1 }, action: { kind: 'none' } });
    expect(release(true)).toMatchObject({ after: { openJob: null }, action: { kind: 'ask', reason: 'dead', stage: 'planning' } });
  });

  it('rejects a history it does not understand', () => {
    expect(() => step(at('triage'), 'Mystery', {})).toThrow('Unknown story event');
    expect(() => step(at('triage'), 'HumanAnswered', { sequence: 1, answer: 'x' })).toThrow('no open question');
  });

  it('remembers the worktree the Hub checked out for the development job', () => {
    const { after, action } = step(at('development'), 'WorkspaceReady', {
      jobId: 1,
      stage: 'development',
      path: '/w/job-1',
    });
    expect(after.worktree).toBe('/w/job-1');
    expect(action).toEqual({ kind: 'none' });
  });
});

describe('results the Hub refuses', () => {
  it.each(workStages)('accepts a good %s result and refuses a malformed one', (stage) => {
    expect(resultProblem(at(stage), stage, good[stage])).toBeUndefined();
    expect(resultProblem(at(stage), stage, { outcome: 'great' })).toContain('wrong format');
  });

  it.each([
    ['has no checks', []],
    ['misses a criterion', [check(1)]],
    ['contains a failed check', [check(1), check(2), check(2, false)]],
    ['has blank evidence', [check(1), { ...check(2), evidence: ' ' }]],
  ])('refuses a pass that %s', (_, checks) => {
    expect(resultProblem(at('verification'), 'verification', { outcome: 'pass', findings: [], checks })).toBeDefined();
  });

  it('refuses triage without any criteria, which verification could not check', () => {
    const result = { outcome: 'ready', acceptanceCriteria: [], reasons: [], inferred: [] };
    expect(resultProblem(at('triage'), 'triage', result)).toContain('wrong format');
  });
});

describe('job payloads', () => {
  const state = at('triage', {
    title: 'T',
    description: 'D',
    submittedCriteria: ['raw'],
    plan: 'P',
    lastReview: ['vague'],
    findings: ['crashes'],
    commit: 'b'.repeat(40),
  });
  const base = { title: 'T', description: 'D', answers: [] };
  const criteria = [
    { number: 1, from: 'chief-of-staff', text: 'one' },
    { number: 2, from: 'chief-of-staff', text: 'two' },
  ];
  const plan = { from: 'architect', text: 'P' };
  const lastReview = { from: 'critic', reasons: ['vague'] };
  const findings = { from: 'verifier', findings: ['crashes'] };

  it.each([
    ['triage', { ...base, criteria: [{ number: 1, from: 'human', text: 'raw' }] }],
    ['planning', { ...base, criteria, lastReview, previousPlan: plan }],
    ['plan-review', { ...base, criteria, plan }],
    ['development', { ...base, criteria, plan, findings }],
    ['verification', { ...base, criteria, plan, commit: 'b'.repeat(40) }],
  ] as const)('gives %s only what it needs, and says who wrote it', (stage, payload) => {
    expect(jobPayload(state, stage)).toEqual(payload);
  });

  it('gives a first plan no previous one', () => {
    expect(jobPayload(at('planning'), 'planning')).not.toHaveProperty('previousPlan');
  });

  it('tells the human\'s own criteria from the ones the chief of staff wrote', () => {
    const mixed = at('planning', { submittedCriteria: ['Rows are\r\n escaped '], criteria: ['Rows are escaped', 'Rows are quoted'] });
    expect(jobPayload(mixed, 'planning')).toMatchObject({ criteria: [{ from: 'human' }, { from: 'chief-of-staff' }] });
  });

  describe('questions the human answered', () => {
    const text = 'The plan was sent back 3 times; the limit is 2. Last reasons: sloppy work';
    const answered = (reason: 'question' | 'failure' | 'dead' | 'limit', stage: WorkStage) =>
      at('verification', { answers: [{ question: text, answer: 'Keep it simple', reason, stage }] });

    it.each(['failure', 'dead', 'limit'] as const)('keep a %s message with the role it was about', (reason) => {
      for (const target of workStages) {
        const payload = JSON.stringify(jobPayload(answered(reason, 'planning'), target));
        expect(payload).toContain('Keep it simple');
        expect(payload.includes('sloppy work')).toBe(target === 'planning');
        expect(payload.includes('sent back')).toBe(target === 'planning');
        expect(payload).toContain('"askedBy":"hub"');
      }
    });

    it('name the role that asked, for every later role', () => {
      for (const target of workStages)
        expect(jobPayload(answered('question', 'development'), target)).toMatchObject({
          answers: [{ askedBy: 'developer', question: text, answer: 'Keep it simple' }],
        });
    });
  });
});
