/**
 * agent-worker — picks change requests off the SQS queue and has Claude Code finish them.
 * The design and every decision behind it are in AGENT_WORKER_PLAN.md.
 *
 * Usage:
 *   npm run agent:worker -- --pair <pairing URL>   first launch: save AWS access, then run
 *   npm run agent:worker                           later launches reuse the saved access
 *   options:
 *     --once            handle one job, then exit
 *     --skip-publish    do everything except publishing to production (for testing)
 *     --profile <name>  use this AWS profile instead of the paired one
 *
 * State lives in ~/.jeffspace-agent-worker (or $AGENT_WORKER_HOME): the worker's own repo clone,
 * per-job state for crash recovery, the latest push subscription, and worker.log.
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { spawn } from "child_process";
import { join } from "path";
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SQSClient,
  type Message,
} from "@aws-sdk/client-sqs";
import { changedFilesSinceBase, formatReport, PROGRESS_FILE, verify, type VerifyReport } from "../agent-verify.ts";
import { ClaudeAuthError, findClaude, runClaude } from "./claude.ts";
import { checkAwsAccess, pair, readPairing, type PairingInfo } from "./pairing.ts";
import { loadVapidKeys, notify, rememberSubscription } from "./push.ts";
import {
  ensureDir, ensureRollupNativePackage, IS_WINDOWS, log, NPM, run, runOrThrow, setLogFile, sleep,
  STATE_DIR, tail, tsxCli, WORKER_ROOT,
} from "./util.ts";
import { planForChangedFiles, readWorkspaces, workspaceForFile } from "./workspaces.ts";

const REGION = "us-east-2";
const QUEUE_NAME = "jeffspace-agent-jobs.fifo";
const MAX_REVIEW_ROUNDS = 5;
const MAX_JOB_ATTEMPTS = 3;
const FAILURE_BACKOFF_MS = 10 * 60 * 1000;
const AUTH_RETRY_MS = 30 * 60 * 1000;
const WARN_BEFORE_EXPIRY_MS = 2 * 24 * 60 * 60 * 1000;

const REPO_DIR = join(STATE_DIR, "repo");
const JOBS_DIR = join(STATE_DIR, "jobs");
const INSTRUCTIONS_FILE = join(WORKER_ROOT, "agent-worker-instructions.md");

type JobMessage = { request: string; pushSubscription?: unknown; submittedAt?: string };

type JobPlan = {
  action: "new" | "revise" | "drop";
  title: string;
  branch: string;
  base: string;          // branch name on origin, e.g. "main"
  prNumber?: number;
};

type JobState = {
  jobId: string;
  request: string;
  receivedAt: string;
  plan?: JobPlan;
  phase: "implementing" | "delivering";
  sessionId?: string;
  rounds: number;
  attempts: number;
  feedback?: string;
  verifyOk?: boolean;
  verifySummary?: string;
  reviewSummary?: string;
  remainingIssues?: string[];
};

const args = parseArgs();
const sqs = new SQSClient({ region: REGION });

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parseArgs() {
  const argv = process.argv.slice(2);
  const value = (name: string) => {
    const eq = argv.find((a) => a.startsWith(`--${name}=`));
    if (eq) return eq.slice(name.length + 3);
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    pairUrl: value("pair"),
    profile: value("profile"),
    once: argv.includes("--once"),
    skipPublish: argv.includes("--skip-publish"),
  };
}

// ---------------------------------------------------------------------------
// Job state (local files, for crash recovery only)
// ---------------------------------------------------------------------------

function statePath(jobId: string): string {
  return join(ensureDir(JOBS_DIR), `${jobId}.json`);
}

function loadState(jobId: string): JobState | undefined {
  const path = statePath(jobId);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as JobState) : undefined;
}

function saveState(state: JobState): void {
  writeFileSync(statePath(state.jobId), JSON.stringify(state, null, 2));
}

function archiveState(state: JobState, suffix: "done" | "failed"): void {
  const path = statePath(state.jobId);
  if (existsSync(path)) renameSync(path, path.replace(/\.json$/, `.${suffix}.json`));
}

// ---------------------------------------------------------------------------
// Queue
// ---------------------------------------------------------------------------

let queueUrl = "";

async function receive(waitSeconds = 20): Promise<Message | undefined> {
  const result = await sqs.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: waitSeconds }));
  return result.Messages?.[0];
}

async function makeVisible(message: Message): Promise<void> {
  await sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle!, VisibilityTimeout: 0 }));
}

/**
 * Deletes a finished job. SQS deletes with the handle from the latest receive, and in this FIFO
 * queue the unfinished job is always first in line, so receiving again returns it.
 */
