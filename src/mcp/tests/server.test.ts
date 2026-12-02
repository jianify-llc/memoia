import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemoiaClient, MemoiaError } from "@jianify/memoia";
import { createMemoryServer } from "../src/server.js";

const user = "10000000-0000-4000-8000-000000000001";
async function connect(api: object) {
  const server = createMemoryServer(api as MemoiaClient, user);
  const client = new Client({ name: "local-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a); await client.connect(b);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
test("MCP advertises source import and memory tools for the fixed target user", async () => {
  const seen: unknown[] = [];
  const api = {
    async getUser(id: string) { assert.equal(id, user); return { id }; },
    async importBlob(id: string, input: unknown) { seen.push({ id, input }); return { operation_id: "receipt", status: "completed", result: { fact_ids: ["fact"] } }; },
    async getProfiles(id: string) { assert.equal(id, user); return { profiles: [] }; },
    async search(id: string, query: string, count: number, options: unknown) { seen.push({ id, query, count, options }); return { facts: [], events: [], profiles: [] }; },
  };
  const session = await connect(api);
  try {
    assert.deepEqual((await session.client.listTools()).tools.map(t => t.name).sort(), ["get_import_result", "get_user_profiles", "resume_save_memory", "save_memory", "search_memories"]);
    const args = { text: "I like tea.", idempotency_key: "same-operation", occurred_at: "2026-11-01T10:00:00Z" };
    await session.client.callTool({ name: "save_memory", arguments: args });
    await session.client.callTool({ name: "save_memory", arguments: args });
    assert.deepEqual(seen[0], seen[1], "a deliberate replay preserves the business input and timestamp");
    assert.equal((seen[0] as any).id, user);
    await session.client.callTool({ name: "search_memories", arguments: { query: "tea" } });
    assert.deepEqual(seen[2], { id: user, query: "tea", count: 10, options: { max_token_size: 8192 } });
    assert.equal((await session.client.callTool({ name: "get_user_profiles", arguments: {} })).isError, undefined);
  } finally { await session.close(); }
});
test("MCP seals a staged Blob and reads the original flush receipt", async () => {
  const blobId = "55555555-5555-4555-8555-555555555555";
  const flushId = "44444444-4444-4444-8444-444444444444";
  const receipt = { operation_id: flushId, kind: "fact_flush", status: "processing" };
  const session = await connect({
    async getUser() { return { id: user }; },
    async importBlob() { return { status: "staged", blob_id: blobId, operation_id: blobId }; },
    async flushBlob(id: string, source: string, input: unknown) {
      assert.deepEqual([id, source, input], [user, blobId, { idempotency_key: "mcp-flush:fixed", append_operation_ids: [blobId] }]);
      return receipt;
    },
    async getOperation(id: string, operationId: string) {
      assert.deepEqual([id, operationId], [user, flushId]);
      return receipt;
    },
  });
  try {
    const started = await session.client.callTool({ name: "save_memory", arguments: { text: "Tea", idempotency_key: "fixed", occurred_at: "2026-11-01T10:00:00Z" } });
    assert.match(JSON.stringify(started), /processing/);
    const observed = await session.client.callTool({ name: "get_import_result", arguments: { operation_id: flushId } });
    assert.match(JSON.stringify(observed), /processing/);
  } finally { await session.close(); }
});

test("MCP recovers a lost append and busy flush using the original receipts", async () => {
  const appendId = "33333333-3333-4333-8333-333333333333";
  const blobId = "55555555-5555-4555-8555-555555555555";
  const flushId = "44444444-4444-4444-8444-444444444444";
  const append = { operation_id: appendId, kind: "append", status: "staged", blob_id: blobId };
  const flush = { operation_id: flushId, kind: "fact_flush", status: "processing", blob_id: blobId };
  let flushCalls = 0;
  const session = await connect({
    async getUser() { return { id: user }; },
    async importBlob() { throw new MemoiaError("RESPONSE_LOST", null, false, "unknown"); },
    async getOperationByKey(id: string, key: string) {
      assert.equal(id, user);
      if (key === "fixed") return append;
      assert.equal(key, "mcp-flush:fixed"); return flush;
    },
    async flushBlob(id: string, blob: string, input: unknown) {
      assert.deepEqual([id, blob, input], [user, blobId, { idempotency_key: "mcp-flush:fixed", append_operation_ids: [appendId] }]);
      if (++flushCalls === 1) throw new MemoiaError("busy", 409, true);
      if (flushCalls === 2) throw new MemoiaError("RESPONSE_LOST", null, false, "unknown");
      return flush;
    },
  });
  try {
    const first = await session.client.callTool({ name: "save_memory", arguments: { text: "private", idempotency_key: "fixed", occurred_at: "2026-11-01T10:00:00Z" } });
    assert.equal(first.isError, true); assert.match(JSON.stringify(first), /append/);
    const found = await session.client.callTool({ name: "get_import_result", arguments: { idempotency_key: "fixed" } });
    assert.match(JSON.stringify(found), new RegExp(appendId));
    const busy = await session.client.callTool({ name: "resume_save_memory", arguments: { idempotency_key: "fixed" } });
    assert.equal(busy.isError, true); assert.match(JSON.stringify(busy), new RegExp(blobId));
    const lost = await session.client.callTool({ name: "resume_save_memory", arguments: { idempotency_key: "fixed" } });
    assert.equal(lost.isError, true); assert.match(JSON.stringify(lost), /unknown/);
    const observed = await session.client.callTool({ name: "get_import_result", arguments: { idempotency_key: "mcp-flush:fixed" } });
    assert.match(JSON.stringify(observed), new RegExp(flushId));
    const resumed = await session.client.callTool({ name: "resume_save_memory", arguments: { idempotency_key: "fixed" } });
    assert.match(JSON.stringify(resumed), new RegExp(flushId));
    assert.equal(flushCalls, 3);
  } finally { await session.close(); }
});

test("MCP explicitly retries only a confirmed retryable original flush", async () => {
  const appendId = "33333333-3333-4333-8333-333333333333";
  const blobId = "55555555-5555-4555-8555-555555555555";
  const flushId = "44444444-4444-4444-8444-444444444444";
  let retries = 0;
  const session = await connect({
    async getOperationByKey() { return { operation_id: appendId, kind: "append", blob_id: blobId }; },
    async flushBlob() { return { operation_id: flushId, kind: "fact_flush", status: "failed", error: { retryable: true } }; },
    async retryOperation(id: string, operationId: string) {
      assert.deepEqual([id, operationId], [user, flushId]); retries++;
      return { operation_id: flushId, kind: "fact_flush", status: "processing" };
    },
  });
  try {
    const result = await session.client.callTool({ name: "resume_save_memory", arguments: { idempotency_key: "fixed" } });
    assert.match(JSON.stringify(result), /flush_retry/); assert.equal(retries, 1);
  } finally { await session.close(); }
});

test("MCP returns an uncertain write as an error without retry, flush or secret disclosure", async () => {
  let writes = 0;
  const session = await connect({
    async getUser() { return { id: user }; },
    async importBlob() { writes++; throw new MemoiaError("RESPONSE_LOST", null, false, "unknown"); },
    async flushUser() { throw new Error("must not start maintenance separately"); },
  });
  try {
    const result = await session.client.callTool({ name: "save_memory", arguments: { text: "private", idempotency_key: "fixed", occurred_at: "2026-11-01T10:00:00Z" } });
    assert.equal(result.isError, true); assert.equal(writes, 1);
    assert.match(JSON.stringify(result), /unknown/); assert.doesNotMatch(JSON.stringify(result), /private/);
  } finally { await session.close(); }
});
test("MCP rejects incomplete mutation identities before calling Memoia", async () => {
  let calls = 0;
  const session = await connect({ async getUser() { calls++; } });
  try {
    const result = await session.client.callTool({ name: "save_memory", arguments: { text: "tea" } });
    assert.equal(result.isError, true); assert.equal(calls, 0);
  } finally { await session.close(); }
});
