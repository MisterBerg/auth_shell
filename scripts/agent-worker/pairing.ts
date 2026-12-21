/**
 * AWS access for the worker through Jeff's pairing service.
 *
 * `--pair <url>` POSTs to the one-time pairing URL. The response has structured fields
 * (profile, region, expires, device_token, config) plus prose "steps" meant for an AI. The
 * worker uses only the structured fields and does the same thing in plain code:
 *   - ~/.aws/agent-access.header  -> "Authorization: Bearer <device_token>" (owner-only)
 *   - ~/.aws/config               -> the [profile <profile>] block, with <HOME> filled in. Its
 *     credential_process fetches fresh hourly credentials from /creds until `expires`.
 * The device token is never printed or logged.
 */

import { chmodSync, existsSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { ensureDir, IS_WINDOWS, log, run, STATE_DIR } from "./util.ts";

const PAIRING_FILE = join(STATE_DIR, "pairing.json");

type PairingResponse = {
  profile: string;
  region: string;
  expires: string;
  device_token: string;
  config: string;
};

export type PairingInfo = { profile: string; region: string; expires: string; pairedAt: string };

function homeForwardSlashes(): string {
  return homedir().replace(/\\/g, "/");
}

export async function pair(url: string): Promise<PairingInfo> {
  const response = await fetch(url, { method: "POST" });
  const text = await response.text();
  let data: Partial<PairingResponse> & { error?: string };
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Pairing failed (HTTP ${response.status}): the response wasn't JSON.`);
  }
  if (!response.ok || data.error) throw new Error(`Pairing failed (HTTP ${response.status}): ${data.error ?? "unknown error"}`);
  for (const field of ["profile", "region", "expires", "device_token", "config"] as const) {
    if (typeof data[field] !== "string" || !data[field]) throw new Error(`Pairing response is missing "${field}".`);
  }
  const pairing = data as PairingResponse;

  const home = homeForwardSlashes();
  const awsDir = ensureDir(join(homedir(), ".aws"));
  const headerPath = join(awsDir, "agent-access.header");
  writeFileSync(headerPath, `Authorization: Bearer ${pairing.device_token}\n`, { mode: 0o600 });
  if (!IS_WINDOWS) chmodSync(headerPath, 0o600);
  else await restrictWindowsAcl(headerPath);

  // Fill in <HOME>. If the path has spaces, the header argument must be quoted.
  let block = pairing.config;
  const headerRef = `@<HOME>/.aws/agent-access.header`;
  if (home.includes(" ")) block = block.replace(headerRef, `"@${home}/.aws/agent-access.header"`);
  block = block.replace(/<HOME>/g, home).trim() + "\n";
  block = withCurlTimeout(block);

  const configPath = join(awsDir, "config");
  const existing = existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
  writeFileSync(configPath, replaceProfileSection(existing, pairing.profile, block));

  const info: PairingInfo = {
    profile: pairing.profile,
    region: pairing.region,
    expires: pairing.expires,
    pairedAt: new Date().toISOString(),
  };
  writeFileSync(join(ensureDir(STATE_DIR), "pairing.json"), JSON.stringify(info, null, 2));
  log(`Paired: AWS profile "${info.profile}" is valid until ${info.expires}.`);
  return info;
}

/**
 * The pairing service's credential_process is a plain curl with no timeout. A request that hangs
 * (a network blip, the machine sleeping) would block every AWS call in the worker forever, so cap it.
 */
export function withCurlTimeout(config: string): string {
  return config.replace(/(credential_process\s*=\s*curl)(?![^\n]*--max-time)/, "$1 --max-time 30");
}

/** Removes any existing [profile <name>] section (up to the next section) and appends `block`. */
export function replaceProfileSection(config: string, profile: string, block: string): string {
  const lines = config.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const header = /^\s*\[(.+)\]\s*$/.exec(line);
    if (header) skipping = header[1]!.trim() === `profile ${profile}`;
    if (!skipping) kept.push(line);
  }
  const head = kept.join("\n").replace(/\s+$/, "");
  return (head ? head + "\n\n" : "") + block;
}

async function restrictWindowsAcl(path: string): Promise<void> {
  const user = process.env["USERNAME"];
  if (!user) return;
  const result = await run("icacls", [path, "/inheritance:r", "/grant:r", `${user}:F`]);
  if (result.code !== 0) log(`Warning: could not restrict permissions on ${path}: ${result.stderr.trim()}`);
}

export function readPairing(): PairingInfo | undefined {
  if (!existsSync(PAIRING_FILE)) return undefined;
  try {
    return JSON.parse(readFileSync(PAIRING_FILE, "utf-8")) as PairingInfo;
  } catch {
    return undefined;
  }
}

/** Confirms the current AWS credentials work; returns the caller ARN. */
export async function checkAwsAccess(region: string): Promise<string> {
  const sts = new STSClient({ region });
  const identity = await sts.send(new GetCallerIdentityCommand({}));
  return identity.Arn ?? "unknown";
}
