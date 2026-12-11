// What the Load page and the top strip say (GET /api/load). Free of the DOM, so the wording is unit-tested; the hub
// computes every number, with core's placement rules for the accounts.
import {
  type AccountLoad,
  type HubLoad,
  PLACEMENT_REFUSAL_WORDS,
  type ProjectLoad,
  type RunnerLoad,
  type WaitGroup,
  type WaitKind,
} from '@agflow/core';
import { type Tone, VENDOR_NAMES, duration, percent, shortSha } from './format';
import { clockTime } from './runners';

/** An account's state: Ready when one of its runners can take an attempt now, else why placement passes it over. */
export function accountStateText(state: AccountLoad['state']): string {
  const words = state === 'ok' ? 'ready' : PLACEMENT_REFUSAL_WORDS[state];
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** Ready is good, full is busy as it should be, offline is simply away; anything else waits for something. */
export function accountTone(state: AccountLoad['state']): Tone {
  if (state === 'ok') return 'done';
  if (state === 'full') return 'active';
  if (state === 'offline') return 'closed';
  return 'wait';
}

/** "alice · Claude Code · Claude Max". */
export function accountName(account: Pick<AccountLoad, 'owner' | 'vendor' | 'plan'>): string {
  return [account.owner, VENDOR_NAMES[account.vendor], account.plan].filter((part) => part !== null).join(' · ');
}

/** The slots the vendor's workers take on the owner's online runners that are not draining: "1 of 2". */
export function slotText(account: Pick<AccountLoad, 'busy' | 'capacity'>): string {
  return `${account.busy} of ${account.capacity}`;
}

/** One quota window against the runners' ceiling: "42% of 85%", or "unknown of 85%". */
export function windowText(used: number | null, ceiling: number): string {
  return `${used === null ? 'unknown' : percent(used)} of ${percent(ceiling)}`;
}

/** Whether a window has reached the ceiling, so the vendor gets no new attempts there. */
export const overCeiling = (used: number | null, ceiling: number): boolean => used !== null && used >= ceiling;

/** When the limiting window resets, as a clock time; "unknown" without one. */
export function resetText(resetsAt: number | null, now: number): string {
  return resetsAt === null ? 'unknown' : clockTime(resetsAt, now);
}

/** "2 running of 4, the worker target (the cap is 6)", or "3 running of 4, the cap". */
export function workersText(workers: ProjectLoad['workers']): string {
  if (workers.target === null) return `${workers.running} running of ${workers.cap}, the cap`;
  return `${workers.running} running of ${workers.target}, the worker target (the cap is ${workers.cap})`;
}

/** The worker target form's count: a whole number from 0, or null for anything else. */
export function targetCount(text: string): number | null {
  const trimmed = text.trim();
  return /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

/** What each kind of wait is called where the Load page says why slots idle. */
export const WAIT_KIND_NAMES: Readonly<Record<WaitKind, string>> = {
  runners: 'Runners full, offline or unfit',
  quota: 'Quota',
  overlap: 'Overlapping files',
  resource: 'A resource in use',
  dependencies: 'Dependencies',
  target: 'The worker target or cap',
  hold: 'A hold',
};

/** A group of waits: "3: T-1, T-4, T-7", or "12: T-1, T-4, T-7 and 9 more". */
export function waitGroupText(group: WaitGroup): string {
  const more = group.count - group.examples.length;
  return `${group.count}: ${group.examples.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** A runner's worker slots and whether it takes a worker now: "1 of 2 taken, ready", "2 of 2 taken, full". */
export function runnerLoadText(runner: RunnerLoad): string {
  const state = runner.state === 'ok' ? 'ready' : PLACEMENT_REFUSAL_WORDS[runner.state];
  return `${runner.busy} of ${runner.capacity} taken, ${state}`;
}

/** "4 of 6 taken, 2 free". */
export function slotsText(slots: ProjectLoad['slots']): string {
  return `${slots.busy} of ${slots.capacity} taken, ${slots.idle} free`;
}

/** Tasks waiting in a queue: "2, the oldest for 12 min", or "none". */
export function queueText(queue: { count: number; oldestAgeMs: number | null }): string {
  if (queue.count === 0) return 'none';
  if (queue.oldestAgeMs === null) return String(queue.count);
  return `${queue.count}, the oldest for ${duration(queue.oldestAgeMs)}`;
}

/** The deadline and the time left: "18:00, 5 h 20 min left", "18:00, passed 10 min ago", or "none set". */
export function deadlineText(deadline: ProjectLoad['deadline'], now: number): string {
  if (deadline.at === null || deadline.leftMs === null) return 'none set';
  const at = clockTime(deadline.at, now);
  if (deadline.leftMs > 0) return `${at}, ${duration(deadline.leftMs)} left`;
  return `${at}, passed ${duration(-deadline.leftMs)} ago`;
}

/** main's check: "check passed at 1a2b3c4, 14:05", or "check fails since 1a2b3c4: T-9 fixes it". */
export function mainText(main: NonNullable<ProjectLoad['main']>, now: number): string {
  if (main.status === 'passed') return `check passed at ${shortSha(main.sha)}, ${clockTime(main.at, now)}`;
  const fix = main.fixTask === null ? 'no task fixes it yet' : `${main.fixTask} fixes it`;
  return `check fails since ${shortSha(main.since)}: ${fix}`;
}

/** What the strip shows: workers running of the cap, ready tasks (and how many are dispatchable now), free slots now. */
export function stripNumbers(load: HubLoad): { workers: string; ready: number; dispatchable: number; idle: number } {
  const { workers, tasks, slots } = load.project;
  return {
    workers: `${workers.running}/${workers.cap}`,
    ready: tasks.ready,
    dispatchable: tasks.dispatchable,
    idle: slots.idle,
  };
}
