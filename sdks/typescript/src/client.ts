import type { components, paths } from "./generated/openapi.js";
import * as generated from "./generated/validators.js";

type JsonBody<T> = T extends { content: { "application/json": infer R } } ? R : never;
type ResponseBody<T> = T extends { responses: infer R } ? JsonBody<R[Extract<keyof R, 200 | 201>]> : never;
type RequestBody<T> = T extends { requestBody: { content: { "application/json": infer R } } } ? R : never;
export type Operation = ResponseBody<paths["/api/users/{user_id}/blobs"]["post"]>;
export type Maintenance = ResponseBody<paths["/api/users/{user_id}/maintenance"]["get"]>;
export type MaintenanceStatus = Maintenance;
export type FlushInput = RequestBody<paths["/api/users/{user_id}/flush"]["post"]>;
export type ForgottenUser = ResponseBody<paths["/api/users/{user_id}"]["delete"]>;
export type Operations = ResponseBody<paths["/api/users/{user_id}/operations"]["get"]>;
export type SourceQuery = Omit<paths["/api/users/{user_id}/sources/detail/by-id"]["get"]["parameters"]["query"], "source_id">;
type SourcesQuery = NonNullable<paths["/api/users/{user_id}/sources"]["get"]["parameters"]["query"]>;
type HistoryQuery = NonNullable<paths["/api/users/{user_id}/history"]["get"]["parameters"]["query"]>;
type OperationsQuery = NonNullable<paths["/api/users/{user_id}/operations"]["get"]["parameters"]["query"]>;
export type BlobImport = RequestBody<paths["/api/users/{user_id}/blobs"]["post"]>;
export type MessageDeletion = RequestBody<paths["/api/users/{user_id}/sources/messages/by-id"]["delete"]>;
export type UpdateFact = RequestBody<paths["/api/users/{user_id}/facts/{fact_id}"]["put"]>;
export type DeleteFact = RequestBody<paths["/api/users/{user_id}/facts/{fact_id}"]["delete"]>;
export type Blob = ResponseBody<paths["/api/users/{user_id}/blobs/detail/by-id"]["get"]>;
export type Profiles = ResponseBody<paths["/api/users/{user_id}/profiles"]["get"]>;
export type Profile = ResponseBody<paths["/api/users/{user_id}/profiles/{profile_id}"]["get"]>;
export type Sources = ResponseBody<paths["/api/users/{user_id}/sources"]["get"]>;
export type Source = ResponseBody<paths["/api/users/{user_id}/sources/detail/by-id"]["get"]>;
export type History = ResponseBody<paths["/api/users/{user_id}/history"]["get"]>;
export type Search = ResponseBody<paths["/api/users/{user_id}/search"]["post"]>;
export type SearchInput = RequestBody<paths["/api/users/{user_id}/search"]["post"]>;
export type SearchOptions = RequestOptions & Partial<Omit<SearchInput, "query" | "limit">>;
// Every query parameter has a server default; generated runtime validators remain authoritative.
export type FactQuery = Partial<RequestBody<paths["/api/users/{user_id}/facts/query"]["post"]>>;
export type EventQuery = Partial<RequestBody<paths["/api/users/{user_id}/events/query"]["post"]>>;
export type ProfileQuery = Partial<RequestBody<paths["/api/users/{user_id}/profiles/query"]["post"]>>;
export type ProfileBatchQuery = RequestBody<paths["/api/users/{user_id}/profiles/batch"]["post"]>;
export type QueriedFacts = ResponseBody<paths["/api/users/{user_id}/facts/query"]["post"]>;
export type QueriedEvents = ResponseBody<paths["/api/users/{user_id}/events/query"]["post"]>;
export type QueriedProfiles = ResponseBody<paths["/api/users/{user_id}/profiles/query"]["post"]>;
export type ProfileBatchResponse = ResponseBody<paths["/api/users/{user_id}/profiles/batch"]["post"]>;
export type ProjectIdentity = ResponseBody<paths["/api/project/identity"]["get"]>;
export type ContextInput = RequestBody<paths["/api/users/{user_id}/context"]["post"]>;
export type Context = ResponseBody<paths["/api/users/{user_id}/context"]["post"]>;
export type UserInput = RequestBody<paths["/api/users"]["post"]>;
export type UserId = ResponseBody<paths["/api/users"]["post"]>;
export type User = ResponseBody<paths["/api/users/{user_id}"]["get"]>;
export type Users = ResponseBody<paths["/api/users"]["get"]>;
export type UsersQuery = NonNullable<paths["/api/users"]["get"]["parameters"]["query"]>;
export type Events = ResponseBody<paths["/api/users/{user_id}/events"]["get"]>;
export type EventRecord = ResponseBody<paths["/api/users/{user_id}/events/{event_id}"]["get"]>;
export type EventInput = RequestBody<paths["/api/users/{user_id}/events"]["post"]>;
export type EventPatch = RequestBody<paths["/api/users/{user_id}/events/{event_id}"]["patch"]>;
export type EventId = ResponseBody<paths["/api/users/{user_id}/events"]["post"]>;
export type EventsQuery = NonNullable<paths["/api/users/{user_id}/events"]["get"]["parameters"]["query"]>;
export type ProfileInput = RequestBody<paths["/api/users/{user_id}/profiles"]["post"]>;
export type ProfileId = ResponseBody<paths["/api/users/{user_id}/profiles"]["post"]>;
export type ProfileConfig = ResponseBody<paths["/api/project/config"]["get"]>;
export type Usage = ResponseBody<paths["/api/project/usage"]["get"]>;
export type UsageQuery = NonNullable<paths["/api/project/usage"]["get"]["parameters"]["query"]>;
export type UsageEvents = ResponseBody<paths["/api/project/usage/events"]["get"]>;
export type UsageEventsQuery = NonNullable<paths["/api/project/usage/events"]["get"]["parameters"]["query"]>;
export type FactTime = components["schemas"]["FactTime"];
export type Evidence = components["schemas"]["Evidence"];
export type Projects = ResponseBody<paths["/api/projects"]["get"]>;
export type ManagedProject = ResponseBody<paths["/api/projects"]["post"]>;
export type ProjectCreate = RequestBody<paths["/api/projects"]["post"]>;
export type ProjectUpdate = RequestBody<paths["/api/projects/{project_id}"]["patch"]>;
type ProjectsQuery = NonNullable<paths["/api/projects"]["get"]["parameters"]["query"]>;
export type Keys = ResponseBody<paths["/api/projects/{project_id}/keys"]["get"]>;
type KeysQuery = NonNullable<paths["/api/projects/{project_id}/keys"]["get"]["parameters"]["query"]>;
export type KeyCreate = RequestBody<paths["/api/projects/{project_id}/keys"]["post"]>;
export type IssuedKey = ResponseBody<paths["/api/projects/{project_id}/keys"]["post"]>;
export type LegacyToken = ResponseBody<paths["/api/projects/{project_id}/legacy-token/rotate"]["post"]>;

