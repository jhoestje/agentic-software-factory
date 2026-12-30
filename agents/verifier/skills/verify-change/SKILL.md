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
   diff, an independent test, a smoke check or a live browser check.
3. `pass` requires every criterion checked and every check passed. `reject`
   requires at least one finding saying what to fix; findings go back to the
   developer, so make them actionable.
4. A passing smoke check only proves the behavior it exercised. A successful
   HTTP probe does not prove a browser interaction. Ask for missing evidence
   instead of guessing. Never pass on the plan or summary alone.
