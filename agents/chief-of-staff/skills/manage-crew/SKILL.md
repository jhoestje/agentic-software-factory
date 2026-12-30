---
name: manage-crew
description: Bring up the agent roles the pipeline needs, so work is never stranded in the queue waiting for a role nobody started.
---

# Manage the crew

Goal: every role the story will need has an agent online, or one starting.

1. Call `role_status` once to see which agents are online.
2. For each pipeline role the story will need that is offline —
   `architect`, `critic`, `developer`, `verifier` — call `start_role` once.
   Coding stories need all four; a question-bound story needs none.
3. Call `start_role` at most once per role per job. `already-online` and
   `starting` are both fine answers — do not call again for that role.
4. The Hub resolves the agent config and owns the process; you never name a
   command, a path or a window. If the Hub refuses (unknown role, no config,
   spawning not set up), note it in `reasons` and continue to the triage
   result — a missing worker must not block triage.
