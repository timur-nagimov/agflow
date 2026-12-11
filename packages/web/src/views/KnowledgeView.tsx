import type { HubEvent } from '@agflow/core';
import { type FormEvent, useState } from 'react';
import { api } from '../api';
import {
  Empty,
  ErrorBox,
  Linked,
  Loading,
  MessageList,
  PageHead,
  Section,
  StatusChip,
  TaskLink,
  When,
} from '../components';
import { targetLabel, who } from '../format';
import { selectedRuleIds } from '../lists';
import { useAction, useData } from '../hooks';

const rulesChanged = (event: HubEvent) =>
  event.type === 'rule.removed' || (event.type === 'message.sent' && event.data.standingRule === true);

export function KnowledgeView() {
  return (
    <div className="page">
      <PageHead title="Knowledge" meta="Standing rules every agent follows, and search across the project" />
      <Rules />
      <Search />
    </div>
  );
}

function Rules() {
  const rules = useData(() => api.ruleSummary(), [], { relevant: rulesChanged, refreshMs: 30_000 });
  const [selected, setSelected] = useState<number[]>([]);
  const [reason, setReason] = useState('');
  const action = useAction();
  const active = rules.data?.rules.filter((rule) => rule.ruleActive) ?? [];
  const retired = rules.data?.rules.filter((rule) => !rule.ruleActive).reverse() ?? [];
  const ids = selectedRuleIds(active, selected);
  const retire = async (event: FormEvent) => {
    event.preventDefault();
    const result = await action.run(() => api.retireRules(ids, reason.trim()));
    if (result.ok) {
      setSelected([]);
      setReason('');
      rules.reload();
    }
  };
  const renderRules = (items: typeof active, selectable: boolean) => (
    <ol className="rules">
      {items.map((rule) => (
        <li key={rule.id} className="rule">
          {selectable ? (
            <label className="check">
              <input
                type="checkbox"
                checked={ids.includes(rule.id)}
                disabled={action.busy || (!ids.includes(rule.id) && ids.length >= 200)}
                onChange={(event) => setSelected(event.target.checked ? [...ids, rule.id] : ids.filter((id) => id !== rule.id))}
              />
              Select #{rule.id}
            </label>
          ) : null}
          <p className="rule-text"><Linked text={rule.body} /></p>
          <div className="rule-foot meta">
            #{rule.id} · {who(rule.from)} to {targetLabel(rule.to)} · {rule.body.length} characters · <When ts={rule.createdAt} />
          </div>
        </li>
      ))}
    </ol>
  );
  return (
    <Section title="Standing rules">
      <p className="hint">
        Add a rule on the Messages page by ticking “Standing rule”. People can retire any rule; the lead can retire
        only agents' rules. Select up to 200 rules at a time.
      </p>
      {rules.data ? (
        <>
          <p>
            {rules.data.stats.count} active rules · {rules.data.stats.characters} characters · {rules.data.stats.shown} rules
            {' '}shown in {rules.data.stats.lead ? "the current lead's brief" : 'the brief rule budget (no lead seated)'}.
          </p>
          <p className="hint">
            Briefs show at most 600 characters per rule, within a shared budget of up to 4,000 characters.
            The goal, task and report can leave less room.
          </p>
          {active.length ? (
            <form onSubmit={retire}>
              <label className="check">
                <input
                  type="checkbox"
                  checked={ids.length === Math.min(active.length, 200)}
                  disabled={action.busy}
                  onChange={(event) => setSelected(event.target.checked ? active.slice(0, 200).map((rule) => rule.id) : [])}
                />
                {active.length > 200 ? 'Select first 200 rules' : 'Select all active rules'}
              </label>
              {renderRules(active, true)}
              <label className="inline">
                Reason <input value={reason} maxLength={4000} onChange={(event) => setReason(event.target.value)} />
              </label>
              <button className="danger" disabled={!ids.length || !reason.trim() || action.busy}>
                Retire selected ({ids.length})
              </button>
              {action.error ? <p className="error">{action.error}</p> : null}
            </form>
          ) : <Empty title="No standing rules" />}
          <details>
            <summary>Retired rules ({retired.length})</summary>
            {renderRules(retired, false)}
          </details>
        </>
      ) : rules.error ? <ErrorBox error={rules.error} onRetry={rules.reload} /> : <Loading />}
    </Section>
  );
}

function Search() {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const results = useData(() => (query ? api.search(query) : Promise.resolve(null)), [query]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setQuery(input.trim());
  };
  const found = results.data;

  return (
    <Section title="Search">
      <form className="search" onSubmit={submit}>
        <input
          type="search"
          value={input}
          placeholder="Search tasks, messages and the goal"
          aria-label="Search"
          onChange={(event) => setInput(event.target.value)}
        />
        <button>Search</button>
      </form>
      {results.error ? <p className="error">{results.error.message}</p> : null}
      {query && found === undefined && !results.error ? <Loading /> : null}
      {found ? (
        found.tasks.length + found.messages.length === 0 && !found.goal ? (
          <p className="muted">Nothing matches “{query}”.</p>
        ) : (
          <div className="results">
            {found.goal ? (
              <>
                <h3>Goal v{found.goal.version}</h3>
                <p className="pre snippet">…{found.goal.snippet}…</p>
              </>
            ) : null}
            {found.tasks.length > 0 ? (
              <>
                <h3>Tasks</h3>
                <ul className="plain result-tasks">
                  {found.tasks.map((task) => (
                    <li key={task.id}>
                      <TaskLink id={task.id} /> {task.title} <StatusChip status={task.status} blockedKind={task.blockedKind} />
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
            {found.messages.length > 0 ? (
              <>
                <h3>Messages</h3>
                <MessageList messages={found.messages} />
              </>
            ) : null}
          </div>
        )
      ) : null}
    </Section>
  );
}
