import type { QueryResultRow } from "pg";
import assert from "node:assert/strict";
import test from "node:test";
import { Database } from "../src/db";
import { createApp } from "../src/http";
import { createRuntime } from "../src/runtime";
import { writeUsageEvent } from "../src/usage";
import type { components } from "../../../sdks/typescript/src/generated/openapi";

type UsagePage = components["schemas"]["UsageEvents"];

const url = process.env.MEMOIA_TEST_DATABASE_URL;
test(
  "usage API preserves project pagination and costs after user deletion",
  { skip: !url },
  async () => {
    const db = new Database(url!);
    const project = crypto.randomUUID();
    const otherProject = crypto.randomUUID();
    const secret = "localonly";
    const userId = crypto.randomUUID();
    const otherUser = crypto.randomUUID();
    const headers = { Authorization: `Bearer sk-${project}-${secret}` };
    const app = createApp((env, signal) => createRuntime(env, signal, db));
    const base = "/api/project/usage/events";
    let usageReads = 0;
    const statement = db.query.bind(db);
    db.query = async <T extends QueryResultRow>(
      sql: string,
      values?: unknown[],
    ) => {
      if (sql.includes("FROM memoia.usage_events")) usageReads++;
      return statement<T>(sql, values);
    };
    const use = {
      kind: "fact_extraction" as const,
      provider: "openai" as const,
      model: "model-for-test",
      service_tier: "default",
      input_tokens: 17,
      output_tokens: 3,
    };
    try {
      await db.query(
        "INSERT INTO memoia.projects (project_id, project_secret, status, id) VALUES ($1,$2,'active',gen_random_uuid()),($3,$4,'active',gen_random_uuid())",
        [
          project,
          `sk-${project}-${secret}`,
          otherProject,
          `sk-${otherProject}-${secret}`,
        ],
      );
      await db.query(
        "INSERT INTO memoia.users (project_id,id) VALUES ($1,$2),($1,$3),($4,$2)",
        [project, userId, otherUser, otherProject],
      );
      const occurredAt = new Date("2026-11-15T23:59:55.000Z");
      let loseReceipt = true;
      await writeUsageEvent(
        {
          async query<T extends QueryResultRow>(
            sql: string,
            values?: unknown[],
          ) {
            const result = await db.query<T>(sql, values);
            if (loseReceipt) {
              loseReceipt = false;
              throw Object.assign(new Error("lost commit"), {
                code: "ECONNRESET",
              });
            }
            return result;
          },
        },
        { projectId: project, userId },
        occurredAt,
        use,
      );
      await writeUsageEvent(
        db,
        { projectId: project, userId },
        occurredAt,
        use,
      );
      await writeUsageEvent(
        db,
        { projectId: project, userId: otherUser },
        occurredAt,
        use,
      );
      await writeUsageEvent(
        db,
        { projectId: otherProject, userId },
        occurredAt,
        use,
      );
      await db.query(
        "UPDATE memoia.usage_events SET recorded_at=$1 WHERE project_id IN ($2,$3)",
        ["2026-11-16T00:00:00.000Z", project, otherProject],
      );
      await db.query(
        "UPDATE memoia.usage_events SET recorded_at=$1 WHERE project_id=$2",
        ["2026-11-11T00:00:00.000Z", otherProject],
      );
      await db.query(
        `INSERT INTO memoia.usage_events (project_id,user_id,recorded_at,occurred_at,usage)
         VALUES ($1,$2,$3,$3,$4)`,
        [project, otherUser, "2026-11-14T00:00:00.000Z", JSON.stringify(use)],
      );
      assert.equal(
        (
          await app.request(
            `${base}?date=2026-11-16`,
            {},
            { OPENAI_API_KEY: "fixture" },
          )
        ).status,
        401,
      );
      const get = async (query: string) => {
        usageReads = 0;
        const response = await app.request(
          `${base}?${query}`,
          { headers },
          { OPENAI_API_KEY: "fixture" },
        );
        assert.equal(usageReads, response.ok ? 1 : 0);
        return response;
      };
      assert.equal((await get("date=2026-11-31")).status, 422);
      const page1 = await get(`date=2026-11-16&user_id=${userId}&limit=1`);
      assert.equal(page1.status, 200, await page1.clone().text());
      const first = (await page1.json()) as UsagePage;
      assert.equal(first.project_id, project);
      assert.equal(first.first_recorded_date, "2026-11-16");
      assert.equal(first.events.length, 1);
      assert.equal(first.events[0].user_id, userId);
      assert.equal(first.events[0].occurred_at, occurredAt.toISOString());
      assert.equal(first.events[0].input_tokens, 17);
      assert.ok(first.next_cursor);
      const page2 = await get(
        `date=2026-11-16&user_id=${userId}&limit=1&cursor=${encodeURIComponent(first.next_cursor)}`,
      );
      const second = (await page2.json()) as UsagePage;
      assert.equal(second.events.length, 1);
      assert.notEqual(second.events[0].id, first.events[0].id);
      assert.equal(second.next_cursor, null);
      assert.equal(Object.hasOwn(second, "first_recorded_date"), false);
      const all = (await (await get("date=2026-11-16")).json()) as UsagePage;
      assert.equal(all.events.length, 3);
      assert.equal(all.first_recorded_date, "2026-11-14");
      const emptyDay = (await (
        await get(`date=2026-11-10&user_id=${userId}`)
      ).json()) as UsagePage;
      assert.deepEqual(emptyDay, {
        project_id: project,
        first_recorded_date: "2026-11-16",
        events: [],
        next_cursor: null,
      });
      const emptyUser = (await (
        await get(`date=2026-11-16&user_id=${crypto.randomUUID()}`)
      ).json()) as UsagePage;
      assert.equal(emptyUser.first_recorded_date, null);
      assert.deepEqual(emptyUser.events, []);

      const projectQuery = "date=2026-11-16&limit=1";
      const projectFirst = (await (await get(projectQuery)).json()) as UsagePage;
      assert.ok(projectFirst.next_cursor);
      await db.query(
        "DELETE FROM memoia.users WHERE project_id=$1 AND id=$2",
        [project, userId],
      );

      const anonymize = (event: UsagePage["events"][number]) =>
        event.user_id === userId ? { ...event, user_id: null } : event;
      assert.deepEqual(await (await get(projectQuery)).json(), {
        ...projectFirst,
        events: projectFirst.events.map(anonymize),
      });
      const remaining = (await (
        await get(
          `date=2026-11-16&cursor=${encodeURIComponent(projectFirst.next_cursor)}`,
        )
      ).json()) as UsagePage;
      assert.deepEqual(remaining.events, all.events.slice(1).map(anonymize));
      const forgottenUser = (await (
        await get(`date=2026-11-16&user_id=${userId}`)
      ).json()) as UsagePage;
      assert.deepEqual(forgottenUser, emptyUser);

      // A provider response may arrive after the user and their data are gone.
      const lateUse = { ...use, input_tokens: 29 };
      await writeUsageEvent(
        db,
        { projectId: project, userId },
        occurredAt,
        lateUse,
      );
      const positioned = await db.query(
        "UPDATE memoia.usage_events SET recorded_at=$1 WHERE project_id=$2 AND (usage->>'input_tokens')::int=$3",
        ["2026-11-16T00:00:01.000Z", project, lateUse.input_tokens],
      );
      assert.equal(positioned.rowCount, 1);
      const afterLateWrite = (await (
        await get("date=2026-11-16")
      ).json()) as UsagePage;
      assert.deepEqual(afterLateWrite.events.slice(0, 3), all.events.map(anonymize));
      const late = afterLateWrite.events[3];
      assert.ok(late);
      assert.deepEqual(late, {
        ...lateUse,
        id: late.id,
        user_id: null,
        occurred_at: occurredAt.toISOString(),
      });
      assert.ok(all.events.every((event) => event.id !== late.id));

      await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [project]);
      await writeUsageEvent(db, { projectId: project, userId }, occurredAt, use);
      assert.deepEqual(
        (await db.query(
          "SELECT project_id, user_id FROM memoia.usage_events WHERE project_id IN ($1,$2)",
          [project, otherProject],
        )).rows,
        [{ project_id: otherProject, user_id: userId }],
      );
    } finally {
      await db.query(
        "DELETE FROM memoia.projects WHERE project_id IN ($1,$2)",
        [project, otherProject],
      );
      await db.close();
    }
  },
);

