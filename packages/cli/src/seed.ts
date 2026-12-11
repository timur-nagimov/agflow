// The seed commit of agflow start: the spec, the agents' instructions, the dependency preparation and check the runner
// reads from .agflow/config.json, and three scripts that do nothing harmful in an empty project and the right thing
// once the stack's manifest exists. The check says when it ran no tests (NO_TESTS_LINE), so the hub never accepts by
// itself a submission that nothing verified. A game hackathon gets scripts/play.sh in place of the demo, and an ops
// hackathon a repository of runbooks and scripts whose check reads only their shell syntax.
import { NO_TESTS_LINE, type ProjectFormat } from '@agflow/core';
import { type SpecFile, specMarkdown } from './spec';

/** A stack agflow start knows; any other text is a stack the first task sets up. */
export type KnownStack = 'python' | 'typescript';

function known(stack: string | null): KnownStack | null {
  const name = stack?.toLowerCase();
  return name === 'python' || name === 'typescript' ? name : null;
}

/** The stack as agents read it, in AGENTS.md, the goal and the standing rule. */
export function describeStack(stack: string | null): string {
  const kind = known(stack);
  if (kind === 'python') return 'Python 3, managed with uv (pyproject.toml); tests with pytest; ruff when configured';
  if (kind === 'typescript') return 'TypeScript on Bun (package.json); tests with bun test or the test script';
  return stack ?? 'not chosen yet: the first task picks one that fits SPEC.md';
}

/** One file of the seed commit; executable files get mode 755. */
export interface SeedFile {
  path: string;
  content: string | Uint8Array;
  executable?: boolean;
}

const LAYOUT: Record<KnownStack | 'other', string> = {
  python: `- \`src/<package>/\`: the application code; \`tests/\`: the pytest tests.
- \`pyproject.toml\`: the dependencies (\`uv add <package>\`) and the tools' settings; \`uv.lock\` is committed.
- A \`demo\` entry under \`[project.scripts]\` is what \`scripts/demo.sh\` runs.`,
  typescript: `- \`src/\`: the application code; tests beside it as \`*.test.ts\`.
- \`package.json\`: the dependencies and scripts; the lockfile is committed. \`tsconfig.json\` makes the check run tsc.
- A \`demo\` script in \`package.json\` is what \`scripts/demo.sh\` runs.`,
  other: `- The first task decides the layout, fills in \`scripts/install.sh\`, \`scripts/check.sh\` and \`scripts/demo.sh\`,
  and asks for a curation task to write the layout here.`,
};

function agentsMd(name: string, stack: string | null): string {
  return `# ${name}

SPEC.md is the source of truth: it says what to build. The originals it was made from are in docs/spec/.

## Stack

${describeStack(stack)}.

## Where things go

${LAYOUT[known(stack) ?? 'other']}
- \`scripts/\`: the three commands below. \`docs/\`: notes, and the spec's originals in \`docs/spec/\`.

## Commands

- \`bash scripts/install.sh\`: installs the dependencies. The runner runs it before agents start.
- \`bash scripts/check.sh\`: the linters and the tests. It must pass before you submit.
- \`bash scripts/demo.sh\`: shows the product as a person would see it.

## Definition of done

A task is done when \`bash scripts/check.sh\` passes and every acceptance criterion holds, and you saw it hold through
the product's real entry point: a test or a one-shot command, never a server left running.

- Try inputs of your own, not only the examples in SPEC.md and the task.
- Add or extend a test for each criterion. Never weaken, skip or delete a test to make the check pass.
- Leave no stub or TODO.
- Read your whole diff before you submit.

When SPEC.md is covered, keep improving the product until the deadline: fix defects, add tests, polish the demo, add
features.

Keep this file current: when the layout, a command or a convention changes, a curation task changes it here.
`;
}

const HEADER = `#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
`;

/** What the check prints whenever it ran no tests. */
const NO_TESTS = `echo "${NO_TESTS_LINE}"`;