async function deleteJobMessage(jobId: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const message = await receive(5);
    if (!message) {
      await sleep(2000);
      continue;
    }
    if (message.MessageId === jobId) {
      await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle! }));
      log(`Removed job ${jobId} from the queue.`);
      return;
    }
    await makeVisible(message);
    await sleep(1000);
  }
  log(`Warning: couldn't find job ${jobId} in the queue to delete it.`);
}

// ---------------------------------------------------------------------------
// Repo clone
// ---------------------------------------------------------------------------

async function git(gitArgs: string[]): Promise<string> {
  return (await runOrThrow("git", gitArgs, { cwd: REPO_DIR })).trim();
}

async function gitOk(gitArgs: string[]): Promise<boolean> {
  return (await run("git", gitArgs, { cwd: REPO_DIR })).code === 0;
}

async function gh(ghArgs: string[]): Promise<string> {
  return (await runOrThrow("gh", ghArgs, { cwd: REPO_DIR })).trim();
}

async function ensureRepo(): Promise<void> {
  if (existsSync(join(REPO_DIR, ".git"))) return;
  const url = process.env["AGENT_WORKER_REPO_URL"] ?? (await runOrThrow("git", ["remote", "get-url", "origin"], { cwd: WORKER_ROOT })).trim();
  log(`Cloning ${url} into ${REPO_DIR} (first run)...`);
  await runOrThrow("git", ["clone", url, REPO_DIR]);
}

/** Installs dependencies when package-lock.json changed since the last install. */
async function syncDependencies(): Promise<void> {
  const lockPath = join(REPO_DIR, "package-lock.json");
  const hash = createHash("sha256").update(existsSync(lockPath) ? readFileSync(lockPath) : "").digest("hex");
  const hashFile = join(STATE_DIR, "installed-lock-hash");
  const installed = existsSync(hashFile) ? readFileSync(hashFile, "utf-8").trim() : "";
  if (hash !== installed || !existsSync(join(REPO_DIR, "node_modules"))) {
    log("Installing dependencies in the worker's repo clone...");
    await runOrThrow(NPM, ["ci", "--no-audit", "--no-fund"], { cwd: REPO_DIR });
    writeFileSync(hashFile, hash);
  }
  ensureRollupNativePackage(REPO_DIR);
}

async function remoteBranchExists(branch: string): Promise<boolean> {
  return (await run("git", ["ls-remote", "--exit-code", "--heads", "origin", branch], { cwd: REPO_DIR })).code === 0;
}

async function checkoutJobBranch(state: JobState): Promise<void> {
  const plan = state.plan!;
  await git(["fetch", "origin", "--prune"]);
  const current = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current === plan.branch && state.sessionId) {
    log(`Resuming on ${plan.branch} with its working tree as it was.`);
  } else {
    await git(["checkout", "-f", "--detach"]);
    await git(["clean", "-fd"]);
    if (await remoteBranchExists(plan.branch)) {
      await git(["checkout", "-B", plan.branch, `origin/${plan.branch}`]);
    } else {
      await git(["checkout", "-B", plan.branch, `origin/${plan.base}`]);
      await git(["push", "-u", "origin", plan.branch]);
    }
  }
  await syncDependencies();
}

async function commitAll(message: string): Promise<void> {
  await git(["add", "-A"]);
  if (await gitOk(["diff", "--cached", "--quiet"])) return;
  await git(["commit", "-m", message]);
}

