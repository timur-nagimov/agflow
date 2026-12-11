// The hackathon's timeline: a start, up to 12 stages and the deadline. The start and stages live in events, newest
// first (project.timeline_set), and the deadline stays in the project's row; a reset empties the events, so it clears
// them. When a stage's time comes, the hub tells people and the lead once (project.stage_started).
import type { Timeline, TimelineInput } from '@agflow/core';
import { type HubContext, tx } from './context';
import { insertMessage } from './messages';
import { getProject, setDeadline } from './project';
import { at, span } from './time';

/** The newest project.reset: what came before it belongs to the old project. */
function latestReset(ctx: HubContext): { id: number; ts: number } | null {
  return ctx.db.query("SELECT id, ts FROM events WHERE type = 'project.reset' ORDER BY id DESC LIMIT 1").get() as
    { id: number; ts: number } | null;
}

/** The newest schedule after the latest reset; a reset supplies the default start. */
export function getTimeline(ctx: HubContext): Timeline {
  const reset = latestReset(ctx);
  const row = ctx.db.query(
    "SELECT data FROM events WHERE type = 'project.timeline_set' AND id > $after ORDER BY id DESC LIMIT 1",
  ).get({ after: reset?.id ?? 0 }) as { data: string } | null;
  const schedule = row === null
    ? { startsAt: reset?.ts ?? null, stages: [] }
    : JSON.parse(row.data) as Pick<Timeline, 'startsAt' | 'stages'>;
  return { ...schedule, deadlineAt: getProject(ctx).deadlineAt };
}

/** Sets start, stages and deadline together; unchanged values emit no events. */
export function setTimeline(ctx: HubContext, input: TimelineInput, actor: string): Timeline {
  return tx(ctx, (emit) => {
    const before = getTimeline(ctx);
    const startsAt = input.startsAt === null ? null : Date.parse(input.startsAt);
    const stages = input.stages.map((stage) => ({
      at: Date.parse(stage.at), name: stage.name, note: stage.note ?? null,
    })).sort((a, b) => a.at - b.at);
    setDeadline(ctx, input.deadline === null ? null : Date.parse(input.deadline), actor);
    if (before.startsAt !== startsAt || JSON.stringify(before.stages) !== JSON.stringify(stages)) {
      emit({ type: 'project.timeline_set', actor, data: { startsAt, stages } });
    }
    return getTimeline(ctx);
  });
}

/**
 * Announces each due stage once per (time, name), across restarts, if the timeline in force at its time held it: a
 * stage entered, re-added or moved back after its time stays silent.
 */
export function startStages(ctx: HubContext): number {
  return tx(ctx, (emit) => {
    const after = latestReset(ctx)?.id ?? 0;
    let started = 0;
    for (const stage of getTimeline(ctx).stages) {
      if (stage.at > ctx.now()) break;
      const key = { after, at: stage.at, name: stage.name };
      const fired = ctx.db.query(
        `SELECT 1 FROM events WHERE id > $after AND type = 'project.stage_started'
         AND json_extract(data, '$.at') = $at AND json_extract(data, '$.name') = $name LIMIT 1`,
      ).get(key);
      if (fired !== null) continue;
      const scheduled = ctx.db.query(
        `SELECT 1 FROM events e, json_each(e.data, '$.stages') s
         WHERE e.id = (SELECT MAX(id) FROM events WHERE id > $after AND type = 'project.timeline_set' AND ts <= $at)
         AND json_extract(s.value, '$.at') = $at AND json_extract(s.value, '$.name') = $name LIMIT 1`,
      ).get(key);
      if (scheduled === null) continue;
      emit({ type: 'project.stage_started', actor: 'system', data: { name: stage.name, at: stage.at } });
      const body = `Stage started: ${stage.name} (${at(stage.at)}).${stage.note ? `\n${stage.note}` : ''}`;
      for (const to of ['humans', 'lead']) insertMessage(ctx, emit, { from: 'system', to, body });
      started++;
    }
    return started;
  });
}

/** At most two schedule lines for the situation report and the idle nudge. */
export function timelineLines(ctx: HubContext, now: number): string[] {
  const { startsAt, stages, deadlineAt } = getTimeline(ctx);
  const left = deadlineAt === null ? null : deadlineAt - now;
  const deadline = left === null ? 'Deadline: no deadline.'
    : `Deadline: ${at(deadlineAt as number)}, ${left >= 0 ? `${span(left)} left` : `passed ${span(left)} ago`}.`;
  if (stages.length === 0) return [deadline];
  const current = stages.filter((stage) => stage.at <= now).at(-1);
  const next = stages.find((stage) => stage.at > now);
  const stage = current ? `${current.name} since ${at(current.at)} (${span(now - current.at)} ago)`
    : startsAt !== null && startsAt <= now ? `started at ${at(startsAt)} (${span(now - startsAt)} ago)` : 'not started';
  const upcoming = next ? `; next: ${next.name} at ${at(next.at)}, in ${span(next.at - now)}` : '';
  return [`Stage: ${stage}${upcoming}.`, deadline];
}
