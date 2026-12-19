import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { parse } from '../../src/worker/node_modules/yaml/dist/index.js';
import { verify } from '../verify.js';
import { testPush } from '../test-push.js';
const root=resolve(import.meta.dirname,'../..');
const tsx=resolve(root,'src/worker/node_modules/.bin/tsx');
const env={PATH:process.env.PATH, HOME:process.env.HOME, CI:'true', CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false'};
function run(file:string,args:string[],input?:string,extraEnv:NodeJS.ProcessEnv={}) { return spawnSync(tsx,[file,...args],{cwd:root,env:{...env,...extraEnv},input,encoding:'utf8',timeout:15_000}); }
test('Test branch deletion is rejected',()=>{
  const r=run('scripts/test-push.ts',['check'],`(delete) ${'0'.repeat(40)} refs/heads/test ${'a'.repeat(40)}\n`);
  assert.notEqual(r.status,0);
});
test('unrelated branch push passes the hook',()=>{
  const r=run('scripts/test-push.ts',['check'],`refs/heads/x ${'a'.repeat(40)} refs/heads/x ${'0'.repeat(40)}\n`);
  assert.equal(r.status,0,r.stderr);
});
test('Test deployment fails closed without runtime secrets',()=>{
  const r=run('deploy/release.ts',['deploy','test']);
  assert.notEqual(r.status,0);
  assert.match(r.stderr,/Missing required Worker secrets: ACCESS_TOKEN, OPENAI_API_KEY/);
});
test('rollback requires an explicit version UUID',()=>{
  const r=run('deploy/release.ts',['rollback','test','invalid']);
  assert.notEqual(r.status,0);
  assert.match(r.stderr,/version UUID/);
});

for (const [label, extraEnv] of [
  ['unset', {}],
  ['empty', { DATABASE_URL_POOLER: '' }],
  ['blank', { DATABASE_URL_POOLER: '  \t ' }],
] as const) {
  test(`migration rejects the target environment variable when it is ${label}`, () => {
    const r = run('src/worker/scripts/migrate.ts', ['upgrade', '--target-env', 'DATABASE_URL_POOLER'], undefined, extraEnv);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'Missing or empty environment variable: DATABASE_URL_POOLER\n');
  });
}

test('migration rejects invalid variable names and conflicting target options', () => {
  const invalid = run('src/worker/scripts/migrate.ts', ['upgrade', '--target-env', 'database-url']);
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stderr, 'Invalid variable name for --target-env\n');

  const conflict = run('src/worker/scripts/migrate.ts', ['upgrade', '--target', 'fixture', '--target-env', 'DATABASE_URL_POOLER']);
  assert.equal(conflict.status, 1);
  assert.equal(conflict.stderr, '--target and --target-env are mutually exclusive\n');
});

test('migration reports a malformed target URL without exposing credentials', () => {
  const password = 'fixture-password';
  const url = `postgresql://fixture:${password}@[invalid/postgres`;
  const r = run('src/worker/scripts/migrate.ts', ['upgrade', '--target-env', 'DATABASE_URL_POOLER'], undefined, { DATABASE_URL_POOLER: url });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, 'Invalid URL\n');
});

