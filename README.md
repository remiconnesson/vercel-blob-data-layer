# vercel-blob-data-layer

A database-shaped data layer on Vercel Blob, packaged as an agent skill. Built for hackathon teams that deploy on Vercel and don't have access to a database.

Your coding agent installs a single file, `lib/blob-db.ts`, into your project. It gives you typed collections (create, get, update, delete, list, find) and a key-value store, backed by a private Vercel Blob store. No other infrastructure.

## Install (participants)

Inside your project repo:

```bash
npx skills add remiconnesson/vercel-blob-data-layer
```

This installs the `vercel-blob-db` skill for the coding agents you use (Claude Code, GitHub Copilot, Cursor, Codex, and many others via [skills.sh](https://skills.sh)). Then just ask your agent:

> Add persistence for tasks: create, complete, delete. Use the vercel-blob-db skill.

The agent copies `lib/blob-db.ts` into your project, walks you through connecting a Blob store, and builds your feature on top.

### Using v0?

v0 can't run the skills CLI. Instead, paste the contents of [`skills/vercel-blob-db/SKILL.md`](skills/vercel-blob-db/SKILL.md) into your v0 project's Instructions, or import a repo that already contains `lib/blob-db.ts`. v0 can create the private Blob store itself from project settings.

## What you get

```ts
import { getCollection, kv } from "@/lib/blob-db";

type Task = { title: string; done: boolean };
const tasks = getCollection<Task>("tasks");

await tasks.create({ title: "ship it", done: false });
await tasks.update(id, { done: true });
await tasks.list(); // newest first, always fresh
await kv.set("settings", { theme: "dark" });
```

Under the hood:

- One JSON blob per record (`db/<collection>/<id>.json`), so concurrent creates never conflict.
- Reads use `get(..., { useCache: false })` and always return the latest version. No CDN staleness.
- `update()` is a read-merge-write guarded by ETag preconditions (`ifMatch`) with retries, so concurrent updates don't lose fields.
- Private store by default: records are not readable by URL guessing.
- Single dependency: `@vercel/blob` (>= 2.6.0).

Honest limits: list-and-filter instead of queries, no transactions, comfortable up to ~1,000 records per collection. It's a hackathon layer. Swap in a real database afterwards; collections map cleanly to tables.

## Repo layout

```
skills/vercel-blob-db/SKILL.md           instructions your agent follows
skills/vercel-blob-db/assets/blob-db.ts  the data layer that gets copied into projects
```

## Development

```bash
pnpm install
pnpm typecheck   # checks blob-db.ts against the real @vercel/blob types
```

## Notes for organizers

- The Blob store must be created with **Private** access. Access mode can't be changed after creation.
- A Vercel deploy button can pre-provision the store: append `&stores=[{"type":"blob","access":"private"}]` (URL-encoded) to a `vercel.com/new/clone` URL.
- Planned: a Next.js starter repo with `lib/blob-db.ts` pre-installed, for the v0 import flow.

MIT license.
