/**
 * provision-jeffspace-identity.ts
 *
 * Sets up Jeffspace's own sign-in, separate from the PTA app (see aws-identity.ts):
 *   - the `jeffspace_users` identity pool maps each --email to `jeffspace_editor`, and denies
 *     every other sign-in
 *   - `jeffspace_editor` gets the "JeffspaceAccess" inline policy (project/registry buckets and
 *     jeffspace-* tables)
 *
 * The job-queue send permission is added separately by provision-agent-queue.ts, which targets
 * this pool's signed-in role.
 *
 * Safe to re-run; it replaces the pool's role mapping with exactly the emails given.
 *
 * Usage:
 *   npx tsx scripts/provision-jeffspace-identity.ts --email you@example.com [--email other@example.com]
 */

import { CognitoIdentityClient, GetIdentityPoolRolesCommand, SetIdentityPoolRolesCommand } from "@aws-sdk/client-cognito-identity";
import { GetRoleCommand, IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { JEFFSPACE_BROWSER_ROLE, JEFFSPACE_IDENTITY_POOL_ID, jeffspaceBrowserPolicy, REGION } from "./aws-identity.ts";

const GOOGLE_PROVIDER = "accounts.google.com";

function emailsFromArgs(): string[] {
  const argv = process.argv.slice(2);
  const emails: string[] = [];
  argv.forEach((arg, i) => {
    if (arg === "--email" && argv[i + 1]) emails.push(argv[i + 1]!);
    else if (arg.startsWith("--email=")) emails.push(arg.slice("--email=".length));
  });
  return emails.map((e) => e.trim().toLowerCase()).filter(Boolean);
}

async function main(): Promise<void> {
  const emails = emailsFromArgs();
  if (!emails.length) {
    console.error("Usage: npx tsx scripts/provision-jeffspace-identity.ts --email <address> [--email <address> ...]");
    process.exit(1);
  }

  const iam = new IAMClient({ region: REGION });
  const cognito = new CognitoIdentityClient({ region: REGION });
  const accountId = (await new STSClient({ region: REGION }).send(new GetCallerIdentityCommand({}))).Account!;

  const roleArn = (await iam.send(new GetRoleCommand({ RoleName: JEFFSPACE_BROWSER_ROLE }))).Role!.Arn!;

  await iam.send(new PutRolePolicyCommand({
    RoleName: JEFFSPACE_BROWSER_ROLE,
    PolicyName: "JeffspaceAccess",
    PolicyDocument: JSON.stringify(jeffspaceBrowserPolicy(accountId), null, 2),
  }));
  console.log(`  ✓ inline policy "JeffspaceAccess" applied to role "${JEFFSPACE_BROWSER_ROLE}"`);

  const current = await cognito.send(new GetIdentityPoolRolesCommand({ IdentityPoolId: JEFFSPACE_IDENTITY_POOL_ID }));
  await cognito.send(new SetIdentityPoolRolesCommand({
    IdentityPoolId: JEFFSPACE_IDENTITY_POOL_ID,
    Roles: { ...current.Roles, authenticated: roleArn },
    RoleMappings: {
      [GOOGLE_PROVIDER]: {
        Type: "Rules",
        AmbiguousRoleResolution: "Deny",
        RulesConfiguration: {
          Rules: emails.map((email) => ({ Claim: "email", MatchType: "Equals", Value: email, RoleARN: roleArn })),
        },
      },
    },
  }));
  console.log(`  ✓ identity pool maps ${emails.length} email(s) to "${JEFFSPACE_BROWSER_ROLE}"; everyone else is denied`);
}

main().catch((err) => {
  console.error("\nProvisioning failed:", err);
  process.exit(1);
});
