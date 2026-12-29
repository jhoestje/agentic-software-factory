import type { RoleView } from '@factory/shared';

export const roleCatalog: readonly RoleView[] = [
  { name: 'chief-of-staff', description: 'Triages stories, asks clarifying questions and proposes routing' },
  { name: 'architect', description: 'Inspects the repository and plans the change' },
  { name: 'critic', description: 'Reviews the implementation plan before development' },
  { name: 'developer', description: 'Implements a reviewed plan in an isolated worktree' },
  { name: 'verifier', description: 'Tests and verifies the finished change' },
  { name: 'echo', description: 'Returns its payload; proves the queue works end to end' },
];
