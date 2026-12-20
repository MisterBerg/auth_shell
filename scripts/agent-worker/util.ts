/**
 * Small process and filesystem helpers shared by the agent worker, the verify script and the
 * smoke test. Nothing here knows about jobs.
 */

import { spawn, spawnSync, type SpawnOptions } from "child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";

export const IS_WINDOWS = process.platform === "win32";
export const NPM = IS_WINDOWS ? "npm.cmd" : "npm";

/** Root of the checkout the worker code runs from (not a job's repo clone). */
export const WORKER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Everything the worker keeps between runs: repo clone, push config, per-job state, logs. */
export const STATE_DIR = process.env["AGENT_WORKER_HOME"] ?? join(homedir(), ".jeffspace-agent-worker");

export function ensureDir(path: string): string {
  mkdirSync(path, { recursive: true });
  return path;
}

let logFile: string | undefined;

export function setLogFile(path: string): void {
  ensureDir(dirname(path));
  logFile = path;
}

export function log(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  if (logFile) appendFileSync(logFile, line + "\n");
}

export type RunResult = { code: number; stdout: string; stderr: string };

/**
 * Runs a command to completion and captures its output. Never throws on a non-zero exit; check
 * `code`. On Windows, `.cmd` shims need a shell to run.
 */
export function run(command: string, args: string[], options: SpawnOptions & { input?: string } = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      ...options,
      shell: options.shell ?? (IS_WINDOWS && /\.(cmd|bat)$/i.test(command)),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

/** Like run(), but throws with the command's output when it fails. */
export async function runOrThrow(command: string, args: string[], options: SpawnOptions & { input?: string } = {}): Promise<string> {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    const output = (result.stderr || result.stdout).trim();
    throw new Error(`${command} ${args.join(" ")} failed (exit ${result.code}):\n${tail(output, 4000)}`);
  }
  return result.stdout;
}

export function tail(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : "…" + text.slice(text.length - maxChars);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/**
 * npm has a long-standing bug where installs drop Rollup's platform-specific native package,
 * which breaks every `vite build`. Same fix as publish-module.ts: install it without saving.
 */
export function ensureRollupNativePackage(repoRoot: string): void {
  const packageName = rollupNativePackageName();
  if (!packageName) return;
  if (existsSync(join(repoRoot, "node_modules", ...packageName.split("/")))) return;
  const rollupPkgPath = join(repoRoot, "node_modules", "rollup", "package.json");
  if (!existsSync(rollupPkgPath)) return;
  const version = (JSON.parse(readText(rollupPkgPath)) as { version?: string }).version;
  if (!version) return;
  const result = spawnSync(NPM, ["install", "--no-save", `${packageName}@${version}`], {
    cwd: repoRoot,
    stdio: "inherit",
    shell: IS_WINDOWS,
  });
  if (result.status !== 0) throw new Error(`Could not install ${packageName}@${version}`);
}

function rollupNativePackageName(): string | null {
  if (process.platform === "darwin") return process.arch === "arm64" ? "@rollup/rollup-darwin-arm64" : "@rollup/rollup-darwin-x64";
  if (process.platform === "win32") {
    if (process.arch === "arm64") return "@rollup/rollup-win32-arm64-msvc";
    if (process.arch === "ia32") return "@rollup/rollup-win32-ia32-msvc";
    return "@rollup/rollup-win32-x64-msvc";
  }
  if (process.platform === "linux") return process.arch === "arm64" ? "@rollup/rollup-linux-arm64-gnu" : "@rollup/rollup-linux-x64-gnu";
  return null;
}


export function readText(path: string): string {
  return readFileSync(path, "utf-8");
}

/** Path to the tsx CLI in the worker's own checkout, for running .ts scripts with `node`. */
export function tsxCli(): string {
  return join(WORKER_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
}
