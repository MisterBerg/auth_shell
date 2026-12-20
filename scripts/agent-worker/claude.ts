/**
 * Runs Claude Code headless (`claude -p`) for the worker: implementer, reviewer and triage runs.
 *
 * - Binary: $AGENT_WORKER_CLAUDE, else `claude` on PATH, else the newest Claude Code VS Code
 *   extension's bundled binary. The extension updates itself, which keeps model aliases current.
 * - Billing: Jeff's Claude subscription. API-key variables are removed from the environment so
 *   they can't silently take over billing.
 * - Model: the "opus" family alias, never an exact model ID. If the alias is rejected the run is
 *   retried with the CLI's default model. Overloads fall back to "sonnet".
 * - Usage limits: the run waits for the reset, then resumes the same session.
 * - The agent gets no AWS credentials: AWS variables are removed and the AWS config/credentials
 *   files point at empty files, so publishing stays with the worker program.
 */

import { spawn } from "child_process";
import { createInterface } from "readline";
import { existsSync, readdirSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { ensureDir, IS_WINDOWS, log, sleep, STATE_DIR } from "./util.ts";

const MODEL_ALIAS = "opus";
const FALLBACK_MODEL = "sonnet";
const DEFAULT_USAGE_WAIT_MS = 30 * 60 * 1000;

export class ClaudeAuthError extends Error {}

export type ClaudeRunOptions = {
  cwd: string;
  prompt: string;
  label: string;                  // for the log, e.g. "implement", "review"
  resume?: string;                // session ID to continue
  appendSystemPromptFile?: string;
  settings?: Record<string, unknown>;
  jsonSchema?: Record<string, unknown>;
  mode: "edit" | "read-only";     // read-only disallows file-editing tools
  logFile?: string;
};

export type ClaudeRunResult = {
  ok: boolean;
  sessionId?: string;
  text: string;
  structured?: unknown;
  credentialExpiresAt?: string;
};

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

function onPath(command: string): string | undefined {
  const dirs = (process.env["PATH"] ?? "").split(IS_WINDOWS ? ";" : ":");
  const names = IS_WINDOWS ? [`${command}.exe`, `${command}.cmd`] : [command];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

export function findClaude(): string {
  const explicit = process.env["AGENT_WORKER_CLAUDE"];
  if (explicit) return explicit;
  const found = onPath("claude");
  if (found) return found;

  const binary = IS_WINDOWS ? "claude.exe" : "claude";
  const candidates: { version: string; path: string }[] = [];
  for (const extRoot of [".vscode", ".vscode-insiders", ".cursor"].map((d) => join(homedir(), d, "extensions"))) {
    if (!existsSync(extRoot)) continue;
    for (const entry of readdirSync(extRoot)) {
      const match = /^anthropic\.claude-code-(\d+(?:\.\d+)*)/.exec(entry);
      if (!match) continue;
      const path = join(extRoot, entry, "resources", "native-binary", binary);
      if (existsSync(path)) candidates.push({ version: match[1]!, path });
    }
  }
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  if (!candidates.length) {
    throw new Error("Claude Code not found: install the Claude Code VS Code extension or CLI, or set AGENT_WORKER_CLAUDE.");
  }
  return candidates[0]!.path;
}

function claudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_") || key === "CLAUDE_PID" || key === "CLAUDE_EFFORT") delete env[key];
    if (key === "ANTHROPIC_API_KEY" || key === "ANTHROPIC_AUTH_TOKEN") delete env[key];
    if (key.startsWith("AWS_")) delete env[key];
  }
  const noAws = ensureDir(join(STATE_DIR, "no-aws"));
  for (const file of ["config", "credentials"]) {
    if (!existsSync(join(noAws, file))) writeFileSync(join(noAws, file), "");
  }
  env["AWS_CONFIG_FILE"] = join(noAws, "config");
  env["AWS_SHARED_CREDENTIALS_FILE"] = join(noAws, "credentials");
  return env;
}

type RawResult = {
  type: "result";
  subtype?: string;
  is_error?: boolean;
  result?: string;
  session_id?: string;
  structured_output?: unknown;
  credential_expires_at?: string;
  api_error_status?: number | null;
};

