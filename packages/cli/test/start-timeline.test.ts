import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UsageError, parseArgs } from '../src/args';
import { type StartDeps, parseDeadline, parseStage, parseStarts, parseStartTimeline, startCommand } from '../src/start';

const NOW = Date.parse('2026-12-11T16:00:00Z');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('start timeline parsing', () => {
  test('start and deadline accept a zoned ISO time, hours and minutes from the same clock', () => {
    for (const parse of [parseStarts, parseDeadline]) {
      expect(parse(undefined, NOW)).toBeNull();
      expect(parse('2026-12-11T19:00:00+03:00', NOW)).toBe('2026-12-11T16:00:00.000Z');
      expect(parse('2026-12-11T19:00+03:00', NOW)).toBe('2026-12-11T16:00:00.000Z');
      expect(parse('+2h', NOW)).toBe('2026-12-11T18:00:00.000Z');
      expect(parse('+90m', NOW)).toBe('2026-12-11T17:30:00.000Z');
      for (const bad of ['2026-12-11T19:00', 'tomorrow', '+h', '-2h', '+2x', '+999999999999999h']) {
        expect(() => parse(bad, NOW)).toThrow(UsageError);
      }
    }
    expect(() => parseStarts('tomorrow', NOW)).toThrow('--starts');
  });

  test('a stage takes one time, its name and an optional note', () => {
    expect(parseStage('2026-12-12T17:00:00+03:00 Final rounds: switch the bot to the final server', NOW)).toEqual({
      at: '2026-12-12T14:00:00.000Z', name: 'Final rounds', note: 'switch the bot to the final server',
    });
    expect(parseStage('+2h Training rounds', NOW)).toEqual({ at: '2026-12-11T18:00:00.000Z', name: 'Training rounds', note: null });
    expect(parseStage('+30m Final: endpoint: /play', NOW)).toEqual({ at: '2026-12-11T16:30:00.000Z', name: 'Final', note: 'endpoint: /play' });
    expect(parseStage('+1h Freeze 09:00: stop merging', NOW)).toMatchObject({ name: 'Freeze 09:00', note: 'stop merging' });
    expect(parseStage('+1h Round:2 warmup', NOW)).toMatchObject({ name: 'Round:2 warmup', note: null });
    expect(parseStage('+1h Final:', NOW)).toMatchObject({ name: 'Final', note: null });
    for (const bad of ['', '+2h', 'tomorrow Final', '+2h : note', '+2h Final\nrounds', `+2h ${'x'.repeat(61)}`, `+2h Final: ${'x'.repeat(1001)}`]) {
      expect(() => parseStage(bad, NOW)).toThrow(UsageError);
    }
  });

  test('the repeatable flag keeps every stage and refuses missing values and too many stages', () => {
    expect(parseStartTimeline(parseArgs(['start']), NOW)).toBeNull();
    const args = parseArgs(['start', '--starts', '+30m', '--stage', '+1h Training', '--stage', '+2h Final: switch', '--deadline', '+3h']);
    expect(parseStartTimeline(args, NOW)).toEqual({
      startsAt: '2026-12-11T16:30:00.000Z', deadline: '2026-12-11T19:00:00.000Z', stages: [
        { at: '2026-12-11T17:00:00.000Z', name: 'Training', note: null },
        { at: '2026-12-11T18:00:00.000Z', name: 'Final', note: 'switch' },
      ],
    });
    for (const args of [['--starts'], ['--stage'], Array.from({ length: 13 }, () => ['--stage', '+1h Final']).flat()]) {
      expect(() => parseStartTimeline(parseArgs(['start', ...args]), NOW)).toThrow(UsageError);
    }
  });
});

describe('start saves the timeline', () => {
  /** Repository commands and HTTP calls are stand-ins; this test never runs git or reaches the network. */
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'agflow-start-timeline-'));
    dirs.push(root);
    const spec = join(root, 'brief.md');
    writeFileSync(spec, '# Build a bot\n');
    const calls: { path: string; method: string; body: any }[] = [];
    const project = { name: 'bot', repo: 'https://example.invalid/bot', paused: false, runnerLeads: true, deadlineAt: null };
    const deps: StartDeps = {
      env: { AGFLOW_OPERATOR_TOKEN: 'test-operator-token' }, home: root, configDir: root, now: () => NOW, ask: null,
      run: (argv) => ({ code: argv[1] === 'diff' ? 1 : 0, stdout: 'a'.repeat(40), stderr: '' }),
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path, method: init?.method ?? 'GET', body });
        if (path === '/api/operator/project') return Response.json({ project, tasks: 0, mainBranch: 'main' });
        if (path === '/api/operator/project/reset') return Response.json({ project, epoch: 2, goalVersion: 1, archive: null });
        if (path === '/api/operator/timeline') return Response.json({ startsAt: NOW + 1000, deadlineAt: null, stages: [] });
        throw new Error(`unexpected route ${path}`);
      },
    };
    let output = '';
    const io = { out: (s: string) => { output += s; }, err: (s: string) => { output += s; } };
    const args = ['start', '--spec', spec, '--repo', project.repo, '--hub', 'http://hub.test'];
    return { deps, calls, io, args, output: () => output };
  }

  test('after reset it puts the timeline with the same deadline, keeping the reset body unchanged', async () => {
    const s = setup();
    expect(await startCommand(parseArgs([...s.args, '--starts', '+30m', '--stage', '+1h Final: switch', '--deadline', '+2h']), s.io, s.deps)).toBe(0);
    expect(s.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /api/operator/project', 'POST /api/operator/project/reset', 'PUT /api/operator/timeline',
    ]);
    expect(Object.keys(s.calls[1]?.body)).toEqual(['name', 'repo', 'deadline', 'goal', 'rules']);
    expect(s.calls[2]?.body).toEqual({
      startsAt: '2026-12-11T16:30:00.000Z', deadline: s.calls[1]?.body.deadline,
      stages: [{ at: '2026-12-11T17:00:00.000Z', name: 'Final', note: 'switch' }],
    });
    expect(s.output()).toContain('Timeline set:');
  });

  test('stages alone preserve the reset start; with no timeline flags there is no extra request', async () => {
    const s = setup();
    expect(await startCommand(parseArgs([...s.args, '--stage', '+1h Final']), s.io, s.deps)).toBe(0);
    expect(s.calls[2]?.method).toBe('GET');
    expect(s.calls[3]?.body.startsAt).toBe('2026-12-11T16:00:01.000Z');
    s.calls.length = 0;
    expect(await startCommand(parseArgs(s.args), s.io, s.deps)).toBe(0);
    expect(s.calls).toHaveLength(2);
  });

  test('a refused reset never writes a timeline', async () => {
    const s = setup();
    const fetch = s.deps.fetch;
    s.deps.fetch = async (url, init) => String(url).endsWith('/reset')
      ? Response.json({ message: 'refused' }, { status: 409 }) : fetch(url, init);
    await expect(startCommand(parseArgs([...s.args, '--starts', '+1h']), s.io, s.deps)).rejects.toThrow('refused');
    expect(s.calls.some((call) => call.path.includes('timeline'))).toBe(false);
  });
});
