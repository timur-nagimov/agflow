// The project's hackathon format: product (the default: build a product from a spec for a jury), game (a bot that plays
// through the organisers' API, scored on their leaderboard) or ops (keep a broken production stand up, scored on its
// uptime). It lives in project.format_set events, newest first, so it needs no column: a project reset empties the
// events, and agflow start's reset records the format it was given.
import type { ProjectFormat } from '@agflow/core';
import { type HubContext, tx } from './context';
import { insertMessage } from './messages';

/** The project's format: the newest project.format_set's, or product when there is none. */
export function projectFormat(ctx: HubContext): ProjectFormat {
  const row = ctx.db
    .query("SELECT json_extract(data, '$.format') AS format FROM events WHERE type = 'project.format_set' ORDER BY id DESC LIMIT 1")
    .get() as { format: ProjectFormat } | null;
  return row?.format ?? 'product';
}

/**
 * PUT /api/project/format: sets the project's format and tells the lead, whose guide follows it from its next brief,
 * to read that brief now: a runner lead's brief came with its attempt. Repeating the current format is a no-op. Returns
 * the format.
 */
export function setProjectFormat(ctx: HubContext, format: ProjectFormat, actor: string): ProjectFormat {
  return tx(ctx, (emit) => {
    if (projectFormat(ctx) === format) return format;
    emit({ type: 'project.format_set', actor, data: { format } });
    insertMessage(ctx, emit, {
      from: 'system',
      to: 'lead',
      body:
        `The project's format is now ${format}. A lead's brief carries that format's planning lines from now on: ` +
        'call `get_brief` to read them now, and plan for it.',
    });
    return format;
  });
}
