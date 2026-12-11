import { describe, expect, test } from 'bun:test';
import { TEST_ACCOUNT_ID } from '../src/runner-protocol';
import { vendorRequirement } from '../src/ladder';
import {
  type AccountView,
  type DispatchContext,
  HINT_WAIT_MS,
  PLACEMENT_REFUSALS,
  PLACEMENT_REFUSAL_WORDS,
  type PlacementRefusal,
  type PlacementSnapshot,
  type RunnerSlot,
  type TaskCandidate,
  type VendorSlot,
  candidateRunners,
  freeSlots,
  groupWaits,
  isDispatchable,
  modelClass,
  modelKey,
  modelVendor,
  orderReady,
  orderRunners,
  place,
  placeLead,
  placementWords,
  preferredVendors,
  reportHolds,
  resolveModel,
  runnerToAvoid,
  taskPlacementRefusal,
  usableVendors,
  utilization,
  waitKind,
  whyNotDispatchable,
  workerSlotsFree,
} from '../src/scheduling';
import type { AgentLevels, AgentRole, Vendor, VendorQuota } from '../src/types';

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CODEX_ACCOUNT = '0123456789abcdef';

function vendorSlot(overrides: Partial<VendorSlot> = {}): VendorSlot {
  return {
    vendor: 'claude',
    ready: true,
    notReadySince: null,
    degradedUntil: null,
    limitedUntil: {},
    accountId: TEST_ACCOUNT_ID,
    ceilings: { fiveHour: 0.85, weekly: 0.85 },
    allowPaidUsage: false,
    ...overrides,
  };
}

function runner(overrides: Partial<RunnerSlot> = {}): RunnerSlot {
  return {
    id: 'R-1',
    owner: 'ann',
    state: 'online',
    draining: false,
    gitReady: true,
    acceptingUntil: null,
    startRefusal: null,
    capacity: 2,
    openAttempts: 0,
    power: { source: 'ac', batteryPercent: null, lowPowerMode: false },
    profile: 'standard',
    vendors: [vendorSlot()],
    ...overrides,
  };
}

function quota(overrides: Partial<VendorQuota> = {}): VendorQuota {
  return {
    state: 'ok',
    resetsAt: NOW + HOUR,
    windows: { fiveHour: 0.2, weekly: 0.1 },
    paidUsage: 'disabled',
    updatedAt: NOW - MINUTE,
    ...overrides,
  };
}

function account(overrides: Partial<AccountView> = {}): AccountView {
  return {
    owner: 'ann',
    vendor: 'claude',
    accountId: TEST_ACCOUNT_ID,
    quota: quota(),
    ownerAway: false,
    openAttempts: 0,
    ...overrides,
  };
}

function snapshot(runners: RunnerSlot[], accounts: AccountView[] = []): PlacementSnapshot {
  return { now: NOW, quotaUnknownMs: 30 * MINUTE, runners, accounts };
}

/** How usableVendors judges one vendor on a runner of ann's: null when it is usable, else its refusal. */
function judge(slot: Partial<VendorSlot> = {}, accounts: AccountView[] = [account()]): PlacementRefusal | null {
  const one = runner({ vendors: [vendorSlot(slot)] });
  const { usable, refused } = usableVendors(snapshot([one], accounts), one);
  expect(usable.length + refused.length).toBe(1);
  return refused[0]?.refusal ?? null;
}

describe('candidate runners', () => {
  test('a memory hold prevents placement until the runner reports recovery', () => {
    const held = runner({ state: 'memory_low' });
    expect(candidateRunners(snapshot([held])).candidates).toEqual([]);
    held.state = 'online';
    expect(candidateRunners(snapshot([held])).candidates.map((entry) => entry.id)).toEqual([held.id]);
  });
  test('are online, not draining, git ready, past acceptingUntil, without a refused start, with a free slot', () => {
    const runners = [
      runner({ id: 'R-1' }),
      runner({ id: 'R-2', state: 'offline' }),
      runner({ id: 'R-3', state: 'needs_login' }),
      runner({ id: 'R-4', state: 'incompatible' }),
      runner({ id: 'R-5', state: 'crash_loop' }),
      runner({ id: 'R-6', state: 'disk_low' }),
      runner({ id: 'R-7', draining: true }),
      runner({ id: 'R-8', gitReady: false }),
      runner({ id: 'R-9', acceptingUntil: NOW + 1 }),
      runner({ id: 'R-10', acceptingUntil: NOW }),
      // A start it refused since its last heartbeat, which the next heartbeat clears (X-3).
      runner({ id: 'R-11', startRefusal: { code: 'waking', at: NOW - MINUTE } }),
      // Two workers fill two slots.
      runner({ id: 'R-12', capacity: 2, openAttempts: 2 }),
      runner({ id: 'R-13', capacity: 3, openAttempts: 2 }),
    ];
    const { candidates, refused } = candidateRunners(snapshot(runners));
    expect(candidates.map((candidate) => candidate.id)).toEqual(['R-1', 'R-10', 'R-13']);
    expect(refused).toEqual([
      { runnerId: 'R-2', vendor: null, refusal: 'offline' },
      { runnerId: 'R-3', vendor: null, refusal: 'offline' },
      { runnerId: 'R-4', vendor: null, refusal: 'offline' },
      { runnerId: 'R-5', vendor: null, refusal: 'offline' },
      { runnerId: 'R-6', vendor: null, refusal: 'offline' },
      { runnerId: 'R-7', vendor: null, refusal: 'draining' },
      { runnerId: 'R-8', vendor: null, refusal: 'git' },
      { runnerId: 'R-9', vendor: null, refusal: 'accepting' },
      { runnerId: 'R-11', vendor: null, refusal: 'refused_start' },
      { runnerId: 'R-12', vendor: null, refusal: 'full' },
    ]);
  });

  test('a runner that breaks several rules gets the first refusal in PLACEMENT_REFUSALS order', () => {
    const runners = [
      runner({ id: 'R-1', state: 'offline', draining: true, gitReady: false, openAttempts: 2 }),
      runner({ id: 'R-2', draining: true, gitReady: false, acceptingUntil: NOW + HOUR }),
      runner({ id: 'R-3', acceptingUntil: NOW + HOUR, startRefusal: { code: 'battery_low', at: NOW } }),
      runner({ id: 'R-4', startRefusal: { code: 'at_capacity', at: NOW }, openAttempts: 2 }),
    ];
    expect(candidateRunners(snapshot(runners)).refused.map((refused) => refused.refusal)).toEqual([
      'offline',
      'draining',
      'accepting',
      'refused_start',
    ]);
  });

  test('freeSlots is the capacity left after the workers that take a slot', () => {
    expect(freeSlots(runner({ capacity: 3, openAttempts: 0 }))).toBe(3);
    expect(freeSlots(runner({ capacity: 3, openAttempts: 2 }))).toBe(1);
    // A capacity lowered below the open attempts leaves no slot, not fewer.
    expect(freeSlots(runner({ capacity: 1, openAttempts: 3 }))).toBe(0);
  });

  test('a lead takes no slot: a full runner is a candidate for a lead, not for a worker', () => {
    const full = [runner({ id: 'R-1', capacity: 2, openAttempts: 2 }), runner({ id: 'R-2', draining: true })];
    expect(candidateRunners(snapshot(full)).refused.map((one) => one.refusal)).toEqual(['full', 'draining']);
    const forLead = candidateRunners(snapshot(full), 'lead');
    expect(forLead.candidates.map((one) => one.id)).toEqual(['R-1']);
    expect(forLead.refused).toEqual([{ runnerId: 'R-2', vendor: null, refusal: 'draining' }]);
  });
});

