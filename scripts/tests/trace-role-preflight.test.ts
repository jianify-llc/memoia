import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testTraceRole } from '../../deploy/test-trace-role.js';

test('Test preflight reads only the selected binding and validates role without returning responses', async () => {
  const id = 'a'.repeat(32), config = { env: { test: { name: 'memoia-test', hyperdrive: [{ binding: 'HYPERDRIVE', id }] } } };
  const paths: string[] = [];
  const settings = { bindings: [{ name: 'HYPERDRIVE', type: 'hyperdrive', id }] };
  const hyperdrive = { id, caching: { disabled: true }, origin: { user: 'runtime_test', password: 'never-output' } };
  const run = (s: any, h: any) => testTraceRole(config, async (path) => { paths.push(path); return path.includes('/settings') ? s : h; });
  assert.equal(await run(settings, hyperdrive), 'runtime_test');
  assert.deepEqual(paths, ['/workers/scripts/memoia-test/settings', `/hyperdrive/configs/${id}`]);
  await assert.rejects(run({ bindings: [...settings.bindings, ...settings.bindings] }, hyperdrive));
  await assert.rejects(run(settings, { ...hyperdrive, caching: { disabled: false } }));
  await assert.rejects(run(settings, { ...hyperdrive, origin: { user: 'bad\nrole' } }));
  await assert.rejects(testTraceRole({ env: { test: { ...config.env.test, name: 'other' } } }, async () => ({})));
});
