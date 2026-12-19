import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';

export type VerifyMode = 'offline' | 'full';

export interface VerifySyncResult {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
}

export interface VerifyOptions {
  args?: string[];
  sourceEnv?: NodeJS.ProcessEnv;
  runCommand?: (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<void>;
  runSync?: (cmd: string, args: string[], env: NodeJS.ProcessEnv) => VerifySyncResult;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  errorLog?: (...args: unknown[]) => void;
  timeoutMs?: number;
  containerName?: string;
  redisContainerName?: string;
}

export interface VerifyResult {
  mode: VerifyMode;
  realDatabaseVerified: boolean;
}

const root = resolve(import.meta.dirname, '..');
const worker = resolve(root, 'src/worker');
const sdk = resolve(root, 'sdks/typescript');
const mcp = resolve(root, 'src/mcp');
const allowedEnvKeys = ['PATH', 'HOME', 'PNPM_HOME', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'LANG', 'LC_ALL'] as const;

export async function verify(options: VerifyOptions = {}): Promise<VerifyResult> {
  const args = options.args ?? process.argv.slice(2);
  const modeArg = args.length === 1 ? args[0] : '';
  if (modeArg !== 'offline' && modeArg !== 'full') throw new Error('Usage: verify.ts offline|full');
  const mode: VerifyMode = modeArg;

  const sourceEnv = options.sourceEnv ?? process.env;
  const env: NodeJS.ProcessEnv = { CI: 'true', CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false' };
  for (const key of allowedEnvKeys) if (sourceEnv[key]) env[key] = sourceEnv[key];

  const log = options.log ?? ((message: string) => console.log(message));
  const errorLog = options.errorLog ?? ((...parts: unknown[]) => console.error(...parts));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const container = options.containerName ?? `memoia-verify-${randomUUID()}`;
  const redisContainer = options.redisContainerName ?? `memoia-verify-redis-${randomUUID()}`;
  const startedContainers: string[] = [];

  let child: ReturnType<typeof spawn> | undefined;
  let cancelled = false;
  function cancel() {
    cancelled = true;
    if (!child?.pid) return;
    try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGTERM'); } catch {}
    const pid = child.pid;
    setTimeout(() => { try { process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL'); } catch {} }, 5000).unref();
  }

  const timer = setTimeout(cancel, options.timeoutMs ?? 20 * 60_000);
  const signals = ['SIGINT', 'SIGTERM'] as const;
  for (const signal of signals) process.on(signal, cancel);

  const runSync = options.runSync ?? ((cmd: string, cmdArgs: string[], cmdEnv: NodeJS.ProcessEnv): VerifySyncResult => {
    const result = spawnSync(cmd, cmdArgs, { env: cmdEnv, encoding: 'utf8', timeout: 10000 });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error };
  });

  const runCommand = options.runCommand ?? (async (cmd: string, cmdArgs: string[], cwd: string, cmdEnv: NodeJS.ProcessEnv) => {
    log(`> ${cmd} ${cmdArgs.join(' ')}`);
    await new Promise<void>((ok, fail) => {
      child = spawn(cmd, cmdArgs, { cwd, env: cmdEnv, stdio: 'inherit', detached: process.platform !== 'win32' });
      child.once('error', fail);
      child.once('exit', (code, signal) => (code === 0 && !cancelled ? ok() : fail(new Error(`${cmd} failed (${code ?? signal})`))));
    });
  });

  async function run(cmd: string, cmdArgs: string[], cwd = root, extra: NodeJS.ProcessEnv = {}) {
    if (cancelled) throw new Error('Verification cancelled or timed out');
    await runCommand(cmd, cmdArgs, cwd, { ...env, ...extra });
  }

  async function startContainer(name: string, args: string[]) {
    const label = `memoia.verify=${randomUUID()}`;
    try {
      await run('docker', ['run', '-d', '--rm', '--name', name, '--label', label, ...args]);
      startedContainers.push(name);
    } catch (error) {
      // The daemon may have started the container before the CLI was interrupted.
      // A failed launch does not establish ownership of an existing container with the same name.
      const owned = runSync('docker', ['ps', '-aq', '--no-trunc', '--filter', `label=${label}`], env);
      if (owned.status !== 0) errorLog('Cannot check interrupted container startup', name);
      else if (owned.stdout?.trim()) startedContainers.push(owned.stdout.trim());
      throw error;
    }
  }

  let mainError: unknown;
  let cleanupFailed = false;
  try {
    if (mode === 'offline') {
      log('[verify:offline] Running container-free checks (Docker, PostgreSQL tools, and real PostgreSQL/Redis integration tests are skipped).');
    } else {
      log('[verify:full] Running complete verification with isolated Docker PostgreSQL and Redis.');
    }

    await run(resolve(worker, 'node_modules/.bin/tsc'), ['--noEmit', '-p', 'scripts/tsconfig.json']);
    await run(resolve(worker, 'node_modules/.bin/tsx'), ['--test', 'scripts/tests/tooling.test.ts']);
    await run(resolve(worker, 'node_modules/.bin/tsx'), ['--test', 'scripts/tests/artifact.test.ts']);
    await run(resolve(worker, 'node_modules/.bin/tsx'), ['--test', 'scripts/tests/wrangler-capture.test.ts']);
    await run(resolve(worker, 'node_modules/.bin/tsx'), ['--test', 'scripts/tests/release-chain.test.ts']);

    let db: NodeJS.ProcessEnv = {};
    if (mode === 'full') {
      const pgTools = sourceEnv.MEMOIA_TEST_PG_TOOLS || (() => {
        const found = runSync('which', ['pg_dump'], env);
        if (found.status !== 0 || !(found.stdout ?? '').trim()) throw new Error('pg_dump required; set MEMOIA_TEST_PG_TOOLS');
        return dirname((found.stdout ?? '').trim());
      })();
      for (const binary of ['pg_dump', 'pg_restore']) {
        const result = runSync(resolve(pgTools, binary), ['--version'], env);
        if (result.status !== 0) throw new Error(`${binary} missing from MEMOIA_TEST_PG_TOOLS`);
      }

      await startContainer(container, ['-e', 'POSTGRES_USER=memoia_local', '-e', 'POSTGRES_PASSWORD=memoia_local', '-e', 'POSTGRES_DB=worker_verify', '-p', '127.0.0.1::5432', 'pgvector/pgvector:pg17']);
      await startContainer(redisContainer, ['-p', '127.0.0.1::6379', 'redis:7.4']);

      let ready = false;
      for (let i = 0; i < 60 && !cancelled; i++) {
        if (runSync('docker', ['exec', container, 'pg_isready', '-U', 'memoia_local', '-d', 'worker_verify'], env).status === 0) { ready = true; break; }
        await sleep(1000);
      }
      if (!ready) throw new Error('Isolated PostgreSQL did not become ready');
      const portOutput = runSync('docker', ['port', container, '5432/tcp'], env);
      const port = /127\.0\.0\.1:(\d+)/.exec(portOutput.stdout ?? '')?.[1];
      if (portOutput.status !== 0 || !port) throw new Error('Cannot determine isolated PostgreSQL port');

      let redisReady = false;
      for (let i = 0; i < 30 && !cancelled; i++) {
        if (runSync('docker', ['exec', redisContainer, 'redis-cli', 'ping'], env).status === 0) { redisReady = true; break; }
        await sleep(1000);
      }
      if (!redisReady) throw new Error('Isolated Redis did not become ready');
      const redisPortOutput = runSync('docker', ['port', redisContainer, '6379/tcp'], env);
      const redisPort = /127\.0\.0\.1:(\d+)/.exec(redisPortOutput.stdout ?? '')?.[1];
      if (redisPortOutput.status !== 0 || !redisPort) throw new Error('Cannot determine isolated Redis port');

      const url = `postgresql://memoia_local:memoia_local@127.0.0.1:${port}/worker_verify`;
      db = {
        MEMOIA_TRACE_SAME_OWNER: '1',
        MEMOIA_TEST_DATABASE_URL: url,
        MEMOIA_HTTP_TEST_DB: url,
        MEMOIA_TEST_ADMIN_DATABASE_URL: url,
        MEMOIA_TEST_PG_TOOLS: pgTools,
        MEMOIA_TEST_REDIS_URL: `redis://127.0.0.1:${redisPort}`,
      };
      await run('pnpm', ['exec', 'tsx', 'scripts/migrate.ts', 'init', '--target', url], worker, { MEMOIA_TRACE_SAME_OWNER: '1' });
    }

    await run('pnpm', ['check'], worker, db);
    await run('pnpm', ['test'], worker, db);
    await run('pnpm', ['build'], worker);
    await run('pnpm', ['check:generated'], sdk);
    await run('pnpm', ['test'], sdk);
    await run('pnpm', ['check'], mcp);
    await run('pnpm', ['test'], mcp);

    if (mode === 'offline') {
      log('[verify:offline] Container-free checks passed. Real PostgreSQL/Redis integration tests were NOT run (unverified). Run "scripts/verify.ts full" (or "scripts/test-push.ts push --full") after Docker authorization when real-database verification is needed.');
    } else {
      log('[verify:full] Complete verification passed, including isolated Docker PostgreSQL and Redis integration tests.');
    }
    return { mode, realDatabaseVerified: mode === 'full' };
  } catch (error) {
    mainError = error;
    throw error;
  } finally {
    clearTimeout(timer);
    for (const signal of signals) process.off(signal, cancel);
    if (child?.pid && cancelled && process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    for (const name of startedContainers) {
      // Forced removal can leave the image's anonymous data volume behind even with --rm.
      const cleanup = runSync('docker', ['rm', '-f', '--volumes', name], env);
      if (cleanup.error) { errorLog('Container cleanup failed', cleanup.error); cleanupFailed = true; }
      else if (cleanup.status !== 0 && runSync('docker', ['inspect', name], env).status !== 1) { errorLog('Container cleanup failed or unknown'); cleanupFailed = true; }
    }
    if (!mainError && cleanupFailed) throw new Error('Container cleanup failed');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.dirname, 'verify.ts')) {
  verify().catch((error) => { console.error(error); process.exitCode = 1; });
}
