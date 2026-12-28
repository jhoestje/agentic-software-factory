import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

const manifest = z.strictObject({
  role: z.string().min(1),
  version: z.number().int().positive(),
  instructions: z.string().min(1),
  skills: z.array(z.string()).default([]),
  policies: z.array(z.string()).default([]),
  checks: z.array(z.string()).default([]),
  access: z.record(z.string(), z.string()).default({}),
});

/** A role's harness folder: the manifest plus the text files it names. */
export interface Harness {
  readonly role: string;
  readonly version: number;
  readonly access: Record<string, string>;
  /** Instructions, skill files and checks joined into one system prompt. */
  readonly systemPrompt: string;
  /** The files the prompt was built from, recorded with the job context. */
  readonly files: string[];
}

/** Reads `dir/harness.yaml` and the files it points at. Throws when the folder does not match the manifest shape. */
export function loadHarness(dir: string): Harness {
  const parsed = manifest.safeParse(parse(readFileSync(join(dir, 'harness.yaml'), 'utf8')));
  if (!parsed.success) throw new Error(`Harness ${dir} is unusable: ${z.prettifyError(parsed.error)}`);
  const m = parsed.data;
  const files = [
    join(dir, m.instructions),
    ...m.skills.map((skill) => join(dir, 'skills', skill, 'SKILL.md')),
    ...m.checks.map((check) => join(dir, 'checks', `${check}.yaml`)),
  ];
  return {
    role: m.role,
    version: m.version,
    access: m.access,
    systemPrompt: files.map((file) => readFileSync(file, 'utf8').trim()).join('\n\n---\n\n'),
    files,
  };
}
