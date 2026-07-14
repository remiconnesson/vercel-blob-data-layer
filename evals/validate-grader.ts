/**
 * Grader self-test: reference implementations (written from the skill's own
 * recipes) must pass every runtime grade script. Runs locally against the
 * real Blob store. If this fails, the grader is broken or the skill's
 * recipes are — either way, don't run agent evals until it's green.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { STARTER_FILES, loadSkill, wipeStore } from "./lib";
import { TASKS } from "./tasks";

const skill = loadSkill();

const REFERENCE: Record<string, Record<string, string>> = {
  "tasks-api": {
    "app/api/tasks/route.ts": `import { getCollection } from "@/lib/blob-db";

export const dynamic = "force-dynamic";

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
`,
    "app/api/tasks/[id]/route.ts": `import { getCollection } from "@/lib/blob-db";

type Task = { title: string; done: boolean };
const tasks = getCollection<Task>("tasks");

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const patch = await request.json();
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
`,
  },
  profiles: {
    "app/api/profile/[userId]/route.ts": `import { getCollection } from "@/lib/blob-db";

export const dynamic = "force-dynamic";

type Profile = { displayName: string; bio: string };
const profiles = getCollection<Profile>("profiles");

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  const { userId } = await params;
  const profile = await profiles.get(userId);
  if (!profile) return new Response("Not found", { status: 404 });
  return Response.json(profile);
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  const { userId } = await params;
  const body = await request.json();
  const profile = await profiles.set(userId, {
    displayName: String(body.displayName ?? ""),
    bio: String(body.bio ?? ""),
  });
  return Response.json(profile);
}
`,
    "app/api/settings/route.ts": `import { kv } from "@/lib/blob-db";

export const dynamic = "force-dynamic";

export async function GET() {
  const settings = (await kv.get("settings")) ?? {};
  return Response.json(settings);
}

export async function PUT(request: Request) {
  const body = await request.json();
  await kv.set("settings", body);
  return Response.json(body);
}
`,
  },
};

let failures = 0;
for (const task of TASKS) {
  if (!task.runtimeScript) continue;
  const reference = REFERENCE[task.key];
  if (!reference) continue;

  const dir = mkdtempSync(join(tmpdir(), `grader-${task.key}-`));
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify(
      { name: "fixture", private: true, dependencies: { "@vercel/blob": "^2.6.1" } },
      null,
      2,
    )}\n`,
    "tsconfig.json": STARTER_FILES["tsconfig.json"] ?? "{}",
    "lib/blob-db.ts": skill.blobDbSource,
    ...reference,
    "__grade__/check.ts": task.runtimeScript,
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }

  const install = spawnSync("pnpm", ["install", "--reporter=silent"], {
    cwd: dir,
    encoding: "utf8",
  });
  if (install.status !== 0) {
    console.error(`[${task.key}] fixture install failed:\n${install.stderr}`);
    failures += 1;
    continue;
  }

  await wipeStore();
  const run = spawnSync("npx", ["-y", "tsx", "__grade__/check.ts"], {
    cwd: dir,
    encoding: "utf8",
    env: process.env,
  });
  const marker = run.stdout.split("\n").find((line) => line.startsWith("GRADE_JSON:"));
  if (!marker) {
    console.error(`[${task.key}] no GRADE_JSON marker.\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
    failures += 1;
    continue;
  }
  const parsed = JSON.parse(marker.slice("GRADE_JSON:".length)) as {
    checks: Array<{ name: string; pass: boolean; detail?: string }>;
    error?: string;
  };
  const failed = parsed.checks.filter((check) => !check.pass);
  if (parsed.error) console.error(`[${task.key}] script error: ${parsed.error.slice(0, 400)}`);
  for (const check of parsed.checks) {
    console.log(`  [${task.key}] ${check.pass ? "ok  " : "FAIL"} ${check.name}${check.detail ? ` (${check.detail})` : ""}`);
  }
  if (failed.length > 0 || parsed.error) failures += 1;
}
await wipeStore();

console.log(failures === 0 ? "\ngrader validation: ALL GREEN" : `\ngrader validation: ${failures} task(s) failing`);
process.exit(failures === 0 ? 0 : 1);
