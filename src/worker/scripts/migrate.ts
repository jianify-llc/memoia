import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { traceAccess } from "./trace-access.js";

const identifier = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s))
    throw new Error(`Invalid SQL identifier: ${s}`);
  return `"${s}"`;
};
function option(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1] || process.argv[i + 1].startsWith("--"))
    throw new Error(`Missing --${name}`);
  return process.argv[i + 1];
}
function targetUrl(): string {
  if (!process.argv.includes("--target-env")) return option("target");
  if (process.argv.includes("--target"))
    throw new Error("--target and --target-env are mutually exclusive");
  const name = option("target-env");
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name))
    throw new Error("Invalid variable name for --target-env");
  const url = process.env[name]?.trim();
  if (!url) throw new Error(`Missing or empty environment variable: ${name}`);
  return url;
}
const local = (url: string) =>
  new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
const qualified = (schema: string, table: string) =>
  `${identifier(schema)}.${identifier(table)}`;

async function migrate(target: pg.Client) {
  const action = process.argv[2];
  const restoreTrace = process.argv.includes("--restore-trace-access");
  if (restoreTrace && (action !== "upgrade" || !process.env.MEMOIA_TRACE_RUNTIME_ROLE))
    throw new Error("Restoring trace access requires upgrade and a verified destination runtime role");
  if (action === "init" || action === "upgrade") {
    await target.connect();
    try {
      await target.query("BEGIN");
      try {
        await target.query(
          "SELECT pg_advisory_xact_lock(hashtext('memoia.drizzle.migrations'))",
        );
        const journal = JSON.parse(
          await readFile(
            fileURLToPath(
              new URL("../migrations/meta/_journal.json", import.meta.url),
            ),
            "utf8",
          ),
        );
        const entries = await Promise.all(
          (journal.entries as { tag: string; when: number }[]).map(
            async (entry) => {
              if (
                !/^\d{4}_[a-z0-9_]+$/.test(entry.tag) ||
                !Number.isSafeInteger(entry.when)
              )
                throw new Error("Invalid migration journal");
              const sql = await readFile(
                fileURLToPath(
                  new URL(`../migrations/${entry.tag}.sql`, import.meta.url),
                ),
                "utf8",
              );
              return {
                ...entry,
                sql,
                hash: createHash("sha256").update(sql).digest("hex"),
              };
            },
          ),
        );
        if (
          !entries.length ||
          entries.some((e, i) => i > 0 && e.when <= entries[i - 1].when)
        )
          throw new Error("Invalid migration journal");
        let applied = 0;
        if (action === "upgrade") {
          const exists = await target.query(
            "SELECT to_regclass('memoia.__drizzle_migrations') AS ledger",
          );
          if (!exists.rows[0].ledger)
            throw new Error(
              "Missing memoia migration ledger; initialize an empty target first",
            );
          await target.query(
            "LOCK TABLE memoia.__drizzle_migrations IN SHARE ROW EXCLUSIVE MODE",
          );
          const ledger = await target.query<{
            hash: string;
            created_at: string;
          }>(
            "SELECT hash,created_at::text FROM memoia.__drizzle_migrations ORDER BY id",
          );
          if (
            !ledger.rows.length ||
            ledger.rows.length > entries.length ||
            ledger.rows.some(
              (row, i) =>
                row.hash !== entries[i].hash ||
                row.created_at !== String(entries[i].when),
            )
          )
            throw new Error("Migration ledger is not a known journal prefix");
          applied = ledger.rows.length;
        }
        const traceApplied = entries.slice(0, applied).some((entry) => entry.tag.startsWith("0015_"));
        if (restoreTrace && !traceApplied)
          throw new Error("Restoring trace access requires a snapshot with migration 0015");
        for (const entry of entries.slice(applied)) {
          await target.query(entry.sql);
          if (entry.tag.startsWith("0015_")) await traceAccess(target, true);
          await target.query(
            "CREATE TABLE IF NOT EXISTS memoia.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)",
          );
          await target.query(
            "INSERT INTO memoia.__drizzle_migrations(hash,created_at) VALUES ($1,$2)",
            [entry.hash, entry.when],
          );
        }
        if (traceApplied) {
          // Snapshots retain RLS and omit the source grants and role-bound policies.
          // Normal upgrades audit existing access and never reconfigure it.
          if (restoreTrace && (await target.query(
            "SELECT 1 FROM pg_policies WHERE schemaname='memoia' AND tablename='task_trace_sources' LIMIT 1"
          )).rowCount) throw new Error("Trace policies already exist; run a normal upgrade to audit them");
          await traceAccess(target, restoreTrace);
        }
        await target.query("COMMIT");
        process.stdout.write(
          `memoia migrate ${action} ok: applied=${entries.length - applied}, total=${entries.length}, latest=${entries[entries.length - 1].tag}\n`,
        );
      } catch (error) {
        await target.query("ROLLBACK");
        throw error;
      }
    } finally {
      await target.end();
    }
    return;
  }
  if (action === "bootstrap") {
    const index = process.argv.indexOf("--usage-token-limit-active");
    const rawLimit = index < 0 ? "0" : process.argv[index + 1];
    if (!rawLimit || !/^\d+$/.test(rawLimit) || Number(rawLimit) > 2147483647) {
      throw new Error("Invalid --usage-token-limit-active");
    }
    const limit = Number(rawLimit) || null;
    await target.connect();
    try {
      await target.query("BEGIN");
      try {
        await target.query(
          `INSERT INTO memoia.projects(id,project_id,project_secret,status)
          VALUES ($1,'__root__','__root__','active') ON CONFLICT (project_id) DO NOTHING`,
          [randomUUID()],
        );
        await target.query(
          "SELECT 1 FROM memoia.projects WHERE project_id='__root__' FOR UPDATE",
        );
        const linked = await target.query(
          "SELECT 1 FROM memoia.project_billings WHERE project_id='__root__' LIMIT 1",
        );
        if (!linked.rowCount) {
          const id = randomUUID();
          await target.query(
            `INSERT INTO memoia.billings(id,usage_left,next_refill_at)
            VALUES ($1,$2,date_trunc('month',now()) + interval '1 month')`,
            [id, limit],
          );
          await target.query(
            "INSERT INTO memoia.project_billings(project_id,billing_id) VALUES ('__root__',$1)",
            [id],
          );
        }
        await target.query("COMMIT");
      } catch (error) {
        await target.query("ROLLBACK");
        throw error;
      }
    } finally {
      await target.end();
    }
    return;
  }
  if (action !== "copy")
    throw new Error(
      "Usage: migrate.ts <init|upgrade|bootstrap|copy> (--target URL | --target-env VAR_NAME). Options: upgrade [--restore-trace-access], bootstrap [--usage-token-limit-active N], copy --source URL --source-schema NAME --source-quiesced",
    );
  if (!process.argv.includes("--source-quiesced"))
    throw new Error(
      "Stop source writers and pass --source-quiesced before copying",
    );
  const source = local(option("source"));
  const sourceSchema = option("source-schema");
  identifier(sourceSchema);
  let sourceConnected = false;
  let targetConnected = false;
  try {
    await source.connect();
    sourceConnected = true;
    await target.connect();
    targetConnected = true;
    await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await target.query("BEGIN");
    await source.query("SET LOCAL TIME ZONE 'UTC'");
    await target.query("SET LOCAL TIME ZONE 'UTC'");
    const vector =
      await target.query(`SELECT pg_catalog.set_config('search_path',
      pg_catalog.format('memoia,%I,extensions,public', n.nspname), true)
      FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace
      WHERE e.extname='vector'`);
    if (!vector.rowCount) throw new Error("Target vector extension is missing");
    await target.query("SET CONSTRAINTS ALL DEFERRED");
    // 0015 and 0016 have identical source columns for the retained tables.
    const revision = await source.query(
      `SELECT version_num FROM ${qualified(sourceSchema, "alembic_version")}`,
    );
    if (
      revision.rows.length !== 1 ||
      !["0015_event_time", "0016_source_cascade"].includes(
        revision.rows[0].version_num,
      )
    )
      throw new Error(
        "Source must be at Alembic revision 0015_event_time or 0016_source_cascade",
      );
    const { rows: [targetLedger] } = await target.query(
      "SELECT to_regclass('memoia.__drizzle_migrations') AS ledger",
    );
    if (!targetLedger.ledger)
      throw new Error("Initialize the Memoia target before copying");
    const tables = [
      "projects",
      "billings",
      "project_billings",
      "project_api_keys",
      "users",
      "user_profiles",
      "user_events",
      "memory_user_states",
      "memory_user_tombstones",
      "memory_sources",
      "memory_messages",
      "memory_blobs",
      "memory_operations",
      "memory_facts",
      "memory_profile_revisions",
      "memory_event_facts",
      "memory_deleted_events",
    ];
    const targetColumn = (table: string, column: string) =>
      column === "revision" && (table === "user_profiles" || table === "user_events")
        ? "version"
        : column;
    const copyPlans: {
      table: string;
      columns: { source: string; target: string; jsonb: boolean }[];
    }[] = [];
    for (const table of tables) {
      const columnsSql = `SELECT a.attname AS column_name, format_type(a.atttypid,a.atttypmod) AS type
        FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relname=$2 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`;
      const sourceCols = await source.query<{ column_name: string; type: string }>(
        columnsSql,
        [sourceSchema, table],
      );
      const targetCols = await target.query(columnsSql, ["memoia", table]);
      const normal = (type: string) =>
        type.replace(
          /^(?:"(?:[^"]|"")*"|[A-Za-z_][\w$]*)\.vector\(/,
          "vector(",
        );
      const actual = new Map(
        targetCols.rows.map((r) => [r.column_name, normal(r.type)]),
      );
      const allowed =
        table === "memory_user_states"
          ? ["writer_lease_until"]
          : table === "memory_operations"
            ? ["dispatch_reserved_until", "fact_flush_id"]
            : table === "memory_blobs"
              ? ["external_id", "input_revision"]
              : [];
      if (
        !sourceCols.rowCount ||
        sourceCols.rows.some(
          (r) => actual.get(targetColumn(table, r.column_name)) !== normal(r.type),
        ) ||
        targetCols.rows.some(
          (r) =>
            !sourceCols.rows.some((x) => targetColumn(table, x.column_name) === r.column_name) &&
            !allowed.includes(r.column_name),
        )
      )
        throw new Error(`Column mismatch: ${table}`);
      const existing = await target.query(
        `SELECT 1 FROM ${qualified("memoia", table)} LIMIT 1`,
      );
      if (existing.rowCount)
        throw new Error(`Target table is not empty: ${table}`);
      copyPlans.push({
        table,
        columns: sourceCols.rows.map(({ column_name, type }) => ({
          source: identifier(column_name),
          target: identifier(targetColumn(table, column_name)),
          jsonb: type === "jsonb",
        })),
      });
    }
    for (const { table, columns } of copyPlans) {
      const names = columns.map(({ target }) => target).join(",");
      const values = columns
        .map(({ target, jsonb }) => jsonb ? `(${target} #>> '{}')::jsonb` : target)
        .join(",");
      // Wrap JSONB values as text so the row JSON distinguishes JSONB null from SQL NULL.
      const projection = (side: "source" | "target") => columns
        .map((column) => `${column[side]}${column.jsonb ? "::text" : ""} AS ${column.target}`)
        .join(",");
      await source.query(
        `DECLARE transfer_cursor NO SCROLL CURSOR FOR SELECT data FROM (SELECT row_to_json(t)::text AS data FROM (SELECT ${projection("source")} FROM ${qualified(sourceSchema, table)}) t) rows ORDER BY data COLLATE "C"`,
      );
      let count = 0;
      const sourceHash = createHash("sha256");
      for (;;) {
        const batch = await source.query<{ data: string }>(
          "FETCH FORWARD 250 FROM transfer_cursor",
        );
        if (!batch.rowCount) break;
        for (const row of batch.rows) {
          sourceHash.update(`${Buffer.byteLength(row.data)}:`).update(row.data);
          await target.query(
            `INSERT INTO ${qualified("memoia", table)} (${names}) SELECT ${values} FROM jsonb_populate_record(NULL::${qualified("memoia", table)}, $1::jsonb)`,
            [row.data],
          );
          count++;
        }
      }
      await source.query("CLOSE transfer_cursor");
      const copied = await target.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ${qualified("memoia", table)}`,
      );
      if (BigInt(copied.rows[0].count) !== BigInt(count))
        throw new Error(`Copy count mismatch: ${table}`);
      await target.query(
        `DECLARE verify_cursor NO SCROLL CURSOR FOR SELECT data FROM (SELECT row_to_json(t)::text AS data FROM (SELECT ${projection("target")} FROM ${qualified("memoia", table)}) t) rows ORDER BY data COLLATE "C"`,
      );
      const targetHash = createHash("sha256");
      for (;;) {
        const batch = await target.query<{ data: string }>(
          "FETCH FORWARD 250 FROM verify_cursor",
        );
        if (!batch.rowCount) break;
        for (const row of batch.rows)
          targetHash.update(`${Buffer.byteLength(row.data)}:`).update(row.data);
      }
      await target.query("CLOSE verify_cursor");
      if (sourceHash.digest("hex") !== targetHash.digest("hex"))
        throw new Error(`Copy content mismatch: ${table}`);
      process.stdout.write(`${table}: ${count} verified\n`);
    }
    const owned = await target.query(
      "SELECT 1 FROM memoia.memory_operations WHERE kind='flush' AND lease_owner IS NOT NULL LIMIT 1",
    );
    if (owned.rowCount)
      throw new Error(
        "Drain all flush owners before migrating execution state",
      );
    await target.query(`INSERT INTO memoia.queue_tasks
      (id,request_key,business_key,execution_mode,type,user_id,biz_params,status,run_attempts,execution_ms,created_at,updated_at,next_run_at,finished_at,result,result_code,fail_reasons)
      SELECT o.id,o.id::text,o.id::text,'background','maintenance_flush',o.user_id,jsonb_build_object('project_id',o.project_id),
        CASE o.status WHEN 'completed' THEN 'succeeded' WHEN 'failed' THEN 'failed' ELSE 'pending' END,
        o.attempts::integer,NULL,o.created_at,clock_timestamp(),COALESCE(o.available_at,clock_timestamp()),
        NULL,
        o.result,CASE WHEN o.status='completed' THEN 'COMPLETED' WHEN o.status='failed' THEN left(COALESCE(o.error->>'code','maintenance_failed'),64) ELSE NULL END,
        jsonb_build_array(jsonb_build_object('resultCode','TASK_FAILURE_BUDGET_BASELINE','failureCount',o.attempts::integer))
      FROM memoia.memory_operations o WHERE o.kind='flush'`);
    await target.query("SET CONSTRAINTS ALL IMMEDIATE");
    await source.query("COMMIT");
    await target.query("COMMIT");
  } catch (error) {
    if (targetConnected) await target.query("ROLLBACK").catch(() => {});
    if (sourceConnected) await source.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    try {
      if (sourceConnected) await source.end();
    } finally {
      if (targetConnected) await target.end();
    }
  }
}
async function main() {
  let url: string | undefined;
  let target: pg.Client | undefined;
  try {
    url = targetUrl();
    target = local(url);
    await migrate(target);
  } catch (error) {
    let message = error instanceof Error ? error.message : "Migration failed";
    if (url) message = message.replaceAll(url, "[redacted]");
    if (target?.password) message = message.replaceAll(target.password, "[redacted]");
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
void main();
