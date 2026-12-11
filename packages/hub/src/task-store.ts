// The task rows and the low-level moves every module shares, so attempts, the scheduler and runner events can move
// tasks without importing tasks.ts, which holds the operations of agents and people.
import {
  type BlockedKind,
  type Submission,
  type Task,
  type TaskContract,
  type TaskNote,
  type TaskStatus,
  assertTransition,
  isClosed,
  isDone,
  isExclusiveResource,
  pathsOverlap,
  sharedResource,
} from '@agflow/core';
import type { HubContext } from './context';
import type { Emit } from './events';
import { notFound } from './errors';
import { clip } from './text';

export interface TaskRow {
  id: string;
  seq: number;
  status: TaskStatus;
  contract: string;
  assignee: string | null;
  branch: string | null;
  goal_version: number;
  lease_expires_at: number | null;
  blocked_kind: BlockedKind | null;
  blocked_reason: string | null;
  submission: string | null;
  feedback: string | null;
  merged_sha: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  last_reminded_at: number | null;
  current_attempt: string | null;
  ladder_floor: number;
  work_ref: string | null;
  work_sha: string | null;
  branch_head: string | null;
  next_dispatch_at: number | null;
  dispatch_hold_until: number | null;
  /** Not a column: TASK_SELECT counts the task's attempts. */
  attempt_count: number;
  /** Not a column: 1 when the task holds an internet grant (task_fetch_grants). */
  fetch_granted: number;
}

/** What a task's reading needs of the hub: whether AGFLOW_AGENT_FETCH is on. */
type TaskReader = Pick<HubContext, 'config'>;

/** Selects task rows with their attempt count and whether they hold an internet grant; add WHERE and ORDER BY clauses. */
export const TASK_SELECT =
  'SELECT tasks.*, (SELECT COUNT(*) FROM attempts WHERE attempts.task_id = tasks.id) AS attempt_count,' +
  ' EXISTS (SELECT 1 FROM task_fetch_grants WHERE task_fetch_grants.task_id = tasks.id) AS fetch_granted FROM tasks';

/** Submissions recorded before M2 carry no attempt or submission id. */
type StoredSubmission = Omit<Submission, 'attemptId' | 'submissionId'> & Partial<Submission>;

/**
 * The task of a row. Its fetchGranted is false while AGFLOW_AGENT_FETCH is off, whatever the database holds: nothing
 * fetches then, so nothing reads as able to.
 */
export function rowToTask(ctx: TaskReader, row: TaskRow): Task {
  const contract = JSON.parse(row.contract) as TaskContract;
  return {
    ...contract,
    id: row.id,
    status: row.status,
    assignee: row.assignee,
    branch: row.branch,
    goalVersion: row.goal_version,
    leaseExpiresAt: row.lease_expires_at,
    blockedKind: row.blocked_kind,
    blockedReason: row.blocked_reason,
    submission: row.submission
      ? { attemptId: null, submissionId: null, ...(JSON.parse(row.submission) as StoredSubmission) }
      : null,
    feedback: row.feedback,
    mergedSha: row.merged_sha,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    currentAttempt: row.current_attempt,
    attemptCount: row.attempt_count,
    workRef: row.work_ref,
    workSha: row.work_sha,
    nextDispatchAt: row.next_dispatch_at,
    fetchGranted: ctx.config.agentFetch === true && row.fetch_granted === 1,
  };
}

export function findTask(ctx: HubContext, id: string): Task | null {
  const row = ctx.db.query(`${TASK_SELECT} WHERE id = $id`).get({ id }) as TaskRow | null;
  return row ? rowToTask(ctx, row) : null;
}

export function getTask(ctx: HubContext, id: string): Task {
  const task = findTask(ctx, id);
  if (!task) throw notFound(`task ${id}`);
  return task;
}

export interface TaskFilter {
  status?: TaskStatus[] | undefined;
  assignee?: string | undefined;
}

export function listTasks(ctx: HubContext, filter: TaskFilter = {}): Task[] {
  const rows = ctx.db.query(`${TASK_SELECT} ORDER BY seq`).all() as TaskRow[];
  return rows
    .map((row) => rowToTask(ctx, row))
    .filter(
      (task) =>
        (!filter.status || filter.status.includes(task.status)) && (!filter.assignee || task.assignee === filter.assignee),
    );
}

