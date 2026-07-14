/**
 * blob-db: a small typed data layer on Vercel Blob, for apps without a database.
 *
 * This file is vendored. Copy it to lib/blob-db.ts and leave it as is, so you
 * can later refresh it from the canonical source:
 * https://raw.githubusercontent.com/remiconnesson/vercel-blob-data-layer/main/skills/vercel-blob-db/assets/blob-db.ts
 *
 * Version 1.1.0. Requires @vercel/blob >= 2.6.0 (for get() and ifMatch).
 *
 * How it works:
 * - Each record is one JSON blob at db/<collection>/<id>.json, so concurrent
 *   writes to different records never conflict.
 * - Reads use get(..., { useCache: false }), which bypasses the CDN cache and
 *   always returns the latest version. Reading blob URLs directly instead can
 *   serve content that is up to 60 seconds stale.
 * - update() does read-merge-write guarded by an ETag precondition (ifMatch)
 *   with retries, so concurrent updates to the same record don't lose fields.
 * - Server-only: import from route handlers, server actions, or server
 *   components. Never from client components.
 */
import {
  BlobPreconditionFailedError,
  del as blobDel,
  get as blobGet,
  list as blobList,
  put as blobPut,
} from "@vercel/blob";

// The layer expects a store created with Private access. Set
// BLOB_DB_ACCESS=public only if you are stuck with a Public store, and know
// that records then become readable by anyone who can guess their URL.
const ACCESS: "private" | "public" =
  process.env.BLOB_DB_ACCESS === "public" ? "public" : "private";

const DB_PREFIX = "db";
const KV_PREFIX = "kv";
const READ_CONCURRENCY = 16;
// One CAS winner per round trip means retries bound how many concurrent
// writers to a single record can succeed. 10 absorbs demo-day bursts.
const UPDATE_RETRIES = 10;
// Reads in this file bypass the CDN, but keep the CDN window short in case
// something fetches a record URL directly. 60 is the minimum Blob allows.
const CACHE_MAX_AGE_SECONDS = 60;

export class BlobDbError extends Error {}
export class RecordNotFoundError extends BlobDbError {}

/** What you get back from every read/write: your fields plus the envelope. */
export type StoredRecord<T> = T & {
  id: string;
  createdAt: string;
  updatedAt: string;
};

type Patch<T> = Partial<T> | ((current: StoredRecord<T>) => Partial<T>);

export interface Collection<T extends object> {
  /** Insert a record. Generates a UUID unless you pass an id. Fails if the id already exists. */
  create(data: T, options?: { id?: string }): Promise<StoredRecord<T>>;
  /** Read one record, or null if it doesn't exist. Always the latest version. */
  get(id: string): Promise<StoredRecord<T> | null>;
  /**
   * Merge fields into a record, or compute them from the current value:
   * update(id, { done: true }) or update(id, (r) => ({ count: r.count + 1 })).
   * Safe under concurrency. Throws RecordNotFoundError if the id is missing.
   */
  update(id: string, patch: Patch<T>): Promise<StoredRecord<T>>;
  /** Write the full record at a known id (e.g. a userId), creating or replacing it. Last write wins. */
  set(id: string, data: T): Promise<StoredRecord<T>>;
  /** Delete a record. Does nothing if it doesn't exist. */
  delete(id: string): Promise<void>;
  /** All records, newest first. `limit` caps how many blobs are scanned (default 1000). */
  list(options?: { limit?: number }): Promise<StoredRecord<T>[]>;
  /** list() then filter. Costs the same as list(): every scanned record is fetched. */
  find(
    predicate: (record: StoredRecord<T>) => boolean,
    options?: { limit?: number },
  ): Promise<StoredRecord<T>[]>;
  /** Number of records, without fetching their contents. */
  count(): Promise<number>;
  /** Delete every record in the collection. */
  clear(): Promise<void>;
}

/**
 * A collection of typed JSON records stored on Vercel Blob.
 *
 *   type Task = { title: string; done: boolean };
 *   const tasks = getCollection<Task>("tasks");
 *   const task = await tasks.create({ title: "ship it", done: false });
 */
