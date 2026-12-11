// agflow secret: the project's secrets, which runner workers get in their environment, set through the hub's operator
// routes with the operator token, as agflow start resets the project. A value is read from standard input only, never
// from an argument (which would land in the shell's history and the process list), and the hub never answers one.
import { SECRET_MAX_BYTES, type SecretSummary, SecretNameSchema } from '@agflow/core';
import { type ParsedArgs, UsageError, stringFlag } from './args';
import { loadCredentials } from './credentials';
import type { FetchFn } from './hub-client';
import type { Io } from './io';
import { type OperatorTokenDeps, defaultTokenDeps, findOperatorToken } from './operator-token';
import { configDir } from './paths';

export const SECRET_HELP = `  agflow secret set <NAME> [--file] [--hub <url>] < value-file
                                Give runner workers a secret, read from standard input, as the variable NAME;
                                with --file NAME holds the path of a private file with the value (KUBECONFIG, keys)
  agflow secret list [--hub <url>]
                                The project's secrets: names, files and when they were set, never values
  agflow secret rm <NAME> [--hub <url>]
                                Remove a secret
`;

export interface SecretDeps extends OperatorTokenDeps {
  fetch: FetchFn;
  /** The CLI's configuration directory, with the saved login whose hub is used unless --hub is given. */
  configDir: string;
  /** Standard input, whole. */
  stdin: () => Promise<string>;
}

export const defaultSecretDeps = (): SecretDeps => ({
  ...defaultTokenDeps(),
  fetch: (input, init) => fetch(input, init),
  configDir: configDir(),
  stdin: async () => await new Response(Bun.stdin.stream()).text(),
});

const USAGE = 'usage: agflow secret set <NAME> [--file] < value-file | agflow secret list | agflow secret rm <NAME>';

/** One operator route call; the hub's own message on a refusal. */
async function call<T>(
  deps: SecretDeps,
  hub: string,
  token: { token: string; source: string },
  method: 'GET' | 'PUT' | 'DELETE',
  path: string,
  body?: object,
): Promise<T> {
  let response: Response;
  try {
    response = await deps.fetch(`${hub}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-agflow-operator': token.token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`cannot reach the hub at ${hub}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const json = (await response.json().catch(() => null)) as { message?: string } | null;
  if (response.ok) return json as T;
  if (response.status === 404 && path === '/api/operator/secrets') {
    throw new Error(`the hub at ${hub} has no secret routes: update it, and set AGFLOW_OPERATOR_TOKEN there`);
  }
  if (response.status === 401) throw new Error(`the hub refused the operator token from ${token.source}`);
  throw new Error(`the hub refused ${method} ${path} (HTTP ${response.status}): ${json?.message ?? 'no reason given'}`);
}

function checkedName(name: string | undefined): string {
  if (name === undefined) throw new UsageError(USAGE);
  const parsed = SecretNameSchema.safeParse(name);
  if (!parsed.success) throw new UsageError(`${name}: ${parsed.error.issues[0]?.message ?? 'not a secret name'}`);
  return name;
}

/** `agflow secret set|list|rm`. */
export async function secretCommand(
  args: ParsedArgs,
  io: Io,
  deps: SecretDeps = defaultSecretDeps(),
): Promise<number> {
  const [, action, ...rest] = args.positional;
  // `--file NAME` parses as a flag with a value: the name.
  const fileFlag = args.flags.file;
  const names = [...rest, ...(typeof fileFlag === 'string' ? [fileFlag] : [])];
  if (action === undefined || !['set', 'list', 'rm'].includes(action)) throw new UsageError(USAGE);
  if (action === 'list' ? names.length > 0 : names.length !== 1) throw new UsageError(USAGE);
  const hub = (stringFlag(args, 'hub') ?? loadCredentials(deps.configDir)?.hubUrl)?.replace(/\/+$/, '');
  if (!hub) throw new UsageError('no hub: sign in with agflow login --hub <url>, or give --hub <url>');
  const token = findOperatorToken(deps);
  if (token === null) {
    throw new Error(
      'no operator token: set AGFLOW_OPERATOR_TOKEN, store it with agflow operator-token set, or write it to ' +
        '~/.agflow/operator-token (mode 600)',
    );
  }
  if (action === 'list') {
    const { secrets } = await call<{ secrets: SecretSummary[] }>(deps, hub, token, 'GET', '/api/operator/secrets');
    if (secrets.length === 0) io.out('No secrets.\n');
    for (const secret of secrets) {
      const kind = secret.file ? 'file' : 'value';
      io.out(`${secret.name}\t${kind}\tset ${new Date(secret.setAt).toISOString()} by ${secret.setBy}\n`);
    }
    return 0;
  }
  const name = checkedName(names[0]);
  const path = `/api/operator/secrets/${name}`;
  if (action === 'rm') {
    await call(deps, hub, token, 'DELETE', path);
    io.out(`Removed ${name}. Agents that run now keep it until they start or resume again.\n`);
    return 0;
  }
  let value = await deps.stdin();
  // A plain value read from a pipe or a terminal ends with a newline that is not part of it; a file keeps its bytes.
  const file = fileFlag !== undefined;
  if (!file) value = value.replace(/\r?\n$/, '');
  if (value === '') throw new UsageError(`give the value of ${name} on standard input`);
  if (new TextEncoder().encode(value).length > SECRET_MAX_BYTES) throw new UsageError('a secret holds at most 64 KB');
  await call(deps, hub, token, 'PUT', path, { value, file });
  io.out(`Set ${name}${file ? ' as a file' : ''}. Agents get it from their next start or resume.\n`);
  return 0;
}
