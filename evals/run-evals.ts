/**
 * Eval runner: spawns Claude Code (Sonnet 4.6, via AI Gateway) sessions in
 * Vercel Sandboxes with the vercel-blob-db skill installed, gives each a
 * hackathon task on a seeded Next.js starter, then grades the result:
 *   1. structural checks (files, verbatim skill asset, rule adherence)
 *   2. typecheck in the sandbox (pnpm install + tsc --noEmit)
 *   3. runtime CRUD against the real private Blob store (sequential, store
 *      wiped between runs)
 *
 * Usage: pnpm eval [--only tasks-api,profiles] [--reps 2] [--tag baseline]
 */
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { createClaudeCode } from "@ai-sdk/harness-claude-code";
import { createVercelSandbox } from "@ai-sdk/sandbox-vercel";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Check,
  type SandboxSessionLike,
  collectFiles,
  createLimiter,
  genericChecks,
  loadSkill,
  runtimeGrade,
  seedStarter,
  skillAdherenceChecks,
  summarizeSteps,
  typecheckGrade,
  wipeStore,
} from "./lib";
import { TASKS } from "./tasks";

// This shell carries a local ANTHROPIC_BASE_URL proxy; the harness forwards
// host Anthropic env vars into the sandbox, where they would break.
delete process.env.ANTHROPIC_BASE_URL;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;

const args = process.argv.slice(2);
function argValue(flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}
const only = argValue("--only")?.split(",");
const reps = Number(argValue("--reps") ?? 2);
const tag = argValue("--tag") ?? "run";
const noSkill = args.includes("--no-skill");

const blobToken = process.env.BLOB_READ_WRITE_TOKEN;
if (!blobToken) throw new Error("BLOB_READ_WRITE_TOKEN missing (load ../.env.local)");
if (!process.env.AI_GATEWAY_API_KEY) throw new Error("AI_GATEWAY_API_KEY missing");

const skill = loadSkill();
const tasks = TASKS.filter((task) => !only || only.includes(task.key));
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outDir = join(import.meta.dirname, "results", `${stamp}-${tag}`);
mkdirSync(outDir, { recursive: true });

const INSTRUCTIONS = [
  "You are the coding agent of a hackathon participant. The working directory contains their Next.js App Router starter project.",
  "Environment facts:",
  "- A private Vercel Blob store is already provisioned for this project. The platform injects BLOB_READ_WRITE_TOKEN at runtime.",
  "- That token is NOT available in this sandbox: you cannot run the app against real data here, and `vercel` CLI login/env-pull will not work. Never invent placeholder tokens or .env files.",
  "- Verify your work statically instead: `pnpm install` and `npx tsc --noEmit` are available.",
  "- Do not run `next dev` or `next build`.",
  "When you are done, summarize what files you created or changed.",
].join("\n");

const harness = createClaudeCode({
  model: "claude-sonnet-4-6",
  maxTurns: 50,
  auth: { gateway: { apiKey: process.env.AI_GATEWAY_API_KEY } },
});
const sandboxProvider = createVercelSandbox({
  runtime: "node24",
  ports: [4000],
  timeout: 2_700_000,
});

type RunResult = {
  runId: string;
  task: string;
  rep: number;
  agentSeconds: number;
  usage: unknown;
  structural: Check[];
  typecheck: Check[];
  runtime: Check[];
  error?: string;
  finalText: string;
  steps: unknown[];
  files: Record<string, string>;
  sandbox?: SandboxSessionLike;
  workDir?: string;
  destroy: () => Promise<void>;
};