export function getCollection<T extends object>(
  name: string,
  options: { token?: string } = {},
): Collection<T> {
  assertValidCollectionName(name);
  const token = options.token;
  const folderPrefix = `${DB_PREFIX}/${name}/`;

  async function recordPath(id: string): Promise<string> {
    return `${folderPrefix}${await encodeKey(id)}.json`;
  }

  async function readRecord(pathname: string): Promise<StoredRecord<T> | null> {
    const result = await withSetupHint(
      blobGet(pathname, { access: ACCESS, useCache: false, token }),
    );
    if (result === null || result.stream === null) return null;
    const parsed: unknown = await new Response(result.stream)
      .json()
      .catch(() => null);
    if (!hasRecordEnvelope(parsed)) {
      console.warn(`[blob-db] Skipping ${pathname}: not a valid record.`);
      return null;
    }
    // The envelope is validated above. The remaining fields are whatever this
    // collection wrote earlier; storage is schema-less, so T is trusted here,
    // the same way a JSON column is.
    return parsed as StoredRecord<T>;
  }

  async function writeRecord(
    pathname: string,
    record: StoredRecord<T>,
    write: { allowOverwrite: boolean; ifMatch?: string },
  ): Promise<void> {
    await withSetupHint(
      blobPut(pathname, JSON.stringify(record, null, 2), {
        access: ACCESS,
        contentType: "application/json",
        addRandomSuffix: false,
        cacheControlMaxAge: CACHE_MAX_AGE_SECONDS,
        token,
        ...write,
      }),
    );
  }

  async function listPathnames(limit: number): Promise<string[]> {
    const pathnames: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await withSetupHint(
        blobList({
          prefix: folderPrefix,
          cursor,
          limit: Math.min(1000, limit - pathnames.length),
          token,
        }),
      );
      for (const blob of page.blobs) pathnames.push(blob.pathname);
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor !== undefined && pathnames.length < limit);
    return pathnames;
  }

  async function listRecords(
    listOptions: { limit?: number } = {},
  ): Promise<StoredRecord<T>[]> {
    const pathnames = await listPathnames(listOptions.limit ?? 1000);
    const records = await mapWithConcurrency(
      pathnames,
      READ_CONCURRENCY,
      readRecord,
    );
    return records
      .filter((record): record is StoredRecord<T> => record !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  return {
    async create(data, createOptions = {}) {
      const now = new Date().toISOString();
      const id = createOptions.id ?? crypto.randomUUID();
      const record: StoredRecord<T> = { ...data, id, createdAt: now, updatedAt: now };
      try {
        await writeRecord(await recordPath(id), record, { allowOverwrite: false });
      } catch (error) {
        if (error instanceof Error && /already exists/i.test(error.message)) {
          throw new BlobDbError(
            `"${name}" already has a record with id "${id}". Use set() to replace it or update() to change fields.`,
            { cause: error },
          );
        }
        throw error;
      }
      return record;
    },

    async get(id) {
      return readRecord(await recordPath(id));
    },

    async update(id, patch) {
      const pathname = await recordPath(id);
      for (let attempt = 1; attempt <= UPDATE_RETRIES; attempt += 1) {
        const result = await withSetupHint(
          blobGet(pathname, { access: ACCESS, useCache: false, token }),
        );
        if (result === null || result.stream === null) {
          throw new RecordNotFoundError(`No record "${id}" in "${name}".`);
        }
        const etag = result.blob.etag;
        const parsed: unknown = await new Response(result.stream)
          .json()
          .catch(() => null);
        if (!hasRecordEnvelope(parsed)) {
          throw new BlobDbError(`Record "${id}" in "${name}" holds invalid JSON.`);
        }
        const current = parsed as StoredRecord<T>;
        // typeof narrows the union at runtime; TS can't rule out that
        // Partial<T> itself is callable for a generic T, hence the cast.
        const fields: Partial<T> =
          typeof patch === "function"
            ? (patch as (record: StoredRecord<T>) => Partial<T>)(current)
            : patch;
        const next: StoredRecord<T> = {
          ...current,
          ...fields,
          id: current.id,
          createdAt: current.createdAt,
          updatedAt: new Date().toISOString(),
        };
        try {
          await writeRecord(pathname, next, { allowOverwrite: true, ifMatch: etag });
          return next;
        } catch (error) {
          if (error instanceof BlobPreconditionFailedError && attempt < UPDATE_RETRIES) {
            // Jitter spreads concurrent writers so they don't re-collide.
            await sleep(40 * attempt + Math.random() * 60);
            continue;
          }
          throw error;
        }
      }
      throw new BlobDbError(
        `Gave up updating "${id}" in "${name}" after ${UPDATE_RETRIES} attempts. Another writer kept changing it.`,
      );
    },

    async set(id, data) {
      const pathname = await recordPath(id);
      const existing = await readRecord(pathname);
      const now = new Date().toISOString();
      const record: StoredRecord<T> = {
        ...data,
        id,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      await writeRecord(pathname, record, { allowOverwrite: true });
      return record;
    },

    async delete(id) {
      await withSetupHint(blobDel(await recordPath(id), { token }));
    },

    list: listRecords,

    async find(predicate, findOptions) {
      return (await listRecords(findOptions)).filter(predicate);
    },

    async count() {
      let total = 0;
      let cursor: string | undefined;
      do {
        const page = await withSetupHint(
          blobList({ prefix: folderPrefix, cursor, limit: 1000, token }),
        );
        total += page.blobs.length;
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor !== undefined);
      return total;
    },

    async clear() {
      // Re-list from the start each round because deleting shrinks the listing.
      for (let round = 0; round < 100; round += 1) {
        const page = await withSetupHint(
          blobList({ prefix: folderPrefix, limit: 1000, token }),
        );
        if (page.blobs.length === 0) return;
        await withSetupHint(
          blobDel(page.blobs.map((blob) => blob.pathname), { token }),
        );
        if (!page.hasMore) return;
      }
    },
  };
}

/**
 * Key-value storage for singletons: settings, feature flags, cached API
 * responses. Values are JSON. Note that kv.get() returns null both for a
 * missing key and for a stored null, so don't store null values.
 */
export const kv = {
  async get<T = unknown>(
    key: string,
    options: { token?: string } = {},
  ): Promise<T | null> {
    const result = await withSetupHint(
      blobGet(await kvPath(key), { access: ACCESS, useCache: false, token: options.token }),
    );
    if (result === null || result.stream === null) return null;
    const parsed: unknown = await new Response(result.stream)
      .json()
      .catch(() => null);
    if (parsed === null) return null;
    // Schema-less boundary: the caller declares what they stored under this key.
    return parsed as T;
  },

  async set<T>(key: string, value: T, options: { token?: string } = {}): Promise<void> {
    if (value === undefined) {
      throw new BlobDbError(`kv.set("${key}") got undefined, which JSON can't store.`);
    }
    await withSetupHint(
      blobPut(await kvPath(key), JSON.stringify(value, null, 2), {
        access: ACCESS,
        contentType: "application/json",
        addRandomSuffix: false,
        allowOverwrite: true,
        cacheControlMaxAge: CACHE_MAX_AGE_SECONDS,
        token: options.token,
      }),
    );
  },

  async delete(key: string, options: { token?: string } = {}): Promise<void> {
    await withSetupHint(blobDel(await kvPath(key), { token: options.token }));
  },
};

async function kvPath(key: string): Promise<string> {
  return `${KV_PREFIX}/${await encodeKey(key)}.json`;
}

function assertValidCollectionName(name: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) {
    throw new BlobDbError(
      `Invalid collection name "${name}". Use letters, digits, dots, dashes, underscores.`,
    );
  }
}

// Ids matching this pattern become the blob pathname as-is (readable in the
// dashboard). Leading underscore is reserved for hashed keys below.
const SAFE_KEY_PATTERN = /^(?!_)[a-zA-Z0-9._-]{1,200}$/;

async function encodeKey(id: string): Promise<string> {
  if (id.length === 0) {
    throw new BlobDbError("Record ids and kv keys can't be empty.");
  }
  if (SAFE_KEY_PATTERN.test(id)) return id;
  // Ids with slashes, unicode, pipes, or other URL-hostile characters get a
  // deterministic hashed pathname. Percent-encoding does not survive Blob's
  // pathname handling, and nothing ever needs to decode a pathname back: the
  // original id is stored inside the record body.
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(id),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `_${hex.slice(0, 40)}`;
}

function hasRecordEnvelope(
  value: unknown,
): value is { id: string; createdAt: string; updatedAt: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "createdAt" in value &&
    typeof value.createdAt === "string" &&
    "updatedAt" in value &&
    typeof value.updatedAt === "string"
  );
}

async function mapWithConcurrency<Input, Output>(
  items: readonly Input[],
  concurrency: number,
  fn: (item: Input) => Promise<Output>,
): Promise<Output[]> {
  const results: Output[] = [];
  for (let start = 0; start < items.length; start += concurrency) {
    const chunk = items.slice(start, start + concurrency);
    results.push(...(await Promise.all(chunk.map(fn))));
  }
  return results;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function withSetupHint<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (error instanceof Error && /no token found/i.test(error.message)) {
      throw new BlobDbError(
        "Missing Blob credentials. Connect a Blob store to this Vercel project " +
          "(project > Storage > Create Database > Blob, access: Private), then " +
          "run `vercel env pull .env.local` locally or add BLOB_READ_WRITE_TOKEN " +
          "to .env.local yourself.",
        { cause: error },
      );
    }
    throw error;
  }
}
