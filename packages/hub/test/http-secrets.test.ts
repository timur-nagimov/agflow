import { describe, expect, test } from 'bun:test';
import type { AgentLevels } from '@agflow/core';
import { buildAttemptSpec, startRunnerAttempt } from '../src/attempts';
import { listEvents } from '../src/events';
import { getAgentLevels } from '../src/levels';
import { secretsForAgents, setSecret } from '../src/secrets';
import { createTasks } from '../src/tasks';
import { addAgent, addRunner, newTask } from './helpers';
import { createTestHub } from './http-helpers';

const TOKEN = 'op-0123456789abcdef0123456789abcdef';
const op = { headers: { 'x-agflow-operator': TOKEN } };
const web = { user: 'alice', via: 'web' as const };
const VALUE = 'the-team-token-0123456789';
const RESET = { name: 'next', repo: 'https://github.com/acme/next', deadline: null, goal: 'Do it.', rules: [] };

/** Everything the hub has said or recorded that a person or an agent could read. */
function readable(hub: ReturnType<typeof createTestHub>, answers: unknown[]): string {
  return JSON.stringify([answers, listEvents(hub.ctx.db, { limit: 10_000 })]);
}

describe('project secrets', () => {
  test('people and the operator set, list and remove them; no answer and no event carries a value', async () => {
    const hub = createTestHub({ operatorToken: TOKEN, operatorUser: 'alice' });
    const answers: unknown[] = [];
    const set = await hub.call('PUT', '/api/project/secrets/DATS_TOKEN', { ...web, body: { value: VALUE } });
    expect(set.status).toBe(200);
    expect(set.json).toMatchObject({ name: 'DATS_TOKEN', file: false, setBy: 'user:alice' });
    const file = await hub.call('PUT', '/api/operator/secrets/KUBECONFIG', { ...op, body: { value: `${VALUE}-k`, file: true } });
    expect(file.json).toMatchObject({ name: 'KUBECONFIG', file: true });
    const listed = await hub.call('GET', '/api/project/secrets', web);
    expect(listed.json.secrets.map((secret: { name: string; file: boolean }) => [secret.name, secret.file])).toEqual([
      ['DATS_TOKEN', false],
      ['KUBECONFIG', true],
    ]);
    const viaOperator = await hub.call('GET', '/api/operator/secrets', op);
    answers.push(set.json, file.json, listed.json, viaOperator.json);
    expect(readable(hub, answers)).not.toContain(VALUE);
    expect(listEvents(hub.ctx.db, { limit: 100 }).filter((event) => event.type === 'project.secret_set')).toHaveLength(2);
    // Replacing keeps one row; removing one leaves the other.
    await hub.call('PUT', '/api/project/secrets/DATS_TOKEN', { ...web, body: { value: `${VALUE}-2` } });
    expect((await hub.call('DELETE', '/api/operator/secrets/KUBECONFIG', op)).status).toBe(200);
    expect((await hub.call('DELETE', '/api/project/secrets/KUBECONFIG', web)).status).toBe(404);
    expect(secretsForAgents(hub.ctx)).toEqual([{ name: 'DATS_TOKEN', value: `${VALUE}-2`, file: false }]);
    expect(readable(hub, [])).not.toContain(VALUE);
  });

  test('bad names, reserved names, empty and oversized values are refused; agents and CLI tokens may not set them', async () => {
    const hub = createTestHub();
    const shell = ['SHELLOPTS', 'BASHOPTS', 'PS4', 'BASH_XTRACEFD'];
    for (const name of ['dats', 'AGFLOW_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_HOME', 'PATH', 'HOME', 'GIT_DIR', '9X', ...shell]) {
      const answer = await hub.call('PUT', `/api/project/secrets/${name}`, { ...web, body: { value: 'v' } });
      expect([name, answer.status]).toEqual([name, 400]);
    }
    expect((await hub.call('PUT', '/api/project/secrets/X', { ...web, body: { value: '' } })).status).toBe(400);
    const big = 'x'.repeat(64 * 1024 + 1);
    expect((await hub.call('PUT', '/api/project/secrets/X', { ...web, body: { value: big } })).status).toBe(400);
    expect((await hub.call('PUT', '/api/project/secrets/X', { ...web, body: { value: 'x'.repeat(64 * 1024) } })).status).toBe(200);
    const lead = addAgent(hub.ctx, 'alice', 'lead');
    expect((await hub.call('GET', '/api/project/secrets', { user: 'alice', agent: lead.id })).status).toBe(403);
    expect((await hub.call('PUT', '/api/project/secrets/Y', { user: 'alice', via: 'cli', body: { value: 'v' } })).status).toBe(403);
  });

  test('a project holds at most 100 secrets, as a runner takes no more in a start; replacing one still works', async () => {
    const hub = createTestHub({ operatorToken: TOKEN, operatorUser: 'alice' });
    for (let n = 0; n < 100; n++) setSecret(hub.ctx, { name: `S_${n}`, value: 'v', file: false }, 'user:alice');
    const refused = await hub.call('PUT', '/api/project/secrets/ONE_MORE', { ...web, body: { value: 'v' } });
    expect([refused.status, refused.json.message]).toEqual([400, 'a project holds at most 100 secrets']);
    expect((await hub.call('PUT', '/api/operator/secrets/ONE_MORE', { ...op, body: { value: 'v' } })).status).toBe(400);
    expect((await hub.call('PUT', '/api/project/secrets/S_7', { ...web, body: { value: 'w' } })).status).toBe(200);
    expect(secretsForAgents(hub.ctx)).toHaveLength(100);
  });

  test('a project reset clears them, and the agent levels with its events', async () => {
    const hub = createTestHub({ operatorToken: TOKEN, operatorUser: 'alice' });
    await hub.call('PUT', '/api/project/secrets/DATS_TOKEN', { ...web, body: { value: VALUE } });
    const levels: AgentLevels = { models: { worker: { claude: 'claude-sonnet-5-5' }, lead: {} }, effort: { worker: 'low', lead: null } };
    expect((await hub.call('PUT', '/api/operator/agent-levels', { ...op, body: levels })).json).toEqual(levels);
    expect((await hub.call('POST', '/api/operator/project/reset', { ...op, body: RESET })).status).toBe(200);
    expect(secretsForAgents(hub.ctx)).toEqual([]);
    expect(getAgentLevels(hub.ctx)).toEqual({ models: { worker: {}, lead: {} }, effort: { worker: null, lead: null } });
  });
});