describe('usable vendors', () => {
  // Not exhausted, drawing no paid usage, its owner present, and below the runner's ceilings.
  test('a ready vendor on a healthy account is usable, with that account', () => {
    const one = runner({ vendors: [vendorSlot(), vendorSlot({ vendor: 'codex', accountId: CODEX_ACCOUNT })] });
    const accounts = [account(), account({ vendor: 'codex', accountId: CODEX_ACCOUNT })];
    expect(usableVendors(snapshot([one], accounts), one)).toEqual({
      usable: [
        { slot: one.vendors[0], account: accounts[0] },
        { slot: one.vendors[1], account: accounts[1] },
      ],
      refused: [],
    });
  });

  test('every vendor of the runner is listed, usable or refused with its runner', () => {
    const one = runner({
      id: 'R-4',
      vendors: [vendorSlot({ ready: false }), vendorSlot({ vendor: 'codex', accountId: CODEX_ACCOUNT })],
    });
    expect(usableVendors(snapshot([one], [account()]), one)).toEqual({
      usable: [{ slot: one.vendors[1], account: null }],
      refused: [{ runnerId: 'R-4', vendor: 'claude', refusal: 'not_ready' }],
    });
  });

  test('not ready by its own report or a hub mark; degraded until the mark runs out', () => {
    expect(judge()).toBeNull();
    expect(judge({ ready: false })).toBe('not_ready');
    expect(judge({ notReadySince: NOW - HOUR })).toBe('not_ready');
    expect(judge({ degradedUntil: NOW + 1 })).toBe('degraded');
    expect(judge({ degradedUntil: NOW })).toBeNull();
  });

  test("an exhausted account until resetsAt, on every runner of the owner, and not on another owner's", () => {
    expect(judge({}, [account({ quota: quota({ state: 'exhausted', resetsAt: NOW + 1 }) })])).toBe('exhausted');
    expect(judge({}, [account({ quota: quota({ state: 'exhausted', resetsAt: NOW }) })])).toBeNull();
    const runners = [runner({ id: 'R-1' }), runner({ id: 'R-2' }), runner({ id: 'R-3', owner: 'bob' })];
    const accounts = [account({ quota: quota({ state: 'exhausted' }) }), account({ owner: 'bob' })];
    const shared = snapshot(runners, accounts);
    expect(runners.map((each) => usableVendors(shared, each).refused)).toEqual([
      [{ runnerId: 'R-1', vendor: 'claude', refusal: 'exhausted' }],
      [{ runnerId: 'R-2', vendor: 'claude', refusal: 'exhausted' }],
      [],
    ]);
  });

  test("a role's limit holds until its time on every runner of the owner on the account, not for the other", () => {
    const runners = [
      runner({ id: 'R-1', vendors: [vendorSlot({ limitedUntil: { worker: NOW + 1 } })] }),
      runner({ id: 'R-2' }),
      runner({ id: 'R-3', vendors: [vendorSlot({ accountId: CODEX_ACCOUNT })] }),
      runner({ id: 'R-4', owner: 'bob' }),
    ];
    const refusals = (view: PlacementSnapshot, role: AgentRole) =>
      runners.map((each) => usableVendors(view, each, role).refused.map((refused) => refused.refusal));
    const view = snapshot(runners, [account()]);
    // ann's other runner on the account is limited too; her other account and bob's are not.
    expect(refusals(view, 'worker')).toEqual([['exhausted'], ['exhausted'], [], []]);
    expect(refusals(view, 'lead')).toEqual([[], [], [], []]);
    expect(refusals({ ...view, now: NOW + 1 }, 'worker')).toEqual([[], [], [], []]);
  });

  test('no paid usage unless the runner allows it', () => {
    const paying = [account({ quota: quota({ paidUsage: 'in_use' }) })];
    expect(judge({}, paying)).toBe('paid_usage');
    expect(judge({ allowPaidUsage: true }, paying)).toBeNull();
    // Paid usage that is only enabled, or unknown, draws nothing yet.
    expect(judge({}, [account({ quota: quota({ paidUsage: 'enabled' }) })])).toBeNull();
    expect(judge({}, [account({ quota: quota({ paidUsage: 'unknown' }) })])).toBeNull();
  });

  test('not while the owner is away', () => {
    expect(judge({}, [account({ ownerAway: true })])).toBe('owner_away');
    expect(judge({}, [account({ ownerAway: true, quota: quota({ resetsAt: NOW - 1 }) })])).toBe('owner_away');
  });

  test("below the runner's ceilings; unknown utilization counts as 0, so a ceiling of 0 keeps the vendor off", () => {
    const used = (fiveHour: number | null, weekly: number | null) => [
      account({ quota: quota({ windows: { fiveHour, weekly } }) }),
    ];
    expect(judge({}, used(0.84, 0.84))).toBeNull();
    expect(judge({}, used(0.85, 0.1))).toBe('ceiling');
    expect(judge({}, used(0.1, 0.9))).toBe('ceiling');
    expect(judge({ ceilings: { fiveHour: 0.95, weekly: 0.95 } }, used(0.9, 0.9))).toBeNull();
    expect(judge({}, used(null, null))).toBeNull();
    expect(judge({ ceilings: { fiveHour: 0, weekly: 0.85 } }, used(null, null))).toBe('ceiling');
    expect(judge({ ceilings: { fiveHour: 0.85, weekly: 0 } }, used(0, null))).toBe('ceiling');
  });

  test('a quota report holds until its resetsAt; after it, its limiting window counts as unknown', () => {
    // resetsAt is the reset of the limiting window, the more used one; the other window keeps its reading.
    const lapsed = (fiveHour: number | null, weekly: number | null) => [
      account({ quota: quota({ resetsAt: NOW, windows: { fiveHour, weekly }, paidUsage: 'in_use' }) }),
    ];
    // Its paid usage lapses with it, and so does the five-hour window that reset.
    expect(judge({}, lapsed(1, 0.5))).toBeNull();
    expect(judge({ ceilings: { fiveHour: 0, weekly: 0.85 } }, lapsed(1, 0.5))).toBe('ceiling');
    // The other window did not reset, and above the ceiling it still keeps the vendor off.
    expect(judge({}, lapsed(1, 0.9))).toBe('ceiling');
    expect(judge({}, lapsed(0.9, 1))).toBe('ceiling');
    expect(judge({}, lapsed(0.5, 1))).toBeNull();
    // The only known window is the limiting one.
    expect(judge({}, lapsed(null, 0.9))).toBeNull();
    // On a tie the five-hour window lapses and the weekly one keeps its reading.
    expect(judge({ ceilings: { fiveHour: 0.85, weekly: 0.95 } }, lapsed(0.9, 0.9))).toBeNull();
    expect(judge({ ceilings: { fiveHour: 0.95, weekly: 0.85 } }, lapsed(0.9, 0.9))).toBe('ceiling');
  });

  test('reportHolds and utilization, which the web reads too, give the same lapse (X-49)', () => {
    const holding = account({ quota: quota({ windows: { fiveHour: 0.9, weekly: 0.5 } }) });
    const lapsed = account({ quota: quota({ resetsAt: NOW, windows: { fiveHour: 0.9, weekly: 0.5 } }) });
    expect(reportHolds(snapshot([]), holding)).toBe(true);
    expect(reportHolds(snapshot([]), lapsed)).toBe(false);
    expect(utilization(holding, true)).toEqual({ fiveHour: 0.9, weekly: 0.5 });
    expect(utilization(lapsed, false)).toEqual({ fiveHour: 0, weekly: 0.5 });
    expect(utilization(null, false)).toEqual({ fiveHour: 0, weekly: 0 });
  });

  test('a vendor that breaks several rules gets the first refusal in PLACEMENT_REFUSALS order', () => {
    const worst = quota({ state: 'exhausted', paidUsage: 'in_use', windows: { fiveHour: 1, weekly: 1 } });
    const all = [account({ ownerAway: true, quota: worst })];
    expect(judge({ ready: false, degradedUntil: NOW + HOUR }, all)).toBe('not_ready');
    expect(judge({ degradedUntil: NOW + HOUR }, all)).toBe('degraded');
    expect(judge({}, all)).toBe('exhausted');
    const notExhausted = [account({ ownerAway: true, quota: { ...worst, state: 'ok' } })];
    expect(judge({}, notExhausted)).toBe('paid_usage');
    expect(judge({ allowPaidUsage: true }, notExhausted)).toBe('owner_away');
    expect(judge({ allowPaidUsage: true }, [account({ quota: { ...worst, state: 'ok' } })])).toBe('ceiling');
  });

  test('a vendor without an account id is usable with no account rules, and so is an account without a report', () => {
    // ann's account is exhausted and she is away, which binds no vendor that names no account.
    const bad = [account({ ownerAway: true, quota: quota({ state: 'exhausted', resetsAt: null }) })];
    const unnamed = runner({ vendors: [vendorSlot({ accountId: null })] });
    expect(usableVendors(snapshot([unnamed], bad), unnamed)).toEqual({
      usable: [{ slot: unnamed.vendors[0], account: null }],
      refused: [],
    });
    // An account the hub has no quota report for.
    expect(judge({ accountId: CODEX_ACCOUNT })).toBeNull();
    // The runner's ceilings still apply, with the utilization unknown.
    expect(judge({ accountId: null, ceilings: { fiveHour: 0, weekly: 0 } }, bad)).toBe('ceiling');
    expect(judge({ accountId: CODEX_ACCOUNT, ceilings: { fiveHour: 0.85, weekly: 0 } })).toBe('ceiling');
  });
});

