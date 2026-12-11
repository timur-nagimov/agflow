import type { AccountLoad, HubLoad, ProjectLoad } from '@agflow/core';
import { type FormEvent, useState } from 'react';
import { api } from '../api';
import { Empty, ErrorBox, Fact, Loading, PageHead, Section } from '../components';
import { useAction, useData } from '../hooks';
import { useHub } from '../hub';
import {
  WAIT_KIND_NAMES,
  accountName,
  accountStateText,
  accountTone,
  deadlineText,
  mainText,
  overCeiling,
  queueText,
  resetText,
  runnerLoadText,
  slotText,
  slotsText,
  targetCount,
  waitGroupText,
  windowText,
  workersText,
} from '../load';
import { clockTime } from '../runners';
import { scheduleTime } from '../timeline';

/** How busy each account and the project are, and where work waits: the numbers a run is steered by. */
export function LoadView() {
  const { load } = useHub();
  if (!load.data) return load.error ? <ErrorBox error={load.error} onRetry={load.reload} /> : <Loading />;
  const { accounts, project, now } = load.data;
  return (
    <div className="page">
      <PageHead title="Load" meta={`As of ${clockTime(now, now)}; it reloads as work moves and every 30 seconds`} />
      <Section title="Accounts">
        {accounts.length === 0 ? (
          <Empty title="No runner reports an account yet">Accounts show up once a runner connects.</Empty>
        ) : (
          <div className="table-card">
            <table>
              <thead>
                <tr>
                  <th>Account</th>
                  <th>Slots taken</th>
                  <th>5-hour window</th>
                  <th>Weekly window</th>
                  <th>Resets</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((account) => (
                  <AccountRow key={`${account.owner} ${account.vendor} ${account.accountId}`} account={account} now={now} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <IdleSection project={load.data.project} onChange={load.reload} />
      <ProjectSection load={load.data} />
      <Schedule />
    </div>
  );
}

/**
 * Why worker slots idle: the worker target, which people set here (the lead may only raise it), each runner's slots,
 * and why the work that waits does not start, by kind.
 */
function IdleSection({ project, onChange }: { project: ProjectLoad; onChange: () => void }) {
  const { workers, runners, waits } = project;
  return (
    <Section title="Why slots idle">
      <dl className="facts">
        <Fact label="Workers">{workersText(workers)}</Fact>
        {runners.map((runner) => (
          <Fact key={runner.id} label={`${runner.id} · ${runner.owner}`}>
            {runnerLoadText(runner)}
          </Fact>
        ))}
      </dl>
      {/* Keyed by the target, so the field shows a target changed elsewhere. */}
      <TargetForm key={String(workers.target)} workers={workers} onChange={onChange} />
      {waits.length === 0 ? (
        <p className="hint">No ready task waits, and none waits on dependencies.</p>
      ) : (
        <dl className="facts">
          {waits.map((group) => (
            <Fact key={group.kind} label={WAIT_KIND_NAMES[group.kind]}>
              {waitGroupText(group)}
            </Fact>
          ))}
        </dl>
      )}
      <p className="hint">
        Ready tasks start in every free worker slot, up to the target. Tasks whose files overlap a running task's start
        after the others; a task that names a resource (an @ owned path) another task holds waits for it. Each task's
        board card says why it waits.
      </p>
    </Section>
  );
}

/** The worker target: people lower or raise it; "Use every slot" clears it, so the cap holds. */
function TargetForm({ workers, onChange }: { workers: ProjectLoad['workers']; onChange: () => void }) {
  const [text, setText] = useState(String(workers.target ?? workers.cap));
  const action = useAction();
  const count = targetCount(text);
  const set = async (next: number) => {
    const outcome = await action.run(() => api.setWorkerTarget(next));
    if (outcome.ok) {
      setText(String(outcome.value.target));
      onChange();
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (count !== null) void set(count);
  };
  return (
    <form className="row" onSubmit={submit}>
      <label>
        Worker target{' '}
        <input
          type="number"
          min={0}
          max={workers.cap}
          value={text}
          onChange={(event) => setText(event.target.value)}
          style={{ width: '6em' }}
        />
      </label>
      <button className="primary" disabled={count === null || action.busy}>
        Set target
      </button>
      <button type="button" disabled={workers.target === null || action.busy} onClick={() => void set(workers.cap)}>
        Use every slot
      </button>
      {action.error ? <span className="error">{action.error}</span> : null}
    </form>
  );
}

function AccountRow({ account, now }: { account: AccountLoad; now: number }) {
  const tone = accountTone(account.state);
  const quota = (used: number | null, ceiling: number) => (
    <span className={overCeiling(used, ceiling) ? 'warn-text' : undefined}>{windowText(used, ceiling)}</span>
  );
  return (
    <tr>
      <td>{accountName(account)}</td>
      <td className="mono">{slotText(account)}</td>
      <td>{quota(account.fiveHour, account.ceilings.fiveHour)}</td>
      <td>{quota(account.weekly, account.ceilings.weekly)}</td>
      <td>{resetText(account.resetsAt, now)}</td>
      <td>
        <span className={`chip tone-${tone}`}>{accountStateText(account.state)}</span>
      </td>
    </tr>
  );
}

function ProjectSection({ load }: { load: HubLoad }) {
  const { project, now } = load;
  const { tasks } = project;
  return (
    <Section title="Project">
      <dl className="facts">
        <Fact label="Workers">{workersText(project.workers)}</Fact>
        <Fact label="Runner slots">{slotsText(project.slots)}</Fact>
        <Fact label="Idle slot minutes, last hour">{project.idleSlotMinutes}</Fact>
        <Fact label="Ready">{`${tasks.ready}, ${tasks.dispatchable} of them dispatchable now`}</Fact>
        <Fact label="Waiting on dependencies">{tasks.blockedOnDependencies}</Fact>
        <Fact label="Submitted">{queueText(tasks.submitted)}</Fact>
        <Fact label="Accepted, not merged">{queueText(tasks.acceptedNotMerged)}</Fact>
        <Fact label="Merged in the last hour">{tasks.mergedLastHour}</Fact>
        <Fact label="Deadline">{deadlineText(project.deadline, now)}</Fact>
        {project.main && <Fact label="Main">{mainText(project.main, now)}</Fact>}
      </dl>
      <p className="hint">
        A ready task is dispatchable when the scheduler may start it as soon as a worker slot is free; one that does not
        start says why on its board card. Runner slots count the runners that can take a worker, and a lead takes none.
        Idle slot minutes count their free slots after each scheduler tick, since the hub started. Accepted, not merged
        includes the tasks agflow is merging.
      </p>
    </Section>
  );
}

function Schedule() {
  const timeline = useData(() => api.timeline(), [], { relevant: (event) => event.type.startsWith('project.') });
  if (!timeline.data) return timeline.error ? <ErrorBox error={timeline.error} onRetry={timeline.reload} /> : <Loading />;
  const { startsAt, stages, deadlineAt } = timeline.data;
  return (
    <Section title="Timeline">
      <dl className="facts">
        <Fact label="Start">{startsAt === null ? 'not set' : scheduleTime(startsAt)}</Fact>
        {stages.map((stage, index) => (
          <Fact key={index} label={stage.name}>
            {scheduleTime(stage.at)}
            {stage.note ? <p className="stage-note">{stage.note}</p> : null}
          </Fact>
        ))}
        <Fact label="Deadline">{deadlineAt === null ? 'none set' : scheduleTime(deadlineAt)}</Fact>
      </dl>
    </Section>
  );
}
