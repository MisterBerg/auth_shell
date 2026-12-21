# Store agent chat API key in AWS Parameter Store

## Request
I’m tired of needing to store my agent credentials for this app across many different PCs and instances of agent chat modules. Change the function so that the API key is stored in AWS and pulled from AWS instead. Make the storage method simple.

Clarifications
- This is an app change, not a one-off data task.
- The goal is to stop requiring per-machine/per-instance manual credential storage.
- The app should use an AWS-backed centralized value that agent chat instances can retrieve.
- Keep the storage method simple; an AWS account-wide config value is acceptable.
- A straightforward AWS option like Systems Manager Parameter Store is likely appropriate unless the implementation requires a secret-management service instead.
- Done means the app can consistently read the shared API key from AWS across different PCs and agent chat instances.

## Requirements
- [x] Agent chat reads the OpenAI API key from one account-wide AWS SSM Parameter Store value — `modules/agent-chat/src/index.tsx`: `readSharedApiKey` does `GetParameter` (WithDecryption) on `/jeffspace/agent-chat/openai-api-key` in us-east-2 with the signed-in Cognito credentials (`useAwsCredentials`); the component's load effect sets `apiKey` from it on mount.
- [x] Saving/forgetting the key in Settings writes/deletes the AWS parameter instead of localStorage — `handleConnect` → `writeSharedApiKey` (`PutParameter`, SecureString, Overwrite); "Remove from AWS" → `deleteSharedApiKey` (with confirm); "Reload" re-reads; buttons/help text in Settings updated; no localStorage writes of the key remain.
- [x] All agent chat instances (same page and other PCs) share the value; no per-machine/per-instance storage needed — parameter name is fixed and account-wide (not keyed by project/module/browser); a module-level promise shares one read across instances on a page and a `window` CustomEvent pushes saves/removals to every open instance immediately.
- [x] Old per-browser keys don't strand users — legacy localStorage key (old `buildStorageKey`) only prefills the field with a "Save to AWS" hint when the parameter is missing, is used as a fallback if the AWS read fails, and is cleared once the shared key is saved/found.
- [x] Cognito authenticated role is granted access to the parameter (IAM policy in provisioning) — `scripts/provision-aws.ts` `buildRolePolicy` adds `JeffspaceAgentChatKey` (ssm:GetParameter/PutParameter/DeleteParameter on `parameter/jeffspace/agent-chat/*`); access-denied errors in the UI name this statement.

## Wiring
- [x] Agent-facing docs and skills updated — PROJECT_CONTEXT.md Operational Notes documents the parameter, region, and required IAM statement; agent-chat `jsl.description` updated. Registered agent skills unchanged: they cover organizer memory, not credentials (the chat agent never handles its own key).
- [x] Dependency added (@aws-sdk/client-ssm) and module builds — `modules/agent-chat/package.json` pins `@aws-sdk/client-ssm` 3.943.0 (same version as other AWS SDK deps); package-lock updated; `npm run build --workspace=modules/agent-chat` passes.

## Decisions and assumptions
- SSM Parameter Store SecureString (AWS-managed `aws/ssm` KMS key) rather than Secrets Manager: free, simple, and the managed key's policy allows same-account use via SSM so no KMS grant is needed.
- Region hardcoded to us-east-2 in agent-chat (matches shell CONFIG); the module context doesn't expose region and changing module-core for one constant wasn't worth republishing shell-core.
- Browser reads/writes the parameter directly with Cognito credentials (no backend), consistent with how modules use S3/DynamoDB.
- IAM change is in `scripts/provision-aws.ts`; I couldn't apply it (no AWS access). Jeff must add the `JeffspaceAgentChatKey` statement to the Cognito authenticated role's `JeffspaceAccess` inline policy (the full provisioning script also creates a CloudFront distribution each run, so applying just the statement manually is safer).
- "Forget Key" became "Remove from AWS" with a confirm dialog since it now affects every machine.

## Latest check results
`npm run build --workspace=modules/agent-chat` passes (tsc + vite, bundle 667 kB).

## Next step
done
