ALTER TABLE memoia.memory_blobs ADD CONSTRAINT ck_memory_blob_flush_completed
  CHECK (flush_operation_id IS NULL OR fact_completed_at IS NOT NULL);
--> statement-breakpoint
DROP TRIGGER memory_blob_flush_owner ON memoia.memory_blobs;
DROP FUNCTION memoia.check_memory_blob_flush();
--> statement-breakpoint
DROP TRIGGER memory_blob_fixed_batch ON memoia.memory_blobs;
DROP FUNCTION memoia.guard_fixed_memory_batch();
--> statement-breakpoint
DROP TRIGGER memory_flush_fixed_request ON memoia.memory_operations;
DROP FUNCTION memoia.guard_memory_flush_request();
--> statement-breakpoint
DROP TRIGGER memory_message_identity ON memoia.memory_messages;
DROP FUNCTION memoia.guard_memory_message_identity();
--> statement-breakpoint
DROP TRIGGER memory_blob_message_owner ON memoia.memory_blobs;
DROP FUNCTION memoia.check_memory_blob_messages();
--> statement-breakpoint
DROP TRIGGER memory_evidence_owner ON memoia.memory_facts;
DROP FUNCTION memoia.check_memory_evidence();
--> statement-breakpoint
DROP TRIGGER memory_message_support ON memoia.memory_messages;
DROP FUNCTION memoia.check_memory_message_delete();
