import type { IntakePull, IntakeStatus, StoryView } from '@factory/shared';

/** Anything that pulls stories into the Hub: GitHub, monday.com, Azure DevOps. */
export interface Intake {
  /** This hub's name in comment tags (`hub_id`, or the hostname). */
  readonly id: string;
  readonly status: IntakeStatus;
  pull(): Promise<IntakePull>;
  /** Moves the story's tracker card to in-progress. Optional: providers without a configured target do nothing. */
  markStarted?(story: StoryView): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Runs several intakes as one: every pull runs them all, the status shows the combined result. */
export class CompositeIntake implements Intake {
  readonly #intakes: Intake[];

  constructor(intakes: Intake[]) {
    this.#intakes = intakes;
  }

  get id(): string {
    return this.#intakes.map((intake) => intake.id).join('+') || 'hub';
  }

  get status(): IntakeStatus {
    const pulls = this.#intakes.map((intake) => intake.status.lastPull).filter((pull) => pull !== null);
    if (pulls.length === 0) return { configured: this.#intakes.length > 0, lastPull: null };
    return {
      configured: true,
      lastPull: {
        at: Math.max(...pulls.map(({ at }) => at)),
        imported: pulls.flatMap(({ imported }) => imported),
        skipped: pulls.flatMap(({ skipped }) => skipped),
        error: pulls.map(({ error }) => error).filter((error) => error !== null).join('; ') || null,
      },
    };
  }

  pull(): Promise<IntakePull> {
    return Promise.all(this.#intakes.map((intake) => intake.pull())).then((pulls) => ({
      at: Date.now(),
      imported: pulls.flatMap(({ imported }) => imported),
      skipped: pulls.flatMap(({ skipped }) => skipped),
      error: pulls.map(({ error }) => error).filter((error) => error !== null).join('; ') || null,
    }));
  }

  /** The provider that imported the story does the write; the rest ignore it. */
  async markStarted(story: StoryView): Promise<void> {
    await Promise.all(this.#intakes.map((intake) => intake.markStarted?.(story) ?? Promise.resolve()));
  }

  async start(): Promise<void> {
    await Promise.all(this.#intakes.map((intake) => intake.start()));
  }

  async stop(): Promise<void> {
    await Promise.all(this.#intakes.map((intake) => intake.stop()));
  }
}
