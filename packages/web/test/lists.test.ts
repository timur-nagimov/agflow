import { describe, expect, test } from 'bun:test';
import type { Message } from '@agflow/core';
import { BOARD_PAGE, LIST_PAGE, boardItems, newestOf, selectedRuleIds } from '../src/lists';

describe('long list helpers', () => {
  test("a board column shows its first 25 cards in the column's order until Show all", () => {
    const cards = Array.from({ length: 60 }, (_, i) => `T-${i + 1}`);
    expect(BOARD_PAGE).toBe(25);
    expect(boardItems(cards, false)).toEqual(cards.slice(0, 25));
    expect(boardItems(cards, true)).toEqual(cards);
    expect(boardItems(cards.slice(0, 3), false)).toEqual(cards.slice(0, 3));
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
