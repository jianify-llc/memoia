import { test } from "node:test";
import assert from "node:assert/strict";
import { Database } from "../src/db";
import { maintenanceTasks } from "../src/maintenance-task";
import { MaintenanceContext, flush, type Claim } from "../src/maintenance";
import { addProfile, updateProfile } from "../src/management";
import { TaskLeaseLost } from "@jianify/legato";

test("maintenance rejects related changes before writing and accepts unrelated additions", async () => {
  const db = new Database(process.env.MEMOIA_TEST_DATABASE_URL!);
  try {
    for (const conflict of [
      "fact",
      "model",
      "model-during-publication",
      "topics",
      "profile-edit-during-publication",
      "event-delete",
      "derived-read-deleted",
      "foreign-publication",
      "deadline",
      "deadline-during-publication",
      "unrelated",
      "expired-heartbeat",
      "reclaimed",
      "reclaimed-during-publication",
    ] as const) {
      const projectId = `fence_${crypto.randomUUID()}`,
        userId = crypto.randomUUID();
      const scope = { projectId, userId },
        factId = crypto.randomUUID(),
        blobId = crypto.randomUUID();
      const runtime = {
        db,
        env: {
          OPENAI_API_KEY: "unused",
          OPENAI_BASE_URL: "https://provider.invalid/v1",
          MEMOIA_CONFIG: '{"enable_event_embedding":false}',
        },
        deadline: Date.now() + 60000,
      };
      const originalQuery = db.query;
      const originalTransaction = db.transaction;
      try {
        await db.transaction(async (tx) => {
          await tx.query(
            "INSERT INTO memoia.projects(id,project_id,project_secret,status) VALUES($1,$2,'local','active')",
            [crypto.randomUUID(), projectId],
          );
          await tx.query(
            "INSERT INTO memoia.users(id,project_id) VALUES($1,$2)",
            [userId, projectId],
          );
          await tx.query(
            "INSERT INTO memoia.memory_sources(user_id,project_id,source_id) VALUES($1,$2,'dialog')",
            [userId, projectId],
          );
          await tx.query(
            "INSERT INTO memoia.memory_messages(user_id,project_id,source_id,message_id,content_hash,role,occurred_at,processed) VALUES($1,$2,'dialog','m',repeat('a',64),'user',now(),true)",
            [userId, projectId],
          );
          await tx.query(
            "INSERT INTO memoia.memory_blobs(id,user_id,project_id,source_id,message_ids,status,fact_completed_at,fact_changes) VALUES($3,$1,$2,'dialog','[\"m\"]','active',now(),$4::jsonb)",
            [
              userId,
              projectId,
              blobId,
              JSON.stringify([{ kind: "added", fact_id: factId, version: 1 }]),
            ],
          );
          await tx.query(
            "INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,subject,reporter,certainty,support_groups,occurred_at,search_text) VALUES($3,$1,$2,$4,'Reads books','user','user','asserted','[[\"m\"]]',now(),'Reads books')",
            [userId, projectId, factId, blobId],
          );
        });
        const receipt = await flush(runtime, scope, "fixed");
        const task = await db.transaction((tx) =>
          maintenanceTasks.claimBackgroundStartInTx(tx, receipt.operation_id, {
            leaseMs: 180_000,
          }),
        );
        assert.ok(task?.leaseId);
        const owner = task.leaseId;
        const backgroundOwner = { leaseId: owner, runAttempt: task.runAttempts };
        const row = (
          await db.query("SELECT * FROM memoia.memory_operations WHERE id=$1", [
            receipt.operation_id,
          ])
        ).rows[0];
        const claim: Claim = {
          ...scope,
          id: row.id,
          owner,

          blobIds: [blobId],
          changes: [{ kind: "added", fact_id: factId, version: 1 }],
        };
        const ctx = new MaintenanceContext(
          runtime,
          claim,
          async () => {},
          undefined,
          undefined,
          undefined,
          backgroundOwner,
        );
        await ctx.prepare();
        await ctx.readChanges();
        const profile = await ctx.stage("profiles", [
          {
            action: "upsert",
            content: "Enjoys reading",
            topic: "interests_hobbies",
            sub_topic: "reading",
            fact_ids: [factId],
          },
        ]);
        const event = await ctx.stage("events", [
          {
            action: "upsert",
            content: "A reading experience",
            fact_ids: [factId],
          },
        ]);
        if (conflict === "profile-edit-during-publication") {
          const target = await addProfile(db, scope, {
            content: "Original",
            topic: "interests_hobbies",
            sub_topic: "reading_style",
          });
          await db.query(
            "UPDATE memoia.user_profiles SET attributes=attributes || $2::jsonb WHERE id=$1",
            [target.id, JSON.stringify({ memoia_v2: true, fact_ids: [factId], _impact_fact_ids: [factId] })],
          );
          await ctx.read("profiles", [target.id]);
          await ctx.stage("profiles", [{
            action: "upsert", id: target.id, content: "Stale profile proposal",
            topic: "interests_hobbies", sub_topic: "reading_style", fact_ids: [factId],
          }]);
          let edited = false;
          db.transaction = ((fn, options) => originalTransaction.call(db, (tx) => fn({
            query: (async (sql, values) => {
              if (!edited && sql.includes("INSERT INTO memoia.user_profiles")) {
                edited = true;
                await updateProfile(db, scope, target.id, {
                  content: "Manual edit", topic: "interests_hobbies", sub_topic: "reading_style",
                });
              }
              return tx.query(sql, values);
            }) as typeof tx.query,
          }), options)) as typeof db.transaction;
          await assert.rejects(ctx.commit(), { code: "maintenance_read_conflict" });
          assert.equal(edited, true);
          const { rows: profiles } = await db.query(
            "SELECT id,content,version FROM memoia.user_profiles WHERE user_id=$1 AND project_id=$2",
            [userId, projectId],
          );
          assert.equal(profiles.find((r) => r.id === target.id)?.content, "Manual edit");
          assert.equal(profiles.find((r) => r.id === target.id)?.version, "2");
          assert.equal(profiles.find((r) => r.id === profile.ids[0])?.content, "Enjoys reading");
          assert.equal((await db.query("SELECT version FROM memoia.user_events WHERE id=$1", [event.ids[0]])).rows[0].version, "1");
          const { rows: [history] } = await db.query(
            "SELECT profiles,added,removed FROM memoia.memory_profile_revisions WHERE operation_id=$1",
            [row.id],
          );
          assert.equal(history.profiles.find((entry: { id: string }) => entry.id === target.id)?.content, "Manual edit");
          assert.deepEqual(history.added.map((entry: { id: string }) => entry.id), profile.ids);
          assert.deepEqual(history.removed, []);
          assert.equal((await maintenanceTasks.readInTx(db, row.id))?.status, "running");

          const resumed = new MaintenanceContext(
            runtime,
            claim,
            async () => {},
            undefined,
            undefined,
            undefined,
            backgroundOwner,
          );
          await resumed.prepare();
          await resumed.readChanges();
          await resumed.read("profiles", profile.ids);
          await resumed.stage("profiles", [{
            action: "upsert", id: profile.ids[0], content: "Enjoys reading books",
            topic: "interests_hobbies", sub_topic: "reading", fact_ids: [factId],
          }]);
          await resumed.commit();
          const { rows: [updatedHistory] } = await db.query(
            "SELECT added,removed FROM memoia.memory_profile_revisions WHERE operation_id=$1",
            [row.id],
          );
          assert.deepEqual(updatedHistory.added.map((entry: { id: string; content: string }) =>
            [entry.id, entry.content]), [[profile.ids[0], "Enjoys reading books"]]);
          assert.deepEqual(updatedHistory.removed, []);
          assert.equal((await maintenanceTasks.readInTx(db, row.id))?.status, "succeeded");
          continue;
        }
        if (conflict === "derived-read-deleted") {
          const oldEvent = crypto.randomUUID();
          await db.query(
            "INSERT INTO memoia.user_events(id,user_id,project_id,event_data) VALUES($3,$1,$2,$4::jsonb)",
            [
              userId,
              projectId,
              oldEvent,
              JSON.stringify({
                event_tip: "Previously read background",
                fact_ids: [factId],
                _impact_fact_ids: [crypto.randomUUID()],
              }),
            ],
          );
          await ctx.read("events", [oldEvent]);
          assert.equal(
            (await ctx.stage("events", [{ action: "remove", id: oldEvent }]))
              .staged,
            true,
          );
          await db.query("DELETE FROM memoia.user_events WHERE id=$1", [
            oldEvent,
          ]);
        }
        if (conflict === "fact")
          await db.query(
            "UPDATE memoia.memory_facts SET revision=revision+1,content='Corrected reading statement' WHERE id=$1",
            [factId],
          );
        if (conflict === "model")
          await db.query(
            "UPDATE memoia.projects SET profile_config='llm_model: different-model' WHERE project_id=$1",
            [projectId],
          );
        if (conflict === "topics")
          await db.query(
            "UPDATE memoia.projects SET profile_config=$2 WHERE project_id=$1",
            [
              projectId,
              "overwrite_user_profiles:\n  - topic: other\n    description: other",
            ],
          );
        if (conflict === "event-delete")
          await db.query(
            "INSERT INTO memoia.memory_deleted_events(id,user_id,project_id) VALUES($3,$1,$2)",
            [userId, projectId, event.ids[0]],
          );
        if (conflict === "foreign-publication")
          await db.query(
            "INSERT INTO memoia.user_events(id,user_id,project_id,event_data) VALUES($3,$1,$2,$4::jsonb)",
            [userId, projectId, event.ids[0], JSON.stringify({
              content: "A reading experience",
              memoia_v2: true,
              fact_ids: [factId],
              _impact_fact_ids: [],
            })],
          );
        if (conflict === "unrelated")
          await db.query(
            "INSERT INTO memoia.memory_facts(id,user_id,project_id,blob_id,content,subject,reporter,certainty,support_groups,occurred_at,search_text) VALUES($3,$1,$2,$4,'Unrelated background','user','user','asserted','[[\"m\"]]',now(),'Unrelated background')",
            [userId, projectId, crypto.randomUUID(), blobId],
          );
        if (conflict === "deadline") runtime.deadline = Date.now() - 1;
        if (conflict === "expired-heartbeat" || conflict === "reclaimed")
          await db.query(
            "UPDATE memoia.queue_tasks SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
            [row.id],
          );
        if (conflict === "reclaimed")
          assert.ok(
            await maintenanceTasks.reclaimExpiredBackgroundInTx(
              db,
              row.id,
              backgroundOwner,
              { leaseMs: 180_000 },
            ),
          );
        if (conflict === "model-during-publication") {
          db.transaction = ((fn, options) => originalTransaction.call(db, (tx) => fn({
            query: (async (sql, values) => {
              if (sql.includes("INSERT INTO memoia.user_events"))
                await db.query(
                  "UPDATE memoia.projects SET profile_config='llm_model: changed-before-first-write' WHERE project_id=$1",
                  [projectId],
                );
              return tx.query(sql, values);
            }) as typeof tx.query,
          }), options)) as typeof db.transaction;
        }
        if (conflict === "deadline-during-publication") {
          db.transaction = ((fn, options) => originalTransaction.call(db, (tx) => fn({
            query: (async (sql, values) => {
              const result = await tx.query(sql, values);
              if (sql.includes("INSERT INTO memoia.user_events"))
                await tx.query("UPDATE memoia.queue_tasks SET started_at=clock_timestamp()-interval '15 minutes' WHERE id=$1", [row.id]);
              return result;
            }) as typeof tx.query,
          }), options)) as typeof db.transaction;
        }
        if (conflict === "reclaimed-during-publication") {
          let interrupted = false;
          db.transaction = ((fn, options) => originalTransaction.call(db, (tx) => fn({
            query: (async (sql, values) => {
              const result = await tx.query(sql, values);
              if (!interrupted && sql.includes("INSERT INTO memoia.user_events")) {
                assert.equal(result.rowCount, 1);
                interrupted = true;
                await db.query("UPDATE memoia.queue_tasks SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [row.id]);
                assert.ok(
                  await maintenanceTasks.reclaimExpiredBackgroundInTx(
                    db,
                    row.id,
                    backgroundOwner,
                    { leaseMs: 180_000 },
                  ),
                );
              }
              return result;
            }) as typeof tx.query,
          }), options)) as typeof db.transaction;
        }
        if (["unrelated", "deadline", "deadline-during-publication"].includes(conflict)) {
          await ctx.commit();
          assert.equal((await db.query("SELECT count(*)::int n FROM memoia.user_profiles WHERE id=$1", [profile.ids[0]])).rows[0].n, 1);
          assert.equal((await db.query("SELECT count(*)::int n FROM memoia.user_events WHERE id=$1", [event.ids[0]])).rows[0].n, 1);
          assert.equal(
            (
              await db.query(
                "SELECT status FROM memoia.queue_tasks WHERE id=$1",
                [row.id],
              )
            ).rows[0].status,
            "succeeded",
          );
        } else {
          await assert.rejects(
            ctx.commit(conflict === "foreign-publication" || conflict === "derived-read-deleted"),
            (error: any) =>
              ["expired-heartbeat", "reclaimed", "reclaimed-during-publication"].includes(conflict)
                ? error instanceof TaskLeaseLost
                : error.code === "maintenance_read_conflict" && error.retryable === true,
          );
          assert.equal(
            (
              await db.query(
                "SELECT status FROM memoia.queue_tasks WHERE id=$1",
                [row.id],
              )
            ).rows[0].status,
            "running",
          );
          assert.equal(
            (
              await db.query(
                "SELECT count(*)::int n FROM memoia.user_profiles WHERE id=$1",
                [profile.ids[0]],
              )
            ).rows[0].n,
            0,
          );
          assert.equal(
            (
              await db.query(
                "SELECT count(*)::int n FROM memoia.user_events WHERE id=$1",
                [event.ids[0]],
              )
            ).rows[0].n,
            conflict === "foreign-publication" ? 1 : 0,
          );
          assert.equal(
            (
              await db.query(
                "SELECT count(*)::int n FROM memoia.memory_profile_revisions WHERE operation_id=$1",
                [row.id],
              )
            ).rows[0].n,
            0,
          );
        }
      } finally {
        db.query = originalQuery;
        db.transaction = originalTransaction;
        await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [
          projectId,
        ]);
      }
    }
  } finally {
    await db.close();
  }
});
