import { readFile } from "node:fs/promises";
import pg from "pg";
import { projectTraceTimeline } from "../src/trace-query.js";

/** The caller must supply an export whose project and account were already authorized. */
async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--authorized-export") throw new Error("Expected --authorized-export FILE");
  const bytes = await readFile(args[1]);
  if (bytes.length > 2_000_000) throw new Error("Export exceeds 2 MB");
  const payload = JSON.parse(bytes.toString("utf8"));
  const scope = payload.scope, options = payload.options;
  if (!scope || typeof scope.projectId !== "string" || !scope.projectId || typeof scope.userId !== "string" || !scope.userId ||
      !options || !Array.isArray(options.sources) || options.sources.length > 100 || !Array.isArray(options.logs) || options.logs.length > 100)
    throw new Error("Invalid authorized export");
  if (typeof options.userId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(options.userId)) throw new Error("Invalid account alias");
  const dsn = process.env.MEMOIA_TRACE_READONLY_DSN;
  if (!dsn) throw new Error("MEMOIA_TRACE_READONLY_DSN is required");
  const client = new pg.Client({ connectionString: dsn, options: "-c default_transaction_read_only=on", connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const events = await projectTraceTimeline(client, scope, options);
    process.stdout.write(JSON.stringify(events) + "\n");
  } finally { await client.end(); }
}
main().catch(() => { process.stderr.write("Trace timeline failed; check authorized export and read-only database access\n"); process.exitCode = 1; });
