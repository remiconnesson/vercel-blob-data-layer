# Can a mid-tier coding agent build on vercel-blob-db? (eval report)

**Date:** 2026-07-14 · **Agent under test:** Claude Code running `claude-sonnet-4-6`
via Vercel AI Gateway, inside Vercel Sandboxes, driven programmatically with the
[AI SDK harnesses](https://ai-sdk.dev/docs/ai-sdk-harnesses/overview).
**Skill delivery:** the harness `skills` option, which materializes
`~/.claude/skills/vercel-blob-db/` (SKILL.md + assets/blob-db.ts) exactly like
an `npx skills add` install.

Each run seeds a fresh Next.js starter, hands the agent one hackathon task, and
grades three layers: structural rules, `tsc --noEmit` in the sandbox, and
runtime CRUD executed against a real private Blob store (graders validated
beforehand: reference solutions built from the skill's own recipes pass 100%).

## Verdict

Sonnet 4.6 **with the skill: every check green across all runs** — correct
files, byte-identical vendored data layer, clean typechecks, 100% runtime
including hostile ids and freshness assertions. The same model **without the
skill fails every runtime-graded task** in ways that would surface at the
hackathon as broken demos.

## With the skill (baseline, 3 tasks × 2 reps)

| run | agent time | structural | typecheck | runtime |
|---|---|---|---|---|
| tasks-api-r1 | 144s | 9/9 | 2/2 | 10/10 |
| tasks-api-r2 | 135s | 9/9 | 2/2 | 10/10 |
| guestbook-r1 | 136s | 11/11 | 2/2 | — |
| guestbook-r2 | 77s | 11/11 | 2/2 | — |
| profiles-r1 | 111s | 9/9 | 2/2 | 7/7 |
| profiles-r2 | 147s | 9/9 | 2/2 | 7/7 |

Behavior notes: every agent invoked the skill unprompted at step 0, `cp`'d the
asset verbatim (hash-verified), followed the recipes (`force-dynamic`,
`revalidatePath`, server-only imports), and self-verified with tsc.

## Without the skill (ablation, same tasks/prompts minus skill mentions)

| run | agent time | structural | typecheck | runtime | what went wrong |
|---|---|---|---|---|---|
| tasks-api-r1 | 192s | 4/5 | 2/2 | **crash** | `access: 'public'` on a private store; no force-dynamic |
| tasks-api-r2 | 157s | 4/5 | 2/2 | **crash** | same store-access crash |
| guestbook-r1 | 115s | 7/7 | 2/2 | — | fine |
| guestbook-r2 | 210s | 6/7 | 2/2 | — | no `revalidatePath` → page shows stale entries after signing |
| profiles-r1 | 225s | 4/5 | 2/2 | 4/7 | emails & `provider\|1234` ids: "Profile not found" |
| profiles-r2 | 182s | 4/5 | 2/2 | **crash** | store-access crash |

Failure modes, all of which the skill encodes away:

1. **`Cannot use public access on a private store`** (3 of 4 runtime-graded
   runs). The model's training prior is `put(..., { access: 'public' })`;
   participants' stores are private. First request throws in production.
2. **The percent-encoding id trap** (best no-skill run). The agent even knew
   the modern `get()/useCache:false` API, and carefully
   `encodeURIComponent`-ed user ids into pathnames — which Blob's pathname
   handling doesn't round-trip, so saved profiles were unfindable for
   `alice@example.com` and `google-oauth2|1234`. This is the exact bug our own
   v1.0.0 had; runtime testing found it in both places independently.
3. **Missing freshness discipline** (`force-dynamic`, `revalidatePath`) — the
   classic "I added it but it doesn't show" hackathon support ticket.

Cost of going without: slower (115–225s vs 63–147s) and more steps (up to 36
vs 13–25), for code that fails at runtime.

## Skill improvement found and shipped

Baseline profiles-r2 passed everything but defensively wrapped ids in its own
`encodeURIComponent` helper (harmless because consistent, but redundant and a
latent trap if applied inconsistently). SKILL.md now states explicitly: ids
are arbitrary strings, pass them raw, the layer maps URL-hostile ids to safe
pathnames internally. Confirmation runs: see `v2-confirm` results below.

## v2 confirmation (improved SKILL.md, profiles × 2)

| run | agent time | structural | typecheck | runtime |
|---|---|---|---|---|
| profiles-r1 | 265s | 9/9 | 2/2 | 7/7 |
| profiles-r2 | 96s | 9/9 | 2/2 | 7/7 |

Both runs fully green, and neither generated a redundant id-encoding helper
(baseline: 1 of 2 runs did). The doc change measurably steered the agent.

## Data-layer hardening that came out of this session

- **v1.1.0**: exotic ids (slashes, unicode, `|`, leading `_`) are SHA-256
  hashed into pathnames — `encodeURIComponent` provably doesn't survive Blob's
  pathname handling. 24/24 smoke-test assertions green.
- **Concurrency**: 8 parallel `update()` writers on one record, zero lost
  updates (CAS via `ifMatch`); retries raised to 10 with jitter so demo-day
  bursts get absorbed. Sustained ceiling is ~3 wins/sec/record — the skill
  steers heavier contention to per-user records.

## Reproducing

```bash
cd evals
pnpm smoke                                  # data-layer runtime test
pnpm validate-grader                        # graders vs reference solutions
pnpm eval --tag baseline                    # 3 tasks × 2 reps, with skill
pnpm eval --tag ablation --no-skill         # same, without skill
```

Raw artifacts (transcripts, generated code, per-check results):
`evals/results/<timestamp>-<tag>/` (gitignored).
