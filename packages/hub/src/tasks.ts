import {
  type Agent,
  type Attempt,
  BRIDGE_VERSION,
  MergeTaskResultSchema,
  type NewTask,
  type Submission,
  type Task,
  type TaskContract,
  type TaskDetail,
  type TaskPatch,
  type TaskStatus,
  PROTECTED_CLASSES,
  isClosed,
  modelVendor,
  isHeld,
  isTaskBranch,
  quoteLines,
  restoreSet,
} from '@agflow/core';
import { statusFor } from './agents';
import { findAttempt, listAttempts, openAttemptOf } from './attempt-store';
import {
  endAttempt,
  endLiveAttempt,
  holdLiveAttempt,
  openLiveAttempt,
  openRunnerAttempt,
  refenceLiveAttempt,
  rejectRunnerAttempt,
  requestStop,
  startLiveAttempt,
} from './attempts';
import { resolveAgentToken } from './auth';
import { type CommandResult, type CommandRow, RESULT_HANDLERS, enqueueCommand } from './commands';
import { type HubContext, afterCommit, tx } from './context';
import { nextId } from './db';
import { type Emit, listEvents } from './events';
import { HubError, badRequest, conflict, forbidden } from './errors';
import { currentGoalVersion } from './goal';
import { getHubState, updateHubState } from './hub-state';
import { parkReason, queueMainCheck, waitsForMain } from './main-check';
import { MERGE_RETRY_MAX_MS, MERGE_RETRY_MS, failedMerges, mergeableHead, queueMerges } from './merges';
import { insertMessage, listMessages } from './messages';
import { getProject } from './project';
import { reviewCannotFinish, reviewTarget } from './review';
import { listSubmissions } from './submission-store';
import {
  RUNNER_HELD_SQL,
  TASK_SELECT,
  type TaskRow,
  addNote,
  dependencyReason,
  findTask,
  getTask,
  listTaskNotes,
  move,
  overlappingPathHolder,
  rowToTask,
  setAgentTask,
  strandedDependents,
  unmetDependencies,
  waitingReason,
  writeTask,
} from './task-store';
import { refreshLeadSubmission, submissionReviewInstruction } from './lead-review';
import { clip } from './text';

// The reads moved to task-store.ts; callers of this module keep importing them from here.
export { type TaskFilter, type TaskRow, findTask, getTask, listTaskNotes, listTasks, rowToTask } from './task-store';

function contractOf(task: Task): TaskContract {
  return {
    title: task.title,
    kind: task.kind,
    objective: task.objective,
    why: task.why,
    nonGoals: task.nonGoals,
    acceptance: task.acceptance,
    checks: task.checks,
    ownedPaths: task.ownedPaths,
    dependsOn: task.dependsOn,
    priority: task.priority,
    // Undefined for a task that never had one; JSON leaves it out of the stored contract.
    vendorHint: task.vendorHint,
    placement: task.placement,
    tier: task.tier,
    model: task.model,
    effort: task.effort,
  };
}

/** A task's model binds it to its vendor, which must be the one its placement requires, if any. */
function checkModelVendor(contract: TaskContract, label: string): void {
  const required = contract.placement?.vendor;
  if (contract.model && required && modelVendor(contract.model) !== required) {
    throw badRequest(`${label}: the model ${contract.model} runs on ${modelVendor(contract.model)}, not ${required}`);
  }
}