type Validator = (value: unknown) => boolean;
const validators = generated as unknown as Record<string, Validator>;
const operationValidator: Validator = (value) => {
  if (!validators.validateOperation(value)) return false;
  const operation = value as Operation;
  if (operation.kind === "flush") {
    if (operation.source_id !== null || operation.blob_id !== null || !operation.flush ||
        operation.flush.operation_id !== operation.operation_id) return false;
    if (operation.result && !("blob_ids" in operation.result)) return false;
    const progress = operation.flush.status;
    if (operation.status === "completed" && progress !== "completed") return false;
    if (operation.status === "failed" && progress !== "failed") return false;
    if (operation.status === "processing" && progress !== "pending" && progress !== "running") return false;
  } else if (operation.source_id === null ||
      (operation.result && "blob_ids" in operation.result) ||
      (["append", "fact_flush"].includes(operation.kind ?? "") && operation.blob_id !== operation.source_id)) return false;
  if (operation.status === "completed") return operation.result !== null && operation.error === null;
  if (operation.status === "failed") return (operation.result === null || operation.kind === "fact_flush") && operation.error !== null;
  return (operation.status === "processing" || (operation.status === "staged" && operation.kind === "append")) && operation.result === null &&
    (operation.error === null || (operation.status === "processing" && operation.error.retryable &&
      ["flush", "fact_flush", "import", "append"].includes(operation.kind ?? "")));
};
const operationsValidator: Validator = (value) => validators.validateOperations(value) && (value as Operations).operations.every(operationValidator);
const profileBatchQueryValidator: Validator = (value) => {
  if (!validators.validateProfileBatchQuery(value)) return false;
  const { queries } = value as ProfileBatchQuery;
  const keys = new Set<string>();
  const defaultBudget = Math.floor(8192 / queries.length);
  let totalBudget = 0;
  for (const group of queries) {
    if (keys.has(group.key)) return false;
    keys.add(group.key);
    if (!(group.topics?.length || group.sub_topics?.length)) return false;
    totalBudget += group.max_token_size ?? defaultBudget;
  }
  return totalBudget <= 10_000;
};

