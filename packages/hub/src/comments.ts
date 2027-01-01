import type { Answerer, StorySource } from '@factory/shared';
import { messageOf } from './config-file.js';
import { StoreError, type HubStore } from './store.js';
import { answerTrace, questionTrace, withoutWorktreePaths } from './trace.js';

/** A comment as a channel returns it. */
export interface ChannelComment {
  body: string | null;
  url: string;
  /** Whether the writer may answer for the human. A stranger's comment never moves a story. */
  trusted: boolean;
  /** The signed-in writer, or null when the system does not say. */
  author: { id: string; name: string } | null;
}

/**
 * Posts and lists comments on whatever one story source lives in — a GitHub
 * issue, a monday.com item, an Azure DevOps work item. The `sf-ask/reply/got`
 * protocol lives in `syncQuestions`; a channel only moves text.
 */
export interface CommentChannel {
  /** The `storySource.type` this channel serves. */
  readonly sourceType: StorySource['type'];
  /** Addresses of answers refused so far, so each one is logged once. */
  readonly refused: Set<string>;
  /** Posts a comment and returns its web url. */
  post(source: StorySource, body: string): Promise<string>;
  /** Lists every comment on the item. */
  list(source: StorySource): Promise<ChannelComment[]>;
}

const via: Record<StorySource['type'], Answerer['via']> = {
  'github-issue': 'github',
  'monday-item': 'monday',
  'azure-workitem': 'azure-devops',
};

/** Tags carry the hub id — `#sf-ask-11-john-pc` — so answers never reach the wrong hub. */
const questionTag = (sequence: number, hub: string) => `#sf-ask-${String(sequence)}-${hub}`;
const answerTag = (sequence: number, hub: string) => `#sf-reply-${String(sequence)}-${hub}`;
const pickedTag = (sequence: number, hub: string) => `#sf-got-${String(sequence)}-${hub}`;
// Questions posted before the tags got words asked for `#sf-a<seq>-<hub>` replies — keep matching them.
const legacyAnswerTag = (sequence: number, hub: string) => `#sf-a${String(sequence)}-${hub}`;

/**
 * Posts each asking story's open question as a comment once, then feeds a reply
 * comment starting with the answer tag back as the story's answer. Only stories
 * whose source type matches the channel are touched.
 */
export async function syncQuestions(
  store: HubStore,
  channel: CommentChannel,
  hub: string,
  log: (message: string) => void,
): Promise<void> {
  for (const { storyId, question, source } of store.askingStories()) {
    if (source.type !== channel.sourceType) continue;
    try {
      const primaryTag = answerTag(question.sequence, hub);
      const tags = [primaryTag, legacyAnswerTag(question.sequence, hub)];
      const { events } = store.getStory(storyId);
      const posted = events.some(
        ({ type, payload }) =>
          type === 'QuestionPosted' && (payload as { question?: number }).question === question.sequence,
      );
      if (!posted) {
        const url = await channel.post(
          source,
          [
            `**${questionTag(question.sequence, hub)}** — the software factory hub \`${hub}\` needs your input at the ${question.stage} stage:`,
            '',
            withoutWorktreePaths(question.text, events),
            '',
            `Reply with a comment starting \`${primaryTag}\` followed by your answer — it may span several lines.`,
            '',
            questionTrace(storyId, question, events, hub),
          ].join('\n'),
        );
        store.recordQuestionPosted(storyId, question.sequence, url);
        log(`Posted the question of story ${storyId} on ${source.url}: ${url}`);
      }
      for (const reply of await channel.list(source)) {
        const body = reply.body?.trimStart();
        // The comment must start with the tag — the question comment mentions it mid-text.
        const tag = tags.find((candidate) => body?.startsWith(candidate));
        if (!body || !tag) continue;
        const answer = body.slice(tag.length).trim();
        if (!answer) continue;
        // An answer nobody can be held to would leave a hole in the audit.
        if (!reply.trusted || !reply.author) {
          const reason = reply.trusted ? `: ${source.type} does not say who wrote it` : ' from someone without access to the repository';
          if (!channel.refused.has(reply.url)) log(`Ignored an answer to story ${storyId}${reason}: ${reply.url}`);
          channel.refused.add(reply.url);
          continue;
        }
        try {
          const answered = store.answerStory(storyId, { sequence: question.sequence, answer }, {
            by: { via: via[source.type], ...reply.author, verified: true }, url: reply.url,
          });
          log(`Answered the question of story ${storyId} from ${reply.url}: ${answer.slice(0, 60)}`);
          await channel.post(
            source,
            [
              `**${pickedTag(question.sequence, hub)}** — the software factory hub \`${hub}\` picked up your answer for processing.`,
              '',
              answerTrace(storyId, question.sequence, reply.url, answered.events, hub),
            ].join('\n'),
          );
        } catch (error) {
          if (!(error instanceof StoreError && error.statusCode === 409)) throw error;
        }
        break;
      }
    } catch (error) {
      log(`Could not sync the question of story ${storyId}: ${messageOf(error)}`);
    }
  }
}