export function getTaskDetail(ctx: HubContext, id: string): TaskDetail {
  const task = getTask(ctx, id);
  return {
    task,
    notes: listTaskNotes(ctx, id),
    // The newest 500, oldest first: a long task drops its oldest history, never its latest changes.
    events: listEvents(ctx.db, { subject: id, latest: true, limit: 500 }).reverse(),
    messages: listMessages(ctx, { taskId: id }),
    attempts: listAttempts(ctx, { task: id }),
    submissions: listSubmissions(ctx, id),
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * What an agent wrote, inside a notice that the hub sends. Messages from "system" are the hub's own
 * words, so the agent's text is set apart: named on a line of its own, then quoted line by line.
 */
const wrote = (agentId: string, text: string): string => `${agentId} wrote:\n${quoteLines(text)}`;

/** True when following dependsOn links from `from` reaches `target`. */
function reaches(ctx: HubContext, from: string, target: string, seen = new Set<string>()): boolean {
  if (from === target) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  const task = findTask(ctx, from);
  return task !== null && task.dependsOn.some((next) => reaches(ctx, next, target, seen));
}

const HOUR = 60 * 60_000;

/**
 * Why creating count more tasks would pass a safety limit, or null; the system asks before it creates a task of its
 * own. The hourly limit counts the tasks agents and people created: the system's own (reviews, demo checks, fixes of
 * main) do not use up the lead's budget. With hourly false only the open-task limit holds: a review asks so, since one
 * the hourly limit refused would be skipped for good, while a demo check or a fix of main waits for the next tick.
 */
export function creationGuard(ctx: HubContext, count: number, hourly = true): string | null {
  const open = (
    ctx.db
      .query("SELECT COUNT(*) AS n FROM tasks WHERE status NOT IN ('accepted', 'merging', 'merged', 'cancelled', 'failed')")
      .get() as { n: number }
  ).n;
  if (open + count > ctx.config.maxOpenTasks) {
    return `creating ${count} more task(s) would exceed the limit of ${ctx.config.maxOpenTasks} open tasks`;
  }
  if (!hourly) return null;
  const recent = (
    ctx.db
      .query("SELECT COUNT(*) AS n FROM tasks WHERE created_at > $since AND created_by != 'system'")
      .get({ since: ctx.now() - HOUR }) as { n: number }
  ).n;
  if (recent + count > ctx.config.maxTasksPerHour) {
    return `creating ${count} more task(s) would exceed the limit of ${ctx.config.maxTasksPerHour} new tasks per hour`;
  }
  return null;
}

function tripGuard(ctx: HubContext, reason: string, actor: string): never {
  tx(ctx, (emit) => {
    const alreadyTold =
      ctx.db.query("SELECT 1 FROM events WHERE type = 'guard.tripped' AND ts > $since").get({ since: ctx.now() - HOUR }) !==
      null;
    emit({ type: 'guard.tripped', actor, data: { reason } });
    if (!alreadyTold) {
      insertMessage(ctx, emit, {
        from: 'system',
        to: 'humans',
        body: `A safety limit stopped ${actor}: ${reason}. Check the plan. If this is expected, raise the limit in the hub configuration.`,
      });
    }
  });
  throw conflict(reason);
}

/** The agent calls that change the plan, as the churn budget counts them (design 6.15). */
export type PlanChangeCall = 'create_tasks' | 'update_task' | 'cancel_task';

/**
 * The churn budget (design 6.15, X-39), in the transaction of an agent's plan change: the call counts once, however
 * many tasks it touches, as guard.plan_change; people's calls do not count. The call that brings the sliding hour to
 * maxPlanChangesPerHour pauses worker dispatch (churnPaused) until enough counted calls leave the hour to go below the
 * budget: when the oldest one does, for the call that reaches it. A later call while paused can move the end of the
 * pause; people are told only when a pause starts. The M1 creation limits stay as they are.
 */
export function countPlanChange(
  ctx: HubContext,
  emit: Emit,
  actor: string,
  call: PlanChangeCall,
  taskIds: readonly string[],
): void {
  if (!actor.startsWith('agent:')) return;
  const agentId = actor.slice('agent:'.length);
  const now = ctx.now();
  const earlier = ctx.db
    .query("SELECT ts FROM events WHERE type = 'guard.plan_change' AND ts > $since ORDER BY ts, id")
    .all({ since: now - HOUR }) as { ts: number }[];
  const times = [...earlier.map((row) => row.ts), now];
  const count = times.length;
  emit({ type: 'guard.plan_change', actor, data: { agentId, call, taskIds: [...taskIds], count } });
  const budget = ctx.config.maxPlanChangesPerHour;
  if (count < budget) return;
  // Below the budget again once the call `budget` places from the newest leaves the hour.
  const until = (times[count - budget] as number) + HOUR;
  const pausedUntil = getHubState(ctx).dispatchPausedUntil;
  const starts = pausedUntil === null || pausedUntil <= now;
  if (!starts && pausedUntil >= until) return;
  updateHubState(ctx, { dispatchPausedUntil: until });
  emit({ type: 'guard.dispatch_paused', actor, data: { agentId, until, count } });
  if (!starts) return;
  insertMessage(ctx, emit, {
    from: 'system',
    to: 'humans',
    body:
      `The churn guard paused worker dispatch until ${new Date(until).toISOString()}: agents changed the plan ` +
      `${count} times within an hour, and the budget is ${budget} (the last call was ${agentId}'s ${call}). Running ` +
      'agents and the lead go on. Check the plan; if this is expected, raise AGFLOW_MAX_PLAN_CHANGES_PER_HOUR.',
  });
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export function createTasks(ctx: HubContext, inputs: NewTask[], actor: string): Task[] {
  // The system asked creationGuard already, with the limits it keeps.
  const refusal = creationGuard(ctx, inputs.length, actor !== 'system');
  if (refusal) tripGuard(ctx, refusal, actor);
  return tx(ctx, (emit) => {
    const goalVersion = currentGoalVersion(ctx);
    const created: Task[] = [];
    inputs.forEach((input, index) => {
      const dependsOn = input.dependsOn.map((ref) => {
        if (!ref.startsWith('#')) {
          if (!findTask(ctx, ref)) throw badRequest(`task ${index + 1} depends on unknown task ${ref}`);
          return ref;
        }
        const position = Number(ref.slice(1));
        const earlier = created[position - 1];
        if (position < 1 || position > index || !earlier) {
          throw badRequest(`task ${index + 1}: ${ref} must refer to an earlier task in the same batch`);
        }
        return earlier.id;
      });
      const contract: TaskContract = {
        title: input.title,
        kind: input.kind,
        objective: input.objective,
        why: input.why,
        nonGoals: input.nonGoals,
        acceptance: input.acceptance,
        checks: input.checks,
        ownedPaths: input.ownedPaths,
        dependsOn,
        priority: input.priority,
        vendorHint: input.vendorHint,
        placement: input.placement,
        tier: input.tier,
        model: input.model,
        effort: input.effort,
      };
      checkModelVendor(contract, `task ${index + 1}`);
      const seq = nextId(ctx.db, 'task');
      const id = `T-${seq}`;
      const waiting = unmetDependencies(ctx, dependsOn);
      const status: TaskStatus = waiting.length > 0 ? 'blocked' : 'ready';
      const now = ctx.now();
      ctx.db
        .query(
          `INSERT INTO tasks (id, seq, status, contract, assignee, branch, goal_version, lease_expires_at, blocked_kind,
             blocked_reason, submission, feedback, merged_sha, created_by, created_at, updated_at, last_reminded_at)
           VALUES ($id, $seq, $status, $contract, NULL, NULL, $goalVersion, NULL, $blockedKind,
             $blockedReason, NULL, NULL, NULL, $actor, $now, $now, NULL)`,
        )
        .run({
          id,
          seq,
          status,
          contract: JSON.stringify(contract),
          goalVersion,
          blockedKind: waiting.length > 0 ? 'deps' : null,
          blockedReason: waiting.length > 0 ? dependencyReason(ctx, waiting) : null,
          actor,
          now,
        });
      emit({ type: 'task.created', actor, subject: id, data: { title: contract.title, status } });
      created.push(getTask(ctx, id));
    });
    countPlanChange(ctx, emit, actor, 'create_tasks', created.map((task) => task.id));
    return created;
  });
}

export function updateTask(ctx: HubContext, id: string, patch: TaskPatch, actor: string): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    if (isClosed(task.status)) throw conflict(`${id} is ${task.status} and can no longer change`);
    for (const dependency of patch.dependsOn ?? []) {
      if (!findTask(ctx, dependency)) throw badRequest(`unknown task ${dependency}`);
      if (reaches(ctx, dependency, id)) throw badRequest(`depending on ${dependency} would create a dependency cycle`);
    }
    if (
      patch.placement !== undefined &&
      JSON.stringify(patch.placement) !== JSON.stringify(task.placement) &&
      openRunnerAttempt(ctx, task)
    ) {
      throw conflict('placement cannot change while a runner attempt is open; stop it and wait for cleanup first');
    }
    const contract: TaskContract = { ...contractOf(task), ...patch };
    checkModelVendor(contract, id);
    // A person's task exempts the people-only paths its owned paths include (design 7.3), so giving it more of them
    // is a person's decision: an agent, even the lead, would widen what runner agents may change.
    if (actor.startsWith('agent:')) {
      const after = restoreSet({ ...task, ownedPaths: contract.ownedPaths, kind: contract.kind });
      const widened = restoreSet(task).some(
        (pattern) => PROTECTED_CLASSES.people_only.includes(pattern) && !after.includes(pattern),
      );
      if (widened) throw forbidden('only a person can give a task people-only paths');
    }
    if (isHeld(task.status)) {
      // Decision 8 also covers paths a held task gains. Only the added ones are checked, so an overlap
      // that is already there does not block an unrelated change.
      const added = contract.ownedPaths.filter((path) => !task.ownedPaths.includes(path));
      const clash = overlappingPathHolder(ctx, { ...task, ownedPaths: added });
      if (clash) throw conflict(`${id} would own paths that overlap ${holding(clash)}`);
    }
    writeTask(ctx, id, { contract });
    emit({ type: 'task.updated', actor, subject: id, data: { fields: Object.keys(patch) } });
    countPlanChange(ctx, emit, actor, 'update_task', [id]);
    const fresh = getTask(ctx, id);
    const dependencyBlocked = fresh.status === 'blocked' && fresh.blockedKind === 'deps';
    if (patch.dependsOn && (fresh.status === 'ready' || dependencyBlocked)) {
      const waiting = unmetDependencies(ctx, fresh.dependsOn);
      if (waiting.length > 0 && fresh.status === 'ready') {
        move(ctx, emit, fresh, 'blocked', 'system', {
          changes: { blockedKind: 'deps', blockedReason: dependencyReason(ctx, waiting) },
        });
      } else if (waiting.length === 0 && dependencyBlocked) {
        move(ctx, emit, fresh, 'ready', 'system', { changes: { blockedKind: null, blockedReason: null } });
      } else if (waiting.length > 0) {
        writeTask(ctx, id, { blockedReason: dependencyReason(ctx, waiting) });
      }
    }
    // The vendor hint steers only the scheduler's next placement, and the tier, model and effort the next attempt's
    // agent, so the holder has nothing to follow there.
    const unfollowed: (keyof TaskContract)[] = ['vendorHint', 'tier', 'model', 'effort'];
    const changed = (Object.keys(patch) as (keyof TaskContract)[]).filter(
      (field) => !unfollowed.includes(field) && JSON.stringify(contract[field]) !== JSON.stringify(task[field]),
    );
    if (isHeld(task.status) && task.assignee && changed.length > 0) {
      insertMessage(ctx, emit, {
        from: 'system',
        to: `agent:${task.assignee}`,
        taskId: id,
        body: `${actor} amended ${id}, which you hold. Changed: ${changed.join(', ')}.\nCall get_task to read the new contract and follow it from now on.`,
      });
    }
    return getTask(ctx, id);
  });
}

