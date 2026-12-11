// The project's agent levels (core's AgentLevels): the models and efforts people set for workers and leads, kept as
// project.agent_levels_set events and read newest first, so they need no table; a project reset empties the events,
// and with them the setting. A task's own model and effort win over them (resolveModel, attemptEffort).
import { type AgentLevels, type AgentRole, type Effort, type Task } from '@agflow/core';
import { type HubContext, tx } from './context';

/** No setting: every model is the runner's own, and every effort the tier's rule. */
export const NO_LEVELS: AgentLevels = { models: { worker: {}, lead: {} }, effort: { worker: null, lead: null } };

/** The newest setting, or NO_LEVELS. */
export function getAgentLevels(ctx: HubContext): AgentLevels {
  const row = ctx.db
    .query(
      "SELECT json_extract(data, '$.levels') AS levels FROM events WHERE type = 'project.agent_levels_set' ORDER BY id DESC LIMIT 1",
    )
    .get() as { levels: string | null } | null;
  return row?.levels ? (JSON.parse(row.levels) as AgentLevels) : NO_LEVELS;
}

/** Replaces the setting (project.agent_levels_set); the next attempts start with it. */
export function setAgentLevels(ctx: HubContext, levels: AgentLevels, actor: string): AgentLevels {
  return tx(ctx, (emit) => {
    emit({ type: 'project.agent_levels_set', actor, data: { levels } });
    return getAgentLevels(ctx);
  });
}

/** An attempt's effort: the task's, else the project's for the role, else null (the runner's tier rule). */
export function attemptEffort(levels: AgentLevels, role: AgentRole, task: Pick<Task, 'effort'> | null): Effort | null {
  return task?.effort ?? levels.effort[role] ?? null;
}
