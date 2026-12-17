import { readFileSync, appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configuredHyperdrive, verifyHyperdrive } from './hyperdrive.js';

export async function testTraceRole(config: any, get: (path: string) => Promise<any>): Promise<string> {
  const selected = config?.env?.test;
  if (selected?.name !== 'memoia-test') throw new Error('Invalid Test Worker identity');
  const id = configuredHyperdrive(selected);
  const settings = await get(`/workers/scripts/${encodeURIComponent(selected.name)}/settings`);
  const hyperdrive = await get(`/hyperdrive/configs/${id}`);
  verifyHyperdrive(settings, hyperdrive, id);
  const role = hyperdrive?.origin?.user;
  if (typeof role !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error('Invalid Hyperdrive origin role');
  return role;
}

async function main() {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID, token = process.env.CLOUDFLARE_API_TOKEN, output = process.env.GITHUB_OUTPUT;
  if (!account || !/^[a-f0-9]{32}$/.test(account) || !token || !output) throw new Error('Missing preflight configuration');
  const config = JSON.parse(readFileSync(resolve(import.meta.dirname, '../src/worker/wrangler.jsonc'), 'utf8'));
  const role = await testTraceRole(config, async (path) => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error('Cloudflare preflight read failed');
    const body = await response.json() as any;
    if (!body?.success || !body.result) throw new Error('Cloudflare preflight result invalid');
    return body.result;
  });
  appendFileSync(output, `runtime_role=${role}\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(() => { process.stderr.write('Test Hyperdrive preflight failed\n'); process.exitCode = 1; });