export type ClientOptions = {
  apiKey: string;
  readTimeoutMs?: number;
  writeTimeoutMs?: number;
  maxAttempts?: number;
} & (
  | { baseUrl: string; fetch?: typeof fetch; binding?: never }
  | { binding: { fetch(input: string, init?: RequestInit): Promise<Response> }; baseUrl?: never; fetch?: never }
);

const BINDING_ORIGIN = "https://memoia.invalid";

export interface RequestOptions {
  /** Absolute Unix time in milliseconds; retries share this same budget. */
  deadline?: number;
  signal?: AbortSignal;
}

export class MemoiaError extends Error {
  constructor(
    readonly code: string,
    readonly status: number | null,
    readonly retryable: boolean,
    readonly outcome: "rejected" | "unknown" = "rejected",
    readonly expiredAppendOperationIds?: readonly string[],
  ) {
    super(`Memoia request failed: ${code}`);
    this.name = "MemoiaError";
  }
}

const positive = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${name} must be a positive integer`);
  return value;
};
const segment = (value: string): string => {
  if (!value || value.includes("/")) throw new TypeError("Identifiers must be nonempty and cannot contain slashes");
  return encodeURIComponent(value);
};

export class MemoiaClient {
  private readonly origin: string;
  private readonly apiKey: string;
  private readonly transport: typeof fetch;
  private readonly readTimeout: number;
  private readonly writeTimeout: number;
  private readonly attempts: number;

  constructor(options: ClientOptions) {
    if (!options.apiKey.trim()) throw new TypeError("Memoia apiKey is required");
    if ("binding" in options) {
      const { binding } = options;
      if (!binding || typeof binding.fetch !== "function" || options.baseUrl !== undefined || options.fetch !== undefined) {
        throw new TypeError("Memoia requires a Service Binding without baseUrl or fetch");
      }
      // The binding selects the target Worker. Its fetch method still takes an absolute URL.
      this.origin = BINDING_ORIGIN;
      this.transport = (input, init) => binding.fetch(String(input), init);
    } else {
      const url = new URL(options.baseUrl);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
        throw new TypeError("Memoia baseUrl must be an HTTP(S) origin without credentials or an API path");
      }
      this.origin = url.origin;
      this.transport = options.fetch ?? fetch;
    }
    this.apiKey = options.apiKey;
    this.readTimeout = positive(options.readTimeoutMs ?? 5_000, "readTimeoutMs");
    this.writeTimeout = positive(options.writeTimeoutMs ?? 90_000, "writeTimeoutMs");
    this.attempts = positive(options.maxAttempts ?? 3, "maxAttempts");
    if (this.attempts > 4) throw new TypeError("maxAttempts cannot exceed four");
  }

  importBlob(userId: string, input: BlobImport, options?: RequestOptions): Promise<Operation> {
    if (!validators.validateImport(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", `${this.userPath(userId)}/blobs`,
      (value) => operationValidator(value) && (value as Operation).blob_id !== null &&
        (value as Operation).source_id === input.source_id, options, input);
  }

  flushBlob(userId: string, blobId: string, input: components["schemas"]["FactFlushInput"], options?: RequestOptions): Promise<Operation> {
    const query = { blob_id: blobId };
    if (!validators.validateFactFlushInput(input) || !validators.validateFactFlushQuery(query))
      throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", `${this.userPath(userId)}/blobs/flush?${new URLSearchParams(query)}`,
      (value) => operationValidator(value) && (value as Operation).kind === "fact_flush" &&
        (value as Operation).blob_id === blobId, options, input);
  }

  getOperation(userId: string, operationId: string, options?: RequestOptions): Promise<Operation> {
    const id = operationId.toLowerCase();
    return this.request("GET", `${this.userPath(userId)}/operations/${segment(id)}`,
      (value) => operationValidator(value) && (value as Operation).operation_id === id, options);
  }

  getOperationByKey(userId: string, key: string, options?: RequestOptions): Promise<Operation> {
    const query = { idempotency_key: key };
    if (!validators.validateOperationKeyQuery(query)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("GET", `${this.userPath(userId)}/operations/by-key?${new URLSearchParams(query)}`, operationValidator, options);
  }

  /** Resume only the server's durable accepted request, never reconstruct it. */
  retryOperation(userId: string, operationId: string, options?: RequestOptions): Promise<Operation> {
    const id = operationId.toLowerCase();
    return this.request("POST", `${this.userPath(userId)}/operations/${segment(id)}/retry`,
      (value) => operationValidator(value) && (value as Operation).operation_id === id, options);
  }

  getMaintenance(userId: string, options?: RequestOptions): Promise<Maintenance> {
    return this.request("GET", `${this.userPath(userId)}/maintenance`, validators.validateMaintenance, options);
  }

  /** Seal completed, unassigned Blobs; recovery uses the original Operation. */
  flushUser(userId: string, input: FlushInput, options?: RequestOptions): Promise<Operation> {
    if (!validators.validateFlushInput(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", `${this.userPath(userId)}/flush`,
      (value) => operationValidator(value) && (value as Operation).kind === "flush", options, input);
  }

  listOperations(userId: string, options?: RequestOptions & OperationsQuery): Promise<Operations> {
    return this.request("GET", this.page(`${this.userPath(userId)}/operations`, options, validators.validateOperationsQuery), operationsValidator, options);
  }

  listSources(userId: string, options?: RequestOptions & SourcesQuery): Promise<Sources> {
    return this.request("GET", this.page(`${this.userPath(userId)}/sources`, options, validators.validateSourcesQuery), validators.validateSources, options);
  }

  getSource(userId: string, sourceId: string, options?: RequestOptions, page?: SourceQuery): Promise<Source> {
    if (!validators.validateSourceQuery(page ?? {})) throw new MemoiaError("INVALID_INPUT", null, false);
    segment(sourceId);
    const query = new URLSearchParams(Object.entries(page ?? {}).filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, String(value)]));
    query.set("source_id", sourceId);
    const path = `${this.userPath(userId)}/sources/detail/by-id`;
    return this.request("GET", `${path}?${query}`,
      (value) => validators.validateSource(value) && (value as Source).source_id === sourceId, options);
  }

  getBlob(userId: string, blobId: string, options?: RequestOptions): Promise<Blob> {
    segment(blobId);
    return this.request("GET", `${this.userPath(userId)}/blobs/detail/by-id?${new URLSearchParams({ blob_id: blobId })}`,
      (value) => validators.validateBlob(value) && (value as Blob).blob_id.toLowerCase() === blobId.toLowerCase(), options);
  }

  deleteMessages(userId: string, sourceId: string, input: MessageDeletion, options?: RequestOptions): Promise<Operation> {
    if (!validators.validateMessageDeletion(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    segment(sourceId);
    return this.request("DELETE", `${this.userPath(userId)}/sources/messages/by-id?${new URLSearchParams({ source_id: sourceId })}`,
      (value) => operationValidator(value) && (value as Operation).source_id === sourceId, options, input);
  }

  updateFact(userId: string, factId: string, input: UpdateFact, options?: RequestOptions): Promise<Operation> {
    if (!validators.validateUpdateFact(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("PUT", `${this.userPath(userId)}/facts/${segment(factId)}`,
      (value) => this.validCorrection(value, factId), options, input);
  }

  deleteFact(userId: string, factId: string, input: DeleteFact, options?: RequestOptions): Promise<Operation> {
    if (!validators.validateDeleteFact(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("DELETE", `${this.userPath(userId)}/facts/${segment(factId)}`,
      (value) => this.validCorrection(value, factId), options, input);
  }

  private validCorrection(value: unknown, factId: string): boolean {
    if (!operationValidator(value)) return false;
    const operation = value as Operation;
    if (operation.kind !== "correct" || operation.blob_id === null) return false;
    if (operation.result === null) return true;
    return "fact_ids" in operation.result && operation.result.fact_ids?.length === 1 &&
      operation.result.fact_ids[0].toLowerCase() === factId.toLowerCase();
  }

  /** 永久遗忘只接受同一 UUID 的提交回执；未知结果由调用方显式再次确认。 */
  forgetUser(userId: string, options?: RequestOptions): Promise<ForgottenUser> {
    if (!validators.validateForgetUserPath({ user_id: userId })) throw new MemoiaError("INVALID_INPUT", null, false);
    const validate: Validator = (value) => validators.validateForgottenUser(value) && (value as ForgottenUser).user_id.toLowerCase() === userId.toLowerCase();
    return this.request("DELETE", this.userPath(userId), validate, options, undefined, 200);
  }

  getProfiles(userId: string, options?: RequestOptions): Promise<Profiles> {
    return this.request("GET", `${this.userPath(userId)}/profiles`, validators.validateProfiles, options);
  }

  queryFacts(userId: string, input: FactQuery = {}, options?: RequestOptions): Promise<QueriedFacts> {
    if (!validators.validateFactQuery(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", `${this.userPath(userId)}/facts/query`, validators.validateQueriedFacts, options, input, undefined, true);
  }

  queryEvents(userId: string, input: EventQuery = {}, options?: RequestOptions): Promise<QueriedEvents> {
    if (!validators.validateEventQuery(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", `${this.userPath(userId)}/events/query`, validators.validateQueriedEvents, options, input, undefined, true);
  }

  queryProfiles(userId: string, input: ProfileQuery = {}, options?: RequestOptions): Promise<QueriedProfiles> {
    if (!validators.validateProfileQuery(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", `${this.userPath(userId)}/profiles/query`, validators.validateQueriedProfiles, options, input, undefined, true);
  }

  queryProfilesBatch(userId: string, input: ProfileBatchQuery, options?: RequestOptions): Promise<ProfileBatchResponse> {
    if (!profileBatchQueryValidator(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request(
      "POST",
      `${this.userPath(userId)}/profiles/batch`,
      (value) =>
        validators.validateProfileBatchResponse(value) &&
        (value as ProfileBatchResponse).results.length === input.queries.length &&
        (value as ProfileBatchResponse).results.every((group, index) => group.key === input.queries[index].key),
      options,
      input,
      undefined,
      true,
    );
  }

  getProjectIdentity(options?: RequestOptions): Promise<ProjectIdentity> {
    return this.request("GET", "/api/project/identity", validators.validateProjectIdentity, options);
  }

  getHistory(userId: string, options?: RequestOptions & HistoryQuery): Promise<History> {
    return this.request("GET", this.page(`${this.userPath(userId)}/history`, options, validators.validateHistoryQuery), validators.validateHistory, options);
  }

  search(userId: string, query: string, limit = 10, options?: SearchOptions): Promise<Search> {
    // Transport controls stay local; the remaining body is checked against the generated input contract.
    const { deadline: _deadline, signal: _signal, ...parameters } = options ?? {};
    const input = { ...parameters, query, limit };
    if (!validators.validateSearchInput(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    // 查询是私密正文；只读 POST 沿用读取超时和重试分类，不进入 URL。
    return this.request("POST", `${this.userPath(userId)}/search`, validators.validateSearch, options, input, undefined, true);
  }

  getContext(userId: string, input: ContextInput, options?: RequestOptions): Promise<Context> {
    if (!validators.validateContextInput(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", `${this.userPath(userId)}/context`,
      (value) => validators.validateContext(value) && (value as Context).context === (value as Context).entries.join("\n\n"),
      options, input, undefined, true);
  }

  createUser(input: UserInput = {}, options?: RequestOptions): Promise<UserId> {
    if (!validators.validateUserInput(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", "/api/users", validators.validateUserId, options, input, 201);
  }

  getUser(userId: string, options?: RequestOptions): Promise<User> {
    return this.request("GET", this.userPath(userId), validators.validateUser, options);
  }

  listUsers(options?: RequestOptions & UsersQuery): Promise<Users> {
    return this.request("GET", this.page("/api/users", options, validators.validateUsersQuery), validators.validateUsers, options);
  }

  getEvents(userId: string, options?: RequestOptions & EventsQuery): Promise<Events> {
    return this.request("GET", this.page(`${this.userPath(userId)}/events`, options, validators.validateEventsQuery), validators.validateEvents, options);
  }

  getEvent(userId: string, eventId: string, options?: RequestOptions): Promise<EventRecord> {
    const id = eventId.toLowerCase();
    return this.request("GET", `${this.userPath(userId)}/events/${segment(id)}`,
      (value) => validators.validateEvent(value) && (value as EventRecord).id === id, options);
  }

  getProfile(userId: string, profileId: string, options?: RequestOptions): Promise<Profile> {
    const id = profileId.toLowerCase();
    return this.request("GET", `${this.userPath(userId)}/profiles/${segment(id)}`,
      (value) => validators.validateProfile(value) && (value as Profile).id === id, options);
  }

  addProfile(userId: string, input: ProfileInput, options?: RequestOptions): Promise<ProfileId> {
    if (!validators.validateProfileInput(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", `${this.userPath(userId)}/profiles`, validators.validateProfileId, options, input, 201);
  }

  updateProfile(userId: string, profileId: string, input: ProfileInput, options?: RequestOptions): Promise<void> {
    if (!validators.validateProfileInput(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("PATCH", `${this.userPath(userId)}/profiles/${segment(profileId)}`, (value) => value === undefined, options, input);
  }

  deleteProfile(userId: string, profileId: string, options?: RequestOptions): Promise<void> {
    return this.request("DELETE", `${this.userPath(userId)}/profiles/${segment(profileId)}`, (value) => value === undefined, options);
  }

  deleteEvent(userId: string, eventId: string, options?: RequestOptions): Promise<void> {
    return this.request("DELETE", `${this.userPath(userId)}/events/${segment(eventId)}`, (value) => value === undefined, options);
  }

  addEvent(userId: string, input: EventInput, options?: RequestOptions): Promise<EventId> {
    if (!validators.validateEventInput(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", `${this.userPath(userId)}/events`, validators.validateEventId, options, input, 201);
  }

  updateEvent(userId: string, eventId: string, input: EventPatch, options?: RequestOptions): Promise<void> {
    const patch = input && typeof input === "object" && !Array.isArray(input)
      ? Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))
      : input;
    if (!validators.validateEventPatch(patch)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("PATCH", `${this.userPath(userId)}/events/${segment(eventId)}`, (value) => value === undefined, options, patch);
  }

  getConfig(options?: RequestOptions): Promise<ProfileConfig> {
    return this.request("GET", "/api/project/config", validators.validateConfig, options);
  }

  updateConfig(input: ProfileConfig, options?: RequestOptions): Promise<void> {
    if (!validators.validateConfig(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("PATCH", "/api/project/config", (value) => value === undefined, options, input);
  }

  getUsage(lastDays = 7, options?: RequestOptions): Promise<Usage> {
    if (!validators.validateUsageQuery({ last_days: lastDays })) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("GET", `/api/project/usage?last_days=${lastDays}`, validators.validateUsage, options);
  }

  listUsageEvents(query: UsageEventsQuery, options?: RequestOptions): Promise<UsageEvents> {
    return this.request("GET", this.page("/api/project/usage/events", query, validators.validateUsageEventsQuery), validators.validateUsageEvents, options);
  }

  listProjects(options?: RequestOptions & ProjectsQuery): Promise<Projects> {
    return this.request("GET", this.page("/api/projects", options, validators.validateProjectsQuery), validators.validateProjects, options);
  }

  createProject(input: ProjectCreate, options?: RequestOptions): Promise<ManagedProject> {
    if (!validators.validateProjectCreate(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", "/api/projects", validators.validateProject, options, input);
  }

  updateProject(projectId: string, input: ProjectUpdate, options?: RequestOptions): Promise<ManagedProject> {
    if (!validators.validateProjectUpdate(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("PATCH", `/api/projects/${segment(projectId)}`, validators.validateProject, options, input);
  }

  listKeys(projectId: string, options?: RequestOptions & KeysQuery): Promise<Keys> {
    return this.request("GET", this.page(`/api/projects/${segment(projectId)}/keys`, options, validators.validateKeysQuery), validators.validateKeys, options);
  }

  createKey(projectId: string, input: KeyCreate, options?: RequestOptions): Promise<IssuedKey> {
    if (!validators.validateKeyCreate(input)) throw new MemoiaError("INVALID_INPUT", null, false);
    return this.request("POST", `/api/projects/${segment(projectId)}/keys`, validators.validateIssuedKey, options, input);
  }

  revokeKey(projectId: string, keyId: string, options?: RequestOptions): Promise<void> {
    return this.request("DELETE", `/api/projects/${segment(projectId)}/keys/${segment(keyId)}`, (value) => value === undefined, options);
  }

  /** Explicit credential replacement; existing clients immediately lose access. */
  rotateLegacyToken(projectId: string, options?: RequestOptions): Promise<LegacyToken> {
    return this.request("POST", `/api/projects/${segment(projectId)}/legacy-token/rotate`, validators.validateLegacyToken, options);
  }

  private userPath(userId: string): string {
    return `/api/users/${segment(userId)}`;
  }

  private page(path: string, options: object | undefined, validate: Validator): string {
    const query = Object.fromEntries(Object.entries(options ?? {}).filter(([key, value]) => !["deadline", "signal"].includes(key) && value !== undefined));
    if (!validate(query)) throw new MemoiaError("INVALID_INPUT", null, false);
    const encoded = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)])).toString();
    return encoded ? `${path}?${encoded}` : path;
  }

  private async request<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, validate: Validator, options: RequestOptions = {}, body?: unknown, successStatus?: number, readOnly = method === "GET"): Promise<T> {
    const limit = readOnly ? this.readTimeout : this.writeTimeout;
    const deadline = options.deadline ?? Date.now() + limit;
    if (!Number.isFinite(deadline)) throw new TypeError("deadline must be a finite Unix timestamp");
    // A per-request timeout does not cancel server execution. Never retry a
    // mutation after lost transport acknowledgement; its key is the recovery handle.
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || options.signal?.aborted) throw new MemoiaError("BUDGET_EXHAUSTED", null, false);
      const timeoutMs = Math.floor(Math.min(limit, remaining));
      if (timeoutMs <= 0) throw new MemoiaError("BUDGET_EXHAUSTED", null, false);
      const controller = new AbortController();
      const cancel = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener("abort", cancel, { once: true });
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let error: MemoiaError;
      try {
        // Runtime fetch requires its global receiver, not a MemoiaClient instance.
        // A standalone call also preserves explicitly bound custom transports.
        const transport = this.transport;
        const response = await transport(`${this.origin}${path}`, {
          method, redirect: "manual", cache: "no-store", signal: controller.signal,
          headers: { Authorization: `Bearer ${this.apiKey}`, Accept: "application/json", "X-Memoia-Deadline-Ms": String(timeoutMs), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        // Never follow a redirect with project credentials. A mutation may
        // already have executed before its redirect response, so query its key.
        if (response.status >= 300 && response.status < 400) {
          throw new MemoiaError("REDIRECT_REJECTED", response.status, false, readOnly ? "rejected" : "unknown");
        }
        if (response.status === 204) {
          if (!validate(undefined)) throw new MemoiaError("INVALID_RESPONSE", response.status, false, readOnly ? "rejected" : "unknown");
          return undefined as T;
        }
        let payload: unknown;
        try { payload = await response.json(); } catch {
          throw new MemoiaError("INVALID_RESPONSE", response.status, false, readOnly ? "rejected" : "unknown");
        }
        if (response.ok) {
          if (successStatus !== undefined && response.status !== successStatus) throw new MemoiaError("INVALID_RESPONSE", response.status, false, readOnly ? "rejected" : "unknown");
          if (!validate(payload)) throw new MemoiaError("INVALID_RESPONSE", response.status, false, readOnly ? "rejected" : "unknown");
          return payload as T;
        }
        // SDK 只自动重试读取；写入恢复由业务 owner 查询原回执后显式决定。
        // 服务端 retryable 表示故障可恢复，不能证明通用 5xx 未提交。
        const detail = this.errorDetail(payload);
        const unknownWriteFailure = !readOnly && response.status >= 500;
        const recoverableConflict = response.status === 409 && ["write_conflict", "lease_lost"].includes(detail.code);
        const retryable = detail.retryable && (recoverableConflict || [429, 500, 502, 503, 504].includes(response.status));
        const expiredAppendOperationIds = response.status === 409 && detail.code === "expired_append_inputs" && validators.validateFactFlushConflict(payload)
          ? (payload as components["schemas"]["ExpiredAppendInputsError"]).detail.append_operation_ids
          : undefined;
        error = new MemoiaError(detail.code, response.status, retryable, unknownWriteFailure ? "unknown" : "rejected", expiredAppendOperationIds);
      } catch (cause) {
        error = cause instanceof MemoiaError ? cause : new MemoiaError("TRANSPORT_ERROR", null, readOnly, readOnly ? "rejected" : "unknown");
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", cancel);
      }
      if (!readOnly || !error.retryable || options.signal?.aborted || attempt + 1 === this.attempts) throw error;
      const delay = Math.min(250 * 2 ** attempt, 1_000);
      if (deadline - Date.now() <= delay) throw error;
      await this.backoff(delay, options.signal);
    }
    throw new MemoiaError("BUDGET_EXHAUSTED", null, false);
  }

  private errorDetail(payload: unknown): { code: string; retryable: boolean } {
    if (typeof payload !== "object" || payload === null || !("detail" in payload)) return { code: "HTTP_ERROR", retryable: false };
    const detail = payload.detail;
    if (typeof detail !== "object" || detail === null) return { code: "HTTP_ERROR", retryable: false };
    const code = "code" in detail && typeof detail.code === "string" && /^[A-Za-z0-9_]{1,80}$/.test(detail.code) ? detail.code : "HTTP_ERROR";
    return { code, retryable: "retryable" in detail && detail.retryable === true };
  }

  private async backoff(delay: number, signal?: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const cancel = () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); reject(new MemoiaError("CANCELLED", null, false)); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", cancel); resolve(); }, delay);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
    });
  }
}