/**
 * The clone of a taken-over task's ended attempt waited for a hand-back that can no longer come once the task is
 * cancelled: it is cleaned up now (design 6.12). The runner keeps any unpushed work in it as late work first.
 */
function cleanUpTakenOver(ctx: HubContext, task: Task): void {
  const taken = task.currentAttempt === null ? null : findAttempt(ctx, task.currentAttempt);
  if (taken?.status !== 'ended' || !taken.takeover || taken.runnerId === null) return;
  enqueueCommand(ctx, taken.runnerId, { kind: 'cleanup_attempt', attemptId: taken.id });
}

/**
 * Cancels the task from whatever status M1 allows (X-34). A runner attempt that holds it gets the cancel row's stop
 * instead of M1's message (design 6.4): it keeps its holder fields until it ends, on its exit, or at once when it has no
 * process, as the holding attempt of a submitted task.
 */
export function cancelTask(ctx: HubContext, id: string, reason: string, actor: string): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    const attempt = openRunnerAttempt(ctx, task);
    const holder = !attempt && isHeld(task.status) ? task.assignee : null;
    move(ctx, emit, task, 'cancelled', actor, {
      changes: attempt
        ? { blockedKind: null, blockedReason: null }
        : { assignee: null, leaseExpiresAt: null, blockedKind: null, blockedReason: null },
      data: attempt ? { reason, attemptId: attempt.id } : { reason },
    });
    if (attempt) requestStop(ctx, { attemptId: attempt.id, cause: 'cancel', reason, by: actor });
    else endLiveAttempt(ctx, task, 'cancel', actor);
    if (!attempt && task.status === 'blocked' && task.blockedKind === 'takeover') cleanUpTakenOver(ctx, task);
    countPlanChange(ctx, emit, actor, 'cancel_task', [id]);
    if (holder) {
      setAgentTask(ctx, holder, null);
      insertMessage(ctx, emit, {
        from: actor,
        to: `agent:${holder}`,
        taskId: id,
        body: `Task ${id} was cancelled: ${reason}\nStop working on it. Commit and push anything worth keeping to ${task.branch ?? 'its branch'}.`,
      });
    }
    // A cancelled task is never done, so the open tasks that depend on it need the lead's decision.
    const stranded = strandedDependents(ctx, id);
    if (stranded.length > 0) {
      const cancelled = `${id} ("${clip(task.title, 120)}") was cancelled by ${actor}.`;
      insertMessage(ctx, emit, {
        from: 'system',
        to: 'lead',
        taskId: id,
        body: [cancelled, wrote(actor, clip(reason, 500)), ...stranded].join('\n'),
      });
    }
    return getTask(ctx, id);
  });
}

// ---------------------------------------------------------------------------
// Working on tasks
// ---------------------------------------------------------------------------

function heldTaskOf(ctx: HubContext, agentId: string): Task | null {
  const row = ctx.db
    .query(`${TASK_SELECT} WHERE assignee = $agentId AND status IN ('claimed', 'working') LIMIT 1`)
    .get({ agentId }) as TaskRow | null;
  return row ? rowToTask(ctx, row) : null;
}

