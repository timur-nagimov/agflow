import { describe, expect, test } from 'bun:test';
import type { Timeline } from '@agflow/core';
import { createApi } from '../src/api';
import { editedTime, localTimeInput, localTimeIso, scheduleTime, timeLeft, timelineStrip } from '../src/timeline';
import { describeEvent } from '../src/format';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-11T16:00:00Z');
const timeline: Timeline = {
  startsAt: NOW, deadlineAt: NOW + 4 * HOUR,
  stages: [{ at: NOW + HOUR, name: 'Training', note: null }, { at: NOW + 3 * HOUR, name: 'Final', note: 'Switch' }],
};

describe('timeline strip', () => {
  test('no deadline hides the strip; before, between and after stages it shows the current and next stage', () => {
    expect(timelineStrip({ ...timeline, deadlineAt: null }, NOW)).toBeNull();
    expect(timelineStrip(timeline, NOW - HOUR)).toMatchObject({ current: 'Not started', next: 'Training in 2 h 0 min', progress: 0 });
    expect(timelineStrip(timeline, NOW + HOUR)).toMatchObject({ current: 'Training', next: 'Final in 2 h 0 min', deadline: 'Deadline in 3 h 0 min', progress: 0.25 });
    expect(timelineStrip(timeline, NOW + 5 * HOUR)).toMatchObject({ current: 'Final', next: null, deadline: 'Deadline 1 h 0 min ago', progress: 1 });
    expect(timelineStrip({ ...timeline, stages: [] }, NOW)?.current).toBe('Started');
    // Between the start and the first stage the hackathon has started, with or without stages.
    expect(timelineStrip(timeline, NOW + HOUR / 2)).toMatchObject({ current: 'Started', next: 'Training in 30 min' });
  });

  test('progress and ticks use start to deadline, ignoring stages outside the interval', () => {
    const view = timelineStrip({ ...timeline, stages: [
      ...timeline.stages, { at: NOW - 1, name: 'Outside', note: null }, { at: NOW + 5 * HOUR, name: 'Later', note: null },
    ] }, NOW + 2 * HOUR);
    expect(view?.progress).toBe(0.5);
    expect(view?.ticks.map((tick) => [tick.name, tick.position])).toEqual([['Training', 0.25], ['Final', 0.75]]);
    for (const startsAt of [null, NOW + 4 * HOUR, NOW + 5 * HOUR]) {
      expect(timelineStrip({ ...timeline, startsAt }, NOW)).toMatchObject({ progress: null, ticks: [] });
    }
  });

  test('time left uses minutes and hours, including elapsed and exact-boundary times', () => {
    expect(timeLeft(NOW + 30 * 60_000, NOW)).toBe('in 30 min');
    expect(timeLeft(NOW - 90 * 60_000, NOW)).toBe('1 h 30 min ago');
    expect(timeLeft(NOW, NOW)).toBe('in 0 min');
  });

  test('editor times round-trip through the local zone with an explicit ISO offset', () => {
    expect(localTimeInput(null)).toBe('');
    expect(localTimeIso('')).toBeNull();
    const local = localTimeInput(NOW);
    const iso = localTimeIso(local) as string;
    expect(iso).toMatch(/T\d{2}:\d{2}:00\.000[+-]\d{2}:\d{2}$/);
    expect(Date.parse(iso)).toBe(NOW);
    expect(local).toHaveLength(16);
    // Relative CLI times include seconds and milliseconds; a field left alone keeps them, so a note-only edit keeps
    // the stage's key and a deadline already reached stays the same.
    for (const ms of [NOW + 45_123, NOW + 180 * 24 * HOUR + 30_456]) {
      expect(Date.parse(editedTime(localTimeInput(ms), ms) as string)).toBe(ms);
      expect(Date.parse(editedTime(localTimeInput(ms + 60_000), ms) as string)).toBe(ms + 60_000 - (ms % 60_000));
    }
    expect(editedTime('', NOW)).toBeNull();
    expect(Date.parse(editedTime(local, null) as string)).toBe(NOW);
    expect(() => localTimeIso('bad')).toThrow('valid date');
    expect(scheduleTime(NOW)).toBe(new Date(NOW).toLocaleString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
    }));
  });

  test('the API reads and saves the timeline through the people routes', async () => {
    const calls: { url: string; method: string; body: unknown }[] = [];
    const api = createApi(async (url, init) => {
      calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null });
      return Response.json(timeline);
    });
    expect(await api.timeline()).toEqual(timeline);
    const input = { startsAt: null, deadline: null, stages: [] };
    expect(await api.saveTimeline(input)).toEqual(timeline);
    expect(calls).toEqual([
      { url: '/api/project/timeline', method: 'GET', body: null },
      { url: '/api/project/timeline', method: 'PUT', body: input },
    ]);
  });

  test('timeline events have plain descriptions', () => {
    const event = { id: 1, ts: NOW, actor: 'system', subject: null, data: { name: 'Final', at: NOW } };
    expect(describeEvent({ ...event, type: 'project.stage_started' })).toBe('Stage started: Final');
    expect(describeEvent({ ...event, type: 'project.timeline_set', actor: 'user:alice' })).toContain('updated the project timeline');
  });
});