test(
  "usage API preserves usage_tag before and after user deletion and omits it when absent",
  { skip: !url },
  async () => {
    const db = new Database(url!);
    const project = crypto.randomUUID();
    const secret = "localonly";
    const userId = crypto.randomUUID();
    const headers = { Authorization: `Bearer sk-${project}-${secret}` };
    const app = createApp((env, signal) => createRuntime(env, signal, db));
    const date = "2026-12-24";
    const recordedAt = `${date}T00:00:01.000Z`;
    const occurredAt = new Date(`${date}T00:00:00.000Z`);
    const baseUsage = {
      kind: "fact_extraction" as const,
      provider: "openai" as const,
      model: "model-for-test",
      service_tier: "default",
      input_tokens: 12,
      output_tokens: 4,
    };
    try {
      await db.query(
        "INSERT INTO memoia.projects (project_id, project_secret, status, id) VALUES ($1,$2,'active',gen_random_uuid())",
        [project, `sk-${project}-${secret}`],
      );
      await db.query(
        "INSERT INTO memoia.users (project_id, id) VALUES ($1,$2)",
        [project, userId],
      );
      const tagged = await writeUsageEvent(
        db,
        { projectId: project, userId },
        occurredAt,
        { ...baseUsage, usage_tag: "backfill" },
      );
      const untagged = await writeUsageEvent(
        db,
        { projectId: project, userId },
        occurredAt,
        baseUsage,
      );
      await db.query(
        "UPDATE memoia.usage_events SET recorded_at=$1 WHERE project_id=$2",
        [recordedAt, project],
      );

      const readPage = async () => {
        const res = await app.request(
          `/api/project/usage/events?date=${date}`,
          { headers },
          { OPENAI_API_KEY: "fixture" },
        );
        assert.equal(res.status, 200, await res.clone().text());
        return (await res.json()) as UsagePage;
      };

      const beforeDelete = await readPage();
      const taggedBefore = beforeDelete.events.find((e) => e.id === tagged.id);
      const untaggedBefore = beforeDelete.events.find((e) => e.id === untagged.id);
      assert.ok(taggedBefore);
      assert.ok(untaggedBefore);
      assert.equal(taggedBefore.user_id, userId);
      assert.equal(taggedBefore.usage_tag, "backfill");
      assert.equal(untaggedBefore.user_id, userId);
      assert.equal(Object.hasOwn(untaggedBefore, "usage_tag"), false);

      await db.query(
        "DELETE FROM memoia.users WHERE project_id=$1 AND id=$2",
        [project, userId],
      );

      const afterDelete = await readPage();
      const taggedAfter = afterDelete.events.find((e) => e.id === tagged.id);
      const untaggedAfter = afterDelete.events.find((e) => e.id === untagged.id);
      assert.ok(taggedAfter);
      assert.ok(untaggedAfter);
      assert.equal(taggedAfter.user_id, null);
      assert.equal(taggedAfter.usage_tag, "backfill");
      assert.equal(untaggedAfter.user_id, null);
      assert.equal(Object.hasOwn(untaggedAfter, "usage_tag"), false);
    } finally {
      await db.query("DELETE FROM memoia.projects WHERE project_id=$1", [project]);
      await db.close();
    }
  },
);
