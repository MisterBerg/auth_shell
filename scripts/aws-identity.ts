/**
 * Shared identity settings for the Jeffspace provisioning scripts.
 *
 * Jeffspace signs in through its own Cognito identity pool, `jeffspace_users`, kept separate from
 * the PTA app's `pta_user_pool`. Its signed-in role is `jeffspace_editor`, and the pool's rules
 * map each allowed Google email to that role; any other sign-in is denied.
 */

export const REGION = "us-east-2";
export const JEFFSPACE_IDENTITY_POOL_ID = "us-east-2:dabe3d83-3a71-47d5-9521-22d32941e660";
export const JEFFSPACE_BROWSER_ROLE = "jeffspace_editor";

export const JEFFSPACE_BUCKETS = {
  modules: "jeffspace-modules",
  registry: "jeffspace-registry",
  shell: "jeffspace-shell",
};

/** What a signed-in Jeffspace browser may do: the project and registry buckets and the jeffspace-* tables. */
export function jeffspaceBrowserPolicy(accountId: string) {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "JeffspaceS3Access",
        Effect: "Allow",
        Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:HeadObject"],
        Resource: [
          `arn:aws:s3:::${JEFFSPACE_BUCKETS.modules}/*`,
          `arn:aws:s3:::${JEFFSPACE_BUCKETS.registry}/*`,
        ],
      },
      {
        Sid: "JeffspaceS3List",
        Effect: "Allow",
        Action: ["s3:ListBucket"],
        Resource: [
          `arn:aws:s3:::${JEFFSPACE_BUCKETS.modules}`,
          `arn:aws:s3:::${JEFFSPACE_BUCKETS.registry}`,
        ],
      },
      {
        Sid: "JeffspaceDynamoAccess",
        Effect: "Allow",
        Action: [
          "dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem",
          "dynamodb:Query", "dynamodb:Scan", "dynamodb:BatchGetItem", "dynamodb:BatchWriteItem",
        ],
        Resource: [
          `arn:aws:dynamodb:${REGION}:${accountId}:table/jeffspace-*`,
          `arn:aws:dynamodb:${REGION}:${accountId}:table/jeffspace-*/index/*`,
        ],
      },
      {
        // Account-wide OpenAI API key shared by every agent chat instance (modules/agent-chat).
        // SecureString with the AWS-managed aws/ssm KMS key, whose key policy already allows
        // same-account use through SSM, so no explicit kms:* grant is needed.
        Sid: "JeffspaceAgentChatKey",
        Effect: "Allow",
        Action: ["ssm:GetParameter", "ssm:PutParameter", "ssm:DeleteParameter"],
        Resource: [
          `arn:aws:ssm:${REGION}:${accountId}:parameter/jeffspace/agent-chat/*`,
        ],
      },
    ],
  };
}
