import { describe, expect, test } from 'bun:test';
import {
  NO_TESTS_LINE,
  PROTOCOL_VERSION,
  type ProjectFormat,
  type RawRunnerEvent,
  type SubmissionCheck,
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
import { requestSubmission } from '../src/submissions';
import { getTask, listTasks, move } from '../src/task-store';
import { claimTask, createTasks, submitTask } from '../src/tasks';
import {
  type RunnerAttempt,
  addAgent,
  addLeadNote,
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
 * deadline, four rules of about 500 characters, the longest lead handoff of a real run and a full situation report.
 */
function busyLeadBrief(format: ProjectFormat): { brief: string; report: string } {
  const { ctx } = createTestContext({ autoAccept: true, autoMerge: true, review: true });
  setProjectFormat(ctx, format, 'user:alice');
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
  });
});

describe("the lead's guide per format", () => {
  test('a game and an ops hackathon replace the skeleton line and the demo-polish order, and keep the general lines', () => {
    const briefs = Object.fromEntries(
      (['product', 'game', 'ops'] as const).map((format) => {
        const { ctx } = createTestContext();
        setProjectFormat(ctx, format, 'user:alice');
        return [format, buildBrief(ctx, addRunnerLead(ctx).agent)];
      }),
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
      // The general lines stay.
      for (const general of ['- An acceptance criterion is a result a stranger can check', '- Keep as many ready, independent tasks']) {
        expect([format, briefs[format].includes(general)]).toEqual([format, true]);
      }
    }
    expect(briefs.game).toContain("- This is a game hackathon: a bot plays through the organisers' API");
    expect(briefs.game).toContain('every task that plays owns `@game`, so agflow never runs two together');
    expect(briefs.game).toContain('- Keep one player task running while games are open');
    expect(briefs.game).toContain('Before the final rounds, point the bot at the final server; then fix only crashes.');
    expect(briefs.ops).toContain('- This is a live-operations hackathon');
    expect(briefs.ops).toContain('- Plan tasks of kind ops');
    expect(briefs.ops).toContain('- First plan a survey');
    expect(briefs.ops).toContain('- Fix in this order: restore service');
    expect(briefs.ops).not.toContain('game hackathon');
    expect(briefs.game).not.toContain('live-operations');
  });

  test("a successor lead's brief on a busy board does not grow in any format: the same newest rules fit", () => {
    for (const format of ['product', 'game', 'ops'] as const) {
      const { brief, report } = busyLeadBrief(format);
      expect([format, brief.length <= RUNNER_BRIEF_LIMIT]).toEqual([format, true]);
      expect([format, brief.includes(`\n\n${report}\n\n## Messages`)]).toEqual([format, true]);
      const rules = section(brief, '## Standing rules from people');
      expect([format, rules.match(/Rule \d/g)]).toEqual([format, ['Rule 4', 'Rule 3']]);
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
