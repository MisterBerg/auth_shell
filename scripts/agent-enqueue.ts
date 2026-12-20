/**
 * agent-enqueue.ts — puts a change request on the agent job queue, the same way the web chat
 * agent does (minus the push subscription, which only the browser has; the worker keeps using
 * the latest one it saw).
 *
 * Usage:
 *   npm run agent:enqueue -- "Add a CSV export button to test-manager's results table"
 *   npm run agent:enqueue -- --file request.md
 */

import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";

const REGION = "us-east-2";
const QUEUE_NAME = "jeffspace-agent-jobs.fifo";

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const fileIndex = argv.indexOf("--file");
  const request = (fileIndex >= 0 ? readFileSync(argv[fileIndex + 1]!, "utf-8") : argv.join(" ")).trim();
  if (!request) {
    console.error('Usage: npm run agent:enqueue -- "<request>"  |  --file <path>');
    process.exit(1);
  }
  const sqs = new SQSClient({ region: REGION });
  const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: QUEUE_NAME }));
  const result = await sqs.send(new SendMessageCommand({
    QueueUrl,
    MessageGroupId: "jobs",
    MessageDeduplicationId: randomUUID(),
    MessageBody: JSON.stringify({ request, submittedAt: new Date().toISOString() }),
  }));
  console.log(`Queued job ${result.MessageId}`);
}

main().catch((err) => {
  console.error("Enqueue failed:", err);
  process.exit(1);
});