const deploymentWorkflows = [
  ['test', 'Check current test SHA again before publication', 'Deploy Worker'],
  ['online', 'Recheck release and tag after approval', 'Deploy approved Worker artifact'],
] as const;
for (const [stage, recheckName, deployName] of deploymentWorkflows) {
  test(`${stage} workflow isolates migration and deploy credentials and runs them in order`, () => {
    const workflow = parse(readFileSync(resolve(root, `.github/workflows/deploy-${stage}.yml`), 'utf8'));
    const job = workflow.jobs.deploy;
    const steps: Record<string, unknown>[] = job.steps;
    const recheck = steps.findIndex((step) => step.name === recheckName);
    assert.ok(recheck >= 0);
    const next = steps.slice(recheck + 1);
    if (stage === 'test') {
      assert.equal(next[0].name, 'Verify Test Hyperdrive runtime role');
      assert.deepEqual(next[0].env, { CLOUDFLARE_API_TOKEN: '${{ secrets.CLOUDFLARE_API_TOKEN }}', CLOUDFLARE_ACCOUNT_ID: '${{ secrets.CLOUDFLARE_ACCOUNT_ID }}' });
    }
    const [migrate, deploy] = next.slice(stage === 'test' ? 1 : 0);
    assert.equal(job.environment, stage);
    assert.deepEqual(job.concurrency, { group: `memoia-${stage}-deployment`, 'cancel-in-progress': false });
    assert.deepEqual(migrate, {
      name: 'Migrate database',
      id: 'migrate',
      env: { DATABASE_URL_POOLER: '${{ secrets.DATABASE_URL_POOLER }}', ...(stage === 'test' ? { MEMOIA_TRACE_RUNTIME_ROLE: '${{ steps.trace_role.outputs.runtime_role }}' } : {}) },
      run: 'src/worker/node_modules/.bin/tsx src/worker/scripts/migrate.ts upgrade --target-env DATABASE_URL_POOLER',
    });
    assert.equal(deploy.name, deployName);
    assert.equal(deploy.id, 'deploy');
    assert.equal(deploy.if, undefined);
    assert.doesNotMatch(JSON.stringify([workflow.env, job.env]), /\bsecrets\b/);
    assert.doesNotMatch(JSON.stringify([workflow.env, job.env, ...steps.filter((step) => step !== migrate)]), /DATABASE_URL_POOLER/);

    const summary = steps.at(-1);
    assert.equal(summary?.if, 'always()');
    assert.match(String(summary?.run), /steps\.migrate\.outcome.*steps\.deploy\.outcome.*\$GITHUB_STEP_SUMMARY/);
    if (stage === 'online') {
      assert.ok(workflow.jobs.candidate);
      assert.doesNotMatch(JSON.stringify([workflow.env, workflow.jobs.candidate]), /\bsecrets\b|DATABASE_URL_POOLER/);
    } else {
      assert.deepEqual(workflow.on, { workflow_dispatch: null });
      assert.equal(job.if, "${{ vars.MEMOIA_TEST_DEPLOY_ENABLED == 'true' }}");
    }
  });
}

