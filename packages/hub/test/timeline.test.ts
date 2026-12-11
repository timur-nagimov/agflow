import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TimelineInput } from '@agflow/core';
import { createContext, tx } from '../src/context';
import { listEvents } from '../src/events';
import { listMessages } from '../src/messages';
import { setDeadline } from '../src/project';
import { resetProject } from '../src/reset';
import { loadLines, runTick, workerLoad } from '../src/scheduler';
import { getTimeline, setTimeline, startStages, timelineLines } from '../src/timeline';
import { createTestContext, makeConfig, markHubAlive, TestClock } from './helpers';

const HOUR = 3_600_000;
const iso = (at: number) => new Date(at).toISOString();
const actor = 'user:alice';
const empty: TimelineInput = { startsAt: null, deadline: null, stages: [] };
const reset = { name: 'next', repo: 'https://example.invalid/next', deadlineAt: null, goal: 'Ship it.', rules: [] };
const events = (ctx: Parameters<typeof getTimeline>[0], type: string) =>
  listEvents(ctx.db).filter((event) => event.type === type);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('timeline state', () => {
  test('sorts stages, normalizes notes, sets the deadline and skips unchanged events', () => {
    const { ctx } = createTestContext();
    const now = ctx.now();
    expect(getTimeline(ctx)).toEqual({ startsAt: null, deadlineAt: null, stages: [] });
    const input = { startsAt: iso(now), deadline: iso(now + 3 * HOUR), stages: [
      { at: iso(now + 2 * HOUR), name: 'Final', note: 'Switch servers' },
      { at: iso(now + HOUR), name: 'Training' },
    ] };
    const timeline = setTimeline(ctx, input, actor);
    expect(timeline).toEqual({ startsAt: now, deadlineAt: now + 3 * HOUR, stages: [
      { at: now + HOUR, name: 'Training', note: null },
      { at: now + 2 * HOUR, name: 'Final', note: 'Switch servers' },
    ] });
    expect(events(ctx, 'project.timeline_set')).toMatchObject([{ actor, data: { startsAt: now, stages: timeline.stages } }]);
    setTimeline(ctx, input, actor);
    expect([events(ctx, 'project.timeline_set').length, events(ctx, 'project.deadline_set').length]).toEqual([1, 1]);
    setTimeline(ctx, { ...input, deadline: null }, actor);
    expect([getTimeline(ctx).deadlineAt, events(ctx, 'project.timeline_set').length]).toEqual([null, 1]);
    setDeadline(ctx, now + 4 * HOUR, actor);
    expect(getTimeline(ctx).deadlineAt).toBe(now + 4 * HOUR);
  });

  test('the whole update rolls back together and publishes only committed state', () => {
    const { ctx } = createTestContext();
    const heard: unknown[] = [];
    ctx.bus.subscribe(() => heard.push(getTimeline(ctx)));
    const input = { ...empty, startsAt: iso(ctx.now()), deadline: iso(ctx.now() + HOUR) };
    expect(() => tx(ctx, () => { setTimeline(ctx, input, actor); throw new Error('rollback'); })).toThrow('rollback');
    expect([getTimeline(ctx), heard]).toEqual([{ startsAt: null, deadlineAt: null, stages: [] }, []]);
    const result = setTimeline(ctx, input, actor);
    expect(heard).toEqual([result, result]);
  });

  test('reset clears the schedule and defaults the start to the reset time, including another reset', () => {
    const { ctx, clock } = createTestContext();
    setTimeline(ctx, { ...empty, stages: [{ at: iso(ctx.now() + HOUR), name: 'Old' }] }, actor);
    clock.advance(HOUR);
    resetProject(ctx, reset, actor);
    expect(getTimeline(ctx)).toEqual({ startsAt: ctx.now(), stages: [], deadlineAt: null });
    clock.advance(HOUR);
    resetProject(ctx, reset, actor);
    expect(getTimeline(ctx).startsAt).toBe(ctx.now());
  });

  test('ignores retained timeline and stage events before the newest reset id', () => {
    const { ctx } = createTestContext();
    const future = ctx.now() + HOUR;
    setTimeline(ctx, { ...empty, stages: [{ at: iso(future), name: 'Old' }] }, actor);
    tx(ctx, (emit) => emit({ type: 'project.reset', actor }));
    expect(getTimeline(ctx)).toEqual({ startsAt: ctx.now(), stages: [], deadlineAt: null });
  });
});

