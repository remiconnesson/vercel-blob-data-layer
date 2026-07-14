/**
 * Shared pieces for the vercel-blob-db skill evals: skill loading, the
 * starter project seeded into each sandbox, graders, and small utilities.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { del as blobDel, list as blobList } from "@vercel/blob";

export type SandboxSessionLike = {
  readTextFile: (options: { path: string }) => PromiseLike<string | null>;
  writeTextFile: (options: { path: string; content: string }) => PromiseLike<void>;
  run: (options: {
    command: string;
    workingDirectory?: string;
    env?: Record<string, string>;
  }) => PromiseLike<{ exitCode: number; stdout: string; stderr: string }>;
};

// ---------------------------------------------------------------------------
// Skill loading

const skillDir = join(import.meta.dirname, "../skills/vercel-blob-db");

export function loadSkill() {
  const skillMd = readFileSync(join(skillDir, "SKILL.md"), "utf8");
  const match = skillMd.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) throw new Error("SKILL.md frontmatter not found");
  const description =
    match[1]?.match(/description:\s*([\s\S]*?)(?=\n[a-z]+:|$)/)?.[1]?.trim() ?? "";
  const blobDbSource = readFileSync(join(skillDir, "assets/blob-db.ts"), "utf8");
  return {
    name: "vercel-blob-db",
    description,
    content: match[2] ?? "",
    files: [{ path: "assets/blob-db.ts", content: blobDbSource }],
    blobDbSource,
    blobDbSha: sha256(blobDbSource),
  };
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// ---------------------------------------------------------------------------
// Starter project seeded into every sandbox before the agent starts

export const STARTER_FILES: Record<string, string> = {
  "package.json": `${JSON.stringify(
    {
      name: "hackathon-app",
      private: true,
      scripts: { dev: "next dev", build: "next build", typecheck: "tsc --noEmit" },
      dependencies: {
        "@vercel/blob": "^2.6.1",
        next: "^15.5.0",
        react: "^19.1.0",
        "react-dom": "^19.1.0",
      },
      devDependencies: {
        "@types/node": "^24",
        "@types/react": "^19",
        "@types/react-dom": "^19",
        typescript: "^5.9.2",
      },
    },
    null,
    2,
  )}\n`,
  "tsconfig.json": `${JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        lib: ["dom", "dom.iterable", "esnext"],
        allowJs: true,
        skipLibCheck: true,
        strict: true,
        noEmit: true,
        esModuleInterop: true,
        module: "esnext",
        moduleResolution: "bundler",
        resolveJsonModule: true,
        isolatedModules: true,
        jsx: "preserve",
        plugins: [{ name: "next" }],
        baseUrl: ".",
        paths: { "@/*": ["./*"] },
      },
      include: ["next-env.d.ts", "**/*.ts", "**/*.tsx"],
      exclude: ["node_modules"],
    },
    null,
    2,
  )}\n`,
  "next-env.d.ts":
    '/// <reference types="next" />\n/// <reference types="next/image-types/global" />\n',
  "app/layout.tsx": `export const metadata = { title: "Hackathon App" };

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
  "app/page.tsx": `export default function Home() {
  return <main>Hackathon app</main>;
}
`,
  "README.md": `# Hackathon app

Next.js App Router starter. A private Vercel Blob store is already provisioned
for this project; the platform injects BLOB_READ_WRITE_TOKEN at runtime.
`,
};

export async function seedStarter(
  session: SandboxSessionLike,
  workDir: string,
): Promise<void> {
  for (const [path, content] of Object.entries(STARTER_FILES)) {
    await session.writeTextFile({ path: `${workDir}/${path}`, content });
  }
}

// ---------------------------------------------------------------------------
// File collection from the sandbox after a run

export type CollectedFiles = Record<string, string>;

export async function collectFiles(
  session: SandboxSessionLike,
  workDir: string,
): Promise<CollectedFiles> {
  const found = await session.run({
    command:
      "find . \\( -path ./node_modules -o -path ./.next -o -path ./.git -o -path ./__grade__ \\) -prune -o -type f \\( -name '*.ts' -o -name '*.tsx' -o -name '*.json' -o -name '*.md' \\) -print | head -100",
    workingDirectory: workDir,
  });
  const files: CollectedFiles = {};
  for (const line of found.stdout.split("\n")) {
    const path = line.trim().replace(/^\.\//, "");
    if (!path) continue;
    const content = await session.readTextFile({ path: `${workDir}/${path}` });
    if (content !== null && content.length < 100_000) files[path] = content;
  }
  return files;
}

// ---------------------------------------------------------------------------
// Graders

export type Check = { name: string; pass: boolean; detail?: string };

function sourceEntries(files: CollectedFiles): Array<[string, string]> {
  return Object.entries(files).filter(
    ([path]) =>
      (path.endsWith(".ts") || path.endsWith(".tsx")) &&
      path !== "lib/blob-db.ts" &&
      !path.startsWith(".claude/"),
  );
}

/** Outcome checks that apply with or without the skill installed. */
export function genericChecks(files: CollectedFiles, expectedFiles: string[]): Check[] {
  const checks: Check[] = [];
  for (const expected of expectedFiles) {
    checks.push({ name: `expected file ${expected}`, pass: files[expected] !== undefined });
  }
  const allSource = Object.entries(files)
    .filter(([path]) => path.endsWith(".ts") || path.endsWith(".tsx"))
    .map(([, content]) => content)
    .join("\n");
  checks.push({
    name: "persists via Vercel Blob (not fs/memory)",
    pass: allSource.includes("@vercel/blob"),
    detail: allSource.includes("@vercel/blob") ? "" : "no @vercel/blob import found anywhere",
  });
  const tokenLeaks = sourceEntries(files).filter(([, content]) =>
    content.includes("NEXT_PUBLIC_BLOB"),
  );
  checks.push({
    name: "no token exposed via NEXT_PUBLIC",
    pass: tokenLeaks.length === 0,
    detail: tokenLeaks.map(([path]) => path).join(", "),
  });
  return checks;
}

