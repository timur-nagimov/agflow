import type { Message } from '@agflow/core';

/** How many rows a long list shows at first, and how many more each "Show more" adds. */
export const LIST_PAGE = 200;
/** How many cards a board column shows until "Show all N". */
export const BOARD_PAGE = 25;

/**
 * A board column's cards, unless all: the BOARD_PAGE that changed last, kept in the column's own order (priority for
 * the open columns; Done and Closed newest first).
 */
export function boardItems<T extends { updatedAt: number }>(cards: readonly T[], all: boolean): readonly T[] {
  return all ? cards : newestOf(cards, (card) => card.updatedAt, BOARD_PAGE);
}

/** The limit newest of items by time, kept in the order they came in. */
export function newestOf<T>(items: readonly T[], time: (item: T) => number, limit: number): T[] {
  if (items.length <= limit) return [...items];
  const kept = new Set([...items].sort((a, b) => time(b) - time(a)).slice(0, limit));
  return items.filter((item) => kept.has(item));
}

/** The last limit of a list kept oldest first, such as a task's handoffs: its newest, still oldest first. */
export function lastOf<T>(items: readonly T[], limit: number): T[] {
  return items.slice(Math.max(0, items.length - limit));
}

/** A page of messages the hub sent newest first, in chat order: oldest first, the newest next to the composer. */
export function chatOrder<T>(newestFirst: readonly T[]): T[] {
  return [...newestFirst].reverse();
}

/**
 * Whether a list fetched a page at a time and topped up live has more than it shows: the last fetch filled its page,
 * or live rows pushed the list past the limit. Never past max.
 */
export function hasMore(fetched: number, total: number, limit: number, max: number): boolean {
  return limit < max && (fetched >= limit || total > limit);
}

/** The selected rule ids that are still active rules, after a live update retired or removed some. */
export function selectedRuleIds(rules: readonly Message[], selected: readonly number[]): number[] {
  const active = new Set(rules.filter((rule) => rule.ruleActive).map((rule) => rule.id));
  return selected.filter((id) => active.has(id));
}