describe('unknown reset times', () => {
  /** An account exhausted at a limit hit whose reset nobody knows, last reported quotaUnknownMs ago. */
  function unknownReset(vendor: Vendor, overrides: Partial<VendorQuota> = {}, openAttempts = 0): AccountView {
    return account({
      vendor,
      accountId: vendor === 'claude' ? TEST_ACCOUNT_ID : CODEX_ACCOUNT,
      openAttempts,
      quota: quota({
        state: 'exhausted',
        resetsAt: null,
        windows: { fiveHour: 1, weekly: 0.5 },
        updatedAt: NOW - 30 * MINUTE,
        ...overrides,
      }),
    });
  }

  test('an exhausted Claude account allows one probing start quotaUnknownMs after its last report', () => {
    expect(judge({}, [unknownReset('claude')])).toBeNull();
    expect(judge({}, [unknownReset('claude', { updatedAt: NOW - 30 * MINUTE + 1 })])).toBe('exhausted');
  });

  test('while no attempt of that vendor is open on the account', () => {
    expect(judge({}, [unknownReset('claude', {}, 1)])).toBe('exhausted');
  });

  test("the probe reads the limit hit's window as unknown, and the other window keeps its reading", () => {
    // The limit hit left the five-hour window at 1, above every ceiling.
    expect(judge({ ceilings: { fiveHour: 0.85, weekly: 0.85 } }, [unknownReset('claude')])).toBeNull();
    expect(judge({ ceilings: { fiveHour: 0, weekly: 0.85 } }, [unknownReset('claude')])).toBe('ceiling');
    // A weekly window above the ceiling keeps the probe off.
    expect(judge({}, [unknownReset('claude', { windows: { fiveHour: 1, weekly: 0.9 } })])).toBe('ceiling');
  });

  test('a Codex account stays exhausted until a report lifts it', () => {
    const codex = { vendor: 'codex' as const, accountId: CODEX_ACCOUNT };
    expect(judge(codex, [unknownReset('codex')])).toBe('exhausted');
    expect(judge(codex, [unknownReset('codex', { updatedAt: NOW - 10 * HOUR })])).toBe('exhausted');
    const lifted = quota({ state: 'ok', resetsAt: null, windows: { fiveHour: 0.1, weekly: 0.5 }, updatedAt: NOW });
    expect(judge(codex, [account({ ...codex, quota: lifted })])).toBeNull();
  });
});

test('refusals are named', () => {
  expect(PLACEMENT_REFUSALS).toEqual([
    'runner_constraint',
    'vendor_constraint',
    'offline',
    'draining',
    'git',
    'accepting',
    'refused_start',
    'full',
    'not_ready',
    'degraded',
    'exhausted',
    'paid_usage',
    'owner_away',
    'ceiling',
  ]);
});

// ---------------------------------------------------------------------------
// The ready set, preferences and placement (design 6.6 steps 3 to 5, 6.11)
// ---------------------------------------------------------------------------

function candidate(overrides: Partial<TaskCandidate> = {}): TaskCandidate {
  return {
    id: 'T-1',
    status: 'ready',
    priority: 5,
    createdAt: NOW - HOUR,
    ownedPaths: ['src/parser/**'],
    kind: 'code',
    createdBy: 'user:ann',
    nextDispatchAt: null,
    vendorHint: null,
    dependenciesDone: true,
    openAttempt: false,
    dispatchHoldUntil: null,
    counted: 0,
    requirement: null,
    avoidRunner: null,
    readySince: NOW - HOUR,
    ...overrides,
  };
}

const dispatch = { now: NOW, maxAttempts: 3, pathHolders: [] };

describe('isDispatchable', () => {
  test('a ready task with its dependencies done, no open attempt and nothing holding it back qualifies', () => {
    expect(isDispatchable(candidate(), dispatch)).toBe(true);
  });

  test('each condition of the ready set keeps a task out', () => {
    const out: Partial<TaskCandidate>[] = [
      { status: 'claimed' },
      { status: 'blocked' },
      { dependenciesDone: false },
      { openAttempt: true },
      // An agent-config path is for live chats only.
      { ownedPaths: ['.claude/settings.json'] },
      { nextDispatchAt: NOW + 1 },
      { dispatchHoldUntil: NOW + 1 },
      { counted: 3 },
    ];
    for (const overrides of out) {
      expect([overrides, isDispatchable(candidate(overrides), dispatch)]).toEqual([overrides, false]);
    }
    // Times that have come qualify.
    expect(isDispatchable(candidate({ nextDispatchAt: NOW, dispatchHoldUntil: NOW - 1 }), dispatch)).toBe(true);
    expect(isDispatchable(candidate({ counted: 2 }), dispatch)).toBe(true);
    // Greenfield files wait for a runner with the open profile, not for a live chat.
    const workflow = candidate({ ownedPaths: ['.github/workflows/ci.yml'], createdBy: 'agent:A-1' });
    expect(isDispatchable(workflow, dispatch)).toBe(true);
  });

  test('a path holder that names the same @ resource keeps the task out; overlapping files do not', () => {
    const files = [{ id: 'T-2', ownedPaths: ['src/parser/lexer.ts'] }];
    expect(isDispatchable(candidate(), { ...dispatch, pathHolders: files })).toBe(true);
    const resource = [{ id: 'T-2', ownedPaths: ['@stand/payments'] }];
    const stand = candidate({ ownedPaths: ['src/**', '@stand/payments'] });
    expect(isDispatchable(stand, { ...dispatch, pathHolders: resource })).toBe(false);
    // Resources match by their exact name, and the task itself holds nothing against itself.
    const others = [
      { id: 'T-1', ownedPaths: ['@stand/payments'] },
      { id: 'T-3', ownedPaths: ['@stand', '@stand/payments-db'] },
    ];
    const own = candidate({ id: 'T-1', ownedPaths: ['@stand/payments'] });
    expect(isDispatchable(own, { ...dispatch, pathHolders: others })).toBe(true);
  });
});

