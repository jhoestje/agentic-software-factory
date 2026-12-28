import type { AgentView } from '@factory/shared';
import { useHub } from './hub.js';
import { JobList } from './job-list.js';
import { QueueForm } from './queue-form.js';
import { time } from './time.js';

export function App() {
  const { snapshot, failed, refresh } = useHub();

  return (
    <>
      <header>
        <h1>Software Factory Hub</h1>
      </header>
      {failed && (
        <p className="alert" role="alert">
          Cannot load data from the Hub.{' '}
          {snapshot ? `This page shows what it knew at ${time(snapshot.takenAt)}.` : 'Is it running?'} Trying again…
        </p>
      )}
      {snapshot ? (
        <main>
          <div className="side">
            <Agents agents={snapshot.agents} />
            <QueueForm roles={snapshot.roles} agents={snapshot.agents} onQueued={refresh} />
          </div>
          <JobList jobs={snapshot.jobs} stories={snapshot.stories} />
        </main>
      ) : (
        !failed && <p>Loading…</p>
      )}
    </>
  );
}

function Agents({ agents }: { agents: AgentView[] }) {
  return (
    <section aria-labelledby="agents-title">
      <h2 id="agents-title">Agents</h2>
      {agents.length === 0 ? (
        <p className="muted">
          No agent has registered yet. Start one with <code>pnpm agent config/agents/echo-local.json</code>.
        </p>
      ) : (
        <ul className="agents">
          {agents.map(({ id, role, model, status, lastSeen }) => (
            <li key={id}>
              <div>
                <strong>{id}</strong>
                <span className={`badge ${status}`}>{status}</span>
              </div>
              <div className="muted">
                {role}
                {model && ` · ${model}`} · last seen {time(lastSeen)}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
