import { describe, expect, test } from 'bun:test';
import {
  NewTaskSchema,
  ProjectResetInputSchema,
  TaskKindSchema,
  isExclusiveResource,
  liveChatOnly,
  needsOpenProfile,
  pathsOverlap,
  restoreSet,
  runnerForbiddenPaths,
  sharedResources,
} from '../src/index';

const task = (ownedPaths: string[], createdBy = 'user:alice') => ({ ownedPaths, kind: 'code' as const, createdBy });

const contract = (ownedPaths: string[]) => ({
  title: 'Play',
  objective: 'Play the game.',
  acceptance: [{ id: 'A1', assertion: 'It plays.' }],
  ownedPaths,
});

describe('exclusive resources (@ owned paths)', () => {
  test('the schema takes "@" and a plain name, and refuses anything else after "@"', () => {
    for (const name of ['@game', '@payments', '@svc.orders-2', '@A_1']) {
      expect([name, NewTaskSchema.safeParse(contract([name, 'src/**'])).success]).toEqual([name, true]);
    }
    for (const name of ['@', '@game/**', '@*', '@ game', '@-x', '@(a)']) {
      expect([name, NewTaskSchema.safeParse(contract([name])).success]).toEqual([name, false]);
    }
    expect(isExclusiveResource('@game')).toBe(true);
    expect(isExclusiveResource('src/@game')).toBe(false);
  });

  test('protected-path rules ignore them: no class, no exemption, no runner kept away', () => {
    // A name that would match *.pem or .env* as a file is still no file.
    for (const name of ['@game', '@cert.pem', '@AGENTS.md']) {
      expect([name, runnerForbiddenPaths(task([name]), 'standard')]).toEqual([name, []]);
      expect([name, liveChatOnly(task([name], 'agent:A-1'))]).toEqual([name, false]);
      expect([name, needsOpenProfile(task([name], 'agent:A-1'))]).toEqual([name, false]);
    }
    // A person's task that names @cert.pem earns no exemption from *.pem.
    expect(restoreSet(task(['@cert.pem']))).toContain('*.pem');
    expect(restoreSet(task(['certs/a.pem']))).not.toContain('*.pem');
  });

  test('the overlap check compares them by name: the same name in any case overlaps, files and other names do not', () => {
    expect(pathsOverlap(['@game'], ['@game'])).toBe(true);
    expect(pathsOverlap(['@game'], ['@Game'])).toBe(true);
    expect(pathsOverlap(['src/**', '@GAME'], ['@game'])).toBe(true);
    expect(pathsOverlap(['@game', 'src/bot/**'], ['src/strategy/**'])).toBe(false);
    // A name is no prefix of another, and no glob, however wide, takes in a resource.
    for (const other of ['@gamer', '@game-2', '**', '*', '?game', '**/*.py', '*.md']) {
      expect([other, pathsOverlap(['@game'], [other]), pathsOverlap([other], ['@game'])]).toEqual([other, false, false]);
    }
    // Files still overlap as before.
    expect(pathsOverlap(['@game', 'src/**'], ['src/bot/**'])).toBe(true);
    expect(sharedResources(['@game', 'src/**'], ['@GAME', '@payments'])).toEqual(['@game']);
    expect(sharedResources(['@game'], ['@game-2', 'src/**'])).toEqual([]);
  });

  test('the ops kind and the reset format are part of the schemas', () => {
    expect(TaskKindSchema.parse('ops')).toBe('ops');
    const reset = { name: 'p', repo: 'https://github.com/acme/p', deadline: null, goal: 'g', rules: [] };
    expect(ProjectResetInputSchema.parse({ ...reset, format: 'game' }).format).toBe('game');
    expect(ProjectResetInputSchema.parse(reset).format).toBeUndefined();
    expect(ProjectResetInputSchema.safeParse({ ...reset, format: 'jury' }).success).toBe(false);
  });
});
