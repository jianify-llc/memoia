CREATE TABLE "memoia"."task_trace_sources" (
  task_id uuid NOT NULL REFERENCES "memoia"."memory_operations"(id) ON DELETE CASCADE,
  generation text COLLATE "C" NOT NULL DEFAULT '0' CHECK (generation ~ '^[!-~]{1,128}$'),
  source_ref text COLLATE "C" NOT NULL CHECK (source_ref ~ '^[!-~]{1,128}$'),
  trace_id text COLLATE "C" NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$' AND trace_id <> repeat('0',32)),
  parent_span_id text COLLATE "C" NOT NULL CHECK (parent_span_id ~ '^[0-9a-f]{16}$' AND parent_span_id <> repeat('0',16)),
  trace_flags text COLLATE "C" NOT NULL CHECK (trace_flags IN ('00','01')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, generation, source_ref, trace_id, parent_span_id)
);
REVOKE ALL ON "memoia"."task_trace_sources" FROM PUBLIC;
ALTER TABLE "memoia"."task_trace_sources" ENABLE ROW LEVEL SECURITY;
CREATE INDEX task_trace_sources_trace_idx ON "memoia"."task_trace_sources" (trace_id, task_id, generation);
CREATE INDEX task_trace_sources_chg_idx ON "memoia"."task_trace_sources" (generation, task_id) WHERE generation LIKE 'chg:%';
