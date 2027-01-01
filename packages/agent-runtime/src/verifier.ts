import type { ModelProvider } from '@factory/model-provider';
import { gitCommitSha } from '@factory/shared';
import { z } from 'zod';
import type { RoleHandler } from './agent.js';
import type { Harness } from './harness.js';
import type { HubClient } from './hub-client.js';
import { modelRole } from './model-role.js';
import { loadProject } from './projects.js';
import { generateUIScenarios, runUIScenarios } from './ui-verification.js';
import { runCheck, withApp } from './verification-process.js';

const payloadShape = z.object({
  source: z.object({ repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }),
  commit: gitCommitSha,
});

/** What the developer reads. The first line stands alone: the Hub quotes only that line to the human. */
const finding = (summary: string, output: string): string => (output ? `${summary}\nEnd of the output:\n${output}` : summary);

export function verifierRole(
  harness: Harness, provider: ModelProvider, model: string, hub: HubClient, projectsDir: string,
  memoryDir?: string,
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
      if (failure) return { outcome: 'question', question: `Verification setup (${command}) ${failure.reason}. Can you fix the setup?` };
    }
    const failure = await runCheck(verify, worktree.path, signal);
    if (failure) return { outcome: 'reject', findings: [finding(`Independent tests (${verify}) ${failure.reason}.`, failure.output)], checks: [] };

    const evidence = [`Tests passed: ${verify}.`];
    if (verification.smoke) {
      const smoke = await withApp(verification.smoke, worktree.path, signal, () => Promise.resolve());
      if (!smoke.ok)
        return {
          outcome: 'reject',
          findings: [finding(`Smoke check (${verification.smoke.start}): ${smoke.evidence}.`, smoke.output)],
          checks: [],
        };
      evidence.push(`Smoke check (${verification.smoke.start}): ${smoke.evidence}.`);
    } else evidence.push('No HTTP smoke check is configured.');

    const ui = verification.ui;
    if (ui) {
      const generated = ui.generate ? await generateUIScenarios(provider, model, job, hub, signal, tools) : [];
      const check = await withApp(ui, worktree.path, signal, (origin, running) =>
        runUIScenarios({ ...ui, scenarios: [...ui.scenarios, ...generated] }, origin, running));
      if (!check.ok) return { outcome: 'reject', findings: [finding(`UI app startup: ${check.evidence}.`, check.output)], checks: [] };
      const { state, evidence: browserEvidence } = check.result;
      if (state === 'unavailable') return { outcome: 'question', question: browserEvidence };
      if (state === 'failed') return { outcome: 'reject', findings: [browserEvidence], checks: [] };
      evidence.push(browserEvidence);
    } else evidence.push('No live browser scenarios ran; do not infer UI behavior from the HTTP probe.');

    signal.throwIfAborted();
    return modelRole(harness, provider, model, hub, {
      evidence: `\n\nIndependent checks at ${commit}:\n${evidence.join('\n')}`, memoryDir,
    })(job, signal, tools);
  };
}
