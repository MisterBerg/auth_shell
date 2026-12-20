# Agent Worker Plan

Change requests are made through the web chat agent. A worker on a dedicated PC picks each one up from an AWS queue, has Claude Code finish it completely, publishes the change, opens a GitHub PR, and sends a push notification to Jeff's phone. Jeff tries the change in his test projects and merges the PR when satisfied.

The first version runs on the Mac. The loop moves to the Windows PC later.

## Flow

1. **Request.** Jeff describes a change in the web chat agent (agent-chat). The agent asks only what it needs, writes the request (Jeff's own description, then a "clarifications" section from the Q&A), reads it back, and submits it after Jeff says yes.
2. **Queue.** One SQS FIFO message: `{ request, pushSubscription, submittedAt }`. Nothing else: no type, PR number, project or module fields.
3. **Worker.**
   - Receives the message and immediately makes it visible again (visibility timeout 0). It doesn't poll the queue during the job.
   - Saves the push subscription as the latest one and uses it for every notification.
   - Decides from the request text whether this is a new feature (new branch and PR), a revision of an open agent PR (continue on its branch), or dropping one (close the PR and republish those modules from `main`).
   - A new feature branches from `main`, unless an open agent PR already touches the same module. Then it builds on that branch so the two don't overwrite each other in production.
4. **Implementation.** Claude Code, run headless, writes the code. It keeps `.agent-job/progress.md` on the branch (plan checklist, decisions, assumptions, latest check results, next step) and pushes work-in-progress commits after milestones. It asks no questions mid-job and uses its own judgment.
5. **Checks.**
   - A **Stop hook** runs `scripts/agent-verify.ts` whenever the agent tries to finish:
     - builds of the changed workspaces and everything that depends on them
     - a headless-Chromium bundle smoke test (load `bundle.js` with stubbed shared globals, render it, and check it neither throws nor fails to set `window.RemoteModule`)
     - every requirement in `progress.md` checked off with evidence
     - instructions and agent-skill descriptions updated
     - new modules fully wired up

     If anything fails, the agent keeps working.
   - A **fresh reviewer session** reads only the request and the diff and reports gaps, which go back to the implementer. After 5 rounds the worker delivers anyway and names the remaining issues in the PR and the notification.
6. **Delivery**, done by the worker program, not the agent: rebase onto `main`, rebuild, publish the changed modules (or `deploy:shell` for `apps/shell` or `core` changes), push, open or update the PR, receive the message again and delete it, then send the push notification.
7. **Approval.** Jeff checks the change in his test projects and merges the PR himself. Anything else he wants is a new request.

## Decisions

- **No test environment.** Changes publish straight to production, and Jeff tries them in his test projects.
- **No local podman environment** in the pipeline.
- **No DynamoDB or S3 status records, and no inbox/outbox.** The git branch and `progress.md` are the only record of a job.
- **Crash recovery:** after a restart the worker receives the same job again (it's still first in the FIFO queue), finds the branch, and continues from `progress.md`. It resumes the Claude session by ID when it can.
- **Queue:** FIFO, one message group (jobs run one at a time), 14-day retention, **no dead-letter queue** (the extra receives would otherwise move jobs aside).
- **Notifications:** Web Push to Jeff's Android phone through Chrome. Every job carries the browser's current push subscription, and the worker always uses the latest one. No manual copy/paste setup. Failure messages ("job failed", "credentials expire soon or have expired", "Claude login expired") are sent too.
  - The VAPID key pair is a SecureString in SSM Parameter Store (`/jeffspace/agent-worker/vapid-keys`), created on the worker's first start, so every worker machine signs with the same keys. The shell's source carries the public key for subscribing: `BOMYhQ5usIdUh1PT-MOafSY9McgmFPg-LAPesp5ug-Y1QXt0I17iqNjOneRUD3Z2_59bMMi0KKXvRNm1ZkP6_fU`.
  - Payload: `{ title, body, url }`.
- **Claude Code binary:** `$AGENT_WORKER_CLAUDE`, else `claude` on PATH, else the newest Claude Code VS Code extension's bundled binary.
- **Worker state:** `~/.jeffspace-agent-worker` holds the worker's own repo clone (jobs never touch Jeff's working checkout), per-job state for crash recovery, the latest push subscription, `worker.log`, and its own npm cache.
- **Billing:** Jeff's Claude subscription (Claude Code signed in), not an API key. If a usage limit is hit, the worker waits for the reset and resumes. `ANTHROPIC_API_KEY` must not be set in the worker's environment.
- **Model:** never pin an exact model ID. Ask for the `opus` family alias, fall back to the CLI's default model if the alias is rejected, and keep Claude Code updated.
- **No caps** on tokens or cost.
- **AWS credentials:** run `npm run agent:worker -- --pair <pairing URL>` once. The worker POSTs to the URL and uses only the structured fields (`profile`, `region`, `expires`, `device_token`, `config`), ignoring the prose `steps`. It writes `~/.aws/agent-access.header` (permissions 600) and the `[profile agent]` block, whose `credential_process` fetches hourly credentials from `/creds`. It never prints or logs the device token. Later launches without `--pair` reuse the saved profile.
- **Browser IAM:** add only `sqs:SendMessage` on the job queue. Leave the existing registry permissions alone.
- **Per-slot error boundary,** so one broken module doesn't blank a whole project.

## Pieces

| # | Piece | Where |
|---|---|---|
| 1 | SQS FIFO queue + `sqs:SendMessage` for the Cognito authenticated role | `scripts/provision-agent-queue.ts` |
| 2 | Per-slot error boundary | `core/src/SlotContainer.tsx` |
| 3 | Service worker + manifest for Web Push, VAPID public key | `apps/shell` |
| 4 | `submit_request` skill (interview, read-back, SQS send with push subscription) | `modules/agent-chat` |
| 5 | Worker loop: pairing, long-poll, receive and make visible again, branch/resume logic, delivery, push | `scripts/agent-worker.ts` |
| 6 | Headless Claude Code runs: model alias with fallback, resume by session ID, wait for usage resets | worker |
| 7 | Verify script used as the Stop hook | `scripts/agent-verify.ts` |
| 8 | Reviewer pass (5-round guard) | worker |
| 9 | Worker instructions: definition of done, `progress.md` format, new-module rules | `agent-worker-instructions.md` |
| 10 | Windows setup: Node, Git for Windows, `gh`, Claude login, Task Scheduler, no sleep | `agent-worker-setup.md` |

## Build order

1. Pieces 1 and 2.
2. Pieces 5 through 9, tested on the Mac by putting messages on the queue with a small script.
3. Pieces 3 and 4: the end-to-end path from the phone.
4. Piece 10, then move the worker to the Windows PC.
