import { describe, expect, test } from 'bun:test';
import { NewTaskSchema } from '@agflow/core';
import { sendMessage, listStandingRules } from '@agflow/hub/src/messages';
import { cancelTask, createTasks } from '@agflow/hub/src/tasks';
import { runnerLeadTools, type RunnerToolContext } from '../src/mcp/runner-tools';
import { allTools, type ToolContext } from '../src/mcp/tools';
import { hubFixture } from './fixture';

function call(name: string, args: Record<string, unknown>, ctx: ToolContext, runner = false) {
  const tool = (runner ? runnerLeadTools : allTools).find((tool) => tool.name === name)!;
  return tool.run(args, ctx);
}

describe('rule tools', () => {
  for (const runner of [false, true]) {
    test(`${runner ? 'runner' : 'live'} lead lists all active rules and retires only agents rules`, async () => {
      const hub = hubFixture();
      const live = runner ? null : hub.liveAgent('alice', 'lead');
      const running = runner ? hub.runnerAgent({ role: 'lead' }) : null;
      const id = running?.agent.id ?? live!.agentId;
      const ctx: ToolContext | RunnerToolContext = {
        client: running?.client ?? live!.client, cwd: '/tmp', state: { agentId: id, role: 'lead' },
        ...(runner ? { runner: { attemptId: running!.attempt.id, role: 'lead' as const, pollMs: 1, pollMaxMs: 1 }, pendingPrepareId: null } : {}),
      };
      const person = sendMessage(hub.ctx, { from: 'user:alice', to: 'all', body: 'Keep my instruction', standingRule: true });
      const body = 'a'.repeat(200) + 'HIDDEN';
      const agent = sendMessage(hub.ctx, { from: `agent:${id}`, to: 'all', body, standingRule: true });
      const listing = await call('list_rules', {}, ctx, runner);
      expect(listing).toContain(`#${person.id} by user:alice (19 characters): Keep my instruction`);
      expect(listing).toContain(`#${agent.id} by agent:${id} (206 characters): ${'a'.repeat(200)}`);
      expect(listing).not.toContain('HIDDEN');
      await expect(call('retire_rules', { ids: [agent.id, person.id], reason: 'Superseded' }, ctx, runner)).rejects.toThrow("only people");
      expect(listStandingRules(hub.ctx)).toHaveLength(2);
      expect(await call('retire_rules', { ids: [agent.id], reason: 'Superseded' }, ctx, runner)).toBe(`Retired standing rule(s) #${agent.id}.`);
      expect(await call('list_rules', {}, ctx, runner)).not.toContain(`#${agent.id} by`);
      if (runner) {
        const worker = hub.runnerAgent();
        const workerContext: ToolContext = { client: worker.client, cwd: '/tmp', state: { agentId: worker.agent.id, role: 'worker' } };
        await expect(call('retire_rules', { ids: [person.id], reason: 'Obsolete' }, workerContext, true)).rejects.toThrow('only the lead');
      }
    });
  }
});

test('list_tasks defaults to every open task and the twenty newest closed tasks; explicit status lists all matches', async () => {
  const hub = hubFixture();
  const tasks = createTasks(hub.ctx, Array.from({ length: 28 }, (_, i) => NewTaskSchema.parse({ title: `Task ${i}`, objective: 'Work', acceptance: [{ id: 'A1', assertion: 'Works' }] })), 'user:alice');
  for (const task of tasks.slice(0, 25)) {
    hub.clock.t += 1;
    cancelTask(hub.ctx, task.id, 'No longer needed', 'user:alice');
  }
  // Exercise all three terminal statuses without invoking runner/model activity.
  hub.ctx.db.query("UPDATE tasks SET status = 'merged' WHERE id = 'T-24'").run();
  hub.ctx.db.query("UPDATE tasks SET status = 'failed' WHERE id = 'T-25'").run();
  hub.ctx.db.query("UPDATE tasks SET status = 'accepted' WHERE id = 'T-27'").run();
  hub.ctx.db.query("UPDATE tasks SET status = 'merging' WHERE id = 'T-28'").run();
  const ctx: ToolContext = { client: hub.client(), cwd: '/tmp', state: { agentId: null, role: null } };
  const output = (await call('list_tasks', {}, ctx)).split('\n');
  expect(output).toHaveLength(24);
  expect(output[0]).toContain('T-26 [ready]');
  expect(output[1]).toContain('T-27 [accepted]');
  expect(output[2]).toContain('T-28 [merging]');
  expect(output[3]).toContain('T-25 [failed]');
  expect(output[4]).toContain('T-24 [merged]');
  expect(output[22]).toContain('T-6 [cancelled]');
  expect(output[23]).toBe('5 older closed tasks are not listed; pass status to see them');
  expect((await call('list_tasks', { status: ['cancelled'] }, ctx)).split('\n')).toHaveLength(23);
  expect(await call('list_tasks', { status: ['working'] }, ctx)).toBe('No tasks match.');
});
