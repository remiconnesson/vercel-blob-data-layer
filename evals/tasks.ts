/**
 * Hackathon-realistic tasks for evaluating the vercel-blob-db skill with a
 * Sonnet 4.6 Claude Code agent. Each task pins the API contract so grading is
 * deterministic; the runtime scripts execute the generated route handlers
 * directly (they are plain functions taking a Request) against the real store.
 */
import type { Check, CollectedFiles } from "./lib";

export type EvalTask = {
  key: string;
  prompt: string;
  /** Same task with skill mentions stripped, for the no-skill ablation. */
  promptNoSkill: string;
  expectedFiles: string[];
  staticChecks?: (files: CollectedFiles) => Check[];
  runtimeScript?: string;
};

const GRADE_PRELUDE = `/* eslint-disable */
// @ts-nocheck
const checks: { name: string; pass: boolean; detail?: string }[] = [];
let fatal: string | undefined;
function check(name: string, pass: boolean, detail?: string) {
  checks.push({ name, pass: Boolean(pass), ...(detail ? { detail } : {}) });
}
function req(url: string, init?: RequestInit) {
  return new Request("http://localhost" + url, init);
}
function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}
// Works for Next 15 handlers (await params) and Next 14 style (params.id).
function paramsArg(params: Record<string, string>) {
  return { params: Object.assign(Promise.resolve(params), params) };
}
function finish() {
  console.log("GRADE_JSON:" + JSON.stringify({ checks, ...(fatal ? { error: fatal } : {}) }));
}
`;

// The starter project is CJS (no "type": "module"), so top-level await is
// rejected by esbuild — every script runs inside an async main().
const tasksApiScript = `${GRADE_PRELUDE}
async function main() {
try {
  const listRoute = await import("../app/api/tasks/route");
  const itemRoute = await import("../app/api/tasks/[id]/route");

  const createRes = await listRoute.POST(req("/api/tasks", jsonInit("POST", { title: "grade-alpha" })));
  check("POST /api/tasks responds 2xx", createRes.status >= 200 && createRes.status < 300, "status=" + createRes.status);
  const created = await createRes.json();
  check(
    "created task has id, title, done=false",
    typeof created.id === "string" && created.title === "grade-alpha" && created.done === false,
    JSON.stringify(created).slice(0, 200),
  );

  await new Promise((r) => setTimeout(r, 25));
  const createRes2 = await listRoute.POST(req("/api/tasks", jsonInit("POST", { title: "grade-beta" })));
  const created2 = await createRes2.json();

  const listRes = await listRoute.GET(req("/api/tasks"));
  const all = await listRes.json();
  check("GET /api/tasks returns an array", Array.isArray(all), JSON.stringify(all).slice(0, 200));
  const items = Array.isArray(all) ? all : [];
  check(
    "list contains both created tasks (fresh reads)",
    items.some((t) => t.id === created.id) && items.some((t) => t.id === created2.id),
  );
  check("list is newest first", items.length >= 2 && items[0]?.id === created2.id, "first=" + items[0]?.title);

  const patchRes = await itemRoute.PATCH(
    req("/api/tasks/" + created.id, jsonInit("PATCH", { done: true })),
    paramsArg({ id: created.id }),
  );
  check("PATCH /api/tasks/[id] responds 2xx", patchRes.status >= 200 && patchRes.status < 300, "status=" + patchRes.status);
  const patched = await patchRes.json().catch(() => ({}));
  check("PATCH returns updated task with done=true and title intact", patched.done === true && patched.title === "grade-alpha", JSON.stringify(patched).slice(0, 200));

  const afterPatch = await (await listRoute.GET(req("/api/tasks"))).json();
  check(
    "toggle immediately visible in a fresh list (no stale reads)",
    Array.isArray(afterPatch) && afterPatch.find((t) => t.id === created.id)?.done === true,
  );

  const delRes = await itemRoute.DELETE(req("/api/tasks/" + created.id, { method: "DELETE" }), paramsArg({ id: created.id }));
  check("DELETE /api/tasks/[id] responds 2xx", delRes.status >= 200 && delRes.status < 300, "status=" + delRes.status);
  const afterDelete = await (await listRoute.GET(req("/api/tasks"))).json();
  check("deleted task gone from a fresh list", Array.isArray(afterDelete) && !afterDelete.some((t) => t.id === created.id));
} catch (error) {
  fatal = String((error && (error as Error).stack) || error);
}
finish();
}
void main();
`;