describe('whyNotDispatchable', () => {
  const why = (overrides: Partial<TaskCandidate>, context: DispatchContext = dispatch) =>
    whyNotDispatchable(candidate(overrides), context);

  test('a task in the ready set has no reason', () => {
    expect(why({})).toBeNull();
    expect(why({ nextDispatchAt: NOW, dispatchHoldUntil: NOW - 1, counted: 2 })).toBeNull();
  });

  test('names the first rule the task fails, in the order the ready set checks them', () => {
    expect(why({ status: 'claimed', dependenciesDone: false })).toBe('it is claimed');
    expect(why({ dependenciesDone: false, openAttempt: true })).toBe('it waits for its dependencies');
    expect(why({ openAttempt: true, counted: 3 })).toBe('its last attempt is still stopping');
    expect(why({ ownedPaths: ['.claude/settings.json'] })).toBe(
      'it owns paths runner agents may not change, so it waits for a live chat',
    );
    const holders = [{ id: 'T-2', ownedPaths: ['src/parser/lexer.ts', '@game-server'] }];
    expect(why({ ownedPaths: ['@game-server'] }, { ...dispatch, pathHolders: holders })).toBe(
      'it waits for the resource @game-server, held by T-2',
    );
    expect(why({ nextDispatchAt: NOW + 90_000 })).toBe('it waits 2 min after an infrastructure failure');
    expect(why({ dispatchHoldUntil: NOW + 1 })).toBe("it waits up to 1 min for a runner's late work");
    expect(why({ counted: 3 })).toBe('it used all 3 of its attempts');
  });
});

describe('waitKind and groupWaits', () => {
  test("each of the scheduler's reasons has its kind", () => {
    const view = snapshot([runner({ id: 'R-1', openAttempts: 2 })]);
    const full = placementWords(view, candidate(), place(view, candidate(), { projectPref: null }).refused);
    expect([full, waitKind(full)]).toEqual(['no runner can take it: R-1 full', 'runners']);
    const reasons: [string, string][] = [
      ['no runner can take it: R-1 offline; R-2 claude quota used up', 'runners'],
      ['no runner can take it: R-1 claude quota used up, codex at its quota ceiling', 'quota'],
      ['it waits up to 40 s for its preferred vendor codex: R-1 codex owner away', 'quota'],
      ['it requires codex: R-1 not the required vendor', 'runners'],
      ['it needs a runner with the open profile (owns AGENTS.md), and no runner has that profile', 'runners'],
      ['no runner with the open profile can take it: R-2 full', 'runners'],
      ['its owned paths overlap those of T-1: it starts once no task without an overlap is waiting', 'overlap'],
      ['it waits for the resource @game-server, held by T-2', 'resource'],
      ['it waits for its dependencies', 'dependencies'],
      ['it waits for a worker slot: the worker target is 2', 'target'],
      ['it waits for a worker slot: AGFLOW_MAX_WORKERS is 6', 'target'],
      ['the project is paused', 'hold'],
      ['it waits 2 min after an infrastructure failure', 'hold'],
      ["it waits for main's check to pass (T-9 fixes it), up to 5 more min", 'hold'],
    ];
    expect(reasons.map(([reason]) => [reason, waitKind(reason)])).toEqual(reasons);
  });

  test('groups by kind in the order the Load page shows them, with a few example tasks each', () => {
    const groups = groupWaits(
      [
        ['T-1', 'it waits for a worker slot: the worker target is 2'],
        ['T-2', 'it waits for its dependencies'],
        ['T-3', 'it waits for a worker slot: the worker target is 2'],
        ['T-4', 'no runner can take it: R-1 full'],
        ['T-5', 'it waits for a worker slot: the worker target is 2'],
      ],
      2,
    );
    expect(groups).toEqual([
      { kind: 'runners', count: 1, examples: ['T-4'] },
      { kind: 'dependencies', count: 1, examples: ['T-2'] },
      { kind: 'target', count: 3, examples: ['T-1', 'T-3'] },
    ]);
    expect(groupWaits([])).toEqual([]);
  });
});

describe('placementWords', () => {
  const view = snapshot([runner()]);

  test("names each runner passed over with its own refusal or its vendors'", () => {
    const refused = [
      { runnerId: 'R-1', vendor: null, refusal: 'full' },
      { runnerId: 'R-2', vendor: 'claude', refusal: 'exhausted' },
      { runnerId: 'R-2', vendor: 'codex', refusal: 'not_ready' },
    ] as const;
    expect(placementWords(view, candidate(), refused)).toBe(
      'no runner can take it: R-1 full; R-2 claude quota used up, codex not ready',
    );
    expect(placementWords(view, candidate(), [])).toBe('no runner can take it: none offers a vendor');
  });

  test('names the vendor the retry ladder asks for', () => {
    const required = candidate({ requirement: { step: 2, vendor: 'codex' } });
    const away = [{ runnerId: 'R-1', vendor: 'codex', refusal: 'owner_away' }] as const;
    const head = 'no runner can take it (the retry ladder asks for codex)';
    expect(placementWords(view, required, away)).toBe(`${head}: R-1 codex owner away`);
    expect(placementWords(view, required, [])).toBe(`${head}: none offers codex`);
  });

  test('a task its vendorHint holds says how long it waits for that vendor, with only that vendor\'s refusals', () => {
    const hinted = candidate({ vendorHint: 'codex', readySince: NOW - 15_000 });
    // R-1 offers only Claude, which takes the task once the wait is over.
    expect(placementWords(view, hinted, [])).toBe('it waits up to 45 s for its preferred vendor codex');
    const refused = [
      { runnerId: 'R-1', vendor: 'codex', refusal: 'exhausted' },
      { runnerId: 'R-1', vendor: 'claude', refusal: 'ceiling' },
      { runnerId: 'R-2', vendor: null, refusal: 'full' },
    ] as const;
    expect(placementWords(view, hinted, refused)).toBe(
      'it waits up to 45 s for its preferred vendor codex: R-1 codex quota used up; R-2 full',
    );
    // Once the wait is over, or when the ladder's requirement binds, as a step-2 one always does, the hint holds
    // nothing.
    const waited = candidate({ vendorHint: 'codex', readySince: NOW - HINT_WAIT_MS });
    expect(placementWords(view, waited, [])).toBe('no runner can take it: none offers a vendor');
    const required = candidate({ vendorHint: 'codex', readySince: NOW, requirement: { step: 2, vendor: 'claude' } });
    expect(placementWords(view, required, [])).toBe(
      'no runner can take it (the retry ladder asks for claude): none offers claude',
    );
  });

  test('a step-3 requirement binds as in place: only while a runner offers its vendor, else the hint holds', () => {
    const requirement = { step: 3, vendor: 'codex' } as const;
    const step3 = candidate({ vendorHint: 'claude', readySince: NOW - 15_000, requirement });
    // R-1 offers only Claude, whose account is used up: the ladder's ask for Codex holds nothing, the hint does.
    const claudeOnly = snapshot([runner()], [account({ quota: quota({ state: 'exhausted' }) })]);
    const unplaced = place(claudeOnly, step3, { projectPref: null });
    expect(unplaced.placement).toBeNull();
    expect(placementWords(claudeOnly, step3, unplaced.refused)).toBe(
      'it waits up to 45 s for its preferred vendor claude: R-1 claude quota used up',
    );
    // With no hint either vendor may take it.
    expect(placementWords(claudeOnly, candidate({ requirement }), unplaced.refused)).toBe(
      'no runner can take it: R-1 claude quota used up',
    );
    // Once a runner offers Codex, the requirement binds, though that runner has no room now.
    const codex = vendorSlot({ vendor: 'codex', accountId: CODEX_ACCOUNT });
    const full = snapshot([runner({ capacity: 1, openAttempts: 1, vendors: [vendorSlot(), codex] })]);
    expect(placementWords(full, step3, place(full, step3, { projectPref: null }).refused)).toBe(
      'no runner can take it (the retry ladder asks for codex): R-1 full',
    );
  });

  test('a task that owns greenfield files says it needs a runner with the open profile', () => {
    // An agent's task that owns AGENTS.md: only a runner with the open profile may take it.
    const greenfield = candidate({ ownedPaths: ['AGENTS.md'], createdBy: 'agent:A-1' });
    const standardOnly = snapshot([runner(), runner({ id: 'R-2', owner: 'bob' })], [account()]);
    // place passes every runner over in silence: none has the profile.
    expect(place(standardOnly, greenfield, { projectPref: null })).toEqual({ placement: null, refused: [] });
    expect(placementWords(standardOnly, greenfield, [])).toBe(
      'it needs a runner with the open profile (owns AGENTS.md), and no runner has that profile',
    );
    // The Load page counts it under runners: a runner with the open profile would take it.
    expect(waitKind(placementWords(standardOnly, greenfield, []))).toBe('runners');
    // With an open runner that cannot take it now, its refusal is named.
    const busy = snapshot([runner(), runner({ id: 'R-2', profile: 'open', capacity: 1, openAttempts: 1 })]);
    const { refused } = place(busy, greenfield, { projectPref: null });
    expect(placementWords(busy, greenfield, refused)).toBe('no runner with the open profile can take it: R-2 full');
  });

  test('every refusal has its words', () => {
    for (const refusal of PLACEMENT_REFUSALS) {
      expect([refusal, PLACEMENT_REFUSAL_WORDS[refusal].length > 0]).toEqual([refusal, true]);
    }
  });
});

