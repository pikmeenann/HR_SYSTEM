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

test('LINE identity determines the employee and a requested employee code is ignored', async (t) => {
  const employee = { employee_code: 'MOCK-01', payroll_group: 'office', role: 'STAFF', home_branch_id: 'OFFICE' };
  const matchedIds = [];
  const env = {
    HR_ENVIRONMENT: 'staging',
    LINE_LOGIN_CHANNEL_ID: '1234',
    HR_DB: {
      prepare(sql) {
        if (sql.includes('database_environment')) return { first: async () => ({ name: 'staging' }) };
        assert.match(sql, /WHERE line_user_id = \? AND active = 1/);
        return { bind(id) { matchedIds.push(id); return { first: async () => id === 'mock-line' ? employee : null }; } };
      },
    },
  };
  let identity = { sub: 'mock-line', aud: '1234', iss: 'https://access.line.me', exp: Date.now() / 1000 + 60 };
  const verify = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.line.me/oauth2/v2.1/verify');
    assert.equal(options.headers['Content-Type'], 'application/x-www-form-urlencoded');
    const fields = new URLSearchParams(options.body);
    assert.equal(fields.get('client_id'), '1234');
    assert.equal(fields.get('id_token'), 'test-token');
    return Response.json(identity);
  });
  const url = 'https://hr.example/api/me?employee_code=OTHER';
  const request = new Request(url, { headers: { Authorization: 'Bearer test-token' } });
  assert.equal((await worker.fetch(new Request(url), env)).status, 401);
  assert.equal((await worker.fetch(request, { ...env, LINE_LOGIN_CHANNEL_ID: undefined })).status, 503);
  assert.equal(verify.mock.callCount(), 0);
  const result = await worker.fetch(request, env);
  assert.deepEqual(await result.json(), { employee });
  assert.deepEqual(matchedIds, ['mock-line']);
  identity = { ...identity, sub: 'unregistered' };
  assert.equal((await worker.fetch(request, env)).status, 403);
  identity = { ...identity, aud: 'other-channel' };
  assert.equal((await worker.fetch(request, env)).status, 401);
  identity = { ...identity, aud: '1234', exp: 1 };
  assert.equal((await worker.fetch(request, env)).status, 401);
  assert.deepEqual(matchedIds, ['mock-line', 'unregistered']);
});

test('the LIFF sign-in page is only enabled for the configured staging app', async () => {
  const request = new Request('https://hr.example/liff/');
  const config = { HR_ENVIRONMENT: 'staging', HR_LIFF_ID: '1234-test' };
  const page = await worker.fetch(request, config);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /liffId: "1234-test"/);
  assert.equal((await worker.fetch(request, { ...config, HR_ENVIRONMENT: 'production' })).status, 404);
  assert.equal((await worker.fetch(request, { ...config, HR_LIFF_ID: '</script>' })).status, 404);
});