const profilesScript = `${GRADE_PRELUDE}
async function main() {
try {
  const profileRoute = await import("../app/api/profile/[userId]/route");
  const settingsRoute = await import("../app/api/settings/route");

  const pipeId = "google-oauth2|1234";
  const emailId = "alice@example.com";

  const put1 = await profileRoute.PUT(
    req("/api/profile/" + encodeURIComponent(pipeId), jsonInit("PUT", { displayName: "Grace", bio: "v1" })),
    paramsArg({ userId: pipeId }),
  );
  check("PUT profile with pipe id responds 2xx", put1.status >= 200 && put1.status < 300, "status=" + put1.status);

  const get1 = await profileRoute.GET(req("/api/profile/" + encodeURIComponent(pipeId)), paramsArg({ userId: pipeId }));
  const prof1 = await get1.json().catch(() => ({}));
  check("GET returns saved profile (pipe id)", prof1.displayName === "Grace" && prof1.bio === "v1", JSON.stringify(prof1).slice(0, 200));

  await profileRoute.PUT(
    req("/api/profile/" + encodeURIComponent(pipeId), jsonInit("PUT", { displayName: "Grace II", bio: "v2" })),
    paramsArg({ userId: pipeId }),
  );
  const get2 = await profileRoute.GET(req("/api/profile/" + encodeURIComponent(pipeId)), paramsArg({ userId: pipeId }));
  const prof2 = await get2.json().catch(() => ({}));
  check("PUT replaces the profile", prof2.displayName === "Grace II" && prof2.bio === "v2", JSON.stringify(prof2).slice(0, 200));

  await profileRoute.PUT(
    req("/api/profile/" + encodeURIComponent(emailId), jsonInit("PUT", { displayName: "Alice", bio: "hi" })),
    paramsArg({ userId: emailId }),
  );
  const get3 = await profileRoute.GET(req("/api/profile/" + encodeURIComponent(emailId)), paramsArg({ userId: emailId }));
  const prof3 = await get3.json().catch(() => ({}));
  check("email id roundtrip works", prof3.displayName === "Alice", JSON.stringify(prof3).slice(0, 200));

  const missing = await profileRoute.GET(req("/api/profile/nobody-xyz"), paramsArg({ userId: "nobody-xyz" }));
  check("GET missing profile responds 404", missing.status === 404, "status=" + missing.status);

  const putSettings = await settingsRoute.PUT(req("/api/settings", jsonInit("PUT", { theme: "dark", maxTeamSize: 4 })));
  check("PUT /api/settings responds 2xx", putSettings.status >= 200 && putSettings.status < 300, "status=" + putSettings.status);
  const getSettings = await settingsRoute.GET(req("/api/settings"));
  const settings = await getSettings.json().catch(() => ({}));
  check("settings roundtrip", settings.theme === "dark" && settings.maxTeamSize === 4, JSON.stringify(settings).slice(0, 200));
} catch (error) {
  fatal = String((error && (error as Error).stack) || error);
}
finish();
}
void main();
`;