test('orderReady orders by priority, then age', () => {
  const tasks = [
    candidate({ id: 'T-1', priority: 5, createdAt: NOW - HOUR }),
    candidate({ id: 'T-2', priority: 1, createdAt: NOW - MINUTE }),
    candidate({ id: 'T-3', priority: 5, createdAt: NOW - 2 * HOUR }),
    candidate({ id: 'T-4', priority: 1, createdAt: NOW - HOUR }),
  ];
  expect(orderReady(tasks).map((task) => task.id)).toEqual(['T-4', 'T-2', 'T-3', 'T-1']);
  // The input stays as it was.
  expect(tasks.map((task) => task.id)).toEqual(['T-1', 'T-2', 'T-3', 'T-4']);
});

describe('preferredVendors', () => {
  const base = {
    requirement: null,
    vendorHint: null,
    projectPref: null,
    now: NOW,
    offered: ['claude', 'codex'] as Vendor[],
    readySince: NOW - HOUR,
  };

  test('with no preference both vendors make one tier, so the accounts decide', () => {
    expect(preferredVendors(base)).toEqual([['claude', 'codex']]);
  });

  test('vendorHint holds the task for HINT_WAIT_MS after it got ready; then the other vendor may take it', () => {
    const hinted = { ...base, vendorHint: 'codex' as const };
    expect(preferredVendors({ ...hinted, readySince: NOW - HINT_WAIT_MS + 1 })).toEqual([['codex']]);
    expect(preferredVendors({ ...hinted, readySince: NOW - HINT_WAIT_MS })).toEqual([['codex'], ['claude']]);
  });

  test('the project preference counts until it expires, the other vendor after it; vendorHint counts first', () => {
    const projectPref = { vendor: 'codex' as const, until: NOW + 1 };
    expect(preferredVendors({ ...base, projectPref })).toEqual([['codex'], ['claude']]);
    expect(preferredVendors({ ...base, projectPref: { ...projectPref, until: NOW } })).toEqual([['claude', 'codex']]);
    expect(preferredVendors({ ...base, projectPref, vendorHint: 'claude' })).toEqual([['claude'], ['codex']]);
  });

  test('the ladder requirement binds before any preference, step 3 only while a runner offers the vendor', () => {
    const step2 = { step: 2 as const, vendor: 'claude' as const };
    expect(preferredVendors({ ...base, vendorHint: 'codex', requirement: step2 })).toEqual([['claude']]);
    expect(preferredVendors({ ...base, requirement: step2, offered: ['codex'] })).toEqual([['claude']]);
    const step3 = { step: 3 as const, vendor: 'claude' as const };
    expect(preferredVendors({ ...base, requirement: step3 })).toEqual([['claude']]);
    expect(preferredVendors({ ...base, requirement: step3, offered: ['codex'] })).toEqual([['claude', 'codex']]);
  });

  test('the requirement lapses vendorRequirementMs after the last attempt ended', () => {
    const ended = { number: 1, runnerId: 'R-1', failureClass: 'agent' as const, vendor: 'claude' as const };
    const options = { ladderFloor: 0, vendorRequirementMs: 10 * MINUTE };
    const requirementAt = (now: number) =>
      vendorRequirement([{ ...ended, endedAt: NOW - 10 * MINUTE + 1 }], { ...options, now });
    expect(preferredVendors({ ...base, requirement: requirementAt(NOW) })).toEqual([['claude']]);
    expect(preferredVendors({ ...base, requirement: requirementAt(NOW + 1) })).toEqual([['claude', 'codex']]);
  });
});

describe('runner preference', () => {
  const view = (overrides: Partial<Parameters<typeof runnerToAvoid>[0][number]> = {}) => ({
    number: 1,
    runnerId: 'R-1',
    failureClass: 'agent' as const,
    finalPushFailed: false,
    ...overrides,
  });

  test("the runner of the task's last agent, review or infra ending is avoided, unless its final push failed", () => {
    expect(runnerToAvoid([])).toBeNull();
    for (const failureClass of ['agent', 'review', 'infra'] as const) {
      expect(runnerToAvoid([view({ failureClass })])).toBe('R-1');
    }
    expect(runnerToAvoid([view({ finalPushFailed: true })])).toBeNull();
    // The last such ending counts; endings of no class are passed over.
    const attempts = [
      view({ number: 1, runnerId: 'R-1' }),
      view({ number: 2, runnerId: 'R-2', failureClass: 'infra' }),
      view({ number: 3, runnerId: 'R-3', failureClass: null }),
    ];
    expect(runnerToAvoid(attempts)).toBe('R-2');
    expect(runnerToAvoid([...attempts, view({ number: 4, runnerId: null })])).toBeNull();
  });

  test('orderRunners: not the avoided runner, then AC power, then most free slots, then lowest id', () => {
    const battery = { source: 'battery' as const, batteryPercent: 80, lowPowerMode: false };
    const runners = [
      runner({ id: 'R-10', openAttempts: 1 }),
      runner({ id: 'R-2', openAttempts: 1 }),
      runner({ id: 'R-3', capacity: 4 }),
      runner({ id: 'R-4', capacity: 8, power: battery }),
      runner({ id: 'R-5', capacity: 8 }),
    ];
    expect(orderRunners(runners, null).map((one) => one.id)).toEqual(['R-5', 'R-3', 'R-2', 'R-10', 'R-4']);
    expect(orderRunners(runners, 'R-5').map((one) => one.id)).toEqual(['R-3', 'R-2', 'R-10', 'R-4', 'R-5']);
  });

  test('workerSlotsFree keeps running workers below worker_target, or maxWorkers without one', () => {
    expect(workerSlotsFree({ workerTarget: null, maxWorkers: 4, runningWorkers: 1 })).toBe(3);
    expect(workerSlotsFree({ workerTarget: 2, maxWorkers: 4, runningWorkers: 1 })).toBe(1);
    expect(workerSlotsFree({ workerTarget: 0, maxWorkers: 4, runningWorkers: 0 })).toBe(0);
    expect(workerSlotsFree({ workerTarget: 1, maxWorkers: 4, runningWorkers: 3 })).toBe(0);
  });
});

