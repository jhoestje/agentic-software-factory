# Pilot Story

Status: approved 2026-12-24. Target repository:
`C:\workspace\johoco\sample-task-api` (built for the pilot, separate from the
factory). Do not implement it by hand: the factory should.

## Story

As someone using the task list, I want to see only open or only finished
tasks, so I can focus on what is left.

## Acceptance criteria

1. `GET /tasks?status=open` returns only tasks that are not done.
2. `GET /tasks?status=done` returns only tasks that are done.
3. `GET /tasks` without `status` still returns every task.
4. Filtered results keep creation order.
5. Any other `status` value returns 400.
6. The README endpoint table describes the filter.

## Verification (plan Q23, Q26, Q27)

- `pnpm verify` passes on the integrated commit.
- Protected, must match the base commit (Q26): `package.json`,
  `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `eslint.config.js`,
  `tsconfig.json`, `tsconfig.build.json`, `AGENTS.md`; no new Vitest config.
- Existing tests are unchanged, or any change is flagged (Q26).
- New HTTP tests cover criteria 1-5, and fail against the base commit where
  behavior changes (1, 2, 5).
- QA checks the criteria with its own requests, not only the developer's tests.