test('verify offline runs all container-free checks, strips DB env vars, and never invokes Docker or pg tools', async () => {
  const calls: Array<{ cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const syncCalls: Array<{ cmd: string; args: string[] }> = [];
  const logs: string[] = [];
  const result = await verify({
    args: ['offline'],
    sourceEnv: {
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/home',
      MEMOIA_TEST_DATABASE_URL: 'postgresql://existing-host:5432/prod',
      MEMOIA_HTTP_TEST_DB: 'postgresql://existing-host:5432/prod',
      MEMOIA_TEST_ADMIN_DATABASE_URL: 'postgresql://existing-host:5432/prod',
      MEMOIA_TEST_REDIS_URL: 'redis://existing-host:6379',
      MEMOIA_TEST_PG_TOOLS: '/opt/homebrew/opt/libpq/bin',
      DATABASE_URL: 'postgresql://existing-host:5432/prod',
      DATABASE_URL_POOLER: 'postgresql://existing-host:5432/prod',
      PGHOST: 'existing-host',
    },
    runCommand: async (cmd, args, cwd, commandEnv) => {
      calls.push({ cmd, args, cwd, env: { ...commandEnv } });
    },
    runSync: (cmd, args) => {
      syncCalls.push({ cmd, args });
      return { status: 0, stdout: '' };
    },
    log: (line) => logs.push(line),
    errorLog: () => {},
  });

  assert.deepEqual(result, { mode: 'offline', realDatabaseVerified: false });
  assert.deepEqual(syncCalls, []);
  assert.ok(!calls.some((c) => c.cmd === 'docker' || c.args.includes('migrate.ts')));
  assert.deepEqual(
    calls.map((c) => [c.cwd === root ? 'root' : c.cwd.replace(`${root}/`, ''), c.cmd.endsWith('/tsc') ? 'tsc' : c.cmd.endsWith('/tsx') ? 'tsx' : c.cmd, ...c.args]),
    [
      ['root', 'tsc', '--noEmit', '-p', 'scripts/tsconfig.json'],
      ['root', 'tsx', '--test', 'scripts/tests/tooling.test.ts'],
      ['root', 'tsx', '--test', 'scripts/tests/artifact.test.ts'],
      ['root', 'tsx', '--test', 'scripts/tests/wrangler-capture.test.ts'],
      ['root', 'tsx', '--test', 'scripts/tests/release-chain.test.ts'],
      ['src/worker', 'pnpm', 'check'],
      ['src/worker', 'pnpm', 'test'],
      ['src/worker', 'pnpm', 'build'],
      ['sdks/typescript', 'pnpm', 'check:generated'],
      ['sdks/typescript', 'pnpm', 'test'],
      ['src/mcp', 'pnpm', 'check'],
      ['src/mcp', 'pnpm', 'test'],
    ],
  );
  for (const call of calls) {
    for (const forbidden of [
      'MEMOIA_TEST_DATABASE_URL',
      'MEMOIA_HTTP_TEST_DB',
      'MEMOIA_TEST_ADMIN_DATABASE_URL',
      'MEMOIA_TEST_REDIS_URL',
      'MEMOIA_TEST_PG_TOOLS',
      'DATABASE_URL',
      'DATABASE_URL_POOLER',
      'PGHOST',
    ]) {
      assert.equal(call.env[forbidden], undefined, `${forbidden} leaked into ${call.cmd} ${call.args.join(' ')}`);
    }
    assert.equal(call.env.CI, 'true');
    assert.equal(call.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV, 'false');
  }
  assert.match(logs.join('\n'), /real PostgreSQL\/Redis integration tests were NOT run/i);
});

test('verify full keeps isolated Docker PostgreSQL/Redis, pg tools, migration init, DB test env, and container cleanup', async () => {
  const calls: Array<{ cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const syncCalls: Array<{ cmd: string; args: string[] }> = [];
  const logs: string[] = [];
  const result = await verify({
    args: ['full'],
    containerName: 'memoia-verify-pg-fixture',
    redisContainerName: 'memoia-verify-redis-fixture',
    sourceEnv: {
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/home',
      MEMOIA_TEST_PG_TOOLS: '/fixture/pg/bin',
      MEMOIA_TEST_DATABASE_URL: 'postgresql://should-not-be-used:5432/wrong',
    },
    runCommand: async (cmd, args, cwd, commandEnv) => {
      calls.push({ cmd, args, cwd, env: { ...commandEnv } });
    },
    runSync: (cmd, args) => {
      syncCalls.push({ cmd, args });
      if (cmd === 'docker' && args[0] === 'port' && args[1] === 'memoia-verify-pg-fixture') return { status: 0, stdout: '127.0.0.1:54321\n' };
      if (cmd === 'docker' && args[0] === 'port' && args[1] === 'memoia-verify-redis-fixture') return { status: 0, stdout: '127.0.0.1:63791\n' };
      return { status: 0, stdout: '' };
    },
    sleep: async () => {},
    log: (line) => logs.push(line),
    errorLog: () => {},
  });

  assert.deepEqual(result, { mode: 'full', realDatabaseVerified: true });
  assert.ok(syncCalls.some((c) => c.cmd === '/fixture/pg/bin/pg_dump' && c.args[0] === '--version'));
  assert.ok(syncCalls.some((c) => c.cmd === '/fixture/pg/bin/pg_restore' && c.args[0] === '--version'));
  assert.ok(calls.some((c) => c.cmd === 'docker' && c.args.includes('pgvector/pgvector:pg17')));
  assert.ok(calls.some((c) => c.cmd === 'docker' && c.args.includes('redis:7.4')));
  const initCall = calls.find((c) => c.cmd === 'pnpm' && c.args.includes('scripts/migrate.ts'));
  assert.ok(initCall);
  assert.deepEqual(initCall.args, ['exec', 'tsx', 'scripts/migrate.ts', 'init', '--target', 'postgresql://memoia_local:memoia_local@127.0.0.1:54321/worker_verify']);
  const workerTestCall = calls.find((c) => c.cwd === resolve(root, 'src/worker') && c.cmd === 'pnpm' && c.args[0] === 'test');
  assert.ok(workerTestCall);
  assert.equal(workerTestCall.env.MEMOIA_TEST_DATABASE_URL, 'postgresql://memoia_local:memoia_local@127.0.0.1:54321/worker_verify');
  assert.equal(workerTestCall.env.MEMOIA_HTTP_TEST_DB, 'postgresql://memoia_local:memoia_local@127.0.0.1:54321/worker_verify');
  assert.equal(workerTestCall.env.MEMOIA_TEST_ADMIN_DATABASE_URL, 'postgresql://memoia_local:memoia_local@127.0.0.1:54321/worker_verify');
  assert.equal(workerTestCall.env.MEMOIA_TEST_PG_TOOLS, '/fixture/pg/bin');
  assert.equal(workerTestCall.env.MEMOIA_TEST_REDIS_URL, 'redis://127.0.0.1:63791');
  assert.deepEqual(
    syncCalls.filter((c) => c.cmd === 'docker' && c.args[0] === 'rm'),
    [
      { cmd: 'docker', args: ['rm', '-f', '--volumes', 'memoia-verify-pg-fixture'] },
      { cmd: 'docker', args: ['rm', '-f', '--volumes', 'memoia-verify-redis-fixture'] },
    ],
  );
  assert.match(logs.join('\n'), /Complete verification passed/i);
});

test('verify full skips Docker cleanup if failure happens before starting containers and cleans up started containers on later failure', async () => {
  const preDockerSync: Array<{ cmd: string; args: string[] }> = [];
  await assert.rejects(
    () =>
      verify({
        args: ['full'],
        sourceEnv: { PATH: '/usr/bin:/bin', HOME: '/tmp/home' },
        runCommand: async () => {},
        runSync: (cmd, args) => {
          preDockerSync.push({ cmd, args });
          return { status: 1, stdout: '' };
        },
        log: () => {},
        errorLog: () => {},
      }),
    /pg_dump required/,
  );
  assert.ok(!preDockerSync.some((c) => c.cmd === 'docker'));

  const postDockerSync: Array<{ cmd: string; args: string[] }> = [];
  await assert.rejects(
    () =>
      verify({
        args: ['full'],
        containerName: 'memoia-verify-pg-fail',
        redisContainerName: 'memoia-verify-redis-fail',
        sourceEnv: { PATH: '/usr/bin:/bin', HOME: '/tmp/home', MEMOIA_TEST_PG_TOOLS: '/fixture/pg/bin' },
        runCommand: async (cmd, args) => {
          if (cmd === 'pnpm' && args[0] === 'test') throw new Error('worker test failed');
        },
        runSync: (cmd, args) => {
          postDockerSync.push({ cmd, args });
          if (cmd === 'docker' && args[0] === 'port' && args[1] === 'memoia-verify-pg-fail') return { status: 0, stdout: '127.0.0.1:54322\n' };
          if (cmd === 'docker' && args[0] === 'port' && args[1] === 'memoia-verify-redis-fail') return { status: 0, stdout: '127.0.0.1:63792\n' };
          return { status: 0, stdout: '' };
        },
        sleep: async () => {},
        log: () => {},
        errorLog: () => {},
      }),
    /worker test failed/,
  );
  assert.deepEqual(
    postDockerSync.filter((c) => c.cmd === 'docker' && c.args[0] === 'rm'),
    [
      { cmd: 'docker', args: ['rm', '-f', '--volumes', 'memoia-verify-pg-fail'] },
      { cmd: 'docker', args: ['rm', '-f', '--volumes', 'memoia-verify-redis-fail'] },
    ],
  );
});

test('verify only cleans up PostgreSQL when Redis could not start', async () => {
  const removed: string[][] = [];
  await assert.rejects(verify({
    args: ['full'],
    containerName: 'memoia-verify-pg-started',
    redisContainerName: 'memoia-verify-redis-not-started',
    sourceEnv: { PATH: '/usr/bin:/bin', HOME: '/tmp/home', MEMOIA_TEST_PG_TOOLS: '/fixture/pg/bin' },
    runCommand: async (cmd, args) => {
      if (cmd === 'docker' && args.includes('memoia-verify-redis-not-started')) throw new Error('Redis did not start');
    },
    runSync: (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'rm') removed.push(args);
      return { status: 0, stdout: '' };
    },
    log: () => {},
  }), /Redis did not start/);
  assert.deepEqual(removed, [['rm', '-f', '--volumes', 'memoia-verify-pg-started']]);
});

test('verify recovers the exact container id after an interrupted Docker launch', async () => {
  let label: string | undefined;
  const removed: string[][] = [];
  const id = 'd'.repeat(64);
  await assert.rejects(verify({
    args: ['full'],
    sourceEnv: { PATH: '/usr/bin:/bin', HOME: '/tmp/home', MEMOIA_TEST_PG_TOOLS: '/fixture/pg/bin' },
    runCommand: async (cmd, args) => {
      if (cmd !== 'docker') return;
      label = args[args.indexOf('--label') + 1];
      throw new Error('interrupted after starting container');
    },
    runSync: (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'ps') {
        assert.match(label ?? '', /^memoia\.verify=.+$/);
        assert.deepEqual(args, ['ps', '-aq', '--no-trunc', '--filter', `label=${label}`]);
        return { status: 0, stdout: id + '\n' };
      }
      if (cmd === 'docker' && args[0] === 'rm') removed.push(args);
      return { status: 0, stdout: '' };
    },
    log: () => {},
  }), /interrupted after starting container/);
  assert.deepEqual(removed, [['rm', '-f', '--volumes', id]]);
});