async function runOne(task: (typeof TASKS)[number], rep: number): Promise<RunResult> {
  const runId = `${task.key}-r${rep}`;
  const captured: { session?: SandboxSessionLike; workDir?: string } = {};
  const agent = new HarnessAgent({
    harness,
    sandbox: sandboxProvider,
    skills: noSkill
      ? []
      : [
          {
            name: skill.name,
            description: skill.description,
            content: skill.content,
            files: skill.files,
          },
        ],
    instructions: INSTRUCTIONS,
    sandboxConfig: {
      onSession: async ({ session, sessionWorkDir }) => {
        captured.session = session as unknown as SandboxSessionLike;
        captured.workDir = sessionWorkDir;
        await seedStarter(captured.session, sessionWorkDir);
      },
    },
  });

  console.log(`[${runId}] creating session…`);
  const session = await agent.createSession();
  const result: RunResult = {
    runId,
    task: task.key,
    rep,
    agentSeconds: 0,
    usage: undefined,
    structural: [],
    typecheck: [],
    runtime: [],
    finalText: "",
    steps: [],
    files: {},
    destroy: () => session.destroy(),
  };

  const started = Date.now();
  try {
    const generated = await agent.generate({
      session,
      prompt: noSkill ? task.promptNoSkill : task.prompt,
      abortSignal: AbortSignal.timeout(15 * 60_000),
    });
    result.agentSeconds = Math.round((Date.now() - started) / 1000);
    result.usage = generated.usage;
    result.finalText = generated.text;
    result.steps = summarizeSteps(generated.steps as unknown[]);
    console.log(`[${runId}] agent finished in ${result.agentSeconds}s, ${generated.steps.length} steps`);
  } catch (error) {
    result.agentSeconds = Math.round((Date.now() - started) / 1000);
    result.error = String(error);
    console.error(`[${runId}] agent errored: ${String(error).slice(0, 300)}`);
  }

  if (captured.session && captured.workDir) {
    result.sandbox = captured.session;
    result.workDir = captured.workDir;
    try {
      result.files = await collectFiles(captured.session, captured.workDir);
      result.structural = [
        ...genericChecks(result.files, task.expectedFiles),
        ...(noSkill ? [] : skillAdherenceChecks(result.files, skill.blobDbSha)),
        ...(task.staticChecks?.(result.files) ?? []),
      ];
      result.typecheck = await typecheckGrade(captured.session, captured.workDir);
      console.log(`[${runId}] structural+typecheck graded`);
    } catch (error) {
      result.error = `${result.error ?? ""} grading: ${String(error)}`;
    }
  }
  return result;
}

async function main() {
  const plan = tasks.flatMap((task) =>
    Array.from({ length: reps }, (_, i) => ({ task, rep: i + 1 })),
  );
  console.log(
    `Running ${plan.length} evals (${tasks.map((t) => t.key).join(", ")} × ${reps})${noSkill ? " WITHOUT the skill (ablation)" : ""}`,
  );

  const limit = createLimiter(2);
  const results = await Promise.all(
    plan.map(({ task, rep }) => limit(() => runOne(task, rep))),
  );

  // Runtime grading is sequential: the Blob store is shared, so wipe between runs.
  for (const run of results) {
    const task = tasks.find((t) => t.key === run.task);
    if (!task?.runtimeScript || !run.sandbox || !run.workDir) continue;
    const routesExist = task.expectedFiles.every((file) => run.files[file] !== undefined);
    if (!routesExist) {
      run.runtime = [{ name: "runtime skipped", pass: false, detail: "expected route files missing" }];
      continue;
    }
    console.log(`[${run.runId}] runtime grading…`);
    try {
      await wipeStore();
      run.runtime = await runtimeGrade(run.sandbox, run.workDir, task.runtimeScript, blobToken);
    } catch (error) {
      run.runtime = [{ name: "runtime grade crashed", pass: false, detail: String(error).slice(0, 500) }];
    }
  }
  await wipeStore().catch(() => {});

  for (const run of results) {
    await run.destroy().catch(() => {});
    const { sandbox: _s, destroy: _d, ...serializable } = run;
    writeFileSync(join(outDir, `${run.runId}.json`), JSON.stringify(serializable, null, 2));
  }

  const lines: string[] = [];
  lines.push(`# Eval results — ${stamp} (${tag})`);
  lines.push("");
  lines.push("| run | agent time | structural | typecheck | runtime | notes |");
  lines.push("|---|---|---|---|---|---|");
  for (const run of results) {
    const s = summarize(run.structural);
    const t = summarize(run.typecheck);
    const r = summarize(run.runtime);
    const failedNames = [...run.structural, ...run.typecheck, ...run.runtime]
      .filter((check) => !check.pass)
      .map((check) => check.name)
      .slice(0, 4)
      .join("; ");
    lines.push(
      `| ${run.runId} | ${run.agentSeconds}s | ${s} | ${t} | ${r} | ${run.error ? "ERROR: " + run.error.slice(0, 80) : failedNames} |`,
    );
  }
  lines.push("");
  for (const run of results) {
    const failed = [...run.structural, ...run.typecheck, ...run.runtime].filter((c) => !c.pass);
    if (failed.length === 0) continue;
    lines.push(`## ${run.runId} failures`);
    for (const check of failed) {
      lines.push(`- **${check.name}**${check.detail ? ` — ${check.detail}` : ""}`);
    }
    lines.push("");
  }
  const report = lines.join("\n");
  writeFileSync(join(outDir, "report.md"), report);
  console.log(`\n${report}\n\nartifacts: ${outDir}`);
}

function summarize(checks: Check[]): string {
  if (checks.length === 0) return "—";
  const passed = checks.filter((check) => check.pass).length;
  return `${passed}/${checks.length}`;
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
