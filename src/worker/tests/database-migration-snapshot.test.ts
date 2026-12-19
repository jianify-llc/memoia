import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";

const run = promisify(execFile);
test(
  "snapshot restores only memoia and leaves other schemas intact",
  {
    skip:
      !process.env.MEMOIA_TEST_ADMIN_DATABASE_URL ||
      !process.env.MEMOIA_TEST_PG_TOOLS,
    timeout: 30000,
  },
  async () => {
    const admin = new pg.Client({
      connectionString: process.env.MEMOIA_TEST_ADMIN_DATABASE_URL,
    });
    const suffix = randomUUID().replaceAll("-", ""),
      names = [`snapshot_src_${suffix}`, `snapshot_dst_${suffix}`];
    const urls = names.map((name) => {
      const url = new URL(process.env.MEMOIA_TEST_ADMIN_DATABASE_URL!);
      url.pathname = `/${name}`;
      return url.toString();
    });
    const dir = await mkdtemp(join(tmpdir(), "memoia-snapshot-")),
      file = join(dir, "archive.dump");
    const cli = (script: string, ...args: string[]) =>
      run(
        process.execPath,
        ["--import", "tsx", `scripts/${script}.ts`, ...args],
        {
          env: {
            ...process.env,
            MEMOIA_TRACE_SAME_OWNER: "1",
            MEMOIA_TRACE_RUNTIME_ROLE: undefined,
            PATH: `${process.env.MEMOIA_TEST_PG_TOOLS}:${process.env.PATH}`,
          },
        },
      );
    await admin.connect();
    try {
      for (const name of names) await admin.query(`CREATE DATABASE "${name}"`);
      for (const url of urls) {
        const db = new pg.Client({ connectionString: url });
        await db.connect();
        try {
          await db.query(
            "CREATE SCHEMA extensions; CREATE EXTENSION vector WITH SCHEMA extensions; CREATE SCHEMA luvel; CREATE TABLE luvel.sentinel(value text); INSERT INTO luvel.sentinel VALUES ('untouched')",
          );
        } finally {
          await db.end();
        }
      }
      await cli("migrate", "init", "--target", urls[0]);
      await cli("migrate", "bootstrap", "--target", urls[0]);
      const foreign = join(dir, "foreign.dump");
      await run(
        "pg_dump",
        [
          "--format=custom",
          "--schema=luvel",
          "--file",
          foreign,
          "--dbname",
          urls[0],
        ],
        {
          env: {
            ...process.env,
            PATH: `${process.env.MEMOIA_TEST_PG_TOOLS}:${process.env.PATH}`,
          },
        },
      );
      await assert.rejects(
        cli("snapshot", "restore", "--target", urls[1], "--file", foreign),
        /unsupported or non-memoia/,
      );
      await cli("snapshot", "export", "--source", urls[0], "--file", file);
      await cli("snapshot", "restore", "--target", urls[1], "--file", file);
      await cli("migrate", "upgrade", "--target", urls[1]);
      const target = new pg.Client({ connectionString: urls[1] });
      await target.connect();
      try {
        assert.equal(
          (await target.query("SELECT value FROM luvel.sentinel")).rows[0]
            .value,
          "untouched",
        );
        assert.equal(
          (await target.query("SELECT project_id FROM memoia.projects")).rows[0]
            .project_id,
          "__root__",
        );
        const traceTable = await target.query(
          "SELECT relrowsecurity FROM pg_class WHERE oid = 'memoia.task_trace_sources'::regclass",
        );
        assert.equal(traceTable.rows[0].relrowsecurity, true);
      } finally {
        await target.end();
      }
      await assert.rejects(
        cli("snapshot", "restore", "--target", urls[1], "--file", file),
      );
      await assert.rejects(
        cli("snapshot", "export", "--source", urls[0], "--file", file),
      );
    } finally {
      for (const name of names)
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("snapshot preserves trace data and applies only the destination runtime's policies", {
  skip: !process.env.MEMOIA_TEST_ADMIN_DATABASE_URL || !process.env.MEMOIA_TEST_PG_TOOLS,
  timeout: 30000,
}, async () => {
  const url = new URL(process.env.MEMOIA_TEST_ADMIN_DATABASE_URL!);
  const admin = new pg.Client({ connectionString: url.toString() });
  const suffix = randomUUID().replaceAll("-", "");
  const sourceRole = `snapshot_old_${suffix}`, targetRole = `snapshot_new_${suffix}`;
  const names = [`transfer_src_${suffix}`, `transfer_dst_${suffix}`];
  const [source, target] = names.map((name) => new URL(`/${name}`, url).toString());
  const dir = await mkdtemp(join(tmpdir(), "memoia-roles-"));
  const archive = join(dir, "source.dump");
  const env = {
    ...process.env,
    PATH: `${process.env.MEMOIA_TEST_PG_TOOLS}:${process.env.PATH}`,
    MEMOIA_TRACE_SAME_OWNER: undefined,
  };
  const cli = (role: string, script: string, ...args: string[]) =>
    run(process.execPath, ["--import", "tsx", `scripts/${script}.ts`, ...args],
      { env: { ...env, MEMOIA_TRACE_RUNTIME_ROLE: role } });
  const taskId = randomUUID();
  const writer = new pg.Client({ connectionString: source });
  const reader = new pg.Client({ connectionString: target });
  await admin.connect();
  try {
    for (const role of [sourceRole, targetRole]) await admin.query(`CREATE ROLE "${role}" LOGIN`);
    for (const name of names) await admin.query(`CREATE DATABASE "${name}"`);
    for (const client of [writer, reader]) {
      await client.connect();
      await client.query("CREATE SCHEMA extensions; CREATE EXTENSION vector WITH SCHEMA extensions");
    }
    await cli(sourceRole, "migrate", "init", "--target", source);
    await cli(sourceRole, "migrate", "bootstrap", "--target", source);
    const user = randomUUID();
    await writer.query("INSERT INTO memoia.users(id,project_id) VALUES($1,'__root__')", [user]);
    await writer.query(`INSERT INTO memoia.memory_operations(id,user_id,project_id,idempotency_key,kind,request_hash,request,status)
      VALUES($1,$2,'__root__','snapshot','flush',repeat('a',64),'{}','processing')`, [taskId, user]);
    const addTrace = `INSERT INTO memoia.task_trace_sources(task_id,source_ref,trace_id,parent_span_id,trace_flags)
      VALUES($1,$2,repeat('b',32),repeat('c',16),'01')`;
    await writer.query(addTrace, [taskId, "original"]);
    await cli(sourceRole, "snapshot", "export", "--source", source, "--file", archive);
    await reader.query(`CREATE SCHEMA memoia; GRANT USAGE ON SCHEMA memoia TO "${targetRole}"`);
    const unexpected = join(dir, "unexpected.dump");
    await writer.query("CREATE POLICY unrelated_policy ON memoia.task_trace_sources FOR SELECT USING (false)");
    await cli(sourceRole, "snapshot", "export", "--source", source, "--file", unexpected);
    await assert.rejects(cli(targetRole, "snapshot", "restore", "--target", target, "--file", unexpected),
      /unsupported or non-memoia/);
    await cli(targetRole, "snapshot", "restore", "--target", target, "--file", archive);
    const policies = () => reader.query("SELECT policyname, roles::text FROM pg_policies WHERE schemaname='memoia' AND tablename='task_trace_sources'");
    assert.equal((await policies()).rowCount, 0);
    await assert.rejects(cli(targetRole, "migrate", "upgrade", "--target", target), /policies differ/);
    await assert.rejects(cli(`absent_${suffix}`, "migrate", "upgrade", "--target", target, "--restore-trace-access"),
      /runtime role is missing/);
    assert.equal((await policies()).rowCount, 0);
    await cli(targetRole, "migrate", "upgrade", "--target", target, "--restore-trace-access");
    await assert.rejects(cli(sourceRole, "migrate", "upgrade", "--target", target, "--restore-trace-access"),
      /policies already exist/);
    await cli(targetRole, "migrate", "upgrade", "--target", target);
    const restored = (await policies()).rows;
    assert.equal(restored.length, 3);
    assert.ok(restored.every((policy) => policy.roles === `{${targetRole}}`));
    assert.equal((await reader.query("SELECT has_table_privilege($1,'memoia.task_trace_sources','SELECT') AS allowed", [sourceRole])).rows[0].allowed, false);
    await reader.query(`SET ROLE "${targetRole}"`);
    assert.deepEqual((await reader.query("SELECT task_id,source_ref FROM memoia.task_trace_sources")).rows,
      [{ task_id: taskId, source_ref: "original" }]);
    await reader.query(addTrace, [taskId, "new"]);
    assert.equal((await reader.query("DELETE FROM memoia.task_trace_sources WHERE source_ref='new'")).rowCount, 1);
    await assert.rejects(reader.query("UPDATE memoia.task_trace_sources SET source_ref='changed'"), { code: "42501" });
  } finally {
    await Promise.all([writer.end(), reader.end()]);
    for (const name of names) await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    for (const role of [sourceRole, targetRole]) await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
});