/** Names the task that holds overlapping paths, for a refusal. */
function holding(task: Task): string {
  if (isHeld(task.status)) return `${task.id}, which ${task.assignee} is working on`;
  if (task.blockedKind === 'takeover') return `${task.id}, which a person has taken over`;
  if (task.blockedKind === 'paused') return `${task.id}, which a person stopped and holds`;
  if (task.blockedKind === 'branch_moved') return `${task.id}, whose branch moved outside agflow`;
  return `${task.id}, which is waiting for review`;
}

/**
 * What the holder test asks of a runner agent (design 6.5): 'attempt', only that its attempt is the task's current
 * one and open, at its current fence, in any task status (progress, handoff); 'claim', also that the task is claimed
 * or working and no stop is recorded (submit, block, impossible, release). Live agents keep M1's test for both: they
 * are the assignee of a claimed or working task.
 */
export type HolderTest = 'attempt' | 'claim';

/**
 * The holder test, run inside the action's transaction. A route passes the agent token the request came with: the
 * auth middleware resolved it before the body arrived, and a re-fence or revocation can land in between, so the
 * token is resolved again here and its attempt is the one tested (401 attempt_ended or attempt_refenced otherwise).
 * Without a token, the hub's own callers vouch for the runner agent's current attempt. Returns the holder's attempt,
 * whose id the notes the agent writes carry (X-22): the runner attempt it tested, or a live agent's open attempt; null
 * for a live claim made before M2, which has none.
 */
export function requireHolder(
  ctx: HubContext,
  task: Task,
  agent: Agent,
  test: HolderTest,
  token: string | null = null,
): Attempt | null {
  if (agent.origin !== 'runner') {
    if (task.assignee !== agent.id || !isHeld(task.status)) throw forbidden(`you do not hold ${task.id}`);
    const live = openLiveAttempt(ctx, task);
    return live?.agentId === agent.id ? live : null;
  }
  const grant = token === null ? null : resolveAgentToken(ctx, token);
  if (grant && grant.agent.id !== agent.id) throw forbidden(`you do not hold ${task.id}`);
  const attempt = grant ? grant.attempt : agent.attemptId ? findAttempt(ctx, agent.attemptId) : null;
  if (!attempt || attempt.status === 'ended' || task.currentAttempt !== attempt.id) {
    throw forbidden(`you do not hold ${task.id}`);
  }
  if (test === 'attempt') return attempt;
  if (!isHeld(task.status)) throw conflict(`${task.id} is ${task.status}; write a handoff note if you have not, and stop`);
  if (attempt.stopRequested) {
    throw conflict(`your attempt on ${task.id} is being stopped; write a handoff note if you have not, and stop`);
  }
  return attempt;
}

/**
 * Whether a live claim of the task needs a bridge of BRIDGE_VERSION (design 10): an older bridge starts only from the
 * task's own branch, when it is a task branch, or from main, so any other position (a WIP, late-work or take-over ref,
 * under refs/heads/ too, or a branch a ref hand-back named) would be dropped and the task started again from main.
 */
const needsNewBridge = (task: Pick<Task, 'id' | 'branch' | 'workRef'>): boolean =>
  task.workRef !== null && !(isTaskBranch(task.id, task.branch) && task.workRef === `refs/heads/${task.branch}`);

/**
 * A live claim (design 6.4, 10). The answer's task names its work position (workRef, workSha), where the bridge
 * starts the task branch; bridge is the version the request's BRIDGE_HEADER declares, null without one.
 */
export function claimTask(
  ctx: HubContext,
  id: string,
  agent: Agent,
  branch?: string,
  bridge: number | null = null,
): Task {
  const outcome = tx(ctx, (emit): { claimed: Task } | { waiting: string[] } => {
    if (getProject(ctx).paused) throw conflict('the project is paused, so no new work can start');
    const held = heldTaskOf(ctx, agent.id);
    if (held) throw conflict(`you already hold ${held.id}; submit, release or hand it off first`);
    const task = getTask(ctx, id);
    if (task.status !== 'ready') throw conflict(`${id} is ${task.status}, not ready`);
    // A review's verdict is taken from a runner agent's submit only (review.ts).
    if (reviewTarget(ctx, id)) throw conflict(`${id} is a review, which only runner agents take`);
    // An unblocked task is ready while its last attempt still stops; its successor starts from that one's final WIP.
    if (openAttemptOf(ctx, id)) throw conflict('the previous attempt is still stopping');
    if (needsNewBridge(task) && (bridge === null || bridge < BRIDGE_VERSION)) {
      throw new HubError(
        409,
        'bridge_outdated',
        `${id} continues from ${task.workRef}, which this agflow bridge cannot start from; update agflow and ` +
          'restart the chat, then claim it again',
      );
    }
    // A dependency added while the task was held does not stop it from coming back to the pool ready.
    // So the claim checks again, and moves the task to blocked, where the board shows it waiting.
    const waiting = unmetDependencies(ctx, task.dependsOn);
    if (waiting.length > 0) {
      move(ctx, emit, task, 'blocked', 'system', {
        changes: { blockedKind: 'deps', blockedReason: dependencyReason(ctx, waiting) },
      });
      return { waiting };
    }
    const clash = overlappingPathHolder(ctx, task);
    if (clash) throw conflict(`${id} owns paths that overlap ${holding(clash)}`);
    const claimed = move(ctx, emit, task, 'claimed', `agent:${agent.id}`, {
      changes: { assignee: agent.id, branch: branch ?? task.branch, leaseExpiresAt: ctx.now() + ctx.config.leaseMs },
    });
    setAgentTask(ctx, agent.id, id);
    startLiveAttempt(ctx, emit, claimed, agent);
    return { claimed: getTask(ctx, id) };
  });
  // Refused after the transaction, so that the move to blocked is kept.
  if ('waiting' in outcome) throw conflict(`${id} cannot be claimed: it is ${waitingReason(outcome.waiting)}`);
  return outcome.claimed;
}

