import { describe, expect, test } from 'bun:test';
import { tx } from '../src/context';
import { emptySeat } from '../src/hub-state';
import { addAgent } from './helpers';
import { createTestHub } from './http-helpers';

describe('message routes', () => {
  test('people and agents exchange messages; agents take and acknowledge their inbox', async () => {
    const hub = createTestHub();
    const worker = addAgent(hub.ctx, 'bob');
    const sent = await hub.call('POST', '/api/messages', { user: 'alice', via: 'web', body: { to: `agent:${worker.id}`, body: 'Use pnpm.' } });
    expect(sent.status).toBe(201);
    const inbox = await hub.call('POST', '/api/inbox', { user: 'bob', agent: worker.id });
    expect(inbox.json.messages.map((m: { body: string }) => m.body)).toEqual(['Use pnpm.']);
    const ack = await hub.call('POST', '/api/inbox/ack', { user: 'bob', agent: worker.id, body: { ids: [sent.json.message.id] } });
    expect(ack.json).toEqual({ ok: true });
    const reply = await hub.call('POST', '/api/messages', {
      user: 'bob',
      agent: worker.id,
      body: { to: 'humans', body: 'Done. npm is faster here, though.', replyTo: sent.json.message.id },
    });
    expect(reply.json.message.from).toBe(`agent:${worker.id}`);
    expect((await hub.call('GET', '/api/messages?target=humans', { user: 'alice', via: 'web' })).json.messages).toHaveLength(1);
  });

  test('broadcasts, standing rules and bare CLI tokens are restricted', async () => {
    const hub = createTestHub();
    const worker = addAgent(hub.ctx, 'bob');
    const lead = addAgent(hub.ctx, 'alice', 'lead');
    const send = (options: Parameters<typeof hub.call>[2]) => hub.call('POST', '/api/messages', options);
    expect((await send({ user: 'bob', agent: worker.id, body: { to: 'all', body: 'hi' } })).status).toBe(403);
    expect((await send({ user: 'alice', agent: lead.id, body: { to: 'all', body: 'hi' } })).status).toBe(201);
    // The lead sets the project's conventions as standing rules; other agents may not.
    expect((await send({ user: 'bob', agent: worker.id, body: { to: 'all', body: 'rule', standingRule: true } })).status).toBe(403);
    const convention = await send({ user: 'alice', agent: lead.id, body: { to: 'all', body: 'Use pnpm.', standingRule: true } });
    expect(convention.status).toBe(201);
    expect(convention.json.message).toMatchObject({ from: `agent:${lead.id}`, standingRule: true, ruleActive: true });
    expect((await send({ user: 'alice', via: 'cli', body: { to: 'lead', body: 'x' } })).status).toBe(403);
    const rule = await send({ user: 'alice', via: 'web', body: { to: 'all', body: 'Always use pnpm.', standingRule: true } });
    expect((await hub.call('GET', '/api/rules', { user: 'bob', agent: worker.id })).json.rules).toHaveLength(2);
    expect((await hub.call('DELETE', `/api/rules/${rule.json.message.id}`, { user: 'alice', via: 'web' })).json).toEqual({ ok: true });
    // Only people remove rules, the lead's among them.
    const leads = `/api/rules/${convention.json.message.id}`;
    expect((await hub.call('DELETE', leads, { user: 'alice', agent: lead.id })).status).toBe(403);
    expect((await hub.call('DELETE', leads, { user: 'alice', via: 'web' })).json).toEqual({ ok: true });
    expect((await hub.call('GET', '/api/rules', { user: 'alice', via: 'web' })).json.rules).toEqual([]);
  });

  test('an agent can fetch its current brief', async () => {
    const hub = createTestHub();
    const worker = addAgent(hub.ctx, 'bob');
    expect((await hub.call('GET', '/api/brief', { user: 'bob', agent: worker.id })).json.brief).toContain(`agflow brief for ${worker.id}`);
    expect((await hub.call('GET', '/api/brief', { user: 'bob' })).status).toBe(403);
  });
});

describe('bulk standing rule retirement', () => {
  test('seat holder retires agents rules only, atomically and with a recorded reason; people retire any', async () => {
    const hub = createTestHub();
    const lead = addAgent(hub.ctx, 'alice', 'lead');
    const worker = addAgent(hub.ctx, 'bob');
    const post = (body: string, agent?: string) => hub.call('POST', '/api/messages', {
      user: 'alice', via: 'web', ...(agent ? { agent } : {}), body: { to: 'all', body, standingRule: true },
    });
    const people = (await post('Keep this human instruction')).json.message.id;
    const first = (await post('Old convention', lead.id)).json.message.id;
    const second = (await post('Another convention', lead.id)).json.message.id;
    const retire = (ids: number[], options: { user?: string; agent?: string; via?: 'web' | 'cli' } = { user: 'alice', agent: lead.id }, reason = 'Replaced by a shorter rule') =>
      hub.call('POST', '/api/rules/retire', { ...options, body: { ids, reason } });
    expect((await retire([first], { user: 'bob', agent: worker.id })).status).toBe(403);
    expect((await retire([first], { user: 'bob', via: 'cli' })).status).toBe(403);
    expect((await retire([first], {})).status).toBe(401);
    expect((await retire([first, people])).status).toBe(403);
    expect((await hub.call('GET', '/api/rules', { user: 'alice', via: 'web' })).json.rules).toHaveLength(3);
    expect((await retire([first, second], undefined, '  ')).status).toBe(400);
    expect((await retire([first, 999])).status).toBe(404);
    expect((await retire([first, second, first])).json).toEqual({ ok: true });
    const event = hub.ctx.db.query("SELECT data FROM events WHERE type = 'rule.removed' ORDER BY id LIMIT 1").get() as { data: string };
    expect(JSON.parse(event.data)).toEqual({ id: first, reason: 'Replaced by a shorter rule' });
    expect((await retire([people], { user: 'bob', via: 'web' })).json).toEqual({ ok: true });
    const all = await hub.call('GET', '/api/rules?includeRetired=true', { user: 'alice', via: 'web' });
    expect(all.json.rules).toHaveLength(3);
    expect(all.json.rules.every((rule: { ruleActive: boolean }) => !rule.ruleActive)).toBe(true);
    expect(all.json.stats).toMatchObject({ count: 0, characters: 0, shown: 0 });
  });

  test('a former lead cannot retire rules after the seat moves', async () => {
    const hub = createTestHub();
    const former = addAgent(hub.ctx, 'alice', 'lead');
    const rule = await hub.call('POST', '/api/messages', {
      user: 'alice', agent: former.id, body: { to: 'all', body: 'Old convention', standingRule: true },
    });
    tx(hub.ctx, (emit) => emptySeat(hub.ctx, emit, 'user:alice', former.id));
    const current = addAgent(hub.ctx, 'bob', 'lead');
    const retire = (user: string, agent: string) => hub.call('POST', '/api/rules/retire', {
      user, agent, body: { ids: [rule.json.message.id], reason: 'Superseded' },
    });
    expect((await retire('alice', former.id)).status).toBe(403);
    expect((await retire('bob', current.id)).status).toBe(200);
  });
});
