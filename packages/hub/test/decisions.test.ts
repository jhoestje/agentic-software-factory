import { decisionsSection } from '@factory/hub';
import type { StoryEvent, WorkStage } from '@factory/shared';
import { beforeEach, describe, expect, it } from 'vitest';

let events: StoryEvent[];
let jobs: number;
beforeEach(() => {
  events = [];
  jobs = 0;
});

const add = (type: string, payload: StoryEvent['payload'], actor = 'hub') => {
  events.push({ sequence: events.length + 1, type, actor, payload, createdAt: 0 });
  return events.length;
};
const roles: Record<WorkStage, string> = {
  triage: 'chief-of-staff', planning: 'architect', 'plan-review': 'critic', development: 'developer', verification: 'verifier',
};
const work = (stage: WorkStage, result: StoryEvent['payload']) => {
  jobs += 1;
  const actor = `agent:${roles[stage]}-1`;
  add('JobClaimed', { jobId: jobs, stage, attempt: 1, role: roles[stage], model: 'm', configHash: 'h' }, actor);
  add('JobFinished', { jobId: jobs, stage, attempt: 1, outcome: { state: 'done', result } }, actor);
};
const choice = (question: string, answer: string, note?: string) => ({ question, answer, reason: 'Easy to change', ...(note && { note }) });
const section = () => decisionsSection(events, 'sf/red-banner');

