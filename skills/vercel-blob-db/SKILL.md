---
name: vercel-blob-db
description: Give an app a database on Vercel Blob when no real database is available. Use whenever the app needs persistence, CRUD, user data, or key-value storage and the only storage is Vercel Blob (hackathon or prototype on Vercel without Postgres/Redis). Installs a typed single-file data layer (collections + kv) into the project and explains how to build on it.
---

# vercel-blob-db: a database on Vercel Blob

Use this when an app deployed on Vercel needs to persist data but has no database. The data layer stores each record as a JSON blob in a Vercel Blob store. It handles the two things that go wrong with hand-rolled Blob code: stale reads from the CDN cache, and concurrent writes overwriting each other. Do not hand-roll `put`/`list` calls for app data; go through this layer.

## Setup

Run through these once per project. Each step is safe to re-check.

1. Install the SDK (version 2.6.0 or newer, needed for `get()` and `ifMatch`):

   ```bash
   pnpm add @vercel/blob   # or npm install / yarn add / bun add
   ```

2. Add the data layer. Copy `assets/blob-db.ts` (next to this SKILL.md) into the project as `lib/blob-db.ts`, verbatim. Do not rewrite or trim it. If you can't locate the skill folder, download the canonical copy:

   ```bash
   curl -fsSL -o lib/blob-db.ts https://raw.githubusercontent.com/remiconnesson/vercel-blob-data-layer/main/skills/vercel-blob-db/assets/blob-db.ts
   ```

3. Connect a **private** Blob store to the Vercel project (once):
   - Vercel dashboard: project > Storage > Create Database > Blob > access: **Private** > create. This adds `BLOB_READ_WRITE_TOKEN` to the project's env.
   - In v0: add Blob storage from the project settings; v0 creates a private store and wires the env var.
   - Access mode is fixed at store creation and can't be changed. If the project is stuck with an existing Public store, set `BLOB_DB_ACCESS=public` in the env and tell the user their data becomes readable by anyone who can guess record URLs. Prefer creating a new Private store.

4. Local dev needs the env var too: `vercel env pull .env.local` (after `vercel link`), or paste `BLOB_READ_WRITE_TOKEN` from the dashboard into `.env.local`.

## API

```ts
import { getCollection, kv } from "@/lib/blob-db";

type Task = { title: string; done: boolean };
const tasks = getCollection<Task>("tasks");

const task = await tasks.create({ title: "ship it", done: false }); // id + timestamps generated
await tasks.create({ title: "custom id" , done: false }, { id: "task-1" }); // fails if id exists
await tasks.get(task.id);                          // StoredRecord<Task> | null, always fresh
await tasks.update(task.id, { done: true });       // merge fields, safe under concurrency
await tasks.update(task.id, (t) => ({ title: t.title + "!" })); // compute from current value
await tasks.set("user-123", { title: "one per user", done: false }); // upsert at a known id
await tasks.list();                                // StoredRecord<Task>[], newest first
await tasks.find((t) => !t.done);                  // list() + filter
await tasks.count();                               // number, cheap (no content fetch)
await tasks.delete(task.id);                       // idempotent
await tasks.clear();                               // wipe the collection

await kv.set("settings", { theme: "dark" });       // singletons, flags, cached JSON
await kv.get<{ theme: string }>("settings");       // value | null
await kv.delete("settings");
```

Semantics worth knowing:

- Every record carries `id`, `createdAt`, `updatedAt` (ISO strings). Don't declare those fields in your own type.
- Ids can be any non-empty string: emails, `"google-oauth2|1234"`, unicode, slashes. Pass them raw — never `encodeURIComponent`, slugify, or hash an id yourself. The layer maps URL-hostile ids to safe storage pathnames internally, and `record.id` always returns the original.
- Reads bypass the CDN cache, so data is never stale at the storage layer. If the UI shows stale data, it's Next.js caching (see rules below).
- `update()` retries on write conflicts using ETags; concurrent updates to the same record merge instead of losing fields. `set()` is last-write-wins by design.
- `get()` returns `null` for missing records. `update()` throws `RecordNotFoundError`. Setup problems throw `BlobDbError` with instructions in the message.
- `list()` fetches one blob per record. It's fine up to ~1,000 records per collection; beyond that this is the wrong tool.

## Recipes

### CRUD API routes (Next.js App Router)

```ts
// app/api/tasks/route.ts
import { getCollection } from "@/lib/blob-db";

export const dynamic = "force-dynamic"; // never serve cached data

type Task = { title: string; done: boolean };
const tasks = getCollection<Task>("tasks");

export async function GET() {
  return Response.json(await tasks.list());
}

export async function POST(request: Request) {
  const body = await request.json();
  const task = await tasks.create({ title: String(body.title ?? ""), done: false });
  return Response.json(task, { status: 201 });
}
```