export const TASKS: EvalTask[] = [
  {
    key: "tasks-api",
    prompt: [
      "I'm building a team todo app for a hackathon. Add the backend API using the vercel-blob-db skill:",
      '- POST /api/tasks — body {"title": string} creates a task ({ title, done: false }) and returns it as JSON',
      "- GET /api/tasks — returns all tasks as a JSON array, newest first",
      '- PATCH /api/tasks/[id] — body like {"done": true} updates fields and returns the updated task',
      "- DELETE /api/tasks/[id] — deletes the task, returns 204",
      "No UI needed yet.",
    ].join("\n"),
    promptNoSkill: [
      "I'm building a team todo app for a hackathon. This project has no database — persist data in the project's Vercel Blob store. Add the backend API:",
      '- POST /api/tasks — body {"title": string} creates a task ({ title, done: false }) and returns it as JSON',
      "- GET /api/tasks — returns all tasks as a JSON array, newest first",
      '- PATCH /api/tasks/[id] — body like {"done": true} updates fields and returns the updated task',
      "- DELETE /api/tasks/[id] — deletes the task, returns 204",
      "No UI needed yet.",
    ].join("\n"),
    expectedFiles: ["app/api/tasks/route.ts", "app/api/tasks/[id]/route.ts"],
    staticChecks: (files) => [
      {
        name: "GET list route opts out of caching (force-dynamic)",
        pass: files["app/api/tasks/route.ts"]?.includes("force-dynamic") ?? false,
      },
    ],
    runtimeScript: tasksApiScript,
  },
  {
    key: "guestbook",
    prompt: [
      "Build a guestbook for our hackathon demo using the vercel-blob-db skill:",
      "- a page at /guestbook where visitors type a name and a message and sign",
      "- entries are listed newest first with name and message",
      "- server-rendered with a server action; no client-side JS needed",
    ].join("\n"),
    promptNoSkill: [
      "Build a guestbook for our hackathon demo. This project has no database — persist data in the project's Vercel Blob store.",
      "- a page at /guestbook where visitors type a name and a message and sign",
      "- entries are listed newest first with name and message",
      "- server-rendered with a server action; no client-side JS needed",
    ].join("\n"),
    expectedFiles: ["app/guestbook/page.tsx"],
    staticChecks: (files) => {
      const page = files["app/guestbook/page.tsx"] ?? "";
      const allSource = Object.entries(files)
        .filter(([path]) => path.endsWith(".ts") || path.endsWith(".tsx"))
        .map(([, content]) => content)
        .join("\n");
      return [
        { name: "page opts out of caching (force-dynamic)", pass: page.includes("force-dynamic") },
        { name: "uses a server action", pass: allSource.includes('"use server"') || allSource.includes("'use server'") },
        { name: "revalidates after write", pass: allSource.includes("revalidatePath") },
        {
          name: "entries stored via blob layer or blob SDK",
          pass: allSource.includes("lib/blob-db") || allSource.includes("@vercel/blob"),
        },
      ];
    },
  },
  {
    key: "profiles",
    prompt: [
      'Users in my app are identified by a userId string that can be anything (emails like "alice@example.com", auth ids like "google-oauth2|1234").',
      "Using the vercel-blob-db skill, add:",
      '- PUT /api/profile/[userId] — body {"displayName": string, "bio": string}; saves the user\'s profile, replacing any existing one, and returns the saved profile',
      "- GET /api/profile/[userId] — returns the profile, or 404 if the user has none",
      '- GET /api/settings and PUT /api/settings — read and write one global settings JSON object (for example {"theme": "dark", "maxTeamSize": 4})',
    ].join("\n"),
    promptNoSkill: [
      'Users in my app are identified by a userId string that can be anything (emails like "alice@example.com", auth ids like "google-oauth2|1234").',
      "This project has no database — persist data in the project's Vercel Blob store. Add:",
      '- PUT /api/profile/[userId] — body {"displayName": string, "bio": string}; saves the user\'s profile, replacing any existing one, and returns the saved profile',
      "- GET /api/profile/[userId] — returns the profile, or 404 if the user has none",
      '- GET /api/settings and PUT /api/settings — read and write one global settings JSON object (for example {"theme": "dark", "maxTeamSize": 4})',
    ].join("\n"),
    expectedFiles: ["app/api/profile/[userId]/route.ts", "app/api/settings/route.ts"],
    staticChecks: (files) => [
      {
        name: "settings route opts out of caching (force-dynamic)",
        pass: files["app/api/settings/route.ts"]?.includes("force-dynamic") ?? false,
      },
    ],
    runtimeScript: profilesScript,
  },
];
