import type { Blob, BlobImport, ClientOptions, Evidence, Events, FactTime, MemoiaClient, Operation, ProfileBatchQuery, ProfileBatchResponse, QueriedEvents, Search, Source, SourceQuery, UpdateFact, Usage } from "../dist/index.js";

declare const serviceBinding: { fetch: typeof fetch };
const boundOptions: ClientOptions = { binding: serviceBinding, apiKey: "fixture" };
// @ts-expect-error A bound client cannot be given a second destination.
const ambiguousOptions: ClientOptions = { ...boundOptions, baseUrl: "https://memoia.example" };

declare const sourceMessage: BlobImport["messages"][number];
const describedImage: BlobImport["messages"][number] = { ...sourceMessage, content: "", visual_description: "A blue bicycle." };
// @ts-expect-error The stage contract accepts an image description, not an attachment.
sourceMessage.images;
declare const sourceObservation: NonNullable<Evidence["source_messages"]>[number];
// @ts-expect-error Durable provenance returns message identity, not transient image URLs.
sourceObservation.images;
// @ts-expect-error The old public time type has been removed.
import type { EventTime } from "../dist/index.js";

declare const client: MemoiaClient;
const user = "11111111-1111-4111-8111-111111111111";
const input: BlobImport = {
  idempotency_key: "batch:1",
  source_id: "source:1",
  messages: [{ message_id: "1", role: "user", content: "Tokyo", occurred_at: "2026-10-22T00:00:00Z" }],
};
client.importBlob(user, input);
const receipt: Promise<Operation> = client.getOperationByKey(user, input.idempotency_key);
const blob: Promise<Blob> = client.getBlob(user, input.source_id);
const page: SourceQuery = { limit: 7, message_offset: 1, blob_offset: 2, evidence_offset: 3 };
const detail: Promise<Source> = client.getSource(user, input.source_id, undefined, page);
client.getSource(user, input.source_id);
// @ts-expect-error The source ID is positional and cannot be supplied in the page.
client.getSource(user, input.source_id, undefined, { limit: 7, source_id: "other" });
const deletion: Promise<Operation> = client.deleteMessages(user, input.source_id, { idempotency_key: "delete", message_ids: ["1"] });
const flush: Promise<Operation> = client.flushBlob(user, input.source_id, { idempotency_key: "extract:1", append_operation_ids: [user] });
client.flushBlob(user, input.source_id, { idempotency_key: "extract:2", append_operation_ids: [user], usage_tag: "backfill" });
client.flushBlob(user, input.source_id, { idempotency_key: "extract:3", append_operation_ids: [user], usage_tag: null });
client.flushUser(user, { idempotency_key: "flush:1", usage_tag: "backfill" });
client.flushUser(user, { idempotency_key: "flush:2", usage_tag: null });
// @ts-expect-error Fact imports no longer expose reasoning mode.
client.importBlob(user, { ...input, reasoning_mode: "standard" });
// @ts-expect-error Pro is not part of the import contract.
client.importBlob(user, { ...input, reasoning_mode: "pro" });
// @ts-expect-error No mode values are accepted.
client.importBlob(user, { ...input, reasoning_mode: "plus" });
// @ts-expect-error Optional defaults do not make required messages optional.
client.importBlob(user, { idempotency_key: "batch:1", source_id: "source:1" });
// @ts-expect-error The separate policy sync API has been removed.
client.setReasoningPolicy(user, {});

const factTime: FactTime = { start: "2026-10-22", end: "2026-10-22", precision: "day", evidence: [{ message_id: "1", expression: "today" }] };
declare const evidence: Evidence;
const revision: number = evidence.revision;
const certainty: "asserted" | "reported" | "uncertain" | "legacy" = evidence.certainty;
declare const usage: Usage["usages"][number];
const totalTokens: number = usage.total_input_token + usage.total_output_token;
const totalInserts: number = usage.total_insert + usage.total_success_insert;
const completeUsage: boolean = usage.usage_complete;
const observedTime: FactTime | null | undefined = evidence.fact_time;
declare const correction: UpdateFact;
client.updateFact(user, user, { ...correction, fact_time: factTime });
// @ts-expect-error The old public field is not accepted in corrections.
client.updateFact(user, user, { ...correction, event_time: factTime });
// @ts-expect-error Recording instants are not calendar dates.
const invalidTime: FactTime = { ...factTime, precision: "instant" };