export function resumeClaim(ctx: HubContext, id: string, agent: Agent): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    if (openRunnerAttempt(ctx, task)) throw conflict('held by a runner agent; take it over in the browser');
    if (!isHeld(task.status) || !task.assignee) throw conflict(`${id} is not held by anyone`);
    if (task.assignee === agent.id) return task;
    const previous = ctx.db.query('SELECT login FROM agents WHERE id = $id').get({ id: task.assignee }) as {
      login: string;
    } | null;
    if (!previous || previous.login !== agent.user) throw forbidden(`${id} is held by someone else's agent`);
    const held = heldTaskOf(ctx, agent.id);
    if (held) throw conflict(`you already hold ${held.id}`);
    writeTask(ctx, id, { assignee: agent.id, leaseExpiresAt: ctx.now() + ctx.config.leaseMs });
    setAgentTask(ctx, task.assignee, null);
    setAgentTask(ctx, agent.id, id);
    // The old chat's attempt gives way to the new chat's (design 6.4).
    endLiveAttempt(ctx, task, 'superseded', `agent:${agent.id}`);
    startLiveAttempt(ctx, emit, getTask(ctx, id), agent);
    emit({
      type: 'task.claim_transferred',
      actor: `agent:${agent.id}`,
      subject: id,
      data: { from: task.assignee, to: agent.id },
    });
    return getTask(ctx, id);
  });
}

export function reportProgress(ctx: HubContext, id: string, agent: Agent, note: string, token: string | null = null): Task {
  return tx(ctx, (emit) => {
    let task = getTask(ctx, id);
    const attempt = requireHolder(ctx, task, agent, 'attempt', token);
    addNote(ctx, id, 'progress', note, `agent:${agent.id}`, attempt?.id ?? null);
    if (task.status === 'claimed') task = move(ctx, emit, task, 'working', `agent:${agent.id}`);
    // A runner attempt holds a runner lease instead; the task's M1 lease stays NULL for it (design 6.4).
    if (agent.origin !== 'runner') writeTask(ctx, id, { leaseExpiresAt: ctx.now() + ctx.config.leaseMs });
    emit({ type: 'task.progress', actor: `agent:${agent.id}`, subject: id, data: { note: clip(note, 500) } });
    return getTask(ctx, id);
  });
}

export function writeHandoff(ctx: HubContext, id: string, agent: Agent, note: string, token: string | null = null): void {
  tx(ctx, (emit) => {
    const attempt = requireHolder(ctx, getTask(ctx, id), agent, 'attempt', token);
    addNote(ctx, id, 'handoff', note, `agent:${agent.id}`, attempt?.id ?? null);
    emit({ type: 'task.handoff_written', actor: `agent:${agent.id}`, subject: id });
  });
}

export function releaseTask(ctx: HubContext, id: string, agent: Agent, reason: string, token: string | null = null): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    const attempt = requireHolder(ctx, task, agent, 'claim', token);
    addNote(ctx, id, 'release', reason, `agent:${agent.id}`, attempt?.id ?? null);
    if (attempt && attempt.runnerId !== null) {
      // The released row: the agent stops without a handoff turn, and the task goes ready on its exit (design 6.4).
      requestStop(ctx, { attemptId: attempt.id, cause: 'released', reason, by: `agent:${agent.id}` });
      return getTask(ctx, id);
    }
    move(ctx, emit, task, 'ready', `agent:${agent.id}`, {
      changes: { assignee: null, leaseExpiresAt: null },
      event: 'task.released',
      data: { reason, forced: false },
    });
    setAgentTask(ctx, agent.id, null);
    endLiveAttempt(ctx, task, 'released', `agent:${agent.id}`);
    return getTask(ctx, id);
  });
}

export function forceRelease(ctx: HubContext, id: string, actor: string, reason: string): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    if (!isHeld(task.status) || !task.assignee) throw conflict(`${id} is not claimed`);
    const holder = task.assignee;
    addNote(ctx, id, 'release', reason, actor);
    const attempt = openRunnerAttempt(ctx, task);
    if (attempt) {
      // The stop flow replaces M1's message: the agent writes a handoff, and the task goes ready on its exit.
      requestStop(ctx, { attemptId: attempt.id, cause: 'stop', reason, by: actor });
      return getTask(ctx, id);
    }
    move(ctx, emit, task, 'ready', actor, {
      changes: { assignee: null, leaseExpiresAt: null },
      event: 'task.released',
      data: { reason, forced: true, holder },
    });
    setAgentTask(ctx, holder, null);
    endLiveAttempt(ctx, task, 'stop', actor);
    insertMessage(ctx, emit, {
      from: actor,
      to: `agent:${holder}`,
      taskId: id,
      body: `Your claim on ${id} was released by ${actor}: ${reason}\nStop working on it. Commit and push anything worth keeping to ${task.branch ?? 'its branch'}.`,
    });
    return getTask(ctx, id);
  });
}

/**
 * Returns tasks whose lease expired to the pool. The scheduler tick runs it (step 1). A task a runner attempt holds is
 * left to its runner lease (design 6.4).
 */
export function sweepLeases(ctx: HubContext): string[] {
  return tx(ctx, (emit) => {
    const rows = ctx.db
      .query(
        `${TASK_SELECT} WHERE status IN ('claimed', 'working') AND lease_expires_at IS NOT NULL AND lease_expires_at <= $now
           AND NOT ${RUNNER_HELD_SQL}`,
      )
      .all({ now: ctx.now() }) as TaskRow[];
    for (const row of rows) {
      const task = rowToTask(ctx, row);
      const stale = move(ctx, emit, task, 'stale', 'system', {
        changes: { leaseExpiresAt: null },
        data: { holder: task.assignee },
      });
      move(ctx, emit, stale, 'ready', 'system', { changes: { assignee: null } });
      if (task.assignee) setAgentTask(ctx, task.assignee, null);
      endLiveAttempt(ctx, task, 'lost', 'system');
      insertMessage(ctx, emit, {
        from: 'system',
        to: 'lead',
        taskId: task.id,
        body: `${task.id} ("${clip(task.title, 120)}") went stale: its holder ${task.assignee ?? 'unknown'} stopped responding. It is ready again.`,
      });
    }
    return rows.map((row) => row.id);
  });
}

// ---------------------------------------------------------------------------
// Submitting, reviewing, blocking and merging
// ---------------------------------------------------------------------------

export interface SubmitInput {
  summary: string;
  evidence: string[];
  branch?: string | undefined;
  headSha?: string | undefined;
}