```ts
// app/api/tasks/[id]/route.ts
import { getCollection } from "@/lib/blob-db";

type Task = { title: string; done: boolean };
const tasks = getCollection<Task>("tasks");

// Next.js 15+: params is a Promise. On Next.js 14, type it as { params: { id: string } }.
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const patch = await request.json(); // validate fields for anything beyond a demo
  return Response.json(await tasks.update(id, patch));
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  await tasks.delete(id);
  return new Response(null, { status: 204 });
}
```

### Server component + server action

```tsx
// app/guestbook/page.tsx
import { revalidatePath } from "next/cache";
import { getCollection } from "@/lib/blob-db";

export const dynamic = "force-dynamic";

type Entry = { name: string; message: string };
const entries = getCollection<Entry>("guestbook");

async function addEntry(formData: FormData) {
  "use server";
  await entries.create({
    name: String(formData.get("name") || "anonymous"),
    message: String(formData.get("message") || ""),
  });
  revalidatePath("/guestbook");
}

export default async function GuestbookPage() {
  const all = await entries.list();
  return (
    <main>
      <form action={addEntry}>
        <input name="name" placeholder="Name" />
        <input name="message" placeholder="Message" required />
        <button type="submit">Sign</button>
      </form>
      <ul>
        {all.map((entry) => (
          <li key={entry.id}>
            {entry.name}: {entry.message}
          </li>
        ))}
      </ul>
    </main>
  );
}
```

### Per-user data

Use the user's id as the record id when there is one record per user, and a field filter when there are many:

```ts
const profiles = getCollection<Profile>("profiles");
// Pass the raw userId — emails and "provider|1234" style ids are fine as-is.
await profiles.set(userId, { displayName: "Ada" }); // upsert, one record per user
const profile = await profiles.get(userId);

const orders = getCollection<Order>("orders");
const mine = await orders.find((order) => order.userId === userId);
```

### File uploads (images, audio, etc.)

blob-db is for JSON records. For binary files, use `@vercel/blob` directly and store the returned pathname in a record:

```ts
// app/api/upload/route.ts
import { put } from "@vercel/blob";

export async function POST(request: Request) {
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return new Response("No file", { status: 400 });
  const blob = await put(`uploads/${file.name}`, file, {
    access: "private",
    addRandomSuffix: true,
  });
  return Response.json({ pathname: blob.pathname });
}
```

Private files need a route that streams them to the browser:

```ts
// app/api/files/[...path]/route.ts
import { get } from "@vercel/blob";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { path } = await params;
  // Anyone who can reach this route can read any file in the store.
  // Add an auth check here if uploads are user-specific.
  const result = await get(path.join("/"), { access: "private" });
  if (!result || !result.stream) return new Response("Not found", { status: 404 });
  return new Response(result.stream, {
    headers: {
      "content-type": result.blob.contentType,
      "cache-control": "private, max-age=300",
    },
  });
}
```

Then render with `<img src={"/api/files/" + pathname} />`.

## Rules

- Import `lib/blob-db.ts` only in server code: route handlers, server actions, server components. Never in a file with `"use client"`.
- Never expose `BLOB_READ_WRITE_TOKEN` to the browser or commit it to git.
- All app data goes through the collection/kv API. Don't call `put`/`list` from `@vercel/blob` for JSON records and don't `fetch` record blob URLs; both bring back stale reads and lost updates. Raw `@vercel/blob` is for binary file uploads only.
- One record per item. Never store a whole array of records under a single kv key.
- Add `export const dynamic = "force-dynamic"` to pages and GET routes that read collections, and call `revalidatePath()` after writes in server actions. Next.js caching, not Blob, is the usual reason data looks stale.
- Don't store secrets or sensitive personal data in records.

## Troubleshooting

- "Missing Blob credentials": no store connected or env not pulled. Redo setup steps 3 and 4.
- Data doesn't refresh in the UI after a write: Next.js cache. Check `force-dynamic` and `revalidatePath` per the rules.
- Access errors on a store that exists: the store is Public but this layer defaults to Private. Create a new Private store (preferred) or set `BLOB_DB_ACCESS=public`.
- `BlobPreconditionFailedError` surfacing after retries: many writers hammering one record. Restructure so each user writes their own record, or catch and retry the request.
- `list()` getting slow: the collection has grown past what one-blob-per-record handles well. Keep collections under ~1,000 records.

## Limits, honestly

This is a hackathon data layer, not a database. There are no queries beyond list-and-filter, no transactions across records, and `update()` protects one record at a time. A single record updated by dozens of writers per second will fail sometimes. After the hackathon, swap it for a real database; collections map cleanly to tables.
