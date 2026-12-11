import { z } from 'zod';
import { EXCLUSIVE_RESOURCE, isExclusiveResource, isSupportedPattern } from './paths';
import { TARGET_PATTERN } from './targets';
import type { Effort } from './types';

// Request bodies use strict objects: a misspelled or snake_case key (depends_on, owned_paths,
// stop_hook_active) is a 400, not a silently dropped field. Query schemas stay loose.
export const VendorSchema = z.enum(['claude', 'codex']);
export const RoleSchema = z.enum(['lead', 'worker']);
/** ops: work done on a live system (a game server, a stand) rather than in the repository. */
export const TaskKindSchema = z.enum(['code', 'research', 'review', 'curation', 'ops']);
/** The project's hackathon format: what the lead plans and the seeds hold (product is the default). */
export const ProjectFormatSchema = z.enum(['product', 'game', 'ops']);
export const TaskIdSchema = z.string().regex(/^T-\d+$/, 'expected a task id like T-12');
/**
 * The rules of `git check-ref-format --branch` for where dots, slashes and dashes may go. The
 * character class in BranchSchema already keeps out the characters git forbids (space, control
 * characters, ~ ^ : ? * [ \ and "@{") and a lone "@". Agents supply branch names, and the hub repeats
 * them in prompts and later gives them to git, where a name that starts with "-" is read as an
 * option and ".." climbs out of a directory. So a name git itself refuses must not get through.
 */
function isGitBranchName(name: string): boolean {
  return (
    name !== 'HEAD' &&
    !name.startsWith('-') &&
    !name.includes('..') &&
    !name.endsWith('.') &&
    // An empty part is a leading, trailing or doubled "/".
    name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'))
  );
}

export const BranchSchema = z
  .string()
  // abort: a name outside the alphabet gets this one error, not the rule error as well.
  .regex(/^[A-Za-z0-9._\/-]{1,200}$/, { error: 'expected a git branch name', abort: true })
  .refine(
    isGitBranchName,
    'expected a name git accepts for a branch: no leading "-", no "..", no trailing ".", no leading, trailing ' +
      'or doubled "/", no part that starts with "." or ends with ".lock", and not HEAD',
  );
export const CommitShaSchema = z.string().regex(/^[0-9a-f]{7,40}$/, 'expected a commit sha');
const TaskRefSchema = z
  .string()
  .regex(/^(T-\d+|#\d+)$/, 'expected a task id like T-12 or a batch reference like #1');

/**
 * Control characters (tab, NUL, CR, LF and NEL among them) and the Unicode line and paragraph
 * separators: what ends a line or has no place in a one-line field.
 */
const CONTROL_OR_LINE_BREAK = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/**
 * A title, an acceptance id, a check name or an owned path is written into a single line of the
 * prompts agents read. A line break would let its author start a new line there, and so forge a
 * heading or a bullet of the hub's. Check it with `.refine`, not `.transform`: a transform cannot be
 * written as JSON Schema, and the MCP bridge (M1b) offers these schemas to the model as tool inputs.
 */
const isSingleLine = (text: string): boolean => !CONTROL_OR_LINE_BREAK.test(text);
const SINGLE_LINE = 'expected one line, without line breaks or other control characters';

export const EvidenceSchema = z.strictObject({
  kind: z.enum(['command', 'artifact', 'review']),
  cmd: z.string().max(1000).optional(),
  expect: z.string().max(1000).optional(),
  path: z.string().max(500).optional(),
  rubric: z.string().max(2000).optional(),
});

export const AcceptanceCriterionSchema = z.strictObject({
  id: z.string().min(1).max(20).refine(isSingleLine, SINGLE_LINE),
  assertion: z.string().min(1).max(2000),
  evidence: EvidenceSchema.optional(),
});

export const TaskCheckSchema = z.strictObject({
  name: z.string().min(1).max(100).refine(isSingleLine, SINGLE_LINE),
  cmd: z.string().min(1).max(1000),
  timeoutS: z.number().int().positive().max(86_400).optional(),
});

const OwnedPathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine(isSingleLine, SINGLE_LINE)
  .refine(
    isSupportedPattern,
    'expected a repo-relative glob without a leading "/" or "!", a ".." segment, "\\" or "|" (write alternatives as {a,b})',
  )
  .refine(
    (path) => !isExclusiveResource(path) || EXCLUSIVE_RESOURCE.test(path),
    'an exclusive resource is "@" and a name of letters, digits, ".", "_" or "-", such as @game',
  );

/** Shown to the lead in its task tools; the web board sorts the same way. */
export const PRIORITY_HELP = '0 is the most urgent, 9 the least';

/** TaskContract.vendorHint: the scheduler prefers it after the ladder's vendor requirement (design 6.6). */
export const VendorHintSchema = VendorSchema.nullable().describe(
  'the vendor the scheduler should prefer for this task: claude or codex; null for no preference',
);

/** TaskContract.tier: a strong task runs on the runner's lead model, with a higher reasoning effort. */
export const TaskTierSchema = z
  .enum(['standard', 'strong'])
  .describe(
    'standard (the default) or strong: a strong task runs on the stronger model with more reasoning; mark tasks ' +
      'that need deep reasoning (architecture, hard algorithms, cross-cutting changes) strong',
  );

/** agflow's reasoning effort scale (types.ts Effort), lowest first. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly Effort[];
export const EffortSchema = z
  .enum(EFFORTS)
  .describe('reasoning effort: low, medium, high, xhigh or max (Codex runs max as xhigh)');

/** A vendor's full model id, as runner.json names models: a claude-... id is Claude's, any other Codex's. */
export const ModelIdSchema = z
  .string()
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, 'expected a model id such as claude-opus-5-5 or gpt-6.1-sol')
  .describe(
    'the model to run on: a claude-... id (claude-opus-5-5, claude-sonnet-5-5, ...) runs on Claude, any other id ' +
      '(gpt-6.1-sol, ...) on Codex',
  );

/** The largest secret value the hub keeps, in bytes of UTF-8. */
export const SECRET_MAX_BYTES = 64 * 1024;

/** The most secrets a project keeps: a start or resume carries them all, and the runner takes no more. */
export const SECRET_MAX_COUNT = 100;

/** Prefixes of the variables agflow, the vendors' CLIs, git and the shells set or read: no secret may take them. */
const RESERVED_SECRET_PREFIXES = [
  'AGFLOW_', 'CLAUDE_', 'CODEX_', 'ANTHROPIC_', 'OPENAI_', 'GIT_', 'GH_', 'GLAB_', 'GITLAB_', 'SSH_', 'DYLD_', 'LD_',
  'LC_', 'NODE_', 'NPM_', 'BUN_', 'PIP_', 'UV_', 'XDG_', 'BASH_',
];
const RESERVED_SECRET_NAMES = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TMPDIR', 'ZDOTDIR', 'PWD', 'OLDPWD', 'IFS', 'ENV',
  'BASH_ENV', 'PROMPT_COMMAND', 'SHELLOPTS', 'BASHOPTS', 'PS1', 'PS2', 'PS3', 'PS4', 'CDPATH', 'GOMODCACHE',
  'CARGO_HOME', 'DISABLE_AUTOUPDATER', 'HTTP_PROXY', 'HTTPS_PROXY',
  'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
]);

