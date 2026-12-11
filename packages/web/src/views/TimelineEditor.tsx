import type { Timeline } from '@agflow/core';
import { useState } from 'react';
import { api } from '../api';
import { ErrorBox, Loading, Section } from '../components';
import { useAction, useData } from '../hooks';
import { editedTime, localTimeInput, scheduleTime } from '../timeline';

/** People's editor for the start, deadline and stage schedule. */
export function TimelineEditor() {
  const timeline = useData(() => api.timeline(), [], { relevant: (event) => event.type.startsWith('project.') });
  const [editing, setEditing] = useState(false);
  if (!timeline.data) return timeline.error ? <ErrorBox error={timeline.error} onRetry={timeline.reload} /> : <Loading />;
  const close = () => { setEditing(false); timeline.reload(); };
  return (
    <Section title="Timeline">
      {editing ? <Editor initial={timeline.data} onClose={close} /> : (
        <>
          <p>Start: {timeline.data.startsAt === null ? 'not set' : scheduleTime(timeline.data.startsAt)}.{' '}
            Deadline: {timeline.data.deadlineAt === null ? 'none' : scheduleTime(timeline.data.deadlineAt)}.</p>
          <ol className="schedule-list">
            {timeline.data.stages.map((stage, index) => <li key={index}>
              <b>{stage.name}</b> · {scheduleTime(stage.at)}
              {stage.note ? <p className="stage-note">{stage.note}</p> : null}
            </li>)}
          </ol>
          <button onClick={() => setEditing(true)}>Edit timeline</button>
        </>
      )}
    </Section>
  );
}

function Editor({ initial, onClose }: { initial: Timeline; onClose: () => void }) {
  const [startsAt, setStartsAt] = useState(localTimeInput(initial.startsAt));
  const [deadline, setDeadline] = useState(localTimeInput(initial.deadlineAt));
  const [stages, setStages] = useState(initial.stages.map((stage) => ({
    at: localTimeInput(stage.at), name: stage.name, note: stage.note ?? '', original: stage.at as number | null,
  })));
  const action = useAction();
  const update = (index: number, field: 'at' | 'name' | 'note', value: string) =>
    setStages((rows) => rows.map((stage, i) => i === index ? { ...stage, [field]: value } : stage));
  return (
    <form className="timeline-editor" onSubmit={async (event) => {
      event.preventDefault();
      const saved = await action.run(() => api.saveTimeline({
        startsAt: editedTime(startsAt, initial.startsAt), deadline: editedTime(deadline, initial.deadlineAt),
        stages: stages.map((stage) => ({
          at: editedTime(stage.at, stage.original) as string, name: stage.name, note: stage.note || null,
        })),
      }));
      if (saved.ok) onClose();
    }}>
      <p className="hint">Times use your browser's time zone. Leave the start or deadline empty to clear it.</p>
      <div className="form-grid">
        <label>Start<input type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} /></label>
        <label>Deadline<input type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} /></label>
      </div>
      {stages.map((stage, index) => (
        <fieldset key={index}>
          <legend>Stage {index + 1}</legend>
          <div className="form-grid">
            <label>Time<input type="datetime-local" required value={stage.at} onChange={(e) => update(index, 'at', e.target.value)} /></label>
            <label>Name<input required maxLength={60} value={stage.name} onChange={(e) => update(index, 'name', e.target.value)} /></label>
          </div>
          <label>Note<textarea rows={2} maxLength={1000} value={stage.note} onChange={(e) => update(index, 'note', e.target.value)} /></label>
          <button type="button" className="small" onClick={() => setStages((rows) => rows.filter((_, i) => i !== index))}>Delete stage</button>
        </fieldset>
      ))}
      <div className="row">
        <button type="button" disabled={stages.length >= 12} onClick={() => setStages([...stages, { at: '', name: '', note: '', original: null }])}>Add stage</button>
        <button className="primary" disabled={action.busy}>Save timeline</button>
        <button type="button" onClick={onClose}>Cancel</button>
      </div>
      {action.error ? <p className="error">{action.error}</p> : null}
    </form>
  );
}
