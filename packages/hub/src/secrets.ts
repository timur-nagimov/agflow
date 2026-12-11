// Project secrets (a team token, a kubeconfig, an SSH key): people set them, and only a start or resume sent to a
// protocol-6 runner carries their values (commands.ts toWireCommand). No event, SSE message, API answer or log line
// holds a value: events name the secret, and the lists give names, whether each is a file, and when and by whom it was
// set. They live in a table of their own, project_secrets (db.ts SECRETS_TABLE), which nothing else reads: events and
// the JSON of existing tables are all shown to people or agents somewhere. A project reset clears it.
import { type AgentSecret, type Attempt, SECRET_MAX_COUNT, type SecretSummary } from '@agflow/core';
import { type HubContext, tx } from './context';
import { badRequest, notFound } from './errors';

interface SecretRow {
  name: string;
  value: string;
  file: number;
  set_at: number;
  set_by: string;
}

/** Every secret's name, kind and when it was set, by name: never a value. */
export function listSecrets(ctx: HubContext): SecretSummary[] {
  const rows = ctx.db
    .query('SELECT name, file, set_at, set_by FROM project_secrets ORDER BY name')
    .all() as Omit<SecretRow, 'value'>[];
  return rows.map((row) => ({ name: row.name, file: row.file === 1, setAt: row.set_at, setBy: row.set_by }));
}

/**
 * Sets a secret, replacing one of the same name; project.secret_set names it. The name and value are checked already.
 * A new name past SECRET_MAX_COUNT is refused: a runner refuses a start that carries more.
 */
export function setSecret(
  ctx: HubContext,
  input: { name: string; value: string; file: boolean },
  actor: string,
): SecretSummary {
  return tx(ctx, (emit) => {
    const exists = ctx.db.query('SELECT 1 FROM project_secrets WHERE name = $name').get({ name: input.name }) !== null;
    const { count } = ctx.db.query('SELECT COUNT(*) AS count FROM project_secrets').get() as { count: number };
    if (!exists && count >= SECRET_MAX_COUNT) throw badRequest(`a project holds at most ${SECRET_MAX_COUNT} secrets`);
    ctx.db
      .query(
        `INSERT INTO project_secrets (name, value, file, set_at, set_by) VALUES ($name, $value, $file, $now, $actor)
         ON CONFLICT (name) DO UPDATE SET value = $value, file = $file, set_at = $now, set_by = $actor`,
      )
      .run({ name: input.name, value: input.value, file: input.file ? 1 : 0, now: ctx.now(), actor });
    emit({ type: 'project.secret_set', actor, data: { name: input.name, file: input.file } });
    return listSecrets(ctx).find((secret) => secret.name === input.name) as SecretSummary;
  });
}

/** Removes a secret; project.secret_removed names it. Agents running now keep it until they start or resume again. */
export function removeSecret(ctx: HubContext, name: string, actor: string): void {
  tx(ctx, (emit) => {
    const removed = ctx.db.query('DELETE FROM project_secrets WHERE name = $name').run({ name });
    if (removed.changes === 0) throw notFound(`secret ${name}`);
    emit({ type: 'project.secret_removed', actor, data: { name } });
  });
}

/**
 * Whether an attempt's agent gets the secrets: a worker on a task, never the lead nor a review's agent. Neither holds
 * the task's exclusive resources (`@game`, `@<service>`), so with the team token or the stand's keys either could play
 * or act on the stand beside the task that holds them.
 */
export function takesSecrets(ctx: HubContext, attempt: Pick<Attempt, 'role' | 'taskId'>): boolean {
  if (attempt.role !== 'worker' || attempt.taskId === null) return false;
  const row = ctx.db
    .query("SELECT json_extract(contract, '$.kind') AS kind FROM tasks WHERE id = $id")
    .get({ id: attempt.taskId }) as { kind: string } | null;
  return row !== null && row.kind !== 'review';
}

/** Every secret with its value, for a start or resume to a protocol-6 runner (toWireCommand) only. */
export function secretsForAgents(ctx: HubContext): AgentSecret[] {
  const rows = ctx.db.query('SELECT name, value, file FROM project_secrets ORDER BY name').all() as SecretRow[];
  return rows.map((row) => ({ name: row.name, value: row.value, file: row.file === 1 }));
}

/** Empties the table, in a project reset's transaction. */
export function clearSecrets(ctx: HubContext): void {
  ctx.db.run('DELETE FROM project_secrets');
}
