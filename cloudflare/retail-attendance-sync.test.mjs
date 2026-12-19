import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from './retail-attendance-sync.mjs';

test('daily sync advances across pages and stores each attendance ID once', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE legacy_archive_Attendance_Log (att_id, datetime, date, employee_code, branch_id, check_type);
    CREATE TABLE legacy_roster_preview (employee_code TEXT PRIMARY KEY);
    CREATE TABLE registration_options (branch_id, active, employer_code);
    INSERT INTO legacy_roster_preview VALUES ('EMP001');
    INSERT INTO registration_options VALUES ('TEST-P CL', 1, 'PIKMEE');
  `);
  for (const migration of ['migrations/0020_retail_attendance_sync_state.sql', 'legacy-attendance-indexes.sql']) {
    db.exec(readFileSync(new URL(migration, import.meta.url), 'utf8'));
  }
  function prepare(sql, args = []) {
    const statement = db.prepare(sql);
    return {
      bind: (...values) => prepare(sql, values),
      first: async () => statement.get(...args),
      run: async () => ({ meta: statement.run(...args) }),
    };
  }
  const HR_DB = { prepare, async batch(statements) {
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
  }};
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const env = { HR_DB, RETAIL_SHEET_ID: 'test', RETAIL_SHEETS_CREDENTIAL: JSON.stringify({
    client_email: 'sync@example.test', private_key: key,
  }) };
  const row = (id, code = 'EMP001') => [id, '2026-12-18T08:00:00', '2026-12-18', code, 'P CL', 'CHECK_IN'];
  const rows = Array.from({ length: 251 }, (_, index) => row('ATT_' + index));
  rows[1] = rows[0];
  rows[250] = rows[0];
  const starts = [];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture' });
    const [, start, end] = /!A(\d+):F(\d+)$/.exec(decodeURIComponent(new URL(url).pathname));
    starts.push(Number(start));
    return Response.json({ values: rows.slice(Number(start) - 2, Number(end) - 1) });
  });
  const size = () => db.prepare('SELECT count(*) AS size FROM legacy_archive_Attendance_Log').get().size;
  const next = () => db.prepare('SELECT next_row FROM retail_attendance_sync_state WHERE id=1').get().next_row;
  await worker.scheduled({}, env);
  assert.deepEqual(starts, [2, 252]);
  assert.equal(size(), 249);
  assert.equal(next(), 253);
  await worker.scheduled({}, env);
  assert.equal(size(), 249);
  rows.push(row('ATT_next', 'EMP002'));
  await assert.rejects(worker.scheduled({}, env), /Unmapped retail attendance sheet row 253/);
  assert.equal(next(), 253);
  db.exec("INSERT INTO legacy_roster_preview VALUES ('EMP002')");
  await worker.scheduled({}, env);
  assert.equal(size(), 250);
  assert.equal(next(), 254);
});
