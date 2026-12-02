import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MemoiaClient, MemoiaError } from "@jianify/memoia";
import { z } from "zod";

/** The operator fixes the user and project credential; tool arguments cannot change ownership. */
export function createMemoryServer(client: MemoiaClient, userId: string) {
  const server = new McpServer({ name: "memoia", version: "0.12.0" });
  const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });
  const failure = (error: unknown, context: object = {}) => ({
    ...result({ ...context, error: error instanceof MemoiaError ? error.code : "memory_request_failed", ...(error instanceof MemoiaError ? { outcome: error.outcome } : {}) }),
    isError: true,
  });
  async function ensureUser() {
    try { await client.getUser(userId); }
    catch (error) {
      if (!(error instanceof MemoiaError) || error.status !== 404) throw error;
      await client.createUser({ id: userId });
    }
  }
  server.registerTool("save_memory", {
    description: "Queue Fact extraction from user-provided information. Read the original receipt to confirm the Blob result.",
    inputSchema: { text: z.string().min(1), idempotency_key: z.string().min(1).max(200), occurred_at: z.iso.datetime({ offset: true }), source_id: z.string().min(1).max(200).default("mcp") },
  }, async ({ text, idempotency_key, occurred_at, source_id }) => {
    let context: { idempotency_key: string; phase: string; append_operation_id?: string; blob_id?: string } = { idempotency_key, phase: "user" };
    try {
      await ensureUser();
      context.phase = "append";
      const operation = await client.importBlob(userId, {
        idempotency_key, source_id,
        messages: [{ message_id: idempotency_key, role: "user", content: text, occurred_at }],
      });
      context = { ...context, append_operation_id: operation.operation_id, ...(operation.blob_id ? { blob_id: operation.blob_id } : {}) };
      if (operation.status === "completed" || operation.status === "failed" || !operation.blob_id)
        return result({ ...operation, ...context });
      context.phase = "flush";
      const flush = await client.flushBlob(userId, operation.blob_id, {
        idempotency_key: `mcp-flush:${idempotency_key}`,
        append_operation_ids: [operation.operation_id],
      });
      return result({ ...flush, ...context, flush_operation_id: flush.operation_id });
    } catch (error) { return failure(error, context); }
  });
  server.registerTool("resume_save_memory", {
    description: "Resume the original saved append using its idempotency key. Does not create an append.",
    inputSchema: { idempotency_key: z.string().min(1).max(200) },
  }, async ({ idempotency_key }) => {
    let context: { idempotency_key: string; phase: string; append_operation_id?: string; blob_id?: string; flush_operation_id?: string } = { idempotency_key, phase: "append_lookup" };
    try {
      const append = await client.getOperationByKey(userId, idempotency_key);
      if (append.kind !== "append" || !append.blob_id)
        return failure(new MemoiaError("invalid_operation", 404, false), context);
      context = { ...context, phase: "flush", append_operation_id: append.operation_id, blob_id: append.blob_id };
      let flush = await client.flushBlob(userId, append.blob_id, {
        idempotency_key: `mcp-flush:${idempotency_key}`,
        append_operation_ids: [append.operation_id],
      });
      context.flush_operation_id = flush.operation_id;
      if (flush.status === "failed" && flush.error?.retryable) {
        context.phase = "flush_retry";
        flush = await client.retryOperation(userId, flush.operation_id);
      }
      return result({ ...flush, ...context });
    } catch (error) { return failure(error, context); }
  });
  server.registerTool("get_import_result", {
    description: "Read a Fact import or flush receipt by exact operation ID or exact idempotency key for the configured user.",
    inputSchema: { operation_id: z.uuid().optional(), idempotency_key: z.string().min(1).max(255).optional() },
  }, async ({ operation_id, idempotency_key }) => {
    try {
      if (!!operation_id === !!idempotency_key) return failure(new MemoiaError("invalid_input", 422, false));
      const operation = operation_id ? await client.getOperation(userId, operation_id) : await client.getOperationByKey(userId, idempotency_key!);
      if (operation.kind !== "append" && operation.kind !== "import" && operation.kind !== "fact_flush")
        return failure(new MemoiaError("invalid_operation", 404, false));
      return result(operation);
    } catch (error) { return failure(error); }
  });
  server.registerTool("get_user_profiles", {
    description: "Read the configured user's current profiles and maintenance status.", inputSchema: {},
  }, async () => {
    try { await ensureUser(); return result(await client.getProfiles(userId)); }
    catch (error) { return failure(error); }
  });
  server.registerTool("search_memories", {
    description: "Retrieve supported Facts, Events and Profiles for the configured user.",
    inputSchema: { query: z.string().min(1), max_length: z.number().int().min(1).max(8192).default(8192) },
  }, async ({ query, max_length }) => {
    try { await ensureUser(); return result(await client.search(userId, query, 10, { max_token_size: max_length })); }
    catch (error) { return failure(error); }
  });
  return server;
}
