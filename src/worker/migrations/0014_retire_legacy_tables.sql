DROP TABLE memoia.buffer_zones, memoia.general_blobs, memoia.user_statuses, memoia.alembic_version;
--> statement-breakpoint
ALTER FUNCTION memoia.reject_forgotten_user() SET search_path = pg_catalog;