async function pushBranch(branch: string): Promise<void> {
  await git(["push", "--force-with-lease", "-u", "origin", branch]);
}

/** Rebases onto the latest base. Returns false (and leaves the branch untouched) on conflicts. */
async function integrateBase(base: string): Promise<boolean> {
  await git(["fetch", "origin"]);
  if (await gitOk(["merge-base", "--is-ancestor", `origin/${base}`, "HEAD"])) return true;
  if (await gitOk(["rebase", `origin/${base}`])) {
    log(`Rebased onto origin/${base}.`);
    return true;
  }
  await run("git", ["rebase", "--abort"], { cwd: REPO_DIR });
  return false;
}

// ---------------------------------------------------------------------------
// Triage: new feature, revision of an open agent PR, or dropping one
// ---------------------------------------------------------------------------

type OpenPr = { number: number; title: string; headRefName: string; baseRefName: string; files: { path: string }[] };

async function openAgentPrs(): Promise<OpenPr[]> {
  const json = await gh(["pr", "list", "--state", "open", "--limit", "50", "--json", "number,title,headRefName,baseRefName,files"]);
  return (JSON.parse(json) as OpenPr[]).filter((pr) => pr.headRefName.startsWith("agent/"));
}

const TRIAGE_SCHEMA = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["new", "revise", "drop"] },
    prNumber: { type: ["integer", "null"] },
    title: { type: "string" },
    slug: { type: "string" },
    baseBranch: { type: "string" },
  },
  required: ["action", "prNumber", "title", "slug", "baseBranch"],
  additionalProperties: false,
};

async function triage(state: JobState): Promise<JobPlan> {
  const prs = await openAgentPrs();
  const workspaces = readWorkspaces(REPO_DIR);
  const prList = prs.length
    ? prs.map((pr) => {
        const dirs = [...new Set(pr.files.map((f) => workspaceForFile(workspaces, f.path)?.dir ?? f.path.split("/")[0]))];
        return `- PR #${pr.number} "${pr.title}" (branch ${pr.headRefName}) changes: ${dirs.join(", ")}`;
      }).join("\n")
    : "(none)";

  const prompt = [
    "You route one change request for this repository (the Jeffspace app). Don't change any files.",
    "",
    "Open PRs from earlier agent jobs:",
    prList,
    "",
    "The request:",
    "<<<",
    state.request,
    ">>>",
    "",
    "Decide:",
    '- action: "revise" if the request asks to change or continue the work in one of the open PRs above; "drop" if it asks to abandon or remove one of them; otherwise "new".',
    "- prNumber: the PR number for revise or drop, otherwise null.",
    "- title: a short title for the work (under 70 characters), e.g. \"Add CSV export to test-manager\".",
    "- slug: kebab-case, under 40 characters, for the branch name.",
    '- baseBranch: for "new", "main" unless an open agent PR above already changes a module this request will clearly also need to change; then that PR\'s branch, so the two don\'t overwrite each other in production. For revise or drop, that PR\'s branch.',
    "You may look at the repository to work out which modules the request involves.",
  ].join("\n");

  const result = await runClaude({ cwd: REPO_DIR, prompt, label: "triage", mode: "read-only", jsonSchema: TRIAGE_SCHEMA });
  if (!result.ok || !result.structured) throw new Error(`Triage failed: ${result.text}`);
  const decision = result.structured as { action: JobPlan["action"]; prNumber: number | null; title: string; slug: string; baseBranch: string };

  const pr = prs.find((p) => p.number === decision.prNumber);
  if ((decision.action === "revise" || decision.action === "drop") && pr) {
    return { action: decision.action, title: pr.title, branch: pr.headRefName, base: pr.baseRefName, prNumber: pr.number };
  }
  const slug = decision.slug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "change";
  const base = decision.baseBranch === "main" || prs.some((p) => p.headRefName === decision.baseBranch) ? decision.baseBranch : "main";
  return { action: "new", title: decision.title.slice(0, 100), branch: `agent/${slug}-${state.jobId.slice(0, 6)}`, base };
}