export function submitTask(
  ctx: HubContext,
  id: string,
  agent: Agent,
  input: SubmitInput,
  token: string | null = null,
): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    const attempt = requireHolder(ctx, task, agent, 'claim', token);
    const branch = input.branch ?? task.branch;
    const submission: Submission = {
      summary: input.summary,
      evidence: input.evidence,
      branch,
      headSha: input.headSha ?? null,
      submittedAt: ctx.now(),
      by: agent.id,
      attemptId: attempt?.id ?? null,
      submissionId: null,
    };
    // A live submit's branch is where the next attempt starts (design 6.4, Work position).
    const position = branch ? { workRef: `refs/heads/${branch}`, workSha: input.headSha ?? null } : {};
    move(ctx, emit, task, 'submitted', `agent:${agent.id}`, {
      changes: { submission, branch, leaseExpiresAt: null, ...position },
      data: { branch, headSha: input.headSha ?? null },
    });
    setAgentTask(ctx, agent.id, null);
    holdLiveAttempt(ctx, emit, task, `agent:${agent.id}`);
    refreshLeadSubmission(ctx, id, branch);
    insertMessage(ctx, emit, {
      from: 'system',
      to: 'lead',
      taskId: id,
      body: `${id} ("${clip(task.title, 120)}") was submitted by ${agent.id} for review${branch ? ` on branch ${branch}` : ''}.\n${wrote(agent.id, clip(input.summary, 1500))}\n${submissionReviewInstruction(task.id, branch)}`,
    });
    return getTask(ctx, id);
  });
}

/** Who sends a task back when its merge conflicts (AGFLOW_AUTO_MERGE). */
const AUTO_MERGE = 'hub:auto-merge';

/**
 * Accepts a submitted task. With AGFLOW_AUTO_MERGE, a task submitted on its own branch with a head moves on to merging
 * and its merge is queued; its author's attempt keeps holding until the work is in main, so that a conflict can go
 * back to it. Otherwise the author's attempt ends now, and people merge the work.
 */
export function acceptTask(ctx: HubContext, id: string, actor: string, note?: string): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    if (task.status !== 'submitted') throw conflict(`${id} is ${task.status}; only submitted tasks can be accepted`);
    // Spec §9.1: an agent never decides that its own work is done. The lead holds the worker tools too.
    const author = task.submission?.by ?? task.assignee;
    if (author && actor === `agent:${author}`) {
      throw forbidden(`${id} was submitted by you; an agent cannot accept its own work`);
    }
    const attempt = openRunnerAttempt(ctx, task);
    const accepted = move(ctx, emit, task, 'accepted', actor, { changes: { feedback: null }, data: { note: note ?? null } });
    if (ctx.config.autoMerge && mergeableHead(accepted) !== null) {
      move(ctx, emit, accepted, 'merging', 'system');
      if (!attempt) tellLiveAuthor(ctx, emit, task, actor, note);
      queueMerges(ctx);
      return getTask(ctx, id);
    }
    if (attempt) {
      // The accepted row: the holding attempt ends at once and its cleanup is queued; nobody would read a message.
      endAttempt(ctx, { attemptId: attempt.id, trigger: 'accepted', actor });
    } else {
      endLiveAttempt(ctx, task, 'accepted', actor);
      tellLiveAuthor(ctx, emit, task, actor, note);
    }
    refreshDependents(ctx, emit);
    return getTask(ctx, id);
  });
}

/** A live chat's author hears that its task was accepted. */
function tellLiveAuthor(ctx: HubContext, emit: Emit, task: Task, actor: string, note: string | undefined): void {
  if (!task.assignee) return;
  insertMessage(ctx, emit, {
    from: actor,
    to: `agent:${task.assignee}`,
    taskId: task.id,
    body: `${task.id} was accepted.${note ? ` ${note}` : ''}`,
  });
}

export function rejectTask(ctx: HubContext, id: string, actor: string, feedback: string): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    // A merge conflict sends a merging task back the same way (AGFLOW_AUTO_MERGE, onMergeResult).
    const conflicted = task.status === 'merging' && actor === AUTO_MERGE;
    if (task.status !== 'submitted' && !conflicted) {
      throw conflict(`${id} is ${task.status}; only submitted tasks can be rejected`);
    }
    const rejected = move(ctx, emit, task, 'rejected', actor, {
      changes: { feedback },
      data: { feedback: clip(feedback, 500) },
    });
    const attempt = openRunnerAttempt(ctx, task);
    if (attempt) return rejectRunnerAttempt(ctx, emit, rejected, attempt, { actor, feedback, conflict: conflicted });
    const author = task.assignee
      ? (ctx.db.query('SELECT id, origin, last_seen_at FROM agents WHERE id = $id').get({ id: task.assignee }) as {
          id: string;
          origin: string;
          last_seen_at: number;
        } | null)
      : null;
    // Only a live chat gets its task back here. A runner agent whose attempt has already ended (a stop of a holding
    // attempt with no process) is gone, however recently its heartbeats renewed it. Returning the task makes its
    // author hold it again, so the owned-path overlap rule applies here too.
    if (
      author &&
      author.origin !== 'runner' &&
      statusFor(author.last_seen_at, ctx.now()) === 'active' &&
      !heldTaskOf(ctx, author.id) &&
      !overlappingPathHolder(ctx, task)
    ) {
      const back = move(ctx, emit, rejected, 'claimed', 'system', {
        changes: { assignee: author.id, leaseExpiresAt: ctx.now() + ctx.config.leaseMs },
        event: 'task.returned',
        data: { to: author.id },
      });
      setAgentTask(ctx, author.id, id);
      refenceLiveAttempt(ctx, emit, task, actor);
      insertMessage(ctx, emit, {
        from: actor,
        to: `agent:${author.id}`,
        taskId: id,
        body: `${id} was rejected and is back with you.\nFeedback:\n${feedback}`,
      });
      return back;
    }
    // Not returned: the live attempt ends rejected, which the ladder never counts.
    endLiveAttempt(ctx, task, 'rejected', actor);
    return move(ctx, emit, rejected, 'ready', 'system', { changes: { assignee: null, leaseExpiresAt: null } });
  });
}