/** The three scripts per stack; an unknown stack's say what to fill in, and pass. */
const SCRIPTS: Record<KnownStack | 'other', Record<'install' | 'check' | 'demo', string>> = {
  python: {
    install: `# Installs the dependencies. The runner runs it before agents start (.agflow/config.json).
if [ ! -f pyproject.toml ]; then
  echo "no pyproject.toml yet: nothing to install"
  exit 0
fi
uv sync
`,
    check: `# The project's check: the linters and the tests. A task is done only when it passes.
if [ ! -f pyproject.toml ]; then
  echo "no pyproject.toml yet: nothing to check"
  ${NO_TESTS}
  exit 0
fi
if grep -q '^\\[tool\\.ruff' pyproject.toml || [ -f ruff.toml ] || [ -f .ruff.toml ]; then
  uv run ruff check .
fi
if [ -d tests ]; then
  uv run pytest
else
  ${NO_TESTS}
fi
`,
    demo: `# Shows the product: the demo entry under [project.scripts] in pyproject.toml.
if [ -f pyproject.toml ] && grep -Eq '^demo[[:space:]]*=' pyproject.toml; then
  exec uv run demo
fi
echo "no demo yet: add a demo entry under [project.scripts] in pyproject.toml"
`,
  },
  typescript: {
    install: `# Installs the dependencies. The runner runs it before agents start (.agflow/config.json).
if [ ! -f package.json ]; then
  echo "no package.json yet: nothing to install"
  exit 0
fi
if [ -f package-lock.json ]; then
  npm ci
else
  bun install
fi
`,
    check: `# The project's check: the type check and the tests. A task is done only when it passes.
if [ ! -f package.json ]; then
  echo "no package.json yet: nothing to check"
  ${NO_TESTS}
  exit 0
fi
if [ -f tsconfig.json ]; then
  bunx tsc --noEmit
fi
if grep -Eq '"test"[[:space:]]*:' package.json; then
  bun run test
elif [ -n "$(find . -name '*.test.ts' -not -path './node_modules/*' -print -quit)" ]; then
  bun test
else
  ${NO_TESTS}
fi
`,
    demo: `# Shows the product: the demo script in package.json.
if [ -f package.json ] && grep -Eq '"demo"[[:space:]]*:' package.json; then
  exec bun run demo
fi
echo "no demo yet: add a demo script to package.json"
`,
  },
  other: {
    install: `# Installs the dependencies. The runner runs it before agents start (.agflow/config.json).
echo "scripts/install.sh: fill in how to install the dependencies of the stack AGENTS.md names"
`,
    check: `# The project's check: the linters and the tests. A task is done only when it passes.
echo "scripts/check.sh: fill in the linters and the tests of the stack AGENTS.md names"
# Printed whenever no test ran, so that agflow leaves the review of the work to the lead.
${NO_TESTS}
`,
    demo: `# Shows the product as a person would see it.
echo "scripts/demo.sh: fill in how to show the product"
`,
  },
};

/** Where a game bot's code goes, per stack. */
const GAME_LAYOUT: Record<KnownStack | 'other', string> = {
  python: `- Code in \`src/<package>/\`, the tests in \`tests/\`; a \`play\` entry under \`[project.scripts]\` is what
  \`scripts/play.sh\` runs. \`pyproject.toml\` holds the dependencies; \`uv.lock\` is committed.`,
  typescript: `- Code in \`src/\`, tests beside it as \`*.test.ts\`; a \`play\` script in \`package.json\` is what
  \`scripts/play.sh\` runs. The lockfile is committed.`,
  other: `- The first task decides the layout, fills in \`scripts/install.sh\`, \`scripts/check.sh\` and \`scripts/play.sh\`,
  and asks for a curation task to write the layout here.`,
};