test('verify CLI rejects invalid mode without invoking docker', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'memoia-verify-cli-'));
  try {
    const marker = resolve(dir, 'docker-called');
    const dockerShim = resolve(dir, 'docker');
    writeFileSync(dockerShim, `#!/bin/sh\necho called > ${JSON.stringify(marker)}\nexit 99\n`);
    chmodSync(dockerShim, 0o755);
    const r = run('scripts/verify.ts', ['invalid'], undefined, { PATH: `${dir}:${process.env.PATH}` });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Usage: verify\.ts offline\|full/);
    assert.throws(() => readFileSync(marker, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('test-push push defaults to offline verification with no Docker and passes offline proof', () => {
  const sha = '1'.repeat(40);
  const base = '2'.repeat(40);
  const calls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const logs: string[] = [];
  testPush({
    args: ['push'],
    env: { PATH: '/usr/bin:/bin' },
    runCommand: (cmd, args, options) => {
      calls.push({ cmd, args, env: options?.env });
      if (cmd === 'git' && args[0] === 'config') return '.githooks';
      if (cmd === 'git' && args[0] === 'status') return '';
      if (cmd === 'git' && args[0] === 'rev-parse') return sha;
      if (cmd === 'git' && args[0] === 'ls-remote') return `${base}\trefs/heads/test`;
      return '';
    },
    log: (line) => logs.push(line),
  });

  const verifyCall = calls.find((c) => c.cmd === 'src/worker/node_modules/.bin/tsx');
  assert.deepEqual(verifyCall?.args, ['scripts/verify.ts', 'offline']);
  assert.ok(!calls.some((c) => c.cmd === 'docker' || c.args.includes('full')));
  const pushCall = calls.find((c) => c.cmd === 'git' && c.args[0] === 'push');
  assert.deepEqual(pushCall?.args, ['push', 'origin', 'HEAD:refs/heads/test']);
  assert.equal(pushCall?.env?.JIANIFY_TEST_LOCAL_CI_PROOF, `${sha}:${base}:offline`);
  assert.match(logs.join('\n'), /real PostgreSQL\/Redis integration tests will NOT run/i);
});

test('test-push push --full explicitly runs full real-DB verification and passes full proof', () => {
  const sha = '3'.repeat(40);
  const base = '4'.repeat(40);
  const calls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  testPush({
    args: ['push', '--full'],
    env: { PATH: '/usr/bin:/bin' },
    runCommand: (cmd, args, options) => {
      calls.push({ cmd, args, env: options?.env });
      if (cmd === 'git' && args[0] === 'config') return '.githooks';
      if (cmd === 'git' && args[0] === 'status') return '';
      if (cmd === 'git' && args[0] === 'rev-parse') return sha;
      if (cmd === 'git' && args[0] === 'ls-remote') return `${base}\trefs/heads/test`;
      return '';
    },
    log: () => {},
  });

  const verifyCall = calls.find((c) => c.cmd === 'src/worker/node_modules/.bin/tsx');
  assert.deepEqual(verifyCall?.args, ['scripts/verify.ts', 'full']);
  const pushCall = calls.find((c) => c.cmd === 'git' && c.args[0] === 'push');
  assert.deepEqual(pushCall?.args, ['push', 'origin', 'HEAD:refs/heads/test']);
  assert.equal(pushCall?.env?.JIANIFY_TEST_LOCAL_CI_PROOF, `${sha}:${base}:full`);
});

test('test-push push blocks git push when hook, worktree, fast-forward, verify, candidate identity, or args fail', () => {
  const sha = '5'.repeat(40);
  const base = '6'.repeat(40);
  const scenarios: Array<{
    name: string;
    args: string[];
    pattern: RegExp;
    handler: (cmd: string, args: string[], state: { verified: boolean }) => string;
  }> = [
    {
      name: 'hook not installed',
      args: ['push'],
      pattern: /Install hook first/,
      handler: (cmd, args) => (cmd === 'git' && args[0] === 'config' ? '' : ''),
    },
    {
      name: 'dirty worktree',
      args: ['push'],
      pattern: /clean worktree/,
      handler: (cmd, args) => {
        if (cmd === 'git' && args[0] === 'config') return '.githooks';
        if (cmd === 'git' && args[0] === 'status') return ' M scripts/verify.ts';
        return '';
      },
    },
    {
      name: 'non-fast-forward remote test branch',
      args: ['push'],
      pattern: /not ancestor/,
      handler: (cmd, args) => {
        if (cmd === 'git' && args[0] === 'config') return '.githooks';
        if (cmd === 'git' && args[0] === 'status') return '';
        if (cmd === 'git' && args[0] === 'rev-parse') return sha;
        if (cmd === 'git' && args[0] === 'ls-remote') return `${base}\trefs/heads/test`;
        if (cmd === 'git' && args[0] === 'merge-base') throw new Error('git failed: not ancestor');
        return '';
      },
    },
    {
      name: 'offline verification failure',
      args: ['push'],
      pattern: /offline verification failed/,
      handler: (cmd, args) => {
        if (cmd === 'git' && args[0] === 'config') return '.githooks';
        if (cmd === 'git' && args[0] === 'status') return '';
        if (cmd === 'git' && args[0] === 'rev-parse') return sha;
        if (cmd === 'git' && args[0] === 'ls-remote') return `${base}\trefs/heads/test`;
        if (cmd === 'src/worker/node_modules/.bin/tsx') throw new Error('offline verification failed');
        return '';
      },
    },
    {
      name: 'full verification failure',
      args: ['push', '--full'],
      pattern: /full verification failed/,
      handler: (cmd, args) => {
        if (cmd === 'git' && args[0] === 'config') return '.githooks';
        if (cmd === 'git' && args[0] === 'status') return '';
        if (cmd === 'git' && args[0] === 'rev-parse') return sha;
        if (cmd === 'git' && args[0] === 'ls-remote') return `${base}\trefs/heads/test`;
        if (cmd === 'src/worker/node_modules/.bin/tsx') throw new Error('full verification failed');
        return '';
      },
    },
    {
      name: 'candidate HEAD changed during verification',
      args: ['push'],
      pattern: /Candidate changed during verification/,
      handler: (cmd, args, state) => {
        if (cmd === 'git' && args[0] === 'config') return '.githooks';
        if (cmd === 'git' && args[0] === 'status') return '';
        if (cmd === 'git' && args[0] === 'rev-parse') return state.verified ? '7'.repeat(40) : sha;
        if (cmd === 'git' && args[0] === 'ls-remote') return `${base}\trefs/heads/test`;
        if (cmd === 'src/worker/node_modules/.bin/tsx') {
          state.verified = true;
          return '';
        }
        return '';
      },
    },
    {
      name: 'unknown push option',
      args: ['push', '--skip-checks'],
      pattern: /Usage: test-push\.ts install\|push \[--full\]\|check/,
      handler: () => '',
    },
  ];

  for (const scenario of scenarios) {
    const pushed: string[][] = [];
    const state = { verified: false };
    assert.throws(
      () =>
        testPush({
          args: scenario.args,
          env: { PATH: '/usr/bin:/bin' },
          runCommand: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'push') pushed.push(args);
            return scenario.handler(cmd, args, state);
          },
          log: () => {},
        }),
      scenario.pattern,
      scenario.name,
    );
    assert.deepEqual(pushed, [], `${scenario.name} must not invoke git push`);
  }
});

