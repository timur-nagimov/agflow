import { describe, expect, test } from 'bun:test';
import {
  type BlockedKind,
  NO_TESTS_LINE,
  PROTOCOL_VERSION,
  SPEC_LEVELS_PROTOCOL,
  type ProjectFormat,
  type RawRunnerEvent,
  type SubmissionCheck,
  type Task,
  type TaskStatus,
} from '@agflow/core';
import { getAttempt, updateAttempt } from '../src/attempt-store';
import { RUNNER_BRIEF_LIMIT, buildBrief, composeTaskPack, situationReport } from '../src/brief';
import { type HubContext, tx } from '../src/context';
import { ensureDemoCheck } from '../src/demo-check';
import { applyRunnerEvents } from '../src/events-in';
import { updateGoal } from '../src/goal';
import { listMessages, sendMessage } from '../src/messages';
import { setDeadline } from '../src/project';
import { projectFormat, setProjectFormat } from '../src/project-format';
import { resetProject } from '../src/reset';
import { setSecret } from '../src/secrets';
import { requestSubmission } from '../src/submissions';
import { nudgeIdleLead, readySet, runTick, withWaitReason } from '../src/scheduler';
import { getTask, heldPaths, listTasks, move, overlappingPathHolder, pathHolders } from '../src/task-store';
import { cancelTask, claimTask, createTasks, submitTask } from '../src/tasks';
import {
  type RunnerAttempt,
  addAgent,
  addLeadNote,
  addRunner,
  addRunnerAttempt,
  addRunnerLead,
  createTestContext,
  newTask,
} from './helpers';
import { createTestHub } from './http-helpers';

/** The text of one section, from its heading up to the next section. */
function section(brief: string, heading: string): string {
  const start = brief.indexOf(`${heading}\n`);
  if (start === -1) throw new Error(`no section ${heading}`);
  const end = brief.indexOf('\n\n## ', start);
  return brief.slice(start, end === -1 ? undefined : end);
}

/**
 * A successor runner lead's brief on a busy board, as brief.test.ts builds it: the deployed settings, a short goal, a
 * deadline, four rules of about 500 characters, the longest lead handoff of a real run and a full situation report;
 * and as many secrets as asked, which the lead's brief leaves out.
 */
function busyLeadBrief(format: ProjectFormat, secrets = 0): { brief: string; report: string } {
  const { ctx } = createTestContext({ autoAccept: true, autoMerge: true, review: true });
  setProjectFormat(ctx, format, 'user:alice');
  for (let n = 0; n < secrets; n++) setSecret(ctx, { name: `GAME_SECRET_${n}`, value: 'v', file: n % 2 === 1 }, 'user:alice');
  const goal = (version: number) => `Build what SPEC.md describes. ${'g'.repeat(270 + version)}`;
  updateGoal(ctx, { text: goal(0), baseVersion: 0 }, 'user:alice');
  setDeadline(ctx, ctx.now() + 6 * 60 * 60_000, 'user:alice');
  for (let i = 1; i <= 4; i++) {
    sendMessage(ctx, { from: 'user:alice', to: 'all', body: `Rule ${i}. ${'r'.repeat(490)}`, standingRule: true });
  }
  const first = addRunnerLead(ctx);
  updateAttempt(ctx, first.attempt.id, { status: 'ended', endReason: 'rotated', endedAt: ctx.now() });
  addLeadNote(ctx, { author: `agent:${first.agent.id}`, attemptId: first.attempt.id, body: 'h'.repeat(3939) });
  const worker = addAgent(ctx, 'bob');
  const long = (n: number) => newTask({ title: `${'A task with a long title '.repeat(3)}${n}` });
  const older = createTasks(ctx, Array.from({ length: 8 }, (_, n) => long(n)), 'user:alice');
  updateGoal(ctx, { text: goal(1), baseVersion: 1 }, 'user:alice');
  const newer = createTasks(ctx, Array.from({ length: 8 }, (_, n) => long(n + 8)), 'user:alice');
  for (const task of [...older, ...newer].slice(0, 10)) {
    claimTask(ctx, task.id, worker);
    submitTask(ctx, task.id, worker, { summary: 'done', evidence: [] });
  }
  const next = addRunnerLead(ctx);
  ctx.db.query('UPDATE runners SET protocol = $p WHERE id = $id').run({ p: PROTOCOL_VERSION, id: next.agent.runnerId });
  return { brief: buildBrief(ctx, next.agent), report: situationReport(ctx) };
}

