// People's routes for the project's secrets and agent levels, which the Goal page uses. No answer carries a secret's
// value: setting one answers its summary, and the list gives names only (secrets.ts).
import { AgentLevelsInputSchema, SecretInputSchema, SecretNameSchema } from '@agflow/core';
import type { HubContext } from '../context';
import { badRequest } from '../errors';
import { getAgentLevels, setAgentLevels } from '../levels';
import { listSecrets, removeSecret, setSecret } from '../secrets';
import type { App } from './app';
import { actor, human, principal, readBody } from './util';

/** The :name of a secret route, checked as a secret's name is. */
export function secretName(name: string): string {
  const parsed = SecretNameSchema.safeParse(name);
  if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'not a secret name');
  return parsed.data;
}

export function mountSecretRoutes(app: App, ctx: HubContext): void {
  app.get('/api/project/secrets', (c) => {
    human(c);
    return c.json({ secrets: listSecrets(ctx) });
  });

  app.put('/api/project/secrets/:name', async (c) => {
    const p = human(c);
    const name = secretName(c.req.param('name'));
    const { value, file } = await readBody(c, SecretInputSchema);
    return c.json(setSecret(ctx, { name, value, file }, actor(p)));
  });

  app.delete('/api/project/secrets/:name', (c) => {
    const p = human(c);
    removeSecret(ctx, secretName(c.req.param('name')), actor(p));
    return c.json({ ok: true });
  });

  app.get('/api/project/agent-levels', (c) => {
    principal(c);
    return c.json(getAgentLevels(ctx));
  });

  app.put('/api/project/agent-levels', async (c) => {
    const p = human(c);
    const levels = await readBody(c, AgentLevelsInputSchema);
    return c.json(setAgentLevels(ctx, levels, actor(p)));
  });
}
