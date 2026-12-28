---
name: verify-change
description: Decide whether a change satisfies each acceptance criterion, with evidence per criterion — or ask for the evidence.
---

# Verify a change

Goal: a pass means proven, not plausible.

1. The job names the commit the developer produced; its diff follows the
   repository snapshot. Read the diff before judging anything.
2. Write one check per criterion: `criterion` is its number from 1, `passed`
   is honest, `evidence` points at what proves it — a file or hunk in the
   diff, or the absence of a needed change.
3. `pass` requires every criterion checked and every check passed. `reject`
   requires at least one finding saying what to fix; findings go back to the
   developer, so make them actionable.
4. You see the change but cannot run it. When a criterion can only be proven
   by behavior the diff cannot show — a UI state, a live response — ask for
   that evidence with a question instead of guessing. Never pass on the plan
   or summary alone.
