Task: integrate PeriodistApp branch `origin/periodistapp/t_07bb8adf-periodistapp-arreglar-suite-de-tests-roj` into this worktree and prove the test suite is green.

Work ONLY in this worktree/branch (pa-tests-suite-fix-20261210). Baseline = origin/master (2655951). The branch is already committed and pushed (5 commits, f35e137 + ebbf4c5 + f667449 + b386a57 + b66585b); its code delta is exactly 2 files: tests/setup.ts and tests/jsdom-storage.test.ts (plus @electric-sql/pglite as devDependency).

Steps:
1. `git merge --no-ff origin/periodistapp/t_07bb8adf-periodistapp-arreglar-suite-de-tests-roj` in this worktree. If it conflicts, resolve with domain judgement and document each decision; never drop a test.
2. Install deps if needed (npm install / npm ci).
3. Gates with REAL exit codes, printed: `npx tsc --noEmit` (NODE_OPTIONS=--max-old-space-size=4096, never 8192) -> EXIT 0; `npx vitest run` -> EXIT 0 with the test-file and test counts printed; `npm run build` -> EXIT 0 (drizzle-kit generate must report no schema changes; if it generates, stop and report); `git diff --check` -> clean.
4. If the suite is still red AFTER the merge, do NOT paper over it: write the failing test names + the exact error in docs/results/RESULT-pa-tests-suite-20261210.md and report it. Do not disable, skip or delete tests to get green. Do not change thresholds.
5. Commit the merge with a conventional message and explicit paths (never git add -A / git add .). No AI attribution.
6. Report: merge SHA, exit code of every gate, test counts, and any remaining blocker. Do NOT push, do NOT merge to master, do NOT deploy, do NOT apply migrations to any real database.

Run fully autonomously; never wait for approval.
