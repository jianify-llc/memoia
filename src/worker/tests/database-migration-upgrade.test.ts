import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";

const run = promisify(execFile);
const journal = JSON.parse(readFileSync(new URL("../migrations/meta/_journal.json", import.meta.url), "utf8"));
const summary = (action: string, applied: number) =>
  `memoia migrate ${action} ok: applied=${applied}, total=${journal.entries.length}, latest=${journal.entries.at(-1).tag}\n`;
const cli = (action: string, url: string) =>
  run(
    process.execPath,
    ["--import", "tsx", "scripts/migrate.ts", action, "--target-env", "DATABASE_URL_POOLER"],
    { env: { ...process.env, MEMOIA_TRACE_SAME_OWNER: "1", DATABASE_URL_POOLER: url } },
  );

async function initializePrefix(db: pg.Client, count: number) {
  await db.query("BEGIN");
  for (const { tag, when } of journal.entries.slice(0, count)) {
    const sql = readFileSync(new URL(`../migrations/${tag}.sql`, import.meta.url), "utf8");
    await db.query(sql);
    await db.query(`CREATE TABLE IF NOT EXISTS memoia.__drizzle_migrations
      (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)`);
    await db.query("INSERT INTO memoia.__drizzle_migrations(hash,created_at) VALUES ($1,$2)", [
      createHash("sha256").update(sql).digest("hex"), when,
    ]);
  }
  await db.query("COMMIT");
}
test(
  "upgrade validates the Drizzle prefix and applies pending migrations atomically",
  { skip: !process.env.MEMOIA_TEST_ADMIN_DATABASE_URL, timeout: 30000 },
  async () => {
    const admin = new pg.Client({
      connectionString: process.env.MEMOIA_TEST_ADMIN_DATABASE_URL,
    });
    const suffix = randomUUID().replaceAll("-", ""),
      names = [`upgrade_${suffix}`, `upgrade_wrong_${suffix}`];
    const urls = names.map((name) => {
      const url = new URL(process.env.MEMOIA_TEST_ADMIN_DATABASE_URL!);
      url.pathname = `/${name}`;
      return url.toString();
    });
    await admin.connect();
    try {
      for (const name of names) await admin.query(`CREATE DATABASE "${name}"`);
      const db = new pg.Client({ connectionString: urls[0] });
      await db.connect();
      try {
        const projectId = "version-upgrade", userId = randomUUID();
        const profileId = randomUUID(), eventId = randomUUID();
        const inlineTaskId = randomUUID(), queueTaskId = randomUUID();
        await initializePrefix(db, 3);
        await db.query(
          "INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,'local','active')",
          [randomUUID(), projectId],
        );
        await db.query("INSERT INTO memoia.users(id,project_id) VALUES($1,$2)", [userId, projectId]);
        await db.query(
          "INSERT INTO memoia.user_profiles(id,user_id,project_id,content,revision) VALUES($1,$2,$3,'sample profile',17)",
          [profileId, userId, projectId],
        );
        await db.query(
          "INSERT INTO memoia.user_events(id,user_id,project_id,event_data,revision) VALUES($1,$2,$3,'{}',29)",
          [eventId, userId, projectId],
        );
        await db.query(
          `INSERT INTO memoia.memory_operations(id,user_id,project_id,idempotency_key,kind,request_hash,request,status)
           VALUES ($1,$3,$4,'old-inline','flush',repeat('a',64),'{}','processing'),
                  ($2,$3,$4,'new-queue','flush',repeat('b',64),'{}','processing')`,
          [inlineTaskId, queueTaskId, userId, projectId],
        );
        await db.query(
          `INSERT INTO memoia.queue_tasks(id,request_key,business_key,type,execution_mode,biz_params,retry_of_task_id,status,finished_at)
           VALUES ($1,'old-inline','old-inline','maintenance_flush','inline','{}',NULL,'succeeded',now()),
                  ($2,'new-queue','new-queue','maintenance_flush','queue','{}',$1,'pending',NULL)`,
          [inlineTaskId, queueTaskId],
        );
        await db.query(
          "INSERT INTO memoia.memory_sources (user_id,project_id,source_id) VALUES ($1,$2,'dialog')",
          [userId, projectId],
        );
        await db.query(
          `INSERT INTO memoia.memory_messages (user_id,project_id,source_id,message_id,content_hash,role,occurred_at)
           VALUES ($1,$2,'dialog','old-message',repeat('a',64),'user',now())`,
          [userId, projectId],
        );
        await db.query(
          `INSERT INTO memoia.memory_blobs (id,user_id,project_id,source_id,message_ids,status,fact_changes,fact_completed_at,flush_operation_id)
           VALUES(gen_random_uuid(),$1,$2,'dialog','["old-message"]','active','[{}]',now(),$3)`,
          [userId, projectId, inlineTaskId],
        );
        const before = (
          await db.query(
            "SELECT id,hash,created_at FROM memoia.__drizzle_migrations ORDER BY id",
          )
        ).rows;
        assert.equal(before.length, 3);
        await db.query(
          "UPDATE memoia.__drizzle_migrations SET hash='invalid' WHERE id=(SELECT min(id) FROM memoia.__drizzle_migrations)",
        );
        await assert.rejects(cli("upgrade", urls[0]), /known journal prefix/);
        await db.query(
          "UPDATE memoia.__drizzle_migrations SET hash=$1 WHERE id=$2",
          [before[0].hash, before[0].id],
        );
        await db.query(
          "UPDATE memoia.__drizzle_migrations SET created_at=created_at+1 WHERE id=$1",
          [before[0].id],
        );
        await assert.rejects(cli("upgrade", urls[0]), /known journal prefix/);
        await db.query(
          "UPDATE memoia.__drizzle_migrations SET created_at=$1 WHERE id=$2",
          [before[0].created_at, before[0].id],
        );
        await db.query(
          "ALTER TABLE memoia.queue_tasks RENAME COLUMN first_started_at TO unavailable_first_started_at",
        );
        await assert.rejects(cli("upgrade", urls[0]));
        assert.equal(
          (
            await db.query(
              "SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid='memoia.queue_tasks'::regclass AND conname='queue_task_terminal'",
            )
          ).rows[0].n,
          1,
        );
        assert.equal(
          (
            await db.query(
              "SELECT count(*)::int AS n FROM memoia.__drizzle_migrations",
            )
          ).rows[0].n,
          3,
        );
        await db.query(
          "ALTER TABLE memoia.queue_tasks RENAME COLUMN unavailable_first_started_at TO first_started_at",
        );
        assert.equal((await cli("upgrade", urls[0])).stdout, summary("upgrade", journal.entries.length - before.length));
        const after = (
          await db.query(
            "SELECT hash,created_at FROM memoia.__drizzle_migrations ORDER BY id",
          )
        ).rows;
        assert.equal(after.length, journal.entries.length);
        assert.deepEqual(
          (await db.query("SELECT id, retry_of_task_id FROM memoia.queue_tasks")).rows,
          [{ id: queueTaskId, retry_of_task_id: null }],
        );
        assert.deepEqual(
          (await db.query("SELECT id FROM memoia.memory_operations")).rows,
          [{ id: queueTaskId }],
        );
        assert.deepEqual(
          (await db.query("SELECT source_id, flush_operation_id, fact_completed_at, fact_changes FROM memoia.memory_blobs")).rows,
          [{ source_id: "dialog", flush_operation_id: null, fact_completed_at: null, fact_changes: [] }],
        );
        assert.deepEqual(
          (await db.query(`SELECT column_name, data_type, character_maximum_length FROM information_schema.columns
            WHERE table_schema='memoia' AND table_name='queue_tasks' AND column_name='execution_mode'`)).rows,
          [{ column_name: "execution_mode", data_type: "character varying", character_maximum_length: 16 }],
        );
        assert.equal((await db.query("SELECT to_regclass('memoia.usage_events') IS NOT NULL AS present")).rows[0].present, true);
        assert.equal((await db.query("SELECT version FROM memoia.user_profiles WHERE id=$1", [profileId])).rows[0].version, "17");
        assert.equal((await db.query("SELECT version FROM memoia.user_events WHERE id=$1", [eventId])).rows[0].version, "29");
        assert.match(
          (
            await db.query(
              "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid='memoia.queue_tasks'::regclass AND conname='queue_task_terminal'",
            )
          ).rows[0].def,
          /first_started_at/,
        );
        assert.equal((await cli("upgrade", urls[0])).stdout, summary("upgrade", 0));
        assert.deepEqual(
          (
            await db.query(
              "SELECT hash,created_at FROM memoia.__drizzle_migrations ORDER BY id",
            )
          ).rows,
          after,
        );
      } finally {
        await db.end();
      }
      const wrong = new pg.Client({ connectionString: urls[1] });
      await wrong.connect();
      try {
        await wrong.query(
          "CREATE SCHEMA wrong; CREATE TABLE wrong.__drizzle_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint)",
        );
      } finally {
        await wrong.end();
      }
      await assert.rejects(
        cli("upgrade", urls[1]),
        /Missing memoia migration ledger/,
      );
    } finally {
      for (const name of names)
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    }
  },
);

