import assert from 'node:assert/strict';
import test from 'node:test';
import worker from './worker.mjs';

test('health requires the database to match the configured environment', async () => {
  const request = new Request('https://hr.example/healthz');
  const db = (name) => ({
    prepare: () => ({ first: async () => name ? { name } : null }),
  });
  for (const [environment, marker, status] of [
    ['staging', 'staging', 200], ['production', 'staging', 503],
    ['staging', null, 503], [undefined, 'staging', 503],
  ]) {
    const response = await worker.fetch(request, { HR_ENVIRONMENT: environment, HR_DB: db(marker) });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { ready: status === 200 });
  }
});

test('the foundation accepts no attendance writes', async () => {
  const response = await worker.fetch(new Request('https://hr.example/attendance', { method: 'POST' }), {});
  assert.equal(response.status, 404);
});
