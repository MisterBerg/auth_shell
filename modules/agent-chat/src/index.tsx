import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { DeleteParameterCommand, GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { GetQueueUrlCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { parse as parseYaml } from "yaml";
// Authoring guide for module-test-manager's YAML schema, including a full worked example (the
// fire-hazard test program) — see get_test_manager_schema_guide. Sourced from test-manager's own
// module directory so there's one copy of the schema documentation, not one per module that needs it.
import testManagerSchemaGuideMd from "../../test-manager/test-manager-instructions.md?raw";
import type {
  AssetRecord,
  ChildSlot,
  ModuleConfig,
  ModuleProps,
  ModuleRegistryEntry,
  Resource,
  AgentModuleSkills,
  AgentSkill,
  AgentSkillToolDefinition,
  AwsCredentials,
} from "module-core";
import {
  buildAssetVersionKey,
  assetMatchesSearch,
  createAsset,
  createAssetId,
  createAssetRecord,
  createAssetVersionId,
  getAssetSearchText,
  getCurrentAssetVersion,
  listAssets,
  useAllAgentSkills,
  useRegisterAgentSkills,
  useAllResources,
  useAwsCredentials,
  useAwsDdbClient,
  useAwsS3Client,
  useEditMode,
  useModuleRegistry,
  useTableNames,
  useUpdateSlotMeta,
  useUserProfile,
} from "module-core";
import {
  assignPaths,
  createLinkedPage,
  getDocKey,
  getStorageConfig,
  loadDocumentationState,
  moveDoc,
  removeDoc,
  renameDoc,
  writeTextObject,
  deleteObjectIfExists,
  type ContentMap,
  type DocumentationManifest,
  type LinkAction,
  type MoveDirection,
  type StorageConfig,
} from "../../documentation-viewer/src/model.ts";

type ChatMeta = {
  title?: string;
  model?: string;
  systemPrompt?: string;
};

type AgentBridgeDefaults = {
  url?: string;
  token?: string;
  installBaseUrl?: string;
};

type ChatMessage = {
  id: string;
  role: "user" | "assistant" | "error" | "tool";
  text: string;
};

type ResponsesApiOutputText = {
  type?: string;
  text?: string;
};

type ResponsesApiMessage = {
  type?: string;
  role?: string;
  content?: ResponsesApiOutputText[];
};

type ResponsesApiFunctionCall = {
  type: "function_call";
  call_id: string;
  name: string;
  arguments: string;
};

type ResponsesApiOutputItem = ResponsesApiMessage | ResponsesApiFunctionCall | {
  type?: string;
  [key: string]: unknown;
};

type ResponsesApiResponse = {
  output_text?: string;
  output?: ResponsesApiOutputItem[];
  error?: {
    message?: string;
  };
};

type InputMessageItem = {
  type: "message";
  role: "user" | "assistant";
  content: Array<
    | {
        type: "input_text";
        text: string;
      }
    | {
        type: "output_text";
        text: string;
      }
  >;
};

type FunctionCallOutputItem = {
  type: "function_call_output";
  call_id: string;
  output: string;
};

type ToolExecutionResult = {
  output: string;
  toolMessage?: string;
  mutatedWorkspace?: boolean;
  // Set by use_skill: tool definitions to add to the active set for the rest of this run. See
  // runAgentSession, which merges these into its per-turn tools array after each tool result.
  unlockedTools?: ToolDefinition[];
  // Set alongside unlockedTools by use_skill — identifies which skill they came from, so
  // runAgentSession can track it as a WarmSkillEntry for future turns (see mergeWarmSkills).
  unlockedSkillKey?: { moduleName: string; skillId: string };
};

type ToolDefinition = {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
};

type WorkspaceContext = {
  projectId: string;
  configBucket: string;
  configPath: string;
  rootConfig: ModuleConfig;
  resources: Resource[];
};

type ModuleToolArgs = {
  moduleName: string;
  slotId: string;
  meta?: Record<string, unknown>;
  resources?: Resource[];
  title?: string;
};

type GenericSlotToolArgs = {
  moduleName?: string;
  parentSlotPath?: string[];
  slotId: string;
  meta?: Record<string, unknown>;
  resources?: Resource[];
  title?: string;
  children?: ChildSlotInput[];
  replaceChildren?: boolean;
};

type BridgeConfig = {
  url: string;
  token?: string;
};

type BridgeStatus = {
  status: string;
  workspaceRoot: string | null;
  pythonRoot?: string;
  browseStartPath?: string;
};

type BridgeHealth = {
  status: string;
  name?: string;
  protocolVersion?: number;
  capabilities?: string[];
  requiresPairingToken?: boolean;
};

type BridgeListResult = {
  root: string;
  recursive: boolean;
  count: number;
  files: Array<{
    path: string;
    kind: "file" | "directory";
    sizeBytes?: number;
  }>;
};

type BridgeAppspaceOperation = {
  id: string;
  operation: string;
  args: Record<string, unknown>;
  status: "queued" | "completed" | "failed";
  createdAt: string;
  updatedAt: string;
};

type BridgeAppspaceOperationsResult = {
  sessionId: string;
  count: number;
  operations: BridgeAppspaceOperation[];
};

type PendingContinuation = {
  inputItems: Array<InputMessageItem | ResponsesApiOutputItem | FunctionCallOutputItem>;
  contextBits: string[];
  lastToolMessages: string[];
};

// A skill whose tools were unlocked via use_skill within the last SKILL_WARM_TURN_WINDOW turns,
// kept active without needing to re-discover it — see pruneWarmSkills/mergeWarmSkills. lastUsedTurn
// is the message-history length (see submitUserPrompt) at the point it was last actually unlocked,
// used as a cheap monotonic turn counter rather than tracking a separate one.
type WarmSkillEntry = {
  moduleName: string;
  skillId: string;
  tools: ToolDefinition[];
  lastUsedTurn: number;
};

type PersistedChatSession = {
  messages: ChatMessage[];
  composer: string;
  pendingContinuation: PendingContinuation | null;
  // Optional so older persisted sessions (saved before this existed) still parse fine.
  warmSkills?: WarmSkillEntry[];
};

type OrganizerItemKind = "note" | "todo" | "follow-up" | "waiting-on" | "idea" | "reminder";
type OrganizerItemStatus = "open" | "active" | "done" | "archived";
type WorkObjectiveStatus = "open" | "active" | "blocked" | "done" | "archived";
type WorkScopeStatus = "open" | "active" | "blocked" | "done" | "archived";
type OrganizerTimingState = "overdue" | "upcoming" | "no-dates";

type WorkScope = {
  id: string;
  title: string;
  scope: string;
  status: WorkScopeStatus;
  parentScopeId?: string;
  subjects: string[];
  notes: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  targetAt?: string;
  linkedOrganizerItemIds: string[];
  linkedWorkItemIds: string[];
  linkedAssetIds: string[];
};

type WorkObjective = {
  id: string;
  title: string;
  scope: string;
  status: WorkObjectiveStatus;
  subjects: string[];
  notes: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  targetAt?: string;
  linkedOrganizerItemIds: string[];
  linkedWorkItemIds: string[];
  linkedAssetIds: string[];
};

type OrganizerItem = {
  id: string;
  kind: OrganizerItemKind;
  title: string;
  details: string;
  status: OrganizerItemStatus;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  dueAt?: string;
  followUpAt?: string;
  linkedWorkItemIds: string[];
  objectiveIds: string[];
  scopeIds: string[];
};

type SweepChecklistCategory = "do-now" | "blocked" | "follow-up";
type SweepChecklistStatus = "pending" | "completed" | "ignored";

type SweepChecklistItem = {
  id: string;
  title: string;
  reason: string;
  category: SweepChecklistCategory;
  status: SweepChecklistStatus;
  organizerItemId?: string;
  scopeId?: string;
  dueAt?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  ignoredAt?: string;
  fingerprint: string;
};

type SweepStatusUpdate = {
  id: string;
  title: string;
  summary: string;
  scopeId?: string;
};

type SweepReview = {
  id: string;
  createdAt: string;
  updatedAt: string;
  statusUpdates: SweepStatusUpdate[];
  checklist: SweepChecklistItem[];
  ignoredFingerprints: string[];
};

type OrganizerStore = {
  version: 1;
  projectId: string;
  items: OrganizerItem[];
  scopes?: WorkScope[];
  objectives: WorkObjective[];
  sweepReview?: SweepReview;
};

type WorkScopeInput = {
  id?: string;
  title: string;
  scope?: string;
  status?: WorkScopeStatus;
  parentScopeId?: string;
  subjects?: string[];
  notes?: string;
  tags?: string[];
  targetAt?: string;
  linkedOrganizerItemIds?: string[];
  linkedWorkItemIds?: string[];
  linkedAssetIds?: string[];
};

type WorkObjectiveInput = {
  id?: string;
  title: string;
  scope?: string;
  status?: WorkObjectiveStatus;
  subjects?: string[];
  notes?: string;
  tags?: string[];
  targetAt?: string;
  linkedOrganizerItemIds?: string[];
  linkedWorkItemIds?: string[];
  linkedAssetIds?: string[];
};

type OrganizerItemInput = {
  id?: string;
  kind?: OrganizerItemKind;
  title: string;
  details?: string;
  status?: OrganizerItemStatus;
  tags?: string[];
  dueAt?: string;
  followUpAt?: string;
  linkedWorkItemIds?: string[];
  objectiveIds?: string[];
  scopeIds?: string[];
};

type SweepChecklistItemInput = {
  id?: string;
  title: string;
  reason: string;
  category: SweepChecklistCategory;
  organizerItemId?: string;
  scopeId?: string;
  dueAt?: string;
};

type SweepStatusUpdateInput = {
  id?: string;
  title: string;
  summary: string;
  scopeId?: string;
};

type AgentRunResult = {
  assistantText: string;
  lastToolMessages: string[];
  pending: PendingContinuation | null;
  shouldNavigate: boolean;
  // Skills unlocked (via use_skill) at any point during this run — submitUserPrompt folds these
  // into the persisted warm-skill cache. See mergeWarmSkills/pruneWarmSkills.
  usedSkills: Array<{ moduleName: string; skillId: string; tools: ToolDefinition[] }>;
};

type AgentProgressEvent =
  | { kind: "status"; text: string }
  | { kind: "tool_call"; name: string; arguments: string }
  | { kind: "tool_result"; name: string; text: string };

const RESOURCE_TYPE_VALUES: Resource["type"][] = [
  "s3-object",
  "s3-prefix",
  "dynamodb",
  "api",
  "other",
];

const RESOURCE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    type: { type: "string", enum: RESOURCE_TYPE_VALUES },
    bucket: { type: "string" },
    key: { type: "string" },
    table: { type: "string" },
    region: { type: "string" },
    endpoint: { type: "string" },
    mimeType: { type: "string" },
    meta: { type: "object", additionalProperties: true },
  },
  required: ["id", "label", "type"],
  additionalProperties: false,
} as const;

type MarkdownFileInput = {
  path: string;
  content: string;
  mimeType?: string;
};


type WorkKind = "task" | "event" | "task-event" | "milestone";
type WorkStatus = "open" | "in-progress" | "blocked" | "done" | "archived";
type WorkPriority = "low" | "normal" | "high" | "urgent";

type WorkAttachment = {
  id: string;
  name: string;
  bucket: string;
  key: string;
  size: number;
  contentType?: string;
  uploadedAt: string;
  uploadedBy?: string;
};

type WorkItem = {
  id: string;
  kind: WorkKind;
  title: string;
  description: string;
  notes: string;
  status: WorkStatus;
  priority: WorkPriority;
  assignee?: string;
  tags: string[];
  repeatable: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy?: string;
  attachments: WorkAttachment[];
  startAt?: string;
  durationDays?: number;
  allDay: boolean;
  location?: string;
  progress: number;
  dependencies: string[];
  lane?: string;
};

type WorkStore = {
  version: 1;
  projectId: string;
  items: WorkItem[];
};

type WorkItemInput = Partial<WorkItem> & {
  title: string;
  dependencyTitles?: string[];
};

const DEFAULT_MODEL = "gpt-5.4-mini";
type ModelOption = {
  id: string;
  label: string;
  price: string;
};

const MODEL_OPTIONS: Array<{ group: string; options: ModelOption[] }> = [
  {
    group: "Frontier",
    options: [
      {
        id: "gpt-5.5",
        label: "GPT-5.5 - frontier, highest cost",
        price: "Input $5.00 / Cached $0.50 / Output $30.00 per 1M",
      },
      {
        id: "gpt-5.4",
        label: "GPT-5.4 - frontier value",
        price: "Input $2.50 / Cached $0.25 / Output $15.00 per 1M",
      },
      {
        id: "gpt-5-Agent",
        label: "GPT-5-Agent - coding agent",
        price: "Input $1.25 / Cached $0.125 / Output $10.00 per 1M",
      },
    ],
  },
  {
    group: "Budget",
    options: [
      {
        id: "gpt-5.4-mini",
        label: "GPT-5.4 mini - default, strong budget agent",
        price: "Input $0.75 / Cached $0.075 / Output $4.50 per 1M",
      },
      {
        id: "gpt-5.4-nano",
        label: "GPT-5.4 nano - fast/simple tasks",
        price: "Input $0.20 / Cached $0.02 / Output $1.25 per 1M",
      },
      {
        id: "gpt-5-mini",
        label: "GPT-5 mini - older cheap reasoning",
        price: "Input $0.25 / Cached $0.025 / Output $2.00 per 1M",
      },
      {
        id: "gpt-5-nano",
        label: "GPT-5 nano - cheapest legacy option",
        price: "Input $0.05 / Cached $0.005 / Output $0.40 per 1M",
      },
      {
        id: "gpt-4o-mini",
        label: "GPT-4o mini - very cheap compatibility",
        price: "Input $0.15 / Cached input not shown / Output $0.60 per 1M",
      },
    ],
  },
] as const;
const FLAT_MODEL_OPTIONS = MODEL_OPTIONS.flatMap((group) => group.options);
const DEFAULT_TITLE = "Agent Chat";
const TOOL_ITERATION_LIMIT = 20;
// Raised from 18/24000/2800 after log inspection showed real sessions hitting the old item cap on
// essentially every single turn — even a few back-and-forth exchanges plus one skill discovery
// cycle (list_skills/use_skill/get_*_spec) blew past 18 items, so compaction fired constantly and
// kept re-summarizing the same older turns down to ~240-char lines. That buried a user instruction
// containing the actual content they wanted written (e.g. "create tests for an ESD spec with 3
// modules") behind terse restated status updates, and the agent kept re-discovering the skill
// from scratch each turn instead of ever reaching the write step. These are generous enough to
// hold a full read-modify-write cycle against a real test-manager YAML spec (which can run tens of
// KB) without truncating mid-task.
const BROWSER_CONTEXT_ITEM_LIMIT = 80;
const BROWSER_CONTEXT_CHAR_BUDGET = 160000;
const BROWSER_CONTEXT_SUMMARY_LIMIT = 6000;
// A skill stays "warm" (its tools stay in the active set without re-discovery) for this many turns
// since it was last actually used, capped to this many skills at once so a long, topically varied
// session can't just regrow back into "every tool always loaded." Starting guesses — worth tuning
// against real usage (e.g. via the agent-harness/log-server) rather than treating as final.
const SKILL_WARM_TURN_WINDOW = 12;
const SKILL_WARM_MAX_COUNT = 4;
const DEFAULT_PROMPT = [
  "You are the agent for a browser-based project workspace. Help the user build, inspect, and operate it.",
  "Act through tools. Never claim a change happened unless the tool call succeeded; read errors and change approach.",
  "Each loaded module below has an exact name in backticks — that exact string is the moduleName argument to list_skills and use_skill, never its display name. Example: list_skills(\"module-work-manager\") returns its skills and mounted instance ids; use_skill(\"module-work-manager\", \"manage-work-items\") then returns the full prompt and tools for that one skill.",
  "Never edit a module's backing files directly through the shell — go through its own skill instead.",
  "For anything outside this workspace (general knowledge, \"find a site for X\"), use use_skill(\"module-core\", \"web-search\") rather than searching project data that was never meant to contain it.",
  "If a skill says something isn't available, tell the user why instead of pretending it worked.",
  "When your answer relies on a web search result, name or link the source. Keep answers concise.",
  "Explain what you changed and why.",
].join(" ");

// Dedupes the live skill registry down to one entry per module *type* for display — a module can
// have several mounted instances (two Work Manager slots, say), but its skill descriptions are a
// property of the code, identical across instances, so listing it once with `module-core` pinned
// first keeps the always-on prompt from repeating itself as more instances get added.
function uniqueModuleSkillEntries(moduleSkills: ReadonlyMap<string, AgentModuleSkills>): AgentModuleSkills[] {
  const byModuleName = new Map<string, AgentModuleSkills>();
  for (const entry of moduleSkills.values()) {
    if (!byModuleName.has(entry.moduleName)) byModuleName.set(entry.moduleName, entry);
  }
  return [...byModuleName.values()].sort((a, b) =>
    a.moduleName === "module-core" ? -1 : b.moduleName === "module-core" ? 1 : a.moduleName.localeCompare(b.moduleName)
  );
}

const WORK_ITEM_INPUT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    kind: { type: "string", enum: ["task", "event", "task-event", "milestone"] },
    title: { type: "string" },
    description: { type: "string" },
    notes: { type: "string" },
    status: { type: "string", enum: ["open", "in-progress", "blocked", "done", "archived"] },
    priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
    assignee: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    repeatable: { type: "boolean" },
    startAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date." },
    durationDays: { type: "integer", minimum: 0 },
    allDay: { type: "boolean" },
    location: { type: "string" },
    progress: { type: "number", minimum: 0, maximum: 100 },
    dependencies: { type: "array", items: { type: "string" }, description: "Work item ids this item depends on." },
    dependencyTitles: { type: "array", items: { type: "string" }, description: "Dependency titles to resolve to ids during this operation." },
    lane: { type: "string" },
  },
  required: ["title"],
  additionalProperties: false,
} as const;

const WORK_ITEM_PATCH_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["task", "event", "task-event", "milestone"] },
    title: { type: "string" },
    description: { type: "string" },
    notes: { type: "string" },
    status: { type: "string", enum: ["open", "in-progress", "blocked", "done", "archived"] },
    priority: { type: "string", enum: ["low", "normal", "high", "urgent"] },
    assignee: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    repeatable: { type: "boolean" },
    startAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date. Empty string clears the date." },
    durationDays: { type: "integer", minimum: 0 },
    allDay: { type: "boolean" },
    location: { type: "string" },
    progress: { type: "number", minimum: 0, maximum: 100 },
    dependencies: { type: "array", items: { type: "string" } },
    dependencyTitles: { type: "array", items: { type: "string" } },
    lane: { type: "string" },
  },
  additionalProperties: false,
} as const;

const ORGANIZER_ITEM_INPUT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    kind: { type: "string", enum: ["note", "todo", "follow-up", "waiting-on", "idea", "reminder"] },
    title: { type: "string" },
    details: { type: "string" },
    status: { type: "string", enum: ["open", "active", "done", "archived"] },
    tags: { type: "array", items: { type: "string" } },
    dueAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date." },
    followUpAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date." },
    linkedWorkItemIds: { type: "array", items: { type: "string" } },
    objectiveIds: { type: "array", items: { type: "string" } },
    scopeIds: { type: "array", items: { type: "string" } },
  },
  required: ["title"],
  additionalProperties: false,
} as const;

const WORK_SCOPE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    scope: { type: "string", description: "What this scope covers and why it matters." },
    status: { type: "string", enum: ["open", "active", "blocked", "done", "archived"] },
    parentScopeId: { type: "string", description: "Optional upstream scope id. Omit for top-level scopes." },
    subjects: { type: "array", items: { type: "string" }, description: "Major subjects or workstreams under this scope." },
    notes: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    targetAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date." },
    linkedOrganizerItemIds: { type: "array", items: { type: "string" } },
    linkedWorkItemIds: { type: "array", items: { type: "string" } },
    linkedAssetIds: { type: "array", items: { type: "string" } },
  },
  required: ["title"],
  additionalProperties: false,
} as const;

const WORK_SCOPE_PATCH_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    scope: { type: "string" },
    status: { type: "string", enum: ["open", "active", "blocked", "done", "archived"] },
    parentScopeId: { type: "string", description: "Optional upstream scope id. Empty string clears the parent." },
    subjects: { type: "array", items: { type: "string" } },
    notes: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    targetAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date. Empty string clears the date." },
    linkedOrganizerItemIds: { type: "array", items: { type: "string" } },
    linkedWorkItemIds: { type: "array", items: { type: "string" } },
    linkedAssetIds: { type: "array", items: { type: "string" } },
  },
  additionalProperties: false,
} as const;

const SWEEP_STATUS_UPDATE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string", description: "Plain-language work area name." },
    summary: { type: "string", description: "One useful status update in simple language. Avoid talking about graph structure or data shape." },
    scopeId: { type: "string" },
  },
  required: ["title", "summary"],
  additionalProperties: false,
} as const;

const SWEEP_CHECKLIST_ITEM_INPUT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    reason: { type: "string", description: "One-line reason this is worth doing, blocked, or followed up." },
    category: { type: "string", enum: ["do-now", "blocked", "follow-up"] },
    organizerItemId: { type: "string", description: "Organizer item id when this checklist entry corresponds to a real organizer item." },
    scopeId: { type: "string" },
    dueAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date." },
  },
  required: ["title", "reason", "category"],
  additionalProperties: false,
} as const;

const WORK_OBJECTIVE_INPUT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    scope: { type: "string", description: "What this objective covers and why it matters." },
    status: { type: "string", enum: ["open", "active", "blocked", "done", "archived"] },
    subjects: { type: "array", items: { type: "string" }, description: "Major subjects or workstreams under the objective." },
    notes: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    targetAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date." },
    linkedOrganizerItemIds: { type: "array", items: { type: "string" } },
    linkedWorkItemIds: { type: "array", items: { type: "string" } },
    linkedAssetIds: { type: "array", items: { type: "string" } },
  },
  required: ["title"],
  additionalProperties: false,
} as const;

const WORK_OBJECTIVE_PATCH_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    scope: { type: "string" },
    status: { type: "string", enum: ["open", "active", "blocked", "done", "archived"] },
    subjects: { type: "array", items: { type: "string" } },
    notes: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    targetAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date. Empty string clears the date." },
    linkedOrganizerItemIds: { type: "array", items: { type: "string" } },
    linkedWorkItemIds: { type: "array", items: { type: "string" } },
    linkedAssetIds: { type: "array", items: { type: "string" } },
  },
  additionalProperties: false,
} as const;

const ORGANIZER_ITEM_PATCH_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["note", "todo", "follow-up", "waiting-on", "idea", "reminder"] },
    title: { type: "string" },
    details: { type: "string" },
    status: { type: "string", enum: ["open", "active", "done", "archived"] },
    tags: { type: "array", items: { type: "string" } },
    dueAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date. Empty string clears the date." },
    followUpAt: { type: "string", description: "ISO timestamp or YYYY-MM-DD date. Empty string clears the date." },
    linkedWorkItemIds: { type: "array", items: { type: "string" } },
    objectiveIds: { type: "array", items: { type: "string" } },
    scopeIds: { type: "array", items: { type: "string" } },
  },
  additionalProperties: false,
} as const;

const ORGANIZER_TIMING_STATE_SCHEMA = {
  type: "string",
  enum: ["overdue", "upcoming", "no-dates"],
} as const;

// Always sent to the model on every request, regardless of what's mounted in the project. Keep
// this to genuinely generic, module-agnostic capabilities (workspace structure, local runtime,
// project assets) — anything specific to one kind of module's data belongs in that module's own
// registered AgentSkill instead (see useRegisterAgentSkills), surfaced on demand via use_skill.
const CORE_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    name: "list_skills",
    description: "List the skills one loaded module offers and which mounted instances currently provide them. moduleName must be one of the exact names given in the loaded-modules list (e.g. \"module-work-manager\"), not its display name. Call this before use_skill whenever you're about to act on something specific.",
    parameters: {
      type: "object",
      properties: { moduleName: { type: "string", description: "The exact moduleName from the loaded-modules list, e.g. \"module-core\" or \"module-work-manager\"." } },
      required: ["moduleName"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "use_skill",
    description: "Fetch the full prompt and tool definitions for one skill id returned by list_skills for that same moduleName. The returned tools become callable for the rest of this run. Example: use_skill(\"module-core\", \"web-search\").",
    parameters: {
      type: "object",
      properties: {
        moduleName: { type: "string", description: "The same moduleName passed to list_skills." },
        skillId: { type: "string", description: "A skill id from list_skills(moduleName)." },
      },
      required: ["moduleName", "skillId"],
      additionalProperties: false,
    },
    strict: true,
  },
];

const WORKSPACE_SKILL_TOOLS: AgentSkillToolDefinition[] = [
  {
    type: "function",
    name: "get_workspace_summary",
    description: "Read the active project's root config, slot tree, and high-level workspace status.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "get_appspace_context",
    description: "Return the current browser appspace context snapshot that is also published to the local bridge when enabled.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "get_root_config",
    description: "Return the full active root config JSON so the agent can inspect exact structure and module metadata.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "list_registered_resources",
    description: "List resources currently registered across the loaded module tree.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "list_available_modules",
    description: "List published modules available in the picker so the agent can choose a module to add or swap in.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "list_slot_tree",
    description: "Return the active app-space slot tree with full slot paths, module bundle keys, metadata, resources, and child counts.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "focus_slot",
    description: "Navigate the browser to a project if needed, then scroll to and highlight a specific slot path in the current app-space.",
    parameters: {
      type: "object",
      properties: {
        slotPath: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
        },
        bucket: { type: "string" },
        configPath: { type: "string" },
      },
      required: ["slotPath"],
      additionalProperties: false,
    },
  },
];

const LOCAL_RUNTIME_SKILL_TOOLS: AgentSkillToolDefinition[] = [
  {
    type: "function",
    name: "list_workspace_files",
    description: "List files and directories from the local workspace bridge.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        recursive: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 1000 },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "read_workspace_file",
    description: "Read a file from the local workspace bridge.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        encoding: { type: "string", enum: ["utf8", "base64"] },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "write_workspace_file",
    description: "Write a file through the local workspace bridge.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        encoding: { type: "string", enum: ["utf8", "base64"] },
        mode: { type: "string", enum: ["overwrite", "append"] },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "run_workspace_command",
    description: "Run a shell command through the local workspace bridge.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        timeoutMs: { type: "integer", minimum: 100, maximum: 600000 },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "execute_tcp_command",
    description: "Open a raw TCP connection through the local workspace bridge, optionally send a command, and read the response. Useful for SCPI/LAN instruments such as oscilloscopes and power supplies.",
    parameters: {
      type: "object",
      properties: {
        host: { type: "string" },
        port: { type: "integer", minimum: 1, maximum: 65535 },
        command: { type: "string" },
        appendNewline: { type: "boolean" },
        newline: { type: "string", enum: ["lf", "crlf", "none"] },
        readMode: { type: "string", enum: ["once", "until-timeout", "until-marker"] },
        readUntil: { type: "string" },
        timeoutMs: { type: "integer", minimum: 100, maximum: 600000 },
        quietMs: { type: "integer", minimum: 50, maximum: 10000 },
        sendDelayMs: { type: "integer", minimum: 0, maximum: 10000 },
        encoding: { type: "string", enum: ["utf8", "base64", "hex"] },
      },
      required: ["host"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "execute_http_request",
    description: "Make an HTTP request through the local workspace bridge. Useful for local HTTP-mode instrument adapters (e.g. a camera or capture server listening on 127.0.0.1) that don't speak raw SCPI/TCP.",
    parameters: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] },
        url: { type: "string" },
        headers: { type: "object", additionalProperties: { type: "string" } },
        body: { type: "string" },
        timeoutMs: { type: "integer", minimum: 1, maximum: 120000 },
        encoding: { type: "string", enum: ["utf8", "base64"] },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "get_python_environment",
    description: "Inspect the managed local Python environment and its approved dependency allowlist.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "check_python_dependencies",
    description: "Check whether approved Python packages are already installed in the managed environment.",
    parameters: {
      type: "object",
      properties: {
        packages: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
        },
      },
      required: ["packages"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "install_python_dependencies",
    description: "Install approved, pinned Python packages into the managed environment. Fails for packages outside the allowlist.",
    parameters: {
      type: "object",
      properties: {
        packages: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 20,
        },
      },
      required: ["packages"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "run_python_script",
    description: "Run a Python script through the managed local Python environment.",
    parameters: {
      type: "object",
      properties: {
        script: { type: "string" },
        cwd: { type: "string" },
        timeoutMs: { type: "integer", minimum: 100, maximum: 600000 },
      },
      required: ["script"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "extract_pdf_text",
    description: "Extract text from a PDF file through the local workspace bridge.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        maxPages: { type: "integer", minimum: 1, maximum: 500 },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

const PROJECT_ASSETS_SKILL_TOOLS: AgentSkillToolDefinition[] = [
  {
    type: "function",
    name: "list_project_assets",
    description: "List project asset records from the central asset store. Uses tokenized matching over labels, paths, mime types, and metadata.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "read_project_asset",
    description: "Read the content of a text-like project asset by assetId or path. Works for html, markdown, txt, json, csv, xml, and similar text assets.",
    parameters: {
      type: "object",
      properties: {
        assetId: { type: "string" },
        path: { type: "string" },
        maxChars: { type: "integer", minimum: 200, maximum: 200000 },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "create_text_asset",
    description: "Create a new text-like project asset in the central asset store from inline content.",
    parameters: {
      type: "object",
      properties: {
        label: { type: "string" },
        filename: { type: "string" },
        content: { type: "string" },
        mimeType: { type: "string" },
        meta: { type: "object", additionalProperties: true },
      },
      required: ["label", "filename", "content"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "import_workspace_file_as_asset",
    description: "Import a file from the local bridge workspace into the project's central asset store.",
    parameters: {
      type: "object",
      properties: {
        workspacePath: { type: "string" },
        label: { type: "string" },
        filename: { type: "string" },
        mimeType: { type: "string" },
        meta: { type: "object", additionalProperties: true },
      },
      required: ["workspacePath"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "export_project_asset_to_workspace",
    description: "Export a central project asset to a file in the local bridge workspace so the local runtime can inspect or modify it.",
    parameters: {
      type: "object",
      properties: {
        assetId: { type: "string" },
        path: { type: "string" },
        workspacePath: { type: "string" },
      },
      required: ["workspacePath"],
      additionalProperties: false,
    },
  },
];

const SLOT_MANAGEMENT_SKILL_TOOLS: AgentSkillToolDefinition[] = [
  {
    type: "function",
    name: "upsert_root_slot",
    description: "Create or update ONE top-level child slot in the active root config using a published module. Has no children of its own — to nest something under the slot this creates, call upsert_slot separately with parentSlotPath: [slotId].",
    parameters: {
      type: "object",
      properties: {
        moduleName: { type: "string" },
        slotId: { type: "string" },
        title: { type: "string" },
        meta: { type: "object", additionalProperties: true },
        resources: {
          type: "array",
          items: RESOURCE_SCHEMA,
        },
      },
      required: ["moduleName", "slotId"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "remove_root_slot",
    description: "Remove a top-level child slot from the active root config.",
    parameters: {
      type: "object",
      properties: {
        slotId: { type: "string" },
      },
      required: ["slotId"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "upsert_slot",
    description: "Create or update a slot anywhere in the active app-space tree. Parent path defaults to the root. Each entry in children needs its own moduleName (or an already-resolved app.bucket/app.key) and gets resolved the same way this call's own moduleName does — a multi-level tree can be built in one call this way, one moduleName per level, no need to look up bucket/key yourself.",
    parameters: {
      type: "object",
      properties: {
        parentSlotPath: {
          type: "array",
          items: { type: "string" },
        },
        slotId: { type: "string" },
        moduleName: { type: "string" },
        title: { type: "string" },
        meta: { type: "object", additionalProperties: true },
        resources: {
          type: "array",
          items: RESOURCE_SCHEMA,
        },
        children: {
          type: "array",
          items: { type: "object", additionalProperties: true },
        },
        replaceChildren: { type: "boolean" },
      },
      required: ["slotId"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "remove_slot",
    description: "Remove a slot anywhere in the active app-space tree by its full slot path.",
    parameters: {
      type: "object",
      properties: {
        slotPath: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
        },
      },
      required: ["slotPath"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "update_root_config",
    description: "Update root-level app-space settings like title/meta, resources, and theme using the existing ModuleConfig contract.",
    parameters: {
      type: "object",
      properties: {
        moduleName: { type: "string" },
        meta: { type: "object", additionalProperties: true },
        resources: {
          type: "array",
          items: RESOURCE_SCHEMA,
        },
        replaceResources: { type: "boolean" },
        theme: {
          type: "object",
          properties: {
            cssKey: { type: "string" },
            cssBucket: { type: "string" },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
];

const WEB_SEARCH_SKILL_TOOLS: AgentSkillToolDefinition[] = [
  {
    type: "web_search",
  } as unknown as AgentSkillToolDefinition,
];

const ORGANIZER_SKILL_TOOLS: AgentSkillToolDefinition[] = [
  {
    type: "function",
    name: "get_organizer_overview",
    description: "Return one coherent organizer board snapshot with the work-scope graph, board-visible organizer items, hidden scope duplicates, unassigned items, and per-scope linked items. Prefer this for explanations, counts, and organizer sweeps.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "list_work_scopes",
    description: "List work scope graph nodes. A scope may have an upstream parentScopeId and downstream child scopes.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        status: { type: "string", enum: ["open", "active", "blocked", "done", "archived"] },
        parentScopeId: { type: "string" },
        includeArchived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "list_work_scope_index",
    description: "Return a compact index of all visible work scope graph nodes. Use this when the agent has no context and needs to choose a starting scope.",
    parameters: {
      type: "object",
      properties: {
        includeArchived: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "search_work_scope_graph",
    description: "Search work scope titles, excerpts, subjects, tags, and linked organizer item text. Returns compact candidate records without full content.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        includeArchived: { type: "boolean" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "get_work_scope_context",
    description: "Expand graph context around a selected work scope, including upstream chain, downstream subtree, and linked organizer items.",
    parameters: {
      type: "object",
      properties: {
        scopeId: { type: "string" },
        direction: { type: "string", enum: ["self", "upstream", "downstream", "both"] },
        depth: { type: "integer", minimum: 0, maximum: 20 },
        includeLinkedItems: { type: "boolean" },
      },
      required: ["scopeId"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "create_work_scopes",
    description: "Create one or more work scope graph nodes. Use parentScopeId to place a scope under an upstream scope.",
    parameters: {
      type: "object",
      properties: {
        scopes: {
          type: "array",
          minItems: 1,
          items: WORK_SCOPE_INPUT_SCHEMA,
        },
      },
      required: ["scopes"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "replace_organizer_store",
    description: "Replace the organizer graph and organizer items in one operation. Use only for explicit reset/import/test-data requests.",
    parameters: {
      type: "object",
      properties: {
        scopes: {
          type: "array",
          items: WORK_SCOPE_INPUT_SCHEMA,
        },
        items: {
          type: "array",
          items: ORGANIZER_ITEM_INPUT_SCHEMA,
        },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "update_work_scope",
    description: "Update a work scope graph node, including reparenting it with parentScopeId.",
    parameters: {
      type: "object",
      properties: {
        scopeId: { type: "string" },
        patch: WORK_SCOPE_PATCH_SCHEMA,
      },
      required: ["scopeId", "patch"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "archive_work_scope",
    description: "Archive a work scope graph node by id.",
    parameters: {
      type: "object",
      properties: {
        scopeId: { type: "string" },
      },
      required: ["scopeId"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "list_organizer_items",
    description: "List organizer memory items stored for this chat module instance. Supports text, kind, status, and semantic timing filters such as overdue or upcoming.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        kind: { type: "string", enum: ["note", "todo", "follow-up", "waiting-on", "idea", "reminder"] },
        status: { type: "string", enum: ["open", "active", "done", "archived"] },
        timingState: ORGANIZER_TIMING_STATE_SCHEMA,
        includeArchived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "create_organizer_items",
    description: "Create one or more organizer memory items such as notes, todos, follow-ups, reminders, or waiting-on entries.",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          minItems: 1,
          items: ORGANIZER_ITEM_INPUT_SCHEMA,
        },
      },
      required: ["items"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "update_organizer_item",
    description: "Update an existing organizer memory item by id.",
    parameters: {
      type: "object",
      properties: {
        itemId: { type: "string" },
        patch: ORGANIZER_ITEM_PATCH_SCHEMA,
      },
      required: ["itemId", "patch"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "delete_organizer_item",
    description: "Delete an organizer memory item by id.",
    parameters: {
      type: "object",
      properties: {
        itemId: { type: "string" },
      },
      required: ["itemId"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function",
    name: "batch_update_organizer_items",
    description: "Update several organizer memory items in one call using the same patch.",
    parameters: {
      type: "object",
      properties: {
        itemIds: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
        },
        patch: ORGANIZER_ITEM_PATCH_SCHEMA,
      },
      required: ["itemIds", "patch"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "mark_organizer_items_complete",
    description: "Mark one or more organizer memory items complete by setting their status to done.",
    parameters: {
      type: "object",
      properties: {
        itemIds: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
        },
      },
      required: ["itemIds"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "upsert_sweep_review",
    description: "Create or update the single persisted organizer sweep review. Carries forward pending checklist items, appends new useful entries, and preserves ignored entries so they stay hidden.",
    parameters: {
      type: "object",
      properties: {
        statusUpdates: {
          type: "array",
          items: SWEEP_STATUS_UPDATE_INPUT_SCHEMA,
        },
        checklist: {
          type: "array",
          items: SWEEP_CHECKLIST_ITEM_INPUT_SCHEMA,
        },
      },
      required: ["statusUpdates", "checklist"],
      additionalProperties: false,
    },
  },
];

// Change requests for the app itself go to the agent worker (see AGENT_WORKER_PLAN.md in the repo):
// a separate coding agent takes each one off an SQS queue, implements it completely, publishes it,
// opens a GitHub PR and sends a push notification to the phone that submitted it.
const CHANGE_REQUEST_SKILL_TOOLS: AgentSkillToolDefinition[] = [
  {
    type: "function",
    name: "submit_change_request",
    description:
      "Queue a change request for the app itself (new module, module change, fix, instructions update) for the coding agent. " +
      "Only call this after you've read the final request back to the user and they've explicitly said to submit it.",
    parameters: {
      type: "object",
      properties: {
        request: {
          type: "string",
          description:
            "The complete request: the user's own description first, as close to their words as possible, then a 'Clarifications' section with everything the conversation established.",
        },
      },
      required: ["request"],
      additionalProperties: false,
    },
    strict: true,
  },
];

// Sent on every run, separately from the system prompt (which a chat instance can replace in its
// settings), so app-change requests always reach the coding agent.
const CHANGE_REQUEST_ROUTING_RULE =
  "When the user asks for a change to the app itself (a new module, a new feature, or a change or fix to how a module works or looks), that's a change request: call use_skill(\"module-core\", \"change-requests\") and follow it. Don't record it as an organizer item, and don't try to build it yourself with other tools.";

const CHANGE_REQUEST_SKILL_PROMPT = [
  "Use this when the user wants the app itself changed: a new module, a change or fix to a module, new behavior, or updated agent instructions. You don't make these changes yourself.",
  "A separate, more capable coding agent takes each submitted request off a queue and implements it completely without asking any questions. It then publishes the change, opens a GitHub PR, and sends a notification to the user's phone. So the request has to stand on its own.",
  "",
  "1. Make sure the request is clear on: what should change and where (which module or modules, or a new module), the behavior the user wants, and what \"working\" looks like. Ask only about what's genuinely unclear from what the user said; if it's already clear, ask nothing. You can use the workspace tools (list_available_modules, list_slot_tree) to name modules correctly.",
  "2. Write the request: the user's own description first, as close to their words as possible, then a \"Clarifications\" section with everything the conversation established (modules involved, specifics, edge cases, what done looks like). If it continues earlier work, say which feature or PR (the user may give a PR number from a notification). Don't prescribe implementation details the user didn't ask for.",
  "3. Show the user the full request and ask whether to submit it.",
  "4. Call submit_change_request only after the user explicitly says yes. Never submit on your own initiative.",
  "",
  "After submitting, tell the user it's queued and that a notification will arrive when it's done. There's no status to check in the meantime.",
].join("\n");

// Platform capabilities that aren't owned by any mountable module — workspace/slot introspection,
// local-runtime device access, the project's central asset store, slot/root-config management, and
// web search. Registered under moduleName "module-core" (the real npm package name every module
// already depends on) rather than a made-up identifier, and kept separate from this component's own
// "module-agent-chat" registration below — see the registration call further down for why both live
// here even though only one of them is actually about this module.
const MODULE_CORE_SKILLS: AgentSkill[] = [
  {
    id: "workspace",
    description: "Inspect the project's structure — slot tree, root config, registered resources, published modules.",
    prompt: "Use get_workspace_summary for a quick orientation, get_root_config for the exact JSON, list_slot_tree for full slot paths and bundle keys before calling any tool that needs a slotPath, list_registered_resources/list_available_modules to see what's registered or installable, and get_appspace_context for the same snapshot also published to the local bridge.",
    tools: WORKSPACE_SKILL_TOOLS,
  },
  {
    id: "local-runtime",
    description: "Local file/shell/Python/TCP/HTTP access on the developer's machine.",
    prompt: "These tools only work once the user has turned on local runtime in Settings — check get_workspace_summary or just try a call; if it fails because local runtime is disabled, tell the user rather than pretending it worked. Use run_workspace_command for shell (body only, no powershell/sh prefix — on Windows the bridge runs it in PowerShell) and the managed Python tools instead of shell-embedded Python — the raw shell here is not guaranteed to have python/python3 on PATH even when the managed Python environment does. Use execute_tcp_command for SCPI/LAN instruments. To download anything from a URL (a sample file, a PDF, an image), call execute_http_request directly rather than shell/curl/python one-liners — it fetches the URL itself (local device adapters and plain internet URLs alike) and hands back the bytes, which you can then pass to write_workspace_file or import_workspace_file_as_asset.",
    tools: LOCAL_RUNTIME_SKILL_TOOLS,
  },
  {
    id: "assets",
    description: "The project's central asset store — list, read, create, import, export.",
    prompt: "Use these tools to work with the project's central asset store — a shared, versioned file store separate from any one module's own data. list_project_assets/read_project_asset for lookup and reading text-like assets; create_text_asset for new inline text content; import_workspace_file_as_asset to pull a local bridge file in; export_project_asset_to_workspace to write one back out to disk for local inspection. Prefer this store over the local bridge workspace for anything meant to persist as part of the project rather than the developer's machine.",
    tools: PROJECT_ASSETS_SKILL_TOOLS,
  },
  {
    id: "slot-management",
    description: "Add, remove, or reconfigure slots anywhere in the layout, and root-level settings.",
    prompt: "These tools change the app's structure itself — adding/removing/reconfiguring slots (upsert_slot/upsert_root_slot/remove_slot/remove_root_slot) and root-level settings like title, resources, and theme (update_root_config). This is different from operating on a module's own data once it's already in place; only reach for these when the user is explicitly asking to add, remove, or reconfigure a module in the layout, not when they just want to read or edit what a mounted module already holds. upsert_root_slot creates exactly one top-level slot and nothing else — it does not accept children. To build a multi-level tree under it: first create the root slot with upsert_root_slot, then one upsert_slot(parentSlotPath: [rootSlotId], children: [...]) call — every entry in children, and anything nested inside those (arbitrarily deep), can give its own moduleName instead of a resolved app.bucket/app.key, resolved the same way the call's own top-level moduleName is. So a whole subtree can be populated in that one call; only the root slot itself needs its own separate upsert_root_slot call first. A slot's moduleName must be a real published module (check list_available_modules if unsure) — documentation pages, task items, and similar content are not slots at all; create the one slot for that module once, then use its own skill's tools to populate content inside it.",
    tools: SLOT_MANAGEMENT_SKILL_TOOLS,
  },
  {
    id: "change-requests",
    description: "Request changes to the app itself: new modules, changes or fixes to how a module works. A coding agent implements and publishes them. Use this, not the organizer, for app changes.",
    prompt: CHANGE_REQUEST_SKILL_PROMPT,
    tools: CHANGE_REQUEST_SKILL_TOOLS,
  },
  {
    id: "web-search",
    description: "OpenAI's hosted web search — use for anything outside this workspace.",
    prompt: "Use this for anything outside this workspace — general knowledge, finding an external site, current information. Don't search project data (assets, organizer, module content) for something that was never meant to be there. When your answer relies on a result from this, name or link the source.",
    tools: WEB_SEARCH_SKILL_TOOLS,
  },
];

// This component's own skill — everything else it used to claim (project assets, content slots,
// work manager, task tracker, documentation, slot management) has moved to MODULE_CORE_SKILLS or to
// each owning module's own registration (see useRegisterAgentSkills in work-manager,
// documentation-viewer, document-viewer, links, and webview). Organizer memory is genuinely this
// module instance's own data — a work-scope graph and item list scoped to this chat instance — so
// it's the one thing that actually belongs here.
const AGENT_CHAT_SKILLS: AgentSkill[] = [
  {
    id: "organizer",
    description: "Read and manage this instance's organizer memory: work scopes (the durable graph layer) and organizer items (notes, todos, follow-ups, reminders, waiting-on).",
    prompt: "Work scopes are the durable graph layer for broad-to-narrow work context; each scope can have an upstream parentScopeId and downstream child scopes. With little context, start with list_work_scope_index or search_work_scope_graph, then call get_work_scope_context on the best candidate — or get_organizer_overview for one coherent snapshot of the whole board. Use scopes for work context and organizer items for small notes/todos/reminders/follow-ups/waiting-on entries. Prefer the targeted update tools (update_organizer_item, update_work_scope, batch_update_organizer_items, mark_organizer_items_complete) over replace_organizer_store, which is only for explicit reset/import requests. Before starting a task that will take several steps, record a work scope or a few organizer items naming the plan, and mark each item done as you complete it — if this run is interrupted or picked up again later (by you or the user), check here first instead of assuming nothing has happened.",
    tools: ORGANIZER_SKILL_TOOLS,
  },
];


const C = {
  bg: "#07111f",
  panel: "#0b1728",
  panelAlt: "#0f1e34",
  border: "#1a2c47",
  text: "#e5eefc",
  muted: "#8ba0c2",
  accent: "#5eead4",
  accentStrong: "#14b8a6",
  warning: "#f59e0b",
  danger: "#fda4af",
  userBubble: "#0e243f",
  assistantBubble: "#102033",
  errorBubble: "#341321",
  toolBubble: "#13273d",
};

function extractProjectId(configPath: string, fallback: string): string {
  const match = configPath.match(/(?:^|\/)projects\/([^/]+)/);
  return match?.[1] ?? fallback;
}

function buildStorageKey(projectId: string, moduleId: string) {
  return `auth-shell:agent-chat:${projectId}:${moduleId}:openai-key`;
}

function buildChatSessionKey(configBucket: string, configPath: string, moduleId: string) {
  return `auth-shell:agent-chat:${configBucket}:${configPath}:${moduleId}:session`;
}

function buildBridgeStorageKey(projectId: string, moduleId: string, field: "url" | "token") {
  return `auth-shell:agent-chat:${projectId}:${moduleId}:bridge-${field}`;
}

function buildBridgeWorkspaceRootKey(projectId: string, moduleId: string) {
  return `auth-shell:agent-chat:${projectId}:${moduleId}:bridge-workspace-root`;
}

function buildBridgeEnabledKey(projectId: string, moduleId: string) {
  return `auth-shell:agent-chat:${projectId}:${moduleId}:bridge-enabled`;
}

function safeReadLocalStorage(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function safeWriteLocalStorage(key: string, value: string) {
  try {
    if (!value) {
      window.localStorage.removeItem(key);
      return;
    }
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore local storage failures so the module still works in-memory.
  }
}

function readPersistedChatSession(key: string): PersistedChatSession | null {
  const raw = safeReadLocalStorage(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as PersistedChatSession;
  } catch {
    return null;
  }
}

function persistChatSessionNow(key: string, session: PersistedChatSession) {
  safeWriteLocalStorage(key, JSON.stringify(session));
}

function createMessage(role: ChatMessage["role"], text: string): ChatMessage {
  return {
    id: `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role,
    text,
  };
}

function extractAssistantText(response: ResponsesApiResponse): string {
  if (typeof response.output_text === "string" && response.output_text.trim()) {
    return response.output_text.trim();
  }

  const chunks: string[] = [];
  for (const item of response.output ?? []) {
    if (item.type !== "message") continue;
    const message = item as ResponsesApiMessage;
    if (message.role !== "assistant") continue;
    for (const content of message.content ?? []) {
      if (content.type === "output_text" && typeof content.text === "string") {
        chunks.push(content.text);
      }
    }
  }

  return chunks.join("\n\n").trim();
}

function parseToolArgs<T>(raw: string): T {
  if (!raw.trim()) return {} as T;
  return JSON.parse(raw) as T;
}

function matchesQuery(haystack: string, query: string): boolean {
  if (!query.trim()) return true;
  return haystack.toLowerCase().includes(query.trim().toLowerCase());
}

function normalizeResources(resources: Resource[] | undefined, contextLabel: string): Resource[] | undefined {
  if (!resources?.length) return undefined;
  return resources.map((resource, index) => {
    if (!RESOURCE_TYPE_VALUES.includes(resource.type)) {
      throw new Error(
        `${contextLabel} resource ${index + 1} has invalid type "${String(resource.type)}". ` +
        `Allowed types: ${RESOURCE_TYPE_VALUES.join(", ")}.`,
      );
    }
    if ((resource.type === "s3-object" || resource.type === "s3-prefix") && (!resource.bucket?.trim() || !resource.key?.trim())) {
      throw new Error(`${contextLabel} resource ${resource.id} must include bucket and key for type ${resource.type}.`);
    }
    if (resource.type === "dynamodb" && !resource.table?.trim()) {
      throw new Error(`${contextLabel} resource ${resource.id} must include table for type dynamodb.`);
    }
    return resource;
  });
}

// What a model actually sends for a nested child is usually shaped like the *top-level* arguments
// to upsert_slot itself (moduleName + meta, not a resolved app.bucket/app.key) — every level down a
// tree it builds in one call. ChildSlot itself has no moduleName field, so this widens the accepted
// input shape to include it.
type ChildSlotInput = Omit<ChildSlot, "app" | "children"> & {
  app?: ChildSlot["app"];
  moduleName?: string;
  children?: ChildSlotInput[];
};

function normalizeChildSlots(
  children: ChildSlotInput[] | undefined,
  contextLabel: string,
  registryEntries: ModuleRegistryEntry[],
): ChildSlot[] | undefined {
  if (!children) return undefined;
  return children.map((child, index) => {
    if (!child?.slotId?.trim()) {
      throw new Error(`${contextLabel} child ${index + 1} is missing slotId.`);
    }
    // Resolved the same way upsert_slot/upsert_root_slot resolve their own top-level moduleName —
    // done recursively here so a multi-level tree can be built in one call using moduleName at every
    // level, not just the outermost slot.
    let app = child.app;
    if (!app?.bucket?.trim() || !app?.key?.trim()) {
      if (!child.moduleName?.trim()) {
        throw new Error(
          `${contextLabel} child ${child.slotId} needs either app.bucket/app.key or moduleName so it can be resolved to a published module.`,
        );
      }
      const entry = findModuleEntry(registryEntries, child.moduleName);
      if (!entry) {
        throw new Error(`${contextLabel} child ${child.slotId}: published module not found: ${child.moduleName}`);
      }
      app = { bucket: entry.bundleBucket, key: entry.bundlePath };
    }
    return {
      slotId: child.slotId,
      app,
      meta: child.meta,
      resources: normalizeResources(child.resources, `${contextLabel} child ${child.slotId}`),
      children: normalizeChildSlots(child.children, `${contextLabel} child ${child.slotId}`, registryEntries),
    };
  });
}

function assetSearchScore(asset: AssetRecord, query: string): number {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return 1;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const text = getAssetSearchText(asset);
  let score = 0;
  for (const token of tokens) {
    if (text.includes(token)) score += 10;
  }
  if (text.includes(trimmed)) score += 25;
  if ((asset.label ?? "").toLowerCase().includes(trimmed)) score += 20;
  if ((asset.versions[0]?.key ?? "").toLowerCase().includes(trimmed)) score += 15;
  if ((asset.versions[0]?.mimeType ?? "").toLowerCase().includes(trimmed)) score += 5;
  return score;
}

function isTextLikeAsset(asset: AssetRecord): boolean {
  const version = getCurrentAssetVersion(asset);
  const mime = (version.mimeType ?? "").toLowerCase();
  const key = (version.key ?? "").toLowerCase();
  return (
    mime.startsWith("text/") ||
    mime.includes("json") ||
    mime.includes("xml") ||
    mime.includes("javascript") ||
    mime.includes("typescript") ||
    mime.includes("csv") ||
    key.endsWith(".txt") ||
    key.endsWith(".md") ||
    key.endsWith(".markdown") ||
    key.endsWith(".html") ||
    key.endsWith(".htm") ||
    key.endsWith(".json") ||
    key.endsWith(".csv") ||
    key.endsWith(".xml") ||
    key.endsWith(".js") ||
    key.endsWith(".ts")
  );
}

function basename(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  return parts[parts.length - 1] || path;
}

function guessMimeType(filename: string, fallback = "application/octet-stream"): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".xml")) return "application/xml";
  if (lower.endsWith(".pdf")) return "application/pdf";
  return fallback;
}

function normalizeExternalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function arrayBufferToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.slice(i, i + chunkSize));
  }
  return btoa(binary);
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeAttachmentId(): string {
  const cryptoId = globalThis.crypto?.randomUUID?.();
  return cryptoId ? `att-${cryptoId}` : `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeWorkId(): string {
  const cryptoId = globalThis.crypto?.randomUUID?.();
  return cryptoId ? `work-${cryptoId}` : `work-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeOrganizerItemId(): string {
  const cryptoId = globalThis.crypto?.randomUUID?.();
  return cryptoId ? `org-${cryptoId}` : `org-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeWorkObjectiveId(): string {
  const cryptoId = globalThis.crypto?.randomUUID?.();
  return cryptoId ? `obj-${cryptoId}` : `obj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeWorkScopeId(): string {
  const cryptoId = globalThis.crypto?.randomUUID?.();
  return cryptoId ? `scope-${cryptoId}` : `scope-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeSweepReviewId(): string {
  const cryptoId = globalThis.crypto?.randomUUID?.();
  return cryptoId ? `sweep-${cryptoId}` : `sweep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeSweepEntryId(): string {
  const cryptoId = globalThis.crypto?.randomUUID?.();
  return cryptoId ? `sweep-item-${cryptoId}` : `sweep-item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function dirnamePath(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

function normalizeOptionalDate(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`${fieldName} must be a string.`);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T00:00:00`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid ${fieldName}: ${value}`);
  return date.toISOString();
}

function defaultOrganizerItem(userEmail?: string, partial?: Partial<OrganizerItem>): OrganizerItem {
  const at = nowIso();
  return {
    id: partial?.id ?? makeOrganizerItemId(),
    kind: partial?.kind ?? "note",
    title: partial?.title ?? "New note",
    details: partial?.details ?? "",
    status: partial?.status ?? "open",
    tags: partial?.tags ?? [],
    createdAt: partial?.createdAt ?? at,
    updatedAt: partial?.updatedAt ?? at,
    createdBy: partial?.createdBy ?? userEmail,
    dueAt: partial?.dueAt,
    followUpAt: partial?.followUpAt,
    linkedWorkItemIds: partial?.linkedWorkItemIds ?? [],
    objectiveIds: partial?.objectiveIds ?? [],
    scopeIds: partial?.scopeIds ?? partial?.objectiveIds ?? [],
  };
}

function normalizeOrganizerItem(args: {
  input: OrganizerItemInput | Partial<OrganizerItem>;
  existing?: OrganizerItem;
  userEmail?: string;
}): OrganizerItem {
  const at = nowIso();
  return {
    id: args.input.id ?? args.existing?.id ?? makeOrganizerItemId(),
    kind: (args.input.kind ?? args.existing?.kind ?? "note") as OrganizerItemKind,
    title: args.input.title ?? args.existing?.title ?? "New note",
    details: args.input.details ?? args.existing?.details ?? "",
    status: (args.input.status ?? args.existing?.status ?? "open") as OrganizerItemStatus,
    tags: args.input.tags ?? args.existing?.tags ?? [],
    createdAt: args.existing?.createdAt ?? at,
    updatedAt: at,
    createdBy: args.existing?.createdBy ?? args.userEmail,
    dueAt: "dueAt" in args.input ? normalizeOptionalDate(args.input.dueAt, "dueAt") : args.existing?.dueAt,
    followUpAt: "followUpAt" in args.input ? normalizeOptionalDate(args.input.followUpAt, "followUpAt") : args.existing?.followUpAt,
    linkedWorkItemIds: args.input.linkedWorkItemIds ?? args.existing?.linkedWorkItemIds ?? [],
    objectiveIds: args.input.objectiveIds ?? args.existing?.objectiveIds ?? [],
    scopeIds: args.input.scopeIds ?? args.existing?.scopeIds ?? args.input.objectiveIds ?? args.existing?.objectiveIds ?? [],
  };
}

function normalizeOptionalParentScopeId(value: unknown, existing?: string): string | undefined {
  if (value === undefined) return existing;
  if (value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error("parentScopeId must be a string.");
  return value;
}

function normalizeWorkScope(args: {
  input: WorkScopeInput | Partial<WorkScope>;
  existing?: WorkScope;
  userEmail?: string;
}): WorkScope {
  const at = nowIso();
  return {
    id: args.input.id ?? args.existing?.id ?? makeWorkScopeId(),
    title: args.input.title ?? args.existing?.title ?? "New work scope",
    scope: args.input.scope ?? args.existing?.scope ?? "",
    status: (args.input.status ?? args.existing?.status ?? "open") as WorkScopeStatus,
    parentScopeId: normalizeOptionalParentScopeId(args.input.parentScopeId, args.existing?.parentScopeId),
    subjects: args.input.subjects ?? args.existing?.subjects ?? [],
    notes: args.input.notes ?? args.existing?.notes ?? "",
    tags: args.input.tags ?? args.existing?.tags ?? [],
    createdAt: args.existing?.createdAt ?? at,
    updatedAt: at,
    createdBy: args.existing?.createdBy ?? args.userEmail,
    targetAt: "targetAt" in args.input ? normalizeOptionalDate(args.input.targetAt, "targetAt") : args.existing?.targetAt,
    linkedOrganizerItemIds: args.input.linkedOrganizerItemIds ?? args.existing?.linkedOrganizerItemIds ?? [],
    linkedWorkItemIds: args.input.linkedWorkItemIds ?? args.existing?.linkedWorkItemIds ?? [],
    linkedAssetIds: args.input.linkedAssetIds ?? args.existing?.linkedAssetIds ?? [],
  };
}

function objectiveToScope(objective: WorkObjective): WorkScope {
  return {
    id: objective.id,
    title: objective.title,
    scope: objective.scope,
    status: objective.status,
    parentScopeId: undefined,
    subjects: objective.subjects,
    notes: objective.notes,
    tags: objective.tags,
    createdAt: objective.createdAt,
    updatedAt: objective.updatedAt,
    createdBy: objective.createdBy,
    targetAt: objective.targetAt,
    linkedOrganizerItemIds: objective.linkedOrganizerItemIds,
    linkedWorkItemIds: objective.linkedWorkItemIds,
    linkedAssetIds: objective.linkedAssetIds,
  };
}

function normalizeWorkObjective(args: {
  input: WorkObjectiveInput | Partial<WorkObjective>;
  existing?: WorkObjective;
  userEmail?: string;
}): WorkObjective {
  const at = nowIso();
  return {
    id: args.input.id ?? args.existing?.id ?? makeWorkObjectiveId(),
    title: args.input.title ?? args.existing?.title ?? "New objective",
    scope: args.input.scope ?? args.existing?.scope ?? "",
    status: (args.input.status ?? args.existing?.status ?? "open") as WorkObjectiveStatus,
    subjects: args.input.subjects ?? args.existing?.subjects ?? [],
    notes: args.input.notes ?? args.existing?.notes ?? "",
    tags: args.input.tags ?? args.existing?.tags ?? [],
    createdAt: args.existing?.createdAt ?? at,
    updatedAt: at,
    createdBy: args.existing?.createdBy ?? args.userEmail,
    targetAt: "targetAt" in args.input ? normalizeOptionalDate(args.input.targetAt, "targetAt") : args.existing?.targetAt,
    linkedOrganizerItemIds: args.input.linkedOrganizerItemIds ?? args.existing?.linkedOrganizerItemIds ?? [],
    linkedWorkItemIds: args.input.linkedWorkItemIds ?? args.existing?.linkedWorkItemIds ?? [],
    linkedAssetIds: args.input.linkedAssetIds ?? args.existing?.linkedAssetIds ?? [],
  };
}

function normalizeLoadedOrganizerStore(store: OrganizerStore | null, projectId: string): OrganizerStore {
  const at = nowIso();
  const objectives = (store?.objectives ?? []).map((objective) => ({
    id: objective.id ?? makeWorkObjectiveId(),
    title: objective.title ?? "New objective",
    scope: objective.scope ?? "",
    status: objective.status ?? "open",
    subjects: objective.subjects ?? [],
    notes: objective.notes ?? "",
    tags: objective.tags ?? [],
    createdAt: objective.createdAt ?? at,
    updatedAt: objective.updatedAt ?? objective.createdAt ?? at,
    createdBy: objective.createdBy,
    targetAt: objective.targetAt,
    linkedOrganizerItemIds: objective.linkedOrganizerItemIds ?? [],
    linkedWorkItemIds: objective.linkedWorkItemIds ?? [],
    linkedAssetIds: objective.linkedAssetIds ?? [],
  }));
  const scopeIds = new Set<string>();
  const scopeTitleKeys = new Set<string>();
  const scopes = [
    ...(store?.scopes ?? []).map((scope) => ({
      id: scope.id ?? makeWorkScopeId(),
      title: scope.title ?? "New work scope",
      scope: scope.scope ?? "",
      status: scope.status ?? "open",
      parentScopeId: scope.parentScopeId,
      subjects: scope.subjects ?? [],
      notes: scope.notes ?? "",
      tags: scope.tags ?? [],
      createdAt: scope.createdAt ?? at,
      updatedAt: scope.updatedAt ?? scope.createdAt ?? at,
      createdBy: scope.createdBy,
      targetAt: scope.targetAt,
      linkedOrganizerItemIds: scope.linkedOrganizerItemIds ?? [],
      linkedWorkItemIds: scope.linkedWorkItemIds ?? [],
      linkedAssetIds: scope.linkedAssetIds ?? [],
    })),
    ...objectives.map(objectiveToScope),
  ].filter((scope) => {
    if (scopeIds.has(scope.id)) return false;
    const titleKey = scopeTitleKey(scope.title);
    if (titleKey && scopeTitleKeys.has(titleKey)) return false;
    scopeIds.add(scope.id);
    if (titleKey) scopeTitleKeys.add(titleKey);
    return true;
  });
  return {
    version: 1,
    projectId: store?.projectId ?? projectId,
    items: (store?.items ?? []).map((item) => defaultOrganizerItem(item.createdBy, item)),
    scopes,
    objectives,
    sweepReview: store?.sweepReview ? normalizeSweepReview(store.sweepReview) : undefined,
  };
}

function normalizeSweepCategory(value: unknown): SweepChecklistCategory {
  return value === "blocked" || value === "follow-up" || value === "do-now" ? value : "do-now";
}

function normalizeSweepStatus(value: unknown): SweepChecklistStatus {
  return value === "completed" || value === "ignored" || value === "pending" ? value : "pending";
}

function sweepFingerprint(input: Pick<SweepChecklistItemInput, "title" | "category" | "organizerItemId" | "scopeId">): string {
  return [
    input.organizerItemId?.trim().toLowerCase() ?? "",
    input.scopeId?.trim().toLowerCase() ?? "",
    input.category,
    input.title.trim().toLowerCase().replace(/\s+/g, " "),
  ].join("|");
}

function sweepOrganizerItemKind(category: SweepChecklistCategory): OrganizerItemKind {
  if (category === "follow-up") return "follow-up";
  if (category === "blocked") return "waiting-on";
  return "todo";
}

function normalizedTitleKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

function findSweepOrganizerItem(items: OrganizerItem[], input: SweepChecklistItemInput): OrganizerItem | undefined {
  const titleKey = normalizedTitleKey(input.title);
  const kind = sweepOrganizerItemKind(normalizeSweepCategory(input.category));
  const scopeId = input.scopeId?.trim();
  return items.find((item) => {
    if (item.status === "archived") return false;
    if (item.kind !== kind) return false;
    if (normalizedTitleKey(item.title) !== titleKey) return false;
    if (!scopeId) return true;
    return item.scopeIds.includes(scopeId) || item.objectiveIds.includes(scopeId);
  });
}

function materializeSweepChecklistItems<T extends SweepChecklistItemInput>(args: {
  items: OrganizerItem[];
  checklist: T[];
  userEmail?: string;
}): { items: OrganizerItem[]; checklist: T[] } {
  let items = args.items;
  const checklist = args.checklist.map((input) => {
    if (input.organizerItemId?.trim()) return input;
    const existing = findSweepOrganizerItem(items, input);
    if (existing) {
      return { ...input, organizerItemId: existing.id };
    }

    const category = normalizeSweepCategory(input.category);
    const scopeIds = input.scopeId ? [input.scopeId] : [];
    const item = normalizeOrganizerItem({
      input: {
        kind: sweepOrganizerItemKind(category),
        title: input.title,
        details: input.reason,
        status: "open",
        tags: ["sweep", category],
        dueAt: input.dueAt,
        scopeIds,
      },
      userEmail: args.userEmail,
    });
    items = [...items, item];
    return { ...input, organizerItemId: item.id };
  });

  return { items, checklist };
}

function normalizeSweepChecklistItem(input: Partial<SweepChecklistItem> & SweepChecklistItemInput, existing?: SweepChecklistItem): SweepChecklistItem {
  const at = nowIso();
  const category = normalizeSweepCategory(input.category ?? existing?.category);
  const base = {
    organizerItemId: input.organizerItemId ?? existing?.organizerItemId,
    scopeId: input.scopeId ?? existing?.scopeId,
    category,
    title: input.title ?? existing?.title ?? "Sweep item",
  };
  return {
    id: input.id ?? existing?.id ?? makeSweepEntryId(),
    title: base.title,
    reason: input.reason ?? existing?.reason ?? "",
    category,
    status: normalizeSweepStatus(input.status ?? existing?.status),
    organizerItemId: base.organizerItemId,
    scopeId: base.scopeId,
    dueAt: input.dueAt ? normalizeOptionalDate(input.dueAt, "dueAt") : existing?.dueAt,
    createdAt: existing?.createdAt ?? input.createdAt ?? at,
    updatedAt: at,
    completedAt: input.completedAt ?? existing?.completedAt,
    ignoredAt: input.ignoredAt ?? existing?.ignoredAt,
    fingerprint: input.fingerprint ?? existing?.fingerprint ?? sweepFingerprint(base),
  };
}

function normalizeSweepReview(review: SweepReview): SweepReview {
  const at = nowIso();
  return {
    id: review.id ?? makeSweepReviewId(),
    createdAt: review.createdAt ?? at,
    updatedAt: review.updatedAt ?? review.createdAt ?? at,
    statusUpdates: (review.statusUpdates ?? []).map((update, index) => ({
      id: update.id ?? `status-${index + 1}`,
      title: update.title ?? "Status update",
      summary: update.summary ?? "",
      scopeId: update.scopeId,
    })),
    checklist: (review.checklist ?? []).map((item) => normalizeSweepChecklistItem(item)),
    ignoredFingerprints: review.ignoredFingerprints ?? [],
  };
}

function mergeSweepReview(
  existing: SweepReview | undefined,
  input: { statusUpdates: SweepStatusUpdateInput[]; checklist: SweepChecklistItemInput[] },
): SweepReview {
  const at = nowIso();
  const previous = existing ? normalizeSweepReview(existing) : undefined;
  const ignoredFingerprints = new Set(previous?.ignoredFingerprints ?? []);
  for (const item of previous?.checklist ?? []) {
    if (item.status === "ignored") ignoredFingerprints.add(item.fingerprint);
  }
  const byFingerprint = new Map<string, SweepChecklistItem>();

  for (const item of previous?.checklist ?? []) {
    if (item.status !== "pending") continue;
    if (ignoredFingerprints.has(item.fingerprint)) continue;
    byFingerprint.set(item.fingerprint, item);
  }

  for (const item of input.checklist) {
    const fingerprint = sweepFingerprint(item);
    if (ignoredFingerprints.has(fingerprint)) continue;
    const existingItem = byFingerprint.get(fingerprint);
    byFingerprint.set(fingerprint, normalizeSweepChecklistItem({ ...item, fingerprint, status: "pending" }, existingItem));
  }

  return {
    id: previous?.id ?? makeSweepReviewId(),
    createdAt: previous?.createdAt ?? at,
    updatedAt: at,
    statusUpdates: input.statusUpdates.map((update, index) => ({
      id: update.id ?? `status-${index + 1}`,
      title: update.title,
      summary: update.summary,
      scopeId: update.scopeId,
    })),
    checklist: [...byFingerprint.values()],
    ignoredFingerprints: [...ignoredFingerprints],
  };
}

function getOrganizerStorage(configBucket: string, configPath: string, projectId: string, moduleId: string) {
  const projectDir = dirnamePath(configPath);
  const basePrefix = projectDir ? `${projectDir}/agent-chat/${moduleId}` : `agent-chat/${moduleId}`;
  return {
    bucket: configBucket,
    projectId,
    storeKey: `${basePrefix}/organizer.json`,
  };
}

async function loadOrganizerStore(
  getS3Client: ReturnType<typeof useAwsS3Client>,
  configBucket: string,
  configPath: string,
  projectId: string,
  moduleId: string,
): Promise<{ storage: ReturnType<typeof getOrganizerStorage>; store: OrganizerStore }> {
  const storage = getOrganizerStorage(configBucket, configPath, projectId, moduleId);
  const store = await readOptionalJsonObject<OrganizerStore>(getS3Client, storage.bucket, storage.storeKey);
  return {
    storage,
    store: normalizeLoadedOrganizerStore(store, storage.projectId),
  };
}

async function saveOrganizerStore(
  getS3Client: ReturnType<typeof useAwsS3Client>,
  storage: ReturnType<typeof getOrganizerStorage>,
  store: OrganizerStore,
): Promise<void> {
  await writeJsonObject(getS3Client, storage.bucket, storage.storeKey, store);
}

function buildOrganizerQueryText(item: OrganizerItem): string {
  return [
    item.id,
    item.kind,
    item.title,
    item.details,
    item.status,
    item.tags.join(" "),
    item.createdBy ?? "",
    item.dueAt ?? "",
    item.followUpAt ?? "",
    item.linkedWorkItemIds.join(" "),
    item.objectiveIds.join(" "),
  ].join(" ").toLowerCase();
}

function buildScopeQueryText(scope: WorkScope): string {
  return [
    scope.id,
    scope.title,
    scope.scope,
    scope.status,
    scope.parentScopeId ?? "",
    scope.subjects.join(" "),
    scope.notes,
    scope.tags.join(" "),
    scope.targetAt ?? "",
    scope.linkedOrganizerItemIds.join(" "),
    scope.linkedWorkItemIds.join(" "),
    scope.linkedAssetIds.join(" "),
  ].join(" ").toLowerCase();
}

function buildObjectiveQueryText(objective: WorkObjective): string {
  return buildScopeQueryText(objectiveToScope(objective));
}

function getOrganizerAnchorDate(item: OrganizerItem): string | undefined {
  return item.dueAt ?? item.followUpAt;
}

function matchesOrganizerTimingState(
  item: OrganizerItem,
  timingState: OrganizerTimingState | undefined,
  now = Date.now(),
): boolean {
  if (!timingState) return true;
  const anchor = getOrganizerAnchorDate(item);
  if (timingState === "no-dates") {
    return !anchor;
  }
  if (!anchor) return false;
  if (item.status === "done" || item.status === "archived") {
    return false;
  }
  const anchorTime = new Date(anchor).getTime();
  if (Number.isNaN(anchorTime)) {
    return false;
  }
  return timingState === "overdue" ? anchorTime < now : anchorTime >= now;
}

function scopeTitleKey(title: string): string {
  return title.trim().toLowerCase();
}

function organizerScopeIds(scopes: WorkScope[]): Set<string> {
  return new Set(scopes.map((scope) => scope.id));
}

function organizerScopeTitleKeys(scopes: WorkScope[]): Set<string> {
  return new Set(scopes.map((scope) => scopeTitleKey(scope.title)).filter(Boolean));
}

function isScopeDuplicateOrganizerItem(item: OrganizerItem, scopes: WorkScope[]): boolean {
  if (organizerScopeIds(scopes).has(item.id)) return true;
  return item.kind === "note" && organizerScopeTitleKeys(scopes).has(scopeTitleKey(item.title));
}

function getBoardVisibleOrganizerItems(store: OrganizerStore): OrganizerItem[] {
  const scopes = (store.scopes ?? []).filter((scope) => scope.status !== "archived");
  return store.items
    .filter((item) => item.status !== "archived")
    .filter((item) => !isScopeDuplicateOrganizerItem(item, scopes));
}

function buildOrganizerOverview(store: OrganizerStore) {
  const scopes = (store.scopes ?? [])
    .filter((scope) => scope.status !== "archived")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const boardItems = getBoardVisibleOrganizerItems(store)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const hiddenObjectiveDuplicates = store.items
    .filter((item) => item.status !== "archived")
    .filter((item) => isScopeDuplicateOrganizerItem(item, scopes));
  const childrenByScopeId = Object.fromEntries(scopes.map((scope) => [scope.id, scopes.filter((candidate) => candidate.parentScopeId === scope.id).map((child) => child.id)]));
  const linkedByScope = scopes.map((scope) => {
    const linkedIds = new Set(scope.linkedOrganizerItemIds);
    const items = boardItems.filter((item) => item.scopeIds.includes(scope.id) || item.objectiveIds.includes(scope.id) || linkedIds.has(item.id));
    return {
      scope,
      childScopeIds: childrenByScopeId[scope.id] ?? [],
      itemCount: items.length,
      items,
    };
  });
  const linkedItemIds = new Set(linkedByScope.flatMap((entry) => entry.items.map((item) => item.id)));
  const unassignedItems = boardItems.filter((item) => item.scopeIds.length === 0 && item.objectiveIds.length === 0 && !linkedItemIds.has(item.id));

  return {
    counts: {
      visibleScopes: scopes.length,
      visibleObjectives: scopes.length,
      visibleBoardItems: boardItems.length,
      rawVisibleItems: store.items.filter((item) => item.status !== "archived").length,
      hiddenObjectiveDuplicates: hiddenObjectiveDuplicates.length,
      unassignedItems: unassignedItems.length,
      openBoardItems: boardItems.filter((item) => item.status === "open").length,
      activeBoardItems: boardItems.filter((item) => item.status === "active").length,
      waitingOnBoardItems: boardItems.filter((item) => item.kind === "waiting-on" && item.status !== "done").length,
    },
    scopes,
    objectives: scopes,
    linkedByScope,
    linkedByObjective: linkedByScope.map((entry) => ({ objective: entry.scope, itemCount: entry.itemCount, items: entry.items })),
    unassignedItems,
    hiddenObjectiveDuplicates,
  };
}

function buildScopeDepths(scopes: WorkScope[]): Map<string, number> {
  const byId = new Map(scopes.map((scope) => [scope.id, scope]));
  const depths = new Map<string, number>();

  function depthFor(scope: WorkScope, visiting = new Set<string>()): number {
    const cached = depths.get(scope.id);
    if (cached !== undefined) return cached;
    if (!scope.parentScopeId || !byId.has(scope.parentScopeId) || visiting.has(scope.id)) {
      depths.set(scope.id, 0);
      return 0;
    }
    visiting.add(scope.id);
    const parent = byId.get(scope.parentScopeId)!;
    const depth = depthFor(parent, visiting) + 1;
    visiting.delete(scope.id);
    depths.set(scope.id, depth);
    return depth;
  }

  for (const scope of scopes) depthFor(scope);
  return depths;
}

function getAncestorScopeIds(scopeId: string | null, scopes: WorkScope[]): Set<string> {
  const byId = new Map(scopes.map((scope) => [scope.id, scope]));
  const ancestors = new Set<string>();
  let current = scopeId ? byId.get(scopeId) : undefined;
  while (current?.parentScopeId && byId.has(current.parentScopeId)) {
    ancestors.add(current.parentScopeId);
    current = byId.get(current.parentScopeId);
  }
  return ancestors;
}

function getDescendantScopeIds(scopeId: string | null, scopes: WorkScope[]): Set<string> {
  if (!scopeId) return new Set();
  const descendants = new Set<string>();
  const childrenByParent = new Map<string, WorkScope[]>();
  for (const scope of scopes) {
    if (!scope.parentScopeId) continue;
    childrenByParent.set(scope.parentScopeId, [...(childrenByParent.get(scope.parentScopeId) ?? []), scope]);
  }

  const stack = [...(childrenByParent.get(scopeId) ?? [])];
  while (stack.length) {
    const scope = stack.pop()!;
    if (descendants.has(scope.id)) continue;
    descendants.add(scope.id);
    stack.push(...(childrenByParent.get(scope.id) ?? []));
  }
  return descendants;
}

function scopeExcerpt(scope: WorkScope): string {
  const text = [scope.scope, scope.notes, scope.subjects.join(", "), scope.tags.join(", ")]
    .filter(Boolean)
    .join(" ");
  return text.length > 180 ? `${text.slice(0, 177)}...` : text;
}

function compactScopeRecord(scope: WorkScope, scopes: WorkScope[], boardItems: OrganizerItem[]) {
  return {
    scopeId: scope.id,
    title: scope.title,
    status: scope.status,
    parentScopeId: scope.parentScopeId,
    excerpt: scopeExcerpt(scope),
    childCount: scopes.filter((candidate) => candidate.parentScopeId === scope.id).length,
    linkedItemCount: boardItems.filter((item) => item.scopeIds.includes(scope.id) || item.objectiveIds.includes(scope.id) || scope.linkedOrganizerItemIds.includes(item.id)).length,
  };
}

function scoreScopeSearch(scope: WorkScope, boardItems: OrganizerItem[], query: string): number {
  const terms = query.toLowerCase().split(/\s+/).map((term) => term.trim()).filter(Boolean);
  if (!terms.length) return 1;
  const linkedItems = boardItems.filter((item) => item.scopeIds.includes(scope.id) || item.objectiveIds.includes(scope.id) || scope.linkedOrganizerItemIds.includes(item.id));
  const haystacks = [
    [scope.title, 6],
    [scope.subjects.join(" "), 4],
    [scope.tags.join(" "), 3],
    [scope.scope, 2],
    [scope.notes, 2],
    [linkedItems.map((item) => `${item.title} ${item.details} ${item.tags.join(" ")}`).join(" "), 2],
  ] as Array<[string, number]>;
  return terms.reduce((score, term) => {
    for (const [text, weight] of haystacks) {
      if (text.toLowerCase().includes(term)) score += weight;
    }
    return score;
  }, 0);
}

function getScopeContext(args: {
  scopeId: string;
  scopes: WorkScope[];
  boardItems: OrganizerItem[];
  direction: "self" | "upstream" | "downstream" | "both";
  depth: number;
  includeLinkedItems: boolean;
}) {
  const byId = new Map(args.scopes.map((scope) => [scope.id, scope]));
  const scope = byId.get(args.scopeId);
  if (!scope) throw new Error(`Work scope not found: ${args.scopeId}`);

  const upstream: WorkScope[] = [];
  let current = scope;
  let upstreamDepth = 0;
  while ((args.direction === "upstream" || args.direction === "both") && current.parentScopeId && byId.has(current.parentScopeId) && upstreamDepth < args.depth) {
    const parent = byId.get(current.parentScopeId)!;
    upstream.unshift(parent);
    current = parent;
    upstreamDepth++;
  }

  const downstream: WorkScope[] = [];
  if (args.direction === "downstream" || args.direction === "both") {
    const queue = [{ id: scope.id, depth: 0 }];
    while (queue.length) {
      const next = queue.shift()!;
      if (next.depth >= args.depth) continue;
      const children = args.scopes.filter((candidate) => candidate.parentScopeId === next.id);
      for (const child of children) {
        downstream.push(child);
        queue.push({ id: child.id, depth: next.depth + 1 });
      }
    }
  }

  const contextScopes = args.direction === "self"
    ? [scope]
    : [...upstream, scope, ...downstream];
  const contextScopeIds = new Set(contextScopes.map((entry) => entry.id));
  const linkedItems = args.includeLinkedItems
    ? args.boardItems.filter((item) =>
        item.scopeIds.some((id) => contextScopeIds.has(id)) ||
        item.objectiveIds.some((id) => contextScopeIds.has(id)) ||
        contextScopes.some((entry) => entry.linkedOrganizerItemIds.includes(item.id))
      )
    : [];

  return {
    selected: scope,
    upstream,
    downstream,
    scopes: contextScopes,
    linkedItems,
  };
}

function createTestOrganizerStore(projectId: string, userEmail?: string): OrganizerStore {
  const at = nowIso();
  const makeScope = (input: Omit<WorkScope, "createdAt" | "updatedAt" | "createdBy" | "linkedOrganizerItemIds" | "linkedWorkItemIds" | "linkedAssetIds"> & Partial<Pick<WorkScope, "linkedOrganizerItemIds" | "linkedWorkItemIds" | "linkedAssetIds">>): WorkScope => ({
    ...input,
    createdAt: at,
    updatedAt: at,
    createdBy: userEmail,
    linkedOrganizerItemIds: input.linkedOrganizerItemIds ?? [],
    linkedWorkItemIds: input.linkedWorkItemIds ?? [],
    linkedAssetIds: input.linkedAssetIds ?? [],
  });
  const makeItem = (input: Omit<OrganizerItem, "createdAt" | "updatedAt" | "createdBy" | "linkedWorkItemIds" | "objectiveIds"> & Partial<Pick<OrganizerItem, "linkedWorkItemIds" | "objectiveIds">>): OrganizerItem => ({
    ...input,
    createdAt: at,
    updatedAt: at,
    createdBy: userEmail,
    linkedWorkItemIds: input.linkedWorkItemIds ?? [],
    objectiveIds: input.objectiveIds ?? [],
  });

  const scopes: WorkScope[] = [
    makeScope({ id: "scope-validation", title: "Hardware Validation", scope: "Coordinate the full validation effort from planning through final evidence review and sign-off.", status: "active", subjects: ["planning", "execution", "reporting"], notes: "Top-level scope used to test broad organizer graph navigation.", tags: ["validation"], targetAt: "2026-07-31T04:00:00.000Z" }),
    makeScope({ id: "scope-docs", parentScopeId: "scope-validation", title: "Documentation Intake", scope: "Collect vendor and internal documents needed before validation decisions.", status: "active", subjects: ["datasheets", "test reports", "drawings"], notes: "Missing documents block safety review and report closure.", tags: ["docs"], targetAt: "2026-06-18T04:00:00.000Z" }),
    makeScope({ id: "scope-docs-regulator", parentScopeId: "scope-docs", title: "Regulator Evidence", scope: "Verify 5 V and 3.3 V regulator limits, derating, failure behavior, and relevant application notes.", status: "active", subjects: ["5v buck", "3.3v regulator", "derating"], notes: "Use vendor notes to justify short-test acceptance criteria.", tags: ["docs", "regulator"] }),
    makeScope({ id: "scope-tests", parentScopeId: "scope-validation", title: "Test Execution", scope: "Prepare, outsource, run, and review required validation tests.", status: "active", subjects: ["fire hazard", "thermal", "functional"], notes: "Central execution branch for validation work.", tags: ["test"], targetAt: "2026-07-10T04:00:00.000Z" }),
    makeScope({ id: "scope-fire", parentScopeId: "scope-tests", title: "Fire Hazard Investigation", scope: "Evaluate short-circuit behavior and downstream thermal or smoke risk.", status: "active", subjects: ["power tree", "short test", "smoke criteria"], notes: "Includes the 5 V to 3.3 V regulator and zener clamp scenario.", tags: ["safety"], targetAt: "2026-06-28T04:00:00.000Z" }),
    makeScope({ id: "scope-fire-zener", parentScopeId: "scope-fire", title: "3.3 V Zener Clamp Path", scope: "Characterize the short path through the 3.3 V regulator into the zener clamp to ground.", status: "active", subjects: ["zener", "short path", "current"], notes: "Depth level 4 scope for testing graph context expansion.", tags: ["safety", "zener"] }),
    makeScope({ id: "scope-fire-bench", parentScopeId: "scope-fire-zener", title: "Bench Execution Window", scope: "Run the controlled bench sequence, capture thermal evidence, and record acceptance observations.", status: "open", subjects: ["bench", "thermal camera", "smoke"], notes: "Depth level 5 scope; should remain visible as downstream context.", tags: ["bench"] }),
    makeScope({ id: "scope-vendor", parentScopeId: "scope-tests", title: "Vendor Outsourced Tests", scope: "Track tests that the vendor or external lab must perform.", status: "blocked", subjects: ["quote", "sample shipment", "report review"], notes: "Waiting for vendor response on lab capacity and sample handling.", tags: ["vendor"], targetAt: "2026-06-24T04:00:00.000Z" }),
    makeScope({ id: "scope-thermal", parentScopeId: "scope-tests", title: "Thermal Soak Validation", scope: "Confirm thermal margin under nominal and elevated ambient operating cases.", status: "open", subjects: ["ambient", "load", "thermal image"], notes: "Depends on fixture readiness and document intake.", tags: ["thermal"] }),
    makeScope({ id: "scope-fixtures", parentScopeId: "scope-tests", title: "Fixture Readiness", scope: "Ensure test fixtures, harnesses, and measurement setup are ready.", status: "open", subjects: ["harness", "current limit", "thermal camera"], notes: "Fixture issues can invalidate otherwise good data.", tags: ["fixture"], targetAt: "2026-06-20T04:00:00.000Z" }),
    makeScope({ id: "scope-reporting", parentScopeId: "scope-validation", title: "Validation Reporting", scope: "Aggregate findings into the report package and sign-off notes.", status: "open", subjects: ["summary", "evidence", "approval"], notes: "Report structure should pull from test-manager exports.", tags: ["report"], targetAt: "2026-07-24T04:00:00.000Z" }),
    makeScope({ id: "scope-signoff", parentScopeId: "scope-reporting", title: "Sign-off Review", scope: "Resolve open evidence questions and prepare final stakeholder review.", status: "open", subjects: ["approval", "risk", "open issues"], notes: "Use this to test late-stage organizer state.", tags: ["approval"] }),
  ];

  type OrganizerSeedItemSpec = [
    OrganizerItemKind,
    string,
    string,
    OrganizerItemStatus,
    string[],
    string | undefined,
    string | undefined,
    string[],
  ];

  const itemSpecs: OrganizerSeedItemSpec[] = [
    ["todo", "Request missing safety packet from vendor", "Vendor email on May 29 included the schematic excerpt but not the formal safety packet. Ask for the signed safety report, regulator derating statement, and any prior fire enclosure assessment. This blocks the documentation intake branch and should be followed up before the June 18 review.", "open", ["vendor", "docs"], "2026-06-10T04:00:00.000Z", undefined, ["scope-docs"]],
    ["follow-up", "Confirm outsourced lab quote status", "External lab quote was requested after the May 31 planning call. Vendor said they would check schedule availability and sample handling requirements. Follow up with a concise note asking for the quote, earliest start date, and whether they can run the zener short condition.", "open", ["vendor", "lab"], undefined, "2026-06-07T04:00:00.000Z", ["scope-vendor"]],
    ["note", "Fire hazard power tree scenario", "Short path is through the 3.3 V regulator into the zener clamp to ground. The useful observation is whether the downstream path from the 5 V regulator overheats, smokes, or causes sustained damage beyond expected sacrificial behavior.", "active", ["safety", "diagram"], undefined, undefined, ["scope-fire", "scope-fire-zener"]],
    ["todo", "Confirm bench supply current-limit values", "Before running the short test, define the starting current limit, maximum permitted current, and the increment plan. Capture the reason for each value so the report can defend the setup rather than just listing equipment settings.", "open", ["fixture", "bench"], "2026-06-12T04:00:00.000Z", undefined, ["scope-fire-bench", "scope-fixtures"]],
    ["idea", "Use test-manager report export for evidence packet", "The test-manager markdown/zip/PDF export could become the skeleton for the validation evidence package. Include diagrams, procedure steps, runtime inputs, and result status so the report is not manually reconstructed later.", "open", ["report", "test-manager"], undefined, undefined, ["scope-reporting"]],
    ["reminder", "Reply to vendor about sample serial numbers", "Send the serial number list for the two available validation samples. Include which sample is approved for destructive fire hazard testing and which should remain reserved for thermal soak.", "open", ["email", "vendor"], "2026-06-06T04:00:00.000Z", "2026-06-06T13:00:00.000Z", ["scope-vendor"]],
    ["todo", "Extract regulator absolute maximum ratings", "Pull the absolute maximum ratings for VIN, switch node, enable, feedback, and thermal shutdown from the 5 V buck regulator datasheet. Add a short note about whether the fire hazard setup can exceed any pin limit.", "active", ["docs", "regulator"], "2026-06-13T04:00:00.000Z", undefined, ["scope-docs-regulator"]],
    ["todo", "Find 3.3 V regulator reverse-current behavior", "Search the datasheet and application notes for reverse-current or output forced-high behavior. The zener short case may stress the 3.3 V regulator in a way not covered by normal load operation.", "open", ["docs", "3.3v"], "2026-06-14T04:00:00.000Z", undefined, ["scope-docs-regulator", "scope-fire-zener"]],
    ["note", "Prior bench observation: no smoke at 1.2 A", "Earlier informal bench check at 1.2 A current limit caused the zener area to warm quickly but did not produce smoke during the short observation window. This is not final evidence because thermals were not captured and setup details were incomplete.", "active", ["history", "bench"], undefined, undefined, ["scope-fire-bench"]],
    ["follow-up", "Ask mechanical team for enclosure material rating", "Mechanical team mentioned the enclosure material may have an existing flammability rating, but the exact grade was not in the shared folder. Ask for the resin grade, UL card if available, and whether the tested configuration matches the production stack.", "open", ["mechanical", "docs"], undefined, "2026-06-09T04:00:00.000Z", ["scope-docs"]],
    ["todo", "Create thermal camera setup photo", "Take a photo showing camera position, distance, lens angle, and the board orientation. This should be included in the fire hazard and thermal soak evidence packet to make the measurement setup repeatable.", "open", ["thermal", "evidence"], "2026-06-16T04:00:00.000Z", undefined, ["scope-fire-bench", "scope-thermal"]],
    ["todo", "Prepare fixture harness continuity check", "Define a short continuity check for the harness before applying power. Include expected resistance or open-circuit observations for the power input, regulator output, zener clamp node, and ground reference.", "open", ["fixture", "harness"], "2026-06-15T04:00:00.000Z", undefined, ["scope-fixtures"]],
    ["reminder", "Call lab about destructive-test shipping label", "The lab may require a specific hazardous or destructive-test shipping label. Call before sending samples so the package does not sit in receiving or get rejected.", "open", ["call", "lab"], "2026-06-11T04:00:00.000Z", "2026-06-11T14:30:00.000Z", ["scope-vendor"]],
    ["note", "Vendor report review concern", "Vendor reports tend to summarize pass/fail but omit raw setup details. When the outsourced test report arrives, check for input voltage, current limit, ambient, load state, sample ID, and exact failure simulation method.", "open", ["vendor", "report"], undefined, undefined, ["scope-vendor", "scope-reporting"]],
    ["todo", "Draft acceptance criteria for smoke observation", "Write the acceptance criteria in practical language: no flame, no sustained smoke after power removal, no propagation beyond local clamp path, and no damage that compromises protective enclosure assumptions.", "active", ["safety", "criteria"], "2026-06-17T04:00:00.000Z", undefined, ["scope-fire"]],
    ["todo", "Verify 12 V input filter component ratings", "Review input capacitor voltage rating, inrush path, ferrite or common-mode choke current rating, and whether the filter can see abnormal current during downstream short testing.", "open", ["input", "docs"], "2026-06-19T04:00:00.000Z", undefined, ["scope-docs"]],
    ["idea", "Add power tree overlay to report diagram", "Use the reusable diagram system to show normal current flow and short-test current flow as separate overlays. This will make the fire hazard report easier to inspect than raw prose.", "open", ["diagram", "report"], undefined, undefined, ["scope-fire", "scope-reporting"]],
    ["follow-up", "Ping firmware owner about test mode", "Firmware owner mentioned a low-power diagnostic mode that keeps switching quiet. Ask whether that mode can be used during thermal soak without invalidating normal operating assumptions.", "open", ["firmware", "thermal"], undefined, "2026-06-10T15:00:00.000Z", ["scope-thermal"]],
    ["todo", "Collect load profile for thermal soak", "Document the expected load current on 5 V and 3.3 V rails during nominal, peak, and idle operation. Thermal soak needs a defensible load case rather than an arbitrary resistor setup.", "open", ["thermal", "load"], "2026-06-21T04:00:00.000Z", undefined, ["scope-thermal"]],
    ["note", "Scope boundary: validation vs product redesign", "If the zener clamp overheats, the immediate validation question is whether the condition is acceptable or contained. Design changes should be captured separately so validation scope does not silently become redesign scope.", "active", ["scope", "risk"], undefined, undefined, ["scope-validation"]],
    ["todo", "Create report outline with evidence placeholders", "Build a report outline that includes scope, sample IDs, setup diagrams, procedure steps, raw observations, result tables, deviations, and sign-off. Use placeholders for missing evidence so gaps are visible.", "open", ["report"], "2026-06-20T04:00:00.000Z", undefined, ["scope-reporting"]],
    ["reminder", "Send Friday status email", "Send a brief status email summarizing document gaps, outsourced lab quote status, and the next bench test date. Keep it short but include blockers so stakeholders understand what is holding the schedule.", "open", ["email", "status"], "2026-06-07T04:00:00.000Z", "2026-06-07T19:00:00.000Z", ["scope-validation"]],
    ["waiting-on", "Waiting for vendor zener derating note", "Vendor contact said on June 2 that the zener derating note exists but is in an internal component review folder. This is needed to justify whether repeated short tests can damage the clamp path before functional validation.", "active", ["vendor", "zener"], undefined, "2026-06-09T04:00:00.000Z", ["scope-docs-regulator", "scope-fire-zener"]],
    ["waiting-on", "Waiting for fixture connector delivery", "The replacement connector for the high-current harness was ordered after the crimp issue was found. Without it, the fire hazard bench execution may need a temporary harness or schedule shift.", "active", ["fixture", "procurement"], undefined, "2026-06-13T04:00:00.000Z", ["scope-fixtures"]],
    ["note", "Thermal soak dependency on enclosure", "Thermal soak results should be captured both open-board and enclosed if schedule allows. If only one can be run before review, prioritize enclosed because airflow assumptions matter for sign-off.", "open", ["thermal", "enclosure"], undefined, undefined, ["scope-thermal", "scope-signoff"]],
    ["todo", "Check sample history before destructive testing", "Confirm whether the sample planned for destructive testing has already been reworked or stressed. If it has prior damage, note the history or choose a cleaner sample for the formal evidence run.", "open", ["sample", "history"], "2026-06-11T04:00:00.000Z", undefined, ["scope-fire-bench"]],
    ["todo", "Define retest trigger conditions", "List conditions that force a retest: smoke, fixture anomaly, missing thermal capture, incorrect current limit, wrong sample configuration, or deviation from procedure steps.", "open", ["procedure", "retest"], "2026-06-18T04:00:00.000Z", undefined, ["scope-reporting", "scope-fire-bench"]],
    ["follow-up", "Ask compliance reviewer about report wording", "Compliance reviewer previously preferred wording that separates observation from judgment. Ask whether the fire hazard section should use their standard phrasing for abnormal operation evidence.", "open", ["compliance", "report"], undefined, "2026-06-18T14:00:00.000Z", ["scope-reporting", "scope-signoff"]],
    ["idea", "Split vendor tests into quote, shipment, and report nodes", "The vendor outsourced test branch may be too broad. If the graph gets cluttered, split it into quote management, sample shipment, and report review downstream scopes.", "open", ["graph", "vendor"], undefined, undefined, ["scope-vendor"]],
    ["todo", "Review open deviations before sign-off", "Before the sign-off meeting, scan all report deviations and decide whether each one is acceptable, requires retest, or should become a product issue. This prevents vague approval notes.", "open", ["approval", "deviation"], "2026-07-22T04:00:00.000Z", undefined, ["scope-signoff"]],
    ["note", "Email history: vendor promised quote by Wednesday", "In the June 3 email thread, vendor said they expected outsourced lab pricing by Wednesday afternoon. If no quote arrives, escalate through the program manager rather than waiting another full week.", "active", ["email", "vendor"], undefined, undefined, ["scope-vendor"]],
    ["reminder", "Book thermal chamber time", "Reserve chamber time for the week after fixture readiness. If the current schedule slips, move this reminder rather than leaving the chamber booking as an implicit assumption.", "open", ["calendar", "thermal"], "2026-06-14T04:00:00.000Z", "2026-06-14T13:00:00.000Z", ["scope-thermal"]],
    ["todo", "Capture initial power-up waveform", "Before fault insertion, capture 12 V input, 5 V rail, 3.3 V rail, and zener node during normal power-up. This gives a baseline for interpreting the short-test waveform.", "open", ["waveform", "bench"], "2026-06-17T04:00:00.000Z", undefined, ["scope-fire-bench"]],
    ["todo", "Write fixture calibration note", "Record meter serial numbers, thermal camera emissivity setting, bench supply model, and calibration assumptions. It does not need to be formal calibration paperwork, but the evidence packet needs traceability.", "open", ["fixture", "calibration"], "2026-06-18T04:00:00.000Z", undefined, ["scope-fixtures", "scope-reporting"]],
    ["note", "Risk: report may lag test execution", "The report branch is likely to lag because evidence capture and review happen after test execution. Keep report placeholders updated during testing so the final packet is not a memory exercise.", "open", ["report", "risk"], undefined, undefined, ["scope-reporting"]],
    ["waiting-on", "Waiting for board rework confirmation", "Manufacturing needs to confirm whether the zener clamp on sample B was reworked. If it was, sample B should not be used as the primary formal evidence sample without a deviation note.", "active", ["sample", "manufacturing"], undefined, "2026-06-08T04:00:00.000Z", ["scope-fire-zener"]],
    ["follow-up", "Check with purchasing on connector ETA", "Purchasing may have an updated ETA for the fixture connector. If delivery is after June 13, decide whether to build a temporary harness or move the bench window.", "open", ["purchasing", "fixture"], undefined, "2026-06-09T16:00:00.000Z", ["scope-fixtures"]],
    ["todo", "Prepare sample shipment checklist", "Create a small checklist for sample shipment: sample ID, photos, protective packaging, declared test intent, return/disposal instruction, and contact phone number for lab receiving.", "open", ["vendor", "shipping"], "2026-06-12T04:00:00.000Z", undefined, ["scope-vendor"]],
    ["note", "Potential conflict: destructive sample also needed for thermal", "The current sample plan may accidentally assign the same cleaner unit to destructive fire testing and thermal soak. Resolve sample assignment before either branch commits dates.", "active", ["sample", "schedule"], undefined, undefined, ["scope-fire", "scope-thermal"]],
    ["todo", "Add downstream-node evidence links after tests", "After each formal test run, link the result artifact to the most specific downstream scope rather than only the top-level validation scope. This will make graph search more useful later.", "open", ["graph", "assets"], "2026-06-28T04:00:00.000Z", undefined, ["scope-reporting"]],
    ["reminder", "Call mechanical before enclosure test", "Before running enclosed thermal soak, call mechanical to confirm the enclosure screws, gasket, and vent configuration match the intended production state.", "open", ["call", "mechanical"], "2026-06-20T04:00:00.000Z", "2026-06-20T13:30:00.000Z", ["scope-thermal"]],
    ["todo", "Draft issue template for unexpected smoke", "Prepare a short issue template in case the short test produces smoke: condition, observed location, duration, power removal behavior, photos, thermal peak, immediate containment judgment, and next action.", "open", ["safety", "issue"], "2026-06-19T04:00:00.000Z", undefined, ["scope-fire"]],
    ["note", "Completed: created first reusable diagram YAML", "The first reusable diagram approach was tested with base graph plus modifications. Keep this as historical context, but avoid letting old raw SVG payloads dominate the test-manager YAML.", "done", ["done", "diagram"], undefined, undefined, ["scope-reporting"]],
    ["todo", "Decide whether to add automated closed-item compaction", "Once this organizer test has enough data, decide if old done items should be summarized into a compact archive note after a retention window instead of staying as individual records forever.", "open", ["organizer", "cleanup"], "2026-07-01T04:00:00.000Z", undefined, ["scope-validation"]],
    ["follow-up", "Ask Jeff for preferred sweep output after dense-data test", "After testing this 50-item dataset, ask whether the sweep should produce a brief executive readout, a checklist-first view, or a scope-by-scope readout. The preferred format should drive future UI work.", "open", ["ux", "sweep"], undefined, "2026-06-21T04:00:00.000Z", ["scope-validation"]],
    ["idea", "Use graph search to find copied-email context", "When pasted email text arrives, the agent should search the scope graph first, identify likely nodes, then decide whether to add a note, create a new downstream scope, or link the material to an existing item.", "open", ["agent", "ingestion"], undefined, undefined, ["scope-validation"]],
    ["todo", "Validate graph search with zener query", "Test a no-context search using terms like 'zener regulator smoke short'. The expected first candidate should be the 3.3 V Zener Clamp Path or Fire Hazard Investigation scope.", "open", ["graph-search", "test"], "2026-06-08T04:00:00.000Z", undefined, ["scope-fire-zener"]],
    ["reminder", "Review organizer graph after adding dense seed data", "Open the organizer popup, scroll horizontally across levels, click a middle node, and verify upstream/downstream highlighting remains understandable with many linked items.", "open", ["ui", "test"], "2026-06-05T04:00:00.000Z", "2026-06-05T15:00:00.000Z", ["scope-validation"]],
    ["waiting-on", "Waiting for final sample disposition decision", "Program team needs to decide whether the destructive sample is discarded after fire testing or returned for inspection. This affects shipping instructions and report language.", "active", ["sample", "program"], undefined, "2026-06-16T04:00:00.000Z", ["scope-vendor", "scope-signoff"]],
    ["todo", "Create one-page validation status snapshot", "Make a concise one-page status snapshot for the next stakeholder sync: document gaps, fixture status, vendor lab status, fire hazard readiness, thermal readiness, and report risk.", "open", ["status", "stakeholder"], "2026-06-09T04:00:00.000Z", undefined, ["scope-validation", "scope-reporting"]],
  ];

  const items = itemSpecs.map(([kind, title, details, status, tags, dueAt, followUpAt, scopeIds], index) => makeItem({
    id: `org-seed-${String(index + 1).padStart(2, "0")}`,
    kind: kind as OrganizerItemKind,
    title,
    details,
    status: status as OrganizerItemStatus,
    tags,
    dueAt,
    followUpAt,
    scopeIds,
  }));

  return { version: 1, projectId, scopes, objectives: [], items };
}

function summarizeOrganizerStore(store: OrganizerStore): string {
  const overview = buildOrganizerOverview(store);
  const visible = getBoardVisibleOrganizerItems(store);
  const scopes = overview.scopes;
  const open = overview.counts.openBoardItems;
  const active = overview.counts.activeBoardItems;
  const waiting = overview.counts.waitingOnBoardItems;
  const dueSoon = visible
    .filter((item) => item.dueAt && item.status !== "done")
    .sort((a, b) => String(a.dueAt).localeCompare(String(b.dueAt)))
    .slice(0, 3)
    .map((item) => `${item.title} (${item.dueAt?.slice(0, 10)})`);
  const recent = visible
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 4)
    .map((item) => `${item.kind}:${item.title}`);
  const activeScopes = scopes
    .filter((scope) => scope.status === "active" || scope.status === "blocked")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 4)
    .map((scope) => `${scope.status}:${scope.title}`);
  return [
    `Organizer board currently has ${scopes.length} visible work scopes and ${overview.counts.visibleBoardItems} visible organizer items (${open} open, ${active} active, ${waiting} waiting-on).`,
    overview.counts.hiddenObjectiveDuplicates ? `${overview.counts.hiddenObjectiveDuplicates} scope duplicate item${overview.counts.hiddenObjectiveDuplicates === 1 ? " is" : "s are"} hidden from the board count.` : "No scope duplicate items are hidden from the board.",
    activeScopes.length ? `Active or blocked scopes: ${activeScopes.join("; ")}.` : "No active scopes are currently recorded.",
    dueSoon.length ? `Upcoming due items: ${dueSoon.join("; ")}.` : "No due items are currently recorded.",
    recent.length ? `Recently updated items: ${recent.join("; ")}.` : "No organizer items have been captured yet.",
  ].join(" ");
}

function formatOrganizerDate(value?: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

async function readOptionalJsonObject<T>(
  getS3Client: ReturnType<typeof useAwsS3Client>,
  bucket: string,
  key: string,
): Promise<T | null> {
  const s3 = await getS3Client(bucket);
  try {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return JSON.parse(await object.Body!.transformToString("utf-8")) as T;
  } catch (error: unknown) {
    const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (err.name === "NoSuchKey" || err.name === "NotFound" || err.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw error;
  }
}

async function writeJsonObject(
  getS3Client: ReturnType<typeof useAwsS3Client>,
  bucket: string,
  key: string,
  value: unknown,
): Promise<void> {
  const s3 = await getS3Client(bucket);
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: JSON.stringify(value, null, 2),
    ContentType: "application/json",
    CacheControl: "no-store",
  }));
}

async function readTextObject(
  getS3Client: ReturnType<typeof useAwsS3Client>,
  bucket: string,
  key: string,
): Promise<string> {
  const s3 = await getS3Client(bucket);
  const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  return response.Body!.transformToString("utf-8");
}

async function readOptionalText(
  getS3Client: ReturnType<typeof useAwsS3Client>,
  bucket: string,
  key: string,
): Promise<string | null> {
  const s3 = await getS3Client(bucket);
  try {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return object.Body ? await object.Body.transformToString("utf-8") : null;
  } catch (error: unknown) {
    const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (err.name === "NoSuchKey" || err.name === "NotFound" || err.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw error;
  }
}

async function writeTextRaw(
  getS3Client: ReturnType<typeof useAwsS3Client>,
  bucket: string,
  key: string,
  text: string,
  contentType: string,
): Promise<void> {
  const s3 = await getS3Client(bucket);
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: text, ContentType: contentType, CacheControl: "no-store" }));
}

function getTestManagerStorage(slotId: string, configBucket: string, configPath: string) {
  const projectDir = dirnamePath(configPath);
  const basePrefix = projectDir ? `${projectDir}/tests/${slotId}` : `tests/${slotId}`;
  return {
    bucket: configBucket,
    definitionKey: `${basePrefix}/definition.yaml`,
    resultsKey: `${basePrefix}/results.json`,
  };
}

function resolveTestManagerSlotRef(
  rootConfig: ModuleConfig,
  ref: { slot_id?: string | null; slotPath?: string[] | null },
): { slotId: string; slotPath: string[] } {
  if (Array.isArray(ref.slotPath) && ref.slotPath.length > 0) {
    const slot = requireModuleAtPath(rootConfig, ref.slotPath, "module-test-manager");
    return { slotId: slot.slotId, slotPath: ref.slotPath };
  }
  const slotId = typeof ref.slot_id === "string" ? ref.slot_id.trim() : "";
  if (!slotId) {
    throw new Error("Either slot_id or slotPath is required.");
  }
  return { slotId, slotPath: [slotId] };
}

function extractDiagramEdgePairs(rawEdges: unknown): Array<{ from: string; to: string }> {
  if (!Array.isArray(rawEdges)) return [];
  const pairs: Array<{ from: string; to: string }> = [];
  for (const edge of rawEdges) {
    if (Array.isArray(edge)) {
      const from = typeof edge[0] === "string" ? edge[0] : undefined;
      const to = typeof edge[1] === "string" ? edge[1] : undefined;
      if (from && to) pairs.push({ from, to });
    } else if (edge && typeof edge === "object") {
      const record = edge as Record<string, unknown>;
      const from = typeof record["from"] === "string" ? record["from"] : undefined;
      const to = typeof record["to"] === "string" ? record["to"] : undefined;
      if (from && to) pairs.push({ from, to });
    }
  }
  return pairs;
}

// DFS cycle detection. A real cycle here isn't just a validation nitpick: module-test-manager's
// diagram layout does longest-path leveling with no cycle guard built in originally (since fixed to
// at least not hang forever on one), so a cyclic graph degrades into nodes scattered arbitrarily far
// apart instead of a clean flow — exactly the "far left connected to far right" symptom this exists
// to catch before it's ever written.
function findGraphCycle(nodeIds: Set<string>, edges: Array<{ from: string; to: string }>): string[] | null {
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) continue;
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
  }
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (nodeId: string): string[] | null => {
    const current = state.get(nodeId);
    if (current === 1) return [...stack.slice(stack.indexOf(nodeId)), nodeId];
    if (current === 2) return null;
    state.set(nodeId, 1);
    stack.push(nodeId);
    for (const next of outgoing.get(nodeId) ?? []) {
      const found = visit(next);
      if (found) return found;
    }
    stack.pop();
    state.set(nodeId, 2);
    return null;
  };
  for (const nodeId of nodeIds) {
    const found = visit(nodeId);
    if (found) return found;
  }
  return null;
}

// Computes the effective node-id set and edge list for a single pre_test_assets entry (type
// "diagram" or "diagram_ref"), applying add_nodes/update_nodes/nodes/remove_nodes/edges/add_edges
// from its patch (if any) on top of the referenced base diagram — mirrors applyDiagramPatch in
// test-manager's own renderer closely enough to catch a cycle a patch introduces on top of an
// otherwise-fine base diagram, which is exactly how this class of bug reached a live spec once
// already. remove_edges is intentionally not modeled: skipping an edge removal can only make this
// check more conservative (flag a cycle that patch would've actually removed), never miss a real one.
function effectiveDiagramGraph(
  entry: Record<string, unknown>,
  diagrams: Record<string, unknown>,
): { nodeIds: Set<string>; edges: Array<{ from: string; to: string }> } | null {
  const type = typeof entry["type"] === "string" ? entry["type"] : "";
  if (type !== "diagram" && type !== "diagram_ref") return null;

  let baseNodeIds = new Set<string>();
  let baseEdges: Array<{ from: string; to: string }> = [];
  const baseRecord: Record<string, unknown> | null = type === "diagram_ref"
    ? (() => {
        const diagramId = typeof entry["diagram"] === "string" ? entry["diagram"] : "";
        const base = diagramId ? diagrams[diagramId] : undefined;
        return (base && typeof base === "object" && !Array.isArray(base)) ? base as Record<string, unknown> : null;
      })()
    : (() => {
        const inlineDiagram = entry["diagram"];
        return (inlineDiagram && typeof inlineDiagram === "object" && !Array.isArray(inlineDiagram)) ? inlineDiagram as Record<string, unknown> : null;
      })();
  if (!baseRecord) return null;
  const nodesValue = baseRecord["nodes"];
  if (nodesValue && typeof nodesValue === "object" && !Array.isArray(nodesValue)) {
    baseNodeIds = new Set(Object.keys(nodesValue as Record<string, unknown>));
  }
  baseEdges = extractDiagramEdgePairs(baseRecord["edges"]);

  const patch = entry["patch"];
  const patchRecord = (patch && typeof patch === "object" && !Array.isArray(patch)) ? patch as Record<string, unknown> : null;
  if (!patchRecord) return { nodeIds: baseNodeIds, edges: baseEdges };

  const nodeIds = new Set(baseNodeIds);
  for (const key of ["add_nodes", "update_nodes", "nodes"]) {
    const value = patchRecord[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const id of Object.keys(value as Record<string, unknown>)) nodeIds.add(id);
    }
  }
  if (Array.isArray(patchRecord["remove_nodes"])) {
    for (const id of patchRecord["remove_nodes"] as unknown[]) {
      if (typeof id === "string") nodeIds.delete(id);
    }
  }

  const edges = Array.isArray(patchRecord["edges"])
    ? extractDiagramEdgePairs(patchRecord["edges"])
    : [...baseEdges];
  if (Array.isArray(patchRecord["add_edges"])) {
    edges.push(...extractDiagramEdgePairs(patchRecord["add_edges"]));
  }

  return { nodeIds, edges };
}

function inspectTestManagerYaml(text: string) {
  const issues: string[] = [];
  const warnings: string[] = [];

  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      issues: [`YAML parse failed: ${message}`],
      warnings,
      summary: null,
    };
  }

  const root = (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ? parsed as Record<string, unknown> : null;
  if (!root) {
    return {
      ok: false,
      issues: ["Top-level YAML document must be an object/map."],
      warnings,
      summary: null,
    };
  }

  const program = (root["program"] && typeof root["program"] === "object" && !Array.isArray(root["program"]))
    ? root["program"] as Record<string, unknown>
    : null;
  if (!program) {
    issues.push("Missing top-level 'program' object.");
  }

  const linkedValues = (root["linked_values"] && typeof root["linked_values"] === "object" && !Array.isArray(root["linked_values"]))
    ? root["linked_values"] as Record<string, unknown>
    : {};
  const inputFields = Array.isArray(root["input_fields"]) ? root["input_fields"] as unknown[] : [];
  const testDefinedFields = Array.isArray(root["test_defined_fields"]) ? root["test_defined_fields"] as unknown[] : [];
  const steps = (root["steps"] && typeof root["steps"] === "object" && !Array.isArray(root["steps"]))
    ? root["steps"] as Record<string, unknown>
    : {};
  const procedures = (root["procedures"] && typeof root["procedures"] === "object" && !Array.isArray(root["procedures"]))
    ? root["procedures"] as Record<string, unknown>
    : {};
  const diagrams = (root["diagrams"] && typeof root["diagrams"] === "object" && !Array.isArray(root["diagrams"]))
    ? root["diagrams"] as Record<string, unknown>
    : {};
  const testGroups = Array.isArray(root["test_groups"]) ? root["test_groups"] as unknown[] : [];

  if (!Array.isArray(root["test_groups"])) {
    issues.push("Missing top-level 'test_groups' array.");
  }

  // `diagrams` renders from a mapping of id -> definition (Object.entries at parse time); a list
  // here silently becomes an empty diagram set with no error from the actual parser, so this is
  // caught explicitly rather than relying on the lenient runtime normalizer to say anything.
  if (root["diagrams"] !== undefined && (typeof root["diagrams"] !== "object" || root["diagrams"] === null || Array.isArray(root["diagrams"]))) {
    issues.push("'diagrams' must be a mapping of diagram id -> definition (e.g. \"diagrams:\\n  my-diagram:\\n    title: ...\\n    layout: left-to-right\\n    nodes: {...}\\n    edges: [...]\"), not a list. Each key becomes the id referenced by pre_test_assets/diagram_ref and by a test's own pre_test_assets patch. Call get_test_manager_schema_guide for the real shape and a worked example.");
  } else {
    for (const [diagramId, diagramValue] of Object.entries(diagrams)) {
      const diagram = (diagramValue && typeof diagramValue === "object" && !Array.isArray(diagramValue)) ? diagramValue as Record<string, unknown> : null;
      if (!diagram) {
        issues.push(`diagrams.${diagramId} must be an object with nodes/edges, not a list or scalar.`);
        continue;
      }
      if (diagram["nodes"] !== undefined && (typeof diagram["nodes"] !== "object" || diagram["nodes"] === null || Array.isArray(diagram["nodes"]))) {
        issues.push(`diagrams.${diagramId}.nodes must be a mapping of node id -> { label, note, tone, badge }, not a list.`);
      }
      if (diagram["edges"] !== undefined && !Array.isArray(diagram["edges"])) {
        issues.push(`diagrams.${diagramId}.edges must be a list.`);
      } else if (Array.isArray(diagram["edges"])) {
        (diagram["edges"] as unknown[]).forEach((edge, edgeIndex) => {
          const isTuple = Array.isArray(edge) && edge.length >= 2;
          const isObject = edge && typeof edge === "object" && !Array.isArray(edge) && "from" in (edge as Record<string, unknown>) && "to" in (edge as Record<string, unknown>);
          if (!isTuple && !isObject) {
            issues.push(`diagrams.${diagramId}.edges[${edgeIndex}] must be either [from, to, label?] or { from, to, label?, tone? }.`);
          }
        });
      }

      const diagramNodeIds = (diagram["nodes"] && typeof diagram["nodes"] === "object" && !Array.isArray(diagram["nodes"]))
        ? new Set(Object.keys(diagram["nodes"] as Record<string, unknown>))
        : new Set<string>();
      const diagramCycle = findGraphCycle(diagramNodeIds, extractDiagramEdgePairs(diagram["edges"]));
      if (diagramCycle) {
        issues.push(`diagrams.${diagramId} has a cycle (${diagramCycle.join(" -> ")}) — diagrams must be a DAG. A loop makes the layout degrade badly (nodes end up scattered arbitrarily far apart instead of a clean flow) rather than erroring, so this has to be caught here. Remove the edge that closes the loop, or represent repetition/retry semantics with a label or annotation instead of an edge back to an earlier node.`);
      }
    }
  }

  const checkDiagramCycles = (value: unknown, source: string) => {
    if (!Array.isArray(value)) return;
    value.forEach((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      const graph = effectiveDiagramGraph(entry as Record<string, unknown>, diagrams);
      if (!graph) return;
      const cycle = findGraphCycle(graph.nodeIds, graph.edges);
      if (cycle) {
        issues.push(`${source}.pre_test_assets[${index}] resolves to a cyclic diagram (${cycle.join(" -> ")}) — a patch's add_edges (or an inline diagram's own edges) created a path back to an earlier node. Diagrams must be a DAG, or the layout degrades into nodes scattered arbitrarily far apart instead of a clean flow. Remove the edge that closes the loop, or represent repetition/retry semantics with a label or annotation instead of an actual edge back to an earlier node.`);
      }
    });
  };
  checkDiagramCycles(program?.["pre_test_assets"], "program");

  // program is meant to be small (name/title/description/pre_test_assets/instruments) — other
  // metadata (module inventories, fault modes, etc.) belongs in linked_values or a diagram, since
  // nothing else in program is read anywhere in the module.
  if (program) {
    const knownProgramKeys = new Set(["id", "name", "title", "system_name", "description", "pre_test_assets", "instruments"]);
    for (const key of Object.keys(program)) {
      if (!knownProgramKeys.has(key)) {
        warnings.push(`program.${key} is not read anywhere in the module and will be silently ignored — module/component inventories belong in linked_values, not program.`);
      }
    }
  }

  const knownRootKeys = new Set(["program", "diagrams", "instruments", "steps", "procedures", "linked_values", "input_fields", "test_defined_fields", "test_groups"]);
  for (const key of Object.keys(root)) {
    if (!knownRootKeys.has(key)) {
      warnings.push(`Top-level key "${key}" is not part of the schema and will be ignored (recognized keys: ${[...knownRootKeys].join(", ")}).`);
    }
  }

  const groupIds = new Set<string>();
  const testIds = new Set<string>();
  let totalTests = 0;
  let testsMissingProcedureSteps = 0;
  const knownStepOrProcedureIds = new Set([...Object.keys(steps), ...Object.keys(procedures)]);

  const checkProcedureRefs = (value: unknown, source: string) => {
    if (value === undefined) return;
    if (typeof value === "string") {
      if (!knownStepOrProcedureIds.has(value)) {
        issues.push(`${source} references unknown step or procedure "${value}".`);
      }
      return;
    }
    if (!Array.isArray(value)) {
      issues.push(`${source} must be a list of step/procedure refs (strings, or { ref: <id> } objects).`);
      return;
    }
    for (const entry of value) {
      const ref = typeof entry === "string" ? entry : (entry && typeof entry === "object" && !Array.isArray(entry)) ? (entry as Record<string, unknown>)["ref"] : undefined;
      if (typeof ref === "string" && ref) {
        if (!knownStepOrProcedureIds.has(ref)) {
          issues.push(`${source} references unknown step or procedure "${ref}".`);
        }
      } else if (!(entry && typeof entry === "object" && !Array.isArray(entry) && "step" in (entry as Record<string, unknown>))) {
        issues.push(`${source} has an entry that is neither a step/procedure ref nor an inline { step: {...} } definition.`);
      }
    }
  };

  for (const [groupIndex, groupValue] of testGroups.entries()) {
    const group = (groupValue && typeof groupValue === "object" && !Array.isArray(groupValue))
      ? groupValue as Record<string, unknown>
      : null;
    if (!group) {
      issues.push(`test_groups[${groupIndex}] must be an object.`);
      continue;
    }
    const groupId = typeof group["id"] === "string" ? group["id"].trim() : "";
    const groupTitle = typeof group["title"] === "string" ? group["title"].trim() : "";
    if (!groupId) issues.push(`test_groups[${groupIndex}] is missing id.`);
    if (!groupTitle) warnings.push(`test_groups[${groupIndex}] is missing title.`);
    if (groupId) {
      if (groupIds.has(groupId)) issues.push(`Duplicate test group id "${groupId}".`);
      groupIds.add(groupId);
    }
    const groupProcedureRef = group["test_steps"] ?? group["procedure"];
    if (groupProcedureRef !== undefined) checkProcedureRefs(groupProcedureRef, `test_groups[${groupIndex}] (${groupId || "?"}).test_steps`);
    checkDiagramCycles(group["pre_test_assets"], `test_groups[${groupIndex}] (${groupId || "?"})`);

    const tests = Array.isArray(group["tests"]) ? group["tests"] as unknown[] : [];
    if (!Array.isArray(group["tests"])) {
      issues.push(`test group "${groupId || groupIndex}" is missing tests array.`);
      continue;
    }

    for (const [testIndex, testValue] of tests.entries()) {
      totalTests += 1;
      const test = (testValue && typeof testValue === "object" && !Array.isArray(testValue))
        ? testValue as Record<string, unknown>
        : null;
      if (!test) {
        issues.push(`test_groups[${groupIndex}].tests[${testIndex}] must be an object.`);
        continue;
      }
      const testId = typeof test["id"] === "string" ? test["id"].trim() : "";
      const testTitle = typeof test["title"] === "string" ? test["title"].trim() : "";
      if (!testId) issues.push(`test_groups[${groupIndex}].tests[${testIndex}] is missing id.`);
      if (!testTitle) warnings.push(`test "${testId || `${groupIndex}.${testIndex}`}" is missing title.`);
      if (testId) {
        if (testIds.has(testId)) issues.push(`Duplicate test id "${testId}".`);
        testIds.add(testId);
      }

      const testProcedureRef = test["test_steps"] ?? test["procedure"];
      const label = testId || testTitle || `${groupIndex}.${testIndex}`;
      checkDiagramCycles(test["pre_test_assets"], `test "${label}"`);
      if (testProcedureRef !== undefined) {
        checkProcedureRefs(testProcedureRef, `test "${label}".test_steps`);
      } else if (groupProcedureRef === undefined) {
        testsMissingProcedureSteps += 1;
        if (test["steps"] !== undefined) {
          issues.push(`test "${label}" has a "steps" field, which the renderer never reads — procedure content must be under "test_steps" (a list of { ref: <id> } pointing into the top-level steps/procedures maps), not inline "steps"/"expected" text. See get_test_manager_schema_guide.`);
        } else {
          warnings.push(`test "${label}" has no test_steps (on itself or its group) — it will show with an empty procedure checklist. Reference reusable entries via test_steps: [{ref: <step_or_procedure_id>}].`);
        }
      }
    }
  }

  for (const [fieldBucket, fields] of [["input_fields", inputFields], ["test_defined_fields", testDefinedFields]] as const) {
    const ids = new Set<string>();
    for (const [index, value] of fields.entries()) {
      const field = (value && typeof value === "object" && !Array.isArray(value)) ? value as Record<string, unknown> : null;
      if (!field) {
        issues.push(`${fieldBucket}[${index}] must be an object.`);
        continue;
      }
      const id = typeof field["id"] === "string" ? field["id"].trim() : "";
      if (!id) {
        issues.push(`${fieldBucket}[${index}] is missing id.`);
        continue;
      }
      if (ids.has(id)) issues.push(`Duplicate field id "${id}" in ${fieldBucket}.`);
      ids.add(id);
    }
  }

  const programAssets = Array.isArray(program?.["pre_test_assets"]) ? program?.["pre_test_assets"] as unknown[] : [];
  if (programAssets.length > 0) {
    warnings.push(`program.pre_test_assets has ${programAssets.length} entr${programAssets.length === 1 ? "y" : "ies"} — these render ONLY on the program overview page, never on an individual test. If any of them were meant to illustrate a specific test, move that entry to that test's own pre_test_assets (or its group's, for a shared default) instead.`);
  }

  return {
    ok: issues.length === 0,
    issues,
    warnings,
    summary: {
      programName: typeof program?.["name"] === "string" ? program["name"] : typeof program?.["title"] === "string" ? program["title"] : null,
      counts: {
        linkedValueSets: Object.keys(linkedValues).length,
        inputFields: inputFields.length,
        testDefinedFields: testDefinedFields.length,
        steps: Object.keys(steps).length,
        procedures: Object.keys(procedures).length,
        diagrams: Object.keys(diagrams).length,
        programAssets: programAssets.length,
        testGroups: testGroups.length,
        tests: totalTests,
        testsMissingProcedureSteps,
      },
      groupIds: [...groupIds],
      testIdsSample: [...testIds].slice(0, 20),
      topLevelKeys: Object.keys(root),
    },
  };
}

const TEST_MANAGER_STATUS_OPTIONS = ["not-run", "in-progress", "pass", "fail", "blocked"];

type TestManagerCaseInfo = {
  testId: string;
  groupId: string;
  groupTitle: string;
  testTitle: string;
  description?: string;
};

function listTestManagerCasesFromYaml(text: string): TestManagerCaseInfo[] {
  const root = parseYaml(text) as Record<string, unknown> | null;
  const testGroups = Array.isArray(root?.["test_groups"]) ? root!["test_groups"] as unknown[] : [];
  const cases: TestManagerCaseInfo[] = [];
  for (const groupValue of testGroups) {
    const group = (groupValue && typeof groupValue === "object" && !Array.isArray(groupValue)) ? groupValue as Record<string, unknown> : null;
    if (!group) continue;
    const groupId = typeof group["id"] === "string" ? group["id"] : "";
    const groupTitle = typeof group["title"] === "string" ? group["title"] : groupId;
    const tests = Array.isArray(group["tests"]) ? group["tests"] as unknown[] : [];
    for (const testValue of tests) {
      const test = (testValue && typeof testValue === "object" && !Array.isArray(testValue)) ? testValue as Record<string, unknown> : null;
      const testId = typeof test?.["id"] === "string" ? test["id"] as string : "";
      if (!testId) continue;
      cases.push({
        testId,
        groupId,
        groupTitle,
        testTitle: typeof test?.["title"] === "string" ? test["title"] as string : testId,
        description: typeof test?.["description"] === "string" ? test["description"] as string : undefined,
      });
    }
  }
  return cases;
}

type TestManagerResultRecord = {
  status: string;
  inputValues?: Record<string, unknown>;
  notes?: string;
  stepResultsById?: Record<string, unknown>;
  typedArtifacts?: Record<string, unknown>;
  supportingArtifacts?: unknown[];
  startedAt?: string;
  updatedAt?: string;
  updatedBy?: string;
  inputFingerprint?: string;
};

type TestManagerRun = {
  id: string;
  label?: string;
  createdAt?: string;
  updatedAt?: string;
  overviewNotes?: string;
  overviewArtifacts?: unknown[];
  instrumentSessions?: unknown[];
  resultsByTestId?: Record<string, TestManagerResultRecord>;
  excludedTestIds?: string[];
  excludedTestReasons?: Record<string, string>;
  definitionSnapshot?: string;
};

type TestManagerWorkspace = {
  version?: number;
  projectId?: string;
  activeRunId?: string;
  runs: TestManagerRun[];
};

function resolveTestManagerRun(workspace: TestManagerWorkspace, runId?: string | null): TestManagerRun {
  const targetId = runId?.trim() || workspace.activeRunId;
  const run = (targetId ? workspace.runs.find((r) => r.id === targetId) : undefined) ?? workspace.runs[0];
  if (!run) throw new Error("This test-manager slot has no runs yet. Create one with create_test_manager_run first.");
  return run;
}

function getWorkManagerStorage(slotConfig: ModuleConfig, configBucket: string, configPath: string, projectId: string) {
  const projectDir = dirnamePath(configPath);
  const basePrefix = projectDir ? `${projectDir}/work/${slotConfig.id}` : `work/${slotConfig.id}`;
  return {
    bucket: configBucket,
    projectId,
    basePrefix,
    storeKey: `${basePrefix}/store.json`,
    attachmentsPrefix: `${basePrefix}/attachments`,
  };
}

function normalizeWorkDate(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error("startAt must be a string.");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T00:00:00`)
    : new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`Invalid startAt date: ${value}`);
  return date.toISOString();
}

function normalizeWorkItem(args: {
  input: WorkItemInput;
  existing?: WorkItem;
  userEmail?: string;
  titleToId: Map<string, string>;
}): WorkItem {
  const at = nowIso();
  const kind = args.input.kind ?? args.existing?.kind ?? "task";
  const hasDependencyPatch = args.input.dependencies !== undefined || args.input.dependencyTitles !== undefined;
  const rawDependencies = [
    ...(hasDependencyPatch ? (args.input.dependencies ?? []) : (args.existing?.dependencies ?? [])),
    ...(args.input.dependencyTitles ?? []).map((title) => {
      const id = args.titleToId.get(title.trim().toLowerCase());
      if (!id) throw new Error(`Dependency title not found: ${title}`);
      return id;
    }),
  ];
  const id = args.input.id ?? args.existing?.id ?? makeWorkId();
  const dependencies = [...new Set(rawDependencies.filter((depId) => depId && depId !== id))];
  const startAt = "startAt" in args.input
    ? normalizeWorkDate(args.input.startAt)
    : args.existing?.startAt;
  const durationDays = kind === "milestone"
    ? 0
    : Math.max(1, Number(args.input.durationDays ?? args.existing?.durationDays ?? 1));
  return {
    id,
    kind,
    title: args.input.title ?? args.existing?.title ?? "New task",
    description: args.input.description ?? args.existing?.description ?? "",
    notes: args.input.notes ?? args.existing?.notes ?? "",
    status: args.input.status ?? args.existing?.status ?? "open",
    priority: args.input.priority ?? args.existing?.priority ?? (kind === "milestone" ? "high" : "normal"),
    assignee: args.input.assignee ?? args.existing?.assignee,
    tags: args.input.tags ?? args.existing?.tags ?? [],
    repeatable: args.input.repeatable ?? args.existing?.repeatable ?? false,
    createdAt: args.existing?.createdAt ?? args.input.createdAt ?? at,
    updatedAt: at,
    createdBy: args.existing?.createdBy ?? args.input.createdBy ?? args.userEmail,
    attachments: args.input.attachments ?? args.existing?.attachments ?? [],
    startAt,
    durationDays,
    allDay: args.input.allDay ?? args.existing?.allDay ?? true,
    location: args.input.location ?? args.existing?.location,
    progress: Math.max(0, Math.min(100, Number(args.input.progress ?? args.existing?.progress ?? 0))),
    dependencies,
    lane: args.input.lane ?? args.existing?.lane ?? "",
  };
}

function buildWorkTitleMap(existing: WorkItem[], inputs: WorkItemInput[]): Map<string, string> {
  const titleToId = new Map<string, string>();
  for (const item of existing) {
    titleToId.set(item.title.trim().toLowerCase(), item.id);
  }
  for (const input of inputs) {
    if (input.title?.trim()) {
      titleToId.set(input.title.trim().toLowerCase(), input.id!);
    }
  }
  return titleToId;
}

function prepareWorkInputs(inputs: WorkItemInput[]): WorkItemInput[] {
  return inputs.map((input) => ({
    ...input,
    id: input.id ?? makeWorkId(),
  }));
}

async function loadWorkManagerStore(
  getS3Client: ReturnType<typeof useAwsS3Client>,
  slotConfig: ModuleConfig,
  configBucket: string,
  configPath: string,
  projectId: string,
): Promise<{ storage: ReturnType<typeof getWorkManagerStorage>; store: WorkStore }> {
  const storage = getWorkManagerStorage(slotConfig, configBucket, configPath, projectId);
  const store = await readOptionalJsonObject<WorkStore>(getS3Client, storage.bucket, storage.storeKey);
  return {
    storage,
    store: store ?? { version: 1, projectId: storage.projectId, items: [] },
  };
}

async function saveWorkManagerStore(
  getS3Client: ReturnType<typeof useAwsS3Client>,
  storage: ReturnType<typeof getWorkManagerStorage>,
  store: WorkStore,
): Promise<void> {
  await writeJsonObject(getS3Client, storage.bucket, storage.storeKey, store);
}

async function loadDocumentationSlotState(
  getS3Client: ReturnType<typeof useAwsS3Client>,
  slotConfig: ModuleConfig,
): Promise<{ storage: StorageConfig; manifest: DocumentationManifest; contents: ContentMap }> {
  const storage = getStorageConfig(slotConfig);
  const s3 = await getS3Client(storage.bucket);
  const title =
    (slotConfig.meta?.["title"] as string | undefined) ??
    (slotConfig.meta?.["name"] as string | undefined) ??
    "Documentation";
  const state = await loadDocumentationState(s3, storage, title);
  return {
    storage,
    manifest: state.manifest,
    contents: state.contents,
  };
}

async function persistDocumentationSlotState(args: {
  getS3Client: ReturnType<typeof useAwsS3Client>;
  storage: StorageConfig;
  previousManifest: DocumentationManifest;
  nextManifest: DocumentationManifest;
  contents: ContentMap;
}): Promise<void> {
  const s3 = await args.getS3Client(args.storage.bucket);
  const previousKeys = new Set(
    Object.values(args.previousManifest.docs)
      .filter((doc) => (doc.kind ?? "page") === "page" && doc.relativePath)
      .map((doc) => getDocKey(args.storage, doc.relativePath))
  );
  const nextKeys = new Set(
    Object.values(args.nextManifest.docs)
      .filter((doc) => (doc.kind ?? "page") === "page" && doc.relativePath)
      .map((doc) => getDocKey(args.storage, doc.relativePath))
  );

  for (const doc of Object.values(args.nextManifest.docs)) {
    if ((doc.kind ?? "page") !== "page" || !doc.relativePath) continue;
    await writeTextObject(
      s3,
      args.storage.bucket,
      getDocKey(args.storage, doc.relativePath),
      args.contents[doc.id] ?? "",
      "text/markdown",
    );
  }

  for (const staleKey of previousKeys) {
    if (!nextKeys.has(staleKey)) {
      await deleteObjectIfExists(s3, args.storage.bucket, staleKey);
    }
  }

  await writeTextObject(
    s3,
    args.storage.bucket,
    args.storage.manifestKey,
    JSON.stringify(assignPaths(args.nextManifest), null, 2),
    "application/json",
  );
}

async function createProjectAssetFromBytes(args: {
  getS3Client: ReturnType<typeof useAwsS3Client>;
  getDdbClient: ReturnType<typeof useAwsDdbClient>;
  assetsTable: string;
  projectId: string;
  bucket: string;
  label: string;
  filename: string;
  bytes: Uint8Array;
  mimeType: string;
  meta?: Record<string, unknown>;
}) {
  const assetId = createAssetId();
  const versionId = createAssetVersionId();
  const key = buildAssetVersionKey({
    projectId: args.projectId,
    assetId,
    versionId,
    filename: args.filename,
  });

  const s3 = await args.getS3Client(args.bucket);
  await s3.send(new PutObjectCommand({
    Bucket: args.bucket,
    Key: key,
    Body: args.bytes,
    ContentType: args.mimeType,
  }));

  const ddb = await args.getDdbClient();
  await createAsset({
    ddb,
    tableName: args.assetsTable,
    asset: createAssetRecord({
      projectId: args.projectId,
      assetId,
      label: args.label,
      version: {
        versionId,
        bucket: args.bucket,
        key,
        mimeType: args.mimeType,
        sizeBytes: args.bytes.byteLength,
      },
      meta: args.meta,
    }),
  });

  return { assetId, versionId, bucket: args.bucket, key, mimeType: args.mimeType, sizeBytes: args.bytes.byteLength };
}


function flattenSlots(children: ChildSlot[] | undefined, depth = 0): Array<{
  slotId: string;
  moduleKey: string;
  depth: number;
  childCount: number;
}> {
  if (!children?.length) return [];
  const items: Array<{ slotId: string; moduleKey: string; depth: number; childCount: number }> = [];
  for (const child of children) {
    items.push({
      slotId: child.slotId,
      moduleKey: child.app.key,
      depth,
      childCount: child.children?.length ?? 0,
    });
    items.push(...flattenSlots(child.children, depth + 1));
  }
  return items;
}

function buildSlotTree(
  children: ChildSlot[] | undefined,
  path: string[] = [],
): Array<{
  slotId: string;
  path: string[];
  moduleKey: string;
  bucket: string;
  exportName?: string;
  meta?: Record<string, unknown>;
  resources?: Resource[];
  childCount: number;
  children: ReturnType<typeof buildSlotTree>;
}> {
  if (!children?.length) return [];
  return children.map((child) => {
    const nextPath = [...path, child.slotId];
    return {
      slotId: child.slotId,
      path: nextPath,
      moduleKey: child.app.key,
      bucket: child.app.bucket,
      exportName: child.app.exportName,
      meta: child.meta,
      resources: child.resources,
      childCount: child.children?.length ?? 0,
      children: buildSlotTree(child.children, nextPath),
    };
  });
}

function cloneChildren(children: ChildSlot[] | undefined): ChildSlot[] {
  return (children ?? []).map((child) => ({
    ...child,
    meta: child.meta ? { ...child.meta } : undefined,
    resources: child.resources ? [...child.resources] : undefined,
    children: cloneChildren(child.children),
  }));
}

function findSlotInChildren(children: ChildSlot[] | undefined, slotPath: string[]): ChildSlot | undefined {
  if (!slotPath.length) return undefined;
  let currentChildren = children ?? [];
  let currentSlot: ChildSlot | undefined;
  for (const slotId of slotPath) {
    currentSlot = currentChildren.find((child) => child.slotId === slotId);
    if (!currentSlot) return undefined;
    currentChildren = currentSlot.children ?? [];
  }
  return currentSlot;
}

function getChildrenCollectionAtPath(children: ChildSlot[] | undefined, parentSlotPath: string[]): ChildSlot[] {
  if (!parentSlotPath.length) {
    return cloneChildren(children);
  }
  const rootChildren = cloneChildren(children);
  let currentChildren = rootChildren;
  for (const slotId of parentSlotPath) {
    const currentSlot = currentChildren.find((child) => child.slotId === slotId);
    if (!currentSlot) {
      throw new Error(`Parent slot path not found: ${parentSlotPath.join(" / ")}`);
    }
    currentSlot.children = cloneChildren(currentSlot.children);
    currentChildren = currentSlot.children;
  }
  return rootChildren;
}

function upsertSlotAtPath(args: {
  children: ChildSlot[] | undefined;
  parentSlotPath: string[];
  slot: ChildSlot;
}): ChildSlot[] {
  const rootChildren = cloneChildren(args.children);
  let currentChildren = rootChildren;

  for (const slotId of args.parentSlotPath) {
    const currentSlot = currentChildren.find((child) => child.slotId === slotId);
    if (!currentSlot) {
      throw new Error(`Parent slot path not found: ${args.parentSlotPath.join(" / ")}`);
    }
    currentSlot.children = cloneChildren(currentSlot.children);
    currentChildren = currentSlot.children;
  }

  const existingIndex = currentChildren.findIndex((child) => child.slotId === args.slot.slotId);
  if (existingIndex >= 0) {
    currentChildren[existingIndex] = args.slot;
  } else {
    currentChildren.push(args.slot);
  }

  return rootChildren;
}

function removeSlotAtPath(children: ChildSlot[] | undefined, slotPath: string[]): ChildSlot[] {
  if (!slotPath.length) {
    throw new Error("slotPath is required.");
  }

  const rootChildren = cloneChildren(children);
  if (slotPath.length === 1) {
    const filtered = rootChildren.filter((child) => child.slotId !== slotPath[0]);
    if (filtered.length === rootChildren.length) {
      throw new Error(`No slot found at path ${slotPath.join(" / ")}`);
    }
    return filtered;
  }

  let currentChildren = rootChildren;
  for (let i = 0; i < slotPath.length - 1; i++) {
    const currentSlot = currentChildren.find((child) => child.slotId === slotPath[i]);
    if (!currentSlot) {
      throw new Error(`No slot found at path ${slotPath.join(" / ")}`);
    }
    currentSlot.children = cloneChildren(currentSlot.children);
    currentChildren = currentSlot.children;
  }

  const targetId = slotPath[slotPath.length - 1]!;
  const filtered = currentChildren.filter((child) => child.slotId !== targetId);
  if (filtered.length === currentChildren.length) {
    throw new Error(`No slot found at path ${slotPath.join(" / ")}`);
  }

  currentChildren.splice(0, currentChildren.length, ...filtered);
  return rootChildren;
}

function toInputItems(messages: ChatMessage[]): InputMessageItem[] {
  return messages
    .filter((message): message is ChatMessage & { role: "user" | "assistant" } =>
      message.role === "user" || message.role === "assistant"
    )
    .map((message) => ({
      type: "message",
      role: message.role,
      content: [{
        type: message.role === "user" ? "input_text" : "output_text",
        text: message.text,
      }],
    }));
}

function summarizeInputItem(item: InputMessageItem | ResponsesApiOutputItem | FunctionCallOutputItem): string {
  if ((item as FunctionCallOutputItem).type === "function_call_output") {
    const outputItem = item as FunctionCallOutputItem;
    const snippet = outputItem.output.replace(/\s+/g, " ").slice(0, 300);
    return `tool-output ${outputItem.call_id}: ${snippet}`;
  }

  if ((item as ResponsesApiFunctionCall).type === "function_call") {
    const call = item as ResponsesApiFunctionCall;
    const args = call.arguments.replace(/\s+/g, " ").slice(0, 240);
    return `tool-call ${call.name}: ${args}`;
  }

  if ((item as InputMessageItem).type === "message") {
    const message = item as InputMessageItem;
    // User-authored messages are never re-derivable the way a tool result is — the user's stated
    // intent (e.g. exact content they want written) has to survive compaction intact, or the agent
    // ends up re-asking for information it was already given. Assistant messages can stay short
    // since they're just restating what the agent already did.
    const text = message.content.map((part) => part.text).join(" ").replace(/\s+/g, " ");
    const limit = message.role === "user" ? 600 : 240;
    return `${message.role}: ${text.length > limit ? `${text.slice(0, limit)}...` : text}`;
  }

  const raw = JSON.stringify(item);
  return raw.length > 240 ? `${raw.slice(0, 240)}...` : raw;
}

function inputItemType(item: InputMessageItem | ResponsesApiOutputItem | FunctionCallOutputItem): string | undefined {
  return (item as { type?: string }).type;
}

function addResponseBlockForIndex(
  inputItems: Array<InputMessageItem | ResponsesApiOutputItem | FunctionCallOutputItem>,
  keepIndexes: Set<number>,
  index: number,
): boolean {
  let changed = false;
  let start = index;
  while (start > 0) {
    const previousType = inputItemType(inputItems[start - 1]!);
    if (previousType === "message" || previousType === "function_call_output") break;
    start--;
  }

  let end = index + 1;
  while (end < inputItems.length) {
    const type = inputItemType(inputItems[end]!);
    if (type === "message" || type === "function_call_output") break;
    end++;
  }

  for (let cursor = start; cursor < end; cursor++) {
    if (!keepIndexes.has(cursor)) {
      keepIndexes.add(cursor);
      changed = true;
    }
  }
  return changed;
}

function repairToolHistoryItems(inputItems: Array<InputMessageItem | ResponsesApiOutputItem | FunctionCallOutputItem>) {
  const seenCallIds = new Set<string>();
  return inputItems.filter((item) => {
    if ((item as ResponsesApiFunctionCall).type === "function_call") {
      const callId = (item as ResponsesApiFunctionCall).call_id;
      if (typeof callId === "string") seenCallIds.add(callId);
      return true;
    }
    if ((item as FunctionCallOutputItem).type === "function_call_output") {
      const callId = (item as FunctionCallOutputItem).call_id;
      return typeof callId === "string" && seenCallIds.has(callId);
    }
    return true;
  });
}

function warmSkillKey(entry: { moduleName: string; skillId: string }): string {
  return `${entry.moduleName}::${entry.skillId}`;
}

// Drops anything not used within SKILL_WARM_TURN_WINDOW turns, then keeps only the
// SKILL_WARM_MAX_COUNT most-recently-used of what's left — see the constants' own comment for why
// both a window and a cap are needed together.
function pruneWarmSkills(entries: WarmSkillEntry[], currentTurn: number): WarmSkillEntry[] {
  return entries
    .filter((entry) => currentTurn - entry.lastUsedTurn <= SKILL_WARM_TURN_WINDOW)
    .sort((a, b) => b.lastUsedTurn - a.lastUsedTurn)
    .slice(0, SKILL_WARM_MAX_COUNT);
}

// Folds skills actually unlocked this run into the (already-pruned) warm set, refreshing
// lastUsedTurn for anything reused and re-applying the cap in case this pushed it over.
function mergeWarmSkills(
  pruned: WarmSkillEntry[],
  used: Array<{ moduleName: string; skillId: string; tools: ToolDefinition[] }>,
  currentTurn: number,
): WarmSkillEntry[] {
  if (!used.length) return pruned;
  const byKey = new Map(pruned.map((entry) => [warmSkillKey(entry), entry]));
  for (const entry of used) {
    byKey.set(warmSkillKey(entry), { ...entry, lastUsedTurn: currentTurn });
  }
  return [...byKey.values()].sort((a, b) => b.lastUsedTurn - a.lastUsedTurn).slice(0, SKILL_WARM_MAX_COUNT);
}

function warmToolsFrom(entries: WarmSkillEntry[]): ToolDefinition[] {
  const byName = new Map<string, ToolDefinition>();
  for (const entry of entries) {
    for (const tool of entry.tools) byName.set(tool.name, tool);
  }
  return [...byName.values()];
}

function compactInputItems(inputItems: Array<InputMessageItem | ResponsesApiOutputItem | FunctionCallOutputItem>) {
  const repairedItems = repairToolHistoryItems(inputItems);
  if (repairedItems.length !== inputItems.length) {
    inputItems = repairedItems;
  }

  const serializedLength = inputItems.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
  if (inputItems.length <= BROWSER_CONTEXT_ITEM_LIMIT && serializedLength <= BROWSER_CONTEXT_CHAR_BUDGET) {
    return { inputItems, truncatedSummary: "" };
  }

  const keepIndexes = new Set<number>();
  const trailingStart = Math.max(0, inputItems.length - BROWSER_CONTEXT_ITEM_LIMIT);
  for (let index = trailingStart; index < inputItems.length; index++) {
    keepIndexes.add(index);
  }

  const callIndexesById = new Map<string, number[]>();
  const outputIndexesByCallId = new Map<string, number[]>();
  inputItems.forEach((item, index) => {
    if ((item as ResponsesApiFunctionCall).type === "function_call") {
      const callId = (item as ResponsesApiFunctionCall).call_id;
      if (typeof callId === "string") {
        callIndexesById.set(callId, [...(callIndexesById.get(callId) ?? []), index]);
      }
    }
    if ((item as FunctionCallOutputItem).type === "function_call_output") {
      const callId = (item as FunctionCallOutputItem).call_id;
      if (typeof callId === "string") {
        outputIndexesByCallId.set(callId, [...(outputIndexesByCallId.get(callId) ?? []), index]);
      }
    }
  });

  let changed = true;
  while (changed) {
    changed = false;
    for (const index of [...keepIndexes].sort((a, b) => a - b)) {
      const item = inputItems[index]!;
      const type = inputItemType(item);

      if (type === "function_call_output") {
        const output = item as FunctionCallOutputItem;
        const matchingCallIndex = (callIndexesById.get(output.call_id) ?? [])
          .filter((candidateIndex) => candidateIndex < index)
          .at(-1);
        if (matchingCallIndex !== undefined) {
          changed = addResponseBlockForIndex(inputItems, keepIndexes, matchingCallIndex) || changed;
        }
        continue;
      }

      if (type === "function_call") {
        const call = item as ResponsesApiFunctionCall;
        changed = addResponseBlockForIndex(inputItems, keepIndexes, index) || changed;
        for (const outputIndex of outputIndexesByCallId.get(call.call_id) ?? []) {
          if (!keepIndexes.has(outputIndex)) {
            keepIndexes.add(outputIndex);
            changed = true;
          }
        }
        continue;
      }

      if (type !== "message") {
        changed = addResponseBlockForIndex(inputItems, keepIndexes, index) || changed;
      }
    }
  }

  const recentItems = repairToolHistoryItems(inputItems.filter((_, index) => keepIndexes.has(index)));
  const droppedItems = inputItems.filter((item) => !recentItems.includes(item));
  const summaryLines: string[] = [];
  let used = 0;
  for (const item of droppedItems) {
    const line = `- ${summarizeInputItem(item)}`;
    if (used + line.length > BROWSER_CONTEXT_SUMMARY_LIMIT) break;
    summaryLines.push(line);
    used += line.length + 1;
  }

  return {
    inputItems: recentItems,
    truncatedSummary: summaryLines.length
      ? `Older browser context was compacted. Summary of earlier turns and tool activity:\n${summaryLines.join("\n")}`
      : "Older browser context was compacted.",
  };
}

// Local-only, fire-and-forget mirror of every OpenAI call to a tiny standalone log server (see
// scripts/agent-log-server.ts) so it can be watched in a terminal. Deliberately independent of the
// agent-bridge/local-runtime: no filesystem/shell capability is required for this to work, and
// nothing here is awaited or allowed to throw — if the log server isn't running, the fetch just
// fails silently and chat behaves exactly as if this didn't exist. Never routes the real call
// through it; this only ever observes, so an outage here can't break chat.
const AGENT_LOG_SERVER_URL = "http://127.0.0.1:4318";

function mirrorToLogServer(entry: Record<string, unknown>): void {
  void fetch(`${AGENT_LOG_SERVER_URL}/log`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(entry),
  }).catch(() => {});
}

async function createOpenAiResponse(args: {
  apiKey: string;
  input: Array<InputMessageItem | ResponsesApiOutputItem | FunctionCallOutputItem>;
  model: string;
  instructions: string;
  tools: ToolDefinition[];
  signal?: AbortSignal;
}): Promise<ResponsesApiResponse> {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${args.apiKey}`,
    },
    body: JSON.stringify({
      model: args.model,
      input: args.input,
      instructions: args.instructions,
      tools: args.tools,
      parallel_tool_calls: true,
    }),
    signal: args.signal,
  });

  const payload = (await response.json()) as ResponsesApiResponse;
  mirrorToLogServer({
    at: new Date().toISOString(),
    model: args.model,
    instructions: args.instructions,
    tools: args.tools.map((tool) => tool.name),
    input: args.input,
    status: response.status,
    ok: response.ok,
    response: payload,
  });
  if (!response.ok) {
    throw new Error(payload.error?.message || `OpenAI request failed with status ${response.status}.`);
  }
  return payload;
}

function maskKey(value: string): string {
  if (value.length < 10) return "Saved in AWS";
  return `${value.slice(0, 7)}...${value.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Shared OpenAI API key — one account-wide SSM Parameter Store value.
// Every agent chat instance on every machine reads the same SecureString parameter with the
// signed-in user's Cognito credentials, so the key is entered once instead of per browser/module.
// ---------------------------------------------------------------------------

const SHARED_API_KEY_PARAMETER = "/jeffspace/agent-chat/openai-api-key";
const SHARED_API_KEY_REGION = "us-east-2";
const SHARED_API_KEY_CHANGED_EVENT = "jeffspace:agent-chat:shared-api-key-changed";

type SharedApiKeyCredentials = () => Promise<AwsCredentials>;

// One in-flight/settled read shared by every chat instance on the page.
let sharedApiKeyRead: Promise<string> | null = null;

function createSharedKeySsmClient(credentials: SharedApiKeyCredentials) {
  return new SSMClient({ region: SHARED_API_KEY_REGION, credentials });
}

function describeSharedKeyError(error: unknown, action: "read" | "save" | "remove"): string {
  const name = (error as { name?: string })?.name ?? "";
  const message = (error as Error)?.message || String(error);
  if (name === "AccessDeniedException" || /not authorized|AccessDenied/i.test(message)) {
    return `Could not ${action} the shared API key: the signed-in AWS role lacks ssm:GetParameter/PutParameter/DeleteParameter on parameter ${SHARED_API_KEY_PARAMETER}. Add the "JeffspaceAgentChatKey" statement from scripts/aws-identity.ts to the jeffspace_editor role's JeffspaceAccess policy.`;
  }
  return `Could not ${action} the shared API key in AWS Parameter Store: ${message}`;
}

/** Reads the shared key. Resolves "" when the parameter has not been created yet. */
function readSharedApiKey(credentials: SharedApiKeyCredentials, force = false): Promise<string> {
  if (!sharedApiKeyRead || force) {
    const read = (async () => {
      try {
        const result = await createSharedKeySsmClient(credentials).send(new GetParameterCommand({
          Name: SHARED_API_KEY_PARAMETER,
          WithDecryption: true,
        }));
        return result.Parameter?.Value?.trim() ?? "";
      } catch (error) {
        if ((error as { name?: string })?.name === "ParameterNotFound") return "";
        throw new Error(describeSharedKeyError(error, "read"));
      }
    })();
    // Failed reads are not cached so the next instance/retry tries AWS again.
    read.catch(() => {
      if (sharedApiKeyRead === read) sharedApiKeyRead = null;
    });
    sharedApiKeyRead = read;
  }
  return sharedApiKeyRead;
}

function publishSharedApiKey(value: string) {
  sharedApiKeyRead = Promise.resolve(value);
  try {
    window.dispatchEvent(new CustomEvent<string>(SHARED_API_KEY_CHANGED_EVENT, { detail: value }));
  } catch {
    // Non-browser environments have nothing to notify.
  }
}

async function writeSharedApiKey(credentials: SharedApiKeyCredentials, value: string): Promise<void> {
  try {
    await createSharedKeySsmClient(credentials).send(new PutParameterCommand({
      Name: SHARED_API_KEY_PARAMETER,
      Value: value,
      Type: "SecureString",
      Overwrite: true,
      Description: "OpenAI API key shared by every Jeffspace agent chat instance",
    }));
  } catch (error) {
    throw new Error(describeSharedKeyError(error, "save"));
  }
  publishSharedApiKey(value);
}

async function deleteSharedApiKey(credentials: SharedApiKeyCredentials): Promise<void> {
  try {
    await createSharedKeySsmClient(credentials).send(new DeleteParameterCommand({ Name: SHARED_API_KEY_PARAMETER }));
  } catch (error) {
    if ((error as { name?: string })?.name !== "ParameterNotFound") {
      throw new Error(describeSharedKeyError(error, "remove"));
    }
  }
  publishSharedApiKey("");
}

function maskBridgeToken(value: string): string {
  if (!value) return "Not connected";
  if (value.length < 10) return "Saved locally";
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isFunctionCallOutputMismatchError(error: unknown): boolean {
  return error instanceof Error && /No tool call found for function call output with call_id/i.test(error.message);
}

function isReasoningItemMismatchError(error: unknown): boolean {
  return error instanceof Error && /was provided without its required 'reasoning' item/i.test(error.message);
}

function readBridgeDefaults(): AgentBridgeDefaults {
  const win = window as unknown as { __AgentBridgeDefaults?: AgentBridgeDefaults };
  return win.__AgentBridgeDefaults ?? {};
}

function parentPath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  if (slash <= 1) return normalized;
  return normalized.slice(0, slash);
}

async function callBridge<T>(bridge: BridgeConfig, method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (bridge.token?.trim()) {
    headers.Authorization = `Bearer ${bridge.token.trim()}`;
  }

  const response = await fetch(`${bridge.url.replace(/\/$/, "")}/rpc`, {
    method: "POST",
    headers,
    body: JSON.stringify({ method, params }),
    signal,
  });

  const payload = (await response.json()) as { ok?: boolean; result?: T; error?: string };
  if (!response.ok || !payload.ok) {
    throw new Error(payload.error || `Bridge call failed: ${response.status}`);
  }
  return payload.result as T;
}

async function getBridgeStatus(bridge: BridgeConfig): Promise<BridgeStatus> {
  return callBridge<BridgeStatus>(bridge, "get_bridge_status");
}

async function getBridgeHealth(url: string): Promise<BridgeHealth> {
  const response = await fetch(`${url.replace(/\/$/, "")}/health`);
  const payload = (await response.json()) as { ok?: boolean; result?: BridgeHealth; error?: string };
  if (!response.ok || !payload.ok || !payload.result) {
    throw new Error(payload.error || `Runtime health check failed: ${response.status}`);
  }
  return payload.result;
}

function getInstallBaseUrl(defaults: AgentBridgeDefaults): string {
  return defaults.installBaseUrl?.trim().replace(/\/$/, "") || "/downloads/agent-runtime";
}

function installHref(baseUrl: string, platform: "windows" | "macos" | "linux"): string {
  const filename =
    platform === "windows" ? "jeffspace-agent-runtime-windows-x64.msi" :
    platform === "macos" ? "jeffspace-agent-runtime-macos-universal.pkg" :
    "jeffspace-agent-runtime-linux-x64.AppImage";
  return `${baseUrl}/${filename}`;
}

async function loadWorkspaceContext(getS3Client: ReturnType<typeof useAwsS3Client>, configBucket: string, configPath: string, projectId: string): Promise<WorkspaceContext> {
  const s3 = await getS3Client(configBucket);
  const object = await s3.send(new GetObjectCommand({ Bucket: configBucket, Key: configPath }));
  const text = await object.Body!.transformToString("utf-8");
  const rootConfig = JSON.parse(text) as ModuleConfig;
  const resources = collectResources(rootConfig);
  return { projectId, configBucket, configPath, rootConfig, resources };
}

async function buildAppspaceContextSnapshot(args: {
  config: ModuleConfig;
  projectId: string;
  configBucket: string;
  configPath: string;
  getS3Client: ReturnType<typeof useAwsS3Client>;
  getDdbClient: ReturnType<typeof useAwsDdbClient>;
  assetsTable?: string;
  loadedResources: ReadonlyMap<string, Resource>;
  registryEntries: ModuleRegistryEntry[];
  moduleSkills: ReadonlyMap<string, AgentModuleSkills>;
  bridgeWorkspaceRoot?: string;
}) {
  const syncWarnings: string[] = [];
  let context: WorkspaceContext;
  try {
    context = await loadWorkspaceContext(args.getS3Client, args.configBucket, args.configPath, args.projectId);
  } catch (error) {
    syncWarnings.push(`Root config could not be loaded from storage: ${(error as Error).message}`);
    context = {
      projectId: args.projectId,
      configBucket: args.configBucket,
      configPath: args.configPath,
      rootConfig: args.config,
      resources: collectResources(args.config),
    };
  }
  const slots = buildSlotTree(context.rootConfig.children);
  const organizerStorage = getOrganizerStorage(args.configBucket, args.configPath, args.projectId, args.config.id);
  let organizerStore: OrganizerStore = { version: 1, projectId: args.projectId, items: [], scopes: [], objectives: [] };
  try {
    const loaded = await loadOrganizerStore(
      args.getS3Client,
      args.configBucket,
      args.configPath,
      args.projectId,
      args.config.id,
    );
    organizerStore = loaded.store;
  } catch (error) {
    syncWarnings.push(`Organizer store could not be loaded: ${(error as Error).message}`);
  }
  let assets: Array<Record<string, unknown>> = [];

  if (args.assetsTable) {
    try {
      const ddb = await args.getDdbClient();
      const records = await listAssets({ ddb, tableName: args.assetsTable, projectId: args.projectId });
      assets = records.map((asset) => {
        const version = getCurrentAssetVersion(asset);
        return {
          assetId: asset.assetId,
          label: asset.label,
          bucket: version.bucket,
          key: version.key,
          versionId: version.versionId,
          mimeType: version.mimeType,
          sizeBytes: version.sizeBytes,
          meta: asset.meta ?? {},
        };
      });
    } catch (error) {
      syncWarnings.push(`Project assets could not be listed from ${args.assetsTable}: ${(error as Error).message}`);
    }
  }

  return {
    schemaVersion: 1,
    syncWarnings,
    project: {
      projectId: args.projectId,
      configBucket: args.configBucket,
      configPath: args.configPath,
      rootModuleId: context.rootConfig.id,
      rootBundleKey: context.rootConfig.app.key,
      title: typeof context.rootConfig.meta?.["title"] === "string" ? context.rootConfig.meta["title"] : undefined,
    },
    activeModule: {
      moduleId: args.config.id,
      bundleKey: args.config.app.key,
      label: typeof args.config.meta?.["title"] === "string" ? args.config.meta["title"] : undefined,
      meta: args.config.meta ?? {},
    },
    slots,
    assets,
    resources: [...args.loadedResources.values()].map((resource) => ({
      id: resource.id,
      label: resource.label,
      type: resource.type,
      bucket: resource.bucket,
      key: resource.key,
      table: resource.table,
      mimeType: resource.mimeType,
      meta: resource.meta ?? {},
    })),
    availableModules: args.registryEntries.map((entry) => ({
      moduleName: entry.moduleName,
      displayName: entry.displayName,
      description: entry.description,
      category: entry.category,
      pickerGroup: entry.pickerGroup,
      bundleBucket: entry.bundleBucket,
      bundlePath: entry.bundlePath,
      latestVersion: entry.latestVersion,
    })),
    bridge: {
      workspaceRoot: args.bridgeWorkspaceRoot || undefined,
    },
    organizer: {
      bucket: organizerStorage.bucket,
      storeKey: organizerStorage.storeKey,
      summary: summarizeOrganizerStore(organizerStore),
      visibleCount: organizerStore.items.filter((item) => item.status !== "archived").length,
      visibleScopeCount: (organizerStore.scopes ?? []).filter((scope) => scope.status !== "archived").length,
      scopes: organizerStore.scopes ?? [],
      visibleObjectiveCount: (organizerStore.scopes ?? []).filter((scope) => scope.status !== "archived").length,
      objectives: organizerStore.scopes ?? [],
      items: organizerStore.items,
      sweepReview: organizerStore.sweepReview,
    },
    capabilities: {
      browserAgentCanExecuteAppspaceOperations: true,
      bridgeCanQueueAppspaceOperations: true,
      bridgeCanReadSyncedAppspaceContext: true,
    },
    appspaceOperations: CORE_TOOL_DEFINITIONS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
    // Full agent-skill registrations (not just the id/description pair the model sees by default —
    // see AgentModuleSkills) so a CLI agent hitting the bridge cold, with no browser/OpenAI loop of
    // its own, still gets the complete prompt+tools for every mounted module's skills in one read.
    agentModuleSkills: [...args.moduleSkills.values()],
    updatedAt: new Date().toISOString(),
  };
}

function collectResources(config: ModuleConfig): Resource[] {
  const rootResources = config.resources ?? [];
  const childResources = collectResourcesFromChildren(config.children);
  return [...rootResources, ...childResources];
}

function collectResourcesFromChildren(children: ChildSlot[] | undefined): Resource[] {
  if (!children?.length) return [];
  const items: Resource[] = [];
  for (const child of children) {
    if (child.resources?.length) items.push(...child.resources);
    if (child.children?.length) items.push(...collectResourcesFromChildren(child.children));
  }
  return items;
}

async function writeRootConfig(args: {
  getS3Client: ReturnType<typeof useAwsS3Client>;
  configBucket: string;
  configPath: string;
  rootConfig: ModuleConfig;
}) {
  const s3 = await args.getS3Client(args.configBucket);
  await s3.send(new PutObjectCommand({
    Bucket: args.configBucket,
    Key: args.configPath,
    Body: JSON.stringify(args.rootConfig, null, 2),
    ContentType: "application/json",
    CacheControl: "no-store",
  }));
}

function findModuleEntry(entries: ModuleRegistryEntry[], moduleName: string): ModuleRegistryEntry | undefined {
  const normalized = moduleName.trim().toLowerCase();
  return entries.find((entry) => {
    return [
      entry.moduleName,
      entry.displayName,
      `${entry.moduleName}`.replace(/^module-/, ""),
      `${entry.displayName ?? ""}`.replace(/^module-/, ""),
    ]
      .filter(Boolean)
      .some((value) => value!.toLowerCase() === normalized);
  });
}

function requireSlotByPath(rootConfig: ModuleConfig, slotPath: string[]): ChildSlot {
  const slot = findSlotInChildren(rootConfig.children, slotPath);
  if (!slot) {
    throw new Error(`No slot found at path ${slotPath.join(" / ")}`);
  }
  return slot;
}

function requireModuleAtPath(rootConfig: ModuleConfig, slotPath: string[], moduleKeyFragment: string): ChildSlot {
  const slot = requireSlotByPath(rootConfig, slotPath);
  if (!slot.app.key.includes(moduleKeyFragment)) {
    throw new Error(`Slot ${slotPath.join(" / ")} is not a ${moduleKeyFragment} module.`);
  }
  return slot;
}

const AGENT_QUEUE_REGION = "us-east-2";
const AGENT_QUEUE_NAME = "jeffspace-agent-jobs.fifo";
// Public half of the worker's VAPID key pair (the private half is in SSM, used only by the worker).
const AGENT_WORKER_VAPID_PUBLIC_KEY = "BOMYhQ5usIdUh1PT-MOafSY9McgmFPg-LAPesp5ug-Y1QXt0I17iqNjOneRUD3Z2_59bMMi0KKXvRNm1ZkP6_fU";

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = (value + "=".repeat((4 - (value.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function sameBytes(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const view = new Uint8Array(a);
  return view.length === b.length && view.every((byte, i) => byte === b[i]);
}

/**
 * The browser's push subscription for the agent worker's notifications, creating it if needed.
 * One subscription per browser, reused for everything; the worker keeps whichever arrived with the
 * latest job. Returns undefined (and the job is still queued) if push isn't available or allowed.
 */
async function currentPushSubscription(): Promise<PushSubscriptionJSON | undefined> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return undefined;
  try {
    const registration = await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    const serverKey = base64UrlToBytes(AGENT_WORKER_VAPID_PUBLIC_KEY);
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && !sameBytes(subscription.options.applicationServerKey, serverKey)) {
      await subscription.unsubscribe();
      subscription = null;
    }
    if (!subscription) {
      if (Notification.permission === "default") await Notification.requestPermission();
      if (Notification.permission !== "granted") return undefined;
      subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: serverKey });
    }
    return subscription.toJSON();
  } catch (error) {
    console.warn("[agent-chat] Push subscription unavailable:", error);
    return undefined;
  }
}

async function submitChangeRequest(
  awsCredentials: ReturnType<typeof useAwsCredentials>,
  request: string,
): Promise<{ jobId: string; notifications: boolean }> {
  const sqs = new SQSClient({ region: AGENT_QUEUE_REGION, credentials: awsCredentials });
  const pushSubscription = await currentPushSubscription();
  const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: AGENT_QUEUE_NAME }));
  const result = await sqs.send(new SendMessageCommand({
    QueueUrl,
    MessageGroupId: "jobs",
    MessageDeduplicationId: crypto.randomUUID(),
    MessageBody: JSON.stringify({ request, pushSubscription, submittedAt: new Date().toISOString() }),
  }));
  return { jobId: result.MessageId ?? "unknown", notifications: Boolean(pushSubscription) };
}

async function executeTool(args: {
  toolCall: ResponsesApiFunctionCall;
  config: ModuleConfig;
  projectId: string;
  configBucket: string;
  configPath: string;
  userEmail?: string;
  getS3Client: ReturnType<typeof useAwsS3Client>;
  getDdbClient: ReturnType<typeof useAwsDdbClient>;
  awsCredentials: ReturnType<typeof useAwsCredentials>;
  assetsTable?: string;
  loadedResources: ReadonlyMap<string, Resource>;
  registryEntries: ModuleRegistryEntry[];
  moduleSkills: ReadonlyMap<string, AgentModuleSkills>;
  bridge: BridgeConfig | null;
}): Promise<ToolExecutionResult> {
  const {
    toolCall,
    config,
    projectId,
    configBucket,
    configPath,
    userEmail,
    getS3Client,
    getDdbClient,
    awsCredentials,
    assetsTable,
    loadedResources,
    registryEntries,
    moduleSkills,
    bridge,
  } = args;

  switch (toolCall.name) {
    case "submit_change_request": {
      const parsed = parseToolArgs<{ request: string }>(toolCall.arguments);
      const request = parsed.request?.trim();
      if (!request) throw new Error("submit_change_request needs the request text.");
      const { jobId, notifications } = await submitChangeRequest(awsCredentials, request);
      return {
        output: JSON.stringify({
          queued: true,
          jobId,
          notifications: notifications
            ? "A push notification will arrive on this device when the job is done."
            : "Push notifications aren't enabled in this browser, so no notification will arrive here; the result will be a GitHub PR.",
        }),
        toolMessage: `Queued change request ${jobId}.`,
      };
    }

    case "get_workspace_summary": {
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slots = flattenSlots(context.rootConfig.children);
      const summary = {
        projectId,
        rootModuleId: context.rootConfig.id,
        rootBundleKey: context.rootConfig.app.key,
        rootChildSlotCount: context.rootConfig.children?.length ?? 0,
        totalDescendantSlots: slots.length,
        registeredResourceCount: loadedResources.size,
        configResourceCount: context.resources.length,
        topLevelSlots: (context.rootConfig.children ?? []).map((child) => ({
          slotId: child.slotId,
          bundleKey: child.app.key,
          childCount: child.children?.length ?? 0,
        })),
      };
      return {
        output: JSON.stringify(summary, null, 2),
        toolMessage: `Read workspace summary for ${projectId}.`,
      };
    }

    case "get_appspace_context": {
      const snapshot = await buildAppspaceContextSnapshot({
        config,
        projectId,
        configBucket,
        configPath,
        getS3Client,
        getDdbClient,
        assetsTable,
        loadedResources,
        registryEntries,
        moduleSkills,
      });
      return {
        output: JSON.stringify(snapshot, null, 2),
        toolMessage: "Loaded the browser appspace context snapshot.",
      };
    }

    case "get_root_config": {
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      return {
        output: JSON.stringify(context.rootConfig, null, 2),
        toolMessage: "Loaded the full root config JSON.",
      };
    }

    case "list_project_assets": {
      const parsed = parseToolArgs<{ query?: string; limit?: number }>(toolCall.arguments);
      if (!assetsTable) throw new Error("Project asset table is not configured.");
      const ddb = await getDdbClient();
      const assets = await listAssets({ ddb, tableName: assetsTable, projectId });
      const filtered = assets
        .map((asset) => ({ asset, score: assetSearchScore(asset, parsed.query ?? "") }))
        .filter(({ asset, score }) => {
          const query = parsed.query ?? "";
          return !query.trim() || score > 0 || assetMatchesSearch(asset, query);
        })
        .sort((a, b) => b.score - a.score || a.asset.label.localeCompare(b.asset.label))
        .slice(0, parsed.limit ?? 25)
        .map(({ asset }: { asset: AssetRecord; score: number }) => ({
          assetId: asset.assetId,
          label: asset.label,
          versionId: getCurrentAssetVersion(asset).versionId,
          key: getCurrentAssetVersion(asset).key,
          mimeType: getCurrentAssetVersion(asset).mimeType,
          sizeBytes: getCurrentAssetVersion(asset).sizeBytes,
          meta: asset.meta ?? {},
        }));
      return {
        output: JSON.stringify({ projectId, count: filtered.length, assets: filtered }, null, 2),
        toolMessage: `Listed ${filtered.length} project assets.`,
      };
    }

    case "read_project_asset": {
      const parsed = parseToolArgs<{ assetId?: string; path?: string; maxChars?: number }>(toolCall.arguments);
      if (!assetsTable) throw new Error("Project asset table is not configured.");
      const ddb = await getDdbClient();
      const assets = await listAssets({ ddb, tableName: assetsTable, projectId });
      const selected = parsed.assetId
        ? assets.find((asset) => asset.assetId === parsed.assetId)
        : parsed.path
          ? assets.find((asset) => {
              const version = getCurrentAssetVersion(asset);
              return version.key === parsed.path || asset.label === parsed.path;
            })
          : undefined;

      if (!selected) {
        throw new Error("Project asset not found. Provide an assetId or exact asset path.");
      }

      if (!isTextLikeAsset(selected)) {
        throw new Error("That asset is not a text-like file. Use another tool for PDFs or binary assets.");
      }

      const version = getCurrentAssetVersion(selected);
      const s3 = await getS3Client(version.bucket);
      const object = await s3.send(new GetObjectCommand({
        Bucket: version.bucket,
        Key: version.key,
      }));
      const content = await object.Body!.transformToString("utf-8");
      const maxChars = Math.max(200, Math.min(parsed.maxChars ?? 12000, 200000));

      return {
        output: JSON.stringify({
          assetId: selected.assetId,
          label: selected.label,
          bucket: version.bucket,
          key: version.key,
          mimeType: version.mimeType,
          truncated: content.length > maxChars,
          content: content.slice(0, maxChars),
        }, null, 2),
        toolMessage: `Read project asset ${selected.label}.`,
      };
    }

    case "create_text_asset": {
      const parsed = parseToolArgs<{
        label: string;
        filename: string;
        content: string;
        mimeType?: string;
        meta?: Record<string, unknown>;
      }>(toolCall.arguments);
      if (!assetsTable) throw new Error("Project asset table is not configured.");
      const bytes = new TextEncoder().encode(parsed.content);
      const created = await createProjectAssetFromBytes({
        getS3Client,
        getDdbClient,
        assetsTable,
        projectId,
        bucket: configBucket,
        label: parsed.label,
        filename: parsed.filename,
        bytes,
        mimeType: parsed.mimeType ?? guessMimeType(parsed.filename, "text/plain"),
        meta: {
          kind: "file",
          path: parsed.filename,
          moduleInstanceId: config.id,
          moduleType: "module-agent-chat",
          ...(parsed.meta ?? {}),
        },
      });
      return {
        output: JSON.stringify({ status: "ok", ...created }, null, 2),
        toolMessage: `Created project asset ${parsed.label}.`,
      };
    }

    case "import_workspace_file_as_asset": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      if (!assetsTable) throw new Error("Project asset table is not configured.");
      const parsed = parseToolArgs<{
        workspacePath: string;
        label?: string;
        filename?: string;
        mimeType?: string;
        meta?: Record<string, unknown>;
      }>(toolCall.arguments);
      const workspaceFile = await callBridge<{ path: string; encoding: string; content: string }>(
        bridge,
        "read_workspace_file",
        { path: parsed.workspacePath, encoding: "base64" }
      );
      const bytes = Uint8Array.from(atob(workspaceFile.content), (ch) => ch.charCodeAt(0));
      const filename = parsed.filename ?? basename(parsed.workspacePath);
      const created = await createProjectAssetFromBytes({
        getS3Client,
        getDdbClient,
        assetsTable,
        projectId,
        bucket: configBucket,
        label: parsed.label ?? filename,
        filename,
        bytes,
        mimeType: parsed.mimeType ?? guessMimeType(filename),
        meta: {
          kind: "file",
          path: filename,
          sourceWorkspacePath: parsed.workspacePath,
          moduleInstanceId: config.id,
          moduleType: "module-agent-chat",
          ...(parsed.meta ?? {}),
        },
      });
      return {
        output: JSON.stringify({ status: "ok", workspacePath: parsed.workspacePath, ...created }, null, 2),
        toolMessage: `Imported workspace file ${parsed.workspacePath} as a project asset.`,
      };
    }

    case "export_project_asset_to_workspace": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      if (!assetsTable) throw new Error("Project asset table is not configured.");
      const parsed = parseToolArgs<{ assetId?: string; path?: string; workspacePath: string }>(toolCall.arguments);
      const ddb = await getDdbClient();
      const assets = await listAssets({ ddb, tableName: assetsTable, projectId });
      const selected = parsed.assetId
        ? assets.find((asset) => asset.assetId === parsed.assetId)
        : parsed.path
          ? assets.find((asset) => {
              const version = getCurrentAssetVersion(asset);
              return version.key === parsed.path || asset.label === parsed.path;
            })
          : undefined;

      if (!selected) {
        throw new Error("Project asset not found. Provide an assetId or exact asset path.");
      }

      const version = getCurrentAssetVersion(selected);
      const s3 = await getS3Client(version.bucket);
      const object = await s3.send(new GetObjectCommand({
        Bucket: version.bucket,
        Key: version.key,
      }));
      const bytes = await object.Body!.transformToByteArray();
      const content = arrayBufferToBase64(bytes);
      const result = await callBridge<unknown>(bridge, "write_workspace_file", {
        path: parsed.workspacePath,
        content,
        encoding: "base64",
        mode: "overwrite",
      });

      return {
        output: JSON.stringify({
          status: "ok",
          assetId: selected.assetId,
          label: selected.label,
          source: { bucket: version.bucket, key: version.key, mimeType: version.mimeType },
          workspacePath: parsed.workspacePath,
          bridgeResult: result,
        }, null, 2),
        toolMessage: `Exported project asset ${selected.label} to ${parsed.workspacePath}.`,
      };
    }

    case "create_document_viewer_slot": {
      const parsed = parseToolArgs<{
        parentSlotPath?: string[];
        slotId: string;
        title: string;
        assetId?: string;
        workspacePath?: string;
        filename?: string;
        label?: string;
      }>(toolCall.arguments);
      if (!assetsTable) throw new Error("Project asset table is not configured.");
      if (!parsed.assetId && !parsed.workspacePath) {
        throw new Error("Provide either assetId or workspacePath.");
      }
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const entry = findModuleEntry(registryEntries, "modules/document-viewer");
      if (!entry) throw new Error("Published module not found: modules/document-viewer");

      let docMeta: { key: string; filename: string; bucket?: string; assetId?: string; versionId?: string };
      if (parsed.assetId) {
        const ddb = await getDdbClient();
        const assets = await listAssets({ ddb, tableName: assetsTable, projectId });
        const asset = assets.find((item) => item.assetId === parsed.assetId);
        if (!asset) throw new Error(`Project asset not found: ${parsed.assetId}`);
        const version = getCurrentAssetVersion(asset);
        docMeta = {
          key: version.key,
          filename: asset.label || basename(version.key),
          bucket: version.bucket,
          assetId: asset.assetId,
          versionId: version.versionId,
        };
      } else {
        if (!bridge) throw new Error("Local agent bridge is not configured.");
        const workspaceFile = await callBridge<{ content: string }>(bridge, "read_workspace_file", {
          path: parsed.workspacePath,
          encoding: "base64",
        });
        const bytes = Uint8Array.from(atob(workspaceFile.content), (ch) => ch.charCodeAt(0));
        const filename = parsed.filename ?? basename(parsed.workspacePath!);
        const created = await createProjectAssetFromBytes({
          getS3Client,
          getDdbClient,
          assetsTable,
          projectId,
          bucket: configBucket,
          label: parsed.label ?? filename,
          filename,
          bytes,
          mimeType: guessMimeType(filename, "application/pdf"),
          meta: {
            kind: "file",
            path: filename,
            sourceWorkspacePath: parsed.workspacePath,
            moduleInstanceId: parsed.slotId,
            moduleType: "module-document-viewer",
          },
        });
        docMeta = {
          key: created.key,
          filename,
          bucket: created.bucket,
          assetId: created.assetId,
          versionId: created.versionId,
        };
      }

      const parentPath = parsed.parentSlotPath ?? [];
      const nextSlot: ChildSlot = {
        slotId: parsed.slotId,
        app: { bucket: entry.bundleBucket, key: entry.bundlePath },
        meta: {
          title: parsed.title,
          doc: docMeta,
        },
      };
      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children: upsertSlotAtPath({
          children: context.rootConfig.children,
          parentSlotPath: parentPath,
          slot: nextSlot,
        }),
      };
      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: [...parentPath, parsed.slotId],
          doc: docMeta,
        }, null, 2),
        toolMessage: `Created document viewer slot ${[...parentPath, parsed.slotId].join(" / ")}.`,
        mutatedWorkspace: true,
      };
    }

    case "create_documentation_slot": {
      const parsed = parseToolArgs<{
        parentSlotPath?: string[];
        slotId: string;
        title: string;
        pages?: Array<{ title: string; content?: string; action?: LinkAction; afterDocTitle?: string }>;
      }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const entry = findModuleEntry(registryEntries, "modules/documentation-viewer");
      if (!entry) throw new Error("Published module not found: modules/documentation-viewer");
      const parentPath = parsed.parentSlotPath ?? [];
      const nextSlot: ChildSlot = {
        slotId: parsed.slotId,
        app: { bucket: entry.bundleBucket, key: entry.bundlePath },
        meta: { title: parsed.title },
      };
      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children: upsertSlotAtPath({
          children: context.rootConfig.children,
          parentSlotPath: parentPath,
          slot: nextSlot,
        }),
      };
      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });
      const slotConfig: ModuleConfig = { id: parsed.slotId, app: { bucket: configBucket, key: entry.bundlePath }, meta: { title: parsed.title } };
      const { storage, manifest, contents } = await loadDocumentationSlotState(getS3Client, slotConfig);
      let workingManifest = manifest;
      let workingContents = {
        ...contents,
        [manifest.rootDocId]: contents[manifest.rootDocId] ?? `# ${parsed.title}\n\n`,
      };
      const createdDocIds: string[] = [];
      const titleMap = new Map<string, string>([[workingManifest.docs[workingManifest.rootDocId].title, workingManifest.rootDocId]]);
      for (const page of parsed.pages ?? []) {
        const currentDocId = page.afterDocTitle ? titleMap.get(page.afterDocTitle) ?? workingManifest.rootDocId : workingManifest.rootDocId;
        const created = createLinkedPage(workingManifest, workingContents, currentDocId, page.title, page.action ?? "child");
        workingManifest = created.manifest;
        workingContents = {
          ...created.contents,
          [created.newDocId]: page.content ?? created.contents[created.newDocId] ?? `# ${page.title}\n\n`,
        };
        createdDocIds.push(created.newDocId);
        titleMap.set(page.title, created.newDocId);
      }
      await persistDocumentationSlotState({
        getS3Client,
        storage,
        previousManifest: manifest,
        nextManifest: workingManifest,
        contents: workingContents,
      });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: [...parentPath, parsed.slotId],
          rootDocId: workingManifest.rootDocId,
          createdDocIds,
          manifestKey: storage.manifestKey,
          pagesPrefix: storage.pagesPrefix,
        }, null, 2),
        toolMessage: `Created documentation slot ${[...parentPath, parsed.slotId].join(" / ")}${createdDocIds.length ? ` with ${createdDocIds.length} starter page${createdDocIds.length === 1 ? "" : "s"}` : ""}.`,
        mutatedWorkspace: true,
      };
    }

    case "create_work_manager_slot": {
      const parsed = parseToolArgs<{
        parentSlotPath?: string[];
        slotId: string;
        title: string;
        items?: WorkItemInput[];
      }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const entry = findModuleEntry(registryEntries, "modules/work-manager") ?? findModuleEntry(registryEntries, "module-work-manager");
      if (!entry) throw new Error("Published module not found: module-work-manager");
      const parentPath = parsed.parentSlotPath ?? [];
      const nextSlot: ChildSlot = {
        slotId: parsed.slotId,
        app: { bucket: entry.bundleBucket, key: entry.bundlePath },
        meta: {
          title: parsed.title,
          tabName: parsed.title,
        },
      };
      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children: upsertSlotAtPath({
          children: context.rootConfig.children,
          parentSlotPath: parentPath,
          slot: nextSlot,
        }),
      };
      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });

      const slotConfig: ModuleConfig = { id: parsed.slotId, app: nextSlot.app, meta: nextSlot.meta };
      const { storage } = await loadWorkManagerStore(getS3Client, slotConfig, configBucket, configPath, projectId);
      const prepared = prepareWorkInputs(parsed.items ?? []);
      const titleToId = buildWorkTitleMap([], prepared);
      const items = prepared.map((input) => normalizeWorkItem({ input, userEmail, titleToId }));
      await saveWorkManagerStore(getS3Client, storage, { version: 1, projectId, items });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: [...parentPath, parsed.slotId],
          moduleKey: nextSlot.app.key,
          workStoreKey: storage.storeKey,
          createdItemIds: items.map((item) => item.id),
        }, null, 2),
        toolMessage: `Created work-manager slot ${[...parentPath, parsed.slotId].join(" / ")} with ${items.length} item${items.length === 1 ? "" : "s"}.`,
        mutatedWorkspace: true,
      };
    }

    case "get_organizer_overview": {
      const { store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const overview = buildOrganizerOverview(store);
      return {
        output: JSON.stringify({
          summary: summarizeOrganizerStore(store),
          ...overview,
        }, null, 2),
        toolMessage: `Read organizer overview: ${overview.counts.visibleScopes} work scope${overview.counts.visibleScopes === 1 ? "" : "s"}, ${overview.counts.visibleBoardItems} board item${overview.counts.visibleBoardItems === 1 ? "" : "s"}.`,
      };
    }

    case "list_work_scopes": {
      const parsed = parseToolArgs<{
        query?: string;
        status?: WorkScopeStatus;
        parentScopeId?: string;
        includeArchived?: boolean;
        limit?: number;
      }>(toolCall.arguments);
      const { store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const limit = Math.max(1, Math.min(200, parsed.limit ?? 100));
      const scopes = (store.scopes ?? [])
        .filter((scope) => (parsed.includeArchived ? true : scope.status !== "archived"))
        .filter((scope) => (parsed.status ? scope.status === parsed.status : true))
        .filter((scope) => (parsed.parentScopeId === undefined ? true : (scope.parentScopeId ?? "") === parsed.parentScopeId))
        .filter((scope) => matchesQuery(buildScopeQueryText(scope), parsed.query ?? ""))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
      return {
        output: JSON.stringify({
          count: scopes.length,
          totalVisible: (store.scopes ?? []).filter((scope) => scope.status !== "archived").length,
          scopes,
        }, null, 2),
        toolMessage: `Listed ${scopes.length} work scope${scopes.length === 1 ? "" : "s"}.`,
      };
    }

    case "list_work_scope_index": {
      const parsed = parseToolArgs<{ includeArchived?: boolean }>(toolCall.arguments);
      const { store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const boardItems = getBoardVisibleOrganizerItems(store);
      const scopes = (store.scopes ?? [])
        .filter((scope) => (parsed.includeArchived ? true : scope.status !== "archived"))
        .sort((a, b) => (a.parentScopeId ?? "").localeCompare(b.parentScopeId ?? "") || a.title.localeCompare(b.title));
      const index = scopes.map((scope) => compactScopeRecord(scope, scopes, boardItems));
      return {
        output: JSON.stringify({ count: index.length, index }, null, 2),
        toolMessage: `Listed compact index for ${index.length} work scope${index.length === 1 ? "" : "s"}.`,
      };
    }

    case "search_work_scope_graph": {
      const parsed = parseToolArgs<{ query: string; includeArchived?: boolean }>(toolCall.arguments);
      const query = parsed.query.trim();
      if (!query) throw new Error("query is required.");
      const { store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const boardItems = getBoardVisibleOrganizerItems(store);
      const scopes = (store.scopes ?? [])
        .filter((scope) => (parsed.includeArchived ? true : scope.status !== "archived"));
      const results = scopes
        .map((scope) => ({ scope, score: scoreScopeSearch(scope, boardItems, query) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.scope.title.localeCompare(b.scope.title))
        .map((entry) => ({ ...compactScopeRecord(entry.scope, scopes, boardItems), score: entry.score }));
      return {
        output: JSON.stringify({ query, count: results.length, results }, null, 2),
        toolMessage: `Found ${results.length} work scope candidate${results.length === 1 ? "" : "s"}.`,
      };
    }

    case "get_work_scope_context": {
      const parsed = parseToolArgs<{ scopeId: string; direction?: "self" | "upstream" | "downstream" | "both"; depth?: number; includeLinkedItems?: boolean }>(toolCall.arguments);
      const { store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const scopes = (store.scopes ?? []).filter((scope) => scope.status !== "archived");
      const boardItems = getBoardVisibleOrganizerItems(store);
      const context = getScopeContext({
        scopeId: parsed.scopeId,
        scopes,
        boardItems,
        direction: parsed.direction ?? "both",
        depth: Math.max(0, Math.min(20, parsed.depth ?? 3)),
        includeLinkedItems: parsed.includeLinkedItems ?? true,
      });
      return {
        output: JSON.stringify(context, null, 2),
        toolMessage: `Loaded context for work scope ${context.selected.title}.`,
      };
    }

    case "create_work_scopes": {
      const parsed = parseToolArgs<{ scopes: WorkScopeInput[] }>(toolCall.arguments);
      if (!parsed.scopes?.length) {
        throw new Error("At least one work scope is required.");
      }
      const { storage, store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const created = parsed.scopes.map((input) => normalizeWorkScope({ input, userEmail }));
      const nextStore: OrganizerStore = {
        ...store,
        scopes: [...created, ...(store.scopes ?? [])],
      };
      await saveOrganizerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({ ok: true, created }, null, 2),
        toolMessage: `Created ${created.length} work scope${created.length === 1 ? "" : "s"}.`,
      };
    }

    case "replace_organizer_store": {
      const parsed = parseToolArgs<{ scopes?: WorkScopeInput[]; items?: OrganizerItemInput[] }>(toolCall.arguments);
      const { storage } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const scopes = (parsed.scopes ?? []).map((input) => normalizeWorkScope({ input, userEmail }));
      const scopeIds = new Set(scopes.map((scope) => scope.id));
      const invalidParents = scopes
        .filter((scope) => scope.parentScopeId && !scopeIds.has(scope.parentScopeId))
        .map((scope) => `${scope.id}->${scope.parentScopeId}`);
      if (invalidParents.length) {
        throw new Error(`Organizer scope parents were not found in replacement graph: ${invalidParents.join(", ")}`);
      }
      const items = (parsed.items ?? []).map((input) => normalizeOrganizerItem({ input, userEmail }));
      const nextStore: OrganizerStore = {
        version: 1,
        projectId,
        scopes,
        objectives: [],
        items,
      };
      await saveOrganizerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({ ok: true, scopeCount: scopes.length, itemCount: items.length }, null, 2),
        toolMessage: `Replaced organizer store with ${scopes.length} work scope${scopes.length === 1 ? "" : "s"} and ${items.length} item${items.length === 1 ? "" : "s"}.`,
      };
    }

    case "update_work_scope": {
      const parsed = parseToolArgs<{ scopeId: string; patch: Partial<WorkScope> }>(toolCall.arguments);
      const { storage, store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const existing = (store.scopes ?? []).find((scope) => scope.id === parsed.scopeId);
      if (!existing) {
        throw new Error(`Work scope not found: ${parsed.scopeId}`);
      }
      if (parsed.patch.parentScopeId === parsed.scopeId) {
        throw new Error("A work scope cannot be its own parent.");
      }
      const updated = normalizeWorkScope({ input: parsed.patch, existing, userEmail });
      const nextStore: OrganizerStore = {
        ...store,
        scopes: (store.scopes ?? []).map((scope) => scope.id === parsed.scopeId ? updated : scope),
      };
      await saveOrganizerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({ ok: true, scope: updated }, null, 2),
        toolMessage: `Updated work scope ${updated.title}.`,
      };
    }

    case "archive_work_scope": {
      const parsed = parseToolArgs<{ scopeId: string }>(toolCall.arguments);
      const { storage, store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const existing = (store.scopes ?? []).find((scope) => scope.id === parsed.scopeId);
      if (!existing) {
        throw new Error(`Work scope not found: ${parsed.scopeId}`);
      }
      const archived = normalizeWorkScope({ input: { status: "archived" }, existing, userEmail });
      const nextStore: OrganizerStore = {
        ...store,
        scopes: (store.scopes ?? []).map((scope) => scope.id === parsed.scopeId ? archived : scope),
      };
      await saveOrganizerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({ ok: true, scope: archived }, null, 2),
        toolMessage: `Archived work scope ${archived.title}.`,
      };
    }

    case "list_organizer_items": {
      const parsed = parseToolArgs<{
        query?: string;
        kind?: OrganizerItemKind;
        status?: OrganizerItemStatus;
        timingState?: OrganizerTimingState;
        includeArchived?: boolean;
        limit?: number;
      }>(toolCall.arguments);
      const { store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const limit = Math.max(1, Math.min(200, parsed.limit ?? 50));
      const items = store.items
        .filter((item) => (parsed.includeArchived ? true : item.status !== "archived"))
        .filter((item) => (parsed.kind ? item.kind === parsed.kind : true))
        .filter((item) => (parsed.status ? item.status === parsed.status : true))
        .filter((item) => matchesOrganizerTimingState(item, parsed.timingState))
        .filter((item) => matchesQuery(buildOrganizerQueryText(item), parsed.query ?? ""))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
      return {
        output: JSON.stringify({
          count: items.length,
          totalVisible: store.items.filter((item) => item.status !== "archived").length,
          boardVisibleCount: getBoardVisibleOrganizerItems(store).length,
          items,
        }, null, 2),
        toolMessage: `Listed ${items.length} organizer item${items.length === 1 ? "" : "s"}.`,
      };
    }

    case "batch_update_organizer_items": {
      const parsed = parseToolArgs<{ itemIds: string[]; patch: Partial<OrganizerItem> }>(toolCall.arguments);
      if (!parsed.itemIds?.length) {
        throw new Error("At least one organizer item id is required.");
      }
      const itemIds = new Set(parsed.itemIds.map((id) => id.trim()).filter(Boolean));
      if (!itemIds.size) {
        throw new Error("At least one valid organizer item id is required.");
      }
      const { storage, store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const missing = [...itemIds].filter((id) => !store.items.some((item) => item.id === id));
      if (missing.length) {
        throw new Error(`Organizer items not found: ${missing.join(", ")}`);
      }
      const updatedItems: OrganizerItem[] = [];
      const nextStore: OrganizerStore = {
        ...store,
        items: store.items.map((item) => {
          if (!itemIds.has(item.id)) return item;
          const updated = normalizeOrganizerItem({ input: parsed.patch, existing: item, userEmail });
          updatedItems.push(updated);
          return updated;
        }),
      };
      await saveOrganizerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({ ok: true, updatedCount: updatedItems.length, items: updatedItems }, null, 2),
        toolMessage: `Updated ${updatedItems.length} organizer item${updatedItems.length === 1 ? "" : "s"}.`,
      };
    }

    case "mark_organizer_items_complete": {
      const parsed = parseToolArgs<{ itemIds: string[] }>(toolCall.arguments);
      if (!parsed.itemIds?.length) {
        throw new Error("At least one organizer item id is required.");
      }
      const itemIds = new Set(parsed.itemIds.map((id) => id.trim()).filter(Boolean));
      if (!itemIds.size) {
        throw new Error("At least one valid organizer item id is required.");
      }
      const { storage, store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const missing = [...itemIds].filter((id) => !store.items.some((item) => item.id === id));
      if (missing.length) {
        throw new Error(`Organizer items not found: ${missing.join(", ")}`);
      }
      const completedItems: OrganizerItem[] = [];
      const nextStore: OrganizerStore = {
        ...store,
        items: store.items.map((item) => {
          if (!itemIds.has(item.id)) return item;
          const updated = normalizeOrganizerItem({
            input: { status: "done" },
            existing: item,
            userEmail,
          });
          completedItems.push(updated);
          return updated;
        }),
      };
      await saveOrganizerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({ ok: true, updatedCount: completedItems.length, items: completedItems }, null, 2),
        toolMessage: `Marked ${completedItems.length} organizer item${completedItems.length === 1 ? "" : "s"} complete.`,
      };
    }

    case "upsert_sweep_review": {
      const parsed = parseToolArgs<{
        statusUpdates: SweepStatusUpdateInput[];
        checklist: SweepChecklistItemInput[];
      }>(toolCall.arguments);
      const { storage, store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const existingMaterialized = store.sweepReview
        ? materializeSweepChecklistItems({
            items: store.items,
            checklist: store.sweepReview.checklist,
            userEmail,
          })
        : { items: store.items, checklist: [] };
      const materialized = materializeSweepChecklistItems({
        items: existingMaterialized.items,
        checklist: parsed.checklist ?? [],
        userEmail,
      });
      const existingReview = store.sweepReview
        ? { ...store.sweepReview, checklist: existingMaterialized.checklist }
        : undefined;
      const nextReview = mergeSweepReview(existingReview, {
        statusUpdates: parsed.statusUpdates ?? [],
        checklist: materialized.checklist,
      });
      const nextStore: OrganizerStore = {
        ...store,
        items: materialized.items,
        sweepReview: nextReview,
      };
      await saveOrganizerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({ ok: true, sweepReview: nextReview }, null, 2),
        toolMessage: `Updated sweep review with ${nextReview.statusUpdates.length} status update${nextReview.statusUpdates.length === 1 ? "" : "s"} and ${nextReview.checklist.filter((item) => item.status === "pending").length} pending checklist item${nextReview.checklist.filter((item) => item.status === "pending").length === 1 ? "" : "s"}.`,
      };
    }

    case "create_organizer_items": {
      const parsed = parseToolArgs<{ items: OrganizerItemInput[] }>(toolCall.arguments);
      if (!parsed.items?.length) {
        throw new Error("At least one organizer item is required.");
      }
      const { storage, store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const created = parsed.items.map((input) => normalizeOrganizerItem({ input, userEmail }));
      const nextStore: OrganizerStore = {
        ...store,
        items: [...created, ...store.items],
      };
      await saveOrganizerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({ ok: true, created }, null, 2),
        toolMessage: `Created ${created.length} organizer item${created.length === 1 ? "" : "s"}.`,
      };
    }

    case "update_organizer_item": {
      const parsed = parseToolArgs<{ itemId: string; patch: Partial<OrganizerItem> }>(toolCall.arguments);
      const { storage, store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const existing = store.items.find((item) => item.id === parsed.itemId);
      if (!existing) {
        throw new Error(`Organizer item not found: ${parsed.itemId}`);
      }
      const updated = normalizeOrganizerItem({ input: parsed.patch, existing, userEmail });
      const nextStore: OrganizerStore = {
        ...store,
        items: store.items.map((item) => item.id === parsed.itemId ? updated : item),
      };
      await saveOrganizerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({ ok: true, item: updated }, null, 2),
        toolMessage: `Updated organizer item ${updated.title}.`,
      };
    }

    case "delete_organizer_item": {
      const parsed = parseToolArgs<{ itemId: string }>(toolCall.arguments);
      const { storage, store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      const existing = store.items.find((item) => item.id === parsed.itemId);
      if (!existing) {
        throw new Error(`Organizer item not found: ${parsed.itemId}`);
      }
      const nextStore: OrganizerStore = {
        ...store,
        items: store.items.filter((item) => item.id !== parsed.itemId),
      };
      await saveOrganizerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({ ok: true, deletedId: parsed.itemId }, null, 2),
        toolMessage: `Deleted organizer item ${existing.title}.`,
      };
    }

    case "list_work_manager_items": {
      const parsed = parseToolArgs<{ slotPath: string[]; query?: string }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-work-manager");
      const { storage, store } = await loadWorkManagerStore(getS3Client, {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      }, configBucket, configPath, projectId);
      const itemsById = new Map(store.items.map((item) => [item.id, item]));
      const items = store.items
        .map((item) => ({
          ...item,
          dependencyTitles: item.dependencies.map((depId) => itemsById.get(depId)?.title ?? depId),
        }))
        .filter((item) => matchesQuery(JSON.stringify(item), parsed.query ?? ""));
      return {
        output: JSON.stringify({
          slotPath: parsed.slotPath,
          bucket: storage.bucket,
          storeKey: storage.storeKey,
          count: items.length,
          totalCount: store.items.length,
          items,
        }, null, 2),
        toolMessage: `Listed ${items.length} work-manager item${items.length === 1 ? "" : "s"}.`,
      };
    }

    case "create_work_manager_items": {
      const parsed = parseToolArgs<{ slotPath: string[]; items: WorkItemInput[] }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-work-manager");
      const { storage, store } = await loadWorkManagerStore(getS3Client, {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      }, configBucket, configPath, projectId);
      const prepared = prepareWorkInputs(parsed.items);
      const titleToId = buildWorkTitleMap(store.items, prepared);
      const created = prepared.map((input) => normalizeWorkItem({ input, userEmail, titleToId }));
      const nextStore: WorkStore = { ...store, items: [...created, ...store.items] };
      await saveWorkManagerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          createdItemIds: created.map((item) => item.id),
          itemCount: nextStore.items.length,
        }, null, 2),
        toolMessage: `Created ${created.length} work item${created.length === 1 ? "" : "s"} in ${parsed.slotPath.join(" / ")}.`,
      };
    }

    case "update_work_manager_item": {
      const parsed = parseToolArgs<{ slotPath: string[]; itemId: string; patch: Partial<WorkItemInput> }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-work-manager");
      const { storage, store } = await loadWorkManagerStore(getS3Client, {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      }, configBucket, configPath, projectId);
      const existing = store.items.find((item) => item.id === parsed.itemId);
      if (!existing) throw new Error(`Work item not found: ${parsed.itemId}`);
      const input = { ...parsed.patch, id: existing.id, title: parsed.patch.title ?? existing.title } as WorkItemInput;
      const titleToId = buildWorkTitleMap(store.items, [input]);
      const updated = normalizeWorkItem({ input, existing, userEmail, titleToId });
      const nextStore: WorkStore = {
        ...store,
        items: store.items.map((item) => item.id === parsed.itemId ? updated : item),
      };
      await saveWorkManagerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          item: updated,
        }, null, 2),
        toolMessage: `Updated work item ${parsed.itemId}.`,
      };
    }

    case "delete_work_manager_item": {
      const parsed = parseToolArgs<{ slotPath: string[]; itemId: string; deleteAttachments?: boolean }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-work-manager");
      const { storage, store } = await loadWorkManagerStore(getS3Client, {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      }, configBucket, configPath, projectId);
      const existing = store.items.find((item) => item.id === parsed.itemId);
      if (!existing) throw new Error(`Work item not found: ${parsed.itemId}`);
      if (parsed.deleteAttachments) {
        const s3 = await getS3Client(storage.bucket);
        await Promise.all(existing.attachments.map((attachment) =>
          s3.send(new DeleteObjectCommand({ Bucket: attachment.bucket, Key: attachment.key })).catch(() => undefined)
        ));
      }
      const nextStore: WorkStore = {
        ...store,
        items: store.items
          .filter((item) => item.id !== parsed.itemId)
          .map((item) => ({ ...item, dependencies: item.dependencies.filter((depId) => depId !== parsed.itemId) })),
      };
      await saveWorkManagerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          itemId: parsed.itemId,
          itemCount: nextStore.items.length,
        }, null, 2),
        toolMessage: `Deleted work item ${parsed.itemId}.`,
      };
    }

    case "attach_project_asset_to_work_item": {
      const parsed = parseToolArgs<{ slotPath: string[]; itemId: string; assetId: string }>(toolCall.arguments);
      if (!assetsTable) throw new Error("Project asset table is not configured.");
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-work-manager");
      const { storage, store } = await loadWorkManagerStore(getS3Client, {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      }, configBucket, configPath, projectId);
      const existing = store.items.find((item) => item.id === parsed.itemId);
      if (!existing) throw new Error(`Work item not found: ${parsed.itemId}`);
      const ddb = await getDdbClient();
      const assets = await listAssets({ ddb, tableName: assetsTable, projectId });
      const asset = assets.find((item) => item.assetId === parsed.assetId);
      if (!asset) throw new Error(`Project asset not found: ${parsed.assetId}`);
      const version = getCurrentAssetVersion(asset);
      const attachment: WorkAttachment = {
        id: makeAttachmentId(),
        name: asset.label || basename(version.key),
        bucket: version.bucket,
        key: version.key,
        size: version.sizeBytes ?? 0,
        contentType: version.mimeType,
        uploadedAt: nowIso(),
        uploadedBy: userEmail,
      };
      const nextStore: WorkStore = {
        ...store,
        items: store.items.map((item) => (
          item.id === parsed.itemId
            ? { ...item, attachments: [...item.attachments, attachment], updatedAt: nowIso() }
            : item
        )),
      };
      await saveWorkManagerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          itemId: parsed.itemId,
          attachment,
        }, null, 2),
        toolMessage: `Attached asset ${parsed.assetId} to work item ${parsed.itemId}.`,
      };
    }

    case "replace_work_manager_items": {
      const parsed = parseToolArgs<{ slotPath: string[]; replaceExisting?: boolean; items: WorkItemInput[] }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-work-manager");
      const { storage, store } = await loadWorkManagerStore(getS3Client, {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      }, configBucket, configPath, projectId);
      const baseItems = parsed.replaceExisting ? [] : store.items;
      const prepared = parsed.items.map((input) => {
        const existing = input.id
          ? baseItems.find((item) => item.id === input.id)
          : baseItems.find((item) => item.title.trim().toLowerCase() === input.title.trim().toLowerCase());
        return { ...input, id: input.id ?? existing?.id ?? makeWorkId() };
      });
      const titleToId = buildWorkTitleMap(baseItems, prepared);
      const updatedById = new Map<string, WorkItem>();
      for (const input of prepared) {
        const existing = baseItems.find((item) => item.id === input.id);
        updatedById.set(input.id!, normalizeWorkItem({ input, existing, userEmail, titleToId }));
      }
      const nextItems = parsed.replaceExisting
        ? prepared.map((input) => updatedById.get(input.id!)!)
        : [
            ...prepared.map((input) => updatedById.get(input.id!)!),
            ...baseItems.filter((item) => !updatedById.has(item.id)),
          ];
      const nextStore: WorkStore = { ...store, items: nextItems };
      await saveWorkManagerStore(getS3Client, storage, nextStore);
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          replaceExisting: Boolean(parsed.replaceExisting),
          itemCount: nextStore.items.length,
          upsertedItemIds: prepared.map((item) => item.id),
        }, null, 2),
        toolMessage: `${parsed.replaceExisting ? "Replaced" : "Upserted"} ${prepared.length} work item${prepared.length === 1 ? "" : "s"} in ${parsed.slotPath.join(" / ")}.`,
      };
    }

    case "create_links_slot": {
      const parsed = parseToolArgs<{
        parentSlotPath?: string[];
        slotId: string;
        title: string;
        links: Array<{ text: string; url: string }>;
      }>(toolCall.arguments);
      const links = parsed.links
        .map((link) => ({
          text: link.text.trim(),
          url: normalizeExternalUrl(link.url),
        }))
        .filter((link) => link.text && link.url);
      if (!links.length) throw new Error("At least one valid link is required.");
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const entry = findModuleEntry(registryEntries, "modules/links");
      if (!entry) throw new Error("Published module not found: modules/links");
      const parentPath = parsed.parentSlotPath ?? [];
      const nextSlot: ChildSlot = {
        slotId: parsed.slotId,
        app: { bucket: entry.bundleBucket, key: entry.bundlePath },
        meta: {
          title: parsed.title,
          links,
        },
      };
      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children: upsertSlotAtPath({
          children: context.rootConfig.children,
          parentSlotPath: parentPath,
          slot: nextSlot,
        }),
      };
      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: [...parentPath, parsed.slotId],
          links,
        }, null, 2),
        toolMessage: `Created links slot ${[...parentPath, parsed.slotId].join(" / ")} with ${links.length} link${links.length === 1 ? "" : "s"}.`,
        mutatedWorkspace: true,
      };
    }

    case "set_links_slot_items": {
      const parsed = parseToolArgs<{
        slotPath: string[];
        links: Array<{ text: string; url: string }>;
      }>(toolCall.arguments);
      const links = parsed.links
        .map((link) => ({
          text: link.text.trim(),
          url: normalizeExternalUrl(link.url),
        }))
        .filter((link) => link.text && link.url);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-links");
      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children: upsertSlotAtPath({
          children: context.rootConfig.children,
          parentSlotPath: parsed.slotPath.slice(0, -1),
          slot: {
            ...slot,
            meta: {
              ...(slot.meta ?? {}),
              links,
            },
          },
        }),
      };
      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          links,
        }, null, 2),
        toolMessage: `Updated ${links.length} link${links.length === 1 ? "" : "s"} in ${parsed.slotPath.join(" / ")}.`,
        mutatedWorkspace: true,
      };
    }

    case "create_webview_slot": {
      const parsed = parseToolArgs<{
        parentSlotPath?: string[];
        slotId: string;
        title: string;
        url: string;
      }>(toolCall.arguments);
      const url = normalizeExternalUrl(parsed.url);
      if (!url) throw new Error("A valid URL is required.");
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const entry = findModuleEntry(registryEntries, "modules/webview");
      if (!entry) throw new Error("Published module not found: modules/webview");
      const parentPath = parsed.parentSlotPath ?? [];
      const nextSlot: ChildSlot = {
        slotId: parsed.slotId,
        app: { bucket: entry.bundleBucket, key: entry.bundlePath },
        meta: {
          title: parsed.title,
          url,
        },
      };
      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children: upsertSlotAtPath({
          children: context.rootConfig.children,
          parentSlotPath: parentPath,
          slot: nextSlot,
        }),
      };
      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: [...parentPath, parsed.slotId],
          url,
        }, null, 2),
        toolMessage: `Created webview slot ${[...parentPath, parsed.slotId].join(" / ")}.`,
        mutatedWorkspace: true,
      };
    }

    case "set_webview_url": {
      const parsed = parseToolArgs<{ slotPath: string[]; url: string }>(toolCall.arguments);
      const url = normalizeExternalUrl(parsed.url);
      if (!url) throw new Error("A valid URL is required.");
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-webview");
      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children: upsertSlotAtPath({
          children: context.rootConfig.children,
          parentSlotPath: parsed.slotPath.slice(0, -1),
          slot: {
            ...slot,
            meta: {
              ...(slot.meta ?? {}),
              url,
            },
          },
        }),
      };
      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          url,
        }, null, 2),
        toolMessage: `Updated webview URL for ${parsed.slotPath.join(" / ")}.`,
        mutatedWorkspace: true,
      };
    }

    case "replace_document_viewer_asset": {
      const parsed = parseToolArgs<{
        slotPath: string[];
        assetId?: string;
        workspacePath?: string;
        filename?: string;
        label?: string;
      }>(toolCall.arguments);
      if (!assetsTable) throw new Error("Project asset table is not configured.");
      if (!parsed.assetId && !parsed.workspacePath) {
        throw new Error("Provide either assetId or workspacePath.");
      }
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-document-viewer");

      let docMeta: { key: string; filename: string; bucket?: string; assetId?: string; versionId?: string };
      if (parsed.assetId) {
        const ddb = await getDdbClient();
        const assets = await listAssets({ ddb, tableName: assetsTable, projectId });
        const asset = assets.find((item) => item.assetId === parsed.assetId);
        if (!asset) throw new Error(`Project asset not found: ${parsed.assetId}`);
        const version = getCurrentAssetVersion(asset);
        docMeta = {
          key: version.key,
          filename: asset.label || basename(version.key),
          bucket: version.bucket,
          assetId: asset.assetId,
          versionId: version.versionId,
        };
      } else {
        if (!bridge) throw new Error("Local agent bridge is not configured.");
        const workspaceFile = await callBridge<{ content: string }>(bridge, "read_workspace_file", {
          path: parsed.workspacePath,
          encoding: "base64",
        });
        const bytes = Uint8Array.from(atob(workspaceFile.content), (ch) => ch.charCodeAt(0));
        const filename = parsed.filename ?? basename(parsed.workspacePath!);
        const created = await createProjectAssetFromBytes({
          getS3Client,
          getDdbClient,
          assetsTable,
          projectId,
          bucket: configBucket,
          label: parsed.label ?? filename,
          filename,
          bytes,
          mimeType: guessMimeType(filename, "application/pdf"),
          meta: {
            kind: "file",
            path: filename,
            sourceWorkspacePath: parsed.workspacePath,
            moduleInstanceId: slot.slotId,
            moduleType: "module-document-viewer",
          },
        });
        docMeta = {
          key: created.key,
          filename,
          bucket: created.bucket,
          assetId: created.assetId,
          versionId: created.versionId,
        };
      }

      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children: upsertSlotAtPath({
          children: context.rootConfig.children,
          parentSlotPath: parsed.slotPath.slice(0, -1),
          slot: {
            ...slot,
            meta: {
              ...(slot.meta ?? {}),
              doc: docMeta,
            },
          },
        }),
      };
      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          doc: docMeta,
        }, null, 2),
        toolMessage: `Replaced document for ${parsed.slotPath.join(" / ")}.`,
        mutatedWorkspace: true,
      };
    }

    case "list_registered_resources": {
      const parsed = parseToolArgs<{ query?: string; limit?: number }>(toolCall.arguments);
      const resources = [...loadedResources.values()]
        .filter((resource) => matchesQuery(JSON.stringify(resource), parsed.query ?? ""))
        .slice(0, parsed.limit ?? 25)
        .map((resource) => ({
          id: resource.id,
          label: resource.label,
          type: resource.type,
          bucket: resource.bucket,
          key: resource.key,
          table: resource.table,
          mimeType: resource.mimeType,
        }));
      return {
        output: JSON.stringify({ count: resources.length, resources }, null, 2),
        toolMessage: `Listed ${resources.length} registered resources.`,
      };
    }

    case "list_available_modules": {
      const parsed = parseToolArgs<{ query?: string; limit?: number }>(toolCall.arguments);
      const modules = registryEntries
        .filter((entry) => matchesQuery(JSON.stringify(entry), parsed.query ?? ""))
        .slice(0, parsed.limit ?? 40)
        .map((entry) => ({
          moduleName: entry.moduleName,
          displayName: entry.displayName,
          description: entry.description,
          category: entry.category,
          pickerGroup: entry.pickerGroup,
          bundlePath: entry.bundlePath,
        }));
      return {
        output: JSON.stringify({ count: modules.length, modules }, null, 2),
        toolMessage: `Listed ${modules.length} available published modules.`,
      };
    }

    case "list_workspace_files": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const parsed = parseToolArgs<{ path?: string; recursive?: boolean; limit?: number }>(toolCall.arguments);
      const result = await callBridge<unknown>(bridge, "list_workspace_files", parsed);
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: "Listed files from the local workspace bridge.",
      };
    }

    case "read_workspace_file": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const parsed = parseToolArgs<{ path: string; encoding?: string }>(toolCall.arguments);
      const result = await callBridge<unknown>(bridge, "read_workspace_file", parsed);
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: `Read workspace file ${parsed.path}.`,
      };
    }

    case "write_workspace_file": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const parsed = parseToolArgs<{ path: string; content: string; encoding?: string; mode?: string }>(toolCall.arguments);
      const result = await callBridge<unknown>(bridge, "write_workspace_file", parsed);
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: `Wrote workspace file ${parsed.path}.`,
      };
    }

    case "run_workspace_command": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const parsed = parseToolArgs<{ command: string; cwd?: string; timeoutMs?: number }>(toolCall.arguments);
      const result = await callBridge<unknown>(bridge, "run_workspace_command", parsed);
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: `Ran workspace command: ${parsed.command}`,
      };
    }

    // Was declared as a tool with no matching case here — every call fell through to the
    // "Unsupported tool" error below despite the bridge fully supporting it.
    case "execute_tcp_command": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const parsed = parseToolArgs<Record<string, unknown>>(toolCall.arguments);
      const result = await callBridge<unknown>(bridge, "execute_tcp_command", parsed);
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: `Sent TCP command to ${parsed["host"]}:${parsed["port"] ?? "?"}.`,
      };
    }

    case "execute_http_request": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const parsed = parseToolArgs<Record<string, unknown>>(toolCall.arguments);
      const result = await callBridge<unknown>(bridge, "execute_http_request", parsed);
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: `${parsed["method"] ?? "GET"} ${parsed["url"]}`,
      };
    }

    case "get_python_environment": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const result = await callBridge<unknown>(bridge, "get_python_environment");
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: "Loaded the managed Python environment details.",
      };
    }

    case "check_python_dependencies": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const parsed = parseToolArgs<{ packages: string[] }>(toolCall.arguments);
      const result = await callBridge<unknown>(bridge, "check_python_dependencies", parsed);
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: `Checked Python dependencies: ${parsed.packages.join(", ")}.`,
      };
    }

    case "install_python_dependencies": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const parsed = parseToolArgs<{ packages: string[] }>(toolCall.arguments);
      const result = await callBridge<unknown>(bridge, "install_python_dependencies", parsed);
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: `Installed approved Python dependencies: ${parsed.packages.join(", ")}.`,
      };
    }

    case "run_python_script": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const parsed = parseToolArgs<{ script: string; cwd?: string; timeoutMs?: number }>(toolCall.arguments);
      const result = await callBridge<unknown>(bridge, "run_python_script", parsed);
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: "Ran a Python script in the managed local environment.",
      };
    }

    case "extract_pdf_text": {
      if (!bridge) throw new Error("Local agent bridge is not configured.");
      const parsed = parseToolArgs<{ path: string; maxPages?: number }>(toolCall.arguments);
      const result = await callBridge<unknown>(bridge, "extract_pdf_text", parsed);
      return {
        output: JSON.stringify(result, null, 2),
        toolMessage: `Extracted PDF text from ${parsed.path}.`,
      };
    }

    case "upsert_root_slot": {
      const parsed = parseToolArgs<ModuleToolArgs>(toolCall.arguments);
      // This tool only ever creates the one top-level slot named here — it has no children concept.
      // Silently dropping an unexpected "children" argument would look like success while quietly
      // discarding most of what was asked for, so reject it with a pointer to the right tool instead.
      if ((parsed as Record<string, unknown>)["children"] !== undefined) {
        throw new Error(
          "upsert_root_slot does not accept children. Create this slot first, then add each child " +
          "with its own upsert_slot(parentSlotPath: [slotId], ...) call.",
        );
      }
      const entry = findModuleEntry(registryEntries, parsed.moduleName);
      if (!entry) {
        throw new Error(`Published module not found: ${parsed.moduleName}`);
      }

      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const children = [...(context.rootConfig.children ?? [])];
      const meta = { ...(parsed.meta ?? {}) };
      if (parsed.title && meta["title"] === undefined) {
        meta["title"] = parsed.title;
      }
      const nextResources = normalizeResources(parsed.resources, "Root slot");

      const nextSlot: ChildSlot = {
        slotId: parsed.slotId,
        app: {
          bucket: entry.bundleBucket,
          key: entry.bundlePath,
        },
        meta: Object.keys(meta).length ? meta : undefined,
        resources: nextResources,
      };

      const existingIndex = children.findIndex((child) => child.slotId === parsed.slotId);
      if (existingIndex >= 0) {
        const existing = children[existingIndex]!;
        children[existingIndex] = {
          ...existing,
          app: nextSlot.app,
          meta: nextSlot.meta ?? existing.meta,
          resources: nextSlot.resources ?? existing.resources,
        };
      } else {
        children.push(nextSlot);
      }

      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children,
      };

      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });
      return {
        output: JSON.stringify({
          status: "ok",
          action: existingIndex >= 0 ? "updated" : "created",
          slotId: parsed.slotId,
          moduleName: entry.moduleName,
          bundlePath: entry.bundlePath,
        }, null, 2),
        toolMessage: `${existingIndex >= 0 ? "Updated" : "Created"} root slot ${parsed.slotId} using ${entry.moduleName}.`,
        mutatedWorkspace: true,
      };
    }

    case "remove_root_slot": {
      const parsed = parseToolArgs<{ slotId: string }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const before = context.rootConfig.children ?? [];
      const after = before.filter((child) => child.slotId !== parsed.slotId);
      if (after.length === before.length) {
        throw new Error(`No top-level slot found with id ${parsed.slotId}.`);
      }
      await writeRootConfig({
        getS3Client,
        configBucket,
        configPath,
        rootConfig: { ...context.rootConfig, children: after },
      });
      return {
        output: JSON.stringify({ status: "ok", action: "removed", slotId: parsed.slotId }, null, 2),
        toolMessage: `Removed root slot ${parsed.slotId}.`,
        mutatedWorkspace: true,
      };
    }

    case "list_slot_tree": {
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const tree = buildSlotTree(context.rootConfig.children);
      return {
        output: JSON.stringify({
          projectId,
          rootModule: context.rootConfig.app,
          slotTree: tree,
        }, null, 2),
        toolMessage: "Loaded the app-space slot tree.",
      };
    }

    case "focus_slot": {
      const parsed = parseToolArgs<{ slotPath: string[]; bucket?: string; configPath?: string }>(toolCall.arguments);
      if ((parsed.bucket && !parsed.configPath) || (!parsed.bucket && parsed.configPath)) {
        throw new Error("bucket and configPath must be provided together when navigating to another project.");
      }
      try {
        window.sessionStorage.setItem("auth-shell:pending-slot-focus", parsed.slotPath.join("/"));
      } catch {
        // ignore storage issues and rely on immediate event delivery
      }
      if (parsed.bucket && parsed.configPath) {
        const url = new URL(window.location.href);
        url.searchParams.set("bucket", parsed.bucket);
        url.searchParams.set("config", parsed.configPath);
        history.pushState(null, "", url.toString());
        window.dispatchEvent(new Event("shell:navigate"));
      }
      window.dispatchEvent(new CustomEvent("shell:focus-slot", { detail: { slotPath: parsed.slotPath } }));
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          navigatedToProject: Boolean(parsed.bucket && parsed.configPath),
        }, null, 2),
        toolMessage: `Focused slot ${parsed.slotPath.join(" / ")}.`,
      };
    }

    case "read_documentation_tree": {
      const parsed = parseToolArgs<{ slotPath: string[]; includeContent?: boolean; maxCharsPerDoc?: number }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-documentation-viewer");
      const slotConfig: ModuleConfig = {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      };
      const { storage, manifest, contents } = await loadDocumentationSlotState(getS3Client, slotConfig);
      const maxCharsPerDoc = Math.max(200, Math.min(parsed.maxCharsPerDoc ?? 12000, 50000));
      const docs = Object.values(manifest.docs).map((doc) => ({
        id: doc.id,
        title: doc.title,
        kind: doc.kind ?? "page",
        parentId: doc.parentId,
        children: doc.children,
        slug: doc.slug,
        relativePath: doc.relativePath,
        content: parsed.includeContent ? (contents[doc.id] ?? "").slice(0, maxCharsPerDoc) : undefined,
        contentPreview: (contents[doc.id] ?? "").slice(0, 600),
      }));
      return {
        output: JSON.stringify({
          slotPath: parsed.slotPath,
          storage,
          rootDocId: manifest.rootDocId,
          docs,
        }, null, 2),
        toolMessage: `Read documentation tree for ${parsed.slotPath.join(" / ")}.`,
      };
    }

    case "search_documentation_content": {
      const parsed = parseToolArgs<{ slotPath: string[]; query: string; limit?: number; maxSnippetChars?: number }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-documentation-viewer");
      const slotConfig: ModuleConfig = {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      };
      const { storage, manifest, contents } = await loadDocumentationSlotState(getS3Client, slotConfig);
      const query = parsed.query.trim().toLowerCase();
      const limit = Math.max(1, Math.min(parsed.limit ?? 20, 100));
      const maxSnippetChars = Math.max(80, Math.min(parsed.maxSnippetChars ?? 500, 4000));
      if (!query) {
        throw new Error("query is required.");
      }
      const terms = query.split(/\s+/).filter(Boolean);
      const matches = Object.values(manifest.docs)
        .map((doc) => {
          const content = contents[doc.id] ?? "";
          const haystack = `${doc.title}\n${content}`.toLowerCase();
          let score = haystack.includes(query) ? 50 : 0;
          for (const term of terms) {
            if (haystack.includes(term)) score += 10;
          }
          const firstHit = terms
            .map((term) => haystack.indexOf(term))
            .filter((idx) => idx >= 0)
            .sort((a, b) => a - b)[0] ?? (haystack.indexOf(query) >= 0 ? haystack.indexOf(query) : -1);
          let snippet = "";
          if (firstHit >= 0) {
            const start = Math.max(0, firstHit - Math.floor(maxSnippetChars / 3));
            const end = Math.min(content.length, start + maxSnippetChars);
            snippet = content.slice(start, end);
          } else {
            snippet = content.slice(0, maxSnippetChars);
          }
          return {
            id: doc.id,
            title: doc.title,
            kind: doc.kind ?? "page",
            parentId: doc.parentId,
            relativePath: doc.relativePath,
            score,
            snippet,
          };
        })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
        .slice(0, limit);
      return {
        output: JSON.stringify({
          slotPath: parsed.slotPath,
          storage,
          query: parsed.query,
          count: matches.length,
          matches,
        }, null, 2),
        toolMessage: `Searched documentation content for "${parsed.query}" in ${parsed.slotPath.join(" / ")}.`,
      };
    }

    case "read_documentation_pages": {
      const parsed = parseToolArgs<{ slotPath: string[]; docIds: string[]; maxCharsPerDoc?: number }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-documentation-viewer");
      const slotConfig: ModuleConfig = {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      };
      const { storage, manifest, contents } = await loadDocumentationSlotState(getS3Client, slotConfig);
      const maxCharsPerDoc = Math.max(200, Math.min(parsed.maxCharsPerDoc ?? 12000, 50000));
      const docs = parsed.docIds.map((docId) => {
        const doc = manifest.docs[docId];
        if (!doc) {
          throw new Error(`Documentation page not found: ${docId}`);
        }
        const content = contents[docId] ?? "";
        return {
          id: doc.id,
          title: doc.title,
          kind: doc.kind ?? "page",
          parentId: doc.parentId,
          children: doc.children,
          slug: doc.slug,
          relativePath: doc.relativePath,
          content: content.slice(0, maxCharsPerDoc),
          truncated: content.length > maxCharsPerDoc,
        };
      });
      return {
        output: JSON.stringify({
          slotPath: parsed.slotPath,
          storage,
          docs,
        }, null, 2),
        toolMessage: `Read ${docs.length} documentation page${docs.length === 1 ? "" : "s"} from ${parsed.slotPath.join(" / ")}.`,
      };
    }

    case "create_documentation_page": {
      const parsed = parseToolArgs<{
        slotPath: string[];
        currentDocId: string;
        title: string;
        action: LinkAction;
        content?: string;
      }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-documentation-viewer");
      const slotConfig: ModuleConfig = {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      };
      const { storage, manifest, contents } = await loadDocumentationSlotState(getS3Client, slotConfig);
      if (!manifest.docs[parsed.currentDocId]) {
        throw new Error(`Documentation page not found: ${parsed.currentDocId}`);
      }
      const created = createLinkedPage(manifest, contents, parsed.currentDocId, parsed.title, parsed.action);
      const nextContents = {
        ...created.contents,
        [created.newDocId]: parsed.content ?? created.contents[created.newDocId] ?? `# ${parsed.title}\n\n`,
      };
      await persistDocumentationSlotState({
        getS3Client,
        storage,
        previousManifest: manifest,
        nextManifest: created.manifest,
        contents: nextContents,
      });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          docId: created.newDocId,
          relativePath: created.manifest.docs[created.newDocId]?.relativePath,
        }, null, 2),
        toolMessage: `Created documentation page ${parsed.title}.`,
      };
    }

    case "update_documentation_page": {
      const parsed = parseToolArgs<{ slotPath: string[]; docId: string; content: string }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-documentation-viewer");
      const slotConfig: ModuleConfig = {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      };
      const { storage, manifest } = await loadDocumentationSlotState(getS3Client, slotConfig);
      if (!manifest.docs[parsed.docId]) {
        throw new Error(`Documentation page not found: ${parsed.docId}`);
      }
      if ((manifest.docs[parsed.docId].kind ?? "page") === "section" || !manifest.docs[parsed.docId].relativePath) {
        throw new Error(`Documentation section cannot be edited as a markdown page: ${parsed.docId}`);
      }
      const s3 = await getS3Client(storage.bucket);
      await writeTextObject(s3, storage.bucket, getDocKey(storage, manifest.docs[parsed.docId].relativePath), parsed.content, "text/markdown");
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          docId: parsed.docId,
        }, null, 2),
        toolMessage: `Updated documentation page ${parsed.docId}.`,
      };
    }

    case "rename_documentation_page": {
      const parsed = parseToolArgs<{ slotPath: string[]; docId: string; title: string }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-documentation-viewer");
      const slotConfig: ModuleConfig = {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      };
      const { storage, manifest, contents } = await loadDocumentationSlotState(getS3Client, slotConfig);
      if (!manifest.docs[parsed.docId]) {
        throw new Error(`Documentation page not found: ${parsed.docId}`);
      }
      const nextManifest = renameDoc(manifest, parsed.docId, parsed.title);
      await persistDocumentationSlotState({
        getS3Client,
        storage,
        previousManifest: manifest,
        nextManifest,
        contents,
      });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          docId: parsed.docId,
          title: parsed.title,
        }, null, 2),
        toolMessage: `Renamed documentation page ${parsed.docId}.`,
      };
    }

    case "move_documentation_page": {
      const parsed = parseToolArgs<{ slotPath: string[]; docId: string; direction: MoveDirection }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-documentation-viewer");
      const slotConfig: ModuleConfig = {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      };
      const { storage, manifest, contents } = await loadDocumentationSlotState(getS3Client, slotConfig);
      if (!manifest.docs[parsed.docId]) {
        throw new Error(`Documentation page not found: ${parsed.docId}`);
      }
      const nextManifest = moveDoc(manifest, parsed.docId, parsed.direction);
      await persistDocumentationSlotState({
        getS3Client,
        storage,
        previousManifest: manifest,
        nextManifest,
        contents,
      });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          docId: parsed.docId,
          direction: parsed.direction,
        }, null, 2),
        toolMessage: `Moved documentation page ${parsed.docId} ${parsed.direction}.`,
      };
    }

    case "delete_documentation_page": {
      const parsed = parseToolArgs<{ slotPath: string[]; docId: string }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const slot = requireModuleAtPath(context.rootConfig, parsed.slotPath, "module-documentation-viewer");
      const slotConfig: ModuleConfig = {
        id: slot.slotId,
        app: slot.app,
        meta: slot.meta,
        resources: slot.resources,
        children: slot.children,
      };
      const { storage, manifest, contents } = await loadDocumentationSlotState(getS3Client, slotConfig);
      if (!manifest.docs[parsed.docId]) {
        throw new Error(`Documentation page not found: ${parsed.docId}`);
      }
      const removed = removeDoc(manifest, contents, parsed.docId);
      await persistDocumentationSlotState({
        getS3Client,
        storage,
        previousManifest: manifest,
        nextManifest: removed.manifest,
        contents: removed.contents,
      });
      return {
        output: JSON.stringify({
          status: "ok",
          slotPath: parsed.slotPath,
          docId: parsed.docId,
          nextSelectedId: removed.nextSelectedId,
        }, null, 2),
        toolMessage: `Deleted documentation page ${parsed.docId}.`,
      };
    }

    case "upsert_slot": {
      const parsed = parseToolArgs<GenericSlotToolArgs>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const parentPath = parsed.parentSlotPath ?? [];
      const existing = findSlotInChildren(context.rootConfig.children, [...parentPath, parsed.slotId]);

      let app = existing?.app;
      if (parsed.moduleName?.trim()) {
        const entry = findModuleEntry(registryEntries, parsed.moduleName);
        if (!entry) {
          throw new Error(`Published module not found: ${parsed.moduleName}`);
        }
        app = {
          bucket: entry.bundleBucket,
          key: entry.bundlePath,
        };
      }

      if (!app) {
        throw new Error("moduleName is required when creating a new slot.");
      }

      const mergedMeta = {
        ...(existing?.meta ?? {}),
        ...(parsed.meta ?? {}),
      };
      if (parsed.title && mergedMeta["title"] === undefined) {
        mergedMeta["title"] = parsed.title;
      } else if (parsed.title) {
        mergedMeta["title"] = parsed.title;
      }
      const nextResources = parsed.resources === undefined
        ? existing?.resources
        : normalizeResources(parsed.resources, `Slot ${[...parentPath, parsed.slotId].join(" / ")}`);

      const nextChildren = parsed.replaceChildren
        ? normalizeChildSlots(parsed.children ?? [], `Slot ${[...parentPath, parsed.slotId].join(" / ")}`, registryEntries)
        : (parsed.children
            ? normalizeChildSlots(parsed.children, `Slot ${[...parentPath, parsed.slotId].join(" / ")}`, registryEntries)
            : existing?.children);

      const nextSlot: ChildSlot = {
        slotId: parsed.slotId,
        app,
        meta: Object.keys(mergedMeta).length ? mergedMeta : undefined,
        resources: nextResources,
        children: nextChildren,
      };

      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children: upsertSlotAtPath({
          children: context.rootConfig.children,
          parentSlotPath: parentPath,
          slot: nextSlot,
        }),
      };

      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });
      return {
        output: JSON.stringify({
          status: "ok",
          action: existing ? "updated" : "created",
          parentSlotPath: parentPath,
          slotPath: [...parentPath, parsed.slotId],
          moduleKey: nextSlot.app.key,
        }, null, 2),
        toolMessage: `${existing ? "Updated" : "Created"} slot ${[...parentPath, parsed.slotId].join(" / ")}.`,
        mutatedWorkspace: true,
      };
    }

    case "remove_slot": {
      const parsed = parseToolArgs<{ slotPath: string[] }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const updatedRoot: ModuleConfig = {
        ...context.rootConfig,
        children: removeSlotAtPath(context.rootConfig.children, parsed.slotPath),
      };
      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: updatedRoot });
      return {
        output: JSON.stringify({
          status: "ok",
          action: "removed",
          slotPath: parsed.slotPath,
        }, null, 2),
        toolMessage: `Removed slot ${parsed.slotPath.join(" / ")}.`,
        mutatedWorkspace: true,
      };
    }

    case "update_root_config": {
      const parsed = parseToolArgs<{
        moduleName?: string;
        meta?: Record<string, unknown>;
        resources?: Resource[];
        replaceResources?: boolean;
        theme?: ModuleConfig["theme"];
      }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const nextParsedResources = parsed.resources
        ? normalizeResources(parsed.resources, "Root config")
        : undefined;

      let nextApp = context.rootConfig.app;
      if (parsed.moduleName?.trim()) {
        const entry = findModuleEntry(registryEntries, parsed.moduleName);
        if (!entry) {
          throw new Error(`Published module not found: ${parsed.moduleName}`);
        }
        nextApp = {
          bucket: entry.bundleBucket,
          key: entry.bundlePath,
        };
      }

      const nextRoot: ModuleConfig = {
        ...context.rootConfig,
        app: nextApp,
        meta: parsed.meta
          ? { ...(context.rootConfig.meta ?? {}), ...parsed.meta }
          : context.rootConfig.meta,
        resources: nextParsedResources
          ? (parsed.replaceResources ? nextParsedResources : [...(context.rootConfig.resources ?? []), ...nextParsedResources])
          : context.rootConfig.resources,
        theme: parsed.theme
          ? { ...(context.rootConfig.theme ?? {}), ...parsed.theme }
          : context.rootConfig.theme,
      };

      await writeRootConfig({ getS3Client, configBucket, configPath, rootConfig: nextRoot });
      return {
        output: JSON.stringify({
          status: "ok",
          rootModuleKey: nextRoot.app.key,
          metaKeys: Object.keys(nextRoot.meta ?? {}),
          resourceCount: nextRoot.resources?.length ?? 0,
          theme: nextRoot.theme ?? null,
        }, null, 2),
        toolMessage: "Updated root app-space config.",
        mutatedWorkspace: true,
      };
    }

    case "get_test_manager_schema_guide": {
      return {
        output: testManagerSchemaGuideMd,
        toolMessage: "Read the test-manager YAML authoring guide and worked example.",
      };
    }

    case "get_test_manager_spec": {
      const parsed = parseToolArgs<{ slot_id?: string; slotPath?: string[] }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const resolved = resolveTestManagerSlotRef(context.rootConfig, parsed);
      const storage = getTestManagerStorage(resolved.slotId, configBucket, configPath);
      const yaml = await readOptionalText(getS3Client, storage.bucket, storage.definitionKey);
      if (!yaml) {
        return {
          output: JSON.stringify({ ok: false, error: "No spec found for this slot. The test-manager may not have a definition.yaml yet." }),
          toolMessage: `No test spec found for slot "${resolved.slotPath.join(" / ")}".`,
        };
      }
      return {
        output: yaml,
        toolMessage: `Read test-manager spec for slot "${resolved.slotPath.join(" / ")}" (${yaml.length} chars).`,
      };
    }

    case "summarize_test_manager_spec": {
      const parsed = parseToolArgs<{ slot_id?: string; slotPath?: string[] }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const resolved = resolveTestManagerSlotRef(context.rootConfig, parsed);
      const storage = getTestManagerStorage(resolved.slotId, configBucket, configPath);
      const yaml = await readOptionalText(getS3Client, storage.bucket, storage.definitionKey);
      if (!yaml) {
        return {
          output: JSON.stringify({ ok: false, error: "No spec found for this slot. The test-manager may not have a definition.yaml yet." }),
          toolMessage: `No test spec found for slot "${resolved.slotPath.join(" / ")}".`,
        };
      }
      const inspection = inspectTestManagerYaml(yaml);
      return {
        output: JSON.stringify(inspection, null, 2),
        toolMessage: `Summarized test-manager spec for slot "${resolved.slotPath.join(" / ")}".`,
      };
    }

    case "validate_test_manager_spec": {
      const parsed = parseToolArgs<{ yaml: string }>(toolCall.arguments);
      const inspection = inspectTestManagerYaml(parsed.yaml);
      return {
        output: JSON.stringify(inspection, null, 2),
        toolMessage: inspection.ok
          ? "Validated candidate test-manager spec."
          : `Candidate test-manager spec has ${inspection.issues.length} issue${inspection.issues.length === 1 ? "" : "s"}.`,
      };
    }

    case "set_test_manager_spec": {
      const parsed = parseToolArgs<{ slot_id?: string; slotPath?: string[]; yaml: string }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const resolved = resolveTestManagerSlotRef(context.rootConfig, parsed);
      const trimmed = parsed.yaml.trim();
      if (!trimmed) {
        return {
          output: JSON.stringify({ ok: false, error: "YAML content is empty." }),
          toolMessage: `Refused to write empty spec for slot "${resolved.slotPath.join(" / ")}".`,
        };
      }
      if (!trimmed.startsWith("program:") && !trimmed.includes("\nprogram:")) {
        return {
          output: JSON.stringify({ ok: false, error: "Content does not appear to be a valid test-manager spec (missing top-level 'program:' key)." }),
          toolMessage: `Refused to write spec for slot "${resolved.slotPath.join(" / ")}": missing 'program:' key.`,
        };
      }
      const inspection = inspectTestManagerYaml(trimmed);
      if (!inspection.ok) {
        return {
          output: JSON.stringify({ ok: false, error: "Candidate YAML did not pass test-manager validation.", inspection }, null, 2),
          toolMessage: `Refused to write spec for slot "${resolved.slotPath.join(" / ")}": validation found ${inspection.issues.length} issue${inspection.issues.length === 1 ? "" : "s"}.`,
        };
      }
      const storage = getTestManagerStorage(resolved.slotId, configBucket, configPath);
      await writeTextRaw(getS3Client, storage.bucket, storage.definitionKey, trimmed + "\n", "text/yaml");
      return {
        output: JSON.stringify({ ok: true, bytesWritten: trimmed.length, key: storage.definitionKey }),
        toolMessage: `Wrote test-manager spec for slot "${resolved.slotPath.join(" / ")}" (${trimmed.length} chars). Reload the module to pick up changes.`,
      };
    }

    case "get_test_manager_run_summary": {
      const parsed = parseToolArgs<{ slot_id?: string; slotPath?: string[] }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const resolved = resolveTestManagerSlotRef(context.rootConfig, parsed);
      const storage = getTestManagerStorage(resolved.slotId, configBucket, configPath);
      const workspaceText = await readOptionalText(getS3Client, storage.bucket, storage.resultsKey);
      if (!workspaceText) {
        return {
          output: JSON.stringify({ ok: true, hasData: false, message: "No run data yet — no tests have been executed for this slot." }),
          toolMessage: `No run data found for test-manager slot "${resolved.slotPath.join(" / ")}".`,
        };
      }
      const workspace = JSON.parse(workspaceText) as {
        activeRunId?: string;
        runs?: Array<{
          id: string;
          label?: string;
          resultsByTestId?: Record<string, { status: string }>;
          excludedTestIds?: string[];
        }>;
      };
      const runs = workspace.runs ?? [];
      const runSummaries = runs.map((run) => {
        const results = Object.values(run.resultsByTestId ?? {});
        const statusCounts = results.reduce<Record<string, number>>((acc, r) => {
          acc[r.status] = (acc[r.status] ?? 0) + 1;
          return acc;
        }, {});
        return {
          id: run.id,
          label: run.label ?? run.id,
          isActive: run.id === workspace.activeRunId,
          totalResults: results.length,
          excludedCount: (run.excludedTestIds ?? []).length,
          statusCounts,
        };
      });
      return {
        output: JSON.stringify({ ok: true, totalRuns: runs.length, activeRunId: workspace.activeRunId ?? null, runs: runSummaries }, null, 2),
        toolMessage: `Read run summary for test-manager slot "${resolved.slotPath.join(" / ")}": ${runs.length} run${runs.length === 1 ? "" : "s"}.`,
      };
    }

    case "list_test_manager_cases": {
      const parsed = parseToolArgs<{ slot_id?: string; slotPath?: string[]; runId?: string }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const resolved = resolveTestManagerSlotRef(context.rootConfig, parsed);
      const storage = getTestManagerStorage(resolved.slotId, configBucket, configPath);
      const yaml = await readOptionalText(getS3Client, storage.bucket, storage.definitionKey);
      if (!yaml) {
        return {
          output: JSON.stringify({ ok: false, error: "No spec found for this slot. The test-manager may not have a definition.yaml yet." }),
          toolMessage: `No test spec found for slot "${resolved.slotPath.join(" / ")}".`,
        };
      }
      const cases = listTestManagerCasesFromYaml(yaml);
      const workspaceText = await readOptionalText(getS3Client, storage.bucket, storage.resultsKey);
      let run: TestManagerRun | null = null;
      if (workspaceText) {
        try { run = resolveTestManagerRun(JSON.parse(workspaceText) as TestManagerWorkspace, parsed.runId); } catch { run = null; }
      }
      const results = run?.resultsByTestId ?? {};
      const excludedIds = new Set(run?.excludedTestIds ?? []);
      const excludedReasons = run?.excludedTestReasons ?? {};
      const enriched = cases.map((c) => ({
        ...c,
        status: results[c.testId]?.status ?? "not-run",
        notes: results[c.testId]?.notes || undefined,
        excluded: excludedIds.has(c.testId),
        exclusionReason: excludedReasons[c.testId],
      }));
      return {
        output: JSON.stringify({ ok: true, runId: run?.id ?? null, totalCases: enriched.length, cases: enriched }, null, 2),
        toolMessage: `Listed ${enriched.length} test-manager case(s) for slot "${resolved.slotPath.join(" / ")}".`,
      };
    }

    case "get_test_manager_result": {
      const parsed = parseToolArgs<{ slot_id?: string; slotPath?: string[]; testId: string; runId?: string }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const resolved = resolveTestManagerSlotRef(context.rootConfig, parsed);
      const storage = getTestManagerStorage(resolved.slotId, configBucket, configPath);
      const workspaceText = await readOptionalText(getS3Client, storage.bucket, storage.resultsKey);
      if (!workspaceText) {
        return {
          output: JSON.stringify({ ok: true, hasData: false, message: "No run data yet — no tests have been executed for this slot." }),
          toolMessage: `No run data found for test-manager slot "${resolved.slotPath.join(" / ")}".`,
        };
      }
      const workspace = JSON.parse(workspaceText) as TestManagerWorkspace;
      const run = resolveTestManagerRun(workspace, parsed.runId);
      const result = run.resultsByTestId?.[parsed.testId] ?? null;
      return {
        output: JSON.stringify({ ok: true, runId: run.id, testId: parsed.testId, result: result ?? { status: "not-run" } }, null, 2),
        toolMessage: `Read result for test "${parsed.testId}" in run "${run.id}" of slot "${resolved.slotPath.join(" / ")}".`,
      };
    }

    case "set_test_manager_result": {
      const parsed = parseToolArgs<{
        slot_id?: string;
        slotPath?: string[];
        testId: string;
        runId?: string;
        status?: string;
        notes?: string;
        inputValues?: Record<string, unknown>;
      }>(toolCall.arguments);
      if (parsed.status !== undefined && parsed.status !== null && !TEST_MANAGER_STATUS_OPTIONS.includes(parsed.status)) {
        return {
          output: JSON.stringify({ ok: false, error: `status must be one of: ${TEST_MANAGER_STATUS_OPTIONS.join(", ")}.` }),
          toolMessage: `Rejected invalid test-manager status "${parsed.status}".`,
        };
      }
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const resolved = resolveTestManagerSlotRef(context.rootConfig, parsed);
      const storage = getTestManagerStorage(resolved.slotId, configBucket, configPath);
      const workspaceText = await readOptionalText(getS3Client, storage.bucket, storage.resultsKey);
      if (!workspaceText) {
        return {
          output: JSON.stringify({ ok: false, error: "No run data yet for this slot. Create a run first with create_test_manager_run." }),
          toolMessage: `No run data found for test-manager slot "${resolved.slotPath.join(" / ")}".`,
        };
      }
      const workspace = JSON.parse(workspaceText) as TestManagerWorkspace;
      const run = resolveTestManagerRun(workspace, parsed.runId);
      const existing: TestManagerResultRecord = run.resultsByTestId?.[parsed.testId] ?? {
        status: "not-run",
        inputValues: {},
        notes: "",
        stepResultsById: {},
        typedArtifacts: {},
        supportingArtifacts: [],
      };
      const nextResult: TestManagerResultRecord = {
        ...existing,
        status: parsed.status ?? existing.status,
        notes: parsed.notes ?? existing.notes,
        inputValues: parsed.inputValues ? { ...existing.inputValues, ...parsed.inputValues } : existing.inputValues,
        startedAt: existing.startedAt ?? nowIso(),
        updatedAt: nowIso(),
        updatedBy: userEmail,
      };
      const nextWorkspace: TestManagerWorkspace = {
        ...workspace,
        runs: workspace.runs.map((r) => r.id !== run.id ? r : {
          ...r,
          updatedAt: nowIso(),
          resultsByTestId: { ...(r.resultsByTestId ?? {}), [parsed.testId]: nextResult },
        }),
      };
      await writeTextRaw(getS3Client, storage.bucket, storage.resultsKey, JSON.stringify(nextWorkspace, null, 2), "application/json");
      return {
        output: JSON.stringify({ ok: true, runId: run.id, testId: parsed.testId, result: nextResult }, null, 2),
        toolMessage: `Updated result for test "${parsed.testId}" in run "${run.id}" (status: ${nextResult.status}).`,
        mutatedWorkspace: true,
      };
    }

    case "set_test_manager_exclusion": {
      const parsed = parseToolArgs<{
        slot_id?: string;
        slotPath?: string[];
        testId: string;
        runId?: string;
        excluded: boolean;
        reason?: string;
      }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const resolved = resolveTestManagerSlotRef(context.rootConfig, parsed);
      const storage = getTestManagerStorage(resolved.slotId, configBucket, configPath);
      const workspaceText = await readOptionalText(getS3Client, storage.bucket, storage.resultsKey);
      if (!workspaceText) {
        return {
          output: JSON.stringify({ ok: false, error: "No run data yet for this slot. Create a run first with create_test_manager_run." }),
          toolMessage: `No run data found for test-manager slot "${resolved.slotPath.join(" / ")}".`,
        };
      }
      const workspace = JSON.parse(workspaceText) as TestManagerWorkspace;
      const run = resolveTestManagerRun(workspace, parsed.runId);
      const excludedIds = new Set(run.excludedTestIds ?? []);
      const reasons = { ...(run.excludedTestReasons ?? {}) };
      if (parsed.excluded) {
        excludedIds.add(parsed.testId);
        if (parsed.reason !== undefined) reasons[parsed.testId] = parsed.reason;
      } else {
        excludedIds.delete(parsed.testId);
        delete reasons[parsed.testId];
      }
      const nextWorkspace: TestManagerWorkspace = {
        ...workspace,
        runs: workspace.runs.map((r) => r.id !== run.id ? r : {
          ...r,
          updatedAt: nowIso(),
          excludedTestIds: [...excludedIds],
          excludedTestReasons: reasons,
        }),
      };
      await writeTextRaw(getS3Client, storage.bucket, storage.resultsKey, JSON.stringify(nextWorkspace, null, 2), "application/json");
      return {
        output: JSON.stringify({ ok: true, runId: run.id, testId: parsed.testId, excluded: parsed.excluded }, null, 2),
        toolMessage: `${parsed.excluded ? "Excluded" : "Included"} test "${parsed.testId}" in run "${run.id}" of slot "${resolved.slotPath.join(" / ")}".`,
        mutatedWorkspace: true,
      };
    }

    case "create_test_manager_run": {
      const parsed = parseToolArgs<{ slot_id?: string; slotPath?: string[]; label?: string }>(toolCall.arguments);
      const context = await loadWorkspaceContext(getS3Client, configBucket, configPath, projectId);
      const resolved = resolveTestManagerSlotRef(context.rootConfig, parsed);
      const storage = getTestManagerStorage(resolved.slotId, configBucket, configPath);
      const workspaceText = await readOptionalText(getS3Client, storage.bucket, storage.resultsKey);
      const yaml = await readOptionalText(getS3Client, storage.bucket, storage.definitionKey);
      const workspace: TestManagerWorkspace = workspaceText
        ? JSON.parse(workspaceText) as TestManagerWorkspace
        : { version: 3, runs: [] };
      const createdAt = nowIso();
      const newRun: TestManagerRun = {
        id: `run-${Math.random().toString(36).slice(2, 10)}`,
        label: parsed.label?.trim() || `Run ${workspace.runs.length + 1}`,
        createdAt,
        updatedAt: createdAt,
        overviewNotes: "",
        overviewArtifacts: [],
        instrumentSessions: [],
        resultsByTestId: {},
      };
      const nextWorkspace: TestManagerWorkspace = {
        ...workspace,
        version: 3,
        activeRunId: newRun.id,
        runs: [
          newRun,
          ...workspace.runs.map((r) =>
            r.id === workspace.activeRunId && !r.definitionSnapshot
              ? { ...r, definitionSnapshot: yaml ?? undefined }
              : r
          ),
        ],
      };
      await writeTextRaw(getS3Client, storage.bucket, storage.resultsKey, JSON.stringify(nextWorkspace, null, 2), "application/json");
      return {
        output: JSON.stringify({ ok: true, runId: newRun.id, label: newRun.label }, null, 2),
        toolMessage: `Created new test-manager run "${newRun.label}" (${newRun.id}) for slot "${resolved.slotPath.join(" / ")}" and made it active.`,
        mutatedWorkspace: true,
      };
    }

    case "list_skills": {
      const parsed = parseToolArgs<{ moduleName: string }>(toolCall.arguments);
      // A module type can have more than one mounted instance (e.g. two Work Manager slots); its
      // skill definitions are a property of the code, identical across instances, so the catalog is
      // taken from whichever entry matched first — only the instance list actually varies per entry.
      const entries = [...moduleSkills.values()].filter((entry) => entry.moduleName === parsed.moduleName);
      if (!entries.length) {
        const known = [...new Set([...moduleSkills.values()].map((entry) => entry.moduleName))];
        throw new Error(`Unknown moduleName "${parsed.moduleName}". Known modules right now: ${known.join(", ") || "(none)"}.`);
      }
      const skills = entries[0]!.skills.map((skill) => ({ id: skill.id, description: skill.description }));
      const instances = entries.map((entry) => ({ instanceId: entry.instanceId, description: entry.description }));
      return {
        output: JSON.stringify({ moduleName: parsed.moduleName, displayName: entries[0]!.displayName, skills, instances }, null, 2),
        toolMessage: `Listed ${skills.length} skill(s) and ${instances.length} instance(s) for ${parsed.moduleName}.`,
      };
    }

    case "use_skill": {
      const parsed = parseToolArgs<{ moduleName: string; skillId: string }>(toolCall.arguments);
      const moduleEntry = [...moduleSkills.values()].find((entry) => entry.moduleName === parsed.moduleName);
      const skill = moduleEntry?.skills.find((candidate) => candidate.id === parsed.skillId);
      if (!moduleEntry || !skill) {
        throw new Error(`No skill "${parsed.skillId}" found for moduleName "${parsed.moduleName}". Call list_skills("${parsed.moduleName}") first.`);
      }
      return {
        output: JSON.stringify({ prompt: skill.prompt, tools: skill.tools.map((tool) => tool.name) }, null, 2),
        toolMessage: `Loaded skill "${skill.id}" from ${moduleEntry.displayName}: ${skill.tools.map((tool) => tool.name).join(", ") || "(no tools)"}.`,
        unlockedTools: skill.tools as ToolDefinition[],
        unlockedSkillKey: { moduleName: parsed.moduleName, skillId: parsed.skillId },
      };
    }

    default:
      throw new Error(`Unsupported tool: ${toolCall.name}`);
  }
}

function formatToolError(toolName: string, error: unknown): ToolExecutionResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    output: JSON.stringify({
      ok: false,
      tool: toolName,
      error: message,
    }, null, 2),
    toolMessage: `Tool ${toolName} failed: ${message}`,
  };
}

export default function AgentChatModule({ config }: ModuleProps) {
  const { editMode } = useEditMode();
  const updateSlotMeta = useUpdateSlotMeta();
  const user = useUserProfile();
  const getS3Client = useAwsS3Client();
  const getDdbClient = useAwsDdbClient();
  const awsCredentials = useAwsCredentials();
  const { assets: assetsTable } = useTableNames();
  const resources = useAllResources();
  const { entries: registryEntries } = useModuleRegistry();
  const moduleSkills = useAllAgentSkills();
  // This module's own skill (organizer memory — see AGENT_CHAT_SKILLS for why that's the only thing
  // that actually belongs here now).
  useRegisterAgentSkills(
    useMemo(
      () => ({
        instanceId: config.id,
        moduleName: "module-agent-chat",
        displayName: "Agent Chat",
        description: "Maintains its own work-scope/objective/notes graph for this project instance.",
        skills: AGENT_CHAT_SKILLS,
      }),
      [config.id],
    ),
  );
  // Platform capabilities (see MODULE_CORE_SKILLS) registered separately under moduleName
  // "module-core" — not because this component owns them, but because it's the only thing that
  // executes them today and the only thing that ever reads this registry. A fixed instanceId is
  // used since these aren't tied to any particular mounted slot; list_skills("module-core") returns
  // an empty instances list for exactly that reason.
  useRegisterAgentSkills(
    useMemo(
      () => ({
        instanceId: "module-core",
        moduleName: "module-core",
        displayName: "Core",
        description: "Always-available platform capabilities: workspace inspection, local file/shell/Python/network access, the project asset store, slot/root-config management, web search, and change requests (asking the coding agent to build or change the app itself).",
        skills: MODULE_CORE_SKILLS,
      }),
      [],
    ),
  );

  const params = new URLSearchParams(window.location.search);
  const configBucket = params.get("bucket") ?? "";
  const configPath = params.get("config") ?? "";
  const projectId = extractProjectId(configPath, config.id);
  const storageKey = useMemo(() => buildStorageKey(projectId, config.id), [projectId, config.id]);
  const chatSessionKey = useMemo(
    () => buildChatSessionKey(configBucket, configPath, config.id),
    [configBucket, configPath, config.id]
  );
  const bridgeUrlKey = useMemo(() => buildBridgeStorageKey(projectId, config.id, "url"), [projectId, config.id]);
  const bridgeTokenKey = useMemo(() => buildBridgeStorageKey(projectId, config.id, "token"), [projectId, config.id]);
  const bridgeWorkspaceRootKey = useMemo(() => buildBridgeWorkspaceRootKey(projectId, config.id), [projectId, config.id]);
  const bridgeEnabledKey = useMemo(() => buildBridgeEnabledKey(projectId, config.id), [projectId, config.id]);
  const bridgeAppspaceSessionId = useMemo(() => `appspace:${projectId}:${config.id}`, [projectId, config.id]);

  const meta = (config.meta as ChatMeta | undefined) ?? {};
  const title = meta.title?.trim() || DEFAULT_TITLE;
  const model = meta.model?.trim() || DEFAULT_MODEL;
  const systemPrompt = meta.systemPrompt?.trim() || DEFAULT_PROMPT;
  const bridgeDefaults = useMemo(() => readBridgeDefaults(), []);
  const installBaseUrl = useMemo(() => getInstallBaseUrl(bridgeDefaults), [bridgeDefaults]);

  const [apiKey, setApiKey] = useState("");
  const [draftApiKey, setDraftApiKey] = useState("");
  const [bridgeUrl, setBridgeUrl] = useState("");
  const [bridgeToken, setBridgeToken] = useState("");
  const [localRuntimeEnabled, setLocalRuntimeEnabled] = useState(false);
  const [bridgeHealth, setBridgeHealth] = useState<BridgeHealth | null>(null);
  const [bridgeCheckLoading, setBridgeCheckLoading] = useState(false);
  const [bridgeWorkspaceRoot, setBridgeWorkspaceRoot] = useState("");
  const [bridgeLastSyncedAt, setBridgeLastSyncedAt] = useState("");
  const [bridgeSyncError, setBridgeSyncError] = useState<string | undefined>();
  const [draftBridgeUrl, setDraftBridgeUrl] = useState("");
  const [draftBridgeToken, setDraftBridgeToken] = useState("");
  const [bridgeBrowserOpen, setBridgeBrowserOpen] = useState(false);
  const [bridgeBrowserPath, setBridgeBrowserPath] = useState("");
  const [bridgeBrowserEntries, setBridgeBrowserEntries] = useState<BridgeListResult["files"]>([]);
  const [bridgeBrowserLoading, setBridgeBrowserLoading] = useState(false);
  const [bridgeBrowserError, setBridgeBrowserError] = useState<string | undefined>();
  const [newFolderName, setNewFolderName] = useState("");
  const [composer, setComposer] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [organizerStore, setOrganizerStore] = useState<OrganizerStore>({ version: 1, projectId, items: [], scopes: [], objectives: [] });
  const [organizerOpen, setOrganizerOpen] = useState(false);
  const [organizerLoading, setOrganizerLoading] = useState(false);
  const [organizerError, setOrganizerError] = useState<string | undefined>();
  const [selectedOrganizerItemId, setSelectedOrganizerItemId] = useState<string | null>(null);
  const [selectedScopeId, setSelectedScopeId] = useState<string | null>(null);
  const [selectedSweepChecklistIds, setSelectedSweepChecklistIds] = useState<string[]>([]);
  const [scopeNoteDraft, setScopeNoteDraft] = useState("");
  const [itemNoteDraft, setItemNoteDraft] = useState("");
  const [organizerWindow, setOrganizerWindow] = useState({ left: 80, top: 72, width: 1120, height: 720 });
  const [busy, setBusy] = useState(false);
  const [stopRequested, setStopRequested] = useState(false);
  const [pendingContinuation, setPendingContinuation] = useState<PendingContinuation | null>(null);
  const [warmSkills, setWarmSkills] = useState<WarmSkillEntry[]>([]);
  const [hydratedSessionKey, setHydratedSessionKey] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | undefined>();
  const [apiKeyStatus, setApiKeyStatus] = useState<"loading" | "ready" | "missing" | "error">("loading");
  const [apiKeySaving, setApiKeySaving] = useState(false);
  const [saveError, setSaveError] = useState<string | undefined>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [metaDraft, setMetaDraft] = useState<Required<ChatMeta>>({
    title,
    model,
    systemPrompt,
  });
  const scrollRef = useRef<HTMLDivElement>(null);
  const runAbortRef = useRef<AbortController | null>(null);
  const organizerDragRef = useRef<{ startX: number; startY: number; left: number; top: number } | null>(null);
  const organizerWindowRef = useRef<HTMLDivElement>(null);
  // Backing store for the debounced composer-autosave effect below — see its comment.
  const latestSessionPartsRef = useRef<{
    messages: ChatMessage[];
    pendingContinuation: PendingContinuation | null;
    warmSkills: WarmSkillEntry[];
  }>({ messages: [], pendingContinuation: null, warmSkills: [] });

  // The OpenAI key lives in one account-wide SSM parameter (see SHARED_API_KEY_PARAMETER), so every
  // chat instance on every machine picks it up without per-browser setup. A key left in this
  // browser's localStorage by older builds (storageKey) is only used as a migration aid: it prefills
  // the settings field so it can be saved to AWS once, and covers a failed AWS read meanwhile.
  useEffect(() => {
    let cancelled = false;
    const legacyKey = safeReadLocalStorage(storageKey).trim();
    setApiKeyStatus("loading");
    setConnectionError(undefined);
    readSharedApiKey(awsCredentials)
      .then((sharedKey) => {
        if (cancelled) return;
        if (sharedKey) {
          setApiKey(sharedKey);
          setDraftApiKey(sharedKey);
          setApiKeyStatus("ready");
          if (legacyKey) safeWriteLocalStorage(storageKey, "");
        } else {
          setApiKey("");
          setDraftApiKey(legacyKey);
          setApiKeyStatus("missing");
          if (legacyKey) {
            setConnectionError("A key saved only in this browser was found. Click \"Save to AWS\" to share it with every agent chat.");
          }
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setApiKey(legacyKey);
        setDraftApiKey(legacyKey);
        setApiKeyStatus("error");
        setConnectionError((error as Error).message);
      });

    function handleSharedKeyChanged(event: Event) {
      const value = (event as CustomEvent<string>).detail ?? "";
      setApiKey(value);
      setDraftApiKey(value);
      setApiKeyStatus(value ? "ready" : "missing");
      setConnectionError(undefined);
    }
    window.addEventListener(SHARED_API_KEY_CHANGED_EVENT, handleSharedKeyChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(SHARED_API_KEY_CHANGED_EVENT, handleSharedKeyChanged);
    };
  }, [storageKey, awsCredentials]);

  useEffect(() => {
    setHydratedSessionKey(null);
    setMessages([]);
    setComposer("");
    setPendingContinuation(null);
    setWarmSkills([]);
    const storedSession = readPersistedChatSession(chatSessionKey);
    if (storedSession) {
      setMessages(storedSession.messages ?? []);
      setComposer(storedSession.composer ?? "");
      setPendingContinuation(storedSession.pendingContinuation ?? null);
      setWarmSkills(storedSession.warmSkills ?? []);
    }
    setHydratedSessionKey(chatSessionKey);
  }, [chatSessionKey]);

  useEffect(() => {
    const storedUrl = safeReadLocalStorage(bridgeUrlKey);
    const storedToken = safeReadLocalStorage(bridgeTokenKey);
    const storedWorkspaceRoot = safeReadLocalStorage(bridgeWorkspaceRootKey) || "";
    const storedEnabled = safeReadLocalStorage(bridgeEnabledKey) === "true";
    const resolvedUrl = bridgeDefaults.url || storedUrl || "";
    const resolvedToken = bridgeDefaults.token || storedToken || "";
    setBridgeUrl(storedUrl);
    setBridgeUrl(resolvedUrl);
    setBridgeToken(resolvedToken);
    setLocalRuntimeEnabled(storedEnabled);
    setBridgeHealth(null);
    setBridgeWorkspaceRoot(storedWorkspaceRoot);
    setDraftBridgeUrl(resolvedUrl);
    setDraftBridgeToken(resolvedToken);
    if (bridgeDefaults.url) {
      safeWriteLocalStorage(bridgeUrlKey, bridgeDefaults.url);
    }
    if (bridgeDefaults.token) {
      safeWriteLocalStorage(bridgeTokenKey, bridgeDefaults.token);
    }
  }, [bridgeDefaults, bridgeEnabledKey, bridgeTokenKey, bridgeUrlKey, bridgeWorkspaceRootKey]);

  async function refreshOrganizerStore() {
    setOrganizerLoading(true);
    setOrganizerError(undefined);
    try {
      const { store } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      setOrganizerStore(store);
    } catch (error) {
      setOrganizerError((error as Error).message);
    } finally {
      setOrganizerLoading(false);
    }
  }

  useEffect(() => {
    void refreshOrganizerStore();
  }, [config.id, configBucket, configPath, getS3Client, projectId]);

  useEffect(() => {
    setMetaDraft({ title, model, systemPrompt });
  }, [title, model, systemPrompt]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
  }, [messages, busy]);

  useEffect(() => {
    setScopeNoteDraft("");
  }, [selectedScopeId]);

  useEffect(() => {
    setItemNoteDraft("");
  }, [selectedOrganizerItemId]);

  // Split in two deliberately. messages/pendingContinuation/warmSkills only change once per agent
  // turn, so writing immediately here is cheap in practice — composer changes on every keystroke,
  // and JSON.stringify-ing the *entire* session (including however many tool calls/outputs have
  // piled up in messages by then) on every character typed is what made typing feel sluggish in a
  // long-running session. composer is read from the current closure (not listed as a dependency) —
  // that's intentional: this effect should fire when the expensive parts change, not on every
  // keystroke, and the closure still has whatever composer value was current at that render.
  useEffect(() => {
    if (hydratedSessionKey !== chatSessionKey) return;
    safeWriteLocalStorage(chatSessionKey, JSON.stringify({
      messages,
      composer,
      pendingContinuation,
      warmSkills,
    } satisfies PersistedChatSession));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- composer deliberately excluded, see above
  }, [chatSessionKey, hydratedSessionKey, messages, pendingContinuation, warmSkills]);

  // Debounced composer-only persistence — the actual fix for the sluggish-typing issue. Reads the
  // other fields from a ref updated every render (not this effect's deps) so a burst of keystrokes
  // only serializes/writes once, shortly after the user pauses, instead of on every character.
  latestSessionPartsRef.current = { messages, pendingContinuation, warmSkills };
  useEffect(() => {
    if (hydratedSessionKey !== chatSessionKey) return;
    const timeout = window.setTimeout(() => {
      safeWriteLocalStorage(chatSessionKey, JSON.stringify({
        ...latestSessionPartsRef.current,
        composer,
      } satisfies PersistedChatSession));
    }, 400);
    return () => window.clearTimeout(timeout);
  }, [chatSessionKey, composer, hydratedSessionKey]);

  useEffect(() => () => {
    window.removeEventListener("mousemove", handleOrganizerDragMove);
  }, []);

  function formatUserOrganizerNote(text: string): string {
    const author = user?.email?.toLowerCase() ?? "user";
    return `[${new Date().toLocaleString()} ${author}]\n${text.trim()}`;
  }

  async function persistOrganizerStore(nextStore: OrganizerStore) {
    const { storage } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
    await saveOrganizerStore(getS3Client, storage, nextStore);
    setOrganizerStore(nextStore);
  }

  async function updateSelectedScopeStatus(status: WorkScopeStatus) {
    if (!selectedScope) return;
    setOrganizerLoading(true);
    setOrganizerError(undefined);
    try {
      const updated = normalizeWorkScope({
        input: { status },
        existing: selectedScope,
        userEmail: user?.email?.toLowerCase(),
      });
      await persistOrganizerStore({
        ...organizerStore,
        scopes: (organizerStore.scopes ?? []).map((scope) => scope.id === selectedScope.id ? updated : scope),
      });
    } catch (error) {
      setOrganizerError((error as Error).message);
    } finally {
      setOrganizerLoading(false);
    }
  }

  async function addSelectedScopeNote() {
    if (!selectedScope || !scopeNoteDraft.trim()) return;
    setOrganizerLoading(true);
    setOrganizerError(undefined);
    try {
      const note = formatUserOrganizerNote(scopeNoteDraft);
      const nextNotes = selectedScope.notes ? `${selectedScope.notes}\n\n${note}` : note;
      const updated = normalizeWorkScope({
        input: { notes: nextNotes },
        existing: selectedScope,
        userEmail: user?.email?.toLowerCase(),
      });
      await persistOrganizerStore({
        ...organizerStore,
        scopes: (organizerStore.scopes ?? []).map((scope) => scope.id === selectedScope.id ? updated : scope),
      });
      setScopeNoteDraft("");
    } catch (error) {
      setOrganizerError((error as Error).message);
    } finally {
      setOrganizerLoading(false);
    }
  }

  async function updateSelectedOrganizerItemStatus(status: OrganizerItemStatus) {
    if (!selectedOrganizerItem) return;
    setOrganizerLoading(true);
    setOrganizerError(undefined);
    try {
      const updated = normalizeOrganizerItem({
        input: { status },
        existing: selectedOrganizerItem,
        userEmail: user?.email?.toLowerCase(),
      });
      await persistOrganizerStore({
        ...organizerStore,
        items: organizerStore.items.map((item) => item.id === selectedOrganizerItem.id ? updated : item),
      });
    } catch (error) {
      setOrganizerError((error as Error).message);
    } finally {
      setOrganizerLoading(false);
    }
  }

  async function addSelectedOrganizerItemNote() {
    if (!selectedOrganizerItem || !itemNoteDraft.trim()) return;
    setOrganizerLoading(true);
    setOrganizerError(undefined);
    try {
      const note = formatUserOrganizerNote(itemNoteDraft);
      const nextDetails = selectedOrganizerItem.details ? `${selectedOrganizerItem.details}\n\n${note}` : note;
      const updated = normalizeOrganizerItem({
        input: { details: nextDetails },
        existing: selectedOrganizerItem,
        userEmail: user?.email?.toLowerCase(),
      });
      await persistOrganizerStore({
        ...organizerStore,
        items: organizerStore.items.map((item) => item.id === selectedOrganizerItem.id ? updated : item),
      });
      setItemNoteDraft("");
    } catch (error) {
      setOrganizerError((error as Error).message);
    } finally {
      setOrganizerLoading(false);
    }
  }

  async function updateSweepChecklistStatus(itemIds: string[], status: "completed" | "ignored") {
    if (!itemIds.length || !organizerStore.sweepReview) return;
    setOrganizerLoading(true);
    setOrganizerError(undefined);
    try {
      const at = nowIso();
      const itemIdSet = new Set(itemIds);
      const completedOrganizerItemIds = status === "completed"
        ? organizerStore.sweepReview.checklist
            .filter((item) => itemIdSet.has(item.id))
            .map((item) => item.organizerItemId)
            .filter((id): id is string => Boolean(id))
        : [];
      const nextChecklist = organizerStore.sweepReview.checklist.map((item) => {
        if (!itemIdSet.has(item.id)) return item;
        return {
          ...item,
          status,
          updatedAt: at,
          completedAt: status === "completed" ? at : item.completedAt,
          ignoredAt: status === "ignored" ? at : item.ignoredAt,
        };
      });
      const ignoredFingerprints = new Set(organizerStore.sweepReview.ignoredFingerprints);
      if (status === "ignored") {
        for (const item of nextChecklist) {
          if (itemIdSet.has(item.id)) ignoredFingerprints.add(item.fingerprint);
        }
      }
      const nextItems = completedOrganizerItemIds.length
        ? organizerStore.items.map((item) => completedOrganizerItemIds.includes(item.id) ? normalizeOrganizerItem({ input: { status: "done" }, existing: item, userEmail: user?.email?.toLowerCase() }) : item)
        : organizerStore.items;
      const nextStore: OrganizerStore = {
        ...organizerStore,
        items: nextItems,
        sweepReview: {
          ...organizerStore.sweepReview,
          updatedAt: at,
          checklist: nextChecklist,
          ignoredFingerprints: [...ignoredFingerprints],
        },
      };
      const { storage } = await loadOrganizerStore(getS3Client, configBucket, configPath, projectId, config.id);
      await saveOrganizerStore(getS3Client, storage, nextStore);
      setOrganizerStore(nextStore);
      setSelectedSweepChecklistIds((current) => current.filter((id) => !itemIdSet.has(id)));
      setMessages((current) => [
        ...current,
        createMessage("tool", status === "completed"
          ? `Sweep review updated: marked ${itemIds.length} checklist item${itemIds.length === 1 ? "" : "s"} complete.`
          : `Sweep review updated: ignored ${itemIds.length} checklist item${itemIds.length === 1 ? "" : "s"}.`),
      ]);
    } catch (error) {
      setOrganizerError((error as Error).message);
    } finally {
      setOrganizerLoading(false);
    }
  }

  const connectionLabel = apiKeyStatus === "loading"
    ? "Loading key from AWS..."
    : apiKey ? maskKey(apiKey) : "Not connected";
  const activeBridge = localRuntimeEnabled && bridgeUrl.trim()
    ? { url: bridgeUrl.trim(), token: bridgeToken.trim() || undefined }
    : null;
  const bridgeLabel = localRuntimeEnabled
    ? bridgeUrl
      ? `${bridgeUrl}${bridgeToken ? ` · ${maskBridgeToken(bridgeToken)}` : ""}`
      : "Enabled, not configured"
    : "Disabled";
  const canSend = !!apiKey.trim() && !!composer.trim() && !busy;
  const canSaveSettings = !!metaDraft.title.trim() && !!metaDraft.model.trim() && !!metaDraft.systemPrompt.trim() && !busy;
  const selectedModelOption = FLAT_MODEL_OPTIONS.find((option) => option.id === metaDraft.model);
  const continuationPending = Boolean(pendingContinuation);
  const organizerOverview = buildOrganizerOverview(organizerStore);
  const organizerVisibleItems = organizerOverview.unassignedItems.concat(organizerOverview.linkedByObjective.flatMap((entry) => entry.items));
  const organizerVisibleScopes = organizerOverview.scopes;
  const organizerSummary = summarizeOrganizerStore(organizerStore);
  const organizerSortedScopes = organizerVisibleScopes
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const organizerSortedItems = getBoardVisibleOrganizerItems(organizerStore)
    .slice()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const pendingSweepItems = (organizerStore.sweepReview?.checklist ?? [])
    .filter((item) => item.status === "pending")
    .sort((a, b) => {
      const categoryOrder: Record<SweepChecklistCategory, number> = { "do-now": 0, blocked: 1, "follow-up": 2 };
      return categoryOrder[a.category] - categoryOrder[b.category] || String(a.dueAt ?? "").localeCompare(String(b.dueAt ?? "")) || a.title.localeCompare(b.title);
    });
  const selectedSweepItems = pendingSweepItems.filter((item) => selectedSweepChecklistIds.includes(item.id));
  const selectedOrganizerItem = selectedOrganizerItemId
    ? organizerVisibleItems.find((item) => item.id === selectedOrganizerItemId) ?? null
    : null;
  const selectedScope = selectedScopeId
    ? organizerVisibleScopes.find((scope) => scope.id === selectedScopeId) ?? null
    : null;
  const selectedScopeItemIds = selectedScope ? new Set(selectedScope.linkedOrganizerItemIds) : new Set<string>();
  const selectedScopeItems = selectedScope
    ? organizerSortedItems.filter((item) => item.scopeIds.includes(selectedScope.id) || item.objectiveIds.includes(selectedScope.id) || selectedScopeItemIds.has(item.id))
    : [];
  const unassignedOrganizerItems = organizerOverview.unassignedItems;
  const organizerDisplayedItems = selectedScope ? selectedScopeItems : unassignedOrganizerItems;
  const scopeDepths = useMemo(() => buildScopeDepths(organizerSortedScopes), [organizerSortedScopes]);
  const scopeColumns = useMemo(() => {
    const columns = new Map<number, WorkScope[]>();
    for (const scope of organizerSortedScopes) {
      const depth = scopeDepths.get(scope.id) ?? 0;
      columns.set(depth, [...(columns.get(depth) ?? []), scope]);
    }
    return [...columns.entries()]
      .sort(([a], [b]) => a - b)
      .map(([depth, scopes]) => ({
        depth,
        scopes: scopes.sort((a, b) => a.title.localeCompare(b.title)),
      }));
  }, [organizerSortedScopes, scopeDepths]);
  const selectedAncestorScopeIds = useMemo(() => getAncestorScopeIds(selectedScope?.id ?? null, organizerSortedScopes), [organizerSortedScopes, selectedScope?.id]);
  const selectedDescendantScopeIds = useMemo(() => getDescendantScopeIds(selectedScope?.id ?? null, organizerSortedScopes), [organizerSortedScopes, selectedScope?.id]);

  async function syncBridgeAppspaceContext(bridge: BridgeConfig | null = activeBridge) {
    if (!bridge) return;
    const snapshot = await buildAppspaceContextSnapshot({
      config,
      projectId,
      configBucket,
      configPath,
      getS3Client,
      getDdbClient,
      assetsTable,
      loadedResources: resources,
      registryEntries,
      moduleSkills,
      bridgeWorkspaceRoot,
    });
    await callBridge(bridge, "sync_appspace_context", {
      sessionId: bridgeAppspaceSessionId,
      context: snapshot,
    });
    setBridgeLastSyncedAt(new Date().toLocaleTimeString());
    setBridgeSyncError(undefined);
  }

  async function executeBrowserWorkspaceOperation(
    operation: string,
    params: Record<string, unknown>,
    bridge: BridgeConfig | null = activeBridge,
  ): Promise<ToolExecutionResult> {
    return executeTool({
      toolCall: {
        type: "function_call",
        call_id: `bridge_${Date.now()}`,
        name: operation,
        arguments: JSON.stringify(params),
      },
          config,
          projectId,
          configBucket,
          configPath,
          userEmail: user?.email?.toLowerCase(),
          getS3Client,
      getDdbClient,
      awsCredentials,
      assetsTable,
      loadedResources: resources,
      registryEntries,
      moduleSkills,
      bridge,
    });
  }

  async function processQueuedBridgeAppspaceOperations(bridge: BridgeConfig | null = activeBridge) {
    if (!bridge) return;
    const queued = await callBridge<BridgeAppspaceOperationsResult>(bridge, "list_appspace_operations", {
      sessionId: bridgeAppspaceSessionId,
      status: "queued",
      limit: 25,
    });
    let mutatedWorkspace = false;
    let mutatedOrganizer = false;
    for (const operation of queued.operations) {
      try {
        const result = await executeBrowserWorkspaceOperation(operation.operation, operation.args ?? {}, bridge);
        mutatedWorkspace = mutatedWorkspace || Boolean(result.mutatedWorkspace);
        mutatedOrganizer = mutatedOrganizer || [
          "create_work_scopes",
          "replace_organizer_store",
          "update_work_scope",
          "archive_work_scope",
          "create_organizer_items",
          "update_organizer_item",
          "delete_organizer_item",
          "batch_update_organizer_items",
          "mark_organizer_items_complete",
          "upsert_sweep_review",
        ].includes(operation.operation);
        await callBridge(bridge, "complete_appspace_operation", {
          sessionId: bridgeAppspaceSessionId,
          operationId: operation.id,
          status: "completed",
          result: {
            output: result.output,
            toolMessage: result.toolMessage,
            mutatedWorkspace: result.mutatedWorkspace,
          },
        });
      } catch (error) {
        await callBridge(bridge, "complete_appspace_operation", {
          sessionId: bridgeAppspaceSessionId,
          operationId: operation.id,
          status: "failed",
          error: (error as Error).message,
        });
      }
    }
    if (mutatedWorkspace) {
      await syncBridgeAppspaceContext(bridge);
      window.dispatchEvent(new Event("shell:navigate"));
    }
    if (mutatedOrganizer) {
      await refreshOrganizerStore();
      await syncBridgeAppspaceContext(bridge);
    }
  }

  useEffect(() => {
    const bridge = activeBridge;
    if (!bridge) return;
    let cancelled = false;

    async function tick() {
      if (cancelled || busy) return;
      try {
        await syncBridgeAppspaceContext(bridge);
        await processQueuedBridgeAppspaceOperations(bridge);
      } catch (error) {
        setBridgeSyncError((error as Error).message);
        console.debug("[agent-chat] bridge appspace sync failed", {
          message: (error as Error).message,
        });
      }
    }

    void tick();
    const intervalId = window.setInterval(() => void tick(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [
    activeBridge?.url,
    activeBridge?.token,
    bridgeAppspaceSessionId,
    bridgeWorkspaceRoot,
    busy,
    config,
    configBucket,
    configPath,
    projectId,
    assetsTable,
    resources,
    registryEntries,
  ]);

  async function handleConnect() {
    const trimmed = draftApiKey.trim();
    setConnectionError(undefined);
    if (!trimmed) {
      setConnectionError("Enter an OpenAI API key to enable chat.");
      return;
    }
    setApiKeySaving(true);
    try {
      await writeSharedApiKey(awsCredentials, trimmed);
      safeWriteLocalStorage(storageKey, "");
      setApiKey(trimmed);
      setApiKeyStatus("ready");
    } catch (error) {
      setConnectionError((error as Error).message);
    } finally {
      setApiKeySaving(false);
    }
  }

  async function handleDisconnect() {
    setConnectionError(undefined);
    if (!window.confirm("Remove the shared OpenAI API key from AWS? Every agent chat on every machine will lose access until a key is saved again.")) {
      return;
    }
    setApiKeySaving(true);
    try {
      await deleteSharedApiKey(awsCredentials);
      safeWriteLocalStorage(storageKey, "");
      setApiKey("");
      setDraftApiKey("");
      setApiKeyStatus("missing");
    } catch (error) {
      setConnectionError((error as Error).message);
    } finally {
      setApiKeySaving(false);
    }
  }

  async function handleReloadSharedKey() {
    setConnectionError(undefined);
    setApiKeyStatus("loading");
    try {
      const sharedKey = await readSharedApiKey(awsCredentials, true);
      setApiKey(sharedKey);
      setDraftApiKey(sharedKey);
      setApiKeyStatus(sharedKey ? "ready" : "missing");
    } catch (error) {
      setApiKeyStatus("error");
      setConnectionError((error as Error).message);
    }
  }

  async function handleSaveBridge() {
    if (!localRuntimeEnabled) {
      setConnectionError("Enable the local runtime before connecting.");
      return;
    }
    const normalizedUrl = draftBridgeUrl.trim().replace(/\/$/, "");
    const normalizedToken = draftBridgeToken.trim() || undefined;
    if (!normalizedUrl) {
      setConnectionError("Bridge URL is required.");
      return;
    }

    try {
      const bridge = { url: normalizedUrl, token: normalizedToken };
      const status = await getBridgeStatus(bridge);
      safeWriteLocalStorage(bridgeUrlKey, normalizedUrl);
      safeWriteLocalStorage(bridgeTokenKey, normalizedToken ?? "");
      safeWriteLocalStorage(bridgeWorkspaceRootKey, status.workspaceRoot ?? "");
      setBridgeUrl(normalizedUrl);
      setBridgeToken(normalizedToken ?? "");
      setBridgeWorkspaceRoot(status.workspaceRoot ?? "");
      setConnectionError(undefined);
      await syncBridgeAppspaceContext(bridge);
    } catch (error) {
      setConnectionError((error as Error).message);
    }
  }

  function handleForgetBridge() {
    safeWriteLocalStorage(bridgeUrlKey, "");
    safeWriteLocalStorage(bridgeTokenKey, "");
    safeWriteLocalStorage(bridgeWorkspaceRootKey, "");
    safeWriteLocalStorage(bridgeEnabledKey, "");
    setBridgeUrl("");
    setBridgeToken("");
    setLocalRuntimeEnabled(false);
    setBridgeHealth(null);
    setBridgeWorkspaceRoot("");
    setBridgeLastSyncedAt("");
    setBridgeSyncError(undefined);
    setDraftBridgeUrl("");
    setDraftBridgeToken("");
  }

  function resolveDraftOrSavedBridge(): BridgeConfig | null {
    const resolvedUrl = (draftBridgeUrl.trim() || bridgeUrl.trim()).replace(/\/$/, "");
    const resolvedToken = draftBridgeToken.trim() || bridgeToken.trim() || undefined;
    return resolvedUrl ? { url: resolvedUrl, token: resolvedToken } : null;
  }

  async function checkLocalRuntime(urlOverride?: string) {
    const normalizedUrl = (urlOverride ?? (draftBridgeUrl.trim() || bridgeUrl.trim() || "http://127.0.0.1:4317")).replace(/\/$/, "");
    setBridgeCheckLoading(true);
    setConnectionError(undefined);
    try {
      const health = await getBridgeHealth(normalizedUrl);
      setBridgeHealth(health);
      setDraftBridgeUrl(normalizedUrl);
      if (!bridgeUrl) {
        setBridgeUrl(normalizedUrl);
        safeWriteLocalStorage(bridgeUrlKey, normalizedUrl);
      }
    } catch (error) {
      setBridgeHealth(null);
      setConnectionError(
        `Local runtime was not found at ${normalizedUrl}. Install it, start it, or update the URL. ${(error as Error).message}`
      );
    } finally {
      setBridgeCheckLoading(false);
    }
  }

  function handleLocalRuntimeEnabledChange(enabled: boolean) {
    setLocalRuntimeEnabled(enabled);
    safeWriteLocalStorage(bridgeEnabledKey, enabled ? "true" : "");
    if (!enabled) {
      setBridgeBrowserOpen(false);
      return;
    }
    void checkLocalRuntime();
  }

  async function loadBridgeDirectory(path: string) {
    if (!localRuntimeEnabled) {
      setBridgeBrowserError("Enable the local runtime before browsing local folders.");
      return;
    }
    const bridge = resolveDraftOrSavedBridge();

    if (!bridge) {
      setBridgeBrowserError("Save the bridge URL before browsing.");
      return;
    }

    setBridgeBrowserLoading(true);
    setBridgeBrowserError(undefined);
    try {
      const result = await callBridge<BridgeListResult>(bridge, "list_workspace_files", {
        path,
        recursive: false,
        limit: 500,
      });
      setBridgeBrowserPath(result.root);
      setBridgeBrowserEntries(result.files);
    } catch (error) {
      setBridgeBrowserError((error as Error).message);
    } finally {
      setBridgeBrowserLoading(false);
    }
  }

  async function openBridgeBrowser() {
    if (!localRuntimeEnabled) {
      setConnectionError("Check Enable local runtime before choosing a workspace root.");
      return;
    }
    const bridge = resolveDraftOrSavedBridge();

    if (!bridge) {
      setConnectionError("Save the bridge URL before choosing a workspace root.");
      return;
    }

    setBridgeBrowserOpen(true);
    setNewFolderName("");
    setBridgeBrowserError(undefined);
    try {
      const status = await getBridgeStatus(bridge);
      const startPath = bridgeWorkspaceRoot || status.workspaceRoot || status.browseStartPath || ".";
      await loadBridgeDirectory(startPath);
    } catch (error) {
      setBridgeBrowserError((error as Error).message);
    }
  }

  async function handleSelectBridgeWorkspaceRoot(path: string) {
    if (!localRuntimeEnabled) {
      setConnectionError("Enable the local runtime before changing the workspace root.");
      return;
    }
    const bridge = resolveDraftOrSavedBridge();

    if (!bridge) {
      setConnectionError("Save the bridge URL before changing the workspace root.");
      return;
    }

    const status = await callBridge<BridgeStatus>(bridge, "set_workspace_root", { path });
    safeWriteLocalStorage(bridgeWorkspaceRootKey, status.workspaceRoot ?? "");
    setBridgeWorkspaceRoot(status.workspaceRoot ?? "");
    setConnectionError(undefined);
    setBridgeBrowserOpen(false);
  }

  async function handleCreateBridgeFolder() {
    if (!localRuntimeEnabled) {
      setBridgeBrowserError("Enable the local runtime before creating local folders.");
      return;
    }
    const bridge = resolveDraftOrSavedBridge();

    if (!bridge) {
      setBridgeBrowserError("Save the bridge URL before creating folders.");
      return;
    }

    const name = newFolderName.trim();
    if (!name) {
      setBridgeBrowserError("Enter a folder name.");
      return;
    }

    setBridgeBrowserLoading(true);
    setBridgeBrowserError(undefined);
    try {
      await callBridge(bridge, "create_directory", {
        parentPath: bridgeBrowserPath || bridgeWorkspaceRoot || ".",
        name,
      });
      setNewFolderName("");
      await loadBridgeDirectory(bridgeBrowserPath || bridgeWorkspaceRoot || ".");
    } catch (error) {
      setBridgeBrowserError((error as Error).message);
      setBridgeBrowserLoading(false);
    }
  }

  async function handleSaveSettings() {
    if (!updateSlotMeta) {
      setSaveError("Cannot save settings outside a slot container.");
      return;
    }

    setSaveError(undefined);
    try {
      await updateSlotMeta({
        title: metaDraft.title.trim(),
        model: metaDraft.model.trim(),
        systemPrompt: metaDraft.systemPrompt.trim(),
      });
      setSettingsOpen(false);
    } catch (error) {
      setSaveError((error as Error).message);
    }
  }

  async function runAgentSession(args: {
    initialInputItems: Array<InputMessageItem | ResponsesApiOutputItem | FunctionCallOutputItem>;
    contextBits: string[];
    bridge: BridgeConfig | null;
    signal: AbortSignal;
    onProgress: (event: AgentProgressEvent) => void;
    // Tools from skills the caller has decided are still "warm" (see pruneWarmSkills) — pre-seeded
    // into the active set so a recently-used skill doesn't need list_skills/use_skill called again.
    initialWarmTools: ToolDefinition[];
  }): Promise<AgentRunResult> {
    let inputItems = args.initialInputItems;
    let assistantText = "";
    let lastToolMessages: string[] = [];
    let shouldNavigate = false;
    // Starts at the always-on core tools plus whatever's still warm from recent turns; grows further
    // as use_skill calls unlock more for the rest of this run. Deliberately not carried forward
    // beyond that — the warm-skill cache (see submitUserPrompt) is what persists across turns, not
    // this array itself.
    const activeToolNames = new Set<string>();
    const activeTools: ToolDefinition[] = [];
    for (const tool of [...CORE_TOOL_DEFINITIONS, ...args.initialWarmTools]) {
      if (activeToolNames.has(tool.name)) continue;
      activeToolNames.add(tool.name);
      activeTools.push(tool);
    }
    const usedSkills = new Map<string, { moduleName: string; skillId: string; tools: ToolDefinition[] }>();

    for (let i = 0; i < TOOL_ITERATION_LIMIT; i++) {
      if (args.signal.aborted) {
        throw new DOMException("The agent run was stopped.", "AbortError");
      }
      const compacted = compactInputItems(inputItems);
      const instructions = compacted.truncatedSummary
        ? [...args.contextBits, compacted.truncatedSummary].join(" ")
        : args.contextBits.join(" ");
      if (compacted.truncatedSummary) {
        args.onProgress({
          kind: "status",
          text: "Older browser context was compacted for this step.",
        });
      }
      args.onProgress({
        kind: "status",
        text: `Working step ${i + 1} of up to ${TOOL_ITERATION_LIMIT}...`,
      });
      let response: ResponsesApiResponse;
      try {
        response = await createOpenAiResponse({
          apiKey: apiKey.trim(),
          input: compacted.inputItems,
          model,
          instructions,
          tools: activeTools,
          signal: args.signal,
        });
      } catch (error) {
        if (isFunctionCallOutputMismatchError(error)) {
          const message =
            "The agent hit an OpenAI tool-history mismatch while continuing a multi-step run. " +
            "A tool output no longer matched a preserved tool call in the browser context. " +
            "I compacted context more safely for future steps, but this run stopped before the model could recover.";
          args.onProgress({
            kind: "tool_result",
            name: "tool_loop",
            text: message,
          });
          return {
            assistantText: `${message} Original error: ${(error as Error).message}`,
            lastToolMessages: [message],
            pending: null,
            shouldNavigate,
            usedSkills: [...usedSkills.values()],
          };
        }
        if (isReasoningItemMismatchError(error)) {
          const message =
            "The agent hit an OpenAI reasoning-history mismatch while continuing a multi-step run. " +
            "A preserved function call no longer had its required reasoning item in browser context. " +
            "I updated compaction to keep entire tool-response blocks together, but this run stopped before the model could recover.";
          args.onProgress({
            kind: "tool_result",
            name: "tool_loop",
            text: message,
          });
          return {
            assistantText: `${message} Original error: ${(error as Error).message}`,
            lastToolMessages: [message],
            pending: null,
            shouldNavigate,
            usedSkills: [...usedSkills.values()],
          };
        }
        throw error;
      }

      const functionCalls = (response.output ?? []).filter(
        (item): item is ResponsesApiFunctionCall =>
          item.type === "function_call" &&
          typeof (item as ResponsesApiFunctionCall).name === "string" &&
          typeof (item as ResponsesApiFunctionCall).call_id === "string"
      );

      console.debug("[agent-chat] response loop", {
        iteration: i,
        functionCalls: functionCalls.map((call) => call.name),
      });

      if (!functionCalls.length) {
        assistantText = extractAssistantText(response) || "The model returned no text output.";
        return { assistantText, lastToolMessages, pending: null, shouldNavigate, usedSkills: [...usedSkills.values()] };
      }

      const toolOutputs: FunctionCallOutputItem[] = [];
      lastToolMessages = [];

      for (const call of functionCalls) {
        if (args.signal.aborted) {
          throw new DOMException("The agent run was stopped.", "AbortError");
        }
        console.debug("[agent-chat] tool call", {
          name: call.name,
          arguments: call.arguments,
        });
        args.onProgress({
          kind: "tool_call",
          name: call.name,
          arguments: call.arguments,
        });
        let result: ToolExecutionResult;
        try {
          result = await executeTool({
            toolCall: call,
            config,
            projectId,
            configBucket,
            configPath,
            userEmail: user?.email?.toLowerCase(),
            getS3Client,
            getDdbClient,
            awsCredentials,
            assetsTable,
            loadedResources: resources,
            registryEntries,
            moduleSkills,
            bridge: args.bridge,
          });
        } catch (error) {
          result = formatToolError(call.name, error);
        }

        toolOutputs.push({
          type: "function_call_output",
          call_id: call.call_id,
          output: result.output,
        });

        if (result.unlockedTools?.length) {
          for (const tool of result.unlockedTools) {
            const existingIndex = activeTools.findIndex((candidate) => candidate.name === tool.name);
            if (existingIndex >= 0) activeTools[existingIndex] = tool;
            else activeTools.push(tool);
          }
          if (result.unlockedSkillKey) {
            usedSkills.set(warmSkillKey(result.unlockedSkillKey), { ...result.unlockedSkillKey, tools: result.unlockedTools });
          }
        }

        console.debug("[agent-chat] tool result", {
          name: call.name,
          toolMessage: result.toolMessage,
          outputPreview: result.output.slice(0, 300),
        });

        if (result.toolMessage) {
          lastToolMessages.push(result.toolMessage);
          args.onProgress({
            kind: "tool_result",
            name: call.name,
            text: result.toolMessage,
          });
        }
        if (result.mutatedWorkspace) {
          shouldNavigate = true;
        }
      }

      inputItems = [
        ...inputItems,
        ...(response.output ?? []),
        ...toolOutputs,
      ];
    }

    const pendingCompacted = compactInputItems(inputItems);
    return {
      assistantText:
        `I reached the current tool-work limit of ${TOOL_ITERATION_LIMIT} steps. ` +
        "I still have my current working context and can keep going from here if you want.",
      lastToolMessages,
      pending: {
        inputItems: pendingCompacted.inputItems,
        contextBits: pendingCompacted.truncatedSummary
          ? [...args.contextBits, pendingCompacted.truncatedSummary]
          : args.contextBits,
        lastToolMessages,
      },
      shouldNavigate,
      usedSkills: [...usedSkills.values()],
    };
  }

  async function submitUserPrompt(input: string) {
    if (!apiKey.trim() || !input) return;

    const userMessage = createMessage("user", input);
    const history = [...messages, userMessage];
    // history.length doubles as a cheap monotonic turn counter for the warm-skill cache — see
    // WarmSkillEntry/pruneWarmSkills. Pruned once up front so this turn's request only carries
    // tools that are still actually warm, not whatever expired since the last one.
    const currentTurn = history.length;
    const prunedWarmSkills = pruneWarmSkills(warmSkills, currentTurn);
    const initialWarmTools = warmToolsFrom(prunedWarmSkills);
    setMessages(history);
    setComposer("");
    setBusy(true);
    setStopRequested(false);
    setPendingContinuation(null);
    persistChatSessionNow(chatSessionKey, {
      messages: history,
      composer: "",
      pendingContinuation: null,
    });
    setConnectionError(undefined);

    try {
      const controller = new AbortController();
      runAbortRef.current = controller;
      const bridge = activeBridge;
      await syncBridgeAppspaceContext(bridge);
      await processQueuedBridgeAppspaceOperations(bridge);
      const moduleLines = uniqueModuleSkillEntries(moduleSkills).map((entry) =>
        `\`${entry.moduleName}\`${entry.moduleName === "module-agent-chat" ? " (this module)" : ""} — ${entry.description}`
      );
      const contextBits: string[] = [
        systemPrompt,
        CHANGE_REQUEST_ROUTING_RULE,
        bridge ? `Local runtime: ON (workspace root ${bridgeWorkspaceRoot || "unknown"}).` : "Local runtime: OFF.",
        organizerSummary,
        moduleLines.length > 0
          ? `Loaded modules:\n${moduleLines.join("\n")}`
          : "No modules have registered any agent skills for this project right now.",
      ].filter((value): value is string => Boolean(value));

      const session = await runAgentSession({
        initialInputItems: toInputItems(history),
        contextBits,
        bridge,
        signal: controller.signal,
        initialWarmTools,
        onProgress: (event) => {
          const text =
            event.kind === "status"
              ? event.text
              : event.kind === "tool_call"
                ? `Calling ${event.name}\n\n\`\`\`json\n${event.arguments || "{}"}\n\`\`\``
                : event.text;
          setMessages((current) => [...current, createMessage("tool", text)]);
        },
      });
      setPendingContinuation(session.pending);
      setWarmSkills(mergeWarmSkills(prunedWarmSkills, session.usedSkills, currentTurn));
      setMessages((current) => {
        const nextMessages = [...current, createMessage("assistant", session.assistantText || "The model returned no text output.")];
        persistChatSessionNow(chatSessionKey, {
          messages: nextMessages,
          composer: "",
          pendingContinuation: session.pending,
        });
        return nextMessages;
      });
      if (session.shouldNavigate) {
        window.dispatchEvent(new Event("shell:navigate"));
      }
      await refreshOrganizerStore();
    } catch (error) {
      console.debug("[agent-chat] tool loop error", {
        message: (error as Error).message,
      });
      setMessages((current) => {
        const nextMessages = [
          ...current,
          createMessage(isAbortError(error) ? "tool" : "error", isAbortError(error) ? "Agent run stopped." : (error as Error).message),
        ];
        persistChatSessionNow(chatSessionKey, {
          messages: nextMessages,
          composer: "",
          pendingContinuation: null,
        });
        return nextMessages;
      });
    } finally {
      runAbortRef.current = null;
      setBusy(false);
      setStopRequested(false);
    }
  }

  async function handleSend() {
    // Browsers only show the notification permission prompt reliably during a user gesture, and the
    // change-request tool runs long after the click. So ask here, once, the first time the user sends.
    if ("Notification" in window && Notification.permission === "default") void Notification.requestPermission();
    await submitUserPrompt(composer.trim());
  }

  async function handleOrganizerSweep() {
    const today = new Date().toLocaleDateString(undefined, {
      month: "long",
      day: "numeric",
      year: "numeric",
    });
    await submitUserPrompt(
      [
        `Run an organizer sweep for ${today}.`,
        "Do not just summarize counts or list everything visible in the organizer UI.",
        "Call list_work_scope_index or get_organizer_overview first. For the most relevant active or blocked scopes, call get_work_scope_context with direction='both' and includeLinkedItems=true.",
        "Use judgment to choose useful work areas and task granularity: focus on work item status, what can or should be done now, what is blocked, what is stale, and what risks falling through the cracks.",
        "Write in simple work-status language. Do not talk about graph structure, nodes, chains, data shape, context expansion, or what you can see in the execution environment.",
        "Break the work status into useful work-area updates. Each update should state what is happening, what is blocked or ready, and why it matters.",
        "Call upsert_sweep_review before your final answer. Put short work-area status updates in statusUpdates. Put actionable one-line checklist entries in checklist with category do-now, blocked, or follow-up. Include organizerItemId when a real organizer item already exists; otherwise the sweep tool will create one and link it automatically. Include scopeId when known so the UI can show the work context.",
        "Write the final answer with these sections: 1) Work status, 2) Do now, 3) Blocked or stale, 4) Quick follow-ups. Keep it concise and plain.",
        "Ignore done or archived organizer items unless I explicitly ask for closed history.",
        "Only update scopes or organizer items if it clearly improves continuity; otherwise propose the updates.",
      ].join(" "),
    );
  }

  async function handleContinueWorking() {
    const pending = pendingContinuation;
    if (!apiKey.trim() || !pending || busy) return;

    setBusy(true);
    setStopRequested(false);
    setPendingContinuation(null);
    setConnectionError(undefined);

    try {
      const controller = new AbortController();
      runAbortRef.current = controller;
      const bridge = activeBridge;
      await syncBridgeAppspaceContext(bridge);
      await processQueuedBridgeAppspaceOperations(bridge);
      const currentTurn = messages.length;
      const prunedWarmSkills = pruneWarmSkills(warmSkills, currentTurn);
      const session = await runAgentSession({
        initialInputItems: pending.inputItems,
        contextBits: pending.contextBits,
        bridge,
        signal: controller.signal,
        initialWarmTools: warmToolsFrom(prunedWarmSkills),
        onProgress: (event) => {
          const text =
            event.kind === "status"
              ? event.text
              : event.kind === "tool_call"
                ? `Calling ${event.name}\n\n\`\`\`json\n${event.arguments || "{}"}\n\`\`\``
                : event.text;
          setMessages((current) => [...current, createMessage("tool", text)]);
        },
      });
      setPendingContinuation(session.pending);
      setWarmSkills(mergeWarmSkills(prunedWarmSkills, session.usedSkills, currentTurn));
      setMessages((current) => {
        const nextMessages = [...current, createMessage("assistant", session.assistantText || "The model returned no text output.")];
        persistChatSessionNow(chatSessionKey, {
          messages: nextMessages,
          composer,
          pendingContinuation: session.pending,
        });
        return nextMessages;
      });
      if (session.shouldNavigate) {
        window.dispatchEvent(new Event("shell:navigate"));
      }
      await refreshOrganizerStore();
    } catch (error) {
      console.debug("[agent-chat] continuation error", {
        message: (error as Error).message,
      });
      setMessages((current) => {
        const nextMessages = [
          ...current,
          createMessage(isAbortError(error) ? "tool" : "error", isAbortError(error) ? "Agent run stopped." : (error as Error).message),
        ];
        persistChatSessionNow(chatSessionKey, {
          messages: nextMessages,
          composer,
          pendingContinuation: null,
        });
        return nextMessages;
      });
    } finally {
      runAbortRef.current = null;
      setBusy(false);
      setStopRequested(false);
    }
  }

  function handleStopRun() {
    if (!runAbortRef.current) return;
    setStopRequested(true);
    runAbortRef.current.abort();
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  }

  function clearConversation() {
    setPendingContinuation(null);
    setComposer("");
    setMessages([]);
    persistChatSessionNow(chatSessionKey, {
      messages: [],
      composer: "",
      pendingContinuation: null,
    });
  }

  function handleOrganizerDragStart(event: ReactMouseEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (target.closest("button")) return;
    organizerDragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      left: organizerWindow.left,
      top: organizerWindow.top,
    };
    window.addEventListener("mousemove", handleOrganizerDragMove);
    window.addEventListener("mouseup", handleOrganizerDragEnd, { once: true });
  }

  function handleOrganizerDragMove(event: globalThis.MouseEvent) {
    const drag = organizerDragRef.current;
    if (!drag) return;
    const nextLeft = Math.max(8, Math.min(window.innerWidth - 220, drag.left + event.clientX - drag.startX));
    const nextTop = Math.max(8, Math.min(window.innerHeight - 120, drag.top + event.clientY - drag.startY));
    setOrganizerWindow((current) => ({ ...current, left: nextLeft, top: nextTop }));
  }

  function handleOrganizerDragEnd() {
    organizerDragRef.current = null;
    window.removeEventListener("mousemove", handleOrganizerDragMove);
    syncOrganizerWindowBounds();
  }

  function syncOrganizerWindowBounds() {
    const element = organizerWindowRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    setOrganizerWindow({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    });
  }

  return (
    <div style={{ height: "100%", display: "grid", gridTemplateRows: "auto 1fr auto", background: C.bg, color: C.text, fontFamily: "ui-sans-serif, system-ui, sans-serif" }}>
      <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", padding: "0.75rem 0.9rem", borderBottom: `1px solid ${C.border}`, background: C.panel }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: "0.95rem", fontWeight: 700 }}>{title}</div>
          <div style={{ fontSize: "0.74rem", color: C.muted }}>
            {model} · OpenAI {connectionLabel} · Bridge {bridgeLabel}
          </div>
        </div>
        <button onClick={clearConversation} style={ghostButtonStyle}>
          Clear
        </button>
        <button onClick={() => setOrganizerOpen((value) => !value)} style={ghostButtonStyle}>
          {organizerOpen ? "Hide Organizer" : "Organizer"}
        </button>
        <button onClick={() => setSettingsOpen((value) => !value)} style={ghostButtonStyle}>
          {settingsOpen ? "Close" : "Settings"}
        </button>
      </div>

      {organizerOpen && (
        <div
          ref={organizerWindowRef}
          onMouseUp={syncOrganizerWindowBounds}
          style={{
            position: "fixed",
            left: organizerWindow.left,
            top: organizerWindow.top,
            width: organizerWindow.width,
            height: organizerWindow.height,
            minWidth: 560,
            minHeight: 520,
            maxWidth: "calc(100vw - 16px)",
            maxHeight: "calc(100vh - 16px)",
            zIndex: 35,
            display: "grid",
            gridTemplateRows: "auto auto auto 1fr",
            border: `1px solid ${C.accent}`,
            borderRadius: 12,
            background: "linear-gradient(180deg, #102319 0%, #0b1a2d 100%)",
            boxShadow: "0 24px 90px rgba(0,0,0,0.5)",
            resize: "both",
            overflow: "hidden",
          }}
        >
          <div onMouseDown={handleOrganizerDragStart} style={{ padding: "0.75rem 0.85rem 0.6rem", borderBottom: `1px solid ${C.border}`, cursor: "move", userSelect: "none" }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: "0.78rem", textTransform: "uppercase", letterSpacing: "0.08em", color: C.accent, fontWeight: 800 }}>Organizer Graph</div>
              <div style={{ marginTop: "0.2rem", fontSize: "0.76rem", color: C.muted, lineHeight: 1.35, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{organizerSummary}</div>
            </div>
          </div>

          <div onMouseDown={(event) => event.stopPropagation()} style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", padding: "0.55rem 0.75rem", borderBottom: `1px solid ${C.border}`, background: "rgba(7,19,33,0.72)" }}>
            <div style={{ minWidth: 0, fontSize: "0.74rem", color: C.muted }}>
              Click a scope to inspect its linked items.
            </div>
            <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap", justifyContent: "flex-end" }}>
              <button onClick={() => void refreshOrganizerStore()} style={ghostButtonStyle} disabled={organizerLoading || busy}>{organizerLoading ? "Refreshing..." : "Refresh"}</button>
              <button onClick={() => void handleOrganizerSweep()} style={primaryButtonStyle} disabled={!apiKey.trim() || busy}>Sweep</button>
              <button onClick={() => setOrganizerOpen(false)} style={ghostButtonStyle}>Close</button>
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(88px, 1fr))", gap: "0.45rem", padding: "0.65rem 0.75rem", borderBottom: `1px solid ${C.border}` }}>
            {[
              ["Items", String(organizerOverview.counts.visibleBoardItems)],
              ["Scopes", String(organizerOverview.counts.visibleScopes)],
              ["Open", String(organizerOverview.counts.openBoardItems)],
              ["Active", String(organizerOverview.counts.activeBoardItems)],
              ["Waiting", String(organizerOverview.counts.waitingOnBoardItems)],
            ].map(([label, value]) => (
              <div key={label} style={{ padding: "0.55rem 0.65rem", border: `1px solid ${C.border}`, borderRadius: 8, background: "#071321" }}>
                <div style={{ fontSize: "0.66rem", color: C.muted, textTransform: "uppercase", letterSpacing: "0.08em" }}>{label}</div>
                <div style={{ marginTop: "0.2rem", fontSize: "0.98rem", fontWeight: 750 }}>{value}</div>
              </div>
            ))}
          </div>

          <div style={{ minHeight: 0, display: "grid", gridTemplateRows: "auto minmax(220px, 1fr) minmax(220px, 0.8fr)", gap: "0.65rem", padding: "0.75rem", overflow: "hidden" }}>
            {organizerStore.sweepReview ? (
              <div style={{ display: "grid", gap: "0.65rem", padding: "0.75rem", border: `1px solid ${C.border}`, borderRadius: 10, background: "#071321", maxHeight: 260, overflow: "auto" }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: "0.75rem", alignItems: "center", flexWrap: "wrap" }}>
                  <div>
                    <div style={{ fontSize: "0.76rem", color: C.accent, textTransform: "uppercase", letterSpacing: "0.08em", fontWeight: 800 }}>Sweep Review</div>
                    <div style={{ marginTop: "0.18rem", fontSize: "0.72rem", color: C.muted }}>
                      {pendingSweepItems.length} pending · updated {formatOrganizerDate(organizerStore.sweepReview.updatedAt)}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap" }}>
                    <button
                      onClick={() => void updateSweepChecklistStatus(selectedSweepItems.map((item) => item.id), "completed")}
                      style={primaryButtonStyle}
                      disabled={!selectedSweepItems.length || organizerLoading}
                    >
                      Complete Selected
                    </button>
                    <button
                      onClick={() => void updateSweepChecklistStatus(selectedSweepItems.map((item) => item.id), "ignored")}
                      style={ghostButtonStyle}
                      disabled={!selectedSweepItems.length || organizerLoading}
                    >
                      Ignore Selected
                    </button>
                  </div>
                </div>

                {organizerStore.sweepReview.statusUpdates.length ? (
                  <div style={{ display: "grid", gap: "0.45rem" }}>
                    {organizerStore.sweepReview.statusUpdates.map((update) => (
                      <div key={update.id} style={{ padding: "0.6rem 0.7rem", border: `1px solid ${C.border}`, borderRadius: 8, background: "#091522" }}>
                        <div style={{ fontSize: "0.8rem", fontWeight: 760 }}>{update.title}</div>
                        <div style={{ marginTop: "0.22rem", fontSize: "0.76rem", lineHeight: 1.45, color: C.muted }}>{update.summary}</div>
                      </div>
                    ))}
                  </div>
                ) : null}

                {pendingSweepItems.length ? (
                  <div style={{ display: "grid", gap: "0.42rem" }}>
                    {pendingSweepItems.map((item) => {
                      const selected = selectedSweepChecklistIds.includes(item.id);
                      const linked = item.organizerItemId ? organizerStore.items.find((candidate) => candidate.id === item.organizerItemId) : undefined;
                      return (
                        <label key={item.id} style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) auto", gap: "0.55rem", alignItems: "start", padding: "0.62rem 0.7rem", border: `1px solid ${selected ? C.accent : C.border}`, borderRadius: 8, background: selected ? "rgba(45,212,191,0.12)" : "#091522", cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={selected}
                            onChange={(event) => {
                              const checked = event.currentTarget.checked;
                              setSelectedSweepChecklistIds((current) => checked ? [...new Set([...current, item.id])] : current.filter((id) => id !== item.id));
                            }}
                            style={{ marginTop: "0.18rem" }}
                          />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ display: "flex", gap: "0.45rem", alignItems: "baseline", flexWrap: "wrap" }}>
                              <span style={{ fontSize: "0.8rem", fontWeight: 760 }}>{item.title}</span>
                              <span style={{ fontSize: "0.66rem", color: item.category === "blocked" ? C.warning : item.category === "follow-up" ? C.accent : C.accentStrong, textTransform: "uppercase", letterSpacing: "0.06em" }}>{item.category.replace("-", " ")}</span>
                            </div>
                            <div style={{ marginTop: "0.2rem", fontSize: "0.74rem", lineHeight: 1.4, color: C.muted }}>{item.reason}</div>
                            {linked ? <div style={{ marginTop: "0.22rem", fontSize: "0.68rem", color: C.muted }}>Linked: {linked.kind} · {linked.status}</div> : null}
                          </div>
                          <button
                            type="button"
                            onClick={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              void updateSweepChecklistStatus([item.id], "ignored");
                            }}
                            style={ghostButtonStyle}
                            disabled={organizerLoading}
                          >
                            Ignore
                          </button>
                        </label>
                      );
                    })}
                  </div>
                ) : (
                  <div style={{ padding: "0.6rem 0.7rem", border: `1px solid ${C.border}`, borderRadius: 8, background: "#091522", fontSize: "0.78rem", color: C.muted }}>No pending sweep checklist items.</div>
                )}
              </div>
            ) : null}

            <div style={{ minHeight: 0, overflow: "auto", border: `1px solid ${C.border}`, borderRadius: 10, background: "#071321" }}>
              {scopeColumns.length === 0 ? (
                <div style={{ padding: "1rem", fontSize: "0.84rem", color: C.muted }}>No work scopes yet. Ask Agent to create scope nodes or queue organizer graph operations through the local bridge.</div>
              ) : (
                <div style={{ display: "flex", gap: "1rem", alignItems: "flex-start", minWidth: Math.max(900, scopeColumns.length * 270), padding: "1rem" }}>
                  {scopeColumns.map((column) => (
                    <div key={column.depth} style={{ display: "grid", gap: "0.75rem", width: 250, flex: "0 0 250px" }}>
                      <div style={{ fontSize: "0.68rem", color: C.muted, textTransform: "uppercase", letterSpacing: "0.08em" }}>Level {column.depth + 1}</div>
                      {column.scopes.map((scope) => {
                        const selected = selectedScope?.id === scope.id;
                        const upstream = selectedAncestorScopeIds.has(scope.id);
                        const downstream = selectedDescendantScopeIds.has(scope.id);
                        const related = selected || upstream || downstream;
                        return (
                          <button
                            key={scope.id}
                            onClick={() => setSelectedScopeId(scope.id)}
                            style={{
                              display: "grid",
                              gap: "0.35rem",
                              textAlign: "left",
                              padding: related ? "0.85rem" : "0.72rem 0.78rem",
                              border: `1px solid ${selected ? C.accent : upstream ? C.warning : downstream ? C.accentStrong : C.border}`,
                              borderRadius: 8,
                              background: selected
                                ? "rgba(45,212,191,0.18)"
                                : upstream
                                  ? "rgba(251,191,36,0.12)"
                                  : downstream
                                    ? "rgba(52,211,153,0.11)"
                                    : "#091522",
                              color: C.text,
                              cursor: "pointer",
                              opacity: selectedScope && !related ? 0.52 : 1,
                              boxShadow: related ? "0 8px 24px rgba(0,0,0,0.25)" : "none",
                            }}
                          >
                            <div style={{ display: "flex", justifyContent: "space-between", gap: "0.5rem" }}>
                              <div style={{ minWidth: 0, fontSize: selected || downstream ? "0.88rem" : "0.82rem", fontWeight: 780, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{scope.title}</div>
                              <div style={{ fontSize: "0.68rem", color: C.muted, whiteSpace: "nowrap" }}>{scope.status}</div>
                            </div>
                            <div style={{ fontSize: "0.74rem", lineHeight: 1.4, color: C.muted, display: "-webkit-box", WebkitLineClamp: related ? 3 : 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{scope.scope || scope.notes || "No scope recorded."}</div>
                            <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap", fontSize: "0.68rem", color: C.muted }}>
                              {upstream ? <span>Upstream</span> : null}
                              {downstream ? <span>Downstream</span> : null}
                              {scope.parentScopeId ? <span>Parent set</span> : <span>Top</span>}
                              {scope.subjects.length ? <span>{scope.subjects.length} subjects</span> : null}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div style={{ minHeight: 0, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "0.65rem", overflow: "hidden" }}>
              <div style={{ overflow: "auto", padding: "0.8rem 0.85rem", border: `1px solid ${C.border}`, borderRadius: 10, background: "#091522" }}>
                {selectedScope ? (
                  <div style={{ display: "grid", gap: "0.55rem" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", gap: "0.7rem", flexWrap: "wrap" }}>
                      <div style={{ fontSize: "0.92rem", fontWeight: 800 }}>{selectedScope.title}</div>
                      <div style={{ fontSize: "0.72rem", color: C.muted }}>{selectedScope.status}</div>
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: "0.45rem" }}>
                      {[["Parent", selectedScope.parentScopeId || "Top-level"], ["Updated", formatOrganizerDate(selectedScope.updatedAt)], ["Target", selectedScope.targetAt ? formatOrganizerDate(selectedScope.targetAt) : "None"]].map(([label, value]) => (
                        <div key={label} style={{ padding: "0.5rem 0.55rem", border: `1px solid ${C.border}`, borderRadius: 8, background: "#071321" }}>
                          <div style={{ fontSize: "0.64rem", color: C.muted, textTransform: "uppercase", letterSpacing: "0.08em" }}>{label}</div>
                          <div style={{ marginTop: "0.18rem", fontSize: "0.76rem", color: C.text, overflowWrap: "anywhere" }}>{value}</div>
                        </div>
                      ))}
                    </div>
                    <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.45, fontSize: "0.78rem", color: C.text }}>{selectedScope.scope || "No scope recorded."}</div>
                    {selectedScope.notes ? <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.45, fontSize: "0.76rem", color: C.muted }}>{selectedScope.notes}</div> : null}
                    <div style={{ display: "grid", gap: "0.45rem", paddingTop: "0.2rem", borderTop: `1px solid ${C.border}` }}>
                      <label style={labelStyle}>Manual status</label>
                      <select
                        value={selectedScope.status}
                        onChange={(event) => void updateSelectedScopeStatus(event.currentTarget.value as WorkScopeStatus)}
                        disabled={organizerLoading}
                        style={inputStyle}
                      >
                        {["open", "active", "blocked", "done", "archived"].map((status) => (
                          <option key={status} value={status}>{status}</option>
                        ))}
                      </select>
                      <label style={labelStyle}>Add scope note</label>
                      <textarea
                        value={scopeNoteDraft}
                        onChange={(event) => setScopeNoteDraft(event.currentTarget.value)}
                        placeholder="Add a note for the agent to consider..."
                        rows={3}
                        style={{ ...inputStyle, resize: "vertical", minHeight: 76 }}
                      />
                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <button onClick={() => void addSelectedScopeNote()} style={primaryButtonStyle} disabled={!scopeNoteDraft.trim() || organizerLoading}>Add Note</button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: "0.82rem", color: C.muted, lineHeight: 1.55 }}>Click a scope node to highlight its upstream chain and downstream subtree. The graph scrolls horizontally and vertically.</div>
                )}
              </div>

              <div style={{ overflow: "auto", paddingRight: "0.25rem" }}>
                <div style={{ marginBottom: "0.45rem", fontSize: "0.7rem", color: C.muted, textTransform: "uppercase", letterSpacing: "0.08em" }}>{selectedScope ? "Linked Items" : "Unassigned Items"}</div>
                {organizerDisplayedItems.length === 0 ? (
                  <div style={{ padding: "0.8rem 0.9rem", border: `1px solid ${C.border}`, borderRadius: 8, background: "#091522", fontSize: "0.8rem", color: C.muted }}>{selectedScope ? "No organizer items are linked to this scope yet." : "No unassigned organizer items."}</div>
                ) : (
                  <div style={{ display: "grid", gap: "0.45rem" }}>
                    {organizerDisplayedItems.map((item) => (
                      <button key={item.id} onClick={() => setSelectedOrganizerItemId(item.id)} style={{ display: "grid", gap: "0.25rem", width: "100%", textAlign: "left", padding: "0.65rem 0.75rem", border: `1px solid ${C.border}`, borderRadius: 8, background: "#091522", color: C.text, cursor: "pointer" }}>
                        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: "0.65rem" }}>
                          <div style={{ minWidth: 0, fontSize: "0.82rem", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.title}</div>
                          <div style={{ fontSize: "0.7rem", color: C.muted }}>{item.kind} · {item.status}</div>
                        </div>
                        <div style={{ fontSize: "0.74rem", lineHeight: 1.4, color: C.muted, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{item.details || "No details recorded."}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {selectedOrganizerItem && (
        <div style={{ position: "fixed", inset: 0, zIndex: 40, display: "grid", placeItems: "center", padding: "1rem", background: "rgba(0,0,0,0.55)" }}>
          <div style={{ width: "min(720px, 100%)", maxHeight: "82vh", overflow: "auto", border: `1px solid ${C.border}`, borderRadius: 16, background: C.panel, boxShadow: "0 24px 80px rgba(0,0,0,0.45)" }}>
            <div style={{ position: "sticky", top: 0, zIndex: 1, display: "flex", justifyContent: "space-between", gap: "0.75rem", alignItems: "start", padding: "1rem 1.05rem", borderBottom: `1px solid ${C.border}`, background: C.panel }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: "0.74rem", color: C.muted, textTransform: "uppercase", letterSpacing: "0.08em" }}>
                  Organizer Item
                </div>
                <div style={{ marginTop: "0.3rem", fontSize: "1rem", fontWeight: 750, overflowWrap: "anywhere" }}>
                  {selectedOrganizerItem.title}
                </div>
              </div>
              <button onClick={() => setSelectedOrganizerItemId(null)} style={ghostButtonStyle}>
                Close
              </button>
            </div>
            <div style={{ display: "grid", gap: "0.9rem", padding: "1rem 1.05rem" }}>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: "0.6rem" }}>
                {[
                  ["Kind", selectedOrganizerItem.kind],
                  ["Status", selectedOrganizerItem.status],
                  ["Updated", formatOrganizerDate(selectedOrganizerItem.updatedAt)],
                  ["Created", formatOrganizerDate(selectedOrganizerItem.createdAt)],
                ].map(([label, value]) => (
                  <div key={label} style={{ padding: "0.7rem 0.75rem", border: `1px solid ${C.border}`, borderRadius: 12, background: "#071321" }}>
                    <div style={{ fontSize: "0.68rem", color: C.muted, textTransform: "uppercase", letterSpacing: "0.08em" }}>{label}</div>
                    <div style={{ marginTop: "0.25rem", fontSize: "0.84rem", color: C.text }}>{value || "None"}</div>
                  </div>
                ))}
              </div>

              <div style={{ display: "grid", gap: "0.35rem" }}>
                <div style={{ fontSize: "0.72rem", color: C.muted, textTransform: "uppercase", letterSpacing: "0.08em" }}>Details</div>
                <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.55, fontSize: "0.86rem", color: C.text, padding: "0.85rem 0.9rem", border: `1px solid ${C.border}`, borderRadius: 12, background: "#071321" }}>
                  {selectedOrganizerItem.details || "No details recorded."}
                </div>
              </div>

              <div style={{ display: "grid", gap: "0.55rem", padding: "0.85rem 0.9rem", border: `1px solid ${C.border}`, borderRadius: 12, background: "#071321" }}>
                <label style={labelStyle}>Manual status</label>
                <select
                  value={selectedOrganizerItem.status}
                  onChange={(event) => void updateSelectedOrganizerItemStatus(event.currentTarget.value as OrganizerItemStatus)}
                  disabled={organizerLoading}
                  style={inputStyle}
                >
                  {["open", "active", "done", "archived"].map((status) => (
                    <option key={status} value={status}>{status}</option>
                  ))}
                </select>
                <label style={labelStyle}>Add item note</label>
                <textarea
                  value={itemNoteDraft}
                  onChange={(event) => setItemNoteDraft(event.currentTarget.value)}
                  placeholder="Add a note or completion detail..."
                  rows={4}
                  style={{ ...inputStyle, resize: "vertical", minHeight: 92 }}
                />
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button onClick={() => void addSelectedOrganizerItemNote()} style={primaryButtonStyle} disabled={!itemNoteDraft.trim() || organizerLoading}>Add Note</button>
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "0.6rem", fontSize: "0.8rem", color: C.muted }}>
                <div>Due: {selectedOrganizerItem.dueAt ? formatOrganizerDate(selectedOrganizerItem.dueAt) : "None"}</div>
                <div>Follow up: {selectedOrganizerItem.followUpAt ? formatOrganizerDate(selectedOrganizerItem.followUpAt) : "None"}</div>
                <div>Tags: {selectedOrganizerItem.tags.length ? selectedOrganizerItem.tags.join(", ") : "None"}</div>
                <div>Scopes: {selectedOrganizerItem.scopeIds.length ? selectedOrganizerItem.scopeIds.join(", ") : "None"}</div>
                {selectedOrganizerItem.objectiveIds.length ? <div>Legacy objective IDs: {selectedOrganizerItem.objectiveIds.join(", ")}</div> : null}
                <div>Linked work items: {selectedOrganizerItem.linkedWorkItemIds.length ? selectedOrganizerItem.linkedWorkItemIds.join(", ") : "None"}</div>
              </div>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && (
        <div style={{ padding: "0.9rem", borderBottom: `1px solid ${C.border}`, background: C.panelAlt, display: "grid", gap: "0.7rem" }}>
          <div style={{ display: "grid", gap: "0.35rem" }}>
            <label style={labelStyle}>OpenAI API key</label>
            <div style={{ display: "flex", gap: "0.55rem", flexWrap: "wrap" }}>
              <input
                value={draftApiKey}
                onChange={(event) => setDraftApiKey(event.currentTarget.value)}
                placeholder="sk-..."
                type="password"
                style={{ ...inputStyle, flex: "1 1 280px" }}
              />
              <button onClick={() => void handleConnect()} style={primaryButtonStyle} disabled={apiKeySaving}>
                {apiKeySaving ? "Saving..." : "Save to AWS"}
              </button>
              <button onClick={() => void handleReloadSharedKey()} style={ghostButtonStyle} disabled={apiKeySaving || apiKeyStatus === "loading"}>
                Reload
              </button>
              {apiKey && apiKeyStatus === "ready" && (
                <button onClick={() => void handleDisconnect()} style={dangerButtonStyle} disabled={apiKeySaving}>
                  Remove from AWS
                </button>
              )}
            </div>
            <div style={{ fontSize: "0.72rem", color: C.muted }}>
              Shared by every agent chat on every machine: stored once as an encrypted AWS Systems Manager parameter ({SHARED_API_KEY_PARAMETER}) and read with your signed-in AWS session. It is not written into project config or this browser.
            </div>
            {connectionError && <div style={{ fontSize: "0.74rem", color: C.danger }}>{connectionError}</div>}
          </div>

          <div style={{ display: "grid", gap: "0.45rem" }}>
            <label style={labelStyle}>Local runtime</label>
            <label style={{ display: "flex", alignItems: "flex-start", gap: "0.55rem", fontSize: "0.82rem", lineHeight: 1.45, color: C.text }}>
              <input
                type="checkbox"
                checked={localRuntimeEnabled}
                onChange={(event) => handleLocalRuntimeEnabledChange(event.currentTarget.checked)}
                style={{ marginTop: 3 }}
              />
              <span>
                Enable local runtime for this project. This allows the agent to use local files, commands, Python tools, and native runtime features when the local service is running.
              </span>
            </label>
            <input
              value={draftBridgeUrl}
              onChange={(event) => setDraftBridgeUrl(event.currentTarget.value)}
              placeholder="http://127.0.0.1:4317"
              style={inputStyle}
            />
            <input
              value={draftBridgeToken}
              onChange={(event) => setDraftBridgeToken(event.currentTarget.value)}
              placeholder="Optional bridge token"
              type="password"
              style={inputStyle}
            />
            <div style={{ display: "flex", gap: "0.55rem", flexWrap: "wrap" }}>
              <button
                onClick={() => void checkLocalRuntime()}
                style={ghostButtonStyle}
                disabled={!localRuntimeEnabled || bridgeCheckLoading}
              >
                {bridgeCheckLoading ? "Checking..." : "Check Runtime"}
              </button>
              <button onClick={handleSaveBridge} style={primaryButtonStyle}>
                Save Runtime
              </button>
              {(bridgeUrl || bridgeToken) && (
                <button onClick={handleForgetBridge} style={dangerButtonStyle}>
                  Forget Runtime
                </button>
              )}
            </div>
            <div style={{ fontSize: "0.72rem", color: C.muted }}>
              Disabled means no local runtime calls are made, even if the service is installed.
            </div>
            {bridgeHealth ? (
              <div style={{ fontSize: "0.72rem", color: C.muted }}>
                Runtime found: {bridgeHealth.name ?? "local runtime"} · protocol {bridgeHealth.protocolVersion ?? "unknown"} · capabilities {(bridgeHealth.capabilities ?? []).join(", ") || "none reported"}
              </div>
            ) : (
              <div style={{ display: "grid", gap: "0.35rem", padding: "0.65rem 0.75rem", border: `1px solid ${C.border}`, borderRadius: 10, background: "#071321" }}>
                <div style={{ fontSize: "0.76rem", color: C.muted }}>
                  If the runtime is not installed, download it for your platform, run the installer, then return here and check again.
                </div>
                <div style={{ display: "flex", gap: "0.55rem", flexWrap: "wrap" }}>
                  <a href={installHref(installBaseUrl, "windows")} style={linkButtonStyle}>Windows</a>
                  <a href={installHref(installBaseUrl, "macos")} style={linkButtonStyle}>macOS</a>
                  <a href={installHref(installBaseUrl, "linux")} style={linkButtonStyle}>Linux</a>
                </div>
              </div>
            )}
            <div style={{ fontSize: "0.72rem", color: bridgeSyncError ? C.danger : C.muted }}>
              Appspace sync: {bridgeSyncError ? `failed - ${bridgeSyncError}` : bridgeLastSyncedAt ? `last synced ${bridgeLastSyncedAt}` : "not synced yet"}
            </div>
            <div style={{ display: "flex", gap: "0.55rem", flexWrap: "wrap", alignItems: "center" }}>
              <button onClick={() => void openBridgeBrowser()} style={primaryButtonStyle} disabled={!localRuntimeEnabled}>
                Set Workspace Root
              </button>
              <span style={{ fontSize: "0.72rem", color: C.muted }}>
                Current root: {bridgeWorkspaceRoot || "not set"}
              </span>
            </div>
          </div>

          <div style={{ display: "grid", gap: "0.35rem" }}>
            <label style={labelStyle}>Model</label>
            <select
              value={metaDraft.model}
              onChange={(event) => {
                const nextModel = event.currentTarget.value;
                setMetaDraft((current) => ({ ...current, model: nextModel }));
              }}
              style={inputStyle}
            >
              {!MODEL_OPTIONS.some((group) => group.options.some((option) => option.id === metaDraft.model)) && metaDraft.model.trim() ? (
                <option value={metaDraft.model}>{metaDraft.model} - custom current value</option>
              ) : null}
              {MODEL_OPTIONS.map((group) => (
                <optgroup key={group.group} label={group.group}>
                  {group.options.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label} - {option.price}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <div style={{ fontSize: "0.72rem", color: C.muted, lineHeight: 1.45 }}>
              {selectedModelOption ? (
                <>
                  {selectedModelOption.id}: {selectedModelOption.price}. Standard token pricing; tool calls may add separate costs.
                </>
              ) : (
                <>Custom model. Check OpenAI pricing before using it.</>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "0.55rem", flexWrap: "wrap" }}>
              <button disabled={!canSaveSettings} onClick={handleSaveSettings} style={primaryButtonStyle}>
                Save Model
              </button>
              {saveError && !editMode && <span style={{ fontSize: "0.74rem", color: C.danger }}>{saveError}</span>}
            </div>
          </div>

          {editMode && (
            <>
              <div style={{ display: "grid", gap: "0.35rem" }}>
                <label style={labelStyle}>Module title</label>
                <input
                  value={metaDraft.title}
                  onChange={(event) => {
                    const nextTitle = event.currentTarget.value;
                    setMetaDraft((current) => ({ ...current, title: nextTitle }));
                  }}
                  style={inputStyle}
                />
              </div>
              <div style={{ display: "grid", gap: "0.35rem" }}>
                <label style={labelStyle}>System prompt</label>
                <textarea
                  value={metaDraft.systemPrompt}
                  onChange={(event) => {
                    const nextSystemPrompt = event.currentTarget.value;
                    setMetaDraft((current) => ({ ...current, systemPrompt: nextSystemPrompt }));
                  }}
                  rows={4}
                  style={{ ...inputStyle, resize: "vertical", minHeight: 92 }}
                />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "0.55rem", flexWrap: "wrap" }}>
                <button disabled={!canSaveSettings} onClick={handleSaveSettings} style={primaryButtonStyle}>
                  Save Module Settings
                </button>
                {saveError && <span style={{ fontSize: "0.74rem", color: C.danger }}>{saveError}</span>}
              </div>
            </>
          )}
        </div>
      )}

      <div ref={scrollRef} style={{ minHeight: 0, overflowY: "auto", overflowX: "hidden", padding: "1rem", display: "grid", gap: "0.8rem", alignContent: messages.length ? "start" : "center" }}>
        {messages.length === 0 ? (
          <div style={{ maxWidth: 720, margin: "0 auto", padding: "1.2rem 1.25rem", background: C.panel, border: `1px solid ${C.border}`, borderRadius: 16 }}>
            <div style={{ fontSize: "0.95rem", fontWeight: 700, marginBottom: "0.45rem" }}>Workspace-side Agent test module</div>
            <div style={{ fontSize: "0.82rem", lineHeight: 1.6, color: C.muted }}>
              This version can inspect the workspace, browse assets and resources, manage organizer memory, list published modules, add or update slots, and use a local bridge for files, commands, and PDF analysis.
            </div>
          </div>
        ) : (
          messages.map((message) => (
            <div key={message.id} style={{ display: "flex", justifyContent: message.role === "user" ? "flex-end" : "flex-start", minWidth: 0, width: "100%" }}>
              <div style={bubbleStyle(message.role)}>
                <div style={{ fontSize: "0.7rem", textTransform: "uppercase", letterSpacing: "0.08em", color: C.muted, marginBottom: "0.3rem" }}>
                  {message.role === "user" ? "You" : message.role === "assistant" ? "Agent" : message.role === "tool" ? "Tool" : "Error"}
                </div>
                <MessageBody role={message.role} text={message.text} />
              </div>
            </div>
          ))
        )}
        {busy && (
          <div style={{ display: "flex", justifyContent: "flex-start" }}>
            <div style={bubbleStyle("assistant")}>
              <div style={{ fontSize: "0.7rem", textTransform: "uppercase", letterSpacing: "0.08em", color: C.muted, marginBottom: "0.3rem" }}>
                Agent
              </div>
              <div style={{ fontSize: "0.86rem", lineHeight: 1.6, color: C.muted }}>Thinking and possibly using tools...</div>
            </div>
          </div>
        )}
      </div>

      <div style={{ borderTop: `1px solid ${C.border}`, background: C.panel, padding: "0.85rem" }}>
        {!apiKey && (
          <div style={{ marginBottom: "0.65rem", fontSize: "0.76rem", color: C.warning }}>
            {apiKeyStatus === "loading"
              ? "Loading the shared OpenAI API key from AWS..."
              : "Open Settings and save an OpenAI API key to AWS before sending messages."}
          </div>
        )}
        {continuationPending && (
          <div style={{ marginBottom: "0.65rem", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", padding: "0.7rem 0.85rem", border: `1px solid ${C.border}`, borderRadius: 12, background: "#0d1d31" }}>
            <div style={{ fontSize: "0.76rem", color: C.muted }}>
              The agent paused after {TOOL_ITERATION_LIMIT} tool steps and still has its working context in memory.
            </div>
            <button disabled={busy} onClick={() => void handleContinueWorking()} style={primaryButtonStyle}>
              Continue Working
            </button>
          </div>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: "0.65rem", alignItems: "end" }}>
          <textarea
            value={composer}
            onChange={(event) => setComposer(event.currentTarget.value)}
            onKeyDown={handleComposerKeyDown}
            placeholder="Ask Agent to inspect the workspace, remember a follow-up, sweep your open items, or make a concrete module/config change..."
            rows={3}
            style={{ ...inputStyle, resize: "none", minHeight: 84 }}
          />
          {busy ? (
            <button onClick={handleStopRun} style={stopButtonStyle(stopRequested)}>
              {stopRequested ? "Stopping..." : "Stop"}
            </button>
          ) : (
            <button disabled={!canSend} onClick={handleSend} style={sendButtonStyle(canSend)}>
              Send
            </button>
          )}
        </div>
      </div>

      {bridgeBrowserOpen && (
        <div style={{ position: "absolute", inset: 0, background: "rgba(3,8,15,0.76)", display: "flex", alignItems: "center", justifyContent: "center", padding: "1rem", zIndex: 40 }}>
          <div style={{ width: "min(820px, 100%)", maxHeight: "min(720px, 92vh)", display: "grid", gridTemplateRows: "auto auto 1fr auto", background: C.panel, border: `1px solid ${C.border}`, borderRadius: 16, overflow: "hidden", boxShadow: "0 28px 80px rgba(0,0,0,0.45)" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", padding: "0.9rem 1rem", borderBottom: `1px solid ${C.border}` }}>
              <div>
                <div style={{ fontSize: "0.92rem", fontWeight: 700 }}>Choose Workspace Root</div>
                <div style={{ fontSize: "0.75rem", color: C.muted }}>{bridgeBrowserPath || "Loading..."}</div>
              </div>
              <button onClick={() => setBridgeBrowserOpen(false)} style={ghostButtonStyle}>Close</button>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.55rem", alignItems: "center", padding: "0.85rem 1rem", borderBottom: `1px solid ${C.border}` }}>
              <button
                onClick={() => void loadBridgeDirectory(parentPath(bridgeBrowserPath || bridgeWorkspaceRoot || "."))}
                style={ghostButtonStyle}
                disabled={bridgeBrowserLoading}
              >
                Up
              </button>
              <input
                value={newFolderName}
                onChange={(event) => setNewFolderName(event.currentTarget.value)}
                placeholder="New folder name"
                style={{ ...inputStyle, flex: "1 1 220px", minWidth: 180 }}
              />
              <button onClick={() => void handleCreateBridgeFolder()} style={ghostButtonStyle} disabled={bridgeBrowserLoading}>
                Create Folder
              </button>
            </div>

            <div style={{ minHeight: 0, overflowY: "auto", padding: "0.8rem 1rem" }}>
              {bridgeBrowserLoading && <div style={{ fontSize: "0.82rem", color: C.muted }}>Loading folders...</div>}
              {bridgeBrowserError && <div style={{ fontSize: "0.82rem", color: C.danger }}>{bridgeBrowserError}</div>}
              {!bridgeBrowserLoading && !bridgeBrowserError && (
                <div style={{ display: "grid", gap: "0.45rem" }}>
                  {bridgeBrowserEntries
                    .filter((entry) => entry.kind === "directory")
                    .sort((a, b) => a.path.localeCompare(b.path))
                    .map((entry) => {
                      const nextPath = `${bridgeBrowserPath.replace(/[\\/]+$/, "")}/${entry.path}`.replaceAll("//", "/");
                      return (
                        <div key={entry.path} style={{ display: "grid", gridTemplateColumns: "1fr auto auto", gap: "0.55rem", alignItems: "center", padding: "0.6rem 0.75rem", border: `1px solid ${C.border}`, borderRadius: 10, background: "#091423" }}>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: "0.84rem", fontWeight: 600 }}>{entry.path}</div>
                            <div style={{ fontSize: "0.72rem", color: C.muted }}>Folder</div>
                          </div>
                          <button onClick={() => void loadBridgeDirectory(nextPath)} style={ghostButtonStyle}>
                            Open
                          </button>
                          <button
                            onClick={() => void handleSelectBridgeWorkspaceRoot(nextPath)}
                            style={primaryButtonStyle}
                            disabled={bridgeBrowserLoading}
                          >
                            Select
                          </button>
                        </div>
                      );
                    })}
                  {bridgeBrowserEntries.filter((entry) => entry.kind === "directory").length === 0 && (
                    <div style={{ fontSize: "0.8rem", color: C.muted }}>No subfolders found here.</div>
                  )}
                </div>
              )}
            </div>

            <div style={{ padding: "0.8rem 1rem", borderTop: `1px solid ${C.border}`, fontSize: "0.74rem", color: C.muted }}>
              Selecting a folder sets it as the workspace root and closes this window.
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

const labelStyle: CSSProperties = {
  fontSize: "0.72rem",
  color: C.muted,
  textTransform: "uppercase",
  letterSpacing: "0.08em",
};

const inputStyle: CSSProperties = {
  width: "100%",
  border: `1px solid ${C.border}`,
  borderRadius: 10,
  background: "#071321",
  color: C.text,
  padding: "0.65rem 0.8rem",
  fontSize: "0.84rem",
  boxSizing: "border-box",
  outline: "none",
};

const ghostButtonStyle: CSSProperties = {
  border: `1px solid ${C.border}`,
  borderRadius: 999,
  background: "transparent",
  color: C.text,
  fontSize: "0.76rem",
  padding: "0.45rem 0.8rem",
  cursor: "pointer",
};

const primaryButtonStyle: CSSProperties = {
  border: "none",
  borderRadius: 999,
  background: C.accent,
  color: "#062b29",
  fontWeight: 700,
  fontSize: "0.78rem",
  padding: "0.6rem 0.95rem",
  cursor: "pointer",
};

const dangerButtonStyle: CSSProperties = {
  border: `1px solid ${C.border}`,
  borderRadius: 999,
  background: "transparent",
  color: C.danger,
  fontWeight: 700,
  fontSize: "0.78rem",
  padding: "0.6rem 0.95rem",
  cursor: "pointer",
};

const linkButtonStyle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  border: `1px solid ${C.border}`,
  borderRadius: 999,
  background: "transparent",
  color: C.accent,
  fontWeight: 700,
  fontSize: "0.76rem",
  padding: "0.45rem 0.8rem",
  textDecoration: "none",
};

function bubbleStyle(role: ChatMessage["role"]): CSSProperties {
  return {
    maxWidth: "min(760px, 90%)",
    minWidth: 0,
    width: "fit-content",
    padding: "0.9rem 1rem",
    borderRadius: 16,
    border: `1px solid ${C.border}`,
    overflow: "hidden",
    overflowWrap: "anywhere",
    wordBreak: "break-word",
    background:
      role === "user" ? C.userBubble :
      role === "assistant" ? C.assistantBubble :
      role === "tool" ? C.toolBubble :
      C.errorBubble,
  };
}

function ChatMarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const trimmed = src?.trim();
  const [failed, setFailed] = useState(false);

  if (!trimmed) {
    return null;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return (
      <span
        style={{
          display: "block",
          margin: "0.6rem 0",
          padding: "0.65rem 0.8rem",
          border: `1px solid ${C.border}`,
          borderRadius: 10,
          color: C.muted,
          background: "#071321",
          fontSize: "0.8rem",
        }}
      >
        External image{alt ? `: ${alt}` : ""}.{" "}
        <a href={trimmed} target="_blank" rel="noopener noreferrer" style={{ color: C.accent, textDecoration: "underline" }}>
          Open image
        </a>
      </span>
    );
  }

  if (failed) {
    return (
      <span
        style={{
          display: "block",
          margin: "0.6rem 0",
          padding: "0.65rem 0.8rem",
          border: `1px solid ${C.border}`,
          borderRadius: 10,
          color: C.muted,
          background: "#071321",
          fontSize: "0.8rem",
        }}
      >
        Image unavailable{alt ? `: ${alt}` : "."}
      </span>
    );
  }

  return (
    <img
      src={trimmed}
      alt={alt ?? ""}
      onError={() => setFailed(true)}
      style={{ display: "block", maxWidth: "100%", height: "auto", borderRadius: 10, margin: "0.6rem 0" }}
    />
  );
}

// Memoized deliberately: chat messages are never mutated after creation (submitUserPrompt only ever
// appends new ones), so once a message has rendered it never needs to again — but without this,
// every keystroke in the composer re-renders the whole component tree, and this function re-parses
// Markdown (react-markdown + remark-gfm) for every past assistant/tool message on every single one
// of those re-renders. In a long session with hundreds of tool-progress messages, that's the other
// half of what made typing feel sluggish (the localStorage write above being the first half).
const MessageBody = memo(function MessageBody({ role, text }: { role: ChatMessage["role"]; text: string }) {
  if (role === "user" || role === "error") {
    return <div style={{ fontSize: "0.86rem", lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{text}</div>;
  }

  return (
    <div style={{ fontSize: "0.86rem", lineHeight: 1.6, minWidth: 0, maxWidth: "100%", overflowX: "hidden" }} className="agent-chat-markdown">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer" style={{ color: C.accent, textDecoration: "underline" }}>
              {children}
            </a>
          ),
          code: ({ children }) => (
            <code style={{ background: "#071321", border: `1px solid ${C.border}`, borderRadius: 6, padding: "0.12rem 0.35rem", fontSize: "0.82em", overflowWrap: "anywhere", wordBreak: "break-word" }}>
              {children}
            </code>
          ),
          pre: ({ children }) => (
            <pre style={{ margin: "0.75rem 0", padding: "0.8rem 0.9rem", maxWidth: "100%", overflowX: "auto", background: "#071321", border: `1px solid ${C.border}`, borderRadius: 10, boxSizing: "border-box" }}>
              {children}
            </pre>
          ),
          img: ({ src, alt }) => <ChatMarkdownImage src={src} alt={alt} />,
          ul: ({ children }) => <ul style={{ margin: "0.5rem 0", paddingLeft: "1.2rem" }}>{children}</ul>,
          ol: ({ children }) => <ol style={{ margin: "0.5rem 0", paddingLeft: "1.2rem" }}>{children}</ol>,
          p: ({ children }) => <p style={{ margin: "0.45rem 0", overflowWrap: "anywhere", wordBreak: "break-word" }}>{children}</p>,
        }}
      >
        {text}
      </Markdown>
    </div>
  );
});

function sendButtonStyle(enabled: boolean): CSSProperties {
  return {
    alignSelf: "stretch",
    minWidth: 110,
    border: "none",
    borderRadius: 14,
    background: enabled ? C.accentStrong : "#17304d",
    color: enabled ? "#ecfeff" : "#6b87ab",
    fontWeight: 700,
    fontSize: "0.84rem",
    padding: "0.8rem 1rem",
    cursor: enabled ? "pointer" : "default",
  };
}

function stopButtonStyle(stopping: boolean): CSSProperties {
  return {
    alignSelf: "stretch",
    minWidth: 110,
    border: "none",
    borderRadius: 14,
    background: stopping ? "#4b5563" : "#7f1d1d",
    color: "#fee2e2",
    fontWeight: 700,
    fontSize: "0.84rem",
    padding: "0.8rem 1rem",
    cursor: "pointer",
  };
}
