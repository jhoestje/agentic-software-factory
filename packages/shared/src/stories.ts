import { z } from 'zod';

/** A story as a human submits it. The Hub stores the text exactly as entered. */
export const storySubmitRequest = z.strictObject({
  title: z.string().min(1),
  description: z.string().min(1),
  criteria: z.array(z.string()).optional(),
});
export type StorySubmitRequest = z.infer<typeof storySubmitRequest>;

/** A story as the API shows it. */
export const storyView = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  criteria: z.array(z.string()),
  createdAt: z.number(),
});
export type StoryView = z.infer<typeof storyView>;

/**
 * One row of a story's history. The shape of `payload` depends on `type`;
 * typed payload schemas come with the workflow.
 */
export const storyEvent = z.object({
  sequence: z.number().int().positive(),
  type: z.string(),
  actor: z.string(),
  payload: z.json(),
  createdAt: z.number(),
});
export type StoryEvent = z.infer<typeof storyEvent>;

/** A story and its events so far. */
export const storyDetail = z.object({ story: storyView, events: z.array(storyEvent) });
export type StoryDetail = z.infer<typeof storyDetail>;