describe('agent levels and a task model and effort', () => {
  test('people set the levels on the Goal page; a start resolves model and effort from the task, then the project', async () => {
    const hub = createTestHub();
    const levels: AgentLevels = {
      models: { worker: { claude: 'claude-sonnet-5-5', codex: 'gpt-6.1-sol' }, lead: { claude: 'claude-fable-5-2' } },
      effort: { worker: 'medium', lead: 'max' },
    };
    expect((await hub.call('PUT', '/api/project/agent-levels', { ...web, body: levels })).json).toEqual(levels);
    expect((await hub.call('GET', '/api/project/agent-levels', web)).json).toEqual(levels);
    const bad = { ...levels, effort: { worker: 'huge', lead: null } };
    expect((await hub.call('PUT', '/api/project/agent-levels', { ...web, body: bad })).status).toBe(400);
    // A model in the other vendor's field would fail every start on that vendor: refused, naming the field.
    for (const [vendor, model] of [['claude', 'gpt-6.1-sol'], ['codex', 'claude-opus-5-5']] as const) {
      const crossed = { ...levels, models: { ...levels.models, worker: { [vendor]: model } } };
      const refused = await hub.call('PUT', '/api/project/agent-levels', { ...web, body: crossed });
      expect([refused.status, refused.json.message]).toEqual([400, expect.stringContaining(`models.worker.${vendor}`)]);
    }
    expect((await hub.call('GET', '/api/project/agent-levels', web)).json).toEqual(levels);
    const { ctx } = hub;
    const runnerId = addRunner(ctx, { vendors: ['claude', 'codex'] });
    const [plain, strong, own, codex] = createTasks(
      ctx,
      [
        newTask({ title: 'Plain' }),
        newTask({ title: 'Strong', tier: 'strong' }),
        newTask({ title: 'Own', model: 'claude-opus-5-5', effort: 'xhigh' }),
        newTask({ title: 'Codex', model: 'gpt-6.1-sol', effort: 'low' }),
      ],
      'user:alice',
    );
    const spec = (taskId: string, vendor: 'claude' | 'codex') =>
      startRunnerAttempt(ctx, { runnerId, taskId, role: 'worker', vendor }).attempt;
    const of = (attempt: ReturnType<typeof spec>) => {
      const built = buildAttemptSpec(ctx, attempt);
      return [built.model, built.effort ?? null];
    };
    expect(of(spec(plain!.id, 'claude'))).toEqual(['claude-sonnet-5-5', 'medium']);
    expect(of(spec(strong!.id, 'claude'))).toEqual(['claude-fable-5-2', 'medium']);
    expect(of(spec(own!.id, 'claude'))).toEqual(['claude-opus-5-5', 'xhigh']);
    // A task's model runs only on its vendor.
    expect(() => spec(codex!.id, 'claude')).toThrow('task placement refused');
    expect(of(spec(codex!.id, 'codex'))).toEqual(['gpt-6.1-sol', 'low']);
  });

  test('without levels, a start names no model and no effort, as before', () => {
    const hub = createTestHub();
    const runnerId = addRunner(hub.ctx);
    const [task] = createTasks(hub.ctx, [newTask()], 'user:alice');
    const { attempt } = startRunnerAttempt(hub.ctx, { runnerId, taskId: task!.id, role: 'worker', vendor: 'claude' });
    const built = buildAttemptSpec(hub.ctx, attempt);
    expect(built.model).toBeNull();
    expect(built).not.toHaveProperty('effort');
  });

  test("a task's model must match the vendor its placement requires, and update_task keeps model and effort", async () => {
    const hub = createTestHub();
    const lead = addAgent(hub.ctx, 'alice', 'lead');
    const body = (extra: object) => ({
      tasks: [{ title: 'T', objective: 'O', acceptance: [{ id: 'A1', assertion: 'a' }], ...extra }],
    });
    const mismatch = await hub.call('POST', '/api/tasks', {
      user: 'alice',
      agent: lead.id,
      body: body({ model: 'gpt-6.1-sol', placement: { vendor: 'claude' } }),
    });
    expect(mismatch.status).toBe(400);
    const created = await hub.call('POST', '/api/tasks', { user: 'alice', agent: lead.id, body: body({ model: 'claude-opus-5-5' }) });
    const id: string = created.json.tasks[0].id;
    expect(created.json.tasks[0]).toMatchObject({ model: 'claude-opus-5-5' });
    const updated = await hub.call('PATCH', `/api/tasks/${id}`, { user: 'alice', agent: lead.id, body: { effort: 'max' } });
    expect(updated.json.task).toMatchObject({ model: 'claude-opus-5-5', effort: 'max' });
    const cleared = await hub.call('PATCH', `/api/tasks/${id}`, { user: 'alice', agent: lead.id, body: { model: null } });
    expect(cleared.json.task).toMatchObject({ model: null, effort: 'max' });
  });
});
