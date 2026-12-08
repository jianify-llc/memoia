import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from '../../src/worker/node_modules/yaml/dist/index.js';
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
    const [migrate, deploy] = steps.slice(recheck + 1);
    assert.equal(job.environment, stage);
    assert.deepEqual(job.concurrency, { group: `memoia-${stage}-deployment`, 'cancel-in-progress': false });
    assert.deepEqual(migrate, {
      name: 'Migrate database',
      id: 'migrate',
      env: { DATABASE_URL_POOLER: '${{ secrets.DATABASE_URL_POOLER }}' },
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
