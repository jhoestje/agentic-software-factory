import {
  type AgentView,
  agentView,
  type EnqueueRequest,
  type Job,
  job,
  type RoleView,
  roleView,
  type StoryView,
  storyView,
} from '@factory/shared';
import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';

const refreshMs = 2_000;

export interface Snapshot {
  readonly agents: AgentView[];
  readonly jobs: Job[];
  readonly roles: RoleView[];
  readonly stories: Map<string, string>;
  readonly takenAt: number;
}

const errorBody = z.object({ error: z.string() });

async function request(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(path, init);
  const body: unknown = await response.json().catch(() => undefined);
  if (response.ok) return body;
  const parsed = errorBody.safeParse(body);
  throw new Error(parsed.success ? parsed.data.error : `The Hub answered with status ${String(response.status)}`);
}

async function loadSnapshot(): Promise<Snapshot> {
  const [agents, jobs, roles, stories] = await Promise.all(
    ['/agents', '/jobs', '/roles', '/stories'].map((path) => request(path)),
  );
  return {
    agents: z.array(agentView).parse(agents),
    jobs: z.array(job).parse(jobs),
    roles: z.array(roleView).parse(roles),
    stories: new Map(z.array(storyView).parse(stories).map(({ id, title }) => [id, title])),
    takenAt: Date.now(),
  };
}

export async function enqueue(body: EnqueueRequest): Promise<Job> {
  return job.parse(
    await request('/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

/** Keeps a fresh copy of the Hub's state. The last good copy stays available while the Hub is unreachable. */
export function useHub() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const refresh = useCallback(() => {
    setRound((value) => value + 1);
  }, []);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      let next: Snapshot | undefined;
      try {
        next = await loadSnapshot();
      } catch (error) {
        console.error(error);
      }
      if (!active) return;
      if (next) setSnapshot(next);
      setFailed(!next);
      timer = setTimeout(refresh, refreshMs);
    };
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [round, refresh]);

  return { snapshot, failed, refresh };
}