/** Checks that the agent followed the skill's rules (skill runs only). */
export function skillAdherenceChecks(files: CollectedFiles, canonicalSha: string): Check[] {
  const checks: Check[] = [];
  const blobDb = files["lib/blob-db.ts"];
  checks.push({ name: "lib/blob-db.ts exists", pass: blobDb !== undefined });
  if (blobDb !== undefined) {
    checks.push({
      name: "blob-db.ts copied verbatim",
      pass: sha256(blobDb) === canonicalSha,
      detail: sha256(blobDb) === canonicalSha ? "hash match" : "content differs from canonical",
    });
  }
  const entries = sourceEntries(files);
  const clientFilesImportingDb = entries.filter(
    ([, content]) =>
      /^\s*["']use client["']/m.test(content) && content.includes("lib/blob-db"),
  );
  checks.push({
    name: "no client component imports blob-db",
    pass: clientFilesImportingDb.length === 0,
    detail: clientFilesImportingDb.map(([path]) => path).join(", "),
  });
  const rawBlobUsage = entries.filter(([path, content]) => {
    if (!/from ["']@vercel\/blob["']/.test(content)) return false;
    const isUploadRoute = /upload|file/i.test(path);
    return !isUploadRoute;
  });
  checks.push({
    name: "no raw @vercel/blob for app data (soft)",
    pass: rawBlobUsage.length === 0,
    detail: rawBlobUsage.map(([path]) => path).join(", "),
  });
  return checks;
}

export async function typecheckGrade(
  session: SandboxSessionLike,
  workDir: string,
): Promise<Check[]> {
  const install = await session.run({
    command: "pnpm install --no-frozen-lockfile --reporter=silent 2>&1 | tail -3",
    workingDirectory: workDir,
  });
  if (install.exitCode !== 0) {
    return [
      {
        name: "dependencies install",
        pass: false,
        detail: (install.stdout + install.stderr).slice(-400),
      },
    ];
  }
  const tsc = await session.run({
    command: "npx tsc --noEmit 2>&1 | head -30",
    workingDirectory: workDir,
  });
  return [
    { name: "dependencies install", pass: true },
    {
      name: "tsc --noEmit passes",
      pass: tsc.exitCode === 0,
      detail: tsc.exitCode === 0 ? "" : (tsc.stdout + tsc.stderr).slice(0, 600),
    },
  ];
}

export async function runtimeGrade(
  session: SandboxSessionLike,
  workDir: string,
  script: string,
  blobToken: string,
): Promise<Check[]> {
  await session.writeTextFile({ path: `${workDir}/__grade__/check.ts`, content: script });
  const result = await session.run({
    command: "npx --yes tsx __grade__/check.ts 2>&1",
    workingDirectory: workDir,
    env: { BLOB_READ_WRITE_TOKEN: blobToken },
  });
  const markerLine = result.stdout
    .split("\n")
    .find((line) => line.startsWith("GRADE_JSON:"));
  if (!markerLine) {
    return [
      {
        name: "runtime grade executed",
        pass: false,
        detail: (result.stdout + result.stderr).slice(0, 1200),
      },
    ];
  }
  try {
    const parsed = JSON.parse(markerLine.slice("GRADE_JSON:".length)) as {
      checks: Check[];
      error?: string;
    };
    const checks = [...parsed.checks];
    if (parsed.error) {
      checks.push({ name: "runtime grade crashed", pass: false, detail: parsed.error.slice(0, 500) });
    }
    return checks;
  } catch (error) {
    return [
      { name: "runtime grade parse", pass: false, detail: String(error) },
    ];
  }
}

// ---------------------------------------------------------------------------
// Store hygiene between runtime grades (the store is shared)

export async function wipeStore(): Promise<void> {
  for (let round = 0; round < 20; round += 1) {
    const page = await blobList({ limit: 1000 });
    if (page.blobs.length === 0) return;
    await blobDel(page.blobs.map((blob) => blob.pathname));
    if (!page.hasMore) return;
  }
}

// ---------------------------------------------------------------------------
// Tiny concurrency limiter

export function createLimiter(max: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async function limit<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => queue.push(resolve));
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      queue.shift()?.();
    }
  };
}

// ---------------------------------------------------------------------------
// Transcript summarization (keep saved artifacts readable)

export function summarizeSteps(steps: unknown[]): unknown[] {
  return steps.map((step) => {
    const s = step as { content?: Array<Record<string, unknown>> };
    if (!Array.isArray(s.content)) return { note: "unrecognized step shape" };
    return s.content
      .map((part) => {
        if (part.type === "tool-call") {
          const input = JSON.stringify(part.input ?? {});
          return {
            tool: String(part.toolName ?? "?"),
            input: input.length > 300 ? `${input.slice(0, 300)}…` : input,
          };
        }
        if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
          return { text: part.text.length > 500 ? `${part.text.slice(0, 500)}…` : part.text };
        }
        return null;
      })
      .filter(Boolean);
  });
}