describe('the project format', () => {
  test('is product until set, follows the newest project.format_set, and tells the lead of a change', () => {
    const { ctx } = createTestContext();
    expect(projectFormat(ctx)).toBe('product');
    expect(setProjectFormat(ctx, 'game', 'user:alice')).toBe('game');
    expect(projectFormat(ctx)).toBe('game');
    // The same format again records nothing and says nothing.
    setProjectFormat(ctx, 'game', 'user:alice');
    setProjectFormat(ctx, 'ops', 'user:bob');
    expect(projectFormat(ctx)).toBe('ops');
    const events = ctx.db.query("SELECT actor, data FROM events WHERE type = 'project.format_set' ORDER BY id").all();
    expect(events).toEqual([
      { actor: 'user:alice', data: JSON.stringify({ format: 'game' }) },
      { actor: 'user:bob', data: JSON.stringify({ format: 'ops' }) },
    ]);
    const told = listMessages(ctx, { target: 'lead' }).map((message) => message.body);
    expect(told).toHaveLength(2);
    expect(told).toContainEqual(expect.stringContaining("The project's format is now ops."));
    // A runner lead's brief came with its attempt: it reads the new lines now, not at its next rotation.
    for (const body of told) expect(body).toContain('call `get_brief` to read them now');
  });
});

/** The runner protocol whose bridge first knows the task kind ops (v0.4.0's). */
const OPS_PROTOCOL = SPEC_LEVELS_PROTOCOL;

/** A runner lead's brief in a project of the format, on a runner of the protocol. */
function leadBrief(format: ProjectFormat, protocol = OPS_PROTOCOL, config: Parameters<typeof createTestContext>[0] = {}) {
  const { ctx } = createTestContext(config);
  setProjectFormat(ctx, format, 'user:alice');
  const { agent } = addRunnerLead(ctx);
  ctx.db.query('UPDATE runners SET protocol = $p WHERE id = $id').run({ p: protocol, id: agent.runnerId });
  return buildBrief(ctx, agent);
}

