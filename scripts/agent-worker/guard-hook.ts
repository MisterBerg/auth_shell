/**
 * Claude Code PreToolUse hook for the implementing agent: refuses shell commands that are the
 * worker program's job, not the agent's. The worker publishes only after every check passes.
 *
 * Blocked: publishing modules, deploying the shell, provisioning or resetting AWS, any `aws` CLI
 * call, merging or closing PRs, and pushing to main. Everything else is allowed. The agent
 * may commit and push its own branch.
 */

const BLOCKED: { pattern: RegExp; reason: string }[] = [
  { pattern: /\bnpm\s+run\s+(publish|deploy|provision|reset)/i, reason: "publishing, deploying, provisioning and resets are done by the worker after the checks pass" },
  { pattern: /scripts[\\/](publish-module|publish-all|deploy-shell|provision-aws|provision-agent-queue|reset-cloud|reset-local)\.ts/i, reason: "publishing, deploying, provisioning and resets are done by the worker after the checks pass" },
  { pattern: /(^|[\s;&|(])aws(\.exe)?\s/i, reason: "the agent has no AWS access; the worker does all AWS work" },
  { pattern: /\bgh\s+pr\s+(merge|close)\b/i, reason: "Jeff merges PRs himself; the worker closes them" },
  { pattern: /\bgit\s+push\b[^\n]*\b(main|master)\b/i, reason: "never push to main; push only your own agent/ branch" },
];

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
  });
}

async function main(): Promise<void> {
  let input: { tool_name?: string; tool_input?: { command?: string } };
  try {
    input = JSON.parse(await readStdin());
  } catch {
    return;
  }
  const command = input.tool_input?.command;
  if (input.tool_name !== "Bash" || typeof command !== "string") return;
  const hit = BLOCKED.find((b) => b.pattern.test(command));
  if (!hit) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `Blocked by the agent worker: ${hit.reason}.`,
    },
  }));
}

main().catch(() => { /* never block on a hook crash */ });