/** How many tasks the project has, in any status. */
export function countTasks(ctx: HubContext): number {
  return (ctx.db.query('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n;
}

export function listTaskNotes(ctx: HubContext, taskId: string): TaskNote[] {
  const rows = ctx.db.query('SELECT * FROM task_notes WHERE task_id = $taskId ORDER BY id').all({ taskId }) as {
    id: number;
    task_id: string;
    kind: TaskNote['kind'];
    body: string;
    author: string;
    created_at: number;
    attempt_id: string | null;
  }[];
  return rows.map((row) => ({
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    body: row.body,
    author: row.author,
    createdAt: row.created_at,
    attemptId: row.attempt_id,
  }));
}

/** Columns a write may change; undefined leaves a column as it is, null clears it. */
export interface TaskChanges {
  status?: TaskStatus;
  assignee?: string | null;
  branch?: string | null;
  leaseExpiresAt?: number | null;
  blockedKind?: BlockedKind | null;
  blockedReason?: string | null;
  submission?: Task['submission'];
  feedback?: string | null;
  mergedSha?: string | null;
  contract?: TaskContract;
  lastRemindedAt?: number | null;
  /** Changes only when a new attempt is created (design 6.4). */
  currentAttempt?: string | null;
  workRef?: string | null;
  workSha?: string | null;
  branchHead?: string | null;
  nextDispatchAt?: number | null;
  dispatchHoldUntil?: number | null;
  ladderFloor?: number;
}

const COLUMNS: Record<keyof TaskChanges, string> = {
  status: 'status',
  assignee: 'assignee',
  branch: 'branch',
  leaseExpiresAt: 'lease_expires_at',
  blockedKind: 'blocked_kind',
  blockedReason: 'blocked_reason',
  submission: 'submission',
  feedback: 'feedback',
  mergedSha: 'merged_sha',
  contract: 'contract',
  lastRemindedAt: 'last_reminded_at',
  currentAttempt: 'current_attempt',
  workRef: 'work_ref',
  workSha: 'work_sha',
  branchHead: 'branch_head',
  nextDispatchAt: 'next_dispatch_at',
  dispatchHoldUntil: 'dispatch_hold_until',
  ladderFloor: 'ladder_floor',
};

export function writeTask(ctx: HubContext, id: string, changes: TaskChanges): void {
  const sets = ['updated_at = $now'];
  const params: Record<string, string | number | null> = { id, now: ctx.now() };
  for (const [key, value] of Object.entries(changes) as [keyof TaskChanges, unknown][]) {
    if (value === undefined) continue;
    sets.push(`${COLUMNS[key]} = $${key}`);
    const isJson = key === 'contract' || key === 'submission';
    params[key] = isJson ? (value === null ? null : JSON.stringify(value)) : (value as string | number | null);
  }
  ctx.db.query(`UPDATE tasks SET ${sets.join(', ')} WHERE id = $id`).run(params);
}

/**
 * Ends the task's internet grant (design 5, Unattended options): the row goes, and task.fetch_revoked names who ended
 * it. False, and no event, when the task held none. It lives here because every way a grant ends needs it: a revoke
 * and a start with the setting off (agent-fetch.ts), and the close of its task (move, below).
 */
export function endFetchGrant(ctx: HubContext, emit: Emit, taskId: string, actor: string): boolean {
  const removed = ctx.db.query('DELETE FROM task_fetch_grants WHERE task_id = $taskId').run({ taskId });
  if (removed.changes === 0) return false;
  emit({ type: 'task.fetch_revoked', actor, subject: taskId, data: { taskId, by: actor } });
  return true;
}

export interface MoveOptions {
  changes?: Omit<TaskChanges, 'status'>;
  event?: string;
  data?: Record<string, unknown>;
}

/**
 * Moves a task to a new status, applies the changes and emits one event. A move that closes the task also ends its
 * internet grant, in the same transaction and as a revoke by the system: a grant is for work under way, so no closed
 * task holds one, and a task that opens again (a merge that failed) starts without. Every status change goes through
 * here, so every way of closing does. A move between open statuses leaves the grant: it is the task's, not an
 * attempt's, and the task's next attempt fetches on it.
 */
export function move(
  ctx: HubContext,
  emit: Emit,
  task: Task,
  to: TaskStatus,
  actor: string,
  options: MoveOptions = {},
): Task {
  assertTransition(task.status, to);
  writeTask(ctx, task.id, { ...options.changes, status: to });
  emit({ type: options.event ?? `task.${to}`, actor, subject: task.id, data: { from: task.status, ...options.data } });
  if (isClosed(to)) endFetchGrant(ctx, emit, task.id, 'system');
  return getTask(ctx, task.id);
}

/**
 * SQL that holds for a task whose current attempt is open on a runner: its runner lease stands in for the task's M1
 * lease, which stays NULL (design 6.4). Once that attempt has ended, M1's lease rules apply again, as they do for
 * openRunnerAttempt.
 */
export const RUNNER_HELD_SQL =
  'EXISTS (SELECT 1 FROM attempts WHERE attempts.id = tasks.current_attempt AND attempts.runner_id IS NOT NULL' +
  " AND attempts.status != 'ended')";

export function setAgentTask(ctx: HubContext, agentId: string, taskId: string | null): void {
  ctx.db.query('UPDATE agents SET current_task = $taskId WHERE id = $agentId').run({ taskId, agentId });
}

/** attemptId: the attempt a handoff, restatement or late-work note belongs to. */
export function addNote(
  ctx: HubContext,
  taskId: string,
  kind: TaskNote['kind'],
  body: string,
  author: string,
  attemptId: string | null = null,
): void {
  ctx.db
    .query(
      `INSERT INTO task_notes (task_id, kind, body, author, created_at, attempt_id)
       VALUES ($taskId, $kind, $body, $author, $now, $attemptId)`,
    )
    .run({ taskId, kind, body, author, now: ctx.now(), attemptId });
}

/**
 * The dependencies not done yet: accepted counts, unless the hub waits for the merge (dependenciesNeedMerge, or
 * autoMerge, which merges accepted work itself).
 */
export function unmetDependencies(ctx: HubContext, dependsOn: string[]): string[] {
  const needMerge = ctx.config.dependenciesNeedMerge || ctx.config.autoMerge;
  const done = needMerge ? (status: TaskStatus) => status === 'merged' : isDone;
  return dependsOn.filter((id) => {
    const dependency = findTask(ctx, id);
    return !dependency || !done(dependency.status);
  });
}

export const waitingReason = (ids: string[]) => `waiting on ${ids.join(', ')}`;

/**
 * Why a task is blocked on its dependencies. A cancelled or failed dependency will never be done, so instead of
 * naming it among the tasks it waits on, the reason asks for a decision.
 */
export function dependencyReason(ctx: HubContext, waiting: string[]): string {
  const ended = (status: TaskStatus) => waiting.filter((id) => findTask(ctx, id)?.status === status);
  const cancelled = ended('cancelled');
  const failed = ended('failed');
  if (cancelled.length === 0 && failed.length === 0) return waitingReason(waiting);
  const why = [
    ...(cancelled.length > 0 ? [`${cancelled.join(', ')} ${cancelled.length === 1 ? 'was' : 'were'} cancelled`] : []),
    ...(failed.length > 0 ? [`${failed.join(', ')} failed`] : []),
  ];
  return `${why.join(' and ')}; amend or cancel this task`;
}

/**
 * The open tasks that depend on a task that will never be done, cancelled or failed: each one blocked on its
 * dependencies gets its reason again (dependencyReason), and the lines that ask the lead to decide on them are
 * returned, none when nothing depends on it.
 */
export function strandedDependents(ctx: HubContext, id: string): string[] {
  const dependents = listTasks(ctx).filter((other) => !isClosed(other.status) && other.dependsOn.includes(id));
  for (const dependent of dependents) {
    if (dependent.status !== 'blocked' || dependent.blockedKind !== 'deps') continue;
    writeTask(ctx, dependent.id, { blockedReason: dependencyReason(ctx, unmetDependencies(ctx, dependent.dependsOn)) });
  }
  if (dependents.length === 0) return [];
  return [
    `${dependents.length === 1 ? 'This open task depends' : 'These open tasks depend'} on it:`,
    ...dependents.map((dependent) => `- ${dependent.id} ("${clip(dependent.title, 80)}") [${dependent.status}]`),
    'Decide for each: amend its dependencies with update_task, or cancel it with cancel_task.',
  ];
}

// ---------------------------------------------------------------------------
// Path holders (design 6.6)
// ---------------------------------------------------------------------------

/**
 * Decision 8, owned paths: a task cannot be claimed, sent back to its author or given more paths while
 * it is held, if another task whose owned paths overlap it holds them. Held work and work waiting for review
 * hold their paths, because a second branch on the same paths would conflict with it. So does work a person
 * took over or stopped and held, and work whose branch moved outside agflow: each comes back to the same
 * branch. With auto merge, accepted work holds its paths until it is in main, since a merge conflict sends it back
 * to its author. The overlap test is conservative: it may block a pair that a full glob engine would allow, never
 * the reverse.
 */
const HOLDING_STATUSES: readonly TaskStatus[] = ['claimed', 'working', 'submitted', 'checking', 'reviewing'];
const MERGE_HOLDING_STATUSES: readonly TaskStatus[] = ['accepted', 'merging'];
const HOLDING_BLOCKS: readonly BlockedKind[] = ['takeover', 'paused', 'branch_moved'];

export function isPathHolder(task: Pick<Task, 'status' | 'blockedKind'>, autoMerge = false): boolean {
  if (HOLDING_STATUSES.includes(task.status)) return true;
  if (autoMerge && MERGE_HOLDING_STATUSES.includes(task.status)) return true;
  return task.status === 'blocked' && task.blockedKind !== null && HOLDING_BLOCKS.includes(task.blockedKind);
}

// A task's exclusive resources (@game) are held only while its agent may use them: while it works, or a person took it
// over or stopped it. Work that waits for review or a merge plays no game and changes no service.
const RESOURCE_HOLDING_STATUSES: readonly TaskStatus[] = ['claimed', 'working'];
const RESOURCE_HOLDING_BLOCKS: readonly BlockedKind[] = ['takeover', 'paused'];

/**
 * The owned paths a task holds (isPathHolder): all of them while its agent may use its exclusive resources, its files
 * alone while its work waits for review or a merge, none when it holds no paths.
 */
export function heldPaths(task: Pick<Task, 'status' | 'blockedKind' | 'ownedPaths'>, autoMerge = false): string[] {
  if (!isPathHolder(task, autoMerge)) return [];
  const usesResources =
    RESOURCE_HOLDING_STATUSES.includes(task.status) ||
    (task.status === 'blocked' && task.blockedKind !== null && RESOURCE_HOLDING_BLOCKS.includes(task.blockedKind));
  return usesResources ? task.ownedPaths : task.ownedPaths.filter((path) => !isExclusiveResource(path));
}

/**
 * The tasks that hold paths now, each with the paths it holds: heldPaths, and a cancelled task's exclusive resources
 * while the runner attempt it stopped still runs (cancelTask), since its agent may play or change a service until then.
 */
function holdings(ctx: HubContext): { task: Task; paths: string[] }[] {
  const autoMerge = ctx.config.autoMerge === true;
  const stopping = new Set(
    (ctx.db.query(`SELECT id FROM tasks WHERE status = 'cancelled' AND ${RUNNER_HELD_SQL}`).all() as { id: string }[])
      .map((row) => row.id),
  );
  return listTasks(ctx, { status: [...HOLDING_STATUSES, ...MERGE_HOLDING_STATUSES, 'blocked', 'cancelled'] })
    .map((task) => ({
      task,
      paths: task.status !== 'cancelled' ? heldPaths(task, autoMerge)
        : stopping.has(task.id) ? task.ownedPaths.filter(isExclusiveResource) : [],
    }))
    .filter((holding) => holding.paths.length > 0);
}

/** Another task that holds paths (holdings) overlapping the given task's, or null. */
export function overlappingPathHolder(ctx: HubContext, task: Pick<Task, 'id' | 'ownedPaths'>): Task | null {
  if (task.ownedPaths.length === 0) return null;
  return holdings(ctx).find((held) => held.task.id !== task.id && pathsOverlap(task.ownedPaths, held.paths))?.task ?? null;
}

/** The tasks that hold paths now, each with the paths it holds (holdings). */
export function pathHolders(ctx: HubContext): Pick<Task, 'id' | 'ownedPaths'>[] {
  return holdings(ctx).map(({ task, paths }) => ({ id: task.id, ownedPaths: paths }));
}

/**
 * Another task that holds (heldPaths) an exclusive resource (an "@" entry) the given task names too, with the
 * resource; or null. Unlike overlapping files, which dispatch only puts last, a shared resource always waits.
 */
export function resourceHolder(
  ctx: HubContext,
  task: Pick<Task, 'id' | 'ownedPaths'>,
): { holder: Pick<Task, 'id' | 'ownedPaths'>; resource: string } | null {
  for (const holder of pathHolders(ctx)) {
    const resource = holder.id === task.id ? null : sharedResource(task.ownedPaths, holder.ownedPaths);
    if (resource !== null) return { holder, resource };
  }
  return null;
}
