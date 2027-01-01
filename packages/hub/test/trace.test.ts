import { traceLine } from '@factory/hub';
import { expect, it } from 'vitest';

it('leaves out what is unknown and keeps every value on one line', () => {
  expect(traceLine('question', { story: 's-1', model: null, job: 0, worktree: undefined })).toBe('`sf-trace event=question story=s-1 job=0`');
  expect(traceLine('question', { model: 'my "big" model\n#2', agent: 'a`b', note: 'x=y' })).toBe(
    '`sf-trace event=question model="my \\"big\\" model\\n#2" agent=a\'b note="x=y"`',
  );
});