describe('stage duty', () => {
  test('the tick fires every due stage in time order once and sends its note to humans and lead', () => {
    const { ctx, clock } = createTestContext();
    const now = ctx.now();
    setTimeline(ctx, { ...empty, stages: [
      { at: iso(now + 2 * HOUR), name: 'Final', note: 'switch the bot to the final server' },
      { at: iso(now + HOUR), name: 'Training' },
    ] }, actor);
    expect(startStages(ctx)).toBe(0);
    clock.advance(2 * HOUR);
    markHubAlive(ctx);
    runTick(ctx);
    expect(events(ctx, 'project.stage_started').map((event) => event.data)).toEqual([
      { name: 'Training', at: now + HOUR }, { name: 'Final', at: now + 2 * HOUR },
    ]);
    for (const to of ['humans', 'lead']) {
      expect(listMessages(ctx, { target: to }).filter((message) => message.body.startsWith('Stage started:')).map((message) => [message.from, message.body])).toEqual([
        ['system', 'Stage started: Final (2026-10-26 14:00 UTC).\nswitch the bot to the final server'],
        ['system', 'Stage started: Training (2026-10-26 13:00 UTC).'],
      ]);
    }
    expect(startStages(ctx)).toBe(0);
  });

  test('a fresh context on the same database does not announce a stage again', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agflow-timeline-'));
    dirs.push(dir);
    const clock = new TestClock();
    const options = { dbPath: join(dir, 'hub.db'), config: makeConfig(), now: clock.now };
    const ctx = createContext(options);
    setTimeline(ctx, { ...empty, stages: [{ at: iso(ctx.now() + HOUR), name: 'Final' }] }, actor);
    clock.advance(HOUR);
    expect(startStages(ctx)).toBe(1);
    ctx.db.close();
    const fresh = createContext(options);
    expect(startStages(fresh)).toBe(0);
    expect(events(fresh, 'project.stage_started')).toHaveLength(1);
    fresh.db.close();
  });

  test('a past stage stays silent after note edits and removal/re-addition; one at exactly the set time fires', () => {
    const { ctx, clock } = createTestContext();
    const stages = [{ at: iso(ctx.now() - 1), name: 'Past' }, { at: iso(ctx.now()), name: 'Now' }];
    setTimeline(ctx, { ...empty, stages }, actor);
    clock.advance(HOUR);
    setTimeline(ctx, { ...empty, stages: stages.map((stage) => ({ ...stage, note: 'New note' })) }, actor);
    expect(startStages(ctx)).toBe(1);
    expect(events(ctx, 'project.stage_started').map((event) => event.data.name)).toEqual(['Now']);
    setTimeline(ctx, empty, actor);
    setTimeline(ctx, { ...empty, stages }, actor);
    expect(startStages(ctx)).toBe(0);
  });

  test('a stage deleted or moved away before its time and put back after it stays silent', () => {
    const { ctx, clock } = createTestContext();
    const final = { at: iso(ctx.now() + HOUR), name: 'Final' };
    setTimeline(ctx, { ...empty, stages: [final] }, actor);
    clock.advance(HOUR / 2);
    setTimeline(ctx, empty, actor);
    clock.advance(HOUR);
    setTimeline(ctx, { ...empty, stages: [final] }, actor);
    expect(startStages(ctx)).toBe(0);
    const semi = { at: iso(ctx.now() + HOUR), name: 'Semi' };
    setTimeline(ctx, { ...empty, stages: [final, semi] }, actor);
    clock.advance(HOUR / 2);
    setTimeline(ctx, { ...empty, stages: [final, { ...semi, at: iso(ctx.now() + 2 * HOUR) }] }, actor);
    clock.advance(HOUR);
    setTimeline(ctx, { ...empty, stages: [final, semi] }, actor);
    expect(startStages(ctx)).toBe(0);
    expect([events(ctx, 'project.stage_started'), listMessages(ctx, { target: 'lead' })]).toEqual([[], []]);
  });

  test('a note edit before or after firing does not fire again; an edited time or name fires anew', () => {
    const { ctx, clock } = createTestContext();
    const at = ctx.now() + HOUR;
    const save = (time: number, name: string, note: string) =>
      setTimeline(ctx, { ...empty, stages: [{ at: iso(time), name, note }] }, actor);
    save(at, 'Final', 'First');
    clock.advance(HOUR / 2);
    save(at, 'Final', 'Second');
    clock.advance(HOUR / 2);
    expect(startStages(ctx)).toBe(1);
    expect(listMessages(ctx, { target: 'lead' })[0]?.body).toContain('Second');
    save(at, 'Final', 'Third');
    expect(startStages(ctx)).toBe(0);
    save(at + HOUR, 'Final', 'Third');
    clock.advance(HOUR / 2);
    save(at + HOUR, 'Final round', 'Third');
    clock.advance(HOUR / 2);
    expect(startStages(ctx)).toBe(1);
    save(at + 2 * HOUR, 'Final round', 'Third');
    clock.advance(HOUR);
    expect(startStages(ctx)).toBe(1);
    expect(events(ctx, 'project.stage_started')).toHaveLength(3);
  });

  test('the earliest entry controls eligibility even when its note changes after the stage time', () => {
    const { ctx, clock } = createTestContext();
    const stage = { at: iso(ctx.now() + HOUR), name: 'Final', note: 'First' };
    setTimeline(ctx, { ...empty, stages: [stage] }, actor);
    clock.advance(2 * HOUR);
    setTimeline(ctx, { ...empty, stages: [{ ...stage, note: 'Latest' }] }, actor);
    expect(startStages(ctx)).toBe(1);
    expect(listMessages(ctx, { target: 'lead' })[0]?.body).toContain('Latest');
  });

  test('a reset lets the same key fire in the new project', () => {
    const { ctx, clock } = createTestContext();
    const at = ctx.now() + HOUR;
    // Historical events from another project must not claim this stage.
    tx(ctx, (emit) => emit({ type: 'project.stage_started', actor: 'system', data: { at, name: 'Final' } }));
    tx(ctx, (emit) => emit({ type: 'project.reset', actor }));
    setTimeline(ctx, { ...empty, stages: [{ at: iso(at), name: 'Final' }] }, actor);
    clock.advance(HOUR);
    expect(startStages(ctx)).toBe(1);
  });
});