function summarizeEvent(event: Record<string, any>): string | undefined {
  if (event["type"] !== "assistant") return undefined;
  const parts: string[] = [];
  for (const block of event["message"]?.["content"] ?? []) {
    if (block.type === "text" && block.text?.trim()) parts.push(block.text.trim().slice(0, 400));
    if (block.type === "tool_use") {
      const input = block.input ?? {};
      const detail = input.command ?? input.file_path ?? input.path ?? input.pattern ?? "";
      parts.push(`→ ${block.name}${detail ? `: ${String(detail).slice(0, 200)}` : ""}`);
    }
  }
  return parts.length ? parts.join("\n") : undefined;
}

async function runOnce(options: ClaudeRunOptions, model: string | null): Promise<{ raw?: RawResult; stderr: string }> {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--dangerously-skip-permissions"];
  if (model) args.push("--model", model, "--fallback-model", FALLBACK_MODEL);
  if (options.resume) args.push("--resume", options.resume);
  if (options.appendSystemPromptFile) args.push("--append-system-prompt-file", options.appendSystemPromptFile);
  if (options.settings) args.push("--settings", JSON.stringify(options.settings));
  if (options.jsonSchema) args.push("--json-schema", JSON.stringify(options.jsonSchema));
  if (options.mode === "read-only") args.push("--disallowedTools", "Edit", "Write", "NotebookEdit", "MultiEdit");

  const child = spawn(findClaude(), args, { cwd: options.cwd, env: claudeEnv(), stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(options.prompt);

  let raw: RawResult | undefined;
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let event: Record<string, any>;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event["type"] === "result") raw = event as unknown as RawResult;
    const summary = summarizeEvent(event);
    if (summary) log(`[${options.label}] ${summary}`);
  });
  await new Promise<void>((resolve) => child.on("close", () => resolve()));
  return { raw, stderr };
}

/** Parses "usage limit … |<epoch>" or similar into a wait in milliseconds, or undefined. */
function usageLimitWaitMs(text: string): number | undefined {
  if (!/usage limit|limit reached|rate.?limit|out of (?:extra )?usage/i.test(text)) return undefined;
  const epoch = /\|(\d{10})\b/.exec(text);
  if (epoch) return Math.max(60_000, Number(epoch[1]) * 1000 - Date.now() + 60_000);
  return DEFAULT_USAGE_WAIT_MS;
}

function looksLikeAuthProblem(text: string): boolean {
  return /not logged in|please (?:run )?\/?login|log in again|oauth token (?:has )?expired|authentication[_ ]error|invalid api key/i.test(text);
}

function looksLikeModelProblem(text: string): boolean {
  return /model/i.test(text) && /not found|not available|invalid|does not exist|unknown|not supported/i.test(text);
}

export async function runClaude(options: ClaudeRunOptions): Promise<ClaudeRunResult> {
  let model: string | null = MODEL_ALIAS;
  let resume = options.resume;
  for (;;) {
    log(`[${options.label}] starting Claude${resume ? ` (resuming ${resume})` : ""}${model ? ` with model "${model}"` : " with the default model"}`);
    const { raw, stderr } = await runOnce({ ...options, resume }, model);
    const text = raw?.result ?? "";
    const problemText = `${text}\n${stderr}`;

    if (raw && !raw.is_error) {
      return { ok: true, sessionId: raw.session_id, text, structured: raw.structured_output, credentialExpiresAt: raw.credential_expires_at };
    }

    const wait = usageLimitWaitMs(problemText);
    if (wait !== undefined) {
      log(`[${options.label}] usage limit reached; waiting ${Math.round(wait / 60000)} min before continuing.`);
      await sleep(wait);
      resume = raw?.session_id ?? resume;
      continue;
    }
    if (looksLikeAuthProblem(problemText)) {
      throw new ClaudeAuthError(`Claude Code isn't signed in: ${problemText.trim().slice(0, 300)}`);
    }
    if (model && looksLikeModelProblem(problemText)) {
      log(`[${options.label}] model "${model}" was rejected; retrying with Claude Code's default model.`);
      model = null;
      continue;
    }
    return {
      ok: false,
      sessionId: raw?.session_id,
      text: (text || stderr || "Claude exited without a result").trim().slice(0, 4000),
      credentialExpiresAt: raw?.credential_expires_at,
    };
  }
}