describe("the lead's guide per format", () => {
  test('a game and an ops hackathon replace the product-only lines, and keep the general lines', () => {
    const briefs = Object.fromEntries(
      (['product', 'game', 'ops'] as const).map((format) => [format, leadBrief(format)]),
    ) as Record<ProjectFormat, string>;
    const productOnly = [
      '- First plan one skeleton task that the others depend on',
      'demo polish, then new features a jury would notice',
      'Post a checklist of its requirements once as a goal note',
      '- Give every shared file (router, settings, navigation, manifest) one owner',
    ];
    for (const line of productOnly) expect(briefs.product).toContain(line);
    for (const format of ['game', 'ops'] as const) {
      expect([format, productOnly.filter((line) => briefs[format].includes(line))]).toEqual([format, []]);
      // The general lines stay, the checklist's and the shared files' without what only a product has.
      for (const general of [
        '- Before you plan, read the whole goal with `get_goal` and SPEC.md in the repository.\n',
        '- An acceptance criterion is a result a stranger can check',
        '- Keep as many ready, independent tasks',
        '- Give every shared file one owner; name in the objective any line a task must add to one.\n',
      ]) {
        expect([format, general, briefs[format].includes(general)]).toEqual([format, general, true]);
      }
    }
    expect(briefs.game).toContain("- Game hackathon: a bot plays via the organisers' API; only its leaderboard score counts.");
    expect(briefs.game).toContain('- Every task that plays owns `@game`: agflow runs one at a time');
    expect(briefs.game).toContain('- Keep one player task running while games run');
    expect(briefs.game).toContain('For the finals, switch to the final server and fix only crashes.');
    expect(briefs.ops).toContain('- Live-operations hackathon');
    expect(briefs.ops).toContain('- Plan tasks of kind ops: each investigates or fixes one symptom');
    expect(briefs.ops).toContain('- First plan a survey');
    expect(briefs.ops).toContain('- Fix in this order: restore service');
    expect(briefs.ops).not.toContain('Game hackathon');
    expect(briefs.game).not.toContain('Live-operations');
  });

  test('an ops lead hears that ops tasks skip the no-tests rule and review; one on an older runner plans kind code', () => {
    const on = { autoAccept: true, review: true };
    const accept = '- Ops tasks are accepted though their check ran no tests';
    expect(leadBrief('ops', OPS_PROTOCOL, on)).toContain(`${accept}, and get no review.\n`);
    expect(leadBrief('ops', OPS_PROTOCOL, { autoAccept: true })).toContain(`${accept}.\n`);
    expect(leadBrief('ops', OPS_PROTOCOL)).not.toContain(accept);
    for (const format of ['product', 'game'] as const) expect(leadBrief(format, OPS_PROTOCOL, on)).not.toContain(accept);
    // A v0.3.0 runner's bridge refuses kind ops before the call reaches the hub.
    const old = leadBrief('ops', 4, on);
    expect(old).toContain('- Plan tasks of kind code: each investigates or fixes one symptom');
    expect(old).not.toContain('kind ops');
    expect(old).not.toContain(accept);
  });

  test("no format's lead guide is longer than a product's, with the settings on or off and on any runner", () => {
    for (const on of [true, false]) {
      const config = { autoAccept: on, autoMerge: on, review: on };
      const product = section(leadBrief('product', OPS_PROTOCOL, config), '## Your duties as lead').length;
      for (const format of ['game', 'ops'] as const) {
        for (const protocol of [4, OPS_PROTOCOL]) {
          const guide = section(leadBrief(format, protocol, config), '## Your duties as lead').length;
          expect([format, on, protocol, guide <= product]).toEqual([format, on, protocol, true]);
        }
      }
    }
  });

  test("a successor lead's brief on a busy board does not grow in any format: the same newest rules fit", () => {
    const product = busyLeadBrief('product');
    const productRules = section(product.brief, '## Standing rules from people').length;
    for (const format of ['product', 'game', 'ops'] as const) {
      for (const secrets of [0, 4]) {
        const { brief, report } = busyLeadBrief(format, secrets);
        const name = `${format}, ${secrets} secrets`;
        expect([name, brief.length <= RUNNER_BRIEF_LIMIT]).toEqual([name, true]);
        expect([name, brief.includes(`\n\n${report}\n\n## Messages`)]).toEqual([name, true]);
        const rules = section(brief, '## Standing rules from people');
        expect([name, rules.match(/Rule \d/g)]).toEqual([name, ['Rule 4', 'Rule 3']]);
        // The rules get at least the room they get in a product's brief.
        expect([name, rules.length >= productRules]).toEqual([name, true]);
      }
    }
  });
});

describe('the format routes and the project reset', () => {
  test('anyone signed in reads the format; people at the web page change it; an agent may not', async () => {
    const hub = createTestHub();
    expect(await hub.call('GET', '/api/project/format', { user: 'alice' })).toMatchObject({
      status: 200,
      json: { format: 'product' },
    });
    const put = await hub.call('PUT', '/api/project/format', { user: 'alice', via: 'web', body: { format: 'game' } });
    expect(put).toMatchObject({ status: 200, json: { format: 'game' } });
    expect(projectFormat(hub.ctx)).toBe('game');
    const wrong = await hub.call('PUT', '/api/project/format', { user: 'alice', via: 'web', body: { format: 'jury' } });
    expect(wrong.status).toBe(400);
    // As with the goal, a CLI token is no person at the web page.
    const cli = await hub.call('PUT', '/api/project/format', { user: 'alice', via: 'cli', body: { format: 'ops' } });
    expect(cli.status).toBe(403);
    const lead = addRunnerLead(hub.ctx);
    const byAgent = await hub.call('PUT', '/api/project/format', {
      user: 'alice',
      via: 'web',
      agent: lead.agent.id,
      body: { format: 'ops' },
    });
    expect(byAgent.status).toBe(403);
    expect(projectFormat(hub.ctx)).toBe('game');
  });

  test('a reset sets the format it names, and product without one', () => {
    const { ctx } = createTestContext();
    setProjectFormat(ctx, 'ops', 'user:alice');
    const input = { name: 'datsescape', repo: 'https://github.com/acme/bot', deadlineAt: null, goal: 'Play.', rules: [] };
    resetProject(ctx, { ...input, format: 'game' }, 'user:alice');
    expect(projectFormat(ctx)).toBe('game');
    resetProject(ctx, input, 'user:alice');
    expect(projectFormat(ctx)).toBe('product');
  });

  test('the operator reset route takes a format', async () => {
    const hub = createTestHub({ operatorToken: 'op-token-0123456789abcdef', operatorUser: 'alice' });
    const body = { name: 'stand', repo: 'https://github.com/acme/stand', deadline: null, goal: 'Keep it up.', rules: [], format: 'ops' };
    const reset = await hub.call('POST', '/api/operator/project/reset', {
      headers: { 'x-agflow-operator': 'op-token-0123456789abcdef' },
      body,
    });
    expect(reset.status).toBe(200);
    expect(projectFormat(hub.ctx)).toBe('ops');
  });
});