function gameAgentsMd(name: string, stack: string | null): string {
  return `# ${name}

This is a game hackathon: the product is a bot that plays the game SPEC.md describes through the organisers' API, and
the score on their leaderboard is all that counts. The originals SPEC.md was made from are in docs/spec/.

## Stack

${describeStack(stack)}.

## Where things go

- The API client: one module that wraps every call the docs describe, given the server's address and the token.
- The bot loop: reads the game's state, asks the current strategy for a decision, sends it, and logs every request,
  response and decision under \`logs/\`, which git ignores.
- Strategies: one module each, so that a strategy change is a change to one file.
- Offline tests: the client and the strategies against recorded responses. No test reaches the game server.
- \`docs/games/\`: reports of what games showed: the score, errors, what other teams do.
${GAME_LAYOUT[known(stack) ?? 'other']}

## Commands

- \`bash scripts/install.sh\`: installs the dependencies. The runner runs it before agents start.
- \`bash scripts/check.sh\`: the linters and the offline tests. It must pass before you submit.
- \`bash scripts/play.sh\`: plays on the server \`GAME_URL\` names, with the team's token from \`GAME_TOKEN\`. Only one
  client may play with the token at a time, so only a task that holds \`@game\` in its owned paths runs it.

## Definition of done

A task is done when \`bash scripts/check.sh\` passes and every acceptance criterion holds, and you saw it hold: an
offline test, a replay of logged games, or games a task that holds \`@game\` played.

- Add or extend a test for each criterion. Never weaken, skip or delete a test to make the check pass.
- A strategy change says how the score should move; the next games' reports say whether it did.
- Never commit the token or write it to a log.
- Read your whole diff before you submit.

Keep this file current: when the layout, a command or a convention changes, a curation task changes it here.
`;
}

function opsAgentsMd(name: string): string {
  return `# ${name}

This is a live-operations hackathon: the team's stand is production, a checker scores its uptime every second, and
failures are injected while we work. This repository holds what we know about the stand and the scripts we run against
it. SPEC.md says what the organisers gave us; the originals are in docs/spec/.

## Where things go

- \`docs/STATE.md\`: the stand as we know it: each service, how to reach it, its logs, metrics and health checks, and
  what is broken now.
- \`docs/ops-log/<task id>.md\`: one file per task, so that logs never conflict: every change made on the stand, with
  the time, what, the command, how to undo it and what was seen after it.
- \`docs/runbooks/\`: how to restore each service and fix each failure seen so far.
- \`scripts/\`: checks and fixes as bash scripts, each safe to run twice.

## Commands

- \`bash scripts/check.sh\`: checks the shell syntax of every script in \`scripts/\`. It must pass before you submit.

## Definition of done

A task is done when the symptom its contract names is gone on the stand and you saw it gone in the service's health
and traffic, and its log records every change with its undo.

- Restore service first (restart, roll back, scale, revert config); find the cause after.
- Change only the services your task holds: \`@<service>\` entries in its owned paths.
- Never commit a secret or write it to a log.

Keep this file current: when the layout, a command or a convention changes, a curation task changes it here.
`;
}

/** scripts/play.sh per stack: it needs GAME_URL and GAME_TOKEN, and fails until the bot exists. */
const PLAY: Record<KnownStack | 'other', string> = {
  python: `if [ -f pyproject.toml ] && grep -Eq '^play[[:space:]]*=' pyproject.toml; then
  exec uv run play "$@"
fi
echo "no bot yet: add a play entry under [project.scripts] in pyproject.toml" >&2
exit 1
`,
  typescript: `if [ -f package.json ] && grep -Eq '"play"[[:space:]]*:' package.json; then
  exec bun run play "$@"
fi
echo "no bot yet: add a play script to package.json" >&2
exit 1
`,
  other: `echo "scripts/play.sh: fill in how to start the bot" >&2
exit 1
`,
};

const PLAY_HEAD = `# Plays on the game server GAME_URL names, with the team's token from GAME_TOKEN. Only one client may play with the
# token at a time, so only a task that holds @game runs it.
: "\${GAME_URL:?set GAME_URL to the game server's address}"
: "\${GAME_TOKEN:?set GAME_TOKEN to the team's token}"
mkdir -p logs
`;