export function blockTask(
  ctx: HubContext,
  id: string,
  agent: Agent,
  reason: string,
  kind: 'agent' | 'impossible' = 'agent',
  token: string | null = null,
): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    const attempt = requireHolder(ctx, task, agent, 'claim', token);
    if (attempt && attempt.runnerId !== null) {
      // An attempt blocked by a failing main is parked: replaced, with a handoff note, telling nobody (waitsForMain).
      if (kind === 'agent' && waitsForMain(ctx, attempt)) {
        requestStop(ctx, { attemptId: attempt.id, cause: 'replace', reason: parkReason(ctx, id), by: 'system' });
        return getTask(ctx, id);
      }
      // The blocked and impossible rows: blocked at once, and the agent stopped without a handoff turn (design 6.4).
      const cause = kind === 'impossible' ? 'impossible' : 'blocked';
      requestStop(ctx, { attemptId: attempt.id, cause, reason, by: `agent:${agent.id}` });
    } else {
      move(ctx, emit, task, 'blocked', `agent:${agent.id}`, {
        changes: { assignee: null, leaseExpiresAt: null, blockedKind: kind, blockedReason: reason },
        event: kind === 'impossible' ? 'task.impossible' : 'task.blocked',
        data: { reason: clip(reason, 500) },
      });
      setAgentTask(ctx, agent.id, null);
      endLiveAttempt(ctx, task, kind === 'impossible' ? 'impossible' : 'blocked', `agent:${agent.id}`);
    }
    const next =
      reviewCannotFinish(ctx, id) ??
      (kind === 'impossible'
        ? 'Decide: amend it with update_task and then unblock_task, split it, or cancel it.'
        : 'Unblock it with unblock_task once this is resolved.');
    const body =
      kind === 'impossible'
        ? `${agent.id} says ${id} ("${clip(task.title, 120)}") cannot be done as specified.\n${wrote(agent.id, reason)}\n${next}`
        : `${id} ("${clip(task.title, 120)}") is blocked, reported by ${agent.id}.\n${wrote(agent.id, reason)}\n${next}`;
    insertMessage(ctx, emit, { from: 'system', to: 'lead', taskId: id, body });
    return getTask(ctx, id);
  });
}

export function declareImpossible(
  ctx: HubContext,
  id: string,
  agent: Agent,
  evidence: string,
  token: string | null = null,
): Task {
  return blockTask(ctx, id, agent, evidence, 'impossible', token);
}

/** The remote head of the task's newest submission that reported one: what a branch_moved block shows people. */
function shownRemoteHead(ctx: HubContext, taskId: string): string | null {
  const row = ctx.db
    .query(
      `SELECT remote_head FROM submissions WHERE task_id = $taskId AND remote_head IS NOT NULL
       ORDER BY requested_at DESC, rowid DESC LIMIT 1`,
    )
    .get({ taskId }) as { remote_head: string } | null;
  return row?.remote_head ?? null;
}

/**
 * Unblocks the task under the M2 rules (design 6.4). A take-over is handed back, never unblocked; a person's hold and a
 * moved branch are for people to clear. A re-plan sets ladder_floor to the highest attempt number, so the ladder counts
 * afresh, and neither it nor a take-over becomes a dependency wait. Clearing a moved branch adopts the remote head the
 * task shows as its branch head. A task whose last attempt still stops moves to ready, and waits for that attempt to
 * end before anything takes it.
 */
export function unblockTask(ctx: HubContext, id: string, actor: string, note?: string): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    if (task.status !== 'blocked') throw conflict(`${id} is not blocked`);
    if (task.blockedKind === 'takeover') throw conflict(`a person took over ${id}; hand it back instead`);
    if ((task.blockedKind === 'paused' || task.blockedKind === 'branch_moved') && actor.startsWith('agent:')) {
      throw forbidden(`${id} is blocked (${task.blockedKind}) for people; only a person can unblock it`);
    }
    if (task.blockedKind === 'replan') {
      const row = ctx.db.query('SELECT MAX(number) AS n FROM attempts WHERE task_id = $id').get({ id }) as {
        n: number | null;
      };
      writeTask(ctx, id, { ladderFloor: row.n ?? 0 });
    }
    if (task.blockedKind === 'branch_moved') {
      const head = shownRemoteHead(ctx, id);
      if (head !== null) writeTask(ctx, id, { branchHead: head });
    }
    const waiting = task.blockedKind === 'replan' ? [] : unmetDependencies(ctx, task.dependsOn);
    if (waiting.length > 0) {
      writeTask(ctx, id, { blockedKind: 'deps', blockedReason: dependencyReason(ctx, waiting) });
      emit({ type: 'task.updated', actor, subject: id, data: { fields: ['blocked'] } });
    } else {
      move(ctx, emit, task, 'ready', actor, {
        changes: { blockedKind: null, blockedReason: null },
        event: 'task.unblocked',
        data: { note: note ?? null },
      });
    }
    // The note answers whatever blocked the task, and it is for the next agent to claim the task. It goes to
    // the task's thread, so that agent's inbox and the task page both carry it, whether the task is ready now
    // or still waiting on other tasks. Left in the event alone, nobody would read it.
    if (note) insertMessage(ctx, emit, { from: actor, to: `task:${id}`, taskId: id, body: note });
    return getTask(ctx, id);
  });
}

/** Marks an accepted task merged, or a merging one that a person merged by hand; the next auto merge goes out. */
export function markMerged(ctx: HubContext, id: string, actor: string, sha?: string): Task {
  return tx(ctx, (emit) => {
    const task = getTask(ctx, id);
    // A merging task is agflow's to merge: only a person, or the operator acting as one, says it was merged by hand.
    if (task.status !== 'accepted' && !(task.status === 'merging' && actor.startsWith('user:'))) {
      throw conflict(`${id} is ${task.status}; only accepted tasks can be marked merged`);
    }
    const merged = landMerge(ctx, emit, task, actor, sha ?? null);
    if (task.status === 'merging') queueMerges(ctx);
    return merged;
  });
}

/**
 * The task's work is in main: the author's attempt, which auto merge kept holding, ends accepted, and the task moves to
 * merged. With dependenciesNeedMerge or autoMerge, this is what releases the tasks that waited for it.
 */
