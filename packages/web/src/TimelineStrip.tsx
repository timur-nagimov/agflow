import type { Timeline } from '@agflow/core';
import { useNow } from './hooks';
import { routeHref } from './route';
import { scheduleTime, timelineStrip } from './timeline';

/** The project clock on every page, refreshed by the shared clock and project events. */
export function TimelineStrip({ timeline }: { timeline: Timeline }) {
  const view = timelineStrip(timeline, useNow());
  if (view === null) return null;
  return (
    <a className="timeline-strip" href={routeHref({ view: 'goal' })} aria-label="Project timeline">
      <span className="timeline-readout">
        <b>{view.current}</b>
        {view.next ? <span>Next: {view.next}</span> : null}
        <span>{view.deadline}</span>
      </span>
      {view.progress !== null ? (
        <span className="timeline-track" role="progressbar" aria-label="Time elapsed" aria-valuemin={0} aria-valuemax={100}
          aria-valuenow={Math.round(view.progress * 100)}>
          <span className="timeline-elapsed" style={{ width: `${view.progress * 100}%` }} />
          {view.ticks.map((tick, index) => (
            <span key={index} className="timeline-tick" style={{ left: `${tick.position * 100}%` }}
              title={`${tick.name}: ${scheduleTime(tick.at)}`} />
          ))}
        </span>
      ) : null}
    </a>
  );
}
