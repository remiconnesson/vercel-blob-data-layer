/**
 * Runtime smoke test for skills/vercel-blob-db/assets/blob-db.ts against a
 * real private Blob store. Run with: pnpm smoke (loads ../.env.local).
 */
import {
  BlobDbError,
  RecordNotFoundError,
  getCollection,
  kv,
} from "../skills/vercel-blob-db/assets/blob-db";

type Task = { title: string; done: boolean };
type Counter = { n: number };

let passed = 0;
let failed = 0;
const timings: string[] = [];

function ok(name: string, condition: boolean, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}${detail ? `  (${detail})` : ""}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name}${detail ? `  (${detail})` : ""}`);
  }
}

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const start = Date.now();
  const result = await fn();
  timings.push(`${label}: ${Date.now() - start}ms`);
  return result;
}

async function main() {
  const tasks = getCollection<Task>("smoke-tasks");
  const counters = getCollection<Counter>("smoke-counters");

  console.log("— cleanup —");
  await tasks.clear();
  await counters.clear();

  console.log("— create / get (read-after-write consistency) —");
  const created = await timed("create", () =>
    tasks.create({ title: "first", done: false }),
  );
  ok("create returns envelope", created.id.length > 0 && created.createdAt !== "");
  const fetched = await timed("get", () => tasks.get(created.id));
  ok("immediate get returns latest", fetched?.title === "first");

  console.log("— custom ids —");
  const custom = await tasks.create({ title: "custom", done: false }, { id: "task-1" });
  ok("custom id honored", custom.id === "task-1");
  const dup = await tasks
    .create({ title: "dup", done: false }, { id: "task-1" })
    .then(() => "no-error")
    .catch((error: unknown) => (error instanceof BlobDbError ? "blob-db-error" : "other"));
  ok("duplicate custom id throws BlobDbError", dup === "blob-db-error", String(dup));

  const weirdId = "user/été 🦊";
  const weird = await tasks.create({ title: "unicode", done: false }, { id: weirdId });
  const weirdBack = await tasks.get(weirdId);
  ok("unicode/slash id roundtrip", weird.id === weirdId && weirdBack?.title === "unicode");

  console.log("— update semantics —");
  const updated = await timed("update", () => tasks.update(created.id, { done: true }));
  ok("update merges fields", updated.done === true && updated.title === "first");
  ok("update preserves createdAt", updated.createdAt === created.createdAt);
  ok("update bumps updatedAt", updated.updatedAt >= created.updatedAt);
  const fresh = await tasks.get(created.id);
  ok("update persisted", fresh?.done === true);

  console.log("— concurrent updates (the lost-update test) —");
  const counter = await counters.create({ n: 0 }, { id: "hits" });
  ok("counter starts at 0", counter.n === 0);
  const WRITERS = 8;
  const start = Date.now();
  const results = await Promise.allSettled(
    Array.from({ length: WRITERS }, () =>
      counters.update("hits", (current) => ({ n: current.n + 1 })),
    ),
  );
  const wins = results.filter((r) => r.status === "fulfilled").length;
  const losses = results.filter((r) => r.status === "rejected").length;
  const finalCounter = await counters.get("hits");
  console.log(
    `  ${WRITERS} concurrent writers: ${wins} succeeded, ${losses} gave up after retries, ${Date.now() - start}ms total`,
  );
  ok(
    "no lost updates (final == successful writers)",
    finalCounter?.n === wins,
    `final=${finalCounter?.n} wins=${wins}`,
  );

  console.log("— set (upsert) —");
  const profile = await tasks.set("user-42", { title: "profile v1", done: false });
  const profile2 = await tasks.set("user-42", { title: "profile v2", done: true });
  ok("set preserves createdAt on overwrite", profile2.createdAt === profile.createdAt);
  const profileBack = await tasks.get("user-42");
  ok("set replaces content", profileBack?.title === "profile v2");

  console.log("— missing records —");
  ok("get missing returns null", (await tasks.get("nope")) === null);
  const updateMissing = await tasks
    .update("nope", { done: true })
    .then(() => "no-error")
    .catch((error: unknown) =>
      error instanceof RecordNotFoundError ? "not-found-error" : "other",
    );
  ok("update missing throws RecordNotFoundError", updateMissing === "not-found-error");
  await tasks.delete("nope");
  ok("delete missing does not throw", true);

  console.log("— list / find / count —");
  // Records present now: created (uuid), task-1, the unicode id, user-42.
  const all = await timed("list", () => tasks.list());
  ok("list returns everything", all.length === 4, `${all.length} records`);
  ok(
    "exotic id appears in list",
    all.some((record) => record.id === weirdId),
  );
  const sorted = [...all].map((record) => record.createdAt);
  const isDescending = sorted.every(
    (value, index) => index === 0 || value <= String(sorted[index - 1]),
  );
  ok("list is newest first", isDescending);
  const openTasks = await tasks.find((task) => !task.done);
  ok("find filters", openTasks.every((task) => !task.done));
  const total = await tasks.count();
  ok("count matches list", total === all.length, `count=${total}`);

  console.log("— kv —");
  await kv.set("smoke-settings", { theme: "dark", limit: 3 });
  const settings = await timed("kv.get", () =>
    kv.get<{ theme: string; limit: number }>("smoke-settings"),
  );
  ok("kv roundtrip", settings?.theme === "dark" && settings?.limit === 3);
  await kv.delete("smoke-settings");
  ok("kv delete", (await kv.get("smoke-settings")) === null);

  console.log("— clear —");
  await tasks.clear();
  await counters.clear();
  ok("clear empties collection", (await tasks.count()) === 0);

  console.log(`\ntimings: ${timings.join(", ")}`);
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error("smoke test crashed:", error);
  process.exit(1);
});
