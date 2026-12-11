import type { Message } from '@agflow/core';

/** How many rows a long list shows at first, and how many more each "Show more" adds. */
export const LIST_PAGE = 200;
/** How many cards a board column shows until "Show all N". */
export const BOARD_PAGE = 25;

/** A board column's cards, in the column's own order (Done and Closed newest first): the first BOARD_PAGE unless all. */
export function boardItems<T>(cards: readonly T[], all: boolean): readonly T[] {
  return all ? cards : cards.slice(0, BOARD_PAGE);
}

/** The limit newest of items by time, kept in the order they came in. */
export function newestOf<T>(items: readonly T[], time: (item: T) => number, limit: number): T[] {
  if (items.length <= limit) return [...items];
  const kept = new Set([...items].sort((a, b) => time(b) - time(a)).slice(0, limit));
  return items.filter((item) => kept.has(item));
}

/** The selected rule ids that are still active rules, after a live update retired or removed some. */
export function selectedRuleIds(rules: readonly Message[], selected: readonly number[]): number[] {
  const active = new Set(rules.filter((rule) => rule.ruleActive).map((rule) => rule.id));
  return selected.filter((id) => active.has(id));
}
