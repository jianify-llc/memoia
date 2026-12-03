UPDATE memoia.queue_tasks AS successor
SET retry_of_task_id = NULL
FROM memoia.queue_tasks AS task
WHERE task.execution_mode = 'inline' AND successor.retry_of_task_id = task.id;
--> statement-breakpoint
-- Release only the batches whose task is being removed. Restore the seal check in this transaction.
ALTER TABLE memoia.memory_blobs DISABLE TRIGGER memory_blob_fixed_batch;
--> statement-breakpoint
UPDATE memoia.memory_blobs AS blob
SET flush_operation_id = NULL,
    fact_completed_at = CASE WHEN task.status = 'succeeded' THEN NULL ELSE blob.fact_completed_at END,
    fact_changes = CASE WHEN task.status = 'succeeded' THEN '[]'::jsonb ELSE blob.fact_changes END
FROM memoia.queue_tasks AS task
WHERE task.execution_mode = 'inline' AND blob.flush_operation_id = task.id;
--> statement-breakpoint
SET CONSTRAINTS memoia.memory_blob_flush_owner, memoia.memory_blob_message_owner IMMEDIATE;
--> statement-breakpoint
ALTER TABLE memoia.memory_blobs ENABLE TRIGGER memory_blob_fixed_batch;
--> statement-breakpoint
SET CONSTRAINTS memoia.memory_blob_flush_owner, memoia.memory_blob_message_owner DEFERRED;
--> statement-breakpoint
UPDATE memoia.memory_operations AS append
SET fact_flush_id = NULL, attempts = 0, available_at = NULL,
    status = CASE WHEN append.status = 'processing' THEN 'staged' ELSE append.status END
FROM memoia.queue_tasks AS task
WHERE task.execution_mode = 'inline' AND append.fact_flush_id = task.id;
--> statement-breakpoint
UPDATE memoia.memory_profile_revisions AS revision
SET operation_id = NULL
FROM memoia.queue_tasks AS task
WHERE task.execution_mode = 'inline' AND revision.operation_id = task.id;
--> statement-breakpoint
-- A flush receipt and its task share one ID. Deleting the receipt cascades to the task.
DELETE FROM memoia.memory_operations AS operation
USING memoia.queue_tasks AS task
WHERE task.execution_mode = 'inline' AND operation.id = task.id;
--> statement-breakpoint
ALTER TABLE memoia.queue_tasks DROP CONSTRAINT queue_task_mode;
--> statement-breakpoint
ALTER TABLE memoia.queue_tasks DROP COLUMN execution_mode;
