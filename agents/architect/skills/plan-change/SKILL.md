---
name: plan-change
description: Turn triaged acceptance criteria into an ordered implementation plan for a developer, covering every criterion.
---

# Plan a change

Goal: a developer can implement the change without guessing, and a reviewer
can check the plan against the criteria.

1. Restate what the change must achieve in one or two sentences.
2. List the steps in order: files or areas to touch, what changes in each, and
   why. Keep each step independently checkable.
3. Map every acceptance criterion to the steps and tests that satisfy it.
   A criterion with no step or test means the plan is not ready.
4. Name the tests to add or update and the project's verify command (it is in
   the project's rules, e.g. `pnpm verify`).
5. Mark assumptions about the repository explicitly; the snapshot may not
   show every file. A wrong guess costs a review round.
6. On a rework, start from `previousPlan` and fix every reason in `lastReview`
   before anything else.