describe('place', () => {
  const codexSlot = vendorSlot({ vendor: 'codex', accountId: CODEX_ACCOUNT });
  const codexQuota = quota({ windows: { fiveHour: 0.1, weekly: 0.1 } });
  const codexAccount = account({ vendor: 'codex', accountId: CODEX_ACCOUNT, quota: codexQuota });
  const both = (overrides: Partial<RunnerSlot> = {}) => runner({ vendors: [vendorSlot(), codexSlot], ...overrides });
  const noPref = { projectPref: null };

  test('places the task on the preferred vendor and the best runner for it', () => {
    const view = snapshot([both({ id: 'R-1' }), both({ id: 'R-2', capacity: 4 })], [account(), codexAccount]);
    // Neither account has an open attempt, and Codex's is the less used (0.1 against 0.2).
    const placement = { runnerId: 'R-2', vendor: 'codex' as const, account: codexAccount };
    expect(place(view, candidate(), noPref).placement).toEqual(placement);
    const hinted = place(view, candidate({ vendorHint: 'claude' }), noPref).placement;
    expect([hinted?.runnerId, hinted?.vendor]).toEqual(['R-2', 'claude']);
    const avoided = place(view, candidate({ avoidRunner: 'R-2' }), noPref).placement;
    expect([avoided?.runnerId, avoided?.vendor]).toEqual(['R-1', 'codex']);
    const preferred = place(view, candidate(), { projectPref: { vendor: 'claude', until: NOW + HOUR } }).placement;
    expect(preferred?.vendor).toBe('claude');
  });

  test('falls back to the next vendor when the preferred one is usable nowhere', () => {
    const view = snapshot([both()], [account(), { ...codexAccount, ownerAway: true }]);
    const { placement, refused } = place(view, candidate(), noPref);
    expect([placement?.runnerId, placement?.vendor]).toEqual(['R-1', 'claude']);
    expect(refused).toEqual([{ runnerId: 'R-1', vendor: 'codex', refusal: 'owner_away' }]);
  });

  test('a binding requirement places nothing when its vendor is usable nowhere, and names every refusal', () => {
    const away = { ...codexAccount, ownerAway: true };
    const view = snapshot([both(), runner({ id: 'R-2', state: 'offline' })], [account(), away]);
    const required = candidate({ requirement: { step: 2, vendor: 'codex' } });
    expect(place(view, required, noPref)).toEqual({
      placement: null,
      refused: [
        { runnerId: 'R-2', vendor: null, refusal: 'offline' },
        { runnerId: 'R-1', vendor: 'codex', refusal: 'owner_away' },
      ],
    });
  });

  test('step 3 does not bind when no online runner offers its vendor', () => {
    const view = snapshot([runner()], [account()]);
    const required = candidate({ requirement: { step: 3, vendor: 'codex' } });
    expect(place(view, required, noPref).placement?.vendor).toBe('claude');
  });

  test('no candidate runner: no placement', () => {
    const view = snapshot([runner({ openAttempts: 2 })], [account()]);
    expect(place(view, candidate(), noPref)).toEqual({
      placement: null,
      refused: [{ runnerId: 'R-1', vendor: null, refusal: 'full' }],
    });
  });

  test('a task that owns greenfield files goes only to a runner with the open profile', () => {
    const owner = candidate({ ownedPaths: ['.env.example', 'src/**'], createdBy: 'agent:A-1' });
    // R-1 has more free slots, so an ordinary task goes there.
    const view = snapshot([runner({ id: 'R-1', capacity: 8 }), runner({ id: 'R-2', profile: 'open' })], [account()]);
    expect(place(view, candidate(), noPref).placement?.runnerId).toBe('R-1');
    expect(place(view, owner, noPref).placement?.runnerId).toBe('R-2');
    // Without an open runner it waits, refused by nothing on the others.
    expect(place(snapshot([runner()], [account()]), owner, noPref)).toEqual({ placement: null, refused: [] });
    const full = snapshot([runner(), runner({ id: 'R-2', profile: 'open', openAttempts: 2 })], [account()]);
    expect(place(full, owner, noPref)).toEqual({
      placement: null,
      refused: [{ runnerId: 'R-2', vendor: null, refusal: 'full' }],
    });
  });

  test("open runners take a greenfield task in the accounts' order, and a role's limit on any runner holds", () => {
    const owner = candidate({ ownedPaths: ['AGENTS.md'], createdBy: 'agent:A-1' });
    const runners = [
      runner({ id: 'R-1', profile: 'open' }),
      runner({ id: 'R-2', owner: 'bob', profile: 'open' }),
      runner({ id: 'R-3', capacity: 8 }),
    ];
    // ann's account has an open attempt and bob's none, so bob's open runner takes it before ann's R-1.
    const view = snapshot(runners, [account({ openAttempts: 1 }), account({ owner: 'bob' })]);
    expect(place(view, owner, noPref).placement?.runnerId).toBe('R-2');
    // A worker's limit met on ann's standard runner holds on her open one, which is logged in to the same account.
    const limited = snapshot(
      [
        runner({ id: 'R-1', vendors: [vendorSlot({ limitedUntil: { worker: NOW + 1 } })] }),
        runner({ id: 'R-2', profile: 'open' }),
      ],
      [account()],
    );
    expect(place(limited, owner, noPref)).toEqual({
      placement: null,
      refused: [{ runnerId: 'R-2', vendor: 'claude', refusal: 'exhausted' }],
    });
  });
});