// ---------------------------------------------------------------------------
// Implement → check → review
// ---------------------------------------------------------------------------

function hookSettings(): Record<string, unknown> {
  const node = JSON.stringify(process.execPath);
  const tsx = JSON.stringify(tsxCli());
  return {
    hooks: {
      Stop: [{
        hooks: [{
          type: "command",
          command: `${node} ${tsx} ${JSON.stringify(join(WORKER_ROOT, "scripts", "agent-verify.ts"))} --hook --repo ${JSON.stringify(REPO_DIR)}`,
          timeout: 1800,
        }],
      }],
      PreToolUse: [{
        matcher: "Bash",
        hooks: [{
          type: "command",
          command: `${node} ${tsx} ${JSON.stringify(join(WORKER_ROOT, "scripts", "agent-worker", "guard-hook.ts"))}`,
          timeout: 30,
        }],
      }],
    },
  };
}

function initialPrompt(state: JobState): string {
  const plan = state.plan!;
  const lines = [
    `Job ${state.jobId}: ${plan.title}`,
    `You're on branch ${plan.branch}, based on origin/${plan.base}.`,
  ];
  if (plan.action === "revise") {
    lines.push(`This branch is open PR #${plan.prNumber}. The request below revises that work: read the branch's history first.`);
  }
  if (state.sessionId) {
    lines.push("A previous session on this job was interrupted. Read .agent-job/progress.md and the git log, then continue from where it stopped.");
  }
  lines.push("", "The request:", "<<<", state.request, ">>>", "", "Follow the worker instructions and finish the job completely.");
  return lines.join("\n");
}

async function implement(state: JobState): Promise<void> {
  const prompt = state.feedback
    ? `${state.feedback}\n\nFix all of this, keep ${PROGRESS_FILE} up to date, then finish.`
    : initialPrompt(state);
  const base = { cwd: REPO_DIR, label: "implement", mode: "edit" as const, appendSystemPromptFile: INSTRUCTIONS_FILE, settings: hookSettings() };

  let result = await runClaude({ ...base, prompt, resume: state.sessionId });
  if (!result.ok && state.sessionId && /no conversation found|session.*not found/i.test(result.text)) {
    log("The previous Claude session can't be resumed; starting a fresh one from progress.md.");
    result = await runClaude({ ...base, prompt: initialPrompt(state) + (state.feedback ? `\n\nAlso:\n${state.feedback}` : "") });
  }
  if (result.sessionId) state.sessionId = result.sessionId;
  state.feedback = undefined;
  saveState(state);
  noteClaudeLoginExpiry(result.credentialExpiresAt);
  if (!result.ok) throw new Error(`The implementing agent stopped with an error: ${result.text}`);
}

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    complete: { type: "boolean" },
    findings: { type: "array", items: { type: "string" } },
    summary: { type: "string" },
  },
  required: ["complete", "findings", "summary"],
  additionalProperties: false,
};

async function review(state: JobState): Promise<{ complete: boolean; findings: string[]; summary: string }> {
  const plan = state.plan!;
  const mergeBase = await git(["merge-base", "HEAD", `origin/${plan.base}`]);
  const progress = existsSync(join(REPO_DIR, PROGRESS_FILE)) ? readFileSync(join(REPO_DIR, PROGRESS_FILE), "utf-8") : "(missing)";
  const prompt = [
    "You're reviewing work another agent did on this repository for one change request. Don't modify anything.",
    "",
    "The request:",
    "<<<",
    state.request,
    ">>>",
    "",
    "The agent's progress notes:",
    "<<<",
    progress,
    ">>>",
    "",
    `The work is the current branch compared with commit ${mergeBase}. Run \`git diff ${mergeBase}\` and read whatever files you need.`,
    "",
    "Report only real gaps:",
    "- a requirement in the request that's missing or only partly done",
    "- behavior that's broken, or that contradicts the request",
    "- the module's registered agent skills (or its instructions file) not updated when behavior the chat agent uses changed",
    "- bugs that would stop the feature from working",
    "Don't report style preferences, optional extras, or things the request didn't ask for.",
    "",
    "complete: true only if the request is fully and correctly implemented. findings: each gap as one concrete, actionable sentence. summary: 2-4 sentences describing what was built, written for Jeff.",
  ].join("\n");
  const result = await runClaude({ cwd: REPO_DIR, prompt, label: "review", mode: "read-only", jsonSchema: REVIEW_SCHEMA });
  noteClaudeLoginExpiry(result.credentialExpiresAt);
  if (!result.ok || !result.structured) throw new Error(`The review failed: ${result.text}`);
  const r = result.structured as { complete: boolean; findings: string[]; summary: string };
  return { complete: r.complete && r.findings.length === 0, findings: r.findings, summary: r.summary };
}

