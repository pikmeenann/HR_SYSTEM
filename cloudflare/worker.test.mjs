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
        if (sql.includes('sqlite_schema')) return { first: async () => null };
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
  db.exec("INSERT INTO database_environment VALUES(1,'staging'); INSERT INTO branches (branch_id,name) VALUES('TEST-OFFICE','Test'); INSERT INTO employees (employee_code,line_user_id,payroll_group,role,home_branch_id,active) VALUES('TEST-001','mock-line','office','STAFF','TEST-OFFICE',1)");
  db.exec(readFileSync(new URL('./migrations/0003_staging_attendance_evidence.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0004_checkout_requests.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0005_employee_applications.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0006_application_approval.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0007_legacy_roster_preview.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0008_published_shifts.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0009_leave_requests.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0010_leave_across_years.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0011_staff_access_history.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0012_attendance_adjustments.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0017_leave_approval_routing.sql',import.meta.url),'utf8'));
  db.exec(readFileSync(new URL('./migrations/0018_registration_mobile_office_gps.sql',import.meta.url),'utf8'));
  db.exec(readFileSync(new URL('./migrations/0019_registration_nationality_address.sql',import.meta.url),'utf8'));
  db.exec(readFileSync(new URL('./migrations/0024_office_staff_numbers.sql',import.meta.url),'utf8'));
  db.exec("INSERT INTO legacy_roster_preview VALUES ('LEGACY-1','HQ','สำนักงานใหญ่',1,'Example','Person','Tester',1)");
  db.exec("INSERT INTO employees (employee_code,line_user_id,payroll_group,role,home_branch_id,active) VALUES('TEST-OWNER','owner-line','office','OWNER','TEST-OFFICE',1),('TEST-MANAGER','manager-line','retail','MANAGER','TEST-OFFICE',1)");
  const env = {
    HR_ENVIRONMENT: 'staging',
    HR_STAFF_ROLLOUT: 'full',
    LINE_LOGIN_CHANNEL_ID: '1234',
    HR_DB: { async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }, prepare(sql) {
      const statement = db.prepare(sql);
      const wrap = (...args) => ({ first: async () => statement.get(...args), all: async () => ({ results: statement.all(...args) }), run: async () => ({ meta: statement.run(...args) }) });
      return { ...wrap(), bind: wrap };
    } },
  };
  t.mock.method(globalThis, 'fetch', async (_url, options) => Response.json({
    sub: { 'owner-token': 'owner-line', 'manager-token': 'manager-line', 'applicant-token': 'applicant-line',
      'retail-token': 'retail-line', 'manager-two-token': 'manager-two-line', 'office-lead-token': 'office-lead-line' }[new URLSearchParams(options.body).get('id_token')] || 'mock-line', aud: '1234', iss: 'https://access.line.me', exp: Date.now() / 1000 + 60,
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
  const firstGreeting = (await first.clone().json()).appreciation;
  assert.ok(firstGreeting.message);
  assert.deepEqual(firstGreeting.occasions, []);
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
  const overnightResult = await overnight.json();
  assert.equal(overnightResult.event.work_date, '2026-12-08');
  assert.match(overnightResult.appreciation.message, /พัก|กลับบ้าน|กลับถึงบ้าน|เดินทาง|ขอบคุณ/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attendance_events WHERE latitude IS NOT NULL AND selfie_jpeg_base64 IS NOT NULL').get().n, 2);
  t.mock.timers.setTime(Date.parse('2026-12-09T03:00:00Z'));
  const next = await write('CHECK_IN', '00000000-0000-0000-0000-000000000003');
  assert.equal(next.status, 200);
  const nextResult = await next.json();
  assert.equal(nextResult.event.work_date, '2026-12-09');
  assert.notEqual(nextResult.appreciation.message, firstGreeting.message);
  t.mock.timers.setTime(Date.parse('2026-12-09T12:00:00Z'));
  assert.equal((await write('CHECK_OUT', '00000000-0000-0000-0000-000000000004')).status, 200);
  assert.equal((await write('CHECK_IN', checkIn, { HR_ENVIRONMENT: 'production' })).status, 404);
  const api = (path, token, data) => worker.fetch(new Request('https://hr.example/api/staging/' + path, {
    method: data ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token },
    ...(data ? { body: JSON.stringify(data) } : {}),
  }), { ...env, HR_RETAIL_MANAGER_CODES: 'TEST-MANAGER,TEST-MANAGER-2' });
  const preview = token => worker.fetch(new Request('https://hr.example/api/staging/legacy-roster-preview', {
    headers: { Authorization: 'Bearer ' + token },
  }), env);
  assert.equal((await preview('test-token')).status, 403);
  db.exec("INSERT INTO legacy_roster_reviewer VALUES (1,'TEST-MANAGER','manager-line')");
  assert.equal((await preview('owner-token')).status, 403);
  const schedule = await (await api('my-schedule?month=2026-12', 'test-token')).json();
  assert.equal(schedule.source, 'office_default');
  assert.equal(schedule.days.at(0).workDate, '2026-11-26');
  assert.equal(schedule.days.at(-1).workDate, '2026-12-25');
  assert.equal(schedule.days.length, 30);
  t.mock.timers.setTime(Date.parse('2026-12-25T17:00:00Z'));
  const currentSchedule = await (await api('my-schedule', 'test-token')).json();
  assert.equal(currentSchedule.month, '2027-01');
  assert.equal(currentSchedule.days[0].workDate, '2026-12-26');
  t.mock.timers.setTime(Date.parse('2026-12-09T12:00:00Z'));
  assert.deepEqual(schedule.days.find(day => day.workDate === '2026-12-07'), {
    kind: 'standard', workDate: '2026-12-07', startTime: '07:30', endTime: '16:30', breakMinutes: 60,
  });
  assert.equal(schedule.days.find(day => day.workDate === '2026-12-05').kind, 'holiday');
  assert.equal(schedule.days.find(day => day.workDate === '2026-12-06').kind, 'sunday');
  assert.equal((await api('my-schedule?month=2026-13', 'test-token')).status, 400);
  assert.equal((await api('my-schedule?month=2026-12', 'owner-token')).status, 403);
  assert.equal((await api('my-schedule?month=2030-01', 'test-token')).status, 400);
  const shift = db.prepare("INSERT INTO published_shifts VALUES (?, 'TEST-001', 'TEST-OFFICE', ?, 'shift', unixepoch(?), unixepoch(?), 60, 'TEST-OWNER')");
  shift.run('overnight', '2026-12-06', '2026-12-06 13:00Z', '2026-12-06 19:00Z');
  assert.throws(() => shift.run('overlapping', '2026-12-07', '2026-12-06 18:30Z', '2026-12-07 02:00Z'), /shift_overlap/);
  shift.run('adjacent', '2026-12-07', '2026-12-06 19:00Z', '2026-12-07 02:00Z');
  const published = await (await api('my-schedule?month=2026-12', 'test-token')).json();
  assert.equal(published.source, 'published');
  const sunday = published.days.find(day => day.workDate === '2026-12-06');
  assert.equal(sunday.kind, 'published');
  assert.equal(sunday.shifts[0].endsAt, '2026-12-06T19:00:00.000Z');
  const publish = { employeeCode: 'TEST-001', branchId: 'TEST-OFFICE', workDate: '2026-12-13',
    kind: 'shift', startTime: '20:00', endTime: '01:00', breakMinutes: 30 };
  assert.equal((await api('publish-shift', 'test-token', publish)).status, 403);
  assert.equal((await api('publish-shift', 'manager-token', publish)).status, 404);
  assert.equal((await api('publish-shift', 'owner-token', publish)).status, 201);
  assert.equal((await api('publish-shift', 'owner-token', publish)).status, 409);
  const leave = { type: 'VACATION', start: '2026-12-14', end: '2026-12-15' };
  assert.equal((await api('leave', 'test-token', leave)).status, 201);
  assert.equal((await api('leave', 'test-token', leave)).status, 409);
  assert.deepEqual((await (await api('leave-review', 'manager-token')).json()).requests, []);
  const leaveId = (await (await api('leave-review', 'owner-token')).json()).requests[0].request_id;
  const leaveDecision = { id: leaveId, decision: 'APPROVED', days: 2 };
  assert.equal((await api('leave-review', 'manager-token', leaveDecision)).status, 409);
  assert.equal((await api('leave-review', 'owner-token', leaveDecision)).status, 409);
  db.exec("INSERT INTO leave_entitlements VALUES ('TEST-001','VACATION',2026,5)");
  assert.equal((await api('leave-review', 'owner-token', leaveDecision)).status, 200);
  assert.equal((await api('leave-review', 'owner-token', leaveDecision)).status, 409);
  assert.equal((await (await api('leave', 'test-token')).json()).balances[0].remaining_days, 3);
  assert.equal((await api('leave-cancel', 'test-token', {id: leaveId})).status, 200);
  assert.equal((await api('leave-cancel', 'test-token', {id: leaveId})).status, 409);
  assert.equal((await (await api('leave', 'test-token')).json()).balances[0].remaining_days, 5);
  const acrossYears = { type: 'VACATION', start: '2026-12-31', end: '2027-01-01' };
  assert.equal((await api('leave', 'test-token', acrossYears)).status, 201);
  const crossYearId = (await (await api('leave-review', 'owner-token')).json()).requests[0].request_id;
  const crossYearDecision = { id: crossYearId, decision: 'APPROVED', days: 1 };
  assert.equal((await api('leave-review', 'owner-token', crossYearDecision)).status, 409);
  crossYearDecision.endYearDays = 1;
  assert.equal((await api('leave-review', 'owner-token', crossYearDecision)).status, 409);
  db.exec("INSERT INTO leave_entitlements VALUES ('TEST-001','VACATION',2027,2)");
  const approvals = await Promise.all([api('leave-review', 'owner-token', crossYearDecision),
    api('leave-review', 'owner-token', crossYearDecision)]);
  assert.deepEqual(approvals.map(result => result.status).sort(), [200, 409]);
  assert.equal((await (await api('leave', 'test-token')).json()).balances[0].remaining_days, 4);
  t.mock.timers.setTime(Date.parse('2027-01-01T03:00:00Z'));
  assert.equal((await (await api('leave', 'test-token')).json()).balances[0].remaining_days, 1);
  for (const workDate of [acrossYears.start, acrossYears.end]) {
    const schedule = await (await api('my-schedule?month=2027-01', 'test-token')).json();
    assert.equal(schedule.days.find(day => day.workDate === workDate).kind, 'leave');
    const dailyLeave = 'team-attendance?date=' + workDate;
    assert.deepEqual((await (await api(dailyLeave, 'owner-token')).json()).events.map(row => row.action), ['LEAVE']);
    assert.deepEqual((await (await api(dailyLeave, 'manager-token')).json()).events, []);
  }
  const leaveWorkbook = await api('team-attendance-export?group=office&month=2027-01', 'owner-token');
  assert.equal(leaveWorkbook.status, 200);
  assert.match(await leaveWorkbook.text(), /<c r="C12" s="12"\/><c r="D12" s="9"\/>/);
  assert.equal((await api('leave-cancel', 'test-token', {id: crossYearId})).status, 200);
  assert.equal((await api('leave-cancel', 'test-token', {id: crossYearId})).status, 409);
  assert.equal((await (await api('leave', 'test-token')).json()).balances[0].remaining_days, 2);
  assert.deepEqual((await (await api('team-attendance?date=2027-01-01', 'owner-token')).json()).events, []);
  t.mock.timers.setTime(Date.parse('2026-12-09T12:00:00Z'));
  assert.equal((await (await api('leave', 'test-token')).json()).balances[0].remaining_days, 5);
  const allowed = await preview('manager-token');
  assert.equal(allowed.status, 403);
  t.mock.timers.setTime(Date.parse('2026-12-10T01:00:00Z'));
  const forgotten = await write('CHECK_IN', '00000000-0000-0000-0000-000000000005');
  const event = (await forgotten.json()).event;
  db.exec("INSERT INTO attendance_events (event_id,employee_code,idempotency_key,action,work_date,recorded_at,branch_id) VALUES ('retail-team-event','TEST-MANAGER','retail-team-key','CHECK_IN','2026-12-10','2026-12-10T01:00:00.000Z','TEST-P CL')");
  const daily = 'team-attendance?date=2026-12-10';
  assert.equal((await api(daily, 'test-token')).status, 403);
  assert.equal((await api('team-attendance?date=2026-02-30', 'owner-token')).status, 400);
  const ownerDay = await (await api(daily, 'owner-token')).json();
  assert.deepEqual(ownerDay.events.map(row => row.branch_id), ['TEST-OFFICE', 'TEST-P CL']);
  assert.deepEqual((await (await api(daily, 'manager-token')).json()).events, []);
  const calendar = 'team-attendance-calendar?month=2026-12';
  assert.equal((await api(calendar, 'test-token')).status, 403);
  assert.equal((await api('team-attendance-calendar?month=2026-13', 'owner-token')).status, 400);
  const month = await (await api(calendar, 'owner-token')).json();
  assert.deepEqual([...new Set(month.days.map(row => row.branch_id))], ['TEST-OFFICE', 'TEST-P CL']);
  const managerMonth = await (await api(calendar, 'manager-token')).json();
  assert.deepEqual(managerMonth.days, []);
  const officeCalendar = calendar + '&group=office';
  const retailCalendar = calendar + '&group=retail';
  assert.equal((await api(officeCalendar, 'manager-token')).status, 403);
  const officeCycle = await (await api(officeCalendar, 'owner-token')).json();
  assert.deepEqual(officeCycle.period, { group: 'office', startDate: '2026-11-26', endDate: '2026-12-25' });
  assert.deepEqual([...new Set(officeCycle.days.map(row => row.branch_id))], ['TEST-OFFICE']);
  const retailCycle = await (await api(retailCalendar, 'owner-token')).json();
  assert.deepEqual(retailCycle.period, { group: 'retail', startDate: '2026-11-21', endDate: '2026-12-20' });
  assert.deepEqual(retailCycle.days.map(row => row.branch_id), ['TEST-P CL']);
  assert.deepEqual((await (await api(daily + '&group=retail', 'owner-token')).json()).events.map(row => row.branch_id), ['TEST-P CL']);
  const history = await (await api('attendance-history?date=2026-12-10&employee_code=TEST-MANAGER', 'test-token')).json();
  assert.equal(history.period.startDate, '2026-11-26');
  assert.equal(history.period.endDate, '2026-12-25');
  assert.ok(history.events.some(row => row.recorded_at === event.recorded_at));
  assert.ok(history.events.every(row => !Object.hasOwn(row, 'selfie_jpeg_base64')));
  assert.equal((await api('attendance-history?date=2026-02-30', 'test-token')).status, 400);
  const managerHistory = await (await api('attendance-history?date=2026-12-10', 'manager-token')).json();
  assert.equal(managerHistory.period.endDate, '2026-12-20');
  assert.deepEqual(managerHistory.events.map(row => row.branch_name), ['ไม่ระบุตำแหน่งสาขา']);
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
    mobile:'0812345678', nationality:'lao', contactAddress:'Example address', firstName: 'Test', lastName: 'Applicant', nickname: 'Tester', option: 'test-office',
    birthDate: '2000-12-10', gender:'woman',
    documentType: 'passport', documentBase64: btoa('%PDF-1.7 test'),
  };
  assert.equal((await api('registration', 'applicant-token', { ...application, birthDate: '2026-02-30' })).status, 400);
  for (const [change,error] of [[{mobile:''},'invalid_mobile'],[{nationality:'thai'},'invalid_name_language'],
    [{nickname:'မြန်မာ'},'invalid_name_language']]) {
    const invalid = await api('registration','applicant-token',{...application,...change});
    assert.equal(invalid.status,400);
    assert.equal((await invalid.json()).error,error);
  }
  const applied = await (await api('registration', 'applicant-token', application)).json();
  assert.equal(applied.application.status, 'PENDING');
  assert.deepEqual({...db.prepare("SELECT nationality,contact_address,birthday_greeting FROM employee_applications WHERE line_user_id='applicant-line'").get()},
    {nationality:'lao',contact_address:'Example address',birthday_greeting:0});
  db.exec("UPDATE employee_applications SET birthday_greeting=1 WHERE line_user_id='applicant-line'");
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
  assert.deepEqual(ownerQueue.applications.map(({nationality,contact_address,mobile,gender,birth_date,document_type}) =>
    ({nationality,contact_address,mobile,gender,birth_date,document_type})),
    [{nationality:'lao',contact_address:'Example address',mobile:'0812345678',gender:'woman',birth_date:'2000-12-10',document_type:'passport'}]);
  const documentPath = 'application-document?id=' + applied.application.application_id;
  assert.equal((await api(documentPath, 'manager-token')).status, 403);
  assert.equal((await api(documentPath, 'test-token')).status, 403);
  const document = await api(documentPath, 'owner-token');
  assert.equal(document.status, 200);
  assert.equal(document.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(await document.text(), '%PDF-1.7 test');
  assert.equal((await api('application-review', 'owner-token', decisionInput)).status, 200);
  assert.equal((await api(documentPath, 'owner-token')).status, 404);
  assert.equal((await api('staff-directory', 'test-token')).status, 403);
  assert.equal((await api('company-notices','test-token')).status,403);
  const ownerNotices = await (await api('company-notices','owner-token')).json();
  assert.equal(ownerNotices.notices.length,3);
  assert.deepEqual(ownerNotices.notices[0].dates.map(([date]) => date), [
    '2027-01-01','2027-02-06','2027-02-22','2027-04-14','2027-04-15','2027-05-03','2027-06-03',
    '2027-07-28','2027-08-12','2027-08-17','2027-12-06','2027-12-10','2027-12-31',
  ]);
  const retailNotices = await (await api('company-notices','manager-token')).json();
  assert.deepEqual(retailNotices.notices.map(row => row.title), ['วันหยุดนักขัตฤกษ์ · หน้าร้าน ปี 2570','สิทธิ์การลา']);
  assert.deepEqual(retailNotices.notices[0].dates.map(([date]) => date), [
    '2027-01-01','2027-02-03','2027-02-04','2027-04-13','2027-04-14','2027-04-15','2027-05-01',
    '2027-06-03','2027-07-28','2027-08-12','2027-08-15','2027-12-05','2027-12-31',
  ]);
  const ownerStaff = (await (await api('staff-directory', 'owner-token')).json()).employees;
  const managerStaff = (await (await api('staff-directory', 'manager-token')).json()).employees;
  assert.ok(ownerStaff.some(person => person.nickname === 'Tester' && person.payroll_group === 'office'));
  const registeredOfficeStaff = ownerStaff.find(person => person.nickname === 'Tester' && person.staff_code === 'OFF001');
  assert.ok(registeredOfficeStaff);
  const detailQuery = '?code=' + encodeURIComponent(registeredOfficeStaff.employee_code);
  assert.equal((await api('staff-detail'+detailQuery,'manager-token')).status,404);
  const staffFile = await api('staff-document'+detailQuery,'owner-token');
  assert.equal(staffFile.status,200);
  assert.equal(await staffFile.text(),'%PDF-1.7 test');
  const staffProfile = await (await api('staff-detail'+detailQuery,'owner-token')).json();
  assert.equal(staffProfile.profile.mobile,'0812345678');
  assert.equal(staffProfile.profile.document_present,1);
  assert.equal(Object.hasOwn(staffProfile.profile,'document_bytes'),false);
  assert.equal(managerStaff.length, 0);
  assert.ok(managerStaff.every(person => person.payroll_group === 'retail'));
  assert.ok(ownerStaff.every(person => !Object.hasOwn(person, 'line_user_id')));
  assert.equal((await api('application-review', 'owner-token', decisionInput)).status, 409);
  const birthdayResult = await applicantCheckIn();
  assert.equal(birthdayResult.status, 200);
  assert.match((await birthdayResult.json()).appreciation.occasions[0], /สุขสันต์วันเกิด/);
  db.exec("UPDATE employee_applications SET birthday_greeting = 0 WHERE line_user_id = 'applicant-line'");
  assert.deepEqual((await (await applicantCheckIn()).json()).appreciation.occasions, []);
  db.exec("INSERT INTO employees (employee_code,line_user_id,payroll_group,role,home_branch_id,active) VALUES('TEST-RETAIL','retail-line','retail','STAFF','TEST-P CL',1)");
  const retailSchedule = await (await api('my-schedule?month=2026-12', 'retail-token')).json();
  assert.equal(retailSchedule.days[0].workDate, '2026-11-21');
  assert.equal(retailSchedule.days.at(-1).workDate, '2026-12-20');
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
  const corrected = await (await api(daily, 'owner-token')).json();
  assert.ok(corrected.events.some(row => row.action === 'CHECK_OUT' && row.approved_correction === 1));
  const decemberOffice = 'team-attendance-export?group=office&month=2026-12';
  const decemberRetail = 'team-attendance-export?group=retail&month=2026-12';
  assert.equal((await api(decemberRetail, 'test-token')).status, 403);
  assert.equal((await api(decemberOffice, 'manager-token')).status, 403);
  assert.equal((await api('team-attendance-export?group=retail&month=2026-13', 'owner-token')).status, 400);
  const officeExport = await api(decemberOffice, 'owner-token');
  assert.equal(officeExport.headers.get('Content-Disposition'), 'attachment; filename="attendance-office-2026-12.xlsx"');
  assert.equal(officeExport.headers.get('Cache-Control'), 'private, no-store');
  const officeWorkbook = await officeExport.text();
  assert.ok(officeWorkbook.startsWith('PK'));
  assert.match(officeWorkbook, /26 พ.ย. 2569 - 25 ธ.ค. 2569/);
  assert.match(officeWorkbook, /<mergeCell ref="A4:F4"\/>/);
  assert.match(officeWorkbook, /เวลาเข้า \(แนน\)/);
  assert.deepEqual([...officeWorkbook.matchAll(/<c r="F(\d+)" s="8"><v>/g)].map(match => match[1]), ['54']);
  assert.doesNotMatch(officeWorkbook, /TEST-MANAGER/);
  assert.equal((await api(decemberRetail, 'manager-token')).status, 403);
  const retailWorkbook = await (await api(decemberRetail, 'owner-token')).text();
  assert.match(retailWorkbook, /<sheet name="พิคมี ชิดลม"/);
  assert.equal((retailWorkbook.match(/<sheet name=/g) ?? []).length, 1);
  assert.match(retailWorkbook, /พิคมี ชิดลม/);
  assert.doesNotMatch(retailWorkbook, /TEST-001/);
  const januaryRetail = await (await api('team-attendance-export?group=retail&month=2027-01', 'owner-token')).text();
  assert.doesNotMatch(januaryRetail, /TEST-MANAGER/);
  assert.match(januaryRetail, /<sheet name="พิคมี ชิดลม"/);
  const disableStaff = { employeeCode: 'TEST-001', active: false };
  assert.equal((await api('staff-access', 'manager-token', disableStaff)).status, 403);
  assert.equal((await api('staff-access', 'owner-token', {
    employeeCode: 'TEST-APP-' + applied.application.application_id, active: false,
  })).status, 409);
  assert.equal((await api('staff-access', 'owner-token', disableStaff)).status, 200);
  assert.equal((await api('staff-access', 'owner-token', disableStaff)).status, 409);
  assert.equal((await api('attendance-history', 'test-token')).status, 403);
  assert.equal((await (await api('registration', 'test-token')).json()).error, 'employee_access_disabled');
  assert.equal((await api('staff-access', 'owner-token', { ...disableStaff, active: true })).status, 200);
  assert.equal((await api('attendance-history', 'test-token')).status, 200);
  assert.deepEqual(db.prepare('SELECT active FROM staff_access_history WHERE employee_code = ? ORDER BY rowid')
    .all('TEST-001').map(row => row.active), [0, 1]);
  const managerDirectory = await (await api('staff-directory', 'manager-token')).json();
  assert.deepEqual(managerDirectory.legacyEmployees, []);
  const archivedRecord = 'legacy-employee-record?code=LEGACY-1';
  assert.equal((await api(archivedRecord, 'manager-token')).status, 403);
  assert.equal((await api(archivedRecord, 'owner-token')).status, 403);
  const ownerDirectory = await (await api('staff-directory', 'owner-token')).json();
  assert.deepEqual(ownerDirectory.legacyEmployees, []);
  db.exec("UPDATE legacy_roster_reviewer SET employee_code='TEST-OWNER', line_user_id='owner-line' WHERE id=1");
  const ownerWithLegacy = await (await api('staff-directory', 'owner-token')).json();
  assert.deepEqual(ownerWithLegacy.legacyEmployees.map(row => [row.employee_code, row.branch_name, row.active]),
    [['LEGACY-1', 'สำนักงานใหญ่', 1]]);
  assert.ok(!ownerWithLegacy.employees.some(row => row.employee_code === 'LEGACY-1'));
  assert.equal((await api(archivedRecord, 'owner-token')).status, 404);
  const photoPath = 'staff-attendance-photo?code=TEST-001';
  assert.equal((await api(photoPath, 'manager-token')).status, 403);
  assert.equal((await api(photoPath, 'test-token')).status, 403);
  assert.equal((await api('staff-attendance-photo?code=LEGACY-1', 'owner-token')).status, 400);
  const photoResult = await api(photoPath, 'owner-token');
  assert.equal(photoResult.headers.get('Cache-Control'), 'no-store');
  const { latestPhoto } = await photoResult.json();
  assert.equal(latestPhoto.recordedAt, event.recorded_at);
  assert.equal(latestPhoto.action, 'CHECK_IN');
  assert.equal(latestPhoto.jpeg, '/9j/2Q==');
  assert.deepEqual(await (await api('staff-attendance-photo?code=TEST-MISSING', 'owner-token')).json(), { latestPhoto: null });
  db.exec(`
    CREATE TABLE legacy_archive_Payroll_Period (payroll_period, start_date, end_date);
    CREATE TABLE legacy_archive_Branches (_source_row, branch_id, branch_name);
    CREATE TABLE legacy_archive_Employee_Master (_source_row, employee_code, first_name, last_name, nickname,
      line_uid, start_date, home_branch_id, position, created_at, role);
    CREATE TABLE legacy_archive_Employee_Registration (employee_code, register_datetime);
    CREATE TABLE legacy_archive_Attendance_Log (_source_row, employee_code, date, datetime, check_type, branch_id, photo_url);
    INSERT INTO legacy_archive_Payroll_Period VALUES
      ('2026-09','2026-08-21T00:00:00','2026-09-20T00:00:00'),
      ('2026-10','2026-09-21T00:00:00','2026-10-20T00:00:00'),
      ('2026-11','2026-10-21T00:00:00','2026-11-20T00:00:00');
    INSERT INTO legacy_archive_Branches VALUES (1, 'HQ', 'สำนักงานใหญ่'), (2, 'P CL', 'พิคมี ชิดลม'), (3, 'C CL', 'คาโด้ ชิดลม');
    INSERT INTO legacy_archive_Employee_Master VALUES
      (1, 'LEGACY-1', 'Example', 'Staff', 'Tester', 'mock-line', '2024-12-08T00:00:00', 'HQ', 'Staff', '2024-12-08', 'STAFF'),
      (2, 'LEGACY-2', 'Example', 'Two', NULL, NULL, NULL, 'P CL', 'Staff', '2024-01-01', 'STAFF'),
      (3, 'LEGACY-3', 'Example', 'Three', NULL, NULL, NULL, 'P CL', 'Staff', '2025-01-01', 'STAFF');
    INSERT INTO legacy_archive_Employee_Registration VALUES ('LEGACY-2','2025-01-20'), ('LEGACY-3','2025-01-19');
    INSERT INTO legacy_archive_Attendance_Log VALUES
      (1,'LEGACY-1','2026-09-20T00:00:00','2026-09-21T01:05:00','CHECK_OUT','HQ','https://drive.google.com/file/d/example/view'),
      (2,'LEGACY-1','2026-09-21T00:00:00','2026-09-21T08:05:00','CHECK_IN','HQ','https://example.com/photo'),
      (3,'LEGACY-2','2026-09-21T00:00:00','2026-09-21T08:00:00','CHECK_IN','HQ',NULL);
  `);
  const anniversary = (await (await write('CHECK_IN', checkIn)).json()).appreciation;
  assert.match(anniversary.occasions[0], /ครบ 2 ปี/);
  const offDate = (await (await write('CHECK_IN', '00000000-0000-0000-0000-000000000003')).json()).appreciation;
  assert.deepEqual(offDate.occasions, []);
  const archivedHistory = 'legacy-attendance-history?code=LEGACY-1';
  assert.equal((await api(archivedHistory, 'manager-token')).status, 403);
  assert.equal((await api(archivedHistory + '&month=2026-13', 'owner-token')).status, 400);
  const latestArchive = await (await api(archivedHistory, 'owner-token')).json();
  assert.equal(latestArchive.period.month, '2026-10');
  assert.deepEqual(latestArchive.periods.map(period => period.events), [0, 1, 1]);
  assert.deepEqual(latestArchive.events.map(row => [row.workDate, row.branch, row.url]), [
    ['2026-09-21', 'สำนักงานใหญ่', null],
  ]);
  const earlierArchive = await (await api(archivedHistory + '&month=2026-09', 'owner-token')).json();
  assert.deepEqual(earlierArchive.events.map(row => [row.workDate, row.recordedAt, row.url]), [
    ['2026-09-20', '2026-09-21T01:05:00', 'https://drive.google.com/file/d/example/view'],
  ]);
  const legacyCalendar = 'team-attendance-calendar?source=legacy';
  assert.equal((await api(legacyCalendar, 'manager-token')).status, 403);
  const archiveCalendar = await (await api(legacyCalendar, 'owner-token')).json();
  assert.equal(archiveCalendar.month, '2026-10');
  assert.deepEqual(archiveCalendar.days.map(row => [row.work_date, row.branch_id, row.events]), [['2026-09-21', 'HQ', 2]]);
  const legacyDay = 'team-attendance?source=legacy&date=2026-09-20';
  assert.deepEqual((await (await api(legacyDay, 'manager-token')).json()).events, []);
  assert.deepEqual((await (await api(legacyDay, 'owner-token')).json()).events.map(row =>
    [row.nickname, row.branch_id, row.recorded_at, row.photoUrl]), [
    ['Tester', 'HQ', '2026-09-21T01:05:00', 'https://drive.google.com/file/d/example/view'],
  ]);
  const legacyPeople = 'team-attendance-people?source=legacy&brand=pikmee&month=2026-10';
  assert.equal((await api(legacyPeople, 'manager-token')).status, 200);
  const peopleResult = await (await api(legacyPeople, 'owner-token')).json();
  assert.equal(peopleResult.branch, 'P CL');
  assert.deepEqual(peopleResult.people.map(person => person.employee_code), ['LEGACY-3', 'LEGACY-2']);
  assert.deepEqual(peopleResult.daily.map(day => [day.employee_code, day.checkIn]), [['LEGACY-2', '2026-09-21T08:00:00']]);
  const onePerson = await (await api(legacyPeople + '&employee=LEGACY-3', 'owner-token')).json();
  assert.equal(onePerson.employee, 'LEGACY-3');
  assert.deepEqual(onePerson.daily, []);
  const legacyOffice = await (await api('team-attendance-people?source=legacy&brand=office', 'owner-token')).json();
  assert.equal(legacyOffice.branch, '');
  assert.deepEqual(legacyOffice.people.map(person => person.home_branch_id), ['HQ']);
  db.exec(`
    INSERT INTO legacy_archive_Employee_Master VALUES
      (20,'EMP001','Owner','One',NULL,NULL,NULL,'HQ',NULL,NULL,'OWNER'),
      (21,'EMP003','Manager','One',NULL,NULL,NULL,'HQ',NULL,NULL,'MANAGER'),
      (22,'EMP004','Manager','Two',NULL,NULL,NULL,'HQ',NULL,NULL,'MANAGER'),
      (23,'EMP058','Owner','Two',NULL,NULL,NULL,'HQ',NULL,NULL,'OWNER'),
      (24,'EMP072','Manager','Three',NULL,NULL,NULL,'HQ',NULL,NULL,'MANAGER');
    INSERT INTO legacy_archive_Attendance_Log VALUES
      (20,'EMP003','2026-09-25T00:00:00','2026-09-25T08:00:00','CHECK_IN','HQ',NULL);
  `);
  const retailChiefs = 'team-attendance-people?source=legacy&brand=retail-managers&month=2026-10';
  const chiefReport = await (await api(retailChiefs, 'owner-token')).json();
  assert.deepEqual(chiefReport.people.map(row => row.employee_code), ['EMP003','EMP004','EMP072']);
  assert.equal(chiefReport.daily[0].employee_code, 'EMP003');
  assert.equal((await api(retailChiefs, 'manager-token')).status, 403);
  const chiefDay = 'team-attendance?source=legacy&brand=retail-managers&date=2026-09-25&employee=EMP003';
  assert.equal((await api(chiefDay, 'manager-token')).status, 403);
  assert.equal((await (await api(chiefDay, 'owner-token')).json()).events[0].employee_code, 'EMP003');
  const privateOffice = await (await api('team-attendance-people?source=legacy&brand=office&month=2026-10', 'owner-token')).json();
  assert.deepEqual(privateOffice.people.map(row => row.employee_code), ['LEGACY-1']);
  db.exec("DELETE FROM legacy_archive_Attendance_Log WHERE _source_row=20; DELETE FROM legacy_archive_Employee_Master WHERE _source_row BETWEEN 20 AND 24");
  assert.equal((await api('team-attendance-people?brand=office', 'manager-token')).status, 403);

  const adjust = 'attendance-adjustments';
  const decisions = adjust + '/review';
  const staffRequest = {
    source: 'legacy', employeeCode: 'LEGACY-1', workDate: '2026-12-07',
    checkIn: '2026-12-07T07:32', checkOut: '2026-12-07T16:35', reason: 'เริ่มงานก่อนจับคู่บัญชีทดสอบ',
  };
  assert.equal((await api(adjust, 'test-token', { ...staffRequest, checkOut: '2026-12-16T16:35' })).status, 400);
  assert.equal((await api(adjust, 'test-token', staffRequest)).status, 201);
  assert.equal((await api(adjust, 'test-token', staffRequest)).status, 409);
  const pendingStaff = (await (await api(adjust, 'test-token')).json()).requests[0];
  assert.equal(pendingStaff.source, 'staging');
  assert.equal(pendingStaff.employee_code, 'TEST-001');
  assert.equal(pendingStaff.canReview, false);
  const staffDay = 'team-attendance?group=office&date=2026-12-07&employee=TEST-001';
  assert.deepEqual((await (await api(staffDay, 'owner-token')).json()).events, []);
  const approval = { id: pendingStaff.adjustment_id, decision: 'APPROVED' };
  assert.equal((await api(decisions, 'test-token', approval)).status, 403);
  assert.equal((await api(decisions, 'manager-token', approval)).status, 409);
  assert.equal((await api(decisions, 'owner-token', approval)).status, 200);
  assert.equal((await api(decisions, 'owner-token', approval)).status, 409);
  assert.deepEqual((await (await api(staffDay, 'owner-token')).json()).events.map(event =>
    [event.action, event.recorded_at, event.approved_adjustment]), [
    ['CHECK_IN', '2026-12-07T00:32:00.000Z', 1],
    ['CHECK_OUT', '2026-12-07T09:35:00.000Z', 1],
  ]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM attendance_events WHERE work_date='2026-12-07'").get().n, 0);

  db.exec("INSERT INTO legacy_roster_preview VALUES ('LEGACY-2','P CL','พิคมี ชิดลม',2,'Example','Two','',1)");
  const proxyRequest = {
    source: 'legacy', employeeCode: 'LEGACY-2', workDate: '2026-09-22',
    checkIn: '2026-09-22T19:00', checkOut: '2026-09-23T01:15', reason: 'ลงเวลากะแรกก่อนมีบัญชี',
  };
  assert.equal((await api(adjust, 'manager-token', { ...proxyRequest, employeeCode: 'LEGACY-1' })).status, 404);
  assert.equal((await api(adjust, 'manager-token', proxyRequest)).status, 201);
  const pendingProxy = (await (await api(adjust, 'manager-token')).json()).requests[0];
  assert.equal(pendingProxy.canReview, false);
  assert.equal((await api(decisions, 'manager-token', { id: pendingProxy.adjustment_id, decision: 'APPROVED' })).status, 409);
  assert.equal((await api(decisions, 'owner-token', { id: pendingProxy.adjustment_id, decision: 'APPROVED' })).status, 200);
  const correctedArchive = await (await api('legacy-attendance-history?code=LEGACY-2&month=2026-10', 'owner-token')).json();
  assert.ok(correctedArchive.events.some(row => row.workDate === '2026-09-22' && row.recordedAt === '2026-09-23T01:15:00' && row.approved_correction === 1));
  db.exec("INSERT INTO legacy_archive_Employee_Master VALUES (4, 'LEGACY-4', 'Example', 'Four', NULL, NULL, NULL, 'C CL', 'Staff', '2025-01-01', 'STAFF')");
  const legacyWorkbook = await (await api('team-attendance-export?source=legacy&group=retail&month=2026-10', 'owner-token')).text();
  assert.deepEqual([...legacyWorkbook.matchAll(/<sheet name="([^"]+)"/g)].map(match => match[1]),
    ['พิคมี ชิดลม', 'คาโด้ ชิดลม']);
  assert.match(legacyWorkbook, /<mergeCell ref="A38:F38"\/>/);
  assert.match(legacyWorkbook, /<c r="F7" s="8"><v>[^<]+<\/v>/);
  db.exec('DROP INDEX attendance_adjustments_reporting');
  const unavailable = await (await api(adjust, 'owner-token')).json();
  assert.equal(unavailable.available, false);
  assert.equal((await api(adjust, 'test-token', staffRequest)).status, 503);
  const fallbackWorkbook = await api('team-attendance-export?source=legacy&group=retail&month=2026-10', 'owner-token');
  assert.equal(fallbackWorkbook.status, 200);
  const fallbackContent = await fallbackWorkbook.text();
  assert.match(fallbackContent, /<sheet name="[^"]+"/);
  assert.doesNotMatch(fallbackContent, /<c r="F7" s="8"><v>/);

  db.exec(`INSERT INTO employees (employee_code,line_user_id,payroll_group,role,home_branch_id,active) VALUES('TEST-MANAGER-2','manager-two-line','retail','MANAGER','TEST-OFFICE',1);
    UPDATE branches SET latitude=13.74, longitude=100.54, radius_m=300 WHERE branch_id='TEST-P CL';
    UPDATE branches SET latitude=13.93, longitude=100.63, radius_m=300 WHERE branch_id='TEST-P LP';
    INSERT INTO leave_entitlements VALUES ('TEST-MANAGER', 'VACATION', 2026, 6), ('TEST-RETAIL', 'VACATION', 2026, 6)`);
  env.HR_RETAIL_MANAGER_CODES = 'TEST-MANAGER,TEST-MANAGER-2';
  const clockOut = await api('attendance', 'manager-token', {
    action:'CHECK_OUT', key:crypto.randomUUID(), latitude:13.60, longitude:100.35, accuracy:150 });
  assert.equal(clockOut.status, 200);
  assert.equal((await clockOut.json()).closestBranch, 'พิคมี ชิดลม');
  t.mock.timers.setTime(Date.parse('2026-12-11T01:00:00Z'));
  const clockIn = await api('attendance', 'manager-token', {action:'CHECK_IN', key:crypto.randomUUID()});
  assert.equal(clockIn.status, 200);
  assert.equal((await clockIn.json()).closestBranch, null);
  const managerLeave = '2026-12-23';
  const managerTwoLeave = '2026-12-24';
  const leaveInput = start => ({type:'VACATION', start, end:start});
  assert.equal((await api('leave', 'manager-token', leaveInput(managerLeave))).status, 201);
  assert.equal((await api('leave', 'manager-two-token', leaveInput(managerTwoLeave))).status, 201);
  assert.equal((await api('leave', 'retail-token', leaveInput('2026-12-23'))).status, 201);
  const ownerLeaves = (await (await api('leave-review', 'owner-token')).json()).requests;
  const managerRequest = ownerLeaves.find(row => row.employee_code === 'TEST-MANAGER');
  assert.ok(managerRequest);
  assert.ok(ownerLeaves.some(row => row.employee_code === 'TEST-MANAGER-2'));
  for (const token of ['manager-token','manager-two-token']) {
    const queue = (await (await api('leave-review', token)).json()).requests;
    assert.ok(queue.some(row => row.employee_code === 'TEST-RETAIL'));
    assert.ok(queue.every(row => !row.employee_code.startsWith('TEST-MANAGER')));
    assert.equal((await api('leave-review', token, {id:managerRequest.request_id, decision:'APPROVED', days:1})).status, 409);
  }
  assert.equal((await api('leave-review', 'owner-token', {id:managerRequest.request_id, decision:'APPROVED', days:1})).status, 200);
  const ownLeaves = await (await api('leave', 'manager-token')).json();
  assert.equal(ownLeaves.requests[0].status, 'APPROVED');
  assert.ok(ownLeaves.requests.every(row => row.start_date !== managerTwoLeave));

  const scheduleQuery = 'monthly-shifts?employeeCode=TEST-001&month=2026-12';
  assert.equal((await api(scheduleQuery, 'manager-token')).status, 404);
  const shiftBefore = await (await api(scheduleQuery, 'owner-token')).json();
  const adjacentDate = '2026-12-17';
  const shiftEntry = {workDate:adjacentDate, expectedId:null, kind:'shift', branchId:'TEST-OFFICE',
    startTime:'07:30', endTime:'16:30', breakMinutes:60};
  assert.equal(shiftBefore.startDate, '2026-11-26');
  const saveGrid = changes => api('monthly-shifts', 'owner-token', {employeeCode:'TEST-001', month:'2026-12', changes});
  const created = await saveGrid([shiftEntry, {...shiftEntry, workDate:'2026-12-18', kind:'off'}]);
  assert.equal(created.status, 200, await created.text());
  const grid = await (await api(scheduleQuery, 'owner-token')).json();
  const shiftId = grid.shifts.find(row => row.work_date === adjacentDate).shift_id;
  assert.equal((await saveGrid([{...shiftEntry, expectedId:shiftId, startTime:'09:30'}])).status, 200);
  assert.equal((await saveGrid([{...shiftEntry, expectedId:shiftId}, {...shiftEntry, workDate:'2026-12-19'}])).status, 409);
  assert.equal(db.prepare("SELECT count(*) AS n FROM published_shifts WHERE work_date='2026-12-19'").get().n, 0);
  const pendingLeave = await api('leave', 'test-token', {type:'VACATION', start:'2026-12-20', end:'2026-12-21'});
  assert.equal(pendingLeave.status, 201);
  const workQueue = await (await api('leave-review', 'owner-token')).json();
  const pending = workQueue.requests.find(row => row.start_date === '2026-12-20');
  assert.equal(pending.branch_name, 'ออฟฟิศ');
  assert.equal(pending.usage.filter(row => row.year === 2026).length, 3);
  assert.deepEqual(pending.usage.find(row => row.year === 2026 && row.leave_type === 'VACATION'),
    { year:2026, leave_type:'VACATION', granted_days:5, used_days:0 });

  db.exec(readFileSync(new URL('./migrations/0014_staff_finances.sql', import.meta.url), 'utf8'));
  const advanceEntry = {source:'staging', employeeCode:'TEST-RETAIL', amount:'245.75'};
  const advance = {type:'advance', date:'2026-12-16', batchId:'12345678-1234-1234-1234-123456789012', entries:[advanceEntry]};
  assert.equal((await api('staff-finances', 'owner-token', {...advance, date:'2026-12-21'})).status, 400);
  assert.equal((await api('staff-finances', 'owner-token', {...advance, entries:[{...advanceEntry, employeeCode:'TEST-001'}]})).status, 400);
  const cash = await api('staff-finances', 'owner-token', advance);
  assert.equal(cash.status, 201, await cash.text());
  assert.equal((await api('staff-finances', 'owner-token', advance)).status, 201);
  assert.equal((await api('staff-finances', 'owner-token', {...advance, batchId:crypto.randomUUID()})).status, 409);
  const expense = {...advance, batchId:crypto.randomUUID(), type:'expense', category:'other'};
  assert.equal((await api('staff-finances', 'owner-token', expense)).status, 400);
  assert.equal((await api('staff-finances', 'owner-token', {...expense, note:'อุปกรณ์'})).status, 201);
  const finance = await (await api('staff-finances?date=2026-12-16', 'owner-token')).json();
  assert.deepEqual(finance.totals.find(group => group.group === 'retail').sums,
    [{source:'staging', people:1, amount_satang:24575}]);

  const officeLeadResponse = await api('registration','office-lead-token',{
    mobile:'0812345678', nationality:'myanmar', contactAddress:'Example address', firstName:'Office', lastName:'Lead', nickname:'Lead', option:'test-office',
    documentType:'passport', documentBase64:btoa('%PDF-1.7 synthetic'),
  });
  const officeLeadApplication = await officeLeadResponse.json();
  assert.equal(officeLeadResponse.status, 200, JSON.stringify(officeLeadApplication));
  const leadApproval = {id:officeLeadApplication.application.application_id, decision:'APPROVED', role:'OFFICE_MANAGER'};
  assert.equal((await api('application-review','manager-token',leadApproval)).status,403);
  assert.equal((await api('application-review','owner-token',leadApproval)).status,200);
  const lead = db.prepare("SELECT employee_code,payroll_group,role FROM employees WHERE line_user_id='office-lead-line'").get();
  assert.equal(lead.role,'MANAGER');
  const leadClock = {action:'CHECK_IN',key:'00000000-0000-0000-0000-000000000888'};
  for (const [evidence,error] of [[{},'gps_accuracy_required'],
    [{latitude:14.0846,longitude:100.629515,accuracy:10,selfie:'/9j/2Q=='},'outside_branch'],
    [{latitude:14.084,longitude:100.629515,accuracy:10},'selfie_required']]) {
    const invalid = await api('attendance','office-lead-token',{...leadClock,...evidence});
    assert.equal(invalid.status,422);
    assert.equal((await invalid.json()).error,error);
  }
  assert.equal((await api('attendance','office-lead-token',{
    ...leadClock,latitude:14.084000,longitude:100.629515,accuracy:10,selfie:'/9j/2Q==',
  })).status,200);
  const checkout = {action:'CHECK_OUT',key:'00000000-0000-0000-0000-000000000889'};
  const gps = {latitude:14.084,longitude:100.629515,accuracy:10};
  for (const [evidence,error] of [[{},'gps_accuracy_required'],[gps,'selfie_required']]) {
    const invalid = await api('attendance','office-lead-token',{...checkout,...evidence});
    assert.equal(invalid.status,422);
    assert.equal((await invalid.json()).error,error);
  }
  assert.equal((await api('attendance','office-lead-token',{...checkout,...gps,selfie:'/9j/2Q=='})).status,200);
  const officeDirectory = await (await api('staff-directory','office-lead-token')).json();
  const managerProfile = await (await api('staff-detail'+detailQuery,'office-lead-token')).json();
  assert.equal(managerProfile.profile.document_present,1);
  assert.equal(managerProfile.canOpenDocument,false);
  assert.deepEqual(Object.keys(managerProfile.profile).sort(), [
    'branch_name','contact_address','document_present','first_name','last_name','mobile','nickname',
  ]);
  assert.equal((await api('staff-document'+detailQuery,'office-lead-token')).status,403);
  assert.ok(officeDirectory.employees.length);
  assert.ok(officeDirectory.employees.every(person => person.payroll_group === 'office'));
  assert.ok(officeDirectory.legacyEmployees.every(person => ['HQ','OFFICE'].includes(person.home_branch_id)));
  assert.equal((await api('team-attendance-people?brand=pikmee','office-lead-token')).status,403);
  assert.equal((await api('team-attendance-people?brand=office','office-lead-token')).status,200);
  assert.equal((await api(decemberOffice,'office-lead-token')).status,403);
  const officeLeaveQueue = (await (await api('leave-review','office-lead-token')).json()).requests;
  assert.ok(officeLeaveQueue.some(row => row.employee_code === 'TEST-001'));
  assert.ok(officeLeaveQueue.every(row => !row.employee_code.startsWith('TEST-MANAGER')));
  const ownerOnlyLeave = officeLeaveQueue.find(row => row.employee_code === 'TEST-001');
  assert.equal((await api('set-leave-approver','office-lead-token',{employeeCode:'TEST-001',ownerOnly:true})).status,403);
  assert.equal((await api('set-leave-approver','owner-token',{employeeCode:'TEST-001',ownerOnly:true})).status,200);
  assert.ok((await (await api('leave-review','office-lead-token')).json()).requests.every(row => row.request_id !== ownerOnlyLeave.request_id));
  assert.ok((await (await api('leave-review','owner-token')).json()).requests.some(row => row.request_id === ownerOnlyLeave.request_id));
  assert.equal((await api('leave-review','office-lead-token',{id:ownerOnlyLeave.request_id,decision:'REJECTED'})).status,409);
  assert.equal((await api('set-leave-approver','owner-token',{employeeCode:'TEST-001',ownerOnly:false})).status,200);
  assert.ok((await (await api('leave-review','office-lead-token')).json()).requests.some(row => row.request_id === ownerOnlyLeave.request_id));
  db.exec(readFileSync(new URL('./migrations/0015_profile_changes.sql',import.meta.url),'utf8'));
  const self = async () => (await (await api('my-profile','office-lead-token')).json());
  assert.equal((await self()).profile.first_name,'Office');
  const personal = {first_name:'Office',last_name:'Manager',nickname:'Lead',birth_date:'',
    identity_type:'passport',identity_number:'SYNTHETIC',bank_name:'',bank_account_no:'',
    current_address:'',registered_address:'Example',same_address:true};
  assert.equal((await api('my-profile','office-lead-token',{profile:personal})).status,201);
  assert.equal((await self()).profile.last_name,'Lead');
  assert.equal((await api('profile-review','manager-token')).status,403);
  const payrollProfileReview = (await (await api('profile-review','owner-token')).json()).pending;
  assert.equal(payrollProfileReview[0].profile.current_address,'Example');
  assert.equal((await api('profile-review','owner-token',{id:payrollProfileReview[0].request_id,decision:'APPROVED'})).status,200);
  assert.equal((await self()).profile.last_name,'Manager');
  db.exec(`INSERT INTO legacy_archive_Employee_Master VALUES
    (10,'PRIVATE-OWNER','Owner','Example','Owner','owner-line',NULL,'P CL','Owner',NULL,'OWNER'),
    (11,'PRIVATE-LEAD','Lead','Example','Lead','manager-two-line',NULL,'P CL','Manager',NULL,'MANAGER');
    INSERT INTO legacy_roster_preview VALUES
    ('PRIVATE-OWNER','P CL','พิคมี ชิดลม',2,'Owner','Example','Owner',1),
    ('PRIVATE-LEAD','P CL','พิคมี ชิดลม',2,'Lead','Example','Lead',1);
    INSERT INTO legacy_archive_Attendance_Log VALUES
    (10,'PRIVATE-OWNER','2026-09-24T00:00:00','2026-09-24T08:00:00','CHECK_IN','P CL',NULL),
    (11,'PRIVATE-LEAD','2026-09-24T00:00:00','2026-09-24T08:00:00','CHECK_IN','P CL',NULL),
    (12,'LEGACY-2','2026-09-24T00:00:00','2026-09-24T08:00:00','CHECK_IN','P CL',NULL)`);
  for (const viewer of ['manager-token', 'manager-two-token']) {
    const roster = await (await api('staff-directory',viewer)).json();
    assert.ok(roster.employees.every(row => row.role === 'STAFF'));
    assert.ok(roster.legacyEmployees.some(row => row.employee_code === 'LEGACY-2'));
    assert.ok(roster.legacyEmployees.every(row => !row.employee_code.startsWith('PRIVATE-')));
    const daily = await (await api('team-attendance?source=legacy&date=2026-09-24',viewer)).json();
    assert.deepEqual(daily.events.map(row => row.employee_code),['LEGACY-2']);
    const calendar = await (await api('team-attendance-people?source=legacy&brand=pikmee&month=2026-10',viewer)).json();
    assert.ok(calendar.people.every(row => !row.employee_code.startsWith('PRIVATE-')));
    assert.ok(calendar.daily.every(row => !row.employee_code.startsWith('PRIVATE-')));
  }
  const leadShift = {employeeCode:lead.employee_code, month:'2026-12', changes:[
    {workDate:'2026-12-22',kind:'shift',expectedId:null,branchId:'TEST-OFFICE',startTime:'07:30',endTime:'16:30',breakMinutes:60},
  ]};
  assert.equal((await api('monthly-shifts','office-lead-token',leadShift)).status,404);
  assert.equal((await api('monthly-shifts','manager-token',leadShift)).status,404);
  assert.equal((await api('monthly-shifts','owner-token',{...leadShift,employeeCode:'TEST-OWNER'})).status,404);
  const scheduledLead = await api('monthly-shifts','owner-token',leadShift);
  assert.equal(scheduledLead.status,200,await scheduledLead.text());
  assert.equal((await (await api('my-schedule','office-lead-token')).json()).days
    .find(day => day.workDate === '2026-12-22').kind,'published');
  const limitedSchedule = await (await api('my-schedule','office-lead-token')).json();
  assert.deepEqual(limitedSchedule.allowed,['2026-12','2026-11']);
  assert.equal((await api('my-schedule?month=2026-10','office-lead-token')).status,400);

  db.exec(readFileSync(new URL('./migrations/0013_staff_changes.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('./migrations/0016_legacy_published_shifts.sql',import.meta.url),'utf8'));
  const publishedBefore = db.prepare('SELECT * FROM published_shifts ORDER BY shift_id').all();
  db.exec(readFileSync(new URL('./migrations/0025_shift_days_off_use_work_date.sql',import.meta.url),'utf8'));
  assert.deepEqual(db.prepare('SELECT * FROM published_shifts ORDER BY shift_id').all(), publishedBefore);
  const oldRosterShift = {employeeCode:'LEGACY-2', source:'legacy', month:'2026-12', changes:[
    {workDate:'2026-12-18',kind:'shift',expectedId:null,branchId:'TEST-P CL',startTime:'10:30',endTime:'21:00',breakMinutes:30},
  ]};
  const savedLegacy = await api('monthly-shifts','manager-token',oldRosterShift);
  assert.equal(savedLegacy.status,200,await savedLegacy.text());
  assert.equal((await api('monthly-shifts','manager-token',oldRosterShift)).status,409);
  assert.equal((await api('monthly-shifts','office-lead-token',oldRosterShift)).status,404);
  const oldRosterSchedule = await (await api('monthly-shifts?source=legacy&employeeCode=LEGACY-2&month=2026-12','manager-token')).json();
  assert.equal(oldRosterSchedule.shifts[0].work_date,'2026-12-18');
  assert.equal(oldRosterSchedule.shifts[0].break_minutes,60);

  // A copied batch and a later day-off edit must round-trip through SQLite.
  const dates = ['2026-12-08','2026-12-09','2026-12-10'];
  const dayOff = '2026-12-11';
  const overnightRosterShift = {kind:'shift',branchId:'TEST-P CL',startTime:'19:00',endTime:'03:00',breakMinutes:30};
  const saveRoster = changes => api('monthly-shifts','manager-token',{...oldRosterShift,changes});
  const reopenRoster = async () => (await api(
    'monthly-shifts?source=legacy&employeeCode=LEGACY-2&month=2026-12','manager-token')).json();
  const batch = await saveRoster([
    ...dates.map(workDate => ({...overnightRosterShift,workDate,expectedId:null})),
    {kind:'off',branchId:'TEST-P CL',workDate:dayOff,expectedId:null},
  ]);
  assert.equal(batch.status,200,await batch.clone().text());
  assert.deepEqual(await batch.json(),{saved:4});
  const reopened = await reopenRoster();
  const copied = reopened.shifts.filter(row => dates.includes(row.work_date));
  assert.deepEqual(copied.map(row => row.work_date),dates);
  const { runInNewContext } = await import('node:vm');
  const rosterPage = await worker.fetch(new Request('https://hr.example/liff/'),{
    HR_ENVIRONMENT:'staging',HR_LIFF_ID:'1234-test',
  });
  const rosterScript = (await rosterPage.text()).match(/<script>([\s\S]+)<\/script>/)[1];
  const shiftWarning = rosterScript.slice(rosterScript.indexOf('function shiftDuration('),
    rosterScript.indexOf('function updateShiftGrid('));
  const renderedWarning = (start, end, pause) => runInNewContext(shiftWarning + `
    const row = {warning:{},element:{
      toggleAttribute(name, enabled) { this.highlighted = name === 'data-warning' && enabled; },
      setAttribute() {},
    }};
    const duration = shiftDuration(start, end, pause);
    showShiftDayWarning(row, duration);
    ({net:duration,label:row.warning.textContent,highlighted:row.element.highlighted});
  `,{start,end,pause});
  const thaiClock = new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Bangkok',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  for (const row of copied) {
    assert.equal(row.kind,'shift');
    assert.equal(row.starts_at,Date.parse(row.work_date + 'T19:00:00+07:00') / 1000);
    assert.equal(row.ends_at - row.starts_at,8 * 3600);
    assert.equal(row.break_minutes,60);
    const warning = renderedWarning(thaiClock.format(row.starts_at * 1000),thaiClock.format(row.ends_at * 1000),row.break_minutes);
    assert.equal(warning.net,420);
    assert.equal(warning.label,'ไม่ครบ 8 ชม.');
    assert.equal(warning.highlighted,true);
  }
  const offRow = reopened.shifts.find(row => row.work_date === dayOff);
  assert.equal(offRow.kind,'off');
  const changeDayOff = await saveRoster([{...overnightRosterShift,endTime:'04:00',workDate:dayOff,expectedId:offRow.shift_id}]);
  assert.equal(changeDayOff.status,200,await changeDayOff.text());
  const afterEdit = await reopenRoster();
  const restored = afterEdit.shifts.find(row => row.work_date === dayOff);
  assert.equal(restored.kind,'shift');
  assert.equal(restored.break_minutes,60);
  assert.equal(restored.ends_at - restored.starts_at,9 * 3600);
  const restoredWarning = renderedWarning(thaiClock.format(restored.starts_at * 1000),thaiClock.format(restored.ends_at * 1000),restored.break_minutes);
  assert.equal(restoredWarning.net,480);
  assert.equal(restoredWarning.highlighted,false);
  assert.deepEqual(afterEdit.shifts.filter(row => dates.includes(row.work_date)),copied);
  const actualOverlap = await saveRoster([{...overnightRosterShift,workDate:dayOff,
    startTime:'02:00',endTime:'11:00',expectedId:restored.shift_id}]);
  assert.equal(actualOverlap.status,409);
  assert.deepEqual(await actualOverlap.json(),{error:'shift_overlap'});
  assert.deepEqual((await reopenRoster()).shifts,afterEdit.shifts);

  // The current HR table uses the same rule. Exercise the reverse insertion order too.
  const currentRoster = {employeeCode:'TEST-RETAIL',month:'2026-12',changes:[
    {kind:'off',branchId:'TEST-P CL',workDate:dayOff,expectedId:null},
    {...overnightRosterShift,workDate:dates.at(-1),expectedId:null},
  ]};
  const currentSaved = await api('monthly-shifts','manager-token',currentRoster);
  assert.equal(currentSaved.status,200,await currentSaved.clone().text());
  assert.deepEqual(await currentSaved.json(),{saved:2});
  const currentReopened = await (await api(
    'monthly-shifts?employeeCode=TEST-RETAIL&month=2026-12','manager-token')).json();
  assert.deepEqual(currentReopened.shifts.filter(row => [dates.at(-1),dayOff].includes(row.work_date))
    .map(row => [row.work_date,row.kind,row.break_minutes]),[[dates.at(-1),'shift',60],[dayOff,'off',0]]);
  const offConflict = await api('publish-shift','manager-token',{
    ...overnightRosterShift,employeeCode:'TEST-RETAIL',workDate:dayOff,
  });
  assert.equal(offConflict.status,409);
  assert.deepEqual(await offConflict.json(),{error:'shift_overlap'});
  const employeeChange = 'staff-change';
  const date = (await (await api('staff-directory', 'owner-token')).json()).today;
  const branch = 'TEST-P CL';
  const transfer = { source:'staging', employeeCode:'TEST-001', kind:'temporary', branchId:branch, startDate:date, endDate:date };
  assert.equal((await api(employeeChange, 'manager-token', transfer)).status, 403);
  assert.equal((await api(employeeChange, 'owner-token', {...transfer, branchId:'invalid'})).status, 400);
  assert.equal((await api(employeeChange, 'owner-token', transfer)).status, 400);
  db.prepare("UPDATE employees SET home_branch_id=?,payroll_group='retail' WHERE employee_code='TEST-001'").run(branch);
  assert.equal((await api(employeeChange, 'owner-token', transfer)).status, 201);
  assert.equal((await api(employeeChange, 'owner-token', transfer)).status, 409);
  const listedPerson = async () => (await (await api('staff-directory', 'owner-token')).json()).employees
    .find(person => person.employee_code === 'TEST-001');
  assert.equal((await listedPerson()).home_branch_id, branch);
  assert.equal(db.prepare("SELECT home_branch_id FROM employees WHERE employee_code='TEST-001'").get().home_branch_id, branch);
  assert.equal((await api(employeeChange, 'owner-token', {...transfer, kind:'permanent'})).status, 201);
  assert.equal((await listedPerson()).temporary, undefined);
  assert.equal(db.prepare("SELECT payroll_group FROM employees WHERE employee_code='TEST-001'").get().payroll_group, 'retail');
  const laterTransfer = {...transfer, kind:'permanent', branchId:'TEST-OFFICE', startDate:'2026-12-25'};
  assert.equal((await api(employeeChange,'owner-token',laterTransfer)).status,201);
  assert.equal((await listedPerson()).home_branch_id,'TEST-P CL');
  assert.equal((await listedPerson()).scheduledPermanent.start_date,'2026-12-25');
  const resign = { source:'legacy', employeeCode:'LEGACY-1', kind:'resignation', startDate:date, reason:'อื่น ๆ' };
  assert.equal((await api(employeeChange, 'owner-token', resign)).status, 400);
  const recorded = await api(employeeChange, 'owner-token', {...resign, note:'เหตุผลที่แจ้ง'});
  assert.equal(recorded.status, 201, await recorded.text());
  assert.equal((await listedPerson()).active, 0);
  assert.equal((await api('attendance-history', 'test-token')).status, 403);
  assert.equal((await api('staff-access', 'owner-token', {employeeCode:'TEST-001',active:true})).status, 409);
  const roster = (await (await api('staff-directory', 'owner-token')).json()).legacyEmployees;
  assert.equal(roster.find(person => person.employee_code === 'LEGACY-1').resignation.reason, 'อื่น ๆ');
  const retailDirectory = (await (await api('staff-directory', 'manager-token')).json()).employees;
  assert.ok(retailDirectory.every(person => !Object.hasOwn(person, 'resignation')));
  const onboarding = (operation,token='applicant-token',body) => worker.fetch(new Request('https://hr.example/api/staging/' + operation,
    {headers:{Authorization:'Bearer '+token}, ...(body ? {method:'POST',body:JSON.stringify(body)} : {})}),
    {...env,HR_STAFF_ROLLOUT:'onboarding'});
  const signupProfile = await (await onboarding('my-profile')).json();
  assert.equal(signupProfile.registrationOnly,true);
  assert.equal(signupProfile.registration.first_name,'Test');
  assert.equal(Object.hasOwn(signupProfile.registration,'document_bytes'),false);
  assert.equal((await onboarding('leave')).status,403);
  assert.equal((await onboarding('my-schedule')).status,403);
  assert.equal((await onboarding('attendance-history')).status,403);
  const edited = {first_name:'Updated',last_name:'Example',nickname:'',birth_date:'',gender:'',birthday_greeting:false};
  for (const token of ['applicant-token','office-lead-token']) {
    const original = await (await onboarding('my-profile',token)).json();
    assert.equal(original.registrationOnly,true);
    assert.equal((await onboarding('leave',token)).status,403);
    assert.equal((await onboarding('my-schedule',token)).status,403);
    assert.equal((await onboarding('my-profile',token,{profile:edited})).status,201);
    const pending = await (await onboarding('my-profile',token)).json();
    assert.deepEqual(pending.registration,original.registration);
    assert.equal(pending.recent.status,'PENDING');
    const queue = await (await onboarding('profile-review','owner-token')).json();
    const decision = {id:queue.pending[0].request_id,decision:'APPROVED'};
    assert.equal((await onboarding('profile-review','office-lead-token',decision)).status,403);
    assert.equal((await onboarding('profile-review','owner-token',decision)).status,200);
    assert.equal((await (await onboarding('my-profile',token)).json()).registration.first_name,'Updated');
  }
  const promote = (token, employeeCode) => api('promote-office-manager',token,{employeeCode});
  const applicantCode = 'TEST-APP-' + applied.application.application_id;
  assert.equal((await promote('manager-token',applicantCode)).status,403);
  assert.equal((await promote('office-lead-token',applicantCode)).status,403);
  assert.equal((await promote('owner-token','TEST-RETAIL')).status,409);
  assert.equal((await promote('owner-token','TEST-OWNER')).status,409);
  assert.equal((await promote('owner-token',applicantCode)).status,200);
  assert.equal((await promote('owner-token',applicantCode)).status,409);
  assert.equal((await api('team-attendance-people?brand=office','applicant-token')).status,200);
  assert.equal((await api('team-attendance-people?brand=pikmee','applicant-token')).status,403);
  const promotedQueue = await (await api('leave-review','applicant-token')).json();
  assert.ok(promotedQueue.requests.every(row => row.branch_name === 'Test'));
  db.exec(readFileSync(new URL('./migrations/0021_approve_older_checkout_requests.sql',import.meta.url),'utf8'));
  db.prepare('DELETE FROM attendance_events WHERE employee_code=?').run(lead.employee_code);
  db.prepare(`INSERT INTO attendance_events (event_id,employee_code,idempotency_key,action,work_date,recorded_at,branch_id)
    VALUES ('old-office-in',?,'old-office-in','CHECK_IN','2026-12-09','2026-12-09T01:00:00.000Z','TEST-OFFICE')`)
    .run(lead.employee_code);
  t.mock.timers.setTime(Date.parse('2026-12-10T01:00:00Z'));
  const nextCheckIn = await onboarding('attendance','office-lead-token',{
    action:'CHECK_IN',key:'00000000-0000-0000-0000-000000000890',latitude:14.084,longitude:100.629515,
    accuracy:10,selfie:'/9j/2Q==',
  });
  assert.equal(nextCheckIn.status,200);
  assert.equal((await nextCheckIn.json()).missed.event_id,'old-office-in');
  const overlap = await onboarding('checkout-request','office-lead-token',{
    checkInId:'old-office-in', checkoutTime:'2026-12-10T08:00', reason:'Forgot to clock out',
  });
  assert.equal(overlap.status,409);
  const historical = await onboarding('checkout-request','office-lead-token',{
    checkInId:'old-office-in', checkoutTime:'2026-12-09T18:00', reason:'Forgot to clock out',
  });
  assert.deepEqual(await historical.json(),{decision:'PENDING'});
  const oldApproval = {id:'old-office-in',decision:'APPROVED'};
  assert.equal((await api('checkout-review','office-lead-token',oldApproval)).status,409);
  assert.equal((await api('checkout-review','owner-token',oldApproval)).status,200);
  assert.equal(db.prepare("SELECT work_date FROM attendance_events WHERE event_id='REQUEST-old-office-in'").get().work_date,'2026-12-09');
  assert.equal(db.prepare("SELECT action FROM attendance_events WHERE employee_code=? ORDER BY recorded_at DESC LIMIT 1")
    .get(lead.employee_code).action,'CHECK_IN');
  db.exec(readFileSync(new URL('./migrations/0022_office_breaks.sql',import.meta.url),'utf8'));
  assert.equal((await onboarding('office-break','retail-token',{action:'START'})).status,403);
  const startBreak = await (await onboarding('office-break','office-lead-token',{action:'START'})).json();
  assert.equal(startBreak.break.startedAt,'2026-12-10T01:00:00.000Z');
  assert.deepEqual(await (await onboarding('office-break','office-lead-token',{action:'START'})).json(),startBreak);
  t.mock.timers.setTime(Date.parse('2026-12-10T02:01:00Z'));
  const endBreak = await (await onboarding('office-break','office-lead-token',{action:'END'})).json();
  assert.equal(endBreak.break.endedAt,'2026-12-10T02:01:00.000Z');
  assert.equal((await onboarding('office-break','office-lead-token',{action:'START'})).status,409);
  const finalCheckOut = await onboarding('attendance','office-lead-token',{
    action:'CHECK_OUT',key:'00000000-0000-0000-0000-000000000891',latitude:14.084,longitude:100.629515,
    accuracy:10,selfie:'/9j/2Q==',
  });
  assert.equal(finalCheckOut.status,200);
  assert.equal((await finalCheckOut.json()).event.work_date,'2026-12-10');
  const officeShifts = db.prepare("SELECT work_date,action FROM attendance_events WHERE employee_code=? ORDER BY recorded_at")
    .all(lead.employee_code).map(row => [row.work_date,row.action]);
  assert.deepEqual(officeShifts,[
    ['2026-12-09','CHECK_IN'],['2026-12-09','CHECK_OUT'],
    ['2026-12-10','CHECK_IN'],['2026-12-10','CHECK_OUT'],
  ]);


});

test('the welcome defaults to Thai and keeps the selected language across the personal interface', async () => {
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
  const createElement = tagName => ({
    tagName, children: [],
    append(...children) { this.children.push(...children); },
  });
  const saved = [];
  const formatted = runInNewContext(script + "\ngreetEmployee({ payroll_group: 'office' });\n" +
    "[formatThaiTime('2026-12-08T18:05:00Z'), archiveFieldValue('วันเริ่มงาน', '2026-12-08T00:00:00'), " +
    "archiveFieldValue('วันเวลา', '2026-12-09T01:05:00.123'), staffSearchText('ｅＭＰ００１'), " +
    "staffFields([['ชื่อ-นามสกุล', 'ชื่อพนักงานตัวอย่าง'], ['ที่อยู่', 'บ้านเลขที่ 123 ถนนสุขุมวิท กรุงเทพมหานคร']], true), " +
    "Object.values(welcome).map(item => new Set(item.messages).size)];", {
    document: { createElement, getElementById: get, querySelector: get, querySelectorAll: () => [] },
    navigator: { languages: ['lo-LA', 'en'] },
    Math: { floor: Math.floor, random: () => 0 },
    localStorage: { getItem: key => key === 'hr-welcome-last-message' ? '0' : null, setItem: (...pair) => saved.push(pair) },
  });
  assert.deepEqual(Array.from(formatted).slice(0, 4), [
    'วันพุธ 09/12/2026 01:05 น.', 'วันอังคาร 08/12/2026',
    'วันพุธ 09/12/2026 01:05 น.', 'emp001',
  ]);
  const fields = formatted[4];
  assert.equal(fields.className, 'staff-fields');
  assert.deepEqual(fields.children.map(row => row.children.map(cell => [cell.tagName, cell.textContent])), [
    [['dt', 'ชื่อ-นามสกุล'], ['dd', 'ชื่อพนักงานตัวอย่าง']],
    [['dt', 'ที่อยู่'], ['dd', 'บ้านเลขที่ 123 ถนนสุขุมวิท กรุงเทพมหานคร']],
  ]);
  assert.match(get('greeting').textContent, /ทีมออฟฟิศ/);
  assert.match(get('welcome-note').textContent, /รอยยิ้ม/);
  const selector = get('welcome-language');
  selector.value = 'my';
  selector.change();
  assert.match(get('greeting').textContent, /ရုံးအဖွဲ့/);
  assert.match(get('welcome-note').textContent, /အပြုံး/);
  assert.deepEqual(Array.from(formatted[5]), [30,30,30,30]);
  assert.deepEqual(saved, [['hr-welcome-last-message','1'],['hr-welcome-language', 'my']]);
});

test('a signed-in LINE owner opens the management menu without an attendance prompt', async () => {
  const { runInNewContext } = await import('node:vm');
  const page = await worker.fetch(new Request('https://hr.example/liff/'), {
    HR_ENVIRONMENT: 'staging', HR_LIFF_ID: '1234-test',
  });
  const script = (await page.text()).match(/<script>([\s\S]+)<\/script>/)[1];
  const elements = new Map();
  const get = id => {
    if (!elements.has(id)) elements.set(id, { addEventListener() {} });
    return elements.get(id);
  };
  const calls = [];
  runInNewContext(script + '\nrenderHrMenu = showMenu;', {
    document: { getElementById: get, querySelector: get, querySelectorAll: () => [] },
    navigator: { languages: ['th'] },
    liff: {
      async init() { calls.push('init'); },
      isLoggedIn: () => true,
      login() { calls.push('login'); },
      getIDToken: () => 'owner-token',
    },
    async fetch(path, { headers }) {
      calls.push([path, headers.Authorization]);
      return Response.json({ employee: { role: 'OWNER', employee_code: 'TEST-OWNER' }, canManageStaff: true });
    },
    showMenu: (employee, canManageStaff) => calls.push([employee.role, canManageStaff]),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['init', ['/api/me', 'Bearer owner-token'], ['OWNER', true]]);
  assert.equal(get('welcome').hidden, true);
  assert.equal(get('test-attendance').hidden, true);
  assert.equal(get('account-status').hidden, true);
});
