import type { ModelProvider } from '@factory/model-provider';
import { gitCommitSha } from '@factory/shared';
import { z } from 'zod';
import type { RoleHandler } from './agent.js';
import type { Harness } from './harness.js';
import type { HubClient } from './hub-client.js';
import { modelRole } from './model-role.js';
import { loadProject } from './projects.js';
import { runCheck, smokeTest } from './verification-process.js';

const payloadShape = z.object({
  source: z.object({ repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  commit: gitCommitSha,
});

export function verifierRole(
  harness: Harness, provider: ModelProvider, model: string, hub: HubClient, projectsDir: string,
): RoleHandler {
  return async (job, signal, tools) => {
    if (job.type !== 'verification' || job.role !== 'verifier' || job.storyId === null)
      throw new Error('A verifier only runs checks on story verification jobs');
    const parsed = payloadShape.safeParse(job.payload);
    if (!parsed.success)
      return { outcome: 'question', question: 'Which repository and full developer commit should I verify?' };
    const { source: { repository }, commit } = parsed.data;
    const { verification, verify } = loadProject(projectsDir, repository);
    if (!verification)
      return { outcome: 'question', question: `Can you configure independent verification for ${repository}?` };

    const worktree = await tools.workspace();
    if (worktree.repository !== repository || worktree.sha !== commit)
      throw new Error('The Hub did not check out the commit under verification');
    for (const command of verification.setup) {
      const failure = await runCheck(command, worktree.path, signal);
      if (failure) return { outcome: 'question', question: `Verification setup (${command}) ${failure}. Can you fix the setup?` };
    }
    const failure = await runCheck(verify, worktree.path, signal);
    if (failure) return { outcome: 'reject', findings: [`Independent tests (${verify}) ${failure}.`], checks: [] };

    const evidence = [`Tests passed: ${verify}.`];
    if (verification.smoke) {
      const smoke = await smokeTest(verification.smoke, worktree.path, signal);
      if (!smoke.ok)
        return { outcome: 'reject', findings: [`Smoke check (${verification.smoke.start}): ${smoke.evidence}.`], checks: [] };
      evidence.push(`Smoke check (${verification.smoke.start}): ${smoke.evidence}.`);
    } else {
      evidence.push('No smoke check is configured; the application was not started.');
    }
    signal.throwIfAborted();
    return modelRole(harness, provider, model, hub, `\n\nIndependent checks at ${commit}:\n${evidence.join('\n')}`)(
      job, signal, tools,
    );
  };
}