test(
  "0013 history upgrades with a dedicated Memoia role and keeps the remaining database checks",
  { skip: !process.env.MEMOIA_TEST_ADMIN_DATABASE_URL, timeout: 30_000 },
  async () => {
    const adminUrl = new URL(process.env.MEMOIA_TEST_ADMIN_DATABASE_URL!);
    const suffix = randomUUID().replaceAll("-", "");
    const database = `memoia_history_${suffix}`;
    const role = `memoia_migrator_${suffix}`;
    const password = randomUUID();
    const target = new URL(adminUrl);
    target.pathname = `/${database}`;
    const admin = new pg.Client({ connectionString: adminUrl.toString() });
    const provision = new pg.Client({ connectionString: target.toString() });
    target.username = role;
    target.password = password;
    const db = new pg.Client({ connectionString: target.toString() });
    await admin.connect();
    try {
      await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
      await admin.query(`CREATE DATABASE "${database}"`);
      await admin.query(`GRANT CREATE ON DATABASE "${database}" TO "${role}"`);
      await provision.connect();
      try {
        await provision.query(`CREATE SCHEMA extensions;
          CREATE EXTENSION vector WITH SCHEMA extensions;
          GRANT USAGE ON SCHEMA extensions TO "${role}"`);
      } finally {
        await provision.end();
      }
      await db.connect();
      try {
        // Apply the real historical SQL and its ledger, then populate the old schema.
        await initializePrefix(db, 14);
        await admin.query(`REVOKE CREATE ON DATABASE "${database}" FROM "${role}"`);
        const project = "history", otherProject = "other-project";
        const [user, otherUser, sealed, unfinished, fact, flush, foreignUserFlush, foreignProjectFlush] =
          Array.from({ length: 8 }, () => randomUUID());
        await db.query(
          `INSERT INTO memoia.projects(id,project_id,project_secret,status)
           VALUES(gen_random_uuid(),$1,'local','active'),(gen_random_uuid(),$2,'local','active')`,
          [project, otherProject],
        );
        await db.query("INSERT INTO memoia.users(id,project_id) VALUES($1,$2),($3,$2),($1,$4)",
          [user, project, otherUser, otherProject]);
        await db.query(`INSERT INTO memoia.usage_events(project_id,user_id,occurred_at,usage)
          VALUES($1,$2,now(),'{"input_tokens":7}'),($1,NULL,now(),'{"input_tokens":11}')`, [project, user]);
        const readUsage = async () => (await db.query(`SELECT id,user_id,project_id,usage FROM memoia.usage_events
          WHERE project_id=$1 ORDER BY id`, [project])).rows;
        const originalUsage = await readUsage();
        await db.query("INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'session')", [user, project]);
        await db.query(`INSERT INTO memoia.memory_messages(user_id,project_id,source_id,message_id,content_hash,role,occurred_at)
          VALUES($1,$2,'session','old-message',repeat('a',64),'user',now())`, [user, project]);
        await db.query(`INSERT INTO memoia.memory_blobs(id,user_id,project_id,source_id,message_ids,status,external_id)
          VALUES($1,$3,$4,'session','["old-message"]','active','session'),
                ($2,$3,$4,'session','["old-message"]','active',NULL)`, [sealed, unfinished, user, project]);
        await db.query(`INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,support_groups,occurred_at)
          VALUES($1,$2,$3,$4,'Saved Fact','[["old-message"]]',now())`, [fact, user, project, sealed]);
        const request = { blob_ids: [sealed], public_blob_ids: ["session"], legacy_changes: [{ kind: "added", fact_id: fact, version: 1 }] };
        await db.query(`INSERT INTO memoia.memory_operations(id,user_id,project_id,idempotency_key,kind,request_hash,request,status)
          VALUES($1,$4,$6,'old-flush','flush',repeat('a',64),$8,'processing'),
                ($2,$5,$6,'foreign-user','flush',repeat('b',64),'{}','processing'),
                ($3,$4,$7,'foreign-project','flush',repeat('c',64),'{}','processing')`,
          [flush, foreignUserFlush, foreignProjectFlush, user, otherUser, project, otherProject, request]);
        await db.query("UPDATE memoia.memory_blobs SET fact_completed_at=now(),flush_operation_id=$1 WHERE id=$2", [flush, sealed]);

        const retiredTables = ["alembic_version", "buffer_zones", "general_blobs", "user_statuses"];
        const retiredRelations = retiredTables.map((table) => `memoia.${table}`);
        const oldTables = () => db.query(`SELECT name FROM unnest($1::text[]) AS names(name)
          WHERE to_regclass(name) IS NOT NULL ORDER BY name`, [retiredRelations]);
        assert.deepEqual((await oldTables()).rows.map(({ name }) => name), retiredRelations);
        assert.equal((await db.query("SELECT count(*)::int AS n FROM memoia.alembic_version")).rows[0].n, 1);
        assert.deepEqual((await db.query(`SELECT conname FROM pg_constraint
          WHERE contype='f' AND (conrelid=ANY($1::regclass[]) OR confrelid=ANY($1::regclass[])) ORDER BY conname`,
          [retiredRelations])).rows.map(({ conname }) => conname), [
          "buffer_zones_blob_id_project_id_fkey", "buffer_zones_user_id_project_id_fkey",
          "general_blobs_user_id_project_id_fkey", "user_statuses_user_id_project_id_fkey",
        ]);
        const triggers = async () => (await db.query(`SELECT t.tgname, p.proname, p.proconfig FROM pg_trigger t
          JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname='memoia' AND NOT t.tgisinternal ORDER BY t.tgname`)).rows;
        const rls = async () => (await db.query(`SELECT relname, relrowsecurity, relforcerowsecurity
          FROM pg_class WHERE relnamespace='memoia'::regnamespace
            AND relname IN ('memory_blobs','memory_facts','memory_messages','memory_operations','users')
          ORDER BY relname`)).rows;
        assert.deepEqual(await triggers(), [{ tgname: "reject_forgotten_user", proname: "reject_forgotten_user", proconfig: null }]);
        const previousRls = await rls();
        assert.equal((await cli("upgrade", target.toString())).stdout, summary("upgrade", journal.entries.length - 14));
        assert.equal((await cli("upgrade", target.toString())).stdout, summary("upgrade", 0));
        assert.equal((await oldTables()).rowCount, 0);
        assert.deepEqual(await triggers(), [{ tgname: "reject_forgotten_user", proname: "reject_forgotten_user", proconfig: ["search_path=pg_catalog"] }]);
        assert.deepEqual(await rls(), previousRls);
        assert.deepEqual(await readUsage(), originalUsage);

        assert.deepEqual((await db.query("SELECT request FROM memoia.memory_operations WHERE id=$1", [flush])).rows[0].request, request);
        assert.equal((await db.query("SELECT support_groups FROM memoia.memory_facts WHERE id=$1", [fact])).rows[0].support_groups[0][0], "old-message");
        assert.equal((await db.query("SELECT flush_operation_id FROM memoia.memory_blobs WHERE id=$1", [sealed])).rows[0].flush_operation_id, flush);
        const assign = (operationId: string, blobId: string) => db.query(
          "UPDATE memoia.memory_blobs SET flush_operation_id=$1 WHERE id=$2", [operationId, blobId]);
        await assert.rejects(assign(flush, unfinished), { code: "23514", constraint: "ck_memory_blob_flush_completed" });
        for (const id of [foreignUserFlush, foreignProjectFlush, randomUUID()]) {
          await assert.rejects(assign(id, sealed), { code: "23503", constraint: "fk_memory_blob_flush" });
        }
        await db.query("UPDATE memoia.memory_blobs SET fact_completed_at=now() WHERE id=$1", [unfinished]);
        assert.equal((await assign(flush, unfinished)).rowCount, 1);
        await db.query("SET search_path = pg_catalog");
        await db.query("INSERT INTO memoia.memory_user_tombstones(user_id,project_id) VALUES($1,$2)", [user, project]);
        await db.query("DELETE FROM memoia.users WHERE id=$1 AND project_id=$2", [user, project]);
        assert.deepEqual(await readUsage(), originalUsage.map((row) => ({ ...row, user_id: null })));
        await assert.rejects(db.query("INSERT INTO memoia.users(id,project_id) VALUES($1,$2)", [user, project]),
          { code: "23514", constraint: "memoia_user_forgotten" });
        assert.equal((await db.query("SELECT 1 FROM memoia.users WHERE id=$1 AND project_id=$2", [user, otherProject])).rowCount, 1);
      } finally {
        await db.end();
      }
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      await admin.end();
    }
  },
);