async function implementUntilDone(state: JobState): Promise<void> {
  const plan = state.plan!;
  for (;;) {
    await implement(state);
    await commitAll(`agent: ${plan.title} (work in progress)`);
    await pushBranch(plan.branch);

    if (!(await integrateBase(plan.base))) {
      if (state.rounds >= MAX_REVIEW_ROUNDS) throw new Error(`Couldn't rebase ${plan.branch} onto origin/${plan.base} without conflicts.`);
      state.rounds++;
      state.feedback = `origin/${plan.base} has moved on and your branch no longer rebases onto it cleanly. Merge origin/${plan.base} into your branch (git merge origin/${plan.base}), resolve the conflicts so both sides' intent is kept, and commit.`;
      saveState(state);
      continue;
    }

    const report = await verify(REPO_DIR, `origin/${plan.base}`);
    state.verifyOk = report.ok;
    state.verifySummary = formatReport(report);
    if (!report.ok) {
      if (state.rounds >= MAX_REVIEW_ROUNDS) break;
      state.rounds++;
      state.feedback = `The completion checks fail:\n\n${state.verifySummary}`;
      saveState(state);
      continue;
    }

    const verdict = await review(state);
    state.reviewSummary = verdict.summary;
    state.remainingIssues = verdict.findings;
    if (verdict.complete || state.rounds >= MAX_REVIEW_ROUNDS) break;
    state.rounds++;
    state.feedback = `A reviewer compared your work with the request and found these gaps:\n${verdict.findings.map((f, i) => `${i + 1}. ${f}`).join("\n")}`;
    saveState(state);
  }
  state.phase = "delivering";
  saveState(state);
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

function progressSection(markdown: string, heading: string): string {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading.toLowerCase()}`);
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

async function publish(): Promise<string[]> {
  const files = await changedFilesSinceBase(REPO_DIR, "origin/main");
  const plan = planForChangedFiles(readWorkspaces(REPO_DIR), files);
  const published: string[] = [];
  const env = { ...process.env };
  for (const ws of plan.publish) {
    log(`Publishing ${ws.name}...`);
    const out = await runOrThrow(process.execPath, [tsxCli(), "scripts/publish-module.ts", `--module=${ws.dir}`], { cwd: REPO_DIR, env });
    const version = /Module:\s+(\S+)/.exec(out)?.[1];
    published.push(version ?? ws.name);
  }
  if (plan.deployShell) {
    log("Deploying the shell...");
    await runOrThrow(process.execPath, [tsxCli(), "scripts/deploy-shell.ts"], { cwd: REPO_DIR, env });
    published.push("shell (apps/shell)");
  }
  return published;
}

async function deliver(state: JobState): Promise<void> {
  const plan = state.plan!;
  const progressPath = join(REPO_DIR, PROGRESS_FILE);
  const progress = existsSync(progressPath) ? readFileSync(progressPath, "utf-8") : "";
  if (progress) writeFileSync(join(STATE_DIR, "jobs", `${state.jobId}.progress.md`), progress);
  const savedProgress = progress || (existsSync(join(JOBS_DIR, `${state.jobId}.progress.md`)) ? readFileSync(join(JOBS_DIR, `${state.jobId}.progress.md`), "utf-8") : "");

  if (existsSync(join(REPO_DIR, ".agent-job"))) {
    rmSync(join(REPO_DIR, ".agent-job"), { recursive: true, force: true });
    await commitAll("agent: remove job notes");
  }
  await commitAll(`agent: ${plan.title}`);
  await pushBranch(plan.branch);

  let published: string[] = [];
  let publishNote: string;
  if (!state.verifyOk) {
    publishNote = "**Not published:** the completion checks still fail (see below).";
  } else if (args.skipPublish) {
    publishNote = "**Not published:** the worker ran with --skip-publish.";
  } else {
    published = await publish();
    publishNote = published.length ? published.map((p) => `- ${p}`).join("\n") : "Nothing to publish (no module changes).";
  }

  const body = [
    "## Summary",
    state.reviewSummary || "(no summary)",
    "",
    "## Request",
    state.request,
    "",
    "## Requirements",
    progressSection(savedProgress, "Requirements") || "(not recorded)",
    "",
    "## Decisions and assumptions",
    progressSection(savedProgress, "Decisions and assumptions") || "(none recorded)",
    "",
    "## Published to production",
    publishNote,
    ...(state.remainingIssues?.length
      ? ["", `## Remaining issues (reviewer, after ${MAX_REVIEW_ROUNDS} rounds)`, ...state.remainingIssues.map((i) => `- ${i}`)]
      : []),
    ...(!state.verifyOk && state.verifySummary ? ["", "## Failing checks", "```", tail(state.verifySummary, 6000), "```"] : []),
    "",
    "---",
    `Job ${state.jobId}, delivered by the agent worker.`,
    "",
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ].join("\n");
  const bodyFile = join(JOBS_DIR, `${state.jobId}.pr.md`);
  writeFileSync(bodyFile, body);

  let prNumber = plan.prNumber;
  if (!prNumber) {
    const existing = JSON.parse(await gh(["pr", "list", "--head", plan.branch, "--state", "open", "--json", "number"])) as { number: number }[];
    prNumber = existing[0]?.number;
  }
  let prUrl: string;
  if (prNumber) {
    await gh(["pr", "edit", String(prNumber), "--body-file", bodyFile]);
    await gh(["pr", "comment", String(prNumber), "--body", `Revision delivered (job ${state.jobId}):\n\n${state.request.slice(0, 1500)}`]);
    prUrl = await gh(["pr", "view", String(prNumber), "--json", "url", "--jq", ".url"]);
  } else {
    const createArgs = ["pr", "create", "--base", plan.base, "--head", plan.branch, "--title", plan.title, "--body-file", bodyFile];
    if (!state.verifyOk) createArgs.push("--draft");
    prUrl = (await gh(createArgs)).split("\n").pop()!.trim();
  }

  const prLabel = /\/pull\/(\d+)/.exec(prUrl)?.[1];
  if (state.verifyOk) {
    const extra = state.remainingIssues?.length ? ` Reviewer still flags ${state.remainingIssues.length} issue(s).` : "";
    await notify(`Ready: ${plan.title}`, `PR #${prLabel}${published.length ? `, published ${published.join(", ")}` : ""}.${extra}`, prUrl);
  } else {
    await notify(`Checks failing: ${plan.title}`, `PR #${prLabel} is a draft and was NOT published; the checks still fail after ${MAX_REVIEW_ROUNDS} rounds.`, prUrl);
  }
}

