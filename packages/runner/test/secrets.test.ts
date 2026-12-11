// Project secrets on the runner (protocol 6): in the agent's environment for both vendors, a file secret as a private
// file whose path the variable holds, never in the bridge's, a check's or a preparation's environment, and never in
// runner.db.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentSecret, AttemptSpec, RunnerCommand } from '@agflow/core';
import { claudeEffort } from '../src/adapters/claude/options';
import { CODEX_EFFORTS, codexEffort } from '../src/adapters/codex/config';
import type { AgentLaunch } from '../src/adapters/types';
import { buildLaunch } from '../src/attempt/launch';
import { resumedSpec } from '../src/attempt/resume';
import type { PreparedWorkspace } from '../src/attempt/workspace';
import { AttemptStore } from '../src/attempt-store';
import { RunnerConfigSchema } from '../src/config';
import { openRunnerDb } from '../src/db';
import { buildAgentEnv } from '../src/env';
import { journaledCommand } from '../src/journal';
import { runnerPaths } from '../src/paths';
import { removeAgentSecrets, removeAgentTools, secretEnv, writeRunDir } from '../src/run-dir';
import { FIXTURE_AGFLOW, fixtureAgentToken } from './fixture';

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const SECRETS: AgentSecret[] = [
  { name: 'DATS_TOKEN', value: 'token-0123', file: false },
  { name: 'KUBECONFIG', value: 'apiVersion: v1\nkind: Config\n', file: true },
];

const config = RunnerConfigSchema.parse({
  runnerKey: 'rk_test',
  machineId: 'MACHINE-1',
  name: 'laptop',
  capturedPath: '/usr/bin:/bin',
  models: { claude: { lead: 'claude-opus-5-5', worker: 'claude-sonnet-5-5' }, codex: { lead: 'gpt-lead', worker: 'gpt-worker' } },
});

function spec(vendor: 'claude' | 'codex', overrides: Partial<AttemptSpec> = {}): AttemptSpec {
  return {
    attemptId: 'T-4-a1',
    taskId: 'T-4',
    role: 'worker',
    vendor,
    model: null,
    fence: { epoch: 1, counter: 1 },
    agentToken: fixtureAgentToken('T-4-a1'),
    hubUrl: 'https://hub.example',
    repo: { url: 'https://github.com/acme/demo', mainBranch: 'main' },
    start: { ref: 'refs/heads/main', sha: null },
    branch: 'agflow/T-4-demo',
    wipRef: 'refs/agflow/wip/T-4-a1',
    restore: { paths: [], base: 'refs/heads/main' },
    acceptanceIds: ['A1'],
    toolCaps: { defaultMs: 60_000, longMs: 600_000, checks: [] },
    taskPack: '# T-4',
    brief: 'You are a worker.',
    firstPrompt: 'Start.',
    successor: false,
    secrets: SECRETS,
    ...overrides,
  };
}

/** A clone and a written run directory with the spec's secrets, as prepareOpened writes them. */
function workspace(vendor: 'claude' | 'codex', secrets: AgentSecret[] | undefined = SECRETS): PreparedWorkspace {
  const root = tempDir('agflow-secrets-');
  const clone = join(root, 'work', 'T-4-a1');
  mkdirSync(clone, { recursive: true });
  const tools = join(root, 'vaults', 'demo.agent', 'T-4-a1');
  cleanups.push(() => removeAgentTools(tools));
  const runDir = writeRunDir({ clone, tools, taskPack: '# T-4', brief: 'brief', identity: { name: 'A', email: 'a@b.c' }, secrets });
  return {
    clone,
    created: true,
    startSha: 'a'.repeat(40),
    base: 'refs/heads/main',
    runDir,
    brief: 'brief',
    violations: [],
    baseCheckout: vendor === 'claude' ? { path: join(root, 'base'), sha: 'a'.repeat(40) } : null,
    tmpDir: vendor === 'claude' ? join(root, 'tmp') : null,
    projectConfigVerified: true,
  } as PreparedWorkspace;
}

function launchOf(vendor: 'claude' | 'codex', overrides: Partial<AttemptSpec> = {}): { launch: AgentLaunch; ws: PreparedWorkspace } {
  const ws = workspace(vendor, overrides.secrets === undefined ? SECRETS : overrides.secrets);
  const launch = buildLaunch({
    spec: spec(vendor, overrides),
    workspace: ws,
    config,
    paths: runnerPaths(tempDir('agflow-home-')),
    agflow: FIXTURE_AGFLOW,
    cliVersion: '1.0.0',
    resume: null,
    registration: { register: () => {} } as never,
  });
  return { launch, ws };
}

