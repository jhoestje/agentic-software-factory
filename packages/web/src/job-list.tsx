import { type Job, type JobState, jobState } from '@factory/shared';
import { useState } from 'react';
import { time } from './time.js';

export function JobList({ jobs, stories }: { jobs: Job[]; stories: Map<string, string> }) {
  const [filter, setFilter] = useState<JobState>();
  const [openId, setOpenId] = useState<number>();
  const shown = jobs.filter(({ state }) => !filter || state === filter).reverse();

  return (
    <section aria-labelledby="jobs-title">
      <h2 id="jobs-title">Jobs</h2>
      <div className="filters" role="group" aria-label="Filter jobs by state">
        {[undefined, ...jobState.options].map((state) => (
          <button
            key={state ?? 'all'}
            type="button"
            aria-pressed={filter === state}
            onClick={() => {
              setFilter(state);
            }}
          >
            {state ?? 'all'} {state ? jobs.filter((job) => job.state === state).length : jobs.length}
          </button>
        ))}
      </div>
      {shown.length === 0 ? (
        <p className="muted">{filter ? `No ${filter} jobs.` : 'The queue is empty.'}</p>
      ) : (
        <ul className="jobs">
          {shown.map((job) => (
            <li key={job.id}>
              <button
                type="button"
                className="job"
                aria-expanded={openId === job.id}
                onClick={() => {
                  setOpenId(openId === job.id ? undefined : job.id);
                }}
              >
                <span className="muted">#{job.id}</span>
                <strong>{job.type}</strong>
                <span>{job.role}</span>
                <span className="story">{job.storyId ? (stories.get(job.storyId) ?? job.storyId.slice(0, 8)) : '—'}</span>
                <span className={`badge ${job.state}`}>{job.state}</span>
              </button>
              {job.error && <p className="error job-error">{job.error}</p>}
              {openId === job.id && <JobDetail job={job} />}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function JobDetail({ job }: { job: Job }) {
  return (
    <dl>
      {job.storyId && <Field name="Story">{job.storyId}</Field>}
      <Field name="Agent">{job.claimedBy ?? 'none'}</Field>
      <Field name="Attempts">{job.attempt}</Field>
      <Field name="Queued">{time(job.createdAt)}</Field>
      <Field name="Updated">{time(job.updatedAt)}</Field>
      <Field name="Payload">
        <pre>{JSON.stringify(job.payload, null, 2)}</pre>
      </Field>
      {job.state === 'done' && (
        <Field name="Result">
          <pre>{JSON.stringify(job.result, null, 2)}</pre>
        </Field>
      )}
      {job.error && (
        <Field name="Error">
          <pre>{job.error}</pre>
        </Field>
      )}
    </dl>
  );
}

function Field({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </>
  );
}
