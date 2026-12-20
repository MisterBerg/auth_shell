/**
 * agent-verify.ts
 *
 * The mechanical "is this job really done?" check for the agent worker (AGENT_WORKER_PLAN.md).
 * It runs in two ways:
 *
 *   As a Claude Code Stop hook (--hook): runs whenever the implementing agent tries to finish.
 *   If anything fails it blocks the stop and hands the report back, so the agent keeps working.
 *
 *   As a command (default): prints the report and exits 1 on failure. The worker uses this for
 *   its own checks.
 *
 * Checks, against the branch's changes since it left origin/main (committed + uncommitted):
 *   1. .agent-job/progress.md exists, and every item under "## Requirements" and "## Wiring" is
 *      checked off with evidence ("- [x] what — how it was done").
 *   2. Every changed workspace and everything that depends on it builds (tsc + vite).
 *   3. Every module that will be published passes the bundle smoke test (scripts/agent-worker/smoke.ts).
 *
 * The worker always runs THIS copy (from its own checkout), never the job clone's copy, so the
 * agent can't loosen the checks by editing them.
 *
 * Usage:
 *   npx tsx scripts/agent-verify.ts --repo <path> [--base origin/main]
 *   (hook) node <tsx cli> scripts/agent-verify.ts --hook --repo <path>
 */

import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { readWorkspaces, planForChangedFiles, type ChangePlan } from "./agent-worker/workspaces.ts";
import { smokeTestBundles } from "./agent-worker/smoke.ts";
import { ensureDir, ensureRollupNativePackage, NPM, run, STATE_DIR, tail } from "./agent-worker/util.ts";

export const PROGRESS_FILE = ".agent-job/progress.md";

// In hook mode, after this many consecutive blocked stops in one session the hook lets the agent
// stop anyway; the worker then sees the failing checks and runs a review round. It only exists so
// a hopeless situation can't loop forever inside one session.
const MAX_CONSECUTIVE_HOOK_BLOCKS = 20;

// Shell-core is the runtime itself (its default export needs shell props), so it's covered by
// its build, not by the module smoke test.
const NOT_SMOKE_TESTED = new Set(["module-shell-core"]);

export type VerifyReport = {
  ok: boolean;
  plan: ChangePlan;
  changedFiles: string[];
  problems: string[];
  notes: string[];
};

async function git(repo: string, args: string[]): Promise<string> {
  const result = await run("git", args, { cwd: repo });
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout;
}

export async function changedFilesSinceBase(repo: string, base = "origin/main"): Promise<string[]> {
  const mergeBase = (await git(repo, ["merge-base", "HEAD", base])).trim();
  const tracked = (await git(repo, ["diff", "--name-only", mergeBase])).split("\n");
  const untracked = (await git(repo, ["ls-files", "--others", "--exclude-standard"])).split("\n");
  return [...new Set([...tracked, ...untracked].map((f) => f.trim()).filter(Boolean))]
    .filter((f) => !f.startsWith(".agent-job/"));
}

type ChecklistItem = { checked: boolean; text: string; evidence: string };

