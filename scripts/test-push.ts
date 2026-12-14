import { spawnSync } from 'node:child_process';
import { chmodSync, readdirSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type VerifyMode = 'offline' | 'full';

export interface TestPushRunOptions {
  capture?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface TestPushSyncResult {
  status: number | null;
  stdout: string;
  stderr?: string;
  error?: Error;
}

export interface TestPushOptions {
  args?: string[];
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  runCommand?: (cmd: string, args: string[], options?: TestPushRunOptions) => string;
  spawnConfig?: (cmd: string, args: string[]) => TestPushSyncResult;
  chmod?: (path: string, mode: number) => void;
  exists?: (path: string) => boolean;
  readdir?: (path: string) => string[];
  log?: (message: string) => void;
}

const root = resolve(import.meta.dirname, '..');
const zero = '0'.repeat(40);
const usage = 'Usage: test-push.ts install|push [--full]|check';

export function testPush(options: TestPushOptions = {}) {
  const args = options.args ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const log = options.log ?? ((message: string) => console.log(message));
  const run = options.runCommand ?? ((cmd: string, cmdArgs: string[], runOptions: TestPushRunOptions = {}) => {
    const r = spawnSync(cmd, cmdArgs, {
      cwd: root,
      env: runOptions.env ?? env,
      encoding: 'utf8',
      stdio: runOptions.capture ? 'pipe' : 'inherit',
      timeout: 1_230_000,
    });
    if (r.status !== 0) throw new Error(`${cmd} failed: ${r.error?.message ?? r.stderr ?? r.status}`);
    return r.stdout?.trim() ?? '';
  });
  const spawnConfig = options.spawnConfig ?? ((cmd: string, cmdArgs: string[]): TestPushSyncResult => {
    const r = spawnSync(cmd, cmdArgs, { cwd: root, env, encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
  });
  const chmod = options.chmod ?? chmodSync;
  const exists = options.exists ?? existsSync;
  const readdir = options.readdir ?? ((dir: string) => readdirSync(dir));
  const git = (...gitArgs: string[]) => run('git', gitArgs, { capture: true });

  function clean() {
    if (git('status', '--porcelain')) throw new Error('Test push requires a clean worktree');
    return git('rev-parse', 'HEAD');
  }

  function check(input: string) {
    for (const line of input.trim().split('\n').filter(Boolean)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length !== 4) throw new Error('Invalid push input');
      const [, sha, dest, base] = fields;
      if (dest !== 'refs/heads/test') continue;
      if (![sha, base].every((x) => /^[a-f0-9]{40}$/.test(x)) || sha === zero || clean() !== sha) {
        throw new Error('Invalid Test candidate');
      }
      const proof = env.JIANIFY_TEST_LOCAL_CI_PROOF;
      if (proof !== `${sha}:${base}:offline` && proof !== `${sha}:${base}:full`) {
        throw new Error('Run scripts/test-push.ts push');
      }
      if (base !== zero) git('merge-base', '--is-ancestor', base, sha);
    }
  }

  const action = args[0];
  if (action === 'check' && args.length === 1) {
    check(options.stdin ?? readFileSync(0, 'utf8'));
  } else if (action === 'install' && args.length === 1) {
    const config = spawnConfig('git', ['config', '--get', 'core.hooksPath']);
    if (![0, 1].includes(config.status ?? -1)) throw new Error('Cannot read hooksPath');
    const current = config.stdout.trim();
    if (current && current !== '.githooks') throw new Error('Existing hook manager; integrate manually');
    const hooks = resolve(root, git('rev-parse', '--git-path', 'hooks'));
    if (!current && exists(hooks) && readdir(hooks).some((x) => !x.endsWith('.sample'))) {
      throw new Error('Existing hooks; integrate manually');
    }
    chmod(resolve(root, '.githooks/pre-push'), 0o755);
    git('config', '--local', 'core.hooksPath', '.githooks');
  } else if (action === 'push') {
    let verifyMode: VerifyMode;
    if (args.length === 1) verifyMode = 'offline';
    else if (args.length === 2 && args[1] === '--full') verifyMode = 'full';
    else throw new Error(usage);

    if (git('config', '--get', 'core.hooksPath') !== '.githooks') throw new Error('Install hook first');
    const sha = clean();
    const remote = git('ls-remote', 'origin', 'refs/heads/test');
    const base = remote ? remote.split(/\s+/)[0] : zero;
    if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('Invalid remote Test SHA');
    if (base !== zero) {
      git('fetch', '--no-tags', 'origin', 'test');
      git('merge-base', '--is-ancestor', base, sha);
    }
    if (verifyMode === 'offline') {
      log(`[test-push] Verifying candidate ${sha} in offline mode (no Docker; real PostgreSQL/Redis integration tests will NOT run). Pass --full after Docker authorization for complete real-database verification.`);
    } else {
      log(`[test-push] Verifying candidate ${sha} in full mode (isolated Docker PostgreSQL/Redis required).`);
    }
    run('src/worker/node_modules/.bin/tsx', ['scripts/verify.ts', verifyMode], { env });
    if (clean() !== sha) throw new Error('Candidate changed during verification');
    run('git', ['push', 'origin', 'HEAD:refs/heads/test'], {
      env: { ...env, JIANIFY_TEST_LOCAL_CI_PROOF: `${sha}:${base}:${verifyMode}` },
    });
  } else {
    throw new Error(usage);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.dirname, 'test-push.ts')) {
  try { testPush(); } catch (error) { console.error(error); process.exitCode = 1; }
}
