-- Upgrade memoia.queue_tasks in place for Legato 0.1.1-mvp.19 Background execution.
-- Migration lock note: ALTER COLUMN lease_id TYPE text acquires ACCESS EXCLUSIVE on memoia.queue_tasks
-- and rewrites the table; existing rows keep execution_mode='queue' and UUID lease_id strings.
-- Old processes remain compatible with queue rows, but must not receive background/model_running rows.
ALTER TABLE "memoia"."queue_tasks"
  ADD COLUMN "execution_mode" varchar(16) NOT NULL DEFAULT 'queue';
--> statement-breakpoint
ALTER TABLE "memoia"."queue_tasks"
  ALTER COLUMN "lease_id" TYPE text USING "lease_id"::text;
--> statement-breakpoint
ALTER TABLE "memoia"."queue_tasks"
  DROP CONSTRAINT IF EXISTS "queue_task_status",
  DROP CONSTRAINT IF EXISTS "queue_task_execution_mode",
  DROP CONSTRAINT IF EXISTS "queue_task_mode_status",
  DROP CONSTRAINT IF EXISTS "queue_task_lease_pair",
  DROP CONSTRAINT IF EXISTS "queue_task_lease_state",
  DROP CONSTRAINT IF EXISTS "queue_task_lease_nonempty";
--> statement-breakpoint
ALTER TABLE "memoia"."queue_tasks"
  ADD CONSTRAINT "queue_task_status"
    CHECK ("memoia"."queue_tasks"."status" IN ('pending','queued','running','model_running','succeeded','retry_wait','failed','manual')),
  ADD CONSTRAINT "queue_task_execution_mode"
    CHECK ("memoia"."queue_tasks"."execution_mode" IN ('queue','background')),
  ADD CONSTRAINT "queue_task_mode_status"
    CHECK (("memoia"."queue_tasks"."execution_mode"='background' OR "memoia"."queue_tasks"."status"<>'model_running') AND ("memoia"."queue_tasks"."execution_mode"='queue' OR "memoia"."queue_tasks"."status"<>'queued')),
  ADD CONSTRAINT "queue_task_lease_pair"
    CHECK ((("memoia"."queue_tasks"."status"='running' AND "memoia"."queue_tasks"."lease_id" IS NOT NULL AND "memoia"."queue_tasks"."lease_expires_at" IS NOT NULL)
        OR ("memoia"."queue_tasks"."status"='model_running' AND "memoia"."queue_tasks"."lease_id" IS NOT NULL AND "memoia"."queue_tasks"."lease_expires_at" IS NULL)
        OR ("memoia"."queue_tasks"."status" NOT IN ('running','model_running') AND "memoia"."queue_tasks"."lease_id" IS NULL AND "memoia"."queue_tasks"."lease_expires_at" IS NULL))),
  ADD CONSTRAINT "queue_task_lease_state"
    CHECK ("memoia"."queue_tasks"."lease_id" IS NULL OR "memoia"."queue_tasks"."status" IN ('running','model_running')),
  ADD CONSTRAINT "queue_task_lease_nonempty"
    CHECK ("memoia"."queue_tasks"."lease_id" IS NULL OR btrim("memoia"."queue_tasks"."lease_id")<>'');
--> statement-breakpoint
DROP INDEX IF EXISTS "memoia"."uq_memoia_running_task_scope";
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_memoia_running_task_scope"
  ON "memoia"."queue_tasks" ("user_id", ("biz_params"->>'project_id'), "type")
  WHERE "status" IN ('running','model_running') AND "type" IN ('fact_flush','maintenance_flush');
--> statement-breakpoint
DROP INDEX IF EXISTS "memoia"."uq_memoia_active_fact_blob";
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_memoia_active_fact_blob"
  ON "memoia"."queue_tasks" (("biz_params"->>'blob_id'))
  WHERE "type"='fact_flush' AND "status" IN ('pending','queued','running','model_running','retry_wait');
--> statement-breakpoint
CREATE INDEX "idx_queue_tasks_background_response"
  ON "memoia"."queue_tasks" ("lease_id")
  WHERE "execution_mode"='background' AND "status" IN ('model_running','running');
--> statement-breakpoint
COMMENT ON COLUMN "memoia"."queue_tasks"."execution_mode" IS '执行模式：queue（存量及 Queue 领取）或 background（OpenAI Background 直交）';