function landMerge(ctx: HubContext, emit: Emit, task: Task, actor: string, sha: string | null): Task {
  const attempt = openRunnerAttempt(ctx, task);
  if (attempt) endAttempt(ctx, { attemptId: attempt.id, trigger: 'accepted', actor });
  else endLiveAttempt(ctx, task, 'accepted', actor);
  const merged = move(ctx, emit, task, 'merged', actor, { changes: { mergedSha: sha }, data: { sha } });
  refreshDependents(ctx, emit);
  // main's check of the new main goes out at once, after the merge commits: a failure there cannot undo it.
  afterCommit(ctx, () => queueMainCheck(ctx), 'main-check');
  return merged;
}

/**
 * merge_task's result (AGFLOW_AUTO_MERGE). merged marks the task merged at main's new sha; a conflict sends it back
 * to its author through rejected, with the files as feedback. A failure leaves the task merging, records
 * task.merge_failed, and tells people at its first and fifth failure; a later tick tries again once its wait is over
 * (merges.ts, mergeDue). Whatever the result, the next merge goes out.
 */
function onMergeResult(ctx: HubContext, emit: Emit, command: CommandRow, result: CommandResult): void {
  if (command.command.kind !== 'merge_task') return;
  const task = findTask(ctx, command.command.taskId);
  if (task?.status !== 'merging') {
    queueMerges(ctx);
    return;
  }
  const parsed = result.ok ? MergeTaskResultSchema.safeParse(result.data) : null;
  if (!parsed?.success) {
    const error = result.ok ? 'the runner gave a result agflow cannot read' : (result.error ?? 'no reason given');
    mergeFailed(ctx, emit, task, command.runnerId, error);
    queueMerges(ctx);
    return;
  }
  const outcome = parsed.data;
  if (outcome.status === 'merged') {
    landMerge(ctx, emit, task, `runner:${command.runnerId}`, outcome.sha);
  } else {
    const main = ctx.config.mainBranch;
    const files = outcome.files.length > 0 ? ` These files conflict: ${outcome.files.join(', ')}.` : '';
    const feedback =
      `agflow could not merge your branch into ${main}: ${main} changed since you submitted.${files} Merge ` +
      `origin/${main} into your branch (\`git fetch origin && git merge origin/${main}\`), resolve the conflicts, run ` +
      "the project's check, commit, and submit again.";
    rejectTask(ctx, task.id, AUTO_MERGE, feedback);
  }
  queueMerges(ctx);
}

/** The failure of a task's merge at which people hear again that it keeps failing; they hear of the first too. */
const MERGE_FAILURES_TOLD_AGAIN = 5;

/**
 * What a merge's error suggests people fix, or null: a main that is protected or requires checks, which a runner
 * cannot push to, or git credentials that may not push changes to .github/workflows.
 */
function mergeCause(error: string, main: string): string | null {
  if (/protected branch|GH006|GH013|rule violation|status check|through a pull request/i.test(error)) {
    return (
      `Likely cause: ${main} is protected or requires checks, and AGFLOW_AUTO_MERGE needs a ${main} that accepts ` +
      "direct pushes from the runners' owners."
    );
  }
  if (/refusing to allow .*workflow/i.test(error)) {
    return (
      "Likely cause: the runner's git credentials cannot push changes to .github/workflows. A fine-grained token " +
      'needs Workflows write; a classic token or an OAuth login needs the workflow scope.'
    );
  }
  return null;
}

/**
 * A merge that failed: task.merge_failed, and a message to people at the first failure since the task began merging,
 * and again at the MERGE_FAILURES_TOLD_AGAIN-th, with the likely cause when the error names one (mergeCause).
 */
function mergeFailed(ctx: HubContext, emit: Emit, task: Task, runnerId: string, error: string): void {
  emit({ type: 'task.merge_failed', actor: `runner:${runnerId}`, subject: task.id, data: { runnerId, error: clip(error, 500) } });
  const failures = failedMerges(ctx, task.id)?.count ?? 1;
  if (failures !== 1 && failures !== MERGE_FAILURES_TOLD_AGAIN) return;
  const main = ctx.config.mainBranch;
  const named = `${task.id} ("${clip(task.title, 120)}")`;
  const head =
    failures === 1
      ? `agflow could not merge ${named} into ${main}`
      : `agflow is still failing to merge ${named} into ${main} after ${failures} tries`;
  const cause = mergeCause(error, main);
  const max = MERGE_RETRY_MAX_MS / 60_000;
  const retry =
    failures === 1
      ? `agflow tries again after ${MERGE_RETRY_MS / 1000} s, then twice as long after each failure, up to ${max} min.`
      : `agflow keeps trying, up to ${max} min apart.`;
  insertMessage(ctx, emit, {
    from: 'system',
    to: 'humans',
    taskId: task.id,
    body:
      `${head}: runner ${runnerId} said: ${clip(error, 500)}\n${cause === null ? '' : `${cause}\n`}${retry} If you ` +
      'merge it yourself, mark it merged.',
  });
}

RESULT_HANDLERS.merge_task = onMergeResult;

function refreshDependents(ctx: HubContext, emit: Emit): void {
  const rows = ctx.db.query(`${TASK_SELECT} WHERE status = 'blocked' AND blocked_kind = 'deps'`).all() as TaskRow[];
  for (const row of rows) {
    const task = rowToTask(ctx, row);
    const waiting = unmetDependencies(ctx, task.dependsOn);
    if (waiting.length === 0) {
      move(ctx, emit, task, 'ready', 'system', { changes: { blockedKind: null, blockedReason: null } });
    } else if (task.blockedReason !== dependencyReason(ctx, waiting)) {
      writeTask(ctx, task.id, { blockedReason: dependencyReason(ctx, waiting) });
    }
  }
}

export function lastRemindedAt(ctx: HubContext, id: string): number | null {
  const row = ctx.db.query('SELECT last_reminded_at FROM tasks WHERE id = $id').get({ id }) as {
    last_reminded_at: number | null;
  } | null;
  return row?.last_reminded_at ?? null;
}

export function markReminded(ctx: HubContext, id: string): void {
  writeTask(ctx, id, { lastRemindedAt: ctx.now() });
}