declare const event: Events["events"][number]["event_data"];
declare const queriedEvent: QueriedEvents["events"][number]["event_data"];
declare const searchEvent: Search["events"][number];
const storyTime: string | null | undefined = event.event_time;
const queriedStoryTime: string | null | undefined = queriedEvent.event_time;
const searchedStoryTime: string | null | undefined = searchEvent.event_time;
// @ts-expect-error Story time uses event_time, not the retired time field.
event.time;
// @ts-expect-error The independent Event query shares the current field name.
queriedEvent.time;
// @ts-expect-error Search uses the same Event story field.
searchEvent.time;
// @ts-expect-error Event prose is not the structured FactTime evidence object.
const invalidStory: Search["events"][number] = { ...searchEvent, event_time: factTime };

const batchQuery: ProfileBatchQuery = {
  queries: [
    { key: "overviews", topics: ["daily_routine", "career_work"], sub_topics: ["overview"], limit: 24, max_token_size: 6000 },
    { key: "interaction_preferences", topics: ["interests_hobbies"], sub_topics: ["interaction_preferences"], limit: 10, max_token_size: 2000 },
    { key: "topics_only", topics: ["growth_experiences"], sub_topics: null, exclude_ids: [user] },
    { key: "sub_topics_only", topics: null, sub_topics: ["overview"] },
  ],
};
const batchPromise: Promise<ProfileBatchResponse> = client.queryProfilesBatch(user, batchQuery, { deadline: Date.now() + 5_000 });
void batchPromise;
declare const batchResponse: ProfileBatchResponse;
const batchGroupKey: string = batchResponse.results[0].key;
const batchItem = batchResponse.results[0].profiles[0];
const batchItemSummary: { id: string; topic: string; sub_topic: string; content: string; updated_at: string; truncated?: true } = batchItem;
const batchTruncated: true | undefined = batchItem.truncated;
const completeBatchItem: ProfileBatchResponse["results"][number]["profiles"][number] = {
  id: user,
  topic: "daily_routine",
  sub_topic: "overview",
  content: "Complete overview.",
  updated_at: "2026-10-08T00:00:00Z",
};
const truncatedBatchItem: ProfileBatchResponse["results"][number]["profiles"][number] = {
  ...completeBatchItem,
  truncated: true,
};
// @ts-expect-error Batch profile truncated flag only allows literal true when present, never false.
const invalidTruncatedFalse: ProfileBatchResponse["results"][number]["profiles"][number] = { ...completeBatchItem, truncated: false };
// @ts-expect-error Batch profile truncated flag cannot be null.
const invalidTruncatedNull: ProfileBatchResponse["results"][number]["profiles"][number] = { ...completeBatchItem, truncated: null };
void batchGroupKey;
void batchItemSummary;
void batchTruncated;
void truncatedBatchItem;
void invalidTruncatedFalse;
void invalidTruncatedNull;
// @ts-expect-error Batch profile items strictly omit fact_ids.
batchItem.fact_ids;
// @ts-expect-error Batch profile items strictly omit source_ids.
batchItem.source_ids;
// @ts-expect-error Batch profile items strictly omit created_at.
batchItem.created_at;
// @ts-expect-error Batch profile items strictly omit score.
batchItem.score;
// @ts-expect-error Batch query groups do not accept free-text query.
client.queryProfilesBatch(user, { queries: [{ key: "bad", topics: ["daily_routine"], query: "coffee" }] });
// @ts-expect-error Batch query requires queries array.
client.queryProfilesBatch(user, {});