describe('place over accounts', () => {
  const codexSlot = vendorSlot({ vendor: 'codex', accountId: CODEX_ACCOUNT });
  const noPref = { projectPref: null };
  /** ann's R-1 and bob's R-2, each logged in to its owner's Claude and Codex accounts. */
  const laptops = () => [
    runner({ id: 'R-1', vendors: [vendorSlot(), codexSlot] }),
    runner({ id: 'R-2', owner: 'bob', vendors: [vendorSlot(), codexSlot] }),
  ];
  const used = (fiveHour: number, weekly: number) => quota({ windows: { fiveHour, weekly } });

  test('without a preference the account with the fewest open attempts takes the task, then the least used one', () => {
    const accounts = [
      account({ openAttempts: 1, quota: used(0.1, 0.1) }),
      account({ vendor: 'codex', accountId: CODEX_ACCOUNT, quota: used(0.6, 0.2) }),
      account({ owner: 'bob', quota: used(0.3, 0.4) }),
      account({ owner: 'bob', vendor: 'codex', accountId: CODEX_ACCOUNT, openAttempts: 2 }),
    ];
    const view = snapshot(laptops(), accounts);
    // ann's Codex and bob's Claude have none open; bob's is the less used (its larger window 0.4 against 0.6).
    expect(place(view, candidate(), noPref).placement).toMatchObject({ runnerId: 'R-2', vendor: 'claude' });
    (accounts[2] as AccountView).openAttempts = 1;
    expect(place(view, candidate(), noPref).placement).toMatchObject({ runnerId: 'R-1', vendor: 'codex' });
  });

  test("a tick's placements spread over all four accounts at once", () => {
    const view = snapshot(laptops(), [
      account(),
      account({ vendor: 'codex', accountId: CODEX_ACCOUNT }),
      account({ owner: 'bob' }),
      account({ owner: 'bob', vendor: 'codex', accountId: CODEX_ACCOUNT }),
    ]);
    const placed: string[] = [];
    for (let n = 0; n < 4; n++) {
      const { placement } = place(view, candidate(), noPref);
      if (!placement?.account) throw new Error('no placement');
      // As the scheduler counts each placement of its tick.
      placement.account.openAttempts += 1;
      const placedOn = view.runners.find((one) => one.id === placement.runnerId) as RunnerSlot;
      placedOn.openAttempts += 1;
      placed.push(`${placement.account.owner} ${placement.vendor}`);
    }
    expect(placed.sort()).toEqual(['ann claude', 'ann codex', 'bob claude', 'bob codex']);
  });

  test('the runner to avoid comes before the accounts: its emptier account is passed over', () => {
    const view = snapshot(laptops(), [account(), account({ owner: 'bob', openAttempts: 1 })]);
    const required = { requirement: { step: 2 as const, vendor: 'claude' as const } };
    expect(place(view, candidate(required), noPref).placement?.runnerId).toBe('R-1');
    expect(place(view, candidate({ ...required, avoidRunner: 'R-1' }), noPref).placement?.runnerId).toBe('R-2');
  });

  test('a hint wins over emptier accounts while a runner can take its vendor', () => {
    const busyCodex = account({ vendor: 'codex', accountId: CODEX_ACCOUNT, openAttempts: 3 });
    const view = snapshot(laptops(), [account(), busyCodex]);
    expect(place(view, candidate({ vendorHint: 'codex' }), noPref).placement).toMatchObject({ vendor: 'codex' });
  });

  test('a hinted vendor no runner can take holds the task HINT_WAIT_MS after it got ready, then the other may', () => {
    const exhausted = account({ vendor: 'codex', accountId: CODEX_ACCOUNT, quota: quota({ state: 'exhausted' }) });
    const view = snapshot([runner({ vendors: [vendorSlot(), codexSlot] })], [account(), exhausted]);
    const hinted = candidate({ vendorHint: 'codex', readySince: NOW - HINT_WAIT_MS + 1 });
    const waiting = place(view, hinted, noPref);
    expect(waiting.placement).toBeNull();
    expect(waiting.refused).toEqual([{ runnerId: 'R-1', vendor: 'codex', refusal: 'exhausted' }]);
    const later = place(view, { ...hinted, readySince: NOW - HINT_WAIT_MS }, noPref).placement;
    expect(later).toMatchObject({ runnerId: 'R-1', vendor: 'claude' });
  });
});

describe('placeLead', () => {
  const codexSlot = vendorSlot({ vendor: 'codex', accountId: CODEX_ACCOUNT });
  const battery = { source: 'battery' as const, batteryPercent: 80, lowPowerMode: false };

  test('prefers Claude, then AC power, then free slots', () => {
    const view = snapshot(
      [
        runner({ id: 'R-1', vendors: [codexSlot], capacity: 8 }),
        runner({ id: 'R-2', power: battery, capacity: 8 }),
        runner({ id: 'R-3' }),
        runner({ id: 'R-4', capacity: 4 }),
      ],
      [account()],
    );
    expect(placeLead(view, { rotatingFrom: null }).placement).toMatchObject({ runnerId: 'R-4', vendor: 'claude' });
    // Without Claude anywhere, Codex.
    const codexOnly = snapshot([runner({ vendors: [codexSlot] })]);
    expect(placeLead(codexOnly, { rotatingFrom: null }).placement).toMatchObject({ runnerId: 'R-1', vendor: 'codex' });
  });

  test('a rotation prefers the runner the lead ran on', () => {
    const view = snapshot([runner({ id: 'R-1', capacity: 8 }), runner({ id: 'R-2', power: battery })], [account()]);
    expect(placeLead(view, { rotatingFrom: 'R-2' }).placement?.runnerId).toBe('R-2');
    expect(placeLead(view, { rotatingFrom: null }).placement?.runnerId).toBe('R-1');
  });

  test('Claude comes before the runner the lead ran on', () => {
    const view = snapshot([runner({ id: 'R-1', vendors: [codexSlot] }), runner({ id: 'R-2' })], [account()]);
    expect(placeLead(view, { rotatingFrom: 'R-1' }).placement).toMatchObject({ runnerId: 'R-2', vendor: 'claude' });
  });

  test('a tie goes to the lowest runner id', () => {
    const view = snapshot([runner({ id: 'R-10' }), runner({ id: 'R-2' })], [account()]);
    expect(placeLead(view, { rotatingFrom: null }).placement?.runnerId).toBe('R-2');
  });

  test("Claude's lead limit sends the lead to Codex, while a worker may still use Claude", () => {
    const limited = vendorSlot({ limitedUntil: { lead: NOW + HOUR } });
    const view = snapshot([runner({ vendors: [limited, codexSlot] })], [account()]);
    expect(placeLead(view, { rotatingFrom: null }).placement).toMatchObject({ runnerId: 'R-1', vendor: 'codex' });
    expect(place(view, candidate({ vendorHint: 'claude' }), { projectPref: null }).placement?.vendor).toBe('claude');
  });

  test("a strong task runs on the lead's model, so the lead's limit holds for it and a worker's does not", () => {
    const tiers = ['strong', 'standard', undefined] as const;
    expect(tiers.map((tier) => modelClass('worker', tier))).toEqual(['lead', 'worker', 'worker']);
    expect(tiers.map((tier) => modelClass('lead', tier))).toEqual(['lead', 'lead', 'lead']);
    const strong = candidate({ vendorHint: 'claude', tier: 'strong' });
    const standard = candidate({ vendorHint: 'claude' });
    const leadLimited = snapshot([runner({ vendors: [vendorSlot({ limitedUntil: { lead: NOW + HOUR } })] })]);
    expect(place(leadLimited, strong, { projectPref: null })).toEqual({
      placement: null,
      refused: [{ runnerId: 'R-1', vendor: 'claude', refusal: 'exhausted' }],
    });
    expect(place(leadLimited, standard, { projectPref: null }).placement?.vendor).toBe('claude');
    const workerLimited = snapshot([runner({ vendors: [vendorSlot({ limitedUntil: { worker: NOW + HOUR } })] })]);
    expect(place(workerLimited, strong, { projectPref: null }).placement?.vendor).toBe('claude');
    expect(place(workerLimited, standard, { projectPref: null }).placement).toBeNull();
  });

  test('a lead takes no slot: a full runner takes it', () => {
    const view = snapshot([runner({ capacity: 2, openAttempts: 2 })], [account()]);
    expect(placeLead(view, { rotatingFrom: null })).toEqual({
      placement: { runnerId: 'R-1', vendor: 'claude', account: account() },
      refused: [],
    });
  });

  test('every refusal is named when no runner can take the lead', () => {
    const view = snapshot([runner({ draining: true })], [account()]);
    expect(placeLead(view, { rotatingFrom: null })).toEqual({
      placement: null,
      refused: [{ runnerId: 'R-1', vendor: null, refusal: 'draining' }],
    });
  });
});

// A runner's advertised list is the only source of vendor slots, including on older hubs.
test.each(['claude', 'codex'] as const)('placement uses only advertised vendor %s', (vendor) => {
  const other: Vendor = vendor === 'claude' ? 'codex' : 'claude';
  const view = snapshot([runner({ vendors: [vendorSlot({ vendor })] })]);
  const project = { projectPref: { vendor: other, until: NOW + HOUR } };
  expect(place(view, candidate(), project).placement?.vendor).toBe(vendor);
  expect(placeLead(view, { rotatingFrom: null }).placement?.vendor).toBe(vendor);
  expect(place(view, candidate({ vendorHint: other, readySince: NOW }), project).placement).toBeNull();
  expect(place(view, candidate({ requirement: { step: 2, vendor: other } }), project).placement).toBeNull();
});

