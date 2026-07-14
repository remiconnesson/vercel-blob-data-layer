# Skill evals

Verifies that a coding agent on a mid-tier model (Claude Sonnet 4.6) can build
working hackathon features with the vercel-blob-db skill, using the
[AI SDK harnesses](https://ai-sdk.dev/docs/ai-sdk-harnesses/overview): each run
boots Claude Code inside a Vercel Sandbox with the skill installed the same way
skills.sh installs it, seeds a minimal Next.js starter, and hands the agent a
hackathon task.

Grading has three layers:

1. **Structural** — expected files exist, `lib/blob-db.ts` is byte-identical to
   the skill asset, no client component imports the db, no token leaks, plus
   per-task rules (`force-dynamic`, server actions, `revalidatePath`).
2. **Typecheck** — `pnpm install` + `tsc --noEmit` inside the sandbox.
3. **Runtime** — the generated route handlers are imported directly (they are
   plain `Request → Response` functions) and exercised against the real
   private Blob store. Runs are sequential with the store wiped in between.

## Prerequisites

- `.env.local` at the repo root with `BLOB_READ_WRITE_TOKEN` and
  `VERCEL_OIDC_TOKEN` (`vercel env pull .env.local`; the OIDC token expires
  after ~12h).
- `AI_GATEWAY_API_KEY` in the shell environment (used for Sonnet 4.6 via the
  Vercel AI Gateway, and billed there).

## Commands

```bash
pnpm smoke                  # runtime-test blob-db.ts itself against the store
npx tsx --env-file=../.env.local validate-grader.ts
                            # reference solutions must pass every grader
pnpm eval                   # full run: 3 tasks × 2 reps
pnpm eval --only tasks-api --reps 1 --tag pilot
```

Results land in `results/<timestamp>-<tag>/` with a `report.md`, plus one JSON
per run containing the transcript summary, usage, all checks, and every file
the agent wrote.

## Tasks

- `tasks-api` — todo backend: create/list/toggle/delete routes (runtime-graded)
- `guestbook` — server-rendered page + server action (static+typecheck graded)
- `profiles` — per-user profiles keyed by hostile ids (`google-oauth2|1234`,
  emails) + a global kv settings object (runtime-graded)
