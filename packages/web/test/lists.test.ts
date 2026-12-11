import { describe, expect, test } from 'bun:test';
import type { Message } from '@agflow/core';
import { BOARD_PAGE, LIST_PAGE, boardItems, chatOrder, hasMore, lastOf, newestOf, selectedRuleIds } from '../src/lists';

describe('long list helpers', () => {
  test("a board column shows the 25 cards that changed last, in the column's order, until Show all", () => {
    // Done and Closed: newest first already, so the first 25.
    const done = Array.from({ length: 60 }, (_, i) => ({ id: `T-${i + 1}`, updatedAt: 1000 - i }));
    expect(BOARD_PAGE).toBe(25);
    expect(boardItems(done, false)).toEqual(done.slice(0, 25));
    expect(boardItems(done, true)).toEqual(done);
    expect(boardItems(done.slice(0, 3), false)).toEqual(done.slice(0, 3));
    // An open column in priority order: the newest 25 stay, in priority order, wherever they sit.
    const todo = Array.from({ length: 60 }, (_, i) => ({ id: `T-${i + 1}`, updatedAt: (i * 7) % 60 }));
    const shown = boardItems(todo, false);
    expect(shown).toHaveLength(25);
    expect(shown.every((card) => card.updatedAt >= 35)).toBe(true);
    expect(shown.map((card) => todo.indexOf(card))).toEqual([...shown.map((card) => todo.indexOf(card))].sort((a, b) => a - b));
  });

  test("a task's thread reads oldest first with the newest page; handoffs keep their newest steps", () => {
    const page = [{ id: 9 }, { id: 7 }, { id: 4 }];
    expect(chatOrder(page)).toEqual([{ id: 4 }, { id: 7 }, { id: 9 }]);
    expect(page[0]?.id).toBe(9);
    expect(lastOf([1, 2, 3, 4, 5], 2)).toEqual([4, 5]);
    expect(lastOf([1, 2], 200)).toEqual([1, 2]);
    expect(lastOf([1, 2], 0)).toEqual([]);
  });

  test('Show more appears when the last fetch filled its page or live rows pushed the list past the limit', () => {
    expect(hasMore(200, 200, 200, 1000)).toBe(true);
    expect(hasMore(150, 150, 200, 1000)).toBe(false);
    expect(hasMore(150, 230, 200, 1000)).toBe(true);
    expect(hasMore(1000, 1200, 1000, 1000)).toBe(false);
  });

  test('a list keeps the newest items by time, in the order they came in', () => {
    const items = Array.from({ length: 501 }, (_, i) => ({ id: i }));
    const oldestFirst = newestOf(items, (item) => item.id, LIST_PAGE);
    expect(oldestFirst).toHaveLength(200);
    expect(oldestFirst[0]?.id).toBe(301);
    expect(oldestFirst.at(-1)?.id).toBe(500);
    const newestFirst = newestOf([...items].reverse(), (item) => item.id, LIST_PAGE);
    expect(newestFirst[0]?.id).toBe(500);
    expect(newestFirst.at(-1)?.id).toBe(301);
    expect(newestOf(items, (item) => item.id, 600)).toHaveLength(501);
    expect(newestOf([], () => 0, LIST_PAGE)).toEqual([]);
    // Unsorted input keeps its own order.
    expect(newestOf([{ id: 2 }, { id: 9 }, { id: 1 }, { id: 5 }], (item) => item.id, 2)).toEqual([{ id: 9 }, { id: 5 }]);
    expect(items[0]?.id).toBe(0);
  });

  test('the selection drops rules retired or gone after an update', () => {
    const rules = [{ id: 1, ruleActive: true }, { id: 2, ruleActive: false }, { id: 3, ruleActive: true }] as Message[];
    expect(selectedRuleIds(rules, [1, 2, 4])).toEqual([1]);
    expect(selectedRuleIds(rules, [])).toEqual([]);
  });
});