describe('tasks of kind ops', () => {
  test("a worker's brief carries the ops line only for a task of kind ops", () => {
    const { ctx } = createTestContext();
    const [ops] = createTasks(ctx, [newTask({ kind: 'ops', ownedPaths: ['@payments', 'docs/ops-log/**'] })], 'user:alice');
    const opsBrief = buildBrief(ctx, addRunnerAttempt(ctx, { taskId: ops?.id }).agent);
    const codeBrief = buildBrief(ctx, addRunnerAttempt(ctx).agent);
    const line = '- Your task acts on the live stand. Change only what your contract names';
    expect(opsBrief).toContain(line);
    expect(opsBrief).toContain('docs/ops-log/<your task id>.md');
    expect(codeBrief).not.toContain(line);
    expect(opsBrief.length).toBeLessThanOrEqual(RUNNER_BRIEF_LIMIT);
  });

  test('the task pack shows @ entries as exclusive resources, apart from the owned paths', () => {
    const { ctx } = createTestContext();
    const [task] = createTasks(ctx, [newTask({ kind: 'ops', ownedPaths: ['scripts/pay.sh', '@payments'] })], 'user:alice');
    const pack = composeTaskPack(ctx, task as NonNullable<typeof task>);
    expect(pack).toContain('Kind: ops');
    expect(pack).toContain('## Owned paths\n> scripts/pay.sh\n');
    expect(pack).toContain('## Exclusive resources you hold\n');
    expect(pack).toContain('\n> @payments\n');
    expect(pack.slice(pack.indexOf('## Owned paths'), pack.indexOf('## Exclusive resources'))).not.toContain('@payments');
  });

  test('the hub accepts one whose check passed without tests, and requests no review of it', () => {
    const hub = createTestHub({ autoAccept: true, review: true });
    const noTests: SubmissionCheck = {
      status: 'passed',
      command: 'bash scripts/check.sh',
      durationMs: 1_000,
      tail: NO_TESTS_LINE,
    };
    const [ops] = createTasks(hub.ctx, [newTask({ kind: 'ops', ownedPaths: ['@game'] })], 'user:alice');
    const opsHeld = addRunnerAttempt(hub.ctx, { taskId: ops?.id, vendor: 'claude' });
    // Another vendor is offered, so a code task's review would be created.
    addRunnerAttempt(hub.ctx, { vendor: 'codex' });
    submitFromRunner(hub.ctx, opsHeld, noTests);
    expect(getTask(hub.ctx, opsHeld.task.id).status).toBe('accepted');
    expect(listTasks(hub.ctx).filter((task) => task.kind === 'review')).toEqual([]);
    // A code task with the same check still goes to the lead: its check verified nothing.
    const code = addRunnerAttempt(hub.ctx, { vendor: 'claude' });
    submitFromRunner(hub.ctx, code, noTests);
    expect(getTask(hub.ctx, code.task.id).status).toBe('submitted');
    // And a code task whose check ran tests gets its review.
    const tested = addRunnerAttempt(hub.ctx, { vendor: 'claude' });
    submitFromRunner(hub.ctx, tested, { ...noTests, tail: '12 pass' });
    expect(listTasks(hub.ctx).filter((task) => task.kind === 'review')).toHaveLength(1);
  });
});

