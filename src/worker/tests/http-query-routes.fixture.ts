import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp } from "../src/http.js";
import { MemoiaClient } from "../../../sdks/typescript/src/client.js";
import { serve } from "@hono/node-server";
import type { Runtime } from "../src/runtime.js";

const user = "12345678-1234-1234-1234-123456789abc";
const append = "abcdefab-cdef-abcd-efab-cdefabcdefab";

test("query identifiers reach the scoped handlers intact through Node HTTP", async () => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const token = "mka_123456781234123412341234567890ab_secret";
  const tokenHash = Array.from(new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(token),
  )), (n) => n.toString(16).padStart(2, "0")).join("");
  let scopes = ["read", "write"];
  type MockDb = {
    query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number }>;
    transaction<T>(fn: (tx: MockDb) => Promise<T>): Promise<T>;
    close(): Promise<void>;
  };
  const db: MockDb = {
    async query(sql: string, params: unknown[] = []) {
      queries.push({ sql, params });
      if (sql.includes("project_api_keys"))
        return { rows: [{ project_id: "alpha", scopes, token_hash: tokenHash }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    async transaction<T>(fn: (tx: MockDb) => Promise<T>): Promise<T> { return fn(db); },
    async close() {},
  };
  const env = {};
  const runtime = { env, db } as unknown as Runtime;
  const app = createApp(() => runtime);
  const server = serve({ fetch: (request) => app.fetch(request, env), port: 0, hostname: "127.0.0.1" });
  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}/api/users/${user}`;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const body = JSON.stringify({ idempotency_key: "flush-key", append_operation_ids: [append] });
    for (const value of [".", "..", "a ?#%+中"]) {
      queries.length = 0;
      const get = await fetch(`${base}/operations/by-key?${new URLSearchParams({ idempotency_key: value })}`, { headers });
      assert.equal(get.status, 404, JSON.stringify({ value, queries }));
      assert.equal((await get.json() as any).detail.code, "operation_not_found");
      const lookup = queries.find(({ sql }) => sql.includes("o.idempotency_key=$3"));
      assert.deepEqual(lookup?.params, [user, "alpha", value]);

      queries.length = 0;
      const post = await fetch(`${base}/blobs/flush?${new URLSearchParams({ blob_id: value })}`, { method: "POST", headers, body });
      assert.equal(post.status, 409);
      assert.equal((await post.json() as any).detail.code, "invalid_fact_flush");
      const staged = queries.find(({ sql }) => sql.includes("b.external_id=$3"));
      assert.deepEqual(staged?.params, [user, "alpha", value, [append]]);
    }
    const deletion = JSON.stringify({ idempotency_key: "delete-key", message_ids: ["1"] });
    for (const value of [".", "..", "normal:source"]) {
      const id = new URLSearchParams({ source_id: value });
      queries.length = 0;
      assert.equal((await fetch(`${base}/sources/detail/by-id?${id}&limit=7`, { headers })).status, 404);
      assert.deepEqual(queries.find(({ sql }) => sql.includes("SELECT source_id,legacy,created_at") && sql.includes("source_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      assert.equal((await fetch(`${base}/blobs/detail/by-id?${new URLSearchParams({ blob_id: value })}`, { headers })).status, 404);
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.external_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      await fetch(`${base}/sources/messages/by-id?${id}`, { method: "DELETE", headers, body: deletion });
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.source_id=$3 AND b.message_ids"))?.params, [user, "alpha", value, ["1"]]);
    }
    const sdk = new MemoiaClient({ baseUrl: `http://127.0.0.1:${address.port}`, apiKey: token, maxAttempts: 1 });
    for (const value of [".", "..", "normal:source"]) {
      queries.length = 0;
      await assert.rejects(sdk.getSource(user, value, undefined, { limit: 7 }));
      assert.deepEqual(queries.find(({ sql }) => sql.includes("SELECT source_id,legacy,created_at") && sql.includes("source_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      await assert.rejects(sdk.getBlob(user, value));
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.external_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      await assert.rejects(sdk.deleteMessages(user, value, { idempotency_key: "delete-key", message_ids: ["1"] }));
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.source_id=$3 AND b.message_ids"))?.params, [user, "alpha", value, ["1"]]);
    }
    for (const value of ["normal:source", "by-id"]) {
      const encoded = encodeURIComponent(value);
      queries.length = 0;
      assert.equal((await fetch(`${base}/sources/${encoded}`, { headers })).status, 404);
      assert.deepEqual(queries.find(({ sql }) => sql.includes("SELECT source_id,legacy,created_at") && sql.includes("source_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      assert.equal((await fetch(`${base}/blobs/${encoded}`, { headers })).status, 404);
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.external_id=$3"))?.params, [user, "alpha", value]);
      queries.length = 0;
      await fetch(`${base}/sources/${encoded}/messages`, { method: "DELETE", headers, body: deletion });
      assert.deepEqual(queries.find(({ sql }) => sql.includes("b.source_id=$3 AND b.message_ids"))?.params, [user, "alpha", value, ["1"]]);
    }
    queries.length = 0;
    const slashKey = "fact/flush";
    const lookup = await fetch(`${base}/operations/by-key?${new URLSearchParams({ idempotency_key: slashKey })}`, { headers });
    assert.equal(lookup.status, 404);
    assert.deepEqual(queries.find(({ sql }) => sql.includes("o.idempotency_key=$3"))?.params, [user, "alpha", slashKey]);

    queries.length = 0;
    const pathIdentifier = "existing:source";
    const encoded = encodeURIComponent(pathIdentifier);
    assert.equal((await fetch(`${base}/operations/by-key/${encoded}`, { headers })).status, 404);
    assert.deepEqual(queries.find(({ sql }) => sql.includes("o.idempotency_key=$3"))?.params, [user, "alpha", pathIdentifier]);
    assert.equal((await fetch(`${base}/blobs/${encoded}/flush`, { method: "POST", headers, body })).status, 409);
    assert.deepEqual(queries.find(({ sql }) => sql.includes("b.external_id=$3"))?.params, [user, "alpha", pathIdentifier, [append]]);

    for (const [path, init] of [
      ["/sources/detail/by-id", { headers }],
      ["/blobs/detail/by-id", { headers }],
      ["/sources/messages/by-id", { method: "DELETE", headers, body: deletion }],
      ["/operations/by-key", { headers }],
      ["/blobs/flush", { method: "POST", headers, body }],
    ] as const) {
      queries.length = 0;
      const invalid = await fetch(base + path, init);
      assert.equal(invalid.status, 422);
      assert.deepEqual(await invalid.json(), {
        detail: { code: "invalid_request", message: "Request validation failed", retryable: false },
      });
      assert.equal(queries.filter(({ sql }) => !sql.includes("project_api_keys")).length, 0);
      queries.length = 0;
      assert.equal((await fetch(base + path, { ...init, headers: {} })).status, 401);
      assert.equal(queries.length, 0);
    }
    scopes = ["read"];
    queries.length = 0;
    assert.equal((await fetch(`${base}/sources/messages/by-id?source_id=.`, { method: "DELETE", headers, body: deletion })).status, 403);
    assert.equal((await fetch(`${base}/blobs/flush?blob_id=.`, { method: "POST", headers, body })).status, 403);
    assert.equal(queries.filter(({ sql }) => !sql.includes("project_api_keys")).length, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
