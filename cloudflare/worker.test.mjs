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

test('staging attendance persists exactly one event per action and recovers retries', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./migrations/0001_attendance_foundation.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO database_environment VALUES(1,'staging'); INSERT INTO branches (branch_id,name) VALUES('TEST-OFFICE','Test'); INSERT INTO employees VALUES('TEST-001','mock-line','office','STAFF','TEST-OFFICE',1)");
  db.exec(readFileSync(new URL('./migrations/0003_staging_attendance_evidence.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0004_checkout_requests.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0005_employee_applications.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0006_application_approval.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO employees VALUES('TEST-OWNER','owner-line','office','OWNER','TEST-OFFICE',1),('TEST-MANAGER','manager-line','retail','MANAGER','TEST-OFFICE',1)");
  const env = {
    HR_ENVIRONMENT: 'staging',
    LINE_LOGIN_CHANNEL_ID: '1234',
    HR_DB: { prepare(sql) {
      const statement = db.prepare(sql);
      const wrap = (...args) => ({ first: async () => statement.get(...args), all: async () => ({ results: statement.all(...args) }), run: async () => ({ meta: statement.run(...args) }) });
      return { ...wrap(), bind: wrap };
    } },
  };
  t.mock.method(globalThis, 'fetch', async (_url, options) => Response.json({
    sub: { 'owner-token': 'owner-line', 'manager-token': 'manager-line', 'applicant-token': 'applicant-line' }[new URLSearchParams(options.body).get('id_token')] || 'mock-line', aud: '1234', iss: 'https://access.line.me', exp: Date.now() / 1000 + 60,
  }));
  const write = (action, key, overrides = {}, evidence = {}) => worker.fetch(new Request('https://hr.example/api/staging/attendance', {
    method: 'POST', headers: { Authorization: 'Bearer test-token' },
    body: JSON.stringify({ action, key, latitude: 14.084009, longitude: 100.6294454, accuracy: 10, selfie: '/9j/2Q==', ...evidence }),
  }), { ...env, ...overrides });
  const checkIn = '00000000-0000-0000-0000-000000000001';
  const checkOut = '00000000-0000-0000-0000-000000000002';
  assert.equal((await write('CHECK_OUT', checkOut)).status, 409);
  assert.equal((await write('CHECK_IN', checkIn, {}, { latitude: 14.1 })).status, 422);
  assert.equal((await write('CHECK_IN', checkIn, {}, { selfie: '' })).status, 422);
  assert.equal((await write('CHECK_IN', checkIn, {}, { accuracy: 110 })).status, 422);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T12:00:00Z') });
  const first = await write('CHECK_IN', checkIn);
  assert.equal(first.status, 200);
  const retry = await write('CHECK_IN', checkIn);
  assert.deepEqual(await retry.json(), await first.json());
  assert.equal((await write('CHECK_IN', checkOut)).status, 409);
  t.mock.timers.setTime(Date.parse('2026-12-08T18:00:00Z'));
  const early = await write('CHECK_OUT', checkOut);
  assert.equal(early.status, 409);
  const warning = await early.json();
  assert.equal(warning.error, 'confirm_early_checkout');
  assert.equal(warning.remaining_minutes, 180);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attendance_events').get().n, 1);
  assert.equal((await write('CHECK_OUT', checkOut, {}, { confirmedCheckIn: 'other' })).status, 409);
  const overnight = await write('CHECK_OUT', checkOut, {}, { confirmedCheckIn: warning.check_in_id });
  assert.equal(overnight.status, 200);
  assert.equal((await overnight.json()).event.work_date, '2026-12-08');
  assert.equal(db.prepare('SELECT count(*) AS n FROM attendance_events WHERE latitude IS NOT NULL AND selfie_jpeg_base64 IS NOT NULL').get().n, 2);
  t.mock.timers.setTime(Date.parse('2026-12-09T03:00:00Z'));
  const next = await write('CHECK_IN', '00000000-0000-0000-0000-000000000003');
  assert.equal(next.status, 200);
  assert.equal((await next.json()).event.work_date, '2026-12-09');
  t.mock.timers.setTime(Date.parse('2026-12-09T12:00:00Z'));
  assert.equal((await write('CHECK_OUT', '00000000-0000-0000-0000-000000000004')).status, 200);
  assert.equal((await write('CHECK_IN', checkIn, { HR_ENVIRONMENT: 'production' })).status, 404);
  const api = (path, token, data) => worker.fetch(new Request('https://hr.example/api/staging/' + path, {
    method: data ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token },
    ...(data ? { body: JSON.stringify(data) } : {}),
  }), { ...env, HR_RETAIL_MANAGER_CODES: 'TEST-MANAGER' });
  t.mock.timers.setTime(Date.parse('2026-12-10T01:00:00Z'));
  const forgotten = await write('CHECK_IN', '00000000-0000-0000-0000-000000000005');
  const event = (await forgotten.json()).event;
  t.mock.timers.setTime(Date.parse('2026-12-10T14:00:00Z'));
  const statusResult = await worker.fetch(new Request('https://hr.example/api/me', { headers: { Authorization: 'Bearer test-token' } }),env);
  const status = await statusResult.json();
  assert.equal(status.officeSchedule.kind, 'standard');
  assert.equal(status.officeSchedule.startTime, '07:30');
  assert.equal(status.officeSchedule.endTime, '16:30');
  assert.equal(status.officeSchedule.breakMinutes, 60);
  assert.equal(status.latestAttendance.action, 'CHECK_IN');
  const registration = await (await api('registration', 'applicant-token')).json();
  assert.deepEqual(registration.options.slice(0, 4).map(option => option.option_id),
    ['test-office', 'TEST-P CL', 'TEST-P LP', 'TEST-P PK']);
  assert.equal(registration.options[0].label, 'ออฟฟิศ');
  assert.equal(db.prepare('SELECT employer_code FROM registration_options WHERE option_id = ?').get('test-office').employer_code, null);
  const application = {
    firstName: 'Test', lastName: 'Applicant', nickname: 'Tester', option: 'test-office',
    documentType: 'passport', documentBase64: btoa('%PDF-1.7 test'),
  };
  assert.equal((await api('registration', 'applicant-token', { ...application, birthDate: '2026-02-30' })).status, 400);
  const applied = await (await api('registration', 'applicant-token', application)).json();
  assert.equal(applied.application.status, 'PENDING');
  assert.deepEqual(await (await api('registration', 'applicant-token', application)).json(), applied);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM employee_applications').get().count, 1);
  assert.deepEqual(Object.keys(applied.application).sort(), ['application_id', 'status']);
  const applicantCheckIn = () => worker.fetch(new Request('https://hr.example/api/staging/attendance', {
    method: 'POST', headers: { Authorization: 'Bearer applicant-token' },
    body: JSON.stringify({ action: 'CHECK_IN', key: '00000000-0000-0000-0000-000000000099', latitude:14.084009, longitude:100.6294454, accuracy:10, selfie:'/9j/2Q==' }),
  }), env);
  assert.equal((await applicantCheckIn()).status, 403);
  const managerQueue = await (await api('application-review', 'manager-token')).json();
  assert.deepEqual(managerQueue.applications, []);
  const decisionInput = {id:applied.application.application_id,decision:'APPROVED'};
  assert.equal((await api('application-review', 'manager-token', decisionInput)).status, 409);
  const ownerQueue = await (await api('application-review', 'owner-token')).json();
  assert.equal(ownerQueue.applications[0].label, 'ออฟฟิศ');
  assert.equal((await api('application-review', 'owner-token', decisionInput)).status, 200);
  assert.equal((await api('application-review', 'owner-token', decisionInput)).status, 409);
  assert.equal((await applicantCheckIn()).status, 200);
  const submitted = await api('checkout-request', 'test-token', {checkoutTime:'2026-12-10T19:00',reason:'Forgot to clock out'});
  assert.deepEqual(await submitted.json(), {decision:'PENDING'});
  assert.equal(db.prepare("SELECT count(*) AS n FROM attendance_events WHERE event_id LIKE 'REQUEST-%'").get().n, 0);
  assert.equal((await api('checkout-review', 'test-token')).status, 403);
  assert.deepEqual((await (await api('checkout-review', 'manager-token')).json()).requests, []);
  const decision = {id:event.event_id,decision:'APPROVED'};
  assert.equal((await api('checkout-review', 'manager-token', decision)).status, 409);
  assert.equal((await (await api('checkout-review', 'owner-token')).json()).requests[0].decision, 'PENDING');
  assert.equal((await api('checkout-review', 'owner-token', decision)).status, 200);
  assert.equal((await api('checkout-review', 'owner-token', decision)).status, 409);
  assert.equal(db.prepare("SELECT recorded_at FROM attendance_events WHERE event_id LIKE 'REQUEST-%'").get().recorded_at, '2026-12-10T12:00:00.000Z');
});

test('the welcome follows device and saved language while keeping the employee team', async () => {
  const { runInNewContext } = await import('node:vm');
  const page = await worker.fetch(new Request('https://hr.example/liff/'), {
    HR_ENVIRONMENT: 'staging', HR_LIFF_ID: '1234-test',
  });
  const script = (await page.text()).match(/<script>([\s\S]+)<\/script>/)[1];
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, {
      addEventListener(name, handler) { this[name] = handler; },
    });
    return elements.get(id);
  };
  const saved = [];
  runInNewContext(script + "\ngreetEmployee({ payroll_group: 'office' });", {
    document: { getElementById: get, querySelector: get },
    navigator: { languages: ['lo-LA', 'en'] },
    Math: { floor: Math.floor, random: () => 0.5 },
    localStorage: { getItem: () => null, setItem: (...pair) => saved.push(pair) },
  });
  assert.match(get('greeting').textContent, /ທີມຫ້ອງການ/);
  assert.match(get('welcome-note').textContent, /ຮອຍຍິ້ມ/);
  const selector = get('welcome-language');
  selector.value = 'my';
  selector.change();
  assert.match(get('greeting').textContent, /ရုံးအဖွဲ့/);
  assert.match(get('welcome-note').textContent, /အပြုံး/);
  assert.deepEqual(saved, [['hr-welcome-language', 'my']]);
});
