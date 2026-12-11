// The SDK options of one Claude session (design 8.2, 7.6, 8.4, X-5, X-13, X-29, X-32). Pure but for the clone's real
// path, so a test pins every security-relevant option: the tools, the permission mode and who answers its prompts, the
// sandbox, the deny rules, the only MCP server, the brief hook, the guard and the CLI's shell.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Effort, Vendor } from '@agflow/core';
import type {
  CanUseTool,
  HookCallback,
  Options,
  PermissionMode,
  SpawnedProcess,
  SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import type { RunnerPaths } from '../../paths';
import type { PermissionProfile } from '../../profile';
import { vendorBinary } from '../../vendor/pins';
import type { AgentLaunch, AgflowCommand } from '../types';
import { createGuardHook } from './guard';
import { realPathOf } from './paths';
import { claudePermissionRules, claudeSandboxSettings } from './rules';

/**
 * The built-in tools an agent gets. Naming them removes the rest: SendMessage, ListAgents, the cron and wake-up
 * tools, RemoteTrigger, Workflow, EnterWorktree and ToolSearch.
 */
export const CLAUDE_BUILTIN_TOOLS: readonly string[] = Object.freeze([
  'Bash',
  'Read',
  'Edit',
  'Write',
  'Glob',
  'Grep',
  'Task',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskUpdate',
]);

/** Offered, and allowed, only with profile.webTools: they run in-process, outside the sandbox's network allowlist. */
const WEB_TOOLS = ['WebFetch', 'WebSearch'];

/** Measured on 2.1.285 with permissionPrompts 'none'; this note adds no permission or sandbox exception. */
export const CLAUDE_BASH_NOTE =
  'Runner Bash: this session has no approval surface. Claude Code may deny loops with $var, ' +
  'quoted command substitutions such as "$(git rev-parse --show-toplevel)", and brace groups with quotes ' +
  'before running them. Use simple commands; for ordinary local work that needs these shell constructs, ' +
  'write a script file in the clone and run it with sh script.sh inside the sandbox. ' +
  'The script fallback does not permit evading a guard, path, or network restriction. ' +
  'Only the runner pushes; use the agflow tools for submission.';

export interface ClaudeOptionDeps {
  /** How the runner runs agflow, from the adapter factory's input; the brief hook runs it (X-5). */
  agflow: AgflowCommand;
  /** The runner's layout; the pinned binaries lie under paths.runner. */
  paths: Pick<RunnerPaths, 'runner' | 'vaults' | 'work' | 'caches'>;
  /** vendorHomes(config, paths); the Claude home is the CLAUDE_CONFIG_DIR every launch must carry. */
  vendorHomes: Record<Vendor, string>;
  /** Whether the account offered auto mode in the adapter's last preflight. */
  autoOffered: boolean;
  /** The detached spawn hook: each claude in its own process group (design 7.4). */
  spawnClaudeCodeProcess: (options: SpawnOptions) => SpawnedProcess;
  /** The session's compaction callbacks: PreCompact warns, PostCompact captures the summary. */
  compaction: { preCompact: HookCallback; postCompact: HookCallback };
  /** A new session's id; randomUUID by default. */
  newSessionId?: () => string;
  /**
   * The machine's OS, which picks the CLI's shell (CLAUDE_LINUX_SHELL on Linux) and whether the open profile opens
   * unix sockets (a Mac only); process.platform by default.
   */
  platform?: NodeJS.Platform;
}

/**
 * An empty directory the runner owns, in its Claude home, which agents cannot write (7.6).
 *
 * The bridge and the brief hook start in it. Both run outside the sandbox with the agent token, and Bun loads the
 * bunfig.toml (with its preload) and the .env of its working directory; the CLI would start both in the base checkout,
 * so a bunfig.toml or .env committed to main would run in them.
 *
 * zsh takes it as ZDOTDIR, so none of the CLI's shells outside the sandbox (its `<shell> -c env`, the snapshot's login
 * shell and the wrapper of every Bash command) nor the agent's own reads the owner's ~/.zshenv, ~/.zprofile or
 * ~/.zlogin: only the snapshot sources ~/.zshrc, by its path, once per process (design 5, 8.2).
 */
export function claudeEmptyDir(claudeHome: string): string {
  return join(claudeHome, 'agflow-empty');
}

/** Makes the empty directory (mode 0700) before a launch; anything but a directory there, a link included, fails. */
export function ensureClaudeEmptyDir(claudeHome: string): string {
  const dir = claudeEmptyDir(claudeHome);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  return dir;
}

/**
 * The shell the CLI runs its shells with when the owner's SHELL is not a zsh (CLAUDE_CODE_SHELL): only zsh can be kept
 * from the owner's startup files by ZDOTDIR, and bash reads ~/.bashrc in each of the CLI's shells (its standard input
 * is a socket).
 */
export const CLAUDE_SHELL = '/bin/zsh';

/**
 * The CLI's shell on Linux, whatever the owner's SHELL: a cloud machine has no zsh unless someone installs it. Ubuntu's
 * stock ~/.bashrc returns at once in a shell that is not interactive, so the bashrc read above runs nothing.
 */
export const CLAUDE_LINUX_SHELL = '/bin/bash';

/**
 * The CLI's environment: the launch's, with the empty directory as ZDOTDIR and zsh as the CLI's shell, or bash on
 * Linux.
 */
function claudeEnv(env: Record<string, string>, emptyDir: string, platform: NodeJS.Platform): Record<string, string> {
  const { CLAUDE_CODE_SHELL: _owner, ...rest } = env;
  if (platform === 'linux') return { ...rest, ZDOTDIR: emptyDir, CLAUDE_CODE_SHELL: CLAUDE_LINUX_SHELL };
  const zsh = env.SHELL !== undefined && basename(env.SHELL) === 'zsh';
  return { ...rest, ZDOTDIR: emptyDir, ...(zsh ? {} : { CLAUDE_CODE_SHELL: CLAUDE_SHELL }) };
}

/** A command that changes to the directory, then runs as itself: /bin/sh reads no startup file and execs it. */
export function inDirectory(dir: string, command: string, args: string[]): { command: string; args: string[] } {
  return { command: '/bin/sh', args: ['-c', 'cd -- "$1" && shift && exec "$@"', 'agflow', dir, command, ...args] };
}

/** The built-in tools a session asks for: system/init must list exactly these, plus the bridge's (8.1). */
export function claudeTools(profile: PermissionProfile): string[] {
  return [...CLAUDE_BUILTIN_TOOLS, ...(profile.webTools ? WEB_TOOLS : [])];
}

/** The pinned claude of a version, under the runner's own directory (design 7.1, 7.4). */
export function claudeBinary(paths: Pick<RunnerPaths, 'runner'>, version: string): string {
  return join(paths.runner, vendorBinary('claude', version));
}

/**
 * The effort of a strong task: above the CLI's usual default. The CLI lowers it, without an error, for a model that
 * does not take it.
 */
export const CLAUDE_STRONG_EFFORT: Effort = 'xhigh';

/**
 * The effort a session asks for: the spec's, which the pinned CLI takes as it is (low, medium, high, xhigh, max);
 * else xhigh for a strong task; else none, the CLI's own default.
 */
export function claudeEffort(launch: Pick<AgentLaunch, 'effort' | 'tier'>): Effort | null {
  if (launch.effort) return launch.effort;
  return launch.tier === 'strong' ? CLAUDE_STRONG_EFFORT : null;
}

/** acceptEdits, or auto for the auto profile on an account that offers it (7.6, X-29). */
export function effectivePermissionMode(profile: PermissionProfile, autoOffered: boolean): PermissionMode {
  return profile.name === 'auto' && autoOffered ? 'auto' : 'acceptEdits';
}

/** The tool 2.1.285 asks permission for when a sandboxed command reaches a host its allowlist leaves out. */
export const CLAUDE_NETWORK_ASK = 'SandboxNetworkAccess';

/**
 * The open profile's answer to the CLI's permission prompts: a sandboxed command may reach any host, so a network ask
 * is allowed; anything else is denied at once, as permissionPrompts 'none' denies it under the other profiles.
 */
export const openProfilePrompts: CanUseTool = async (toolName, input) =>
  toolName === CLAUDE_NETWORK_ASK
    ? { behavior: 'allow', updatedInput: input }
    : { behavior: 'deny', message: 'This runner session has no approval surface, so the request was denied.' };

/**
 * Who answers the CLI's permission prompts. Nobody under the standard and auto profiles: with no canUseTool a call the
 * rules do not allow is denied at once instead of waiting for an answer. Under the open profile, openProfilePrompts.
 */
function promptAnswers(profile: PermissionProfile): Pick<Options, 'permissionPrompts' | 'canUseTool'> {
  if (profile.name !== 'open') return { permissionPrompts: 'none' };
  return { permissionPrompts: 'host', canUseTool: openProfilePrompts };
}

// A full id names a model family and a version; the CLI resolves aliases (opus, sonnet, default, opusplan, ...)
// to whatever its release maps them to, which the hub could neither record nor reproduce.
const FULL_MODEL_ID = /^claude-[a-z]+(?:-[a-z0-9]+)*-[0-9][a-z0-9-]*$/;

export function assertFullModelId(model: string): void {
  if (!FULL_MODEL_ID.test(model)) {
    throw new Error(`the model ${JSON.stringify(model)} is not a full model id such as claude-sonnet-5-5`);
  }
}

/** The instruction files Claude Code loads from every directory on the way from / down to its working directory. */
const INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', '.claude/rules/**'];

/**
 * A path as a glob that matches only itself. The CLI matches with picomatch and turns every backslash of a pattern
 * into a slash, so a metacharacter is escaped as a bracket of its own. picomatch also reads a | as regex alternation,
 * a + after a bracket as a quantifier and a " as the start of a quoted string, so those are escaped too.
 */
function literalGlob(path: string): string {
  return path.replace(/[*?[\]{}()|+"]/g, (character) => `[${character}]`);
}

/**
 * The settings' claudeMdExcludes for a clone: the instruction files of every directory above it, up to /. The CLI
 * loads them as the project's instructions, and the clone lies under the owner's home, so the owner's own CLAUDE.md
 * and ~/.claude/rules would reach every agent. The clone's own files, CLAUDE.md and the AGENTS.md it includes, still
 * load. Skills, agents, commands and settings come from the base checkout (projectConfigRoot), not from this walk.
 */
export function claudeMdExcludes(clone: string): string[] {
  const patterns: string[] = [];
  for (let dir = dirname(clone); ; dir = dirname(dir)) {
    const prefix = dir === '/' ? '' : literalGlob(dir);
    patterns.push(...INSTRUCTION_FILES.map((file) => `${prefix}/${file}`));
    if (dir === dirname(dir)) return patterns;
  }
}

/**
 * The brief hook's timeout, in seconds. The CLI's default is 600; a start waits for the first turn a bounded time
 * above this one (CLAUDE_START_TIMEOUT_MS), so a stuck hook fails the start instead of holding the attempt.
 */
export const CLAUDE_BRIEF_HOOK_TIMEOUT_S = 60;

/**
 * The SessionStart command hook: `cd <dir> && exec <agflow> hook brief --runner`, quoted for the /bin/sh the CLI runs
 * it with.
 */
export function briefHookCommand(agflow: AgflowCommand, dir: string): string {
  const command = [agflow.command, ...agflow.args].map(shellQuote).concat('hook', 'brief', '--runner').join(' ');
  return `cd ${shellQuote(dir)} && exec ${command}`;
}

function shellQuote(word: string): string {
  return /^[A-Za-z0-9_/.:=@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * query()'s options for a launch. It refuses a model alias, a launch without a base checkout, and an environment
 * whose CLAUDE_CONFIG_DIR or CLAUDE_CODE_TMPDIR differs from what the rules, the sandbox and the guard confine.
 */
export function buildQueryOptions(launch: AgentLaunch, deps: ClaudeOptionDeps): Options {
  assertFullModelId(launch.model);
  if (launch.baseCheckout === null) {
    throw new Error('a Claude launch needs a base checkout as its project config root');
  }
  const claudeHome = deps.vendorHomes.claude;
  const { CLAUDE_CONFIG_DIR, CLAUDE_CODE_TMPDIR } = launch.env;
  if (CLAUDE_CONFIG_DIR !== claudeHome) {
    throw new Error(`the launch's CLAUDE_CONFIG_DIR is ${CLAUDE_CONFIG_DIR}, not the Claude home ${claudeHome}`);
  }
  if (CLAUDE_CODE_TMPDIR !== launch.tmpDir) {
    throw new Error(`the launch's CLAUDE_CODE_TMPDIR is ${CLAUDE_CODE_TMPDIR}, not its tmpDir ${launch.tmpDir}`);
  }
  // The agent's HOME is where the rules point and where the CLI expands ~; the runner's own never counts.
  const home = launch.env.HOME;
  if (!home) throw new Error("a Claude launch's environment needs HOME");
  const platform = deps.platform ?? process.platform;
  const scope = {
    home,
    paths: deps.paths,
    vendorHomes: deps.vendorHomes,
    profile: launch.profile,
    clone: launch.clone,
    tmpDir: launch.tmpDir,
    platform,
  };
  const rules = claudePermissionRules(scope);
  const emptyDir = claudeEmptyDir(claudeHome);
  const session = launch.resume
    ? { resume: launch.resume.sessionRef }
    : { sessionId: (deps.newSessionId ?? randomUUID)() };
  const effort = claudeEffort(launch);
  return {
    pathToClaudeCodeExecutable: claudeBinary(deps.paths, launch.cliVersion),
    spawnClaudeCodeProcess: deps.spawnClaudeCodeProcess,
    cwd: launch.clone,
    // Whole: the SDK gives the child exactly this environment.
    env: claudeEnv(launch.env, emptyDir, platform),
    ...session,
    model: launch.model,
    // A standard task with no effort keeps the CLI's own.
    ...(effort !== null ? { effort } : {}),
    systemPrompt: { type: 'preset', preset: 'claude_code', append: CLAUDE_BASH_NOTE },
    settingSources: ['project'],
    projectConfigRoot: launch.baseCheckout,
    strictMcpConfig: true,
    mcpServers: {
      agflow: {
        type: 'stdio',
        ...inDirectory(emptyDir, launch.bridge.command, launch.bridge.args),
        env: launch.bridge.env,
      },
    },
    tools: claudeTools(launch.profile),
    permissionMode: effectivePermissionMode(launch.profile, deps.autoOffered),
    ...promptAnswers(launch.profile),
    // Top-level only, so the SDK passes failIfUnavailable and Bash never runs unsandboxed.
    sandbox: claudeSandboxSettings(scope),
    settings: {
      permissions: { allow: rules.allow, deny: rules.deny },
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: briefHookCommand(deps.agflow, emptyDir),
                timeout: CLAUDE_BRIEF_HOOK_TIMEOUT_S,
              },
            ],
          },
        ],
      },
      autoMemoryEnabled: false,
      // The CLI walks up from the real path of its working directory, as it names its project directory.
      claudeMdExcludes: claudeMdExcludes(realPathOf(launch.clone)),
      crossSessionInbound: 'refuse',
      cleanupPeriodDays: 30,
      syncClaudeAiSkills: false,
      syncClaudeAiPlugins: false,
    },
    hooks: {
      PreToolUse: [
        createGuardHook({
          clone: launch.clone,
          tmpDir: launch.tmpDir,
          workRoot: deps.paths.work,
          claudeHome,
          home,
        }),
      ],
      PreCompact: [{ hooks: [deps.compaction.preCompact] }],
      PostCompact: [{ hooks: [deps.compaction.postCompact] }],
    },
  };
}
