import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { open, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

function option(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1] || process.argv[i + 1].startsWith("--"))
    throw new Error(`Missing --${name}`);
  return process.argv[i + 1];
}
async function run(program: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(program, args, { stdio: ["ignore", "ignore", "pipe"] });
    let diagnostic = "";
    child.stderr.on("data", (chunk: Buffer) => {
      diagnostic += chunk.toString().slice(0, 4096);
    });
    child.on("error", () =>
      reject(new Error(`${program} could not be started`)),
    );
    child.on("close", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `${program} failed (exit ${code}); verify the database and archive before retrying`,
            ),
          ),
    );
  });
}
async function main() {
  const action = process.argv[2];
  const file = option("file");
  if (action === "export") {
    const source = option("source");
    // Exclusive creation prevents accidentally overwriting the only recovery copy.
    const handle = await open(file, "wx", 0o600);
    await handle.close();
    try {
      await run("pg_dump", [
        "--format=custom",
        "--schema=memoia",
        "--no-owner",
        "--no-privileges",
        "--file",
        file,
        "--dbname",
        source,
      ]);
    } catch (error) {
      await unlink(file).catch(() => {});
      throw error;
    }
  } else if (action === "restore") {
    const target = option("target");
    let list: string;
    try {
      ({ stdout: list } = await promisify(execFile)(
        "pg_restore",
        ["--list", file],
        { maxBuffer: 10 * 1024 * 1024 },
      ));
    } catch {
      throw new Error("Cannot inspect snapshot archive");
    }
    const entry =
      /^\d+; \d+ \d+ (?:COMMENT|CONSTRAINT|DEFAULT|FK CONSTRAINT|FUNCTION|INDEX|SEQUENCE|SEQUENCE OWNED BY|SEQUENCE SET|TABLE|TABLE DATA|TRIGGER) memoia /;
    const schema = /^\d+; \d+ \d+ SCHEMA - memoia /;
    const traceRls = /^\d+; \d+ \d+ ROW SECURITY memoia task_trace_sources /;
    const tracePolicy = /^\d+; \d+ \d+ POLICY memoia task_trace_sources trace_service_(read|insert|delete) /;
    const selected: string[] = [];
    let hasSchema = false;
    let hasTraceTable = false;
    let hasTraceRls = false;
    for (const line of list.split("\n")) {
      if (!line || line.startsWith(";")) continue;
      if (schema.test(line)) hasSchema = true;
      if (/^\d+; \d+ \d+ TABLE memoia task_trace_sources /.test(line)) hasTraceTable = true;
      if (traceRls.test(line)) hasTraceRls = true;
      // Keep RLS enabled. The source login may not exist at the destination.
      if (tracePolicy.test(line)) continue;
      if (!entry.test(line) && !schema.test(line) && !traceRls.test(line))
        throw new Error(
          "Snapshot contains an unsupported or non-memoia archive entry",
        );
      selected.push(line);
    }
    if (!hasSchema) throw new Error("Snapshot is missing the memoia schema");
    if (hasTraceTable && !hasTraceRls) throw new Error("Snapshot is missing trace row security");
    const client = new pg.Client({
      connectionString: target,
      connectionTimeoutMillis: 5_000,
    });
    await client.connect();
    try {
      const objects =
        await client.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname = 'memoia'
        AND c.relkind IN ('r','p','v','m','S','f')
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
        UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='memoia'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e') LIMIT 1`);
      if (objects.rowCount)
        throw new Error("Restore target memoia schema must be empty");
      await client.query("CREATE SCHEMA IF NOT EXISTS memoia");
    } finally {
      await client.end();
    }
    const toc = join(tmpdir(), `memoia-restore-${randomUUID()}.list`);
    await writeFile(toc, selected.join("\n") + "\n", { flag: "wx", mode: 0o600 });
    try {
      await run("pg_restore", [
        "--exit-on-error",
        "--schema=memoia",
        "--single-transaction",
        "--no-owner",
        "--no-privileges",
        "--use-list", toc,
        "--dbname", target,
        file,
      ]);
    } finally {
      await unlink(toc);
    }
    if (hasTraceTable)
      process.stdout.write("Restored trace data with RLS. Before starting writers, verify the destination identity and run migrate.ts upgrade with --restore-trace-access for a separate runtime role.\n");
  } else
    throw new Error(
      "Usage: snapshot.ts export --source URL --file PATH | restore --target URL --file PATH",
    );
}
main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : "Snapshot failed"}\n`,
  );
  process.exitCode = 1;
});
