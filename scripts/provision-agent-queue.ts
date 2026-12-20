/**
 * provision-agent-queue.ts
 *
 * Creates the SQS FIFO queue that carries change requests from the web chat agent to the agent
 * worker (see AGENT_WORKER_PLAN.md), and grants the browser permission to send to it.
 *
 * Additive and safe to re-run:
 *   - creates `jeffspace-agent-jobs.fifo`, or brings an existing one's attributes back in line
 *   - puts a separate inline policy, "JeffspaceAgentQueueSend", on the Cognito authenticated role.
 *     It never touches the "JeffspaceAccess" policy that provision-aws.ts manages.
 *   - with --worker-role=<IAM role name>, also puts "JeffspaceAgentQueueWorker" on that role,
 *     allowing it to receive, re-show and delete messages
 *
 * Uses the standard AWS credential chain (AWS_PROFILE, ~/.aws/credentials, ...).
 *
 * Usage:
 *   npx tsx scripts/provision-agent-queue.ts
 *   npx tsx scripts/provision-agent-queue.ts --worker-role=<role name>
 */

import {
  SQSClient,
  CreateQueueCommand,
  GetQueueUrlCommand,
  GetQueueAttributesCommand,
  SetQueueAttributesCommand,
} from "@aws-sdk/client-sqs";
import { IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import { CognitoIdentityClient, GetIdentityPoolRolesCommand } from "@aws-sdk/client-cognito-identity";

import { JEFFSPACE_IDENTITY_POOL_ID, REGION } from "./aws-identity.ts";

const IDENTITY_POOL_ID = JEFFSPACE_IDENTITY_POOL_ID;

export const AGENT_QUEUE_NAME = "jeffspace-agent-jobs.fifo";

// FIFO with one message group = one job at a time, in order. 14-day retention (the SQS maximum).
// No dead-letter queue: the worker deliberately re-receives a job (to make it visible again, and
// again to delete it), so receive counts must never move a job aside. Content-based deduplication
// is off; senders supply a unique MessageDeduplicationId so identical requests aren't dropped.
const QUEUE_ATTRIBUTES: Record<string, string> = {
  FifoQueue: "true",
  ContentBasedDeduplication: "false",
  MessageRetentionPeriod: String(14 * 24 * 60 * 60),
  VisibilityTimeout: "300",
  ReceiveMessageWaitTimeSeconds: "20",
};

const sqs = new SQSClient({ region: REGION });
const iam = new IAMClient({ region: REGION });
const cognito = new CognitoIdentityClient({ region: REGION });

function ok(msg: string) { console.log(`  ✓ ${msg}`); }
function info(msg: string) { console.log(`  ℹ ${msg}`); }

function parseArgs(): { workerRole?: string } {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v ?? true];
    }),
  );
  const workerRole = typeof args["worker-role"] === "string" ? args["worker-role"] : undefined;
  return { workerRole };
}

async function ensureQueue(): Promise<{ url: string; arn: string }> {
  let url: string | undefined;
  try {
    url = (await sqs.send(new GetQueueUrlCommand({ QueueName: AGENT_QUEUE_NAME }))).QueueUrl;
  } catch (err) {
    // Matched by name: the error class instance check isn't reliable across SDK module copies.
    const name = (err as { name?: string }).name;
    if (name !== "QueueDoesNotExist" && name !== "AWS.SimpleQueueService.NonExistentQueue") throw err;
  }

  if (url) {
    // FifoQueue can't be changed after creation; everything else can.
    const { FifoQueue: _fifo, ...mutable } = QUEUE_ATTRIBUTES;
    await sqs.send(new SetQueueAttributesCommand({ QueueUrl: url, Attributes: mutable }));
    ok(`queue "${AGENT_QUEUE_NAME}" exists; attributes up to date`);
  } else {
    url = (await sqs.send(new CreateQueueCommand({
      QueueName: AGENT_QUEUE_NAME,
      Attributes: QUEUE_ATTRIBUTES,
    }))).QueueUrl;
    ok(`queue "${AGENT_QUEUE_NAME}" created`);
  }
  if (!url) throw new Error("SQS returned no queue URL");

  const attrs = await sqs.send(new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ["QueueArn"] }));
  const arn = attrs.Attributes?.["QueueArn"];
  if (!arn) throw new Error("SQS returned no queue ARN");
  return { url, arn };
}

async function putInlinePolicy(roleName: string, policyName: string, actions: string[], queueArn: string): Promise<void> {
  await iam.send(new PutRolePolicyCommand({
    RoleName: roleName,
    PolicyName: policyName,
    PolicyDocument: JSON.stringify({
      Version: "2012-10-17",
      Statement: [{ Sid: policyName, Effect: "Allow", Action: actions, Resource: queueArn }],
    }, null, 2),
  }));
  ok(`inline policy "${policyName}" applied to role "${roleName}"`);
}

async function cognitoAuthenticatedRoleName(): Promise<string> {
  const roles = await cognito.send(new GetIdentityPoolRolesCommand({ IdentityPoolId: IDENTITY_POOL_ID }));
  const arn = roles.Roles?.["authenticated"];
  if (!arn) throw new Error("No authenticated role found on the identity pool");
  return arn.split("/").pop()!;
}

async function main(): Promise<void> {
  const { workerRole } = parseArgs();
  console.log("\nProvisioning the agent job queue...\n");

  const queue = await ensureQueue();

  // The browser only sends (and looks up the queue URL by name).
  await putInlinePolicy(
    await cognitoAuthenticatedRoleName(),
    "JeffspaceAgentQueueSend",
    ["sqs:SendMessage", "sqs:GetQueueUrl"],
    queue.arn,
  );

  if (workerRole) {
    await putInlinePolicy(
      workerRole,
      "JeffspaceAgentQueueWorker",
      ["sqs:ReceiveMessage", "sqs:ChangeMessageVisibility", "sqs:DeleteMessage", "sqs:GetQueueUrl", "sqs:GetQueueAttributes"],
      queue.arn,
    );
  } else {
    info("no --worker-role given; the worker needs receive/change-visibility/delete on the queue from its own credentials");
  }

  console.log(`\n  Queue URL: ${queue.url}\n`);
}

main().catch((err) => {
  console.error("\nProvisioning failed:", err);
  process.exit(1);
});
