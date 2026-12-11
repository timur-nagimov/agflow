import { describe, expect, test } from 'bun:test';
import { type AccountLoad, type HubLoad, PLACEMENT_REFUSALS, type ProjectLoad } from '@agflow/core';
import { createApi } from '../src/api';
import {
  accountName,
  accountStateText,
  accountTone,
  deadlineText,
  mainText,
  overCeiling,
  queueText,
  resetText,
  slotText,
  WAIT_KIND_NAMES,
  runnerLoadText,
  slotsText,
  stripNumbers,
  targetCount,
  waitGroupText,
  windowText,
  workersText,
} from '../src/load';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// 14:00 local time, so the clock times below read the same in every time zone.
const NOW = new Date(2026, 9, 29, 14, 0).getTime();

function account(overrides: Partial<AccountLoad> = {}): AccountLoad {
  return {
    owner: 'alice',
    vendor: 'claude',
    accountId: 'a1b2c3d4e5f60718',
    plan: 'Claude Max',
    busy: 1,
    capacity: 2,
    fiveHour: 0.42,
    weekly: 0.1,
    ceilings: { fiveHour: 0.85, weekly: 0.85 },
    resetsAt: NOW + 2 * HOUR,
    state: 'ok',
    ...overrides,
  };
}

function project(overrides: Partial<ProjectLoad> = {}): ProjectLoad {
  return {
    workers: { running: 2, target: null, cap: 4 },
    slots: { capacity: 6, busy: 4, idle: 2 },
    idleSlotMinutes: 12.5,
    tasks: {
      ready: 3,
      dispatchable: 1,
      blockedOnDependencies: 4,
      submitted: { count: 2, oldestAgeMs: 12 * MINUTE },
      acceptedNotMerged: { count: 0, oldestAgeMs: null },
      mergedLastHour: 5,
    },
    deadline: { at: null, leftMs: null },
    main: null,
    runners: [{ id: 'R-1', owner: 'alice', capacity: 2, busy: 1, state: 'ok' }],
    waits: [],
    ...overrides,
  };
}

