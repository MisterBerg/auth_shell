/**
 * Web Push notifications to Jeff's phone (Chrome on Android).
 *
 * - The subscription arrives inside every queued job. The worker saves the latest one and always
 *   uses it (push-subscription.json in the worker's state folder).
 * - The VAPID key pair lives in SSM Parameter Store (SecureString), so the Mac and the Windows PC
 *   sign with the same keys and nobody copies anything between machines. It's created on first
 *   use. The public key also has to be in the shell's source, because the browser needs it to
 *   subscribe (see VAPID_PUBLIC_KEY in the shell config).
 * - Payload: { title, body, url }. The shell's service worker shows it, and tapping opens url.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import * as webpushModule from "web-push";
import type { PushSubscription } from "web-push";

// web-push is CommonJS; depending on how tsx loads this file its API is on the namespace or on .default.
const webpush = ((webpushModule as unknown as { default?: typeof webpushModule }).default ?? webpushModule) as typeof webpushModule;
import { log, STATE_DIR } from "./util.ts";

const REGION = "us-east-2";
export const VAPID_PARAMETER = "/jeffspace/agent-worker/vapid-keys";
// VAPID needs a contact URI. Push services don't verify it; this avoids putting a real address in it.
const VAPID_SUBJECT = process.env["AGENT_WORKER_VAPID_SUBJECT"] ?? "mailto:agent-worker@example.invalid";
const TTL_SECONDS = 7 * 24 * 60 * 60; // held by the push service for up to a week if the phone is offline

const SUBSCRIPTION_FILE = join(STATE_DIR, "push-subscription.json");

type VapidKeys = { publicKey: string; privateKey: string };
let vapid: VapidKeys | undefined;

export async function loadVapidKeys(): Promise<VapidKeys> {
  if (vapid) return vapid;
  const ssm = new SSMClient({ region: REGION });
  try {
    const result = await ssm.send(new GetParameterCommand({ Name: VAPID_PARAMETER, WithDecryption: true }));
    vapid = JSON.parse(result.Parameter!.Value!) as VapidKeys;
  } catch (err) {
    if ((err as { name?: string }).name !== "ParameterNotFound") throw err;
    const keys = webpush.generateVAPIDKeys();
    await ssm.send(new PutParameterCommand({
      Name: VAPID_PARAMETER,
      Type: "SecureString",
      Value: JSON.stringify(keys),
      Description: "Web Push VAPID key pair for the Jeffspace agent worker",
      Overwrite: false,
    }));
    log(`Created a new VAPID key pair in SSM (${VAPID_PARAMETER}). Public key: ${keys.publicKey}`);
    vapid = keys;
  }
  return vapid;
}

function isSubscription(value: unknown): value is PushSubscription {
  const v = value as PushSubscription | undefined;
  return Boolean(v && typeof v.endpoint === "string" && v.keys && typeof v.keys.p256dh === "string" && typeof v.keys.auth === "string");
}

/** Saves the subscription from a job if it differs from the stored one. */
export function rememberSubscription(value: unknown): void {
  if (!isSubscription(value)) return;
  const next = JSON.stringify(value);
  const current = existsSync(SUBSCRIPTION_FILE) ? readFileSync(SUBSCRIPTION_FILE, "utf-8") : "";
  if (current !== next) {
    writeFileSync(SUBSCRIPTION_FILE, next);
    log("Saved the push subscription from this job as the latest.");
  }
}

function storedSubscription(): PushSubscription | undefined {
  if (!existsSync(SUBSCRIPTION_FILE)) return undefined;
  try {
    const value = JSON.parse(readFileSync(SUBSCRIPTION_FILE, "utf-8"));
    return isSubscription(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Sends a notification. Never throws: a failed notification must not fail a job. */
export async function notify(title: string, body: string, url?: string): Promise<void> {
  log(`NOTIFY: ${title}: ${body}${url ? ` (${url})` : ""}`);
  const subscription = storedSubscription();
  if (!subscription) {
    log("No push subscription yet (one arrives with the first job from the web app); notification only logged.");
    return;
  }
  try {
    const keys = await loadVapidKeys();
    await webpush.sendNotification(subscription, JSON.stringify({ title, body, url }), {
      TTL: TTL_SECONDS,
      urgency: "high",
      vapidDetails: { subject: VAPID_SUBJECT, publicKey: keys.publicKey, privateKey: keys.privateKey },
    });
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 410) {
      log("The push subscription no longer exists; it will be replaced by the next job from the web app.");
      rmSync(SUBSCRIPTION_FILE, { force: true });
    } else {
      log(`Push notification failed: ${(err as Error).message}`);
    }
  }
}
