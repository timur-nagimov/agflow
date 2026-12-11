// Standing rules compaction. Every brief shows as many standing rules as fit, newest first; once they no longer all fit
// in the lead's brief, or there are more than RULES_NUDGE_COUNT, the hub asks the lead to merge and retire them, at most
// once an hour (lead.rules_nudged events, so a restarted hub keeps the limit).
import type { Message } from '@agflow/core';
import { standingRuleStats } from './brief';
import { type HubContext, tx } from './context';
import { seatHolderId } from './hub-state';
import { insertMessage } from './messages';
import { getProject } from './project';

/** More active standing rules than this ask for compaction even when they all fit. */
export const RULES_NUDGE_COUNT = 12;
const RULES_NUDGE_INTERVAL_MS = 60 * 60_000;

/** When the hub last asked the lead to compact the standing rules, or null. */
function lastRulesNudgeAt(ctx: HubContext): number | null {
  const row = ctx.db.query("SELECT MAX(ts) AS ts FROM events WHERE type = 'lead.rules_nudged'").get() as { ts: number | null };
  return row.ts;
}

/**
 * The compaction nudge, run by every tick: while the project runs, the seat is held and the active standing rules
 * number more than RULES_NUDGE_COUNT or do not all fit in the lead's brief, one message to the lead, at most once an
 * hour. A paused project stays quiet, so that the message does not wake a holding runner lead. The message, or null.
 */
export function nudgeRuleCompaction(ctx: HubContext): Message | null {
  if (getProject(ctx).paused || seatHolderId(ctx) === null) return null;
  const last = lastRulesNudgeAt(ctx);
  if (last !== null && ctx.now() - last < RULES_NUDGE_INTERVAL_MS) return null;
  const stats = standingRuleStats(ctx);
  if (stats.count <= RULES_NUDGE_COUNT && stats.shown === stats.count) return null;
  return tx(ctx, (emit) => {
    emit({ type: 'lead.rules_nudged', actor: 'system', data: { ...stats } });
    return insertMessage(ctx, emit, {
      from: 'system',
      to: 'lead',
      body:
        `There are ${stats.count} active standing rules, ${stats.characters} characters; your brief shows ${stats.shown} of ` +
        'them. Compact them: call list_rules; post a few merged standing rules, each under 600 characters, that keep ' +
        'only what still holds; then retire the rules they replace with retire_rules and a reason. Drop rules about past ' +
        'deadlines, finished tasks or stages that are over. Name to people (send_message to "humans") the rules of ' +
        "theirs that look out of date: only people may retire people's rules.",
    });
  });
}