describe('file secrets', () => {
  test('are written to a private directory outside the clone, mode 0600 in 0500, and removed with the tools', () => {
    const ws = workspace('codex');
    const file = join(ws.runDir.secrets, 'KUBECONFIG');
    expect(readFileSync(file, 'utf8')).toBe('apiVersion: v1\nkind: Config\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(ws.runDir.secrets).mode & 0o777).toBe(0o500);
    expect(file.startsWith(ws.clone)).toBe(false);
    // A plain secret is no file.
    expect(existsSync(join(ws.runDir.secrets, 'DATS_TOKEN'))).toBe(false);
    removeAgentTools(ws.runDir.tools);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(ws.runDir.tools)).toBe(false);
  });

  test('removeAgentSecrets removes them alone, leaving the tools directory read-only; none is no error', () => {
    const ws = workspace('codex');
    removeAgentSecrets(ws.runDir.tools);
    expect(existsSync(ws.runDir.secrets)).toBe(false);
    expect(existsSync(join(ws.runDir.tools, 'gitconfig'))).toBe(true);
    expect(statSync(ws.runDir.tools).mode & 0o777).toBe(0o555);
    removeAgentSecrets(ws.runDir.tools);
  });

  test('a start without secrets writes no secrets directory', () => {
    const ws = workspace('codex', []);
    expect(existsSync(ws.runDir.secrets)).toBe(false);
    expect(secretEnv(undefined, ws.runDir)).toEqual({});
  });
});

describe.each(['claude', 'codex'] as const)('a %s launch', (vendor) => {
  test("puts a plain secret's value and a file secret's path in the agent's environment, never in the bridge's", () => {
    const { launch, ws } = launchOf(vendor);
    expect(launch.env.DATS_TOKEN).toBe('token-0123');
    expect(launch.env.KUBECONFIG).toBe(join(ws.runDir.secrets, 'KUBECONFIG'));
    expect(JSON.stringify(launch.bridge)).not.toContain('token-0123');
    expect(launch.bridge.env).not.toHaveProperty('DATS_TOKEN');
  });

  test("a check's or a preparation's environment, built without the launch, holds none", () => {
    const ws = workspace(vendor);
    const env = buildAgentEnv({
      vendor,
      spec: spec(vendor),
      clone: ws.clone,
      tools: ws.runDir.tools,
      tmpDir: ws.tmpDir,
      config,
      paths: runnerPaths(tempDir('agflow-home-')),
      base: { HOME: '/Users/owner' },
    });
    expect(env).not.toHaveProperty('DATS_TOKEN');
    expect(env).not.toHaveProperty('KUBECONFIG');
    expect(JSON.stringify(env)).not.toContain('token-0123');
  });
});

describe('effort', () => {
  test("an explicit effort wins over the tier's; without one, today's rule stays", () => {
    expect(claudeEffort({ effort: 'low', tier: 'strong' })).toBe('low');
    expect(claudeEffort({ effort: 'max' })).toBe('max');
    expect(claudeEffort({ tier: 'strong' })).toBe('xhigh');
    expect(claudeEffort({ tier: 'standard' })).toBeNull();
    expect(codexEffort({ effort: 'low', tier: 'strong' })).toBe('low');
    expect(codexEffort({ effort: 'max' })).toBe('xhigh');
    expect(codexEffort({ tier: 'strong' })).toBe('high');
    expect(codexEffort({})).toBe('medium');
    expect(Object.keys(CODEX_EFFORTS)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  test("the launch carries the spec's effort, and a Claude session asks for it", () => {
    const { launch } = launchOf('claude', { effort: 'max', model: 'claude-opus-5-5' });
    expect(launch.effort).toBe('max');
    expect(launchOf('claude').launch).not.toHaveProperty('effort');
    expect(claudeEffort(launch)).toBe('max');
  });
});

describe('runner.db and the journal', () => {
  test('keep no secrets; a resume runs with the ones it carries', () => {
    const db = openRunnerDb(':memory:');
    const store = new AttemptStore(db);
    store.create(spec('claude'), { clone: '/c', tmpDir: null, cliVersion: null });
    const stored = store.get('T-4-a1');
    expect(stored?.spec).not.toHaveProperty('secrets');
    expect(JSON.stringify(db.sqlite.query('SELECT * FROM attempts').all())).not.toContain('token-0123');
    const start: RunnerCommand = { kind: 'start_attempt', attempt: spec('claude') };
    expect(JSON.stringify(journaledCommand(start))).not.toContain('token-0123');
    const resume: RunnerCommand = {
      kind: 'resume_attempt',
      attemptId: 'T-4-a1',
      fence: { epoch: 1, counter: 2 },
      agentToken: fixtureAgentToken('T-4-a1'),
      prompt: 'Continue.',
      messages: [],
      taskPack: null,
      restore: { paths: [], base: null },
      acceptanceIds: [],
      secrets: SECRETS,
    };
    expect(JSON.stringify(journaledCommand(resume))).not.toContain('token-0123');
    const { kind: _kind, attemptId: _id, ...input } = resume;
    expect(resumedSpec(stored!.spec, input).secrets).toEqual(SECRETS);
    expect(resumedSpec({ ...stored!.spec, secrets: SECRETS }, { ...input, secrets: undefined })).not.toHaveProperty('secrets');
  });
});
