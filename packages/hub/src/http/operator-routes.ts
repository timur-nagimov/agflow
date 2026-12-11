// The operator's routes: the few people's controls an operator script, or agflow start, needs to run a project without
// a browser. They exist only when AGFLOW_OPERATOR_TOKEN is set. The token stays on the server, or in the owner's
// Keychain for agflow start, apart from the CLI login: a person's CLI token, which runners hold, still cannot do any of
// this.
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  AgentLevelsInputSchema,
  DeadlineInputSchema,
  MarkMergedInputSchema,
  NoteInputSchema,
  type OperatorProject,
  ProjectResetInputSchema,
  SecretInputSchema,
  SendMessageInputSchema,
  TimelineInputSchema,
  UpdateGoalInputSchema,
} from '@agflow/core';
import type { Context } from 'hono';
import type { HubContext } from '../context';
import { unauthorized } from '../errors';
import { updateGoal } from '../goal';
import { setAgentLevels } from '../levels';
import { sendMessage } from '../messages';
import { getProject, setDeadline } from '../project';
import { resetProject } from '../reset';
import { listSecrets, removeSecret, setSecret } from '../secrets';
import { countTasks } from '../task-store';
import { markMerged, unblockTask } from '../tasks';
import { getTimeline, setTimeline } from '../timeline';
import type { App, AppEnv } from './app';
import { secretName } from './secret-routes';
import { readBody } from './util';

/** The header that carries the operator token. */
export const OPERATOR_HEADER = 'x-agflow-operator';

const digest = (value: string) => createHash('sha256').update(value).digest();

export function mountOperatorRoutes(app: App, ctx: HubContext): void {
  const { operatorToken, operatorUser } = ctx.config;
  if (!operatorToken || !operatorUser) return;
  const expected = digest(operatorToken);
  /** The operator's actor, the person it acts as; anything but the exact token is refused. */
  const operator = (c: Context<AppEnv>): string => {
    const given = c.req.header(OPERATOR_HEADER);
    if (!given || !timingSafeEqual(digest(given), expected)) throw unauthorized('the operator token is missing or wrong');
    return `user:${operatorUser}`;
  };

  app.put('/api/operator/goal', async (c) => {
    const who = operator(c);
    const input = await readBody(c, UpdateGoalInputSchema);
    return c.json(updateGoal(ctx, input, who));
  });

  app.put('/api/operator/deadline', async (c) => {
    const who = operator(c);
    const { deadline } = await readBody(c, DeadlineInputSchema);
    return c.json(setDeadline(ctx, deadline === null ? null : Date.parse(deadline), who));
  });

  app.get('/api/operator/timeline', (c) => {
    operator(c);
    return c.json(getTimeline(ctx));
  });

  app.put('/api/operator/timeline', async (c) => {
    const who = operator(c);
    const input = await readBody(c, TimelineInputSchema);
    return c.json(setTimeline(ctx, input, who));
  });

  app.post('/api/operator/tasks/:id/merged', async (c) => {
    const who = operator(c);
    const { sha } = await readBody(c, MarkMergedInputSchema);
    return c.json({ task: markMerged(ctx, c.req.param('id'), who, sha) });
  });

  app.post('/api/operator/tasks/:id/unblock', async (c) => {
    const who = operator(c);
    const { note } = await readBody(c, NoteInputSchema);
    return c.json({ task: unblockTask(ctx, c.req.param('id'), who, note) });
  });

  app.post('/api/operator/messages', async (c) => {
    const who = operator(c);
    const input = await readBody(c, SendMessageInputSchema);
    const message = sendMessage(ctx, {
      from: who,
      to: input.to,
      body: input.body,
      taskId: input.taskId,
      replyTo: input.replyTo,
      standingRule: input.standingRule,
    });
    return c.json({ message }, 201);
  });

  // agflow start reads the main branch before it seeds the repository: attempts start from that branch only. It asks
  // before it replaces a project that has tasks.
  app.get('/api/operator/project', (c) => {
    operator(c);
    const answer: OperatorProject = {
      project: getProject(ctx),
      mainBranch: ctx.config.mainBranch,
      tasks: countTasks(ctx),
    };
    return c.json(answer);
  });

  // agflow secret: names only, never a value, in every answer (secrets.ts).
  app.get('/api/operator/secrets', (c) => {
    operator(c);
    return c.json({ secrets: listSecrets(ctx) });
  });

  app.put('/api/operator/secrets/:name', async (c) => {
    const who = operator(c);
    const name = secretName(c.req.param('name'));
    const { value, file } = await readBody(c, SecretInputSchema);
    return c.json(setSecret(ctx, { name, value, file }, who));
  });

  app.delete('/api/operator/secrets/:name', (c) => {
    const who = operator(c);
    removeSecret(ctx, secretName(c.req.param('name')), who);
    return c.json({ ok: true });
  });

  app.put('/api/operator/agent-levels', async (c) => {
    const who = operator(c);
    return c.json(setAgentLevels(ctx, await readBody(c, AgentLevelsInputSchema), who));
  });

  // A new project in place of the current one (agflow start): reset.ts says what goes and what stays.
  app.post('/api/operator/project/reset', async (c) => {
    const who = operator(c);
    const input = await readBody(c, ProjectResetInputSchema);
    const deadlineAt = input.deadline === null ? null : Date.parse(input.deadline);
    return c.json(resetProject(ctx, { ...input, deadlineAt }, who));
  });
}
