import type pg from "pg";

const table = '"memoia"."task_trace_sources"';
const basePrivileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"] as const;

/** Runs inside the migration transaction, as the existing table owner. */
export async function traceAccess(db: pg.Client, create: boolean, env: NodeJS.ProcessEnv = process.env) {
  const runtime = env.MEMOIA_TRACE_RUNTIME_ROLE;
  const same = env.MEMOIA_TRACE_SAME_OWNER === "1";
  if ((!runtime && !same) || (runtime && same) || (runtime && (!/^[a-z_][a-z0-9_]{0,62}$/.test(runtime))))
    throw new Error("Specify exactly one valid MEMOIA_TRACE_RUNTIME_ROLE or MEMOIA_TRACE_SAME_OWNER=1");
  const owner = (await db.query(`SELECT current_user AS actor, pg_get_userbyid(c.relowner) AS owner,
    pg_get_userbyid(p.relowner) AS parent_owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_class p ON p.oid='memoia.memory_operations'::regclass
    WHERE n.nspname='memoia' AND c.relname='task_trace_sources' AND c.relkind='r'`)).rows[0];
  if (!owner || owner.actor !== owner.owner || owner.owner !== owner.parent_owner || !owner.rls || owner.forced)
    throw new Error("Trace table owner or RLS configuration mismatch");
  if (runtime && runtime === owner.owner) throw new Error("Use explicit same-owner mode for the table owner");
  if (runtime) {
    const role = (await db.query(`SELECT r.rolcanlogin, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
      EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid) AS memberships
      FROM pg_roles r WHERE r.rolname=$1`, [runtime])).rows[0];
    if (!role || !role.rolcanlogin || role.rolsuper || role.rolbypassrls || role.rolcreaterole || role.rolcreatedb || role.memberships)
      throw new Error("Trace runtime role is missing or exceeds the permitted role attributes");
  }
  const acl = await db.query(`SELECT coalesce(r.rolname,'PUBLIC') AS grantee, a.privilege_type, a.is_grantable
    FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
    LEFT JOIN pg_roles r ON r.oid=a.grantee WHERE c.oid=$1::regclass AND a.grantee<>c.relowner`, [table]);
  if (acl.rows.some((x) => x.grantee !== runtime || x.is_grantable || !["SELECT","INSERT","UPDATE","DELETE"].includes(x.privilege_type)))
    throw new Error("Unexpected direct trace table grant");
  const columns = await db.query(`SELECT a.attname, coalesce(r.rolname,'PUBLIC') AS grantee, x.privilege_type, x.is_grantable
    FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) x
    JOIN pg_class c ON c.oid=a.attrelid LEFT JOIN pg_roles r ON r.oid=x.grantee
    WHERE a.attrelid=$1::regclass AND a.attnum>0 AND NOT a.attisdropped AND x.grantee<>c.relowner`, [table]);
  if (columns.rows.some((x) => x.grantee !== runtime || x.is_grantable || !["SELECT", "INSERT"].includes(x.privilege_type)))
    throw new Error("Unexpected direct trace column grant");
  if (create && runtime) {
    const name = `"${runtime}"`;
    await db.query(`REVOKE ALL ON ${table} FROM ${name}`);
    await db.query(`GRANT SELECT, INSERT, DELETE ON ${table} TO ${name}`);
    await db.query(`CREATE POLICY trace_service_read ON ${table} FOR SELECT TO ${name} USING (true)`);
    await db.query(`CREATE POLICY trace_service_insert ON ${table} FOR INSERT TO ${name} WITH CHECK (true)`);
    await db.query(`CREATE POLICY trace_service_delete ON ${table} FOR DELETE TO ${name} USING (true)`);
  }
  const policies = (await db.query(`SELECT policyname,cmd,array_to_json(roles) AS roles,qual,with_check FROM pg_policies
    WHERE schemaname='memoia' AND tablename='task_trace_sources' ORDER BY policyname`)).rows;
  const expected = runtime ? [
    { policyname: "trace_service_delete", cmd: "DELETE", roles: [runtime], qual: "true", with_check: null },
    { policyname: "trace_service_insert", cmd: "INSERT", roles: [runtime], qual: null, with_check: "true" },
    { policyname: "trace_service_read", cmd: "SELECT", roles: [runtime], qual: "true", with_check: null },
  ] : [];
  if (JSON.stringify(policies) !== JSON.stringify(expected)) throw new Error("Trace table policies differ from expected");
  const roles = (await db.query(`SELECT rolname,rolbypassrls FROM pg_roles WHERE rolcanlogin AND NOT rolsuper AND rolname<>$1`, [owner.owner])).rows;
  const serverVersion = Number((await db.query("SHOW server_version_num")).rows[0].server_version_num);
  const roleSetSupported = serverVersion >= 160000;
  const privileges: readonly string[] = serverVersion >= 170000 ? [...basePrivileges, "MAINTAIN"] : basePrivileges;
  for (const { rolname, rolbypassrls } of roles) {
    if (runtime && rolname !== runtime && (await db.query("SELECT pg_has_role($1,$2,'MEMBER') AS member", [rolname, runtime])).rows[0].member) {
      // A login may SET to an intermediate role that inherits the runtime role.
      // MEMBER is the conservative fallback on PostgreSQL 15, which lacks SET.
      const usable = !roleSetSupported || (await db.query(`SELECT EXISTS (
        SELECT 1 FROM pg_roles intermediate
        WHERE pg_has_role($1,intermediate.rolname,'SET')
          AND pg_has_role(intermediate.rolname,$2,'USAGE')
      ) AS usable`, [rolname, runtime])).rows[0].usable;
      if (usable) throw new Error("Another login can assume the trace runtime role");
    }
    const effective = (await db.query(`SELECT ${privileges.map((_, i) => `has_table_privilege($1,$2,$${i+3}) AS p${i}`).join(',')}`,
      [rolname, table, ...privileges])).rows[0];
    const globalRead = rolname !== runtime && effective.p0 &&
      (await db.query("SELECT pg_has_role($1,'pg_read_all_data','USAGE') AS usable", [rolname])).rows[0].usable;
    const allowed = rolname === runtime ? new Set(["SELECT","INSERT","DELETE"]) :
      new Set<string>(globalRead ? ["SELECT"] : []);
    if (privileges.some((privilege, i) => effective[`p${i}`] !== allowed.has(privilege)))
      throw new Error("Effective trace table privileges differ from expected");
    if (rolname !== runtime) {
      const reachable = roleSetSupported ? "SET" : "MEMBER";
      const writes = privileges.filter((privilege) => privilege !== "SELECT");
      const ownerParam = writes.length + 3, runtimeParam = ownerParam + 1;
      const elevated = (await db.query(`SELECT EXISTS (
        SELECT 1 FROM pg_roles reachable JOIN pg_attribute a ON a.attrelid=$2::regclass
          AND a.attnum>0 AND NOT a.attisdropped
        WHERE pg_has_role($1,reachable.rolname,'${reachable}') AND (
          ${writes.map((_, i) => `has_table_privilege(reachable.rolname,$2,$${i + 3})`).join(" OR ")}
          OR has_column_privilege(reachable.rolname,$2,a.attname,'INSERT')
          OR has_column_privilege(reachable.rolname,$2,a.attname,'UPDATE')
          OR has_column_privilege(reachable.rolname,$2,a.attname,'REFERENCES')
          OR ($${runtimeParam + 1}::boolean AND has_table_privilege(reachable.rolname,$2,'SELECT') AND (
            reachable.rolsuper OR reachable.rolbypassrls OR reachable.rolname=$${ownerParam}
            OR pg_has_role(reachable.rolname,$${runtimeParam},'USAGE'))))
      ) AS elevated`, [rolname, table, ...writes, owner.owner, runtime ?? owner.owner, !(globalRead && rolbypassrls)])).rows[0].elevated;
      if (elevated) throw new Error("Login can assume a role with broader trace table access");
    }
    const extraColumns = await db.query(`SELECT EXISTS (SELECT 1 FROM pg_attribute a
      WHERE a.attrelid=$2::regclass AND a.attnum>0 AND NOT a.attisdropped
      AND ((has_column_privilege($1,$2,a.attname,'SELECT') AND NOT has_table_privilege($1,$2,'SELECT'))
        OR (has_column_privilege($1,$2,a.attname,'INSERT') AND NOT has_table_privilege($1,$2,'INSERT'))
        OR (has_column_privilege($1,$2,a.attname,'UPDATE') AND NOT has_table_privilege($1,$2,'UPDATE'))
        OR (has_column_privilege($1,$2,a.attname,'REFERENCES') AND NOT has_table_privilege($1,$2,'REFERENCES')))) AS extra`, [rolname, table]);
    if (extraColumns.rows[0].extra) throw new Error("Effective trace column privileges exceed table privileges");
  }
}