describe('a task model and the project levels', () => {
  const both = () => runner({ vendors: [vendorSlot(), vendorSlot({ vendor: 'codex' })] });

  test("a task's model binds it to that model's vendor, over its hint, the ladder and the project's preference", () => {
    expect(['claude-opus-5-5', 'claude-haiku-5-5', 'gpt-6.1-sol', 'o9'].map(modelVendor)).toEqual([
      'claude',
      'claude',
      'codex',
      'codex',
    ]);
    const view = snapshot([both()]);
    const project = { projectPref: { vendor: 'claude' as const, until: NOW + HOUR } };
    const codexTask = candidate({ model: 'gpt-6.1-sol', vendorHint: 'claude', requirement: { step: 3, vendor: 'claude' } });
    expect(place(view, codexTask, project).placement?.vendor).toBe('codex');
    expect(place(view, candidate({ model: 'claude-opus-5-5', vendorHint: 'codex' }), project).placement?.vendor).toBe(
      'claude',
    );
    // With no runner offering its vendor, it waits rather than run elsewhere.
    const claudeOnly = snapshot([runner()]);
    const result = place(claudeOnly, candidate({ model: 'gpt-6.1-sol' }), { projectPref: null });
    expect(result).toEqual({
      placement: null,
      refused: [{ runnerId: 'R-1', vendor: 'claude', refusal: 'vendor_constraint' }],
    });
    expect(taskPlacementRefusal({ placement: null, model: 'gpt-6.1-sol' }, runner(), 'claude')).toBe('vendor_constraint');
  });

  test("a task's model is kept off an account its own limit holds, whatever the model class's limit", () => {
    const limited = snapshot([runner({ vendors: [vendorSlot({ limitedUntil: { 'claude-opus-5-5': NOW + HOUR } })] })]);
    expect(place(limited, candidate({ model: 'claude-opus-5-5' }), { projectPref: null })).toEqual({
      placement: null,
      refused: [{ runnerId: 'R-1', vendor: 'claude', refusal: 'exhausted' }],
    });
    expect(place(limited, candidate({ model: 'claude-sonnet-5-5' }), { projectPref: null }).placement?.vendor).toBe(
      'claude',
    );
    const workerLimited = snapshot([runner({ vendors: [vendorSlot({ limitedUntil: { worker: NOW + HOUR } })] })]);
    expect(place(workerLimited, candidate({ model: 'claude-opus-5-5' }), { projectPref: null }).placement).not.toBeNull();
  });

  test("a limit is kept under the runner's own model id, so a task naming that model meets it, and the other way round", () => {
    const models = { lead: 'claude-opus-5-5', worker: 'claude-sonnet-5-5' };
    expect(modelKey(null, { role: 'worker', vendor: 'claude', tier: 'strong' }, models)).toBe('claude-opus-5-5');
    expect(modelKey(null, { role: 'worker', vendor: 'claude' }, models)).toBe('claude-sonnet-5-5');
    expect(modelKey(null, { role: 'worker', vendor: 'claude', model: 'claude-haiku-5-5' }, models)).toBe('claude-haiku-5-5');
    // A strong task met the Opus limit: a task naming Opus stays off the account, a standard one does not.
    const opus = snapshot([runner({ vendors: [vendorSlot({ models, limitedUntil: { 'claude-opus-5-5': NOW + HOUR } })] })]);
    expect(place(opus, candidate({ model: 'claude-opus-5-5' }), { projectPref: null }).placement).toBeNull();
    expect(place(opus, candidate({ tier: 'strong' }), { projectPref: null }).placement).toBeNull();
    expect(place(opus, candidate(), { projectPref: null }).placement?.vendor).toBe('claude');
    expect(placeLead(opus, { rotatingFrom: null }).placement).toBeNull();
    // A task naming Sonnet met its limit: a standard task, on the runner's Sonnet, stays off too, and the slots count
    // it as unusable for a worker (usableVendors' default).
    const sonnet = snapshot([runner({ vendors: [vendorSlot({ models, limitedUntil: { 'claude-sonnet-5-5': NOW + HOUR } })] })]);
    expect(place(sonnet, candidate(), { projectPref: null }).placement).toBeNull();
    expect(usableVendors(sonnet, sonnet.runners[0]!).refused).toEqual([
      { runnerId: 'R-1', vendor: 'claude', refusal: 'exhausted' },
    ]);
    expect(place(sonnet, candidate({ tier: 'strong' }), { projectPref: null }).placement?.vendor).toBe('claude');
  });

  test("the project's models resolve by model class and vendor, and their limits hold placement", () => {
    const levels: AgentLevels = {
      models: { worker: { claude: 'claude-sonnet-5-5' }, lead: { codex: 'gpt-6.1-sol' } },
      effort: { worker: null, lead: 'high' },
    };
    const resolve = (role: 'worker' | 'lead', vendor: Vendor, tier?: 'strong', model?: string) =>
      resolveModel(levels, { role, vendor, tier, model });
    expect([
      resolve('worker', 'claude'),
      resolve('worker', 'codex'),
      resolve('worker', 'codex', 'strong'),
      resolve('lead', 'codex'),
      resolve('lead', 'claude'),
      resolve('worker', 'claude', 'strong', 'claude-opus-5-5'),
    ]).toEqual(['claude-sonnet-5-5', null, 'gpt-6.1-sol', 'gpt-6.1-sol', null, 'claude-opus-5-5']);
    expect(resolveModel(null, { role: 'worker', vendor: 'claude' })).toBeNull();
    expect(modelKey(levels, { role: 'worker', vendor: 'codex' })).toBe('worker');
    expect(modelKey(levels, { role: 'worker', vendor: 'claude' })).toBe('claude-sonnet-5-5');
    const limited = { ...snapshot([runner({ vendors: [vendorSlot({ limitedUntil: { 'claude-sonnet-5-5': NOW + HOUR } })] })]), levels };
    expect(place(limited, candidate(), { projectPref: null }).placement).toBeNull();
    // A strong task runs on the lead's model, none for Claude here: the runner's lead model, under the class key.
    expect(place(limited, candidate({ tier: 'strong' }), { projectPref: null }).placement?.vendor).toBe('claude');
    expect(place({ ...limited, levels: null }, candidate(), { projectPref: null }).placement?.vendor).toBe('claude');
    const leadLimited = { ...snapshot([both()]), levels };
    leadLimited.runners[0]!.vendors[1]!.limitedUntil = { 'gpt-6.1-sol': NOW + HOUR };
    leadLimited.runners[0]!.vendors[0]!.limitedUntil = { lead: NOW + HOUR };
    expect(placeLead(leadLimited, { rotatingFrom: null }).placement).toBeNull();
  });
});

describe('hard task placement', () => {
  test('an explicit required vendor overrides the automatic retry rotation and soft hint', () => {
    const view = snapshot([runner({ vendors: [vendorSlot(), vendorSlot({ vendor: 'codex' })] })]);
    const task = candidate({ placement: { vendor: 'claude' }, vendorHint: 'codex', requirement: { step: 3, vendor: 'codex' } });
    expect(place(view, task, { projectPref: null }).placement?.vendor).toBe('claude');
  });

  test('missing pinned runners have an actionable wait reason', () => {
    const view = snapshot([runner()]);
    const missing = candidate({ placement: { runnerIds: ['R-99'] } });
    const result = place(view, missing, { projectPref: null });
    expect(result.placement).toBeNull();
    expect(placementWords(view, missing, result.refused)).toContain('required runner(s): R-99');

  });
});