describe('the Load page', () => {
  test('an account reads as owner, vendor and plan, with its slots and both windows against the ceilings', () => {
    expect(accountName(account())).toBe('alice · Claude Code · Claude Max');
    expect(accountName(account({ vendor: 'codex', plan: null }))).toBe('alice · Codex');
    expect(slotText(account())).toBe('1 of 2');
    expect(windowText(0.42, 0.85)).toBe('42% of 85%');
    expect(windowText(null, 0.85)).toBe('unknown of 85%');
    expect([overCeiling(0.9, 0.85), overCeiling(0.85, 0.85), overCeiling(0.5, 0.85), overCeiling(null, 0)]).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(resetText(NOW + 2 * HOUR, NOW)).toBe('16:00');
    expect(resetText(null, NOW)).toBe('unknown');
  });

  test("an account's state is Ready, or placement's refusal in words, each with a tone", () => {
    expect([accountStateText('ok'), accountTone('ok')]).toEqual(['Ready', 'done']);
    expect([accountStateText('full'), accountTone('full')]).toEqual(['Full', 'active']);
    expect([accountStateText('offline'), accountTone('offline')]).toEqual(['Offline', 'closed']);
    expect([accountStateText('exhausted'), accountTone('exhausted')]).toEqual(['Quota used up', 'wait']);
    expect(accountStateText('ceiling')).toBe('At its quota ceiling');
    for (const refusal of PLACEMENT_REFUSALS) expect(accountStateText(refusal)).toMatch(/^[A-Z]/);
  });

  test("the project's workers, slots, queues and deadline", () => {
    expect(workersText({ running: 2, target: null, cap: 4 })).toBe('2 running of 4, the cap');
    expect(workersText({ running: 1, target: 3, cap: 4 })).toBe('1 running of 3, the worker target (the cap is 4)');
    expect(slotsText({ capacity: 6, busy: 4, idle: 2 })).toBe('4 of 6 taken, 2 free');
    expect(queueText({ count: 2, oldestAgeMs: 12 * MINUTE })).toBe('2, the oldest for 12 min');
    expect(queueText({ count: 0, oldestAgeMs: null })).toBe('none');
    expect(deadlineText({ at: null, leftMs: null }, NOW)).toBe('none set');
    expect(deadlineText({ at: NOW + 5 * HOUR + 20 * MINUTE, leftMs: 5 * HOUR + 20 * MINUTE }, NOW)).toBe(
      '19:20, 5 h 20 min left',
    );
    expect(deadlineText({ at: NOW - 10 * MINUTE, leftMs: -10 * MINUTE }, NOW)).toBe('13:50, passed 10 min ago');
  });

  test("main's check: where it passed and when, or where it fails since and the task that fixes it", () => {
    const sha = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d';
    expect(mainText({ status: 'passed', sha, at: NOW - 5 * MINUTE }, NOW)).toBe('check passed at 1a2b3c4, 13:55');
    expect(mainText({ status: 'failed', since: sha, fixTask: 'T-9' }, NOW)).toBe(
      'check fails since 1a2b3c4: T-9 fixes it',
    );
    expect(mainText({ status: 'failed', since: sha, fixTask: null }, NOW)).toBe(
      'check fails since 1a2b3c4: no task fixes it yet',
    );
  });

  test('the strip shows workers running of the cap, the ready tasks and the free slots', () => {
    const load: HubLoad = { now: NOW, accounts: [account()], project: project() };
    expect(stripNumbers(load)).toEqual({ workers: '2/4', ready: 3, dispatchable: 1, idle: 2 });
    // The worker target does not change it: the Load page shows the target.
    const targeted = { ...load, project: project({ workers: { running: 1, target: 2, cap: 4 } }) };
    expect(stripNumbers(targeted).workers).toBe('1/4');
  });

  test('why slots idle: the waits by kind with example tasks, each runner, and the target form', () => {
    expect(waitGroupText({ kind: 'overlap', count: 2, examples: ['T-1', 'T-4'] })).toBe('2: T-1, T-4');
    expect(waitGroupText({ kind: 'dependencies', count: 12, examples: ['T-1', 'T-4', 'T-7'] })).toBe(
      '12: T-1, T-4, T-7 and 9 more',
    );
    expect([WAIT_KIND_NAMES.resource, WAIT_KIND_NAMES.target]).toEqual(['A resource in use', 'The worker target or cap']);
    expect(runnerLoadText({ id: 'R-1', owner: 'alice', capacity: 2, busy: 1, state: 'ok' })).toBe('1 of 2 taken, ready');
    expect(runnerLoadText({ id: 'R-2', owner: 'bob', capacity: 3, busy: 0, state: 'offline' })).toBe(
      '0 of 3 taken, offline',
    );
    expect([targetCount(' 3 '), targetCount('0'), targetCount(''), targetCount('-1'), targetCount('2.5')]).toEqual([
      3,
      0,
      null,
      null,
      null,
    ]);
  });

  test('a person sets the worker target through POST /api/staffing', async () => {
    const calls: [string, string | undefined][] = [];
    const api = createApi(async (input, init) => {
      calls.push([input, init?.body as string | undefined]);
      return new Response(JSON.stringify({ running: 1, target: 2 }));
    });
    expect(await api.setWorkerTarget(2)).toEqual({ running: 1, target: 2 });
    expect(calls).toEqual([['/api/staffing', JSON.stringify({ count: 2, reason: 'set on the Load page' })]]);
  });

  test('the page reads GET /api/load', async () => {
    const calls: string[] = [];
    const api = createApi(async (input) => {
      calls.push(input);
      return new Response(JSON.stringify({ now: NOW, accounts: [], project: project() }));
    });
    expect((await api.load()).project.tasks.ready).toBe(3);
    expect(calls).toEqual(['/api/load']);
  });
});