/** An ops repository's scripts: nothing to install, and a check of the scripts' shell syntax that runs no tests. */
const OPS_SCRIPTS = {
  install: `# Installs the dependencies. The runner runs it before agents start (.agflow/config.json).
echo "nothing to install"
`,
  check: `# The project's check: the shell syntax of every script. It runs no tests: an ops task's work is seen on the stand.
status=0
for script in scripts/*.sh; do
  bash -n "$script" || status=1
done
${NO_TESTS}
exit "$status"
`,
};

const OPS_STATE = `# The stand

The survey task fills this in: every service, how to reach it, its logs, metrics and health checks, and what is broken
now.
`;

/** The files whose changes make the runner prepare the dependencies again. */
const MANIFESTS: Record<KnownStack | 'other', string[]> = {
  python: ['pyproject.toml', 'uv.lock'],
  typescript: ['package.json', 'bun.lock', 'package-lock.json'],
  other: [],
};

const GITIGNORE: Record<KnownStack | 'other', string> = {
  python: '.venv/\n__pycache__/\n*.pyc\n.pytest_cache/\n.ruff_cache/\n.mypy_cache/\ndist/\nbuild/\n*.egg-info/\n',
  typescript: 'node_modules/\ndist/\nbuild/\ncoverage/\n*.tsbuildinfo\n*.log\n',
  other: '',
};

/**
 * Every file of the seed commit. .agflow/config.json runs scripts/install.sh to prepare dependencies, and names the
 * check a submission must pass; the runner's reader (prep/config.ts) takes both. A game has scripts/play.sh in place of
 * the demo and ignores logs/; ops has its own AGENTS.md, docs/STATE.md, and a check of the scripts' syntax.
 */
export function seedFiles(input: {
  name: string;
  stack: string | null;
  specs: readonly SpecFile[];
  format?: ProjectFormat | undefined;
}): SeedFile[] {
  const format = input.format ?? 'product';
  const kind = format === 'ops' ? 'other' : (known(input.stack) ?? 'other');
  const scripts = format === 'ops' ? { ...SCRIPTS.other, ...OPS_SCRIPTS } : SCRIPTS[kind];
  const config = {
    dependencies: [{ run: ['bash', 'scripts/install.sh'], when: ['scripts/install.sh', ...MANIFESTS[kind]] }],
    check: 'bash scripts/check.sh',
  };
  const agents =
    format === 'game'
      ? gameAgentsMd(input.name, input.stack)
      : format === 'ops'
        ? opsAgentsMd(input.name)
        : agentsMd(input.name, input.stack);
  const last: SeedFile[] =
    format === 'game'
      ? [{ path: 'scripts/play.sh', content: HEADER + PLAY_HEAD + PLAY[kind], executable: true }]
      : format === 'ops'
        ? [{ path: 'docs/STATE.md', content: OPS_STATE }]
        : [{ path: 'scripts/demo.sh', content: HEADER + scripts.demo, executable: true }];
  const ignored = format === 'game' ? 'logs/\n' : '';
  return [
    { path: 'SPEC.md', content: specMarkdown(input.specs) },
    ...input.specs.map((spec) => ({ path: `docs/spec/${spec.name}`, content: spec.bytes })),
    { path: 'AGENTS.md', content: agents },
    { path: 'CLAUDE.md', content: '@AGENTS.md\n' },
    { path: '.agflow/config.json', content: `${JSON.stringify(config, null, 2)}\n` },
    { path: 'scripts/install.sh', content: HEADER + scripts.install, executable: true },
    { path: 'scripts/check.sh', content: HEADER + scripts.check, executable: true },
    ...last,
    { path: '.gitignore', content: `${GITIGNORE[kind]}${ignored}.env\n.DS_Store\n` },
  ];
}
