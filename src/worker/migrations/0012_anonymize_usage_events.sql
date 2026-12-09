ALTER TABLE "memoia"."usage_events"
  DROP CONSTRAINT "usage_events_user_fk",
  ALTER COLUMN "user_id" DROP NOT NULL,
  ADD CONSTRAINT "usage_events_project_fk"
    FOREIGN KEY ("project_id") REFERENCES "memoia"."projects"("project_id") ON DELETE CASCADE,
  ADD CONSTRAINT "usage_events_user_fk"
    FOREIGN KEY ("project_id", "user_id") REFERENCES "memoia"."users"("project_id", "id")
    ON DELETE SET NULL ("user_id");
--> statement-breakpoint
DROP INDEX "memoia"."idx_general_blobs_id_project_id";