let seq = 0;

/** A runner agent's submission, pushed with the check, as the runner reports it in attempt.submitted. */
function submitFromRunner(ctx: HubContext, held: RunnerAttempt, check: SubmissionCheck): void {
  ctx.db.query('UPDATE runners SET protocol = $p WHERE id = $id').run({ p: PROTOCOL_VERSION, id: held.runner.id });
  const submission = requestSubmission(ctx, held.task.id, held.agent, { summary: 'Done.', evidence: [] });
  const sha = 'a'.repeat(40);
  const raw: RawRunnerEvent = {
    seq: ++seq,
    at: ctx.now(),
    type: 'attempt.submitted',
    attemptId: held.attempt.id,
    fence: getAttempt(ctx, held.attempt.id).fence,
    data: { submissionId: submission.id, ok: true, headSha: sha, remoteHead: sha, error: null, detail: null, check },
  };
  applyRunnerEvents(ctx, held.runner.id, { outboxEpoch: 'outbox-1', events: [raw] }, { restoreReplay: false });
  expect(ctx.db.query('SELECT error FROM runner_event_rejects').all()).toEqual([]);
}

describe('the demo check per format', () => {
  test('runs only in the product format', () => {
    for (const format of ['product', 'game', 'ops'] as const) {
      const { ctx } = createTestContext({ demoCheckEvery: 1 });
      setProjectFormat(ctx, format, 'user:alice');
      const { task } = addRunnerAttempt(ctx);
      tx(ctx, (emit) => {
        const submitted = move(ctx, emit, getTask(ctx, task.id), 'submitted', 'system');
        move(ctx, emit, submitted, 'accepted', 'user:alice');
      });
      expect([format, ensureDemoCheck(ctx) !== null]).toEqual([format, format === 'product']);
    }
  });
});

describe('the idle nudge per format', () => {
  test("a game's or an ops hackathon's lead plans in its guide's order, not the product's", () => {
    for (const format of ['game', 'ops'] as const) {
      const { ctx, clock } = createTestContext();
      setProjectFormat(ctx, format, 'user:alice');
      addRunnerLead(ctx);
      // Its runner's one slot holds the lead's own worker; R-2 has two free slots and nothing is ready.
      ctx.db.run("UPDATE runners SET capacity = 1 WHERE id = 'R-1'");
      addRunner(ctx);
      updateGoal(ctx, { text: 'Play.', baseVersion: 0 }, 'user:alice');
      expect(nudgeIdleLead(ctx)).toBeNull();
      clock.advance(ctx.config.idleNudgeMs);
      const body = nudgeIdleLead(ctx)?.body ?? '';
      expect([format, body]).toEqual([format, expect.stringContaining('Once it is, plan in the order your guide gives.')]);
      expect([format, body.includes('demo polish'), body.includes('jury')]).toEqual([format, false, false]);
    }
  });
});