async function dropFeature(state: JobState): Promise<void> {
  const plan = state.plan!;
  const prNumber = plan.prNumber!;
  const files = (JSON.parse(await gh(["pr", "view", String(prNumber), "--json", "files"])) as { files: { path: string }[] }).files.map((f) => f.path);
  await gh(["pr", "close", String(prNumber), "--comment", `Dropped at Jeff's request (job ${state.jobId}).`, "--delete-branch"]);

  // Production still runs the dropped branch's code; republish those modules from main.
  await git(["fetch", "origin", "--prune"]);
  await git(["checkout", "-f", "--detach", "origin/main"]);
  await git(["clean", "-fd"]);
  await syncDependencies();
  const changePlan = planForChangedFiles(readWorkspaces(REPO_DIR), files);
  const restored: string[] = [];
  if (!args.skipPublish) {
    for (const ws of changePlan.publish) {
      await runOrThrow(process.execPath, [tsxCli(), "scripts/publish-module.ts", `--module=${ws.dir}`], { cwd: REPO_DIR });
      restored.push(ws.name);
    }
    if (changePlan.deployShell) {
      await runOrThrow(process.execPath, [tsxCli(), "scripts/deploy-shell.ts"], { cwd: REPO_DIR });
      restored.push("shell");
    }
  }
  await notify(`Dropped: ${plan.title}`, `Closed PR #${prNumber}.${restored.length ? ` Republished from main: ${restored.join(", ")}.` : ""}`);
}

