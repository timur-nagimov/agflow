import type { ProjectFormat } from '@agflow/core';
import { api } from '../api';
import { Section } from '../components';
import { formatChanged } from '../format';
import { useAction, useData } from '../hooks';

/** What each format means, as the selector says it. */
const FORMATS: Record<ProjectFormat, string> = {
  product: 'Product: build what SPEC.md describes for a jury; demo checks run.',
  game: "Game: a bot plays through the organisers' API; the leaderboard score is all that counts.",
  ops: "Ops: keep a live stand up while failures are injected; uptime is all that counts.",
};

/**
 * The project's hackathon format (GET and PUT /api/project/format): the lead plans by it, and only a product gets demo
 * checks. agflow start sets it; people change it here.
 */
export function FormatSelector() {
  const format = useData(() => api.format(), [], { relevant: formatChanged });
  const action = useAction();
  const current = format.data;
  return (
    <Section title="Format">
      <label>
        <select
          value={current ?? ''}
          disabled={current === undefined || action.busy}
          onChange={async (event) => {
            const next = event.target.value as ProjectFormat;
            if ((await action.run(() => api.setFormat(next))).ok) format.reload();
          }}
        >
          {current === undefined ? <option value="">Loading…</option> : null}
          {(Object.keys(FORMATS) as ProjectFormat[]).map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>{' '}
        <span className="muted">{current ? FORMATS[current] : null}</span>
      </label>
      {format.error ? <p className="error">{format.error.message}</p> : null}
      {action.error ? <p className="error">{action.error}</p> : null}
    </Section>
  );
}
