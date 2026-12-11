// The Goal page's agent settings: the models and efforts of the project's agents, and its secrets. A secret's value goes
// to the hub and never comes back: the list shows names only.
import type { AgentLevels, AgentRole, Effort, Vendor } from '@agflow/core';
import { type FormEvent, useEffect, useState } from 'react';
import { api } from '../api';
import { ConfirmButton, Field, Section, When } from '../components';
import { who } from '../format';
import { useAction, useData } from '../hooks';

// core's EFFORTS lives with its zod schemas, which the bundle leaves out.
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const ROLES: { role: AgentRole; label: string }[] = [
  { role: 'worker', label: 'Workers' },
  { role: 'lead', label: 'Lead and strong tasks' },
];
const VENDORS: { vendor: Vendor; label: string; placeholder: string }[] = [
  { vendor: 'claude', label: 'Claude model', placeholder: 'claude-opus-5-5' },
  { vendor: 'codex', label: 'Codex model', placeholder: 'gpt-6.1-sol' },
];

/** The levels with empty model fields left out, as the hub takes them. */
function cleaned(levels: AgentLevels): AgentLevels {
  const models = (role: AgentRole) =>
    Object.fromEntries(
      Object.entries(levels.models[role])
        .map(([vendor, model]) => [vendor, model?.trim() ?? ''])
        .filter(([, model]) => model !== ''),
    );
  return { models: { worker: models('worker'), lead: models('lead') }, effort: levels.effort };
}

export function AgentLevelsCard() {
  // A project reset clears the setting too, so the draft follows it rather than saving the old project's levels.
  const loaded = useData(() => api.agentLevels(), [], {
    relevant: (event) => event.type === 'project.agent_levels_set' || event.type === 'project.reset',
  });
  const [draft, setDraft] = useState<AgentLevels | null>(null);
  const action = useAction();
  useEffect(() => {
    if (loaded.data) setDraft(loaded.data);
  }, [loaded.data]);
  if (!draft) return null;
  const setModel = (role: AgentRole, vendor: Vendor, model: string) =>
    setDraft({ ...draft, models: { ...draft.models, [role]: { ...draft.models[role], [vendor]: model } } });
  const setEffort = (role: AgentRole, effort: Effort | null) =>
    setDraft({ ...draft, effort: { ...draft.effort, [role]: effort } });
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if ((await action.run(() => api.setAgentLevels(cleaned(draft)))).ok) loaded.reload();
  };

  return (
    <Section title="Agent models and effort">
      <form className="form" onSubmit={save}>
        <p className="hint">
          Empty: each runner's own model, and the tier's effort. A task's own model and effort win over these. Runners
          before agflow 0.4 get the model but not the effort.
        </p>
        {ROLES.map(({ role, label }) => (
          <div className="form-grid" key={role}>
            {VENDORS.map(({ vendor, label: vendorLabel, placeholder }) => (
              <Field key={vendor} label={`${label}: ${vendorLabel}`}>
                <input
                  className="mono"
                  maxLength={100}
                  placeholder={placeholder}
                  value={draft.models[role][vendor] ?? ''}
                  onChange={(event) => setModel(role, vendor, event.target.value)}
                />
              </Field>
            ))}
            <Field label={`${label}: effort`}>
              <EffortSelect value={draft.effort[role]} onChange={(effort) => setEffort(role, effort)} />
            </Field>
          </div>
        ))}
        <div className="row">
          <button className="primary" disabled={action.busy}>
            Save
          </button>
          {action.error ? <span className="error">{action.error}</span> : null}
        </div>
      </form>
    </Section>
  );
}

/** An effort, or none: the default. */
export function EffortSelect({ value, onChange }: { value: Effort | null; onChange: (effort: Effort | null) => void }) {
  return (
    <select value={value ?? ''} onChange={(event) => onChange((event.target.value || null) as Effort | null)}>
      <option value="">default</option>
      {EFFORTS.map((effort) => (
        <option key={effort} value={effort}>
          {effort}
        </option>
      ))}
    </select>
  );
}

/** The new task form's model and effort, each optional. */
export function TaskLevelFields(props: {
  model: string;
  effort: Effort | null;
  onModel: (model: string) => void;
  onEffort: (effort: Effort | null) => void;
}) {
  return (
    <div className="form-grid">
      <Field label="Model" note="optional; claude-... runs on Claude, others on Codex">
        <input
          className="mono"
          maxLength={100}
          placeholder="claude-opus-5-5"
          value={props.model}
          onChange={(event) => props.onModel(event.target.value)}
        />
      </Field>
      <Field label="Effort" note="optional">
        <EffortSelect value={props.effort} onChange={props.onEffort} />
      </Field>
    </div>
  );
}

export function SecretsCard() {
  const secrets = useData(() => api.secrets(), [], {
    relevant: (event) => event.type.startsWith('project.secret_') || event.type === 'project.reset',
  });
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [file, setFile] = useState(false);
  const action = useAction();
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const done = await action.run(() => api.setSecret(name.trim(), value, file));
    if (!done.ok) return;
    setName('');
    setValue('');
    setFile(false);
    secrets.reload();
  };

  return (
    <Section title="Secrets">
      <p className="hint">
        Runner workers on tasks get each secret as an environment variable (the lead and reviewers do not); a file
        secret's variable holds the path of a private file with the value (KUBECONFIG, keys). The hub never shows a
        value again. Runners before agflow 0.4 get none.
      </p>
      {secrets.data && secrets.data.length > 0 ? (
        <ul className="secret-list">
          {secrets.data.map((secret) => (
            <li key={secret.name}>
              <code>{secret.name}</code> {secret.file ? '(file)' : ''} · set by {who(secret.setBy)}{' '}
              <When ts={secret.setAt} />{' '}
              <ConfirmButton
                label="Remove"
                confirm={`Remove ${secret.name}`}
                danger
                onConfirm={async () => {
                  await api.removeSecret(secret.name);
                  secrets.reload();
                }}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p>No secrets.</p>
      )}
      <form className="form" onSubmit={save}>
        <div className="form-grid">
          <Field label="Name" note="A-Z, 0-9 and _">
            <input
              className="mono"
              maxLength={64}
              placeholder="DATS_TOKEN"
              value={name}
              onChange={(event) => setName(event.target.value.toUpperCase())}
            />
          </Field>
          <Field label="As a file">
            <input type="checkbox" checked={file} onChange={(event) => setFile(event.target.checked)} />
          </Field>
        </div>
        <Field label="Value">
          <textarea
            className="mono"
            rows={file ? 6 : 1}
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
        </Field>
        <div className="row">
          <button className="primary" disabled={action.busy || name.trim() === '' || value === ''}>
            Set secret
          </button>
          {action.error ? <span className="error">{action.error}</span> : null}
        </div>
      </form>
    </Section>
  );
}