// ---------------------------------------------------------------------------
// Expiry warnings
// ---------------------------------------------------------------------------

async function warnOncePerDay(key: string, title: string, body: string): Promise<void> {
  const file = join(STATE_DIR, `last-warning-${key}`);
  const last = existsSync(file) ? Number(readFileSync(file, "utf-8")) : 0;
  if (Date.now() - last < 24 * 60 * 60 * 1000) return;
  writeFileSync(file, String(Date.now()));
  await notify(title, body);
}

async function checkPairingExpiry(info: PairingInfo | undefined): Promise<void> {
  if (!info) return;
  const left = Date.parse(info.expires) - Date.now();
  if (left < WARN_BEFORE_EXPIRY_MS) {
    await warnOncePerDay("aws", "Worker AWS access expires soon",
      `It expires ${info.expires}. Approve the PC again and relaunch the worker with --pair <new link>.`);
  }
}

function noteClaudeLoginExpiry(expiresAt: string | undefined): void {
  if (!expiresAt) return;
  const ms = /^\d+$/.test(expiresAt) ? Number(expiresAt) * (expiresAt.length <= 10 ? 1000 : 1) : Date.parse(expiresAt);
  if (Number.isFinite(ms) && ms - Date.now() < WARN_BEFORE_EXPIRY_MS) {
    void warnOncePerDay("claude", "Claude login on the worker expires soon", `It expires ${new Date(ms).toISOString()}. Sign in to Claude Code on the worker PC again.`);
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

async function runJob(state: JobState): Promise<void> {
  await git(["fetch", "origin", "--prune"]);
  if (!state.plan) {
    state.plan = await triage(state);
    saveState(state);
    log(`Plan: ${state.plan.action} "${state.plan.title}" on ${state.plan.branch} (base ${state.plan.base})`);
  }
  if (state.plan.action === "drop") {
    await dropFeature(state);
    return;
  }
  await checkoutJobBranch(state);
  if (state.phase === "implementing") await implementUntilDone(state);
  await deliver(state);
}

async function handleMessage(message: Message): Promise<void> {
  const jobId = message.MessageId!;
  let body: JobMessage;
  try {
    body = JSON.parse(message.Body ?? "") as JobMessage;
    if (typeof body.request !== "string" || !body.request.trim()) throw new Error("no request text");
  } catch (err) {
    log(`Job ${jobId} is unreadable (${(err as Error).message}); removing it.`);
    await deleteJobMessage(jobId);
    await notify("Job skipped", `A queued job couldn't be read: ${(err as Error).message}`);
    return;
  }
  rememberSubscription(body.pushSubscription);

  const state: JobState = loadState(jobId) ?? {
    jobId,
    request: body.request.trim(),
    receivedAt: new Date().toISOString(),
    phase: "implementing",
    rounds: 0,
    attempts: 0,
  };
  saveState(state);
  log(`Job ${jobId}${state.attempts ? ` (attempt ${state.attempts + 1})` : ""}: ${state.request.slice(0, 200)}`);

  try {
    await runJob(state);
    await deleteJobMessage(jobId);
    archiveState(state, "done");
    log(`Job ${jobId} finished.`);
  } catch (err) {
    if (err instanceof ClaudeAuthError) {
      await warnOncePerDay("claude-auth", "Claude needs signing in on the worker", "Sign in to Claude Code on the worker PC. The job will continue afterwards.");
      log(err.message);
      await sleep(AUTH_RETRY_MS);
      return;
    }
    state.attempts++;
    saveState(state);
    const message = (err as Error).message;
    log(`Job ${jobId} failed (attempt ${state.attempts}): ${message}`);
    if (state.attempts >= MAX_JOB_ATTEMPTS) {
      await deleteJobMessage(jobId);
      archiveState(state, "failed");
      await notify("Job failed", `Gave up after ${MAX_JOB_ATTEMPTS} attempts: ${message.slice(0, 300)}`);
    } else {
      await notify("Job hit an error, retrying", `${message.slice(0, 300)} (attempt ${state.attempts} of ${MAX_JOB_ATTEMPTS}; retrying in 10 min)`);
      await sleep(FAILURE_BACKOFF_MS);
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/** Replaces this process with a fresh copy (without --pair), which re-reads AWS config and credentials. */
function restartSelf(): void {
  const rest = process.argv.slice(2).filter((a, i, all) => a !== "--pair" && all[i - 1] !== "--pair" && !a.startsWith("--pair="));
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, ...rest], { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 1));
}

async function main(): Promise<void> {
  ensureDir(STATE_DIR);
  setLogFile(join(STATE_DIR, "worker.log"));
  // Every npm call (including builds the Stop hook runs) uses the worker's own cache, which
  // sidesteps permission problems in the user's ~/.npm.
  process.env["npm_config_cache"] = join(STATE_DIR, "npm-cache");
  log(`Agent worker starting (state: ${STATE_DIR}).`);

  if (args.pairUrl) {
    await pair(args.pairUrl);
    // The AWS SDK caches ~/.aws/config on first read, possibly before pairing rewrote it, so carry
    // on in a fresh process that reads the new profile.
    log("Restarting with the new AWS profile...");
    restartSelf();
    return;
  }
  const pairing: PairingInfo | undefined = readPairing();
  const profile = args.profile ?? pairing?.profile ?? process.env["AWS_PROFILE"];
  if (profile) process.env["AWS_PROFILE"] = profile;

  try {
    const arn = await checkAwsAccess(REGION);
    log(`AWS access OK (${arn.replace(/\d{12}/, "<account>")}${profile ? `, profile "${profile}"` : ""}).`);
  } catch (err) {
    log(`AWS access isn't working: ${(err as Error).message}`);
    await notify("Worker can't reach AWS", "Approve the PC again and relaunch the worker with --pair <new link>.");
    process.exit(1);
  }

  await loadVapidKeys();
  log(`Claude Code: ${findClaude()}`);
  if (IS_WINDOWS) log("Running on Windows.");
  await ensureRepo();
  queueUrl = (await sqs.send(new GetQueueUrlCommand({ QueueName: QUEUE_NAME }))).QueueUrl!;
  log(`Waiting for jobs on ${QUEUE_NAME}${args.skipPublish ? " (publishing disabled)" : ""}...`);

  let receiveFailures = 0;
  for (;;) {
    await checkPairingExpiry(pairing);
    let message: Message | undefined;
    try {
      message = await receive();
      receiveFailures = 0;
    } catch (err) {
      receiveFailures++;
      log(`Queue receive failed: ${(err as Error).message}; retrying in 1 min.`);
      if (receiveFailures >= 3) {
        // The AWS SDK can keep returning a cached credential failure; a fresh process recovers.
        log("Three failures in a row; restarting the worker in a fresh process.");
        restartSelf();
        return;
      }
      await sleep(60_000);
      continue;
    }
    if (!message) continue;
    await makeVisible(message);
    await handleMessage(message);
    if (args.once) break;
  }
}

main().catch(async (err) => {
  log(`Worker crashed: ${(err as Error).stack ?? err}`);
  await notify("Agent worker stopped", `It crashed: ${(err as Error).message.slice(0, 300)}`);
  process.exit(1);
});
