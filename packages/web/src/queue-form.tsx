import type { AgentView, EnqueueRequest, RoleView } from '@factory/shared';
import { type SubmitEvent, useState } from 'react';
import { enqueue } from './hub.js';

interface Props {
  readonly roles: RoleView[];
  readonly agents: AgentView[];
  readonly onQueued: () => void;
}

export function QueueForm({ roles, agents, onQueued }: Props) {
  const [role, setRole] = useState('echo');
  const [type, setType] = useState('ping');
  const [payload, setPayload] = useState('{ "text": "hello" }');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; isError: boolean }>();
  const covered = agents.some((agent) => agent.role === role && agent.status === 'online');

  const submit = async () => {
    let parsed: EnqueueRequest['payload'];
    try {
      parsed = JSON.parse(payload) as EnqueueRequest['payload'];
    } catch {
      setMessage({ text: 'The payload is not valid JSON. Put plain text in double quotes.', isError: true });
      return;
    }
    setBusy(true);
    try {
      const { id } = await enqueue({ role, type, payload: parsed });
      setMessage({ text: `Queued job #${String(id)}.`, isError: false });
      onQueued();
    } catch (error) {
      setMessage({ text: `Not queued: ${error instanceof Error ? error.message : String(error)}`, isError: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="queue-title">
      <h2 id="queue-title">Queue a job</h2>
      <form
        onSubmit={(event: SubmitEvent) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label>
          Role
          <select
            value={role}
            onChange={(event) => {
              setRole(event.target.value);
            }}
          >
            {roles.map(({ name }) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </label>
        <p className="muted">
          {roles.find(({ name }) => name === role)?.description}.
          {!covered && ' No agent with this role is online, so the job will wait.'}
        </p>
        <label>
          Type
          <input
            value={type}
            required
            maxLength={100}
            onChange={(event) => {
              setType(event.target.value);
            }}
          />
        </label>
        <label>
          Payload (JSON)
          <textarea
            value={payload}
            rows={4}
            spellCheck={false}
            onChange={(event) => {
              setPayload(event.target.value);
            }}
          />
        </label>
        <button type="submit" className="primary" disabled={busy}>
          Queue job
        </button>
        <p role="status" className={message?.isError ? 'error' : 'muted'}>
          {message?.text}
        </p>
      </form>
    </section>
  );
}