function checklistSection(markdown: string, heading: string): ChecklistItem[] | null {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading.toLowerCase()}`);
  if (start < 0) return null;
  const items: ChecklistItem[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const match = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (!match) continue;
    const body = match[2]!.trim();
    const sep = /\s(?:—|--)\s/.exec(body);
    items.push({
      checked: match[1] !== " ",
      text: sep ? body.slice(0, sep.index).trim() : body,
      evidence: sep ? body.slice(sep.index + sep[0].length).trim() : "",
    });
  }
  return items;
}

export function checkProgressFile(repo: string): string[] {
  const path = join(repo, PROGRESS_FILE);
  if (!existsSync(path)) return [`${PROGRESS_FILE} is missing. Create it in the format the worker instructions describe.`];
  const markdown = readFileSync(path, "utf-8");
  const problems: string[] = [];
  for (const heading of ["Requirements", "Wiring"]) {
    const items = checklistSection(markdown, heading);
    if (items === null) {
      problems.push(`${PROGRESS_FILE} has no "## ${heading}" section.`);
      continue;
    }
    if (heading === "Requirements" && items.length === 0) {
      problems.push(`"## Requirements" in ${PROGRESS_FILE} lists no checklist items. List every requirement from the request.`);
    }
    for (const item of items) {
      if (!item.checked) problems.push(`Not done (${heading}): ${item.text}`);
      else if (item.evidence.length < 3) problems.push(`No evidence (${heading}): "${item.text}". Write "- [x] requirement — how and where it was done".`);
    }
  }
  return problems;
}

export async function verify(repo: string, base = "origin/main"): Promise<VerifyReport> {
  const problems: string[] = [];
  const notes: string[] = [];

  problems.push(...checkProgressFile(repo));

  const changedFiles = await changedFilesSinceBase(repo, base);
  const workspaces = readWorkspaces(repo);
  const plan = planForChangedFiles(workspaces, changedFiles);
  if (changedFiles.length === 0) problems.push(`No changes since ${base}. Nothing has been implemented yet.`);

  if (plan.build.length) {
    if (!existsSync(join(repo, "node_modules"))) {
      problems.push("node_modules is missing; run `npm install` at the repo root.");
    } else {
      ensureRollupNativePackage(repo);
      for (const ws of plan.build) {
        const result = await run(NPM, ["run", "build", `--workspace=${ws.dir}`], { cwd: repo });
        if (result.code === 0) notes.push(`build ok: ${ws.dir}`);
        else problems.push(`Build failed: ${ws.dir}\n${tail((result.stdout + "\n" + result.stderr).trim(), 3000)}`);
      }
    }
  }

  const buildFailed = problems.some((p) => p.startsWith("Build failed"));
  const smokeTargets = plan.publish.filter((ws) => !NOT_SMOKE_TESTED.has(ws.name));
  if (smokeTargets.length && !buildFailed) {
    try {
      for (const result of await smokeTestBundles(repo, smokeTargets)) {
        if (result.ok) notes.push(`smoke ok: ${result.workspace}${result.warnings.length ? ` (${result.warnings.length} warnings)` : ""}`);
        else problems.push(`Smoke test failed: ${result.workspace}\n${result.errors.map((e) => tail(e, 1500)).join("\n")}`);
      }
    } catch (err) {
      problems.push(`Smoke test could not run: ${(err as Error).message}`);
    }
  }

  return { ok: problems.length === 0, plan, changedFiles, problems, notes };
}

export function formatReport(report: VerifyReport): string {
  const lines = [report.ok ? "VERIFY PASSED" : "VERIFY FAILED"];
  lines.push(`Changed workspaces: ${report.plan.changed.map((w) => w.dir).join(", ") || "(none)"}`);
  lines.push(`Will publish: ${report.plan.publish.map((w) => w.name).join(", ") || "(nothing)"}${report.plan.deployShell ? " + shell deploy" : ""}`);
  if (report.problems.length) {
    lines.push("", "Problems to fix:");
    report.problems.forEach((p, i) => lines.push(`${i + 1}. ${p}`));
  }
  if (report.notes.length) lines.push("", ...report.notes);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs() {
  const args = process.argv.slice(2);
  const value = (name: string) => {
    const eq = args.find((a) => a.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  return {
    hook: args.includes("--hook"),
    repo: value("repo") ?? process.cwd(),
    base: value("base") ?? "origin/main",
  };
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
  });
}

async function runHook(repo: string, base: string): Promise<void> {
  let sessionId = "unknown";
  try {
    const input = JSON.parse(await readStdin()) as { session_id?: string };
    sessionId = input.session_id ?? sessionId;
  } catch { /* no input */ }

  const counterPath = join(ensureDir(join(STATE_DIR, "hook-blocks")), `${sessionId}.json`);
  const blocks = existsSync(counterPath) ? (JSON.parse(readFileSync(counterPath, "utf-8")) as { count: number }).count : 0;

  const report = await verify(repo, base);
  if (report.ok) {
    writeFileSync(counterPath, JSON.stringify({ count: 0 }));
    return; // allow the stop
  }
  if (blocks >= MAX_CONSECUTIVE_HOOK_BLOCKS) {
    process.stderr.write(`agent-verify: still failing after ${blocks} blocked stops; letting the session end so the worker can review.\n`);
    return;
  }
  writeFileSync(counterPath, JSON.stringify({ count: blocks + 1 }));
  process.stdout.write(JSON.stringify({
    decision: "block",
    reason:
      "The job isn't finished: the completion checks failed. Fix every problem below, keep " +
      `${PROGRESS_FILE} up to date, then try to finish again.\n\n` + formatReport(report),
  }));
}

async function main(): Promise<void> {
  const { hook, repo, base } = parseArgs();
  if (hook) {
    await runHook(repo, base);
    return;
  }
  const report = await verify(repo, base);
  console.log(formatReport(report));
  process.exit(report.ok ? 0 : 1);
}

const invokedDirectly = process.argv[1] && /agent-verify\.ts$/.test(process.argv[1]);
if (invokedDirectly) {
  main().catch((err) => {
    console.error("agent-verify failed:", err);
    process.exit(1);
  });
}
