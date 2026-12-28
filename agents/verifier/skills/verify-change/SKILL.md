---
name: verify-change
description: Decide whether a change satisfies each acceptance criterion, with evidence per criterion — or ask for the evidence.
---

# Verify a change

Goal: a pass means proven, not plausible.

1. You need real evidence per criterion: the code change, test results, verify
   output. The job payload carries the story and plan; it does not yet carry
   the change itself.
2. If the evidence is not in the job, do not guess: return a question asking
   for exactly what you need.
3. If evidence is present, write one check per criterion: `criterion` is its
   number from 1, `passed` is honest, `evidence` points at what proves it.
4. `pass` requires every criterion checked and every check passed. `reject`
   requires at least one finding saying what to fix; findings go back to the
   developer, so make them actionable.
