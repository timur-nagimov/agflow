import { describe, expect, test } from 'bun:test';
import { buildBrief, standingRuleStats } from '../src/brief';
import { tx } from '../src/context';
import { listMessages, removeStandingRule, sendMessage } from '../src/messages';
import { setPaused } from '../src/project';
import { nudgeRuleCompaction } from '../src/rule-compaction';
import { runTick } from '../src/scheduler';
import { addAgent, createTestContext } from './helpers';

const rule = (ctx: ReturnType<typeof createTestContext>['ctx'], body: string) =>
  sendMessage(ctx, { from: 'agent:A-1', to: 'all', body, standingRule: true });

describe('standing rule compaction', () => {
  test('small rules fit; more than twelve trigger one message through the tick', () => {
    const { ctx } = createTestContext();
    const lead = addAgent(ctx, 'alice', 'lead');
    for (let i = 0; i < 12; i++) rule(ctx, `Rule ${i}`);
    expect(standingRuleStats(ctx)).toMatchObject({ count: 12, characters: 74, shown: 12, lead: true });
    expect(nudgeRuleCompaction(ctx)).toBeNull();
    rule(ctx, 'Rule 12');
    runTick(ctx);
    const messages = listMessages(ctx, { target: 'lead' });
    const nudge = messages.find((message) => message.body.startsWith('There are 13 active standing rules'));
    expect(nudge?.body).toContain('your brief shows 13');
    for (const instruction of ['list_rules', 'retire_rules', 'under 600 characters', 'past deadlines', 'finished tasks', 'stages that are over', "only people may retire people's rules"]) {
      expect(nudge?.body).toContain(instruction);
    }
    expect(buildBrief(ctx, lead).length).toBeLessThanOrEqual(8000);
    expect(nudgeRuleCompaction(ctx)).toBeNull();
  });

  test('fewer than thirteen overflowing rules trigger too; stats use the actual brief', () => {
    const { ctx } = createTestContext();
    const lead = addAgent(ctx, 'alice', 'lead');
    for (let i = 0; i < 10; i++) rule(ctx, `${i} ${'x'.repeat(580)}`);
    const stats = standingRuleStats(ctx);
    const brief = buildBrief(ctx, lead);
    expect(stats.count).toBe(10);
    expect(stats.characters).toBe(5820);
    expect(stats.shown).toBeLessThan(stats.count);
    expect(stats.shown).toBe([...brief.matchAll(/^- #\d+ by agent:/gm)].length);
    expect(nudgeRuleCompaction(ctx)?.body).toContain(`your brief shows ${stats.shown}`);
  });

  test('hourly limit survives new helper calls and uses prior events, including the exact hour boundary', () => {
    const { ctx, clock } = createTestContext();
    addAgent(ctx, 'alice', 'lead');
    for (let i = 0; i < 13; i++) rule(ctx, 'Short');
    // As after restarting the hub: the only throttle state is an existing event.
    tx(ctx, (emit) => emit({ type: 'lead.rules_nudged', actor: 'system' }));
    expect(nudgeRuleCompaction(ctx)).toBeNull();
    clock.advance(60 * 60_000 - 1);
    expect(nudgeRuleCompaction(ctx)).toBeNull();
    clock.advance(1);
    expect(nudgeRuleCompaction(ctx)).not.toBeNull();
    expect(nudgeRuleCompaction(ctx)).toBeNull();
    expect(listMessages(ctx, { target: 'lead' })).toHaveLength(1);
  });

  test('no seat or no pressure sends nothing; retired rules do not count', () => {
    const { ctx } = createTestContext();
    const ids = Array.from({ length: 13 }, () => rule(ctx, 'Short').id);
    expect(nudgeRuleCompaction(ctx)).toBeNull();
    addAgent(ctx, 'alice', 'lead');
    for (const id of ids) removeStandingRule(ctx, id, 'user:alice');
    expect(standingRuleStats(ctx)).toMatchObject({ count: 0, characters: 0, shown: 0 });
    expect(nudgeRuleCompaction(ctx)).toBeNull();
    expect(listMessages(ctx, { target: 'lead' })).toEqual([]);
  });

  test('a paused project sends nothing, even through the tick; resuming sends the message', () => {
    const { ctx } = createTestContext();
    addAgent(ctx, 'alice', 'lead');
    for (let i = 0; i < 13; i++) rule(ctx, 'Short');
    setPaused(ctx, true, 'user:alice');
    expect(nudgeRuleCompaction(ctx)).toBeNull();
    runTick(ctx);
    expect(listMessages(ctx, { target: 'lead' }).filter((message) => message.from === 'system')).toEqual([]);
    setPaused(ctx, false, 'user:alice');
    expect(nudgeRuleCompaction(ctx)?.body).toContain('There are 13 active standing rules');
  });
});