/** Whether agflow, a vendor's CLI, git or the shell uses the name, so a secret may not take it. */
export function isReservedSecretName(name: string): boolean {
  return RESERVED_SECRET_NAMES.has(name) || RESERVED_SECRET_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export const SecretNameSchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,63}$/, { error: 'expected a variable name such as DATS_TOKEN: A-Z, 0-9 and _', abort: true })
  .refine((name) => !isReservedSecretName(name), 'agflow, the vendors, git or the shell use this name; choose another');

/** PUT /api/project/secrets/:name: the value, and whether agents get it as a file whose path the variable holds. */
export const SecretInputSchema = z.strictObject({
  value: z
    .string()
    .min(1)
    .refine((value) => new TextEncoder().encode(value).length <= SECRET_MAX_BYTES, 'a secret holds at most 64 KB'),
  file: z.boolean().default(false),
});

// Each vendor's field takes only its own models (scheduling.ts modelVendor): a claude-... id runs on Claude, any other
// on Codex. A model in the other vendor's field would fail every start on that vendor.
const LevelModelsSchema = z.strictObject({
  claude: ModelIdSchema.refine((id) => id.startsWith('claude-'), 'a Claude model id starts with claude-').optional(),
  codex: ModelIdSchema.refine((id) => !id.startsWith('claude-'), 'a claude-... model runs on Claude, not Codex').optional(),
});

/** PUT /api/project/agent-levels: the whole setting, as people give it on the Goal page. */
export const AgentLevelsInputSchema = z.strictObject({
  models: z.strictObject({ worker: LevelModelsSchema, lead: LevelModelsSchema }),
  effort: z.strictObject({ worker: EffortSchema.nullable(), lead: EffortSchema.nullable() }),
});

export const TaskPlacementSchema = z
  .strictObject({
    runnerIds: z.array(z.string().regex(/^R-\d+$/)).min(1).max(100)
      .refine((ids) => new Set(ids).size === ids.length, 'runner ids must be unique')
      .optional()
      .describe('Hard runner allowlist. The task waits if none is available; no wrong-host attempts.'),
    vendor: VendorSchema.optional().describe('Required vendor, without fallback. Use vendorHint for a preference.'),
  })
  .nullable();