describe('exclusive resources and path holders', () => {
  test('in a game, two tasks that name @game never run together, while tasks whose files overlap do', () => {
    const { ctx } = createTestContext();
    ctx.db.run('UPDATE project SET runner_leads = 0 WHERE id = 1');
    setProjectFormat(ctx, 'game', 'user:alice');
    addRunner(ctx);
    addRunner(ctx);
    const [player, next, strategy, tuning] = createTasks(
      ctx,
      [
        newTask({ title: 'Play 1', priority: 1, ownedPaths: ['@game', 'src/bot/**'] }),
        newTask({ title: 'Play 2', priority: 2, ownedPaths: ['@GAME', 'logs/**'] }),
        newTask({ title: 'Strategy', priority: 3, ownedPaths: ['src/bot/strategy.ts'] }),
        newTask({ title: 'Tuning', priority: 4, ownedPaths: ['src/bot/strategy.ts', 'src/bot/params.ts'] }),
      ],
      'user:alice',
    ) as [Task, Task, Task, Task];
    // Four slots: the player first, then the two whose files overlap its own and each other's; never the second player.
    const started = () => runTick(ctx).started.map((attempt) => attempt.taskId);
    expect(started()).toEqual([player.id, strategy.id, tuning.id]);
    const reason = () => withWaitReason(ctx, getTask(ctx, next.id)).waitReason;
    expect(reason()).toBe(`it waits for the resource @GAME, held by ${player.id}`);
    // In flight, the player still holds it, with a slot free.
    expect(started()).toEqual([]);
    expect(reason()).toBe(`it waits for the resource @GAME, held by ${player.id}`);
  });

  test('a cancelled player holds @game, and only it, until its runner attempt ends', () => {
    const { ctx } = createTestContext();
    ctx.db.run('UPDATE project SET runner_leads = 0 WHERE id = 1');
    addRunner(ctx);
    addRunner(ctx);
    const [player, next] = createTasks(
      ctx,
      [
        newTask({ title: 'Play 1', priority: 1, ownedPaths: ['@game', 'src/bot/**'] }),
        newTask({ title: 'Play 2', priority: 2, ownedPaths: ['@game'] }),
      ],
      'user:alice',
    ) as [Task, Task];
    const [attempt] = runTick(ctx).started;
    if (attempt?.taskId !== player.id) throw new Error('the player did not start');
    cancelTask(ctx, player.id, 'a new strategy', 'user:alice');
    expect(getTask(ctx, player.id).status).toBe('cancelled');
    // Its agent may play on until its runner stops it: the next player waits for that.
    expect(pathHolders(ctx)).toEqual([{ id: player.id, ownedPaths: ['@game'] }]);
    expect(runTick(ctx).started).toEqual([]);
    updateAttempt(ctx, attempt.id, { status: 'ended', endReason: 'stopped', endedAt: ctx.now() });
    expect(pathHolders(ctx)).toEqual([]);
    expect(runTick(ctx).started.map((started) => started.taskId)).toEqual([next.id]);
  });

  test('a task holds its @ resources only while its agent may use them, and its files until its work is in', () => {
    const held = (status: TaskStatus, blockedKind: BlockedKind | null = null, autoMerge = false) =>
      heldPaths({ status, blockedKind, ownedPaths: ['@game', 'src/bot/**'] }, autoMerge);
    for (const status of ['claimed', 'working'] as const) expect(held(status)).toEqual(['@game', 'src/bot/**']);
    expect(held('blocked', 'takeover')).toEqual(['@game', 'src/bot/**']);
    expect(held('blocked', 'paused')).toEqual(['@game', 'src/bot/**']);
    for (const status of ['submitted', 'checking', 'reviewing'] as const) expect(held(status)).toEqual(['src/bot/**']);
    expect(held('blocked', 'branch_moved')).toEqual(['src/bot/**']);
    expect(held('accepted', null, true)).toEqual(['src/bot/**']);
    expect(held('accepted')).toEqual([]);
    expect(held('ready')).toEqual([]);
  });

  test('the next player starts once the last one has submitted, whatever case it names the resource in', () => {
    const { ctx } = createTestContext();
    const [player, next, bot] = createTasks(
      ctx,
      [
        newTask({ title: 'Play 1', ownedPaths: ['@game', 'src/bot/**'] }),
        newTask({ title: 'Play 2', ownedPaths: ['@GAME'] }),
        newTask({ title: 'Bot', ownedPaths: ['src/bot/loop.ts'] }),
      ],
      'user:alice',
    ) as [Task, Task, Task];
    const worker = addAgent(ctx, 'bob');
    claimTask(ctx, player.id, worker);
    expect(overlappingPathHolder(ctx, next)?.id).toBe(player.id);
    expect(readySet(ctx).map((task) => task.id)).not.toContain(next.id);
    submitTask(ctx, player.id, worker, { summary: 'Played.', evidence: [] });
    expect(getTask(ctx, player.id).status).toBe('submitted');
    expect(overlappingPathHolder(ctx, next)).toBeNull();
    expect(readySet(ctx).map((task) => task.id)).toContain(next.id);
    // Its files stay held until the work is in; an overlap of files only puts a task last (dispatch), it keeps it ready.
    expect(overlappingPathHolder(ctx, bot)?.id).toBe(player.id);
    expect(pathHolders(ctx)).toEqual([{ id: player.id, ownedPaths: ['src/bot/**'] }]);
    expect(readySet(ctx).map((task) => task.id)).toContain(bot.id);
  });
});
