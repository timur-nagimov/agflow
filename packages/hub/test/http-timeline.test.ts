import { describe, expect, test } from 'bun:test';
import { TimelineSchema } from '@agflow/core';
import { addAgent } from './helpers';
import { createTestHub } from './http-helpers';

const token = 'op-0123456789abcdef0123456789abcdef';
const op = { headers: { 'x-agflow-operator': token } };
const web = { user: 'alice', via: 'web' as const };
const input = {
  startsAt: '2026-12-11T19:00:00+03:00', deadline: '2026-12-12T20:00:00+03:00',
  stages: [{ at: '2026-12-12T17:00:00+03:00', name: 'Final', note: 'Switch servers' }],
};

describe('timeline routes', () => {
  test('people and the operator read and set the same timeline as their person', async () => {
    const hub = createTestHub({ operatorToken: token, operatorUser: 'alice' });
    for (const [path, auth] of [['/api/project/timeline', web], ['/api/operator/timeline', op]] as const) {
      const set = await hub.call('PUT', path, { ...auth, body: input });
      expect(set.status).toBe(200);
      expect(TimelineSchema.safeParse(set.json).success).toBe(true);
      expect(set.json).toEqual({
        startsAt: Date.parse(input.startsAt), deadlineAt: Date.parse(input.deadline),
        stages: [{ at: Date.parse(input.stages[0]!.at), name: 'Final', note: 'Switch servers' }],
      });
      expect((await hub.call('GET', path, auth)).json).toEqual(set.json);
    }
    expect(hub.ctx.db.query("SELECT actor FROM events WHERE type = 'project.timeline_set'").all()).toEqual([{ actor: 'user:alice' }]);
    const cleared = await hub.call('PUT', '/api/operator/timeline', { ...op, body: { startsAt: null, deadline: null, stages: [] } });
    expect(cleared.json).toEqual({ startsAt: null, deadlineAt: null, stages: [] });
  });

  test('people routes require a web session and operator routes require the operator token', async () => {
    const hub = createTestHub({ operatorToken: token, operatorUser: 'alice' });
    const lead = addAgent(hub.ctx, 'alice', 'lead');
    for (const method of ['GET', 'PUT']) {
      const body = method === 'PUT' ? input : undefined;
      expect((await hub.call(method, '/api/project/timeline', { body })).status).toBe(401);
      expect((await hub.call(method, '/api/project/timeline', { user: 'alice', body })).status).toBe(403);
      expect((await hub.call(method, '/api/project/timeline', { user: 'alice', agent: lead.id, body })).status).toBe(403);
      expect((await hub.call(method, '/api/operator/timeline', { ...web, body })).status).toBe(401);
      expect((await hub.call(method, '/api/operator/timeline', { headers: { 'x-agflow-operator': 'wrong' }, body })).status).toBe(401);
      expect((await createTestHub().call(method, '/api/operator/timeline', { ...op, body })).status).toBe(404);
    }
  });

  test('strict bodies, zoned times and stage limits are rejected with 400 on both routes', async () => {
    const hub = createTestHub({ operatorToken: token, operatorUser: 'alice' });
    const stage = input.stages[0]!;
    const bad = [
      { ...input, extra: true }, { ...input, startsAt: '2026-12-11T19:00:00' },
      { ...input, deadline: 'tomorrow' }, { ...input, stages: Array(13).fill(stage) },
      ...[{ ...stage, at: '2026-12-12T17:00' }, { ...stage, name: '' }, { ...stage, name: 'x'.repeat(61) },
        { ...stage, name: 'Final\nround' }, { ...stage, name: 'Final\rround' }, { ...stage, note: 'x'.repeat(1001) },
        { ...stage, extra: true }].map((stage) => ({ ...input, stages: [stage] })),
    ];
    for (const [path, auth] of [['/api/project/timeline', web], ['/api/operator/timeline', op]] as const) {
      for (const body of bad) expect((await hub.call('PUT', path, { ...auth, body })).status).toBe(400);
      const boundary = { ...stage, name: 'x'.repeat(60), note: 'x'.repeat(1000) };
      expect((await hub.call('PUT', path, { ...auth, body: { ...input, stages: Array(12).fill(boundary) } })).status).toBe(200);
      expect((await hub.call('PUT', path, { ...auth, body: { ...input, stages: [{ at: stage.at, name: 'No note' }] } })).json.stages[0].note).toBeNull();
    }
  });

  test('reset clears the timeline and GET uses the reset timestamp as the start', async () => {
    const hub = createTestHub({ operatorToken: token, operatorUser: 'alice' });
    await hub.call('PUT', '/api/project/timeline', { ...web, body: input });
    hub.clock.advance(1000);
    const reset = await hub.call('POST', '/api/operator/project/reset', {
      ...op, body: { name: 'New', repo: 'https://example.invalid/new', deadline: null, goal: 'Ship', rules: [] },
    });
    expect(reset.status).toBe(200);
    expect((await hub.call('GET', '/api/project/timeline', web)).json).toEqual({ startsAt: hub.ctx.now(), stages: [], deadlineAt: null });
  });
});
