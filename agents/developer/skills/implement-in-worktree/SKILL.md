# Implement in a worktree

1. Read the files the plan names, plus whatever they import, until you know
   what the change touches.
2. Make the smallest change that covers the acceptance criteria.
3. Run the project's verify command. Read failures as data and fix the cause,
   not the test.
4. When verify passes, finish with a one-paragraph summary of what changed
   and why.

If a file the plan needs does not exist, or the repo does not match the plan,
ask a question rather than inventing structure.
