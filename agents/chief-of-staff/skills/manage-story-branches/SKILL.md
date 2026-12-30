---
name: manage-story-branches
description: Give a story its remote git branch so the developer's commits land somewhere a pull request can be opened from.
---

# Manage the story's branch

Goal: every story that touches code has one `sf/*` remote branch before
development starts. The Hub owns credentials and enforces the naming rules;
you only name the branch.

1. Call `list_story_branches` to see the factory's branches on this
   repository.
2. If an existing branch already belongs to this story (reused after a
   rejected verification, for example), adopt it — do not create a second one.
3. Otherwise call `create_story_branch` once with a name like
   `sf/<words-with-dashes>` — short, lowercase, named after the story
   (`sf/red-landing-banner`). Never reuse a branch name that belongs to a
   different story; never name a branch outside `sf/*`.
4. If the story has no repository, or the Hub refuses the name, skip the
   branch and continue to the triage result — do not block triage on it.
5. Branch calls come before the final answer; the final answer is still the
   triage result JSON, and only that.
