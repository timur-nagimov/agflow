import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secretsForAgents } from '@agflow/hub/src/secrets';
import { UsageError, parseArgs } from '../src/args';
import { saveCredentials } from '../src/credentials';
import { runCommand } from '../src/run';
import { type SecretDeps, secretCommand } from '../src/secret';
import { HUB_URL, hubFixture } from './fixture';

const TOKEN = 'op-0123456789abcdef0123456789abcdef';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function capture() {
  const out: string[] = [];
  return { io: { out: (text: string) => void out.push(text), err: (text: string) => void out.push(text) }, text: () => out.join('') };
}

function setup(stdin = '') {
  const hub = hubFixture({ operatorToken: TOKEN, operatorUser: 'alice' });
  const root = mkdtempSync(join(tmpdir(), 'agflow-secret-'));
  dirs.push(root);
  const configDir = join(root, 'config');
  saveCredentials({ hubUrl: HUB_URL, token: 'cli-token', user: 'alice' }, configDir);
  const deps: SecretDeps = {
    env: { HOME: root, AGFLOW_OPERATOR_TOKEN: TOKEN },
    home: root,
    run: runCommand,
    fetch: hub.fetch,
    configDir,
    stdin: async () => stdin,
  };
  return { hub, deps };
}

const run = (argv: string[], deps: SecretDeps) => {
  const out = capture();
  return secretCommand(parseArgs(argv), out.io, deps).then((code) => ({ code, text: out.text() }));
};

describe('agflow secret', () => {
  test('set reads the value from standard input, never from an argument, and the hub keeps it', async () => {
    const { hub, deps } = setup('token-value-123\n');
    const set = await run(['secret', 'set', 'DATS_TOKEN'], deps);
    expect(set).toEqual({ code: 0, text: 'Set DATS_TOKEN. Agents get it from their next start or resume.\n' });
    // A plain value loses the newline a pipe or a terminal adds; a file keeps its bytes.
    const file = await run(['secret', 'set', '--file', 'KUBECONFIG'], { ...deps, stdin: async () => 'apiVersion: v1\n' });
    expect(file.code).toBe(0);
    expect(secretsForAgents(hub.ctx)).toEqual([
      { name: 'DATS_TOKEN', value: 'token-value-123', file: false },
      { name: 'KUBECONFIG', value: 'apiVersion: v1\n', file: true },
    ]);
    const listed = await run(['secret', 'list'], deps);
    expect(listed.text).toContain('DATS_TOKEN\tvalue\tset ');
    expect(listed.text).toContain('KUBECONFIG\tfile\tset ');
    expect(listed.text).not.toContain('token-value-123');
    expect((await run(['secret', 'rm', 'KUBECONFIG'], deps)).code).toBe(0);
    expect(secretsForAgents(hub.ctx).map((secret) => secret.name)).toEqual(['DATS_TOKEN']);
  });

  test('a value given as an argument, a bad name, an empty value or no operator token is refused', async () => {
    const { deps } = setup('');
    await expect(run(['secret', 'set', 'DATS_TOKEN', 'the-value'], deps)).rejects.toBeInstanceOf(UsageError);
    await expect(run(['secret', 'set', 'dats'], { ...deps, stdin: async () => 'v' })).rejects.toBeInstanceOf(UsageError);
    await expect(run(['secret', 'set', 'AGFLOW_X'], { ...deps, stdin: async () => 'v' })).rejects.toBeInstanceOf(UsageError);
    await expect(run(['secret', 'set', 'DATS_TOKEN'], deps)).rejects.toThrow('on standard input');
    await expect(run(['secret', 'get', 'DATS_TOKEN'], deps)).rejects.toBeInstanceOf(UsageError);
    const noToken = { ...deps, env: { HOME: deps.home }, run: () => ({ code: 1, stdout: '', stderr: '' }) };
    await expect(run(['secret', 'list'], noToken as SecretDeps)).rejects.toThrow('no operator token');
  });
});