describe('timeline report', () => {
  test('without stages the deadline line is unchanged', () => {
    const { ctx, clock } = createTestContext();
    expect(timelineLines(ctx, ctx.now())).toEqual(['Deadline: no deadline.']);
    setDeadline(ctx, ctx.now() + HOUR, actor);
    expect(timelineLines(ctx, ctx.now())).toEqual(['Deadline: 2026-10-26 13:00 UTC, 1 h 0 min left.']);
    clock.advance(HOUR + 10 * 60_000);
    expect(timelineLines(ctx, ctx.now())).toEqual(['Deadline: 2026-10-26 13:00 UTC, passed 10 min ago.']);
  });

  test('before, between and after stages, the report has at most two lines', () => {
    const { ctx, clock } = createTestContext();
    const now = ctx.now();
    setTimeline(ctx, { ...empty, deadline: iso(now + 4 * HOUR), stages: [
      { at: iso(now + HOUR), name: 'Training' }, { at: iso(now + 3 * HOUR), name: 'Final' },
    ] }, actor);
    expect(timelineLines(ctx, now)).toEqual([
      'Stage: not started; next: Training at 2026-10-26 13:00 UTC, in 1 h 0 min.',
      'Deadline: 2026-10-26 16:00 UTC, 4 h 0 min left.',
    ]);
    clock.advance(2 * HOUR);
    expect(timelineLines(ctx, ctx.now())[0]).toBe(
      'Stage: Training since 2026-10-26 13:00 UTC (1 h 0 min ago); next: Final at 2026-10-26 15:00 UTC, in 1 h 0 min.',
    );
    expect(loadLines(ctx, workerLoad(ctx)).slice(-2)).toEqual(timelineLines(ctx, ctx.now()));
    clock.advance(HOUR);
    expect(timelineLines(ctx, ctx.now())[0]).toBe('Stage: Final since 2026-10-26 15:00 UTC (0 min ago).');
  });

  test('after the start and before the first stage, the report says when it started', () => {
    const { ctx } = createTestContext();
    const now = ctx.now();
    setTimeline(ctx, { startsAt: iso(now - HOUR), deadline: iso(now + 6 * HOUR), stages: [{ at: iso(now + 5 * HOUR), name: 'Freeze' }] }, actor);
    expect(timelineLines(ctx, now - 2 * HOUR)[0]).toBe('Stage: not started; next: Freeze at 2026-10-26 17:00 UTC, in 7 h 0 min.');
    expect(timelineLines(ctx, now)[0]).toBe(
      'Stage: started at 2026-10-26 11:00 UTC (1 h 0 min ago); next: Freeze at 2026-10-26 17:00 UTC, in 5 h 0 min.',
    );
  });
});