test('test-push check validates same-round proof modes, candidate match, and fast-forward ancestry', () => {
  const sha = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const stdin = `refs/heads/feature/mvp ${sha} refs/heads/test ${base}\n`;
  const runGit = (override: (args: string[]) => string | undefined = () => undefined) => (cmd: string, args: string[]) => {
    assert.equal(cmd, 'git');
    const custom = override(args);
    if (custom !== undefined) return custom;
    if (args[0] === 'status') return '';
    if (args[0] === 'rev-parse') return sha;
    if (args[0] === 'merge-base') return '';
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  };

  for (const mode of ['offline', 'full'] as const) {
    testPush({
      args: ['check'],
      stdin,
      env: { JIANIFY_TEST_LOCAL_CI_PROOF: `${sha}:${base}:${mode}` },
      runCommand: runGit(),
    });
  }

  for (const badProof of [undefined, `${sha}:${base}`, `${sha}:${base}:skip`, `${'c'.repeat(40)}:${base}:offline`, `${sha}:${'d'.repeat(40)}:offline`]) {
    assert.throws(
      () =>
        testPush({
          args: ['check'],
          stdin,
          env: badProof === undefined ? {} : { JIANIFY_TEST_LOCAL_CI_PROOF: badProof },
          runCommand: runGit(),
        }),
      /Run scripts\/test-push\.ts push/,
    );
  }

  assert.throws(
    () =>
      testPush({
        args: ['check'],
        stdin,
        env: { JIANIFY_TEST_LOCAL_CI_PROOF: `${sha}:${base}:offline` },
        runCommand: runGit((args) => (args[0] === 'status' ? ' M scripts/verify.ts' : undefined)),
      }),
    /clean worktree/,
  );

  assert.throws(
    () =>
      testPush({
        args: ['check'],
        stdin,
        env: { JIANIFY_TEST_LOCAL_CI_PROOF: `${sha}:${base}:offline` },
        runCommand: runGit((args) => {
          if (args[0] === 'merge-base') throw new Error('non-fast-forward');
          return undefined;
        }),
      }),
    /non-fast-forward/,
  );
});
