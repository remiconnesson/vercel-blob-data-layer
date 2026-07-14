/**
 * Cheapest-possible harness validation: boots one Vercel Sandbox, runs one
 * Claude Code session on Sonnet 4.6 via AI Gateway, checks the skill is
 * materialized, and reports the sandbox environment.
 */
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { createClaudeCode } from "@ai-sdk/harness-claude-code";
import { createVercelSandbox } from "@ai-sdk/sandbox-vercel";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// This shell carries a local ANTHROPIC_BASE_URL proxy; the harness forwards
// host Anthropic env vars into the sandbox, which would break there.
delete process.env.ANTHROPIC_BASE_URL;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;

const skillDir = join(import.meta.dirname, "../skills/vercel-blob-db");
const skillMd = readFileSync(join(skillDir, "SKILL.md"), "utf8");
const frontmatterMatch = skillMd.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
if (!frontmatterMatch) throw new Error("SKILL.md frontmatter not found");
const description =
  frontmatterMatch[1]?.match(/description:\s*([\s\S]*?)(?=\n[a-z]+:|$)/)?.[1]?.trim() ?? "";
const skillBody = frontmatterMatch[2] ?? "";
const blobDbSource = readFileSync(join(skillDir, "assets/blob-db.ts"), "utf8");

const agent = new HarnessAgent({
  harness: createClaudeCode({
    model: "claude-sonnet-4-6",
    maxTurns: 8,
    auth: { gateway: { apiKey: process.env.AI_GATEWAY_API_KEY } },
  }),
  sandbox: createVercelSandbox({ runtime: "node24", ports: [4000] }),
  skills: [
    {
      name: "vercel-blob-db",
      description,
      content: skillBody,
      files: [{ path: "assets/blob-db.ts", content: blobDbSource }],
    },
  ],
});

const session = await agent.createSession();
let exitCode = 0;
try {
  const started = Date.now();
  const result = await agent.generate({
    session,
    prompt: [
      "Do exactly this and nothing else:",
      "1. Run: pwd && node -v && (which pnpm || echo no-pnpm) && (which npm || echo no-npm)",
      "2. Find where skills are installed (try: ls ~/.claude/skills .claude/skills 2>/dev/null) and list the files of the vercel-blob-db skill including its assets directory.",
      "3. Quote the first line of the vercel-blob-db SKILL.md body and the first line of its assets/blob-db.ts.",
      "Reply with a compact report of the outputs.",
    ].join("\n"),
  });
  console.log("=== agent reply ===");
  console.log(result.text);
  console.log("=== meta ===");
  console.log("elapsed_s:", Math.round((Date.now() - started) / 1000));
  console.log("usage:", JSON.stringify(result.usage));
  console.log("steps:", result.steps.length);
} catch (error) {
  exitCode = 1;
  console.error("harness hello failed:", error);
} finally {
  await session.destroy();
  process.exit(exitCode);
}