const contractFields = {
  placement: TaskPlacementSchema.optional(),
  title: z.string().min(1).max(200).refine(isSingleLine, SINGLE_LINE),
  kind: TaskKindSchema,
  objective: z.string().min(1).max(4000),
  why: z.string().max(2000),
  nonGoals: z.array(z.string().min(1).max(500)).max(20),
  acceptance: z.array(AcceptanceCriterionSchema).min(1).max(30),
  checks: z.array(TaskCheckSchema).max(20),
  ownedPaths: z.array(OwnedPathSchema).max(50),
  dependsOn: z.array(TaskIdSchema).max(50),
  priority: z.number().int().min(0).max(9).describe(PRIORITY_HELP),
  // Optional with no default, so a task created without one stores none.
  vendorHint: VendorHintSchema.optional(),
  // The same: a task without a tier is standard.
  tier: TaskTierSchema.optional(),
  model: ModelIdSchema.nullable()
    .optional()
    .describe(
      'the model its agents run, for a task that needs a stronger or cheaper one (quota is no concern for research ' +
        "and hard problems); binds the task to that model's vendor (claude-... ids to Claude, others to Codex); null " +
        "or absent: the project's default",
    ),
  effort: EffortSchema.nullable()
    .optional()
    .describe("its agents' reasoning effort: low, medium, high, xhigh or max; null or absent: the project's default"),
};

export const NewTaskSchema = z.strictObject({
  ...contractFields,
  kind: TaskKindSchema.default('code'),
  why: contractFields.why.default(''),
  nonGoals: contractFields.nonGoals.default([]),
  checks: contractFields.checks.default([]),
  ownedPaths: contractFields.ownedPaths.default([]),
  dependsOn: z.array(TaskRefSchema).max(50).default([]),
  priority: contractFields.priority.default(5),
});
export type NewTask = z.output<typeof NewTaskSchema>;
export type NewTaskInput = z.input<typeof NewTaskSchema>;

export const CreateTasksInputSchema = z.strictObject({ tasks: z.array(NewTaskSchema).min(1).max(20) });

export const TaskPatchSchema = z
  .strictObject(contractFields)
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, 'the patch is empty');
export type TaskPatch = z.output<typeof TaskPatchSchema>;

export const UpdateGoalInputSchema = z.strictObject({
  // A whole hackathon spec fits; agents read it with get_goal, and briefs show its start.
  text: z.string().min(1).max(200_000),
  baseVersion: z.number().int().min(0),
});
export const GoalNoteInputSchema = z.strictObject({ text: z.string().min(1).max(4000) });
export const GoalDiffQuerySchema = z.object({
  from: z.coerce.number().int().min(0),
  to: z.coerce.number().int().min(1),
});
export const PauseInputSchema = z.strictObject({ paused: z.boolean() });

export const TargetSchema = z
  .string()
  .regex(TARGET_PATTERN, 'expected lead, all, humans, agent:A-<n> or task:T-<n>');
export const SendMessageInputSchema = z.strictObject({
  to: TargetSchema,
  body: z.string().min(1).max(8000),
  taskId: TaskIdSchema.optional(),
  replyTo: z.number().int().positive().optional(),
  standingRule: z.boolean().optional(),
});
export const AckInputSchema = z.strictObject({ ids: z.array(z.number().int().positive()).min(1).max(200) });

export const ClaimInputSchema = z.strictObject({ branch: BranchSchema.optional() });
export const ProgressInputSchema = z.strictObject({ note: z.string().min(1).max(4000) });
export const SubmitInputSchema = z.strictObject({
  summary: z.string().min(1).max(8000),
  evidence: z.array(z.string().min(1).max(2000)).max(50).default([]),
  branch: BranchSchema.optional(),
  headSha: CommitShaSchema.optional(),
});
/** Retire active standing rules together, recording why they no longer apply. */
export const RetireRulesInputSchema = z.strictObject({
  ids: z.array(z.number().int().positive()).min(1).max(200),
  reason: z.string().trim().min(1).max(4000),
});

export const ReasonInputSchema = z.strictObject({ reason: z.string().min(1).max(4000) });
export const ImpossibleInputSchema = z.strictObject({ evidence: z.string().min(1).max(8000) });
export const HandoffInputSchema = z.strictObject({ note: z.string().min(1).max(16_000) });
export const FeedbackInputSchema = z.strictObject({ feedback: z.string().min(1).max(8000) });
export const NoteInputSchema = z.strictObject({ note: z.string().min(1).max(4000).optional() });
export const MarkMergedInputSchema = z.strictObject({ sha: CommitShaSchema.optional() });

export const SessionStartInputSchema = z.strictObject({
  vendor: VendorSchema,
  sessionId: z.string().min(1).max(200),
  role: RoleSchema.default('worker'),
  label: z.string().max(200).optional(),
});
export const HelloInputSchema = z.strictObject({ code: z.string().min(4).max(20) });
const liveSessionFields = {
  vendor: VendorSchema,
  sessionId: z.string().min(1).max(200),
};
export const LiveSessionQuerySchema = z.object(liveSessionFields);
export const StopCheckInputSchema = z.strictObject({
  ...liveSessionFields,
  stopHookActive: z.boolean().default(false),
});

export const CliLoginApproveInputSchema = z.strictObject({
  code: z.string().min(16).max(128),
  label: z.string().max(200).optional(),
});
