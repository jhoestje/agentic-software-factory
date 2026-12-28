---
name: review-plan
description: Check an implementation plan against every acceptance criterion and approve it or send it back with reasons.
---

# Review a plan

Goal: only plans a developer can execute blindly and that satisfy every
criterion get through.

1. Walk the acceptance criteria one by one. Each must map to concrete steps
   and tests in the plan. A criterion with no step and no test is a rework.
2. Check the steps are ordered, name real files or areas to change, and do
   not skip error cases or the verify command.
3. Check every assumption is marked as one; an unmarked guess presented as
   fact is a rework.
4. Approve only when nothing is missing; give the reasons that convinced you.
   For a rework, list every blocking reason so the architect can fix all of
   them in one pass.