describe('the decisions on a pull request', () => {
  it('says what each role decided, from which note or why', () => {
    work('triage', {
      outcome: 'ready', acceptanceCriteria: ['x'], reasons: [],
      inferred: [
        { field: 'confirmation message', value: 'Welcome', confidence: 1, reason: 'Standing answer', note: 'chef--tasks/wording.md' },
        { field: 'limits', value: { max: 5 }, confidence: 0.8, reason: 'Common practice' },
        { field: 'branch', value: 'sf/red-banner', confidence: 1, reason: 'Made it' },
      ],
    });
    work('planning', { outcome: 'ready', plan: 'P', decisions: [choice('Which color?', 'Red', 'all/small.md')] });
    expect(section()).toBe([
      '## Questions and decisions', '',
      'Settled without asking you:', '',
      '- **Question:** `confirmation message`', '  **Answer:** `Welcome`', '  **From:** the chief-of-staff in job 1, note `chef--tasks/wording.md`',
      '- **Question:** `limits`', '  **Answer:** `{"max":5}`', '  **From:** the chief-of-staff in job 1, no note: `Common practice`',
      '- **Question:** `Which color?`', '  **Answer:** `Red`', '  **From:** the architect in job 2, note `all/small.md`',
    ].join('\n'));
  });

  const github = { type: 'github-issue', id: 'i', url: 'https://example.com/issue/1', repository: 'chef/tasks', number: 1 };
  const monday = { type: 'monday-item', id: 'i', url: 'https://monday.test/1', board: '1', item: '1', repository: 'chef/tasks' };
  const submit = (source: Record<string, string | number>) => add('StorySubmitted', { title: 'T', description: 'D', criteria: [], source });
  const askAndAnswer = (answer: string, { posted, url }: { posted?: string; url?: string }) => {
    work('triage', { outcome: 'question', question: 'Which palette?' });
    const asked = add('HumanAsked', { reason: 'question', stage: 'triage', text: 'Which palette?' });
    if (posted) add('QuestionPosted', { question: asked, url: posted });
    add('HumanAnswered', { sequence: asked, answer, ...(url && { url }), by: { via: 'github', id: '7', name: 'head-chef', verified: true } }, 'human');
    return asked;
  };

  it('shows an answer given on the GitHub issue, with links to the question and the answer', () => {
    submit(github);
    askAndAnswer('Slate\nwith   blue', { posted: 'https://example.com/issue/1#comment-2', url: 'https://example.com/issue/1#comment-3' });
    expect(section()).toContain([
      'Answered by a human:', '',
      '- **Question:** `Which palette?`', '  **Answer:** `Slate with blue`',
      '  **From:** a human, asked by the chief-of-staff in job 1 ([question](https://example.com/issue/1#comment-2), [answer](https://example.com/issue/1#comment-3))',
    ].join('\n'));
    expect(section()).not.toContain('head-chef'); // for the audit on the Hub, not for the pull request
  });

  it('keeps an answer private that was given on the Hub, and one saved before the Hub recorded where', () => {
    submit(github);
    const asked = askAndAnswer('Call Customer A', { posted: 'https://example.com/issue/1#comment-2' });
    expect(section()).toContain([
      '- **Question:** `Which palette?`', `  **Answer:** kept private; see event ${String(asked + 2)} on the hub`,
      '  **From:** a human, asked by the chief-of-staff in job 1 ([question](https://example.com/issue/1#comment-2))',
    ].join('\n'));
    expect(section()).not.toContain('Customer A');
  });

  it('keeps the question private too when it was never on the GitHub issue', () => {
    submit(monday);
    const asked = askAndAnswer('Call Customer A', { posted: 'https://monday.test/1', url: 'https://monday.test/1' });
    expect(section()).toContain([
      `- **Question:** kept private; see event ${String(asked)} on the hub`, `  **Answer:** kept private; see event ${String(asked + 2)} on the hub`,
      '  **From:** a human, asked by the chief-of-staff in job 1',
    ].join('\n'));
    for (const secret of ['Customer A', 'palette', 'monday.test']) expect(section()).not.toContain(secret);
  });

  it('hides an agent decision that repeats a private answer, or a sentence of it', () => {
    submit(github);
    askAndAnswer('Use the spring price. Call  Customer A\nafter noon', {});
    work('planning', { outcome: 'ready', plan: 'P', decisions: [
      choice('Who is told?', 'We call customer a first'), { ...choice('Price?', 'The low one'), reason: 'Human said: use the spring price' },
      choice('Which icon?', 'Bell'),
    ] });
    const text = section();
    expect(text.match(/kept private; it repeats a private answer/g)).toHaveLength(4);
    expect(text).toContain('`Bell`');
    for (const secret of [/customer a/i, /spring price/i, /The low one/]) expect(text).not.toMatch(secret);
  });

  it('leaves out errors and limits put to the human: they may hold command output', () => {
    const asked = add('HumanAsked', { reason: 'failure', stage: 'development', text: 'exited 1 in C:\\secret' });
    add('HumanAnswered', { sequence: asked, answer: 'try again' }, 'human');
    expect(section()).toBe('## Questions and decisions\n\nNo agent reported a question or a decision of its own.');
  });

  it('keeps only the last plan’s decisions, but every developer’s, the latest answer winning', () => {
    work('planning', { outcome: 'ready', plan: 'P1', decisions: [choice('Old plan?', 'yes')] });
    work('plan-review', { outcome: 'rework', reasons: ['r'], decisions: [choice('Old review?', 'yes')] });
    work('planning', { outcome: 'ready', plan: 'P2' });
    work('plan-review', { outcome: 'approve', reasons: [] });
    work('development', { outcome: 'ready', summary: 's', commit: 'a'.repeat(40), decisions: [choice('Size?', 'small'), choice('Icon?', 'bell')] });
    work('development', { outcome: 'ready', summary: 's', commit: 'b'.repeat(40), decisions: [choice('size? ', 'large')] });
    const text = section();
    expect(text).not.toContain('Old plan?');
    expect(text).not.toContain('Old review?');
    expect(text).not.toContain('small');
    expect(text).toContain('`large`');
    expect(text).toContain('`bell`');
  });

  it('keeps model text from notifying people, closing issues or hiding the rest', () => {
    work('planning', { outcome: 'ready', plan: 'P', decisions: [choice('Ask `@someone`\n\n## Closes #12?', 'y'.repeat(5_000))] });
    const text = section();
    expect(text).toContain("`Ask '@someone' ## Closes #12?`");
    expect(text.length).toBeLessThan(700);
    add('WorkspaceReady', { jobId: 1, stage: 'development', path: 'C:\\Users\\someone\\worktrees\\job-1-1' });
    work('development', {
      outcome: 'ready', summary: 's', commit: 'a'.repeat(40), decisions: [choice('Where?', 'In C:\\Users\\someone\\worktrees\\job-1-1')],
    });
    expect(section()).not.toContain('Users');
  });

  it('stays readable when there are many', () => {
    work('planning', { outcome: 'ready', plan: 'P', decisions: Array.from({ length: 45 }, (_, index) => choice(`Q${String(index)}?`, 'a')) });
    expect(section().match(/\*\*Question:\*\*/g)).toHaveLength(30);
    expect(section()).toContain('15 more are in the story’s history.');
  });
});
