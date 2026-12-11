import type { Timeline } from '@agflow/core';

/** A schedule time in the browser's zone, including the date and zone. */
export function scheduleTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  });
}

/** A short remaining or elapsed time for the header. */
export function timeLeft(at: number, now: number): string {
  const minutes = Math.round(Math.abs(at - now) / 60_000);
  const span = minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return at >= now ? `in ${span}` : `${span} ago`;
}

/** The strip's text and bar geometry; a schedule without a deadline has no strip. */
export function timelineStrip(timeline: Timeline, now: number) {
  const { startsAt, deadlineAt } = timeline;
  if (deadlineAt === null) return null;
  const stages = [...timeline.stages].sort((a, b) => a.at - b.at);
  const current = stages.filter((stage) => stage.at <= now).at(-1);
  const next = stages.find((stage) => stage.at > now);
  const range = startsAt === null ? 0 : deadlineAt - startsAt;
  const position = (at: number) => Math.min(1, Math.max(0, (at - (startsAt as number)) / range));
  return {
    current: current?.name ?? (stages.length === 0 && startsAt !== null && now >= startsAt ? 'Started' : 'Not started'),
    next: next ? `${next.name} ${timeLeft(next.at, now)}` : null,
    deadline: `Deadline ${timeLeft(deadlineAt, now)}`,
    progress: range > 0 ? position(now) : null,
    ticks: range > 0 ? stages.filter((stage) => stage.at >= (startsAt as number) && stage.at <= deadlineAt)
      .map((stage) => ({ at: stage.at, name: stage.name, position: position(stage.at) })) : [],
  };
}

/** Epoch ms in the browser's zone, as ISO 8601 without the zone, to the millisecond. */
const localIso = (ms: number): string => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, -1);

/** Epoch ms as a datetime-local value in the browser's zone, to the minute. */
export function localTimeInput(ms: number | null): string {
  return ms === null ? '' : localIso(ms).slice(0, 16);
}

/** A datetime-local value as ISO 8601 with the offset at that local time; empty means unset. */
export function localTimeIso(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error('Enter a valid date and time.');
  const offset = -date.getTimezoneOffset();
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return `${localIso(date.getTime())}${offset >= 0 ? '+' : '-'}${pad(offset / 60)}:${pad(offset % 60)}`;
}

/**
 * An editor field's time as ISO 8601: the time it was loaded with, to the millisecond, while the field still shows it,
 * so saving the editor moves nothing left alone (a stage's key, a deadline the hub has already reached).
 */
export function editedTime(value: string, original: number | null): string | null {
  if (original !== null && value === localTimeInput(original)) return new Date(original).toISOString();
  return localTimeIso(value);
}
